// Rebuilds what users are served from this repo's source, and compares the two
// file by file (docs/reproducible-builds.md).
//
//   node tools/scripts/verify-build.mjs <target...> [options]
//
//   web        what app.bracemark.com serves, against the commit its /deploy.json names
//   chrome     what the Chrome Web Store serves, against that version's chrome/ tag
//   edge       what Microsoft Edge Add-ons serves, against its edge/ tag
//   firefox    what Firefox Add-ons serves, against its firefox/ tag
//
//   --tier <production|staging>  web only; production by default
//   --expect-commit <sha>        web only; stop, successfully, unless /deploy.json
//                                names this commit (a later deploy replaced it)
//   --report <dir>               write report.txt there, and both copies of every
//                                file that differs (rebuild/, live/)
//   --keep                       leave the worktree in place afterwards
//
// `npm run verify:build -- web` is the same thing. Exit status: 0 when every file
// matches (or --expect-commit says the deploy was replaced), 1 when anything
// differs, 2 when the check could not run at all.
//
// WHAT IT DOES, AND WHY EACH STEP
//
// 1. Asks the live side which source it claims to be: /deploy.json's commit for
//    the web app, the store package's manifest `version` (hence its tag) for the
//    browser extension.
// 2. Checks that commit out into a NEW git worktree, and runs `npm ci` there. A
//    worktree has none of this checkout's gitignored files, and a stray
//    `.env*.local` is exactly what a rebuild in place would silently pick up
//    again and so never catch.
// 3. Builds with Nx, `--skip-nx-cache`, in a SCRUBBED environment (`buildEnv`):
//    no NEXT_*, WXT_*, VITE_*, NX_*, BRACEMARK_*, NODE_ENV or CI from the caller's
//    shell. The deploy machine's shell does not get to change the bundle either,
//    and a mismatch is how that would show. The web build is given the live
//    /build.json id as BUILD_ID: a label, not code (docs/reproducible-builds.md,
//    _bracemark-web_). `--skip-nx-cache` also keeps this build out of the cache,
//    where a later deploy would otherwise replay the supplied id.
// 4. Compares.
//    - web: walks the REBUILD and fetches each file from the host at the URL a
//      browser would use (the CloudFront function's mapping,
//      tools/cloudfront/rewrite-url.js). Not the reverse: the bucket keeps old
//      `_next/` chunks on purpose, so the host has more files than any one build.
//    - browser extension: both sides are a complete package, so it compares both
//      ways, minus the store's signature folder (`_metadata/`, `META-INF/`).
//      `manifest.json` is compared as parsed JSON, minus the `update_url` the
//      Chrome Web Store and Edge Add-ons add.
// 5. Reports every file that differs, with where it first differs. "16 files
//    differ" is useless to a stranger; the bytes around the difference are not.
//
// NO DEPENDENCIES. Only Node's built-ins, so that a stranger can run it straight
// after `git clone`, before any `npm ci`; the zip reader below is the reason. It
// runs in GitHub Actions on every web deploy tag and daily
// (.github/workflows/verify-build.yml), which is the same command.

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const LISTINGS = 'packages/shared/src/stores/listings.ts';
const FETCH_CONCURRENCY = 12;

// --- the targets -------------------------------------------------------------

const WEB_PROJECT = '@stxapps/bracemark-web';
const EXTENSION_PROJECT = '@stxapps/bracemark-extension';

/** Where each tier is served, and the Nx configuration that builds it. */
const WEB_TIERS = {
  production: { envFile: 'apps/bracemark-web/.env.production', configuration: null },
  staging: { envFile: 'apps/bracemark-web/.env.staging', configuration: 'staging' },
};

/**
 * The browser extension, per store. `chrome` and `edge` are one build: Edge
 * Add-ons takes the Chrome package as it is (docs/browser-extension.md,
 * _releasing to the stores_), under its own tag.
 */
const STORES = {
  chrome: {
    tagPrefix: 'chrome',
    buildTarget: 'build',
    outDir: 'apps/bracemark-extension/.output/chrome-mv3',
    signatureDir: '_metadata/',
    storeManifestKeys: ['update_url'],
  },
  edge: {
    tagPrefix: 'edge',
    buildTarget: 'build',
    outDir: 'apps/bracemark-extension/.output/chrome-mv3',
    signatureDir: '_metadata/',
    storeManifestKeys: ['update_url'],
  },
  firefox: {
    tagPrefix: 'firefox',
    buildTarget: 'build:firefox',
    outDir: 'apps/bracemark-extension/.output/firefox-mv3',
    signatureDir: 'META-INF/',
    storeManifestKeys: [],
  },
};

export const TARGETS = ['web', ...Object.keys(STORES)];

/**
 * The store ids, read from the listing constants rather than restated here, so
 * that this script cannot check a listing the apps no longer link to.
 *
 * @param {string} source - the text of packages/shared/src/stores/listings.ts
 * @returns {{ chrome: string, edge: string, firefox: string }}
 */
export function parseStoreIds(source) {
  const find = (pattern, what) => {
    const match = source.match(pattern);
    if (!match) throw new Error(`no ${what} in ${LISTINGS}; update parseStoreIds`);
    return match[1];
  };
  return {
    chrome: find(
      /chromewebstore\.google\.com\/detail\/[^/'"]+\/([a-p]{32})/,
      'Chrome Web Store id',
    ),
    edge: find(
      /microsoftedge\.microsoft\.com\/addons\/detail\/[^/'"]+\/([a-p]{32})/,
      'Edge Add-ons id',
    ),
    firefox: find(
      /addons\.mozilla\.org\/[^/'"]+\/firefox\/addon\/([^/'"]+)/,
      'Firefox Add-ons slug',
    ),
  };
}

// --- zip and crx -------------------------------------------------------------

/**
 * The zip inside a CRX. A CRX is a zip with a signed header in front:
 * `Cr24`, a version, then (v3) one length-prefixed protobuf header, or (v2) a
 * public key and a signature.
 *
 * @param {Uint8Array} bytes
 * @returns {Buffer}
 */
export function stripCrxHeader(bytes) {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (buffer.toString('latin1', 0, 4) !== 'Cr24') return buffer;
  const version = buffer.readUInt32LE(4);
  if (version === 3) return buffer.subarray(12 + buffer.readUInt32LE(8));
  if (version === 2) return buffer.subarray(16 + buffer.readUInt32LE(8) + buffer.readUInt32LE(12));
  throw new Error(`unknown CRX version ${version}`);
}

/**
 * Every file in a zip, by name. Stored and deflated entries only, no zip64, and
 * every entry's CRC is checked — which covers everything a store serves, and
 * refuses anything else rather than half-reading it.
 *
 * @param {Uint8Array} bytes
 * @returns {Map<string, Buffer>}
 */
export function readZip(bytes) {
  const zip = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let end = -1;
  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at--) {
    if (zip.readUInt32LE(at) === 0x06054b50) {
      end = at;
      break;
    }
  }
  if (end === -1) throw new Error('not a zip: no end-of-central-directory record');
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  if (count === 0xffff || at === 0xffffffff) throw new Error('zip64 is not supported');

  const files = new Map();
  for (let index = 0; index < count; index++) {
    if (zip.readUInt32LE(at) !== 0x02014b50)
      throw new Error(`bad central directory entry ${index}`);
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const compressedSize = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const localAt = zip.readUInt32LE(at + 42);
    const name = zip.toString(flags & 0x800 ? 'utf8' : 'latin1', at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) continue;
    if (flags & 0x1) throw new Error(`${name} is encrypted`);
    if (zip.readUInt32LE(localAt) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
    const dataAt = localAt + 30 + zip.readUInt16LE(localAt + 26) + zip.readUInt16LE(localAt + 28);
    const raw = zip.subarray(dataAt, dataAt + compressedSize);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) data = inflateRawSync(raw);
    else throw new Error(`${name} uses compression method ${method}`);
    if (data.length !== size || crc32(data) !== crc) throw new Error(`${name} fails its CRC check`);
    files.set(name, data);
  }
  return files;
}

// --- comparing ---------------------------------------------------------------

/**
 * The URL path a browser requests for a file in bracemark-web's export: the
 * inverse of the CloudFront function (tools/cloudfront/rewrite-url.js). A page's
 * `.html` is canonicalized away with a 301, so `links.html` is fetched as
 * `/links`; `index.html` is `/`; every other file is its own path.
 *
 * @param {string} file - a path relative to the export, `/`-separated
 * @returns {string}
 */
export function urlPathFor(file) {
  if (file === 'index.html') return '/';
  if (file.endsWith('.html')) return `/${file.slice(0, -'.html'.length)}`;
  return `/${file}`;
}

/**
 * Every file under a directory, as sorted `/`-separated relative paths. Skips
 * `.DS_Store`, which the deploy never uploads (tools/scripts/deploy-static.sh).
 *
 * @param {string} root
 * @returns {string[]}
 */
export function listFiles(root) {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name !== '.DS_Store')
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();
}

const sameBytes = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;

/**
 * Where two copies of a file first differ, in words a person can judge: the
 * sizes, the byte offset, and — when both sides are text there — the text around
 * it.
 *
 * @param {Uint8Array} rebuild
 * @param {Uint8Array} live
 * @returns {string[]} lines
 */
export function describeDifference(rebuild, live) {
  const a = Buffer.from(rebuild);
  const b = Buffer.from(live);
  let at = 0;
  while (at < a.length && at < b.length && a[at] === b[at]) at++;
  const lines = [`${a.length} bytes rebuilt, ${b.length} live; first difference at byte ${at}`];
  const window = (buffer) => buffer.subarray(Math.max(0, at - 60), at + 60);
  const text = (buffer) => {
    const decoded = window(buffer).toString('utf8');
    return decoded.includes('�') ? null : JSON.stringify(decoded);
  };
  const [rebuiltText, liveText] = [text(a), text(b)];
  if (rebuiltText !== null && liveText !== null) {
    lines.push(`rebuild: …${rebuiltText}…`, `live:    …${liveText}…`);
  }
  return lines;
}

/** @param {unknown} value */
const canonicalJson = (value) =>
  JSON.stringify(value, (_key, inner) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)))
      : inner,
  );

/**
 * Whether two `manifest.json`s say the same thing, ignoring key order, layout,
 * and the keys a store adds on its own.
 *
 * @param {Uint8Array} rebuild
 * @param {Uint8Array} live
 * @param {string[]} storeKeys - top-level keys only the store writes
 * @returns {boolean}
 */
export function sameManifest(rebuild, live, storeKeys) {
  const parse = (bytes) => {
    const manifest = JSON.parse(Buffer.from(bytes).toString('utf8'));
    for (const key of storeKeys) delete manifest[key];
    return canonicalJson(manifest);
  };
  return parse(rebuild) === parse(live);
}

/**
 * Compares a rebuilt browser-extension package with the one a store serves.
 *
 * @param {Map<string, Uint8Array>} rebuild
 * @param {Map<string, Uint8Array>} live - the store's package, signature included
 * @param {{ signatureDir: string, storeManifestKeys: string[] }} store
 * @returns {{ file: string, problem: string, rebuild?: Uint8Array, live?: Uint8Array }[]}
 */
export function compareExtension(rebuild, live, store) {
  const problems = [];
  const liveFiles = [...live.keys()].filter((file) => !file.startsWith(store.signatureDir));
  for (const file of [...new Set([...rebuild.keys(), ...liveFiles])].sort()) {
    const ours = rebuild.get(file);
    const theirs = live.get(file);
    if (!theirs) problems.push({ file, problem: 'only in the rebuild' });
    else if (!ours) problems.push({ file, problem: 'only in the store package' });
    else if (
      file === 'manifest.json'
        ? !sameManifest(ours, theirs, store.storeManifestKeys)
        : !sameBytes(ours, theirs)
    ) {
      problems.push({ file, problem: 'differs', rebuild: ours, live: theirs });
    }
  }
  return problems;
}

/**
 * The environment a rebuild runs in: the caller's, minus everything that could
 * change the bundle without being in the repo (see the header, step 3).
 *
 * @param {Record<string, string | undefined>} base
 * @param {Record<string, string>} extra
 * @returns {Record<string, string>}
 */
export function buildEnv(base, extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined) continue;
    if (/^(NEXT_|__NEXT|WXT_|VITE_|NX_|BRACEMARK_)/.test(key)) continue;
    if (['NODE_ENV', 'BUILD_ID', 'CI'].includes(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    NX_DAEMON: 'false',
    NX_NO_CLOUD: 'true',
    NX_TUI: 'false',
    NEXT_TELEMETRY_DISABLED: '1',
    ...extra,
  };
}

// --- network -----------------------------------------------------------------

/**
 * @param {string | URL} url
 * @param {RequestInit} [init]
 * @returns {Promise<Response>}
 */
async function request(url, init = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000), ...init });
      if (response.status < 500 || attempt === 3) return response;
      await response.body?.cancel();
    } catch (error) {
      if (attempt === 3) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
  }
}

/** @param {string | URL} url */
async function getBytes(url) {
  const response = await request(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

/** @param {string | URL} url */
async function getJson(url) {
  const response = await request(url, { headers: { 'cache-control': 'no-cache' } });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

/**
 * @template T, R
 * @param {T[]} items
 * @param {(item: T) => Promise<R>} work
 * @returns {Promise<R[]>}
 */
async function mapLimit(items, work) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await work(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(FETCH_CONCURRENCY, items.length) }, worker));
  return results;
}

// --- git and the build -------------------------------------------------------

/** @param {string[]} args */
const git = (args, cwd = REPO_ROOT) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

const isShallow = () => git(['rev-parse', '--is-shallow-repository']) === 'true';

/**
 * The commit a ref names, fetching it from `origin` first if this clone lacks
 * it (a shallow CI checkout, or a clone from before the tag).
 *
 * @param {string} ref - a full sha, or `refs/tags/<name>`
 * @returns {string} the full sha
 */
function resolveCommit(ref) {
  const lookup = () => git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  try {
    return lookup();
  } catch {
    const refspec = ref.startsWith('refs/') ? `+${ref}:${ref}` : ref;
    git([
      'fetch',
      '--quiet',
      '--no-tags',
      ...(isShallow() ? ['--depth=1'] : []),
      'origin',
      refspec,
    ]);
    return lookup();
  }
}

/**
 * Runs a command in the worktree, its output going straight to ours, and stops
 * the whole check if it fails.
 *
 * @param {string} cwd
 * @param {string} command
 * @param {string[]} args
 * @param {Record<string, string>} env
 */
function run(cwd, command, args, env) {
  console.log(`\n$ ${command} ${args.join(' ')}   (in ${cwd})`);
  const result = spawnSync(command, args, {
    cwd,
    env,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (result.status !== 0) {
    throw new Error(
      `\`${command} ${args.join(' ')}\` failed (status ${result.status ?? result.signal})`,
    );
  }
}

/**
 * One worktree per commit, `npm ci`'d once, shared by every target built from
 * that commit (one store tag usually names the same commit as the others).
 */
class Worktrees {
  constructor(keep) {
    this.keep = keep;
    /** @type {Map<string, string>} */
    this.byCommit = new Map();
  }

  /** @param {string} commit */
  get(commit) {
    const existing = this.byCommit.get(commit);
    if (existing) return existing;
    const dir = mkdtempSync(join(tmpdir(), `bracemark-verify-${commit.slice(0, 8)}-`));
    git(['worktree', 'add', '--quiet', '--detach', dir, commit]);
    this.byCommit.set(commit, dir);
    const pinned = existsSync(join(dir, '.nvmrc'))
      ? readFileSync(join(dir, '.nvmrc'), 'utf8').trim()
      : '';
    if (pinned && `v${pinned.replace(/^v/, '')}` !== process.version) {
      console.warn(
        `\nwarning: ${commit.slice(0, 8)} pins Node ${pinned} (.nvmrc) but this is ${process.version}.` +
          `\n         A mismatch below may be the Node version and nothing else.`,
      );
    }
    run(dir, 'npm', ['ci', '--no-audit', '--no-fund'], buildEnv(process.env));
    return dir;
  }

  cleanUp() {
    for (const dir of this.byCommit.values()) {
      if (this.keep) {
        console.log(`kept the worktree at ${dir} (git worktree remove --force ${dir})`);
        continue;
      }
      try {
        git(['worktree', 'remove', '--force', dir]);
      } catch (error) {
        console.warn(`could not remove the worktree at ${dir}: ${error.message}`);
      }
    }
  }
}

// --- the checks --------------------------------------------------------------

/**
 * @typedef {{ file: string, problem: string, rebuild?: Uint8Array, live?: Uint8Array }} Problem
 * @typedef {{ target: string, heading: string[], files: number, problems: Problem[], note?: string }} Result
 */

/**
 * @param {Worktrees} worktrees
 * @param {{ tier: string, expectCommit: string | null }} options
 * @returns {Promise<Result>}
 */
async function verifyWeb(worktrees, { tier, expectCommit }) {
  const { envFile, configuration } = WEB_TIERS[tier];
  const appUrl = readFileSync(join(REPO_ROOT, envFile), 'utf8').match(
    /^NEXT_PUBLIC_APP_URL=(\S+)$/m,
  )?.[1];
  if (!appUrl) throw new Error(`no NEXT_PUBLIC_APP_URL in ${envFile}`);
  const origin = new URL(appUrl).origin;

  const deploy = await getJson(new URL('/deploy.json', origin));
  if (!/^[0-9a-f]{40}$/.test(deploy.commit ?? ''))
    throw new Error(`${origin}/deploy.json names no commit`);
  const heading = [
    `${origin} (${tier})`,
    `commit    ${deploy.commit}, deployed ${deploy.deployedAt ?? '?'}${deploy.tag ? `, ${deploy.tag}` : ''}`,
  ];

  if (expectCommit && deploy.commit !== expectCommit) {
    return {
      target: 'web',
      heading,
      files: 0,
      problems: [],
      note: `a later deploy replaced ${expectCommit.slice(0, 8)}; its own tag checks it`,
    };
  }
  if (deploy.dirty) {
    return {
      target: 'web',
      heading,
      files: 0,
      problems: [
        {
          file: 'deploy.json',
          problem:
            'says dirty: true — that deploy holds uncommitted work, which no one can rebuild',
        },
      ],
    };
  }

  const build = await getJson(new URL('/build.json', origin));
  if (typeof build.id !== 'string' || build.id === '')
    throw new Error(`${origin}/build.json names no build id`);
  heading.push(`build id  ${build.id}`);

  const dir = worktrees.get(resolveCommit(deploy.commit));
  run(
    dir,
    'npx',
    [
      'nx',
      'build',
      WEB_PROJECT,
      '--skip-nx-cache',
      ...(configuration ? [`--configuration=${configuration}`] : []),
    ],
    buildEnv(process.env, { BUILD_ID: build.id }),
  );

  const outDir = join(dir, 'apps/bracemark-web/out');
  const files = listFiles(outDir);
  const compared = await mapLimit(files, async (file) => {
    const url = new URL(urlPathFor(file), origin);
    const ours = readFileSync(join(outDir, file));
    try {
      const response = await request(url, {
        redirect: 'manual',
        headers: { 'accept-encoding': 'identity' },
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        const where = response.headers.get('location');
        return {
          file,
          problem: `${url.pathname} answered ${response.status}${where ? ` → ${where}` : ''}`,
        };
      }
      const theirs = new Uint8Array(await response.arrayBuffer());
      return sameBytes(ours, theirs)
        ? null
        : { file, problem: 'differs', rebuild: ours, live: theirs };
    } catch (error) {
      return { file, problem: `${url.pathname} failed: ${error.message}` };
    }
  });

  // A deploy that landed while this ran makes the comparison meaningless, in
  // either direction. Its own tag runs its own check.
  const after = await getJson(new URL('/deploy.json', origin));
  if (after.commit !== deploy.commit || after.deployedAt !== deploy.deployedAt) {
    return {
      target: 'web',
      heading,
      files: 0,
      problems: [],
      note: 'a deploy landed during the check; its own tag checks it',
    };
  }
  return { target: 'web', heading, files: files.length, problems: compared.filter(Boolean) };
}

/**
 * @param {Worktrees} worktrees
 * @param {'chrome' | 'edge' | 'firefox'} target
 * @param {{ chrome: string, edge: string, firefox: string }} ids
 * @returns {Promise<Result>}
 */
async function verifyStore(worktrees, target, ids) {
  const store = STORES[target];
  let live;
  let source;
  if (target === 'firefox') {
    const addon = await getJson(`https://addons.mozilla.org/api/v5/addons/addon/${ids.firefox}/`);
    const file = addon.current_version?.file;
    if (!file?.url) throw new Error('Firefox Add-ons lists no current file');
    const bytes = await getBytes(file.url);
    const [algorithm, digest] = String(file.hash).split(':');
    if (createHash(algorithm).update(bytes).digest('hex') !== digest) {
      throw new Error(`${file.url} does not match the hash Firefox Add-ons lists for it`);
    }
    live = readZip(bytes);
    source = file.url;
  } else {
    source =
      target === 'chrome'
        ? `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=200.0.0.0&acceptformat=crx2,crx3&x=id%3D${ids.chrome}%26uc`
        : `https://edge.microsoft.com/extensionwebstorebase/v1/crx?response=redirect&prod=chromiumcrx&prodchannel=&x=id%3D${ids.edge}%26installsource%3Dondemand%26uc`;
    live = readZip(stripCrxHeader(await getBytes(source)));
  }

  const manifest = live.get('manifest.json');
  if (!manifest) throw new Error(`the ${target} package has no manifest.json`);
  const version = JSON.parse(manifest.toString('utf8')).version;
  const tag = `${store.tagPrefix}/${version}`;
  const heading = [
    `${target} store package, version ${version}`,
    `from      ${source.split('?')[0]}`,
  ];

  let commit;
  try {
    commit = resolveCommit(`refs/tags/${tag}`);
  } catch {
    return {
      target,
      heading,
      files: 0,
      problems: [
        {
          file: tag,
          problem:
            'no such tag — this store serves a build that no tag records (docs/hosting.md, _which build is in a store_)',
        },
      ],
    };
  }
  heading.push(`commit    ${commit} (${tag})`);

  const dir = worktrees.get(commit);
  run(
    dir,
    'npx',
    ['nx', store.buildTarget, EXTENSION_PROJECT, '--skip-nx-cache'],
    buildEnv(process.env),
  );
  const outDir = join(dir, store.outDir);
  const rebuild = new Map(
    listFiles(outDir).map((file) => [file, readFileSync(join(outDir, file))]),
  );
  return { target, heading, files: rebuild.size, problems: compareExtension(rebuild, live, store) };
}

// --- reporting ---------------------------------------------------------------

/**
 * @param {Result} result
 * @returns {string[]}
 */
export function reportLines(result) {
  const lines = [
    `== ${result.target}: ${result.heading[0]}`,
    ...result.heading.slice(1).map((line) => `   ${line}`),
  ];
  if (result.note) return [...lines, `   skipped: ${result.note}`];
  if (result.problems.length === 0) {
    return [...lines, `   ok: ${result.files} files, each identical to what is served`];
  }
  lines.push(
    `   MISMATCH: ${result.problems.length} problem(s) across ${result.files} rebuilt files`,
  );
  for (const { file, problem, rebuild, live } of result.problems) {
    lines.push(`   - ${file}: ${problem}`);
    if (rebuild && live)
      lines.push(...describeDifference(rebuild, live).map((line) => `       ${line}`));
  }
  return lines;
}

/**
 * @param {string} dir
 * @param {Result[]} results
 * @param {string} text
 */
function writeReport(dir, results, text) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.txt'), text);
  for (const { target, problems } of results) {
    for (const { file, rebuild, live } of problems) {
      // Names from a store's zip are not ours: never let one climb out of `dir`.
      if (
        !rebuild ||
        !live ||
        file.split('/').some((part) => part === '..' || part === '') ||
        /^[\\/]|:/.test(file)
      )
        continue;
      for (const [side, bytes] of [
        ['rebuild', rebuild],
        ['live', live],
      ]) {
        const path = join(dir, target, side, file);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, bytes);
      }
    }
  }
}

function parseArgs(argv) {
  const options = {
    targets: [],
    tier: 'production',
    expectCommit: null,
    report: null,
    keep: false,
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => {
      const next = argv[++index];
      if (!next || next.startsWith('--')) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--tier') options.tier = value();
    else if (arg === '--expect-commit') options.expectCommit = value();
    else if (arg === '--report') options.report = value();
    else if (arg === '--keep') options.keep = true;
    else if (TARGETS.includes(arg)) options.targets.push(arg);
    else throw new Error(`unknown argument '${arg}'`);
  }
  if (options.targets.length === 0) throw new Error('name at least one target');
  if (!(options.tier in WEB_TIERS))
    throw new Error(`--tier is production or staging, not '${options.tier}'`);
  if (options.expectCommit && !/^[0-9a-f]{40}$/.test(options.expectCommit)) {
    throw new Error('--expect-commit takes a full 40-character sha');
  }
  return options;
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(
      `${error.message}\n\nUsage: verify-build.mjs <${TARGETS.join('|')}>... [--tier production|staging] [--expect-commit <sha>] [--report <dir>] [--keep]`,
    );
    process.exit(2);
  }

  const npmVersion = execFileSync('npm', ['--version'], {
    encoding: 'utf8',
    shell: process.platform === 'win32',
  }).trim();
  const environment = `node ${process.version}, npm ${npmVersion}, ${process.platform} ${process.arch}`;
  console.log(`verify-build: ${options.targets.join(', ')} — ${environment}`);

  const worktrees = new Worktrees(options.keep);
  const results = [];
  let failed = false;
  try {
    const ids = parseStoreIds(readFileSync(join(REPO_ROOT, LISTINGS), 'utf8'));
    for (const target of options.targets) {
      try {
        results.push(
          target === 'web'
            ? await verifyWeb(worktrees, options)
            : await verifyStore(worktrees, target, ids),
        );
      } catch (error) {
        failed = true;
        console.error(`\n${target}: the check could not run — ${error.message}`);
      }
    }
  } finally {
    worktrees.cleanUp();
  }

  const text =
    [
      `verify-build, ${environment}`,
      ...results.flatMap((result) => ['', ...reportLines(result)]),
    ].join('\n') + '\n';
  console.log(`\n${text}`);
  if (options.report) writeReport(options.report, results, text);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\`\`\`\n${text}\`\`\`\n`);

  if (failed) process.exit(2);
  if (results.some((result) => result.problems.length > 0)) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();

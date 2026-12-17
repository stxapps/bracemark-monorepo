/**
 * `verify-build.mjs`, pinned — the parts that need no network, no git and no build.
 *
 *   npm run test:verify-build
 *
 * NOT part of `npm run test`, for the reason `tools/cloudfront/rewrite-url.test.mjs`
 * gives: `tools/` is not a project in the graph (docs/testing.md, _outside the two
 * runners_).
 *
 * The check's worst failure is a silent PASS: a file it never compared, or a
 * difference it read past. So what is pinned is the reading — the zip reader
 * refusing what it cannot read, the URL mapping agreeing with the CloudFront
 * function it inverts, the manifest comparison ignoring only the store's keys.
 *
 * WHAT THIS CANNOT CATCH: whether a real store or host serves what these
 * functions expect. The script's own run against them is that test.
 */

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

import {
  buildEnv,
  compareExtension,
  describeDifference,
  listFiles,
  parseStoreIds,
  readZip,
  sameManifest,
  stripCrxHeader,
  urlPathFor,
} from './verify-build.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** A minimal zip writer: stored or deflated entries, enough to feed readZip. */
function makeZip(files, { method = 8 } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    const packed = method === 8 ? deflateRawSync(data) : data;
    const nameBytes = Buffer.from(name, 'utf8');
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc32(data), 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc32(data), 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, packed);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

describe('readZip', () => {
  it('reads deflated and stored entries', () => {
    for (const method of [0, 8]) {
      const files = readZip(
        makeZip({ 'manifest.json': '{"a":1}', 'x/y.js': 'console.log(1)' }, { method }),
      );
      assert.deepEqual([...files.keys()], ['manifest.json', 'x/y.js']);
      assert.equal(files.get('x/y.js').toString(), 'console.log(1)');
    }
  });

  it('refuses a corrupted entry rather than returning it', () => {
    const zip = makeZip({ 'a.js': 'hello hello hello' }, { method: 0 });
    zip[30 + 'a.js'.length] ^= 0xff;
    assert.throws(() => readZip(zip), /CRC/);
  });

  it('refuses something that is not a zip', () => {
    assert.throws(() => readZip(Buffer.from('not a zip at all, not even close')), /not a zip/);
  });
});

describe('stripCrxHeader', () => {
  it('finds the zip behind a CRX3 header', () => {
    const zip = makeZip({ 'manifest.json': '{}' });
    const header = Buffer.from('signed header bytes');
    const prefix = Buffer.alloc(12);
    prefix.write('Cr24', 0, 'latin1');
    prefix.writeUInt32LE(3, 4);
    prefix.writeUInt32LE(header.length, 8);
    assert.deepEqual(
      [...readZip(stripCrxHeader(Buffer.concat([prefix, header, zip]))).keys()],
      ['manifest.json'],
    );
  });

  it('passes a plain zip through', () => {
    const zip = makeZip({ a: 'b' });
    assert.equal(stripCrxHeader(zip).length, zip.length);
  });
});

describe('urlPathFor', () => {
  // The inverse of the CloudFront function, checked against the function itself:
  // the URL this script fetches must be rewritten to exactly the file it means.
  const source = readFileSync(join(REPO_ROOT, 'tools/cloudfront/rewrite-url.js'), 'utf8');
  const handler = new Function(`'use strict';\n${source}\nreturn handler;`)();
  const files = [
    'index.html',
    'links.html',
    'settings/about.html',
    '404.html',
    'sw.js',
    'build.json',
    'links.txt',
    'settings/about/__next.!KGFwcCk.settings.$d$section.__PAGE__.txt',
    '_next/static/chunks/0a1b.js',
    '.well-known/apple-developer-merchantid-domain-association',
  ];
  for (const file of files) {
    it(`${file} is fetched at a URL the CDN serves it from`, () => {
      const url = new URL(urlPathFor(file), 'https://app.bracemark.com');
      const result = handler({
        request: { uri: url.pathname, querystring: {}, headers: { host: { value: url.host } } },
      });
      assert.equal(result.statusCode, undefined, `${url.pathname} redirects instead of serving`);
      assert.equal(decodeURIComponent(result.uri), `/${file}`);
    });
  }
});

describe('listFiles', () => {
  it('lists nested and dot files, sorted and /-separated, without .DS_Store', () => {
    const root = mkdtempSync(join(tmpdir(), 'verify-build-test-'));
    try {
      for (const file of ['b.html', 'a/c.txt', '.well-known/x', '.DS_Store', 'a/.DS_Store']) {
        mkdirSync(dirname(join(root, file)), { recursive: true });
        writeFileSync(join(root, file), file);
      }
      assert.deepEqual(listFiles(root), ['.well-known/x', 'a/c.txt', 'b.html']);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('sameManifest', () => {
  const ours = Buffer.from('{"name":"B","version":"1.3.2","permissions":["storage"]}');
  it('ignores key order, layout and the keys the store adds', () => {
    const theirs = Buffer.from(
      '{\n  "version": "1.3.2",\n  "update_url": "https://clients2.google.com/service/update2/crx",\n  "permissions": ["storage"],\n  "name": "B"\n}',
    );
    assert.equal(sameManifest(ours, theirs, ['update_url']), true);
  });
  it('still sees any other change', () => {
    assert.equal(
      sameManifest(ours, Buffer.from('{"name":"B","version":"1.3.2","permissions":["tabs"]}'), [
        'update_url',
      ]),
      false,
    );
    assert.equal(
      sameManifest(
        ours,
        Buffer.from('{"name":"B","version":"1.3.2","permissions":["storage"],"x":1}'),
        ['update_url'],
      ),
      false,
    );
  });
  it('does not ignore update_url where the store does not add one', () => {
    const theirs = Buffer.from(
      '{"name":"B","version":"1.3.2","permissions":["storage"],"update_url":"x"}',
    );
    assert.equal(sameManifest(ours, theirs, []), false);
  });
});

describe('compareExtension', () => {
  const store = { signatureDir: '_metadata/', storeManifestKeys: ['update_url'] };
  const manifest = Buffer.from('{"version":"1"}');
  it('passes a package that differs only by the signature folder and update_url', () => {
    const rebuild = new Map([
      ['manifest.json', manifest],
      ['a.js', Buffer.from('a')],
    ]);
    const live = new Map([
      ['manifest.json', Buffer.from('{"version":"1","update_url":"u"}')],
      ['a.js', Buffer.from('a')],
      ['_metadata/verified_contents.json', Buffer.from('sig')],
    ]);
    assert.deepEqual(compareExtension(rebuild, live, store), []);
  });
  it('reports a file on one side only, and a changed one', () => {
    const rebuild = new Map([
      ['manifest.json', manifest],
      ['a.js', Buffer.from('a')],
      ['b.js', Buffer.from('b')],
    ]);
    const live = new Map([
      ['manifest.json', manifest],
      ['a.js', Buffer.from('A')],
      ['c.js', Buffer.from('c')],
    ]);
    assert.deepEqual(
      compareExtension(rebuild, live, store).map(({ file, problem }) => `${file}: ${problem}`),
      ['a.js: differs', 'b.js: only in the rebuild', 'c.js: only in the store package'],
    );
  });
});

describe('describeDifference', () => {
  it('names the offset and shows the text around it', () => {
    const lines = describeDifference(
      Buffer.from('<html data-build="x">'),
      Buffer.from('<html data-build="y">'),
    );
    assert.match(lines[0], /first difference at byte 18/);
    assert.match(lines[1], /rebuild: .*data-build=\\"x/);
    assert.match(lines[2], /live: .*data-build=\\"y/);
  });
  it('shows no text for binary content', () => {
    assert.equal(
      describeDifference(Buffer.from([0xff, 0xfe, 1]), Buffer.from([0xff, 0xfe, 2])).length,
      1,
    );
  });
});

describe('buildEnv', () => {
  it('drops what could change the bundle, keeps the rest, and adds the supplied id', () => {
    const env = buildEnv(
      {
        PATH: '/bin',
        HOME: '/home/x',
        NEXT_PUBLIC_API_URL: 'https://api.dryrunbase.com',
        WXT_PUBLIC_API_URL: 'x',
        VITE_X: 'x',
        NX_SKIP_NX_CACHE: 'false',
        BRACEMARK_NONPROD_RELEASE: '1',
        NODE_ENV: 'development',
        BUILD_ID: 'stale',
        CI: 'true',
      },
      { BUILD_ID: 'live' },
    );
    assert.equal(env.PATH, '/bin');
    assert.equal(env.HOME, '/home/x');
    assert.equal(env.BUILD_ID, 'live');
    for (const key of [
      'NEXT_PUBLIC_API_URL',
      'WXT_PUBLIC_API_URL',
      'VITE_X',
      'NX_SKIP_NX_CACHE',
      'BRACEMARK_NONPROD_RELEASE',
      'NODE_ENV',
      'CI',
    ]) {
      assert.equal(key in env, false, key);
    }
    assert.equal(env.NX_DAEMON, 'false');
  });
});

describe('parseStoreIds', () => {
  it('reads all three from the real listing constants', () => {
    const ids = parseStoreIds(
      readFileSync(join(REPO_ROOT, 'packages/shared/src/stores/listings.ts'), 'utf8'),
    );
    assert.match(ids.chrome, /^[a-p]{32}$/);
    assert.match(ids.edge, /^[a-p]{32}$/);
    assert.match(ids.firefox, /^[a-z0-9-]+$/);
  });
  it('throws rather than guessing when a listing moves', () => {
    assert.throws(() => parseStoreIds('export const X = 1;'), /Chrome Web Store id/);
  });
});

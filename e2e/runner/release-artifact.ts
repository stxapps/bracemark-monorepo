import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { type NativePlatform } from './cli';
import { STAGING_ORIGINS } from './environment';
import { capture } from './process';

export interface ReleaseReceipt {
  schemaVersion: 1;
  environment: 'staging';
  configuration: 'Release';
  platform: NativePlatform;
  artifact: string;
  sha256: string;
  api: string;
  site: string;
  builtAt: string;
  checkout: { commit: string; dirty: boolean };
  mapping?: { path: string; sha256: string };
  // `--probe`: built with EXPO_PUBLIC_MEASURE_STALLS=1, for the measure runners'
  // `--staging` (docs/e2e.md, _the render leg_). The e2e suite never picks one up by
  // default: the probe draws controls of its own over the app.
  probe?: true;
}

export function assertStagingBundle(bundle: Uint8Array): void {
  const text = Buffer.from(bundle).toString('latin1');
  if (!text.includes(STAGING_ORIGINS.api) || !text.includes(STAGING_ORIGINS.site)) {
    throw new Error('embedded release bundle does not name the staging API and marketing site');
  }
  if (text.includes('https://api.bracemark.com') || text.includes('http://localhost:8787')) {
    throw new Error('embedded release bundle still names a production or local API');
  }
}

// The probe is compiled in only under EXPO_PUBLIC_MEASURE_STALLS=1, and its
// readout's testID is the string the runners read it by (measure/native.ts).
export function assertProbeBundle(bundle: Uint8Array): void {
  if (!Buffer.from(bundle).toString('latin1').includes('measure-stall-reading')) {
    throw new Error('embedded release bundle carries no stall probe (measure-stall-reading)');
  }
}

export async function assertIosSimulatorSigning(artifact: string): Promise<void> {
  // An unsigned simulator app can launch but SecureStore fails with -34018.
  // Verify the app and nested extension/frameworks before issuing a receipt or
  // admitting a run. Xcode supplies the simulator entitlements when signing.
  await capture('codesign', ['--verify', '--deep', '--strict', artifact], {
    timeoutMs: 30_000,
  });
}

// Hash the entire app, including embedded frameworks and share extension, with
// sorted relative names and symlink targets. Installation paths do not affect it.
export async function artifactHash(path: string): Promise<string> {
  const hash = createHash('sha256');
  const root = await lstat(path);
  if (root.isFile()) return hash.update(await readFile(path)).digest('hex');
  if (!root.isDirectory())
    throw new Error('release artifact must be an APK file or .app directory');
  async function walk(directory: string): Promise<void> {
    for (const name of (await readdir(directory)).sort()) {
      const child = join(directory, name);
      const stat = await lstat(child);
      hash.update(JSON.stringify(relative(path, child)));
      if (stat.isSymbolicLink()) hash.update(`link:${await readlink(child)}`);
      else if (stat.isDirectory()) {
        hash.update('directory');
        await walk(child);
      } else if (stat.isFile()) {
        hash.update(`file:${stat.size}:`);
        hash.update(await readFile(child));
      } else throw new Error(`unsupported release artifact entry: ${child}`);
    }
  }
  await walk(path);
  return hash.digest('hex');
}

function receiptFile(receiptPath: string, value: unknown): string {
  if (typeof value !== 'string' || !value || isAbsolute(value)) {
    throw new Error('receipt artifact paths must be relative to the receipt');
  }
  const root = dirname(resolve(receiptPath));
  const file = resolve(root, value);
  if (relative(root, file).startsWith('..'))
    throw new Error('receipt artifact escapes its directory');
  return file;
}

export async function readReleaseReceipt(
  path: string,
  platform: NativePlatform,
): Promise<{ receipt: ReleaseReceipt; artifact: string }> {
  const receipt = JSON.parse(await readFile(path, 'utf8')) as ReleaseReceipt;
  if (
    receipt.schemaVersion !== 1 ||
    receipt.environment !== 'staging' ||
    receipt.configuration !== 'Release' ||
    receipt.platform !== platform ||
    receipt.api !== STAGING_ORIGINS.api ||
    receipt.site !== STAGING_ORIGINS.site ||
    !/^[a-f0-9]{64}$/.test(receipt.sha256) ||
    !receipt.checkout?.commit ||
    !receipt.builtAt
  )
    throw new Error('invalid staging Release receipt; build with build-release:staging');
  const artifact = receiptFile(path, receipt.artifact);
  if (!artifact.endsWith(platform === 'android' ? '.apk' : '.app')) {
    throw new Error('release artifact has the wrong platform format');
  }
  if ((await artifactHash(artifact)) !== receipt.sha256)
    throw new Error('release artifact hash changed');
  if (platform === 'android') {
    if (!receipt.mapping) throw new Error('Android release receipt is missing its R8 mapping');
    const mapping = receiptFile(path, receipt.mapping.path);
    if ((await artifactHash(mapping)) !== receipt.mapping.sha256)
      throw new Error('R8 mapping hash changed');
    if (!(await readFile(mapping, 'utf8')).includes('# compiler: R8')) {
      throw new Error('mapping does not identify the R8 compiler');
    }
  }
  return { receipt, artifact };
}

// The receipt a staging run uses when none is named: the newest build of that
// platform under `releasesDir` (`.artifacts/releases`, one directory per
// build-release:staging run). Defaulting it cannot pass a wrong build — the
// preflight below still hashes the installed app against whichever receipt this
// returns — it only saves copying a path out of the build's output.
//
// A probe build (`probe: true`) is a separate line: the suite takes the newest
// build without the probe, the measure runners' `--staging` the newest with it.
export async function latestReleaseReceipt(
  releasesDir: string,
  platform: NativePlatform,
  { probe = false }: { probe?: boolean } = {},
): Promise<string> {
  const builds = await readdir(releasesDir).catch(() => [] as string[]);
  let latest: { path: string; builtAt: string } | undefined;
  for (const build of builds) {
    const path = join(releasesDir, build, 'release.json');
    const receipt = await readFile(path, 'utf8')
      .then((text) => JSON.parse(text) as Partial<ReleaseReceipt>)
      .catch(() => undefined);
    if (receipt?.platform !== platform || typeof receipt.builtAt !== 'string') continue;
    if ((receipt.probe === true) !== probe) continue;
    if (!latest || receipt.builtAt > latest.builtAt) latest = { path, builtAt: receipt.builtAt };
  }
  if (!latest) {
    throw new Error(
      `no staging Release receipt for ${platform}${probe ? ' with the probe' : ''} under ${releasesDir}. ` +
        `Build one with \`npm run e2e:build:${platform}:staging${probe ? ' -- --probe' : ''}\`, install the artifact it ` +
        'prints, and retry — or pass --release-receipt <release.json>.',
    );
  }
  return latest.path;
}

export async function assertInstalledRelease(options: {
  receiptPath: string;
  platform: NativePlatform;
  deviceId: string;
  installPath: string;
  workDir: string;
}): Promise<ReleaseReceipt> {
  const { receipt } = await readReleaseReceipt(options.receiptPath, options.platform);
  let installed = options.installPath;
  if (options.platform === 'android') {
    const dump = (
      await capture(
        'adb',
        ['-s', options.deviceId, 'shell', 'dumpsys', 'package', 'com.bracemark.app'],
        { timeoutMs: 15_000 },
      )
    ).stdout;
    if (/\bDEBUGGABLE\b/.test(dump))
      throw new Error('installed Android app is debuggable, not Release');
    // APKs are publicly readable; run-as (which release refuses) is unnecessary.
    installed = join(options.workDir, 'installed.apk');
    await capture('adb', ['-s', options.deviceId, 'pull', options.installPath, installed], {
      timeoutMs: 90_000,
    });
  }
  if ((await artifactHash(installed)) !== receipt.sha256) {
    throw new Error(
      'installed app differs from the staging Release artifact; install that artifact first',
    );
  }
  if (options.platform === 'ios') await assertIosSimulatorSigning(installed);
  return receipt;
}

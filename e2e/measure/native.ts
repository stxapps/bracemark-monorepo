import { type ChildProcess, spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { E2E_ROOT } from '../paths';
import { type NativePlatform } from '../runner/cli';
import { deviceWidth } from '../runner/device';
import { findNodes, parseHierarchy, screenBox } from '../runner/hierarchy';
import { maestro, maestroHierarchy } from '../runner/lib';
import { capture } from '../runner/process';
import {
  assertInstalledRelease,
  latestReleaseReceipt,
  type ReleaseReceipt,
} from '../runner/release-artifact';
import { assertPortFree } from '../runner/stack';
import { type E2EWidth, widthOf } from '../runner/width';
import { API_URL, SITE_URL } from '../web/fixtures/env';
import { simulatorDisplay } from './blank-video';

// What the native measurement runners share — measure/data-mobile.ts (the data
// path) and measure/render-mobile.ts (the links list): the bundle they measure,
// the device checks, and the one instrument, read back off the screen.
//
// THE INSTRUMENT is expo-react's stall probe (lib/stall-probe.ts): a 16 ms timer
// whose lateness is the JS thread's blocking, windowed by whatever the leg
// measures, and rendered as `measure-stall-reading` text that `readProbe` reads
// off the accessibility tree. It is compiled in only when the bundle is built
// with EXPO_PUBLIC_MEASURE_STALLS=1, which `startMetro` sets.
//
// A PRODUCTION BUNDLE ON THE DEVELOPMENT CLIENT, and why not a release build. A
// release build bakes its api origin, and against localhost it is unsupported
// (docs/env-files.md, _bracemark-expo_: Android refuses cleartext) — the only
// release build that could run this is a staging one, which would push tens of
// thousands of links into a deployed tier. So the installed dev client loads a
// bundle Metro serves with `--no-dev --minify`: __DEV__ off, React's production
// build, Hermes, minified — the JS a release build runs. Only the native shell is
// the debug one, and the probe measures the JS THREAD — which is not quite "JS":
// React Native's commit (Fabric's `completeRoot`: shadow-tree diff and Yoga
// layout) is C++ that runs on that thread, and the debug shell builds it
// unoptimized. A leg dominated by commits (the render leg's scroll and rail)
// therefore reads high against a release build; the data path, which is
// interpreted JS, barely moves. Compare runs with runs on one build.
//
// `--staging` (the render and data legs) is the exception that does not push: a
// staging Release build with the probe (build-release:staging `--probe`), signed
// in to a seed account that already exists on staging, with nothing restored and
// no import run (assertStagingProbeBuild, below).
//
// ⚠ `--no-dev` MAKES METRO LOAD `.env.production`, which names the PRODUCTION
// api. The origins are pinned in Metro's own environment (an exported variable
// outranks every env file), and the served bundle is checked before anything
// runs: it must name the local api and no deployed one.
//
// A SIMULATOR IS NOT A PHONE. The iOS simulator and an Apple-silicon emulator
// run at the Mac's speed and there is no CPU throttle for either. Every leg
// records the probe's calibration — fixed work timed on this device's Hermes —
// which is what makes readings from different devices comparable; for true phone
// numbers, run against a physical Android phone over USB (`adb reverse` reaches
// the local stack exactly as it does from the emulator).

export const EXPO_ROOT = join(E2E_ROOT, '..', 'apps', 'bracemark-expo');
export const APP_ID = 'com.bracemark.app';
export const METRO_URL = 'http://localhost:8081';
// mobile/flows/subflows/cold-launch.yaml's default, passed explicitly.
const DEV_CLIENT_LINK =
  'bracemark://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081%2F%3FdisableOnboarding%3D1';
const DEPLOYED_APIS = ['https://api.bracemark.com', 'https://api.dryrunbase.com'];
export const FLOWS = join(E2E_ROOT, 'measure', 'flows');

// Polling the Data card for a settled sync (see waitForSync below).
const SYNC_TIMEOUT_MS = 30 * 60 * 1000;
const SETTLED_POLLS = 3;

export interface DeviceOptions {
  platform: NativePlatform;
  deviceId: string;
  // An installed Release build: it embeds its bundle, so cold-launch.yaml launches
  // it instead of opening the development client's link.
  release?: boolean;
}

export interface StallReading {
  label: string;
  wallMs: number;
  longestMs: number;
  blockingMs: number;
  stalls: number;
  // Absent from a bundle built before the probe counted frames.
  droppedFrames?: number;
  // Absent from a bundle built before the probe kept them: the gaps seen, and
  // how many were [on time, 1, 2, 3+] frames late (expo-react lib/stall-probe.ts).
  ticks?: number;
  lateness?: [number, number, number, number];
  // A search window's: the view change to its rows shown, in the app.
  answerMs?: number;
}

export interface StallCalibration {
  iterations: number;
  workMs: number;
  probeMs: number;
}

export async function flow(
  name: string,
  options: DeviceOptions,
  env: Record<string, string> = {},
): Promise<void> {
  await maestro(join(FLOWS, name), {
    platform: options.platform,
    deviceId: options.deviceId,
    env: {
      EXPO_DEV_CLIENT_LINK: DEV_CLIENT_LINK,
      ...(options.release ? { E2E_BUILD_VARIANT: 'release' } : {}),
      ...env,
    },
  });
}

// A wiped sign-in on Android that types through adb, ending on Settings → Data
// as flows/sign-in-settle.yaml does: Maestro opens the form and submits it, and
// `adb shell input text` types each field in one command. Maestro's `inputText`
// goes a character at a time (~0.16 s each, docs/e2e.md, _scale, loading and
// offline_), and on a Galaxy S23 with Samsung Keyboard it stopped after 12
// characters and its driver died at the 120 s deadline, every run (2026-12-02).
export async function signInByAdb(
  options: DeviceOptions,
  credentials: { username: string; password: string },
  // Which way open-settings.yaml reaches Settings: `wide` or `narrow`.
  width: string,
): Promise<void> {
  if (options.platform !== 'android') throw new Error('signInByAdb is Android-only');
  await flow('sign-in-open.yaml', options);
  await typeByAdb(options.deviceId, credentials.username);
  await flow('sign-in-password.yaml', options, { USERNAME: credentials.username });
  await typeByAdb(options.deviceId, credentials.password);
  await flow('sign-in-submit.yaml', options, { E2E_WIDTH: width });
}

// `input text` goes through the device shell, which would read `$`, quotes,
// spaces and `%` (its own escape for a space) as more than text. The accounts
// here are [a-zA-Z0-9_] usernames and base64url passwords (web/fixtures/
// account.ts), which need none of that; anything else is refused, not mangled.
export async function typeByAdb(deviceId: string, text: string): Promise<void> {
  if (!/^[A-Za-z0-9_-]+$/.test(text)) {
    throw new Error('typeByAdb types [A-Za-z0-9_-] only; this text needs escaping');
  }
  await capture('adb', ['-s', deviceId, 'shell', 'input', 'text', text], { timeoutMs: 15_000 });
}

// The readout the flow stopped on, parsed — and the calibration held to the
// same bar as web's: nothing below is believed unless the probe saw the known
// stall (main-thread.ts, `calibrate`, for why that is not a formality).
export async function readProbe(
  options: DeviceOptions,
  label: string,
): Promise<{ reading: StallReading; calibration: StallCalibration }> {
  const root = parseHierarchy(await maestroHierarchy(options));
  const nodes = findNodes(
    root,
    (attributes) => attributes['resource-id'] === 'measure-stall-reading',
  );
  const texts = nodes
    .map((node) => node.attributes?.text || node.attributes?.accessibilityText)
    .filter((text): text is string => Boolean(text));
  if (texts.length === 0)
    throw new Error('no measure-stall-reading on screen — was the bundle built with the probe?');
  // More than one readout can be in the tree: Settings draws one, and the links
  // screen it covers keeps its own. Every one renders the same probe state, but a
  // covered screen may not re-render, so the readout with this leg's label wins;
  // with none, the first is what the error below reports.
  type Probe = { calibration?: StallCalibration; last?: StallReading };
  const parsed = texts.map((text) => ({ text, probe: JSON.parse(text) as Probe }));
  const { text, probe } = parsed.find((entry) => entry.probe.last?.label === label) ?? parsed[0];
  if (!probe.last || probe.last.label !== label) {
    throw new Error(`the reading on screen is not this ${label}'s: ${text}`);
  }
  const calibration = probe.calibration;
  if (!calibration)
    throw new Error('the probe has no calibration yet — it runs 1.5 s after launch');
  if (calibration.workMs < 50 || calibration.probeMs < calibration.workMs * 0.75) {
    throw new Error(
      `the probe missed its own calibration stall (work ${calibration.workMs} ms, ` +
        `seen ${calibration.probeMs} ms) — every reading would be a false low`,
    );
  }
  const dropped =
    (probe.last.droppedFrames === undefined ? '' : `, ${probe.last.droppedFrames} dropped frames`) +
    (probe.last.answerMs === undefined ? '' : `, answered in ${probe.last.answerMs} ms`);
  console.log(
    `  longest ${probe.last.longestMs} ms, blocking ${probe.last.blockingMs} ms, ` +
      `${probe.last.stalls} stalls${dropped} ` +
      `(calibration ${calibration.workMs} ms, seen ${calibration.probeMs} ms)`,
  );
  return { reading: probe.last, calibration };
}

// The Data card settled: nothing waiting and "Last synced", three polls in a row
// — seed/steps.ts `waitForSync`'s rule, for its reason (either half can read
// settled for a moment before the first live read lands).
// Resolves with how long the sync took to be SEEN settled: from the call to the
// return of the first poll in the settled run, so an upper bound one poll late.
// ⚠ Not the time to the last of the three: each poll is a Maestro hierarchy dump,
// 8–12 s apiece on an iOS simulator with a 1,000-link list mounted, so the
// confirmation alone is ~35–45 s whatever the sync did. On 2026-12-21 that was
// the whole iOS 26.5 "pull" (its sync cycle took 10 s) and most of iOS 27's
// (docs/e2e.md, **the sign-in pull is slower on iOS 27**).
export async function waitForSync(options: DeviceOptions): Promise<number> {
  const started = Date.now();
  const deadline = started + SYNC_TIMEOUT_MS;
  let settled = 0;
  let settledAt = 0;
  let lastReport = '';
  let offScreen = 0;
  while (Date.now() < deadline) {
    const root = parseHierarchy(await maestroHierarchy(options));
    // ⚠ Both callers leave the device on Settings → Data, so a hierarchy without
    // its Export row means the app is no longer in front, and nothing here will
    // bring it back. On 2026-12-10 the iPhone simulator's SpringBoard restarted
    // just after the sign-in (SafariViewService had crashed), which put the app
    // in the background and this loop read the home screen as "syncing" for its
    // whole 30 minutes. Three polls, for a sheet passing over the screen.
    if (findNodes(root, (attributes) => attributes['resource-id'] === 'export-data-open').length) {
      offScreen = 0;
    } else if (++offScreen >= SETTLED_POLLS) {
      throw new Error(
        'waiting for the sync, the Data screen left the foreground (the app was ' +
          'backgrounded, killed, or covered); re-run, and see the device if it repeats',
      );
    }
    const texts = findNodes(root, () => true).map(
      (node) => `${node.attributes?.text ?? ''} ${node.attributes?.accessibilityText ?? ''}`,
    );
    const pending = texts.find((text) => /\d+ changes? waiting to sync/.test(text));
    const synced = texts.some((text) => /Last synced/.test(text));
    if (!pending && synced) {
      if (settled === 0) settledAt = Date.now();
      if (++settled >= SETTLED_POLLS) return settledAt - started;
    } else {
      settled = 0;
      const report = pending?.match(/\d+ changes? waiting to sync/)?.[0] ?? 'syncing';
      if (report !== lastReport) console.log(`  ${report}`);
      lastReport = report;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  throw new Error(`the restore did not sync within ${SYNC_TIMEOUT_MS / 60_000} minutes`);
}

// --- Metro, serving the production bundle ---------------------------------------------

// `minify: false` keeps function names for a CPU profile (hermes-profile.ts) and
// costs nothing measurable (_finding what owns a native stall_, below).
export async function startMetro(
  platform: NativePlatform,
  runDir: string,
  { minify = true }: { minify?: boolean } = {},
): Promise<{ stop(): Promise<void> }> {
  await assertPortFree(METRO_URL, 'Metro (this run serves its own production bundle)');
  const log = createWriteStream(join(runDir, 'metro.log'));
  const child: ChildProcess = spawn(
    'npx',
    ['expo', 'start', '--no-dev', ...(minify ? ['--minify'] : []), '--port', '8081'],
    {
      cwd: EXPO_ROOT,
      // Its own process group, so stopping it takes Metro's workers too.
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CI: '1',
        // See ⚠ above: these outrank .env.production, which --no-dev loads.
        // --no-dev is production mode, so metro.config.js's production guard
        // refuses a local URL without this.
        BRACEMARK_NONPROD_RELEASE: '1',
        EXPO_PUBLIC_API_URL: API_URL,
        EXPO_PUBLIC_SITE_URL: SITE_URL,
        EXPO_PUBLIC_MEASURE_STALLS: '1',
      },
    },
  );
  child.stdout?.pipe(log);
  child.stderr?.pipe(log);
  const stop = async () => {
    if (child.pid !== undefined && child.exitCode === null) {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        // Already gone.
      }
    }
    await new Promise<void>((resolve) => log.end(() => resolve()));
  };

  try {
    const deadline = Date.now() + 120_000;
    for (;;) {
      try {
        await fetch(`${METRO_URL}/status`);
        break;
      } catch {
        if (Date.now() > deadline) throw new Error('Metro did not start within 2 minutes');
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
    await assertMeasurementBundle(platform, minify);
    return { stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

// Fetch the bundle the device is about to load — which also warms Metro's cache
// for it — and refuse to run unless it is the build this run needs.
async function assertMeasurementBundle(platform: NativePlatform, minify: boolean): Promise<void> {
  const manifest = (await (
    await fetch(METRO_URL, {
      headers: { 'expo-platform': platform, accept: 'application/expo+json,application/json' },
    })
  ).json()) as { launchAsset?: { url?: string } };
  const url = manifest.launchAsset?.url;
  if (!url) throw new Error('Metro served no launch asset');
  if (!url.includes('dev=false') || url.includes('minify=true') !== minify) {
    throw new Error(`Metro is not serving a production bundle: ${url}`);
  }
  console.log('building the production bundle…');
  const bundle = await (await fetch(url)).text();
  const deployed = DEPLOYED_APIS.find((origin) => bundle.includes(origin));
  if (deployed) throw new Error(`the bundle names ${deployed} — refusing to run against it`);
  if (!bundle.includes(API_URL)) throw new Error(`the bundle does not name ${API_URL}`);
  // No check for the probe here: its readout's testID is in every bundle, with
  // the probe or without, so a bundle check passed on 2026-12-10 while a cached
  // transform kept the probe from starting (metro.config.js, _the transform
  // cache_). readProbe is the check: it fails a window unless the probe has its
  // calibration, which only a started probe has.
}

// --- the device ---------------------------------------------------------------------

export async function assertInstalled(options: DeviceOptions): Promise<void> {
  const installed =
    options.platform === 'ios'
      ? await capture('xcrun', ['simctl', 'get_app_container', options.deviceId, APP_ID], {
          allowFailure: true,
        })
      : await capture('adb', ['-s', options.deviceId, 'shell', 'pm', 'path', APP_ID], {
          allowFailure: true,
        });
  if (!installed.stdout.trim()) {
    throw new Error(
      `${APP_ID} is not installed on ${options.deviceId} — install a development build ` +
        '(`npm run expo:ios` / `npm run expo:android`) from this checkout first',
    );
  }
}

// The emulator (or a phone over USB) reaches the Mac's localhost through these —
// `npm run expo:android:reverse`'s three, idempotent.
export async function reversePorts(deviceId: string): Promise<void> {
  for (const port of ['8081', '8787', '8788']) {
    await capture('adb', ['-s', deviceId, 'reverse', `tcp:${port}`, `tcp:${port}`]);
  }
}

// Hold an Android display at its highest refresh rate for a run, and hand back
// how to let it go. React Native fires the probe's timer from the display's frame
// callback, so a display that slows down when nothing moves slows the timer with
// it, and the probe reads the display, not the JS thread. A Galaxy S23 with
// Motion smoothness on Adaptive sat at 10–30 Hz in an idle window and read about
// 1,030 dropped frames and 24 stalls, one of 2.4 s; held at 120 Hz the same window
// read 0 and 0 (docs/e2e.md, _the render leg_, **the idle window**). The keys
// are AOSP's `min_refresh_rate` and `peak_refresh_rate`; each is put back as it
// was, deleted where it was unset. An emulator's fixed 60 Hz makes this a no-op.
export async function holdRefreshRate(
  deviceId: string,
): Promise<{ hz: number; release(): Promise<void> }> {
  const adb = (args: string[]) =>
    capture('adb', ['-s', deviceId, 'shell', ...args], { timeoutMs: 15_000 });
  const display = (await adb(['dumpsys', 'display'])).stdout;
  // `supportedRefreshRates [60.0, 120.0]` where the build prints it (the S23, the
  // AVDs); otherwise the display's modes, `supportedModes [{… fps=60.000004 …}]` —
  // a Lenovo Tab M10 Plus (3rd gen) on Android 13 prints only that, one 60 Hz mode.
  const listed = /supportedRefreshRates \[([^\]]*)\]/.exec(display)?.[1]?.split(',');
  const rates = listed ?? [...display.matchAll(/\bfps=([\d.]+)/g)].map((match) => match[1] ?? '');
  const hz = Math.max(...rates.map((rate) => Math.round(Number(rate))));
  if (!Number.isFinite(hz) || hz <= 0)
    throw new Error('no supportedRefreshRates in dumpsys display');
  const keys = ['min_refresh_rate', 'peak_refresh_rate'];
  const before = await Promise.all(
    keys.map(async (key) => (await adb(['settings', 'get', 'system', key])).stdout.trim()),
  );
  for (const key of keys) await adb(['settings', 'put', 'system', key, `${hz}.0`]);
  return {
    hz,
    async release() {
      for (const [i, key] of keys.entries()) {
        const value = before[i];
        await (value === 'null' || value === ''
          ? adb(['settings', 'delete', 'system', key])
          : adb(['settings', 'put', 'system', key, value]));
      }
    },
  };
}

// The width the app is laid out at, for a measure run — and, on the iPhone Duo,
// the refusal of a posture Maestro cannot drive.
//
// runner/device.ts reads a simulator's width from its device type, which names
// one screen. ⚠ THE iPHONE DUO HAS TWO, and Maestro can drive only the outer.
// Half open or open, the lit screen is the inner one (669 × 951 pt), and Maestro
// reports it through a frame offset from the outer screen's — `[-203,-273]
// [466,678]` — whichever way up it is held: a `tapOn` reports COMPLETED and
// lands nowhere, so a leg would wait out its whole budget on a view that never
// opened. Checked in all three postures, upright and sideways (Xcode 27.2,
// Maestro 2.8.0, 2026-12-18). A tap by hand in DeviceHub does land there. So a
// multi-screen simulator is measured folded, on the outer screen (466 pt,
// narrow), and refused otherwise. Every other device keeps runner/device.ts's
// upright width.
export async function windowWidth(options: DeviceOptions): Promise<E2EWidth> {
  if (options.platform === 'ios' && (await simulatorDisplay(options.deviceId)) !== undefined) {
    const screen = screenBox(parseHierarchy(await maestroHierarchy(options)));
    if (screen.left < 0 || screen.top < 0) {
      throw new Error(
        `Maestro sees this simulator’s lit screen at an offset frame (${screen.left},${screen.top}), ` +
          'which is the iPhone Duo half open or open: its taps would land nowhere. Fold it ' +
          'closed (the first posture button at the foot of DeviceHub’s window) and re-run',
      );
    }
    return widthOf(screen.right - screen.left);
  }
  return deviceWidth(options.platform, options.deviceId);
}

export async function describeDevice(options: DeviceOptions): Promise<string> {
  if (options.platform === 'android') {
    const model = await capture('adb', [
      '-s',
      options.deviceId,
      'shell',
      'getprop',
      'ro.product.model',
    ]);
    const release = await capture('adb', [
      '-s',
      options.deviceId,
      'shell',
      'getprop',
      'ro.build.version.release',
    ]);
    return `${model.stdout.trim()}, Android ${release.stdout.trim()} (${options.deviceId})`;
  }
  const list = await capture('xcrun', ['simctl', 'list', 'devices']);
  const line = list.stdout.split('\n').find((entry) => entry.includes(options.deviceId));
  return `${line?.trim() ?? options.deviceId} (simulator)`;
}

// A seed account's sign-in, from the gitignored e2e/credentials/accounts.json
// (docs/e2e.md, _seeding a dev account_), for the runners that sign in to an
// account that already exists instead of restoring one: the seed accounts exist
// on staging with the same passwords. Nothing here prints one.
export async function seedCredentials(
  key: string,
): Promise<{ username: string; password: string }> {
  const accounts = JSON.parse(
    await readFile(join(E2E_ROOT, 'credentials', 'accounts.json'), 'utf8'),
  ) as { key: string; username: string; password: string }[];
  const account = accounts.find((entry) => entry.key === key);
  if (!account) throw new Error(`no seed account ${key} in e2e/credentials/accounts.json`);
  return { username: account.username, password: account.password };
}

// Where the installed app lives, for assertInstalledRelease to hash: the
// simulator's app bundle, or the base APK's path on the Android device.
export async function installedAppPath(options: DeviceOptions): Promise<string> {
  if (options.platform === 'ios') {
    const container = await capture(
      'xcrun',
      ['simctl', 'get_app_container', options.deviceId, APP_ID, 'app'],
      { allowFailure: true },
    );
    const path = container.stdout.trim();
    if (!path) throw new Error(`${APP_ID} is not installed on ${options.deviceId}`);
    return path;
  }
  const path = (
    await capture('adb', ['-s', options.deviceId, 'shell', 'pm', 'path', APP_ID], {
      allowFailure: true,
    })
  ).stdout
    .trim()
    .split(/\r?\n/)[0];
  if (!path?.startsWith('package:')) {
    throw new Error(`${APP_ID} is not installed on ${options.deviceId}`);
  }
  return path.replace(/^package:/, '');
}

// `--staging`'s preflight, the render and data legs' both: the installed app
// hashed against a probe build's receipt (`receiptPath`, or the newest one under
// .artifacts/releases), as the suite's staging run checks its own, so a wrong
// build fails here and not in the first window.
export async function assertStagingProbeBuild(
  options: DeviceOptions,
  workDir: string,
  receiptPath?: string,
): Promise<ReleaseReceipt> {
  const path =
    receiptPath ??
    (await latestReleaseReceipt(join(E2E_ROOT, '.artifacts', 'releases'), options.platform, {
      probe: true,
    }));
  console.log(`staging Release receipt: ${path}`);
  const receipt = await assertInstalledRelease({
    receiptPath: path,
    platform: options.platform,
    deviceId: options.deviceId,
    installPath: await installedAppPath(options),
    workDir,
  });
  if (!receipt.probe) {
    throw new Error(
      `${path} is a build without the probe: \`npm run e2e:build:${options.platform}:staging -- --probe\``,
    );
  }
  return receipt;
}

// What a --staging run's results.json says it drove.
export function describeReceipt(receipt: ReleaseReceipt): string {
  const commit = receipt.checkout.commit.slice(0, 8) + (receipt.checkout.dirty ? '+dirty' : '');
  return `the staging Release build with the probe, ${commit}, built ${receipt.builtAt}`;
}

export async function checkout(): Promise<{ commit: string; dirty: boolean }> {
  const [commit, status] = await Promise.all([
    capture('git', ['rev-parse', 'HEAD'], { cwd: join(E2E_ROOT, '..') }),
    capture('git', ['status', '--porcelain'], { cwd: join(E2E_ROOT, '..') }),
  ]);
  return { commit: commit.stdout.trim(), dirty: status.stdout.trim().length > 0 };
}

export function seconds(ms: number): string {
  return `${(ms / 1000).toFixed(1)} s`;
}

// A fixed-width table, the way every measure runner prints one.
export function printTable(header: string[], rows: string[][]): void {
  const widths = header.map((title, column) =>
    Math.max(title.length, ...rows.map((row) => row[column].length)),
  );
  const line = (cells: string[]) =>
    cells.map((cell, column) => cell.padEnd(widths[column])).join('  ');
  console.log(`\n${line(header)}`);
  console.log(widths.map((width) => '-'.repeat(width)).join('  '));
  for (const row of rows) console.log(line(row));
}

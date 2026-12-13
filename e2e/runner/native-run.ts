import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

import { E2E_ROOT, runArtifactDir } from '../paths';
import { API_URL, EXTRACTOR_URL, SITE_URL, WEB_URL } from '../web/fixtures/env';
import { type NativeCliOptions, type NativePlatform } from './cli';
import { assertInstalledDevBuild } from './dev-build';
import {
  deviceWidth,
  googleAccountCount,
  iosFullScreenApps,
  resolveDevice,
  screenLockType,
} from './device';
import { lostDriverToStatusBarRace, readSpringBoardPid } from './driver-loss';
import { E2E_ENVIRONMENT, IS_STAGING } from './environment';
import {
  createRunId,
  maestro,
  maestroCommand,
  maestroHierarchy,
  type MaestroOptions,
  waitForApi,
  waitForHttp,
  writeJson,
} from './lib';
import { capture } from './process';
import { type E2ECase, readCaseRegistry } from './registry';
import {
  assertInstalledRelease,
  latestReleaseReceipt,
  type ReleaseReceipt,
} from './release-artifact';
import { assertOriginOwnedByRepo, assertStackOwnedByRepo } from './stack';
import { type E2EWidth, WIDTH_DEVICES } from './width';

const APP_ID = 'com.bracemark.app';
const REPO_ROOT = join(E2E_ROOT, '..');
// Twin of the fallback in mobile/flows/subflows/cold-launch.yaml; keep them in step.
const DEFAULT_DEV_CLIENT_LINK =
  'bracemark://expo-development-client/?url=http%3A%2F%2Flocalhost%3A8081%2F%3FdisableOnboarding%3D1';

export interface DeviceIdentity {
  id: string;
  name: string;
  model: string;
  osVersion: string;
}

interface AppIdentity {
  appId: string;
  version?: string;
  build?: string;
  installPath: string;
}

interface CaseResult {
  id: string;
  path: string;
  status: 'pending' | 'running' | 'passed' | 'failed';
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  error?: string;
  // Set when the first attempt never got a verdict because Maestro's driver died
  // under it; the fields above then describe the second attempt.
  driverLost?: { error: string; artifacts: string };
}

interface RunManifest {
  schemaVersion: 1;
  runId: string;
  kind: 'mobile' | 'contract' | 'visual';
  status: 'running' | 'passed' | 'failed';
  startedAt: string;
  finishedAt?: string;
  platform: NativePlatform;
  width: E2EWidth;
  device: DeviceIdentity;
  maestroVersion: string;
  app: AppIdentity;
  suite: string;
  filters: {
    cases: string[];
    includeTraits: string[];
    excludeTraits: string[];
    from?: string;
  };
  environment: 'local' | 'staging';
  buildVariant: 'debug' | 'release';
  release?: ReleaseReceipt;
  excludedCases: string[];
  devClientLink?: string;
  origins: { web: string; api: string; extractor: string; metro?: string };
  checkout: { root: string; commit: string; dirty: boolean };
  cases: CaseResult[];
}

// A case is one flow — its registered path — unless the runner hands `runCase`
// steps. A step is either a committed flow path, or a host-side action that runs
// BETWEEN flows and may return a flow it generated for the device to run next.
//
// Two things need that and nothing in a flow can do: a real touch gesture whose
// coordinates come from the screen (Maestro's `swipe` takes literal numbers only,
// validated at parse time, and its element-anchored form ends at the screen edge),
// and a wall-clock interval that IS the behaviour under test (the auto-relock
// grace window). Every assertion still lives in a committed flow; a host step only
// measures, waits, or synthesizes the gesture.
//
// A committed part can also be handed its own `env`, merged over the case's, for
// a part a case runs more than once with a different value each time (the
// visual run's settings sections).
export interface CaseStepContext {
  platform: NativePlatform;
  deviceId: string;
  // This case's artifact directory; generated flows are written under it.
  caseDir: string;
  // 1-based position of the step, for naming what it writes.
  index: number;
  // The device's accessibility hierarchy right now, as Maestro sees it.
  hierarchy(): Promise<string>;
}

export interface FlowStep {
  flow: string;
  env?: Record<string, string>;
}

export type CaseStep = string | FlowStep | ((context: CaseStepContext) => Promise<string | null>);

export interface NativeRun {
  runId: string;
  runDir: string;
  platform: NativePlatform;
  width: E2EWidth;
  deviceId: string;
  device: DeviceIdentity;
  devClientLink?: string;
  runCase(
    testCase: E2ECase,
    env?: Record<string, string>,
    secretValues?: string[],
    steps?: CaseStep[],
  ): Promise<void>;
  // True when a failed case lost its driver — to the iOS status-bar race, or to a
  // SpringBoard crash in the driver's XCTest layer — and has not yet been given its
  // one more attempt: its evidence is moved aside, and the
  // caller owes it a fresh run with a fresh account.
  setAsideLostDriver(testCase: E2ECase): Promise<boolean>;
  finish(status: 'passed' | 'failed'): Promise<void>;
}

function metroOrigin(devClientLink: string): string {
  const outer = new URL(devClientLink);
  if (outer.protocol !== 'bracemark:') {
    throw new Error(`EXPO_DEV_CLIENT_LINK must use bracemark:, got ${outer.protocol}`);
  }
  if (outer.hostname !== 'expo-development-client') {
    throw new Error('EXPO_DEV_CLIENT_LINK must target expo-development-client');
  }
  const innerValue = outer.searchParams.get('url');
  if (!innerValue) throw new Error('EXPO_DEV_CLIENT_LINK is missing its inner url');
  const inner = new URL(innerValue);
  if (inner.searchParams.get('disableOnboarding') !== '1') {
    throw new Error('EXPO_DEV_CLIENT_LINK must set disableOnboarding=1 on its inner url');
  }
  return inner.origin;
}

async function probeMetro(origin: string): Promise<void> {
  await assertOriginOwnedByRepo(origin, 'Metro', {
    required: true,
    start: 'Start it with `npm run expo:start`',
  });
  const response = await fetch(`${origin}/status`);
  const body = await response.text();
  if (!response.ok || !body.includes('packager-status:running')) {
    throw new Error(`Metro at ${origin} did not report packager-status:running`);
  }
}

// The app has to talk to the api this run provisions against, and nothing else
// here can tell when it does not. EXPO_PUBLIC_API_URL is fixed when Metro
// starts; on a wrong one the app still launches, Metro is still healthy, and
// every online flow dies at sign-in with no request in the api log — which reads
// as stale dev servers. The usual cause is the physical-device pair left
// uncommented in apps/bracemark-expo/.env.local (docs/device-testing.md, _one
// bundle, one set of origins_), which the iOS simulator survives and the Android
// emulator may not.
//
// So read the origin out of the bundle the device is about to load, which also
// warms Metro's cache for it. In a development bundle the app reads
// `process.env` through `expo/virtual/env`, and Expo's serializer defines it in
// a preamble — that definition is the value the app gets.
//
// ⚠ Not `bundle.includes(API_URL)`. A development bundle also carries the
// committed `.env.development` as a module of its own, so it names
// http://localhost:8787 whatever the app is actually using, and that test
// passes on the exact bundle this exists to refuse. For the same reason an
// unreadable preamble is an error, not a pass: an Expo that words it
// differently has to be met here, loudly, rather than waved through.
async function assertBundleNamesApi(origin: string, platform: NativePlatform): Promise<void> {
  const manifest = (await (
    await fetch(origin, {
      headers: { 'expo-platform': platform, accept: 'application/expo+json,application/json' },
    })
  ).json()) as { launchAsset?: { url?: string } };
  const url = manifest.launchAsset?.url;
  if (!url) throw new Error(`Metro at ${origin} served no launch asset`);

  console.log(`checking the api origin in the ${platform} bundle Metro serves…`);
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Metro at ${origin} could not build the ${platform} bundle: HTTP ${response.status}`,
    );
  }
  const bundle = await response.text();
  const literal = /"EXPO_PUBLIC_API_URL":\s*\{[^}]*?value:\s*("(?:[^"\\]|\\.)*")/.exec(bundle)?.[1];
  if (literal === undefined) {
    throw new Error(
      `Metro at ${origin} serves a ${platform} bundle with no readable EXPO_PUBLIC_API_URL in ` +
        'its env preamble. Either the variable is unset, or Expo now writes that preamble ' +
        'differently and assertBundleNamesApi (e2e/runner/native-run.ts) has to follow it.',
    );
  }
  const named = JSON.parse(literal) as string;
  if (named.replace(/\/+$/, '') === API_URL) return;

  throw new Error(
    `Metro at ${origin} serves a bundle whose api is ${named}, but this run provisions against ` +
      `${API_URL}. Look for an active EXPO_PUBLIC_* pair in apps/bracemark-expo/.env.local — or ` +
      'leave that file alone and restart Metro with both origins in its environment, which ' +
      'outranks every env file:\n' +
      `  EXPO_PUBLIC_API_URL=${API_URL} EXPO_PUBLIC_SITE_URL=${SITE_URL} npm run expo:start -- --clear`,
  );
}

// With Simulator's _Connect Hardware Keyboard_ on, a focused field shows a caret
// and no keyboard, so every flow would drive a screen no phone has and the
// keyboard-shaped bugs in docs/soft-keyboard.md would pass unseen. It is one
// Simulator.app-wide key, not a per-device one, and absent means on. The key is
// only read at Simulator launch, so a `defaults write` without a restart passes
// this check and still runs with the hardware keyboard.
//
// …and the Simulator key is only half of it. The simulated iPhone keeps its own
// memory of a hardware keyboard — `HardwareKeyboardLastSeen` in its
// `com.apple.keyboard.preferences` — and while that reads true iOS minimizes
// the software keyboard to nothing, with the Simulator key correctly off.
// Measured on iOS 26.5: a caret and an edit menu, no keys, until the device
// flag was cleared and the device rebooted. Maestro's own typing does not
// set it; something outside the run did, and it outlived Simulator restarts.
async function assertIosSoftwareKeyboard(deviceId: string): Promise<void> {
  const result = await capture(
    'defaults',
    ['read', 'com.apple.iphonesimulator', 'ConnectHardwareKeyboard'],
    { allowFailure: true },
  );
  if (result.stdout.trim() !== '0') {
    throw new Error(
      'Connect Hardware Keyboard is on in Simulator, so no software keyboard would appear. Run ' +
        '`defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false`, restart ' +
        'Simulator, and re-boot the device (docs/app-drivers.md, _the software keyboard_).',
    );
  }
  const seen = await capture(
    'xcrun',
    [
      'simctl',
      'spawn',
      deviceId,
      'defaults',
      'read',
      'com.apple.keyboard.preferences',
      'HardwareKeyboardLastSeen',
    ],
    { allowFailure: true },
  );
  if (seen.stdout.trim() === '1') {
    throw new Error(
      `iOS device ${deviceId} remembers a hardware keyboard and will minimize the software one. ` +
        `Run \`xcrun simctl spawn ${deviceId} defaults write com.apple.keyboard.preferences ` +
        'HardwareKeyboardLastSeen -bool false`, then reboot the device ' +
        `(\`xcrun simctl shutdown ${deviceId} && xcrun simctl boot ${deviceId}\`) — not a ` +
        'SpringBoard restart, which left it crashing mid-run (docs/app-drivers.md, _the software keyboard_).',
    );
  }
}

// Simulator copies the Mac's clipboard onto the device, so text copied by hand
// mid-run replaces what the app wrote. `BULK-COPY-001` reads the app's write back
// through the system Paste, so it pastes that text and fails as if the app had
// written the wrong thing, and a native run stops at its first failure. Like the
// keyboard key above this is one Simulator.app-wide key, read only at Simulator
// launch: a `defaults write` without a restart passes this check and keeps syncing.
async function assertIosPasteboardIsolated(): Promise<void> {
  const result = await capture(
    'defaults',
    ['read', 'com.apple.iphonesimulator', 'PasteboardAutomaticSync'],
    { allowFailure: true },
  );
  if (result.stdout.trim() !== '0') {
    throw new Error(
      'Automatically Sync Pasteboard is on in Simulator, so anything copied on this Mac mid-run ' +
        'lands on the device. Run `defaults write com.apple.iphonesimulator ' +
        'PasteboardAutomaticSync -bool false`, restart Simulator, and boot the device again ' +
        '(docs/app-drivers.md, _the pasteboard_).',
    );
  }
}

async function iosDevice(deviceId: string): Promise<{ device: DeviceIdentity; app: AppIdentity }> {
  await assertIosSoftwareKeyboard(deviceId);
  await assertIosPasteboardIsolated();
  const result = await capture('xcrun', ['simctl', 'list', 'devices', 'booted', '--json']);
  const parsed = JSON.parse(result.stdout) as {
    devices: Record<
      string,
      Array<{ udid: string; name: string; state: string; deviceTypeIdentifier: string }>
    >;
  };
  const match = Object.entries(parsed.devices)
    .flatMap(([runtime, devices]) => devices.map((device) => ({ runtime, ...device })))
    .find((device) => device.udid === deviceId);
  if (!match) throw new Error(`iOS device ${deviceId} is not booted`);
  if (match.state !== 'Booted')
    throw new Error(`iOS device ${deviceId} is ${match.state}, not Booted`);

  const container = (
    await capture('xcrun', ['simctl', 'get_app_container', deviceId, APP_ID, 'app'])
  ).stdout.trim();
  const info = join(container, 'Info.plist');
  const [version, build] = await Promise.all([
    capture('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', info], {
      allowFailure: true,
    }),
    capture('plutil', ['-extract', 'CFBundleVersion', 'raw', '-o', '-', info], {
      allowFailure: true,
    }),
  ]);

  return {
    device: {
      id: deviceId,
      name: match.name,
      model: match.deviceTypeIdentifier.replace('com.apple.CoreSimulator.SimDeviceType.', ''),
      osVersion: match.runtime
        .replace('com.apple.CoreSimulator.SimRuntime.iOS-', '')
        .replaceAll('-', '.'),
    },
    app: {
      appId: APP_ID,
      version: version.stdout.trim() || undefined,
      build: build.stdout.trim() || undefined,
      installPath: container,
    },
  };
}

async function androidValue(deviceId: string, args: string[]): Promise<string> {
  return (await capture('adb', ['-s', deviceId, ...args], { timeoutMs: 15_000 })).stdout.trim();
}

// The e2e AVDs carry no Google account and no screen lock; those belong on the
// password-manager AVD (docs/app-drivers.md, _the AVDs_). Both are refused here,
// in seconds, rather than found at the first sign-in ten minutes in.
async function assertAndroidUnclaimed(deviceId: string): Promise<void> {
  const [accounts, lock] = await Promise.all([
    androidValue(deviceId, ['shell', 'dumpsys', 'account']),
    androidValue(deviceId, ['shell', 'dumpsys', 'lock_settings']),
  ]);
  const google = googleAccountCount(accounts);
  if (google > 0) {
    throw new Error(
      `Android device ${deviceId} has ${google === 1 ? 'a Google account' : `${google} Google accounts`} ` +
        'signed in, so Google Password Manager covers every sign-in with its save sheet. ' +
        'Use an AVD without one, or remove it: Settings → Passwords, passkeys & accounts ' +
        '(docs/app-drivers.md, _the AVDs_).',
    );
  }
  const type = screenLockType(lock);
  if (type === undefined) {
    console.warn(
      `warning: could not read the screen lock on ${deviceId} (no CredentialType in ` +
        '`dumpsys lock_settings`); if the run stalls at the keyguard, that is why.',
    );
  } else if (type.toUpperCase() !== 'NONE') {
    throw new Error(
      `Android device ${deviceId} has a screen lock (${type}), so every cold boot stops at the ` +
        'keyguard. Use an AVD without one, or set it to None: Settings → Security & privacy → ' +
        'Device unlock (docs/app-drivers.md, _the AVDs_).',
    );
  }
}

async function androidDevice(
  deviceId: string,
  requiredReversePorts: number[],
): Promise<{ device: DeviceIdentity; app: AppIdentity }> {
  const devices = await capture('adb', ['devices', '-l'], { timeoutMs: 15_000 });
  const line = devices.stdout
    .split('\n')
    .find((candidate) => candidate.trim().split(/\s+/)[0] === deviceId);
  if (!line) throw new Error(`Android device ${deviceId} is not attached`);
  if (line.trim().split(/\s+/)[1] !== 'device')
    throw new Error(`Android device ${deviceId} is not ready: ${line}`);

  const booted = await androidValue(deviceId, ['shell', 'getprop', 'sys.boot_completed']);
  if (booted !== '1') throw new Error(`Android device ${deviceId} has not completed boot`);
  await assertAndroidUnclaimed(deviceId);

  const reversals = await androidValue(deviceId, ['reverse', '--list']);
  for (const port of requiredReversePorts) {
    if (!reversals.includes(`tcp:${port} tcp:${port}`)) {
      throw new Error(
        `Android device ${deviceId} is missing tcp:${port} reverse mapping. ` +
          `Run \`ANDROID_SERIAL=${deviceId} npm run expo:android:reverse\` and retry` +
          (port === 8081 || port === 8787 || port === 8788
            ? '.'
            : ` — it covers 8081; this Metro needs \`adb -s ${deviceId} reverse tcp:${port} tcp:${port}\`.`),
      );
    }
  }

  const installPath = await androidValue(deviceId, ['shell', 'pm', 'path', APP_ID]);
  if (!installPath.startsWith('package:')) {
    throw new Error(`${APP_ID} is not installed on Android device ${deviceId}`);
  }
  const [name, model, osVersion, packageDump] = await Promise.all([
    androidValue(deviceId, ['shell', 'getprop', 'ro.product.device']),
    androidValue(deviceId, ['shell', 'getprop', 'ro.product.model']),
    androidValue(deviceId, ['shell', 'getprop', 'ro.build.version.release']),
    androidValue(deviceId, ['shell', 'dumpsys', 'package', APP_ID]),
  ]);

  return {
    device: { id: deviceId, name, model, osVersion },
    app: {
      appId: APP_ID,
      version: packageDump.match(/versionName=([^\s]+)/)?.[1],
      build: packageDump.match(/versionCode=(\d+)/)?.[1],
      installPath: installPath.replace(/^package:/, ''),
    },
  };
}

async function redactTextArtifacts(root: string, secrets: string[]): Promise<void> {
  const values = [...new Set(secrets.filter(Boolean))];
  if (values.length === 0) return;
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      await redactTextArtifacts(path, values);
      continue;
    }
    if (!/\.(?:html|json|log|txt|xml|ya?ml)$/i.test(entry.name)) continue;
    const original = await readFile(path, 'utf8');
    const redacted = values.reduce(
      (text, secret) => text.replaceAll(secret, '[REDACTED]'),
      original,
    );
    if (redacted !== original) await writeFile(path, redacted, 'utf8');
  }
}

async function removeSensitiveScreenshots(root: string): Promise<void> {
  const entries = await readdir(root, { withFileTypes: true });
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      await removeSensitiveScreenshots(path);
      continue;
    }
    // The recovery field is intentionally readable user input. Maestro may take
    // diagnostic screenshots while it is on screen, so discard every automatic
    // raster from that case. The named final checkpoint is under takeScreenshot/
    // after the form has unmounted and is safe to retain.
    if (/\.(?:jpe?g|png)$/i.test(entry.name) && !path.includes('/takeScreenshot/')) {
      await unlink(path);
    }
  }
}

function safeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function prepareNativeRun(
  kind: 'mobile' | 'contract' | 'visual',
  options: NativeCliOptions,
  selectedCases: E2ECase[],
): Promise<NativeRun> {
  // Receipt before device: a build comes before the device it is installed on.
  const releasesDir = join(E2E_ROOT, '.artifacts', 'releases');
  const receiptPath = !IS_STAGING
    ? undefined
    : (options.releaseReceipt ?? (await latestReleaseReceipt(releasesDir, options.platform)));
  if (receiptPath && !options.releaseReceipt) {
    console.log(`using the newest staging Release receipt: ${receiptPath}`);
  }
  const deviceId = await resolveDevice(options.platform, options.deviceId, options.width);
  const runId = createRunId(
    `${IS_STAGING ? 'staging-' : ''}${kind}-${options.platform}` +
      (options.width === 'wide' ? '-wide' : ''),
  );
  process.env.E2E_RUN_ID = runId;
  const runDir = runArtifactDir(runId);
  await mkdir(runDir, { recursive: true });

  const devClientLink = IS_STAGING
    ? undefined
    : (process.env.EXPO_DEV_CLIENT_LINK ?? DEFAULT_DEV_CLIENT_LINK);
  const metro = devClientLink ? metroOrigin(devClientLink) : undefined;
  const requiresOnlineStack = selectedCases.some((testCase) => testCase.traits.includes('online'));
  if (requiresOnlineStack) {
    // Listeners before the wait: no native runner starts the stack, so a leg
    // with no listener fails here at once instead of after waitForApi's 90s.
    await assertStackOwnedByRepo([
      { origin: WEB_URL, label: 'bracemark-web', required: true },
      { origin: API_URL, label: 'bracemark-api', required: true },
      { origin: EXTRACTOR_URL, label: 'bracemark-extractor', required: true },
    ]);
    await waitForApi();
    await waitForHttp(new URL('/create-account', WEB_URL).href, 'bracemark-web', 30_000);
  }
  if (metro) {
    await probeMetro(metro);
    if (requiresOnlineStack) await assertBundleNamesApi(metro, options.platform);
  }

  // Metro's port is the one in the dev-client link, 8081 unless
  // EXPO_DEV_CLIENT_LINK names another.
  const metroPort = metro ? Number(new URL(metro).port || 80) : 8081;
  const identity =
    options.platform === 'ios'
      ? await iosDevice(deviceId)
      : await androidDevice(
          deviceId,
          IS_STAGING ? [] : requiresOnlineStack ? [metroPort, 8787, 8788] : [metroPort],
        );
  // A `--device` is taken as given until here; the width is what the flows were
  // admitted for, so a device on the other side of 768 is refused, not run.
  const width = await deviceWidth(options.platform, deviceId);
  if (width !== options.width) {
    throw new Error(
      `${identity.device.name} (${deviceId}) is ${width}, and this is a ${options.width} run: ` +
        `use ${WIDTH_DEVICES[options.platform][options.width]}, or the ${width} script ` +
        '(docs/e2e.md, _narrow and wide_)',
    );
  }
  // An iPad in Windowed Apps fills the screen upright and shrinks to a window of
  // its own when turned, so the failure would surface half an hour in, as a
  // rotation that did not happen.
  if (options.platform === 'ios' && width === 'wide' && !(await iosFullScreenApps(deviceId))) {
    throw new Error(
      `${identity.device.name} (${deviceId}) is not in Full Screen Apps: set it in Settings → ` +
        'Multitasking & Gestures (docs/app-drivers.md, _the iPad simulator_)',
    );
  }
  if (!IS_STAGING) {
    await assertInstalledDevBuild({
      platform: options.platform,
      deviceId,
      appId: APP_ID,
      installPath: identity.app.installPath,
    });
  }
  const release = IS_STAGING
    ? await assertInstalledRelease({
        receiptPath: receiptPath as string,
        platform: options.platform,
        deviceId,
        installPath: identity.app.installPath,
        workDir: runDir,
      })
    : undefined;
  const maestroVersion = (
    await capture(join(process.env.HOME ?? '', '.maestro/bin/maestro'), ['--version'])
  ).stdout.trim();
  const [commit, status] = await Promise.all([
    capture('git', ['rev-parse', 'HEAD'], { cwd: REPO_ROOT }),
    capture('git', ['status', '--porcelain'], { cwd: REPO_ROOT }),
  ]);

  const manifest: RunManifest = {
    schemaVersion: 1,
    runId,
    kind,
    status: 'running',
    startedAt: new Date().toISOString(),
    platform: options.platform,
    width: options.width,
    device: identity.device,
    maestroVersion,
    app: identity.app,
    environment: E2E_ENVIRONMENT,
    buildVariant: IS_STAGING ? 'release' : 'debug',
    release,
    excludedCases: IS_STAGING
      ? readCaseRegistry()
          .filter(
            (entry) =>
              entry.surface === (kind === 'contract' ? 'contract' : 'native') &&
              !(entry.environments ?? ['local']).includes('staging'),
          )
          .map((entry) => entry.id)
      : [],
    suite: options.suite,
    filters: {
      cases: options.cases,
      includeTraits: options.includeTraits,
      excludeTraits: options.excludeTraits,
      from: options.from,
    },
    devClientLink,
    origins: { web: WEB_URL, api: API_URL, extractor: EXTRACTOR_URL, metro },
    checkout: {
      root: REPO_ROOT,
      commit: commit.stdout.trim(),
      dirty: status.stdout.trim().length > 0,
    },
    cases: selectedCases.map((testCase) => ({
      id: testCase.id,
      path: testCase.path,
      status: 'pending',
    })),
  };
  const manifestPath = join(runDir, 'run.json');
  await writeJson(manifestPath, manifest);
  // Cases whose failure came with a SpringBoard restart — the driver's, not the app's.
  const springBoardRestarts = new Set<string>();

  return {
    runId,
    runDir,
    platform: options.platform,
    width: options.width,
    deviceId,
    device: identity.device,
    devClientLink,
    async runCase(testCase, env = {}, secretValues = [], steps = [testCase.path]) {
      const result = manifest.cases.find((candidate) => candidate.id === testCase.id);
      if (!result) throw new Error(`${testCase.id} was not selected for this run`);
      if (steps[0] !== testCase.path) {
        throw new Error(`${testCase.id}: the first step must be the registered flow`);
      }
      const started = Date.now();
      result.status = 'running';
      result.startedAt = new Date(started).toISOString();
      await writeJson(manifestPath, manifest);

      const caseDir = join(runDir, 'cases', testCase.id);
      const hierarchy = () => maestroHierarchy({ platform: options.platform, deviceId });
      // Read before the first step so a failure can tell whether SpringBoard was
      // restarted under the case (driver-loss.ts, `springBoardPid`).
      const springBoardBefore =
        options.platform === 'ios' ? await readSpringBoardPid(deviceId) : null;

      // One Maestro invocation per flow step. A single-flow case keeps the
      // original artifact names; a multi-step case numbers them. Only the
      // registered flow carries the suite's tags, so only it is filtered by them —
      // a part flow would otherwise be skipped as untagged.
      const runFlow = async (flow: string, index: number, stepEnv: Record<string, string> = {}) => {
        const suffix = steps.length === 1 ? '' : `-${index}`;
        const maestroOptions: MaestroOptions = {
          platform: options.platform,
          deviceId,
          env: {
            ...env,
            ...stepEnv,
            E2E_BUILD_VARIANT: IS_STAGING ? 'release' : 'debug',
            // What a flow branches on where the two widths differ — the
            // drawer buttons a docked rail does not have. Unset in a hand-run
            // `maestro test`, which every branch reads as narrow.
            E2E_WIDTH: options.width,
            ...(devClientLink ? { EXPO_DEV_CLIENT_LINK: devClientLink } : {}),
          },
          reportPath: join(caseDir, `junit${suffix}.xml`),
          testOutputDir: join(caseDir, `maestro${suffix}`),
          debugOutputDir: join(caseDir, `debug${suffix}`),
          ...(flow === testCase.path
            ? {
                includeTags: [testCase.tier, ...options.includeTraits],
                excludeTags: options.excludeTraits,
              }
            : {}),
        };
        const command = maestroCommand(flow, maestroOptions);
        await writeJson(join(caseDir, `command${suffix}.json`), {
          command: command.command,
          args: command.args.map((argument) =>
            argument.includes('=') &&
            command.environmentKeys.includes(argument.slice(0, argument.indexOf('=')))
              ? `${argument.slice(0, argument.indexOf('='))}=[REDACTED]`
              : argument,
          ),
          environmentKeys: command.environmentKeys,
        });
        // Maestro's own lines name only the flow, and `--from` takes the case.
        console.log(`\n${testCase.id}: ${flow}`);
        await maestro(flow, maestroOptions);
      };

      try {
        for (const [position, step] of steps.entries()) {
          const index = position + 1;
          if (typeof step === 'object') {
            await runFlow(step.flow, index, step.env);
            continue;
          }
          const flow =
            typeof step === 'string'
              ? step
              : await step({
                  platform: options.platform,
                  deviceId,
                  caseDir,
                  index,
                  hierarchy,
                });
          if (flow) await runFlow(flow, index);
        }
        result.status = 'passed';
      } catch (caught) {
        let error = caught;
        if (springBoardBefore !== null) {
          const after = await readSpringBoardPid(deviceId);
          if (after !== springBoardBefore) {
            springBoardRestarts.add(testCase.id);
            const message = caught instanceof Error ? caught.message : String(caught);
            error = new Error(
              `${message} — SpringBoard restarted during this case (pid ${springBoardBefore} → ` +
                `${after ?? 'none'}), which leaves the app on the Home screen: Maestro’s XCTest ` +
                'layer crashed it, not the app. If it repeats, reboot the simulator ' +
                '(docs/app-drivers.md, _the software keyboard_).',
              { cause: caught },
            );
          }
        }
        result.status = 'failed';
        result.error = safeError(error);
        try {
          const hierarchy = await maestroHierarchy({
            platform: options.platform,
            deviceId,
          });
          await writeFile(join(caseDir, 'hierarchy.txt'), hierarchy, 'utf8');
        } catch (hierarchyError) {
          await writeFile(
            join(caseDir, 'hierarchy-error.txt'),
            `${safeError(hierarchyError)}\n`,
            'utf8',
          );
        }
        throw error;
      } finally {
        result.finishedAt = new Date().toISOString();
        result.durationMs = Date.now() - started;
        await redactTextArtifacts(caseDir, secretValues);
        if (testCase.id === 'NATIVE-ACCOUNT-002') {
          await removeSensitiveScreenshots(caseDir);
        }
        await writeJson(manifestPath, manifest);
      }
    },
    async setAsideLostDriver(testCase) {
      const result = manifest.cases.find((candidate) => candidate.id === testCase.id);
      if (!result?.error || result.driverLost) return false;
      const caseDir = join(runDir, 'cases', testCase.id);
      const cause = springBoardRestarts.has(testCase.id)
        ? 'took SpringBoard down with it (docs/app-drivers.md, _the software keyboard_)'
        : (await lostDriverToStatusBarRace(caseDir))
          ? 'died in its status-bar fetch (docs/app-drivers.md, _the status-bar race_)'
          : null;
      if (!cause) return false;

      const artifacts = `${caseDir}-driver-lost`;
      await rename(caseDir, artifacts);
      result.driverLost = { error: result.error, artifacts: relative(runDir, artifacts) };
      result.status = 'pending';
      delete result.error;
      await writeJson(manifestPath, manifest);
      console.warn(
        `${testCase.id}: Maestro’s iOS driver ${cause}, so this attempt has no verdict. ` +
          'Running the case once more.',
      );
      return true;
    },
    async finish(statusValue) {
      manifest.status = statusValue;
      manifest.finishedAt = new Date().toISOString();
      await writeJson(manifestPath, manifest);
      console.log(`native E2E artifacts: ${runDir}`);
      const failed = manifest.cases.find((candidate) => candidate.status === 'failed');
      if (failed && kind !== 'visual') {
        console.log(`failed case: ${failed.id} (resume with --from ${failed.id})`);
      }
    },
  };
}

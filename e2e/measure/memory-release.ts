import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import { E2E_ROOT, MEASURE_OUTPUT } from '../paths';
import { type NativePlatform } from '../runner/cli';
import { resolveDevice } from '../runner/device';
import { createRunId, writeJson } from '../runner/lib';
import { capture } from '../runner/process';
import { formatMemory, type MemoryReading, readMemory } from './memory';
import {
  APP_ID,
  checkout,
  describeDevice,
  type DeviceOptions,
  flow,
  printTable,
  seconds,
  seedCredentials,
  waitForSync,
  windowWidth,
} from './native';

// THE APP'S MEMORY ON A RELEASE BUILD, A AGAINST B (docs/e2e.md, _the memory
// leg_). The data and render legs read memory too, but on the development
// client, whose debug shell reads high and can move on its own: SDK 58 doubled
// the simulator's malloc there (docs/e2e.md, **Readings — SDK 58, iOS 27 and the
// iPhone Duo**), and only Release builds say whether users get the same. So this
// installs each given Release build in turn — a staging artifact from
// `npm run e2e:build:<platform>:staging`, which talks to dryrunbase.com, so no
// local stack — and drives the same steps on each: a wiped sign-in to a seed
// account, the pull settled, the links screen, Show All, flings down and back,
// then a rest. Memory is read at each point (memory.ts: the simulator's
// `footprint`, Android's `dumpsys meminfo`).
//
//   npx tsx measure/memory-release.ts --platform ios --device <udid> \
//     --app .artifacts/releases/<old>/Bracemark.app --app .artifacts/releases/<new>/Bracemark.app
//
// ⚠ IT UNINSTALLS THE APP FIRST, every time, and whatever build was on the
// device with it — a development client included. Run it on a simulator kept
// for it (a `simctl clone`, docs/e2e.md, `--release`), never on one whose dev
// build another runner needs.
//
// It is not a test and fails nothing on a number: one run's memory moves with
// what the pull happened to cache. Compare builds within one run, on one device.

interface Options extends DeviceOptions {
  apps: string[];
  account: string;
  flings: number;
  restMs: number;
}

interface Point {
  step: string;
  memory: MemoryReading | undefined;
}

interface AppRun {
  app: string;
  label: string;
  pullMs: number;
  points: Point[];
}

const SEED_ROWS = { list: 'seed-list-00', tag: 'seed-tag-00' };

// A build's path as typed: the npm/nx scripts run this from e2e/, but the docs give
// the path from the repo root (`e2e/.artifacts/...`), and a bare `npx tsx` from
// e2e/ gives it from there. adb and simctl were handed it as typed and failed to
// stat the root form, so try each base and take the first that exists.
function resolveApp(path: string): string {
  if (isAbsolute(path)) return path;
  const bases = [process.cwd(), process.env.INIT_CWD, join(E2E_ROOT, '..'), E2E_ROOT];
  for (const base of bases) {
    if (!base) continue;
    const candidate = resolve(base, path);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(`--app ${path}: no such build (tried from e2e/ and from the repo root)`);
}

function parseOptions(argv: string[]): Omit<Options, 'deviceId'> & { deviceId?: string } {
  let platform: NativePlatform | undefined;
  let deviceId: string | undefined;
  const apps: string[] = [];
  let account = 'plus-full';
  let flings = 8;
  let restMs = 30_000;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--platform') {
      const next = value();
      if (next !== 'ios' && next !== 'android') throw new Error('--platform ios|android');
      platform = next;
    } else if (arg === '--device') deviceId = value();
    else if (arg === '--app') apps.push(resolveApp(value()));
    else if (arg === '--account') account = value();
    else if (arg === '--flings') flings = Number(value());
    else if (arg === '--rest') restMs = Number(value()) * 1000;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!platform) throw new Error('--platform ios|android is required');
  if (apps.length === 0) throw new Error('at least one --app <Release build> is required');
  return { platform, deviceId, apps, account, flings, restMs, release: true };
}

// The build's own receipt, when it has one beside it: which commit, and which api.
async function describeApp(app: string): Promise<string> {
  try {
    const receipt = JSON.parse(await readFile(join(dirname(app), 'release.json'), 'utf8')) as {
      api?: string;
      builtAt?: string;
      checkout?: { commit?: string; dirty?: boolean };
    };
    const commit = receipt.checkout?.commit?.slice(0, 8) ?? '?';
    return `${commit}${receipt.checkout?.dirty ? '+dirty' : ''}, built ${receipt.builtAt?.slice(0, 10)}, ${receipt.api}`;
  } catch {
    return basename(app);
  }
}

async function reinstall(options: Options, app: string): Promise<void> {
  if (options.platform === 'ios') {
    await capture('xcrun', ['simctl', 'uninstall', options.deviceId, APP_ID], {
      allowFailure: true,
    });
    await capture('xcrun', ['simctl', 'install', options.deviceId, app], { timeoutMs: 120_000 });
  } else {
    await capture('adb', ['-s', options.deviceId, 'uninstall', APP_ID], { allowFailure: true });
    await capture('adb', ['-s', options.deviceId, 'install', app], { timeoutMs: 300_000 });
  }
}

async function measureApp(
  options: Options,
  app: string,
  credentials: { username: string; password: string },
): Promise<AppRun> {
  const label = await describeApp(app);
  console.log(`\n${label}`);
  await reinstall(options, app);
  const width = await windowWidth(options);
  const points: Point[] = [];
  const read = async (step: string) => {
    const memory = await readMemory(options.platform, options.deviceId, APP_ID);
    console.log(`  ${step}: ${formatMemory(memory)}`);
    points.push({ step, memory });
  };
  const rest = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // flows/memory-sign-in.yaml: the release build cold-launches itself
  // (`release: true` → E2E_BUILD_VARIANT), signs in and stops on Settings → Data.
  // Its own flow, not sign-in-settle.yaml: an older build lacks the testIDs the
  // suite's sign-in now dismisses the keyboard with (the flow's header says which).
  await flow('memory-sign-in.yaml', options, {
    USERNAME: credentials.username,
    PASSWORD: credentials.password,
    E2E_WIDTH: width,
  });
  const pullMs = await waitForSync(options);
  console.log(`  pulled in ${seconds(pullMs)}`);
  await read('synced');
  await flow('close-settings.yaml', options);
  await rest(5000);
  await read('links screen');
  await flow('render-show-all.yaml', options, {
    LIST_ROW: SEED_ROWS.list,
    TAG_ROW: SEED_ROWS.tag,
    E2E_WIDTH: width,
    PROBE: '0',
  });
  await rest(5000);
  await read('Show All');
  await flow('memory-fling.yaml', options, { FLINGS: String(options.flings) });
  await read(`after ${options.flings * 2} flings`);
  await rest(options.restMs);
  await read(`rested ${options.restMs / 1000} s`);
  return { app, label, pullMs, points };
}

async function main(): Promise<void> {
  const parsed = parseOptions(process.argv.slice(2));
  const deviceId = await resolveDevice(parsed.platform, parsed.deviceId);
  const options: Options = { ...parsed, deviceId };
  const credentials = await seedCredentials(options.account);
  const runDir = join(MEASURE_OUTPUT, createRunId('measure-memory-release'));
  await mkdir(runDir, { recursive: true });
  const device = await describeDevice(options);
  console.log(`device: ${device}`);
  console.log(`account: ${options.account} — the app is uninstalled before each build`);

  const runs: AppRun[] = [];
  for (const app of options.apps) runs.push(await measureApp(options, app, credentials));

  const steps = runs[0]?.points.map((point) => point.step) ?? [];
  printTable(
    ['step', ...runs.map((_, i) => `build ${i + 1}`)],
    steps.map((step) => [
      step,
      ...runs.map((run) => formatMemory(run.points.find((point) => point.step === step)?.memory)),
    ]),
  );
  for (const [i, run] of runs.entries()) {
    console.log(`build ${i + 1}: ${run.label} — pulled in ${seconds(run.pullMs)}`);
  }
  const results = join(runDir, 'results.json');
  await writeJson(results, {
    device,
    account: options.account,
    checkout: await checkout(),
    flings: options.flings,
    restMs: options.restMs,
    runs,
  });
  console.log(`\nresults: ${results}`);
}

await main();

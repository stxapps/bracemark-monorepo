import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { type Page } from '@playwright/test';

import { MEASURE_OUTPUT, profileDir } from '../paths';
import { type NativePlatform } from '../runner/cli';
import { resolveDevice } from '../runner/device';
import { countAppRows } from '../runner/device-files';
import { boxOf, findNodes, parseHierarchy, screenBox } from '../runner/hierarchy';
import { createRunId, maestroHierarchy, writeJson } from '../runner/lib';
import { type ReleaseReceipt } from '../runner/release-artifact';
import { assertOriginOwnedByRepo } from '../runner/stack';
import { type E2EWidth } from '../runner/width';
import { type Credentials as AccountCredentials } from '../web/fixtures/account';
import { API_URL, WEB_URL } from '../web/fixtures/env';
import { launchApp } from '../web/fixtures/launch';
import { grantPlusAndLoad } from '../web/fixtures/plan';
import {
  type BlankVideoReading,
  readBlankBands,
  recordSimulator,
  simulatorDisplay,
} from './blank-video';
import { printSummary, startProfile } from './hermes-profile';
import { type OptionPreset, parseOptionPreset, PRESET_TITLE_LINES } from './layout-presets';
import { type LibraryData, parseLibraryData, writeSplitBackups } from './library';
import { formatMemory, type MemoryReading, readMemory } from './memory';
import {
  APP_ID,
  assertInstalled,
  assertStagingProbeBuild,
  checkout,
  describeDevice,
  describeReceipt,
  flow,
  holdRefreshRate,
  printTable,
  readProbe,
  reversePorts,
  seconds,
  seedCredentials,
  signInByAdb,
  type StallCalibration,
  type StallReading,
  startMetro,
  typeByAdb,
  waitForSync,
  windowWidth,
} from './native';
import {
  assertLibraryLinks,
  DEFAULT_LEGS,
  importBackup,
  type Leg,
  type Library,
  parseLegs,
  parseLibrary,
  restoreLibrary as restoreOnWeb,
  SEARCH_QUERIES,
  SETTINGS_TARGETS,
  VIEW_TARGETS,
} from './render-web';

// What scrolling the links list and docking/undocking its rail cost
// bracemark-expo's JS thread, per link layout, and what mounting the list and
// tag trees costs it — the render leg (docs/e2e.md, _the render leg_), beside
// measure/render-web.ts for web.
//
//   npm run dev                                     # api + web (the account is made there)
//   npm run measure:render:ios                      # the one booted simulator
//   npm run measure:render:android -- --layouts list --repeat 5
//   npm run measure:render:ios -- --library worst --legs sidebar,settings
//   npm run measure:render:ios -- --options max     # the heaviest display options
//   npm run measure:render:ios -- --layouts list --repeat 1 --legs first-session,scroll,search --record
//                                                   # the quick pass, blank space read off the screen
//   npm run measure:render:ios -- --device <udid>   # one of several booted
//   npm run measure:render:ios -- --data hosts --layouts list --repeat 1 --legs first-session,browse
//                                                   # a favicon per host, ~330 hosts
//
// NOT A TEST, for measure/data-web.ts's reason: numbers for a person to read,
// compare before and after a change, and record.
//
// One fresh Plus account per run, restored ON WEB from a `plus-full`-shaped
// backup WITH its preview images (measure/library.ts) — the varied library by
// default (`--data`), under `--options`' display options (measure/layout-presets.ts),
// which the device pulls with the library — the image slot is part
// of what a row costs to mount, so a library without them would under-read the
// list — then pulled by the device and left to come to rest before anything is
// measured: a sync still running writes `items` rows the whole time, and every
// live read on screen re-runs on them. `--release` drives an installed Release
// build instead of Metro's bundle (docs/e2e.md, _the render leg_). `--staging`
// drives an installed staging Release build that carries the probe
// (`npm run e2e:build:<platform>:staging -- --probe`): no local stack, no
// restore — it signs in to the seed account that already exists on staging
// (`plus-<library>`), so nothing is pushed into the deployed tier, and the
// library, its data and its display options are whatever that account holds.
// It is how an Android Release build is read at all: one can't reach the local
// stack (docs/env-files.md, _bracemark-expo_: Android refuses cleartext). First, per
// layout, the one leg that is NOT at rest:
//
//   first-session  per run, a WIPED sign-in to the account (flows/sign-in-settle.yaml
//             clears the app's data, as a fresh install has none), the pull waited
//             out, then the scroll leg's flings on Show All. No preview image past
//             the few the screen showed before has ever been fetched on the device,
//             so each lands inside the window: an `items` write apiece that no bulk
//             hold covers. The scroll a first sign-in makes, which a Galaxy S23 stalled
//             on and the legs below never see (docs/e2e.md, _the render leg_,
//             **the first session**).
//
//   late-previews  (opt-in: `--legs late-previews`) the previews arrive DURING the
//             scroll. Per run, a fresh account restored on web with its links only
//             (measure/library.ts, `writeSplitBackups`), a wiped sign-in that pulls
//             them bare, and then the previews (every extraction and image) restored
//             on web and pushed. The window opens, presses the ⋯ menu's Sync, and
//             flings down while that pull lands (flows/render-late-down.yaml), so
//             each batch reaches a list that is scrolled away from the top. At the
//             turn the list rests LATE_REST_MS, away from the top, while the pull's
//             tail lands, then flings back up (flows/render-late-up.yaml). What the
//             window prices is that pull under a moving list, promotions and all
//             (docs/e2e.md, _the render leg_, **late previews**).
//
// Then per layout, on Show All, because the links screen opens on My List and
// that is 31 links of the 1,000:
//
//   scroll    FLINGS flings down the list and as many back up, under the probe,
//             each run from the top of the first page (flows/render-show-all.yaml).
//             The headline is DROPPED FRAMES: a scroll's jank is a run of blocks
//             each under the 50 ms a stall needs (lib/stall-probe.ts), which the
//             stall count reads as a clean run.
//   rail      TOGGLES hide/show pairs of the docked links rail — wide windows
//             only (a tablet simulator or the tablet AVD); on a phone the rail
//             is a drawer and the leg is skipped. Each toggle changes the list
//             pane's width, which re-lays out every mounted item.
//
// Before the warm legs, the control they are read against:
//
//   idle      the probe's window held open IDLE_MS on the links screen at rest,
//             with no gesture and no driver attached (flows/probe-begin.yaml,
//             then the runner waits, then flows/probe-end.yaml). Whatever it
//             reads is the instrument's floor, not the app's work: on an AVD the
//             legs below all read about 17 dropped frames a second, and this is
//             what says how much of that is the timer's cadence (docs/e2e.md,
//             _the render leg_, **the idle window**).
//
// and then once, whatever the layout, the TREE legs — the surfaces that mount a
// row per list and per tag (docs/client-queries.md, _the tree surfaces mount
// every row_):
//
//   sidebar   TOGGLES collapse/expand pairs of the links sidebar's Lists and
//             Tags sections (flows/render-sidebar.yaml). An expand mounts every
//             row the section holds: the cost the first load pays, made
//             repeatable. On a phone the window also holds the drawer opening
//             and closing around them.
//   settings  a switch from Settings → Misc to About (the baseline: a switch
//             with no table), to Lists and to Tags, each until its rows are in
//             (flows/render-settings.yaml).
//
//   views     per target in render-web.ts VIEW_TARGETS (a list, then a tag), the
//             row picked in the links sidebar from Show All, timed in the app from
//             the view change to its rows (`answerMs`) and read for its stalls
//             from that change until quiet (flows/render-views.yaml).
//   search    per query in render-web.ts SEARCH_QUERIES (every link, one in 24,
//             none), a text search committed from Show All, timed in the app
//             from the view change to its rows (`answerMs`) and read for its
//             stalls from that change until quiet (flows/render-search.yaml).
//
//   dialogs   TOGGLES open/close pairs of the Move to dialog and of the Edit tags
//             dialog, from the bulk bar with every link selected
//             (flows/render-dialogs.yaml) — the pickers a link is filed with.
//
// The tree legs want a big tree, which `plus-full`'s 24 lists and 40 tags are
// not: `--library worst` restores `plus-worst` instead, and `--library large`
// `plus-large`'s 300 lists and 300 tags (measure/library.ts).
//
// Each leg runs `--repeat` times and the report gives every run and the median:
// a single scroll reading moves with whatever the device was doing, and two
// runs that disagree are worth seeing as such.
//
// THE INSTRUMENT, THE BUNDLE AND THE DEVICE are measure/native.ts's, shared
// with the data path: the probe's window is opened and closed by measurement-
// only controls on the links screen (bracemark-expo components/measure-probe.tsx).

const LAYOUTS = { list: 'List', card: 'Card' } as const;
type Layout = keyof typeof LAYOUTS;

// After a layout pick, before the first window: the pick is a synced setting
// write, and the cycle it kicks re-runs every live read on screen.
const SETTLE_MS = 3000;

// Each library's first list and first tag, in rank order — the rows the sidebar
// flow waits on to know a section opened or closed. They are buildTree's first
// ids (seed/library.ts), under each library's prefix: the first root of a
// spec ranks first in its group, and a seeded root list ranks ahead of the
// system three.
const FIRST_ROWS: Record<Library, { list: string; tag: string }> = {
  full: { list: 'seed-list-00', tag: 'seed-tag-00' },
  worst: { list: 'worst-list-00', tag: 'worst-tag-00' },
  large: { list: 'large-list-00', tag: 'large-tag-00' },
};

interface Options {
  platform: NativePlatform;
  deviceId: string;
  library: Library;
  links: number;
  data: LibraryData;
  preset: OptionPreset;
  legs: Leg[];
  layouts: Layout[];
  flings: number;
  toggles: number;
  repeat: number;
  // A Hermes CPU profile around each scroll and tree-leg window, on an unminified bundle
  // (hermes-profile.ts). The sampler costs time of its own, so a profiled run's
  // readings are for attribution, not for the record.
  profile: boolean;
  // Drive an installed Release build instead of Metro's bundle on the development
  // client: the only reading of absolute smoothness (docs/e2e.md, _the render
  // leg_). On its own the build has to carry the probe and the local api, and no
  // runner makes it; with `staging` it is a probe build from build-release:staging.
  release: boolean;
  // `--staging`: the installed build is a staging Release with the probe, checked
  // against its receipt (`releaseReceipt`, or the newest probe receipt), and the
  // account is the seed one on staging instead of a restored one.
  staging: boolean;
  releaseReceipt?: string;
  // A screen recording of each scroll window, read for blank space (blank-video.ts).
  // iOS simulator only so far; the encoder shares the Mac's CPU with the simulator,
  // so a recorded window's dropped frames are not comparable with an unrecorded one's.
  record: boolean;
}

type ParsedOptions = Omit<Options, 'deviceId'> & { deviceId?: string };

interface RenderRun {
  // `settings <section>` on the settings leg, one per switch.
  leg: string;
  // null on the tree legs, which no layout touches.
  layout: Layout | null;
  run: number;
  reading: StallReading;
  calibration: StallCalibration;
  // The app's memory once the window has closed (measure/memory.ts), and, on the
  // legs whose window takes in what the device had not fetched yet
  // (first-session, late-previews), just before it opened. Undefined when the
  // app had no process to read.
  memory?: MemoryReading;
  memoryBefore?: MemoryReading;
  // `--record` only: blank bands on the screen through the window.
  blank?: BlankVideoReading;
  // browse only: the row at the top's move over each pause (null: it left the
  // screen), and the most rows on screen at once whose title was extracted live.
  browse?: { moves: (number | null)[]; extractedRowsSeen: number };
  // `--data hosts`, first-session only: favicon rows (an icon or a `none`) the
  // app's store gained over the window, and in FAVICON_REST_MS after it at rest,
  // and how many of those, in both, were real icons (`ok`, an owned host's).
  favicons?: { inWindow: number; atRest: number; icons: number };
}

// How long the first-session window's favicon count waits at rest after it: the
// drain's tail, four in flight at a time (expo-react contexts/favicon-provider.tsx).
const FAVICON_REST_MS = 8000;

// late-previews flings this many times the scroll leg's, each way, and rests this
// long at the turn: about what a 1,000-link pull's tail took to land on an iPhone
// simulator (2026-12-01).
const LATE_FLING_FACTOR = 3;
const LATE_REST_MS = 20_000;

// The idle window's length: about a scroll window's, so their dropped frames
// compare as counts.
const IDLE_MS = 20_000;

function parseOptions(argv: string[]): ParsedOptions {
  let platform: NativePlatform | undefined;
  let deviceId: string | undefined;
  let library: Library = 'full';
  let links = 1_000;
  let linksGiven = false;
  let data: LibraryData = 'varied';
  let dataGiven = false;
  let preset: OptionPreset = 'default';
  let legs: Leg[] = [...DEFAULT_LEGS];
  let layouts: Layout[] = ['list', 'card'];
  let flings = 8;
  let toggles = 5;
  let repeat = 3;
  let profile = false;
  let release = false;
  let staging = false;
  let releaseReceipt: string | undefined;
  let presetGiven = false;
  let record = false;
  const count = (arg: string, raw: string) => {
    const n = Number(raw.replaceAll('_', ''));
    if (!Number.isInteger(n) || n < 1) throw new Error(`${arg} takes a positive whole number`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--platform') {
      const next = value();
      if (next !== 'ios' && next !== 'android') throw new Error('--platform is ios or android');
      platform = next;
    } else if (arg === '--device') deviceId = value();
    else if (arg === '--library') library = parseLibrary(value());
    else if (arg === '--links') {
      links = count(arg, value());
      linksGiven = true;
    } else if (arg === '--data') {
      data = parseLibraryData(value());
      dataGiven = true;
    } else if (arg === '--options') {
      preset = parseOptionPreset(value());
      presetGiven = true;
    } else if (arg === '--legs') legs = parseLegs(value());
    else if (arg === '--layouts') {
      const names = value().split(',');
      const unknown = names.find((name) => !(name in LAYOUTS));
      if (unknown) throw new Error(`--layouts takes list and/or card, not ${unknown}`);
      layouts = names as Layout[];
    } else if (arg === '--flings') flings = count(arg, value());
    else if (arg === '--toggles') toggles = count(arg, value());
    else if (arg === '--repeat') repeat = count(arg, value());
    else if (arg === '--profile') profile = true;
    else if (arg === '--release') release = true;
    else if (arg === '--staging') staging = true;
    else if (arg === '--release-receipt') releaseReceipt = value();
    else if (arg === '--record') record = true;
    else throw new Error(`unknown option ${arg}`);
  }
  if (!platform) {
    throw new Error(
      '--platform is required: ios or android. The root scripts carry it — ' +
        '`npm run measure:render:ios`, `measure:render:android`.',
    );
  }
  assertLibraryLinks(library, linksGiven, dataGiven);
  if (record && platform !== 'ios') {
    throw new Error('--record reads an iOS simulator recording; Android has no reader yet');
  }
  if (releaseReceipt && !staging) throw new Error('--release-receipt goes with --staging');
  if (staging) {
    // Nothing is restored on staging, so nothing a restore would shape can be asked for.
    if (linksGiven || dataGiven || presetGiven) {
      throw new Error(
        '--staging reads the staging seed account as it stands: --links, --data and ' +
          '--options shape a restore, and a --staging run restores nothing',
      );
    }
    if (legs.includes('late-previews')) {
      throw new Error('--staging: late-previews restores accounts of its own; leave it out');
    }
    release = true;
    data = 'seed';
  }
  if (release && profile)
    throw new Error('--profile needs Metro, which a --release run has none of');
  return {
    platform,
    deviceId,
    library,
    links,
    data,
    preset,
    legs,
    layouts,
    flings,
    toggles,
    repeat,
    profile,
    release,
    staging,
    ...(releaseReceipt ? { releaseReceipt } : {}),
    record,
  };
}

async function main(): Promise<void> {
  const parsed = parseOptions(process.argv.slice(2));
  const options: Options = {
    ...parsed,
    deviceId: await resolveDevice(parsed.platform, parsed.deviceId),
  };
  const runId = createRunId(`measure-render-mobile${options.staging ? '-staging' : ''}`);
  const runDir = join(MEASURE_OUTPUT, runId);
  await mkdir(runDir, { recursive: true });
  let receipt: ReleaseReceipt | undefined;
  if (options.staging) {
    receipt = await assertStagingProbeBuild(options, runDir, options.releaseReceipt);
  } else {
    await assertOriginOwnedByRepo(API_URL, 'bracemark-api', { required: true });
    await assertOriginOwnedByRepo(WEB_URL, 'bracemark-web', { required: true });
    await assertInstalled(options);
    if (options.platform === 'android') await reversePorts(options.deviceId);
  }
  // The probe reads the display's frame rate when the display slows down
  // (native.ts, `holdRefreshRate`), so an Android run holds it at its highest.
  const refresh =
    options.platform === 'android' ? await holdRefreshRate(options.deviceId) : undefined;
  if (refresh) console.log(`display held at ${refresh.hz} Hz for the run`);
  const width = await windowWidth(options);
  console.log(`window: ${width}`);
  if (width !== 'wide') {
    console.log('a narrow window: the rail is a drawer here, so the rail leg is skipped');
  }

  const metro = options.release
    ? { stop: async () => undefined }
    : await startMetro(options.platform, runDir, { minify: !options.profile });
  const runs: RenderRun[] = [];
  const anchors: AnchorRun[] = [];
  try {
    if (options.legs.includes('late-previews')) {
      for (const layout of options.layouts) {
        runs.push(...(await measureLatePreviews(runDir, layout, width, options)));
      }
    }
    // late-previews restores accounts of its own, so a run of it alone stops here.
    const others = options.legs.filter((leg) => leg !== 'late-previews');
    const credentials =
      others.length === 0
        ? undefined
        : options.staging
          ? await seedCredentials(`plus-${options.library}`)
          : await restoreLibrary(runDir, options);
    if (credentials && options.legs.includes('first-session')) {
      for (const layout of options.layouts) {
        runs.push(...(await measureFirstSessions(runDir, credentials, layout, width, options)));
      }
    }
    // The warm legs' own sign-in, wiped like every other: the first-session runs
    // leave the device holding whatever their windows happened to fetch.
    if (credentials && others.some((leg) => leg !== 'first-session')) {
      await signInSettled(credentials, width, options);
    }
    if (credentials && options.legs.includes('idle')) runs.push(...(await measureIdle(options)));
    if (options.legs.includes('scroll') || options.legs.includes('rail')) {
      for (const layout of options.layouts) {
        runs.push(...(await measureLayout(runDir, layout, width, options)));
      }
    }
    if (credentials && options.legs.includes('browse')) {
      for (const layout of options.layouts) {
        runs.push(...(await measureBrowse(runDir, layout, width, options)));
      }
    }
    if (credentials && options.legs.includes('anchor')) {
      for (const layout of options.layouts) {
        anchors.push(...(await measureAnchors(layout, width, options)));
      }
    }
    runs.push(...(await measureTrees(runDir, width, options)));
    if (options.legs.includes('views')) {
      runs.push(...(await measureViews(runDir, width, options)));
    }
    if (options.legs.includes('search')) {
      runs.push(...(await measureSearch(runDir, width, options)));
    }
  } finally {
    await metro.stop();
    await refresh?.release();
  }

  const [device, tree] = await Promise.all([describeDevice(options), checkout()]);
  const resultsPath = await writeJson(join(runDir, 'results.json'), {
    runId,
    measuredAt: new Date().toISOString(),
    platform: options.platform,
    device,
    width,
    refreshHz: refresh?.hz ?? null,
    bundle: receipt
      ? describeReceipt(receipt)
      : options.release
        ? 'the Release build the device has installed'
        : options.profile
          ? 'production (--no-dev, unminified) on the development client, PROFILED'
          : 'production (--no-dev --minify) on the development client',
    environment: options.staging ? 'staging' : 'local',
    library: options.library,
    // A --staging run restores nothing: the seed account on staging is read as it
    // stands, its size, data and display options included.
    links: options.library === 'full' && !options.staging ? options.links : null,
    data: options.staging
      ? 'the staging seed account'
      : options.library === 'full'
        ? options.data
        : null,
    options: options.staging ? 'the staging seed account’s own' : options.preset,
    flings: options.flings,
    toggles: options.toggles,
    checkout: tree,
    runs,
    anchors,
  });
  report(runs);
  reportAnchors(anchors);
  console.log(`\nresults: ${resultsPath}`);
}

type Credentials = { username: string; password: string };

// The library goes in on WEB, and the device pulls it. The data leg imports on
// the device through the Files picker, but an iPad's picker is a remote view that
// exposes nothing to XCUITest (flows/import.yaml), and the rail leg needs a wide
// window; a web restore works on every device, and a pull is how a second device
// gets a library anyway.
async function restoreLibrary(runDir: string, options: Options): Promise<Credentials> {
  const app = await launchApp(profileDir('measure-render-mobile'));
  try {
    // Plus: free caps a library at 200 links (web/fixtures/plan.ts).
    await grantPlusAndLoad(app.page, app.credentials.username);
    await restoreOnWeb(app.page, runDir, options.library, options.links, options);
    return app.credentials;
  } finally {
    await app.close();
  }
}

// The device signs in, from a wiped state (flows/sign-in-settle.yaml), and the Data
// card is polled until the pull has landed. It ends on the links screen.
async function signInSettled(
  credentials: Credentials,
  width: E2EWidth,
  options: Options,
): Promise<void> {
  console.log('signing the device in to pull it…');
  if (options.platform === 'android') await signInByAdb(options, credentials, width);
  else {
    await flow('sign-in-settle.yaml', options, {
      USERNAME: credentials.username,
      PASSWORD: credentials.password,
      E2E_WIDTH: width,
    });
  }
  const pulledMs = await waitForSync(options);
  console.log(`  (pulled in ${seconds(pulledMs)}, seen settled — not probed)`);
  await flow('close-settings.yaml', options);
  // `--data live` and `--data hosts`: the device's extraction mode checked, and set,
  // through the real control (flows/render-extraction-all.yaml). Under `hosts` the
  // mode is what licenses the favicon guess for a synced link, not extraction
  // (docs/link-extraction-favicons.md).
  if (options.data === 'live' || options.data === 'hosts') {
    await flow('render-extraction-all.yaml', options, { E2E_WIDTH: width });
  }
}

// The native browse leg: web's `browse` by the native route. Per run, from the top
// of Show All, NATIVE_BROWSE_STEPS short drags (flows/render-browse-step.yaml),
// each followed by a NATIVE_BROWSE_PAUSE_MS hold — long enough for the previews
// drain to take the rows on screen — with the row at the top read off the view
// hierarchy before and after the hold: a move there is previews landing on the
// rows being read and shifting them. The probe's `scroll` window spans it all for
// dropped frames, and `--record` reads it for blank space. Under `--data live`,
// rows whose title came from a bracemark.com page (`· Bracemark`) are counted off
// the same hierarchy: the positive control that extraction ran.
const NATIVE_BROWSE_STEPS = 8;
const NATIVE_BROWSE_PAUSE_MS = 2500;

async function measureBrowse(
  runDir: string,
  layout: Layout,
  width: E2EWidth,
  options: Options,
): Promise<RenderRun[]> {
  const runs: RenderRun[] = [];
  await pickLayout(layout, width, options);
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  for (let run = 1; run <= options.repeat; run++) {
    console.log(`\nbrowse, ${layout} layout, run ${run}/${options.repeat}`);
    await openShowAll(width, options);
    const moves: (number | null)[] = [];
    let extractedRowsSeen = 0;
    await flow('probe-begin.yaml', options, { LABEL: 'scroll' });
    const blank = await recorded(runDir, options, `browse-${layout}-${run}`, async () => {
      for (let step = 0; step < NATIVE_BROWSE_STEPS; step++) {
        await flow('render-browse-step.yaml', options);
        const before = await firstWholeRow(options);
        await new Promise((resolve) => setTimeout(resolve, NATIVE_BROWSE_PAUSE_MS));
        const rows = await rowsOnScreen(options);
        const row = rows.find((candidate) => candidate.label.startsWith(before.key));
        moves.push(row ? row.top - before.top : null);
        extractedRowsSeen = Math.max(
          extractedRowsSeen,
          rows.filter((candidate) => / · Bracemark\b/.test(candidate.label)).length,
        );
      }
    });
    await flow('probe-end.yaml', options, { LABEL: 'scroll' });
    const reading = await readWindow(options, 'scroll');
    console.log(
      `  pauses moved the row at the top ${moves.map((m) => (m === null ? 'off' : `${m}`)).join(', ')} px; ` +
        `up to ${extractedRowsSeen} extracted rows on screen`,
    );
    runs.push({
      leg: 'browse',
      layout,
      run,
      ...reading,
      blank,
      browse: { moves, extractedRowsSeen },
    });
  }
  return runs;
}

// The native anchor leg: whether the list HOLDS ITS PLACE when a View options
// change lands — web's anchor windows, by the only route a native run has, the
// view hierarchy. From Show All flung to its middle and at rest, per option: the
// first row wholly inside the list read off the hierarchy (its label, and its top
// on screen), the change made through the real sheet (flows/render-view-option
// .yaml), and the same row read again once things settle. The move is net, from
// before the sheet opened to after it closed — a jump and its correction inside
// the sheet's time are not seen — and `lost` means the row left the screen.
// Defined for the default preset's values, which each step goes from and back to.
interface AnchorRun {
  leg: string;
  layout: Layout;
  row: string;
  movePx: number | null;
}

const ANCHOR_FLINGS = 4;
const ANCHOR_SETTLE_MS = 2000;

const NATIVE_OPTION_STEPS: Record<
  Layout,
  { name: string; trigger: string; to: string; back: string }[]
> = {
  list: [
    { name: 'title-lines', trigger: 'view-list-title-lines', to: '3', back: '2' },
    { name: 'tag-lines', trigger: 'view-list-tag-lines', to: '3', back: '1' },
    { name: 'image', trigger: 'view-list-image', to: 'none', back: 'none' },
    { name: 'tags', trigger: 'view-list-tags', to: 'none', back: 'none' },
  ],
  card: [
    { name: 'card-size', trigger: 'view-card-size', to: 'small', back: 'medium' },
    { name: 'image', trigger: 'view-card-image', to: 'off', back: 'tall' },
    { name: 'title-lines', trigger: 'view-card-title-lines', to: '3', back: '2' },
    { name: 'tag-lines', trigger: 'view-card-tag-lines', to: '3', back: '1' },
    { name: 'tags', trigger: 'view-card-tags', to: 'none', back: 'none' },
  ],
};

async function measureAnchors(
  layout: Layout,
  width: E2EWidth,
  options: Options,
): Promise<AnchorRun[]> {
  if (options.preset !== 'default') {
    console.log(`\nanchor, ${layout}: skipped — its steps are written for the default preset`);
    return [];
  }
  await pickLayout(layout, width, options);
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  await openShowAll(width, options);
  await flow('render-anchor-down.yaml', options, { FLINGS: String(ANCHOR_FLINGS) });
  await new Promise((resolve) => setTimeout(resolve, ANCHOR_SETTLE_MS));
  const runs: AnchorRun[] = [];
  const optionId = (trigger: string, value: string) =>
    value === 'none' ? 'none' : `${trigger}-${value}`;
  for (const step of NATIVE_OPTION_STEPS[layout]) {
    console.log(`\nanchor ${step.name}, ${layout} layout`);
    const before = await firstWholeRow(options);
    await flow('render-view-option.yaml', options, {
      TRIGGER: step.trigger,
      OPTION: optionId(step.trigger, step.to),
    });
    await new Promise((resolve) => setTimeout(resolve, ANCHOR_SETTLE_MS));
    const after = await rowTop(options, before.key);
    const movePx = after === null ? null : after - before.top;
    console.log(`  "${before.key}…" moved ${movePx === null ? 'off the screen' : `${movePx} px`}`);
    runs.push({ leg: `anchor ${step.name}`, layout, row: before.key, movePx });
    await flow('render-view-option.yaml', options, {
      TRIGGER: step.trigger,
      OPTION: optionId(step.trigger, step.back),
    });
    await new Promise((resolve) => setTimeout(resolve, ANCHOR_SETTLE_MS));
  }
  return runs;
}

// The link rows inside `links-list` on screen now, by their labels: a row's label
// carries its host (`/\.\w+/`), which is how topRow tells rows from the rest.
async function rowsOnScreen(
  options: Options,
): Promise<{ label: string; top: number; listTop: number }[]> {
  const root = parseHierarchy(await maestroHierarchy(options));
  const [list] = findNodes(root, (attributes) => attributes['resource-id'] === 'links-list');
  if (!list) throw new Error('no links-list on screen to anchor on');
  const listTop = boxOf(list).top;
  return findNodes(list, (attributes) =>
    /\.\w+/.test(attributes.accessibilityText || attributes.text || ''),
  ).map((node) => ({
    // A row with no preview image leads its label with the fallback's letter
    // (`L, lab.example.dev/…`), which comes and goes with the image option — kept,
    // it made the image step's row unfindable afterwards.
    label: (node.attributes?.accessibilityText || node.attributes?.text || '')
      .replaceAll('\n', ' ')
      .replace(/^\S, /, ''),
    top: boxOf(node).top,
    listTop,
  }));
}

// The first row wholly below the list's top edge: a key off the front of its
// label (the title leads it, and the fields after it can change with the option),
// and its top on screen.
async function firstWholeRow(options: Options): Promise<{ key: string; top: number }> {
  const rows = (await rowsOnScreen(options)).filter((row) => row.top >= row.listTop);
  const [first] = rows.sort((a, b) => a.top - b.top);
  if (!first) throw new Error('no whole link row in links-list to anchor on');
  return { key: first.label.slice(0, 40), top: first.top };
}

async function rowTop(options: Options, key: string): Promise<number | null> {
  const row = (await rowsOnScreen(options)).find((candidate) => candidate.label.startsWith(key));
  return row ? row.top : null;
}

function reportAnchors(anchors: AnchorRun[]): void {
  if (anchors.length === 0) return;
  printTable(
    ['anchor', 'layout', 'row', 'moved'],
    anchors.map((run) => [
      run.leg,
      run.layout,
      `${run.row.slice(0, 28)}…`,
      run.movePx === null ? 'off the screen' : `${run.movePx} px`,
    ]),
  );
}

// The idle control (header): the window opened and closed by two flows, and the
// runner's own wait between them, so no Maestro command is polling the device
// while it is open.
async function measureIdle(options: Options): Promise<RenderRun[]> {
  const runs: RenderRun[] = [];
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  for (let run = 1; run <= options.repeat; run++) {
    console.log(`\nidle, run ${run}/${options.repeat}`);
    await flow('probe-begin.yaml', options, { LABEL: 'idle' });
    await new Promise((resolve) => setTimeout(resolve, IDLE_MS));
    await flow('probe-end.yaml', options, { LABEL: 'idle' });
    runs.push({ leg: 'idle', layout: null, run, ...(await readWindow(options, 'idle')) });
  }
  return runs;
}

// The probe's reading for LABEL, then the app's memory: read after the window
// has closed, so the dump (a binder call into the app on Android) costs the
// reading nothing. The render leg's second instrument because a first session
// fetches and decodes a preview image per row it shows — 1,000 of them in a
// `first-session` window — and an app killed for its memory shows the probe
// nothing at all (docs/e2e.md, _the render leg_, **memory**).
async function readWindow(
  options: Options,
  label: string,
): Promise<{ reading: StallReading; calibration: StallCalibration; memory?: MemoryReading }> {
  const probe = await readProbe(options, label);
  return { ...probe, memory: await memoryOf(options) };
}

function memoryOf(options: Options): Promise<MemoryReading | undefined> {
  return readMemory(options.platform, options.deviceId, APP_ID);
}

// A flow, under a CPU profile when the run asks for one.
async function profiled(
  runDir: string,
  options: Options,
  name: string,
  run: () => Promise<void>,
): Promise<void> {
  if (!options.profile) return run();
  const session = await startProfile();
  await run();
  printSummary(name, await session.stop(join(runDir, `${name}.cpuprofile`)));
}

async function measureLayout(
  runDir: string,
  layout: Layout,
  width: E2EWidth,
  options: Options,
): Promise<RenderRun[]> {
  await pickLayout(layout, width, options);
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  const runs: RenderRun[] = [];
  for (let run = 1; run <= options.repeat && options.legs.includes('scroll'); run++) {
    console.log(`\nscroll, ${layout} layout, run ${run}/${options.repeat}`);
    await openShowAll(width, options);
    const blank = await recorded(runDir, options, `scroll-${layout}-${run}`, () =>
      profiled(runDir, options, `scroll-${layout}-${run}`, () => scrollFlow('scroll', options)),
    );
    runs.push({ leg: 'scroll', layout, run, ...(await readWindow(options, 'scroll')), blank });
  }
  if (width !== 'wide') return runs;
  if (options.legs.includes('rail')) await openShowAll(width, options);
  for (let run = 1; run <= options.repeat && options.legs.includes('rail'); run++) {
    console.log(`\nrail, ${layout} layout, run ${run}/${options.repeat}`);
    await flow('render-rail.yaml', options, { TOGGLES: String(options.toggles) });
    runs.push({ leg: 'rail', layout, run, ...(await readWindow(options, 'rail')) });
  }
  return runs;
}

// The scroll window's flings (flows/render-scroll.yaml) under the probe's LABEL,
// from wherever the list is now: openShowAll first.
async function scrollFlow(label: 'scroll' | 'first-session', options: Options): Promise<void> {
  await flow('render-scroll.yaml', options, {
    LABEL: label,
    FLINGS: String(options.flings),
    TOP_ROW: await topRow(options),
  });
}

// A scroll window under a screen recording when the run asks for one, read for
// blank bands once it is written (blank-video.ts). The list's band of the screen
// is below the topbar and above the FAB. A band is 15% of the screen — more than
// a row's height, so a short row's flat margins either side of its ⋯ in the
// masked strip can't make one.
//
// The probe's readout and controls sit over the band's lower leading corner and
// are masked. ⚠ THE MASK IS READ OFF THE SCREEN, NOT FIXED. It was fixed at what
// an iPhone 17 Pro recording showed (2026-12-06: x to 45%, y 57–82%), but the
// probe is placed in points from the bottom (`bottom-36`, measure-probe.tsx), so
// on a shorter screen it sits higher: on the iPhone Duo's outer screen (678 pt
// against 874) the readout's top rows fell outside that mask, where their text
// would break every pixel row and hide a blank band behind it. So each window
// takes the probe's own boxes from the hierarchy, padded upward because the
// readout grows upward as a reading wraps, and falls back to the measured one.
const BLANK_BAND = {
  top: 0.14,
  bottom: 0.86,
  minBand: 0.15,
  mask: { right: 0.47, top: 0.57, bottom: 0.82 },
};

// The band's mask and its trailing edge, off this screen: the probe's own boxes
// and the list's (`links-list`), as fractions of the screen.
async function screenBand(
  options: Options,
): Promise<Pick<Parameters<typeof readBlankBands>[1], 'mask' | 'right'>> {
  const root = parseHierarchy(await maestroHierarchy(options));
  const screen = screenBox(root);
  const width = screen.right - screen.left;
  const height = screen.bottom - screen.top;
  const probe = findNodes(root, (attributes) => {
    const id = attributes['resource-id'] ?? '';
    return (
      id === 'measure-stall-reading' || id === 'measure-end' || id.startsWith('measure-begin-')
    );
  }).map(boxOf);
  const list = findNodes(root, (attributes) => attributes['resource-id'] === 'links-list').map(
    boxOf,
  );
  const right = list.length ? Math.min(1, (list[0].right - screen.left) / width) : undefined;
  if (probe.length === 0) return { mask: BLANK_BAND.mask, right };
  const probeRight = Math.max(...probe.map((box) => box.right)) - screen.left;
  const probeTop = Math.min(...probe.map((box) => box.top)) - screen.top;
  const probeBottom = Math.max(...probe.map((box) => box.bottom)) - screen.top;
  return {
    right,
    mask: {
      right: Math.min(1, probeRight / width + 0.03),
      top: Math.max(0, probeTop / height - 0.08),
      bottom: Math.min(1, probeBottom / height + 0.02),
    },
  };
}

async function recorded(
  runDir: string,
  options: Options,
  name: string,
  run: () => Promise<void>,
): Promise<BlankVideoReading | undefined> {
  if (!options.record) {
    await run();
    return undefined;
  }
  const [display, band] = [await simulatorDisplay(options.deviceId), await screenBand(options)];
  const recording = await recordSimulator(options.deviceId, join(runDir, `${name}.mp4`), display);
  try {
    await run();
  } finally {
    await recording.stop();
  }
  const blank = await readBlankBands(recording.file, { ...BLANK_BAND, ...band });
  const mask = band.mask ?? BLANK_BAND.mask;
  console.log(
    `  blank bands in ${blank.blankFrames}/${blank.frames} frames, tallest ${blank.worstBandPct}% ` +
      `of the screen${blank.worstStill ? ` (${blank.worstStill})` : ''}` +
      `${display ? ` — display ${display}` : ''}, mask x<${pct(mask.right)} ` +
      `y ${pct(mask.top)}–${pct(mask.bottom)}` +
      `${band.right === undefined ? '' : `, list x<${pct(band.right)}`}`,
  );
  return blank;
}

function pct(fraction: number): string {
  return `${Math.round(fraction * 100)}%`;
}

// The first-session leg (header), per run: a wiped sign-in, the pull waited out
// unmeasured — a race with it would read differently every run — the layout, and
// the flings on Show All. What the window then holds is what a first scroll pays
// after the pull: the preview image of every row it brings in, fetched and
// written as the rows mount. Only the rows My List had on screen while the pull
// ran are warm, and Show All interleaves them with ~30 times as many.
async function measureFirstSessions(
  runDir: string,
  credentials: Credentials,
  layout: Layout,
  width: E2EWidth,
  options: Options,
): Promise<RenderRun[]> {
  const runs: RenderRun[] = [];
  for (let run = 1; run <= options.repeat; run++) {
    console.log(`\nfirst-session, ${layout} layout, run ${run}/${options.repeat}`);
    await signInSettled(credentials, width, options);
    await pickLayout(layout, width, options);
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    await openShowAll(width, options);
    const memoryBefore = await memoryOf(options);
    const before = options.data === 'hosts' ? await faviconCounts(runDir, options) : undefined;
    const blank = await recorded(runDir, options, `first-session-${layout}-${run}`, () =>
      profiled(runDir, options, `first-session-${layout}-${run}`, () =>
        scrollFlow('first-session', options),
      ),
    );
    const reading = await readWindow(options, 'first-session');
    const favicons =
      before === undefined ? undefined : await faviconsSince(runDir, options, before);
    runs.push({ leg: 'first-session', layout, run, ...reading, memoryBefore, blank, favicons });
  }
  return runs;
}

// The favicon rows in the app's own store (expo-react data/db.ts, `favicons`),
// read off the device's sqlite from outside the app (runner/device-files.ts): all
// of them, and the `ok` ones whose icon is on disk.
async function faviconCounts(runDir: string, options: Options): Promise<FaviconCounts> {
  const count = (where?: string) =>
    countAppRows({
      platform: options.platform,
      deviceId: options.deviceId,
      tables: ['favicons'],
      workDir: join(runDir, 'favicon-count'),
      where,
    });
  return { all: await count(), ok: await count("status = 'ok'") };
}

interface FaviconCounts {
  all: number;
  ok: number;
}

// The first-session window's favicon count, and its positive control: a wiped
// device scrolling Show All meets hosts it has never asked for, so none written
// means the guess never ran — the mode below `all` — and the window measured a
// list with nothing landing on it. No real icon means only the `.invalid` tail
// answered: the owned hosts (kept off the first screens, measure/library.ts) never
// landed, so the window held no decode and no swap.
async function faviconsSince(
  runDir: string,
  options: Options,
  before: FaviconCounts,
): Promise<{ inWindow: number; atRest: number; icons: number }> {
  const inWindow = await faviconCounts(runDir, options);
  await new Promise((resolve) => setTimeout(resolve, FAVICON_REST_MS));
  const atRest = await faviconCounts(runDir, options);
  const counts = {
    inWindow: inWindow.all - before.all,
    atRest: atRest.all - inWindow.all,
    icons: atRest.ok - before.ok,
  };
  console.log(
    `  ${counts.inWindow} favicon rows written inside the window, ` +
      `${counts.atRest} in the ${FAVICON_REST_MS / 1000} s at rest after it; ` +
      `${counts.icons} of them real icons`,
  );
  if (counts.inWindow + counts.atRest === 0) {
    throw new Error(
      'first-session under --data hosts wrote no favicon row: is the link previews mode `all`?',
    );
  }
  if (counts.icons === 0) {
    throw new Error(
      'first-session under --data hosts stored no real icon: can the device reach bracemark.com?',
    );
  }
  return counts;
}

// The late-previews leg (header), per run: a fresh account restored on web with
// its links only, the device's wiped sign-in pulling them bare, the layout and
// Show All, and only THEN the previews restored on web, after the device's last
// cycle (the layout pick's), so the window's Sync is what brings them in.
async function measureLatePreviews(
  runDir: string,
  layout: Layout,
  width: E2EWidth,
  options: Options,
): Promise<RenderRun[]> {
  if (options.library !== 'full') {
    throw new Error('late-previews splits the plus-full library; it takes no --library');
  }
  const linksBackup = join(runDir, `late-links-${options.links}-${options.data}.zip`);
  const previewsBackup = join(runDir, `late-previews-${options.links}-${options.data}.zip`);
  await writeSplitBackups(linksBackup, previewsBackup, options.links, {
    data: options.data,
    preset: options.preset,
  });
  const runs: RenderRun[] = [];
  for (let run = 1; run <= options.repeat; run++) {
    console.log(`\nlate-previews, ${layout} layout, run ${run}/${options.repeat}`);
    const credentials = await onWeb(undefined, async (page, account) => {
      await grantPlusAndLoad(page, account.username);
      console.log(`restoring ${options.links.toLocaleString('en-US')} links, no previews…`);
      await importBackup(page, linksBackup);
    });
    await signInSettled(credentials, width, options);
    await pickLayout(layout, width, options);
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    await openShowAll(width, options);
    await onWeb(credentials, async (page, account) => {
      // Every session loads the plan for itself: without it this one reads Free,
      // and the restore is refused at the 200-link cap.
      await grantPlusAndLoad(page, account.username);
      console.log('restoring the previews on web…');
      await importBackup(page, previewsBackup);
    });

    const topRowPattern = await topRow(options);
    const memoryBefore = await memoryOf(options);
    const name = `late-previews-${layout}-${run}`;
    const blank = await recorded(runDir, options, name, () =>
      profiled(runDir, options, name, async () => {
        // Three times the scroll leg's flings: the list keeps moving, away from the
        // top, for as long as the pull's first batches take.
        const flings = String(options.flings * LATE_FLING_FACTOR);
        await flow('render-late-down.yaml', options, { FLINGS: flings, TOP_ROW: topRowPattern });
        await new Promise((resolve) => setTimeout(resolve, LATE_REST_MS));
        await flow('render-late-up.yaml', options, { FLINGS: flings });
      }),
    );
    const reading = await readWindow(options, 'late-previews');
    runs.push({ leg: 'late-previews', layout, run, ...reading, memoryBefore, blank });
  }
  return runs;
}

// A web session for the late-previews leg: a new account when `existing` is
// undefined, else a sign-in to it. Closed when `work` ends; returns the account.
async function onWeb(
  existing: Credentials | undefined,
  work: (page: Page, account: AccountCredentials) => Promise<void>,
): Promise<Credentials> {
  const app = await launchApp(profileDir('measure-render-mobile-late'), {
    ...(existing ? { existing: existing as AccountCredentials } : {}),
  });
  try {
    await work(app.page, app.credentials);
    return app.credentials;
  } finally {
    await app.close();
  }
}

// The layout picked in Settings → Appearance, with the preset's title-lines cap
// checked on the same page (flows/render-layout.yaml), and back to the links list.
async function pickLayout(layout: Layout, width: E2EWidth, options: Options): Promise<void> {
  await flow('render-layout.yaml', options, {
    LAYOUT: LAYOUTS[layout],
    LAYOUT_ID: layout,
    TITLE_LINES: String(PRESET_TITLE_LINES[options.preset]),
    E2E_WIDTH: width,
  });
}

// The whole library, at the top of its first page, with the view change's own
// reads out of the first window's way (flows/render-show-all.yaml).
async function openShowAll(width: E2EWidth, options: Options): Promise<void> {
  const rows = FIRST_ROWS[options.library];
  await flow('render-show-all.yaml', options, {
    LIST_ROW: rows.list,
    TAG_ROW: rows.tag,
    E2E_WIDTH: width,
  });
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
}

// The row at the top of the list, as a pattern for the scroll flow's positive
// control. Its whole label, because the seed repeats a title every 24 links
// (docs/e2e.md, _scale, loading and offline_): a title alone can be on screen
// again at the turn, and the control would fail on a list that had moved.
async function topRow(options: Options): Promise<string> {
  const root = parseHierarchy(await maestroHierarchy(options));
  const [list] = findNodes(root, (attributes) => attributes['resource-id'] === 'links-list');
  if (!list) throw new Error('no links-list on screen to take the top row from');
  const labelled = findNodes(list, (attributes) =>
    /\.\w+/.test(attributes.accessibilityText || attributes.text || ''),
  );
  const [top] = labelled.sort((a, b) => boxOf(a).top - boxOf(b).top);
  const label = top?.attributes?.accessibilityText || top?.attributes?.text;
  if (!label) throw new Error('no link row in links-list to take the top row from');
  console.log(`  (top row: ${label.replaceAll('\n', ' ')})`);
  // Up to the relative time, which can tick over between this read and the assert:
  // a pattern that no longer matches would pass on a list that never moved.
  const stable = label.replace(/, Updated .*$/s, '');
  return `${stable.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('\n', '.*')}.*`;
}

// The tree legs, once each, after the layouts — no layout changes what they
// mount. Both start on the links screen and end there.
async function measureTrees(
  runDir: string,
  width: E2EWidth,
  options: Options,
): Promise<RenderRun[]> {
  const runs: RenderRun[] = [];

  if (options.legs.includes('sidebar')) {
    const rows = FIRST_ROWS[options.library];
    for (let run = 1; run <= options.repeat; run++) {
      console.log(`\nsidebar, run ${run}/${options.repeat}`);
      await profiled(runDir, options, `sidebar-${run}`, () =>
        flow('render-sidebar.yaml', options, {
          TOGGLES: String(options.toggles),
          LIST_ROW: rows.list,
          TAG_ROW: rows.tag,
          E2E_WIDTH: width,
        }),
      );
      runs.push({ leg: 'sidebar', layout: null, run, ...(await readWindow(options, 'sidebar')) });
    }
  }

  if (options.legs.includes('settings')) {
    await flow('open-settings-misc.yaml', options, { E2E_WIDTH: width });
    // Misc's own reads, and the pause the links screen's reads took as Settings
    // covered it, out of the first window's way.
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    for (const target of SETTINGS_TARGETS) {
      const leg = `settings ${target.section}`;
      for (let run = 1; run <= options.repeat; run++) {
        console.log(`\n${leg}, run ${run}/${options.repeat}`);
        await profiled(runDir, options, `settings-${target.section}-${run}`, () =>
          flow('render-settings.yaml', options, {
            SECTION: target.section,
            TITLE: target.title,
            ROW: target.row ?? 'none',
            E2E_WIDTH: width,
          }),
        );
        const label = `settings-${target.section}`;
        runs.push({ leg, layout: null, run, ...(await readWindow(options, label)) });
      }
    }
    await flow('close-settings.yaml', options);
  }

  if (options.legs.includes('dialogs')) {
    await openShowAll(width, options);
    await flow('bulk-enter.yaml', options);
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
    for (const window of DIALOG_WINDOWS) {
      for (let run = 1; run <= options.repeat; run++) {
        console.log(`\n${window}, run ${run}/${options.repeat}`);
        await profiled(runDir, options, `${window}-${run}`, () =>
          flow('render-dialogs.yaml', options, {
            WINDOW: window,
            TOGGLES: String(options.toggles),
          }),
        );
        runs.push({ leg: window, layout: null, run, ...(await readWindow(options, window)) });
      }
    }
    await flow('bulk-exit.yaml', options);
  }

  return runs;
}

// The views leg (header), per target and run: from Show All, a list or a tag
// picked in the links sidebar (flows/render-views.yaml), timed in the app from the
// view change to its rows (`answerMs`). Web starts from an empty search, so that no
// row is on screen until the target's are; the app times the view itself and
// needs no such start, so the run starts where the search leg's does. The
// targets are `plus-full`'s, so another `--library` skips the leg.
async function measureViews(
  runDir: string,
  width: E2EWidth,
  options: Options,
): Promise<RenderRun[]> {
  if (options.library !== 'full') {
    console.log(
      `\nviews: skipped — its targets are plus-full’s, not --library ${options.library}’s`,
    );
    return [];
  }
  const runs: RenderRun[] = [];
  for (const target of VIEW_TARGETS) {
    const label = `views-${target.name}`;
    for (let run = 1; run <= options.repeat; run++) {
      console.log(`\nviews ${target.name}, run ${run}/${options.repeat}`);
      await openShowAll(width, options);
      await profiled(runDir, options, `${label}-${run}`, () =>
        flow('render-views.yaml', options, {
          LABEL: label,
          KIND: target.kind,
          ROW: target.id,
          TITLE: target.item,
          LIST_ROW: FIRST_ROWS[options.library].list,
          E2E_WIDTH: width,
        }),
      );
      const reading = await readWindow(options, label);
      if (reading.reading.answerMs === undefined) {
        throw new Error(`${label}: the window closed with no answer timed — did the view change?`);
      }
      runs.push({ leg: `views ${target.name}`, layout: null, run, ...reading });
    }
  }
  return runs;
}

// The search leg (header), per query and run: from Show All, a committed text
// search (flows/render-search.yaml), timed in the app from the view change to
// its rows (`answerMs`). Every query starts from Show All here, where web starts
// a matching one from an empty search: web reads the answer off the DOM, which
// can't tell Show All's rows from `example`'s, and the app times the view itself.
async function measureSearch(
  runDir: string,
  width: E2EWidth,
  options: Options,
): Promise<RenderRun[]> {
  const runs: RenderRun[] = [];
  for (const query of SEARCH_QUERIES) {
    const label = `search-${query.name}`;
    for (let run = 1; run <= options.repeat; run++) {
      console.log(`\nsearch ${query.name}, run ${run}/${options.repeat}`);
      await openShowAll(width, options);
      await profiled(runDir, options, `${label}-${run}`, async () => {
        // Android types through adb, as its sign-in does (native.ts, `signInByAdb`).
        if (options.platform !== 'android') {
          await flow('render-search.yaml', options, { LABEL: label, WORD: query.word });
          return;
        }
        await flow('render-search-open.yaml', options, { LABEL: label });
        await typeByAdb(options.deviceId, query.word);
        await flow('render-search-commit.yaml', options, { LABEL: label });
      });
      const reading = await readWindow(options, label);
      if (reading.reading.answerMs === undefined) {
        throw new Error(`${label}: the window closed with no answer timed — did the view change?`);
      }
      runs.push({ leg: `search ${query.name}`, layout: null, run, ...reading });
    }
  }
  return runs;
}

// The dialogs leg's two windows: the Move to dialog's list tree and the Edit tags
// dialog's tag rows, both opened from the bulk bar (flows/render-dialogs.yaml).
const DIALOG_WINDOWS = ['dialogs-move', 'dialogs-tags'] as const;

// --- the report ---------------------------------------------------------------------

function report(runs: RenderRun[]): void {
  const rows = runs.map(({ leg, layout, run, reading, memory, memoryBefore }) => [
    leg,
    layout ?? '—',
    String(run),
    String(reading.droppedFrames ?? '—'),
    `${reading.longestMs.toLocaleString('en-US')} ms`,
    `${reading.blockingMs.toLocaleString('en-US')} ms`,
    String(reading.stalls),
    seconds(reading.wallMs),
    reading.answerMs === undefined ? '—' : `${reading.answerMs.toLocaleString('en-US')} ms`,
    reading.lateness ? `${reading.ticks} · ${reading.lateness.join('/')}` : '—',
    memoryBefore ? `${formatMemory(memoryBefore)} → ${formatMemory(memory)}` : formatMemory(memory),
  ]);
  const blanks = runs.filter((run) => run.blank);
  printTable(
    [
      'leg',
      'layout',
      'run',
      'dropped frames',
      'longest',
      'blocking',
      'stalls',
      'wall',
      'answer',
      'gaps · 0/1/2/3+ late',
      'memory after',
    ],
    rows,
  );

  if (blanks.length > 0) {
    printTable(
      ['blank space', 'layout', 'run', 'frames with a band', 'tallest band'],
      blanks.map(({ leg, layout, run, blank }) => [
        leg,
        layout ?? '—',
        String(run),
        `${blank?.blankFrames}/${blank?.frames}`,
        `${blank?.worstBandPct}% of the screen`,
      ]),
    );
  }

  // The median per leg and layout — the number to compare across a change.
  const groups = new Map<string, RenderRun[]>();
  for (const run of runs) {
    const key = run.layout ? `${run.leg} ${run.layout}` : run.leg;
    groups.set(key, [...(groups.get(key) ?? []), run]);
  }
  printTable(
    ['median', 'dropped frames', 'longest', 'blocking', 'answer'],
    [...groups].map(([key, group]) => [
      key,
      String(median(group.map((run) => run.reading.droppedFrames ?? 0))),
      `${median(group.map((run) => run.reading.longestMs))} ms`,
      `${median(group.map((run) => run.reading.blockingMs))} ms`,
      group[0].reading.answerMs === undefined
        ? '—'
        : `${median(group.map((run) => run.reading.answerMs ?? 0)).toLocaleString('en-US')} ms`,
    ]),
  );
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

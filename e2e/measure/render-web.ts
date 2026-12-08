import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { type BrowserContext, expect, type Page } from '@playwright/test';

import { E2E_ROOT, MEASURE_OUTPUT, profileDir } from '../paths';
import { type StaticOrigin, staticOrigin } from '../pwa/fixtures/origin';
import { createRunId, waitForApi, writeJson } from '../runner/lib';
import { capture } from '../runner/process';
import { assertOriginOwnedByRepo, assertPortFree } from '../runner/stack';
import { stageLocalWebExport } from '../runner/web-export';
import { waitForSync } from '../seed/steps';
import { type Credentials } from '../web/fixtures/account';
import { API_URL, CHROME_PATH, WEB_URL } from '../web/fixtures/env';
import { launchApp } from '../web/fixtures/launch';
import { openSearchBox } from '../web/fixtures/layout';
import { openSidebarItem } from '../web/fixtures/links';
import { grantPlusAndLoad } from '../web/fixtures/plan';
import { type OptionPreset, parseOptionPreset, PRESET_TITLE_LINES } from './layout-presets';
import {
  type LibraryData,
  parseLibraryData,
  writeBackupLibrary,
  writeLargeBackup,
  writeSplitBackups,
  writeWorstBackup,
} from './library';
import { calibrate, type Calibration, instrument, type LegResult, measureLeg } from './main-thread';
import { printTable } from './native';

// What scrolling the links list and docking/undocking its rail cost
// bracemark-web's main thread, per link layout, and what mounting the list and
// tag trees costs it — the render leg (docs/e2e.md, _the render leg_), beside
// measure/render-mobile.ts for bracemark-expo.
//
//   npm run dev                                   # the api (only it is borrowed)
//   npm run measure:render:web                    # 1,000 links, CPU 4x slower
//   npm run measure:render:web -- --cpu 6 --repeat 5 --layouts list
//   npm run measure:render:web -- --library worst --legs sidebar,settings
//   npm run measure:render:web -- --options max   # the heaviest display options
//   npm run measure:render:web -- --data seed --options default  # as before 2026-12-06
//   npm run measure:render:web -- --data hosts --layouts list --repeat 1 \
//     --legs first-session,browse                 # a favicon per host, ~330 hosts
//   npm run measure:render:web -- --trace         # + a DevTools trace per run
//   npm run measure:render:web -- --layouts list --repeat 1 \
//     --legs first-session,scroll,anchor,search,views   # the quick pass, ~10 min
//   npm run measure:render:web -- --dev           # the dev server on :3000 instead
//
// NOT A TEST, for measure/data-web.ts's reason. The production export by
// default and the CPU slowed inside each window only, for the reasons that file
// gives; the same instrument (main-thread.ts), with its positive control first.
//
// One fresh Plus account, restored from a `plus-full`-shaped backup WITH its
// preview images and left to sync to rest — the VARIED library by default
// (`--data`, measure/library.ts: titles of every length, more tags, a 1024-px
// preview on most links), under the display options of `--options`
// (measure/layout-presets.ts: default, max or min). First, per layout, the one
// leg that is NOT at rest:
//
//   first-session  a NEW browser profile signs in to the account, per run, and
//             makes the scroll leg's scroll on Show All, so every preview image
//             past what the app had on screen before is fetched inside the
//             window. The scroll the first sign-in on a device makes, which the
//             legs below never see: their library is warm (docs/e2e.md, _the
//             render leg_, **the first session**).
//
//   late-previews  (opt-in: `--legs late-previews`) the previews arrive DURING the
//             scroll. Per run, a fresh account is restored with its links only
//             (measure/library.ts, `writeSplitBackups`), a reader profile signs in
//             and pulls bare rows, then a writer profile restores the previews — every
//             extraction and image — and pushes them. The window opens, presses the
//             ⋯ menu's Sync, and wheels down while that pull lands, so each batch of
//             previews reaches a list that is scrolled away from the top. What the
//             window prices is that pull under a moving list, promotions and all
//             (docs/e2e.md, _the render leg_, **late previews**).
//
// Then per layout, on Show All, because `/links` opens on My List and that is 31
// links of the 1,000:
//
//   scroll    a fast wheel scroll down the list and back up, over the list's
//             own scroller (a wheel goes to the scroller under the pointer),
//             each run from the top of the first page.
//   rail      TOGGLES hide/show pairs of the docked rail. Each changes the list
//             pane's width, which re-measures every virtualized row.
//   browse    reading down the list rather than flinging it: BROWSE_STEPS short
//             scrolls, each followed by a pause long enough to settle on (the
//             previews drain extracts only rows the user stops on). Over each
//             pause the row at the top is tracked (`anchor`), so previews landing
//             on the rows being read — extracted under `--data live`, or arriving
//             with the next sync — show as a jump if they move them.
//   anchor    whether the list HOLDS ITS PLACE: from the middle of Show All, at
//             rest, the rail hidden and shown again, then the title-lines cap
//             changed in View options. Each window tracks the first row below the
//             list's top edge and reads how far it moved on screen with no scroll
//             asked for (VIEW_SCRIPT, `anchor`). A move is the jump a person sees.
//
// and then once, whatever the layout, the two TREE legs — the surfaces that
// mount a row per list and per tag, unvirtualized (docs/client-queries.md,
// _the tree surfaces mount every row_):
//
//   sidebar   TOGGLES collapse/expand pairs of the links sidebar's Lists and
//             Tags sections. An expand mounts every row the section holds:
//             the cost the first load pays, made repeatable.
//   settings  a switch from Settings → Misc to About (the baseline: a switch
//             with no table), to Lists and to Tags, each until its rows are in.
//
// then the VIEWS leg: a list, then a tag, picked in the sidebar, each from a view
// with no rows (an empty search) and timed to its first row — what moving around
// a big library costs, beside what scrolling it does;
//
// and last the SEARCH leg: a committed text search per SEARCH_QUERIES entry, from
// Enter to its answer on screen. Text words are never index-served, so a query
// that matches little walks most of the library, and one that matches nothing
// walks all of it — the read the design defers optimizing until it is measured
// (docs/client-queries.md, _alternatives deliberately not built (yet)_).
//
// The tree legs want a big tree, which `plus-full`'s 24 lists and 40 tags are
// not: `--library worst` restores `plus-worst` instead (measure/library.ts).
//
// Beside the long tasks, each window counts DROPPED FRAMES off a
// requestAnimationFrame loop (FRAME_SCRIPT below): a scroll's jank is a run of
// frames each a little over budget, and none of them is a long task.

const EXPORT_URL = process.env.E2E_MEASURE_URL ?? 'http://localhost:3001';

const LAYOUTS = { list: 'List', card: 'Card' } as const;
type Layout = keyof typeof LAYOUTS;

// The legs, in run order. first-session, scroll, rail and anchor run per layout;
// the tree legs once. `anchor` is web-only for now: its reading is the DOM's
// geometry, read every frame, which a native run has no cheap way to take. Shared with render-mobile.ts, which runs the same five and one more:
// `dialogs`, the Move and Tags pickers a link row opens — expo's mount every row
// in a dialog's ScrollView where web's are cmdk lists, so it is native-only and a
// web run skips it. So is `idle`, the native probe's floor: web's frame loop is
// requestAnimationFrame, which has none to measure (docs/e2e.md, _the render
// leg_, **the idle window**).
//
// `late-previews` is opt-in: each of its runs restores an account of its own, which
// would double a default run for a question only a change to promotion asks.
export const LEGS = [
  'idle',
  'first-session',
  'late-previews',
  'scroll',
  'rail',
  'browse',
  'anchor',
  'sidebar',
  'settings',
  'dialogs',
  'search',
  'views',
] as const;
export type Leg = (typeof LEGS)[number];
export const DEFAULT_LEGS: Leg[] = LEGS.filter((leg) => leg !== 'late-previews');

export function parseLegs(raw: string): Leg[] {
  const names = raw.split(',');
  const unknown = names.find((name) => !(LEGS as readonly string[]).includes(name));
  if (unknown) throw new Error(`--legs takes ${LEGS.join(', ')}, not ${unknown}`);
  return names as Leg[];
}

// Which library the run restores — `plus-full`'s shape scaled to `--links`,
// `plus-worst` as it is, or `plus-large`'s 300 lists and 300 tags as they are
// (seed/large.ts): the tree legs by shape, and by count.
export type Library = 'full' | 'worst' | 'large';

export function parseLibrary(raw: string): Library {
  if (raw !== 'full' && raw !== 'worst' && raw !== 'large') {
    throw new Error('--library is full, worst or large');
  }
  return raw;
}

// The search leg's queries, cheapest first. A text word matches as a substring
// of url ⊕ title (queries.ts `wordsMatch`), and the seed's vocabulary makes each
// count knowable (seed/library.ts): every url holds `example`, so the first page
// fills from the first rows walked; one link in 24 is about postgres, so a page
// walks about 24 times its length; and no link holds the last, so it walks the
// whole library — decoding every link and, for the title, every extraction
// (docs/client-queries.md, _IndexedDB indexes do the heavy lifting_) — before it
// can say there is nothing.
export const SEARCH_QUERIES = [
  { name: 'every', word: 'example' },
  { name: 'topic', word: 'postgres' },
  { name: 'none', word: 'zqxjvk' },
] as const;
// The view a matching query's window starts from: a search with no answer, so
// no row is on screen until the measured query's own rows are. Starting from
// Show All, whose every row holds `example`, the first one would already match.
export const SEARCH_START_EMPTY = 'qvzxqj';

// The views leg's targets: a list and a tag picked in the sidebar, each timed from
// the click to its rows on screen. Both are `plus-full`'s (seed/library.ts): a
// root list with sub-lists, and the first tag. `id` is the row's, which the native
// flow taps by (flows/render-views.yaml) — buildTree's first id in each tree.
export const VIEW_TARGETS = [
  { name: 'list', kind: 'list', item: 'Reading list', id: 'seed-list-00' },
  { name: 'tag', kind: 'tag', item: 'to-read', id: 'seed-tag-00' },
] as const;

// The settings leg's switches, baseline first. `row` is the rename field every
// row of the section carries (table-kit.tsx, both apps): a section's rows land
// a commit after its title, when the live read answers, and all in that one
// commit, so the first of them is the whole table. About has none.
export const SETTINGS_TARGETS = [
  { section: 'about', title: 'About', row: null },
  { section: 'lists', title: 'Lists', row: 'List name' },
  { section: 'tags', title: 'Tags', row: 'Tag name' },
] as const;

// One wheel notch every frame, this far: about 12,000 px/s, a flick on a
// trackpad rather than a reading pace — the scroll that outruns the render.
const WHEEL_PX = 200;
const WHEEL_INTERVAL_MS = 16;
// late-previews' wheel down: slow enough to keep the list moving while the pull lands.
const LATE_WHEEL_INTERVAL_MS = 200;

interface Options {
  library: Library;
  links: number;
  data: LibraryData;
  preset: OptionPreset;
  legs: Leg[];
  layouts: Layout[];
  wheels: number;
  toggles: number;
  repeat: number;
  cpuRate: number;
  trace: boolean;
  dev: boolean;
  build: boolean;
  headed: boolean;
}

// Where the anchor row sat on screen, over the window (VIEW_SCRIPT).
interface AnchorReading {
  // its link's address: which row was tracked.
  href: string;
  frames: number;
  // frames in which it moved more than a pixel from the frame before.
  shifts: number;
  // the furthest it got from where it started, and where it ended up.
  maxShiftPx: number;
  endShiftPx: number | null;
  // frames in which it was not mounted at all: pushed out of the rendered range.
  lostFrames: number;
}

interface RenderRun extends LegResult {
  // null on the tree legs, which no layout touches.
  layout: Layout | null;
  run: number;
  droppedFrames: number;
  // search only: Enter to the answer on screen — the first matching row, or the
  // empty state — read in the page, to within a 50 ms poll.
  answerMs?: number;
  // late-previews only: how far down the wheel got, and how long after it the
  // pull had landed.
  late?: { reachedPx: number; pullWaitMs: number };
  anchor?: AnchorReading;
  // `--data live` only: extractions the page's store gained over the window, and in
  // the LIVE_REST_MS after it with the list at rest — the auto drain extracts the
  // rows the user SETTLES on (the displayed-rows report waits 300 ms of stillness),
  // so a fling extracts little and its rest the rows it stopped on.
  extracted?: number;
  extractedAtRest?: number;
  // `--data hosts` only: favicon rows (an icon or a `none`) the page's store gained
  // over the window, and in the LIVE_REST_MS after it — one per host the window's
  // rows showed for the first time on this profile, a floor for the same reason —
  // and how many of those, in both, were real icons (`ok`, an owned host's).
  favicons?: number;
  faviconsAtRest?: number;
  faviconIcons?: number;
}

// Frames counted off requestAnimationFrame: a gap of more than one and a half
// budgets is a frame (or more) the page didn't paint. A string, not a function,
// for main-thread.ts's ⚠ — a function-form init script dies on esbuild's
// `__name` helper before installing anything.
const FRAME_SCRIPT = `(() => {
  const BUDGET = 1000 / 60;
  const state = { last: 0, dropped: 0 };
  const loop = (t) => {
    if (state.last && t - state.last > BUDGET * 1.5) {
      state.dropped += Math.round((t - state.last) / BUDGET) - 1;
    }
    state.last = t;
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
  window.__frames = {
    reset() { state.dropped = 0; state.last = 0; },
    read() { return state.dropped; },
  };
})();`;

interface FrameStore {
  reset(): void;
  read(): number;
}

// The anchor sampler, off requestAnimationFrame over the scroller `scroller()`
// marked (`data-measure-scroller`). A string, for FRAME_SCRIPT's reason; no
// template literal inside it, since this one is.
//
// The anchor is the first row link whose top is inside the viewport, by its
// address (unique per seeded link), found again every frame, since a row can
// remount: its top relative to the viewport's, every frame. With no scroll asked
// for, any movement is a jump. It reads layout once a frame, in the frame's own
// rAF, before the paint that would lay out anyway — little to add, but not
// nothing, so it runs only in the windows that report it.
//
// ⚠ It does NOT read blank space, and a per-frame coverage check here cannot: the
// virtualizer renders the new range synchronously in the scroll handler, which
// runs before rAF, so every frame a rAF samples is covered — such a sampler read 0
// at 6x CPU with 62 s of blocking (docs/e2e.md, _the render leg_, **the anchor
// sampler**). The blank a person sees is in the frames the compositor scrolls on
// its own while the main thread is busy, which no page script runs in.
const VIEW_SCRIPT = `(() => {
  const scrollerOf = () => {
    const found = document.querySelector('[data-measure-scroller]');
    if (!found) throw new Error('no [data-measure-scroller] on the page');
    return found;
  };
  const viewportOf = (scroller) => {
    const box = scroller.getBoundingClientRect();
    return { top: Math.max(box.top, 0), bottom: Math.min(box.bottom, window.innerHeight) };
  };
  const isLinkHref = (href) => href !== null && /^https?:/.test(href);
  const loop = (sample) => {
    const state = { id: 0, on: true };
    const tick = () => {
      if (!state.on) return;
      sample();
      state.id = requestAnimationFrame(tick);
    };
    state.id = requestAnimationFrame(tick);
    return () => {
      state.on = false;
      cancelAnimationFrame(state.id);
    };
  };
  let anchor = null;
  window.__view = {
    startAnchor() {
      const scroller = scrollerOf();
      const vp = viewportOf(scroller);
      let href = null;
      for (const a of scroller.querySelectorAll('[data-index] a[href]')) {
        const b = a.getBoundingClientRect();
        if (isLinkHref(a.getAttribute('href')) && b.top >= vp.top && b.top < vp.bottom) {
          href = a.getAttribute('href');
          break;
        }
      }
      if (!href) throw new Error('no link row inside the list to anchor on');
      // A layout switch replaces the scroller: the old one is detached, every rect
      // under it reads 0, and a search there would call the row unmoved. So once it
      // is gone the row is looked for in the whole document, against the viewport
      // top it started with (the new scroller sits in the same pane), and a row that
      // is not drawn in the viewport there is lost.
      const startTop = vp.top;
      const find = () => {
        const live = scroller.isConnected;
        const root = live ? scroller : document;
        const top = live ? viewportOf(scroller).top : startTop;
        for (const a of root.querySelectorAll('[data-index] a[href]')) {
          if (a.getAttribute('href') !== href) continue;
          const b = a.getBoundingClientRect();
          if (b.height === 0 || b.bottom <= 0 || b.top >= window.innerHeight) continue;
          return b.top - top;
        }
        return null;
      };
      const startY = find();
      const r = { href, frames: 0, shifts: 0, maxShiftPx: 0, lostFrames: 0, endY: startY };
      let prev = startY;
      const sample = () => {
        r.frames++;
        const y = find();
        if (y === null) {
          r.lostFrames++;
          r.endY = null;
          return;
        }
        if (prev !== null && Math.abs(y - prev) > 1) r.shifts++;
        r.maxShiftPx = Math.max(r.maxShiftPx, Math.round(Math.abs(y - startY)));
        prev = y;
        r.endY = y;
      };
      anchor = { r, startY, stop: loop(sample) };
      return href;
    },
    stopAnchor() {
      anchor.stop();
      const { r, startY } = anchor;
      anchor = null;
      return {
        href: r.href,
        frames: r.frames,
        shifts: r.shifts,
        maxShiftPx: r.maxShiftPx,
        endShiftPx: r.endY === null ? null : Math.round(r.endY - startY),
        lostFrames: r.lostFrames,
      };
    },
  };
})();`;

interface ViewStore {
  startAnchor(): string;
  stopAnchor(): AnchorReading;
}

const view = (page: Page) => ({
  startAnchor: () =>
    page.evaluate(() => (window as unknown as { __view: ViewStore }).__view.startAnchor()),
  stopAnchor: () =>
    page.evaluate(() => (window as unknown as { __view: ViewStore }).__view.stopAnchor()),
});

function parseOptions(argv: string[]): Options {
  const options: Options = {
    library: 'full',
    links: 1_000,
    data: 'varied',
    preset: 'default',
    legs: [...DEFAULT_LEGS],
    layouts: ['list', 'card'],
    wheels: 60,
    toggles: 5,
    repeat: 3,
    cpuRate: 4,
    trace: false,
    dev: false,
    build: true,
    headed: false,
  };
  let linksGiven = false;
  let dataGiven = false;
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
    if (arg === '--links') {
      options.links = count(arg, value());
      linksGiven = true;
    } else if (arg === '--data') {
      options.data = parseLibraryData(value());
      dataGiven = true;
    } else if (arg === '--options') options.preset = parseOptionPreset(value());
    else if (arg === '--library') options.library = parseLibrary(value());
    else if (arg === '--legs') options.legs = parseLegs(value());
    else if (arg === '--layouts') {
      const names = value().split(',');
      const unknown = names.find((name) => !(name in LAYOUTS));
      if (unknown) throw new Error(`--layouts takes list and/or card, not ${unknown}`);
      options.layouts = names as Layout[];
    } else if (arg === '--wheels') options.wheels = count(arg, value());
    else if (arg === '--toggles') options.toggles = count(arg, value());
    else if (arg === '--repeat') options.repeat = count(arg, value());
    else if (arg === '--cpu') {
      options.cpuRate = Number(value());
      if (!(options.cpuRate >= 1)) throw new Error('--cpu takes a slowdown factor of 1 or more');
    } else if (arg === '--trace') options.trace = true;
    else if (arg === '--dev') options.dev = true;
    else if (arg === '--skip-build') options.build = false;
    else if (arg === '--headed') options.headed = true;
    else throw new Error(`unknown option ${arg}`);
  }
  assertLibraryLinks(options.library, linksGiven, dataGiven);
  return options;
}

// `--links` sizes the `plus-full` shape and `--data` varies it; `plus-worst` and
// `plus-large` are fixed, so either beside them would be silently ignored, and a
// reading labelled with it wrong.
export function assertLibraryLinks(library: Library, linksGiven: boolean, dataGiven = false): void {
  if (library !== 'full' && linksGiven) {
    throw new Error(`--links sizes the plus-full library; --library ${library} has a fixed size`);
  }
  if (library !== 'full' && dataGiven) {
    throw new Error(`--data varies the plus-full library; --library ${library} is fixed`);
  }
}

// What a restore puts in: the library's shape and the display options' preset.
export interface LibraryInput {
  data: LibraryData;
  preset: OptionPreset;
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  await waitForApi();
  await assertOriginOwnedByRepo(API_URL, 'bracemark-api', { required: true });

  const runId = createRunId('measure-render-web');
  const runDir = join(MEASURE_OUTPUT, runId);
  await mkdir(runDir, { recursive: true });

  let baseURL = WEB_URL;
  let origin: StaticOrigin | undefined;
  if (options.dev) {
    await assertOriginOwnedByRepo(WEB_URL, 'bracemark-web', { required: true });
  } else {
    await assertPortFree(EXPORT_URL, 'the measured export’s origin');
    const staged = await stageLocalWebExport(runDir, { build: options.build });
    origin = staticOrigin(staged.root, EXPORT_URL);
    await origin.start();
    baseURL = EXPORT_URL;
  }
  const target = options.dev ? `dev server (${baseURL})` : `production export (${baseURL})`;
  console.log(`measuring ${target}, CPU ${options.cpuRate}x slower, into ${runDir}`);
  console.log(
    `library ${options.library}${options.library === 'full' ? ` (${options.data})` : ''}, ` +
      `options ${options.preset}`,
  );

  const app = await launchApp(profileDir('measure-render-web'), {
    baseURL,
    headed: options.headed,
  });
  const runs: RenderRun[] = [];
  let calibration: Calibration | undefined;
  try {
    await instrument(app.context);
    await installSamplers(app.context);
    await grantPlusAndLoad(app.page, app.credentials.username);
    calibration = await calibrate(app.page, options.cpuRate);
    console.log(
      `instrument check: fixed work read ${calibration.baseMs} ms at 1x, ` +
        `${calibration.slowedMs} ms at ${calibration.cpuRate}x`,
    );
    // late-previews restores accounts of its own, so a run of it alone skips this one.
    if (options.legs.some((leg) => leg !== 'late-previews')) {
      await restoreLibrary(app.page, runDir, options.library, options.links, options);
      // `--data live`: web's extraction opt-in checked through the real switch —
      // the restored backup carries it on, and a switch found off is turned on —
      // and synced before any other profile signs in, so the first-session
      // profiles pull it. A run whose opt-in never landed would measure a list that
      // extracts nothing.
      // `--data hosts` rides the same switch: web's favicon guess goes through the
      // extractor's proxy, behind this opt-in (docs/link-extraction-favicons.md).
      if (options.data === 'live' || options.data === 'hosts') {
        await ensureServerExtraction(app.page);
        await waitForSync(app.page);
      }
    }
    if (options.legs.includes('late-previews')) {
      for (const layout of options.layouts) {
        runs.push(...(await measureLatePreviews(baseURL, layout, runDir, options)));
      }
    }
    if (options.legs.includes('first-session')) {
      for (const layout of options.layouts) {
        runs.push(
          ...(await measureFirstSessions(app.credentials, baseURL, layout, runDir, options)),
        );
      }
    }
    if (['scroll', 'rail', 'browse', 'anchor'].some((leg) => options.legs.includes(leg as Leg))) {
      for (const layout of options.layouts) {
        runs.push(...(await measureLayout(app.page, layout, runDir, options)));
      }
    }
    runs.push(...(await measureTrees(app.page, runDir, options)));
    if (options.legs.includes('views')) {
      runs.push(...(await measureViews(app.page, runDir, options)));
    }
    if (options.legs.includes('search'))
      runs.push(...(await measureSearch(app.page, runDir, options)));
  } finally {
    await app.close();
    await origin?.stop();
  }

  const [chrome, commit, status] = await Promise.all([
    capture(CHROME_PATH, ['--version'], { allowFailure: true }),
    capture('git', ['rev-parse', 'HEAD'], { cwd: join(E2E_ROOT, '..') }),
    capture('git', ['status', '--porcelain'], { cwd: join(E2E_ROOT, '..') }),
  ]);
  const resultsPath = await writeJson(join(runDir, 'results.json'), {
    runId,
    measuredAt: new Date().toISOString(),
    target,
    cpuRate: options.cpuRate,
    calibration,
    browser: chrome.stdout.trim() || 'unknown',
    library: options.library,
    links: options.library === 'full' ? options.links : null,
    data: options.library === 'full' ? options.data : null,
    options: options.preset,
    wheels: options.wheels,
    toggles: options.toggles,
    checkout: { commit: commit.stdout.trim(), dirty: status.stdout.trim().length > 0 },
    runs,
  });
  report(runs);
  console.log(`\nresults: ${resultsPath}`);
}

async function installSamplers(context: BrowserContext): Promise<void> {
  await context.addInitScript(FRAME_SCRIPT);
  await context.addInitScript(VIEW_SCRIPT);
}

// A `plus-full`-shaped backup of `links` links (varied or as seeded), or the
// `plus-worst` or `plus-large` library, with its preview images and the preset's
// `layout.enc`, imported through Settings → Data and synced to rest.
// render-mobile.ts restores its device's library through this too, then signs
// the device in to pull it.
export async function restoreLibrary(
  page: Page,
  runDir: string,
  library: Library,
  links: number,
  input: LibraryInput,
): Promise<void> {
  if (library === 'worst') {
    const backup = join(runDir, 'backup-worst.zip');
    await writeWorstBackup(backup, input.preset);
    console.log('restoring the plus-worst library…');
    await importBackup(page, backup);
    return;
  }
  if (library === 'large') {
    const backup = join(runDir, 'backup-large.zip');
    await writeLargeBackup(backup, input.preset);
    console.log('restoring the plus-large library…');
    await importBackup(page, backup);
    return;
  }
  const backup = join(runDir, `backup-${links}-${input.data}.zip`);
  await writeBackupLibrary(backup, links, { images: true, data: input.data, preset: input.preset });
  console.log(`restoring ${links.toLocaleString('en-US')} links (${input.data})…`);
  await importBackup(page, backup);
}

export async function importBackup(page: Page, backup: string): Promise<void> {
  await page.goto('/settings/data');
  await page.getByRole('button', { name: /^Import data/ }).click();
  const receipt = page.getByText(/^Imported \d+ link/);
  const failure = page.getByText(/^Import failed:/);
  await page.locator('input[type=file]').setInputFiles(backup);
  await expect(receipt.or(failure)).toBeVisible({ timeout: 10 * 60 * 1000 });
  if (await failure.isVisible()) throw new Error(await failure.innerText());
  const started = Date.now();
  await waitForSync(page);
  console.log(`  (synced in ${((Date.now() - started) / 1000).toFixed(1)} s — not measured)`);
}

// The account's link layout, picked in Settings → Appearance, and back to a
// laid-out list. A synced write, so its own cycle is waited out before any window.
// The positive control for `--options`: the layout's own title-lines cap, read back
// off the same page, has to be the preset's — a `layout.enc` the restore dropped
// would otherwise be measured, and labelled, as the preset.
async function pickLayout(page: Page, layout: Layout, preset: OptionPreset): Promise<void> {
  await page.goto('/settings/appearance');
  const radio = page.getByRole('radio', { name: new RegExp(`^${LAYOUTS[layout]}\\b`) });
  await radio.click();
  await expect(radio).toBeChecked();
  await expect(page.getByRole('combobox', { name: 'Max title lines' })).toHaveText(
    String(PRESET_TITLE_LINES[preset]),
  );
  await page.goto('/links');
  await expect(page.getByRole('button', { name: 'Hide sidebar' })).toBeVisible({
    timeout: 30_000,
  });
  await page.waitForTimeout(3000);
}

// Show All through another view, because the change is the reset: back to the top
// and the first page (`_layouts/shared/hooks.ts`), which makes the runs one run.
// Then its own reads out of the window's way.
async function openShowAll(page: Page): Promise<void> {
  await openSidebarItem(page, 'My List');
  await openSidebarItem(page, 'Show All');
  await page.waitForTimeout(3000);
}

// The scroll window: a fast wheel down the list's own scroller and back up.
async function scrollWindow(
  page: Page,
  layout: Layout,
  run: number,
  leg: string,
  measure: { cpuRate: number; tracePath?: string },
  wheels: number,
): Promise<RenderRun> {
  const { x, y } = await scroller(page);
  await page.mouse.move(x, y);
  return framed(page, layout, run, `${leg} ${layout}`, measure, async () => {
    for (const direction of [1, -1]) {
      for (let i = 0; i < wheels; i++) {
        await page.mouse.wheel(0, direction * WHEEL_PX);
        await page.waitForTimeout(WHEEL_INTERVAL_MS);
      }
      // The positive control: a clean reading is only news if the list
      // moved. A wheel over the wrong element scrolls nothing and reads 0, and
      // a short list stops the wheel at its end, which reads nearly as well:
      // My List took 2,329 px of the 12,000 asked for. Half has to land.
      if (direction === 1) {
        const reached = (await scroller(page)).top;
        if (reached < (WHEEL_PX * wheels) / 2) {
          throw new Error(
            `the wheel scrolled the list only ${reached} px of ` +
              `${WHEEL_PX * wheels} — it is not over it, or the list is too short`,
          );
        }
        console.log(`  (scrolled ${reached} px down)`);
      }
    }
    // Let the last notch's rows mount inside the window.
    await page.waitForTimeout(500);
  });
}

// The first-session leg (header): per run, a NEW profile signs in, so nothing it
// shows has ever been fetched on it. The pull is waited out, unmeasured — a race
// with it would read differently every run — and what the window then holds is
// what a first scroll pays after it: the preview image of every row it brings in,
// fetched and written as the rows mount. The profile's own instrument and frame
// counter go in BEFORE the sign-in, as the main browser's did.
async function measureFirstSessions(
  credentials: Credentials,
  baseURL: string,
  layout: Layout,
  runDir: string,
  options: Options,
): Promise<RenderRun[]> {
  const runs: RenderRun[] = [];
  for (let run = 1; run <= options.repeat; run++) {
    console.log(`\nfirst-session, ${layout} layout, run ${run}/${options.repeat}`);
    const device = await launchApp(profileDir('measure-render-web-first'), {
      baseURL,
      headed: options.headed,
      existing: credentials,
      prepare: async (context) => {
        await instrument(context);
        await installSamplers(context);
      },
    });
    try {
      const started = Date.now();
      await waitForSync(device.page);
      console.log(`  (pulled in ${((Date.now() - started) / 1000).toFixed(1)} s — not measured)`);
      await pickLayout(device.page, layout, options.preset);
      await openShowAll(device.page);
      const measure = measureOptions(options, runDir, `first-session-${layout}`, run);
      const result = await counted(device.page, options, () =>
        scrollWindow(device.page, layout, run, 'first-session', measure, options.wheels),
      );
      // The positive control: a new profile scrolling Show All meets hosts it has
      // never asked for. None written means the guess never ran — the opt-in off,
      // or no extractor to proxy it — and the window measured a list at rest. No
      // real icon means only the `.invalid` tail answered: the owned hosts (kept
      // off the first screens, measure/library.ts) never landed, so the window
      // held no decode and no swap.
      if (options.data === 'hosts') {
        if ((result.favicons ?? 0) + (result.faviconsAtRest ?? 0) === 0) {
          throw new Error(
            'first-session under --data hosts wrote no favicon row: is the local extractor up, ' +
              'and Server previews on?',
          );
        }
        if ((result.faviconIcons ?? 0) === 0) {
          throw new Error(
            'first-session under --data hosts stored no real icon: can the local extractor ' +
              'reach bracemark.com?',
          );
        }
      }
      runs.push(result);
    } finally {
      await device.close();
    }
  }
  return runs;
}

async function measureLayout(
  page: Page,
  layout: Layout,
  runDir: string,
  options: Options,
): Promise<RenderRun[]> {
  await pickLayout(page, layout, options.preset);

  const runs: RenderRun[] = [];
  const measure = (leg: string, run: number) =>
    measureOptions(options, runDir, `${leg}-${layout}`, run);
  for (let run = 1; run <= options.repeat && options.legs.includes('scroll'); run++) {
    console.log(`\nscroll, ${layout} layout, run ${run}/${options.repeat}`);
    await openShowAll(page);
    runs.push(
      await counted(page, options, () =>
        scrollWindow(page, layout, run, 'scroll', measure('scroll', run), options.wheels),
      ),
    );
  }
  if (options.legs.includes('rail')) await openShowAll(page);
  for (let run = 1; run <= options.repeat && options.legs.includes('rail'); run++) {
    console.log(`\nrail, ${layout} layout, run ${run}/${options.repeat}`);
    runs.push(
      await framed(page, layout, run, `rail ${layout}`, measure('rail', run), async () => {
        for (let i = 0; i < options.toggles; i++) {
          await page.getByRole('button', { name: 'Hide sidebar' }).click();
          await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeVisible();
          await page.getByRole('button', { name: 'Show sidebar' }).click();
          await expect(page.getByRole('button', { name: 'Hide sidebar' })).toBeVisible();
        }
        await page.waitForTimeout(500);
      }),
    );
  }
  for (let run = 1; run <= options.repeat && options.legs.includes('browse'); run++) {
    console.log(`\nbrowse, ${layout} layout, run ${run}/${options.repeat}`);
    await openShowAll(page);
    runs.push(
      await counted(page, options, () => browseWindow(page, layout, run, measure('browse', run))),
    );
  }
  for (let run = 1; run <= options.repeat && options.legs.includes('anchor'); run++) {
    console.log(`\nanchor, ${layout} layout, run ${run}/${options.repeat}`);
    runs.push(...(await anchorWindows(page, layout, run, options, measure)));
  }
  return runs;
}

// The browse leg (header): BROWSE_STEPS × (BROWSE_NOTCHES wheel notches, then a
// BROWSE_PAUSE_MS pause). The pause outlasts the displayed-rows report's 300 ms
// settle with time for a fetch to land; the anchor is tracked over each pause
// only, since a moving list moves every row by design. The reading is the worst
// pause's move, and the shifts and unmounted frames summed over all of them.
const BROWSE_STEPS = 10;
const BROWSE_NOTCHES = 4;
const BROWSE_PAUSE_MS = 1500;

async function browseWindow(
  page: Page,
  layout: Layout,
  run: number,
  measure: { cpuRate: number; tracePath?: string },
): Promise<RenderRun> {
  const worst: AnchorReading = {
    href: '',
    frames: 0,
    shifts: 0,
    maxShiftPx: 0,
    endShiftPx: 0,
    lostFrames: 0,
  };
  const result = await framed(page, layout, run, `browse ${layout}`, measure, async () => {
    const { x, y } = await scroller(page);
    await page.mouse.move(x, y);
    for (let step = 0; step < BROWSE_STEPS; step++) {
      for (let i = 0; i < BROWSE_NOTCHES; i++) {
        await page.mouse.wheel(0, WHEEL_PX);
        await page.waitForTimeout(WHEEL_INTERVAL_MS);
      }
      // The wheel's own scroll done before the pause is watched.
      await page.waitForTimeout(150);
      await scroller(page);
      await view(page).startAnchor();
      await page.waitForTimeout(BROWSE_PAUSE_MS);
      const pause = await view(page).stopAnchor();
      worst.frames += pause.frames;
      worst.shifts += pause.shifts;
      worst.lostFrames += pause.lostFrames;
      if (pause.maxShiftPx >= worst.maxShiftPx) {
        worst.maxShiftPx = pause.maxShiftPx;
        worst.endShiftPx = pause.endShiftPx;
        worst.href = pause.href;
      }
    }
  });
  console.log(
    `  across ${BROWSE_STEPS} pauses the row at the top moved ${worst.maxShiftPx} px at most, ` +
      `${worst.shifts} shifts, ${worst.lostFrames} frames unmounted`,
  );
  return { ...result, anchor: worst };
}

// The anchor leg's distance into Show All before its windows: 5,000 px, past the
// first page, with rows measured and unmeasured above. And how long a window
// watches after its change, for the re-measure and its scroll adjustments to land.
const ANCHOR_WHEELS = 25;
const ANCHOR_REST_MS = 1500;

// The anchor leg (header), one run: Show All from the top, wheeled to its middle
// and left to rest, then two windows from there, each tracking the row at the top
// of the list while one change lands — the rail hidden and shown, then the
// title-lines cap moved as far as it goes (1 ↔ 3) in View options and put back
// outside the window.
async function anchorWindows(
  page: Page,
  layout: Layout,
  run: number,
  options: Options,
  measure: (leg: string, run: number) => { cpuRate: number; tracePath?: string },
): Promise<RenderRun[]> {
  await openShowAll(page);
  const { x, y } = await scroller(page);
  await page.mouse.move(x, y);
  for (let i = 0; i < ANCHOR_WHEELS; i++) {
    await page.mouse.wheel(0, WHEEL_PX);
    await page.waitForTimeout(WHEEL_INTERVAL_MS);
  }
  await page.waitForTimeout(ANCHOR_REST_MS);
  const reached = (await scroller(page)).top;
  if (reached < (WHEEL_PX * ANCHOR_WHEELS) / 2) {
    throw new Error(`the wheel took the list only ${reached} px down — too short to anchor in`);
  }
  console.log(`  (resting ${reached} px down)`);

  const runs: RenderRun[] = [];
  runs.push(
    await anchored(
      page,
      layout,
      run,
      `anchor rail ${layout}`,
      measure('anchor-rail', run),
      async () => {
        await page.getByRole('button', { name: 'Hide sidebar' }).click();
        await expect(page.getByRole('button', { name: 'Show sidebar' })).toBeVisible();
        await page.waitForTimeout(ANCHOR_REST_MS);
        await page.getByRole('button', { name: 'Show sidebar' }).click();
        await expect(page.getByRole('button', { name: 'Hide sidebar' })).toBeVisible();
      },
    ),
  );

  // View options opened outside the window: a non-modal popover over the bar, the
  // list behind it untouched (docs/link-layouts.md, _the two places to edit_). Then
  // every control in it, one window each, each put back outside its window.
  await page.getByRole('button', { name: /^More options/ }).click();
  await page.getByRole('menuitem', { name: 'View options' }).click();
  const popover = page.getByRole('dialog', { name: 'View options' });
  await expect(popover).toBeVisible();
  await page.waitForTimeout(500);
  for (const step of optionSteps(layout)) {
    const control =
      step.kind === 'switch'
        ? popover.getByRole('switch', { name: step.label, exact: true })
        : popover.getByRole('combobox', { name: step.label, exact: true });
    const before =
      step.kind === 'switch'
        ? ((await control.getAttribute('aria-checked')) ?? '')
        : (await control.innerText()).trim();
    const set = async (value: string) => {
      if (step.kind === 'switch') {
        await control.click();
        await expect(control).toHaveAttribute('aria-checked', value);
        return;
      }
      await control.click();
      await page.getByRole('option', { name: value, exact: true }).click();
      await expect(control).toHaveText(value);
    };
    const to = step.kind === 'switch' ? (before === 'true' ? 'false' : 'true') : step.to(before);
    runs.push(
      await anchored(
        page,
        layout,
        run,
        `anchor ${step.name} ${layout}`,
        measure(`anchor-${step.name}`, run),
        () => set(to),
      ),
    );
    await set(before);
    await page.waitForTimeout(ANCHOR_REST_MS);
  }

  // Last, the layout itself, from the popover's segmented control: list ⇄ card
  // mid-list. The other layout is a different component with its own scroller, so
  // this window says whether the place survives the switch at all.
  const other: Layout = layout === 'list' ? 'card' : 'list';
  const layoutRadio = (name: Layout) =>
    popover
      .getByRole('radiogroup', { name: 'Layout' })
      .getByRole('radio', { name: new RegExp(`^${LAYOUTS[name]}`) });
  runs.push(
    await anchored(
      page,
      layout,
      run,
      `anchor layout ${layout}`,
      measure('anchor-layout', run),
      async () => {
        await layoutRadio(other).click();
        await expect(layoutRadio(other)).toBeChecked();
      },
    ),
  );
  await layoutRadio(layout).click();
  await expect(layoutRadio(layout)).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await page.waitForTimeout(3000);
  return runs;
}

// The View options controls the anchor leg changes, per layout, in the popover's
// order: a choice row goes to the value furthest from where it is, a switch
// flips. `Max tag lines` shows only while tags do, so it comes before `Tags`.
interface OptionStep {
  name: string;
  label: string;
  kind: 'choice' | 'switch';
  to: (from: string) => string;
}

function optionSteps(layout: Layout): OptionStep[] {
  const lines = (from: string) => (from === '1' ? '3' : '1');
  const flip = () => '';
  const shared: OptionStep[] = [
    { name: 'title-lines', label: 'Max title lines', kind: 'choice', to: lines },
    {
      name: 'address',
      label: 'Address',
      kind: 'choice',
      to: (f) => (f === 'Site' ? 'Full URL' : 'Site'),
    },
    {
      name: 'date',
      label: 'Date',
      kind: 'choice',
      to: (f) => (f === 'None' ? 'Date added' : 'None'),
    },
    { name: 'list-name', label: 'List name', kind: 'switch', to: flip },
    { name: 'tag-lines', label: 'Max tag lines', kind: 'choice', to: lines },
    { name: 'tags', label: 'Tags', kind: 'switch', to: flip },
  ];
  if (layout === 'list') {
    return [{ name: 'image', label: 'Preview image', kind: 'switch', to: flip }, ...shared];
  }
  return [
    // small ⇄ large: the column count changes, so every row recomposes.
    {
      name: 'card-size',
      label: 'Card size',
      kind: 'choice',
      to: (f) => (f === 'Small' ? 'Large' : 'Small'),
    },
    {
      name: 'image',
      label: 'Preview image',
      kind: 'choice',
      to: (f) => (f === 'Off' ? 'Tall' : 'Off'),
    },
    ...shared,
  ];
}

// One anchor window: the row at the top of the list tracked from just before
// CHANGE to ANCHOR_REST_MS after it.
async function anchored(
  page: Page,
  layout: Layout,
  run: number,
  leg: string,
  measure: { cpuRate: number; tracePath?: string },
  change: () => Promise<void>,
): Promise<RenderRun> {
  let anchor: AnchorReading | undefined;
  const result = await framed(page, layout, run, leg, measure, async () => {
    await scroller(page);
    await view(page).startAnchor();
    await change();
    await page.waitForTimeout(ANCHOR_REST_MS);
    anchor = await view(page).stopAnchor();
  });
  if (anchor) {
    console.log(
      `  anchor moved ${anchor.maxShiftPx} px at most, ${anchor.endShiftPx ?? 'lost'} px at the end, ` +
        `${anchor.shifts} shifts, ${anchor.lostFrames} frames unmounted`,
    );
  }
  return { ...result, anchor };
}

function measureOptions(
  options: Options,
  runDir: string,
  name: string,
  run: number,
): { cpuRate: number; tracePath?: string } {
  return {
    cpuRate: options.cpuRate,
    ...(options.trace ? { tracePath: join(runDir, `${name}-${run}.trace.json`) } : {}),
  };
}

// The tree legs, once each, after the layouts — no layout changes what they
// mount. See the header for what each one does.
async function measureTrees(page: Page, runDir: string, options: Options): Promise<RenderRun[]> {
  const runs: RenderRun[] = [];

  if (options.legs.includes('sidebar')) {
    await page.goto('/links');
    await expect(page.getByRole('button', { name: 'Hide sidebar' })).toBeVisible({
      timeout: 30_000,
    });
    // A section header is the button that carries `aria-expanded` under the
    // section's name — a row's chevron carries it too, but is named Expand or
    // Collapse.
    const header = (name: string) =>
      page.getByRole('button', { name, exact: true }).and(page.locator('[aria-expanded]'));
    const toggle = async (name: string, expanded: boolean) => {
      await header(name).click();
      await expect(header(name)).toHaveAttribute('aria-expanded', String(expanded));
    };
    await expect(header('Lists')).toHaveAttribute('aria-expanded', 'true');
    await expect(header('Tags')).toHaveAttribute('aria-expanded', 'true');
    await page.waitForTimeout(3000);
    for (let run = 1; run <= options.repeat; run++) {
      console.log(`\nsidebar, run ${run}/${options.repeat}`);
      runs.push(
        await framed(
          page,
          null,
          run,
          'sidebar',
          measureOptions(options, runDir, 'sidebar', run),
          async () => {
            // Lists first and last, as the native flow does (flows/render-sidebar.yaml):
            // a big open tree pushes the Tags header out of reach there, and the two
            // runners are easier to read side by side when they make the same taps.
            for (let i = 0; i < options.toggles; i++) {
              await toggle('Lists', false);
              await toggle('Tags', false);
              await toggle('Tags', true);
              await toggle('Lists', true);
            }
            await page.waitForTimeout(500);
          },
        ),
      );
    }
  }

  if (options.legs.includes('settings')) {
    const nav = page.getByRole('navigation', { name: 'Settings sections' });
    const open = async (title: string) => {
      const link = nav.getByRole('link', { name: title, exact: true });
      await link.click();
      await expect(link).toHaveAttribute('aria-current', 'page');
    };
    await page.goto('/settings/misc');
    await expect(nav.getByRole('link', { name: 'Misc.', exact: true })).toHaveAttribute(
      'aria-current',
      'page',
      { timeout: 30_000 },
    );
    await page.waitForTimeout(3000);
    for (const target of SETTINGS_TARGETS) {
      const leg = `settings ${target.section}`;
      for (let run = 1; run <= options.repeat; run++) {
        console.log(`\n${leg}, run ${run}/${options.repeat}`);
        runs.push(
          await framed(
            page,
            null,
            run,
            leg,
            measureOptions(options, runDir, `settings-${target.section}`, run),
            async () => {
              await open(target.title);
              if (target.row) {
                await expect(
                  page.getByRole('textbox', { name: target.row, exact: true }).first(),
                ).toBeVisible({ timeout: 20_000 });
              }
              await page.waitForTimeout(500);
            },
          ),
        );
        // Back to the start, unmeasured, and let Misc's own reads land before
        // the next window opens.
        await open('Misc.');
        await page.waitForTimeout(1000);
      }
    }
  }

  return runs;
}

// The search leg (header): per query, per run, a committed text search, from
// Enter to its answer on screen and a second past it. The read runs in a
// liveQuery off the main thread's IndexedDB callbacks, so what a slow walk costs
// shows twice: as the time to the answer, and as long tasks wherever the decode
// between two cursor steps runs past 50 ms.
async function measureSearch(page: Page, runDir: string, options: Options): Promise<RenderRun[]> {
  await page.goto('/links');
  await expect(page.getByRole('button', { name: 'Hide sidebar' })).toBeVisible({
    timeout: 30_000,
  });
  await page.waitForTimeout(3000);
  const runs: RenderRun[] = [];
  for (const query of SEARCH_QUERIES) {
    const leg = `search ${query.name}`;
    for (let run = 1; run <= options.repeat; run++) {
      console.log(`\n${leg}, run ${run}/${options.repeat}`);
      if (query.name === 'none') await openShowAll(page);
      else {
        await commitSearch(page, SEARCH_START_EMPTY);
        await waitForAnswer(page, SEARCH_START_EMPTY, true, 10 * 60 * 1000);
        await page.waitForTimeout(3000);
      }
      const box = await openSearchBox(page);
      await box.fill(query.word);
      let answerMs = 0;
      const measure = measureOptions(options, runDir, `search-${query.name}`, run);
      const result = await framed(page, null, run, leg, measure, async () => {
        const started = await page.evaluate(() => performance.now());
        await box.press('Enter');
        answerMs = Math.round(
          (await waitForAnswer(page, query.word, query.name === 'none', 10 * 60 * 1000)) - started,
        );
        await page.waitForTimeout(1000);
      });
      console.log(`  answered in ${answerMs.toLocaleString('en-US')} ms`);
      runs.push({ ...result, answerMs });
    }
  }
  return runs;
}

// The views leg (header): per target, per run, from an empty search — so no row is
// on screen — the sidebar item clicked and the window held until its first row is
// in, and a second past it. `answerMs` is the click to that row.
async function measureViews(page: Page, runDir: string, options: Options): Promise<RenderRun[]> {
  await page.goto('/links');
  await expect(page.getByRole('button', { name: 'Hide sidebar' })).toBeVisible({
    timeout: 30_000,
  });
  await page.waitForTimeout(3000);
  const runs: RenderRun[] = [];
  for (const target of VIEW_TARGETS) {
    const leg = `views ${target.name}`;
    for (let run = 1; run <= options.repeat; run++) {
      console.log(`\n${leg}, run ${run}/${options.repeat}`);
      await commitSearch(page, SEARCH_START_EMPTY);
      await waitForAnswer(page, SEARCH_START_EMPTY, true, 10 * 60 * 1000);
      await page.waitForTimeout(3000);
      const item = page.getByRole('navigation').getByRole('button', {
        name: target.item,
        exact: true,
      });
      await item.scrollIntoViewIfNeeded();
      let answerMs = 0;
      const measure = measureOptions(options, runDir, `views-${target.name}`, run);
      const result = await framed(page, null, run, leg, measure, async () => {
        const started = await page.evaluate(() => performance.now());
        await item.click();
        const shown = await page.waitForFunction(
          () => (document.querySelector('[data-index]') ? performance.now() : false),
          undefined,
          { polling: 50, timeout: 60_000 },
        );
        answerMs = Math.round(((await shown.jsonValue()) as number) - started);
        await page.waitForTimeout(1000);
      });
      await expect(item).toHaveAttribute('aria-current', 'true');
      console.log(`  rows in ${answerMs.toLocaleString('en-US')} ms`);
      runs.push({ ...result, answerMs });
    }
  }
  return runs;
}

async function commitSearch(page: Page, word: string): Promise<void> {
  const box = await openSearchBox(page);
  await box.fill(word);
  await box.press('Enter');
}

// When the page showed WORD's answer, in its own performance.now(): a row whose
// link holds the word, or — for a query that matches nothing — the empty state
// with no row left. Polled every 50 ms rather than every frame, so the poll
// itself stays out of the long tasks it is timing.
async function waitForAnswer(
  page: Page,
  word: string,
  none: boolean,
  timeout: number,
): Promise<number> {
  const handle = await page.waitForFunction(
    ({ word, none }) => {
      const answered = none
        ? !document.querySelector('[data-index]') &&
          Array.from(document.querySelectorAll('p')).some((p) => p.textContent === 'No links match')
        : Boolean(document.querySelector(`[data-index] a[href*="${word}"]`));
      return answered ? performance.now() : false;
    },
    { word, none },
    { polling: 50, timeout },
  );
  return (await handle.jsonValue()) as number;
}

// The late-previews leg (header). Per run: a fresh account restored with its links
// only, a reader profile that pulls them bare, then the previews restored by the
// writer and pushed, so the reader's Sync inside the window pulls nothing else.
async function measureLatePreviews(
  baseURL: string,
  layout: Layout,
  runDir: string,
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
    const writer = await launchApp(profileDir('measure-render-web-late-writer'), {
      baseURL,
      headed: options.headed,
    });
    let writerOpen = true;
    try {
      await grantPlusAndLoad(writer.page, writer.credentials.username);
      console.log(`restoring ${options.links.toLocaleString('en-US')} links, no previews…`);
      await importBackup(writer.page, linksBackup);

      const reader = await launchApp(profileDir('measure-render-web-late'), {
        baseURL,
        headed: options.headed,
        existing: writer.credentials,
        prepare: async (context) => {
          await instrument(context);
          await installSamplers(context);
        },
      });
      try {
        await waitForSync(reader.page);
        await pickLayout(reader.page, layout, options.preset);
        await openShowAll(reader.page);
        // After the reader's last cycle (the layout pick's), so only the window's
        // Sync can bring the previews in.
        console.log('restoring the previews on the writer…');
        await importBackup(writer.page, previewsBackup);
        await writer.close();
        writerOpen = false;
        const measure = measureOptions(options, runDir, `late-previews-${layout}`, run);
        runs.push(
          await latePreviewsWindow(
            reader.page,
            layout,
            run,
            measure,
            options.wheels,
            options.links,
          ),
        );
      } finally {
        await reader.close();
      }
    } finally {
      if (writerOpen) await writer.close();
    }
  }
  return runs;
}

// The late-previews window: the ⋯ menu's Sync pressed first (syncNow: no local
// write, so no grace window promotes for it), then a SLOW wheel down — 200 ms a
// notch, so the list keeps moving for as long as the pull's first batches take to
// land, where scrollWindow's 16 ms is over in a second. During a pull the list
// can't always page (its page read waits on the pull's writes), so the control is
// only that the list left its first screen, and the distance is recorded. At the
// turn it waits for the reader to hold every extraction locally (read off
// IndexedDB, which touches no UI) and rests 2 s, so the pull lands inside the window.
// The wait and the rest are where the list is still and previews are still landing
// on it — titles growing from a bare host to three lines, above the viewport and in
// it — so the anchor is tracked across them (`anchor`).
async function latePreviewsWindow(
  page: Page,
  layout: Layout,
  run: number,
  measure: { cpuRate: number; tracePath?: string },
  wheels: number,
  extractions: number,
): Promise<RenderRun> {
  let late = { reachedPx: 0, pullWaitMs: 0 };
  let anchor: AnchorReading | undefined;
  const result = await framed(page, layout, run, `late-previews ${layout}`, measure, async () => {
    await page.getByRole('button', { name: /^More options/ }).click();
    await page.getByRole('menuitem', { name: /^(Sync|Syncing…)/ }).click();
    await page.keyboard.press('Escape');
    const { x, y } = await scroller(page);
    await page.mouse.move(x, y);
    for (let i = 0; i < wheels; i++) {
      await page.mouse.wheel(0, WHEEL_PX);
      await page.waitForTimeout(LATE_WHEEL_INTERVAL_MS);
    }
    const reachedPx = (await scroller(page)).top;
    if (reachedPx < 1000) {
      throw new Error(`the wheel scrolled the list only ${reachedPx} px — it is not over it`);
    }
    // The last notch's scroll settled first, so the anchor reads the landings only.
    await page.waitForTimeout(300);
    await view(page).startAnchor();
    const waitStarted = Date.now();
    await expect
      .poll(() => countLocalExtractions(page), { timeout: 60_000, intervals: [500] })
      .toBeGreaterThanOrEqual(extractions);
    const pullWaitMs = Date.now() - waitStarted;
    await page.waitForTimeout(2000);
    anchor = await view(page).stopAnchor();
    late = { reachedPx, pullWaitMs };
    console.log(`  (at the turn, ${reachedPx} px down, pull done ${pullWaitMs} ms after)`);
    for (let i = 0; i < wheels; i++) {
      await page.mouse.wheel(0, -WHEEL_PX);
      await page.waitForTimeout(WHEEL_INTERVAL_MS);
    }
    await page.waitForTimeout(500);
  });
  return { ...result, late, anchor };
}

// A scroll window, and under `--data live` the extractions that landed in it, or
// under `--data hosts` the favicon rows, read off the store before and after (late
// in the window's tail, so a fetch still in flight lands uncounted — a floor).
async function counted(
  page: Page,
  options: Options,
  window: () => Promise<RenderRun>,
): Promise<RenderRun> {
  if (options.data === 'hosts') {
    const before = await countFavicons(page);
    const result = await window();
    const inWindow = await countFavicons(page);
    await page.waitForTimeout(LIVE_REST_MS);
    const atRest = await countFavicons(page);
    const icons = atRest.ok - before.ok;
    console.log(
      `  ${inWindow.all - before.all} favicon rows written inside the window, ` +
        `${atRest.all - inWindow.all} in the ${LIVE_REST_MS / 1000} s at rest after it; ` +
        `${icons} of them real icons`,
    );
    return {
      ...result,
      favicons: inWindow.all - before.all,
      faviconsAtRest: atRest.all - inWindow.all,
      faviconIcons: icons,
    };
  }
  if (options.data !== 'live') return window();
  const before = await countLocalExtractions(page);
  const result = await window();
  const inWindow = await countLocalExtractions(page);
  await page.waitForTimeout(LIVE_REST_MS);
  const atRest = await countLocalExtractions(page);
  console.log(
    `  ${inWindow - before} previews extracted inside the window, ` +
      `${atRest - inWindow} in the ${LIVE_REST_MS / 1000} s at rest after it`,
  );
  return { ...result, extracted: inWindow - before, extractedAtRest: atRest - inWindow };
}

const LIVE_REST_MS = 8000;

// Settings → Link previews → Server previews, on. Read with the web fixture's
// switch, but it may already be on, so it is flipped only when off.
async function ensureServerExtraction(page: Page): Promise<void> {
  await page.goto('/settings/link-previews');
  const toggle = page.getByRole('switch', { name: 'Server previews' });
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  // Settled first: the switch renders before the settings file has been read.
  await page.waitForTimeout(2000);
  if ((await toggle.getAttribute('data-state')) !== 'checked') await toggle.click();
  await expect(toggle).toHaveAttribute('data-state', 'checked');
}

// The page's own favicon rows (web-react data/db.ts, `favicons`, keyed by host),
// read without a frame of UI: all of them, and the `ok` ones that hold an icon.
// Walked rather than counted, since `status` has no index.
async function countFavicons(page: Page): Promise<{ all: number; ok: number }> {
  return page.evaluate(
    () =>
      new Promise<{ all: number; ok: number }>((resolve, reject) => {
        const open = indexedDB.open('bracemark-data');
        open.onerror = () => reject(open.error ?? new Error('indexedDB.open failed'));
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('favicons', 'readonly');
          const counts = { all: 0, ok: 0 };
          const cursor = tx.objectStore('favicons').openCursor();
          cursor.onsuccess = () => {
            const at = cursor.result;
            if (!at) return;
            counts.all += 1;
            if ((at.value as { status?: string }).status === 'ok') counts.ok += 1;
            at.continue();
          };
          tx.oncomplete = () => {
            db.close();
            resolve(counts);
          };
          tx.onerror = () => reject(tx.error ?? new Error('favicon walk failed'));
        };
      }),
  );
}

// How many `extractions/` records the page's own store holds: the reader's pull,
// read without a frame of UI.
async function countLocalExtractions(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      new Promise<number>((resolve, reject) => {
        const open = indexedDB.open('bracemark-data');
        open.onerror = () => reject(open.error ?? new Error('indexedDB.open failed'));
        open.onsuccess = () => {
          const db = open.result;
          const tx = db.transaction('items', 'readonly');
          const range = IDBKeyRange.bound('extractions/', 'extractions/\uffff');
          const count = tx.objectStore('items').count(range);
          tx.oncomplete = () => {
            db.close();
            resolve(count.result);
          };
          tx.onerror = () => reject(tx.error ?? new Error('count failed'));
        };
      }),
  );
}

// measureLeg plus the frame counter, reset as the window opens and read as it
// closes — inside the action, so the reading spans exactly the long tasks'.
async function framed(
  page: Page,
  layout: Layout | null,
  run: number,
  leg: string,
  measure: { cpuRate: number; tracePath?: string },
  action: () => Promise<void>,
): Promise<RenderRun> {
  let droppedFrames = 0;
  const result = await measureLeg(page, leg, measure, async () => {
    await page.evaluate(() => (window as unknown as { __frames: FrameStore }).__frames.reset());
    await action();
    droppedFrames = await page.evaluate(() =>
      (window as unknown as { __frames: FrameStore }).__frames.read(),
    );
    return `${droppedFrames} dropped frames`;
  });
  console.log(
    `  ${droppedFrames} dropped frames, longest task ${result.longestTaskMs} ms, ` +
      `blocking ${result.blockingMs} ms`,
  );
  return { ...result, layout, run, droppedFrames };
}

// The links pane's scroller — its centre, and how far down it is: the element
// that scrolls furthest. Marked `data-measure-scroller` for VIEW_SCRIPT, which
// reads the same element; the mark moves with every call, so a layout that
// remounted its scroller is found again. Both layouts own one (list-layout.tsx, card-layout.tsx)
// and neither carries a test id, and a wheel goes to whatever scroller is under
// the pointer, so this finds it by what it does rather than by its classes.
async function scroller(page: Page): Promise<{ x: number; y: number; top: number }> {
  const found = await page.evaluate(() => {
    let best: Element | null = null;
    let reach = 0;
    for (const element of Array.from(document.querySelectorAll('*'))) {
      const overflow = getComputedStyle(element).overflowY;
      if (overflow !== 'auto' && overflow !== 'scroll') continue;
      const extra = element.scrollHeight - element.clientHeight;
      if (extra > reach) {
        reach = extra;
        best = element;
      }
    }
    if (!best) return null;
    for (const marked of Array.from(document.querySelectorAll('[data-measure-scroller]'))) {
      marked.removeAttribute('data-measure-scroller');
    }
    best.setAttribute('data-measure-scroller', '');
    const box = best.getBoundingClientRect();
    return {
      x: box.left + box.width / 2,
      y: box.top + box.height / 2,
      top: Math.round(best.scrollTop),
    };
  });
  if (!found) throw new Error('no scrolling links pane on the page');
  return found;
}

// --- the report ---------------------------------------------------------------------

function report(runs: RenderRun[]): void {
  printTable(
    ['leg', 'run', 'dropped frames', 'longest task', 'blocking', 'long tasks'],
    runs.map((run) => [
      run.leg,
      String(run.run),
      String(run.droppedFrames),
      `${run.longestTaskMs} ms`,
      `${run.blockingMs} ms`,
      String(run.longTasks),
    ]),
  );
  const searches = runs.filter((run) => run.answerMs !== undefined);
  if (searches.length > 0) {
    printTable(
      ['search / view', 'run', 'answered in'],
      searches.map((run) => [
        run.leg,
        String(run.run),
        `${(run.answerMs ?? 0).toLocaleString('en-US')} ms`,
      ]),
    );
  }
  const anchored = runs.flatMap((run) => (run.anchor ? [{ ...run, anchor: run.anchor }] : []));
  if (anchored.length > 0) {
    printTable(
      ['anchor', 'run', 'max move', 'end move', 'shifts', 'unmounted'],
      anchored.map((run) => [
        run.leg,
        String(run.run),
        `${run.anchor.maxShiftPx} px`,
        run.anchor.endShiftPx === null ? 'lost' : `${run.anchor.endShiftPx} px`,
        String(run.anchor.shifts),
        `${run.anchor.lostFrames} frames`,
      ]),
    );
  }
  const framed = runs.filter((run) => run.worstFrame);
  if (framed.length > 0) console.log('\nthe frame that blocked longest, per run:');
  for (const run of framed) {
    if (!run.worstFrame) continue;
    console.log(`  ${run.leg} #${run.run}: ${run.worstFrame.blockingMs} ms blocking`);
    for (const script of run.worstFrame.scripts) console.log(`    ${script}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

import { execFile, spawn } from 'node:child_process';
import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { type BrowserContext, expect, type Locator, type Page } from '@playwright/test';

import {
  buildDevelopmentExtension,
  EXTENSION_POPUP_WIDTH,
  extensionId,
  launchExtensionProfile,
  openExtensionPopup,
  signInExtension,
  stageExtensionCopy,
  waitForExtensionSync,
} from '../extension/fixtures/extension';
import { profileDir, SHOT_OUTPUT } from '../paths';
import { maestro, waitForApi } from '../runner/lib';
import { clearStatusBar, freezeStatusBar } from '../runner/status-bar';
import { seedPassword } from '../seed/catalog';
import { findUserId } from '../seed/plan';
import { waitForSync } from '../seed/steps';
import { launchApp } from '../web/fixtures/launch';
import { chooseRowMenuItem, linkRow, openSidebarItem } from '../web/fixtures/links';
import { buildShotLibrary, SHOT_USER, shotLinkList } from './library';

// FOOTAGE, not pictures: the product being used, one real state at a time.
//
//   npm run dev               # api + web + extractor
//   npm run shot:account      # ONCE, first — this leg uses that account
//   npm run shot:tour -- save     # the browser extension: save one page, for real
//   npm run shot:tour -- phone    # one booted iPhone simulator, signed in: share and save
//   npm run shot:tour -- browse   # the web app: open its list, then search for it
//   npm run shot:tour -- clean    # take the tour's links back out of the account
//
// What comes out: `e2e/.artifacts/shot/tour/<leg>/NN-<name>.png` and one
// `<leg>.json` beside them. The json is the edit list: every state in order, and for
// each one the action that ended it — what was pressed and WHERE, in CSS px of
// the picture. The film that plays these draws its pointer and aims its camera
// from those boxes, so nobody measures a control off a PNG by hand.
//
// WHY STATES AND NOT A SCREEN RECORDING. A recording is one take at one speed,
// compressed, with a frame rate that depends on how busy the machine was. A
// state per input is lossless, plays at whatever pace the film needs, and comes
// out the same on every run. Nothing here is acted: each character is really
// typed, each control is really pressed, and Save really saves.
//
// ⚠ WHICH IS WHY THIS LEG WRITES, and it is the one leg that does. `shot:ext`
// saves nothing so that it can run forever; a film of a save needs the save. So
// `save` begins by removing what an earlier run left, and `clean` puts the
// account back for the other legs — run it when the footage is good. An account
// left with these two links in it changes no picture of My List (both are filed
// under `Lisbon`) but does change the tablet's `Lisbon` one.

/** The page the film follows, from the save to what the servers hold for it. */
const TOUR_URL = 'https://en.wikipedia.org/wiki/Bairro_Alto';
/** The second way in: the page the phone shares (mobile/shots/tour-share.yaml). */
const PHONE_URL = 'https://en.wikipedia.org/wiki/Santa_Justa_Lift';
const TOUR_LINKS = [TOUR_URL, PHONE_URL];

const TOUR_LIST = 'Lisbon';
const TOUR_TAGS = ['lisbon', 'weekend'];
const TOUR_QUERY = 'bairro';

const TOUR_OUTPUT = join(SHOT_OUTPUT, 'tour');

// 3, where the stills are taken at 2: the film's camera goes in to about twice
// life size on a 1.5x frame, and past the capture's own density it would be
// enlarging pixels that do not exist.
const SCALE = 3;

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Step {
  name: string;
  file: string;
  /** CSS px of the picture. */
  width: number;
  height: number;
  /** What ended this state, and the control it was done to. */
  action?: { kind: 'press' | 'type' | 'key'; box?: Box };
  /** Boxes the film aims at but nobody presses. */
  marks?: Record<string, Box>;
}

/** One leg's footage. `frame` is the element photographed, or the viewport. */
class Reel {
  private readonly steps: Step[] = [];

  constructor(
    private readonly leg: string,
    private readonly page: Page,
    private readonly frame?: Locator,
  ) {}

  async open(): Promise<void> {
    await rm(join(TOUR_OUTPUT, this.leg), { recursive: true, force: true });
    await mkdir(join(TOUR_OUTPUT, this.leg), { recursive: true });
  }

  private async origin(): Promise<Box> {
    if (!this.frame) {
      const size = this.page.viewportSize();
      if (!size) throw new Error('the page has no viewport');
      return { x: 0, y: 0, ...size };
    }
    const box = await this.frame.boundingBox();
    if (!box) throw new Error(`${this.leg}: the photographed element is not on the page`);
    return box;
  }

  async box(target: Locator): Promise<Box> {
    const [origin, box] = [await this.origin(), await target.boundingBox()];
    if (!box) throw new Error(`${this.leg}: the target is not on the page`);
    return { x: box.x - origin.x, y: box.y - origin.y, width: box.width, height: box.height };
  }

  /** Photograph the state the app is in. */
  async state(name: string, marks: Record<string, Locator> = {}): Promise<void> {
    const { width, height } = await this.origin();
    const file = `${this.leg}/${String(this.steps.length).padStart(2, '0')}-${name}.png`;
    await (this.frame ?? this.page).screenshot({ path: join(TOUR_OUTPUT, file), scale: 'device' });
    const boxes: Record<string, Box> = {};
    for (const [key, target] of Object.entries(marks)) boxes[key] = await this.box(target);
    this.steps.push({
      name,
      file,
      width,
      height,
      ...(Object.keys(marks).length ? { marks: boxes } : {}),
    });
  }

  private ends(action: Step['action']): void {
    const last = this.steps.at(-1);
    if (!last) throw new Error('an action before the first state');
    last.action = action;
  }

  /**
   * Press a control the way a hand does: over it, then down. The hover is a state
   * of its own because the app draws one, and `settled` is the product's own
   * answer to "the press took" — never a timeout.
   */
  async press(name: string, target: Locator, settled: () => Promise<void>): Promise<void> {
    this.ends({ kind: 'press', box: await this.box(target) });
    await target.hover();
    await this.state(`${name}-over`);
    this.ends({ kind: 'press', box: await this.box(target) });
    await target.click();
    await settled();
    await this.state(name);
  }

  /** One state per character, because that is what the app draws. */
  async type(name: string, target: Locator, text: string): Promise<void> {
    for (const [index, character] of [...text].entries()) {
      this.ends({ kind: 'type', box: await this.box(target) });
      await target.press(character);
      await expect(target).toHaveValue(text.slice(0, index + 1));
      await this.state(`${name}-${index + 1}`);
    }
  }

  async key(name: string, key: string, settled: () => Promise<void>): Promise<void> {
    this.ends({ kind: 'key' });
    await this.page.keyboard.press(key);
    await settled();
    await this.state(name);
  }

  async close(): Promise<void> {
    const path = join(TOUR_OUTPUT, `${this.leg}.json`);
    await writeFile(
      path,
      `${JSON.stringify({ leg: this.leg, scale: SCALE, steps: this.steps }, null, 2)}\n`,
    );
    console.log(`${this.leg}: ${this.steps.length} states → ${path}`);
  }
}

/** Every row wears its cover, not the placeholder it opens on, and it is decoded. */
async function coversIn(main: Locator): Promise<void> {
  const slots = main.locator('[class~="h-10"][class~="w-16"]');
  const covers = main.locator('img[class~="h-10"][class~="w-16"]');
  await expect
    .poll(
      async () => {
        const [slotCount, coverCount] = [await slots.count(), await covers.count()];
        return slotCount > 0 && slotCount === coverCount;
      },
      { timeout: 60_000 },
    )
    .toBe(true);
  await imagesIn(main);
}

/** Every `<img>` in view has its bytes — a row mid-decode is a grey plate. */
async function imagesIn(scope: Locator): Promise<void> {
  await expect
    .poll(
      () =>
        scope
          .locator('img')
          .evaluateAll(
            (all) => all.length > 0 && all.every((i) => (i as HTMLImageElement).naturalWidth > 0),
          ),
      { timeout: 60_000 },
    )
    .toBe(true);
}

async function withWebApp(run: (page: Page) => Promise<void>): Promise<void> {
  const app = await launchApp(profileDir('shot-tour-web'), {
    existing: { username: SHOT_USER.username, password: seedPassword(SHOT_USER.key) },
    deviceScaleFactor: SCALE,
    viewport: { width: 1280, height: 800 },
  });
  try {
    await waitForSync(app.page);
    await run(app.page);
  } finally {
    await app.close();
  }
}

/** Take the tour's links out through the app's own two controls. */
async function clean(page: Page): Promise<void> {
  await page.goto('/links');
  for (const [from, item] of [
    [TOUR_LIST, 'Remove'],
    ['Trash', 'Delete permanently'],
  ] as const) {
    await openSidebarItem(page, from);
    await expect(page.getByRole('heading', { level: 1, name: from, exact: true })).toBeVisible();
    // Counted only once the list has drawn, a row or the empty Trash: before that every
    // link counts zero, is skipped, and the popup then offers to RESTORE the page.
    await expect(
      page.locator('[data-index]').first().or(page.getByText('Trash is empty')),
    ).toBeVisible();
    for (const url of TOUR_LINKS) {
      if ((await linkRow(page, url).count()) === 0) continue;
      await chooseRowMenuItem(page, url, item);
      if (item === 'Delete permanently') {
        await page
          .getByRole('alertdialog', { name: 'Delete permanently?' })
          .getByRole('button', { name: 'Delete permanently', exact: true })
          .click();
      }
      await expect(linkRow(page, url)).toHaveCount(0);
      console.log(`${item}: ${url}`);
    }
  }
  await waitForSync(page);
}

async function save(): Promise<void> {
  buildDevelopmentExtension();
  // `tabs` for the reason `extension.ts` gives at length: there is no click on the
  // toolbar here to grant `activeTab`, so the copy is told about the tab by manifest.
  // The host grant is the same click's other half — it is what lets the save read the
  // page's own title and picture, which is where the receipt's cover comes from.
  const extension = await stageExtensionCopy(join(TOUR_OUTPUT, 'extension-staged'), {
    permissions: ['tabs'],
    hostPermissions: ['<all_urls>'],
  });
  const context: BrowserContext = await launchExtensionProfile(
    profileDir('shot-tour-extension'),
    extension,
    { headless: false, deviceScaleFactor: SCALE },
  );
  try {
    const id = await extensionId(context);
    const tab = context.pages()[0] ?? (await context.newPage());
    await tab.goto(TOUR_URL, { waitUntil: 'load' });
    const popup = await openExtensionPopup(context, id, tab, { height: 1_000 });
    await signInExtension(popup, {
      username: SHOT_USER.username,
      password: seedPassword(SHOT_USER.key),
    });
    await expect(popup.getByText('Save this page')).toBeVisible({ timeout: 60_000 });
    await waitForExtensionSync(popup);

    // The page itself, in the narrow window the film draws round the popup — really that
    // narrow, so the article reflows instead of being cropped.
    await tab.setViewportSize({ width: 780, height: 760 });
    await mkdir(TOUR_OUTPUT, { recursive: true });
    await tab.screenshot({ path: join(TOUR_OUTPUT, 'page.png'), scale: 'device' });

    const shell = popup.locator('[data-no-scrollbar-gutter]');
    // ⚠ THE WINDOW IS THE POPUP'S OWN HEIGHT from here. The browser sizes a popup to its
    // document, so an open picker gets what is left under its field and shrinks to it.
    // In a taller window it does not have to: the rows run on below the popup's edge,
    // and the take presses one nobody watching can see.
    const { height } = (await shell.boundingBox()) ?? { height: 0 };
    await popup.setViewportSize({ width: EXTENSION_POPUP_WIDTH, height: Math.ceil(height) });
    const reel = new Reel('save', popup, shell);
    await reel.open();
    const list = popup.getByRole('combobox', { name: 'List' });
    const tags = popup.getByRole('combobox', { name: 'Tags' });
    const listSearch = popup.getByPlaceholder(/^Search .*lists/);
    const tagSearch = popup.getByPlaceholder('Search or create tags…');
    const settledOpen = (field: Locator) => async () => {
      await expect(field).toBeVisible();
      await popup.waitForFunction(() =>
        document.getAnimations().every((a) => a.playState !== 'running'),
      );
    };

    await imagesIn(shell);
    await reel.state('editor');
    await reel.press('list-open', list, settledOpen(listSearch));
    await reel.press(
      'list-picked',
      popup.getByRole('option', { name: TOUR_LIST, exact: true }),
      async () => {
        await expect(listSearch).toHaveCount(0);
        await expect(list).toContainText(TOUR_LIST);
      },
    );
    await reel.press('tags-open', tags, settledOpen(tagSearch));
    for (const name of TOUR_TAGS) {
      await reel.press(
        `tag-${name}`,
        popup.getByRole('option', { name, exact: true }),
        async () => {
          await expect(popup.getByRole('button', { name: `Remove ${name}` })).toHaveCount(1);
        },
      );
    }
    await reel.key('filled', 'Escape', () => expect(tagSearch).toHaveCount(0));
    await reel.press(
      'saved',
      popup.getByRole('button', { name: 'Save', exact: true }),
      async () => {
        await expect(popup.getByText('Saved', { exact: true })).toBeVisible({ timeout: 30_000 });
        await expect(popup.getByText(`In ${TOUR_LIST}`)).toBeVisible();
      },
    );
    // The specimen upgrades from the tab's favicon to the page's own picture.
    await popup.waitForFunction(
      () => {
        const image = document.querySelector<HTMLImageElement>('.h-10.w-16 img');
        return Boolean(image?.src.startsWith('blob:') && image.naturalWidth > 200);
      },
      undefined,
      { timeout: 45_000 },
    );
    await reel.state('saved-cover');
    await reel.close();
    await waitForExtensionSync(popup);
  } finally {
    await context.close();
  }
}

async function browse(page: Page): Promise<void> {
  await page.goto('/links');
  const main = page.getByRole('main');
  await expect(page.getByRole('heading', { level: 1, name: 'My List', exact: true })).toBeVisible();
  await expect(page.locator('[data-index]').first()).toBeVisible();
  await coversIn(main);

  const nav = page.getByRole('navigation').getByRole('button', { name: TOUR_LIST, exact: true });
  const box = page.getByRole('textbox', { name: 'Search links' });
  const row = linkRow(page, TOUR_URL);

  const reel = new Reel('browse', page);
  await reel.open();
  await reel.state('my-list', { list: nav });
  await reel.press('list', nav, async () => {
    await expect(nav).toHaveAttribute('aria-current', 'true');
    await expect(row).toHaveCount(1);
    await coversIn(main);
  });
  await reel.state('list-row', { row });
  await reel.press('search', box, () => expect(box).toBeFocused());
  await reel.type('query', box, TOUR_QUERY);
  await reel.key('results', 'Enter', async () => {
    await expect(page).toHaveURL(/[?&]text=/);
    await expect(
      page.getByRole('heading', { level: 1, name: 'Search', exact: true }),
    ).toBeVisible();
    await expect(page.locator('[data-index]')).toHaveCount(1);
    await coversIn(main);
  });
  await page.mouse.move(640, 700);
  await reel.state('found', { row, title: row.locator('a').first() });
  await reel.close();
}

const run = promisify(execFile);
const simctl = (...args: string[]) => run('xcrun', ['simctl', ...args], { maxBuffer: 1 << 24 });

// The phone's states, by tour-share.yaml's screenshot names.
const PHONE_STATES = ['page', 'menu', 'apps', 'sheet', 'lists', 'filled'];
const PHONE_LIBRARY = 'library';

/** A list or tag's id in the shot archive, by the name it is shown under. */
function idOf(name: string): string {
  for (const { data } of buildShotLibrary(0).items) {
    const { id, name: shown } = data as { id?: unknown; name?: unknown };
    if (shown === name && typeof id === 'string') return id;
  }
  throw new Error(`no list or tag "${name}" in shot/library.ts`);
}

/**
 * One page shared out of Safari on the booted simulator, and saved.
 *
 * Two outputs: a picture of each state, and `phone.mov`, the same take recorded —
 * the sheets rising are the system's own motion and the "Saved" screen closes itself
 * in about a second, so both come from there. ⚠ `simctl recordVideo` writes a frame
 * only when the screen changes, so the file's rate is variable; read it by
 * timestamp, never by frame number.
 */
async function phone(): Promise<void> {
  const { stdout } = await simctl('list', 'devices', 'booted', '-j');
  const devices = JSON.parse(stdout).devices as Record<string, { udid: string }[]>;
  const booted = Object.values(devices).flat();
  if (booted.length !== 1) throw new Error(`want one booted simulator, found ${booted.length}`);
  const [{ udid }] = booted;

  const out = join(TOUR_OUTPUT, 'phone');
  const runDir = join(SHOT_OUTPUT, 'mobile-runs', `tour-${Date.now()}`);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  await freezeStatusBar('ios', udid);
  try {
    // Both apps quit first, or the status bar carries a breadcrumb back to one
    // (mobile.ts, `quitApp`).
    for (const app of ['com.bracemark.app', 'com.apple.mobilesafari']) {
      await simctl('terminate', udid, app).catch(() => undefined);
    }
    await simctl('openurl', udid, PHONE_URL);

    const recording = spawn(
      'xcrun',
      [
        'simctl',
        'io',
        udid,
        'recordVideo',
        '--codec=h264',
        '--force',
        join(TOUR_OUTPUT, 'phone.mov'),
      ],
      { stdio: 'ignore' },
    );
    const written = new Promise((resolve) => recording.on('close', resolve));
    try {
      await maestro('mobile/shots/tour-share.yaml', {
        platform: 'ios',
        deviceId: udid,
        env: { LIST_ID: idOf(TOUR_LIST), TAG_ID: idOf(TOUR_TAGS[0]) },
        testOutputDir: runDir,
      });
    } finally {
      // SIGINT is how the recorder is told to finish the file.
      recording.kill('SIGINT');
      await written;
    }
  } finally {
    await clearStatusBar('ios', udid);
  }

  // Then the app itself, on the list both links are now in: the other half of the
  // film's "every device" frame, beside the web app's.
  await freezeStatusBar('ios', udid);
  try {
    await simctl('terminate', udid, 'com.apple.mobilesafari').catch(() => undefined);
    await maestro('mobile/shots/tour-library.yaml', {
      platform: 'ios',
      deviceId: udid,
      env: { LIST_ID: idOf(TOUR_LIST) },
      testOutputDir: runDir,
    });
  } finally {
    await clearStatusBar('ios', udid);
  }

  const files = await readdir(runDir, { recursive: true });
  for (const [index, name] of [...PHONE_STATES, PHONE_LIBRARY].entries()) {
    const taken = files.filter((file) => file.endsWith(`takeScreenshot/${name}.png`));
    if (taken.length !== 1) throw new Error(`${name}: expected one picture, found ${taken.length}`);
    await copyFile(
      join(runDir, taken[0]),
      join(out, `${String(index).padStart(2, '0')}-${name}.png`),
    );
  }
  await savedFrame(join(TOUR_OUTPUT, 'phone.mov'), join(out, 'saved.png'));
  console.log(`phone: ${PHONE_STATES.length} states and phone.mov → ${out}`);
}

/**
 * The share sheet's "Saved", out of the recording.
 *
 * It closes itself 1.2 seconds after the save, sooner than a flow can photograph it.
 * In the recording it is the last screen that stands about that long between two
 * changes of picture: the sheet goes after it, and nothing moves again.
 */
async function savedFrame(recording: string, output: string): Promise<void> {
  const { stderr } = await run(
    'ffmpeg',
    ['-i', recording, '-vf', "select='gt(scene,0.02)',showinfo", '-f', 'null', '-'],
    { maxBuffer: 1 << 26 },
  );
  const changes = [...stderr.matchAll(/pts_time:([\d.]+)/g)].map((hit) => Number(hit[1]));
  const stands = changes
    .map((from, i) => ({ from, to: changes[i + 1] ?? from }))
    .filter(({ from, to }) => to - from > 0.9 && to - from < 1.6)
    .pop();
  if (!stands) throw new Error('no "Saved" screen in the recording — did the save happen?');
  const middle = (stands.from + stands.to) / 2;
  await run('ffmpeg', [
    '-v',
    'error',
    '-y',
    '-ss',
    `${middle}`,
    '-i',
    recording,
    '-frames:v',
    '1',
    output,
  ]);
}

async function main(): Promise<void> {
  const legs = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
  const known = ['save', 'phone', 'browse', 'clean'];
  if (legs.length === 0 || legs.some((leg) => !known.includes(leg))) {
    throw new Error(`name one or more legs: ${known.join(', ')}`);
  }
  for (const url of TOUR_LINKS) {
    if (shotLinkList(url) !== undefined) {
      throw new Error(`${url} is in the shot library, so the popup would open on the receipt`);
    }
  }
  await waitForApi();
  if (!(await findUserId(SHOT_USER.username))) {
    throw new Error(`no \`${SHOT_USER.username}\` account — run \`npm run shot:account\` first`);
  }
  for (const leg of legs) {
    if (leg === 'save') {
      await withWebApp(clean);
      await save();
    } else if (leg === 'phone') {
      await phone();
    } else {
      await withWebApp(leg === 'browse' ? browse : clean);
    }
  }
}

await main();

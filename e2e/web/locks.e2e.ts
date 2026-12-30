import { type Page } from '@playwright/test';

import { expect, test } from './fixtures/app';
import { unique, unresolvableUrl } from './fixtures/data';
import { openSearchBox } from './fixtures/layout';
import {
  addLink,
  addLinkButton,
  chooseRowMenuItem,
  createTagInPicker,
  displayUrl,
  linkRow,
  openSidebarItem,
} from './fixtures/links';
import { grantPlusAndLoad } from './fixtures/plan';
import { createInSettings, lockListInSettings, moveListUnder } from './fixtures/taxonomy';

// The device-local app lock and list locks, over a real Dexie and a real load.
// Coverage and the verifier have unit specs (docs/locks.md); what only a browser
// shows is the gate winning the race against the first paint, the in-memory
// unlock dying with the page, and the covered links being absent from the
// document itself rather than merely out of view.

// Record, from before the first script runs, every moment app content or the
// lock screen is attached. MutationObserver callbacks run before the next paint,
// so a flash of content that is removed again inside one frame is still seen.
// Read-only instrumentation: it changes nothing the page does.
async function traceContent(page: Page, url: string) {
  await page.addInitScript((href) => {
    const trace: string[] = [];
    (window as unknown as { __lockTrace: string[] }).__lockTrace = trace;
    const record = () => {
      const app =
        document.querySelector(`a[href="${href}"]`) ??
        document.querySelector('header button[aria-label="Add link"]');
      const lock = document.querySelector('input[aria-label="Password"]');
      const state = app ? 'app' : lock ? 'lock' : 'blank';
      if (trace[trace.length - 1] !== state) trace.push(state);
    };
    new MutationObserver(record).observe(document, { childList: true, subtree: true });
  }, url);
}

async function readTrace(page: Page): Promise<string[]> {
  return await page.evaluate(() => (window as unknown as { __lockTrace: string[] }).__lockTrace);
}

// The pane on screen: an app lock hides the app rather than unmounting it, and a locked
// list's own pane can be in what it hides.
async function unlockPane(page: Page, password: string) {
  await page.getByLabel('Password', { exact: true }).filter({ visible: true }).fill(password);
  await page.getByRole('button', { name: 'Unlock', exact: true }).click();
}

// A 2×2 png, for the one draft field that is not text.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGNocFAAIgYIBQAaDgOBnA45xwAAAABJRU5ErkJggg==',
  'base64',
);

test.describe('locks', () => {
  test(
    'the app lock gates a reload without a flash, refuses a wrong password, opens, and relocks',
    { tag: ['@LOCK-APP-001', '@full', '@online', '@destructive'] },
    async ({ isolatedApp: app }) => {
      const { page, credentials } = app;
      await grantPlusAndLoad(page, credentials.username);
      const anchor = unresolvableUrl(unique('app-lock-anchor'));
      const password = unique('app-lock-password');

      await addLinkButton(page).click();
      await page.locator('#link-url').fill(anchor);
      await page.getByRole('button', { name: /^(Save|Confirm)$/ }).click();
      await expect(linkRow(page, anchor)).toHaveCount(1);

      await page.goto('/settings/misc');
      await page.getByRole('button', { name: 'Set app lock…' }).click();
      const dialog = page.getByRole('dialog', { name: 'Set app lock' });
      await dialog.getByLabel('Password', { exact: true }).fill(password);
      await dialog.getByRole('button', { name: 'Set lock', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      // Setting it does not slam the gate on the spot; it engages next load.
      await expect(page.getByRole('button', { name: 'Remove app lock…' })).toBeVisible();

      // --- the reload -----------------------------------------------------------
      await traceContent(page, anchor);
      await page.goto('/links');
      await expect(page.getByRole('heading', { name: 'Bracemark is locked' })).toBeVisible();
      await expect(linkRow(page, anchor)).toHaveCount(0);
      await expect(page.getByLabel('Password', { exact: true })).toBeFocused();
      expect(await readTrace(page)).not.toContain('app');

      // --- wrong, then right ----------------------------------------------------
      await unlockPane(page, `${password}-wrong`);
      // Filtered: Next's route announcer is a role="alert" too.
      await expect(
        page.getByRole('alert').filter({ hasText: /Password isn’t correct/ }),
      ).toBeVisible();
      await expect(page.getByRole('heading', { name: 'Bracemark is locked' })).toBeVisible();
      expect(await readTrace(page)).not.toContain('app');

      await unlockPane(page, password);
      await expect(linkRow(page, anchor)).toHaveCount(1);
      // Positive control: the same observer does see content once it is allowed.
      expect(await readTrace(page)).toContain('app');

      // Relock from the topbar menu, without a load: the gate closes on the spot,
      // and the same password opens the same app again.
      await page.getByRole('button', { name: /^More options/ }).click();
      await page.getByRole('menuitem', { name: 'Lock app' }).click();
      await expect(page.getByRole('heading', { name: 'Bracemark is locked' })).toBeVisible();
      // Hidden, not unmounted, once it has been shown: the unlock gives the page back as it
      // was (docs/locks.md, _a relock hides, and gives back_).
      await expect(linkRow(page, anchor)).toBeHidden();
      await expect(page.getByLabel('Password', { exact: true })).toBeFocused();
      await unlockPane(page, password);
      await expect(linkRow(page, anchor)).toHaveCount(1);

      // The unlock lives in memory only: the next load is locked again.
      await page.reload();
      await expect(page.getByRole('heading', { name: 'Bracemark is locked' })).toBeVisible();
      await expect(linkRow(page, anchor)).toHaveCount(0);
    },
  );

  test(
    'a parent list lock keeps a child list’s links out of every read until the covering lock opens',
    { tag: ['@LOCK-LIST-001', '@full', '@online', '@destructive'] },
    async ({ isolatedApp: app }) => {
      // Plus twice over: the nesting and the lock.
      const { page, credentials } = app;
      await grantPlusAndLoad(page, credentials.username);
      const parent = unique('E2e lock parent');
      const child = unique('E2e lock child');
      const tag = unique('e2e-lock-tag');
      const word = unique('coverword').toLowerCase();
      const covered = unresolvableUrl(`${word}-covered`);
      // Shares the tag and the word, and is in no locked list: the positive
      // control that each read actually ran.
      const open = unresolvableUrl(`${word}-open`);
      const password = unique('parent-lock-password');

      await createInSettings(page, 'list', parent);
      await createInSettings(page, 'list', child);
      await createInSettings(page, 'tag', tag);
      await moveListUnder(page, child, parent);

      await page.goto('/links');
      for (const [url, list] of [
        [covered, child],
        [open, null],
      ] as const) {
        await addLinkButton(page).click();
        await page.locator('#link-url').fill(url);
        await page.getByRole('button', { name: 'List, tags & note' }).click();
        if (list) {
          await page.getByRole('combobox', { name: 'List' }).click();
          await page.getByPlaceholder('Search or create lists…').fill(list);
          // A filtered picker names a nested list by its path.
          await page.getByRole('option', { name: `${parent} / ${list}`, exact: true }).click();
        }
        await page.getByRole('combobox', { name: 'Tags' }).click();
        await page.getByPlaceholder('Search or create tags…').fill(tag);
        await page.getByRole('option', { name: tag, exact: true }).click();
        await page.keyboard.press('Escape');
        await page.getByRole('button', { name: /^(Save|Confirm)$/ }).click();
        await expect(page.locator('#link-url')).toHaveCount(0);
      }

      // Only the PARENT is locked; the child carries no lock of its own.
      await lockListInSettings(page, parent, password);
      await page.goto('/links');

      const expectCoveredAbsent = async () => {
        await expect(page.locator('main')).not.toContainText(displayUrl(covered));
        expect(await page.content()).not.toContain(covered);
      };

      // --- browse the child: the lock pane, and no links mounted ----------------
      await openSidebarItem(page, child);
      await expect(page.getByRole('heading', { name: 'This list is locked' })).toBeVisible();
      await expectCoveredAbsent();

      // --- Show All, the tag, a search ------------------------------------------
      await openSidebarItem(page, 'Show All');
      await expect(linkRow(page, open)).toHaveCount(1);
      await expectCoveredAbsent();

      await openSidebarItem(page, tag);
      await expect(linkRow(page, open)).toHaveCount(1);
      await expectCoveredAbsent();

      await (await openSearchBox(page)).fill(word);
      await page.keyboard.press('Enter');
      await expect(page).toHaveURL(/[?&]text=/);
      await expect(linkRow(page, open)).toHaveCount(1);
      await expectCoveredAbsent();

      // --- unlock through the covering lock, from the child's pane --------------
      await openSidebarItem(page, child);
      await unlockPane(page, `${password}-wrong`);
      // Filtered: Next's route announcer is a role="alert" too.
      await expect(
        page.getByRole('alert').filter({ hasText: /Password isn’t correct/ }),
      ).toBeVisible();
      await expectCoveredAbsent();
      await unlockPane(page, password);
      await expect(linkRow(page, covered)).toHaveCount(1);

      // The parent's lock is what opened, so every read has the link back.
      await openSidebarItem(page, tag);
      await expect(linkRow(page, covered)).toHaveCount(1);
      await openSidebarItem(page, 'Show All');
      await expect(linkRow(page, covered)).toHaveCount(1);
    },
  );

  // The clock is Playwright's: `fastForward` fires what is due once, which is a computer
  // waking up. What only a browser shows is the hide reaching a real modal dialog — off
  // screen, its focus trap and scroll lock let go — and all of it coming back.
  test(
    'a tab nobody touches relocks, and the unlock gives back a half-written edit',
    { tag: ['@LOCK-AUTORELOCK-WEB-001', '@full', '@online', '@destructive'] },
    async ({ isolatedApp: app }) => {
      const { page, credentials } = app;
      await grantPlusAndLoad(page, credentials.username);
      const list = unique('E2e autorelock');
      const url = unresolvableUrl(unique('autorelock'));
      const draft = unique('half a thought');
      const tag = unique('e2e-relock');
      const appPassword = unique('app-password');
      const listPassword = unique('list-password');
      await createInSettings(page, 'list', list);
      await lockListInSettings(page, list, listPassword);
      await page.goto('/settings/misc');
      await page.getByRole('button', { name: 'Set app lock…' }).click();
      const setLock = page.getByRole('dialog', { name: 'Set app lock' });
      await setLock.getByLabel('Password', { exact: true }).fill(appPassword);
      await setLock.getByRole('button', { name: 'Set lock', exact: true }).click();
      await expect(setLock).toHaveCount(0);

      // Before the load, so every timer the app sets is on it.
      await page.clock.install();
      await page.goto('/links');
      await unlockPane(page, appPassword);
      await openSidebarItem(page, `${list} Locked`);
      await unlockPane(page, listPassword);
      await addLinkButton(page).first().click();
      await page.locator('#link-url').fill(url);
      await page.getByRole('button', { name: /^(Save|Confirm)$/ }).click();
      await chooseRowMenuItem(page, url, 'Edit');
      const editor = page.getByRole('dialog', { name: 'Edit link' });
      const note = editor.getByRole('textbox', { name: 'Note' });
      await note.fill(draft);
      await editor
        .locator('input[type="file"]')
        .setInputFiles({ name: 'pick.png', mimeType: 'image/png', buffer: PNG });
      const picked = editor.locator('img');
      const painted = () => picked.evaluate((img: HTMLImageElement) => img.naturalWidth);
      await expect.poll(painted).toBeGreaterThan(0);
      // Left open over the relock: given back as it was, it would sit under the dialog's own
      // layer, on screen and dead to the pointer (web-ui use-close-on-hide.ts).
      const tags = editor.getByRole('combobox', { name: 'Tags' });
      const tagSearch = editor.getByPlaceholder('Search or create tags…');

      // --- a short absence changes nothing --------------------------------------
      await page.clock.fastForward('14:00');
      await expect(note).toBeVisible();
      await note.press('End');
      await tags.click();
      await expect(tagSearch).toBeVisible();

      // --- a long one closes both locks -----------------------------------------
      await page.clock.fastForward('16:00');
      await expect(page.getByRole('heading', { name: 'Bracemark is locked' })).toBeVisible();
      await expect(editor).toBeHidden();
      await expect(linkRow(page, url)).toBeHidden();
      await expect(
        page.getByLabel('Password', { exact: true }).filter({ visible: true }),
      ).toBeFocused();

      // --- the app's password opens the app, and not the list -------------------
      await unlockPane(page, appPassword);
      await expect(page.getByRole('heading', { name: 'This list is locked' })).toBeVisible();
      await expect(editor).toBeHidden();
      await expect(linkRow(page, url)).toHaveCount(0);

      // --- the list's gives the edit back, whole --------------------------------
      await unlockPane(page, listPassword);
      await expect(note).toHaveValue(draft);
      await expect.poll(painted).toBeGreaterThan(0);
      await expect(tagSearch).toHaveCount(0);
      await createTagInPicker(editor, page, tag);
      await editor.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(editor).toHaveCount(0);
      await chooseRowMenuItem(page, url, 'Edit');
      await expect(note).toHaveValue(draft);

      // --- the first key after a sleep locks, and is not typed into the lock ----
      // Only the clock moves: `setSystemTime` fires no timer, so the key is what finds the
      // time up, as it is when it beats the interval on a laptop that has just woken.
      await note.focus();
      await page.clock.setSystemTime(await page.evaluate((ms) => Date.now() + ms, 60 * 60_000));
      await page.keyboard.press('q');
      await expect(page.getByRole('heading', { name: 'Bracemark is locked' })).toBeVisible();
      const lockField = page.getByLabel('Password', { exact: true }).filter({ visible: true });
      await expect(lockField).toBeFocused();
      await expect(lockField).toHaveValue('');
    },
  );

  // The editor a relock hides is still in the page, so leaving the page takes it along with
  // nobody asked. Both ways out in one journey, since the draft has to outlast each.
  test(
    'a draft hidden by a relock survives another edit and a trip to Settings',
    { tag: ['@LINK-DRAFT-WEB-001', '@full', '@online', '@destructive'] },
    async ({ isolatedApp: app }) => {
      const { page, credentials } = app;
      await grantPlusAndLoad(page, credentials.username);
      const list = unique('E2e draft');
      const url = unresolvableUrl(unique('draft'));
      const other = unresolvableUrl(unique('other'));
      const draft = unique('half a thought');
      const password = unique('list-password');
      await createInSettings(page, 'list', list);
      await lockListInSettings(page, list, password);

      await page.clock.install();
      await page.goto('/links');
      await addLink(page, other);
      await openSidebarItem(page, `${list} Locked`);
      await unlockPane(page, password);
      await addLink(page, url);
      await chooseRowMenuItem(page, url, 'Edit');
      const editor = page.getByRole('dialog', { name: 'Edit link' });
      const note = editor.getByRole('textbox', { name: 'Note' });
      const restored = editor.getByText('These are your unsaved changes from before.');
      const painted = () =>
        editor.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth);
      await note.fill(draft);
      await editor
        .locator('input[type="file"]')
        .setInputFiles({ name: 'pick.png', mimeType: 'image/png', buffer: PNG });
      await expect.poll(painted).toBeGreaterThan(0);
      await page.clock.fastForward('16:00');
      await expect(page.getByRole('heading', { name: 'This list is locked' })).toBeVisible();

      // --- another link's editor takes the place of the hidden one ---------------
      await openSidebarItem(page, 'My List');
      await chooseRowMenuItem(page, other, 'Edit');
      await expect(note).toHaveValue('');
      await expect(restored).toHaveCount(0);
      await editor.getByRole('button', { name: 'Cancel', exact: true }).click();

      // --- and Settings unmounts the page ---------------------------------------
      await page.getByRole('button', { name: /^More options/ }).click();
      await page.getByRole('menuitem', { name: 'Settings', exact: true }).click();
      await page.getByRole('link', { name: 'Close settings' }).click();
      await openSidebarItem(page, `${list} Locked`);
      await unlockPane(page, password);
      await chooseRowMenuItem(page, url, 'Edit');
      await expect(note).toHaveValue(draft);
      await expect(restored).toBeVisible();
      await expect.poll(painted).toBeGreaterThan(0);

      // --- saved, it is the link's and no longer a draft --------------------------
      await editor.getByRole('button', { name: 'Save', exact: true }).click();
      await expect(editor).toHaveCount(0);
      await chooseRowMenuItem(page, url, 'Edit');
      await expect(note).toHaveValue(draft);
      await expect(restored).toHaveCount(0);
    },
  );

  test(
    'each locked list gets fresh entry state, and a hand relock keeps focus inside the open drawer',
    { tag: ['@LOCK-FOCUS-WEB-001', '@full', '@online', '@destructive'] },
    async ({ isolatedApp: app }) => {
      const { page, credentials } = app;
      await grantPlusAndLoad(page, credentials.username);
      const first = unique('E2e focus first');
      const second = unique('E2e focus second');
      const password = unique('focus-lock-password');
      await createInSettings(page, 'list', first);
      await createInSettings(page, 'list', second);
      await lockListInSettings(page, first, password);
      await lockListInSettings(page, second, password);
      await page.goto('/links');
      await openSidebarItem(page, `${first} Locked`);
      const field = page.getByLabel('Password', { exact: true });
      await expect(field).toBeFocused();
      await field.fill('password-for-the-first-pane');
      await page.getByRole('button', { name: 'Show password', exact: true }).click();
      await openSidebarItem(page, `${second} Locked`);
      await expect(field).toHaveValue('');
      await expect(field).toHaveAttribute('type', 'password');
      await expect(field).toBeFocused();
      await unlockPane(page, password);
      await expect(page.getByRole('heading', { name: 'This list is locked' })).toHaveCount(0);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole('banner').getByRole('button', { name: second, exact: true }).click();
      const drawer = page.getByRole('dialog', { name: 'Lists and tags' });
      await expect(drawer).toBeVisible();
      const row = drawer.getByRole('button', { name: second, exact: true }).locator('..');
      await page.evaluate(() => {
        const trace = window as unknown as { __hiddenLockFocus: boolean };
        trace.__hiddenLockFocus = false;
        document.addEventListener('focusin', (event) => {
          const target = event.target;
          if (
            target instanceof HTMLInputElement &&
            target.getAttribute('aria-label') === 'Password' &&
            target.closest('[aria-hidden="true"], [inert]')
          )
            trace.__hiddenLockFocus = true;
        });
      });
      await row.getByRole('button', { name: 'Lock list', exact: true }).click();
      await expect(page.locator('main input[aria-label="Password"]')).toHaveCount(1);
      // Check settled focus; also prove no transient focus escaped to the hidden
      // pane while the drawer stayed up.
      await expect
        .poll(() => drawer.evaluate((el) => el.contains(document.activeElement)))
        .toBe(true);
      await expect(page.locator('main input[aria-label="Password"]')).not.toBeFocused();
      expect(
        await page.evaluate(
          () => (window as unknown as { __hiddenLockFocus: boolean }).__hiddenLockFocus,
        ),
      ).toBe(false);
      await drawer.getByRole('button', { name: 'Close navigation' }).click();
      await expect(drawer).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'This list is locked' })).toBeVisible();
      await unlockPane(page, password);
      await expect(page.getByRole('heading', { name: 'This list is locked' })).toHaveCount(0);
    },
  );
});

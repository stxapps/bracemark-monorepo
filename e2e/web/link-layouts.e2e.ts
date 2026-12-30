import type { BrowserContext, Locator, Page } from '@playwright/test';

import { TABLE_MIN_PANE_WIDTH } from '@stxapps/shared';

import { importArchive } from '../seed/steps';
import { expect, test } from './fixtures/app';
import { unique, unresolvableUrl } from './fixtures/data';
import { clickAt } from './fixtures/layout';
import { writePagedLibrary } from './fixtures/library';
import { addLink, chooseRowMenuItem, displayUrl, linkRow } from './fixtures/links';
import { grantPlusAndLoad } from './fixtures/plan';
import { scrollerOf, scrollTop, scrollToTop } from './fixtures/scroll';
import { holdItemsStore } from './fixtures/store-hold';

// The table layout end to end (docs/link-layouts.md, _the table_): the Plus gate in
// Settings → Appearance, choosing the table, changing its columns, and the header
// sort — over a real store and a real sync, at a wide window. The fallbacks and the
// column fit have unit specs (resolve-layout.spec.ts, layout-options.spec.ts); what
// only a browser shows is the table actually replacing the list, its semantics on
// the virtualized rows, and a column change landing on the page.
//
// View options (LAYOUT-VIEW-OPTIONS-001) is here too: the popover that edits the
// same pack in place, and the rule every popover over the list keeps — a click
// outside only closes it (docs/accessibility.md, _a click outside a popover only
// closes it_). Whether a click LANDS is only a browser's to say: the hook's unit
// spec pins its order against Radix in jsdom; this pins it in Chrome.

// A row's link opens in a new tab. Every tab the context opens from here on is
// counted, so a case says how many it opened on purpose — and an outside click let
// through to the row under a popover shows up as one more.
function countTabs(context: BrowserContext): () => number {
  let opened = 0;
  context.on('page', () => (opened += 1));
  return () => opened;
}

// The positive control for "the click didn't open the link": the same click, with
// nothing over the row, does.
async function expectClickOpensTab(page: Page, context: BrowserContext, anchor: Locator) {
  const tab = context.waitForEvent('page');
  await clickAt(page, anchor);
  await (await tab).close();
}

async function arrow(page: Page, key: 'ArrowLeft' | 'ArrowRight'): Promise<void> {
  await page.keyboard.down(key);
  await page.waitForTimeout(50);
  await page.keyboard.up(key);
}

function rowAnchor(page: Page, url: string): Locator {
  return linkRow(page, url).locator(`a[href="${url}"]`).first();
}

// The columns a grid element was actually laid out in: the used value, one length per
// track, whatever the stylesheet asked for.
function gridColumns(grid: Locator): Promise<number> {
  return grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
}

// Size the window so the links pane is `width` wide inside its scrollbar gutter, which
// is what both the grid and its skeleton lay out in. Below `md` there is no rail, so a
// classic scrollbar is all that stands between the two.
async function setPaneWidth(page: Page, scroller: Locator, width: number): Promise<void> {
  const inner = () => scroller.evaluate((el) => el.clientWidth);
  await page.setViewportSize({ width, height: 900 });
  const gutter = width - (await inner());
  if (gutter > 0) await page.setViewportSize({ width: width + gutter, height: 900 });
  await expect.poll(inner).toBe(width);
}

test.describe('link layouts', () => {
  test(
    'a free account is offered the upgrade; a Plus account picks the table, changes its columns and sorts by a header',
    { tag: ['@LAYOUT-TABLE-001', '@full', '@online', '@destructive'] },
    async ({ isolatedApp: app }) => {
      const { page, credentials } = app;
      await page.setViewportSize({ width: 1440, height: 900 });
      const url = unresolvableUrl(unique('table'));
      await addLink(page, url);

      // --- free: the paywall, and nothing written ------------------------------
      await page.goto('/settings/appearance');
      const table = page.getByRole('radio', { name: /^Table\b/ });
      await table.click();
      const paywall = page.getByRole('dialog', { name: 'Table layout' });
      await expect(paywall).toBeVisible();
      await paywall.getByRole('button', { name: 'Not now' }).click();
      await expect(table).not.toHaveAttribute('data-state', 'checked');

      // --- Plus: the table -----------------------------------------------------
      await grantPlusAndLoad(page, credentials.username);
      await page.goto('/settings/appearance');
      await page.getByRole('radio', { name: /^Table\b/ }).click();
      await expect(page.getByRole('heading', { name: 'Table columns' })).toBeVisible();

      // --- the narrowest table still shows its own defaults --------------------
      // The pane is the scroller's box — the table's parent (role=table sits just
      // inside it, so Show more can follow it in the scroll). Shrink the window by
      // exactly the pane's surplus over the minimum: a table must render, and with
      // every default column — none behind "+N". (A hand-written 840 summed the
      // columns but not their gaps or the row's chrome, so the table opened with
      // Tags hidden up to ~911.)
      await page.goto('/links');
      await expect(page.getByRole('table', { name: 'Links' })).toBeVisible();
      const scroller = page.getByRole('table', { name: 'Links' }).locator('..');
      const wide = await scroller.boundingBox();
      if (!wide) throw new Error('the table has no box');
      await page.setViewportSize({
        width: 1440 - Math.floor(wide.width - TABLE_MIN_PANE_WIDTH),
        height: 900,
      });
      const narrowest = page.getByRole('table', { name: 'Links' });
      await expect
        .poll(async () => Math.round((await scroller.boundingBox())?.width ?? 0))
        .toBe(TABLE_MIN_PANE_WIDTH);
      await expect(narrowest.getByRole('columnheader')).toHaveText([
        'Title',
        'Site',
        'Tags',
        /Modified/,
        'Actions',
      ]);
      await page.setViewportSize({ width: 1440, height: 900 });

      await page.goto('/settings/appearance');
      // Add the Added column; hide Tags.
      await page.locator('#sync-column-createdAt').click();
      await page.locator('#sync-column-tags').click();

      await page.goto('/links');
      const grid = page.getByRole('table', { name: 'Links' });
      await expect(grid).toBeVisible();
      await expect(grid.getByRole('columnheader')).toHaveText([
        'Title',
        'Site',
        /Modified/,
        'Added',
        'Actions',
      ]);
      const row = grid.getByRole('row').filter({ hasText: displayUrl(url) });
      await expect(row).toHaveAttribute('aria-rowindex', '2');

      // The header describes the order IN FORCE, not the setting: a hand-typed
      // `?order=asc` overrides the stored newest-first, and the arrow must say so.
      await page.goto('/links?order=asc');
      await expect(
        page.getByRole('table', { name: 'Links' }).getByRole('columnheader', { name: /Modified/ }),
      ).toHaveAttribute('aria-sort', 'ascending');
      await page.goto('/links');

      // The Modified header sorts (by date modified, newest first by default);
      // pressing it again flips the order.
      const modified = grid.getByRole('columnheader', { name: /Modified/ });
      await expect(modified).toHaveAttribute('aria-sort', 'descending');
      await modified.getByRole('button').click();
      await expect(modified).toHaveAttribute('aria-sort', 'ascending');
      // The Added header switches the field.
      const added = grid.getByRole('columnheader', { name: 'Added' });
      await added.getByRole('button').click();
      await expect(added).toHaveAttribute('aria-sort', 'ascending');
      await expect(modified).not.toHaveAttribute('aria-sort');

      // --- bulk edit: a header over the checkbox column --------------------------
      // Every row gains a checkbox cell first; the header row must gain its header
      // too, or a screen reader reads each cell under the header one to its left.
      await page.getByRole('button', { name: 'Select links', exact: true }).click();
      await expect(grid.getByRole('columnheader')).toHaveText([
        'Select',
        'Title',
        'Site',
        /Modified/,
        'Added',
        'Actions',
      ]);
      await expect(row.getByRole('cell')).toHaveCount(6);
      await page.getByRole('button', { name: 'Stop selecting', exact: true }).click();

      // --- "+N": which chosen columns didn't fit ---------------------------------
      // Add URL (the lowest priority of the four) and narrow the pane to the
      // table's minimum, where Site, Modified and Added fit and URL does not. The
      // chooser behind "+1" keeps URL checked — the choice stands — and says it
      // doesn't fit, so "+1" names which one.
      await page.goto('/settings/appearance');
      await page.locator('#sync-column-url').click();
      await page.goto('/links');
      await expect(grid).toBeVisible();
      await page.setViewportSize({
        width: 1440 - Math.floor(wide.width - TABLE_MIN_PANE_WIDTH),
        height: 900,
      });
      const more = grid.getByRole('button', { name: /^1 column hidden/ });
      await more.click();
      const columnsPopover = page.getByRole('dialog', { name: 'Columns' });
      await expect(
        columnsPopover.getByRole('checkbox', { name: 'Full URL Doesn’t fit' }),
      ).toBeChecked();
      await expect(
        columnsPopover.getByRole('checkbox', { name: 'Site', exact: true }),
      ).toBeChecked();
      // Hiding URL from here makes the rest fit, so "+1" goes — but the popover
      // and focus must stay where the user is, and closing it must land focus on
      // the button, now "Choose columns".
      await columnsPopover.getByRole('checkbox', { name: 'Full URL Doesn’t fit' }).click();
      await expect(grid.getByRole('button', { name: 'Choose columns' })).toBeVisible();
      await expect(columnsPopover).toBeVisible();
      await expect(
        columnsPopover.getByRole('checkbox', { name: 'Full URL', exact: true }),
      ).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(grid.getByRole('button', { name: 'Choose columns' })).toBeFocused();

      // A click outside the columns popover only closes it. It is non-modal (its
      // trigger is renamed while open and must stay readable), and Radix alone
      // lets that click land: here, on the row's link, opening it in a new tab.
      const tabs = countTabs(app.context);
      await grid.getByRole('button', { name: 'Choose columns' }).click();
      await expect(columnsPopover).toBeVisible();
      // A table row is a `role=row`, not the list's `[data-index]`.
      const rowLink = row.locator(`a[href="${url}"]`).first();
      await clickAt(page, rowLink);
      await expect(columnsPopover).toHaveCount(0);
      await expectClickOpensTab(page, app.context, rowLink);
      expect(tabs()).toBe(1);

      // --- narrow: the list, the choice kept, and View options says why ----------
      await page.setViewportSize({ width: 600, height: 900 });
      await expect(grid).toHaveCount(0);
      // View options opens from the ⋯ menu (at every width).
      await page.getByRole('button', { name: /^More options/ }).click();
      await page.getByRole('menuitem', { name: 'View options' }).click();
      const viewOptions = page.getByRole('dialog', { name: 'View options' });
      // By text: the column chooser's drag-and-drop live region is a status too.
      await expect(
        viewOptions.getByRole('status').filter({ hasText: /too narrow for the table/ }),
      ).toBeVisible();
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 1440, height: 900 });
      await expect(page.getByRole('table', { name: 'Links' })).toBeVisible();
      await expect(page.getByText(/too narrow for the table/)).toHaveCount(0);
    },
  );

  test(
    'View options opens from the ⋯ menu, keeps the list scrollable behind it, and a click outside only closes it',
    { tag: ['@LAYOUT-VIEW-OPTIONS-001', '@full', '@online', '@destructive', '@scale'] },
    async ({ isolatedApp: app }, testInfo) => {
      const { page, context } = app;
      await page.setViewportSize({ width: 1440, height: 900 });
      // Enough rows that the list scrolls behind the popover.
      const library = await writePagedLibrary(testInfo.outputPath('view-options.zip'), {
        count: 40,
        label: 'viewopts',
      });
      const [first, second] = library.urls;
      await importArchive(page, library.archivePath);
      await page.goto('/links');
      await expect(linkRow(page, first)).toBeVisible();
      const tabs = countTabs(context);

      // --- the ⋯ menu: no button of its own, a row beside Settings ---------------
      await expect(
        page.getByRole('banner').getByRole('button', { name: 'View options' }),
      ).toHaveCount(0);
      const more = page.getByRole('button', { name: /^More options/ });
      await more.click();
      const items = await page.getByRole('menuitem').allInnerTexts();
      const names = items.map((text) => text.trim());
      expect(names.indexOf('Settings') - names.indexOf('View options')).toBe(1);
      await page.getByRole('menuitem', { name: 'View options' }).click();
      const viewOptions = page.getByRole('dialog', { name: 'View options' });
      await expect(viewOptions).toBeVisible();
      const layout = viewOptions.getByRole('radiogroup', { name: 'Layout' });
      await expect(layout.getByRole('radio', { name: /^List/ })).toBeChecked();
      await expect(viewOptions.getByText('On all your devices.')).toBeVisible();

      // --- the list behind it still scrolls --------------------------------------
      // Non-modal on purpose: it is read beside the rows it changes. A wheel over
      // the list moves the list and leaves the popover up.
      const scroller = await scrollerOf(linkRow(page, first));
      const row = await linkRow(page, first).boundingBox();
      if (!row) throw new Error('the first row has no box');
      await page.mouse.move(row.x + 24, row.y + row.height / 2);
      await page.mouse.wheel(0, 600);
      await expect.poll(() => scrollTop(scroller)).toBeGreaterThan(0);
      await expect(viewOptions).toBeVisible();
      await scrollToTop(scroller);
      await expect(linkRow(page, first)).toBeVisible();

      // --- a click outside only closes it ----------------------------------------
      // On a row's link, Radix's non-modal popover closed AND let the click open
      // the link, taking the user off the page they were arranging.
      await clickAt(page, rowAnchor(page, first));
      await expect(viewOptions).toHaveCount(0);
      expect(tabs()).toBe(0);
      await expectClickOpensTab(page, context, rowAnchor(page, first));
      expect(tabs()).toBe(1);

      // --- the layout is a segmented control: one press, and the page follows ----
      await more.click();
      await page.getByRole('menuitem', { name: 'View options' }).click();
      await expect(viewOptions).toBeVisible();
      const list = layout.getByRole('radio', { name: /^List/ });
      const card = layout.getByRole('radio', { name: /^Card/ });
      // Held, not `press`ed: Radix moves the focus on a timer and checks the
      // radio it lands on only while the arrow is still down, and `press` lets
      // go before that timer runs. A person's keystroke outlasts it.
      await list.focus();
      await arrow(page, 'ArrowRight');
      await expect(card).toBeChecked();
      await expect(viewOptions.getByText('Preview image', { exact: true })).toBeVisible();
      // Cards: the first two links side by side, where the list stacks them.
      await expect
        .poll(async () => {
          const [a, b] = await Promise.all([
            rowAnchor(page, first).boundingBox(),
            rowAnchor(page, second).boundingBox(),
          ]);
          return a && b ? Math.abs(a.y - b.y) : Number.NaN;
        })
        .toBeLessThan(1);
      // The ⋯ item's icon is the layout being rendered.
      await page.keyboard.press('Escape');
      await more.click();
      await expect(
        page.getByRole('menuitem', { name: 'View options' }).locator('svg.lucide-layout-grid'),
      ).toHaveCount(1);
      await page.getByRole('menuitem', { name: 'View options' }).click();
      await card.focus();
      await arrow(page, 'ArrowLeft');
      await expect(list).toBeChecked();

      // --- Table is Plus: the upgrade, and nothing written -----------------------
      await layout.getByRole('radio', { name: /^Table/ }).click();
      const paywall = page.getByRole('dialog', { name: 'Table layout' });
      await expect(paywall).toBeVisible();
      await paywall.getByRole('button', { name: 'Not now' }).click();
      await expect(paywall).toHaveCount(0);
      await page.keyboard.press('Escape');
      await more.click();
      await expect(
        page.getByRole('menuitem', { name: 'View options' }).locator('svg.lucide-list'),
      ).toHaveCount(1);
      await page.keyboard.press('Escape');

      // --- the other popovers over the list are modal: same rule ------------------
      for (const open of [
        () => page.getByRole('banner').getByRole('button', { name: 'Add link' }).click(),
        () => page.getByRole('button', { name: 'Advanced search' }).click(),
      ]) {
        await open();
        const popover = page.getByRole('dialog');
        await expect(popover).toBeVisible();
        await clickAt(page, rowAnchor(page, first));
        await expect(popover).toHaveCount(0);
      }
      expect(tabs()).toBe(1);

      // --- the address line's dots are a wide row's ------------------------------
      // A pinned row: address · 📌 on a wide pane; plain gaps on a narrow one,
      // where every pixel goes to the address.
      await chooseRowMenuItem(page, first, 'Pin to top');
      const pinned = linkRow(page, first);
      await expect(pinned.getByLabel('Pinned')).toBeVisible();
      await expect(pinned.getByText('·', { exact: true })).toBeVisible();
      await page.setViewportSize({ width: 500, height: 900 });
      await expect(pinned.getByLabel('Pinned')).toBeVisible();
      await expect(pinned.getByText('·', { exact: true })).toBeHidden();
    },
  );

  // The second column of medium cards comes at a 528 pane, and later under a raised
  // default font size, which the cards' text grows with (docs/link-layouts.md, _the
  // options_). The arithmetic has unit specs; what only a browser shows is the pane
  // handing it the right width, and the skeleton's CSS spelling of the same rule
  // agreeing. A disagreement is a grid that re-composes as the first read lands.
  test(
    'medium cards take their second column at a 528 pane, later at a larger font size, and the skeleton before them agrees',
    { tag: ['@LAYOUT-CARD-001', '@full', '@online', '@destructive', '@visual'] },
    async ({ isolatedApp: app }) => {
      const { page, context } = app;
      const url = unresolvableUrl(unique('card'));
      await addLink(page, url);

      // The DEVICE layout, which lives outside the held store: the synced choice would
      // read as the list until the hold lets go (SKELETON-WEB-001).
      await page.goto('/settings/appearance');
      const section = page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name: 'Link layout' }) });
      await section.getByRole('tab', { name: 'Device' }).click();
      const card = section.getByRole('radio', { name: 'Card' });
      await card.click();
      await expect(card).toHaveAttribute('data-state', 'checked');

      const cdp = await context.newCDPSession(page);
      const skeleton = page.getByRole('status').filter({ hasText: 'Loading links…' });
      const bones = skeleton.locator('> [aria-hidden="true"]');
      // The virtualizer's row is the grid element; above it, its sizer, then the
      // scroller. Not `scrollerOf`: one link overflows nothing.
      const row = linkRow(page, url);
      const scroller = row.locator('xpath=../..');

      for (const { fontSize, second } of [
        { fontSize: 16, second: 528 },
        { fontSize: 24, second: 792 },
      ]) {
        await test.step(`at a ${fontSize}px default font`, async () => {
          // The browser's own preference, not a style on the page: it is what moves rem
          // for the people who set it. Chrome only, as this case is.
          await cdp.send('Page.setFontSizes', { fontSizes: { standard: fontSize } });

          // --- the skeleton, held on screen --------------------------------------
          const hold = await holdItemsStore(context);
          try {
            await page.goto('/links');
            await expect(skeleton).toBeVisible();
            expect(
              await page.evaluate(() => getComputedStyle(document.documentElement).fontSize),
            ).toBe(`${fontSize}px`);
            await setPaneWidth(page, skeleton, second);
            await expect.poll(() => gridColumns(bones)).toBe(2);
            await setPaneWidth(page, skeleton, second - 1);
            await expect.poll(() => gridColumns(bones)).toBe(1);
          } finally {
            await hold.release();
          }

          // --- the grid that replaces it, at the same two widths -------------------
          await expect(row).toBeVisible();
          await expect(skeleton).toHaveCount(0);
          await expect.poll(() => gridColumns(row)).toBe(1);
          await setPaneWidth(page, scroller, second);
          await expect.poll(() => gridColumns(row)).toBe(2);
          await setPaneWidth(page, scroller, second - 1);
          await expect.poll(() => gridColumns(row)).toBe(1);
        });
      }
    },
  );
});

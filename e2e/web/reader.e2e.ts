import { type Locator, type Page } from '@playwright/test';

import { importArchive, waitForSync } from '../seed/steps';
import { expect, test } from './fixtures/app';
import { unique } from './fixtures/data';
import { writeKeptCopiesLibrary } from './fixtures/kept-copies-library';
import { writePagedLibrary } from './fixtures/library';
import { chooseRowMenuItem, linkRow } from './fixtures/links';
import { grantPlusAndLoad } from './fixtures/plan';
import { scrollerOf, scrollTop, scrollUntilRow } from './fixtures/scroll';

// The reader over kept copies that arrived from elsewhere (docs/reader.md). Which
// tabs a link gets, and which one it opens on, is reader-page.spec.tsx's; what only a
// browser shows is the whole path — a copy imported, pushed and read back as
// encrypted `files/` blobs, gunzipped and drawn, a screenshot decoded at its own
// shape, and the tabs laid out with their labels in them at this window's width. The
// last is the claim that went silently wrong on expo (`flex-1 sm:flex-none`,
// docs/theme.md): a trigger that lays out zero wide still exists, still has its
// name, and still passes every role query, so the boxes are measured here.

// A tab is a real target: wide enough to hold its label, on any window.
const MIN_TAB_WIDTH = 48;

function tab(page: Page, name: string): Locator {
  return page.getByRole('tab', { name, exact: true });
}

async function expectTabsLaidOut(page: Page): Promise<void> {
  for (const name of ['Read mode', 'Screenshot']) {
    const box = await tab(page, name).boundingBox();
    expect(box, `the ${name} tab has no box`).not.toBeNull();
    expect(box?.width ?? 0, `the ${name} tab’s width`).toBeGreaterThanOrEqual(MIN_TAB_WIDTH);
  }
}

function screenshot(page: Page, title: string): Locator {
  return page.getByRole('img', {
    name: `Screenshot of ${title}, as it looked when it was saved`,
  });
}

// Decoded, and drawn at the shape it was taken at — not a fixed box's.
async function expectScreenshotDrawn(image: Locator, ratio: number): Promise<void> {
  await expect(image).toBeVisible();
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
    .toBe(true);
  const box = await image.boundingBox();
  if (!box) throw new Error('the screenshot has no box');
  expect(Math.abs(box.width / box.height - ratio)).toBeLessThan(0.05);
}

// Whether URL's card is painted wholly inside the links pane — not just in the DOM,
// which the virtualizer's overscan reaches past both edges.
async function rowInView(page: Page, url: string): Promise<boolean> {
  const row = linkRow(page, url);
  if ((await row.count()) !== 1) return false;
  const scroller = await scrollerOf(row);
  const [box, rowBox] = await Promise.all([scroller.boundingBox(), row.boundingBox()]);
  if (!box || !rowBox) return false;
  return rowBox.y >= box.y - 1 && rowBox.y + rowBox.height <= box.y + box.height + 1;
}

// Open the reader from URL's own card. A card-layout `linkRow` is the virtual ROW,
// which holds every card of its row and so every ⋯ in it. The card is the innermost
// element holding both its anchor and one ⋯.
async function readFromCard(page: Page, url: string): Promise<void> {
  const options = page.getByRole('button', { name: 'Link options' });
  const cardOf = linkRow(page, url)
    .locator('div')
    .filter({ has: page.locator(`a[href="${url}"]`) })
    .filter({ has: options })
    .last();
  await cardOf.getByRole('button', { name: 'Link options' }).click();
  await page.getByRole('menuitem', { name: 'Read', exact: true }).click();
  await expect(page).toHaveURL(/\/read\?link=/);
}

// Back on the links page from the reader: the card it was opened from comes back in
// view and stays there, rather than the pane landing at its top.
async function expectReturnedTo(page: Page, url: string): Promise<void> {
  await expect(page).toHaveURL(/\/links/);
  await expect.poll(() => rowInView(page, url), { timeout: 15_000 }).toBe(true);
  // Held, not passed through: the write that undid the restore came a commit later.
  await page.waitForTimeout(500);
  expect(await rowInView(page, url)).toBe(true);
  expect(await scrollTop(await scrollerOf(linkRow(page, url)))).toBeGreaterThan(0);
}

test.describe('reader', () => {
  test(
    'kept copies from a backup read back in tabs, open full size, and delete on their own',
    { tag: ['@READER-WEB-001', '@full', '@online', '@destructive'] },
    async ({ isolatedApp: app }, testInfo) => {
      // Its own account on Plus: a screenshot-only link has tabs only on a plan that
      // can take the read-mode copy (docs/reader.md, _the tabs_).
      const { page, credentials } = app;
      await grantPlusAndLoad(page, credentials.username);
      const library = await writeKeptCopiesLibrary(
        testInfo.outputPath('kept-copies.zip'),
        unique('E2E reader'),
      );
      await importArchive(page, library.archivePath);
      await waitForSync(page);

      // Both copies: two tabs, opening on Read mode, the article drawn from its blob.
      await page.goto('/links');
      await chooseRowMenuItem(page, library.bothUrl, 'Read');
      await expect(page).toHaveURL(/\/read\?link=/);
      await expect(tab(page, 'Read mode')).toHaveAttribute('aria-selected', 'true');
      await expectTabsLaidOut(page);
      await expect(page.getByRole('heading', { name: library.heading })).toBeVisible();
      await expect(page.getByText(library.sentence)).toBeVisible();

      // The screenshot at its own shape, and full size in a dialog named for the link.
      await tab(page, 'Screenshot').click();
      await expect(tab(page, 'Screenshot')).toHaveAttribute('aria-selected', 'true');
      const image = screenshot(page, library.bothTitle);
      await expectScreenshotDrawn(image, library.shotRatio);
      await image.click();
      const dialog = page.getByRole('dialog', { name: library.bothTitle });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Show at actual size' })).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);

      // Deleting the screenshot leaves the read-mode copy, alone and without tabs.
      await page.getByRole('button', { name: 'Delete this screenshot' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: 'Delete' }).click();
      await expect(page.getByRole('tab')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: library.heading })).toBeVisible();
      await expect(screenshot(page, library.bothTitle)).toHaveCount(0);

      // A screenshot alone: the same two tabs, opening on the copy that exists, and the
      // Read mode tab holding the way to take one rather than nothing.
      await page.goto('/links');
      await expect(linkRow(page, library.shotOnlyUrl)).toHaveCount(1);
      await chooseRowMenuItem(page, library.shotOnlyUrl, 'Read');
      await expect(tab(page, 'Screenshot')).toHaveAttribute('aria-selected', 'true');
      await expectTabsLaidOut(page);
      await expectScreenshotDrawn(screenshot(page, library.shotOnlyTitle), library.shotRatio);
      await tab(page, 'Read mode').click();
      await expect(
        page.getByRole('button', { name: /^(Keep a read-mode copy|Turn on server read mode)$/ }),
      ).toBeVisible();
    },
  );

  test(
    'closing the reader, or going Back, puts the card layout back on the card it was opened from',
    { tag: ['@READER-RETURN-001', '@full', '@online', '@destructive', '@scale'] },
    async ({ isolatedApp: app }, testInfo) => {
      // Plus, so Read is on every link's menu, not only on one with a kept copy.
      const { page, credentials } = app;
      await grantPlusAndLoad(page, credentials.username);
      // Inside the first page of 50: a row that has to be paged for is restored a
      // commit after the grid's first-width reset, and never met the hold that
      // undid the restore (docs/client-queries.md, _returning from the reader_).
      const library = await writePagedLibrary(testInfo.outputPath('return.zip'), {
        count: 45,
        label: 'readerret',
      });
      const [first] = library.urls;
      const target = library.urls[36];
      await importArchive(page, library.archivePath);
      await waitForSync(page);

      await page.goto('/settings/appearance');
      const layout = page
        .locator('section')
        .filter({ has: page.getByRole('heading', { name: 'Link layout' }) });
      const card = layout.getByRole('radio', { name: /^Card\b/ });
      await card.click();
      await expect(card).toHaveAttribute('data-state', 'checked');

      await page.goto('/links');
      await expect(linkRow(page, first)).toBeVisible();
      // Below the fold at the top, or the return would pass by standing still.
      expect(await rowInView(page, target)).toBe(false);
      await scrollUntilRow(page, await scrollerOf(linkRow(page, first)), target);

      // ✕
      await readFromCard(page, target);
      await page.getByRole('link', { name: 'Close reader' }).click();
      await expectReturnedTo(page, target);

      // Back
      await readFromCard(page, target);
      await page.goBack();
      await expectReturnedTo(page, target);
    },
  );
});

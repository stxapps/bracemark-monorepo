import { expect, type Page } from '@playwright/test';

// The privacy-load-bearing opt-in, through the real Switch. On a client that did
// not receive the Plus grant this section renders "Upgrade to Plus" instead, so
// the missing switch fails here rather than as a title that never arrives.
// Shared by the extraction cases and by sync's SYNC-PREVIEW-ENGAGED-WEB-001,
// whose writer profile is the one that extracts.
export async function enableServerExtraction(page: Page): Promise<void> {
  await page.goto('/settings/link-previews');
  const toggle = page.getByRole('switch', { name: 'Server previews' });
  await expect(toggle).toHaveAttribute('data-state', 'unchecked');
  await toggle.click();
  await expect(toggle).toHaveAttribute('data-state', 'checked');
}

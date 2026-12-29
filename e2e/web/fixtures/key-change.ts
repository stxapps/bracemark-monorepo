import { expect, type Page } from '@playwright/test';

// Settings → Account → Change encryption key, as a person does it, keeping the password the
// form suggests (docs/cryptography.md, _rotating the DEK_). Returns that password. Resolves
// once the account has its new key, which is before the library has been copied to it.
export async function changeKey(page: Page, currentPassword: string): Promise<string> {
  await page.goto('/settings/account');
  await page.getByRole('button', { name: /^Change encryption key/ }).click();
  await page.locator('#ck-current').fill(currentPassword);
  const words = await page.locator('#ck-new-password').inputValue();
  expect(words).not.toBe('');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.locator('#ck-check').fill(words, { timeout: 60_000 });
  await page.getByRole('button', { name: 'Change encryption key', exact: true }).click();
  await expect(page.getByText(/^Your key has been changed\./)).toBeVisible({ timeout: 60_000 });
  return words;
}

// No file can be copied while this holds, so the change stays unfinished on this page.
export async function holdCopy(page: Page): Promise<void> {
  await page.route('**/v1/data-move/sign', (route) => route.abort('failed'));
}

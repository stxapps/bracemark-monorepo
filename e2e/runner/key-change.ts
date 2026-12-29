import { join } from 'node:path';

import { expect } from '@playwright/test';

import { profileDir } from '../paths';
import { d1, quote } from '../seed/d1';
import { findUserId } from '../seed/plan';
import { importArchive, waitForSync } from '../seed/steps';
import { type Credentials, signIn } from '../web/fixtures/account';
import { unique } from '../web/fixtures/data';
import {
  type KeptCopiesLibrary,
  writeKeptCopiesLibrary,
} from '../web/fixtures/kept-copies-library';
import { changeKey, holdCopy } from '../web/fixtures/key-change';
import { launchApp, type LaunchedApp } from '../web/fixtures/launch';
import { writePagedLibrary } from '../web/fixtures/library';
import { chooseRowMenuItem } from '../web/fixtures/links';
import { grantPlusAndLoad } from '../web/fixtures/plan';
import { type ApiControl, controlApi } from './api-pause';
import { requireLocalEnvironment } from './environment';
import { findNodes, parseHierarchy } from './hierarchy';
import { provisionAccount } from './lib';
import { type NativeRun } from './native-run';
import { type E2ECase } from './registry';

// A key change across web and native (docs/cryptography.md, _rotating the DEK_), one run
// each way. Both apps' specs run the copy with the native crypto shimmed onto Node, so
// only here does the C++ re-seal a library, and only here does one platform's new key open
// what the other one sealed.
//
// The library holds kept copies because `files/` takes a path of its own on native: from
// file to file, never through the JS heap (expo-react sync/data-move.ts, copyFile). The
// screenshot is read back in a browser that had no part in the change.

// Two batches of the copy (shared data-move-run.ts, BATCH_FILES: 500), the second big enough
// to still be going, on a slowed api, when the app is killed after the first.
const LINKS = 700;

async function loadLibrary(app: LaunchedApp, dir: string, links: number) {
  await grantPlusAndLoad(app.page, app.credentials.username);
  const kept = await writeKeptCopiesLibrary(join(dir, 'kept.zip'), unique('E2E key'));
  await importArchive(app.page, kept.archivePath);
  if (links > 0) {
    const paged = await writePagedLibrary(join(dir, 'paged.zip'), { count: links });
    await importArchive(app.page, paged.archivePath);
  }
  await waitForSync(app.page);
  return kept;
}

async function moveOpenedAt(username: string): Promise<number | null> {
  const userId = await findUserId(username);
  if (!userId) throw new Error(`no account for ${username}`);
  const rows = await d1(
    'ACCOUNTS_DB_1',
    `SELECT opened_at, unreadable FROM data_moves WHERE user_id = ${quote(userId)}`,
  );
  if (rows.length !== 1) throw new Error(`expected one key change, found ${rows.length}`);
  if (rows[0].opened_at === null) return null;
  // The browser below reads only some of the files. This is all of them.
  expect(rows[0].unreadable).toBe(0);
  return Number(rows[0].opened_at);
}

async function readBackOnWeb(
  run: NativeRun,
  testCase: E2ECase,
  before: Credentials,
  password: string,
  kept: KeptCopiesLibrary,
): Promise<void> {
  const profile = `${run.runId}-${testCase.id}`;
  const app = await launchApp(profileDir(`${profile}-verify`), {
    existing: { ...before, password },
  });
  try {
    const { page } = app;
    await grantPlusAndLoad(page, before.username);
    await chooseRowMenuItem(page, kept.bothUrl, 'Read');
    await expect(page.getByText(kept.sentence)).toBeVisible({ timeout: 60_000 });
    await page.getByRole('tab', { name: 'Screenshot', exact: true }).click();
    const image = page.getByRole('img', { name: `Screenshot of ${kept.bothTitle}`, exact: false });
    await expect
      .poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), {
        timeout: 60_000,
      })
      .toBe(true);
  } finally {
    await app.close();
  }
  // Signed out first: `existing` would throw without giving back the browser to close, and an
  // open one keeps this process alive.
  const old = await launchApp(profileDir(`${profile}-old`), { signedOut: true });
  try {
    await expect(signIn(old.page, before)).rejects.toThrow(/refused/);
  } finally {
    await old.close();
  }
}

// Changed on the device, whose app is killed in the middle of the copy. The next launch has
// to finish it with nobody pressing anything, which needs the old key back out of the
// Keychain or Keystore.
export async function runKeyChangeOnDevice(run: NativeRun, testCase: E2ECase): Promise<void> {
  requireLocalEnvironment('a slowed api');
  let kept: KeptCopiesLibrary | undefined;
  const account = await provisionAccount(`${run.runId}-${testCase.id}`, {
    prepare: async (app) => {
      kept = await loadLibrary(app, join(run.runDir, 'cases', testCase.id, 'fixture'), LINKS);
    },
  });
  if (!kept) throw new Error('the library was not loaded');

  let api: ApiControl | undefined;
  let password = '';
  try {
    await run.runCase(
      testCase,
      { USERNAME: account.username, PASSWORD: account.password },
      [account.password],
      [
        testCase.path,
        async (context) => {
          const [shown] = findNodes(
            parseHierarchy(await context.hierarchy()),
            (attributes) => attributes['resource-id'] === 'change-key-shown-password',
          );
          password = shown?.attributes?.text || shown?.attributes?.accessibilityText || '';
          if (!password) throw new Error('the new password is not on screen');
          // Slow from before the change, so the copy is still going when the app is killed.
          api = await controlApi();
          api.throttle();
          return null;
        },
        'mobile/contract/parts/change-key-killed.yaml',
        async () => {
          // Nobody is copying now. Finished already, this would be a pass that tests less.
          if ((await moveOpenedAt(account.username)) !== null) {
            throw new Error('the copy finished before the app was killed; make the library larger');
          }
          return null;
        },
        'mobile/contract/parts/change-key-resumed.yaml',
        async () => {
          api?.resume();
          return null;
        },
        'mobile/contract/parts/change-key-finished.yaml',
      ],
    );
  } finally {
    api?.resume();
  }
  expect(await moveOpenedAt(account.username)).not.toBeNull();
  await readBackOnWeb(run, testCase, account, password, kept);
  console.log('contract key change, on the device: OK');
}

// Changed in a browser that never copies a file. The device, signing in afterwards with an
// empty store, holds the only key that can finish it: the one web sealed under the new DEK.
export async function runKeyChangeOnWeb(run: NativeRun, testCase: E2ECase): Promise<void> {
  requireLocalEnvironment('direct D1 reads');
  let kept: KeptCopiesLibrary | undefined;
  let password = '';
  const account = await provisionAccount(`${run.runId}-${testCase.id}`, {
    prepare: async (app) => {
      kept = await loadLibrary(app, join(run.runDir, 'cases', testCase.id, 'fixture'), 0);
      await holdCopy(app.page);
      password = await changeKey(app.page, app.credentials.password);
    },
  });
  if (!kept) throw new Error('the library was not loaded');
  expect(await moveOpenedAt(account.username)).toBeNull();

  await run.runCase(
    testCase,
    { USERNAME: account.username, PASSWORD: password, LINK: kept.bothTitle },
    [password],
  );
  expect(await moveOpenedAt(account.username)).not.toBeNull();
  await readBackOnWeb(run, testCase, account, password, kept);
  console.log('contract key change, finished on the device: OK');
}

import { expect, type Page, test as base } from '@playwright/test';

import { profileDir } from '../../paths';
import { type E2EWidth } from '../../runner/width';
import { type Credentials } from './account';
import { takeCspViolations } from './csp';
import { launchApp, type LaunchedApp } from './launch';
import { WEB_VIEWPORTS } from './layout';
import { describeExceptions, recordPageErrors, takePageErrors } from './page-errors';

// THE fixture for every web e2e. Read the constraint before changing it.
//
// bracemark-web's session lives in IndexedDB (`bracemark-session`) and holds a
// NON-EXTRACTABLE CryptoKey — deliberately, so an XSS can use the key but never
// exfiltrate it (packages/web-react/src/data/session-store.ts). Playwright's
// `storageState` serialises to JSON. A non-extractable CryptoKey is
// structured-cloneable but not JSON-serialisable, so the standard "sign in once,
// replay storageState into every test" fixture CANNOT work here, in any Playwright
// version — and it fails by handing you a signed-out page, not by erroring.
//
// What does work is a real on-disk profile: `launchPersistentContext` keeps
// IndexedDB, and the key comes back still non-extractable. So the unit of reuse is
// a browser PROFILE, not a serialised state blob — which is why the context is
// worker-scoped and the account is created through the UI exactly once per worker.
//
// The consequence for spec authors: every test in a worker shares one account and
// one accumulating data set. Namespace anything you create with `unique()` (in
// ./data), never assert on a global count ("3 links exist"), and never sign out —
// take an isolated app via `launchApp` for that (see account.e2e.ts).
interface AppFixtures {
  page: Page;
  credentials: Credentials;
  // A fresh account and profile owned by one test. Destructive, sign-out,
  // ordering and multi-profile cases use this instead of reaching around the
  // fixture and accidentally mutating the worker-shared account.
  isolatedApp: LaunchedApp;
  cspGuard: void;
  pageErrorGuard: void;
}

interface AppWorkerFixtures {
  // The window this project drives (playwright.config.ts): `wide` for the
  // desktop run, `narrow` for the cases admitted at 390×844. Every profile the
  // fixtures open takes it from the first paint, so a surface is opened the way
  // a person at that width opens it rather than resized while it is up.
  layout: E2EWidth;
  app: LaunchedApp;
}

export const test = base.extend<AppFixtures, AppWorkerFixtures>({
  layout: ['wide', { scope: 'worker', option: true }],

  app: [
    // The empty pattern is REQUIRED, not a style choice: Playwright reads this
    // signature to work out which fixtures the function depends on, and rejects
    // anything that isn't a destructuring pattern ("First argument must use the
    // object destructuring pattern"). `_` fails at runtime. Hence the disable.
    async ({ layout }, use, workerInfo) => {
      const app = await launchApp(profileDir(`w${workerInfo.workerIndex}`), {
        viewport: WEB_VIEWPORTS[layout],
      });
      await use(app);
      await app.close();
    },
    { scope: 'worker' },
  ],

  credentials: async ({ app }, use) => {
    await use(app.credentials);
  },

  // Fails a test whose journey violated the deployed CSP, whether or not anything
  // it asserted on broke (./csp.ts). Automatic, and with no dependencies so that
  // it is torn down LAST: every context the test opened — the worker's, an
  // isolated app's, a second profile launched by hand — has reported by then.
  // Nothing is discarded beforehand: a violation the worker-shared context
  // raised between two tests is charged to the later one rather than lost.
  cspGuard: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use) => {
      await use();
      expect(takeCspViolations(), 'the journey violated the deployed CSP').toEqual([]);
    },
    { auto: true },
  ],

  // Fails a test whose journey raised an uncaught exception in one of our pages,
  // and records the console errors it wrote without failing on them
  // (./page-errors.ts). Torn down last for the reason `cspGuard` is.
  pageErrorGuard: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, testInfo) => {
      await use();
      const errors = takePageErrors();
      await recordPageErrors(errors, testInfo);
      expect(
        errors.exceptions.length,
        `the journey raised an uncaught exception:\n\n${describeExceptions(errors.exceptions)}`,
      ).toBe(0);
    },
    { auto: true },
  ],

  isolatedApp: async ({ layout }, use, testInfo) => {
    const safeId = testInfo.testId.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(-80);
    const app = await launchApp(profileDir(`isolated-w${testInfo.workerIndex}-${safeId}`), {
      viewport: WEB_VIEWPORTS[layout],
    });
    await use(app);
    await app.close();
  },

  // One page per test on the shared context, so a test that navigates away or
  // leaves a dialog open can't strand the next one.
  //
  // Note what is NOT here: any tracing calls. `use.trace` / `use.screenshot` in
  // playwright.config.ts apply to a persistent context too — the runner
  // instruments every context created through its API, not just the ones its own
  // `context` fixture builds. Starting tracing by hand here fails outright with
  // "Tracing has been already started".
  page: async ({ app }, use) => {
    const page = await app.context.newPage();
    await use(page);
    await page.close();
  },
});

export { expect };

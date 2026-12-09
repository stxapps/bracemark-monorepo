import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { type BrowserContext, type TestInfo } from '@playwright/test';

import { runArtifactDir } from '../../paths';
import { SITE_URL, WEB_URL } from './env';

// Every journey doubles as a check that the app threw nothing — the console
// twin of ./csp.ts (docs/e2e.md, _uncaught exceptions and console errors_). A
// case asserts on what a person sees; an exception the app swallowed into the
// console on the way there passes it, and so does a `console.error` the app
// wrote itself. Recording the browser's own reports turns the first into a
// failure of the journey that raised it, and the second into a line in the
// run's summary.
//
//   - EXCEPTIONS fail the test. An uncaught error or an unhandled promise
//     rejection in one of our documents (Playwright's `weberror`) is a bug
//     somewhere even when the screen came out right.
//   - CONSOLE ERRORS are reported, never failed. Chrome writes one for every
//     resource that did not load — a 401 a session case provokes, a 404 for
//     an account the server never saw, the api a case took away — so a gate
//     would be an allowlist of the suite's own fixtures. They are attached to
//     the test and appended to `page-errors.jsonl` in the run directory, which
//     the runner summarizes at the end, keeping the app's own
//     `console.error`s apart from the failed loads (runner/page-errors.ts).
//
// Watched per CONTEXT, from `launchApp`, so every page the test opens — a second
// tab, a reader, an isolated app — is covered without threading a handle
// through. Ours only, by the page's origin: Paddle's checkout is Paddle's.
// Not seen: a worker's own global scope (an exception in the service worker or
// the Argon2 worker), which raises no `weberror` on a page.
export interface PageException {
  pageURL: string;
  message: string;
  stack: string;
}

export interface ConsoleError {
  pageURL: string;
  text: string;
  // Where the message points, when it points anywhere: the resource that
  // failed to load, or the script that wrote it.
  sourceURL: string;
}

// ⚠ A SIGNED URL IS A CREDENTIAL (measure/network.ts): a failed load of a
// presigned R2 GET reports the whole URL, signature and all. Every URL kept
// here is origin + path; the query and fragment never reach a result file.
function withoutQuery(url: string): string {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split(/[?#]/)[0];
  }
}

export interface PageErrors {
  exceptions: PageException[];
  consoleErrors: ConsoleError[];
}

// One record per process, as for CSP violations: a Playwright worker runs its
// tests serially, and a context a spec launches by hand has to report into the
// same place. A report the worker-shared context raised between two tests is
// charged to the later one rather than lost.
const recorded: PageErrors = { exceptions: [], consoleErrors: [] };

// Frames kept per exception: enough to name the module, short enough to read
// in a failure message.
const STACK_LINES = 6;

export function watchPageErrors(context: BrowserContext, baseURL: string = WEB_URL): void {
  const origins = new Set([WEB_URL, SITE_URL, baseURL].map((url) => new URL(url).origin));
  const ours = (url: string | undefined): url is string => {
    if (!url) return false;
    try {
      return origins.has(new URL(url).origin);
    } catch {
      return false;
    }
  };

  context.on('weberror', (webError) => {
    const pageURL = webError.page()?.url();
    if (!ours(pageURL)) return;
    const error = webError.error();
    recorded.exceptions.push({
      pageURL: withoutQuery(pageURL),
      // The class as well: a Dexie error reaches Playwright as `DexieError` in
      // the message and the real one (`DatabaseClosedError`) only in the name.
      message:
        error.name && error.name !== 'Error' ? `${error.name}: ${error.message}` : error.message,
      stack: (error.stack ?? '').split('\n').slice(0, STACK_LINES).join('\n'),
    });
  });

  context.on('console', (message) => {
    if (message.type() !== 'error') return;
    const pageURL = message.page()?.url();
    if (!ours(pageURL)) return;
    recorded.consoleErrors.push({
      pageURL: withoutQuery(pageURL),
      text: message.text(),
      sourceURL: withoutQuery(message.location().url),
    });
  });
}

// Empties the record, so one test's reports are not charged to the next.
export function takePageErrors(): PageErrors {
  return {
    exceptions: recorded.exceptions.splice(0),
    consoleErrors: recorded.consoleErrors.splice(0),
  };
}

// The line a run's summary is built from (runner/page-errors.ts). Written only
// when the test reported something, so a clean run leaves no file.
export interface PageErrorsLine extends PageErrors {
  testId: string;
  title: string;
  project: string;
}

export const PAGE_ERRORS_FILE = 'page-errors.jsonl';

export async function recordPageErrors(errors: PageErrors, testInfo: TestInfo): Promise<void> {
  if (errors.exceptions.length === 0 && errors.consoleErrors.length === 0) return;
  await testInfo.attach('page-errors', {
    body: JSON.stringify(errors, null, 2),
    contentType: 'application/json',
  });
  const runId = process.env.E2E_RUN_ID;
  if (!runId) return;
  const file = join(process.env.E2E_RUN_DIR ?? runArtifactDir(runId), PAGE_ERRORS_FILE);
  await mkdir(dirname(file), { recursive: true });
  const line: PageErrorsLine = {
    testId: testInfo.testId,
    title: testInfo.titlePath.slice(1).join(' › '),
    project: testInfo.project.name,
    ...errors,
  };
  await appendFile(file, `${JSON.stringify(line)}\n`);
}

export function describeExceptions(exceptions: PageException[]): string {
  return exceptions
    .map((exception) => `${exception.message}\n  on ${exception.pageURL}\n${exception.stack}`)
    .join('\n\n');
}

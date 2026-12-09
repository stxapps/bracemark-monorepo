import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { PAGE_ERRORS_FILE, type PageErrorsLine } from '../web/fixtures/page-errors';
import { writeJson } from './lib';

// The end-of-run half of web/fixtures/page-errors.ts: every test's exceptions
// and console errors, grouped by message, printed and written beside the run's
// manifest as `page-errors.json` (docs/e2e.md, _uncaught exceptions and console
// errors_). The exceptions already failed their tests; the console errors are
// what this is for — nothing else would ever show them on a green run.

interface Group {
  message: string;
  count: number;
  tests: string[];
  // A few of the URLs it pointed at — the resource that failed, or the script
  // that wrote it — so a reader can tell a fixture's `.invalid` link from ours.
  sources: string[];
}

const EXAMPLES = 3;
const PRINTED = 15;

function group(entries: { message: string; test: string; source: string }[]): Group[] {
  const groups = new Map<string, Group>();
  for (const entry of entries) {
    const found = groups.get(entry.message) ?? {
      message: entry.message,
      count: 0,
      tests: [],
      sources: [],
    };
    found.count += 1;
    if (!found.tests.includes(entry.test)) found.tests.push(entry.test);
    if (entry.source && found.sources.length < EXAMPLES && !found.sources.includes(entry.source)) {
      found.sources.push(entry.source);
    }
    groups.set(entry.message, found);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

export async function summarizePageErrors(runDir: string): Promise<void> {
  const file = join(runDir, PAGE_ERRORS_FILE);
  if (!existsSync(file)) {
    console.log('page errors: none — no uncaught exception, no console error');
    return;
  }
  const lines = (await readFile(file, 'utf8'))
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as PageErrorsLine);

  const exceptions = group(
    lines.flatMap((line) =>
      line.exceptions.map((exception) => ({
        message: exception.message,
        test: `[${line.project}] ${line.title}`,
        source: exception.pageURL,
      })),
    ),
  );
  // Two kinds of console error, kept apart because only one is a lead. Chrome
  // writes "Failed to load resource: …" for every request that did not
  // succeed, naming the URL in the location rather than the text — so these
  // are grouped by status and origin, and most are a case doing its job (a 401
  // a session case provokes, an api it stopped). Everything else is a line the
  // app's own code chose to log, grouped by its text.
  const all = lines.flatMap((line) =>
    line.consoleErrors.map((error) => ({
      error,
      test: `[${line.project}] ${line.title}`,
    })),
  );
  const isResource = (text: string) => text.startsWith('Failed to load resource');
  const origin = (url: string) => {
    try {
      return new URL(url).origin;
    } catch {
      return url || 'unknown';
    }
  };
  const failedLoads = group(
    all
      .filter(({ error }) => isResource(error.text))
      .map(({ error, test }) => ({
        message: `${error.text.replace(/^Failed to load resource: /, '')} — ${origin(error.sourceURL)}`,
        test,
        source: error.sourceURL,
      })),
  );
  const consoleErrors = group(
    all
      .filter(({ error }) => !isResource(error.text))
      .map(({ error, test }) => ({
        message: error.text.length > 300 ? `${error.text.slice(0, 300)}…` : error.text,
        test,
        source: error.sourceURL,
      })),
  );
  await writeJson(join(runDir, 'page-errors.json'), { exceptions, consoleErrors, failedLoads });

  const print = (label: string, groups: Group[]) => {
    const total = groups.reduce((sum, entry) => sum + entry.count, 0);
    console.log(`${label}: ${total} in ${groups.length} distinct message(s)`);
    for (const entry of groups.slice(0, PRINTED)) {
      console.log(
        `  ${String(entry.count).padStart(4)}× (${entry.tests.length} test(s)) ${entry.message.split('\n')[0]}`,
      );
    }
    if (groups.length > PRINTED) console.log(`  … ${groups.length - PRINTED} more`);
  };
  console.log('');
  print('uncaught exceptions (each failed its test)', exceptions);
  print('console.error from the app (report only)', consoleErrors);
  print('failed resource loads (report only)', failedLoads);
  console.log(`page errors, grouped: ${join(runDir, 'page-errors.json')}`);
}

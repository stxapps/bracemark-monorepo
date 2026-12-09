import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import * as chromeLauncher from 'chrome-launcher';
import lighthouse, { type Config, type Flags } from 'lighthouse';
import desktopConfig from 'lighthouse/core/config/desktop-config.js';

import { E2E_ROOT, MEASURE_OUTPUT } from '../paths';
import { type StaticOrigin, staticOrigin } from '../pwa/fixtures/origin';
import { createRunId, writeJson } from '../runner/lib';
import { capture, inherit } from '../runner/process';
import { assertPortFree } from '../runner/stack';
import { CHROME_PATH } from '../web/fixtures/env';
import { printTable } from './native';

// Lighthouse over the marketing site (bracemark-site) — performance, Core Web
// Vitals, accessibility, best practices and SEO, per page, at mobile and
// desktop (docs/e2e.md, _auditing the marketing site_).
//
//   npm run measure:site                          # build the production export, audit it
//   npm run measure:site -- --all                 # every page in the sitemap
//   npm run measure:site -- --paths /,/pricing --form mobile
//   npm run measure:site -- --skip-build          # the export already in apps/bracemark-site/out
//   npm run measure:site -- --origin https://bracemark.com   # a deployed host instead
//
// NOT A TEST, and it fails nothing on a score: it writes a report per page and
// prints a table and the audits that failed, grouped. Lab numbers from one run
// on a laptop move by several points from run to run; a change is argued from
// the report, not from a threshold. It exits non-zero only when Lighthouse
// itself could not audit a page.
//
// The local leg audits the PRODUCTION export (`nx build`, `.env.production`, so
// robots.txt allows indexing and the SEO category means something), served on
// :3001 the way `nx start` serves it — which is NOT the CDN: no security
// headers, no compression, no HTTP/2, so the transfer-size and header audits
// read worse here than on bracemark.com. `--origin` audits a deployed host
// instead. Staging's marketing site answers `Disallow: /` (docs/hosting.md), so
// its SEO category fails "page is blocked from indexing" by design.
//
// Each run gets a fresh Chrome profile from chrome-launcher — no extensions, no
// cache, no sign-in — and Lighthouse resets storage before every page.

const SITE_EXPORT = join(E2E_ROOT, '..', 'apps', 'bracemark-site', 'out');
const SITE_BUILD = ['nx', 'build', '@stxapps/bracemark-site', '--skip-nx-cache'];
// The marketing site's local port (docs/env-files.md, _the local port map_).
const LOCAL_ORIGIN = 'http://localhost:3001';

type FormFactor = 'mobile' | 'desktop';
const CATEGORIES = ['performance', 'accessibility', 'best-practices', 'seo'] as const;
// An audit scoring under this is listed as failing — Lighthouse's own "pass"
// line for a scored audit.
const PASSING = 0.9;

interface Options {
  origin?: string;
  paths?: string[];
  all: boolean;
  forms: FormFactor[];
  build: boolean;
}

function parseOptions(argv: string[]): Options {
  const options: Options = { all: false, forms: ['mobile', 'desktop'], build: true };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => {
      const next = argv[++i];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      return next;
    };
    if (arg === '--origin') options.origin = new URL(value()).origin;
    else if (arg === '--paths') {
      options.paths = value()
        .split(',')
        .map((path) => path.trim())
        .filter(Boolean);
      if (options.paths.some((path) => !path.startsWith('/'))) {
        throw new Error('--paths takes absolute paths, comma-separated: /,/pricing');
      }
    } else if (arg === '--all') options.all = true;
    else if (arg === '--form') {
      const forms = value().split(',');
      if (forms.some((form) => form !== 'mobile' && form !== 'desktop')) {
        throw new Error('--form takes mobile, desktop, or both comma-separated');
      }
      options.forms = forms as FormFactor[];
    } else if (arg === '--skip-build') options.build = false;
    else throw new Error(`unknown option ${arg}`);
  }
  if (options.origin && !options.build) {
    throw new Error('--skip-build is for the local export; --origin builds nothing anyway');
  }
  return options;
}

// The pages to audit, from the site's own sitemap — the hand-kept list a spec
// holds complete (bracemark-site app/sitemap.ts). Its URLs are production's in
// every tier, so only the path is kept. By default one page of each dynamic
// family stands for the rest: the docs and blog pages share a template, and
// auditing thirty of them takes half an hour to say the same thing.
function selectPaths(sitemap: string, options: Options): string[] {
  if (options.paths) return options.paths;
  const paths = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(
    (match) => new URL(match[1]).pathname,
  );
  if (paths.length === 0) throw new Error('the sitemap lists no pages');
  if (options.all) return paths;
  const families = new Set<string>();
  return paths.filter((path) => {
    const family = /^\/(docs|blog)\/[^/]+$/.exec(path)?.[1];
    if (!family) return true;
    if (families.has(family)) return false;
    families.add(family);
    return true;
  });
}

interface PageResult {
  path: string;
  form: FormFactor;
  report: string;
  scores: Partial<Record<(typeof CATEGORIES)[number], number | null>>;
  metrics: { lcpMs?: number; cls?: number; tbtMs?: number; fcpMs?: number; speedIndexMs?: number };
  failing: { category: string; id: string; title: string; score: number; display?: string }[];
  runtimeError?: string;
}

function slug(path: string): string {
  return path === '/' ? 'home' : path.replace(/^\/|\/$/g, '').replace(/[^a-zA-Z0-9-]+/g, '_');
}

async function auditPage(
  port: number,
  url: string,
  form: FormFactor,
  runDir: string,
  path: string,
): Promise<PageResult> {
  const flags: Flags = {
    port,
    output: 'html',
    logLevel: 'error',
    onlyCategories: [...CATEGORIES],
  };
  const config: Config | undefined = form === 'desktop' ? desktopConfig : undefined;
  const result = await lighthouse(url, flags, config);
  if (!result) throw new Error(`Lighthouse returned nothing for ${url}`);
  const { lhr } = result;
  const report = join(runDir, `${slug(path)}-${form}.report.html`);
  await writeFile(report, Array.isArray(result.report) ? result.report[0] : result.report);

  const numeric = (id: string) => lhr.audits[id]?.numericValue;
  const failing: PageResult['failing'] = [];
  for (const category of CATEGORIES) {
    for (const ref of lhr.categories[category]?.auditRefs ?? []) {
      const audit = lhr.audits[ref.id];
      if (!audit || audit.score === null) continue;
      if (!['binary', 'numeric', 'metricSavings'].includes(audit.scoreDisplayMode)) continue;
      if (audit.score >= PASSING) continue;
      failing.push({
        category,
        id: audit.id,
        title: audit.title,
        score: audit.score,
        display: audit.displayValue,
      });
    }
  }
  return {
    path,
    form,
    report,
    scores: Object.fromEntries(
      CATEGORIES.map((category) => [category, lhr.categories[category]?.score ?? null]),
    ),
    metrics: {
      lcpMs: numeric('largest-contentful-paint'),
      cls: numeric('cumulative-layout-shift'),
      tbtMs: numeric('total-blocking-time'),
      fcpMs: numeric('first-contentful-paint'),
      speedIndexMs: numeric('speed-index'),
    },
    failing,
    runtimeError: lhr.runtimeError?.message,
  };
}

const score = (value: number | null | undefined) =>
  value === null || value === undefined ? '—' : String(Math.round(value * 100));
const ms = (value: number | undefined) =>
  value === undefined ? '—' : `${(value / 1000).toFixed(1)}s`;

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const runId = createRunId('measure-site');
  const runDir = join(MEASURE_OUTPUT, runId);
  await mkdir(runDir, { recursive: true });

  let origin = options.origin;
  let server: StaticOrigin | undefined;
  let sitemap: string;
  if (origin) {
    const response = await fetch(`${origin}/sitemap.xml`);
    if (!response.ok) throw new Error(`${origin}/sitemap.xml answered ${response.status}`);
    sitemap = await response.text();
  } else {
    await assertPortFree(LOCAL_ORIGIN, 'the audited marketing-site export');
    if (options.build) await inherit('npx', SITE_BUILD, { cwd: join(E2E_ROOT, '..') });
    // Staged, as the PWA and render legs stage theirs: a rebuild during the
    // run cannot change what is being audited.
    const root = join(runDir, 'site-export');
    await cp(SITE_EXPORT, root, { recursive: true });
    sitemap = await readFile(join(root, 'sitemap.xml'), 'utf8');
    server = staticOrigin(root, LOCAL_ORIGIN);
    await server.start();
    origin = LOCAL_ORIGIN;
  }

  const paths = selectPaths(sitemap, options);
  const target = options.origin ? origin : `production export (${origin})`;
  console.log(
    `auditing ${paths.length} page(s) × ${options.forms.join(', ')} of ${target}, into ${runDir}`,
  );

  const chrome = await chromeLauncher.launch({
    chromePath: CHROME_PATH,
    chromeFlags: ['--headless=new', '--no-first-run', '--no-default-browser-check'],
  });
  const results: PageResult[] = [];
  try {
    for (const path of paths) {
      for (const form of options.forms) {
        const result = await auditPage(chrome.port, `${origin}${path}`, form, runDir, path);
        results.push(result);
        console.log(
          `  ${path} (${form}): perf ${score(result.scores.performance)}, ` +
            `a11y ${score(result.scores.accessibility)}` +
            (result.runtimeError ? ` — ERROR ${result.runtimeError}` : ''),
        );
      }
    }
  } finally {
    chrome.kill();
    await server?.stop();
  }

  printTable(
    ['page', 'form', 'perf', 'a11y', 'bp', 'seo', 'LCP', 'CLS', 'TBT'],
    results.map((result) => [
      result.path,
      result.form,
      score(result.scores.performance),
      score(result.scores.accessibility),
      score(result.scores['best-practices']),
      score(result.scores.seo),
      ms(result.metrics.lcpMs),
      result.metrics.cls === undefined ? '—' : result.metrics.cls.toFixed(3),
      result.metrics.tbtMs === undefined ? '—' : `${Math.round(result.metrics.tbtMs)}ms`,
    ]),
  );

  // Failing audits across every page, most widespread first: one fix in a
  // shared layout usually clears a row for every page at once.
  const grouped = new Map<string, { category: string; title: string; pages: string[] }>();
  for (const result of results) {
    for (const audit of result.failing) {
      const key = `${audit.category}/${audit.id}`;
      const entry = grouped.get(key) ?? { category: audit.category, title: audit.title, pages: [] };
      entry.pages.push(`${result.path} (${result.form})`);
      grouped.set(key, entry);
    }
  }
  const failing = [...grouped.entries()]
    .map(([key, entry]) => ({ key, ...entry }))
    .sort((a, b) => b.pages.length - a.pages.length);
  console.log(`\nfailing audits (score < ${PASSING * 100}), by how many page runs:`);
  if (failing.length === 0) console.log('  none');
  for (const entry of failing) {
    console.log(`  ${String(entry.pages.length).padStart(3)}  ${entry.key} — ${entry.title}`);
  }

  const [chromeVersion, commit, status] = await Promise.all([
    capture(CHROME_PATH, ['--version'], { allowFailure: true }),
    capture('git', ['rev-parse', 'HEAD'], { cwd: join(E2E_ROOT, '..') }),
    capture('git', ['status', '--porcelain'], { cwd: join(E2E_ROOT, '..') }),
  ]);
  const resultsPath = await writeJson(join(runDir, 'results.json'), {
    runId,
    measuredAt: new Date().toISOString(),
    target,
    chrome: chromeVersion.stdout.trim() || 'unknown',
    checkout: { commit: commit.stdout.trim(), dirty: status.stdout.trim().length > 0 },
    results,
    failing,
  });
  console.log(`\nreports: ${runDir}\nresults: ${resultsPath}`);

  const errors = results.filter((result) => result.runtimeError);
  if (errors.length > 0) {
    throw new Error(`Lighthouse could not audit ${errors.length} page run(s); see above`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}

import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';

// An axe-core pass over each web visual checkpoint, in each appearance — the
// runtime half of what `jsx-a11y` cannot see (docs/accessibility.md): contrast
// in the dark theme, a name a component computed, a role on the element a
// state actually rendered (docs/e2e.md, _accessibility at the checkpoints_).
//
// REPORT-ONLY, as the screenshots are: one JSON file per capture, summarized
// by runner/a11y.ts at the end of the run. Nothing here fails a test — a new
// rule tripping on a screen nobody touched would turn a review run red for a
// reason that is not the change under review.
//
// WCAG 2.0–2.2 A and AA only. axe's `best-practice` rules (a landmark around
// every region, one `h1`) are advice, not conformance, and were left out so the
// summary is a list of failures rather than of opinions.
const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22a', 'wcag22aa'];

// Elements kept per rule: enough to find the component, few enough to read.
const NODES = 5;

export interface A11yViolation {
  id: string;
  impact: string | null;
  help: string;
  helpUrl: string;
  nodeCount: number;
  nodes: { target: string; summary: string }[];
}

export interface A11yCapture {
  key: string;
  url: string;
  violations: A11yViolation[];
}

export function a11yDir(runDir: string): string {
  return join(runDir, 'a11y');
}

export async function auditCheckpoint(page: Page, key: string, runDir: string): Promise<void> {
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const capture: A11yCapture = {
    key,
    url: page.url(),
    violations: results.violations.map((violation) => ({
      id: violation.id,
      impact: violation.impact ?? null,
      help: violation.help,
      helpUrl: violation.helpUrl,
      nodeCount: violation.nodes.length,
      nodes: violation.nodes.slice(0, NODES).map((node) => ({
        target: node.target.map(String).join(' '),
        summary: node.failureSummary ?? '',
      })),
    })),
  };
  const dir = a11yDir(runDir);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${key}.json`), `${JSON.stringify(capture, null, 2)}\n`);
}

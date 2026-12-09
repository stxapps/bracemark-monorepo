import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { type A11yCapture, a11yDir } from '../visual/fixtures/a11y';
import { writeJson } from './lib';

// The end-of-run half of visual/fixtures/a11y.ts: every capture's axe
// violations, grouped by rule, printed and written as `a11y.json` in the run
// directory (docs/e2e.md, _accessibility at the checkpoints_). Report-only.

const IMPACT_ORDER = ['critical', 'serious', 'moderate', 'minor'];

interface RuleGroup {
  id: string;
  impact: string | null;
  help: string;
  helpUrl: string;
  // Captures (checkpoint · layout · appearance) the rule failed on, and the
  // elements it failed on in total.
  captures: string[];
  nodes: number;
  examples: { capture: string; target: string; summary: string }[];
}

const EXAMPLES = 3;

export async function summarizeA11y(runDir: string): Promise<void> {
  const dir = a11yDir(runDir);
  if (!existsSync(dir)) {
    console.log('accessibility: no axe results (no web checkpoint ran)');
    return;
  }
  const files = (await readdir(dir)).filter((name) => name.endsWith('.json')).sort();
  const captures = await Promise.all(
    files.map(async (name) => JSON.parse(await readFile(join(dir, name), 'utf8')) as A11yCapture),
  );

  const rules = new Map<string, RuleGroup>();
  for (const capture of captures) {
    for (const violation of capture.violations) {
      const rule = rules.get(violation.id) ?? {
        id: violation.id,
        impact: violation.impact,
        help: violation.help,
        helpUrl: violation.helpUrl,
        captures: [],
        nodes: 0,
        examples: [],
      };
      rule.captures.push(capture.key);
      rule.nodes += violation.nodeCount;
      for (const node of violation.nodes) {
        if (rule.examples.length >= EXAMPLES) break;
        rule.examples.push({ capture: capture.key, ...node });
      }
      rules.set(violation.id, rule);
    }
  }
  const sorted = [...rules.values()].sort(
    (a, b) =>
      IMPACT_ORDER.indexOf(a.impact ?? 'minor') - IMPACT_ORDER.indexOf(b.impact ?? 'minor') ||
      b.captures.length - a.captures.length,
  );
  const clean = captures.filter((capture) => capture.violations.length === 0).length;
  const path = await writeJson(join(runDir, 'a11y.json'), {
    captures: captures.length,
    clean,
    rules: sorted,
  });

  console.log(
    `\naccessibility (axe, WCAG A/AA, report only): ${captures.length} capture(s), ` +
      `${clean} clean, ${sorted.length} rule(s) failing`,
  );
  for (const rule of sorted) {
    console.log(
      `  ${(rule.impact ?? '—').padEnd(8)} ${rule.id} — ${rule.help} ` +
        `(${rule.nodes} element(s) on ${rule.captures.length} capture(s))`,
    );
  }
  console.log(`accessibility, grouped: ${path}`);
}

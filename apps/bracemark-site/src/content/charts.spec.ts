/**
 * @jest-environment node
 *
 * A chart is numbers typed twice — once in charts.ts for the lines, once in the
 * post's prose — and nothing else compares them: MDX is read by no checker, and
 * a wrong reading draws as well as a right one.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { type ChartName, CHARTS, type DocChart } from './charts';

/** Every `.mdx` under content/ — docs, posts and drafts alike — by path. */
const MDX = (readdirSync(__dirname, { recursive: true }) as string[])
  .filter((file) => file.endsWith('.mdx'))
  .map((file) => ({ file, source: readFileSync(join(__dirname, file), 'utf8') }));

function chartsIn(source: string): string[] {
  return [...source.matchAll(/<Chart\s+name="([^"]*)"/g)].map((match) => match[1]);
}

/** Readings as a post writes a list of them: "124, 196, 268, 340, and 411". */
function asProse(values: string[]): string {
  if (values.length <= 2) return values.join(' and ');
  return `${values.slice(0, -1).join(', ')}, and ${values[values.length - 1]}`;
}

const ENTRIES = Object.entries(CHARTS) as [ChartName, DocChart][];

describe('content/charts.ts', () => {
  it('names only charts that exist, and every chart is shown on some page', () => {
    const used = MDX.flatMap(({ source }) => chartsIn(source));
    expect(used.filter((name) => !(name in CHARTS))).toEqual([]);
    expect(ENTRIES.map(([name]) => name).filter((name) => !used.includes(name))).toEqual([]);
  });

  describe.each(ENTRIES)('%s', (name, chart) => {
    it('has one reading per x label in every series, all inside the plot', () => {
      expect(chart.series.length).toBeGreaterThanOrEqual(1);
      expect(chart.series.length).toBeLessThanOrEqual(2);
      expect(chart.series.filter((series) => series.tone === 'accent')).toHaveLength(1);
      expect(new Set(chart.x).size).toBe(chart.x.length);
      for (const series of chart.series) {
        expect(series.values).toHaveLength(chart.x.length);
        expect(Number.isInteger(series.digits) && series.digits >= 0).toBe(true);
        for (const value of series.values) {
          expect(value).toBeGreaterThanOrEqual(0);
          expect(value).toBeLessThan(chart.yMax);
        }
      }
    });

    it('has gridlines from 0 up, the top one inside the plot', () => {
      expect(chart.yTicks[0]).toBe(0);
      expect([...chart.yTicks].sort((a, b) => a - b)).toEqual(chart.yTicks);
      expect(chart.yTicks[chart.yTicks.length - 1]).toBeLessThanOrEqual(chart.yMax);
    });

    it('starts every series in its alt text where it starts on the chart', () => {
      for (const series of chart.series) {
        expect(chart.alt).toContain(series.values[0].toFixed(series.digits));
      }
    });

    // The rule in charts.ts: a chart draws only readings the page states. A post
    // that shows the chart has to list every one of them, in order, as written.
    it('draws the readings that each page showing it states in its prose', () => {
      const pages = MDX.filter(({ source }) => chartsIn(source).includes(name));
      for (const { file, source } of pages) {
        for (const series of chart.series) {
          const written = asProse(series.values.map((value) => value.toFixed(series.digits)));
          expect({ file, series: series.label, found: source.includes(written) }).toEqual({
            file,
            series: series.label,
            found: true,
          });
        }
      }
    });
  });
});

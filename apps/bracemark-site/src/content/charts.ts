// The charts a /docs page or /blog post may show: `<Chart name="…" />`
// (components/mdx-components.tsx, drawn by components/line-chart.tsx). One record
// per chart — the readings, the axis, the alt text and the caption — so a page
// chooses only WHERE a chart goes, and the numbers sit in a file ESLint and tsc
// read. MDX is read by neither.
//
// A CHART IS DRAWN, NOT PICTURED. The lines are SVG and every word on it is HTML
// type at the page's own size, so a 358px phone column reads the same 12px
// labels a desktop does — a raster or a viewBox-scaled SVG would shrink them
// with the column. Nothing here runs in the browser: each point's exact reading
// is a native `title` tooltip, and the alt text names every series end to end.
//
// ⚠ PLOT ONLY READINGS THAT WERE RECORDED. A series is the numbers a run
// printed, in order, never points filled in between two ends to show a shape.
// `charts.spec.ts` holds each series to the prose of every page that shows it,
// written as the page writes it ("124, 196, 268, 340, and 411") — so the post
// has to state every reading the chart draws, and the two can't drift apart.
//
// Two series at most, told apart by emphasis rather than by two hues: the one
// the chart is ABOUT wears `--color-signal`, the site's one colour, and the
// other is context in grey. Each line is named at its own end, so identity is
// never colour alone and there is no legend. The pair (#1c5a60 and the grey,
// oklch 0.708 = #a1a1a1) clears the colour-vision separation checks with room:
// ΔE 25.6 under protanopia, 28.4 for normal vision, against floors of 8 and 15.
// The grey is under 3:1 on white (2.58), which is allowed only because of those
// end labels — don't drop them.

export interface ChartSeries {
  /** Named at the line's end, under its last reading: "before the fix". */
  label: string;
  values: number[];
  /** Decimal places, as the page writes the readings — 1 for "61.0". */
  digits: number;
  /** `accent` is what the chart is about; `context` is the grey it's read against. */
  tone: 'accent' | 'context';
}

export interface DocChart {
  /** The unit after a number: "MiB". */
  unit: string;
  /** One label per reading, shared by every series. */
  x: string[];
  /** Spelled out before an x label where there is room: "Share" → "Share 3". */
  xPrefix: string;
  /** The top of the plot; above the largest reading, so no point sits on the edge. */
  yMax: number;
  /** Gridlines, from 0 up. The top one carries the unit. */
  yTicks: number[];
  series: ChartSeries[];
  /** The whole chart for a reader who can't see it: every series, end to end. */
  alt: string;
  /** What the chart can't say about itself — where the readings came from. */
  caption: string;
}

export const CHARTS = {
  // /blog/sharing-links-in-a-row, _what the sheet does now when it closes_. Both
  // runs are SHARE-IOS-004's on the simulator, Debug build, from the doc that
  // keeps them (docs/share-sheet.md, the runtime leak). The 30-share run's
  // readings weren't kept, only its ends and its steps, so it has no chart.
  'share-sheet-memory': {
    unit: 'MiB',
    x: ['1', '2', '3', '4', '5'],
    xPrefix: 'Share',
    yMax: 450,
    yTicks: [0, 100, 200, 300, 400],
    series: [
      {
        label: 'before the fix',
        values: [124, 196, 268, 340, 411],
        digits: 0,
        tone: 'context',
      },
      {
        label: 'after the fix',
        values: [22.7, 59.9, 60.5, 61.0, 61.0],
        digits: 1,
        tone: 'accent',
      },
    ],
    alt:
      'Line chart of memory as each of five share sheets opened in a row. Before the fix, it ' +
      'climbs from 124 to 411 MiB, about 70 MiB a share. After the fix, it goes from 22.7 to ' +
      '59.9 MiB, then stays level at about 61.',
    caption:
      'Memory as each of five share sheets opened in a row, before and after the fix. Measured ' +
      'on an iPhone simulator with a test build, which uses more memory than the store version.',
  },
} satisfies Record<string, DocChart>;

export type ChartName = keyof typeof CHARTS;

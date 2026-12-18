import { cn } from '@stxapps/web-ui/lib/utils';

import type { ChartSeries, DocChart } from '../content/charts';

// A line chart drawn at build time: `<Chart name="…" />` in a page, one record in
// content/charts.ts. The header there has the rules for what goes on one.
//
// TWO LAYERS, so the type stays the page's size. The lines are an SVG stretched
// to the plot (`preserveAspectRatio="none"`) with `non-scaling-stroke`, so they
// stay 2px however wide the column is. Everything else — the axis labels, the
// end labels and the dots — is HTML positioned in percent of the same box. A
// whole-chart SVG with a viewBox would shrink its 12px labels to 7px on a phone,
// and its round dots would stretch into ellipses with the plot. The dots are
// HTML for the second reason.
//
// No script. Each dot's `title` is its exact reading, shown by the browser on
// hover; the box is `role="img"` with the record's alt text, which names every
// series end to end, so a screen reader gets the chart and none of its pieces.

// Percent of the plot's width kept clear at each side, so the first and last
// dots, with their rings, sit inside it.
const X_INSET = 4;

// The context series' grey: oklch 0.708, the neutral web-ui's sheet already
// uses for `--ring`, named here by value because a focus ring is not what it
// means. charts.ts has why it is this light and what that obliges.
const CONTEXT_STROKE = 'stroke-[oklch(0.708_0_0)]';
const CONTEXT_FILL = 'bg-[oklch(0.708_0_0)]';

function xAt(index: number, count: number): number {
  return count === 1 ? 50 : X_INSET + (index * (100 - 2 * X_INSET)) / (count - 1);
}

/** Percent from the plot's top. */
function yAt(value: number, max: number): number {
  return 100 - (value / max) * 100;
}

function reading(series: ChartSeries, value: number, unit: string): string {
  return `${value.toFixed(series.digits)} ${unit}`;
}

export function LineChart({ chart }: { chart: DocChart }) {
  const count = chart.x.length;
  const top = chart.yTicks[chart.yTicks.length - 1];

  return (
    <figure className={cn('mdx-embed mt-8')}>
      <div
        role="img"
        aria-label={chart.alt}
        className={cn('relative h-64 text-xs leading-4 text-muted-foreground sm:h-72')}
      >
        {/* The plot. Its insets are the gutters: the y labels on the left, the
            end labels on the right, the x labels below. */}
        <div className={cn('absolute top-3 right-28 bottom-7 left-16')}>
          {chart.yTicks.map((tick) => (
            <div
              key={tick}
              className={cn('absolute inset-x-0 border-t border-border')}
              style={{ top: `${yAt(tick, chart.yMax)}%` }}
            >
              <span
                className={cn(
                  'absolute right-full mr-2 -translate-y-1/2 whitespace-nowrap tabular-nums',
                )}
              >
                {tick === top ? `${tick} ${chart.unit}` : tick}
              </span>
            </div>
          ))}

          <svg
            className={cn('absolute inset-0 size-full overflow-visible')}
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            {chart.series.map((series) => (
              <polyline
                key={series.label}
                points={series.values
                  .map((value, index) => `${xAt(index, count)},${yAt(value, chart.yMax)}`)
                  .join(' ')}
                fill="none"
                strokeWidth={2}
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
                className={cn(series.tone === 'accent' ? 'stroke-signal' : CONTEXT_STROKE)}
              />
            ))}
          </svg>

          {chart.series.flatMap((series) =>
            series.values.map((value, index) => (
              // The hover target is 24px, wider than the 10px dot it holds.
              <span
                key={`${series.label}-${index}`}
                title={`${chart.xPrefix} ${chart.x[index]}, ${series.label}: ${reading(series, value, chart.unit)}`}
                className={cn(
                  'absolute flex size-6 -translate-x-1/2 -translate-y-1/2 items-center justify-center',
                )}
                style={{ left: `${xAt(index, count)}%`, top: `${yAt(value, chart.yMax)}%` }}
              >
                <span
                  className={cn(
                    'size-2.5 rounded-full ring-2 ring-background',
                    series.tone === 'accent' ? 'bg-signal' : CONTEXT_FILL,
                  )}
                />
              </span>
            )),
          )}

          {chart.series.map((series) => {
            const last = series.values[series.values.length - 1];
            return (
              <div
                key={series.label}
                className={cn('absolute left-full ml-3 -translate-y-1/2 whitespace-nowrap')}
                style={{ top: `${yAt(last, chart.yMax)}%` }}
              >
                <span className={cn('block text-sm font-semibold text-foreground tabular-nums')}>
                  {reading(series, last, chart.unit)}
                </span>
                <span className={cn('block')}>{series.label}</span>
              </div>
            );
          })}

          {chart.x.map((label, index) => (
            <span
              key={label}
              className={cn('absolute top-full mt-2 -translate-x-1/2 whitespace-nowrap')}
              style={{ left: `${xAt(index, count)}%` }}
            >
              {/* "Share 3" where five fit side by side; "3" on a phone. */}
              <span className={cn('hidden sm:inline')}>{chart.xPrefix} </span>
              {label}
            </span>
          ))}
        </div>
      </div>
      <figcaption className={cn('mt-4 text-sm leading-6 text-muted-foreground')}>
        {chart.caption}
      </figcaption>
    </figure>
  );
}

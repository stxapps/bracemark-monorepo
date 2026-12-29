import { Check } from 'lucide-react';

import type { SyncIndicator } from '@stxapps/react';
import { cn } from '@stxapps/web-ui/lib/utils';

// The ring around the ⋯ button while a sync moves something, and the check when it ends.
// WHEN it shows is `useSyncIndicator`'s (@stxapps/react). bracemark-expo draws the same
// one in features/links/sync-ring.tsx.
//
// Hidden from assistive tech, and it doesn't rename the button: it comes and goes with
// ordinary work, and a name that changed each time would be read out each time. The menu
// under it says "Syncing…", and Settings → Data has the count as a real progressbar.
const RADIUS = 17;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
// The arc before a size is known, and the least it shrinks to: at 0 there is no ring.
const ASKING_ARC = 0.25;
const MIN_ARC = 0.04;

export function SyncRing({ indicator }: { indicator: SyncIndicator }) {
  if (indicator.kind === 'hidden') return null;
  const done = indicator.kind === 'done';
  const fraction = done ? 1 : indicator.fraction;
  const arc = fraction === null ? ASKING_ARC : Math.max(MIN_ARC, fraction);

  return (
    <span aria-hidden="true" data-sync-ring={indicator.kind} className="pointer-events-none">
      <svg
        viewBox="0 0 36 36"
        fill="none"
        strokeWidth={2}
        className={cn(
          'absolute inset-0 size-full -rotate-90',
          fraction === null && 'animate-spin motion-reduce:animate-none',
        )}
      >
        <circle cx={18} cy={18} r={RADIUS} className="stroke-border" />
        <circle
          cx={18}
          cy={18}
          r={RADIUS}
          strokeLinecap="round"
          strokeDasharray={CIRCUMFERENCE}
          strokeDashoffset={CIRCUMFERENCE * (1 - arc)}
          className="stroke-primary transition-[stroke-dashoffset] duration-200 ease-out motion-reduce:transition-none"
        />
      </svg>
      {done && (
        <span className="absolute -right-0.5 -bottom-0.5 flex size-3.5 items-center justify-center rounded-full bg-primary text-primary-foreground">
          <Check className="size-2.5" strokeWidth={3} />
        </span>
      )}
    </span>
  );
}

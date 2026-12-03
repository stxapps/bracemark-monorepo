'use client';

import * as React from 'react';
import { RadioGroup as RadioGroupPrimitive } from 'radix-ui';

import { cn } from '@stxapps/web-ui/lib/utils';

// A SEGMENTED CONTROL: one choice of a few, every choice on show, as one pill of
// segments. Not in the shadcn registry — written here, and twinned by
// bracemark-expo's `components/ui/segmented-control.tsx`, which holds the same
// numbers (docs/theme.md, _the two kits_).
//
// RADIO SEMANTICS, TABS LOOK. Underneath it is Radix's RadioGroup, because it IS
// a value choice: a screen reader hears "radio, 2 of 3, checked", arrow keys move
// and select, and Tab enters and leaves the group as one stop. A tablist would
// promise panels that switch, which a value doesn't have. On top it wears `Tabs`'
// exact classes (ui/tabs.tsx — the muted `rounded-4xl` track, the `rounded-xl`
// `bg-background` thumb, the `/60` inactive text), so it reads as the same
// control family as the Sync/Device switch the settings pages already use.
//
// Two departures from Tabs, both for a value choice laid out full width:
//   - `w-full`, with segments that `grow` from their content width rather than
//     splitting into equal thirds — a "Table" segment carrying a Plus badge needs
//     more room than "List", and thirds of a 288px row cut it short.
//   - the state is Radix's `data-[state=checked]`, not `data-active`.
//
// `shrink-0`, because its height is fixed and its parent may be a scrolling flex
// column: View options' popover is one (`PopoverContent`, `flex-col` capped at the
// available height with `overflow-y-auto`), and once its rows outgrew a short
// window, flexbox took the overflow out of the one child with no min-content
// floor — this — and pressed the 36px bar to 28. The rows grow it a scrollbar
// instead.
function SegmentedControl({
  className,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return (
    <RadioGroupPrimitive.Root
      data-slot="segmented-control"
      orientation="horizontal"
      className={cn(
        'flex h-9 w-full shrink-0 items-center rounded-4xl bg-muted p-[3px]',
        className,
      )}
      {...props}
    />
  );
}

function SegmentedControlItem({
  className,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Item>) {
  return (
    <RadioGroupPrimitive.Item
      data-slot="segmented-control-item"
      className={cn(
        "relative inline-flex h-full grow items-center justify-center gap-1.5 rounded-xl border border-transparent px-2.5 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all outline-none hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-50 dark:text-muted-foreground dark:hover:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
        'data-[state=checked]:bg-background data-[state=checked]:text-foreground dark:data-[state=checked]:border-input dark:data-[state=checked]:bg-input/30 dark:data-[state=checked]:text-foreground',
        className,
      )}
      {...props}
    />
  );
}

export { SegmentedControl, SegmentedControlItem };

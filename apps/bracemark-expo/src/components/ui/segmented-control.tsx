import * as React from 'react';
import * as RadioGroupPrimitive from '@rn-primitives/radio-group';

import { cn } from '../../lib/utils';
import { TextClassContext } from './text';

// A SEGMENTED CONTROL — the twin of web-ui's `ui/segmented-control.tsx`, which
// carries the reasoning: radio semantics (rn-primitives' radio group gives the
// `radiogroup` / `radio` roles and the checked state), `Tabs`' look (this
// folder's `tabs.tsx`: the muted `rounded-4xl` track, the `rounded-xl` thumb,
// the `/60` inactive text), full width with segments that `grow` from their
// content. Not a registry copy.
//
// Native differences, each `tabs.tsx`'s own:
//   - `min-h-9`, not `h-9`: a pinned 36 leaves exactly a `text-sm` line inside
//     at 1×, and the first step of font scaling clipped it (docs/accessibility.md,
//     _font scaling_). At 1× it is the same 36.
//   - The label colour goes through `TextClassContext`, since RN text does not
//     inherit a parent's colour; `Icon` reads the same context, so a glyph in a
//     segment takes the label's colour. The SELECTED label is full `foreground`
//     in both themes — web's `data-[state=checked]:text-foreground`.
//   - The checked value is held in a context of this file's own: rn-primitives'
//     radio group exports no hook for its root's value.

const SegmentedValueContext = React.createContext<string | undefined>(undefined);

function SegmentedControl({
  className,
  value,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Root>) {
  return (
    <SegmentedValueContext.Provider value={value}>
      <RadioGroupPrimitive.Root
        value={value}
        className={cn(
          'min-h-9 w-full flex-row items-stretch rounded-4xl bg-muted p-[3px]',
          className,
        )}
        {...props}
      />
    </SegmentedValueContext.Provider>
  );
}

function SegmentedControlItem({
  className,
  ...props
}: React.ComponentProps<typeof RadioGroupPrimitive.Item>) {
  const checked = React.useContext(SegmentedValueContext) === props.value;
  return (
    <TextClassContext.Provider
      value={cn(
        'text-sm font-medium',
        checked ? 'text-foreground' : 'text-foreground/60 dark:text-muted-foreground',
      )}
    >
      <RadioGroupPrimitive.Item
        className={cn(
          'grow flex-row items-center justify-center gap-1.5 rounded-xl border border-transparent px-2.5 py-1',
          checked && 'bg-background dark:border-foreground/10 dark:bg-input/30',
          props.disabled && 'opacity-50',
          className,
        )}
        {...props}
      />
    </TextClassContext.Provider>
  );
}

export { SegmentedControl, SegmentedControlItem };

import * as React from 'react';
import { Platform, type Role, Text as RNText } from 'react-native';
import { Slot } from '@rn-primitives/slot';
import { cva, type VariantProps } from 'class-variance-authority';

import { allowsFontScaling, MAX_FONT_SIZE_MULTIPLIER } from '../../lib/font-scale';
import { cn } from '../../lib/utils';

// react-native-reusables `text` (uniwind variant), copied from the registry —
// see docs/setup.md for why the copy is manual (the CLI needs tsconfig path
// aliases; this app uses relative imports). Local changes vs upstream:
//   • imports rewritten to relative (`@/registry/uniwind/*` isn't a real path).
//   • `font-sans` added to the base variant — RN has no CSS cascade, so this is
//     what makes Inter the app-wide default (the plan in docs/setup.md, _font_).
//   • `maxFontSizeMultiplier` defaulted — this component is one of the two
//     chokepoints where the app-wide font-scale cap lives (lib/font-scale.ts
//     carries the rationale). Set BEFORE the `{...props}` spread so a call site
//     can still opt out or choose its own ceiling.
//   • the ref type corrected from `RefAttributes<typeof RNText>` (upstream) to
//     `RefAttributes<ComponentRef<typeof RNText>>`. The upstream spelling asks
//     for a ref to the Text *component* rather than to a rendered instance,
//     which is not a thing React hands anyone; it went unnoticed while nothing
//     passed a ref, and it blocks the `asChild` + `<Text>` composition the
//     dialog primitives now use (their props carry a ref to the rendered text,
//     which the wrong one rejects). `ComponentRef` rather than the bare `RNText`
//     this said before React Native 0.88: from 0.88 `Text` is a function
//     component, so `RNText` in a type position names the function itself —
//     the same mistake as upstream's, reached from the other side.
//   • `leading-none` dropped from the `small` variant. Any leading tighter than
//     Inter's natural 1.21 ratio is uncentrable on iOS — RN compensates a line
//     box LARGER than the font and returns early otherwise — so the glyphs ride
//     high inside their own box (1.09pt at this step) and no `items-center`
//     above them can pull them back. Web splits the same deficit evenly, which
//     is why the class is right there and wrong here. Unsetting it is the native
//     spelling of what `leading-none` BUYS on web, a box tight to the glyphs:
//     Inter's own box already is one, and it self-centres (docs/theme.md,
//     _extending_, which carries the measurements and the rule).
//   • `allowFontScaling` asked rather than left to RN's `true` — scaling is
//     BROKEN in the iOS share-extension process (multiplier 0 → every font size
//     resolves to zero point → nothing paints, with a correct accessibility
//     tree). lib/font-scale.ts owns that story; this is where the answer lands.

const textVariants = cva(
  cn(
    'font-sans text-foreground text-base',
    Platform.select({
      web: 'select-text',
    }),
  ),
  {
    variants: {
      variant: {
        default: '',
        h1: cn(
          'text-center text-4xl font-extrabold tracking-tight',
          Platform.select({ web: 'scroll-m-20 text-balance' }),
        ),
        h2: cn(
          'border-border border-b pb-2 text-3xl font-semibold tracking-tight',
          Platform.select({ web: 'scroll-m-20 first:mt-0' }),
        ),
        h3: cn('text-2xl font-semibold tracking-tight', Platform.select({ web: 'scroll-m-20' })),
        h4: cn('text-xl font-semibold tracking-tight', Platform.select({ web: 'scroll-m-20' })),
        p: 'mt-3 leading-7 sm:mt-6',
        blockquote: 'mt-4 border-l-2 pl-3 italic sm:mt-6 sm:pl-6',
        code: cn(
          'bg-muted relative rounded px-[0.3rem] py-[0.2rem] font-mono text-sm font-semibold',
        ),
        lead: 'text-muted-foreground text-xl',
        large: 'text-lg font-semibold',
        small: 'text-sm font-medium',
        muted: 'text-muted-foreground text-sm',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
);

type TextVariantProps = VariantProps<typeof textVariants>;

type TextVariant = NonNullable<TextVariantProps['variant']>;

const ROLE: Partial<Record<TextVariant, Role>> = {
  h1: 'heading',
  h2: 'heading',
  h3: 'heading',
  h4: 'heading',
  blockquote: Platform.select({ web: 'blockquote' as Role }),
  code: Platform.select({ web: 'code' as Role }),
};

const ARIA_LEVEL: Partial<Record<TextVariant, string>> = {
  h1: '1',
  h2: '2',
  h3: '3',
  h4: '4',
};

const TextClassContext = React.createContext<string | undefined>(undefined);

function Text({
  className,
  asChild = false,
  variant = 'default',
  ...props
}: React.ComponentProps<typeof RNText> &
  React.RefAttributes<React.ComponentRef<typeof RNText>> &
  TextVariantProps & {
    asChild?: boolean;
  }) {
  const textClass = React.useContext(TextClassContext);
  const Component = asChild ? Slot : RNText;
  return (
    <Component
      className={cn(textVariants({ variant }), textClass, className)}
      role={variant ? ROLE[variant] : undefined}
      aria-level={variant ? ARIA_LEVEL[variant] : undefined}
      allowFontScaling={allowsFontScaling()}
      maxFontSizeMultiplier={MAX_FONT_SIZE_MULTIPLIER}
      {...props}
    />
  );
}

export { Text, TextClassContext };

// The display options for ONE layout (card or list) — the expo port of
// bracemark-web's `components/layout-options-controls.tsx` (the canonical doc:
// one component for Settings → Appearance and the links screen's View options
// sheet, source-agnostic, and `onChange` takes a PATCH the writers merge over
// the stored options). Same rows, same order, same words.
//
// RN divergences: a choice is a DropdownMenu radio group behind an outline
// button (web's Select), and a toggle is the platform Switch, which carries the
// 44pt target and the OS announcements itself (components/ui/switch.tsx). Every
// row is at least 44pt tall (`min-h-11`), so neighbouring targets never overlap
// (docs/accessibility.md).
//
// The type and the two densities are web's, to the number (its header has the
// table): a `text-sm` label in `muted-foreground`, a `text-sm` REGULAR value — the kit button's
// `font-medium` is a button's, and this is a value — in a trigger sized to it;
// bare 44pt rows in the sheet, and in Settings → Appearance a `grouped` panel of
// 48pt rows with hairlines between them. The trigger stays the kit's 36pt (web's
// is 32px): a touch box, not a type difference.

import type { ReactElement } from 'react';
import { View } from 'react-native';
import { ChevronDown, LayoutGrid, List, type LucideIcon } from 'lucide-react-native';

import {
  ADDRESS_MODE_COPY,
  CARD_IMAGE_COPY,
  CARD_IMAGE_OPTION_COPY,
  CARD_SIZE_COPY,
  CARD_SIZE_OPTION_COPY,
  DATE_MODE_COPY,
  LINK_FIELD_COPY,
  TAG_LINES_COPY,
  TITLE_LINES_COPY,
} from '@stxapps/react';
import {
  ADDRESS_MODES,
  type AddressMode,
  CARD_IMAGE_HEIGHTS,
  CARD_SIZES,
  type CardImageHeight,
  type CardSize,
  DATE_MODES,
  type DateMode,
  type LayoutOptions,
  type LayoutOptionsPatch,
  type LinkFields,
  type NATIVE_LINKS_LAYOUTS,
  type OptionLayout,
  TAG_LINE_COUNTS,
  type TagLines,
  TITLE_LINE_COUNTS,
  type TitleLines,
} from '@stxapps/shared';

import { EXPO_TAG_LINES_SUPPORTED } from '../lib/tag-lines';
import { cn } from '../lib/utils';
import { Button } from './ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from './ui/dropdown-menu';
import { Icon } from './ui/icon';
import { Switch } from './ui/switch';
import { Text } from './ui/text';

// Each layout's glyph — on Appearance's layout radios and on the ⋯ menu's View
// options item, which shows the layout the screen is RENDERING
// (more-options-menu.tsx). One map, so the item's icon is always the one on the
// radio it has selected. Web's LAYOUT_ICONS, less the web-only table. Never
// `SlidersHorizontal` for View options: that glyph is Advanced search
// (docs/link-layouts.md, _the two places to edit_).
export const LAYOUT_ICONS: Record<(typeof NATIVE_LINKS_LAYOUTS)[number], LucideIcon> = {
  list: List,
  card: LayoutGrid,
};

// The toggles after the selects, in display order — web's, verbatim, and web's
// header says why the list's image switch is not among them but leads the rows.
const TOGGLES: Record<OptionLayout, (keyof LinkFields)[]> = {
  card: ['listName', 'tags', 'note', 'keptCopy'],
  list: ['listName', 'tags', 'note', 'keptCopy'],
};

const TITLE_LINE_VALUES = TITLE_LINE_COUNTS.map(String);
const TAG_LINE_VALUES = TAG_LINE_COUNTS.map(String);
const CARD_IMAGE_VALUES: readonly (CardImageHeight | 'off')[] = ['off', ...CARD_IMAGE_HEIGHTS];

export function ChoiceRow<T extends string>({
  testID,
  label,
  value,
  values,
  copy,
  onChange,
  className,
}: {
  testID: string;
  label: string;
  value: T;
  values: readonly T[];
  copy: (value: T) => string;
  onChange: (value: T) => void;
  className?: string;
}) {
  return (
    <View className={cn('min-h-11 flex-row items-center justify-between gap-4', className)}>
      <Text className="min-w-0 flex-1 text-sm text-muted-foreground">{label}</Text>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {/* `shrink-0`: the label beside it gives way instead. Left to shrink (RN's
              Button does), the trigger clipped its own value to "Car" / "Sm" at the
              1.3 text-size cap — break-ui, the Pixel 8 AVD. */}
          <Button
            variant="outline"
            size="sm"
            className="shrink-0"
            testID={testID}
            aria-label={`${label}: ${copy(value)}`}
          >
            <Text className="font-normal">{copy(value)}</Text>
            <Icon as={ChevronDown} className="size-4 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-36">
          <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as T)}>
            {values.map((v) => (
              <DropdownMenuRadioItem key={v} value={v} testID={`${testID}-${v}`}>
                <Text>{copy(v)}</Text>
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

function ToggleRow({
  testID,
  label,
  checked,
  onChange,
  className,
}: {
  testID: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  className?: string;
}) {
  return (
    <View className={cn('min-h-11 flex-row items-center justify-between gap-4', className)}>
      <Text className="min-w-0 flex-1 text-sm text-muted-foreground">{label}</Text>
      <Switch testID={testID} accessibilityLabel={label} value={checked} onValueChange={onChange} />
    </View>
  );
}

export function LayoutOptionsControls({
  layout,
  options,
  onChange,
  testIDPrefix,
  grouped = false,
}: {
  layout: OptionLayout;
  options: LayoutOptions;
  onChange: (patch: LayoutOptionsPatch) => void;
  testIDPrefix: string;
  // Settings → Appearance's frame: a bordered panel, hairlines between rows.
  grouped?: boolean;
}) {
  const own = options[layout];
  const testID = (name: string) => `${testIDPrefix}-${layout}-${name}`;
  const patch = (p: NonNullable<LayoutOptionsPatch[OptionLayout]>) => onChange({ [layout]: p });
  const setField = <K extends keyof LinkFields>(key: K, value: LinkFields[K]) =>
    patch({ fields: { [key]: value } });

  // Hairlines are explicit — a top border on every row after the first — rather
  // than web's `divide-y`, which has no RN equivalent; so the rows are collected
  // first and framed after.
  const row = grouped ? 'min-h-12 px-3' : undefined;
  const rows: ReactElement[] = [];
  if (layout === 'card') {
    rows.push(
      <ChoiceRow<CardSize>
        key="size"
        className={row}
        testID={testID('size')}
        label={CARD_SIZE_COPY.label}
        value={options.card.size}
        values={CARD_SIZES}
        copy={(v) => CARD_SIZE_OPTION_COPY[v]}
        onChange={(size) => patch({ size })}
      />,
      <ChoiceRow<CardImageHeight | 'off'>
        key="image"
        className={row}
        testID={testID('image')}
        label={CARD_IMAGE_COPY.label}
        value={options.card.fields.image ? options.card.imageHeight : 'off'}
        values={CARD_IMAGE_VALUES}
        copy={(v) => CARD_IMAGE_OPTION_COPY[v]}
        // Off keeps the stored height, so turning the image back on brings it back.
        onChange={(v) =>
          patch(
            v === 'off'
              ? { fields: { image: false } }
              : { imageHeight: v, fields: { image: true } },
          )
        }
      />,
    );
  }
  if (layout === 'list') {
    rows.push(
      <ToggleRow
        key="image"
        className={row}
        testID={testID('image')}
        label={LINK_FIELD_COPY.image}
        checked={own.fields.image}
        onChange={(checked) => setField('image', checked)}
      />,
    );
  }
  rows.push(
    <ChoiceRow<string>
      key="title-lines"
      className={row}
      testID={testID('title-lines')}
      label={TITLE_LINES_COPY.label}
      value={String(own.titleLines)}
      values={TITLE_LINE_VALUES}
      copy={String}
      onChange={(v) => patch({ titleLines: Number(v) as TitleLines })}
    />,
    <ChoiceRow<AddressMode>
      key="address"
      className={row}
      testID={testID('address')}
      label={LINK_FIELD_COPY.address}
      value={own.fields.address}
      values={ADDRESS_MODES}
      copy={(v) => ADDRESS_MODE_COPY[v]}
      onChange={(v) => setField('address', v)}
    />,
    <ChoiceRow<DateMode>
      key="date"
      className={row}
      testID={testID('date')}
      label={LINK_FIELD_COPY.date}
      value={own.fields.date}
      values={DATE_MODES}
      copy={(v) => DATE_MODE_COPY[v]}
      onChange={(v) => setField('date', v)}
    />,
  );
  for (const key of TOGGLES[layout]) {
    rows.push(
      <ToggleRow
        key={key}
        className={row}
        testID={testID(key)}
        label={LINK_FIELD_COPY[key]}
        checked={own.fields[key] as boolean}
        onChange={(checked) => setField(key, checked)}
      />,
    );
    if (key === 'tags' && own.fields.tags && EXPO_TAG_LINES_SUPPORTED) {
      rows.push(
        <ChoiceRow<string>
          key="tag-lines"
          className={row}
          testID={testID('tag-lines')}
          label={TAG_LINES_COPY.label}
          value={String(own.tagLines)}
          values={TAG_LINE_VALUES}
          copy={String}
          onChange={(v) => patch({ tagLines: Number(v) as TagLines })}
        />,
      );
    }
  }

  if (!grouped) return <View>{rows}</View>;
  return (
    <View className="overflow-hidden rounded-lg border border-border">
      {rows.map((r, i) => (
        <View key={r.key} className={i > 0 ? 'border-t border-border' : undefined}>
          {r}
        </View>
      ))}
    </View>
  );
}

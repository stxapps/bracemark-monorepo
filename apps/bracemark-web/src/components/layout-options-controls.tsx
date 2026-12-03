'use client';

// The display options for ONE layout (card or list) — the controls under the
// layout radios in Settings → Appearance and in the links page's View options
// popover. One component, so the two surfaces can't drift on which options a
// layout has, their order, or their words (docs/link-layouts.md, _the options_).
//
// Source-agnostic like the settings radios: the caller binds `options` and
// `onChange` to the synced pack, the device pack, or the active one. `onChange`
// takes a PATCH (LayoutOptionsPatch) for just this layout — the writers merge it
// over the stored options, so an option a newer client wrote survives.
//
// Compact rows rather than the hinted option cards above them: a label on the
// left, a Select or a Switch on the right.
//
// TWO DENSITIES, ONE TYPE (docs/link-layouts.md, _the two places to edit_). The
// rows read the same everywhere — a `text-sm` label in `muted-foreground`, a
// `text-sm` regular value at full foreground in a trigger sized to it — and
// expo's twin is held to the same numbers. The label is muted because it names
// a slot and the value is the information: both at full ink, every row read
// twice as heavy and nothing said where to look. It is the sidebar's colour for
// a list at rest. What changes is the frame: in Settings → Appearance the rows
// are `grouped`, a bordered panel of 48px rows with hairlines between them, the
// shape (and the `p-3` inset) of the layout cards they sit under; in the View
// options popover they are bare 44px rows, the popover being the frame. Each row
// is at least 44px tall (`min-h-11`) because the Switch's invisible hit area
// reaches 13px above and below its 20px track (web-ui switch.tsx) — rows any
// closer and two switches' targets overlap, so a tap meant for one toggles its
// neighbour (docs/accessibility.md).

import { Fragment } from 'react';
import { LayoutGrid, List, type LucideIcon, Table2 } from 'lucide-react';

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
  type LinksLayout,
  type OptionLayout,
  TAG_LINE_COUNTS,
  type TagLines,
  TITLE_LINE_COUNTS,
  type TitleLines,
} from '@stxapps/shared';
import { Label } from '@stxapps/web-ui/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@stxapps/web-ui/components/ui/select';
import { Switch } from '@stxapps/web-ui/components/ui/switch';
import { cn } from '@stxapps/web-ui/lib/utils';

// Each layout's glyph — on Appearance's layout radios, and on the View options
// trigger and menu item, which show the layout the page is RENDERING
// (view-options-popover.tsx, useViewOptionsIcon). One map, so the icon that opens
// View options is always the one on the radio it has selected. Never
// `SlidersHorizontal` for View options: that glyph is Advanced search, the button
// beside it (docs/link-layouts.md, _the two places to edit_).
export const LAYOUT_ICONS: Record<LinksLayout, LucideIcon> = {
  list: List,
  card: LayoutGrid,
  table: Table2,
};

// THE ORDER IS THE LINK'S: the rows follow what a link shows, in the order it
// shows it — the preview image first (a card's banner on top, a list row's image
// at its leading edge), then the title, the address, the date, and the marks after
// them. So the list's image switch leads its rows, above the selects, the way the
// card's image select follows only its size; the two layouts read alike.
//
// The toggles after the selects, in display order. The image is not among them:
// the list's is a toggle that leads the rows, the card's part of the Off / Short /
// Medium / Tall choice under its size.
const TOGGLES: Record<OptionLayout, (keyof LinkFields)[]> = {
  card: ['listName', 'tags', 'note', 'keptCopy'],
  list: ['listName', 'tags', 'note', 'keptCopy'],
};

const TITLE_LINE_VALUES = TITLE_LINE_COUNTS.map(String);
const TAG_LINE_VALUES = TAG_LINE_COUNTS.map(String);
const CARD_IMAGE_VALUES: readonly (CardImageHeight | 'off')[] = ['off', ...CARD_IMAGE_HEIGHTS];

// Named interfaces, not inline literals, for the exported components' props: Next's
// TS plugin flags every callback in an inline literal in a 'use client' file as a
// would-be Server Action (docs/architecture.md, _client component props_).
interface ChoiceRowProps<T extends string> {
  id: string;
  label: string;
  value: T;
  values: readonly T[];
  copy: (value: T) => string;
  onChange: (value: T) => void;
  className?: string;
}

export function ChoiceRow<T extends string>({
  id,
  label,
  value,
  values,
  copy,
  onChange,
  className,
}: ChoiceRowProps<T>) {
  return (
    <div className={cn('flex min-h-11 items-center justify-between gap-4', className)}>
      <Label htmlFor={id} className="font-normal text-muted-foreground">
        {label}
      </Label>
      <Select value={value} onValueChange={(v) => onChange(v as T)}>
        {/* Sized to its value (the kit's `w-fit`), as expo's trigger is: a floor
            wide enough for "Date modified" left "2" in a box of dead space. The
            trailing edges line up, which is the edge the eye runs down. */}
        <SelectTrigger id={id} size="sm">
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="end">
          {values.map((v) => (
            <SelectItem key={v} value={v}>
              {copy(v)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

interface ToggleRowProps {
  id: string;
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  className?: string;
}

function ToggleRow({ id, label, checked, onChange, className }: ToggleRowProps) {
  return (
    <div className={cn('flex min-h-11 items-center justify-between gap-4', className)}>
      <Label htmlFor={id} className="font-normal text-muted-foreground">
        {label}
      </Label>
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
    </div>
  );
}

interface LayoutOptionsControlsProps {
  layout: OptionLayout;
  options: LayoutOptions;
  onChange: (patch: LayoutOptionsPatch) => void;
  // Keeps the ids unique when two sets can render at once.
  idPrefix: string;
  // Settings → Appearance's frame: a bordered panel, hairlines between rows.
  grouped?: boolean;
}

export function LayoutOptionsControls({
  layout,
  options,
  onChange,
  idPrefix,
  grouped = false,
}: LayoutOptionsControlsProps) {
  const own = options[layout];
  const id = (name: string) => `${idPrefix}-${layout}-${name}`;
  const patch = (p: NonNullable<LayoutOptionsPatch[OptionLayout]>) => onChange({ [layout]: p });
  const setField = <K extends keyof LinkFields>(key: K, value: LinkFields[K]) =>
    patch({ fields: { [key]: value } });
  const row = grouped ? 'min-h-12 px-3' : undefined;

  return (
    <div
      className={cn(
        'flex flex-col',
        grouped && 'divide-y divide-border rounded-lg border border-border',
      )}
    >
      {layout === 'card' && (
        <>
          <ChoiceRow<CardSize>
            className={row}
            id={id('size')}
            label={CARD_SIZE_COPY.label}
            value={options.card.size}
            values={CARD_SIZES}
            copy={(v) => CARD_SIZE_OPTION_COPY[v]}
            onChange={(size) => patch({ size })}
          />
          <ChoiceRow<CardImageHeight | 'off'>
            className={row}
            id={id('image')}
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
          />
        </>
      )}
      {layout === 'list' && (
        <ToggleRow
          className={row}
          id={id('image')}
          label={LINK_FIELD_COPY.image}
          checked={own.fields.image}
          onChange={(checked) => setField('image', checked)}
        />
      )}
      <ChoiceRow<string>
        className={row}
        id={id('title-lines')}
        label={TITLE_LINES_COPY.label}
        value={String(own.titleLines)}
        values={TITLE_LINE_VALUES}
        copy={String}
        onChange={(v) => patch({ titleLines: Number(v) as TitleLines })}
      />
      <ChoiceRow<AddressMode>
        className={row}
        id={id('address')}
        label={LINK_FIELD_COPY.address}
        value={own.fields.address}
        values={ADDRESS_MODES}
        copy={(v) => ADDRESS_MODE_COPY[v]}
        onChange={(v) => setField('address', v)}
      />
      <ChoiceRow<DateMode>
        className={row}
        id={id('date')}
        label={LINK_FIELD_COPY.date}
        value={own.fields.date}
        values={DATE_MODES}
        copy={(v) => DATE_MODE_COPY[v]}
        onChange={(v) => setField('date', v)}
      />
      {TOGGLES[layout].map((key) => (
        <Fragment key={key}>
          <ToggleRow
            className={row}
            id={id(key)}
            label={LINK_FIELD_COPY[key]}
            checked={own.fields[key] as boolean}
            onChange={(checked) => setField(key, checked)}
          />
          {/* Right under the toggle it depends on, and only while tags show. */}
          {key === 'tags' && own.fields.tags && (
            <ChoiceRow<string>
              className={row}
              id={id('tag-lines')}
              label={TAG_LINES_COPY.label}
              value={String(own.tagLines)}
              values={TAG_LINE_VALUES}
              copy={String}
              onChange={(v) => patch({ tagLines: Number(v) as TagLines })}
            />
          )}
        </Fragment>
      ))}
    </div>
  );
}

'use client';

// The links page's View options: the layout, its display options and the sort,
// edited in place with the page live behind the popover (docs/link-layouts.md).
// The same controls Settings → Appearance has (components/layout-options-controls
// — one component, so the two can't drift), bound to whichever source of the pack
// is ACTIVE on this device: the setters are the unprefixed ones
// (useSettingMutations' setLinksLayout / setLayoutOptions / setSort), which read
// `linksLayoutSource` at call time. So this never asks "Sync or Device?" — it
// edits what you are looking at, and says where that is saved, with the way to
// change it (the Appearance section, which owns the switch).
//
// A popover, not a dialog: it doesn't take the page away, so each change is seen
// landing on the rows it changes. Radix returns focus to the trigger on close
// (docs/accessibility.md, _focus return_). Its options are compact Select/Switch
// rows, each at least 44px tall for the switches' hit areas
// (layout-options-controls.tsx).

import { useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import Link from 'next/link';

import { LAYOUT_OPTION_COPY, SORT_ON_OPTION_COPY, SORT_ORDER_OPTION_COPY } from '@stxapps/react';
import {
  LINK_SORT_ONS,
  LINK_SORT_ORDERS,
  LINKS_LAYOUTS,
  type LinksLayout,
  type LinkSortOn,
  type LinkSortOrder,
} from '@stxapps/shared';
import { useEntitlements, useSettingMutations, useSettings } from '@stxapps/web-react';
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
  PopoverTitle,
} from '@stxapps/web-ui/components/ui/popover';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@stxapps/web-ui/components/ui/segmented-control';
import { Separator } from '@stxapps/web-ui/components/ui/separator';
import { useOutsideClickOnlyCloses } from '@stxapps/web-ui/hooks/use-outside-click-only-closes';

import { useLinksViewState } from '../_contexts/view-state-provider';
import { resolveLayout } from '../_layouts/resolve-layout';

import {
  ChoiceRow,
  LAYOUT_ICONS,
  LayoutOptionsControls,
} from '@/components/layout-options-controls';
import { TableColumnsChooser } from '@/components/table-columns-chooser';
import { usePaywall } from '@/contexts/paywall-provider';

// Opened from the ⋯ menu's item (more-options-menu.tsx) at every width — the
// same place bracemark-expo opens its sheet from. It had a topbar button of its
// own at `md` and up, and with the sidebar open that bar was crowded even at
// 1024px — the search box, Advanced search, Add, Select links, this and ⋯ — while
// the layout is a choice made once and rarely revisited, which a menu row serves
// as well. An icon alone also didn't say what it opened; the menu row is labelled.
// (Below `md` it was a fifth icon that squeezed the title to "My …" at 320px.)
// The glyph of the layout the page is RENDERING, for the ⋯ menu's item — beside
// its label, the current view at a glance. Rendered, not stored: a table the
// account isn't entitled to, a layout this build doesn't know, or a table in a
// pane too narrow for it all show the list, so they show the list's icon. Width 0
// is resolveLayout's "assume it fits"; main.tsx measures the pane and reports a
// table that doesn't as `tableTooNarrow`.
export function useViewOptionsIcon(): LucideIcon {
  const { linksLayout } = useSettings();
  const { entitlements } = useEntitlements();
  const { tableTooNarrow } = useLinksViewState();
  const rendered = tableTooNarrow
    ? 'list'
    : resolveLayout(linksLayout, entitlements.tableLayout, 0);
  return LAYOUT_ICONS[rendered];
}

// Controlled, and ANCHORED to `children` (the topbar's action group, ⋯ last in
// it): it has no trigger of its own, and the menu item that opens it is gone by
// the time it does, so the group is the box it places itself by — under the
// bar's trailing edge, where the menu was.
// A named interface, not an inline literal: docs/architecture.md, _client
// component props_ (Next's TS plugin reads `onOpenChange` in a literal as a
// would-be Server Action).
interface ViewOptionsPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}

export function ViewOptionsPopover({ open, onOpenChange, children }: ViewOptionsPopoverProps) {
  const { linksLayout, linksLayoutSource, layoutOptions, sortOn, sortOrder } = useSettings();
  const { setLinksLayout, setLayoutOptions, setSort } = useSettingMutations();
  const { entitlements } = useEntitlements();
  const paywall = usePaywall();
  const { tableTooNarrow } = useLinksViewState();
  const [error, setError] = useState<string | null>(null);
  // A layout this build doesn't know (a newer client's) shows no options — the
  // page is rendering its fallback, and no layout segment shows as selected.
  const optionLayout = linksLayout === 'card' || linksLayout === 'list' ? linksLayout : undefined;

  // Returns the write, for a caller that waits on it (the column chooser's hold).
  const outsideClick = useOutsideClickOnlyCloses(open, () => onOpenChange(false));

  const run = (op: Promise<unknown>) => {
    setError(null);
    void op.catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
    return op;
  };

  return (
    // NOT modal, so the list behind still scrolls while it is open — it is read
    // beside the rows it changes. A click outside still only closes it, as every
    // other popover here (they are `modal`) and expo's sheet do: Radix alone would
    // let that click land and open the link under it, so useOutsideClickOnlyCloses
    // swallows it and closes (web-ui hooks/use-outside-click-only-closes.ts).
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>{children}</PopoverAnchor>
      <PopoverContent
        align="end"
        // Never wider than the room beside the collision padding: at a 320px window
        // `w-80` alone ran 7px off the right edge (break-ui).
        //
        // A THIN scrollbar, shown only when the content overflows (a viewport under
        // ~735px for List, ~780 for Card). Where scrollbars are classic — Windows,
        // Linux, a Mac set to always show them — the popover's full-width bar stood
        // beside the links list's own at the window's edge and read as a second
        // page scrollbar; thin, it reads as the panel's. Overlay scrollbars (a Mac's
        // default) are untouched. Never always-on: that would take 15px of 320 for
        // nothing on every window tall enough not to need it.
        className="w-80 max-w-(--radix-popover-content-available-width) [scrollbar-width:thin] gap-3"
        aria-labelledby="view-options-title"
        {...outsideClick}
      >
        <PopoverTitle id="view-options-title">View options</PopoverTitle>
        {/* THE LAYOUT IS A SEGMENTED CONTROL, not one more row. As a Select it read
            as a peer of the options under it, and nothing said those options were
            the chosen layout's. Every choice on show, one press to switch, and the
            rows below it read as its own. Its glyphs are LAYOUT_ICONS — the ⋯ item's
            and Appearance's. The hint rides as a tooltip; Appearance shows it in
            full. Settings → Appearance keeps its hinted cards: a page has the room. */}
        <SegmentedControl
          aria-label="Layout"
          value={linksLayout}
          // The table is Plus: a free account gets the upgrade, not the write.
          onValueChange={(v) => {
            const layout = v as LinksLayout;
            if (layout === 'table' && !entitlements.tableLayout) paywall.show('tableLayout');
            else run(setLinksLayout(layout));
          }}
        >
          {LINKS_LAYOUTS.map((layout) => {
            const Glyph = LAYOUT_ICONS[layout];
            return (
              <SegmentedControlItem
                key={layout}
                value={layout}
                title={LAYOUT_OPTION_COPY[layout].hint}
              >
                <Glyph />
                {LAYOUT_OPTION_COPY[layout].label}
                {layout === 'table' && !entitlements.tableLayout && (
                  // `bg-foreground/6`, the chip pill's alpha (docs/editors.md, _bulk
                  // edit_): it reads on the muted track and on the white thumb alike.
                  <span className="rounded-full bg-foreground/6 px-1.5 text-xs font-medium text-muted-foreground">
                    Plus
                  </span>
                )}
              </SegmentedControlItem>
            );
          })}
        </SegmentedControl>
        {/* The page is showing the list in the table's place (resolve-layout.ts):
            say why, or picking Table here looks like it did nothing. A live
            region, so a screen reader hears it right after the pick. */}
        <p role="status" className="text-sm text-muted-foreground empty:hidden">
          {tableTooNarrow
            ? 'This window is too narrow for the table, so the list shows instead. Make the window wider to see the table.'
            : ''}
        </p>
        {/* A heading here and nowhere else in the popover: the chooser's rows are
            bare column names with checkboxes, and nothing else says they are
            columns. The option rows name themselves ("Card size"), and the segment
            above already says whose they are. Appearance's words. */}
        {/* Spaced as a heading over its own content. The bar's `gap-3` plus `mt-2`
            puts 20px above it; below, `gap-1` plus the first row's own half-leading
            (a 44px row round a 20px line) comes to 17 from the heading to the
            "Title" text. Without the `mt-2` it was 12 above and 17 below, and the
            heading read as the bar's. */}
        {linksLayout === 'table' && (
          <div className="mt-2 flex flex-col gap-1">
            <h3 className="text-sm font-medium">Table columns</h3>
            <TableColumnsChooser
              idPrefix="view"
              columns={layoutOptions.table.columns}
              onChange={(columns) => run(setLayoutOptions({ table: { columns } }))}
            />
          </div>
        )}
        {optionLayout && (
          <LayoutOptionsControls
            idPrefix="view"
            layout={optionLayout}
            options={layoutOptions}
            onChange={(patch) => run(setLayoutOptions(patch))}
          />
        )}
        {/* The sort is the whole pack's, not the layout's — one sort for every
            layout (docs/link-layouts.md, _the settings model_) — so a hairline
            sets it apart from the rows above, which change with the layout. */}
        <Separator />
        <div className="flex flex-col">
          <ChoiceRow<LinkSortOn>
            id="view-sort-on"
            label="Sort by"
            value={sortOn as LinkSortOn}
            values={LINK_SORT_ONS}
            copy={(v) => SORT_ON_OPTION_COPY[v].label}
            onChange={(on) => run(setSort({ sortOn: on }))}
          />
          <ChoiceRow<LinkSortOrder>
            id="view-sort-order"
            label="Order"
            value={sortOrder as LinkSortOrder}
            values={LINK_SORT_ORDERS}
            copy={(v) => SORT_ORDER_OPTION_COPY[v].label}
            onChange={(order) => run(setSort({ sortOrder: order }))}
          />
        </div>
        {error && (
          <p role="alert" className="text-sm text-destructive">
            {error}
          </p>
        )}
        {/* ONE LINE: where the pack is saved, and the way to change that. "Saved on
            all your devices." (173px) and the link (125) were 302 of the 288 here,
            so the link always wrapped; the shorter status keeps "only", without
            which "this device" reads as "also here". The link keeps its verb, and
            no ↗: that glyph promises another tab or site, and this stays in the
            app. Expo's sheet says the same words. */}
        <p className="text-sm text-muted-foreground">
          {linksLayoutSource === 'local' ? 'Only on this device.' : 'On all your devices.'}{' '}
          {/* One unit, so a narrower window wraps before it rather than inside it. */}
          <Link
            href="/settings/appearance"
            className="whitespace-nowrap underline underline-offset-4"
          >
            Change in Settings
          </Link>
        </p>
      </PopoverContent>
    </Popover>
  );
}

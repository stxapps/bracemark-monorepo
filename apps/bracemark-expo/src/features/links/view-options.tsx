// The links screen's View options — the expo port of bracemark-web's
// `links/_components/view-options-popover.tsx` (the canonical doc: the layout, its
// display options and the sort, edited in place on whichever source of the pack is
// ACTIVE, with a line saying where that is saved and the way to Settings →
// Appearance, which owns the switch). docs/link-layouts.md.
//
// RN divergences:
//   - An in-app SHEET (components/ui/sheet.tsx — a bottom sheet on a phone; on a
//     tablet its `trailing` card, under the ⋯ over an undimmed list, which is
//     web's popover in all but name), not a popover, opened from the header's ⋯ menu
//     (more-options-menu.tsx) rather than from an icon of its own: a phone header
//     holds the title, Search and ⋯, and a fourth target there would crowd the
//     title and the hit areas the bar has already budgeted (links/topbar.tsx).
//   - A HOST, like Advanced Search's (search-bar.tsx): the sheet renders as a
//     sibling of the links Drawer inside SheetHost, never portaled, which is where
//     the sheet kit requires its bodies to be (sheet.tsx has why).
// Nothing here is a draft — each control writes as it changes, so the backdrop and
// Android's back close it like the ✕. No text field, so nothing here raises the
// keyboard (docs/soft-keyboard.md has nothing to ask of it).

import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';

import { useSettingMutations, useSettings } from '@stxapps/expo-react';
import { LAYOUT_OPTION_COPY, SORT_ON_OPTION_COPY, SORT_ORDER_OPTION_COPY } from '@stxapps/react';
import {
  LINK_SORT_ONS,
  LINK_SORT_ORDERS,
  type LinksLayout,
  type LinkSortOn,
  type LinkSortOrder,
  NATIVE_LINKS_LAYOUTS,
} from '@stxapps/shared';

import {
  ChoiceRow,
  LAYOUT_ICONS,
  LayoutOptionsControls,
} from '../../components/layout-options-controls';
import { Button } from '../../components/ui/button';
import { Icon } from '../../components/ui/icon';
import { SegmentedControl, SegmentedControlItem } from '../../components/ui/segmented-control';
import { Sheet } from '../../components/ui/sheet';
import { Text } from '../../components/ui/text';
import { useFocusedFieldReveal } from '../../lib/use-focused-field-reveal';

const ViewOptionsContext = createContext<{ openViewOptions: () => void } | null>(null);

export function ViewOptionsHost({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const value = useMemo(() => ({ openViewOptions: () => setOpen(true) }), []);
  return (
    <ViewOptionsContext.Provider value={value}>
      {children}
      {open && <ViewOptionsSheet onClose={close} />}
    </ViewOptionsContext.Provider>
  );
}

export function useViewOptions() {
  const value = useContext(ViewOptionsContext);
  if (!value) throw new Error('useViewOptions must be used within ViewOptionsHost');
  return value;
}

function ViewOptionsSheet({ onClose }: { onClose: () => void }) {
  const { linksLayout, linksLayoutSource, layoutOptions, sortOn, sortOrder } = useSettings();
  const { setLinksLayout, setLayoutOptions, setSort } = useSettingMutations();
  const router = useRouter();
  const reveal = useFocusedFieldReveal();
  const [error, setError] = useState<string | null>(null);
  const optionLayout = linksLayout === 'card' || linksLayout === 'list' ? linksLayout : undefined;

  const run = (op: Promise<unknown>) => {
    setError(null);
    void op.catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  };

  return (
    <Sheet
      title="View options"
      closeLabel="Close view options"
      closeTestID="view-options-close"
      onClose={onClose}
      onDismiss={onClose}
      reveal={reveal}
      // On a wide window, web's popover: under the ⋯, over an undimmed list,
      // so each change is seen landing (sheet.tsx, `widePlacement`).
      widePlacement="trailing"
    >
      {/* web's popover, to the structure (view-options-popover.tsx has the why):
          the layout as a segmented control with the rows below as its own, then a
          hairline, then the sort, which every layout shares. Two segments here —
          the table is web-only (NATIVE_LINKS_LAYOUTS). */}
      <View className="gap-3">
        <SegmentedControl
          aria-label="Layout"
          value={linksLayout}
          onValueChange={(v) => run(setLinksLayout(v as LinksLayout))}
        >
          {NATIVE_LINKS_LAYOUTS.map((layout) => (
            <SegmentedControlItem
              key={layout}
              value={layout}
              aria-label={LAYOUT_OPTION_COPY[layout].label}
              accessibilityHint={LAYOUT_OPTION_COPY[layout].hint}
              testID={`view-layout-${layout}`}
            >
              <Icon as={LAYOUT_ICONS[layout]} className="size-4" />
              <Text>{LAYOUT_OPTION_COPY[layout].label}</Text>
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        {/* A table chosen on web renders as the list here, and no segment is
            selected for it — say so, or the control looks broken. Picking a
            segment replaces the table everywhere the pack syncs to. */}
        {linksLayout === 'table' && (
          <Text className="text-sm text-muted-foreground">
            The table layout is web-only, so your links show as a list here.
          </Text>
        )}
        {optionLayout && (
          <LayoutOptionsControls
            testIDPrefix="view"
            layout={optionLayout}
            options={layoutOptions}
            onChange={(patch) => run(setLayoutOptions(patch))}
          />
        )}
        {/* The hairline: web's `Separator` (`h-px bg-border`). */}
        <View className="h-px bg-border" />
        <View>
          <ChoiceRow<LinkSortOn>
            testID="view-sort-on"
            label="Sort by"
            value={sortOn as LinkSortOn}
            values={LINK_SORT_ONS}
            copy={(v) => SORT_ON_OPTION_COPY[v]?.label ?? v}
            onChange={(on) => run(setSort({ sortOn: on }))}
          />
          <ChoiceRow<LinkSortOrder>
            testID="view-sort-order"
            label="Order"
            value={sortOrder as LinkSortOrder}
            values={LINK_SORT_ORDERS}
            copy={(v) => SORT_ORDER_OPTION_COPY[v]?.label ?? v}
            onChange={(order) => run(setSort({ sortOrder: order }))}
          />
        </View>
      </View>
      {error && (
        <Text role="alert" className="mt-2 text-sm text-destructive">
          {error}
        </Text>
      )}
      <View className="mt-3 flex-row flex-wrap items-center gap-x-1">
        <Text className="text-sm text-muted-foreground">
          {/* web's words, one line in the 320 card: view-options-popover.tsx */}
          {linksLayoutSource === 'local' ? 'Only on this device.' : 'On all your devices.'}
        </Text>
        <Button
          variant="link"
          size="sm"
          testID="view-options-settings"
          className="px-0"
          onPress={() => {
            onClose();
            router.push('/settings/appearance');
          }}
        >
          {/* Web's inline link, to the number: muted, regular, underlined — part
              of the muted sentence, not a button beside it (the kit's link
              variant is `font-medium` at full foreground, which outweighed every
              control above it). The Button stays for its 36pt touch box. */}
          <Text className="text-sm font-normal text-muted-foreground underline">
            Change in Settings
          </Text>
        </Button>
      </View>
    </Sheet>
  );
}

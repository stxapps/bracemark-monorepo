// The main pane: reads the paginated link query and renders it as a FlashList
// — the expo port of bracemark-web's `(app)/links/_panes/main.tsx` PLUS its layout
// switch. Web mounts a whole layout component per `linksLayout` value because
// each owns its own virtualizer wiring (card-layout chunks links into rows of N
// for the 1D virtualizer); FlashList makes the grid native — `numColumns`,
// flat item indexes, onEndReached untouched — so here a layout is per-ITEM
// config (LAYOUTS below: item renderer + column math) and the scroll chrome
// (refresh pill, pull-to-refresh, infinite scroll, bulk-edit bar) is written
// once. The item anatomy lives in link-row.tsx / link-card.tsx; the pieces they
// share in shared.tsx. Other divergences from web:
//
//  - Virtualization is FlashList's own; infinite scroll is onEndReached
//    (web's virtual-index effect) — no ShowMore fallback button needed, the
//    reached-end callback is the platform contract.
//  - Pull-to-refresh triggers a sync cycle (web's overflow-menu Sync entry) —
//    the mobile idiom; it also applies any held results, since the gesture is
//    the user asking for fresh content at the top.
//  - Items carry the preview image and the site favicon (link-media.tsx —
//    both local-first, fetched on demand as items mount; the favicon by direct
//    native fetch under the extraction opt-in, with the monogram as the
//    steady-state fallback).
//  - An item press opens the URL in the system browser (web's anchor) — except
//    in bulk-edit mode (view-state `bulkEditing`), where items grow a checkbox
//    and a press toggles selection instead (web's selectable rows).
//    The mode's chrome is the bottom-anchored BulkEditBar, rendered HERE (not
//    the screen) because it needs this pane's `links` for Select all and
//    display-order Copy — the same reason web's Main passes its useLinks result
//    to the toolbar. Pull-to-refresh is suspended while the mode is on (its
//    applyPending would repaint items under the selection).

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshControl, useWindowDimensions, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  FlashList,
  type FlashListRef,
  type ListRenderItemInfo,
  type ViewToken,
} from '@shopify/flash-list';

import {
  type LinkView,
  useLinkPreviews,
  useLocks,
  useSettings,
  useSync,
} from '@stxapps/expo-react';
import { LOCK_COPY } from '@stxapps/react';
import { CARD_SIZE_WIDTHS, type LayoutOptions, type LinkSortOn } from '@stxapps/shared';

import { LockPane } from '../../components/lock-pane';
import { useScrollsToTop } from '../../lib/status-bar-scroll';
import { BulkEditBar } from './bulk-edit-bar';
import { CARD_H_CHROME, LinkCard } from './link-card';
import { bucketRowWidth, hasKnownTags, LinkRow, RELATIVE_TIME_MIN_ROW_WIDTH } from './link-row';
import { TagStripWidth } from './link-tag-chips';
import { useLinksPage } from './page-provider';
import { EmptyState, type LinkItemProps, RefreshPill, useListNameMap, useTagMap } from './shared';
import { useSidebarRail } from './sidebar-rail';
import { useLinks } from './use-links';
import { useLinksViewActions, useLinksViewState } from './view-state-provider';

// Past this many pixels we treat the pane as "scrolled away from the top", so a
// background sync is staged behind the refresh pill (see view-state-provider).
const SCROLL_TOP_THRESHOLD = 8;
// FlashList v2 maintains the first visible row by default when data is
// prepended. That is useful once the user has scrolled, but at the top of this
// newest-first list it keeps the OLD first row in place and moves the newly
// saved link above the viewport. A short list then has no scrollable blank tail
// to drag against, so the link appears only after a remount resets the offset.
// Use the same boundary as `scrolled`: an already-at-top view follows new links
// to offset 0, while a genuinely scrolled view keeps its reading position.
const MAINTAIN_VISIBLE_CONTENT_POSITION = {
  autoscrollToTopThreshold: SCROLL_TOP_THRESHOLD,
};

// Which rows count as "displayed" for the extraction drain (web's virtualizer
// window, in FlashList terms): ANY sliver on screen counts (threshold 0 — a
// half-visible row is one the user is about to read), but only after it has
// stayed there briefly, so a fast fling past 400 rows doesn't queue every one of
// them. The drain re-scans this set each step, so a row scrolled away mid-step
// simply stops being picked.
const VIEWABILITY_CONFIG = { itemVisiblePercentThreshold: 0, minimumViewTime: 250 };

// The smallest a CARD may get before the card grid drops a column — web's
// MIN_CARD_WIDTH (card-layout.tsx), the same 300 rather than a mobile-scaled
// number. The card's meta line is a favicon, the host, the badges and the ⋯
// menu on one text-base line, and the host is the line that says where the link
// goes: at two columns on a 390pt phone the card is 187 wide and the host gets
// ~103 of it, about 13 characters, so `www.nytimes.com` truncates. One column
// there gives it ~274. So the grid is one column on every phone held upright
// (two needs 648pt of outer width), two on most phones on their side, and up to
// four on a tablet — one fewer, often, while the rail is docked beside it,
// which takes 240–400 of the width (sidebar-rail-width.ts, the user's step). That is where web lands
// at those same widths, a 390px browser window included.
//
// That 300 is now the MEDIUM card size; the card size option picks the minimum
// (CARD_SIZE_WIDTHS in @stxapps/shared — small is 160, so a phone gets two
// columns, the size's whole point there; large is 400). The same table web's
// card layout reads, so a size gives the same columns at the same width on both.
// The pane's content padding in card layout: pairs with each card's own p-2
// (link-card.tsx) so edges and inter-card gaps both come to 16 — web's p-4
// container + gap-4 grid.
const CARD_GRID_PADDING = 8;

type LayoutConfig = {
  // FlashList's remount key on a layout switch (below) — the RESOLVED layout,
  // not the raw setting string, so unknown synced values don't churn the list.
  // It doubles as the skeleton's shape (shared.tsx): the first-read silhouette
  // has to be the shape of whatever is about to land, and this is the only place
  // that knows which layout resolved.
  name: 'list' | 'card';
  Item: (props: LinkItemProps) => React.ReactNode;
  // This layout's FlashList recycle pools: a view is only ever reused for an
  // item of the same type, so it rarely has to change SHAPE on recycle. Both
  // layouts have two — a tagged item carries a chip strip and is a chip line
  // taller than a bare one — and without this they share one pool, so a scroll
  // makes every mismatched reuse re-lay out and re-measure the cell. The card
  // pays MORE for a mismatch than the row does: its cells are height-normalized
  // per grid row (link-card.tsx), so one re-measured cell can re-lay out the
  // whole row it landed in. Tag-ness is all this can key on: the other height
  // input is whether the title wraps to its second line, which isn't knowable
  // without laying the text out, so a one-line and a two-line item of the same
  // tag-ness do still share a pool. Called very often (FlashList's own note),
  // hence a Map lookup and no allocation.
  itemType?: (link: LinkView, tagsById: Map<string, string>, options: LayoutOptions) => string;
  columns: (paneWidth: number, options: LayoutOptions) => number;
  // What this layout's item is told of its cell's width — only as much as it
  // draws from (link-row.tsx, bucketRowWidth). It is a prop of every mounted item,
  // so whatever moves here re-renders all of them.
  itemWidth: (cellWidth: number) => number;
  contentPadding: number;
};

const LIST_LAYOUT: LayoutConfig = {
  name: 'list',
  Item: LinkRow,
  // A strip that's switched off is a bare item, whatever its tags.
  itemType: (link, tagsById, options) =>
    options.list.fields.tags && hasKnownTags(link, tagsById) ? 'tagged' : 'bare',
  columns: () => 1,
  itemWidth: bucketRowWidth,
  contentPadding: 0,
};
const CARD_LAYOUT: LayoutConfig = {
  name: 'card',
  Item: LinkCard,
  itemType: (link, tagsById, options) =>
    options.card.fields.tags && hasKnownTags(link, tagsById) ? 'tagged' : 'bare',
  // Web's fit math, in this platform's cell model. Web adds its 16pt gutter
  // BETWEEN cells (`gap-4`, hence its `+ CARD_GAP` term); here the gutter rides
  // inside every cell as the card's own p-2 (CARD_H_CHROME), so it belongs in
  // the divisor instead. Both spellings reduce to n cards of 300 with 16 between
  // and 16 outside, so the two platforms drop to one column at the same outer
  // width — 648 — rather than merely near each other.
  columns: (paneWidth, options) =>
    Math.max(1, Math.floor(paneWidth / (CARD_SIZE_WIDTHS[options.card.size].min + CARD_H_CHROME))),
  // All of it: the banner's height is the card's width times its aspect.
  itemWidth: (cellWidth) => cellWidth,
  contentPadding: CARD_GRID_PADDING,
};

// Keyed by the persisted `linksLayout` string with a `| undefined` value — web
// main.tsx's rationale: the setting is SYNCED, so a device on a newer client
// can store a layout this build doesn't implement, and the lookup can miss.
// UnlockedMain falls back to the dense default WITHOUT writing the fallback
// back, so the stored value still applies on the device that chose it.
const LAYOUTS: Record<string, LayoutConfig | undefined> = {
  list: LIST_LAYOUT,
  card: CARD_LAYOUT,
};

// The FlashList `extraData` — everything renderItem reads beyond the item
// itself (UnlockedMain's itemExtra carries the why).
type ItemExtra = {
  links: readonly LinkView[];
  pinnedCount: number;
  bulkEditing: boolean;
  selectedLinks: ReadonlyMap<string, LinkView>;
  toggleSelected: (link: LinkView) => void;
  tagsById: Map<string, string>;
  sortOn: LinkSortOn;
  itemWidth: number;
  options: LayoutOptions;
  listNames: Map<string, string>;
  viewedListId: string | null;
};

// What a list row spends beside its tag strip (link-row.tsx's classes), named as
// web's list-layout.tsx names the same numbers. An estimate, for the strips' first
// render only (the stripWidth box below): overstate the chrome and a strip guesses
// a line short of the width it gets, which its own `onLayout` then corrects.
// The row's pl-4 + pr-2.
const ROW_PADDING = 16 + 8;
// The ⋯ menu's 32 + gap-3 — or, while selecting, the checkbox slot that holds the
// same 32 + gap-3 in its place.
const ROW_TRAILING_SLOT = 32 + 12;
// The thumbnail's 64 + gap-3, with the `image` field on.
const THUMBNAIL_CHROME = 64 + 12;
// The date column (~60 + gap-3), where the row is wide enough to show it.
const DATE_CHROME = 60 + 12;

function rowStripWidthEstimate(paneWidth: number, options: LayoutOptions['list']): number {
  const date = options.fields.date !== 'none' && paneWidth >= RELATIVE_TIME_MIN_ROW_WIDTH;
  return Math.max(
    0,
    paneWidth -
      ROW_PADDING -
      ROW_TRAILING_SLOT -
      (options.fields.image ? THUMBNAIL_CHROME : 0) -
      (date ? DATE_CHROME : 0),
  );
}

export function Main() {
  const { selection } = useLinksPage();
  const {
    isListLocked,
    isListLockedByHand,
    unlockList,
    biometricForList,
    biometricLabel,
    unlockListWithBiometric,
  } = useLocks();

  const listId = selection.kind === 'list' ? selection.id : null;
  const locked = listId !== null && isListLocked(listId);

  // Whether the pane below went up IN PLACE — over a list this pane was already
  // showing open — as opposed to being arrived at (a row press, a deep link, the
  // back gesture, the landing). That is the half of "may the pane ask for the
  // unlock" only this component can know; the other half is the provider's
  // (`isListLockedByHand`), and it takes both to say no:
  //  - in place AND by hand is the drawer's "Lock now" on the list being shown
  //    (or on an ancestor whose lock covers it). The drawer is still open over
  //    this pane, so an autofocused field raised a keyboard for an input nobody
  //    could see, and a Face ID lock prompted to reopen itself;
  //  - in place but NOT by hand is the background auto-relock, where the prompt
  //    on return is the point ("a glance, not a password");
  //  - by hand but NOT in place is a list locked from the drawer while another
  //    was showing and visited later — an arrival like any other.
  // State adjusted during render (React's documented pattern, the same one
  // app-lock-gate.tsx uses), so the answer is settled in the commit that mounts
  // the pane — `solicit` is read once, there. docs/locks.md, _a hand relock does
  // not ask to be undone_.
  const [shown, setShown] = useState({ listId, locked, inPlace: false });
  let inPlace = shown.inPlace;
  if (shown.listId !== listId || shown.locked !== locked) {
    inPlace = locked && shown.listId === listId;
    setShown({ listId, locked, inPlace });
  }

  // The main pane's body while the selected list is locked — a SWAP for the
  // list, not an overlay (web main.tsx's rationale): UnlockedMain (and its
  // link query) simply doesn't mount, so the locked links are never fetched.
  // Unlocking flips lock-provider's in-memory state and the list mounts fresh.
  if (listId !== null && locked) {
    return (
      <View className="min-h-0 flex-1">
        <LockPane
          // Keyed by the list: going from one locked list straight to another
          // is an arrival at a DIFFERENT lock, and without the key the one
          // instance served both — the second list got the password typed for
          // the first, no focus and no biometric prompt of its own.
          key={listId}
          testID="list-lock-pane"
          className="flex-1"
          title={LOCK_COPY.list.title}
          description={LOCK_COPY.list.description}
          onUnlock={(password) => unlockList(listId, password)}
          solicit={!(inPlace && isListLockedByHand(listId))}
          biometric={
            biometricForList(listId)
              ? { label: biometricLabel, onUnlock: () => unlockListWithBiometric(listId) }
              : undefined
          }
        />
      </View>
    );
  }

  return <UnlockedMain />;
}

function UnlockedMain() {
  const scrollsToTop = useScrollsToTop();
  // The resolved sort is intrinsic to the query (page-provider), so read it off
  // the same context the reads run through and hand it to the date column.
  const { query, selection } = useLinksPage();
  const { linksLayout, layoutOptions } = useSettings();
  // The options by VALUE: useSettings rebuilds the object whenever a settings file
  // re-emits, and the items take it as a memo'd prop — so an identity that moved
  // with every sync write would re-render every mounted item. Held until the value
  // actually changes.
  const optionsKey = JSON.stringify(layoutOptions);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by value, above
  const options = useMemo(() => layoutOptions, [optionsKey]);
  const listNames = useListNameMap();
  const viewedListId = selection.kind === 'list' ? selection.id : null;
  const { links, viewId, pinnedCount, hasMore, showMore, isLoading, hasPending, applyPending } =
    useLinks();
  const { bulkEditing, selectedLinks } = useLinksViewState();
  const { setScrolled, toggleSelected } = useLinksViewActions();
  const { bgSyncStatus, requestSync } = useSync();
  const tagsById = useTagMap();
  const listRef = useRef<FlashListRef<LinkView>>(null);

  // Feed the extraction drain the rows actually on screen, so automatic preview
  // work tracks ATTENTION — a 30k-link import never extracts past what was
  // scrolled into view (link-previews-provider, cost layer 2).
  //
  // FlashList wires viewability once, when the list is constructed: whether an
  // `onViewableItemsChanged` exists at all, and `viewabilityConfig` (its own
  // docs: "changing viewabilityConfig on the fly is not supported" — hence the
  // module constant). The callback's IDENTITY is not captured: v2 calls it
  // through its current props, so the "Changing onViewableItemsChanged on the
  // fly" throw is React Native FlatList's (and FlashList v1's), not this list's.
  // The `[]`-dep callback reading the reporter through a ref is therefore not
  // load-bearing — it keeps one function for the list's lifetime, and the
  // unmount cleanup below reads the same ref.
  const { reportDisplayedLinkPaths } = useLinkPreviews();
  const reportRef = useRef(reportDisplayedLinkPaths);
  reportRef.current = reportDisplayedLinkPaths;
  const onViewableItemsChanged = useCallback(
    ({ viewableItems }: { viewableItems: ViewToken<LinkView>[] }) => {
      // `item` is typed non-null but FlashList can hand back a recycled token
      // mid-update, so the path is filtered rather than asserted.
      reportRef.current(
        viewableItems
          .map((token) => token.item?.path)
          .filter((path): path is string => typeof path === 'string'),
      );
    },
    [],
  );
  // The pane owns this report while it's mounted; clear it on unmount so a
  // navigation away (or the lock swap) doesn't leave the drain working a page
  // nobody is looking at.
  useEffect(() => () => reportRef.current([]), []);

  const {
    name,
    Item,
    itemType,
    columns,
    itemWidth: itemWidthOf,
    contentPadding,
  } = LAYOUTS[linksLayout] ?? LIST_LAYOUT;
  // Window width MINUS what the pane doesn't get, rather than a measured
  // container: the window value is available synchronously, so there's no
  // DEFAULT_COLUMNS flash to paper over (web's useElementWidth dance isn't
  // needed here). Three subtractions keep it honest — the docked rail, the
  // screen's horizontal safe-area insets, and the grid's own content padding,
  // which is inside the list and so is space no column can use. Feed the raw
  // window width instead and the card size's minimum stops being the guarantee it exists
  // to be.
  //
  // The rail and the LEFT inset are one or the other, never both. The insets
  // are side insets in landscape (44–59 on a notched iPhone) and the screen's
  // SafeAreaView measures its own natively, against where the view actually
  // sits: docked, the screen starts the rail's width in, past any left inset, so
  // its own left inset is 0 — the rail's SafeAreaView already paid it out of the
  // rail's own width. That width is the user's step, resolved per window, and
  // mid-drag the step the edge is over: `useSidebarRail().width` is the one the
  // Drawer is laid out at, so it is the one to subtract, never a constant. `useSafeAreaInsets()` is the WINDOW's, so subtracting its left
  // while docked would take the notch off a pane that never touches it.
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const { docked, width: railWidth } = useSidebarRail();
  const paneWidth = width - (docked ? railWidth : insets.left) - insets.right - contentPadding * 2;
  const numColumns = columns(paneWidth, options);
  // One cell's width, as far as this layout's item reads it — the card's banner,
  // the row's date breakpoint (LayoutConfig.itemWidth). Derived here because
  // this is where the column math already lives.
  const itemWidth = itemWidthOf(paneWidth / numColumns);

  // Everything an item renders from beyond its own `link`, and so the ONLY
  // thing that re-renders mounted items. A cell (FlashList v2's ViewHolder, a
  // React.memo) re-renders when its item, index or layout moves, or when
  // `extraData` or `renderItem` changes identity. renderItem below is stable and
  // reads nothing but this object, so the pane's own renders — a scroll-flag
  // flip, a menu opening (`engaged`, via useLinks), an extraction or sync status
  // change — no longer reach the items; only a change in here does: a selection
  // toggle (new map identity), a tag rename (tagsById — renames must repaint
  // immediately, see useTagMap), a sort change (the row's date column), a
  // rotation or rail toggle that moves what an item draws (itemWidth — bucketed
  // for the row, so it only hears of its date breakpoint). Even then only the
  // items whose own props moved render: every cell re-runs renderItem, but the
  // items are React.memo (LinkItemProps' header), so a selection tap renders the
  // one item it toggled.
  //
  // The rule that keeps that correct: renderItem may read ONLY from here. A
  // value it closed over instead would go stale in already-mounted cells.
  //
  // `links` rides along for the index-derived props (pinned, pinnedAbove,
  // pinnedBelow).
  // The ViewHolder skips renderItem when only an item's INDEX moves (its
  // children memo leaves index out), so a pin reorder would leave those stale
  // if nothing in here changed with it. The read SHARES its rows now — a link
  // whose records didn't change comes back as the same object (expo-react
  // queries.ts, `viewOf`) — so a re-read re-runs renderItem in every cell and
  // re-renders only the items whose props actually moved: the changed links,
  // and the pinned neighbours a reorder moved.
  const itemExtra = useMemo<ItemExtra>(
    () => ({
      links,
      pinnedCount,
      bulkEditing,
      selectedLinks,
      toggleSelected,
      tagsById,
      sortOn: query.sortOn,
      itemWidth,
      options,
      listNames,
      viewedListId,
    }),
    [
      links,
      pinnedCount,
      bulkEditing,
      selectedLinks,
      toggleSelected,
      tagsById,
      query.sortOn,
      itemWidth,
      options,
      listNames,
      viewedListId,
    ],
  );
  // The tag strip's width, shared across the list — link-tag-chips.tsx,
  // TagStripWidth, has why. A fresh store whenever what a strip's width depends on
  // moves (the pane, the layout, the column count, the bulk-edit checkbox), so no
  // strip mounts reading a width from before the change.
  //
  // The ROW's box starts at an estimate rather than at 0: a row only hears of a
  // bucketed width (link-row.tsx says why), so without one the first screenful of
  // strips renders before any of them has measured, at one line, and a strip that
  // needs more grows after FlashList measured it — measured on the iPhone 17 Pro
  // simulator with `plus-worst`, 2 of the first 4. This is the pane less the row's
  // chrome; the first strip to lay out replaces it with the truth, so it only has
  // to be close enough to land on the right line count. (The card hands its strip
  // its own exact width instead — link-card.tsx.)
  const stripWidth = useMemo(
    () => ({
      current: name === 'list' ? rowStripWidthEstimate(paneWidth, options.list) : 0,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the deps ARE the point: a new box per width
    [paneWidth, name, numColumns, bulkEditing, options],
  );
  // `Item` changes only on a layout switch, which remounts the list anyway
  // (the FlashList `key`).
  const renderItem = useCallback(
    ({ item, index, extraData }: ListRenderItemInfo<LinkView>) => {
      const x = extraData as ItemExtra;
      return (
        <Item
          link={item}
          pinned={index < x.pinnedCount}
          // The pinned neighbours, for the row menu's Move up/down (pins sort
          // first, so flat indexes 0..pinnedCount-1 are exactly the pinned
          // section).
          pinnedAbove={index > 0 && index < x.pinnedCount ? x.links[index - 1] : undefined}
          pinnedBelow={index < x.pinnedCount - 1 ? x.links[index + 1] : undefined}
          sortOn={x.sortOn}
          tagsById={x.tagsById}
          itemWidth={x.itemWidth}
          selectMode={x.bulkEditing}
          selected={x.selectedLinks.has(item.path)}
          // Unwrapped, so the memo'd item sees the same function every render
          // (LinkItemProps' header).
          onToggle={x.toggleSelected}
          options={x.options}
          listNames={x.listNames}
          viewedListId={x.viewedListId}
        />
      );
    },
    [Item],
  );

  // Pull-to-refresh: the spinner is OUR gesture's, so it's local state armed on
  // pull and released when the cycle it kicked settles — binding it straight to
  // bgSyncStatus would spin it for background cycles the user never pulled for.
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (bgSyncStatus !== 'syncing') setRefreshing(false);
  }, [bgSyncStatus]);

  // This pane owns the scroll position; reset the shared flag on mount/unmount
  // so a stale `scrolled` can't pin `engaged` (web's layout effect, verbatim).
  useEffect(() => {
    setScrolled(false);
    return () => setScrolled(false);
  }, [setScrolled]);

  // ...and put the list back at the top whenever the VIEW changes. This pane
  // stays mounted across a drawer pick, a committed search or a sort change, so
  // without this the FlashList keeps the offset the previous view left. And
  // since `useLinks` resets `limit` to PAGE_SIZE on the same change, the new view
  // is at most one page tall against an offset that may have come from a far
  // deeper one: past the new content height it clamps, landing the user at the
  // BOTTOM of a list they never scrolled, where onEndReached pages it further.
  //
  // Keyed on the `query` IDENTITY (page-provider memoizes it per view), not on
  // `selection` — the lossy single-axis projection holds still across two
  // different searches and doesn't move for a sort change, which reorders every
  // row. The same trigger use-links resets `limit` on. Web spells this as a
  // shared hook because it has one scroller PER LAYOUT (_layouts/shared/hooks.ts,
  // the canonical note); FlashList makes the grid native, so this pane has one
  // list ref for both layouts and the effect belongs here.
  //
  // `setScrolled(false)` rides along for the same reason the mount effect above
  // resets it. While the view is empty the FlashList is unmounted behind
  // EmptyState, so the ref is null and the call no-ops — it re-mounts at 0.
  // This fires before the new rows land; what keeps the list at 0 when they do
  // is `keyExtractor`, below.
  const prevQueryRef = useRef(query);
  useEffect(() => {
    if (prevQueryRef.current === query) return;
    prevQueryRef.current = query;
    listRef.current?.scrollToOffset({ offset: 0, animated: false });
    setScrolled(false);
  }, [query, setScrolled]);

  // Promote, and scroll only once the promoted rows have committed and laid out.
  // The held rows are usually a prepend, and FlashList's
  // maintainVisibleContentPosition places a prepend by the offset at the moment
  // it commits — a scrolled pane pins its old first row and puts the new one
  // ABOVE the viewport — and corrects again when a row measures taller than its
  // estimate. Scrolling in the same tick as the promotion raced both: measured
  // on the iPhone 17 Pro simulator, an animated scroll left the list on the old
  // first row with the new one hidden a whole row above it, and an unanimated
  // scroll issued first still left a two-line row 20pt under the top edge
  // (e2e SYNC-REFRESH-PILL-IOS-001). Mounted, in the accessibility tree, and
  // not where the pill promised. The scroll is also UNANIMATED for the second
  // correction: an animated one brings the new row into the render window while
  // the offset is still far from the top, so it measures there, and its extra
  // height is taken above the viewport — the same 20pt, even a frame later. At
  // offset 0 the measurement lands under `autoscrollToTopThreshold` instead,
  // which is the path a local save at the top already takes. Web has no such
  // anchor and keeps its order.
  const scrollTopAfterApplyRef = useRef(false);
  const applyAndScrollTop = () => {
    scrollTopAfterApplyRef.current = true;
    applyPending();
  };
  useEffect(() => {
    if (!scrollTopAfterApplyRef.current) return;
    // The next frame, after FlashList's own layout pass has measured the rows.
    // The flag clears only when the scroll runs, so a newer result landing first
    // re-arms it here rather than dropping it.
    const frame = requestAnimationFrame(() => {
      scrollTopAfterApplyRef.current = false;
      listRef.current?.scrollToOffset({ offset: 0, animated: false });
    });
    return () => cancelAnimationFrame(frame);
  }, [links]);

  return (
    <>
      {links.length === 0 ? (
        <EmptyState isLoading={isLoading} variant={name} columns={numColumns} />
      ) : (
        <TagStripWidth.Provider value={stripWidth}>
          <View className="relative min-h-0 flex-1">
            <RefreshPill show={hasPending} onPress={applyAndScrollTop} />
            <FlashList
              // Remount on a layout switch — the same fresh scroll/recycler state
              // web's whole-component swap gives, and switches are rare user
              // actions. A rotation only changes numColumns and re-lays out in
              // place, keeping the scroll position.
              key={name}
              ref={listRef}
              // The list's viewport, for e2e bounds checks (docs/e2e.md, _the testID
              // contract_): a row's box means nothing without the box it scrolls in.
              testID="links-list"
              data={links}
              extraData={itemExtra}
              numColumns={numColumns}
              maintainVisibleContentPosition={MAINTAIN_VISIBLE_CONTENT_POSITION}
              // The keyboard pair, and this list is where it matters most: the
              // search box (links/search-bar.tsx) is `autoFocus`, so the common
              // state is a keyboard up over the very results it just filtered.
              // `on-drag` is the dismissal — scrolling the results is the gesture
              // already in the user's hand, and nothing else here offers one
              // (the box's own return key does blur, but it is off at the top of
              // the screen by then). `"handled"` is the other half: FlashList
              // forwards these to its ScrollView, whose default `"never"` would
              // eat the first tap on a result and open nothing.
              scrollsToTop={scrollsToTop}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
              contentContainerStyle={contentPadding ? { padding: contentPadding } : undefined}
              // Namespaced by view, because the key is what FlashList anchors on:
              // the same link in the view being left and the one arriving would
              // otherwise be "the first visible row, keep it put", and a drawer
              // pick would jump to wherever that row sits in the new order. The
              // reset above cannot prevent it, it runs before the rows do. At the
              // top of the old list that jump then comes back through the
              // threshold's smooth scroll, which on Android any later correction
              // cancels — it parked Show All 7 times in 8 at 850–3800px, its pins
              // above the viewport, with a page loaded nobody scrolled to
              // (docs/client-queries.md, _pagination_). Anchoring WITHIN a view is
              // untouched: the id only moves with the rows of a new one.
              keyExtractor={(link) => `${viewId}:${link.path}`}
              getItemType={itemType ? (link) => itemType(link, tagsById, options) : undefined}
              renderItem={renderItem}
              onScroll={(e) => setScrolled(e.nativeEvent.contentOffset.y > SCROLL_TOP_THRESHOLD)}
              onViewableItemsChanged={onViewableItemsChanged}
              viewabilityConfig={VIEWABILITY_CONFIG}
              // Infinite scroll: grow the page as the end nears. `showMore` grows the
              // read's `limit`; re-arming is implicit — FlashList only re-fires after
              // the content grows.
              onEndReached={() => {
                if (hasMore) showMore();
              }}
              onEndReachedThreshold={0.5}
              // Suspended in bulk-edit mode (see the header), but NEVER unmounted:
              // the control's PRESENCE must hold for the list's lifetime (a fresh
              // element each render is fine). React Native's ScrollView renders a
              // different tree with and without one — on iOS its children go
              // [control, content] ↔ [content], so React remounts the content
              // container; on Android the native ScrollView moves in or out of
              // AndroidSwipeRefreshLayout and remounts whole. Either way every
              // FlashList cell remounts while FlashList's RecyclerView, which sits
              // ABOVE the ScrollView, keeps its layouts and scroll offset — and
              // the cells came back blank (seen on an iPhone) until a later
              // relayout.
              //
              // `enabled` blocks the gesture on Android. iOS has no equivalent, so
              // the handler and the controlled `refreshing` guard it there: a pull
              // still starts the native spinner, and RefreshControl snaps it back
              // at once because `refreshing` never went true — a brief flash,
              // accepted.
              refreshControl={
                <RefreshControl
                  enabled={!bulkEditing}
                  refreshing={!bulkEditing && refreshing}
                  onRefresh={() => {
                    if (bulkEditing) return;
                    applyPending();
                    // Paused (an expired session, docs/sessions.md): no cycle runs,
                    // so there is nothing for the spinner to wait on — arming it
                    // would leave it spinning until a sign-in.
                    if (bgSyncStatus === 'paused') return;
                    // A key change is unfinished, so the server will probably refuse. Still
                    // worth asking: it may have just ended. But the status stays 'moving'
                    // while we ask, and the effect that stops the spinner runs only when
                    // the status changes, so arming it here could leave it spinning until
                    // the key change ends.
                    if (bgSyncStatus === 'moving') {
                      requestSync();
                      return;
                    }
                    setRefreshing(true);
                    requestSync();
                  }}
                />
              }
            />
          </View>
        </TagStripWidth.Provider>
      )}
      <BulkEditBar links={links} />
    </>
  );
}

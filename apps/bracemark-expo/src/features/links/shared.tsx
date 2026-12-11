// Pieces shared by the two link-item renderers (link-row, link-card) and the
// main pane — the expo port of bracemark-web's `_layouts/shared/` grab-bag
// (layout-chrome, hooks, types, the badges; the tag chips, the row menu, and
// the preview-image chain have their own files on both platforms —
// link-tag-chips.tsx, link-row-menu.tsx, link-media.tsx).

import { useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import {
  Archive,
  BookOpen,
  Folder,
  Hash,
  Inbox,
  Layers,
  type LucideIcon,
  Pin,
  RefreshCw,
  SearchX,
  StickyNote,
  Trash2,
} from 'lucide-react-native';

import {
  cachedHostFromText,
  type LinkView,
  useLists,
  useSettings,
  useTags,
} from '@stxapps/expo-react';
import { keptCopyBadgeLabel } from '@stxapps/react';
import {
  type AddressMode,
  ARCHIVE_ID,
  CARD_IMAGE_ASPECTS,
  CARD_SIZE_WIDTHS,
  type DateMode,
  DEFAULT_LIST_ID,
  displayUrl,
  hasPositiveNoteClause,
  type LayoutOptions,
  type LinkSortOn,
  TRASH_ID,
  treeNameMap,
} from '@stxapps/shared';

import { Icon } from '../../components/ui/icon';
import { Text } from '../../components/ui/text';
import { cn } from '../../lib/utils';
import { type Selection, useLinksPage } from './page-provider';
import { useLinksViewActions } from './view-state-provider';

// The uniform contract between the main pane's FlashList and whichever item
// renderer the `linksLayout` setting picks — web's LinkLayoutProps one level
// down: there the layout owns the virtualizer so the shared surface is the
// LAYOUT; here the layout is FlashList config (main.tsx) so the shared surface
// is the ITEM. `sortOn` feeds the row's date column only — the card shows no
// date (web parity) — but stays in the contract so the renderItem call site is
// uniform across layouts.
//
// Both renderers are React.memo, and that is what makes a selection tap cheap:
// the tap hands FlashList a new `extraData`, every mounted cell re-runs
// renderItem, and each item then skips unless ITS props moved — so only the
// toggled item renders. That holds only while every prop here is a primitive or
// a reference that survives the tap; a fresh object or closure per render (an
// `onToggle={() => …}`) quietly turns it back into every item, every tap.
export type LinkItemProps = {
  link: LinkView;
  pinned: boolean;
  // The adjacent links in the pinned section as this view renders it — what the
  // row menu's Move up/down moves past, and undefined at the section's ends,
  // which disables that move (web's LinkRowMenu props). Always undefined when
  // not `pinned`.
  pinnedAbove: LinkView | undefined;
  pinnedBelow: LinkView | undefined;
  sortOn: LinkSortOn;
  tagsById: Map<string, string>;
  // The width FlashList gives one cell — the pane's usable width over its
  // column count (main.tsx) — as far as the item reads it. The card gets all of
  // it, for its capped banner geometry; the row only which side of its
  // relative-time breakpoint it is on (link-row.tsx, bucketRowWidth), so a pane
  // resize that changes nothing a row draws re-renders no row. LinkTagChips
  // measures its own actual flex width instead of reconstructing either item's
  // chrome.
  itemWidth: number;
  // Bulk-edit mode: a checkbox appears and a press toggles selection instead of
  // opening the URL (web's selectable rows/cards).
  selectMode: boolean;
  selected: boolean;
  // Toggles the given link's selection — view-state's `toggleSelected` itself,
  // passed through unwrapped so it is the same function for every item on every
  // render (see the memo note above); the item supplies its own link.
  onToggle: (link: LinkView) => void;
  // Every layout's display options (docs/link-layouts.md); the item reads its
  // own layout's. Stable across renders while the options' VALUE holds
  // (main.tsx), so a sync that re-reads the settings file re-renders no item.
  options: LayoutOptions;
  // The `listName` field's id → name map, and the list being viewed (whose name
  // every row would otherwise repeat) — web's fields.ts, listNameFor.
  listNames: Map<string, string>;
  viewedListId: string | null;
};

// The link's list name, or undefined when it says nothing — web's listNameFor
// (`_layouts/shared/fields.ts`), verbatim in rule: off, a list this device
// doesn't know, or the list being viewed.
export function listNameFor(
  link: LinkView,
  show: boolean,
  listNames: Map<string, string>,
  viewedListId: string | null,
): string | undefined {
  if (!show || link.listId === viewedListId) return undefined;
  return listNames.get(link.listId);
}

// The date an item shows, or undefined for `none` — web's rowDate (fields.ts).
export function itemDate(
  link: LinkView,
  mode: DateMode,
  sortOn: LinkSortOn,
): { epochMs: number; verb: string } | undefined {
  const field = mode === 'sorted' ? sortOn : mode === 'none' ? undefined : mode;
  if (!field) return undefined;
  return { epochMs: link[field], verb: field === 'createdAt' ? 'Added' : 'Updated' };
}

// The address line's text — web's addressText (fields.ts).
export function addressText(link: LinkView, mode: AddressMode): string | undefined {
  if (mode === 'host') return cachedHostFromText(link.url);
  if (mode === 'url') return displayUrl(link.url);
  return undefined;
}

// The kept-copy icon (the `keptCopy` field, off by default) — web's KeptCopyBadge:
// this link has a read-mode copy or a screenshot kept with it. Labelled with
// `accessibilityLabel` for the reason above, and exact (keptCopyBadgeLabel): what
// this link has. The caller decides whether it shows.
export function KeptCopyBadge({ link }: { link: LinkView }) {
  return (
    <Icon
      as={BookOpen}
      className="size-3.5 shrink-0 text-muted-foreground"
      accessibilityLabel={keptCopyBadgeLabel(!!link.readModeId, !!link.screenshotId)}
    />
  );
}

// The list-name text — text, not a button (web's list layout has why; here a nested
// Pressable would work, but one behaviour on both apps). On a row it shares the
// address line and is capped at half of it; on a card it has a line of its own
// (`ownLine`), because half a small card's line left the address "r…" (break-ui).
export function ListNameText({
  name,
  className,
  ownLine = false,
}: {
  name: string;
  className?: string;
  ownLine?: boolean;
}) {
  return (
    <View className={cn('flex-row items-center gap-1', ownLine ? 'min-w-0' : 'max-w-1/2 shrink-0')}>
      <Icon
        as={Folder}
        className="size-3.5 shrink-0 text-muted-foreground"
        accessibilityLabel="List"
      />
      <Text numberOfLines={1} className={cn('shrink text-muted-foreground', className)}>
        {name}
      </Text>
    </View>
  );
}

// Both badges are labelled with `accessibilityLabel`, NOT web's `aria-label`: an
// `Icon` is react-native-svg's `Svg`, which hands its props to the native view
// without RN's aria → accessibility translation, so `aria-label` is silently
// dropped. The label is what the row's Pressable folds into its composite name
// ("…, journal.example.net, Pinned") — the only way a screen reader learns a
// row is pinned, since the pinned block has no header (docs/accessibility.md).
export function PinnedBadge() {
  return (
    <Icon
      as={Pin}
      className="size-3.5 shrink-0 text-muted-foreground"
      accessibilityLabel="Pinned"
    />
  );
}

// Badge only — the note text stays behind the (future) edit dialog (web's "View
// note" menu item, which needs it), web's rationale: an inline note would cost
// its line on every item, and most links have none.
//
// The MATCHED state is web's port, argument included (link-row-widgets.tsx): a
// note is the one field a query can name that has no read-only surface here, so
// without it an advanced `note` search shows items with no visible reason for
// being in the result. `hasPositiveNoteClause` is the shared derivation — a
// property of the query, not of the item, and false for a `none`-only clause
// (which matches by absence). Muted → full ink rather than a hue, since this
// theme's `--primary` sits next to `--foreground`; the label moves with the
// colour, since a colour alone is not a state for a screen reader
// (docs/accessibility.md).
//
// Unlike web there is no hover tooltip on the item — a touch surface has none —
// so the lit badge is the whole disclosure until the note editor lands.
export function NoteBadge() {
  const { query } = useLinksPage();
  const matched = hasPositiveNoteClause(query);

  return (
    <Icon
      as={StickyNote}
      className={cn('size-3.5 shrink-0', matched ? 'text-foreground' : 'text-muted-foreground')}
      accessibilityLabel={matched ? 'Note matches search' : 'Has note'}
    />
  );
}

// An empty pane is not one state, it's seven, and they want different words —
// bracemark-web's `_layouts/shared/layout-chrome.tsx` makes the argument and this
// is its port. "No links here yet." was true in all seven and useful in none: in
// Trash it reads as a fault, in a tag view it doesn't say how a link gets
// tagged, and on a fresh account — the one place this screen is guaranteed to be
// seen — it answers a question nobody asked instead of offering the one action
// available.
//
// So the copy is keyed off the same `selection` the topbar titles the view with,
// and only the views where adding a link actually lands HERE offer the add
// control (`cta`): a tag can't be assigned at creation from that button, and
// nothing is "added" to Trash or Archive, so those three explain the mechanism
// in a sentence instead of offering an action that wouldn't do what it says.
//
// The one divergence from web's copy is where a link comes FROM. Web's default
// list names "the browser extension and the mobile app" as the other ways in;
// on the phone the other way in is the SHARE SHEET, which is the single most
// useful thing a new user of this app can be told and is invisible until
// somebody says it (docs/share-sheet.md).
function emptyCopy(selection: Selection): {
  icon: LucideIcon;
  title: string;
  body: string;
  cta?: boolean;
} {
  // Says what the box searches, because a miss on a word the user knows is in
  // a NOTE otherwise reads as a lost note or broken search. Notes are reachable
  // only from the Plus editor's "Note contains" (docs/search.md). The wording is
  // the marketing site's /faq `link-note` answer verbatim, and there's no upsell
  // here: this line explains, it doesn't sell.
  if (selection.kind === 'none') {
    return {
      icon: SearchX,
      title: 'No links match',
      body: 'The search box matches titles and addresses. Try fewer or different words, or clear the search to see everything again.',
    };
  }
  if (selection.kind === 'tag') {
    return {
      icon: Hash,
      title: 'Nothing tagged yet',
      body: 'Links get this tag from their ⋯ menu, from the editor, or from bulk edit.',
    };
  }
  if (selection.kind === 'all') {
    return {
      icon: Layers,
      title: 'No links saved yet',
      body: 'Every link you save shows up here, whichever list it lives in.',
      cta: true,
    };
  }
  if (selection.id === TRASH_ID) {
    return {
      icon: Trash2,
      title: 'Trash is empty',
      body: 'Links you remove land here and stay until you delete them permanently.',
    };
  }
  if (selection.id === ARCHIVE_ID) {
    return {
      icon: Archive,
      title: 'Nothing archived',
      body: 'Archive a link when you are done with it — it leaves My List but stays saved.',
    };
  }
  if (selection.id === DEFAULT_LIST_ID) {
    return {
      icon: Inbox,
      title: 'No links yet',
      body: 'Save a link and it lands here. You can also share a page to Bracemark from any other app.',
      cta: true,
    };
  }
  return {
    icon: Folder,
    title: 'This list is empty',
    body: 'Add a link straight into it, or move links here from any other view.',
    cta: true,
  };
}

// Sized against the pane, not the window, and the sentence capped at `max-w-sm`
// so it keeps a readable measure on a tablet while still centring on a phone.
//
// A SCROLLER, though nothing in it scrolls — because of what it replaces. The
// pane swaps its FlashList for this (main.tsx), and the list was the search
// box's only way to put the keyboard down without submitting or leaving: its
// `on-drag` and its `"handled"` went with it, so a search that matched nothing
// left the keyboard up over a plain View with no gesture that reached it —
// return commits the box, ✕ and the toggle abandon the search. Carrying the
// list's keyboard pair here makes the empty pane answer the same two gestures,
// a tap and a drag, on both platforms — by different halves of the pair. On
// iOS a scroll view shorter than its frame still bounces, so the drag is a
// drag and `on-drag` answers it. Android's ScrollView never starts a drag it
// has no room to scroll, so `on-drag` cannot fire there; the gesture ends as a
// touch nothing claimed, and `"handled"` drops the keyboard on release, as it
// does for a tap (measured on the Pixel 8 AVD — docs/soft-keyboard.md,
// _dismissal_, 2). Neither prop is the spare.
//
// `grow` on the content container is what keeps the message centred in the
// pane, as `flex-1 justify-center` did on the View.
export function EmptyState({
  isLoading,
  variant = 'list',
  columns = 1,
}: {
  isLoading: boolean;
  variant?: 'list' | 'card';
  // The card grid's live column count, straight from the pane (main.tsx) — only
  // the skeleton reads it, and only in the card variant.
  columns?: number;
}) {
  const { selection } = useLinksPage();

  if (isLoading) return <LinksSkeleton variant={variant} columns={columns} />;

  const { icon, title, body, cta } = emptyCopy(selection);

  return (
    <ScrollView
      testID="links-empty"
      className="flex-1"
      contentContainerClassName="grow items-center justify-center gap-3 px-6 py-12"
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
    >
      <View className="size-11 items-center justify-center rounded-full bg-muted">
        <Icon as={icon} className="size-5 text-muted-foreground" />
      </View>
      <View className="gap-1">
        <Text className="text-center text-base font-medium">{title}</Text>
        <Text className="max-w-sm text-center text-sm text-muted-foreground">{body}</Text>
      </View>
      {/* No button here, unlike web's, and `cta` is what suppresses the LINE
          rather than a control: the add affordance on this screen is the FAB
          (add-link-fab.tsx), which is rendered at screen level and is therefore
          already on top of this state. A second Add button 40px from it would be
          two controls for one verb; a sentence pointing at the one that is there
          is the honest version. */}
      {cta && (
        <Text className="text-center text-xs text-muted-foreground">
          Tap + to add your first link.
        </Text>
      )}
    </ScrollView>
  );
}

// The first read, before any row exists. A skeleton in the shape of what's
// coming, not the word "Loading": the pane keeps its geometry, so the rows don't
// arrive as a jump, and a local-first read that resolves in 40ms flashes a
// silhouette of the list rather than a sentence the eye has to parse and
// discard. Mirrors each layout's real geometry closely enough to read as the
// same surface (the row's 64×40 thumbnail and two text lines; the card's 12:7
// banner over its text block, the ratio link-card.tsx gives the real one)
// without importing their measurements — a skeleton that drifts by a few pixels
// costs nothing, and this file has no business depending on the item renderers.
//
// It is STATIC, where web's bones pulse. `animate-pulse` is a CSS animation
// Uniwind has no native equivalent for, and the honest alternatives both cost
// more than the effect is worth here: a Reanimated loop would run a driver for a
// surface that is usually on screen for two frames, and a JS-timer opacity
// toggle would jank on exactly the low-end device where the read is slow enough
// for this to show at all. The silhouette is doing the work either way.
//
// The bones are ONE accessibility node carrying the label, not eleven empty
// boxes: `accessible` collapses the subtree and `aria-label` gives it the
// sentence the sighted user is spared. Web achieves the same with `aria-hidden`
// bones plus an `sr-only` status line — there is no `sr-only` on native, and
// collapsing the subtree is the platform's own idiom for it.
function Bone({ className }: { className?: string }) {
  return <View className={cn('rounded bg-muted', className)} />;
}

function LinksSkeleton({ variant, columns }: { variant: 'list' | 'card'; columns: number }) {
  // The options that change the shape outright — the card's cap and banner, the
  // list thumbnail (web's LinksSkeleton has why).
  const { card, list } = useSettings().layoutOptions;
  const cardMax = CARD_SIZE_WIDTHS[card.size].max;
  const bannerAspect = 1 / CARD_IMAGE_ASPECTS[card.imageHeight];
  // Three rows of whatever the grid is about to be, rather than a flat 6: at one
  // column six cards is two screens of bones nobody sees, and on a tablet six is
  // barely one row.
  const count = variant === 'card' ? columns * 3 : 8;

  return (
    <View className="flex-1 overflow-hidden">
      <View accessible aria-label="Loading links…" aria-live="polite">
        {variant === 'card' ? (
          <View className="flex-row flex-wrap p-2">
            {Array.from({ length: count }, (_, i) => (
              // The one measurement this file does take from the pane, because
              // guessing it is what a wrong skeleton looks like: the card grid
              // is one column until 648pt of outer width and two past it
              // (main.tsx), so any hardcoded fraction is wrong on one side of
              // that line — `w-1/2` drew half-width cards on every phone. A
              // percentage of the padded container is exactly main.tsx's
              // `paneWidth / numColumns` — same insets, same content padding —
              // with nothing to measure. `max-w-105 self-center` then mirrors
              // the real card's cap (link-card.tsx MAX_CARD_WIDTH).
              <View key={i} style={{ width: `${100 / columns}%` }} className="p-2">
                <View
                  style={{ maxWidth: cardMax }}
                  className="w-full self-center overflow-hidden rounded-lg border border-border"
                >
                  {card.fields.image && (
                    <View style={{ aspectRatio: bannerAspect }}>
                      <Bone className="h-full rounded-none" />
                    </View>
                  )}
                  <View className="gap-2 p-3">
                    <Bone className="h-3 w-16" />
                    <Bone className="h-3.5 w-full" />
                    <Bone className="h-3.5 w-2/3" />
                  </View>
                </View>
              </View>
            ))}
          </View>
        ) : (
          <View>
            {Array.from({ length: count }, (_, i) => (
              <View
                key={i}
                className="h-17.5 flex-row items-center gap-3 border-b border-border pr-2 pl-4"
              >
                {list.fields.image && <Bone className="h-10 w-16 shrink-0" />}
                <View className="min-w-0 flex-1 gap-2">
                  <Bone className="h-3.5 w-1/2" />
                  <Bone className="h-3 w-28" />
                </View>
              </View>
            ))}
          </View>
        )}
      </View>
    </View>
  );
}

// The "new updates" affordance — web's RefreshPill: floats over the list while
// a background sync's results are held back; pressing applies them and scrolls
// to top so the reorder lands where the user can see it.
export function RefreshPill({ show, onPress }: { show: boolean; onPress: () => void }) {
  if (!show) return null;

  return (
    // box-none so the strip passes touches through to the list; the pill
    // itself still receives its own.
    <View
      pointerEvents="box-none"
      className="absolute inset-x-0 top-2 z-10 flex-row justify-center"
    >
      <Pressable
        role="button"
        testID="links-refresh-pill"
        onPress={onPress}
        className="flex-row items-center gap-2 rounded-full bg-primary px-4 py-2 shadow-md"
      >
        <Icon as={RefreshCw} className="size-4 text-primary-foreground" />
        <Text className="text-sm font-medium text-primary-foreground">New updates</Text>
      </Pressable>
    </View>
  );
}

// Open state for an item-anchored overlay (the row menu, its Move-to dialog,
// the tag-overflow menu), reporting open/close into the hoisted engagement
// count (setMenuOpen) so a background sync won't repaint the item — moving or
// unmounting the trigger — while the overlay is open (web's useEngagedOpen,
// verbatim). Tracks its own open flag so an unmount-while-open (e.g. a layout
// switch) releases the count instead of leaking it and pinning `engaged` true
// forever; idempotent on repeated same-state calls — the count is shared, so a
// stray close must not decrement another overlay's increment. One divergence:
// @rn-primitives' dropdown Root is uncontrolled on native (no `open` prop), so
// menu callers pass only the handler to onOpenChange and ignore the returned
// state — it still exists for the callers that do control (the Move-to dialog).
export function useEngagedOpen(): [boolean, (open: boolean) => void] {
  const { setMenuOpen } = useLinksViewActions();
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  useEffect(
    () => () => {
      if (openRef.current) setMenuOpen(false);
    },
    [setMenuOpen],
  );
  const handleOpenChange = (nextOpen: boolean) => {
    if (openRef.current === nextOpen) return;
    openRef.current = nextOpen;
    setOpen(nextOpen);
    setMenuOpen(nextOpen);
  };
  return [open, handleOpenChange];
}

// Flatten the live tag tree into an id → name map (shared's `treeNameMap`),
// hoisted ONCE and passed to the items (web's useTagMap rationale: a per-item
// useTags would mount one live read per item; tag renames must repaint
// immediately, never wait behind the refresh pill).
export function useTagMap(): Map<string, string> {
  const tree = useTags();
  return useMemo(() => treeNameMap(tree), [tree]);
}

// The same for lists — the `listName` field's map, hoisted once for the same
// reasons (web's useListNameMap).
export function useListNameMap(): Map<string, string> {
  const tree = useLists();
  return useMemo(() => treeNameMap(tree), [tree]);
}

// The middle dot between a line's groups — web's MetaDot (link-row-widgets.tsx),
// which says why. Native has no container query, so the CALLER decides whether
// to render it: the row's address line from the row's width, as its date column
// does; the card's info line whenever both the list name and the date show.
// Hidden from the screen reader: punctuation for the eye, not part of the link's
// name.
export function MetaDot({ className }: { className: string }) {
  return (
    <Text
      aria-hidden
      importantForAccessibility="no"
      className={cn('shrink-0 text-muted-foreground', className)}
    >
      ·
    </Text>
  );
}

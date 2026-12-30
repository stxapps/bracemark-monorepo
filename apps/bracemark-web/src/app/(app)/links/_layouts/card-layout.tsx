'use client';

// Grid-of-previews layout. Virtualized by ROW (each virtual item is a row of
// `columns` cards, where `columns` tracks the container width) — the simplest way
// to virtualize a uniform grid: chunk the link list and lay each chunk out as a
// grid row.
//
// Row heights are MEASURED, not budgeted — list-layout.tsx carries the argument
// and this layout now follows it. It used to be the one web layout that budgeted,
// on the grounds that a card is stretched to its grid row, so a card's height is a
// property of the ROW rather than of the card. Cards are no longer stretched — each
// one sizes to its own content, so its border hugs it (`items-start` below) — but
// the measurement is untouched by that: a grid row is as tall as its tallest item
// either way, so the row still has ONE height to report, and the virtualizer reads
// it off the row element (`ref={virtualizer.measureElement}` + `data-index`, and no
// `height` in its style).
//
// What that buys: the card fits its CONTENT. A fixed budget had to reserve the
// second title line and the chip line on every card, including the many that use
// neither — and since the card is `overflow-hidden`, under-budgeting clipped
// silently while over-budgeting left dead space at the bottom of every card. It
// also had to be scaled by the root font size (useRootFontScale, now gone from
// this file) because it was a px number against an all-rem card. A measured row is
// simply correct at any root size, and it cannot disagree with what it painted.
//
// Two things keep a row settling in ONE pass rather than oscillating: the banner
// is a fixed ASPECT of the card's width (below), so a late image load can't
// reflow a measured row, and the chip strip is capped at the `tagLines` option and
// MEASURED before paint (LinkTagChips' layout effect), so its height is final by
// the time the row is.
//
// Every number below is at the DEFAULT options; the card size, the image height,
// title lines, tag lines and the fields move them (docs/link-layouts.md), and
// estimateCard says how.
//
// The card anatomy, top to bottom:
//
//   the banner  — LinkPreviewImage at the `imageHeight` option's ratio of the
//                 card's width (12:7, `tall`, by default — it scales with the
//                 column count instead of being pinned to one number), or none at
//                 all with the image off.
//   the meta line — favicon + host + the pinned/note badges + the ⋯ menu at the
//                 trailing edge. The host reads at `text-base`, the title's size —
//                 the relationship list-layout has at its own denser text-sm. The badges trail the host in all four layouts
//                 (list-layout.tsx has the argument: the host is bounded where the
//                 title is not, so this is the line with slack). The menu joins
//                 them here rather than floating over the banner: nothing covers
//                 the preview any more, and the trigger's 44px hit target expands
//                 into the card's own p-3 instead of into the grid gutter, where
//                 it used to sit 6px from the next card's edge.
//   the title   — `text-base`, clamped at the `titleLines` option (2). A card is
//                 the layout with the most room per link, so the title reads at
//                 body size here; the list row's text-sm answers to a different
//                 constraint (density).
//   the info    — the list name (`listName` option, off by default) and the date
//                 (`date` option, `none` by default) on ONE text-sm line under the
//                 title, a dot between them when both show: `🗀 Engineering · 5d`.
//                 The address line above carries no dot: a card is about a NARROW
//                 list row's width, and a narrow row's address line has none —
//                 the dots are a wide row's (list-layout.tsx).
//   the chips   — up to the `tagLines` option's lines (1), the same count
//                 bracemark-expo's strip draws, so both apps show the same chips.
//
// No line is budgeted for the link's note: an inline note would cost its line on
// the many cards that have none, so both layouts badge it (NoteBadge) and leave
// the text to hover and the row menu's "Edit note".

import { useEffect, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Folder } from 'lucide-react';

import { chipStripHeight, fitChips } from '@stxapps/react';
import {
  CARD_GRID_GAP,
  CARD_IMAGE_ASPECTS,
  CARD_SIZE_WIDTHS,
  cardColumns,
  type CardImageHeight,
  type CardOptions,
  type CardSize,
  displayUrl,
  hostFromText,
  openableUrl,
} from '@stxapps/shared';
import { type LinkView, useSettings } from '@stxapps/web-react';
import { useElementWidth } from '@stxapps/web-ui/hooks/use-element-size';

import { useLinksPage } from '../_contexts/page-provider';
import { useLinksViewState } from '../_contexts/view-state-provider';
import { RelativeTime } from './relative-time';
import {
  addressText,
  EmptyState,
  Favicon,
  hasKnownTags,
  KeptCopyBadge,
  type LinkLayoutProps,
  LinkPreviewImage,
  LinkRowMenu,
  LinkRowSelect,
  LinkTagChips,
  listNameFor,
  measureRowHeight,
  NoteBadge,
  PinnedBadge,
  RefreshPill,
  rowDate,
  SCROLL_TOP_THRESHOLD,
  ShowMore,
  TITLE_CLAMP,
  useListNameMap,
  useRemeasureHoldingAnchor,
  useReportDisplayedLinkPaths,
  useRestoreReturnRow,
  useRootScale,
  useScrolledFlag,
  useScrollTopOnQuery,
  useTagMap,
  WEB_CHIP_METRICS,
} from './shared';

// Column count tracks the scroll container's content width (below) rather than a
// fixed 3, so cards keep a comfortable width from the extension popup up to a
// wide monitor. The fit itself is `cardColumns` (@stxapps/shared), the one
// bracemark-expo's grid counts with too, from the card SIZE option's minimums and
// `CARD_GRID_GAP`, which the grid below spells as `gap-4`. Those are widths at a 16px
// root, and the text, the gap and the cap are all rem, so the pane is measured in the
// same units first (`useRootScale`, as the table does): in plain px a 24px default font
// kept three columns whose text had the room of a 245px card.
const DEFAULT_COLUMNS = 3;

// The other end of that range, and the reason each card is `mx-auto` inside its
// grid cell: a cell keeps growing until one more column fits, so it runs up to
// ~495px wide at one medium column (a pane just under 528) and ~457px at two (just
// under 964). A card that wide is mostly banner, over a title stranded on one long
// line; the size's `max` keeps a card a card, and the cell's leftover width
// becomes margin either side of it. Rendered by the class below; the number only
// feeds the estimates. FIXED maps, because Tailwind can't see a class name built at
// runtime.
const CARD_MAX_W: Record<CardSize, string> = {
  small: 'max-w-60', // 15rem = 240
  medium: 'max-w-105', // 26.25rem = 420
  large: 'max-w-150', // 37.5rem = 600
};

// The banner's height as a fraction of the card's width, per the `imageHeight`
// option. Only the estimates need it as a number (CARD_IMAGE_ASPECTS) — the class
// on the slot is what actually lays it out.
const CARD_ASPECT: Record<CardImageHeight, string> = {
  short: 'aspect-3/1',
  medium: 'aspect-2/1',
  tall: 'aspect-12/7',
};

// What a row's TEXT adds to its banner, for rows not yet measured. Both sit
// BETWEEN the two outcomes of the only thing they can't know — whether the title
// wraps to its second line — so the error cancels across a long list instead of
// accumulating in one direction:
//
//   meta line 32 (the ⋯ trigger's size-8 sets it, and while selecting the spacer
//                 that stands in for it) + gap-2 8 + title 24 or 48
//   + p-3 24 + the row's pb-4 16                      → 104 … 128
//   + one chip line 24 + the strip's pb-3 12          → 140 … 164
//
// so 116 untagged and 152 tagged at the defaults, the two constants this file
// used to carry. The options add whole parts: a title capped at N lines is
// guessed at (1 + N) / 2 of its 24px lines, the info line is gap-2 8 + 20, and a
// tag strip is as many lines as the shared chip-fit arithmetic expects at this
// card's width (@stxapps/react fitChips, the one bracemark-expo draws from). The
// meta line stays whatever the address does: the ⋯ trigger alone keeps it 32.
const META_LINE = 32 + 8;
const TITLE_LINE = 24;
// The info line — the list name and the date, sharing one: gap-2 8 + a text-sm 20.
const INFO_LINE = 8 + 20;
const CARD_PADDING = 24 + 16;
const STRIP_PADDING = 12;
// The strip's own inset (px-3) and the card's 1px border, both sides.
const STRIP_CHROME = 24 + 2;

function estimateCard(
  link: LinkView,
  options: CardOptions,
  tagsById: Map<string, string>,
  cardWidth: number,
  showsListName: boolean,
): number {
  const { fields } = options;
  let height = META_LINE + TITLE_LINE * ((1 + options.titleLines) / 2) + CARD_PADDING;
  if (fields.image) height += Math.round(cardWidth * CARD_IMAGE_ASPECTS[options.imageHeight]);
  if (showsListName || fields.date !== 'none') height += INFO_LINE;
  if (fields.tags && hasKnownTags(link, tagsById)) {
    const names = link.tagIds.flatMap((id) => tagsById.get(id) ?? []);
    const fit = fitChips(names, cardWidth - STRIP_CHROME, options.tagLines, 1, WEB_CHIP_METRICS);
    height += chipStripHeight(fit) + STRIP_PADDING;
  }
  return height;
}

export function CardLayout({
  links,
  sortOn,
  pinnedCount,
  hasMore,
  showMore,
  isLoading,
  hasPending,
  applyPending,
}: LinkLayoutProps) {
  // The scroll container as STATE (via a callback ref), not a RefObject: that's
  // what lets useElementWidth re-measure when the element mounts. It matters here
  // because the div is absent while EmptyState shows, so a RefObject would leave
  // the width stuck at 0 (→ DEFAULT_COLUMNS) after a 0→N links transition. The
  // virtualizer and scrollTo read the same node.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const { setScrolled, bulkEditing, selectedLinks, toggleSelected, selectRange } =
    useLinksViewState();
  const tagsById = useTagMap();
  const listNames = useListNameMap();
  const { selection } = useLinksPage();
  // This layout's display options (docs/link-layouts.md).
  const options = useSettings().layoutOptions.card;
  const { fields } = options;
  const { min: MIN_CARD_WIDTH, max: MAX_CARD_WIDTH } = CARD_SIZE_WIDTHS[options.size];
  // As many cards (plus gaps) as the content box holds, falling back to
  // `DEFAULT_COLUMNS` until the first measurement lands so there's no 1-column flash
  // on the initial paint (matches the prior fixed layout).
  const contentWidth = useElementWidth(scrollEl);
  // The box at a 16px root, the units every width and height in this file is written in.
  const rootScale = useRootScale();
  const gridWidth = contentWidth / rootScale;
  const columns = gridWidth > 0 ? cardColumns(gridWidth, options.size) : DEFAULT_COLUMNS;
  // The width one card actually renders at, in those units — the cell, capped by
  // `max-w-105` — which is what turns the banner's ASPECT into a number for the
  // estimate below.
  const cardWidth = Math.min(
    gridWidth > 0 ? (gridWidth - CARD_GRID_GAP * (columns - 1)) / columns : MIN_CARD_WIDTH,
    MAX_CARD_WIDTH,
  );
  const rowCount = Math.ceil(links.length / columns);

  useScrolledFlag(scrollEl);

  // ...and back to the top whenever the VIEW changes — this component stays
  // mounted across a sidebar pick, a committed search or a sort change, so
  // nothing else would (see the hook for why the offset can't just be left).
  useScrollTopOnQuery(() => scrollEl);

  const applyAndScrollTop = () => {
    applyPending();
    scrollEl?.scrollTo({ top: 0 });
  };

  const virtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollEl,
    // By the first link's PATH rather than the default index (list-layout.tsx's
    // reasoning): a measured height then follows its row across a search or a
    // re-sort instead of describing whichever links used to sit at that position.
    // A row is re-measured on mount anyway, so a row whose COMPANIONS changed
    // corrects itself; what this prevents is a stale height being trusted for a
    // row that never mounts.
    getItemKey: (index) => links[index * columns]?.path ?? index,
    // A row is as tall as its tallest card, so a row with any tagged link in it
    // carries the chip line. `hasKnownTags` is the chip strip's own render test —
    // a tag id the map can't resolve renders no chip, so it must not buy the
    // taller estimate here either.
    estimateSize: (index) => {
      const rowLinks = links.slice(index * columns, index * columns + columns);
      const height = Math.max(
        0,
        ...rowLinks.map((link) =>
          estimateCard(
            link,
            options,
            tagsById,
            cardWidth,
            listNameFor(link, fields.listName, listNames, selection) !== undefined,
          ),
        ),
      );
      // Back to real px, which is what the virtualizer places rows in.
      return height * rootScale;
    },
    overscan: 4,
    measureElement: measureRowHeight,
  });

  // Changing `columns` re-composes every row, so the cached measurements now
  // describe rows that no longer exist (three cards' worth of height on a row that
  // holds two). remeasureAll drops the cache wholesale and measures the mounted rows
  // again (a row whose size didn't change is never re-measured otherwise). Also covers the once-per-mount DEFAULT_COLUMNS → real
  // correction, and the banner-height change that comes with a new `cardWidth`.
  // And an option change, which reshapes rows that are already measured — keyed on
  // the options' VALUE, since the object is rebuilt whenever a settings file
  // re-emits. The link at the top of the grid stays where it is on screen through
  // the reset, in whichever row it lands after a column change (the hook says why
  // it otherwise jumps).
  const releaseHold = useRemeasureHoldingAnchor({
    virtualizer,
    getScrollElement: () => scrollEl,
    resetKey: JSON.stringify([columns, cardWidth, rootScale, options, scrollEl !== null]),
    links,
    firstLinkOfRow: (row) => row * columns,
    rowOfLink: (link) => Math.floor(link / columns),
  });

  // Virtual items are ROWS of `columns` cards, so the displayed LINK range is the first row's
  // first card through the last row's last card (the hook clamps the tail to `links.length`).
  const rows = virtualizer.getVirtualItems();
  useReportDisplayedLinkPaths(
    links,
    rows.length ? rows[0].index * columns : 0,
    rows.length ? rows[rows.length - 1].index * columns + columns - 1 : -1,
  );

  // Infinite scroll: grow the page automatically as the last ROW comes within
  // `overscan` of the viewport (virtual index counts rows, hence `rowCount`).
  // `ShowMore` below stays as the keyboard/AT fallback and the "there's more" cue.
  // `showMore` grows `limit` by a fixed step per call and `rows` is a fresh array
  // every render, so we gate on the loaded count: fire once per page, re-arm only
  // once the next page's rows actually land (`links.length` changes).
  const autoLoadedLengthRef = useRef(-1);
  useEffect(() => {
    if (!hasMore) return;
    const last = rows[rows.length - 1];
    if (last && last.index >= rowCount - 1 && autoLoadedLengthRef.current !== links.length) {
      autoLoadedLengthRef.current = links.length;
      showMore();
    }
  }, [rows, hasMore, rowCount, links.length, showMore]);

  // Coming back from the reader: page to the card it was opened from and put its row
  // in view, once (see the hook). Not before the width is measured — until then
  // `columns` is a guess, and the row index is columns-dependent. That same first
  // width also resets the measurements above, so a hold from that reset is still
  // pending when this scrolls; it is released first, or its second pass writes the
  // top row back over the restored one (the hook says why).
  useRestoreReturnRow({
    links,
    isLoading,
    hasMore,
    showMore,
    ready: scrollEl !== null && contentWidth > 0,
    getScrollElement: () => scrollEl,
    scrollToLink: (index) => {
      releaseHold();
      virtualizer.scrollToIndex(Math.floor(index / columns), { align: 'center' });
    },
  });

  if (links.length === 0) return <EmptyState isLoading={isLoading} variant="card" />;

  return (
    <div className="relative h-full">
      <RefreshPill show={hasPending} onClick={applyAndScrollTop} />
      <div
        ref={setScrollEl}
        // `scrollbar-gutter-stable` because this element's CONTENT WIDTH is read by
        // CODE — useElementWidth above measures the content box, which excludes the
        // scrollbar — and that number drives `columns` and `cardWidth`, which the
        // effect above turns into a wholesale `virtualizer.measure()`. So on a
        // classic-scrollbar platform a list that stops overflowing (a search
        // narrowed to a few hits, a short list, a bulk delete) widens this box by
        // 15px and can re-compose the whole grid at a different column count. That
        // is a re-layout, not a slide. list-layout.tsx carries the rest of the
        // note, including why both layouts must set this or neither.
        className="h-full scrollbar-gutter-stable overflow-y-auto p-4"
        onScroll={(e) => setScrolled(e.currentTarget.scrollTop > SCROLL_TOP_THRESHOLD)}
      >
        <div className="relative" style={{ height: virtualizer.getTotalSize() }}>
          {rows.map((virtualRow) => {
            const start = virtualRow.index * columns;
            const rowLinks = links.slice(start, start + columns);
            return (
              <div
                key={virtualRow.key}
                // The virtualizer MEASURES this element. `items-start` overrides the
                // grid's default stretch so each card is only as tall as its own
                // content: the row is still the height of its tallest card, so one
                // number still describes it, but the difference now falls OUTSIDE
                // the shorter cards as gutter instead of inside their borders as
                // dead space. Stretched, a card that used neither the title's second
                // line nor the chip strip enclosed up to ~60px of nothing while its
                // neighbour used both — and the border drew a box around it.
                // `data-index`
                // maps an observer entry back to a row (react-virtual's default
                // `indexAttribute`); the style deliberately carries no `height`,
                // which would be read back as the measurement and pin every row to
                // one shape. `pb-4` is the 16px row gutter, inside the measured box.
                ref={virtualizer.measureElement}
                data-index={virtualRow.index}
                className="absolute inset-x-0 grid items-start gap-4 pb-4"
                style={{
                  gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                  transform: `translateY(${virtualRow.start}px)`,
                }}
              >
                {rowLinks.map((link, cardIndex) => {
                  const index = start + cardIndex;
                  const pinned = index < pinnedCount;
                  // Needed twice below — as the card's text and as its tooltip.
                  const title = link.title || displayUrl(link.url);
                  const selected = bulkEditing && selectedLinks.has(link.path);
                  const address = addressText(link, fields.address);
                  const listName = listNameFor(link, fields.listName, listNames, selection);
                  const showNote = fields.note && !!link.note;
                  const showKept = fields.keptCopy && !!(link.readModeId || link.screenshotId);
                  const date = rowDate(link, fields.date, sortOn);
                  return (
                    <div
                      key={link.path}
                      // The card needs no `cursor-pointer` — the title anchor's
                      // overlay spans it, so the pointer is already everywhere the
                      // click is (list-layout has to spell it out; see there).
                      // `select-none` it does need, for the same reason: shift-click
                      // extends the browser's text selection from the last click, so
                      // range-selecting cards would drag highlight across their
                      // titles.
                      className={`relative mx-auto flex w-full ${CARD_MAX_W[options.size]} flex-col overflow-hidden rounded-lg border border-border ${
                        selected
                          ? 'bg-muted ring-1 ring-muted-foreground'
                          : 'hover:bg-muted/50 has-[a:active]:bg-muted'
                      } ${bulkEditing ? 'select-none' : ''}`}
                    >
                      {/* The selection checkbox floats over the banner's
                          top-leading corner rather than sitting in the meta
                          line's trailing slot — link-row-widgets.tsx carries the
                          why. `z-10` lifts it clear of the title anchor's
                          full-card overlay exactly as the meta line's islands do,
                          even though it PRECEDES the anchor in the DOM: a
                          positioned element with a z-index paints above the
                          z-auto ones whatever the order. First child, so it is
                          also the card's first tab stop, as it is in the list.

                          The wrapper is a bare positioner that shrink-wraps the
                          16px control — no size-8 box. It doesn't need to be one:
                          the checkbox carries its own invisible hit expansion
                          (`after:-inset-x-3 after:-inset-y-2` in ui/checkbox.tsx),
                          so the target is already ~40x32 whatever the visible box
                          says. What the wrapper DOES carry is `bg-background`,
                          because an unchecked checkbox is a 1px `border-input`
                          outline over a transparent middle — invisible against a
                          light photo. Opaque, at the checkbox's own 6px radius,
                          it reads as the control itself rather than as a plate
                          behind it; `shadow-sm` seats it on the image. Checked,
                          `bg-primary` covers the backing entirely.

                          `size-6`, where the list keeps the component's `size-4`.
                          A dense row reads at text-sm and a 16px box is a peer of
                          its type; a card's corner is a target floating over a
                          photograph with nothing beside it to set its scale, and
                          16px there is a speck. It also fixes the shape: the
                          component's radius is a flat `rounded-[6px]`, which at
                          16px is 37% of the side — filled with `bg-primary` on
                          check, that much curve reads as a DISC rather than as a
                          checkbox. The same 6px against 24 is 25%, an
                          unmistakable rounded square. The wrapper mirrors the
                          radius either way, so the backing can't show at the
                          corners. */}
                      {bulkEditing && (
                        <LinkRowSelect
                          link={link}
                          links={links}
                          className="absolute top-2 left-2 z-10 flex rounded-[6px] bg-background shadow-sm"
                          checkboxClassName="size-6"
                        />
                      )}
                      {fields.image && (
                        <LinkPreviewImage
                          link={link}
                          className={`${CARD_ASPECT[options.imageHeight]} w-full shrink-0`}
                          fallback="panel"
                        />
                      )}
                      <div className="flex min-w-0 flex-col gap-2 p-3">
                        <div className="flex items-center gap-2">
                          {/* text-base, the size the TITLE reads at — the same pairing
                              list-layout makes at its own text-sm. The host is the
                              second thing read, not a caption; it stays subordinate on
                              colour and weight rather than on size, and a card has MORE
                              room per link than a dense row, so a card can't be the
                              layout that shrinks it. It also puts the size-4 favicon at
                              list-layout's proportion — the mark matches the font size
                              there (14/14) as it does here (16/16). Free of the row
                              height either way: this line is the ⋯ trigger's 32px box,
                              and a 16px string's line box is 24, so the estimates above
                              don't move for it. */}
                          {address && (
                            <span className="flex min-w-0 items-center gap-2">
                              <Favicon host={hostFromText(link.url)} className="size-4 shrink-0" />
                              {/* `dir="ltr"`: an address reads left to right in every script. */}
                              <span dir="ltr" className="truncate text-base text-muted-foreground">
                                {address}
                              </span>
                            </span>
                          )}
                          {/* Both islands below are `relative z-10`, which is what
                              lifts them clear of the title anchor's full-card
                              overlay (see it below): the badges so the note's
                              `title` tooltip is reachable at all, the ⋯ menu so its
                              click lands on the button and not on the link.
                              Everything else on this line stays UNDER the overlay,
                              so a click on the host opens the link like the rest of
                              the card does. */}
                          {(pinned || showNote || showKept) && (
                            <span className="relative z-10 flex shrink-0 items-center gap-2">
                              {pinned && <PinnedBadge />}
                              {showNote && <NoteBadge note={link.note ?? ''} />}
                              {showKept && <KeptCopyBadge link={link} />}
                            </span>
                          )}
                          {/* While selecting, the slot holds a SPACER, not the
                              menu and not the checkbox. The menu can't stay: an
                              action that isn't offered in this mode shouldn't be
                              painted, and a disabled one would both announce as
                              "dimmed button" and swallow the click that should be
                              selecting the card (a disabled control dispatches
                              none, so nothing reaches the overlay) — the dead
                              region we removed, back in the one place a card is
                              busiest. Dropping the slot outright isn't free
                              either: this line's height IS the size-8 trigger
                              (see the estimates above), and the host would take
                              the freed width and push the badges up to 40px
                              right. So the space is reserved and nothing is put
                              in it — no height change, no reflow, nothing moves
                              on the line, and the card measures the same in both
                              modes so the virtualizer never re-measures on a mode
                              toggle. `aria-hidden` and no `z-10`: it is a gap, so
                              it must stay UNDER the overlay and a click there
                              selects the card like any other empty part of it. */}
                          {bulkEditing ? (
                            <span aria-hidden className="ml-auto size-8 shrink-0" />
                          ) : (
                            <span className="relative z-10 ml-auto flex shrink-0">
                              <LinkRowMenu
                                link={link}
                                pinned={pinned}
                                pinnedAbove={index > 0 && pinned ? links[index - 1] : undefined}
                                pinnedBelow={index < pinnedCount - 1 ? links[index + 1] : undefined}
                              />
                            </span>
                          )}
                        </div>
                        {/* One anchor for the whole card: `after:inset-0` stretches
                            an invisible overlay across the card (the card is the
                            `relative` ancestor), so a click anywhere that isn't one
                            of the islands above opens the link — which is how a
                            card grid is expected to behave, and how bracemark-expo's
                            card already behaves (its whole cell is one Pressable).
                            The buttons stay OUTSIDE the anchor in the DOM, which is
                            the rule they exist for (LinkRowMenu, and the chips
                            below); the overlay is what re-unites the two halves
                            visually. The clamp sits on the inner span, not on the
                            anchor: `line-clamp-2` is `-webkit-box`, and an
                            absolutely-positioned pseudo-element inside one is at
                            the mercy of the clamp's line counting.

                            `title` on the anchor discloses the full string that
                            line-clamp-2 hides past two lines (list-layout.tsx —
                            same reasoning, same pointer-only caveat). It answers
                            for the whole card now, since the overlay is what the
                            pointer is over. */}
                        <a
                          // Undefined for a url nothing can open (url/url.ts):
                          // the overlay stays for bulk edit, without a click
                          // that does nothing.
                          href={openableUrl(link.url)}
                          target="_blank"
                          rel="noreferrer"
                          title={title}
                          className="block after:absolute after:inset-0"
                          // In bulk-edit mode the card's click toggles selection
                          // instead of opening the link; shift-click extends a
                          // range over `links`. The overlay is what makes that the
                          // WHOLE card, so the mode's one gesture has no dead
                          // region to miss — list-layout carries the same rule on
                          // its row element, having no overlay to hang it on. The
                          // islands above stop their own clicks, and the chips
                          // below go inert and click through to here.
                          //
                          // Middle-click still opens the link — that is `auxclick`,
                          // which never reaches an onClick handler. Cmd/ctrl-click
                          // does NOT: it arrives as an ordinary click, and the
                          // unconditional preventDefault cancels the new-tab
                          // navigation, so it toggles like a plain click.
                          onClick={
                            bulkEditing
                              ? (e) => {
                                  e.preventDefault();
                                  if (e.shiftKey) selectRange(link, links);
                                  else toggleSelected(link);
                                }
                              : undefined
                          }
                        >
                          {/* `dir="auto"` and `wrap-anywhere` for the reasons on
                              list-layout.tsx's title. */}
                          <span
                            dir="auto"
                            className={`${TITLE_CLAMP[options.titleLines]} text-base font-medium wrap-anywhere`}
                          >
                            {title}
                          </span>
                        </a>
                        {/* THE INFO LINE: the list name and the date, under the title
                            they describe — `🗀 Engineering · 5d ago`. One line, not two:
                            both are text metadata about the link, so they share one
                            `text-sm` line (the date was a smaller text-xs line of its
                            own) and a dot sets them apart. Not on the address line: a
                            list name there took half a small card's width and left the
                            address "r…" (break-ui). Not below the tags: there it read as
                            a footer cut off from the title it describes, and cards in a
                            row aren't one height, so a footer wouldn't line up anyway.
                            The list name is the part that gives way — it truncates; the
                            date never does. Text, under the overlay, so a click opens
                            the link. */}
                        {(listName || date) && (
                          <span className="flex min-w-0 items-center gap-2 text-sm text-muted-foreground">
                            {listName && (
                              <span className="flex min-w-0 items-center gap-1">
                                <Folder className="size-3.5 shrink-0" aria-label="List" />
                                <span dir="auto" className="truncate">
                                  {listName}
                                </span>
                              </span>
                            )}
                            {listName && date && (
                              <span aria-hidden className="shrink-0">
                                ·
                              </span>
                            )}
                            {date && (
                              <RelativeTime
                                epochMs={date.epochMs}
                                verb={date.verb}
                                className="shrink-0 text-sm"
                              />
                            )}
                          </span>
                        )}
                      </div>
                      {/* The chips are buttons, so they sit outside the anchor as
                          the card's bottom block — and above its overlay, or they
                          would be unclickable. One line, LinkTagChips' default. In
                          bulk-edit mode the strip turns inert and pointer-
                          transparent, so this rectangle stops being a hole in the
                          card's selection target and a click here reaches the
                          overlay like the rest of the card. */}
                      {fields.tags && (
                        <LinkTagChips
                          link={link}
                          tagsById={tagsById}
                          maxLines={options.tagLines}
                          className="relative z-10 px-3 pb-3"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>
        <ShowMore hasMore={hasMore} showMore={showMore} />
      </div>
    </div>
  );
}

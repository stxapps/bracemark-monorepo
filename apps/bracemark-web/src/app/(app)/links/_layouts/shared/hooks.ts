'use client';

// Hooks shared by the link layouts and their row parts: the displayed-window
// reporter, the view-change scroll reset, the return-from-reader row restore, the
// re-measure that holds the top row in place, the tag id→name map, and the
// engagement-aware open state used by the row overlays (menu + tag overflow
// popover).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Virtualizer } from '@tanstack/react-virtual';
import { useSearchParams } from 'next/navigation';

import { linkIdOf, treeNameMap } from '@stxapps/shared';
import { type LinkView, useLinkPreviews, useLists, useTags } from '@stxapps/web-react';

import { useLinksPage } from '../../_contexts/page-provider';
import { useLinksViewState } from '../../_contexts/view-state-provider';

import { clearReturnRow, linksHrefOf, peekReturnRow } from '@/lib/links-return';

// How long the displayed window must hold still before we report it. Virtual scrolling moves
// the window every frame; debouncing to the trailing edge reports where the user SETTLES (and
// only those rows), not every transient window a fast scroll flew past.
const REPORT_SETTLE_MS = 300;

// Report the on-screen link window to the automatic-extraction loop (link-previews-provider), so
// it extracts what the user is actually looking at — the "displayed" set the provider drains
// (see `reportDisplayedLinkPaths`). Bounded to O(displayed) — a few dozen rows — no matter how
// far "show more" has grown `links`: reporting the whole loaded page instead would re-scan
// thousands of paths on every probe re-run (the provider's liveQuery fires on each store
// write). Each layout owns a virtualizer with its own geometry, so it resolves the displayed
// LINK index range itself and passes [startIndex, endIndex] (inclusive); this maps the range to
// paths, debounced to the scroll's trailing edge. MUST be called unconditionally before a
// layout's empty-state early return (hooks rule); an empty range (`endIndex < 0`) reports `[]`,
// which pauses the loop — matching `reportDisplayedLinkPaths`'s "no links shown" contract.
export function useReportDisplayedLinkPaths(
  links: LinkView[],
  startIndex: number,
  endIndex: number,
): void {
  const { reportDisplayedLinkPaths } = useLinkPreviews();

  useEffect(() => {
    const id = setTimeout(() => {
      const paths: string[] = [];
      for (let i = Math.max(0, startIndex); i <= endIndex && i < links.length; i++) {
        paths.push(links[i].path);
      }
      reportDisplayedLinkPaths(paths);
    }, REPORT_SETTLE_MS);

    return () => clearTimeout(id);
  }, [links, startIndex, endIndex, reportDisplayedLinkPaths]);
}

// Put the pane back at the top when the VIEW changes. Each layout owns its own
// scroll container, and a query change leaves that container's offset exactly
// where the previous view left it — so the hook lives here and both layouts call
// it, rather than each spelling the same effect.
//
// It is not cosmetic, and the bad case is worse than "you land mid-list".
// `useLinks` resets `limit` to PAGE_SIZE on the same change (a new query is a
// fresh page), so the new view is at most one page tall while the offset carries
// over from a view that may have been paged far deeper. Whenever that offset
// exceeds the new content height the browser clamps it to the maximum — landing
// the user at the BOTTOM of a list they never scrolled, which immediately
// satisfies both layouts' infinite-scroll effect and pages it further.
//
// Keyed on the `query` IDENTITY, not on `selection`: selection is the lossy
// single-axis projection, so it holds still across two different searches and
// doesn't move at all for a sort change — which reorders every row and makes the
// offset just as meaningless. This is the same trigger `use-links` resets `limit`
// on and `view-state-provider` exits bulk-edit on, reading the same stable
// per-view reference (page-provider memoizes it off the URL).
//
// The scroller arrives as a GETTER, matching the virtualizer's own
// `getScrollElement`: list-layout holds a RefObject and card-layout holds state,
// so neither is a value this hook could take as a dep. Read through a ref so the
// effect's deps stay honest without re-running on every render.
//
// `setScrolled(false)` rides along for the reason both layouts already reset it
// on mount: left true, a scroll position that no longer exists keeps `engaged`
// pinned and stages every background sync behind the refresh pill.
//
// The reset fires when the query changes, which is a tick BEFORE useLinks
// promotes the new page — so what shows for that tick is the top of the OLD list.
// That is the right way round: the alternative is the old list sitting at its old
// offset until the read lands.
export function useScrollTopOnQuery(getScrollElement: () => HTMLElement | null): void {
  const { query } = useLinksPage();
  const { setScrolled } = useLinksViewState();
  const getScrollElementRef = useRef(getScrollElement);
  getScrollElementRef.current = getScrollElement;
  const prevQueryRef = useRef(query);

  useEffect(() => {
    if (prevQueryRef.current === query) return;
    prevQueryRef.current = query;
    getScrollElementRef.current()?.scrollTo({ top: 0 });
    setScrolled(false);
  }, [query, setScrolled]);
}

// How far down still counts as "at the top" — a rubber-band or a sub-pixel offset is not
// someone reading further down.
export const SCROLL_TOP_THRESHOLD = 8;

// This layout owns the scroll position, so it owns the shared flag for as long as it is
// on screen, and clears it on the way out, so a layout switch doesn't leave it stuck true.
//
// READ off the scroller, not assumed false. A fresh mount is at the top either way, but
// an unlock after a relock shows the SAME scroller again, still where it was left
// (docs/locks.md, _a relock hides, and gives back_). Reset to false there, a sync would
// repaint the rows under someone halfway down the list.
//
// ⚠ Takes the ELEMENT, from state, and not a getter like the hooks around it. Hiding
// detaches refs too, so a layout that holds its scroller in state (the cards) is given back
// with `null` in it for one commit. Read once in that commit, the flag was false for good;
// as a dep, it is read again when the element is back.
export function useScrolledFlag(scrollElement: HTMLElement | null): void {
  const { setScrolled } = useLinksViewState();

  useEffect(() => {
    setScrolled((scrollElement?.scrollTop ?? 0) > SCROLL_TOP_THRESHOLD);
    return () => setScrolled(false);
  }, [scrollElement, setScrolled]);
}

// The most rows a restore will page in looking for its link. The row can be gone
// from the view it was opened from — trashed, moved to another list, deleted by a
// sync while the reader was open — and the only way to learn that is to run out of
// pages; this bounds what a lost cause costs (20 pages is 20 reads of an ever
// larger prefix) to a number nobody scrolls past by hand in one sitting.
const RESTORE_MAX_LINKS = 1000;

// Put the pane back on the row the reader was opened from, once, when the links
// page mounts for the return (✕ or Back). The route alone brings the view back at
// its top and its first page: the trip to `/read` unmounted the links tree, and the
// scroll offset and the "show more" depth lived in it. Expo does not need this —
// the reader is a card on the stack and the list under it never unmounts — which is
// why this is a web-only hook (docs/reader.md, _the web reader_).
//
// It keys on the LINK, not on an offset (lib/links-return.ts says why): the row is
// looked for in the loaded page, and while it is not there and more exist, the page
// grows — the same `showMore` the infinite-scroll effect calls, gated on the loaded
// count the same way so a render in between does not ask twice. When the row lands
// the layout scrolls it to the centre (`scrollToLink` takes the LINK index; the card
// layout turns that into its row) and the restore is over.
//
// It ends, and clears its record, in every case — found, not found (the view is out
// of pages, or past RESTORE_MAX_LINKS), or the user took the scroll first (a wheel,
// a touch, a key or a press on the pane): a jump that lands after the user has
// started scrolling is worse than no restore. A record for a DIFFERENT view is
// ignored and left alone — the view the user left may still be on its way back.
//
// `ready` is the layout saying its scroller is mounted and measured. The card layout
// cannot place a row before it has a column count, and the list layout has no
// scroller while its empty state shows; scrolling earlier lands on a guess.
//
// MUST be called unconditionally, before a layout's empty-state early return.
//
// The options are a named `interface`, not an inline type, for Next's TS plugin
// (docs/architecture.md, _client component props in bracemark-web_): it reads
// this exported function in a 'use client' file as a component and flags its
// function-typed options as unserializable props.
interface RestoreReturnRowOptions {
  links: LinkView[];
  isLoading: boolean;
  hasMore: boolean;
  showMore: () => void;
  ready: boolean;
  getScrollElement: () => HTMLElement | null;
  scrollToLink: (linkIndex: number) => void;
}

export function useRestoreReturnRow({
  links,
  isLoading,
  hasMore,
  showMore,
  ready,
  getScrollElement,
  scrollToLink,
}: RestoreReturnRowOptions): void {
  const href = linksHrefOf(useSearchParams().toString());
  // undefined: not read yet; null: nothing to restore here; string: the link id.
  const targetRef = useRef<string | null | undefined>(undefined);
  const doneRef = useRef(false);
  const askedAtLengthRef = useRef(-1);
  const latest = useRef({ getScrollElement, scrollToLink, showMore });
  latest.current = { getScrollElement, scrollToLink, showMore };

  useEffect(() => {
    if (doneRef.current) return;
    if (targetRef.current === undefined) targetRef.current = peekReturnRow(href) ?? null;
    const id = targetRef.current;
    if (id === null) {
      doneRef.current = true;
      return;
    }
    if (isLoading) return;

    const finish = () => {
      doneRef.current = true;
      clearReturnRow();
    };
    const index = links.findIndex((link) => linkIdOf(link) === id);
    if (index >= 0) {
      if (!ready) return;
      latest.current.scrollToLink(index);
      finish();
    } else if (hasMore && links.length < RESTORE_MAX_LINKS) {
      if (askedAtLengthRef.current !== links.length) {
        askedAtLengthRef.current = links.length;
        latest.current.showMore();
      }
    } else {
      finish();
    }
  }, [href, links, isLoading, hasMore, ready]);

  // The user taking the scroll ends it. Listens on the pane while a restore is
  // pending only; `capture` so a row's own handler stopping the event cannot hide it.
  useEffect(() => {
    if (!ready || doneRef.current) return;
    const element = latest.current.getScrollElement();
    if (!element) return;
    const abandon = () => {
      doneRef.current = true;
      clearReturnRow();
    };
    const events = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;
    for (const type of events) element.addEventListener(type, abandon, { capture: true });
    return () => {
      for (const type of events) element.removeEventListener(type, abandon, { capture: true });
    };
  }, [ready, links.length]);
}

// Flatten the live tag tree into an id → name map (shared's `treeNameMap`),
// hoisted ONCE per layout and passed to the rows (a per-row useTags would mount
// one liveQuery per virtual row). Live, so a rename repaints the chips
// immediately — tag names are deliberately NOT part of useLinks' staged snapshot:
// a rename isn't a row reorder, so it must never wait behind the refresh pill.
export function useTagMap(): Map<string, string> {
  const tree = useTags();
  return useMemo(() => treeNameMap(tree), [tree]);
}

// The same for lists — the `listName` field's id → name map (fields.ts,
// listNameFor). Hoisted once per layout for the same reason, and live for the same
// reason: a renamed list repaints every row that names it.
export function useListNameMap(): Map<string, string> {
  const tree = useLists();
  return useMemo(() => treeNameMap(tree), [tree]);
}

// Controlled open state for a row-anchored overlay (the row menu, the tag
// overflow popover), reporting open/close into the hoisted engagement count
// (setMenuOpen) so a background sync won't repaint the row — moving or
// unmounting the trigger — while the overlay is open; see view-state-provider.
// Tracks its own open flag so an unmount-while-open (e.g. a layout switch)
// releases the count instead of leaking it and pinning `engaged` true forever.
// Idempotent on repeated same-state calls — the count is shared, so a stray
// close must not decrement another overlay's increment.
//
// The setup takes the count back, because a relock runs the cleanup without an unmount:
// the overlay is hidden and comes back open (docs/locks.md, _a relock hides, and gives
// back_).
export function useEngagedOpen(): [boolean, (open: boolean) => void] {
  const { setMenuOpen } = useLinksViewState();
  const [open, setOpen] = useState(false);
  const openRef = useRef(false);
  useEffect(() => {
    if (openRef.current) setMenuOpen(true);
    return () => {
      if (openRef.current) setMenuOpen(false);
    };
  }, [setMenuOpen]);
  const handleOpenChange = (nextOpen: boolean) => {
    if (openRef.current === nextOpen) return;
    openRef.current = nextOpen;
    setOpen(nextOpen);
    setMenuOpen(nextOpen);
  };
  return [open, handleOpenChange];
}

// Drop a virtualizer's measured heights AND measure the mounted rows again.
// `measure()` alone only empties the cache: a row the ResizeObserver already
// measured is measured again only when its size CHANGES, so a mounted row whose
// height an option change didn't touch kept its estimate for good, and its
// neighbours were placed by that estimate — found by break-ui as rows overlapping
// by a title line, even right after a reload, because the reset also runs on mount,
// after the rows' first measurement. Re-measuring every mounted row (the
// `data-index` elements under `root`) puts the cache back on what is on screen.
//
// The `getTotalSize()` between the two is load-bearing (virtual-core 3.17):
// `measure()` empties the size cache but leaves the flat positions array it last
// computed, and `resizeItem` compares a new size against THAT — so a row measured
// straight after `measure()` matched its old measured size, counted as unchanged,
// and was never stored; the cache stayed empty and every row fell to its estimate.
// Reading the total first (the public reader of the measurements) rebuilds them
// from the estimates, so each real
// size registers as a change. (The card layout's reset on mount had the same hole
// before the options existed; it was a few px then, at one fixed card shape.)
export function remeasureAll(
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  root: Element | null,
): void {
  virtualizer.measure();
  virtualizer.getTotalSize();
  root?.querySelectorAll('[data-index]').forEach((el) => virtualizer.measureElement(el));
}

// remeasureAll whenever RESET_KEY changes, HOLDING THE ROW AT THE TOP OF THE LIST
// where it was on screen. A layout calls this instead of remeasureAll in an effect.
//
// remeasureAll puts every row that isn't mounted back at its ESTIMATE, and the
// estimates sit between a row's outcomes rather than on them. So every row above
// the viewport moves the top row by its own estimate error, and nothing moved
// `scrollTop` with them. Scrolled down a long list, the rows on screen jumped by
// the sum, in one frame: the render leg's anchor windows read 140 px for title
// lines 3 → 1 and 980 px for 1 → 3 on the list layout, 442 px on the card
// (docs/client-queries.md, _estimated vs. measured row heights_). The
// virtualizer's own scroll adjustment covers a row that RESIZES while it is
// mounted. It does not cover a cache dropped wholesale.
//
// So the hook keeps a SNAPSHOT, refreshed at every commit, of the first row wholly
// below the top edge: the path of its first link and its start in the geometry
// then on screen. A scroll between commits moves only the offset, so
// the snapshot stays true, and a resize always commits (`resizeItem` notifies). On
// a reset it takes the anchor's distance from the top edge out of that snapshot,
// re-measures, finds the same LINK in the new measurements and sets `scrollTop` so
// the distance is the same. By link, not row: a card grid that changed its
// column count recomposed every row, and `rowOfLink` maps the link to its new one.
//
// Five details are load-bearing:
//
//   - The offset the anchor's distance is taken against is read in RENDER, not in
//     the reset's effect. The new estimates move the range, rows mount in the same
//     commit, and each one's ref callback measures it at once (`measureElement`
//     sync-measures when not scrolling). `resizeItem` then corrects `scrollTop`
//     for those above the viewport, all before any layout effect of this
//     component runs. Read there, the offset was already 120 px off the snapshot's
//     geometry, and the hold kept the list at exactly that wrong place: the anchor
//     leg read 140 px for title lines 1 → 3 until this moved. A render that React
//     discards writes the same pre-commit value, so the write is harmless.
//   - Layout effects, so the jump never paints. The reset ran in a passive effect,
//     after the paint that showed the new content at the old positions.
//   - `scrollTop` is written directly, and `scrollOffset` with it, the way the
//     virtualizer's own adjustment does. `scrollToOffset` would start its reconcile
//     loop, which keeps re-scrolling to the target it was given for up to 5 s, and
//     fights every later adjustment the virtualizer makes for a row mounting above.
//     The eager `scrollOffset` is what the next render's range is computed from;
//     left at the old value, that render would draw rows around the old offset at
//     the new `scrollTop`.
//   - The hold runs twice: in the reset's commit, and again in the commit after it
//     (the re-render `measure()` asks for). The first `scrollTop` write is clamped
//     by the sized box the reset's commit drew, at the old total, so a target past
//     it lands only once the next commit has drawn the new total.
//   - A scroll the layout asks for itself beats the hold, so it calls the
//     returned `releaseHold` first. The hold restores a distance from the top
//     edge and knows nothing about the new place. The card layout's reader-return
//     restore (useRestoreReturnRow) runs in the passive effect of the same commit
//     as a reset — `ready` and `resetKey` both turn on the first measured width —
//     and `measure()`'s re-render flushes that effect before its own commit. So
//     the second hold landed on top of `scrollToIndex` and wrote the top row back.
//     The virtualizer's reconcile loop does not undo that: it scrolls again only
//     when its target MOVES. Nothing was ever painted at the row either. The
//     return just stayed at the top.
//
// Returns `releaseHold`: drop a hold still pending, before scrolling on purpose.
//
// A named `interface` for the same reason as RestoreReturnRowOptions.
interface RemeasureHoldingAnchorOptions {
  virtualizer: Virtualizer<HTMLDivElement, Element>;
  getScrollElement: () => HTMLElement | null;
  resetKey: string;
  links: readonly { path: string }[];
  // The index in `links` of row ROW's first link, and the row link LINK sits in —
  // the identity on the list, the column arithmetic on the card grid.
  firstLinkOfRow: (row: number) => number;
  rowOfLink: (link: number) => number;
}

export function useRemeasureHoldingAnchor({
  virtualizer,
  getScrollElement,
  resetKey,
  links,
  firstLinkOfRow,
  rowOfLink,
}: RemeasureHoldingAnchorOptions): () => void {
  // This render's values, for effects whose deps are the reset alone.
  const latest = useRef({ getScrollElement, links, firstLinkOfRow, rowOfLink });
  const snapshot = useRef<{ path: string; start: number } | null>(null);
  // What the next hold restores; `fresh` while it is the reset's own commit.
  const pending = useRef<{ path: string; delta: number; fresh: boolean } | null>(null);
  const releaseHold = useCallback(() => {
    pending.current = null;
  }, []);
  // The scroll offset as this render found it, before this commit's own
  // corrections (the first detail above).
  const offsetAtRender = useRef(0);
  offsetAtRender.current = virtualizer.scrollOffset ?? 0;

  // Declared first: the effects below read it in the same commit.
  useLayoutEffect(() => {
    latest.current = { getScrollElement, links, firstLinkOfRow, rowOfLink };
  });

  useLayoutEffect(() => {
    const anchor = snapshot.current;
    const offset = offsetAtRender.current;
    remeasureAll(virtualizer, latest.current.getScrollElement());
    if (!anchor) return;
    pending.current = { path: anchor.path, delta: anchor.start - offset, fresh: true };
    holdAnchor(virtualizer, latest.current, pending.current);
  }, [virtualizer, resetKey]);

  // Every commit, after the reset above: the second hold, then the snapshot of the
  // geometry this commit leaves on screen.
  useLayoutEffect(() => {
    const hold = pending.current;
    if (hold?.fresh) hold.fresh = false;
    else if (hold) {
      holdAnchor(virtualizer, latest.current, hold);
      pending.current = null;
    }
    // The first row WHOLLY below the top edge, not the one the edge cuts: held, the
    // cut row's own change of height (its tag strip going, a card losing its banner)
    // moved every row under it — 36 px for Tags off, 186 px for a card's image off.
    // Its change is absorbed above the edge instead, where nobody is reading.
    const offset = virtualizer.scrollOffset ?? 0;
    let item = virtualizer.getVirtualItemForOffset(offset);
    if (item && item.start < offset) item = virtualizer.measurementsCache[item.index + 1] ?? item;
    const path = item && latest.current.links[latest.current.firstLinkOfRow(item.index)]?.path;
    snapshot.current = item && path ? { path, start: item.start } : null;
  });

  return releaseHold;
}

// Put HOLD's link back at its distance from the top edge, in the measurements now
// in force. A link that left the list (a sync took it) holds nothing.
function holdAnchor(
  virtualizer: Virtualizer<HTMLDivElement, Element>,
  current: {
    getScrollElement: () => HTMLElement | null;
    links: readonly { path: string }[];
    rowOfLink: (link: number) => number;
  },
  hold: { path: string; delta: number },
): void {
  const scrollEl = current.getScrollElement();
  const link = current.links.findIndex((candidate) => candidate.path === hold.path);
  if (!scrollEl || link < 0) return;
  // `getTotalSize()` brings the public `measurementsCache` up to date first
  // (`getMeasurements` itself is private).
  virtualizer.getTotalSize();
  const item = virtualizer.measurementsCache[current.rowOfLink(link)];
  if (!item) return;
  const target = Math.max(0, item.start - hold.delta);
  virtualizer.scrollOffset = target;
  if (Math.abs(scrollEl.scrollTop - target) >= 1) scrollEl.scrollTop = target;
}

// A measured row's height, rounded UP. The default reading rounds to the nearest
// pixel, and a card whose banner is an aspect ratio of its width is a fractional
// height, so rounding down placed the next row up to a pixel into it — and across a
// few rows break-ui measured 1–2px of overlap. Up, a row only ever gains a fraction
// of a pixel of gutter.
export const measureRowHeight = (el: Element): number =>
  Math.ceil(el.getBoundingClientRect().height);

// The root font size in force, as a scale of the 16px the table's and the card grid's
// widths are written at (TABLE_COLUMNS, TABLE_MIN_PANE_WIDTH, CARD_SIZE_WIDTHS). The
// card grid divides its pane by it before counting columns. The table's row height is
// 2.75rem of it; its column widths, the title's minimum and the narrowest pane
// that shows it at all scale with it too — px widths held "blog.exampl…" under a
// 24px default font, and kept columns the text no longer fit (break-ui). Read once
// after mount: 1 on the server and the first paint.
export function useRootScale(): number {
  const [scale, setScale] = useState(1);
  useEffect(() => {
    const root = parseFloat(getComputedStyle(document.documentElement).fontSize);
    if (Number.isFinite(root) && root > 0) setScale(root / 16);
  }, []);
  return scale;
}

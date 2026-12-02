// Reactive, paginated read of the link library for the links screen — the expo
// port of bracemark-web's `(app)/links/_hooks/use-links.ts` (canonical doc: the
// staged repaint — `live` keeps flowing, a held `displayed` snapshot renders,
// promotion rules, the localWriteNonce grace window, why suppression lives at
// the read edge and not in page-provider). Divergences here:
//
//  - The live read is expo-react's useLiveRead over expo-sqlite's change
//    listener (readLinks touches `items` + the tag junction) instead of Dexie's
//    useLiveQuery.
//
// The promotion decision runs during RENDER on both platforms — see web for why
// an effect cannot make it without flashing the refresh pill.

import { useEffect, useMemo, useRef, useState } from 'react';

import {
  excludeLists,
  type LinkItem,
  type LinksResult,
  type LinkView,
  type LinkViewFields,
  noteViewChanged,
  noteViewShown,
  readLinks,
  useLiveRead,
  useLocks,
  useSync,
} from '@stxapps/expo-react';
import { TRASH_ID } from '@stxapps/shared';

import { useLinksPage } from './page-provider';
import { useLinksViewState } from './view-state-provider';

const PAGE_SIZE = 50;

// How long after a local edit incoming results still apply eagerly — covers
// both re-runs the edit triggers (optimistic write, then its sync cycle).
const LOCAL_WRITE_GRACE_MS = 1500;

type ObservedLinks = LinksResult & { localWriteNonce: number; viewId: number };

// Web's UseLinksResult, verbatim — see there for each field's contract.
export interface UseLinksResult {
  links: LinkItem[];
  // Which view `links` belongs to — it moves in the commit that shows the new
  // view's rows, not the one that asks for them. No web twin: it exists for
  // FlashList's anchor, see the note above `keyExtractor` in main.tsx.
  viewId: number;
  pinnedCount: number;
  total?: number;
  hasMore: boolean;
  showMore: () => void;
  isLoading: boolean;
  hasPending: boolean;
  applyPending: () => void;
}

// A cheap fingerprint of the page's ROWS: equal iff the same links, at the same
// versions, in the same order (a write to an unrelated record still re-fires the
// live read; don't light the pill for it). Deliberately blind to the fields the
// extraction join adds (title, image): an equal signature over a different result
// means only those moved, which promotes even while engaged (below).
function signatureOf(result: LinksResult): string {
  const rows = result.links.map((link) => `${link.path}:${link.updatedAt}`).join('|');
  return `${rows}#${result.pinnedCount}/${result.total ?? '?'}/${result.hasMore}`;
}

// The fields the read edge's extraction join adds to a row (`toView` in
// expo-react's queries.ts): what a preview landing changes. The `satisfies` makes
// a joined field added there a type error here until it is listed.
const PREVIEW_FIELDS = {
  title: true,
  imageId: true,
  readModeId: true,
  pageCopyId: true,
  screenshotId: true,
} satisfies Record<keyof LinkViewFields, true>;

function samePreview(a: LinkView, b: LinkView): boolean {
  return (Object.keys(PREVIEW_FIELDS) as (keyof LinkViewFields)[]).every(
    (field) => a[field] === b[field],
  );
}

// Whether any row's preview fields differ between two results whose signatures
// match (so row i is the same link at the same version in both).
function previewsMoved(held: LinksResult, next: LinksResult): boolean {
  return next.links.some((link, i) => link !== held.links[i] && !samePreview(link, held.links[i]));
}

// Whether a re-read answered exactly what is held, row for row. Identity is the
// right test for the rows: readLinks shares a link whose records didn't change
// (expo-react queries.ts, `viewOf`), so an equal page is the same objects. The
// page identity (`query`, `limit`) and `localWriteNonce` are compared too, as
// the promotion below reads them. Keeping the held object is what stops a write
// to some other record — each preview image landing is one — from handing
// FlashList a new `data` array and every mounted cell a new `extraData`.
function sameObservedLinks(held: ObservedLinks, next: ObservedLinks): boolean {
  return (
    held.query === next.query &&
    held.limit === next.limit &&
    held.localWriteNonce === next.localWriteNonce &&
    held.viewId === next.viewId &&
    held.pinnedCount === next.pinnedCount &&
    held.total === next.total &&
    held.hasMore === next.hasMore &&
    held.links.length === next.links.length &&
    held.links.every((link, i) => link === next.links[i])
  );
}

export function useLinks(): UseLinksResult {
  const { query: urlQuery } = useLinksPage();
  const { localWriteNonce } = useSync();
  const { engaged } = useLinksViewState();
  const { lockedListIds } = useLocks();
  const [limit, setLimit] = useState(PAGE_SIZE);

  // The list ids the reads suppress, for two independent reasons (web
  // use-links's rationale, verbatim — see there): LOCKS — lock-provider's
  // coverage set (descendants included), ALWAYS; this is the lock's
  // enforcement EDGE, so every read path (Show All, tag views, search)
  // excludes a locked list's links, and no query can opt out. TRASH — unless
  // the query ASKS for it (Trash is a destination you visit, not content that
  // resurfaces in browse/search). `lockedListIds` is identity-stable from
  // lock-provider's memo, so this memo is stable per URL.
  const suppressedListIds = useMemo(() => {
    if (urlQuery.lists.any.includes(TRASH_ID)) return lockedListIds;
    return new Set([...lockedListIds, TRASH_ID]);
  }, [urlQuery, lockedListIds]);

  // The query the reads actually run — `excludeLists` shapes the exclusion to
  // preserve the single-list fast path (see shared link-query.ts). Memoized so
  // its identity is stable: it changes only when the URL or the suppressed set
  // changes, and `excludeLists` returns the SAME reference when there's nothing
  // to exclude.
  const query = useMemo(
    () => excludeLists(urlQuery, suppressedListIds),
    [urlQuery, suppressedListIds],
  );

  // Reset pagination when the view changes — state adjusted DURING render so
  // `limit` is corrected before the live read below reads it (web's rationale).
  const [queryForLimit, setQueryForLimit] = useState(query);
  if (query !== queryForLimit) {
    setQueryForLimit(query);
    setLimit(PAGE_SIZE);
  }

  // Counts the VIEWS this pane has shown, for `viewId`. Off the URL's query, not
  // the `query` above: a list locking or unlocking changes that one too, and it
  // is the same view with a row or two gone, so the reader keeps their place.
  const [view, setView] = useState({ query: urlQuery, id: 0 });
  if (urlQuery !== view.query) {
    setView({ query: urlQuery, id: view.id + 1 });
    // The measurement probe's search timing (expo-react lib/stall-probe.ts): a
    // no-op unless the bundle carries the probe. Here, in render, because this
    // is the first code to see the new query; a render React throws away calls
    // it again with the same id, which only moves the start a render later.
    noteViewChanged(view.id + 1);
  }

  // The always-current result. Kept flowing; we choose WHEN to show it.
  const writeNonceRef = useRef(localWriteNonce);
  writeNonceRef.current = localWriteNonce;
  const live = useLiveRead(
    async (): Promise<ObservedLinks> => {
      // Capture BEFORE the read: an older in-flight result cannot acknowledge
      // a write that happened while it was awaiting the database.
      const readNonce = writeNonceRef.current;
      return { ...(await readLinks(query, limit)), localWriteNonce: readNonce, viewId: view.id };
    },
    [query, limit],
    ['items', 'item_tag_ids'],
    sameObservedLinks,
  );
  const liveRef = useRef(live);
  liveRef.current = live;

  // What's actually rendered — a snapshot promoted from `live`.
  const [displayed, setDisplayed] = useState<ObservedLinks>();

  // Local-edit grace, opened DURING RENDER off the nonce — web's rationale
  // (either order is possible: the nonce bump is synchronous after the write, the
  // live re-run is not, and a multi-write op can put a re-run first).
  const [writeGrace, setWriteGrace] = useState({ nonce: localWriteNonce, until: 0 });
  let graceUntil = writeGrace.until;
  if (writeGrace.nonce !== localWriteNonce) {
    graceUntil = Date.now() + LOCAL_WRITE_GRACE_MS;
    setWriteGrace({ nonce: localWriteNonce, until: graceUntil });
  }

  // Above the promotion, which reads them. Recomputed on the re-render a promotion
  // triggers, since they are memoized on the objects, not on this render.
  const liveSig = useMemo(() => (live ? signatureOf(live) : undefined), [live]);
  const displayedSig = useMemo(() => (displayed ? signatureOf(displayed) : undefined), [displayed]);

  // Promotion: first paint, the user's own query/limit change (page identity
  // read off the result's echoed `query`/`limit`), an unacknowledged local edit,
  // the local-edit grace window, or idle. Decided DURING RENDER
  // for web's reason too: `hasPending` is derived from `displayed`, so promoting
  // in an effect commits a frame that still reports it true and the refresh pill
  // flashes on every local edit.
  if (live !== undefined && live !== displayed) {
    const liveReflectsCurrentPage = live.query === query && live.limit === limit;
    const pageChanged =
      displayed === undefined || displayed.query !== live.query || displayed.limit !== live.limit;

    const promoteNow =
      displayed === undefined || // first paint
      (liveReflectsCurrentPage && pageChanged) || // navigation / show more — once the new page arrives
      // Holds flush every 2 s and hidden screens can pause indefinitely. Keep
      // an edit pending until a read actually observes its nonce; elapsed time
      // alone must never strand the user's own edit behind the refresh pill.
      (liveReflectsCurrentPage && live.localWriteNonce > displayed.localWriteNonce) ||
      graceUntil > Date.now() || // this device just edited
      // Same rows in the same order, and a preview moved on one — a title or image
      // landing from an extraction. Nothing to disturb: no row moves, appears or
      // unmounts, so it applies even while engaged (docs/client-queries.md, _the
      // staged snapshot rule_). Held, it showed a bare url until the reader scrolled
      // back to the top or paged, and lit no pill, as the signature ignores these
      // fields.
      (liveSig === displayedSig && previewsMoved(displayed, live)) ||
      !engaged; // idle: nothing to disturb

    if (promoteNow) setDisplayed(live);
    // else: hold — `displayed` stays put and `hasPending` lights the pill.
  }

  const hasPending =
    liveSig !== undefined && displayedSig !== undefined && liveSig !== displayedSig;

  // The probe's other half: the commit that shows the view's first rows.
  const shownViewId = displayed?.viewId;
  useEffect(() => {
    if (shownViewId !== undefined) noteViewShown(shownViewId);
  }, [shownViewId]);

  return {
    links: displayed?.links ?? [],
    viewId: displayed?.viewId ?? 0,
    pinnedCount: displayed?.pinnedCount ?? 0,
    total: displayed?.total,
    hasMore: displayed?.hasMore ?? false,
    showMore: () => setLimit((value) => value + PAGE_SIZE),
    isLoading: displayed === undefined,
    hasPending,
    applyPending: () => {
      if (liveRef.current !== undefined) setDisplayed(liveRef.current);
    },
  };
}

// The display row both read edges hand the UI — the join that builds it, the
// strip that undoes it — and the comparisons both links screens make over a page
// of them. Written once here because the two platforms' read layers (web-react
// and expo-react data/queries.ts) build the same row by the same join, their
// write edges (mutations.ts) strip it the same way, and the two links hooks
// (bracemark-web `_hooks/use-links.ts`, bracemark-expo
// `features/links/use-links.ts`) make the same staged-repaint decision over it —
// the copies used to be kept equal only by comments.

import type { Extraction } from './entities';
import { extractedTitle } from './extraction';
import type { LinkItem } from './items';
import type { LinkQuery } from './link-query';

// A link row resolved for DISPLAY: the user-authored link joined with its
// machine-derived `extractions/{id}.enc` (the writer-split — docs/link-extraction.md).
// The UI reads these resolved fields. `title`/`imageId` apply the override-wins rule
// (`customTitle ?? extraction.title`, `customImageId ?? extraction.imageId`); the heavy
// refs come straight from the extraction. A link with no extraction yet resolves
// `title`/`imageId` to `customTitle`/`customImageId` (or `undefined` → the view falls
// back to the URL host). `toLinkView` builds it.
export interface LinkViewFields {
  title?: string;
  imageId?: string;
  readModeId?: string;
  pageCopyId?: string;
  screenshotId?: string;
}
export type LinkView = LinkItem & LinkViewFields;

// One page of results. `total` is the exact match count ONLY when it's a cheap
// index count (a plain browse view); it's `undefined` once any predicate runs in
// JS (text words — they can't be counted without decoding the whole match set),
// so the UI shows a non-exact count under search. `hasMore` is always known (the
// query fetches one past the page to detect it).
export interface LinksResult {
  // Pinned matching links FIRST (in pin-rank order), then the page of the rest.
  // Display-resolved (link joined with its extraction — see LinkView).
  links: LinkView[];
  // How many leading entries of `links` are pinned — the boundary the UI draws its
  // pinned section / "move up·down" affordances at. The pinned segment is always
  // returned whole (pins are few); `limit`/"show more" pages only the rest.
  pinnedCount: number;
  total?: number;
  hasMore: boolean;
  // The page identity this result was computed for — the exact `query`/`limit`
  // passed to `readLinks`, echoed back so a reader can tell whether a result
  // reflects the page it currently wants vs. a stale one from before a query/limit
  // change (a live read returns the previous result for one render after its deps
  // change). See use-links.ts.
  query: LinkQuery;
  limit: number;
}

// The keys the display join ADDS, as a value — the one list `toLinkItem` strips
// by and `previewsMoved` compares, and the reason `LinkViewFields` is a named type
// rather than an inline literal. Proximity to `toLinkView` would only be a
// convention; this is a rule the compiler keeps: `satisfies` rejects a typo or a
// key the join doesn't add, and `Record` over `keyof LinkViewFields` rejects a
// MISSING one — so a new joined field cannot be introduced without the strip and
// the comparison learning about it.
export const LINK_VIEW_FIELDS = {
  title: true,
  imageId: true,
  readModeId: true,
  pageCopyId: true,
  screenshotId: true,
} satisfies Record<keyof LinkViewFields, true>;

// The title a link SHOWS: the user's override, else the extracted one — unless that is a
// sign-in or bot page's (`extractedTitle`), which counts as none. One rule
// for the row (`toLinkView`) and for what a title or basic search matches against
// (link-match.ts), so a search always runs over the title on screen. `undefined`
// when there is neither — the view falls back to the URL host, a search to an
// empty haystack.
export function resolvedLinkTitle(
  link: Pick<LinkItem, 'url' | 'customTitle'>,
  extraction: Pick<Extraction, 'title' | 'imageId'> | null | undefined,
): string | undefined {
  return link.customTitle ?? extractedTitle(link.url, extraction);
}

// Resolve one link + its (optional) extraction into the display row the UI
// renders — the override-wins join (`customTitle ?? extraction.title`, etc.).
// Both read edges call it per row (expo memoizes it on the identity of its two
// inputs — expo-react queries.ts, `viewOf`).
export function toLinkView(link: LinkItem, extraction: Extraction | undefined): LinkView {
  return {
    ...link,
    title: resolvedLinkTitle(link, extraction),
    imageId: link.customImageId ?? extraction?.imageId,
    readModeId: extraction?.readModeId,
    pageCopyId: extraction?.pageCopyId,
    screenshotId: extraction?.screenshotId,
  };
}

// The inverse of toLinkView: drop the fields the JOIN adds, so a row snapshot can
// go back to the write edge as a stored link. Every UI call site hands a
// `LinkView` to a mutation whose signature says `LinkItem` — the two are
// assignable, so TypeScript cannot catch it — and `links/{id}.enc` must never
// carry an extraction-owned key. Nothing would report it if one did:
// `linkSchema` is a `looseObject`, so an unknown field is PRESERVED (that is what
// lets a newer client's field round-trip through an older one), the projector
// indexes none of these names, and the read edge overwrites every one in
// `toLinkView` — so the junk is invisible locally while being encrypted and
// pushed to every device, and re-spread by every later write of that link. It
// would also squat on names a future `linkSchema` could claim; `title` in
// particular lived in this namespace before the writer-split
// (docs/link-extraction.md).
//
// Lives HERE, beside `toLinkView` and LINK_VIEW_FIELDS, so the lists of names
// cannot drift, and is applied at both write edges (mutations.ts writeLink /
// bulkWriteLinks) rather than per caller, so the rule holds for every writer
// including share-store's.
export function toLinkItem(link: LinkItem): LinkItem {
  const item = { ...link } as Record<string, unknown>;
  for (const field of Object.keys(LINK_VIEW_FIELDS)) delete item[field];
  return item as LinkItem;
}

// A cheap fingerprint of a page's ROWS: equal iff the same links, at the same
// versions, in the same order. Lets the links hook tell a real update from a
// re-run that returns identical rows — a write to an unrelated record (or another
// list) still re-fires the live read, and that must not light the refresh pill.
// Deliberately blind to LINK_VIEW_FIELDS: an equal signature over a different
// result means only those moved, which promotes even while engaged
// (previewsMoved; docs/client-queries.md, _the staged snapshot rule_).
export function linksSignature(result: LinksResult): string {
  const rows = result.links.map((link) => `${link.path}:${link.updatedAt}`).join('|');
  return `${rows}#${result.pinnedCount}/${result.total ?? '?'}/${result.hasMore}`;
}

function samePreview(a: LinkView, b: LinkView): boolean {
  return (Object.keys(LINK_VIEW_FIELDS) as (keyof LinkViewFields)[]).every(
    (field) => a[field] === b[field],
  );
}

// Whether any row's joined fields differ between two results whose signatures
// match (so row i is the same link at the same version in both) — a title or
// image landing from an extraction. The field comparison, not identity alone,
// is what matters on web: Dexie's `readLinks` builds new row objects on every
// re-run, so "a different object" would repaint the list for every unrelated
// write while scrolled.
export function previewsMoved(held: LinksResult, next: LinksResult): boolean {
  return next.links.some((link, i) => link !== held.links[i] && !samePreview(link, held.links[i]));
}

// The rows a held page may still SHOW once the lock set has moved on. The links
// hooks render a `displayed` snapshot and replace it only when a read for the
// current query lands (the staged snapshot rule) — but a list that locks while
// its rows are on screen must not wait for that read: the expo app relocks after
// a minute in the background precisely for a phone someone else may now be
// holding, and a search's read can take seconds there. So the hooks pass every
// page they render through this, with lock-provider's coverage set (descendants
// included), and the read edge's exclusion (`excludeLists`) only has to catch up.
//
// Removing is the only thing it does, so it can never show a row the snapshot
// didn't hold. Nothing locked, or nothing to remove, returns the page's own
// `links` array — the identity the virtualized lists key their data on. A
// removed row drops `total` to unknown (the page's exact count included it, and
// rows past the page may go too) and `pinnedCount` by the pinned rows removed.
export function withoutLockedRows<L extends { listId: string }>(
  page: { links: L[]; pinnedCount: number; total?: number },
  lockedListIds: ReadonlySet<string>,
): { links: L[]; pinnedCount: number; total?: number } {
  if (lockedListIds.size === 0) return page;
  let pinnedCount = page.pinnedCount;
  const links = page.links.filter((link, i) => {
    if (!lockedListIds.has(link.listId)) return true;
    if (i < page.pinnedCount) pinnedCount -= 1;
    return false;
  });
  if (links.length === page.links.length) return page;
  return { links, pinnedCount, total: undefined };
}

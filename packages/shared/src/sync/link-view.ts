// The display row both read edges hand the UI, and the comparisons both links
// screens make over a page of them. Written once here because the two platforms'
// read layers (web-react and expo-react data/queries.ts) build the same row by
// the same join, and the two links hooks (bracemark-web `_hooks/use-links.ts`,
// bracemark-expo `features/links/use-links.ts`) make the same staged-repaint
// decision over it — the copies used to be kept equal only by comments.

import type { LinkItem } from './items';
import type { LinkQuery } from './link-query';

// A link row resolved for DISPLAY: the user-authored link joined with its
// machine-derived `extractions/{id}.enc` (the writer-split — docs/link-extraction.md).
// The UI reads these resolved fields. `title`/`imageId` apply the override-wins rule
// (`customTitle ?? extraction.title`, `customImageId ?? extraction.imageId`); the heavy
// refs come straight from the extraction. A link with no extraction yet resolves
// `title`/`imageId` to `customTitle`/`customImageId` (or `undefined` → the view falls
// back to the URL host). Each platform's `toView` builds it.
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

// The keys the display join ADDS, as a value — the one list both platforms'
// `toItem` strip by and `previewsMoved` compares, and the reason `LinkViewFields`
// is a named type rather than an inline literal. This is a rule the compiler
// keeps: `satisfies` rejects a typo or a key the join doesn't add, and `Record`
// over `keyof LinkViewFields` rejects a MISSING one — so a new joined field
// cannot be introduced without the strip and the comparison learning about it.
export const LINK_VIEW_FIELDS = {
  title: true,
  imageId: true,
  readModeId: true,
  pageCopyId: true,
  screenshotId: true,
} satisfies Record<keyof LinkViewFields, true>;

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

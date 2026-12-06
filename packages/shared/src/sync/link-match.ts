// What a link query MATCHES — the grammar (link-query.ts) evaluated against one
// decoded link and its extraction. Both read layers (web-react's Dexie
// `readLinks`, expo-react's SQLite port) drive a page differently — their own
// indexes, their own walks — but every text filter they run comes through here,
// so the same search can't match one set of links on the web and another on a
// phone. The copies used to be kept equal only by comments ("verbatim").
//
// What stays in each queries.ts: the column predicate (lists and tags), because
// it reads the engine's own row shape — web's `record.itemTagIds` array, expo's
// junction table.

import type { Extraction } from './entities';
import type { LinkItem } from './items';
import type { Clause, LinkQuery } from './link-query';
import { resolvedLinkTitle } from './link-view';

export function clauseEmpty(c: Clause): boolean {
  return c.any.length === 0 && c.all.length === 0 && c.none.length === 0;
}

// Whether the query filters on any text field at all — false is a plain browse
// view, which the read layers serve from an index without decoding a blob. A
// text field left out here would be ignored by that path: its filter silently
// matches every link.
export function hasTextClause(q: LinkQuery): boolean {
  return (
    !clauseEmpty(q.url) || !clauseEmpty(q.title) || !clauseEmpty(q.text) || !clauseEmpty(q.note)
  );
}

// Substring word match over one field. Words are pre-lowercased by the parser;
// the haystack is lowercased here.
function wordsMatch(haystack: string, c: Clause): boolean {
  const h = haystack.toLowerCase();
  if (c.all.length > 0 && !c.all.every((w) => h.includes(w))) return false;
  if (c.any.length > 0 && !c.any.some((w) => h.includes(w))) return false;
  if (c.none.length > 0 && c.none.some((w) => h.includes(w))) return false;
  return true;
}

// A query needs the link↔extraction JOIN when it filters on the resolved title: the
// `title` clause (field-scoped) or the `text` clause (whose haystack includes the
// title). Both read `extraction.title`, which lives in `extractions/`, so neither can
// run in the sync walk — they force the join and drop the exact count.
export function needsExtractionJoin(q: LinkQuery): boolean {
  return !clauseEmpty(q.title) || !clauseEmpty(q.text);
}

// The URL text predicate — on the decoded LINK (url lives in `links/`), so it can run
// inside the sync filter walk. Never index-served (text is in the blob): a JS post-filter
// (the "scan for now" choice; the scalable upgrade is a write-time `*itemSearchWords`
// token index).
function urlMatches(link: LinkItem, q: LinkQuery): boolean {
  return wordsMatch(link.url, q.url);
}

// The note predicate — like `url`, it reads the decoded LINK (`link.note` lives in
// `links/{id}.enc`), so it runs in the sync filter walk and never forces the
// extraction join. An absent note is an empty haystack: an `any`/`all` term fails,
// a `none`-only term passes — the same rule `titleMatches` follows.
function noteMatches(link: LinkItem, q: LinkQuery): boolean {
  return wordsMatch(link.note ?? '', q.note);
}

// Both link-blob predicates in one call — the half of a text filter that needs
// nothing but the link. Every site that used to call `urlMatches` alone calls
// this, so adding a link-scoped field never means auditing the call sites again.
export function linkFieldsMatch(link: LinkItem, q: LinkQuery): boolean {
  return urlMatches(link, q) && noteMatches(link, q);
}

// The title text predicate — on the RESOLVED display title (resolvedLinkTitle:
// `customTitle ?? extraction.title`). `customTitle` is on the link, but
// `extraction.title` lives in the co-keyed `extractions/{id}.enc`, so a title clause
// forces the link↔extraction JOIN; it can't run in the sync walk. An empty haystack
// is fine: an `any` term fails (nothing to match), a `none`-only term passes
// (nothing excluded).
export function titleMatches(
  link: LinkItem,
  extraction: Extraction | undefined,
  q: LinkQuery,
): boolean {
  return wordsMatch(resolvedLinkTitle(link, extraction) ?? '', q.title);
}

// The BASIC-search predicate — words matched against the combined url⊕title haystack
// (host is already inside url), so a word may match in either half. Needs the
// extraction join for the title half, like `titleMatches`; an empty title half is
// fine (wordsMatch passes a `none`-only clause and fails an `any`/`all` one).
export function textMatches(
  link: LinkItem,
  extraction: Extraction | undefined,
  q: LinkQuery,
): boolean {
  return wordsMatch(`${link.url} ${resolvedLinkTitle(link, extraction) ?? ''}`, q.text);
}

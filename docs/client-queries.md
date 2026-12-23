## reading & paginating the link library

How the link views read from the local store fast, stay live, and paginate at a
few-thousand-link scale. See [architecture.md](./architecture.md) for the package
layering and [local-first-sync.md](./local-first-sync.md) for how those links got
into the local store in the first place (encrypted blob per file → decrypted
local store). This doc describes the read model **canonically**, with bracemark-web /
`packages/web-react/src/data/queries.ts` (Dexie over IndexedDB) as the reference
implementation; bracemark-expo's `packages/expo-react/src/data/queries.ts` is a
drizzle-over-SQLite port holding the same semantics — see
[the expo port](#the-expo-sqlitedrizzle-port) at the end for where it diverges.
The pieces: the typed read layer (`queries.ts`), the indexes in each app's
`data/db.ts` that serve it, the shared `@stxapps/shared` `sync/decode-cache.ts`
memo, and the virtualized layouts (web: `app/(app)/links/_layouts/`; expo:
FlashList under `features/links/`). The URL⇄`LinkQuery` grammar (now shared —
`sync/link-query.ts`) and the write path that produce the queries this edge reads
live in [search.md](./search.md).

The decisive constraint is **scale on one device**: a user can save several
thousand links, all resident in IndexedDB, and the UI reads from that store on
every render — never the network. So the read path has to avoid O(library) work
on each reactive tick, and pagination has to avoid materializing the whole
library into memory.

### IndexedDB indexes do the heavy lifting

A link's authoritative data is an **opaque encrypted blob** (`data` on the
`items` record). You can't index or query ciphertext, so the few fields a list
view sorts and filters on are **projected** out of the blob into plain indexed
columns by the single write-edge projector (`data/projection.ts` `toItemRecord`),
written in the same `put` as the blob so they can never drift from it. Every
projected column (`itemListId`, `*itemTagIds`, the date keys) comes from the
**user-authored `links/` blob**, so the writer-split that moved the extracted
`title`/`imageId` into a separate `extractions/{id}.enc` record (see
[local-first-sync.md](./local-first-sync.md)) leaves **sort and non-text filtering
untouched** — only the displayed title/image and a `title` search term need the
co-keyed extraction record (see below). db.ts declares:

```
path, updatedAt,
[itemType+itemUpdatedAt], [itemType+itemCreatedAt],
[itemListId+itemUpdatedAt], [itemListId+itemCreatedAt],
*itemTagIds
```

- The **compound indexes** turn "newest links in this list/everywhere" into an
  ordered index range walk that materializes only the page shown, instead of
  reading + `JSON.parse`-ing every blob to sort in memory. Each sort dimension
  (`updatedAt` = date modified, `createdAt` = date added) has its own pair.
- The **`*itemTagIds` multiEntry index** answers tag membership without a scan.
- `updatedAt` (the blob's write / R2-LastModified time) is **distinct** from
  `itemUpdatedAt` (the user-meaningful display sort key) — the former versions
  the bytes, the latter orders the view. This distinction matters again for the
  decode cache below.

`queries.ts` `readRest` picks the cheapest driver for the clauses present: a
single positive list (or no filter) walks one compound index with an exact
`.count()` total (`rangeFastPath`); a positive tag clause drives the
`*itemTagIds` index and finishes over that subset (`finishFromCandidates`);
anything else (multi-list, `none`, text words) walks the all-links ordered index
and filters/decodes lazily, stopping at the page. **Text predicates live inside the
blobs, so they can never be index-served** — they're always a JS post-filter, and
the total is non-exact under search. A `title` or `text` word walks by chunks
(`walkWithExtractionSearch`, both ports): 200 links in sort order, the extractions
of those that pass the url clauses, then the next 200, until `limit + 1` match. On
web the order is read first as keys (`primaryKeys()` on the sort range, which
leaves every blob on disk) and each chunk is two `bulkGet`s; on expo it is the
keyset walk the url/note path uses, and it yields the JS thread between chunks once
it has held it 8 ms. **⚠ Until 2026-12-02 it read every link and every extraction
before it paged**, so a basic search cost the library's size whatever it matched,
and on expo as one block (_measured_, below). A word that matches little still walks
the library; what changed for it is that the walk is many short tasks. Note the one cross-record wrinkle from the
writer-split: a `url` or `note` word matches on the decoded **link**, a `title` word
matches on the decoded **extraction**, and a basic `text` word matches the **combined
url⊕title** haystack (so it reads both). Any clause that touches the resolved title — a `title`
**or** a `text` clause, gated by `needsExtractionJoin` — **joins the co-keyed
`extractions/` record** (same `{id}`) and decodes it too. That join is the deliberate
cost of keeping `links/` user-only; it falls only on text search (and on row display,
for the title/image), never on the index-served browse path. (`text` is the basic
"words, all links" clause; `url`/`title`/`note` are the field-scoped advanced clauses
— the grammar that names them is [search.md](./search.md). `note` is the cheap one:
it reads the link blob the walk already decodes for `url`, so it never triggers the
join, and both ports call the pair through one `linkFieldsMatch`. The text
predicates are written once for both, in `@stxapps/shared` `sync/link-match.ts`;
only the column predicate, which reads each engine's own row, stays per port.)

**Why not project a `displayTitle` column onto the link record instead?** It would
make `title` index-/scan-served again, but it would have to be derived from a
**different** record's blob (the extraction's), so it could no longer be written in
the link's own `put` — breaking the "same-`put`, can-never-drift" invariant the
projector depends on, and forcing every extraction write to also touch the link's
projected row (a cross-record write the split exists to avoid). The read-time join
keeps the synced truth cleanly writer-split and the projector single-record; if
title search ever profiles as hot, the right fix is a **local-only** derived column
rebuilt on ingest (never synced, so no LWW), not a projected column on the link.

**Measured, 2026-12-02** — the render leg's `search` leg ([e2e.md](./e2e.md),
_the render leg_, **readings — search**). Before the chunked walk, a basic search on
10,000 links answered in about 1.2 s on web at 4× CPU, with one decode task of about
250 ms, and in about 1.9 s on the Pixel 8 AVD **as one 1.6–2.3 s block of the JS
thread**, whatever it matched. After it, a word every link holds answers in 268 ms on
web and 110 ms on the AVD, and one in 24 links holds in 344 and 584 ms, longest task
or stall under 100 ms on both. A word nothing holds still walks everything: about
1.2 s on web, as before but in short tasks, and **about 3.3 s on the AVD, up from
1.8 s**, as stalls of about 100 ms rather than one of 1.8 s. On a Galaxy S23 (a debug
build, the display held at 120 Hz) the old walk was a 1.9–2.2 s freeze on every
search, and the chunked walk answers a word every link holds in 135 ms and a word
nothing holds in 2.1–3.2 s, no stall past 124 ms ([e2e.md](./e2e.md), _the render
leg_, **readings — the Galaxy S23**). That is the trade the
yield makes, and most of it is not the yield: a Hermes profile of that walk had the
thread busy 2.6 of its 3.3 s, about 1 s of it SQLite's `getAllSync` and most of the
rest drizzle mapping full rows, blobs and every projected column included, for both
the link chunk and its extractions (`scanChunk`, `bulkGetItems`). So the next step
for a search that matches little is the query's shape — one statement per chunk that
joins each link to its extraction, selecting only what the match reads — not a
derived title column, which would leave the walk as long. A local full-text index is
the step after that, and only if a library far past 10,000 makes the walk itself the
wait.

### liveQuery + virtual scrolling

Two libraries carry the UI (the expo equivalents — `useLiveRead` over
expo-sqlite's change listener, and `FlashList` — are in [the expo port](#the-expo-sqlitedrizzle-port)):

- **Dexie `useLiveQuery`** (`_hooks/use-links.ts`) subscribes the view to the
  query. It re-runs `readLinks(query, limit)` whenever `query`/`limit` change
  **and on every `items` write**, so the list stays consistent with local edits
  and incoming sync with no manual invalidation.
- **`@tanstack/react-virtual`** (the list/card/table layouts) mounts only the
  rows in view, so rendering a large result set stays cheap regardless of how
  many links matched.

These compose: `useLiveQuery` produces the current array, the virtualizer renders
a window of it. Both are reactive, so a write refreshes the data and the visible
rows together.

**The zone-echo constraint — awaiting a helper can silently kill reactivity.**
Dexie tracks which index ranges a querier touched by running it inside a PSD
zone, and that zone survives only **one** native-await resumption per awaited
Dexie promise. Awaiting an async helper that _itself_ awaited (a stacked
resumption) does not re-arm it: every Dexie call after that await registers no
ranges, so writes never re-fire the querier. One hop is fine (`await readPins()`
then query → tracked); two stacked hops are not (`await helperThatAwaits()` then
query → untracked). It fails **silently and only in a real browser** — it does
not reproduce under fake-indexeddb, so no jest/vitest run can catch it.

This broke `readLinks` (`packages/web-react/src/data/queries.ts`): `await
readPinnedOverlay()`, which awaits `readPins()`, killed tracking for the whole
`readRest` list range, so new links never appeared until a deps change or a
reload. Pin writes still re-fired — they were registered before the zone died —
which is what masks the bug.

**The rule:** in any code reachable from a `liveQuery`/`useLiveQuery` querier,
wrap every await of an async **helper** as `await Promise.resolve(helper())`.
Inside the zone the global `Promise` is Dexie's, so the wrap re-arms the echo.
Direct `db.*` awaits, a pass-through `return helper()` with no await, and
`Promise.all` of direct Dexie calls are all already safe. dexie 4.4.4 does not
fix this — its liveQuery fix concerns in-place result mutation. The constraint
does not exist in the expo port ([below](#the-expo-sqlitedrizzle-port)), whose
reactivity is table-coarse rather than range-tracked.

**The other silent reactivity failure — deps that aren't identity-stable.**
`useLiveQuery` re-runs when its dep array changes **by identity**, and so does
every `useEffect` a consumer keys on the same value. So a context value or a
shared hook's return that allocates a fresh object or function each render leaks
instability into every consumer downstream — and the providers here re-render for
reasons unrelated to the member being depended on (a sibling field, a parent
render, a liveQuery emission), so "it only re-renders when something changed" is
not a defence. **`react-hooks/exhaustive-deps` does not catch it**, and the rule
is on in every React project here. The rule only reasons about values declared in the
SAME component: a local object literal in a dep array is flagged ("makes the
dependencies of useEffect Hook change on every render"), while a value arriving
from a hook call, a context or a prop is opaque to it — which is what every case
below is. `use-settings.ts` sits in `web-react`, where the rule IS enabled, and
it stayed silent for exactly that reason. It is not a type error either, and no
test renders deeply enough to see it. Two that were live:

- **Invisible churn — `useSettings().theme`**
  (`packages/web-react/src/hooks/use-settings.ts`). `coerceThemeState()`
  (`packages/shared/src/theme/theme.ts`) allocates a fresh object per call, so
  `theme`/`syncTheme`/`localTheme` carried a new identity every render and
  `ThemeProvider`'s apply effect — keyed `[theme]`,
  `packages/web-ui/src/contexts/theme-provider.tsx` — re-ran every render: a
  `localStorage` write plus a `matchMedia` listener torn down and rebuilt, every
  time. It was not a loop only because `setEffectiveTheme` bails on an unchanged
  value. Fixed by memoizing on the raw source
  (`useMemo(() => coerceThemeState(general?.theme ?? DEFAULT_THEME), [general?.theme])`).
- **An actual loop — `ExternalSyncProvider`'s `requestSync`**
  (`packages/web-react/src/contexts/sync-provider.tsx`). The **browser
  extension**'s popup passed it as an inline arrow from
  `apps/bracemark-extension/contexts/providers.tsx`. `Providers` re-renders on
  every mirrored sync-state update, so the arrow was fresh per cycle →
  `requestSyncWithNonce`'s `useCallback` changed → a mount effect keyed on
  `[requestSync]` re-fired → `KICK_SYNC` → another mirror update → repeat, an
  endless syncing⇄synced cycle. Fixed with `useCallback(…, [])` (`sendMessage`
  is a module import). The real `SyncProvider` was already right, via a
  `backgroundSyncRef` + `useCallback([])` — that's the reference shape.

**The rule:** every function in a context value gets a `useCallback`, every
object or derived value a `useMemo` (or a module constant, or a ref). Check the
MEMBERS of a whole-value `useMemo` too — memoizing the wrapper buys nothing if
something inside it is freshly allocated. The two shapes that keep reappearing
are normalization helpers that return a new object (`coerceThemeState`) and
inline arrows passed as provider props. Audited July 2026: page-provider,
view-state-provider, auth-provider, link-previews-provider, the api/extract client
providers and the real `SyncProvider` were all already correct (the api and
extract clients are module singletons).

**Estimated vs. measured row heights.** Both web layouts MEASURE. A title is
clamped (two lines by default, the `titleLines` option —
[link-layouts.md](./link-layouts.md)), so an item's height turns on how many of
them it uses — a fact
about the browser's line breaker at the current pane width, font and root font
size, not something derivable from the link. So each row carries
`ref={virtualizer.measureElement}` and `data-index`, and no `height` in its
style; the estimates in each file are only for rows not yet mounted, and each
sits between its own two outcomes so the error cancels rather than accumulating.
The display options move the estimates, never the rule: each file builds its
guess from its parts (`estimateRow`, `estimateCard`) — a title capped at N lines
guessed at (1 + N) / 2 of them, a tag strip at the lines the shared chip-fit
arithmetic (`fitChips`, `@stxapps/react`) expects at the current width, the
banner at the `imageHeight` option's ratio — and each layout drops its whole
measurement cache when an option's VALUE changes, since a clamp or a field
coming or going reshapes rows that are already measured.

⚠ **Dropping the cache is `remeasureAll`, never a bare `virtualizer.measure()`**
(`_layouts/shared/hooks.ts`). In virtual-core 3.17, `measure()` empties the size
cache but keeps the positions it last computed, and `resizeItem` compares a new
size against those — so a mounted row that didn't change size afterwards was
never stored, the ResizeObserver never fired for it, and it sat at its ESTIMATE
for good: rows overlapping by a title line, even after a reload, since the reset
also runs on mount. `remeasureAll` reads the measurements (rebuilding them from
the estimates) and then measures every mounted row again. Found by break-ui; the
card layout's reset on mount had the same hole before the options existed. Both
layouts also read a row's height rounded UP (`measureRowHeight`): a banner's
aspect makes a fractional card height, and rounding down placed each next row up
to a pixel into the one above.

⚠ **A reset holds the row at the top of the list** (`useRemeasureHoldingAnchor`,
`_layouts/shared/hooks.ts`, which both layouts call instead of `remeasureAll` in an
effect). Dropping the cache puts every unmounted row above the viewport back at its
estimate, and `scrollTop` does not move with them. So scrolled down a long list, the
rows on screen jumped by the sum of those estimate errors, in one frame. The render
leg's anchor windows (e2e.md, _the render leg_) read 980 px for one title-lines
change on the list layout and 442 px on the card. The virtualizer's own scroll
adjustment covers a row that resizes while mounted, not a cache dropped wholesale.
The hook snapshots the top row's first link and start at every commit, and after the
reset sets `scrollTop` so that link is the same distance from the top edge. It
follows the link, not the row, into whatever grid row a column change puts it. It is
not only for the user's own option change: `layout.enc` syncs, so another device's
change re-lays this list out mid-read, and the card grid resets on every column or
width change (the rail, a window resize). The hook's comment carries the five details
it depends on; the one that is silent when wrong is that the offset is read in
RENDER, since rows mounting in the reset's commit correct `scrollTop` before any
layout effect runs. Another is that a scroll the layout asks for itself wins over a
hold still pending: the hook returns `releaseHold`, and the layout calls it before
it scrolls (below, _returning from the reader_).

⏸ **Expo has no counterpart, deferred.** It leans on FlashList's own position
keeping, and that does not hold the row when the tags line is hidden: −36 to
−181 px on the iOS simulators and off the screen on the Pixel 8 (e2e.md,
_Readings — SDK 58, iOS 27 and the iPhone Duo_, **hiding the tags line**).
Deferred on 2026-12-21, with the cause not yet read.

- **The list layout** measures the row itself. Heights cache by `getItemKey`,
  which is the link **path** rather than the default index, so a search or re-sort
  can't leave a measurement describing whichever link used to sit at that
  position.
- **The card layout** measures the ROW OF CARDS — one virtual item is a row of
  `columns` cards. One measurement describes it because a grid row is as tall as
  its tallest card whatever the others do. The cards themselves are `items-start`,
  NOT stretched: each hugs its own content, so the difference between a short card
  and a tall one falls outside the short one as gutter rather than inside its
  border as enclosed dead space. (Stretched was the earlier spelling, and it cost
  a bare card — no second title line, no chips — a visible box drawn around the
  slack its neighbour used.) Its key is the row's
  first link path; a change in `columns` re-composes every row, so it drops the
  whole measurement cache (`virtualizer.measure()`) rather than trying to remap
  it. The banner is a fixed ASPECT of the card's width (12:7 by default, the
  `imageHeight` option's ratio otherwise), which is what keeps a late image load
  from reflowing a measured row.

**The table layout is the one that budgets**, and it can because nothing in a row
can change its height: every cell is one line, truncated — the title with an
ellipsis, the tags behind "+N" at one line. So `table-layout.tsx` tells the
virtualizer the height (`estimateSize` alone, no `measureElement`), which makes
the scrollbar and a jump to any row exact. The height is `2.75rem`, read off the
root font size once, so it follows a raised browser font size as the cells' own
rem type does — a px constant there would clip every cell. Its header row sits in
the same scroller, above the rows, as the virtualizer's `scrollMargin`.

The card layout used to budget instead — a `ROW_HEIGHT` constant the markup had to
stay in step with, scaled by the root font size. It was dropped for the usual
reason a budget gets dropped: it had to reserve the second title line and the chip
line on every card including the many that used neither, and the card is
`overflow-hidden`, so under-budgeting clipped silently while over-budgeting left
dead space under every card.

The cost of measuring is that `getTotalSize()` is part measurement and part
estimate, so the scrollbar thumb resizes as unmeasured rows scroll into view. That
is second-order for this list: growing-`limit` pagination (below) already grows
`count` as the user nears the bottom, so the total was never stable. What it buys
is a uniform gutter — every list row is `14 + content + 14`, with no reserved line
to leave slack on the rows that don't use it — and rows that cannot disagree with
what they rendered, including under a changed root font size.

On expo the question doesn't arise at all: `FlashList` v2 measures cells and takes
no size estimate, so `link-row.tsx` and `link-card.tsx` are both plain
intrinsic-height. FlashList's grid layout manager normalizes a row's cells to the
tallest as a `minHeight`, which `link-card.tsx`'s WRAPPER fills with `grow` — the
card inside it does not grow, which is how expo lands on web's `items-start`: the
cell keeps the row's height, the bordered card keeps its own.

What FlashList can't absorb is a height that changes AFTER it measured the item.
The one part of an item that could is the tag strip, which picks its chips from a
width learned in `onLayout`; at one line that only changes which chips show, but
with the `tagLines` option above one it would change the height. So the expo
strip renders from a width it knows at its first render — its own once it has
one, the list's shared one, or the card's own — and draws each of its lines as a
separate single-line row, so its height is exactly what the shared fit says.
`features/links/link-tag-chips.tsx` and [link-layouts.md](./link-layouts.md),
_heights_, carry the mechanism and the measurement.

### the staged snapshot rule

`useLiveQuery` keeps flowing, but the layouts render a **held snapshot**. The list
is index-virtualized and sorted newest-first, so applying every live result would
shift the rows under a user who is scrolled down, mid-selection, or has a row menu
open — a touched link floats to the top, and the row an open menu is anchored to
moves or unmounts. So `useLinks` keeps `displayed` and promotes `live` into it
only when a repaint can't disrupt: first paint; a `query`/`limit` change
(navigation, "show more" — the user's own action); inside the `localWriteNonce`
grace window (this device just edited, so it is the user's own change); a
preview landing (below); or while idle (`engaged` false —
[editors.md](./editors.md) for what engagement is). Held otherwise, and
`hasPending` lights the refresh pill, which promotes on demand.

⚠ **A preview landing is not a row change, and it applies while engaged.** The
pill's signature is the page's rows: `path:updatedAt` in order, plus the counts.
It is blind to the fields the extraction join adds (`title`, `imageId`, the kept
copies' ids — `toLinkView`). That is right for the pill, because an extraction moves
no row: the same links stay in the same order, and only a row's contents change.
But held, a preview never showed. On a fresh sign-in the reader scrolls straight
away, so the screen showed bare urls and no image. The previews landed
underneath, and nothing showed them until the reader scrolled back to the top,
closed the menu, or reached the next page — when every one held so far landed at
once. The pill never lit for them, because the signatures matched. So a result
with an **equal signature in which some row's joined fields differ** promotes
even while engaged (`previewsMoved`, which both `use-links.ts` call). Its rows are still
the user's rows, so an open menu keeps its anchor. The editors are hoisted with
snapshot drafts ([editors.md](./editors.md)), so nothing under them is lost. What
does move is a height: a title going from one line to three. A row above the
viewport is held in place by the list, which is FlashList's
`maintainVisibleContentPosition` on expo and TanStack Virtual's
scroll-adjust-on-resize on web. The field comparison matters on web. Dexie's
`readLinks` builds new row objects on every re-run, so "equal signature" alone
would repaint the list for every unrelated write while scrolled. Expo shares
unchanged rows (`viewOf`) and `sameObservedLinks` drops an equal re-run before it
reaches `live`. The signature, the comparison and the field list are written
once, in `@stxapps/shared` (`sync/link-view.ts`, beside `LinkView` itself and
the join `toLinkView`), and both write edges strip by that same
`LINK_VIEW_FIELDS` (`toLinkItem`). It is typed
`satisfies Record<keyof LinkViewFields, true>`, so a new joined field fails
typecheck until it is listed. `link-view.spec.ts` pins the two functions (the
signature blind to every joined field, the comparison seeing each one, fresh
objects with equal fields not counting as a move), and both
`use-links.spec.tsx` cover the hooks' sides: a preview promotes without the pill,
and a row change in the same result still stages. `SYNC-PREVIEW-ENGAGED-WEB-001`
/ `-IOS-001` / `-ANDROID-001` are the painted proof: another client's preview,
pulled under a scrolled list, paints in place with no pill. Each fails with the
rule switched off. On native they also check bounds: the row above doesn't move,
and the preview row's top doesn't either. On the iPhone 17 Pro the row got 20 pt
shorter, because the url had wrapped to two lines and the title takes one. **Measured, it costs
nothing** to paint a preview mid-scroll rather than hold it: an iPhone fling
under a 1,000-preview pull read the same either way, about 760 dropped frames and
a 560 ms longest stall. So it doesn't wait for the scroll to rest. The cost in
that window is the pull's own ([e2e.md](./e2e.md), _the render leg_, **late
previews**).

Expo also carries the local-write nonce captured **before each read starts**
with its result. A result that observes a newer nonce than the displayed
snapshot promotes even after the grace window expires. Bulk holds flush every
2 seconds, longer than the 1.5-second grace, and a screen covered by Settings
can pause indefinitely. Without this acknowledgement, a local edit or wipe
could remain behind the refresh pill after the read resumes. A read already
in flight before the write cannot acknowledge it; subsequent remote changes
still stage normally. `features/links/use-links.spec.tsx` covers both delays
and the in-flight ordering.

⚠ **The grace window is for this device's WRITES, so a user's Sync must not open
it.** The sync context has two triggers for the same cycle: `requestSync()`, which
every mutation calls and which bumps `localWriteNonce`, and `syncNow()`, which
does not. The ⋯ menu's Sync and the Data card's Sync now / Retry use `syncNow`
on both platforms. They used to call `requestSync`, and since a local pull
finishes well inside `LOCAL_WRITE_GRACE_MS`, another device's rows were promoted
under a reader who had scrolled: on web every row moved down by one (measured at
80px), and on expo — where FlashList's anchor keeps the rows still — the pill
simply never lit. Nothing below e2e saw it: the promotion rule was correct for
the input it was given. `SYNC-REFRESH-PILL-WEB-001` / `-IOS-001` /
`-ANDROID-001` are the painted proof and `sync-provider.spec.tsx` in each
package pins the rule. Pull-to-refresh still calls `requestSync`, after an
explicit `applyPending`, because it happens at the top, where nothing is engaged.

**On expo the pill promotes FIRST and scrolls on the next frame, unanimated.**
The held rows are usually a prepend, and FlashList's
`maintainVisibleContentPosition` places a prepend by the offset at the moment it
commits: a scrolled pane pins its old first row and puts the new one above the
viewport, then corrects again when a row measures taller than its estimate.
`applyAndScrollTop` used to promote and start an animated scroll together; on
the iPhone 17 Pro simulator it left the list on the old first row with the new
row one whole row above the viewport, and scrolling first left a two-line row
20pt under the top edge. Mounted and in the accessibility tree in both cases, so
only a bounds check sees it (`main.tsx`'s comment, `SYNC-REFRESH-PILL-IOS-001`).

**That decision has to be made during RENDER, not in an effect.** `hasPending` is
derived from `displayed`, so a promotion made in an effect necessarily commits one
render whose `displayed` is still the old snapshot — and every update here
originates OUTSIDE React (Dexie's observer, expo-sqlite's change listener), where
passive effects flush after the browser has already painted. The symptom is the
refresh pill flashing on every local edit, including the moves and deletes the
grace window exists to apply immediately, since the pill is exactly what a
"pending" render paints. Nothing catches it: the promotion is correct, the final
frame is correct, and no test renders a real paint boundary. Both platforms
therefore adjust the state during render (React re-renders the component with the
new `displayed` before committing, so the intermediate state never reaches the
DOM), guarded on `live !== displayed` so it terminates. The grace window is armed
the same way and for a second reason: a mutation reaches the read edge in either
order — `requestSync` bumps the nonce synchronously after its write, but the live
re-run is async, and a multi-write op (`destroy` sweeps a link's file, extraction
and pin before the link itself) can land a re-run first.

The general form: **anything a layout derives from `displayed` during render must
be settled during that same render.** Deferring it to an effect is a painted
frame, not a logical error, so it survives typecheck, lint and both test runners.

### pagination: growing `limit` + a decode cache

The current model is deliberately the **simplest thing that works for every
query kind**:

- `useLinks` holds one `limit` (starts at `PAGE_SIZE`); "show more" grows it by
  `PAGE_SIZE` and `useLiveQuery` re-runs `readLinks` for the larger page.
- `readLinks` always returns the **pinned overlay** whole (pins are few, never
  paginated) followed by the page of the rest, with pins excluded from the rest
  so nothing double-shows.

**A view change resets the page — so it must also reset the scroll.** `useLinks`
drops `limit` back to `PAGE_SIZE` whenever the `query` reference changes (a new
query is a fresh page, not an inherited "show more" depth), corrected during
render so the read never runs once at the stale larger limit. The pane's scroll
container is a **different** owner, and it stays mounted across the change: the
sidebar pick, the committed search, the sort change and the back button all leave
its offset exactly where the previous view put it. Combine the two and the new view
is at most one page tall under an offset that may have come from a far deeper one:
past the new content height the platform clamps it, so you land at the **bottom**
of a view you never scrolled, which immediately satisfies the infinite-scroll
trigger and pages it further. So the layouts reset
the offset on the same signal: `useScrollTopOnQuery`
(`_layouts/shared/hooks.ts`), called by both web layouts because each owns its own
scroller, and one effect in expo's `main.tsx`, where FlashList's native grid means
one list ref serves both layouts.

Both key on the **`query` identity**, never on `selection`: selection is the lossy
single-axis projection (see [search.md](./search.md)), so it holds still across two
different searches and doesn't move at all for a sort change, which reorders every
row and makes the offset just as meaningless. That reference is stable per view —
page-provider memoizes it off the URL — which is what lets `limit`, the scroll
reset, and view-state-provider's bulk-edit exit all fire off the same comparison.
The reset runs a tick before the new page is promoted, so the frame it shows is the
top of the _old_ list; the alternative is the old list sitting at its old offset
until the read lands.

⚠ **On expo that reset is not enough: the row key has to be per view.** It runs
before the rows do, so when they commit FlashList looks for its tracked first
visible row in the new data, and a link both views share is that row. My List's
first link sits at index 50 of Show All, so the drawer pick jumped to it
(`y≈5100` of a 5,900px list) — which brought the end into reach and paged 50 rows
nobody scrolled to — and then relied on `autoscrollToTopThreshold` to come back.
That return is a smooth scroll on Android (`reactSmoothScrollTo`), and the next
anchor correction cancels it (`scrollToPreservingMomentum` →
`recreateFlingAnimation`), so the row measurements the jump itself caused stopped
it partway. Measured on the Pixel 8 AVD: 7 of 8 picks parked between 850 and
3,800px with the pins above the viewport, nothing on screen to say so, and no way
for a selector to tell from the rows alone (`SCALE-ANDROID-001`). So `useLinks`
returns a `viewId` stamped on each read, and `main.tsx`'s `keyExtractor` puts it in
the key: across views there is nothing to anchor on, 8 of 8 stayed at 0 without one
scroll event, and on the right page depth. It counts the **URL's** query, not the
lock-adjusted one the read runs, because a list locking is the same view with
rows gone and the reader keeps their place; and it travels with the rows
(`displayed`), because a key that moved at the request would drop the anchor from
under the old rows for the whole read. (A list locking is the one change that does
not wait for the read: its rows leave the rendered snapshot at once, under the same
key — [locks.md](./locks.md), _the two enforcement edges_.) Rows within a view keep their keys, so
everything below that depends on the anchor is untouched. Web has no anchor.

Per-history-entry scroll **restore** (Back returns you to where you were) is
deliberately not built: it is unreachable while a view change resets `limit`, since
a view you had paged 400 rows deep re-reads only 50 and there is nothing to restore
to. It would need the page depth persisted per history entry as well — see
[alternatives deliberately not built](#alternatives-deliberately-not-built-yet).

**Why a growing count and not a cursor.** A forward cursor that fetches each page
once and never re-reads it would be cheaper — but it's incompatible with this UI,
not merely unattractive. `useLiveQuery` runs `readLinks` as a **pure function of
the DB**, re-executed in full on every `items` write, because every
already-loaded row must stay live (a local edit or incoming sync can change row 3
while you're scrolled to row 400). A cursor is stateful — it assumes earlier pages
are fixed and won't be re-fetched — so there's nowhere to thread its resume token
through a liveQuery, and the rows behind it would go stale. A growing `limit`
re-runs cleanly as one query and yields a single contiguous `links[0..limit]`
array, exactly what the virtualizer indexes by position. So the forcing chain is:
**live updates on already-loaded rows ⟹ re-execute the whole query each tick ⟹
growing-`limit`, not a cursor ⟹ a decode cache to keep that re-execution
affordable.**

The one optimization on top is the **decode cache**
(`@stxapps/shared` `sync/decode-cache.ts` — shared verbatim by both engines).
Because `useLiveQuery` re-reads the whole loaded prefix on every write, and
decoding a link (`parseBlob` → `JSON.parse` + zod) is the costliest step of a
read, re-decoding that prefix on every tick is O(loaded) zod work per keystroke
or sync. The cache memoizes decoded links keyed by `path` and **versioned by the
pair (`record.updatedAt`, `record.itemUpdatedAt`)**. Neither alone is enough, and
they cover each other's blind spot: `updatedAt` (the R2 stamp) catches any
server-side rewrite but is _frozen_ by the local write edge at its reconcile base,
while `itemUpdatedAt` (the in-blob "date modified") moves on every local edit but
survives a merge/migration that keeps the modified time. That turns re-decode into
O(changed): only records whose bytes actually changed re-parse.

**The pair has exactly one blind spot, and the writer closes it.**
`itemUpdatedAt` is `Date.now()`, so **two local writes to the same path inside one
millisecond are identical on both axes** and the first one's decode would be served
for the second's bytes — until some later write or sync moved a version. That is a
routine sequence, not a corner: the extension's `titleImage` capture writes the
title and then the terminal facet state back to back whenever the page has no
preview image to resize (docs/link-extraction.md), and a settings picker writes per
keystroke. The clock can't be given more resolution — it's a persisted, synced
field, not a cache token — so **each platform's `mutations.ts` calls
`dropCachedPath` after the write's transaction commits** (after, so a reader racing
the window can't re-cache the pre-write decode under the pre-write version). The
version pair is therefore about writes this device _didn't_ make; its own writes
invalidate exactly. The cache is keyed by `path`, so it spans **both**
record kinds the writer-split produces — the `links/` blob and its co-keyed
`extractions/` blob — each versioned by its own `updatedAt`. So the per-row join
(resolving the displayed title as `customTitle ?? extraction.title ?? host(url)`
and the image as `customImageId ?? extraction.imageId`) is also O(changed): an
extraction landing re-decodes only that one extraction record, not the link beside
it, and vice-versa. It's bounded (FIFO-evicted, with the cap set well
above any plausible resident set so eviction effectively never fires), and it's
cleared on sign-out from
inside `clearSyncData` — co-located with the `items` wipe it mirrors, so a second
user on the device can't read the first's decoded plaintext.

**Why this is good enough.** It's a handful of lines, one mental model, and it
works **identically for every query** — single-list browse, tag filters, text
word search, multi-clause combinations — because pagination is just "read the top
N of whatever the driver produced." Nothing about it special-cases the hard
queries. At a few thousand links the residual cost (re-_reading_ — not
re-decoding — the prefix bytes from IndexedDB each tick) is comfortably fast.

**Returning from the reader puts the pane back on its row (web).** The same two owners
are why a trip to `/read` and back used to land at the top of the view's first page: the
reader is a separate page, the links tree is unmounted, and the scroll container and
`limit` lived in it. The route comes back (`lib/links-return.ts`); the position did not.
So the reader records the link it is showing (`recordReturnRow`, on opening, so the
browser's Back restores it as well as the ✕), and `useRestoreReturnRow`
(`_layouts/shared/hooks.ts`, called by both layouts) reads it on the links page's mount
and, while the link is not in the loaded rows and more exist, calls `showMore` once per
loaded page; when the row is there it scrolls it to the centre and clears the record.
Five rules, each of which fails silently:

- **By id, never by offset.** An offset is the quantity this section just showed to be
  meaningless against a re-paged, re-sorted or edited list — restored into a first page
  it is clamped to the bottom, which pages further. The id still names the row.
- **Only in the view it was opened from.** The record carries the view's href and is
  ignored (and left alone) in any other; otherwise a link not in this view would be
  paged for through the whole library.
- **It is bounded and it ends.** A row can be gone (trashed, moved, deleted by a sync
  while the reader was open), and the only way to learn that is to run out of pages, so
  it gives up at `RESTORE_MAX_LINKS` (1,000 rows) or when `hasMore` is false. It also
  ends the moment the user takes the scroll (wheel, touch, key, press on the pane): a
  jump that lands after the user started scrolling is worse than none.
- **The layout says when it can place a row.** The card layout's row index depends on
  `columns`, a guess until the pane's width is measured, so it passes `ready` only
  after that; the list layout has no scroller while its empty state shows.
- **The restore releases the reset's hold before it scrolls.** That first width also
  changes the card grid's `resetKey`, so `ready` turns on in a reset's own commit. The
  restore's `scrollToIndex` runs in that commit's passive effect, and React flushes it
  before the re-render `measure()` asks for. That re-render is where the hold's second
  pass runs. Unreleased, the second pass wrote the top row back over the restore, and
  `scrollToIndex`'s reconcile loop did not undo it: it scrolls again only when its
  target moves. Nothing was painted at the row first, so there was no flicker. The
  pane just came back at the top. It hit a card in the first page of 50 only: a row
  that has to be paged for scrolls a commit later, after the hold is spent. So it went
  unseen by the measurement below. `READER-RETURN-001` holds it.

Measured in a browser on `plus-full`'s Show All (1,000 links): the row opened at index
649 (list) and 216 (card) came back centred from a cold first page of 50, by ✕ and by
Back, and a record naming no link cleared in under a second at the top. **Expo is not
affected:** its reader is pushed onto the stack and popped, so the links screen is never
unmounted and keeps its FlashList offset (`features/settings/close.ts` is the same fact
for Settings). The one expo path that loses it is a cold entry on `/read` (a deep
link), where there is no list under it to return to.

### the pinned overlay (pin-to-top)

Pinned links float to the top of **every view they appear in**. They live in
their own small `pins/` namespace (one pin per link, LWW-isolated — see the
[pin-to-top design](./local-first-sync.md) note), not as a flag on the link, so
`readLinks` composes them as an **overlay** on top of whatever the driver
produced rather than threading a pin column through every index path:

```ts
const overlay = await readPinnedOverlay(query); // pinned matches, rank order
const rest = await readRest(query, limit, overlay.paths); // page, pins excluded
return {
  links: [...overlay.links, ...rest.links],
  pinnedCount: overlay.links.length,
  total: rest.total === undefined ? undefined : overlay.links.length + rest.total,
  hasMore: rest.hasMore,
};
```

Four properties hold, and they're worth stating because they're what keep the
overlay from quietly corrupting counts or duplicating rows:

- **No limit, no pagination on pins.** `readPinnedOverlay` returns the _whole_
  set of matching pins every time; `limit`/"show more" grows only the rest. This
  is safe precisely because pins are few by design (a user pins a handful), so
  there's no page to bound — reading them all is cheap and they always render
  even before the first "show more". The overlay still applies the _same_ column
  - text predicates as the active query (`columnMatches` / `textMatches`), so a
    pinned link that doesn't match the current list/tag/search filter is skipped,
    not force-shown.
- **Excluded from the rest.** The overlay hands `readRest` the set of pinned
  `paths`, and every driver drops them (`exclude`), so a pinned link that would
  _also_ fall in the normal page never shows twice — it appears once, at the top.
- **Total stays the same.** Because the pinned links are _moved_, not added,
  `total` must be unchanged by pinning. The rest's total already excludes them,
  so the overlay folds its own count back in: `overlay.links.length +
rest.total`. (When the rest's total is `undefined` — text search can't count
  without decoding the whole match set — the combined total stays `undefined`;
  pinning doesn't rescue an inexact total.)
- **`pinnedCount` is the boundary, not a separate list.** Rather than return two
  arrays, `readLinks` concatenates pinned-then-rest into one `links` array and
  reports how many leading entries are pinned. That single number is what the UI
  draws its pinned section divider and its menu-based "move up · move down"
  reorder affordances at (there's no drag-and-drop — see the design note). One
  array keeps the virtualizer and the decode cache working uniformly across the
  whole result; `pinnedCount` is just where the view splits it.
- **A move names its neighbour, never an index.** Pins carry no `listId`, so the
  store holds ONE rank order and every view renders a filtered subsequence of
  it. "Move down" as "one slot down the global order" steps past whatever pin is
  next globally — often one from another list, or a dangling pin whose link is
  gone — writes a new rank, and changes nothing on screen: no error, and
  re-entering the list shows the same order. So the view hands the row menu the
  adjacent pinned links it renders (`pinnedAbove`/`pinnedBelow`, taken from
  `links` beside `pinnedCount`), and `moveUp`/`moveDown` re-rank the pin to sit
  directly beside that neighbour in the fresh global order — which, the view
  being a subsequence, always swaps the two there.

The overlay reuses the existing read primitives — `decodeCachedLink` for the
same memoized decode, `columnMatches`/`textMatches` for the same filters — so it
adds no new query path and no special-casing in the drivers. It's the same "read
the top of whatever matched" model as the rest, with the pinned matches simply
read in full and stitched on first.

### why the re-read cost rarely materializes

The one cost the decode cache doesn't address is the **re-read**: every `items`
write re-runs `readLinks(query, limit)`, which re-reads the top `limit` records'
blobs from IndexedDB regardless of how few changed (cost is O(loaded), not
O(changed)). At a fully-expanded large list that's tens of ms per tick. In
practice three things keep you off that path:

- **`InitialSyncGate` absorbs the one bulk event.** The first device pull writes
  the whole library, but the gate holds the app subtree back (the
  "Decrypting your links…" screen) until the store is `ready` — so the link
  view's `useLiveQuery` isn't even mounted during those thousands of writes,
  and nothing re-reads on each one. IndexedDB persists, so this full pull happens
  **once per device**; every later session syncs small deltas against the
  resident store.
- **The list starts at `PAGE_SIZE`.** `useLinks` mounts at one page and only
  reaches a large `limit` through deliberate "show more" clicks, so the live view
  usually holds a few hundred rows — re-runs are cheap. The expensive
  large-`limit` state is uncommon by construction.
- **Background syncs are small.** A delta commit writes a handful of records and
  fires few re-runs.

The residual cost therefore only surfaces in a specific corner: the user has
**manually expanded near the full library** _and_ a **burst of writes** arrives
(a chatty background sync, or heavy local editing at that depth) — each re-run
then re-reads the whole expanded prefix. That combination is rare enough that
windowing (below) isn't worth its complexity yet; if profiling on real libraries
shows it biting, that's the trigger to revisit.

### the extraction-queue reads: cursor vs. bulkGet

A separate pair of reads feeds title/image extraction (the queue is a query —
see [link-extraction.md](./link-extraction.md)), and they make the **opposite**
primitive choices from the link-library reads above. That's not inconsistency —
it's the liveQuery rule from §pagination playing out twice, in opposite
directions.

- **`readLinksPendingTitleImagePage`** backs the whole-library "enrich all"
  drain. It is **not** liveQuery-backed — it's an imperative, on-demand paged
  walk — so a forward `cursor` is legal here, the very thing the link views
  can't use. It returns up to `limit` links whose `titleImage` facet is **pending
  and eligible** (facet absent, or a `failed` facet cooled past
  `backoff(attempts)`; `done`/`permanent` are settled and skipped), newest-first,
  plus the cursor to resume. The forward cursor buys O(library) total across the
  drain instead of the O(library²) of re-scanning from the top each batch, with
  memory bounded to one `SCAN_CHUNK`. It also keeps eligibility **fresh**: a link
  a concurrent sync settles mid-drain falls behind the cursor and never costs a
  redundant (paid) extract.
- **`readLinksPendingTitleImageForLinkPaths`** backs the always-on automatic
  probe, scoped to the links currently rendered on screen. This one **is**
  liveQuery-backed (re-runs on every `items` write), so it must be O(displayed),
  never O(library): it `bulkGet`s the known finite set of displayed paths (the
  links plus their co-keyed extractions) and applies the same inline eligibility
  test. Because the key set is finite and already known, `bulkGet` is the right
  primitive — no scan, no cursor.

The pairing is each other's inverse, and the liveQuery rule is what decides it:
the enrich-all read is **unbounded but not reactive**, so it can carry a cursor;
the displayed-scoped read is **reactive but bounded**, so it must stay small and
uses `bulkGet`. Same store, opposite constraints, opposite primitives.

### alternatives deliberately not built (yet)

Three more sophisticated approaches were considered and **rejected for now** —
each buys something real but adds complexity or forks the read path, and none
pays off at the current scale. Documented here so the trade-offs don't have to be
re-derived.

**Key-bound (value-anchored) reads** — page by growing the index key bound
instead of the count. _Pro:_ the loaded window is anchored to a stable key, so an
insert/delete above the scroll position doesn't make the bottom boundary
flicker/drift the way a position-anchored `limit` window can. _Con:_ under
`useLiveQuery` it re-reads and re-decodes the same prefix as growing-`limit` — so
it's **no cheaper**, only marginally more stable, and adds cursor-tracking and
tie-break handling (the compound indexes have no `path` tiebreaker). Not worth the
complexity for a stability nicety.

**Windowed `liveQuery`** — size the virtualizer to the exact total and fetch only
the visible slice (`offset(start).limit(window)`), re-querying as the user
scrolls. _Pro:_ flat memory and flat decode at any depth, plus a true full-range
scrollbar (random access / jump to middle). _Con:_ `.offset(n)` is O(n) in Dexie
(deep jumps walk and discard n entries); the window re-subscribes on nearly every
scroll tick, causing "Loading…" flicker on fast scroll; and it **only works on
the index-served browse path** — tag/text queries must materialize their match
set anyway, and text has no exact total to size the scrollbar with. It would fork
`readLinks` into two paths. Best reserved for tens-of-thousands or a hard
random-access-scrollbar requirement.

**Pagination on the URL path** (numbered `?page=N` pages, e.g. for the table
layout) — chunk-by-chunk `offset+limit` queries with a numbered pager. _Pro:_
structurally bounded memory/decode (one chunk, never accumulating) and shareable
page URLs. _Con:_ a numbered pager needs an **exact total**, which only the
index-served fast path provides — under text search the total is `undefined`, so
the pager degrades to next/prev; pins would need page-1-only handling; offset
drifts under concurrent writes; and it forks the read path + UI for the table
while the other layouts stay infinite-scroll. Only worth it behind a specific
product need (shareable page URLs, jump-to-page, or a flat-memory requirement).

The common thread: the current approach is the only one that's both **simple**
and **uniform across all query kinds**. The alternatives optimize the browse
fast path at the cost of complexity, scroll-time UX, or a second code path for
search/tag/pinned queries — so they wait until profiling or a product requirement
forces the issue.

### the tree surfaces mount every row — except where it was measured not to pay

Besides the link layouts above, the surfaces that show the list or tag tree used
to mount one element per row, so what they cost grew with the number of lists or
tags in the library, not with what fits on screen. Nothing bounds that number —
the limits bound depth, not count ([data-limits.md](./data-limits.md), _counts:
none per kind_) — so since 2026-11-16 expo's are split by what measuring them
both ways showed:

- **The list and tag pickers are virtualized, at every size**
  (`components/links/picker-scroller.tsx`, a `FlatList`): the in-app Move to,
  list-select and tag dialogs (`list-command.tsx`, `tags-command.tsx`) and the
  share sheet's pair (`features/share/share-{list,tags}-picker.tsx`). A small
  library, under a screenful, mounts every row in the first commit exactly as a
  ScrollView did, so there is nothing to lose — `plus-full` read the same before
  and after — and a big one mounts ~30 rows. In the iOS share extension this is
  memory under a hard cap, and the reason it was done ([share-sheet.md](./share-sheet.md),
  _300 lists and 300 tags, and a copy at the cap_); in the app it is the stall
  as a dialog opens.
- **The sidebar is virtualized from 300 rows** (`features/links/sidebar.tsx`,
  `VIRTUALIZE_MIN_ROWS`): one FlashList over flat entries — headers, rows, the
  utility band — from 300 lists and tags, and below it the same entries in a
  ScrollView, each section's rows a slice a frame (_the slices_, below).
  FlashList pays a near-constant price for its own measuring and recycling that a
  small library never earns back: at `plus-full` it blocked 7× longer on iOS and
  4× on Android than the sliced ScrollView. The count is the whole library's, not
  what a collapse or a filter leaves showing, so folding a section never swaps
  one list for the other under the finger. The rows are flat from
  `flattenToRows` on both paths ([data-lifecycle.md](./data-lifecycle.md),
  _nothing that reads the list tree recurses_).
- **The settings Lists and Tags tables still mount every row**, sliced, both
  platforms. They are drag-sortable, so virtualizing one has to keep the drag —
  and the Lists table's live depth projection ([editors.md](./editors.md)) —
  working against rows that are not mounted.

**Readings, 2026-11-16** — the render leg's `sidebar` and `dialogs` windows
([e2e.md](./e2e.md), _the render leg_), iPhone 17 Pro simulator (iOS 26.5) and
Pixel 8 emulator (Android 16), production bundle on the debug shell, five
toggle pairs, median of three. Longest stall / total blocking, before → after:

| leg                             | iOS                          | Android                        |
| ------------------------------- | ---------------------------- | ------------------------------ |
| Move to, `plus-large` (300/300) | 353 / 1,571 → **56 / 16** ms | 678 / 33,556 → **58 / 15** ms  |
| Edit tags, `plus-large`         | 342 / 2,156 → **64 / 61** ms | 259 / 8,884 → **67 / 41** ms   |
| Move to, `plus-full` (24/40)    | 0 / 0 → 0 / 0                | 0 / 0 → 0 / 0                  |
| Edit tags, `plus-full`          | 72 / 63 → 60 / 10            | 51 / 1 → 0 / 0                 |
| sidebar, `plus-large` (~600)    | 97 / 977 → **102 / 454** ms  | 208 / 3,581 → **133 / 879** ms |

and the sidebar both ways at the sizes between, which is what put the threshold
at 300 — total blocking, sliced ScrollView against FlashList: `plus-full` (~64
rows) iOS 53 against 387, Android 168 against 715; `plus-worst` (~212) iOS 213
against 500, Android 792 against 968; `plus-large` (~600) as above. The lines
cross at ~240 rows on the emulator and ~350 on the simulator.

None of this is a correctness risk in the app: a library with thousands of lists
or tags renders, at worst slowly, and on the surfaces that still mount every row
the memory grows with it. **The iOS share sheet was the exception** — its pickers
run in the share extension, under a 120 MB cap, and at 300 lists the list picker
alone took it there, a kill rather than a stall — and is why the pickers went
first. The render leg's tree legs read what each surface costs:
`--library worst|large --legs sidebar,settings,dialogs`, on both platforms, with
`--profile` on native for what owns the time.

**Web needs nothing.** At `plus-worst` (109 lists, 100 tags) and 4× CPU the
longest task in any tree leg is 133 ms, and `plus-full` has none.

#### the slices

**Expo mounts the tables — and a sidebar under 300 rows — in slices.** At
`plus-worst`, switching Settings to Lists held the JS thread for 1.2 s on the
iPad simulator and 1.4 s on a Pixel 8 emulator, in one stall, and the sidebar
paid about 4 ms a row in the links screen's first commits. A virtualizer would
cut the work as well as spread it, but on the tables it takes the drag layer
with it: `drag-sort.tsx` measures a mounted row, shifts every mounted row by
index, and auto-scrolls the page past rows that would not exist. The sidebar
became exactly the FlashList this paragraph used to propose — section headers
and the utility band as item types — but only from 300 rows, where it was
measured to pay (above). A slice cuts nothing, but it puts the switch on screen
at once, which is the part a person feels:

- **`lib/use-progressive-count.ts`** renders a screenful (24) in the commit
  that mounts a tree, then 16 more a frame. Both tables take their rows
  through it, and so does each section of a sidebar under 300 rows. The drag counts only rendered rows, so a
  row still to come is never a drop slot, and the projection still reads the
  whole order. A loading state instead would not help: a spinner shown before
  one big commit freezes with everything else for the length of it.
- **A row's drag style seeds itself idle on the JS thread** (`drag-sort.tsx`,
  `SEED_IDLE_ON_JS`). Reanimated runs each style worklet once on the JS thread
  at mount, and every shared-value read there is a synchronous call to the UI
  runtime. The Pixel profile of the Lists switch showed 239 ms of it.
- **Every row on these surfaces is memoized, and slicing depends on it.** A
  slice re-renders the tree that holds the rows. With rows that re-render
  alongside it, each frame of the fill paid again for every row already in, so
  the fill grew with the square of the tree. Measured on the Pixel at 109
  lists: slicing alone halved the longest stall and raised the total blocking
  from 2.8 s to 4.9 s. The settings rows take the drag layer's stable `core`
  (`useDragRow`) and one stable handlers object (`useStableActions`,
  `table-kit.tsx`). The sidebar's take `active` and a stable `onSelect` rather
  than reading the page context, which also stops a selection, a rail toggle or
  a phone's drawer opening (`useDrawerStatus`) from re-rendering every row.

The readings are in [e2e.md](./e2e.md), _the render leg_. On iOS, Settings →
Lists at 109 lists went from 1.2 s in one stall to 0.3 s longest, with less total
work. On the Pixel emulator the longest stall halved and the total rose by about
a second of native mounting, paid once per slice. That is the trade slicing
makes: the screen answers at once and finishes over the next frames.

What a row still costs is mostly Fabric's own (`createNode`, `completeRoot`),
the SVG icons (react-native-svg's class components, four a settings row) and the
garbage of the per-row worklet. If a library ever outgrows slicing, those are
the next things to cut, and virtualizing the sidebar is the larger lever.

### the expo (SQLite/drizzle) port

bracemark-expo runs the **same read model over a different substrate**:
`@stxapps/expo-react`'s `data/queries.ts` is drizzle-over-`expo-sqlite` where
web-react is Dexie-over-IndexedDB. Everything above — the projected columns, the
per-query-kind driver choice, the pinned overlay, the growing-`limit` pagination,
the shared decode cache, the totals-go-`undefined`-under-text-search policy —
holds identically; the port's own file header is the line-by-line map. What
changes is mechanical, and only the substrate forces it:

- **Indexes → drizzle SQL.** The compound-index fast paths become
  `WHERE … ORDER BY <sort column>, path` — the explicit `path` tiebreak
  reproduces the primary-key order Dexie gives equal-timestamp rows for free —
  and the sparse "rows without the sort column never appear" property becomes an
  explicit `IS NOT NULL` on that column. The tiebreak has to be spelled out in
  **both** places: each sqlite compound index ends in `path` as well, because the
  implicit ordering Dexie provides is a property of its index, and an index that
  stopped at the sort column would leave the planner block-sorting every group of
  rows sharing a timestamp — free when timestamps are distinct, the whole group
  per page after a bulk import stamps thousands of links the same millisecond.
  The reasoning and the measurements are in `db.ts`, above the DDL.
- **⚠ Every statement goes through a cache, because nothing else finalizes
  one.** drizzle's expo driver prepares a fresh statement for every `.get()`,
  `.all()` and `.run()` and never finalizes it. expo-sqlite doesn't finalize a
  dropped statement either: Android's release frees only the JNI wrapper, and
  iOS has no release step at all. A statement that is never finalized stays
  compiled on its connection until the connection closes, and `getDb()`'s
  connection is never closed. Each query therefore kept a compiled statement
  in native memory for as long as the process ran: a sync, a live-read re-run,
  a page read. So `getDb()` hands drizzle a client whose `prepareSync` goes
  through an LRU of `STATEMENT_CACHE_SIZE` (256) statements keyed by SQL text,
  and it finalizes the one it evicts. Reuse is sound only because the driver is
  synchronous: each statement is read to the end before the next is prepared.
  For the same reason, never hold a drizzle `.prepare()`d query across other
  queries, because the cache may finalize its statement. Nothing reports the
  leak if it comes back: no error, specs stay green, and the iOS simulator has
  the Mac's memory. `data/db.spec.ts` pins the live statement count, which the
  node:sqlite shim keeps as the device would. The reading that found it is
  [data-lifecycle.md](./data-lifecycle.md), _readings — expo_, **2026-10-24,
  the statement leak**.
- **multiEntry tag index → junction table.** Tag membership is the
  `item_tag_ids` junction (db.ts): the tag driver selects candidate paths from
  it, and the tag predicates read a junction-built `path → tagIds` map instead of
  a `record.itemTagIds` array. Like web, the tag path materializes its subset and
  finishes in JS rather than pushing an indexed join into SQL — the multi-tag
  `all`/`none` predicates need each row's full tag set anyway, and keeping it in
  JS holds the two engines' logic aligned. Fine at few-thousand-links scale.
  The junction is keyed `(path, tagId)`, so the projector writes a link's tag
  ids as a set: a multiEntry index folds a repeated id away, a primary key
  refuses the whole write, and that write is a pull's. Web's projector dedupes
  too, so the column means the same on both (`projection.ts`).
- **Lazy Dexie cursor → keyset chunk loop.** Dexie's lazy filtered
  `.filter().limit(n+1)` cursor walk becomes a keyset-paginated chunk loop
  (`SCAN_CHUNK` rows per step, resuming strictly after `(sortValue, path)`), so a
  page read still touches a **bounded slice** instead of materializing the
  library.
- **liveQuery → `useLiveRead`, and no zone-echo.** Reactivity comes from
  expo-sqlite's `addDatabaseChangeListener` via the `useLiveRead` hook (which
  re-runs the whole read on any change to the tables it names, coarse-grained by
  table), not from Dexie tracking which index ranges a querier touched. The
  listener identifies this store by `databaseFilePath`; `databaseName` is the
  attached SQLite schema (`main`), not the filename, so filtering that field by
  `DB_NAME` silently drops every native write event. One
  native exception is load-bearing: SQLite's optimized bare `DELETE FROM table`
  does not call the `sqlite3_update_hook` behind that listener. Whole-store
  writers keep the fast truncate path and call `invalidateLiveReads` once after
  commit; forcing a library-sized wipe through row-by-row deletes just to obtain
  events would trade correctness for avoidable native/JS churn. A bulk writer
  takes `holdLiveReads` for its writes: the import after its quota decision, and a sync
  cycle that writes at least `BULK_CYCLE_PATHS` (100) paths (sync/engine.ts),
  never an ordinary one, since each edit kicks a cycle: a change then only marks the
  read as having missed one, and the reads that did re-run together on a flush
  every `HELD_FLUSH_MS` (2 s) and on release, instead of after every write chunk.
  The first read and a `deps` change are never held. A `LiveReadPause` does the
  same for a subtree nobody can see: the links section pauses while Settings
  covers it, and catches up when it starts to reappear
  (`features/links/use-paused-while-covered.ts`). Why the flush is periodic
  rather than only on release, and what the per-chunk re-run cost:
  [data-lifecycle.md](./data-lifecycle.md), _readings — expo_. So the
  **zone-echo constraint** the web `readLinks` carries — helper awaits reachable
  from a querier must be `Promise.resolve`-wrapped or writes silently stop
  re-firing the query — **does not exist here**; expo helpers await freely.
  `react-virtual` likewise becomes `FlashList`.
- **A recycled row's read is keyed, and shared.** Like Dexie's hook,
  `useLiveRead` holds its previous value for a beat after its `deps` change. Web
  never meets that beat in a row: its rows are keyed by link path and remount.
  FlashList **recycles**: the same row instance is handed the next link, so a
  per-row read is asked about a new key while still holding the previous key's
  answer. The specimen is the favicon. Its value is a path _derived from the
  host_, so the previous host's `ok` verdict became the next host's path, and on
  every recycle from a host with an icon to one without, expo-image was handed a
  `file://` uri with nothing behind it. So the per-row reads, `useFaviconUri`
  and `useImageFileUri`, report `undefined` ("not read yet") for a key they
  don't hold, never the previous key's value. What each slot renders for that
  beat is decided in the two hooks' headers: the favicon answers from the disk,
  the preview image blanks.

  They read through `data/keyed-live-cache.ts`, one cache per hook for the whole
  app, and **not** through a `useLiveRead` per row. That is a render-cost rule,
  and breaking it is silent. Each row once had its own keyed live read
  (`useKeyedLiveRead`, still in `use-live-read.ts` for callers with one key).
  So every mount, and every recycle, rebuilt an expo-sqlite change listener,
  ran a synchronous drizzle query and a file stat on the JS thread, and rendered
  again when the answer came back. A fling pays that for every cell FlashList
  brings in, in the frames the scroll needs. The list layout pays it about four
  times as often per scrolled pixel as the card layout, because its cells are
  that much shorter: the blank space a fast scroll showed in the list and not in
  the card. With about 40 rows mounted, every write to a watched table also
  fanned out to about 80 listeners. The cache does three things:
  - **Shared.** A key is read once and held. A row recycled onto a held key
    answers in the render that changed the key: no query, no in-flight render.
    Up to 2,000 unwatched entries are kept for a scroll back.
  - **Batched.** Keys first asked for together (a fling mounts several rows in
    one commit) are one `IN (…)` statement, `readFavicons` / `readFileUris`.
  - **Live, once.** One listener per cache. A write to a watched table re-reads
    the watched keys in one batch and notifies only the keys whose value moved,
    and it honors `holdLiveReads` as `useLiveRead` does. The hook drops
    notifications under a `LiveReadPause`. The listener goes when the last
    watcher does, and a read still out at that point is dropped even if a row has
    come back for its key: a write in between reached nobody, so that row reads
    again rather than keep an answer from before it.

  Nothing flags a per-row read that slips back in: rows render the same and
  every spec stays green. `keyed-live-cache.spec.ts` pins the counts (reads per
  batch, notifications per change), and `npm run measure:render:ios` shows the
  frames ([e2e.md](./e2e.md), _the render leg_).

- **The FlashList scroll host stays structurally stable.** `main.tsx` always
  supplies its `RefreshControl`, including while bulk edit suspends
  pull-to-refresh. The rule is about the control's _presence_, not its identity —
  a new element every render is fine. React Native's ScrollView renders a
  different tree with and without one: on iOS its children go
  `[control, content]` ↔ `[content]`, so React remounts the content container; on
  Android the native ScrollView moves in or out of `AndroidSwipeRefreshLayout`
  and remounts whole. Either way every FlashList cell remounts while FlashList's
  `RecyclerView` — which sits _above_ the ScrollView — keeps its layouts and
  scroll offset, and the cells come back blank until a later relayout (seen on
  an iPhone). Bulk edit therefore disables the mounted control instead of
  removing it: `enabled` on Android; on iOS, which has no such prop, a guarded
  handler plus a controlled `refreshing` that never goes true, so a pull only
  flashes the native spinner. Any mode that suspends refresh inherits the same
  rule, as does anything else that toggles what the ScrollView renders.
  (Contrast the props FlashList v2 merely _reads_: `renderItem`,
  `onViewableItemsChanged` and the like may change identity without breaking
  anything — though a new `renderItem` costs a render of every mounted cell, see
  the next rule; what it fixes at construction is `viewabilityConfig` and whether
  a viewability callback exists at all.)
- **A newest-first insert follows the list's top-edge state.** FlashList v2
  maintains the first visible row by default when data is prepended. With no
  `autoscrollToTopThreshold`, saving a link while already at offset 0 therefore
  keeps the old first row in place and shifts the new row above the viewport; a
  short list may then have no scrollable blank tail from which to recover it.
  `main.tsx` sets `maintainVisibleContentPosition.autoscrollToTopThreshold` to
  the same 8-point boundary used for `scrolled`: an at-top pane follows the new
  row to offset 0, while a pane the user actually scrolled keeps its reading
  position and stages incoming results behind the refresh pill. ⚠ On Android
  that follow is an animation any later correction cancels, so it only suits a
  one-row prepend; a view change must not get here at all — _pagination_, the row
  key.
- **Mounted items re-render off `extraData` and nothing else.** A FlashList v2
  cell is a `React.memo` that re-renders when its item, index or layout moves, or
  when `extraData` or `renderItem` changes identity. So `main.tsx`'s `renderItem`
  is a stable callback that reads **only** the `extraData` FlashList passes it
  (`itemExtra`) — a value it closed over instead would go stale in
  already-mounted cells, and a `renderItem` rebuilt each render re-renders every
  mounted cell on every render of the pane (a scroll-flag flip, a menu opening,
  a sync or extraction status change). `itemExtra` also carries `links`, because
  the cell skips `renderItem` when only an item's _index_ moves, and `pinned` /
  `pinnedAbove` / `pinnedBelow` are index-derived. Two inputs keep that from
  re-rendering every item anyway. The read **shares its rows**: `readLinks`
  memoizes the display join on the decode cache's object identities
  (`queries.ts`, `viewOf`), so a link whose records didn't change comes back as
  the same object. Before that, every page growth, sync landing or write to any
  link re-rendered every mounted item, which was the list layout's longest
  scroll stall. And `itemWidth` is **bucketed for the row** (`LayoutConfig.itemWidth`):
  a row is told only which side of its date breakpoint it is on
  (`link-row.tsx`, `bucketRowWidth`). The card gets its whole width for its banner.
  Otherwise a rail toggle, which changes the pane's width by the rail's (240–400), re-rendered
  every row while every row drew the same. `queries.view-identity.spec.ts` and
  `main.spec.tsx` pin the two. The other half is context: an item, its
  row menu and its chip strip read `useLinksViewActions` (the setters, a value
  that never changes), never `useLinksViewState`, whose value moves with every
  menu open and scroll flag — one subscription there re-renders every mounted
  item at once. State an item needs arrives as a prop through `itemExtra`
  (`selectMode` to the chip strip). Last, the item renderers (`LinkRow`,
  `LinkCard`) are `React.memo`: a new `itemExtra` re-runs `renderItem` in every
  cell, and the memo is what lets all but the changed items skip — a selection
  tap renders only the item it toggled. That needs every `LinkItemProps` value to
  survive the render, hence `onToggle` is `toggleSelected` itself, called with
  the item's own link, never a per-item closure. Nothing flags a regression: it
  shows only under React DevTools — every row flashing under _highlight updates_
  when one row's menu opens, or, for the memo, in the Profiler, since the cell
  wrapper still re-renders and outlines every row on a selection tap.
- **⚠ A re-run that changed nothing keeps its identity.** The change signal is
  per table, and lists, tags, pins and settings are all `items` rows. So
  _every_ `items` write re-runs every one of those reads on screen, and on a
  fresh sign-in those writes don't stop: the pull, each preview image landing
  (`markItemDataFileIfCurrent`, one UPDATE per file, eight in flight), and each
  extraction. A small account never takes the bulk hold (`BULK_CYCLE_PATHS`), and
  a preview landing never does. Unlike links, the namespace decode is not
  memoized, so each re-run handed back fresh objects. That rebuilt the sidebar's
  trees and the pane's `tagsById` / `listNames`, which ride in `itemExtra`. So
  every landing re-rendered every mounted row, the sidebar and the topbar, which
  broke the rule above from outside the pane. With a list lock it also rebuilt
  `lockedListIds`, so `use-links`' query changed and paging fell back to its
  first 50 rows mid-scroll. The specimen, on a Galaxy S23 (2026-12-01):
  straight after a first sign-in, every fling showed blank space, and a tap on
  the drawer or on a list in it was dropped. So `useLiveRead` takes an
  `equals`, and an equal re-run keeps the held value and renders nothing. The
  namespace and settings reads pass `jsonEqual` (`lib/json-equal.ts`), and
  `use-links` passes `sameObservedLinks`: same page identity, same row objects.
  A new small read over `items` needs one too. `use-namespace-reads.spec.tsx`
  pins the identities. A spec that mocks these hooks can't, because
  `main.spec.tsx`'s mock hands back one tree by construction. Of the render
  legs, only `first-session` sees it: the others measure a library at rest
  ([e2e.md](./e2e.md), _the render leg_).

  An equal re-run still costs its read, and two more changes cut that:
  - **A landing is one write per batch, not per image.** `loadEntityContents`
    (`sync/engine.ts`) holds a landed file's flag up to `MARK_BATCH_MS` (100 ms)
    and flags the batch in one transaction (`markItemDataFilesIfCurrent`), with
    the same compare-and-set per path. So a fling's images re-run the reads
    once or twice, not once per image. A download slot doesn't wait on the
    batch, so an export's throughput is unchanged.
  - **The small entities' decode is memoized**, as links' is (shared
    `decode-cache.ts`, `getCachedEntity`; `queries.ts`, `cachedEntity`). Lists,
    tags, pins and the settings blobs are re-parsed only when their row's
    version moves. Each re-read had parsed every row again, once per mounted
    hook. An unchanged row now comes back as the same object, so `jsonEqual`
    settles on identity.

**Ported so far:** the namespace reads (lists/tags/pins/settings), the
link-library query (`readLinks` and its whole driver tree), the by-id / by-url
lookups, and the quota count. **Not yet ported:** the extraction tallies and the
generate-all / displayed-scoped drain-page reads (§the extraction-queue reads) —
they arrive verbatim with the bracemark-expo features that need them, and will keep
the same cursor-vs-`bulkGet` split described there (unbounded-but-not-reactive
carries a cursor; reactive-but-bounded uses `bulkGet`).

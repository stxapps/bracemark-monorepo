// The share-sheet data seam — everything the share surface (docs/share-sheet.md)
// exchanges with the rest of the app. The process split drives the design:
//
//  - ANDROID's share activity runs in the app's own process, so it reads the
//    taxonomy live from sqlite and saves through the real write edge
//    (mutations.ts) — the pending op then rides the normal sync drain. What it
//    cannot do from there is fetch the page: that is the main app's
//    LinkPreviewsProvider, which the share activity does not mount. So each save
//    leaves a HANDOFF marker the main app collects (_the Android handoff_,
//    below).
//  - iOS's share extension is a SEPARATE process that must not open the app's
//    sqlite (a shared-container file lock invites the 0xdead10cc kill), so it
//    exchanges atomic per-item JSON files in the App Group container instead:
//    it READS a taxonomy snapshot the main app maintains, and WRITES one
//    outbox draft per Add that the main app drains through the same write edge
//    on the next launch/foreground.
//
// Drafts are idempotent by construction: the link id (and any new list's/tag's
// id AND rank) is minted in the sheet and travels with the draft everywhere, so
// a retried drain (crash between the local write and the file delete) and the
// extension's best-effort upload re-write the SAME entities instead of
// duplicating or shuffling. Minting the rank against the sheet's taxonomy
// (live on Android, snapshot on iOS) is safe because a stale-snapshot rank can
// only TIE with a rank minted elsewhere since — the same equal-key case two
// devices inserting concurrently already produce, broken deterministically by
// id in the sort (shared sync/rank.ts), never data loss.
//
// The schemas below carry NO back-compat slack — rank is required wherever it
// appears (no drain-side fallback, no upload-side skip) and `newLists` has no
// `.default([])`. Each of those covered files written by a build predating the
// field. The schema was tightened in place before the first release, and every
// released build writes both, so no such file can exist. A payload missing
// either is therefore corrupt, and the parse boundary rejects it like any other
// malformed input. That licence ended with the release: an outbox draft or
// snapshot CAN outlive an app update, so a field added from here on must read a
// file written without it (docs/share-sheet.md).
//
// A DRAFT BELONGS TO AN ACCOUNT. The snapshot names the account it was built
// for (`owner`), the sheet stamps that name on every draft it mints, and each
// place that later lands a draft — Save, the iOS upload, the drain — lands it
// only under that same account. Without the stamp, a draft carried no account
// at all, and whoever was signed in when it landed became its owner: a sheet
// opened under one account and saved after a switch to another, or an iOS
// write racing the sign-out wipe, could put one account's link into the
// next one's library (docs/share-sheet.md, _a draft belongs to the account that
// opened the sheet_). A username is a stable identity for this because the
// server never releases one (docs/account.md — deletion tombstones it).
//
// Everything that lands in the App Group container is PLAINTEXT BY DESIGN —
// the same trust boundary as the rest of the device store (bracemark-expo keeps
// content decrypted on device; see architecture.md). clearShareData() is part
// of the sign-out teardown (clear-data.ts) so none of it outlives the session.

import { Platform } from 'react-native';
import { Directory, File, Paths } from 'expo-file-system';

import {
  type AuthApiClient,
  buildTree,
  cleanTitle,
  compareRank,
  DEFAULT_LIST_ID,
  entitlementsOf,
  type Extraction,
  EXTRACTIONS_PREFIX,
  extractionSchema,
  flattenTree,
  LINKS_PREFIX,
  linkSchema,
  type List,
  LIST_NO_CHILDREN_IDS,
  LISTS_PREFIX,
  pathFromId,
  READER_CAPTURE_MAX_PAYLOAD_CHARS,
  type Tag,
  TAGS_PREFIX,
  TRASH_ID,
  UnreadablePathError,
  z,
} from '@stxapps/shared';

import { appGroupDir } from './app-group';
import { getSession, loadSession, loadSharedSession } from './session-store';

// THE STORE HALF OF THIS MODULE IS LAZY, and that is a memory rule, not a style
// choice. This file is on the iOS share extension's critical path, where
// everything the entry transitively imports is executed on every cold share
// (docs/share-sheet.md, _keep index.share.js lean_) — and the extension is the
// one caller that needs NONE of it: sqlite, the write edge and the sync engine
// belong to the Android activity (same process as the app) and to the main
// app's drain. Statically imported, they put drizzle-orm + expo-sqlite + the
// engine into the extension's init for nothing; behind these accessors they
// stay out of the cold path and cost a cached module lookup on the platform
// that does use them. `typeof import(...)` keeps every call site fully typed,
// and Metro resolves the literal specifier at build time, so the graph is
// unchanged — only WHEN each module is evaluated.
//
// The same reasoning covers `share-upload` (iOS, but only after Save — it drags
// the whole quick-crypto stack) and `newId` in @stxapps/expo-crypto's lib/ids.
// Keep them lazy; a static import here is silent, and only a cold share on a
// device shows the cost.
const engine = (): typeof import('../sync/engine') => require('../sync/engine');
const itemStore = (): typeof import('./item-store') => require('./item-store');
const mutations = (): typeof import('./mutations') => require('./mutations');
const projection = (): typeof import('./projection') => require('./projection');
const queries = (): typeof import('./queries') => require('./queries');
const reviewPrompts = (): typeof import('./review-prompt-store') =>
  require('./review-prompt-store');
const storeReadMode = (): typeof import('./store-read-mode') => require('./store-read-mode');
const shareUpload = (): typeof import('./share-upload') => require('./share-upload');
const subscriptions = (): typeof import('./subscription-store') => require('./subscription-store');

// --- shapes -------------------------------------------------------------------

// A list/tag the sheet minted for creation at apply time. `rank` is minted in
// the sheet too (from the taxonomy's neighbour ranks — see the header on why a
// stale rank is only a tie), so the upload and the drain write identical
// entities from the draft alone. Required: the sheet mints against the taxonomy
// it already renders its pickers from, so a rank-free entry can only be corrupt.
const shareNewEntitySchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  rank: z.string().min(1),
});
export type ShareNewEntity = z.infer<typeof shareNewEntitySchema>;

// One Add, as minted by the sheet. `tagIds` is the link's FINAL tag order and
// already includes the ids in `newTags` (which just says which of those must be
// created). On iOS those can include an earlier waiting draft's, when this one uses it
// (withUsedWaitingEntities). `newLists` is the list counterpart — at most one in
// practice (the link's destination), `parentId` pinned null at apply (the editors'
// top-level-only create rule — docs/editors.md). It carries no `.default([])`,
// for the same reason `rank` above is required: the default only ever covered
// drafts from a build predating the field, and no such build shipped. `title`
// is the share payload's page title — it seeds the provisional
// `extraction.title` at apply time, never `customTitle` (the same
// not-a-deliberate-user-title rule as bulk import — shared entities.ts).
// `owner` is the username of the snapshot the sheet rendered from (the header's
// _a draft belongs to an account_), so it names the account whose lists and
// tags the user was choosing among — never whoever is signed in when the draft
// is finally landed.
const shareDraftSchema = z.object({
  id: z.string().min(1),
  owner: z.string().min(1),
  url: z.string().min(1),
  title: z.string().optional(),
  listId: z.string().min(1),
  tagIds: z.array(z.string()),
  newTags: z.array(shareNewEntitySchema),
  newLists: z.array(shareNewEntitySchema),
  sharedAt: z.number().int(),
  // Where the page's read-mode copy is, from the iOS preprocessing file's run inside
  // Safari: the name of the file the share extension's controller wrote it to, under
  // `share/copies/` in the App Group — a `ReaderDoc` as JSON TEXT, which the
  // extension never holds as a prop or a JS value (bracemark-expo's
  // ShareViewController.swift, `movingReadModeToFile`; docs/share-sheet.md, _300
  // lists and 300 tags, and a copy at the cap_). The drain reads it — parsed for the
  // first time there, where it is stored (store-read-mode.ts), so a copy that
  // doesn't parse costs the copy and never the draft — and deletes it. A UUID and
  // `.json`, nothing that names another directory. Optional: absent for a share that
  // isn't from Safari, or whose page has no article. The upload path ignores it.
  //
  // The copy used to ride INLINE, as `readMode`. Never in a shipped build, so it is
  // gone rather than kept readable: a draft that still carries it (a dev phone's
  // outbox) parses — the schema drops a key it doesn't name — and lands its link
  // without the copy.
  readModeFile: z
    .string()
    .regex(/^[0-9A-Fa-f-]{36}\.json$/)
    .optional(),
});
export type ShareDraft = z.infer<typeof shareDraftSchema>;

// What the sheet's pickers render, plus what its link-cap gate decides on.
// Lists arrive flattened in tree order with their indentation `depth` (the sheet
// has no tree logic); tags in rank order. `rank` rides along so the sheet can
// mint the neighbour rank for what it creates — index 0 for both entities
// (docs/editors.md). Required: the snapshot is rewritten from the store by
// refreshShareTaxonomy, which always has ranks, so a rank-free row means a
// corrupt file — and reading THAT as signed-out is the right answer, since it
// points the user at the app, which rewrites it.
//
// `linkCount` + `maxLinks` are the cap gate's inputs, and they are here because
// the iOS extension can reach NEITHER at first hand: the count lives in the
// sqlite it must not open, and the cached plan lives in that same database
// (data/subscription-store.ts reads it through getDb()). Carrying both on the
// snapshot is what lets iOS refuse at the cap like every other create surface —
// the free tier's 200-link wall is client-enforced now,
// so the server no longer backstops a share that slips through. See isAtLinkCap.
//
// `owner` is the signed-in username the snapshot was built under, and null is
// "no session" — what the sheet shows its sign-in notice for. It replaced a
// bare `sessionPresent` flag, which told the sheet that SOME account was signed
// in but not which, so a draft could not say whose it was (the header's _a
// draft belongs to an account_). A written snapshot always carries one: only
// the in-memory signed-out shape below is null.
const shareTaxonomySchema = z.object({
  owner: z.string().min(1).nullable(),
  lists: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      depth: z.number().int(),
      rank: z.string(),
    }),
  ),
  tags: z.array(z.object({ id: z.string(), name: z.string(), rank: z.string() })),
  // Links in the store, counted the server's trash-INCLUSIVE way (countLinks).
  linkCount: z.number().int(),
  // The cached plan's cap; null = unlimited OR unknown, and both fail OPEN.
  maxLinks: z.number().int().nullable(),
});
export type ShareTaxonomy = z.infer<typeof shareTaxonomySchema>;
export type ShareTaxonomyList = ShareTaxonomy['lists'][number];
export type ShareTaxonomyTag = ShareTaxonomy['tags'][number];

// The lists and tags the outbox's drafts create, by id: what the snapshot can't show
// until the app drains them (readWaitingEntities).
interface WaitingEntities {
  lists: Map<string, ShareNewEntity>;
  tags: Map<string, ShareNewEntity>;
}

// A signed-out / snapshot-missing taxonomy — what the sheet shows its "open
// Bracemark and sign in first" state for. `maxLinks: null` keeps the cap gate
// failing open on this path too, though nothing reaches it: the sheet checks
// `owner` before it offers the form at all.
const EMPTY_TAXONOMY: ShareTaxonomy = {
  owner: null,
  lists: [],
  tags: [],
  linkCount: 0,
  maxLinks: null,
};

// --- pure builders (spec'd in share-store.spec.ts) ------------------------------

// The share sheet's list-picker rows, tree-ordered and depth-annotated by the
// shared buildTree, minus Trash ONLY (saving into the deletion staging area is
// incoherent). Takes the ALREADY-MERGED logical list set — the read edge's
// readLists() folds the system defaults in, so this stays a pure formatter and
// there is no second mergeSystemLists on this platform. Deliberately NOT
// filtered by the lock model: hide is a pure sidebar declutter and a lock gates
// a list's CONTENTS, never its use as a destination — the same only-Trash rule
// every editor picker follows (docs/editors.md, "Locked and hidden lists stay
// pickable"). Don't re-add a hiddenListIds filter here.
export function buildShareLists(lists: List[]): ShareTaxonomyList[] {
  // Trash is a no-children container (LIST_NO_CHILDREN_IDS), so buildTree never
  // nests anything under it — filtering that one root node is equivalent to the
  // old walk's `continue`, with nothing orphaned.
  const tree = buildTree(lists, { noChildrenIds: LIST_NO_CHILDREN_IDS });
  return flattenTree(tree)
    .filter((node) => node.item.id !== TRASH_ID)
    .map((node) => ({
      id: node.item.id,
      name: node.item.name,
      depth: node.depth,
      rank: node.item.rank,
    }));
}

// The tag-picker rows, in the user's rank order.
export function buildShareTags(tags: Tag[]): ShareTaxonomyTag[] {
  return tags
    .slice()
    .sort(compareRank)
    .map((tag) => ({ id: tag.id, name: tag.name, rank: tag.rank }));
}

// The snapshot's rows with what waiting drafts create added, each where its rank puts
// it (docs/share-sheet.md, _a run of shares_). A row the snapshot already has wins: it
// is the store's, and may have been renamed since. New lists are always top-level, so
// one goes in front of the first root that sorts after it — never between a root and
// its children.
export function withWaitingEntities(
  taxonomy: ShareTaxonomy,
  waiting: WaitingEntities,
): ShareTaxonomy {
  const lists = taxonomy.lists.slice();
  const listIds = new Set(lists.map((list) => list.id));
  for (const { id, name, rank } of waiting.lists.values()) {
    if (listIds.has(id)) continue;
    const row = { id, name, rank, depth: 0 };
    const at = lists.findIndex((list) => list.depth === 0 && compareRank(row, list) < 0);
    lists.splice(at === -1 ? lists.length : at, 0, row);
  }
  const tagIds = new Set(taxonomy.tags.map((tag) => tag.id));
  const newTags = [...waiting.tags.values()].filter((tag) => !tagIds.has(tag.id));
  return { ...taxonomy, lists, tags: [...taxonomy.tags, ...newTags].sort(compareRank) };
}

// Defensive parses for what crosses the App Group container (the other process
// may be an older/newer build): null on any malformed payload.
export function parseShareDraft(raw: string): ShareDraft | null {
  try {
    const parsed = shareDraftSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function parseShareTaxonomy(raw: string): ShareTaxonomy | null {
  try {
    const parsed = shareTaxonomySchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// --- db reads (Android live path + the iOS snapshot builder) -------------------

// Straight off the read edge (queries.ts) — lists come back with the system
// defaults already merged, tags as stored, both small by design. This used to
// be a local readNamespace scan "until the expo read edge lands"; it has, so
// the share surface reads through it like every other consumer. Safe in the
// iOS extension bundle too: getDb() is lazy (db.ts), so importing the read edge
// still touches no native sqlite on the snapshot path.
// The cap gate's two inputs ride along: `countLinks()` is the read edge's
// indexed, trash-inclusive count (its header is the canonical rule), and the
// cap comes from the device's cached plan. No cached status — a fresh install
// that hasn't fetched `iap/status` — writes `maxLinks: null`, i.e. fails OPEN,
// because guessing `free` would tell a paying customer their library is full.
// `owner` is the caller's session username, taken before these reads.
async function readTaxonomyFromDb(owner: string): Promise<ShareTaxonomy> {
  const status = subscriptions().readCachedStatus();
  return {
    owner,
    lists: buildShareLists(await queries().readLists()),
    tags: buildShareTags(await queries().readTags()),
    linkCount: await queries().countLinks(),
    maxLinks: status ? entitlementsOf(status.plan).maxLinks : null,
  };
}

// --- App Group container (iOS) --------------------------------------------------

// Everything this module owns lives under one subtree, so the sign-out teardown
// can remove it wholesale rather than enumerating artifacts (clearShareData).
function shareDir(group: Directory): Directory {
  return new Directory(group, 'share');
}

function taxonomyFile(group: Directory): File {
  return new File(group, 'share/taxonomy.json');
}

function outboxDir(group: Directory): Directory {
  return new Directory(group, 'share/outbox');
}

// Where an outbox file the drain couldn't read goes (see drainShareOutbox). A
// SIBLING of the outbox, not a child: the drain must never see it again, and
// nesting it would make that depend on the scan skipping directories.
function failedDir(group: Directory): Directory {
  return new Directory(group, 'share/failed');
}

// Where the iOS share extension's controller writes each read-mode copy, one file
// per sheet (see `readModeFile` on the draft).
function copiesDir(group: Directory): Directory {
  return new Directory(group, 'share/copies');
}

// The copy a draft names, as the text it was written as — or undefined when the
// draft names none, or the file is gone, unreadable or too big: the copy is optional,
// and losing it must never cost the draft.
//
// SIZE FIRST, before the file is read. The 3,000,000-character cap a copy is captured
// under runs inside the shared page (preprocessing.js's `__bracemarkReaderDocJson`),
// where the page could replace it, so the file can hold whatever the share extension
// survived writing — and a read is the whole file in this process's memory, then a
// parse. A file past what a capped copy can take as UTF-8 (3 bytes for each UTF-16
// unit, at most) is not read; one read is held to the cap in characters, as every other
// door's crossing is (docs/data-limits.md).
const COPY_FILE_MAX_BYTES = 3 * READER_CAPTURE_MAX_PAYLOAD_CHARS;

function readCopyFile(group: Directory, name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  try {
    const file = new File(copiesDir(group), name);
    if (!file.exists || file.size > COPY_FILE_MAX_BYTES) return undefined;
    const text = file.textSync();
    return text.length <= READER_CAPTURE_MAX_PAYLOAD_CHARS ? text : undefined;
  } catch {
    return undefined;
  }
}

function deleteCopyFile(group: Directory, name: string | undefined): void {
  if (name === undefined) return;
  try {
    const file = new File(copiesDir(group), name);
    if (file.exists) file.delete();
  } catch {
    // Swept later (sweepCopyFiles).
  }
}

// A sheet closed without Save leaves its copy behind, and nothing else will ever
// name it. Delete every copy no outbox draft names — but only one older than an
// hour, so a sheet still open over Safari while the app drains (an iPad in split
// view) keeps the copy it is about to save.
const COPY_ORPHAN_AGE_MS = 60 * 60 * 1000;

function sweepCopyFiles(group: Directory, named: Set<string>): void {
  try {
    const dir = copiesDir(group);
    if (!dir.exists) return;
    const now = Date.now();
    for (const entry of dir.list()) {
      if (!(entry instanceof File) || named.has(entry.name)) continue;
      const modified = entry.modificationTime ?? 0;
      if (now - modified > COPY_ORPHAN_AGE_MS) entry.delete();
    }
  } catch {
    // The next drain tries again; a stray copy costs disk, not correctness.
  }
}

// The iOS snapshot as it stands on disk, or null when there is none or it does
// not parse. Read at sheet open, and again — once — at Save for the owner and
// cap checks.
function readSnapshot(): ShareTaxonomy | null {
  const group = appGroupDir();
  if (!group) return null;
  const file = taxonomyFile(group);
  if (!file.exists) return null;
  return parseShareTaxonomy(file.textSync());
}

// What `owner`'s waiting drafts create. READ ONLY: a file it can't read, or another
// account's, is skipped and left for the drain, which owns what happens to it. Never
// throws, since a share must not fail over what an earlier one left behind.
function readWaitingEntities(owner: string): WaitingEntities {
  const waiting: WaitingEntities = { lists: new Map(), tags: new Map() };
  try {
    const group = appGroupDir();
    const dir = group && outboxDir(group);
    if (!dir || !dir.exists) return waiting;
    for (const entry of dir.list()) {
      if (!(entry instanceof File)) continue;
      const draft = readDraft(entry);
      if (draft?.owner !== owner) continue;
      for (const list of draft.newLists) waiting.lists.set(list.id, list);
      for (const tag of draft.newTags) waiting.tags.set(tag.id, tag);
    }
  } catch {
    // What was read still counts; the rest shows once the app drains it.
  }
  return waiting;
}

// The draft with every waiting list and tag it USES added to the ones it creates, same
// id and rank. A draft has to be complete on its own: the outbox drains in file-name
// order, so this one can land before the draft that made the list, and a link whose list
// doesn't exist falls back to My List for good (applyShareDraft). The upload builds from
// the draft alone too, and the earlier one's may have failed. Writing the same entity
// twice converges (the header). Nothing to add once the app has drained the other draft:
// the store has the entity by then.
function withUsedWaitingEntities(draft: ShareDraft): ShareDraft {
  const waiting = readWaitingEntities(draft.owner);
  const list = waiting.lists.get(draft.listId);
  const created = new Set(draft.newTags.map((tag) => tag.id));
  const tags = draft.tagIds.flatMap((id) => {
    const tag = created.has(id) ? undefined : waiting.tags.get(id);
    return tag ? [tag] : [];
  });
  const newLists =
    list && !draft.newLists.some((own) => own.id === list.id)
      ? [...draft.newLists, list]
      : draft.newLists;
  return { ...draft, newLists, newTags: [...draft.newTags, ...tags] };
}

// --- the sheet's surface ---------------------------------------------------------

// What the share sheet renders its pickers from. iOS: the snapshot (missing/
// stale-schema snapshot reads as signed-out — the sheet then points at the app), plus
// what this account's waiting drafts create: only the app writes the snapshot, so a
// share taken since it last ran is in the outbox alone.
// Android: hydrate the session mirror (this may be the process's first code to
// run) and read live.
export async function loadShareTaxonomy(): Promise<ShareTaxonomy> {
  if (Platform.OS === 'ios') {
    const snapshot = readSnapshot();
    if (!snapshot?.owner) return EMPTY_TAXONOMY;
    return withWaitingEntities(snapshot, readWaitingEntities(snapshot.owner));
  }
  await loadSession();
  const session = getSession();
  if (!session) return EMPTY_TAXONOMY;
  return await readTaxonomyFromDb(session.username);
}

export type ShareSaveResult =
  // Android: written through the real write edge; the pending op syncs on the
  // next engine cycle.
  | 'saved'
  // iOS: parked in the App Group outbox; the main app drains it on next
  // launch/foreground.
  | 'queued'
  // The account is at its plan's link cap, so nothing was written. The same
  // refusal every other create surface makes (the quick-add popover, the expo
  // add screen, the extension popup all render LinkQuotaBanner instead of the
  // form). Both platforms now, off different sources — see isAtLinkCap.
  | 'quota'
  // The draft's owner is no longer the signed-in account: the app signed out,
  // or signed in to another account, while the sheet was open. Nothing was
  // written. The sheet's lists and tags were the old account's, so there is no
  // destination in the new one to save to.
  | 'account-changed';

// Whether a new link would exceed the plan's cap — the share sheet's copy of
// the useLinkQuota gate the other create surfaces run.
//
// THIS IS THE ENFORCEMENT, not a pre-check. The free tier's 200-link wall is
// client-side: bracemark-api's `files/sign` gate keeps
// only the byte/object backstop, so a save that gets past here syncs and stays.
// The trade was deliberate — a bypass costs ~400 KB of R2 and is bounded by
// maxBytes, while the create-vs-update machinery it bought (`existingPaths`,
// the engine's partial-push retry, a whole 'blocked-plan' sync state) was the
// error-prone half of the system.
//
// Counted trash-INCLUSIVELY: every `links/` record, trashed ones included
// (Trash is a listId, not a deletion, so the blob still exists). Same rule in
// useLinkQuota and readExistingLinks — counting only what the UI shows would
// put every surface's number under the others'.
//
// Fails OPEN wherever the answer is unknowable — no cached plan, no snapshot,
// a snapshot too old to carry the fields. A false ALLOW costs a link over the
// cap; a false REFUSE tells a paying customer their library is full.
//
// The two platforms answer from different sources, which is the process split
// and not an asymmetry in the rule: Android's share activity runs in the app's
// process and reads sqlite live, while the iOS extension can open neither the
// store nor the cached plan (this file's header), so it reads the count and the
// cap off the taxonomy snapshot the main app maintains. That snapshot is
// rewritten on every local write already — ShareBridge refreshes on
// `localWriteNonce`, which requestSync() bumps on each one — so the count is
// current as of the last time the app was open. What it can lag is a RUN of
// shares taken without reopening the app: those are gated on the count as of
// the first one, and the drain + refresh on next foreground re-syncs it.
//
// Both sources are the read edge's indexed COUNT (queries.ts `countLinks`), never
// a row read: `namespaceRows` here pulled every link's blob across to JS just to
// take `.length`, which on a large library kept over its cap (a lapsed paid plan)
// made every Add wait on a whole-library read.
export async function isAtLinkCap(): Promise<boolean> {
  if (Platform.OS === 'ios') return snapshotAtLinkCap(readSnapshot());
  const status = subscriptions().readCachedStatus();
  if (!status) return false;
  const { maxLinks } = entitlementsOf(status.plan);
  if (maxLinks === null) return false;
  return (await queries().countLinks()) >= maxLinks;
}

// The iOS half of isAtLinkCap, over a snapshot the caller already read — Save
// reads it once for both of its checks, so the cap is judged against the same
// snapshot whose owner was just compared, not a second read the main app may
// have rewritten in between.
function snapshotAtLinkCap(snapshot: ShareTaxonomy | null): boolean {
  if (!snapshot || snapshot.maxLinks === null) return false;
  return snapshot.linkCount >= snapshot.maxLinks;
}

// One Add. The sheet checks `owner` before offering the form, but the account
// can still change while the sheet is open — the user switches to the app,
// signs out or into another account, and comes back to tap Save. So the first
// check on both platforms is that the draft's owner is still the signed-in
// account, and a mismatch (or no session at all) writes nothing and answers
// 'account-changed'. On iOS that reads the snapshot again, since this process
// has no session of its own: sign-out deletes the snapshot, and the next
// account's first refresh rewrites it under its own name. `api` is the
// app's configured client (the sheet passes it in — the baseUrl binding lives
// in the app, per the layering rules); it powers the post-write kick on both
// platforms. THE KICK IS NEVER AWAITED (docs/share-sheet.md): the durable
// commit is the local write / outbox file, so Add resolves as soon as that
// lands and the sheet shows ✓ — delivery is guaranteed by the pending op /
// next-open drain, not by the in-flight network work surviving the dismissal.
//
// `onPush` is handed that work as it starts, before Add resolves, so the app can keep the
// process alive for it (bracemark-expo features/share/share-push.ts). It never rejects.
export async function saveSharedDraft(
  draft: ShareDraft,
  api: AuthApiClient,
  onPush?: (push: Promise<unknown>) => void,
): Promise<ShareSaveResult> {
  if (Platform.OS === 'ios') {
    // Both before the outbox write, not after: a refused draft must not become a
    // file, because everything downstream of that file is designed to never drop
    // it (the drain applies it locally, the upload retries it). The owner check
    // first — another account's cap is no answer for this draft. One read for
    // both, so the cap checked is the owner's.
    const snapshot = readSnapshot();
    if (snapshot?.owner !== draft.owner) return 'account-changed';
    if (snapshotAtLinkCap(snapshot)) return 'quota';
    const group = appGroupDir();
    if (!group) throw new Error('saveSharedDraft: no App Group container');
    const dir = outboxDir(group);
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    const complete = withUsedWaitingEntities(draft);
    new File(dir, `${draft.id}.json`).writeSync(JSON.stringify(complete));
    // Best-effort encrypt + PUT on top of the durable outbox write
    // (share-upload.ts) — buys cross-device freshness when it lands, loses
    // nothing when it doesn't (offline, no mirrored session, process reaped
    // after close()): the drain re-uploads the same ids and LWW converges.
    const upload = uploadQueuedDraft(api, complete);
    onPush?.(upload);
    return 'queued';
  }
  const session = getSession();
  if (!session || session.username !== draft.owner) return 'account-changed';
  if (await isAtLinkCap()) return 'quota';
  await applyShareDraft(session.username, draft);
  // Before the expired return below: a paused session stops the sync, not the
  // page fetch the main app owes this save.
  markShareHandoff(draft.id);
  // An EXPIRED session syncs nothing until a sign-in resumes it (docs/sessions.md):
  // the link is saved and queued like any offline edit, and pushes on resume.
  if (session.state === 'expired') return 'saved';
  // Inline sync kick: the pending op usually lands server-side while the share
  // activity's process is still alive (one entity, sub-second). Un-awaited JS
  // on the app-level React host IS the doc's "application/process scope" — the
  // activity's finish() doesn't cancel it; only a process reap does, and that
  // loss is covered by the pending op + the app's next sync cycle. Before the
  // first sync is done the engine declines the cycle (sync/engine.ts,
  // incrementalSyncOnce) and the op waits for the one that follows the pull.
  const push = engine()
    .runIncrementalSync({
      username: session.username,
      encryptionKey: session.encryptionKey,
      api,
    })
    .catch(() => undefined);
  onPush?.(push);
  return 'saved';
}

// The iOS extension's fire-and-forget half of saveSharedDraft. Hydrates the
// session from the shared-Keychain mirror (the extension runs no AuthProvider;
// the record it returns supplies both the key and the token), skips when the mirror
// says the session is EXPIRED (the main app recorded the server's verdict; the
// PUT would only earn it again), and swallows every failure: the outbox file
// already written is the record of truth. It reads a STATE, never a clock, and
// it never acts on a 401 itself — a verdict it provokes reaches no listener in
// this process (docs/sessions.md, _who acts on a 401_). And it uploads only under
// the draft's own account: the mirror is read AFTER the outbox write, so it can
// already be the next account's, whose key and token must not carry this draft
// (the header's _a draft belongs to an account_). The drain makes the same
// check on the file it leaves behind.
//
// The token is bound to the record that check passed, like the key: the
// requests go through `api.withSession(session)`, not the module session the
// plain client reads per request. In this process loadSharedSession is what
// sets that module session, so a second share saved while this upload runs —
// after a sign-out and a sign-in in the app — would otherwise send the rest of
// this upload with the next account's token, blobs sealed under this one's key.
async function uploadQueuedDraft(api: AuthApiClient, draft: ShareDraft): Promise<void> {
  try {
    const session = await loadSharedSession();
    if (!session || session.state === 'expired' || session.username !== draft.owner) return;
    await shareUpload().uploadShareDraft(
      { encryptionKey: session.encryptionKey, api: api.withSession(session) },
      draft,
    );
  } catch {
    // Best-effort by design — the main app drains the outbox on next open.
  }
}

// --- the main app's half ---------------------------------------------------------

async function readStoredExtraction(linkId: string): Promise<Extraction | undefined> {
  const row = await itemStore().getItem(pathFromId(linkId, EXTRACTIONS_PREFIX));
  return projection().parseBlob(row?.data ?? undefined, extractionSchema);
}

// Land one draft through the write edge: create the new lists (top-level, the
// editors' `parentId: null` rule), then the new tags, then the link, then seed
// the provisional extraction title. Ranks come from the draft VERBATIM — minted
// in the sheet (see the header), which keeps this byte-identical with what the
// extension may have already uploaded, so LWW converges without shuffling
// anyone's order. Idempotent per the header: an existing row short-circuits its
// create. A listId that stopped existing between share and apply (list deleted on
// another device) falls back to the default inbox rather than dangling.
//
// `keepExisting` is the drain's. The share extension has usually uploaded the draft by
// then, so a link already here may carry an edit made on another device since, and
// writing the draft over it would queue a write that sync lets win
// (docs/share-sheet.md, _the drain never undoes an edit_). The same goes for the lists
// and tags the draft creates: they were uploaded with the link, so with the link here, a
// missing one was deleted. Android's Save leaves it off: there a link already here is this
// same sheet's failed attempt, and the retry's pickers are the newer answer.
async function applyShareDraft(
  username: string,
  draft: ShareDraft,
  { keepExisting = false }: { keepExisting?: boolean } = {},
): Promise<void> {
  // readLists() already folds in the system defaults, so the validity set below
  // needs no separate SYSTEM_LIST_IDS spread.
  const existingLists = await queries().readLists();
  const linkPath = pathFromId(draft.id, LINKS_PREFIX);
  const existingRow = keepExisting ? await itemStore().getItem(linkPath) : undefined;
  const existing = projection().parseBlob(existingRow?.data ?? undefined, linkSchema);

  for (const newList of draft.newLists) {
    // A link still in the list needs it: a list with links in it can't be deleted.
    if (existingRow && existing?.listId !== newList.id) continue;
    if (await itemStore().getItem(pathFromId(newList.id, LISTS_PREFIX))) continue;
    await mutations().writeList(
      username,
      {
        path: pathFromId(newList.id, LISTS_PREFIX),
        id: newList.id,
        name: newList.name,
        parentId: null,
        rank: newList.rank,
        createdAt: 0,
        updatedAt: 0,
      },
      {},
    );
  }

  // Not even for a link that still names the tag: deleting a tag leaves its id on every
  // link, so creating it again would put it back on all of them.
  for (const newTag of existingRow ? [] : draft.newTags) {
    if (await itemStore().getItem(pathFromId(newTag.id, TAGS_PREFIX))) continue;
    await mutations().writeTag(
      username,
      {
        path: pathFromId(newTag.id, TAGS_PREFIX),
        id: newTag.id,
        name: newTag.name,
        parentId: null,
        rank: newTag.rank,
        createdAt: 0,
        updatedAt: 0,
      },
      {},
    );
  }

  const listIds = new Set<string>([
    ...existingLists.map((list) => list.id),
    ...draft.newLists.map((list) => list.id),
  ]);
  const listId =
    listIds.has(draft.listId) && draft.listId !== TRASH_ID ? draft.listId : DEFAULT_LIST_ID;

  if (existingRow) {
    // The one repair: the upload can't check the list, so it may have put the link in
    // one that is gone. Only while the link is still where the draft put it. A list this
    // device doesn't know otherwise is another device's edit whose list hasn't arrived.
    if (existing && existing.listId === draft.listId && listId !== draft.listId) {
      await mutations().writeLink(
        username,
        { ...existing, path: linkPath },
        { listId },
        existing.updatedAt,
      );
    }
  } else {
    await mutations().writeLink(
      username,
      {
        path: linkPath,
        url: draft.url,
        listId,
        tagIds: draft.tagIds,
        createdAt: draft.sharedAt,
        updatedAt: draft.sharedAt,
      },
      {},
      // Dated by when it was shared. The links list sorts by these, and a drain lands a
      // run of shares together, in no particular order, maybe days later
      // (docs/share-sheet.md, _a link is dated by its share_).
      draft.sharedAt,
    );
  }

  // The share's title is provisional, so it never replaces one already there. Checked
  // apart from the link: a drain that died between the two writes still owes the title.
  const title = cleanTitle(draft.title);
  const hasTitle =
    keepExisting &&
    title !== undefined &&
    (await readStoredExtraction(draft.id))?.title !== undefined;
  if (title !== undefined && !hasTitle) {
    // The title is a nicety on a link that is saved. An extraction this device could not
    // open (UnreadablePathError) takes no write, and that must not undo the save.
    try {
      await mutations().writeExtraction(username, draft.id, { fields: { title } });
    } catch (err) {
      if (!(err instanceof UnreadablePathError)) throw err;
    }
  }

  // A share is a save, so it counts toward the app-store review prompt — here,
  // because both platforms' shares land through this function in the app's own
  // process (Android's Save, the iOS drain); the iOS share extension can't open
  // the sqlite the count lives in. It only counts: the sheet never asks, and the
  // ask comes on a later save in the app (bracemark-expo lib/review-prompt.ts).
  //
  // The one line here that is NOT idempotent. A draft applied twice — a drain
  // retried after a crash, two drain passes overlapping on one file — rewrites
  // the same entities and counts two saves. Left alone on purpose: the worst it
  // does is bring an ask one save forward, and the guard that would prevent it
  // ("only if the link is new") undercounts instead, since on iOS a sync pull can
  // land the extension's own upload before the drain gets to the draft.
  reviewPrompts().countReviewPromptSave();
}

// Read + parse one outbox file. Null when the bytes are unreadable OR the JSON
// doesn't match the schema — the caller treats both the same, since neither can
// be applied, and a file that throws on read would otherwise abort the whole
// drain and strand every draft behind it.
function readDraft(entry: File): ShareDraft | null {
  try {
    return parseShareDraft(entry.textSync());
  } catch {
    return null;
  }
}

// Park an unreadable outbox file out of the drain's path (see drainShareOutbox).
// Best-effort: if the move itself fails, leaving the file in the outbox is the
// least-bad outcome — the next drain retries it, and it blocks nothing in the
// meantime (the loop moves on to the next file either way).
function quarantine(group: Directory, entry: File): void {
  try {
    const dir = failedDir(group);
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    entry.moveSync(dir);
  } catch {
    // Leave it where it is; the next drain will try again.
  }
}

// Whether the iOS outbox holds anything: what decides if a drain is worth a sync first
// (ShareBridge). Any file counts, readable or not. False on Android.
export function hasQueuedShares(): boolean {
  if (Platform.OS !== 'ios') return false;
  const group = appGroupDir();
  if (!group) return false;
  const dir = outboxDir(group);
  return dir.exists && dir.list().some((entry) => entry instanceof File);
}

// Drain the iOS outbox into the local store — called by the main app on launch
// and foreground, once its store is ready (bracemark-expo's
// components/share-bridge.tsx carries why it waits). Returns the `links/` PATH of
// every draft that landed (the caller kicks a sync off `length`, and hands the
// paths to the gestured extraction — a share IS the save gesture, it just
// reaches the app here instead of through the add screen). Each file is deleted
// only AFTER its local write commits.
//
// A file the drain CAN'T READ is moved to `share/failed/`, never deleted. It
// can't stay in the outbox (it would be retried forever), but destroying it is
// worse: an outbox draft is sometimes the ONLY copy of a share — the
// best-effort upload fails exactly when the user was offline — and the drafts
// most likely to stop parsing are the ones written by an older build, since a
// parked file outlives the code that wrote it and the schemas here carry no
// back-compat slack (see the header). Quarantining keeps that class of mistake
// a recoverable bug report instead of a link the user silently never gets back.
// Nothing reads `failed/` today; sign-out clears it with everything else
// (clearShareData).
//
// A draft another account owns is DELETED, and that is not a breach of the rule
// above. It is readable, and it is not this account's: the sign-out wipe exists
// to remove exactly such a file, and one written after the wipe had run — an
// iOS share extension still saving under the old account — is the file the wipe
// missed. Applying it would put that account's link in this one's library, and
// parking it in `failed/` would keep it on a device now signed in to someone
// else (the header's _a draft belongs to an account_). A same-account draft from
// an earlier sign-in still applies: signing back in to the same account resumes
// it (docs/sessions.md), and an offline share made before an expiry is exactly
// the work the outbox exists to keep.
//
// The owner check needs a draft it can read. The outbox write is not atomic
// (expo-file-system writes a string in place), so a drain that catches an old
// account's draft mid-write sees no parse and quarantines it like any unreadable
// file. It is never applied, but the fragment stays in `failed/` until this
// account signs out: the drain cannot tell whose it is.
//
// No-op when signed out (the drafts wait) or on Android (no outbox exists).
// `keepReadMode` — whether a draft's read-mode copy is stored as it lands: the
// caller's verdict on the plan (`keptCopies`) and the synced save setting, read at
// the drain (ShareBridge). The draft is the gesture; the account decides what it keeps.
// `keepReadModeImages` — whether that copy also keeps the article's images, which this
// app then FETCHES: the caller's verdict on the synced setting and on whether this
// device may fetch for a save at all.
export async function drainShareOutbox(
  options: { keepReadMode?: boolean; keepReadModeImages?: boolean } = {},
): Promise<string[]> {
  if (Platform.OS !== 'ios') return [];
  const session = getSession();
  if (!session) return [];
  const group = appGroupDir();
  if (!group) return [];
  const dir = outboxDir(group);
  // Every copy a draft still in the outbox names — kept from the sweep below.
  const named = new Set<string>();
  if (!dir.exists) {
    sweepCopyFiles(group, named);
    return [];
  }
  const applied: string[] = [];
  for (const entry of dir.list()) {
    if (!(entry instanceof File)) continue;
    const draft = readDraft(entry);
    if (!draft) {
      quarantine(group, entry);
      continue;
    }
    if (draft.owner !== session.username) {
      deleteCopyFile(group, draft.readModeFile);
      entry.delete();
      continue;
    }
    try {
      await applyShareDraft(session.username, draft, { keepExisting: true });
    } catch (err) {
      // The write edge refused the draft's link: this id is a path the pull could not open,
      // so the server already holds something there. One such draft must not stop every
      // draft after it on every launch. It stays in the outbox for a later drain, after
      // the recheck has had its chance to open the path.
      if (err instanceof UnreadablePathError) {
        if (draft.readModeFile !== undefined) named.add(draft.readModeFile);
        continue;
      }
      throw err;
    }
    // Read only when the account keeps it, and the link has none: another device may have
    // taken a copy since the upload, or taken one and deleted it (`done` either way).
    const keepCopy =
      options.keepReadMode === true &&
      draft.readModeFile !== undefined &&
      (await readStoredExtraction(draft.id))?.facets.readMode?.status !== 'done';
    const readMode = keepCopy ? readCopyFile(group, draft.readModeFile) : undefined;
    if (readMode !== undefined) {
      await storeReadMode().storeReadModeCopy(session.username, draft.id, readMode, {
        images: options.keepReadModeImages === true,
      });
    }
    applied.push(pathFromId(draft.id, LINKS_PREFIX));
    entry.delete();
    // After the draft: a copy file outliving its draft is swept; a draft outliving
    // its copy would only lose the copy.
    deleteCopyFile(group, draft.readModeFile);
  }
  sweepCopyFiles(group, named);
  return applied;
}

// --- the Android handoff ---------------------------------------------------------

// Where the Android share activity leaves word of what it saved: one small file
// per link, named for the link's id and holding it, under the app's own
// document directory (there is no App Group on Android, and the activity runs
// in the app's sandbox — share-theme-store's reasoning). It exists because a
// share is a save gesture made on this device, which earns a page fetch at
// extraction mode `saves` (docs/link-extraction.md, _the stance_), and the
// fetch belongs to the main app's LinkPreviewsProvider: the share activity mounts
// no providers, and its process may be gone seconds after Save. On iOS the
// outbox file already is this record — the drain returns the paths it landed.
// Android writes the store itself, so until this marker existed nothing told
// the app which links had arrived by share, and at `saves` they kept their
// provisional title and no image for good.
//
// A file, not a table, and not memory. Memory would do while the process that
// took the share is still the one the user comes back to, and Android reaps a
// cached process freely. A file because a marker has to survive exactly that,
// and because it is the same per-item shape the outbox already has: no
// read-modify-write, and nothing to migrate.
function handoffDir(): Directory {
  return new Directory(Paths.document, 'share/handoff');
}

// Leave the marker for one landed link. Called AFTER the link's write commits,
// so a marker only ever names a link that is in the store: the main app's pass
// can run between any two awaits of a save, and a marker it collected ahead of
// the link would be spent on a path with nothing at it. Best-effort — a marker
// that fails to land costs this share its page fetch, never the link.
function markShareHandoff(linkId: string): void {
  try {
    const dir = handoffDir();
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    new File(dir, linkId).writeSync(linkId);
  } catch {
    // The link is saved and queued either way.
  }
}

// Collect the markers — the main app's half, called by ShareBridge beside the
// iOS drain and under the same rule: only once the store is ready, since what
// the paths are handed to is inert before that. Returns the `links/` PATH of
// each, the drain's own return shape, and removes every file it read: a marker
// is a hint, never the only copy of anything, so one that cannot be read is
// dropped rather than quarantined. No-op on iOS (the outbox is the record).
//
// Never throws, and returns what it had read when something did: a path is
// collected before its file is removed, so a failed delete hands the same link
// over again on the next pass — which `fetchPreviewsNow` absorbs, since a link that
// is no longer pending is not fetched twice — where the other order would lose
// it.
export function takeShareHandoffs(): string[] {
  if (Platform.OS !== 'android') return [];
  const paths: string[] = [];
  try {
    const dir = handoffDir();
    if (!dir.exists) return paths;
    for (const entry of dir.list()) {
      if (!(entry instanceof File)) continue;
      let linkId = '';
      try {
        linkId = entry.textSync();
      } catch {
        // Unreadable: nothing to hand on.
      }
      if (linkId) paths.push(pathFromId(linkId, LINKS_PREFIX));
      entry.delete();
    }
  } catch {
    // What was read is handed on; the rest waits for the next pass.
  }
  return paths;
}

// Rewrite the iOS taxonomy snapshot from the current store — called by the main
// app whenever lists/tags change and after sign-in/first sync. No-op on
// Android (the share activity reads live) and when signed out (clearShareData
// owns removal).
//
// The session is checked again AFTER the reads, and the write skipped unless it
// is still the same account. A pass that began before a sign-out would
// otherwise write the old account's snapshot back after the wipe deleted it:
// the sheet would offer the old account's lists again, and every draft saved
// from it would be refused or deleted as the old account's. clearSession and
// saveSession update the in-memory session before the wipe and before the next
// account's first pass, and nothing awaits between this check and the write.
export async function refreshShareTaxonomy(): Promise<void> {
  if (Platform.OS !== 'ios') return;
  const owner = getSession()?.username;
  if (!owner) return;
  const group = appGroupDir();
  if (!group) return;
  const taxonomy = await readTaxonomyFromDb(owner);
  if (getSession()?.username !== owner) return;
  const file = taxonomyFile(group);
  if (!file.exists) file.create({ intermediates: true, overwrite: true });
  file.writeSync(JSON.stringify(taxonomy));
}

// Remove everything share-related from the App Group container — part of the
// sign-out teardown (clear-data.ts): the snapshot names the account's lists and
// tags, and the outbox (plus its `failed/` quarantine) may hold undrained URLs,
// none of which may outlive the session or leak to the next account. Deletes the
// whole `share/` subtree rather than naming each artifact, so anything added
// under it later is covered by construction — an enumeration here is exactly the
// kind of list that silently misses the next addition. Failure-tolerant like the
// rest of the teardown's file half.
//
// Android has one artifact, the handoff markers: link ids of this account's,
// which the next account's LinkPreviewsProvider must never be handed. Only that
// directory goes — the theme mirror beside it is rewritten by the app itself
// (share-theme-store.ts).
export function clearShareData(): void {
  if (Platform.OS === 'android') {
    // Guarded, because this call was a no-op on Android until the markers
    // existed and the steps after it in clearData must still run.
    try {
      const dir = handoffDir();
      if (dir.exists) dir.delete();
    } catch {
      // A launch with no session runs the teardown again. A marker that outlives
      // even that names a link the next account's store does not hold, so the
      // pass that collects it fetches nothing.
    }
    return;
  }
  if (Platform.OS !== 'ios') return;
  const group = appGroupDir();
  if (!group) return;
  const dir = shareDir(group);
  if (dir.exists) dir.delete();
}

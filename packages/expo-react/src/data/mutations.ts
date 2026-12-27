// The LOCAL WRITE EDGE — the expo sibling of web-react's data/mutations.ts
// (that file is the canonical doc for the semantics: a UI edit writes the
// decrypted blob into `items` AND enqueues a pending op in ONE transaction,
// then the sync engine drains the queue — encrypt → PUT → commit — on the next
// cycle). Platform divergences only here:
//
//  - The transaction is drizzle/expo-sqlite's (db.ts `DbTx`), composed from the
//    tx-taking store helpers: item-store's putItemsTx keeps the row+junction
//    invariant, pending-store's enqueuePutTx rides the same tx — so the store
//    and the durable queue can never disagree about whether an edit happened,
//    exactly like web's Dexie multi-table 'rw' transaction.
//  - expo-sqlite serializes writes on the single connection and the read-merge
//    (`produce(existing)`) runs inside the transaction, so the lost-update
//    window web closes with IndexedDB's rw-lock is closed the same way here.
//
// Ported so far: the shared primitives plus writeLink / writeList / writeTag /
// writeExtraction (what the share sheet needs — docs/share-sheet.md), writePin
// + the deletes (deleteLink / deletePin / deleteExtraction / deleteFile — what
// bulk edit's pin/unpin, remove, and destroy need), and the settings-page trio
// (writeSettingsGeneral, deleteList, deleteTag), bulkWriteEntities (the
// bulk-import primitive), and writeFile (the edit editor's custom-image save).
// One platform divergence on writeFile, deleteFile, and
// bulkWriteEntities: web's decrypted content bytes live in the Dexie record
// itself, so dropping/putting the record IS the delete/restore; here they live
// on disk (file-store.ts), so the row delete is followed by deleteDataFile —
// rows first, files after, the same crash-safe order clear-data uses — and a
// restored blob's bytes land on disk with the row's `hasDataFile` flag marked
// LAST (the engine's materialize ordering).

import { eq } from 'drizzle-orm';
import type { File } from 'expo-file-system';

import {
  type DeviceExtractionMode,
  dropCachedPath,
  type Extraction,
  type ExtractionFileRefField,
  EXTRACTIONS_PREFIX,
  extractionSchema,
  type Facet,
  FILES_PREFIX,
  type LayoutOptionsPatch,
  type Link,
  linkSchema,
  type LinksLayout,
  type LinkSortOn,
  type LinkSortOrder,
  type List,
  listSchema,
  mergeLayoutOptions,
  pathFromId,
  type Pin,
  PINS_PREFIX,
  pinSchema,
  replacedExtractionFileIds,
  SETTINGS_GENERAL_PATH,
  SETTINGS_LAYOUT_PATH,
  type SettingsGeneral,
  settingsGeneralSchema,
  type SettingsLayout,
  settingsLayoutSchema,
  storedOptionsOf,
  type Tag,
  tagSchema,
  type ThemeState,
  toLinkItem,
  UnreadablePathError,
  utf8,
  type WithPath,
} from '@stxapps/shared';

import { type DbTx, getDb, items } from './db';
import { dataFileFor, deleteDataFile, deleteDataFiles, ensureDataFilesDir } from './file-store';
import {
  deleteItemsTx,
  type ItemRow,
  itemUpdatedAtsTx,
  markItemDataFile,
  putItemsTx,
} from './item-store';
import { enqueueDeleteTx, enqueuePutsTx, enqueuePutTx } from './pending-store';
import { type ItemRecord, parseBlob, toItemRecord } from './projection';
import { type LinkItem } from './queries';
import { assertAccountOwnsStoreTx, unreadablePathSet, unreadablePathSetTx } from './sync-store';

// Persist one path's bytes locally and queue the upload, producing the bytes
// INSIDE the transaction from the path's current row — the base primitive every
// entity write shares (see web-react mutations.ts for the full rationale:
// `baseUpdatedAt` is the path's current server stamp, 0 for a fresh create; the
// engine restamps on commit).
function writeBytesWith(
  username: string,
  path: string,
  produce: (existing: ItemRow | undefined) => Uint8Array,
): void {
  getDb().transaction((tx: DbTx) => {
    assertAccountOwnsStoreTx(tx, username);
    // Refuse a put to a path the unreadable record holds (web-react's assertPathWritable),
    // read at the moment of the write.
    if (unreadablePathSetTx(tx, username).has(path)) throw new UnreadablePathError(path);
    const existing = tx.select().from(items).where(eq(items.path, path)).get();
    const baseUpdatedAt = existing?.updatedAt ?? 0;
    const bytes = produce(existing);
    putItemsTx(tx, [toItemRecord(path, baseUpdatedAt, bytes)]);
    enqueuePutTx(tx, username, path, baseUpdatedAt);
  });
  // AFTER the commit: the read layer's memo is versioned by (updatedAt,
  // itemUpdatedAt), and a local write freezes the first while the second has only
  // millisecond resolution — so two writes to one path inside a millisecond are
  // invisible to it and the reader would keep serving the first one's decode
  // (@stxapps/shared sync/decode-cache.ts). Every local write goes through here.
  dropCachedPath(path);
}

// The merging JSON layer over writeBytesWith — produce the PATHLESS entity blob
// from the current row, encode, put (web's writeEntityWith). `path` is the
// store key, never inside the ciphertext (shared entities.ts).
function writeEntityWith<T extends object>(
  username: string,
  path: string,
  produce: (existing: ItemRow | undefined) => T,
): void {
  writeBytesWith(username, path, (existing) => utf8(JSON.stringify(produce(existing))));
}

// Persist one entity locally and queue it for upload — the non-merging JSON
// path (web's writeEntity): strip the app-only `path`, encode, write.
function writeEntity<T extends WithPath<object>>(username: string, item: T): void {
  const { path, ...entity } = item;
  writeEntityWith(username, path, () => entity);
}

// Delete one entity by path: drop the local row (with its junction rows —
// deleteItemsTx keeps the db.ts invariant) and queue the server delete in the
// SAME transaction, mirroring writeBytesWith's atomicity (web's deleteEntity;
// see there for the full semantics: `baseUpdatedAt` is the reconcile base, a
// path with no local row is a local no-op + harmless tombstone upstream).
// Entity-agnostic; the named per-namespace deletes below are the public
// surface, and callers gate the higher-level rules.
function deleteEntity(username: string, path: string): void {
  getDb().transaction((tx: DbTx) => {
    assertAccountOwnsStoreTx(tx, username);
    const existing = tx.select().from(items).where(eq(items.path, path)).get();
    const baseUpdatedAt = existing?.updatedAt ?? 0;
    deleteItemsTx(tx, [path]);
    enqueueDeleteTx(tx, username, path, baseUpdatedAt);
  });
  // Same invalidation as the put path: a re-create landing in the same millisecond
  // would otherwise read back the pre-delete decode.
  dropCachedPath(path);
}

// One raw entity to restore: its items/R2 path + either the pathless plaintext
// object (entity namespaces) or raw blob bytes (`files/` content) — web
// mutations.ts's RawEntityEntry, verbatim.
export interface RawEntityEntry {
  path: string;
  data: object | Uint8Array;
}

// Batched raw put — the bulk-import primitive (data/import-all-data.ts), web's
// bulkWriteEntities in contract: N entities land atomically (rows + pending
// ops in ONE transaction), createdAt/updatedAt are NOT restamped (a
// Bracemark-backup restore round-trips the original timestamps), and callers
// validate each blob against its namespace schema BEFORE calling. Platform
// divergence: a `files/` content entry's bytes go to DISK (file-store), not
// the row — file first, then the row+op transaction, then the `hasDataFile`
// flag, so a crash at any point reads as "not materialized" and the store
// never claims bytes the disk doesn't have (loadEntityContent's ordering).
// skipExisting rechecks existence inside that transaction, because the restore's
// earlier scan can be stale after a yield. Returns the paths actually written.
export async function bulkWriteEntities(
  username: string,
  entries: RawEntityEntry[],
  options: { skipExisting?: boolean } = {},
): Promise<string[]> {
  if (entries.length === 0) return [];
  const written: string[] = [];

  const contentPaths: string[] = [];

  // Set-at-a-time, not row-at-a-time: one stamp read, one batched put and one
  // batched enqueue for the whole call. A select + put + enqueue per entity was
  // ~6 ms each on the simulator, nearly all of it drizzle building and
  // preparing statements (docs/data-lifecycle.md, _readings — expo_).
  getDb().transaction((tx: DbTx) => {
    assertAccountOwnsStoreTx(tx, username);
    const unreadable = unreadablePathSetTx(tx, username);
    const stamps = itemUpdatedAtsTx(
      tx,
      entries.map(({ path }) => path),
    );
    const records: ItemRecord[] = [];
    const puts: { path: string; baseUpdatedAt: number }[] = [];
    for (const { path, data } of entries) {
      // A recorded path exists on the server, this device just can't open it: "skip
      // existing" is the honest answer for a restore, and anything else would overwrite it.
      if (unreadable.has(path)) {
        if (options.skipExisting) continue;
        throw new UnreadablePathError(path);
      }
      if (options.skipExisting && stamps.has(path)) continue;
      written.push(path);
      if (data instanceof Uint8Array) {
        ensureDataFilesDir();
        deleteDataFile(path);
        const file = dataFileFor(path);
        file.create({ intermediates: true, overwrite: true });
        file.writeSync(data);
        contentPaths.push(path);
      }
      const baseUpdatedAt = stamps.get(path) ?? 0;
      // Content rows carry no bytes (the disk file above is the payload);
      // entity rows project their query columns from the encoded blob.
      records.push(
        data instanceof Uint8Array
          ? toItemRecord(path, baseUpdatedAt)
          : toItemRecord(path, baseUpdatedAt, utf8(JSON.stringify(data))),
      );
      puts.push({ path, baseUpdatedAt });
    }
    putItemsTx(tx, records);
    enqueuePutsTx(tx, username, puts);
  });
  for (const path of written) dropCachedPath(path);

  for (const path of contentPaths) await markItemDataFile(path, true);
  return written;
}

// The user-authored fields a link edit may touch — see web-react mutations.ts
// (the extracted display fields live in `extractions/{id}.enc`, never here).
export type LinkPatch = Partial<
  Pick<Link, 'url' | 'tagIds' | 'listId' | 'note' | 'customTitle' | 'customImageId'>
>;

// One link's share of a batched write — web mutations.ts's LinkEdit, verbatim
// (per-link, because the retag dialog's patch resolves against each link's own
// `tagIds`).
export interface LinkEdit {
  link: WithPath<Link>;
  patch: LinkPatch;
}

// Batched delete by path — web's bulkDeleteEntities in contract (N rows leave
// `items` and N tombstones enter the queue in ONE transaction, so a bulk action
// is one live-read re-run and one repaint instead of one per path), plus the
// platform half deleteFile carries: the decrypted bytes of a `files/` path live
// ON DISK here, so rows go first and the plaintext files after — a crash in
// between leaves only an invisible orphan file (clear-data's order). Paths in
// other namespaces have no data file, so that pass is a no-op for them.
export async function bulkDeleteEntities(username: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  getDb().transaction((tx: DbTx) => {
    assertAccountOwnsStoreTx(tx, username);
    for (const path of paths) {
      const existing = tx.select().from(items).where(eq(items.path, path)).get();
      const baseUpdatedAt = existing?.updatedAt ?? 0;
      deleteItemsTx(tx, [path]);
      enqueueDeleteTx(tx, username, path, baseUpdatedAt);
    }
  });
  for (const path of paths) dropCachedPath(path);
  deleteDataFiles(paths);
}

// Apply N patched links in ONE transaction — web's bulkWriteLinks in contract:
// same per-link semantics as writeLink (stamps `updatedAt`, stamps `createdAt` on
// a first write, validates against `linkSchema`), the current blob re-read inside
// the transaction so there is no window between the read and the put, and a link
// gone entirely falls back to the caller's snapshot (LWW for edit-vs-delete).
export async function bulkWriteLinks(username: string, edits: LinkEdit[]): Promise<void> {
  if (edits.length === 0) return;
  const now = Date.now();
  getDb().transaction((tx: DbTx) => {
    assertAccountOwnsStoreTx(tx, username);
    const unreadable = unreadablePathSetTx(tx, username);
    for (const { link, patch } of edits) {
      const { path, ...snapshot } = link;
      if (unreadable.has(path)) throw new UnreadablePathError(path);
      const existing = tx.select().from(items).where(eq(items.path, path)).get();
      const stored = existing?.data ? parseBlob(existing.data, linkSchema) : undefined;
      // The stored blob is clean by construction; the snapshot fallback is a row
      // the UI is holding, so it goes through the same strip writeLink applies.
      const current: Link = stored ?? toLinkItem(snapshot as LinkItem);
      const next: Link = {
        ...current,
        ...patch,
        createdAt: current.createdAt === 0 ? now : current.createdAt,
        updatedAt: now,
      };
      if (!linkSchema.safeParse(next).success) {
        throw new Error(`bulkWriteLinks: invalid link ${path}`);
      }
      const baseUpdatedAt = existing?.updatedAt ?? 0;
      putItemsTx(tx, [toItemRecord(path, baseUpdatedAt, utf8(JSON.stringify(next)))]);
      enqueuePutTx(tx, username, path, baseUpdatedAt);
    }
  });
  for (const { link } of edits) dropCachedPath(link.path);
}

// Apply a patch to a link and write it — create (new `links/{id}.enc`) or edit.
// Same body as web's writeLink: stamps `updatedAt` now (and `createdAt` on
// first write), validates against `linkSchema` before the write. `now` is a parameter
// for one caller, a shared link landing after the fact, whose time is when it was
// shared (share-store's applyShareDraft).
export async function writeLink(
  username: string,
  link: WithPath<Link>,
  patch: LinkPatch,
  now: number = Date.now(),
): Promise<void> {
  const next: WithPath<Link> = {
    // `toLinkItem` first — web mutations.ts's rule: a caller's row snapshot is a
    // `LinkView`, and its joined display fields must not enter the blob.
    ...toLinkItem(link),
    ...patch,
    createdAt: link.createdAt === 0 ? now : link.createdAt,
    updatedAt: now,
  };
  const { path: _path, ...blob } = next;
  if (!linkSchema.safeParse(blob).success) {
    throw new Error(`writeLink: invalid link ${link.path}`);
  }
  writeEntity(username, next);
}

// Delete one link: drop its `links/{id}.enc`. Thin like web's — higher-level
// cleanup (its pin, its extraction, its `files/` content) is the caller's
// concern (use-link-mutations.destroy).
export async function deleteLink(username: string, link: WithPath<Link>): Promise<void> {
  deleteEntity(username, link.path);
}

// Apply a patch to a list and write it — create (new `lists/{id}.enc`) or edit.
// Same body as web's writeList, including the first-edit-of-a-system-default
// stamp (`createdAt === 0` → now).
export async function writeList(
  username: string,
  list: WithPath<List>,
  patch: Partial<Pick<List, 'name' | 'parentId' | 'rank'>>,
): Promise<void> {
  const now = Date.now();
  const next: WithPath<List> = {
    ...list,
    ...patch,
    createdAt: list.createdAt === 0 ? now : list.createdAt,
    updatedAt: now,
  };
  const { path: _path, ...blob } = next;
  if (!listSchema.safeParse(blob).success) {
    throw new Error(`writeList: invalid list ${list.id}`);
  }
  writeEntity(username, next);
}

// Delete one list. Thin like web's deleteList — callers gate the higher-level
// rules (system lists aren't deletable, a non-empty list keeps its links)
// before reaching here (use-list-mutations.destroy).
export async function deleteList(username: string, list: WithPath<List>): Promise<void> {
  deleteEntity(username, list.path);
}

// Apply a patch to a tag and write it — create (new `tags/{id}.enc`) or edit.
// Same body as web's writeTag.
export async function writeTag(
  username: string,
  tag: WithPath<Tag>,
  patch: Partial<Pick<Tag, 'name' | 'parentId' | 'rank'>>,
): Promise<void> {
  const now = Date.now();
  const next: WithPath<Tag> = {
    ...tag,
    ...patch,
    createdAt: tag.createdAt === 0 ? now : tag.createdAt,
    updatedAt: now,
  };
  const { path: _path, ...blob } = next;
  if (!tagSchema.safeParse(blob).success) {
    throw new Error(`writeTag: invalid tag ${tag.id}`);
  }
  writeEntity(username, next);
}

// Delete one tag: drop its `tags/{id}.enc`. Thin like deleteList — a dangling
// `tagIds` reference left on a link is NORMAL and skipped at read time (shared
// entities.ts), so there's no link rewrite to do here.
export async function deleteTag(username: string, tag: WithPath<Tag>): Promise<void> {
  deleteEntity(username, tag.path);
}

// Patch the synced general-settings blob (`settings/general.enc`) and write it —
// web's writeSettingsGeneral, verbatim in contract (see there: a single
// well-known path, so it READS the current blob and merges inside the write
// transaction; the loose schema round-trips unknown fields; writers stay strict
// — `LinksLayout` — while readers stay forgiving).
export async function writeSettingsGeneral(
  username: string,
  patch: {
    linksLayout?: LinksLayout;
    serverExtraction?: boolean;
    deviceExtractionMode?: DeviceExtractionMode;
    keepReadModeOnSave?: boolean;
    keepReadModeOnShare?: boolean;
    keepReadModeImages?: boolean;
    keepScreenshotOnSave?: boolean;
    theme?: ThemeState;
    sortOn?: LinkSortOn;
    sortOrder?: LinkSortOrder;
  },
): Promise<void> {
  const now = Date.now();
  writeEntityWith(username, SETTINGS_GENERAL_PATH, (existing) => {
    const current: SettingsGeneral = parseBlob(
      existing?.data ?? undefined,
      settingsGeneralSchema,
    ) ?? {
      createdAt: 0,
      updatedAt: 0,
    };
    const next: SettingsGeneral = {
      ...current,
      ...patch,
      createdAt: current.createdAt === 0 ? now : current.createdAt,
      updatedAt: now,
    };
    if (!settingsGeneralSchema.safeParse(next).success) {
      throw new Error('writeSettingsGeneral: invalid settings');
    }
    return next;
  });
}

// Patch the synced layout-settings blob (`settings/layout.enc` — the links layout,
// its sort and every layout's options) and write it: the Sync side of the pack.
// The same read-merge-inside-the-write-transaction shape as writeSettingsGeneral,
// with the options merged one level deeper (mergeLayoutOptions) so an option, a
// field id or a layout a newer client wrote survives this client's write.
//
// THE TRANSITION MIRROR. The layout and the sort moved here from `general.enc`, and
// clients from before the move still read them there only — so while they are in
// use, a write of any of the three ALSO writes it to `general.enc`. That second
// write carries the old overwrite risk for those fields, no worse than before the
// move; removing it is a tracked follow-up (docs/link-layouts.md, _the move_).
export async function writeSettingsLayout(
  username: string,
  patch: {
    linksLayout?: LinksLayout;
    sortOn?: LinkSortOn;
    sortOrder?: LinkSortOrder;
    options?: LayoutOptionsPatch;
  },
): Promise<void> {
  const { options, ...pack } = patch;
  const now = Date.now();
  writeEntityWith(username, SETTINGS_LAYOUT_PATH, (existing) => {
    const current: SettingsLayout = parseBlob(
      existing?.data ?? undefined,
      settingsLayoutSchema,
    ) ?? {
      createdAt: 0,
      updatedAt: 0,
    };
    const next: SettingsLayout = {
      ...current,
      ...pack,
      ...(options ? mergeLayoutOptions(storedOptionsOf(current), options) : {}),
      createdAt: current.createdAt === 0 ? now : current.createdAt,
      updatedAt: now,
    };
    if (!settingsLayoutSchema.safeParse(next).success) {
      throw new Error('writeSettingsLayout: invalid settings');
    }
    return next;
  });
  if (Object.keys(pack).length > 0) await writeSettingsGeneral(username, pack);
}

// Apply a patch to a pin and write it — the put side of pin/reorder. Same body
// as web's writePin (only `rank` is ever patched today).
export async function writePin(
  username: string,
  pin: WithPath<Pin>,
  patch: Partial<Pick<Pin, 'rank'>>,
): Promise<void> {
  const now = Date.now();
  const next: WithPath<Pin> = {
    ...pin,
    ...patch,
    createdAt: pin.createdAt === 0 ? now : pin.createdAt,
    updatedAt: now,
  };
  const { path: _path, ...blob } = next;
  if (!pinSchema.safeParse(blob).success) {
    throw new Error(`writePin: invalid pin ${pin.id}`);
  }
  writeEntity(username, next);
}

// Unpin: delete the link's `pins/{id}.enc` marker. Keyed by the link's id (a
// pin shadows its link — shared entities.ts), like web's deletePin, so callers
// never build the path themselves. The link itself is untouched.
export async function deletePin(username: string, linkId: string): Promise<void> {
  deleteEntity(username, pathFromId(linkId, PINS_PREFIX));
}

// writePin / deletePin over a selection, each in ONE transaction — web's
// bulkWritePins / bulkDeletePins, same contract (each pin stamped and validated as
// writePin does it; the caller mints the ranks).
export async function bulkWritePins(username: string, pins: WithPath<Pin>[]): Promise<void> {
  const now = Date.now();
  const entries = pins.map((pin) => {
    const { path, ...blob } = {
      ...pin,
      createdAt: pin.createdAt === 0 ? now : pin.createdAt,
      updatedAt: now,
    };
    if (!pinSchema.safeParse(blob).success) {
      throw new Error(`bulkWritePins: invalid pin ${pin.id}`);
    }
    return { path, data: blob };
  });
  await bulkWriteEntities(username, entries);
}

export function bulkDeletePins(username: string, linkIds: readonly string[]): Promise<void> {
  return bulkDeleteEntities(
    username,
    linkIds.map((linkId) => pathFromId(linkId, PINS_PREFIX)),
  );
}

// One extraction facet name / the machine-written display fields / one
// write-back's payload — web-react mutations.ts's types, verbatim.
export type ExtractionFacet = keyof Extraction['facets'];
export type ExtractionFields = Partial<
  Pick<
    Extraction,
    'title' | 'imageId' | 'readModeId' | 'readModeImagesId' | 'screenshotId' | 'pageCopyId'
  >
>;
export interface ExtractionPatch {
  fields?: ExtractionFields;
  facet?: ExtractionFacet;
  state?: Facet;
}

// Ask before doing the work — web-react's assertExtractionWritable: throws
// UnreadablePathError when this device could not open the server's copy of the link's
// extraction. The capture flows call it before they fetch or write a blob.
export async function assertExtractionWritable(username: string, linkId: string): Promise<void> {
  const path = pathFromId(linkId, EXTRACTIONS_PREFIX);
  if ((await unreadablePathSet(username)).has(path)) throw new UnreadablePathError(path);
}

// Read-merge-write one link's `extractions/{id}.enc` — the MACHINE half of a
// link. Same body as web's writeExtraction, including the writer-owned
// `attempts` derivation on a `failed` write (see there for the full rationale);
// the read-merge shares the put's transaction, so the count is exact.
export async function writeExtraction(
  username: string,
  linkId: string,
  patch: ExtractionPatch,
): Promise<void> {
  const now = Date.now();
  const path = pathFromId(linkId, EXTRACTIONS_PREFIX);
  // The `files/` blobs this write stops referencing — see web-react's writeExtraction.
  let replaced: string[] = [];
  writeEntityWith(username, path, (existing) => {
    const current: Extraction = parseBlob(existing?.data ?? undefined, extractionSchema) ?? {
      id: linkId,
      facets: {},
      createdAt: 0,
      updatedAt: 0,
    };
    const facets =
      patch.facet && patch.state
        ? {
            ...current.facets,
            [patch.facet]:
              patch.state.status === 'failed'
                ? { ...patch.state, attempts: (current.facets[patch.facet]?.attempts ?? 0) + 1 }
                : patch.state,
          }
        : current.facets;
    const next: Extraction = {
      ...current,
      ...patch.fields,
      facets,
      createdAt: current.createdAt === 0 ? now : current.createdAt,
      updatedAt: now,
    };
    if (!extractionSchema.safeParse(next).success) {
      throw new Error(`writeExtraction: invalid extraction ${linkId}`);
    }
    replaced = replacedExtractionFileIds(current, next);
    return next;
  });
  for (const fileId of replaced) await deleteFile(username, fileId);
}

// The kept copies a user can remove one at a time — web-react mutations.ts's
// `KeptCopyFacet` / `removeKeptCopy`, ported. See there for why the facet stays
// `done` with a `removedAt` marker rather than being deleted, and why a copy that is
// already gone ABORTS the write instead of writing the extraction back.
export type KeptCopyFacet = 'readMode' | 'screenshot';
// A read-mode copy is two blobs — the text and its image pack — and removing the copy
// removes both (web-react mutations.ts, KEPT_COPY_FIELDS).
const KEPT_COPY_FIELDS = {
  readMode: ['readModeId', 'readModeImagesId'],
  screenshot: ['screenshotId'],
} as const satisfies Record<KeptCopyFacet, readonly ExtractionFileRefField[]>;
const NOTHING_TO_REMOVE = Symbol('nothing to remove');

export async function removeKeptCopy(
  username: string,
  linkId: string,
  facet: KeptCopyFacet,
): Promise<boolean> {
  const path = pathFromId(linkId, EXTRACTIONS_PREFIX);
  const now = Date.now();
  let removed: string[] = [];
  try {
    writeEntityWith(username, path, (existing) => {
      const change = withoutKeptCopies(
        parseBlob(existing?.data ?? undefined, extractionSchema),
        [facet],
        now,
        linkId,
      );
      if (!change) throw NOTHING_TO_REMOVE;
      removed = change.fileIds;
      return change.next;
    });
  } catch (err) {
    if (err === NOTHING_TO_REMOVE) return false;
    throw err;
  }
  for (const fileId of removed) await deleteFile(username, fileId);
  return removed.length > 0;
}

// removeKeptCopy over a selection — web-react's removeKeptCopies, same contract
// (see there): the extractions in ONE transaction, decided per link inside it (a
// link without a copy is skipped, never written back; an unreadable path with one
// refuses the batch), then the blobs in one bulkDeleteEntities, which also removes their
// plaintext files from disk — the refs first, as removeKeptCopy orders it.
export async function removeKeptCopies(
  username: string,
  linkIds: readonly string[],
  facets: readonly KeptCopyFacet[],
): Promise<number> {
  const ids = [...new Set(linkIds)];
  if (ids.length === 0 || facets.length === 0) return 0;
  const now = Date.now();
  let copies = 0;
  const written: string[] = [];
  const fileIds: string[] = [];
  getDb().transaction((tx: DbTx) => {
    assertAccountOwnsStoreTx(tx, username);
    const unreadable = unreadablePathSetTx(tx, username);
    const records: ItemRecord[] = [];
    const puts: { path: string; baseUpdatedAt: number }[] = [];
    for (const linkId of ids) {
      const path = pathFromId(linkId, EXTRACTIONS_PREFIX);
      const existing = tx.select().from(items).where(eq(items.path, path)).get();
      const change = withoutKeptCopies(
        parseBlob(existing?.data ?? undefined, extractionSchema),
        facets,
        now,
        linkId,
      );
      if (!change) continue;
      if (unreadable.has(path)) throw new UnreadablePathError(path);
      const baseUpdatedAt = existing?.updatedAt ?? 0;
      records.push(toItemRecord(path, baseUpdatedAt, utf8(JSON.stringify(change.next))));
      puts.push({ path, baseUpdatedAt });
      written.push(path);
      fileIds.push(...change.fileIds);
      copies += change.copies;
    }
    if (records.length === 0) return;
    putItemsTx(tx, records);
    enqueuePutsTx(tx, username, puts);
  });
  for (const path of written) dropCachedPath(path);
  await bulkDeleteEntities(
    username,
    fileIds.map((fileId) => pathFromId(fileId, FILES_PREFIX)),
  );
  return copies;
}

// What removing kept copies does to an extraction — web-react's withoutKeptCopies,
// verbatim: each of `facets` holding a copy has its refs cleared and is marked `done`
// with a `removedAt`; undefined when none holds one, the cue to write nothing.
function withoutKeptCopies(
  current: Extraction | undefined,
  facets: readonly KeptCopyFacet[],
  now: number,
  linkId: string,
): { next: Extraction; fileIds: string[]; copies: number } | undefined {
  if (!current) return undefined;
  const held = facets.filter((facet) => KEPT_COPY_FIELDS[facet].some((field) => current[field]));
  if (held.length === 0) return undefined;
  const next: Extraction = { ...current, facets: { ...current.facets }, updatedAt: now };
  for (const facet of held) {
    for (const field of KEPT_COPY_FIELDS[facet]) next[field] = undefined;
    next.facets[facet] = {
      ...(current.facets[facet] ?? { status: 'done', attempts: 0 }),
      status: 'done',
      removedAt: now,
    };
  }
  if (!extractionSchema.safeParse(next).success) {
    throw new Error(`removeKeptCopy: invalid extraction ${linkId}`);
  }
  return { next, fileIds: replacedExtractionFileIds(current, next), copies: held.length };
}

// Delete one link's `extractions/{id}.enc` — the machine half's counterpart of
// deleteLink, keyed by the link's id like writeExtraction. The `files/` blobs
// the extraction references are the caller's concern (same split as
// deleteLink's header).
export async function deleteExtraction(username: string, linkId: string): Promise<void> {
  deleteEntity(username, pathFromId(linkId, EXTRACTIONS_PREFIX));
}

// Persist a `files/{id}.enc` content blob from a local source file and queue
// its upload — web's writeFile with the platform twist: web takes BYTES (they
// live in the Dexie row), here the payload is a source `File` COPIED
// path-to-path onto the store's location (file bytes never enter the JS heap —
// file-store.ts's doctrine; the picker/resizer hand us a file uri, not bytes).
// Ordering is bulkWriteEntities' content branch: plaintext file first, then the
// row + pending op (row carries no bytes), then the `hasDataFile` flag LAST — a
// crash at any point reads as "not materialized". The copy runs INSIDE the
// transaction, after its ownership check: a file copied first would land for an
// account already signed out, where clearData's wipe can no longer reach it.
// The sync engine's uploadOne already handles the queued put (native encrypt
// to a temp .enc, stream upload) with no further wiring.
export async function writeFile(username: string, fileId: string, source: File): Promise<void> {
  const path = pathFromId(fileId, FILES_PREFIX);

  getDb().transaction((tx: DbTx) => {
    assertAccountOwnsStoreTx(tx, username);
    ensureDataFilesDir();
    deleteDataFile(path);
    source.copySync(dataFileFor(path));
    const existing = tx.select().from(items).where(eq(items.path, path)).get();
    const baseUpdatedAt = existing?.updatedAt ?? 0;
    putItemsTx(tx, [toItemRecord(path, baseUpdatedAt)]);
    enqueuePutTx(tx, username, path, baseUpdatedAt);
  });

  await markItemDataFile(path, true);
}

// Delete a `files/{id}.enc` content blob — web's deleteFile, plus the expo
// half: the decrypted bytes live ON DISK here (file-store.ts), not in the row,
// so the row delete is followed by the plaintext file's — rows first, files
// after, so a crash in between leaves only an invisible orphan file
// (clear-data's order). Callers drop the reference (via writeLink/writeExtraction)
// before or with this, so locally a briefly-dangling ref reads as "no bytes"
// (readFileBytes → undefined). On the wire the push commits deletes before puts
// (web-react's deleteFile has the consequence).
export async function deleteFile(username: string, fileId: string): Promise<void> {
  const path = pathFromId(fileId, FILES_PREFIX);
  deleteEntity(username, path);
  deleteDataFile(path);
}

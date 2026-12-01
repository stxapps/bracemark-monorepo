// Read/write helpers over the `items` table and its junction tables — where web
// calls Dexie's `db.items` directly, expo funnels through this store so the
// db.ts invariant has one owner: the junction rows (`item_tag_ids`,
// `item_facet_statuses`) are written in the SAME transaction as their `items`
// row, from the SAME projected record (projection.ts), so the queryable
// projection can never drift from the bytes it was derived from. Deliberately
// tiny and side-effect-light — no network, no React — like its sibling stores
// (pending-store, sync-store).
//
// Reads return the raw nullable row (`ItemRow`); `ItemRecord` (projection.ts,
// undefined-based) is the write-side shape. The engine only ever reads the sync
// fields (`updatedAt`, `data`, `hasDataFile`), so reads don't join the junction
// tables back in — the read layer queries those directly.

import { and, count, eq, gt, gte, inArray, lt, or, sql } from 'drizzle-orm';

import { chunk, FILES_PREFIX } from '@stxapps/shared';

import {
  type DbTx,
  getDb,
  itemFacetStatuses,
  items,
  itemTagIds,
  prefixEnd,
  rowsPerStatement,
  upsertExcludedSet,
  valuesList,
  valuesPerStatement,
} from './db';
// The queue's owner answers "is this path queued?" — this store composes that read
// into its own guarded writes (putItemsUnqueued / deleteItemsUnqueued) rather than
// querying `pending_ops` itself. One direction only; pending-store never imports back.
import { type PendingOpRecord, queuedPathsTx, queuedWriteIdTx } from './pending-store';
import type { ItemRecord } from './projection';
import { assertAccountOwnsStoreTx, forgetUnreadablePathsTx } from './sync-store';

export type ItemRow = typeof items.$inferSelect;

// Keep `IN (...)` lists comfortably under SQLite's bound-variable ceiling; the
// engine's batches (≤1000 paths) split into a couple of chunks.
const IN_BATCH = 500;

// Full-replace row semantics, like Dexie's `put`: every column is set, so a
// field the record omits is cleared, not kept. `hasDataFile` in particular
// always resets to null here — the projector never sets it (projection.ts), and
// a re-stored content record SHOULD drop its materialization claim (the engine
// deletes the on-disk plaintext in the same breath); loadEntityContent re-marks
// it after it re-materializes.
function toRow(r: ItemRecord): ItemRow {
  return {
    path: r.path,
    updatedAt: r.updatedAt,
    data: r.data ?? null,
    hasDataFile: null,
    itemType: r.itemType ?? null,
    itemCreatedAt: r.itemCreatedAt ?? null,
    itemUpdatedAt: r.itemUpdatedAt ?? null,
    itemListId: r.itemListId ?? null,
    itemUrl: r.itemUrl ?? null,
    itemUrlKey: r.itemUrlKey ?? null,
  };
}

export async function getItem(path: string): Promise<ItemRow | undefined> {
  return getDb().select().from(items).where(eq(items.path, path)).get();
}

// The row an op's upload is about to send, read TOGETHER WITH whether the queue
// still holds that very op — one transaction, so no local write can land between
// the two. An op carries no bytes, and the engine reads each record only when its
// own upload starts; without this pairing an op read at the top of a cycle uploads
// whatever the row holds by then, which can be a later write naming a `files/`
// blob the cycle holds no op for (sync/engine.ts uploadOne, and web's twin).
// `stillQueued` is false when a later write replaced the op, or it is gone.
//
// For a content path this pins the ROW and its `hasDataFile` claim; the plaintext
// itself is read off disk by the native encrypt afterwards, as it always was.
export async function getItemForOp(
  op: PendingOpRecord,
): Promise<{ row: ItemRow | undefined; stillQueued: boolean }> {
  return getDb().transaction((tx) => ({
    stillQueued: queuedWriteIdTx(tx, op.username, op.path) === op.writeId,
    row: tx.select().from(items).where(eq(items.path, op.path)).get(),
  }));
}

// Order-aligned with the input like Dexie's bulkGet: result[i] is paths[i]'s
// row, or undefined if unknown locally.
export async function bulkGetItems(paths: string[]): Promise<(ItemRow | undefined)[]> {
  const byPath = new Map<string, ItemRow>();
  for (const batch of chunk(paths, IN_BATCH)) {
    const rows = getDb().select().from(items).where(inArray(items.path, batch)).all();
    for (const row of rows) byPath.set(row.path, row);
  }
  return paths.map((p) => byPath.get(p));
}

// The stored server stamp (`updatedAt`) of each of `paths` that has a row, in
// the caller's transaction — the write edge's `baseUpdatedAt` read for a whole
// batch in `IN_BATCH`-sized statements, rather than a select per path
// (mutations.ts bulkWriteEntities). Only the two columns, so no `data` blob is
// read off the page. Tx-taking for the reason pending-store's queuedPathsTx is:
// the answer is only sound inside the transaction that writes on it.
export function itemUpdatedAtsTx(tx: DbTx, paths: string[]): Map<string, number> {
  const stamps = new Map<string, number>();
  for (const batch of chunk(paths, IN_BATCH)) {
    const rows = tx
      .select({ path: items.path, updatedAt: items.updatedAt })
      .from(items)
      .where(inArray(items.path, batch))
      .all();
    for (const row of rows) stamps.set(row.path, row.updatedAt);
  }
  return stamps;
}

// The third key shape, after one path and many: every row under one namespace
// PREFIX, as the half-open primary-key range `[prefix, prefixEnd(prefix))` — an
// index range scan (the explicit form of Dexie's `startsWith`; a LIKE prefix
// only uses the index under extra pragmas). The bound itself is db.ts's, beside
// the DDL that declares the key. Sync, unlike its siblings above: all three
// callers scan inside sync builders, and the expo driver is sync anyway.
//
// Rows come back RAW because the callers differ only in how they decode them —
// the read edge merges the path in (queries.ts `readNamespace` → `WithPath`),
// and the backup keeps path and entity separate (export-all-data.ts
// `readRawNamespace`). The import side needs no blob at all and reads
// `namespaceUrlKeys` below. Decoding belongs to each caller; the range belongs here.
export function namespaceRows(prefix: string): ItemRow[] {
  return getDb()
    .select()
    .from(items)
    .where(and(gte(items.path, prefix), lt(items.path, prefixEnd(prefix))))
    .all();
}

// The same range a page at a time: up to `limit` rows whose path sorts after
// `after` ('' starts at the prefix), in path order, so the last row's path is
// the next call's `after`. For a caller that yields between pages. Handing a
// whole namespace across in one `.all()` is one block of the JS thread however
// the caller chunks what it decodes: 10,000 links took ~0.9 s on the Android
// emulator, ~0.7 s of it inside expo-sqlite's `getAllSync`
// (docs/data-lifecycle.md, _readings — expo_, **2026-10-24, the gather
// profiled**). Path order is the primary key's, so SQLite pages it off the
// index with no sort.
export function namespaceRowsPage(prefix: string, after: string, limit: number): ItemRow[] {
  return getDb()
    .select()
    .from(items)
    .where(
      and(
        after === '' ? gte(items.path, prefix) : gt(items.path, after),
        lt(items.path, prefixEnd(prefix)),
      ),
    )
    .orderBy(items.path)
    .limit(limit)
    .all();
}

// The sweeps' reads (data/sweep-dangling-extractions.ts, sweep-orphan-files.ts):
// keys and stamps only, so no `data` blob comes off a page for a scan that is
// normally answered without one.

// The paths under `prefix` with no co-keyed row under `shadowPrefix` — the
// dangling-extraction sweep's read (`extractions/{id}` with no `links/{id}`), as
// ONE statement that returns only the misses. The answer is normally no rows,
// and the sweep runs after the first cycle of every launch, on a driver that is
// sync: reading every extraction path across and then probing for its link in
// `IN` batches blocked the JS thread for the whole library, to learn nothing.
// Here the range scan and the probes both stay on the primary-key index, inside
// SQLite. The prefix swap is `rekey`'s, with the length from the constant
// (queries.ts extractionPathSql is the same swap the other way).
export function pathsWithoutShadow(prefix: string, shadowPrefix: string): string[] {
  const path = sql.identifier(items.path.name);
  return getDb()
    .all<{ path: string }>(
      sql`SELECT e.${path} AS path FROM ${items} e
          WHERE e.${path} >= ${prefix} AND e.${path} < ${prefixEnd(prefix)}
            AND NOT EXISTS (
              SELECT 1 FROM ${items} l
              WHERE l.${path} = ${shadowPrefix} || substr(e.${path}, ${prefix.length + 1})
            )
          ORDER BY e.${path}`,
    )
    .map((row) => row.path);
}

// Every path under one namespace with its stored server stamp.
export function namespaceStamps(prefix: string): { path: string; updatedAt: number }[] {
  return getDb()
    .select({ path: items.path, updatedAt: items.updatedAt })
    .from(items)
    .where(and(gte(items.path, prefix), lt(items.path, prefixEnd(prefix))))
    .all();
}

// Up to `limit` ENTITY rows (every namespace but `files/`) whose path sorts after
// `after` ('' starts at the beginning), in path order, with their bytes — the
// orphaned-file sweep's scan, a page at a time so it can yield between pages
// (namespaceRowsPage's reason).
export function entityRowsPage(
  after: string,
  limit: number,
): { path: string; data: Uint8Array | null }[] {
  return getDb()
    .select({ path: items.path, data: items.data })
    .from(items)
    .where(
      and(
        gt(items.path, after),
        or(lt(items.path, FILES_PREFIX), gte(items.path, prefixEnd(FILES_PREFIX))),
      ),
    )
    .orderBy(items.path)
    .limit(limit)
    .all();
}

// How many rows the range holds, without reading one: the paged reader's total.
export function namespaceCount(prefix: string): number {
  const row = getDb()
    .select({ n: count() })
    .from(items)
    .where(and(gte(items.path, prefix), lt(items.path, prefixEnd(prefix))))
    .get();
  return row?.n ?? 0;
}

// The same range, only the path and the two URL columns — what an import's
// dedupe and quota count need of the library. `namespaceRows` would carry every
// row's `data` blob across to JS as well, a library's worth of byte arrays that
// the import never reads.
export function namespaceUrlKeys(
  prefix: string,
): Pick<ItemRow, 'path' | 'itemUrl' | 'itemUrlKey'>[] {
  return getDb()
    .select({ path: items.path, itemUrl: items.itemUrl, itemUrlKey: items.itemUrlKey })
    .from(items)
    .where(and(gte(items.path, prefix), lt(items.path, prefixEnd(prefix))))
    .all();
}

// The row + junction upsert, tx-taking — for callers that compose it into a LARGER
// transaction: the write edge in mutations.ts (which puts the record and enqueues
// its pending op atomically) and putItemsUnqueued below. The invariant is unchanged:
// junctions are written with their `items` row, replace-then-insert, from the same
// projected record.
//
// Batched: one multi-row upsert per `rowsPerStatement(items)` records, never a
// statement per record. On the expo driver every statement is built in JS and
// prepared natively from scratch, and at one per record that was most of a
// restore's JS-thread time (docs/data-lifecycle.md, _readings — expo_). A path
// repeated within `records` keeps its LAST record, which is what the same puts
// made one at a time would leave — and keeps the junction inserts below from
// meeting their own primary key twice.
export function putItemsTx(tx: DbTx, input: ItemRecord[]): void {
  const records = [...new Map(input.map((r) => [r.path, r])).values()];
  for (const batch of chunk(records, rowsPerStatement(items))) {
    tx.insert(items)
      .values(batch.map(toRow))
      .onConflictDoUpdate({ target: items.path, set: upsertExcludedSet(items, [items.path]) })
      .run();
  }
  for (const paths of chunk(
    records.map((r) => r.path),
    IN_BATCH,
  )) {
    tx.delete(itemTagIds).where(inArray(itemTagIds.path, paths)).run();
    tx.delete(itemFacetStatuses).where(inArray(itemFacetStatuses.path, paths)).run();
  }
  const tagRows = records.flatMap(
    (r) => r.itemTagIds?.map((tagId) => ({ path: r.path, tagId })) ?? [],
  );
  for (const batch of chunk(tagRows, IN_BATCH)) tx.insert(itemTagIds).values(batch).run();
  const facetRows = records.flatMap(
    (r) => r.itemFacetStatuses?.map((token) => ({ path: r.path, token })) ?? [],
  );
  for (const batch of chunk(facetRows, IN_BATCH)) {
    tx.insert(itemFacetStatuses).values(batch).run();
  }
}

// Store PULLED records, skipping any path the queue holds an op for — the sync
// engine's download side, where "the server copy wins" is only true of paths this
// device hasn't edited. There is deliberately no UNGUARDED bulk put beside it: the
// only other writer is the local write edge, which goes through putItemsTx inside
// its own transaction (a local write overwrites whatever the queue says, by
// definition), so every path into this table is either guarded or the writer itself. The reconcile already filtered against the
// `pending` snapshot it read at the top of the cycle; this re-takes that test at
// write time, in the write's own transaction, because a local edit that landed
// mid-cycle is absent from that snapshot (pending-store's queuedPathsTx). Without
// it the server copy overwrites the edit AND the surviving pending op then uploads
// the server's bytes back — laundering the loss into a legitimate-looking commit.
//
// Returns the paths actually written, so a caller with a second, non-transactional
// half to do (the engine tearing down a content path's stale plaintext file) can
// apply it to exactly those.
//
// It also re-checks that this account still owns the store (sync-store's
// AccountFencedError), in the same transaction: a cycle that outlived a sign-out
// or an account switch must not write the old account's plaintext into the new
// store.
//
// `recorded` is the unreadable record's paths as the caller's pull read them at
// its start (sync-store's unreadablePathSet). Given it, a stored path is taken
// out of the record only if it is in that set, which on an ordinary pull is
// never. This runs once per pulled record, and without the set each call reads
// and parses the record's two JSON columns to filter a list its path is almost
// never in. Left out, every stored path is checked against the row, which is
// always right and costs the size of the record: fine for a one-off caller, not
// for the pull.
export async function putItemsUnqueued(
  username: string,
  records: ItemRecord[],
  recorded?: ReadonlySet<string>,
): Promise<string[]> {
  if (records.length === 0) return [];
  return getDb().transaction((tx) => {
    assertAccountOwnsStoreTx(tx, username);
    const queued = queuedPathsTx(
      tx,
      username,
      records.map((r) => r.path),
    );
    const writable = records.filter((r) => !queued.has(r.path));
    if (writable.length > 0) putItemsTx(tx, writable);
    const stored = writable.map((r) => r.path);
    // A path stored is no longer one a pull could not read (sync-store's
    // forgetUnreadablePathsTx), in the same transaction as the store.
    const settled = recorded ? stored.filter((path) => recorded.has(path)) : stored;
    if (settled.length > 0) forgetUnreadablePathsTx(tx, username, settled);
    return stored;
  });
}

// Delete rows the pull judged gone server-side, skipping any path the queue holds
// an op for — putItemsUnqueued's counterpart, and the one that matters most: an
// unqueued delete of a path with a queued op leaves that op pointing at bytes that
// no longer exist, and nothing will ever put them back. The op then fails
// `no_object` on every commit, which by design requeues it — a queue stuck above
// zero that no sync can drain, and the record gone with it. A pending DELETE
// counts as an op too, so local-wins also stops the pull resurrecting a deletion
// that hasn't been pushed yet.
//
// Returns the paths actually deleted, for the caller's disk-file half.
//
// Fenced on the account's bookkeeping row like putItemsUnqueued.
export async function deleteItemsUnqueued(username: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0) return [];
  return getDb().transaction((tx) => {
    assertAccountOwnsStoreTx(tx, username);
    const queued = queuedPathsTx(tx, username, paths);
    const deletable = paths.filter((path) => !queued.has(path));
    if (deletable.length > 0) deleteItemsTx(tx, deletable);
    // Deleted on the server: absent here is now the truth, not an unreadable blob.
    forgetUnreadablePathsTx(tx, username, deletable);
    return deletable;
  });
}

// Stamp R2's authoritative `updatedAt` onto a batch of committed paths
// (sync/engine.ts commitBatched), in one transaction. Set-at-a-time: one
// `UPDATE … FROM (VALUES …)` per `valuesPerStatement(2)` stamps, not an UPDATE
// per path. At one per path, this and clearDrainedOps held the JS thread ~0.6 s
// per 1,000-path commit after an import (docs/data-lifecycle.md, _readings —
// expo_). A path whose row is gone joins nothing, so its stamp is a no-op (a
// committed delete has no record left to stamp) — the same forgiveness as
// Dexie's `update`. A path repeated in `input` keeps its LAST stamp, as the
// same updates made one at a time would; the dedupe is needed because an
// UPDATE … FROM that matches one row twice applies an arbitrary one of them.
// Fenced on `username` like every other write (sync-store.ts, AccountFencedError).
export async function stampItemUpdatedAts(
  username: string,
  input: { path: string; updatedAt: number }[],
): Promise<void> {
  if (input.length === 0) return;
  const stamps = [...new Map(input.map((s) => [s.path, s.updatedAt])).entries()];
  getDb().transaction((tx) => {
    assertAccountOwnsStoreTx(tx, username);
    for (const batch of chunk(stamps, valuesPerStatement(2))) {
      tx.run(
        sql`UPDATE ${items} SET ${sql.identifier(items.updatedAt.name)} = v.column2
          FROM (${valuesList(batch)}) AS v
          WHERE ${items.path} = v.column1`,
      );
    }
  });
}

// Flip a `files/` content row's materialization flag (db.ts `has_data_file`) —
// the engine's lazy-load path is the only writer, after the plaintext lands on
// disk. Same row-gone forgiveness as above.
export async function markItemDataFile(path: string, hasDataFile: boolean): Promise<void> {
  getDb().update(items).set({ hasDataFile }).where(eq(items.path, path)).run();
}

// The compare-and-set variant for the engine's lazy-load path: flip the flag only
// if the row still sits at the `updatedAt` the download started from. A sync pull
// can restamp the path mid-materialize (the re-stored row resets the flag and its
// disk file is torn down), and blindly marking it would pin the OLDER plaintext
// under the newer stamp — stale content served as current until the server moves
// again. Returns whether the flag was set; on false the caller owns the stale
// plaintext it just wrote (sync/engine.ts loadEntityContent).
export async function markItemDataFileIfCurrent(path: string, updatedAt: number): Promise<boolean> {
  const res = getDb()
    .update(items)
    .set({ hasDataFile: true })
    .where(and(eq(items.path, path), eq(items.updatedAt, updatedAt)))
    .run();
  return res.changes > 0;
}

// markItemDataFileIfCurrent for many paths in ONE transaction: the same
// compare-and-set per path, and the set of paths it flagged. The batch is the point.
// Each flag is an `items` write, and expo-sqlite's change signal is per table, so
// every live read on screen over `items` re-runs on it. Flagged one by one as each
// preview image lands (eight in flight), they re-ran those reads once per image
// through a first scroll (sync/engine.ts, loadEntityContents' mark batch).
export async function markItemDataFilesIfCurrent(
  stamps: readonly { path: string; updatedAt: number }[],
): Promise<Set<string>> {
  const marked = new Set<string>();
  if (stamps.length === 0) return marked;
  getDb().transaction((tx) => {
    for (const { path, updatedAt } of stamps) {
      const res = tx
        .update(items)
        .set({ hasDataFile: true })
        .where(and(eq(items.path, path), eq(items.updatedAt, updatedAt)))
        .run();
      if (res.changes > 0) marked.add(path);
    }
  });
  return marked;
}

// The row + junction delete, tx-taking — for callers that compose it into a LARGER
// transaction: the write edge in mutations.ts (which drops the record and enqueues
// its pending delete atomically) and deleteItemsUnqueued above, mirroring
// putItemsTx. The invariant is unchanged: junction rows go with their `items`
// row, in the same transaction.
export function deleteItemsTx(tx: DbTx, paths: string[]): void {
  for (const batch of chunk(paths, IN_BATCH)) {
    tx.delete(items).where(inArray(items.path, batch)).run();
    tx.delete(itemTagIds).where(inArray(itemTagIds.path, batch)).run();
    tx.delete(itemFacetStatuses).where(inArray(itemFacetStatuses.path, batch)).run();
  }
}

// One projection-only pass over the whole table: path → updatedAt with no `data`
// blob deserialized (only the two columns are selected, so the BLOB is never read
// off the page). A plain table SCAN, and deliberately so — there is no predicate
// to narrow and every row is wanted, which is exactly the shape a sequential scan
// serves best; an index here would add a seek per row on top of the same reads.
// This is the reason `updated_at` carries no index of its own (db.ts, above the
// DDL). Feeds both reconcile directions of the engine's fallback cycle — the expo
// analogue of web's IndexedDB key-cursor scan.
export async function listItemUpdatedAts(): Promise<Map<string, number>> {
  const rows = getDb().select({ path: items.path, updatedAt: items.updatedAt }).from(items).all();
  return new Map(rows.map((r) => [r.path, r.updatedAt]));
}

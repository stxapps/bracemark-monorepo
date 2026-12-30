import { DurableObject } from 'cloudflare:workers';

import {
  type CommitResult,
  MAX_LIST_LIMIT,
  type OpEntry,
  type OpsListResponse,
  SYNC_ERROR,
} from '@stxapps/shared';

import { type DataId, dataIdKey, parseDataId } from '../lib/data-id';
import type { Bindings } from '../lib/env';
import { HttpError } from '../lib/errors';
import { type EpochState, epochStateRepo, type EpochStateRow } from './repositories/epoch-state';
import { fileSizesRepo, type FileUsage } from './repositories/file-sizes';
import {
  type ManifestEntry,
  moveManifestRepo,
  type MovePathState,
  type MoveTotals,
} from './repositories/move-manifest';
import { type OpKind, type OpLogFence, opLogsRepo } from './repositories/op-logs';
import {
  type BudgetRow,
  transferBudgetRepo,
  type TransferCount,
  type TransferCounter,
  transferPeriodEndMs,
  transferPeriodOf,
} from './repositories/transfer-budget';

// `FileUsage` is the DO's public usage contract — re-exported here so consumers
// (lib/quota.ts) depend on the DO boundary, not its private repository layer. It
// stays identical to the repo shape because `usage()` returns it verbatim; if the
// RPC ever needs to trim a repo-internal field (the way listOps drops op-log
// `seq`), split it into a distinct type here at that point.
export type { FileUsage };

// `OpLogFence` likewise (repositories/op-logs.ts has what it means): r2/ and
// services/ carry it through a PUT token and its upload receipt, and depend on
// the DO boundary for it, not the repository.
export type { OpLogFence };

// `TransferCount` likewise (repositories/transfer-budget.ts): what a counted call
// saw, which the Worker compares against its thresholds (services/transfer-budget.ts).
export type { TransferCount, TransferCounter };

// How long after its month ends a transfer count may still exist: the alarm that
// drops it is set this far past the month's last millisecond. "Shortly after the
// period" is /privacy's promise for every abuse counter (How long we keep it).
const TRANSFER_ALARM_GRACE_MS = 60 * 60 * 1000;

// One mutation ready to record — what the service hands the DO after resolving
// each op against R2. `updatedAt`/`size` are sourced per kind in services/sync.ts:
// a put carries R2's `LastModified` + reported size; a delete carries the worker's
// commit clock and size 0 (the freed size is read from the quota map, not here).
// A put whose facts came from an upload receipt rather than from R2 carries the
// receipt's `fence` too, and is recorded only if the log can vouch for it.
export type CommitEntry = {
  op: OpKind;
  path: string;
  updatedAt: number;
  size: number;
  fence?: OpLogFence;
};

// A call this epoch won't serve: the account's keys were rotated and the files are
// still being copied, or this is the epoch it left. RETURNED, not thrown, because it
// is an ordinary answer that every waiting device gets on every try, and a throw would
// put each one in the DO's error log. callUserData turns it into the api's 503.
export type DataRefusal = { refused: 'moving' };
const MOVING: DataRefusal = { refused: 'moving' };

// The same for the calls that DO the copying, once there is nothing left to do: the
// epoch is open, and the device goes on to an ordinary sync.
export type MoveOver = { over: true };
const OVER: MoveOver = { over: true };

// What the resume screen reads. `progress` is the newest progress by any device, and
// whether it was the asking session.
export type MoveStatus =
  | { state: 'open' }
  | {
      state: 'moving';
      listed: boolean;
      totals: MoveTotals;
      progress: { at: number; mine: boolean } | null;
    };

export type MoveOpenResult =
  | { result: 'open'; openedAt: number; moved: number; unreadable: number }
  // Not everything is listed, or files are left to copy.
  | { result: 'unfinished' }
  // Files could not be read, and the count accepted isn't this one.
  | { result: 'unreadable'; count: number; newer: number }
  // Another device's upload may still land.
  | { result: 'wait'; retryAfterMs: number };

// How long after a device signed a batch its uploads can still land, which is the
// PUT token's lifetime (services/sync.ts PUT_URL_TTL_SECONDS takes it from here).
export const PUT_GRANT_MS = 5 * 60 * 1000;

// Per-user data store. One Durable Object instance per user and data epoch (addressed
// by its data id, lib/data-id.ts — see userDataStub below; a user who has never rotated
// their keys has one), giving each user an isolated,
// strictly-serialized SQLite database with no shared size ceiling. Because the DO
// is single-threaded it is the natural place to mint the op log's monotonic seq,
// and a per-user alarm() can drive op-log compaction later.
//
// MIGRATIONS ARE IN CODE. A DO's SQLite is NOT a D1 database — `wrangler d1
// migrations apply` does not touch it. We track the applied version in a tiny
// `schema_version` table (NOT `PRAGMA user_version`: workerd's DO SQLite
// authorizer rejects that PRAGMA with SQLITE_AUTH) and apply any pending
// statements on construction, before the instance serves a request
// (blockConcurrencyWhile). The MIGRATIONS array below is the SOLE source of truth
// for this schema — a DO has no create-from-snapshot path (it is only ever built
// by replaying the array), so there is deliberately no snapshot to drift out of
// lockstep with, in do/README.md or anywhere else. See do/README.md.

// Ordered schema versions: entry i upgrades schema_version i -> i+1. APPEND ONLY
// — never edit a shipped entry (DOs already past it won't re-run it). Each entry
// is a list of single statements (SqlStorage.exec runs one statement per call).
const MIGRATIONS: string[][] = [
  // 0 -> 1: initial append-only op log. AUTOINCREMENT (not bare rowid) so seq is
  // strictly increasing and never reused even after compaction deletes old rows.
  // Then the keyset cursor index + the durable per-path size map. The op-list
  // pull is a keyset scan ordered by (updated_at, path) (op-logs.ts listSince), so
  // index that exact tuple. `file_sizes` is the quota's source of truth — set on
  // every committed put, read-and-subtracted on delete (file-sizes.ts) — kept
  // separate from the compactable op log so it never undercounts.
  //
  // `idx_op_logs_cursor` is the ONLY index op_logs carries, deliberately. There is
  // no index on `path` alone: nothing reads the log by path (op-logs.ts reads it
  // only by cursor, by seq, or whole), and an index here is paid on `append` — the
  // hottest write in the system, once per committed put and delete. Compaction
  // (dedupe-by-path, not built yet) is the one plausible reader; add it in a new
  // MIGRATIONS entry then, alongside the code that uses it. (The receipt fence's
  // `lastDeletesAfter` reads by seq, a primary-key range, and needs no such index.)
  [
    `CREATE TABLE IF NOT EXISTS op_logs (
       seq        INTEGER PRIMARY KEY AUTOINCREMENT,
       op         TEXT NOT NULL,
       path       TEXT NOT NULL,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_op_logs_cursor ON op_logs(updated_at, path)`,
    `CREATE TABLE IF NOT EXISTS file_sizes (
       path TEXT PRIMARY KEY,
       size INTEGER NOT NULL
     )`,
  ],
  // 1 -> 2: the log's generation, for the upload-receipt fence (commitOps). One
  // row, written by the first wipe; absent reads as generation 0, so a DO that
  // has never been wiped needs nothing backfilled.
  [`CREATE TABLE IF NOT EXISTS log_generation (generation INTEGER NOT NULL)`],
  // 2 -> 3: the month's transfer counts (repositories/transfer-budget.ts). One
  // row, created by the first counted call; a DO that has never been counted
  // simply has none. ⚠ Its own table, never a column on op_logs or file_sizes:
  // wipeAll clears those two and must leave this one (that file's first seam).
  // The CHECK pins it to one row, so a bug can't grow it into a history.
  [
    `CREATE TABLE IF NOT EXISTS transfer_budget (
       id      INTEGER PRIMARY KEY CHECK (id = 1),
       period  INTEGER NOT NULL,
       puts    INTEGER NOT NULL,
       commits INTEGER NOT NULL
     )`,
  ],
  // 3 -> 4: key rotation. Whether this epoch may be used (repositories/
  // epoch-state.ts — no row is `open` at epoch 0, so no existing DO needs a
  // backfill), and what is left to copy into it (repositories/move-manifest.ts).
  // The partial index holds only the files still to copy, so paging through them
  // stays a seek as the finished ones pile up. `moves` is a column here because it
  // lives and dies with the month's row, unlike the two tables above.
  [
    `CREATE TABLE IF NOT EXISTS epoch_state (
       id         INTEGER PRIMARY KEY CHECK (id = 1),
       state      TEXT NOT NULL,
       list_after TEXT,
       listed     INTEGER NOT NULL DEFAULT 0,
       opened_at  INTEGER,
       moved      INTEGER,
       unreadable INTEGER
     )`,
    `CREATE TABLE IF NOT EXISTS move_manifest (
       path  TEXT PRIMARY KEY,
       size  INTEGER NOT NULL,
       state TEXT NOT NULL
     )`,
    `CREATE INDEX IF NOT EXISTS idx_move_manifest_todo ON move_manifest(path) WHERE state = 'todo'`,
    `CREATE TABLE IF NOT EXISTS move_devices (
       session_id       TEXT PRIMARY KEY,
       last_signed_at   INTEGER,
       last_progress_at INTEGER
     )`,
    `ALTER TABLE transfer_budget ADD COLUMN moves INTEGER NOT NULL DEFAULT 0`,
  ],
];

function migrate(sql: SqlStorage): void {
  // Schema version lives in a tiny dedicated table, NOT `PRAGMA user_version`:
  // workerd's Durable Object SQLite authorizer rejects `PRAGMA user_version`
  // (SQLITE_AUTH), so the PRAGMA approach silently bricks the DO on construction.
  // A one-row table is plain DML the authorizer allows and stays transactional
  // with the migration statements.
  sql.exec(`CREATE TABLE IF NOT EXISTS schema_version (version INTEGER NOT NULL)`);
  const row = sql.exec(`SELECT version FROM schema_version LIMIT 1`).toArray()[0] as
    { version: number } | undefined;
  const current = row ? Number(row.version) : 0;

  for (let v = current; v < MIGRATIONS.length; v++) {
    for (const stmt of MIGRATIONS[v]) sql.exec(stmt);
  }
  if (current < MIGRATIONS.length) {
    sql.exec(`DELETE FROM schema_version`);
    sql.exec(`INSERT INTO schema_version (version) VALUES (?)`, MIGRATIONS.length);
  }
}

export class UserDataDO extends DurableObject<Bindings> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    // Finish migrating before the instance handles any RPC — blockConcurrencyWhile
    // holds incoming calls until this resolves.
    ctx.blockConcurrencyWhile(async () => {
      migrate(this.sql);
    });
  }

  // This epoch's state, with the rule for a missing row (repositories/epoch-state.ts):
  // `open` at epoch 0, nothing at all after it. The epoch is read from the object's own
  // name, so no caller can ask about the wrong one; an object with no name was reached
  // by a path this app doesn't have, and is refused like an unknown epoch.
  private state(): EpochState | null {
    const row = epochStateRepo(this.sql).read();
    if (row) return row.state;
    const dataId = parseDataId(this.ctx.id.name ?? '');
    return dataId?.epoch === 0 ? 'open' : null;
  }

  // RPC: may this epoch be read? For the two reads that never touch this DO
  // (files/list, and files/sign for a GET), asked for epochs above 0 only.
  readGate(): { ok: true } | DataRefusal {
    return this.state() === 'open' ? { ok: true } : MOVING;
  }

  // RPC: incremental pull (GET /v1/ops/list). Keyset scan over the compound cursor
  // (updatedAt, path) plus the retained-range bounds the client routes on. Asks for
  // limit+1 to detect `hasMore` without a second COUNT, then trims to `limit`. The
  // wire shape drops the internal `seq` (op-logs.ts keeps it for ordering only).
  listOps(
    since: number | null,
    sincePath: string | null,
    limit = MAX_LIST_LIMIT,
  ): OpsListResponse | DataRefusal {
    if (this.state() !== 'open') return MOVING;
    const repo = opLogsRepo(this.sql);
    const rows = repo.listSince(since, sincePath, limit + 1);
    const hasMore = rows.length > limit;
    const ops: OpEntry[] = rows
      .slice(0, limit)
      .map((r) => ({ op: r.op, path: r.path, updatedAt: r.updatedAt }));
    const { oldestUpdatedAt, newestUpdatedAt } = repo.bounds();
    return { ops, oldestUpdatedAt, newestUpdatedAt, hasMore };
  }

  // RPC: record committed file mutations (POST /v1/ops/commit), batched. Pure
  // writes against this DO's own SQLite — the R2 side (each put's existence check
  // + reading R2's `LastModified`/size, and dropping puts with no object) is done
  // by the caller in services/sync.ts, which passes only the survivors in. The log
  // must never point at an object that isn't in R2 (op-without-object 404s every
  // client that pulls it; an object with no op is harmless and healed by the
  // fallback R2 listing), so the service checks R2 (r2/user-files.ts statMany) —
  // or takes the facts from the put's upload receipt, which THE FENCE below
  // checks against this log — never hands a put without an object here, and
  // reports those in the response's `failed` (not this RPC, which only ever sees
  // survivors). See docs/local-first-sync.md.
  //
  // Each entry's `path` is the wire-relative path (the DO is the user's whole
  // scope, so rows carry no userId). `updatedAt` is the op log's cursor clock,
  // sourced per kind by the service:
  //  - put:    R2's authoritative `LastModified`, with `size` its reported size,
  //            recorded in the quota map.
  //  - delete: the worker's commit clock (no object survives to check), and the
  //            path's recorded size is freed from the quota map (`size` ignored).
  // Mixing the two clocks is safe because of THE CLAMP below, not because a deleted
  // path is never put again: `pins/` and `extractions/` are keyed by their link's
  // id, so unpin-then-pin and a re-extraction do put a path a delete just vacated.
  // The clamp records every entry above everything already in the log, so a path's
  // ops are ordered by commit, never by comparing the worker's clock against R2's
  // (docs/local-first-sync.md — the three flows). Running the whole batch in one
  // RPC keeps it to a single round trip to this serialized SQLite. Returns each
  // entry's recorded `updatedAt`, in input order, for the client to store on the
  // record it names — and NOT to move its cursor to: a commit's stamp says where
  // that op sits in the log, not that the committer has read everything below it
  // (docs/local-first-sync.md — the cursor is a claim).
  //
  // THE CLAMP: an entry whose `updatedAt` is not ahead of every row already in the
  // log is recorded at `MAX(updated_at) + 1` instead. A put's timestamp is minted at
  // PUT time (R2's `LastModified`) but only becomes visible here at commit time, and
  // the two can be minutes apart (the rest of a chunk's uploads, retry backoff) — so
  // without the clamp a slow committer could append an op BEHIND a cursor some other
  // client already advanced past (its own commits, or a faster committer's, stamped
  // later), and that client's keyset pull would skip the op forever: silent
  // cross-device staleness with no error and nothing to retry. Clamping makes every
  // append strictly newer than any cursor this log could have issued, which is what
  // the doc's "anything that lands mid-sync carries a later `updatedAt`" promise
  // actually requires (docs/local-first-sync.md — the three flows). Within one batch
  // the shared floor is fine: the batch commits atomically under this serialized DO,
  // so a puller sees all of it or none, and the path tiebreak orders its ties.
  //
  // STRICTLY newer is load-bearing twice over, which is why the floor is `+ 1` and
  // an entry arriving at exactly the newest stamp is lifted too. A client that
  // lists R2 (first sync, fallback) reads `newestUpdatedAt` BEFORE the listing and
  // ends on it as its cursor: everything at or below it was committed before that
  // read and is in the listing, and nothing appended afterwards can tie with it or
  // sit under it (listOps' bounds; the clients' logWatermark).
  //
  // Consequences are benign by construction: per-path order is preserved (the prior
  // op for a path is already in the log, so the clamp only ever lifts the new one
  // above it), and a stamp nudged past R2's real `LastModified` costs a client that
  // stored the object from a LISTING, at R2's stamp, one redundant, idempotent
  // re-download when it later meets the lifted op. The committer itself stores the
  // lifted stamp, so a fallback listing — which downloads only what is stamped
  // newer than the local copy — just passes over the path.
  //
  // THE FENCE: an entry carrying a `fence` came from an upload receipt, which
  // proves its object LANDED and not that it is still there — and the log must
  // never point at an object that is not (above). Nothing removes a user's object
  // but a delete commit of its path (R2 first, then its op here) or a wipe
  // (wipeAll here first, then R2). So the receipted put is recorded only if the
  // log is in the receipt's generation AND holds no delete of its path appended
  // after the receipt's position. Any later delete, whichever side of the PUT its
  // R2 call fell on, was appended after the token was signed and so sits above
  // the position; a delete still between its R2 call and its op here will append
  // after this entry and leave the path's last op a delete, as the object is.
  //
  // The one gap is that "will append": a delete commit that DIES between its R2
  // call and its op appends nothing until its device retries the delete, which
  // stays queued there. A receipted put of the same path landing in between is
  // recorded over a missing object — the op-without-object state, until that
  // retry appends the delete above it. Without a receipt the window is the put's
  // own check-to-append; with one it is PUT-to-commit (docs/local-first-sync.md,
  // _upload receipts_, "one crash window grows").
  //
  // A stale entry is NOT refused. The batch is recorded ATOMICALLY OR NOT AT ALL —
  // nothing is written, and the stale paths come back in `stale` — and the
  // service re-checks those puts against R2 and commits the batch again
  // (services/sync.ts commitOps). All-or-nothing because a batch can order its
  // paths (the share sheet's commits referenced-before-referencing), and a
  // partial write would let a puller see a later path without an earlier one.
  // Stale is rare: it takes a delete of the same path from another device, or a
  // wipe, landing inside one push.
  //
  // The fence can only see what the log still holds. Compaction, when it lands,
  // must keep every op younger than a receipt can be (r2/upload-receipt.ts,
  // RECEIPT_TTL_SECONDS); a delete older than that predates every receipt's
  // token, and with it every PUT a live receipt describes.
  //
  // COUNTED: a batch that is written adds its PUT ops to the month's `commits`
  // (repositories/transfer-budget.ts) in this same call, so the count costs no
  // RPC. Puts only — a delete can only remove what an upload put there, so the
  // upload count already bounds deletes — and nothing for a stale batch, which
  // writes nothing. A retried op counts again: honest retries are part of what
  // the count is there to measure (the ratio of commits to signed puts).
  async commitOps(
    entries: CommitEntry[],
    now: number = Date.now(),
  ): Promise<{ results: CommitResult[]; stale: string[]; commits?: TransferCount } | DataRefusal> {
    if (this.state() !== 'open') return MOVING;
    const sizes = fileSizesRepo(this.sql);
    const ops = opLogsRepo(this.sql);
    const stale = staleReceiptPaths(ops, entries);
    if (stale.length > 0) return { results: [], stale };

    const { newestUpdatedAt } = ops.bounds();
    const floor = newestUpdatedAt === null ? 0 : newestUpdatedAt + 1;
    const results = entries.map(({ op, path, updatedAt, size }) => {
      const stamped = Math.max(updatedAt, floor);
      if (op === 'put') sizes.set(path, size);
      else sizes.remove(path);

      ops.append(op, path, stamped);
      return { path, updatedAt: stamped };
    });
    const puts = entries.filter((e) => e.op === 'put').length;
    const commits = puts > 0 ? await this.countTransfer('commits', puts, now) : undefined;
    return { results, stale: [], commits };
  }

  // RPC: current storage usage for this user. Sourced from the durable size map,
  // never the compactable op log. While files are being copied in, that map is only
  // part of the library, so the answer is the whole manifest's.
  usage(): FileUsage | DataRefusal {
    const state = this.state();
    if (state === 'staging') {
      const { total, gone, totalBytes } = moveManifestRepo(this.sql).totals();
      return { fileCount: total - gone, totalBytes };
    }
    if (state !== 'open') return MOVING;
    return fileSizesRepo(this.sql).usage();
  }

  // RPC: what a `files/sign` put reads — the usage its quota check compares
  // (lib/quota.ts), and the log's fence for the PUT tokens it mints
  // (r2/blob-token.ts). One RPC for both, so a sign still makes ONE call to this
  // DO: the only DO call on the sign path (the companion existence lookup went
  // away with the link cap, lib/quota.ts).
  //
  // COUNTED: `paths` — the batch's size — is added to the month's `puts` in the
  // same call, so counting costs the sign path no round trip. It is added BEFORE
  // the Worker's quota check, which reads the usage this returns; a batch that
  // check then refuses is taken back with `refundPuts`, so a full library whose
  // queue re-asks every cycle is not counted as uploading it again each time.
  async putGate(
    paths = 0,
    now: number = Date.now(),
  ): Promise<{ usage: FileUsage; fence: OpLogFence; puts?: TransferCount } | DataRefusal> {
    if (this.state() !== 'open') return MOVING;
    return {
      usage: fileSizesRepo(this.sql).usage(),
      fence: opLogsRepo(this.sql).fence(),
      puts: paths > 0 ? await this.countTransfer('puts', paths, now) : undefined,
    };
  }

  // RPC: undo a `putGate` count for a batch the quota check refused. `period` is
  // the one `putGate` answered with, so a refund that lands in the next month
  // undoes nothing.
  refundPuts(paths: number, period: number): void {
    transferBudgetRepo(this.sql).refund('puts', paths, period);
  }

  // RPC: account deletion's half of the transfer count — drop it, and the alarm
  // that would have. NOT part of wipeAll, which delete-all-data also runs and
  // which must leave the count alone (repositories/transfer-budget.ts).
  async clearTransferBudget(): Promise<void> {
    transferBudgetRepo(this.sql).clear();
    await this.ctx.storage.deleteAlarm();
  }

  // The DO's alarm, which today has one job: drop a month's transfer count once
  // the month is over. ⚠ A DO has ONE alarm. Op-log compaction is the other
  // planned use (the class comment above); when it lands, this becomes a
  // dispatcher over both deadlines, never a second setAlarm that silently
  // replaces this one.
  override async alarm(): Promise<void> {
    transferBudgetRepo(this.sql).dropEnded(Date.now());
  }

  // Count a call, and set the alarm when it opens the month's row.
  //
  // ⚠ IT MUST NEVER FAIL THE CALL IT RIDES IN, the Worker half's rule
  // (services/transfer-budget.ts) held on this side too. commitOps has already
  // appended its ops when this runs, and putGate's answer is what a sign waits
  // on: a throw from here would reject an RPC whose real work is done, and the
  // client would see a failed commit that landed. So a count that can't be made
  // is logged and answered as `undefined`, which every caller already reads as
  // "nothing counted" (a get-only sign, a delete-only commit).
  //
  // A row whose alarm could not be set is dropped again: nothing else would ever
  // remove it once the account stopped syncing, and /privacy promises it goes
  // shortly after its month. The next counted call opens the month afresh.
  private async countTransfer(
    counter: TransferCounter,
    n: number,
    now: number,
  ): Promise<TransferCount | undefined> {
    try {
      const budget = transferBudgetRepo(this.sql);
      const period = transferPeriodOf(now);
      const { opened, ...count } = budget.add(counter, n, period);
      if (opened) await this.scheduleBudgetDrop(period);
      return count;
    } catch (err) {
      console.error(`transferBudget: could not count ${counter}`, err);
      return undefined;
    }
  }

  private async scheduleBudgetDrop(period: number): Promise<void> {
    try {
      await this.ctx.storage.setAlarm(transferPeriodEndMs(period) + TRANSFER_ALARM_GRACE_MS);
    } catch (err) {
      transferBudgetRepo(this.sql).clear();
      throw err;
    }
  }

  // --- key rotation -----------------------------------------------------------
  //
  // The account's keys were switched, and its files are copied from the epoch it left
  // into this one by the account's own devices (docs/cryptography.md, _rotating the
  // DEK_; services/data-move.ts has the order the calls are made in).

  // RPC: make this the epoch being copied into, BEFORE anything points at it. `used` when
  // it can't be, and the rotation then takes a later one (services/data-move.ts,
  // stageNextEpoch).
  //
  // ⚠ USED MEANS ANYTHING A COPY LEAVES, not only `open` or `sealed`. A `staging` epoch
  // whose listing has begun is another rotation's: one whose copy is under way, or one that
  // a restored database has forgotten. Taken again, it would count files sealed under THAT
  // rotation's key as copied, and the only good copy of them would then be deleted. It is
  // never emptied for the same reason: from here the two cases look alike.
  //
  // One that was staged and never listed is what a failed request leaves, and is as good
  // as new. Repeating the call changes nothing.
  //
  // `counts` is the old epoch's transfer row, so a rotation doesn't reset the month.
  async beginStaging(counts: BudgetRow | null): Promise<'ready' | 'used'> {
    const row = epochStateRepo(this.sql).read();
    if (row && (row.state !== 'staging' || row.listAfter !== null || row.listed)) return 'used';
    epochStateRepo(this.sql).set('staging');
    // Over what a failed request left too: nothing has been counted here since.
    if (counts) {
      transferBudgetRepo(this.sql).write(counts);
      await this.scheduleBudgetDrop(Number(counts.period));
    }
    return 'ready';
  }

  // RPC: the month's transfer counts, for beginStaging on the next epoch.
  transferCounts(): BudgetRow | null {
    return transferBudgetRepo(this.sql).read() ?? null;
  }

  // RPC: refuse every read and write from now on: the account has moved to the next
  // epoch. The data stays, for the copy.
  seal(): void {
    epochStateRepo(this.sql).set('sealed');
  }

  // RPC: empty this epoch for good, once its files are gone or about to be: the old
  // one after a rotation, and every one when the account is deleted.
  //
  // ⚠ IT STAYS SEALED, and never calls `deleteAll()`. At epoch 0 a missing state row
  // reads as `open`, so a session that somehow still points here would find an empty,
  // open library, and its device would erase its own copy.
  async retire(): Promise<void> {
    epochStateRepo(this.sql).set('sealed');
    opLogsRepo(this.sql).wipe();
    fileSizesRepo(this.sql).clear();
    moveManifestRepo(this.sql).clear();
    await this.clearTransferBudget();
  }

  // RPC: the state row as it is, for the cron and for the listing's cursor.
  epochState(): EpochStateRow | null {
    return epochStateRepo(this.sql).read();
  }

  // What a copying call answers when there is no copying to do here, or null when
  // there is.
  private notMoving(): MoveOver | DataRefusal | null {
    const state = this.state();
    if (state === 'staging') return null;
    return state === 'open' ? OVER : MOVING;
  }

  // RPC: add a page of the old epoch's files. `after` is the last key the page read.
  recordListing(
    entries: ManifestEntry[],
    after: string,
    complete: boolean,
  ): { ok: true } | MoveOver | DataRefusal {
    const refusal = this.notMoving();
    if (refusal) return refusal;
    const manifest = moveManifestRepo(this.sql);
    for (const entry of entries) manifest.add(entry);
    epochStateRepo(this.sql).advanceListing(after, complete);
    return { ok: true };
  }

  // RPC: how far the move is. Changes nothing.
  moveStatus(sessionId: string): MoveStatus | DataRefusal {
    const state = this.state();
    if (state === 'open') return { state: 'open' };
    if (state !== 'staging') return MOVING;
    const manifest = moveManifestRepo(this.sql);
    let progress: { at: number; mine: boolean } | null = null;
    for (const { sessionId: id, lastProgressAt } of manifest.devices()) {
      if (lastProgressAt !== null && (!progress || lastProgressAt > progress.at)) {
        progress = { at: lastProgressAt, mine: id === sessionId };
      }
    }
    return {
      state: 'moving',
      listed: epochStateRepo(this.sql).read()?.listed ?? false,
      totals: manifest.totals(),
      progress,
    };
  }

  // RPC: a page of files still to copy, after `after`, or from somewhere random when
  // there is none (move-manifest.ts `todoAt`).
  nextMovePaths(
    after: string | null,
    limit: number,
    fraction: number,
  ): { files: ManifestEntry[] } | MoveOver | DataRefusal {
    const refusal = this.notMoving();
    if (refusal) return refusal;
    const manifest = moveManifestRepo(this.sql);
    return { files: manifest.next(after ?? manifest.todoAt(fraction), limit) };
  }

  // RPC: a page of the files a device could not read, for "Try again".
  unreadableMovePaths(
    after: string,
    limit: number,
  ): { files: ManifestEntry[] } | MoveOver | DataRefusal {
    const refusal = this.notMoving();
    if (refusal) return refusal;
    return { files: moveManifestRepo(this.sql).unreadableAfter(after, limit) };
  }

  // RPC: which of `paths` may be copied, with the exact size each has to have. A path
  // already settled comes back as that instead; `retry` asks for the unreadable and newer
  // ones again. A path that isn't in the manifest is in neither list: only what the old
  // epoch held can be written here, which is what bounds a move with no quota check.
  //
  // COUNTED toward the month's `moves`, like putGate's `puts`.
  async signMove(
    sessionId: string,
    paths: string[],
    retry: boolean,
    now: number = Date.now(),
  ): Promise<
    | {
        sign: ManifestEntry[];
        settled: { path: string; state: MovePathState }[];
        moves?: TransferCount;
      }
    | MoveOver
    | DataRefusal
  > {
    const refusal = this.notMoving();
    if (refusal) return refusal;
    const manifest = moveManifestRepo(this.sql);
    const sign: ManifestEntry[] = [];
    const settled: { path: string; state: MovePathState }[] = [];
    for (const [path, { size, state }] of manifest.statesOf(paths)) {
      const again = retry && (state === 'unreadable' || state === 'newer');
      if (state === 'todo' || again) sign.push({ path, size });
      else settled.push({ path, state });
    }
    if (sign.length === 0) return { sign, settled };
    manifest.signedBy(sessionId, now);
    return { sign, settled, moves: await this.countTransfer('moves', sign.length, now) };
  }

  // RPC: files that won't be copied, or whose size changed. `gone` and a new size come
  // from the service's own look at R2, never from the client.
  settleMovePaths(
    entries: { path: string; state: Exclude<MovePathState, 'done'>; size?: number }[],
  ): { states: { path: string; state: MovePathState }[] } | MoveOver | DataRefusal {
    const refusal = this.notMoving();
    if (refusal) return refusal;
    const manifest = moveManifestRepo(this.sql);
    for (const { path, state, size } of entries) manifest.settle(path, state, size);
    const states = manifest.statesOf(entries.map((e) => e.path));
    return { states: [...states].map(([path, { state }]) => ({ path, state })) };
  }

  // RPC: files that have landed. The path is done and its size is charged in one
  // transaction. NOTHING is appended to the op log: it stays empty until the epoch
  // opens (moveOpen).
  commitMove(
    sessionId: string,
    entries: ManifestEntry[],
    now: number = Date.now(),
  ): { done: string[] } | MoveOver | DataRefusal {
    const refusal = this.notMoving();
    if (refusal) return refusal;
    const manifest = moveManifestRepo(this.sql);
    const sizes = fileSizesRepo(this.sql);
    const known = manifest.statesOf(entries.map((e) => e.path));
    const done: string[] = [];
    for (const { path, size } of entries) {
      if (!known.has(path)) continue;
      manifest.finish(path, size);
      sizes.set(path, size);
      done.push(path);
    }
    if (done.length > 0) manifest.progressBy(sessionId, now);
    return { done };
  }

  // RPC: make the epoch the account's library, only if nothing is left to copy.
  //
  // The op log starts with ONE op, a put of a file that was copied, stamped now. Every
  // cursor a device holds is older than that, so the log has nothing to tell it and it
  // takes a full listing: it downloads the index again under the new key and pushes its own
  // queued edits over it. ⚠ Left empty, the log would send every device to that listing on
  // EVERY cycle until somebody edited something, since a listing over an empty log has no
  // stamp to claim. A library with no file left has no op, and an empty listing is cheap.
  //
  // `wait` is for another device's uploads: one signed a moment ago could land after
  // the epoch opened and bring back a file deleted since. The asking session's own are not
  // waited for: its run has seen each of them end. After a restart in the middle that isn't
  // quite so, and a file deleted in those minutes could come back. Nothing is signed once
  // no file is left, so the wait can't grow.
  moveOpen(
    sessionId: string,
    acceptUnreadable: number,
    now: number = Date.now(),
  ): MoveOpenResult | DataRefusal {
    const epoch = epochStateRepo(this.sql);
    const state = this.state();
    if (state === 'open') {
      const row = epoch.read();
      return {
        result: 'open',
        openedAt: row?.openedAt ?? now,
        moved: row?.moved ?? 0,
        unreadable: row?.unreadable ?? 0,
      };
    }
    if (state !== 'staging') return MOVING;

    const manifest = moveManifestRepo(this.sql);
    const { todo, done, newer, ...totals } = manifest.totals();
    const unreadable = totals.unreadable + newer;
    if (!epoch.read()?.listed || todo > 0) return { result: 'unfinished' };
    // None left is never a question, whatever was accepted: another device may have copied
    // them since the person pressed the button.
    if (unreadable > 0 && unreadable !== acceptUnreadable) {
      return { result: 'unreadable', count: unreadable, newer };
    }
    const lastSigned = Math.max(
      0,
      ...manifest
        .devices()
        .filter((d) => d.sessionId !== sessionId)
        .map((d) => d.lastSignedAt ?? 0),
    );
    const retryAfterMs = lastSigned + PUT_GRANT_MS - now;
    if (retryAfterMs > 0) return { result: 'wait', retryAfterMs };

    const first = manifest.smallestDone();
    if (first !== null) opLogsRepo(this.sql).append('put', first, now);
    epoch.open(now, done, unreadable);
    manifest.clear();
    return { result: 'open', openedAt: now, moved: done, unreadable };
  }

  // RPC: delete-all-data — clear the op log AND the quota map in one serialized
  // call (POST /v1/data/delete-all; also the first step of account deletion).
  // This runs BEFORE the R2 objects are deleted, which is the op-without-object
  // invariant read in the delete direction: wiping the log first means a crash
  // mid-wipe leaves only objects-without-ops (invisible to incremental pull,
  // healed/still-listed by the R2 fallback), never surviving put-ops pointing at
  // 404s for every puller. The emptied log is ALSO the multi-device signal: a
  // returning client's cursor against null bounds routes it into the download-
  // authoritative fallback, which reconciles it against the empty namespace.
  // Clearing the size map here (not after the R2 loop) accepts a transient
  // undercount if that loop dies mid-way — the visible endpoint failure has the
  // user retry, and the retry re-zeroes reality; the opposite order would leak
  // recorded sizes for objects that no longer exist (a path is all but never
  // written again — only `pins/` and `extractions/` reuse one, by link id — so no
  // later commit would free them).
  //
  // It also starts a new GENERATION of the log: the wipe appends no delete, so
  // without it an upload receipt minted before the wipe would find nothing in the
  // emptied log to stop it, and its put would be recorded over an object the R2
  // half is about to remove (commitOps, THE FENCE).
  //
  // ⚠ It leaves `transfer_budget` alone, and that is the point of the table
  // being separate: a wipe that reset the month's transfer count would let a
  // library imported and wiped in a loop reset its own count every cycle
  // (repositories/transfer-budget.ts). Account deletion clears it, separately
  // (clearTransferBudget).
  //
  // Refused unless the epoch is open: during a key rotation a wipe would race the copy
  // that is filling it.
  wipeAll(): { ok: true } | DataRefusal {
    if (this.state() !== 'open') return MOVING;
    opLogsRepo(this.sql).wipe();
    fileSizesRepo(this.sql).clear();
    return { ok: true };
  }
}

// The paths of the receipted entries the log cannot vouch for — commitOps' fence.
// Empty when no entry carries a fence, which is every commit from a client
// without receipts, at the cost of nothing.
function staleReceiptPaths(ops: ReturnType<typeof opLogsRepo>, entries: CommitEntry[]): string[] {
  const fenced = entries.filter((e): e is CommitEntry & { fence: OpLogFence } => !!e.fence);
  if (fenced.length === 0) return [];

  const { generation } = ops.fence();
  const current = fenced.filter((e) => e.fence.generation === generation);
  const lastDelete =
    current.length === 0
      ? new Map<string, number>()
      : ops.lastDeletesAfter(
          Math.min(...current.map((e) => e.fence.position)),
          current.map((e) => e.path),
        );
  return fenced
    .filter(
      (e) => e.fence.generation !== generation || (lastDelete.get(e.path) ?? 0) > e.fence.position,
    )
    .map((e) => e.path);
}

// Resolve the DO stub of one data epoch. Deterministic: the same data id always
// maps to the same instance, so there is NO shard-assignment table to maintain
// (the win over hand-sharded D1). The DO is created lazily on first access — no
// provisioning step at account creation.
export function userDataStub(env: Bindings, dataId: DataId): DurableObjectStub<UserDataDO> {
  return env.USER_DATA.get(env.USER_DATA.idFromName(dataIdKey(dataId)));
}

// One call to the caller's DO, asked again ONCE when the runtime marks its failure
// `.retryable` and not `.overloaded` (docs/local-first-sync.md, _retrying a
// failure_, on the server). Retryable is the runtime saying the failure was the
// object's, not the call's — it was reset, moved, or lost the connection — so a
// second attempt reaches a fresh instance; overloaded is it saying the object is
// already behind, which a retry only adds to. On a fresh stub, because Cloudflare
// documents a stub that threw as possibly broken. Every call the api makes is
// safe to repeat: the reads change nothing, a commit is idempotent in effect (a
// replayed op is one redundant row, stamped the same), and a repeated wipe finds
// the log already empty and only bumps its generation again — which at worst
// sends a receipted put back to R2 for a re-check (commitOps, THE FENCE).
//
// It is also where a refused call becomes the api's answer: 503 `data_moving`.
//
// ⚠ IT HAS TO BE A 5xx. Apps released before key rotation existed retry those on their
// own timer, and leave a 4xx on the screen until somebody acts.
//
// `R` is the promise and not its value because a stub's method that answers one of
// several shapes is typed as a union of promises.
export async function callUserData<R extends Promise<unknown>>(
  env: Bindings,
  dataId: DataId,
  call: (stub: DurableObjectStub<UserDataDO>) => R,
): Promise<Exclude<Awaited<R>, { refused: unknown }>> {
  const answer = await callOnceMore(env, dataId, call);
  if (isRefusal(answer)) {
    throw new HttpError(503, SYNC_ERROR.dataMoving, 'The account is changing its keys');
  }
  return answer as Exclude<Awaited<R>, { refused: unknown }>;
}

function isRefusal(answer: unknown): boolean {
  return typeof answer === 'object' && answer !== null && 'refused' in answer;
}

async function callOnceMore<R extends Promise<unknown>>(
  env: Bindings,
  dataId: DataId,
  call: (stub: DurableObjectStub<UserDataDO>) => R,
): Promise<Awaited<R>> {
  try {
    return await call(userDataStub(env, dataId));
  } catch (err) {
    if (!isRetryableDurableObjectError(err)) throw err;
    return await call(userDataStub(env, dataId));
  }
}

export function isRetryableDurableObjectError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const { retryable, overloaded } = err as { retryable?: unknown; overloaded?: unknown };
  return retryable === true && overloaded !== true;
}

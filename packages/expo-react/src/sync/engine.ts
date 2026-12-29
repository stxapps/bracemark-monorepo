// Hand-rolled sync engine — the expo sibling of web-react's sync/engine.ts,
// layer 2 in docs/local-first-sync.md. Same design, flow for flow (that file is
// the canonical doc for the protocol: the four-endpoint control plane, R2 as
// source of truth with the op log as a disposable accelerator, the compound
// `(updatedAt, path)` cursor, the commit phase ordering). Runs at the
// app/background level, NOT in React (no hooks). Comments here cover where the
// platform diverges:
//
//  - Storage: decrypted results land in the expo-sqlite store through
//    item-store.ts (which owns the row+junction single-transaction invariant),
//    not Dexie.
//  - Crypto: `encryptionKey` is the account's raw 32-byte key (native has no
//    non-extractable CryptoKey — see expo-crypto). Entity blobs pack/unpack in
//    JS (sync/crypto.ts); `files/` CONTENT encrypts/decrypts path-to-path in
//    the native layer (BracemarkFileCrypto), so file bytes never enter the JS heap.
//  - `files/` content lives DECRYPTED on disk (file-store.ts), not as bytes in
//    the row; the row's `hasDataFile` flag is web's "data absent = not yet
//    lazily downloaded" marker made explicit. loadEntityContent therefore
//    returns a plaintext File (render straight from its file:// uri), not bytes.
//  - No `pathFilter` in SyncDeps: selective sync exists for the bracemark-extension;
//    bracemark-expo is a full-sync client and this package has no other consumer.
//    Reintroduce it from web verbatim if a selective expo surface ever appears.
//  - The cycle lock is this runtime's own (withCycleLock), not a Web Lock. Web
//    needs one to keep cycles apart because every tab of an origin runs its own
//    copy of the engine over one store; here there is one runtime per store (the
//    Android share activity lives in the app's process, and the iOS share
//    extension writes an outbox file and never opens the database), so the
//    single-flight below already IS one cycle at a time for the account on this
//    device. The lock is there only so something that is not a cycle can hold
//    them off (holdSyncCycles). The first sync does not take it; the first-sync
//    flag keeps it and the cycles apart (runCycle).
//
// What does NOT diverge, and is restated here only because the source is
// duplicated: the cursor is a claim — "every op at or below this point has been
// applied" — so it moves only over ops a cycle listed, or to the log's high-water
// mark read before a listing (logWatermark). Never to a stamp this client merely
// holds.

import type { File } from 'expo-file-system';

import { decryptEntity, decryptFile, encryptEntity, encryptFile } from '@stxapps/expo-crypto';
import {
  type ApiClient,
  ApiError,
  apiErrorCode,
  BlobUnreadableError,
  chunk,
  createLimiter,
  createPullFanOut,
  createUnitCounter,
  emptySyncOutcome,
  extractionsLast,
  FILES_PREFIX,
  filesListEndpoint,
  filesSignEndpoint,
  type InitialSyncProgressFn,
  isSecondPassFailure,
  isTransientBlobError,
  mapLimit,
  MAX_COMMIT_OPS,
  MAX_LIST_LIMIT,
  MAX_SIGN_PATHS,
  NO_TRACE,
  type OpEntry,
  opsCommitEndpoint,
  opsListEndpoint,
  type OpsListResponse,
  type ProgressFn,
  proofAttemptDue,
  proofAttemptFailed,
  type ProofBackoff,
  type PushedChunk,
  recheckBatch,
  recordBlocked,
  retryTransientBlobTransfer,
  runChunkedPush,
  sessionVerdictFromResponse,
  SET_OUTAGE_FAILURES,
  type SignedUrl,
  type SignOp,
  type SkippedPath,
  type SyncCycleProgressFn,
  SyncIncompleteError,
  syncNamespace,
  type SyncOutcome,
  type SyncTrace,
  traceApi,
  unreadableRecordComplete,
  untilAborted,
  withRetry,
} from '@stxapps/shared';

import {
  dataFileFor,
  deleteDataFile,
  deleteDataFiles,
  ensureDataFilesDir,
  newTempEncFile,
} from '../data/file-store';
import {
  bulkGetItems,
  deleteItemsUnqueued,
  getItem,
  getItemForOp,
  type ItemRow,
  listItemUpdatedAts,
  markItemDataFileIfCurrent,
  markItemDataFilesIfCurrent,
  putItemsUnqueued,
  stampItemUpdatedAts,
} from '../data/item-store';
import { holdLiveReads } from '../data/live-read-invalidation';
import { clearDrainedOps, listPendingOps, type PendingOpRecord } from '../data/pending-store';
import { type ItemRecord, toItemRecord } from '../data/projection';
import {
  advanceCursor,
  finishUnreadableRecheck,
  getSyncMeta,
  isFirstSyncDone,
  markFirstSyncDone,
  markUnreadableRecordComplete,
  markUnreadableRecordIncomplete,
  recordUnreadablePaths,
  resetCursor,
  unreadablePathSet,
} from '../data/sync-store';
import { BlobRequestError, getBlob, getBlobToFile, putBlob, putBlobFromFile } from './r2';

// Everything the engine needs to run a sync, passed in by the caller (the sync
// provider) rather than read from session-store — so this module stays free of
// session/auth imports. The `username`/`encryptionKey` fields duplicate values
// the session already holds; that's deliberate decoupling, not redundancy.
export interface SyncDeps {
  username: string;
  // Raw AES-256-GCM key bytes from the session store (web holds a
  // non-extractable CryptoKey here); used to decrypt/encrypt R2 blobs.
  encryptionKey: Uint8Array;
  // The configured api client (createApiClient bound to this app's baseUrl + the
  // bearer-token authFetch). Passed in by the caller — the app's SyncProvider
  // reads it from useApiClient() — so the engine never reaches for an app-local
  // `api` singleton or app config.
  api: ApiClient;
  // Work to run at the END of an incremental cycle that succeeded, while the cycle
  // still holds the cycle lock — web engine's SyncDeps.afterCycle, which carries
  // what that guarantees and what it does not. bracemark-expo's sweeps are the one
  // user (SyncProviderWithSweep). Resolve `true` when it queued local writes: the
  // run then goes once more and pushes them. Best-effort — a rejection is logged
  // and the cycle's outcome stands. It must not wait on a sync, which would wait on
  // the lock it is holding.
  afterCycle?: () => Promise<boolean>;
}

// Batch/page sizes — this client's policy is to use the contract caps in full
// (anything ≤ the cap is valid; fewer round trips wins) — all but the content
// put chunk, CONTENT_PUT_BATCH below. A client-only knob, not contract.
const SIGN_BATCH = MAX_SIGN_PATHS;
const COMMIT_BATCH = MAX_COMMIT_OPS;
const OPS_PAGE = MAX_LIST_LIMIT;
const FILES_PAGE = MAX_LIST_LIMIT;

// Blob fan-out, split by SIZE rather than direction — web engine's constants,
// which carry the reading behind them: a small blob is latency-bound, each
// transfer one blob-route request whose time is nearly all the Worker waiting
// on R2, so the rate scales with the fan-out; the 2026-10-19 staging floor
// held its p50 from 24 to 48 at once, and 96 is the next step, not yet read.
// Every index blob (links/tags/lists/settings) is small, and so is a `files/`
// blob up to LARGE_CONTENT_BYTES.
//
// A large `files/` blob is bound by bandwidth (the native path-to-path pipeline
// keeps memory flat, but a phone's radio saturates early), so it keeps the narrow
// fan-out, whether it is uploaded (uploadOne, through a gate inside the wide
// pass) or fetched (loadEntityContents, where the size is unknown until it
// arrives, so every content GET counts as large). Measured on web, not yet on a
// device — tune against a large first sync there.
const INDEX_CONCURRENCY = 96;
const FILE_CONCURRENCY = 8;

// How long loadEntityContents holds a landed file's flag to batch it with the next
// ones (createMarkBatch). Short against what a preview already waits before its fetch
// starts (use-image-file-uri's 300 ms settle, file-content-provider's 150 ms pool), and
// long enough that a fling's images, landing a few tens of ms apart at
// FILE_CONCURRENCY, share a transaction.
const MARK_BATCH_MS = 100;

// The flag writes of one loadEntityContents call, batched (markItemDataFilesIfCurrent
// has why): a landed path waits up to MARK_BATCH_MS for others, then they are flagged
// in one transaction, and the batch is settled at the call's end. A download slot does
// NOT wait on it: holding each of FILE_CONCURRENCY slots for the window would cost an
// export of thousands of files minutes. So what follows a mark (dropping a stale
// plaintext on a CAS miss, the progress tick) runs from the flush, and a failed flush
// is kept and thrown by `settle`, never left as an unhandled rejection.
function createMarkBatch(onMarked: (path: string, marked: boolean) => void) {
  let queued: { path: string; updatedAt: number }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let failure: unknown;
  const flush = async (): Promise<void> => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const batch = queued;
    queued = [];
    if (batch.length === 0) return;
    try {
      const marked = await markItemDataFilesIfCurrent(batch);
      for (const { path } of batch) onMarked(path, marked.has(path));
    } catch (err) {
      failure ??= err;
    }
  };
  return {
    add(path: string, updatedAt: number): void {
      queued.push({ path, updatedAt });
      timer ??= setTimeout(() => void flush(), MARK_BATCH_MS);
    },
    // Flag what is still queued, now, and throw the first failure any flush met.
    async settle(): Promise<void> {
      await flush();
      if (failure !== undefined) throw failure;
    },
  };
}

// How long the pull holds a decrypted index record to store it with the next ones
// (createStoreBatch), and the most it holds. Each record used to be its own
// transaction, straight after its own GET, and each transaction built and prepared
// about eight statements: the account fence, the queue re-read, the upsert, the
// junction deletes and inserts, the unreadable-path forget. At INDEX_CONCURRENCY
// the GETs land in bursts, so those stores ran back to back with no frame between
// them: a first session's preview pull held the JS thread for up to 1.3 s at a time
// under a fling (docs/e2e.md, _the render leg_, **late previews**). Short against
// the pull, so memory holds a few dozen KB-sized records at most, and an
// interruption loses only what landed in the last window, which the staleness
// skip in `add` downloads again like any record not yet stored.
//
// The cap is the fan-out's width, never more: every caller awaits its batch, so
// the queue can't grow past the records in flight. A cap above INDEX_CONCURRENCY
// never fires, and once every slot is parked on the batch, the pull would sit
// idle until the timer. At the width, a full set of parked slots flushes at once.
const STORE_BATCH_MS = 50;
const STORE_BATCH_MAX = INDEX_CONCURRENCY;

// The pulled index records' stores, batched: a record waits up to STORE_BATCH_MS
// (or until every pull slot is waiting on the batch — STORE_BATCH_MAX) and the
// batch goes to putItemsUnqueued in
// ONE transaction — the queue re-read still inside it, so local-wins holds per
// record exactly as before (docs/local-first-sync.md, _who enforces ordering_).
// Unlike createMarkBatch, each caller AWAITS its batch: a pull slot is held for
// the window, which costs a 1,000-record pull well under a second at
// INDEX_CONCURRENCY, and in exchange a store's failure reaches the record's own
// pullOne as it always did, and the progress count moves only once it is stored.
function createStoreBatch(username: string, recorded: () => Promise<ReadonlySet<string>>) {
  let queued: { record: ItemRecord; resolve: () => void; reject: (err: unknown) => void }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = async (): Promise<void> => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    const batch = queued;
    queued = [];
    if (batch.length === 0) return;
    try {
      await putItemsUnqueued(
        username,
        batch.map((entry) => entry.record),
        await recorded(),
      );
      for (const entry of batch) entry.resolve();
    } catch (err) {
      for (const entry of batch) entry.reject(err);
    }
  };
  return {
    store(record: ItemRecord): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        queued.push({ record, resolve, reject });
        if (queued.length >= STORE_BATCH_MAX) void flush();
        else timer ??= setTimeout(() => void flush(), STORE_BATCH_MS);
      });
    },
  };
}

// Where a `files/` upload stops counting as small — web engine's, for the same
// arithmetic, and halved with it when the fan-out doubled. Here the plaintext
// file's size decides it before anything is read, and the native upload has an
// idle deadline rather than a total one, so the bound is the radio's share per
// transfer, not a timer.
const LARGE_CONTENT_BYTES = 32 * 1024;

// A chunk is one sign and one commit (pushPuts, @stxapps/shared runChunkedPush),
// so it must fit BOTH the sign cap and the commit cap in one call each, and it
// bounds each signed PUT URL's mint-to-PUT latency to its own chunk's upload
// window and the tail of the one before. The chunk is also the step the pending
// count moves in: its ops leave the queue only when it commits (commitBatched). So
// the size is per blob kind, the same split as the fan-out above.
//
// Index: the full cap — the commit cap (500) is the smaller today. KB-sized
// blobs at INDEX_CONCURRENCY drain it in seconds, well under the 5-min TTL, and a
// smaller chunk would only spend more of bracemark-api's `tight` rate limit (10
// calls per 10 s per user and per path, so files/sign and ops/commit each have a
// bucket and a chunk spends one call of each).
//
// Content: 100. At the full cap a `files/` chunk of MB-sized blobs ran for
// minutes on a phone uplink: minutes with the pending count frozen, and long
// enough for its tail to outlive the TTL. That expiry is absorbed per blob
// (uploadOne fails only its own op, the chunk commits what landed), but any
// failed content PUT holds the whole metadata phase until the next cycle. 100 is
// ~a minute at 1 MB a blob over 10 Mbps, gated FILE_CONCURRENCY wide. Small blobs
// go through at the full fan-out, and a chunk still spends one sign and one
// commit — web engine's comment has the rate-limit arithmetic.
const INDEX_PUT_BATCH = Math.min(SIGN_BATCH, COMMIT_BATCH);
const CONTENT_PUT_BATCH = 100;

// A path under `files/` is heavy content (a saved page copy, screenshot). Per the
// doc, content is fetched LAZILY (on open/scroll), never eagerly on sync — so
// sync only tracks its `updatedAt` and downloads the always-resident index
// (links/tags/lists/settings). loadEntityContent() pulls a content blob on
// demand.
function isContentPath(path: string): boolean {
  return path.startsWith(FILES_PREFIX);
}

// One path with the server `updatedAt` to store against it.
interface Entry {
  path: string;
  updatedAt: number;
}

// Every public flow rides a retrying api client: a 429 (bracemark-api's rate limits
// are shared buckets — another device on the account, a NATed neighbor — so no
// amount of client pacing can rule one out), a 5xx, or a network blip gets a few
// backed-off retries (honoring the server's Retry-After) instead of failing the
// whole cycle into a sync-status error and waiting for a human. Retrying at the
// CALL level, not the cycle level, keeps already-paged op-log/list work; a run
// that still fails after the retries surfaces exactly as before. Wrapped per
// flow (not stored) so SyncDeps stays a plain value the callers construct freely.
function withRetryDeps(deps: SyncDeps): SyncDeps {
  return { ...deps, api: withRetry(traceApi(deps.api, trace)) };
}

// The timing spans `measure:sync` reads (@stxapps/shared sync/trace.ts) — web
// engine's `trace`, which carries why it is module state. NO_TRACE unless
// installed; sync/trace.ts here installs a recorder in a bundle built with
// EXPO_PUBLIC_SYNC_TRACE=1.
let trace: SyncTrace = NO_TRACE;

export function installSyncTrace(next: SyncTrace | undefined): void {
  trace = next ?? NO_TRACE;
}

// A cycle that will write at least this many paths holds live reads
// (holdLiveReads, data/live-read-invalidation.ts) for its writes. Without the
// hold, every commit's restamp re-runs every live read on screen, and so does
// every record a pull stores. A pull stores each record the moment it decrypts,
// so the reads re-run back to back for as long as a large pull lasts. This is
// the same per-chunk cost the import's hold removes (docs/data-lifecycle.md,
// _readings — expo_).
//
// Not every cycle, because a hold delays the user's own edits too. Each edit
// kicks a cycle, so an edit made during an ordinary one would stay unrendered
// until the cycle ended or the next flush, up to HELD_FLUSH_MS. A cycle of a few paths costs a re-run or two, and
// holding it would buy nothing. 100 paths was about four rounds of a 24-wide
// fan-out, where a pull starts to outlast a re-run or two; at today's
// INDEX_CONCURRENCY of 96 it is about one round, so the cut may now sit lower than
// it needs to. It is a starting point, set before the fan-out widened, not a
// measured cut.
const BULK_CYCLE_PATHS = 100;

async function withBulkHold<T>(paths: number, run: () => Promise<T>): Promise<T> {
  const release = paths >= BULK_CYCLE_PATHS ? holdLiveReads() : undefined;
  try {
    return await run();
  } finally {
    release?.();
  }
}

// --- public flows -----------------------------------------------------------

// First sync after a fresh sign-in on this device (docs flow #1). List the full
// R2 manifest, download + decrypt the index, build the local store — content is
// NOT pulled here. BLOCKING from the UI's point of view (the initial-sync gate
// shows the decrypting screen until this resolves).
//
// `onProgress` is the gate's counter feed, and it is a PARAMETER rather than a
// SyncDeps field on purpose: the provider builds one `deps` and hands it to both
// flows, so a field here would also fire on every background cycle — and a
// background cycle has no blocked UI waiting on a count. Passing it per call makes
// "only the blocking pull reports progress" structural instead of a convention.
// It stays silent through the listing below (no denominator exists yet, and
// inventing one is the fake-progress-bar failure) — even though the GETs start
// on its first page — and the first tick arrives once the listing is done and
// the pull knows exactly how much it is fetching (startPull).
//
// ONE PULL AT A TIME PER ACCOUNT, AND ONLY WHILE THE FLAG IS UNSET. The cycle's
// guard (incrementalSyncOnce) keeps a cycle and the pull apart by reading the
// flag, and that holds only if two things are true of EVERY pull: it began with
// the flag unset, and it is the only one running. Neither was this function's
// doing. The provider reads the flag, then waits on the lifecycle lock for its
// claim, then calls here — and nothing stopped an effect that re-ran over a pull
// still in flight (the same account signed out and back in, a session paused and
// resumed) from starting a second beside it. Whichever finished first set the
// flag with the other still reconciling against its own, older listing, and from
// then a cycle was free to run beside that one: the overlap the guard is there
// to prevent, by another door.
//
// So a second caller joins the pull in flight, and a pull asked for once the
// flag is set does nothing. Those are the two things web's runInitialSync gets
// from holding the cycle lock and re-reading the flag inside it; with one
// runtime per store, a slot per account is the whole lock. A joiner's
// `onProgress` is fed from where it joined rather than dropped — it is usually
// the only gate still on screen, the first caller's effect having been replaced.
interface InflightPull {
  run: Promise<void>;
  listeners: Set<InitialSyncProgressFn>;
}

const inflightPulls = new Map<string, InflightPull>();

export function runInitialSync(deps: SyncDeps, onProgress?: InitialSyncProgressFn): Promise<void> {
  const key = deps.username;
  const inflight = inflightPulls.get(key);
  if (inflight) {
    if (onProgress) inflight.listeners.add(onProgress);
    return inflight.run;
  }
  const listeners = new Set<InitialSyncProgressFn>();
  if (onProgress) listeners.add(onProgress);
  const run = (async () => {
    try {
      await initialSyncOnce(deps, (done, total) => {
        for (const listener of listeners) listener(done, total);
      });
    } finally {
      inflightPulls.delete(key);
    }
  })();
  inflightPulls.set(key, { run, listeners });
  return run;
}

async function initialSyncOnce(deps: SyncDeps, onProgress: InitialSyncProgressFn): Promise<void> {
  // Inside the slot, so it is this pull's own reading and not its caller's: the
  // caller's is as old as its wait for the claim. The flag set means this
  // account's first sync has been done here already, by whoever held the slot
  // before — the store is complete up to its cursor, and listing the namespace
  // again would be a pull running where cycles are allowed.
  if (await isFirstSyncDone(deps.username)) return;
  deps = withRetryDeps(deps);
  await trace.span('cycle', () => initialPull(deps, onProgress), { kind: 'initial' });
}

async function initialPull(deps: SyncDeps, onProgress: InitialSyncProgressFn): Promise<void> {
  // The bookkeeping row is claimed before this runs, under the lifecycle lock
  // (sync-store.ts, claimIfStillSignedIn). The engine never claims it: a stale
  // cycle must not recreate the row a teardown dropped.
  // Read BEFORE the listing — it is the cursor this pull may claim once the
  // listing is stored, where the listing's own newest stamp is not.
  const watermark = await logWatermark(deps.api);
  // Each page is fetched as it is listed rather than after the whole listing
  // (web engine's initialPull). The bulk hold is taken once the listing reaches
  // BULK_CYCLE_PATHS, before that page is stored — where withBulkHold would have
  // taken it for the whole set, had the count been known up front.
  let release: (() => void) | undefined;
  try {
    const files = await trace.span('pull', async (note) => {
      let seen = 0;
      let listed: Entry[] = [];
      await feedPull(startPull(deps, onProgress), async (pull) => {
        listed = await listAllFiles(deps.api, async (page) => {
          seen += page.length;
          if (!release && seen >= BULK_CYCLE_PATHS) release = holdLiveReads();
          await pull.add(page);
        });
      });
      note({ entries: listed.length });
      return listed;
    });
    // The store is not always empty here: a pull that died partway (the app
    // killed, the connection dropped) left what it had stored, and this is its
    // retry, against a namespace that may have lost some of that since. Such a
    // path is in the store and not in the listing, and its delete op was
    // committed before the watermark above was read — at or below the cursor this
    // pull is about to claim, where no later pull returns it. So the listing is
    // reconciled in both directions, as the fallback does it (web engine, same
    // step). Nothing local on a fresh sign-in, so this costs one empty scan.
    await applyDeletes(deps.username, await localOnlyPaths(files));
  } finally {
    release?.();
  }
  await markFirstSyncDone(deps.username, watermark, '');
}

// The cursor a LISTING-built flow (first sync, fallback) may claim: the op log's
// newest stamp, read before the listing starts — web engine's logWatermark, which
// carries the full argument. In short: a paged R2 listing is not a snapshot, so
// its own newest stamp says nothing about an object written into a key range it
// had already passed, and an op stamped below that newest would be below the
// cursor for good. The log's high-water mark can make the claim: everything at or
// below it was committed (R2-first) before this read, so the listing reflects it,
// and the commit clamp stamps everything later above it. `(watermark, '')`
// re-lists the ops at exactly that millisecond, which the staleness skip absorbs;
// an empty log reads as 0 and claims nothing.
async function logWatermark(api: ApiClient): Promise<number> {
  const { newestUpdatedAt } = await api.call(opsListEndpoint, { since: 0, limit: 1 });
  return newestUpdatedAt ?? 0;
}

// Single-flight per account. Overlapping calls (the post-ready background pull,
// an edit-triggered requestSync, a retry) coalesce: a caller during a run shares
// the in-flight promise, and at most one trailing rerun picks up whatever changed
// after that run's snapshot. Serializing cycles keeps two drains from
// double-committing the same pending ops and keeps cursor writes ordered
// (advanceCursor's forward-only guard covers out-of-order stragglers). One
// runtime per store, so this is the whole of what web needs a cross-tab lock for
// between CYCLES; the cycle lock below is for holding them off (holdSyncCycles).
const inflightSyncs = new Map<string, Promise<SyncOutcome>>();
const rerunRequests = new Set<string>();
// Who is watching the in-flight run's progress — web engine's cycleListeners.
const cycleListeners = new Map<string, Set<SyncCycleProgressFn>>();
// When each account's proving fallback may next be forced, after one failed
// (runCycle; shared's ProofBackoff, sync/sweeps.ts, carries why it is in memory).
// No entry means it may be forced now.
const proofBackoffs = new Map<string, ProofBackoff>();

const NO_PROGRESS: SyncCycleProgressFn = () => undefined;

// The cycle lock — web's Web Lock of the same name, scoped to this runtime: per
// account, first come first served, taken by each cycle (incrementalSyncOnce) and
// by holdSyncCycles. The single-flight slot above already keeps cycles to one at
// a time; what the lock adds is a way for something that is NOT a cycle to keep
// the next one waiting. Each holder waits on the tail the one before it left; a
// waiter that gives up (its signal aborts) passes its turn straight on when it
// comes, so the queue never stalls on a run that will not happen.
const cycleLockTails = new Map<string, Promise<void>>();

async function withCycleLock<T>(
  username: string,
  run: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const before = cycleLockTails.get(username) ?? Promise.resolve();
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  const tail = before.then(() => released);
  cycleLockTails.set(username, tail);
  void tail.then(() => {
    if (cycleLockTails.get(username) === tail) cycleLockTails.delete(username);
  });
  const asked = trace.now();
  try {
    await untilAborted(before, signal);
  } catch (err) {
    release();
    throw err;
  }
  if (trace.enabled) trace.record({ name: 'cycle.lock', start: asked, end: trace.now() });
  try {
    return await run();
  } finally {
    release();
  }
}

// Run `work` with this account's sync cycles held off: a cycle already running
// is waited out first, and one asked for meanwhile waits until `work` settles —
// web engine's holdSyncCycles, which carries the reasoning (the delete-all flow:
// no cycle may push the queue past its server wipe, or pull beside it). A cycle
// asked for meanwhile still joins the single-flight slot as usual; its run just
// queues behind `work` for the lock.
//
// `onWait` fires only when there is something to wait for. `signal` aborts the
// WAIT and never the work: once the lock is held, `work` runs to the end.
export function holdSyncCycles<T>(
  username: string,
  work: () => Promise<T>,
  { onWait, signal }: { onWait?: () => void; signal?: AbortSignal } = {},
): Promise<T> {
  if (cycleLockTails.has(username)) onWait?.();
  return withCycleLock(username, work, signal);
}

// A returning-visit sync (docs flow #2 + "a sync cycle"): reconcile, then push,
// then pull. Non-blocking — failures surface a quiet retry, they don't gate the
// UI. Routes itself to the download-authoritative fallback when the op log can't
// answer (wiped, compacted past the cursor, or behind it).
//
// REJECTS on a failed cycle — that's the contract every caller is written
// against (the sync provider's rejection branch sets its error status).
// Coalesced callers share the in-flight promise, so they share its rejection
// too — all of them handle it.
//
// RESOLVES with a SyncOutcome, because "it worked" is no longer the only good
// answer: a cycle can complete with part of the push refused by the plan/quota
// gate (signPushable, below). Callers that only care about failure can ignore
// the value; the provider maps it through shared's `bgStatusForOutcome` to show
// a `blocked-*` status (with the refused count) rather than a false 'idle'.
//
// `onProgress` is the cycle's per-unit feed — web engine's runIncrementalSync
// carries what each leg reports and when.
export function runIncrementalSync(
  deps: SyncDeps,
  onProgress?: SyncCycleProgressFn,
): Promise<SyncOutcome> {
  const key = deps.username;
  const inflight = inflightSyncs.get(key);
  if (inflight) {
    if (onProgress) cycleListeners.get(key)?.add(onProgress);
    rerunRequests.add(key);
    return inflight;
  }
  const listeners = new Set<SyncCycleProgressFn>(onProgress ? [onProgress] : []);
  cycleListeners.set(key, listeners);
  const report: SyncCycleProgressFn = (step, done, total) => {
    for (const listener of listeners) listener(step, done, total);
  };
  const run = (async () => {
    try {
      // The LAST run's outcome is the answer, not the union: a trailing rerun
      // re-reads the same pending queue, so if it pushed cleanly the block is
      // genuinely gone (the user upgraded, or freed space mid-cycle).
      let outcome = await incrementalSyncOnce(deps, report);
      while (rerunRequests.delete(key)) outcome = await incrementalSyncOnce(deps, report);
      return outcome;
    } finally {
      inflightSyncs.delete(key);
      rerunRequests.delete(key);
      cycleListeners.delete(key);
    }
  })();
  inflightSyncs.set(key, run);
  return run;
}

// Whether a cycle is running now, so that runIncrementalSync would join it
// (background-push.ts, which has to tell a stale one's failure from its own).
export function isSyncRunning(username: string): boolean {
  return inflightSyncs.has(username);
}

// One cycle, under the cycle lock from its first read to its last write — so a
// holdSyncCycles caller is never overlapped by one.
function incrementalSyncOnce(deps: SyncDeps, report: SyncCycleProgressFn): Promise<SyncOutcome> {
  return withCycleLock(deps.username, async () => {
    const outcome = await runCycle(deps, report);
    await runUnreadableRecheck(deps);
    await runAfterCycle(deps);
    return outcome;
  });
}

// SyncDeps.afterCycle, inside the lock of the cycle that just succeeded — web
// engine's runAfterCycle. A request for one more run is the single-flight's own
// rerun flag, so the writes it queued are pushed within the same run.
async function runAfterCycle(deps: SyncDeps): Promise<void> {
  if (!deps.afterCycle) return;
  try {
    if (await deps.afterCycle()) rerunRequests.add(deps.username);
  } catch (err) {
    console.warn('sync: the after-cycle work failed', err);
  }
}

// THE RECHECK of the unreadable record — web engine's recheckUnreadable, which
// carries the rules (shared's sync/unreadable.ts owns the schedule). Per path: it
// opens → stored at the stamp the skipping pull saw, which takes it out of the
// record; a 404 → out; anything else → kept and backed off. It deletes nothing.
// The record never holds a `files/` path (the pull doesn't fetch content), so
// every row it stores is an entity row with its bytes in `data`.
async function runUnreadableRecheck(deps: SyncDeps): Promise<void> {
  try {
    await recheckUnreadable(deps);
  } catch (err) {
    console.warn('sync: the unreadable recheck failed', err);
  }
}

export async function recheckUnreadable(deps: SyncDeps, now = Date.now()): Promise<void> {
  const meta = await getSyncMeta(deps.username);
  if (!meta || meta.firstSyncDoneAt <= 0) return;
  const batch = recheckBatch(
    { paths: meta.unreadablePaths ?? [], recheck: meta.unreadableRecheck ?? undefined },
    now,
  );
  if (batch.length === 0) return;
  deps = withRetryDeps(deps);
  const stamps = meta.unreadableRecheck?.stamps ?? {};

  const signed = await signPaths(deps.api, 'get', batch);
  const locals = new Map(
    (await bulkGetItems(batch)).flatMap((r) => (r ? [[r.path, r.updatedAt] as const] : [])),
  );
  const healed: ItemRecord[] = [];
  const gone: string[] = [];
  await mapLimit(batch, INDEX_CONCURRENCY, async (path) => {
    const url = signed.get(path);
    if (!url) return;
    let blob: Uint8Array;
    try {
      blob = await getBlob(url.url, url.authorization);
    } catch (err) {
      if (err instanceof BlobRequestError && err.status === 404) gone.push(path);
      return;
    }
    let data: Uint8Array;
    try {
      data = await decryptEntity(deps.encryptionKey, blob, path);
    } catch {
      return;
    }
    const stamp = stamps[path];
    const local = locals.get(path);
    if (local !== undefined && stamp !== undefined && local > stamp) gone.push(path);
    else if (stamp !== undefined) healed.push(toItemRecord(path, stamp, data));
  });
  // Every healed path is in the record, by what a batch is.
  await putItemsUnqueued(deps.username, healed, new Set(batch));
  await finishUnreadableRecheck(deps.username, batch, gone, now);
}

async function runCycle(deps: SyncDeps, report: SyncCycleProgressFn): Promise<SyncOutcome> {
  deps = withRetryDeps(deps);
  // Collected DOWN the call chain (the cycles → pushPending → pushPuts) and
  // returned UP, so the provider can tell a clean cycle from one the quota gate
  // clipped without either of them inspecting an error.
  const outcome = emptySyncOutcome();
  const meta = await getSyncMeta(deps.username);
  // NO CYCLE UNTIL THE FIRST SYNC IS DONE — it resolves having done nothing, and
  // whatever is queued waits for the cycle the provider kicks on reaching
  // 'ready'. A write CAN land before that (a share: the Android activity's save,
  // or an iOS outbox draft), and the pull spares it, because it is queued. What
  // it could not survive was the cycle its own kick started alongside the pull:
  // that cycle pushed the link and cleared its op, and the pull — still
  // reconciling against a listing taken before the push — then found a path that
  // was local-only and unqueued, and dropped it. The server kept the link; the
  // device lost it until a later cycle listed it back. That cycle also had no
  // cursor, so it routed to the fallback and fetched everything the pull had not
  // stored yet a second time, beside it.
  //
  // This is the step web's engine takes with its cycle lock, which
  // runInitialSync holds like any other cycle. The pull takes no lock here (one
  // runtime per store; the cycle lock is the cycles'), so the flag does it: a
  // pull only ever runs with the
  // flag unset, one at a time (runInitialSync holds both), and no cycle starts
  // until it is set, so the two never overlap.
  // Same predicate as isFirstSyncDone — an absent row is not-done.
  if (!meta || meta.firstSyncDoneAt <= 0) return outcome;
  // The cursor is the compound key (updatedAt, path); both halves go over the
  // wire as opsListEndpoint's `since` + `sincePath`. `since` is always sent
  // (even 0, for a seeded-but-empty new account) so the server's bounds can
  // route us; an empty `sincePath` is omitted (server reads it as the low
  // sentinel).
  const since = meta.syncCursorUpdatedAt;
  const sincePath = meta.syncCursorPath;
  const pending = await trace.span('queue.read', () => listPendingOps(deps.username));

  // The span opens before the peek and notes its kind after: the peek is the
  // cycle's first round trip, and a span opened on its answer read every
  // incremental cycle ~0.3 s short (a delete-only pull as 0.0 s of its 0.5 s).
  await trace.span(
    'cycle',
    async (note) => {
      // Peek the first page: its retained-range bounds decide incremental vs.
      // fallback before we commit to paging the op log.
      const first = await deps.api.call(opsListEndpoint, {
        since,
        sincePath: sincePath || undefined,
        limit: OPS_PAGE,
      });

      // A store the unreadable record can't vouch for yet goes to the fallback,
      // whatever the op log says: its row predates the record, so a build from
      // before it may have skipped paths without recording them, behind the cursor.
      // The fallback downloads every path missing here, a skipped one fails again
      // and is recorded this time, and only then may the sweeps judge by absence
      // (shared's unreadableRecordComplete, sync/sweeps.ts).
      // No row is no store to vouch for (a torn-down account's stale cycle), and
      // nothing to force.
      //
      // FORCED ON A BACKOFF, not on every cycle (shared's proofAttemptDue): a
      // fallback that fails after its listing would otherwise re-list the whole
      // namespace on each retry and each foreground wake, for a failure the
      // incremental path costs one peek. While it waits the cycle is routed as the
      // op log says and the store stays unproven, which only keeps the sweeps off.
      const unproven = meta !== undefined && !unreadableRecordComplete(meta);
      if (!unproven) proofBackoffs.delete(deps.username);
      const forced = unproven && proofAttemptDue(proofBackoffs.get(deps.username), Date.now());
      if (forced || needsFallback(since, first)) {
        note({ kind: 'fallback' });
        // `first` was answered before the listing the fallback is about to take,
        // so its newest stamp is the high-water mark that listing will reflect.
        try {
          await fallbackCycle(deps, pending, outcome, first.newestUpdatedAt ?? 0, report);
        } catch (err) {
          if (forced) {
            proofBackoffs.set(
              deps.username,
              proofAttemptFailed(proofBackoffs.get(deps.username), Date.now()),
            );
          }
          // A fallback that fails after its listing may have stored part of the store and
          // claimed nothing, and the next cycle can be routed incremental (another
          // device's commit moved the log back into range). Nothing then re-lists what this
          // one missed, so the record stops vouching for the store until a fallback
          // completes. Best-effort: a torn-down account has nothing to unmark.
          await markUnreadableRecordIncomplete(deps.username).catch(() => undefined);
          throw err;
        }
        // A fallback is a full listing, whichever reason routed it, so it completes
        // the record for a store not yet proven: one the op log sent here while the
        // forced one waited counts as much. After the fallback's own claim, and only
        // if it got there: one that throws leaves the store unproven (unmarked above).
        if (unproven) {
          await markUnreadableRecordComplete(deps.username);
          proofBackoffs.delete(deps.username);
        }
      } else {
        note({ kind: 'incremental' });
        await incrementalCycle(deps, since, sincePath, first, pending, outcome, report);
      }
    },
    { pending: pending.length },
  );
  return outcome;
}

// Lazy content fetch (docs "data model — metadata vs. content"): pull one
// `files/{id}.enc` blob on demand (open/scroll) and materialize it. The
// platform's shape of web's decrypt-and-cache-in-Dexie: the ciphertext downloads
// straight to a temp file, BracemarkFileCrypto decrypts it path-to-path into the
// file-store location (bytes never enter the JS heap), and the row's
// `hasDataFile` flag records the cache so re-views are instant and offline.
// Returns the plaintext File (e.g. expo-image renders its file:// uri directly),
// or undefined if the path isn't known locally — or no longer exists server-side
// (deleted on another device, the delete op not yet pulled; the next sync
// removes the record).
export async function loadEntityContent(deps: SyncDeps, path: string): Promise<File | undefined> {
  const rec = await getItem(path);
  if (!rec) return undefined;
  const plain = dataFileFor(path);
  if (rec.hasDataFile && plain.exists) return plain;

  const signed = (await signPaths(withRetry(deps.api), 'get', [path])).get(path);
  if (!signed) return undefined;

  const enc = newTempEncFile();
  try {
    try {
      await getBlobToFileRetrying(signed, enc);
    } catch (err: unknown) {
      if (err instanceof BlobRequestError && err.status === 404) return undefined;
      throw err;
    }
    ensureDataFilesDir();
    // Clear any stale plaintext first (e.g. a leftover from a record that
    // changed server-side) so the outcome is deterministic and
    // platform-independent: the native decrypt does overwrite an existing target
    // (iOS atomic rename; Android delete-then-retry), but rather than lean on
    // those matching across every filesystem, we make "plain" absent up front.
    // It also gives a clean failure state — a decrypt that throws leaves no file
    // behind, and markItemDataFile (below) only runs on success, so the row and
    // disk stay consistent as "not downloaded" and the next call redoes the work.
    deleteDataFile(path);
    await decryptFile(enc.uri, plain.uri, deps.encryptionKey, path);
  } finally {
    if (enc.exists) enc.delete();
  }
  // Flag last, so a crash mid-materialize reads as "not downloaded" and the next
  // call simply redoes the work — and by compare-and-set on the stamp this fetch
  // started from: a sync pull can restamp the row mid-materialize (newer version,
  // flag reset, old file torn down), and marking blindly would pin the OLDER
  // plaintext under the newer stamp, served as current until the server moves
  // again. Losing the race discards the stale file and reports "not available";
  // the next call fetches the new version.
  //
  // Web returns its fetched bytes on the same race and only skips the cache. That
  // isn't open here: the plaintext was decrypted into the path's one canonical
  // file, which the row no longer claims and a concurrent pull's deleteDataFiles
  // may remove under the caller. Serving it would need a second, caller-owned copy
  // for one render of a version that is already superseded. So `undefined` here
  // means "not now", as well as "gone" — the caller's next request gets the new
  // version.
  if (!(await markItemDataFileIfCurrent(path, rec.updatedAt))) {
    deleteDataFile(path);
    return undefined;
  }
  return plain;
}

// The BATCH materializer — web engine's loadEntityContents, for flows that need
// many blobs resident at once (the export flow's download phase). Same
// semantics per path as loadEntityContent — fetch, native-decrypt to disk, mark
// the row, so re-runs are resumable — but signed in SIGN_BATCH pages (one
// `files/sign` call per ~1000 paths instead of one per file) and fetched at
// FILE_CONCURRENCY, as web's is: these are MB-sized media, not index blobs.
// Already-materialized files are skipped (and don't count toward progress); a
// path that's unknown locally, 404s on GET (deleted on another device, the
// delete op not yet pulled) or does not open under its path (openFetchedFile)
// lands in `missingPaths` for the caller to report — never a thrown error. Any
// other failure rejects. The unreadable case is web's, for web's reason: one
// such blob used to fail the whole batch on every attempt. `bestEffort` is web's
// too, with web's reasoning (its engine.ts): a transport failure lands in
// `failedPaths` and the batch goes on, except a `session_revoked` verdict or a
// fenced write, which still reject.
export async function loadEntityContents(
  deps: SyncDeps,
  paths: string[],
  onProgress?: ProgressFn,
  options: { bestEffort?: boolean } = {},
): Promise<{ missingPaths: string[]; failedPaths: string[] }> {
  deps = withRetryDeps(deps);
  const tolerates = (err: unknown): boolean =>
    options.bestEffort === true &&
    !(err instanceof ApiError && sessionVerdictFromResponse(err.status, err.body) === 'revoked');

  const records = await bulkGetItems(paths);
  const missingPaths: string[] = [];
  const wanted: string[] = [];
  // The stamp each fetch starts from, for the same compare-and-set flag write
  // loadEntityContent does (see there): a path restamped mid-fetch discards its
  // stale plaintext rather than pinning it under the new stamp.
  const baseStamps = new Map<string, number>();
  paths.forEach((path, i) => {
    const rec = records[i];
    if (!rec) missingPaths.push(path);
    else if (!rec.hasDataFile || !dataFileFor(path).exists) {
      wanted.push(path);
      baseStamps.set(path, rec.updatedAt);
    }
  });

  const total = wanted.length;
  let done = 0;
  const reportOne = (): void => {
    done += 1;
    onProgress?.(done, total);
  };
  onProgress?.(done, total);
  const failedPaths: string[] = [];
  // CAS-miss: the row moved mid-fetch — drop the stale plaintext; not a
  // `missingPaths` case (the blob existed; the caller re-reads the store).
  const marks = createMarkBatch((path, marked) => {
    if (!marked) deleteDataFile(path);
    reportOne();
  });
  const batches = chunk(wanted, SIGN_BATCH);
  try {
    for (const [index, batch] of batches.entries()) {
      let urls: Map<string, SignedUrl>;
      try {
        urls = await signPaths(deps.api, 'get', batch);
      } catch (err) {
        if (!tolerates(err)) throw err;
        for (const path of batches.slice(index).flat()) {
          failedPaths.push(path);
          reportOne();
        }
        break;
      }
      await mapLimit(batch, FILE_CONCURRENCY, async (path) => {
        const signed = urls.get(path);
        let fetched = false;
        if (signed) {
          const enc = newTempEncFile();
          try {
            try {
              await getBlobToFileRetrying(signed, enc);
              fetched = true;
            } catch (err: unknown) {
              if (!(err instanceof BlobRequestError && err.status === 404)) throw err;
            }
            if (fetched) {
              ensureDataFilesDir();
              // Same deterministic-overwrite + flag-last ordering as
              // loadEntityContent (see there).
              deleteDataFile(path);
              fetched = await openFetchedFile(deps, enc, path);
            }
          } catch (err) {
            if (!tolerates(err)) throw err;
            // A decrypt that threw part-way may have left plaintext behind, under a
            // row whose flag can predate it (a flagged row whose file had gone is
            // fetched again) — and the export includes any flagged row whose file
            // exists. Remove it, so a failed path is no file at all.
            deleteDataFile(path);
            failedPaths.push(path);
            reportOne();
            return;
          } finally {
            if (enc.exists) enc.delete();
          }
        }
        if (fetched) {
          marks.add(path, baseStamps.get(path) ?? -1);
          return;
        }
        missingPaths.push(path);
        reportOne();
      });
    }
  } catch (err) {
    // Flag what did land before the failure, as the one-by-one marks had; the
    // failure that ended the run is the one to report.
    await marks.settle().catch(() => undefined);
    throw err;
  }
  await marks.settle();
  return { missingPaths, failedPaths };
}

// --- the cycle: incremental -------------------------------------------------

async function incrementalCycle(
  deps: SyncDeps,
  since: number,
  sincePath: string,
  first: OpsListResponse,
  pending: PendingOpRecord[],
  outcome: SyncOutcome,
  report: SyncCycleProgressFn = NO_PROGRESS,
): Promise<void> {
  // 1. Pull: page the op log via keyset, coalescing to the latest op per path.
  const serverOps = new Map<string, OpEntry>();
  let cursorUpdatedAt = since;
  let cursorPath = sincePath;
  let page = first;
  for (;;) {
    for (const op of page.ops) {
      serverOps.set(op.path, op);
      cursorUpdatedAt = op.updatedAt;
      cursorPath = op.path;
    }
    if (!page.hasMore) break;
    page = await deps.api.call(opsListEndpoint, {
      since: cursorUpdatedAt,
      sincePath: cursorPath || undefined,
      limit: OPS_PAGE,
    });
  }

  // 2. Reconcile pulled ops against the pending queue. A path with a pending op
  // is a local edit; LWW resolves a true conflict (server moved past our base)
  // the same way as a clean fast-forward — local-wins (upload) — so EVERY
  // pending op goes to the push set and the download set is only the
  // server-only paths. (Which side wins a true conflict is an open product
  // call; local-wins matches "the later PUT wins" and is what the deferred
  // conditional-write upgrade turns into a detected 412 + re-pull.)
  const pendingPaths = new Set(pending.map((p) => p.path));
  const downloads: Entry[] = [];
  const localDeletes: string[] = [];
  for (const op of serverOps.values()) {
    if (pendingPaths.has(op.path)) continue; // local-wins: keep our pending op, skip the server copy
    if (op.op === 'put') downloads.push({ path: op.path, updatedAt: op.updatedAt });
    else localDeletes.push(op.path);
  }

  // 3. Push, 4. Pull — disjoint sets, so order is a sensible default, not a
  // requirement (local changes durable first).
  let healLeftAbsent = false;
  await withBulkHold(pending.length + downloads.length + localDeletes.length, async () => {
    const orphanedPaths = await pushPending(deps, pending, outcome, report);
    // Complete the self-heal: a wedged op the push dropped (uploadOne) had its
    // path reserved for the push by the reconcile above, keeping the server's copy
    // OUT of the download set — re-add whatever this window shows for it, so the
    // heal restores the entity instead of leaving the path locally absent. (A path
    // with no op in the window stays absent until a fallback re-lists it — the op
    // that put it there is behind the cursor.)
    for (const path of orphanedPaths) {
      const op = serverOps.get(path);
      if (op?.op === 'put') downloads.push({ path: op.path, updatedAt: op.updatedAt });
      else if (!op) healLeftAbsent = true;
    }
    await storeDownloads(deps, downloads, (done, total) => report('download', done, total));
    await applyDeletes(deps.username, localDeletes);
  });
  // A healed path with no op in the window is absent here while the server may hold it,
  // and the cursor moves past this window: the record can't vouch for the store until a
  // fallback re-lists it (shared's unreadableRecordComplete). A server delete in the
  // window is a real absence and is not this.
  if (healLeftAbsent) await markUnreadableRecordIncomplete(deps.username);

  // 5. Advance the cursor over what this cycle LISTED — and not over its own
  // commits, which is what this step used to fold in. The commit clamp stamps a
  // commit above everything already in the log, including an op another client
  // committed after the last list page above; a cursor at our own stamp claims a
  // range nobody read, and the keyset pull never returns what is below it — a link
  // saved on the laptop that never reaches this phone, with the cycle complete and
  // nothing to retry. The next cycle lists our commits back instead, and that echo
  // costs an op row each and no transfer: the commit restamped every record to the
  // stamp its op carries, so storeDownloads' staleness skip passes over it, and an
  // echoed delete finds no record to remove. (Web engine, same step.)
  await advanceCursor(deps.username, cursorUpdatedAt, cursorPath);
}

// --- the cycle: fallback (download-authoritative) ---------------------------

// When the op log can't reconstruct the delta, reconcile directly against a full
// R2 listing (docs "fallback full sync"). The server list is truth for every
// path WITHOUT a pending local op — so a server-side deletion is never
// resurrected and a stale leftover is dropped. A pending op is a genuine
// unsynced local intent, resolved exactly as the incremental cycle resolves it —
// local-wins — so a fallback (an infra event: log wiped/compacted/reset) never
// silently flips a conflict to server-wins: a pending edit is pushed over the
// server copy, and a pending delete is pushed rather than resurrected by the
// listing.
//
// `watermark` is the op log's newest stamp as the routing peek saw it — read
// before the listing below, which is what makes it the cursor to end on
// (logWatermark).
async function fallbackCycle(
  deps: SyncDeps,
  pending: PendingOpRecord[],
  outcome: SyncOutcome,
  watermark: number,
  report: SyncCycleProgressFn = NO_PROGRESS,
): Promise<void> {
  const files = await listAllFiles(deps.api);
  const serverFiles = new Map(files.map((f) => [f.path, f.updatedAt]));
  const pendingPaths = new Set(pending.map((p) => p.path));

  // One projection-only scan gives path → updatedAt without deserializing any
  // `data` blob (item-store.ts — web does the same with an IndexedDB key
  // cursor). It feeds BOTH reconcile directions below.
  const localUpdatedAt = await listItemUpdatedAts();

  // Server side: download anything new or newer than the stored local
  // `updatedAt` — except paths with a pending op, which local-wins reserves for
  // the push.
  const downloads = files.filter((f) => {
    if (pendingPaths.has(f.path)) return false;
    const local = localUpdatedAt.get(f.path);
    return local === undefined || f.updatedAt > local;
  });

  // Local side: a local-only path with no pending op was deleted on the server —
  // drop it. (A local-only path with a pending put is an unpushed create.)
  const localDeletes: string[] = [];
  for (const path of localUpdatedAt.keys()) {
    if (serverFiles.has(path) || pendingPaths.has(path)) continue;
    localDeletes.push(path);
  }

  // Push every pending op — including a delete whose object is already gone
  // server-side. The absence is ambiguous: usually another device committed the
  // delete (the re-commit costs one redundant op row), but it can also be OUR
  // OWN commit that crashed between the R2 delete and the DO write — and then
  // this retry is the only thing that ever logs the op (so incremental pullers
  // learn of the deletion) and frees the path's file_sizes quota entry. Commit
  // is idempotent on both stores, so pushing unconditionally is always safe;
  // dropping the op would leak the quota entry forever.
  await withBulkHold(pending.length + downloads.length + localDeletes.length, async () => {
    const orphanedPaths = await pushPending(deps, pending, outcome, report);
    // Same heal as the incremental cycle: a dropped op's path was excluded from the
    // download set above — re-add the listed server copy so it comes back.
    for (const path of orphanedPaths) {
      const updatedAt = serverFiles.get(path);
      if (updatedAt !== undefined) downloads.push({ path, updatedAt });
    }
    await storeDownloads(deps, downloads, (done, total) => report('download', done, total));
    await applyDeletes(deps.username, localDeletes);
  });

  // Cursor = the log's high-water mark as it stood BEFORE the listing — not the
  // newest of the listing and our own commits, which could sit above an op nobody
  // had read: the listing is not a snapshot, and our commits are stamped past
  // whatever another client committed while we pushed. Everything at or below the
  // watermark is in the listing just reconciled; everything since, our own commits
  // included, is above it and comes back on the next pull. resetCursor, not
  // advanceCursor, because this still has to LOWER a cursor that is ahead of a
  // reset log — and an empty log leaves `(0, '')`, which routes the next cycle
  // here again rather than claiming anything.
  await resetCursor(deps.username, watermark, '');
}

// --- push (the 3-round-trip commit protocol) --------------------------------

// Upload failures collected across the put phases — what each set's second pass
// could not move (pushPuts). The count decides whether the metadata phase may run
// and whether the cycle must reject; the first error is what it rejects with (the
// real transport failure, not a summary), or a SyncIncompleteError when nothing
// threw. An accumulator for the same reason SyncOutcome is one.
interface UploadFailures {
  count: number;
  firstError: unknown;
}

// An op a put pass did not move, and why: the transfer's error, or none for a
// path that was never signed or that its commit refused as `no_object`.
interface LeftOp {
  op: PendingOpRecord;
  error?: unknown;
}

// How many of one pass's transfers have spent their L1 tries — the outage stop's
// count (SET_OUTAGE_FAILURES).
interface PassFailures {
  count: number;
}

// Drain a set of pending ops: sign → PUT → commit (docs flow #3). Returns the
// paths of ops the self-heal dropped (uploadOne) so the caller can re-add their
// server copies to its download set — and nothing about what it committed: each
// commit's stamp belongs on the record it names (commitBatched), never on the
// cursor, which moves only over ops a cycle listed. Removes each committed op
// from the queue; a `no_object` failure is left queued to re-PUT next drain.
//
// Runs in the global phase order [delete-metadata, delete-content, put-content,
// put-metadata] — the mirror pair of the multi-file-consistency rules (docs
// "multi-file consistency"): a create writes content before the metadata that
// references it; a delete removes that metadata before the content it
// referenced. So no crash or partial push ever leaves metadata pointing at a
// missing content file. Crucially each PHASE commits durably before the next,
// and each CHUNK within the put phases signs + uploads + commits as one unit
// (pushPuts) — so a signed PUT URL never outlives its own chunk's upload
// window, and a push too large to finish inside one 5-min TTL still makes
// monotonic progress instead of livelocking on an all-up-front sign whose tail
// expires before it can be uploaded.
//
// THROWS after the phases when any op still failed to move after its set's
// second pass — not before them, so the cycle keeps its progress (committed
// chunks stay committed; failed ops stay queued for fresh URLs next drain), and
// not silently, because a rejection is the contract the caller shows an error
// status through. A transient one is retried by the provider's timer
// (@stxapps/shared sync/retry.ts, docs/local-first-sync.md _retrying a failure_).
//
// The upload leg's counter ticks per op as its transfer settles (a delete, as
// its commit lands) — web engine's pushPending carries why not per chunk.
async function pushPending(
  deps: SyncDeps,
  ops: PendingOpRecord[],
  outcome: SyncOutcome,
  report: SyncCycleProgressFn = NO_PROGRESS,
): Promise<string[]> {
  if (ops.length === 0) return [];
  const tick = createUnitCounter(ops.length, (done, total) => report('upload', done, total));
  return trace.span('push', () => pushPhases(deps, ops, outcome, tick), {
    puts: ops.filter((o) => o.op === 'put').length,
    deletes: ops.filter((o) => o.op === 'delete').length,
  });
}

async function pushPhases(
  deps: SyncDeps,
  ops: PendingOpRecord[],
  outcome: SyncOutcome,
  tick: (path: string) => void,
): Promise<string[]> {
  const puts = ops.filter((o) => o.op === 'put');
  const deletes = ops.filter((o) => o.op === 'delete');
  const orphanedPaths: string[] = [];
  const failures: UploadFailures = { count: 0, firstError: undefined };

  // Phase 1+2: deletes carry no blob to upload — the commit itself drives the R2
  // delete (the client can't; files/sign mints only PUT/GET URLs). Metadata
  // first, then content. Unlike the puts below this is ONE call, not two:
  // commitBatched commits its input in array order across sequential chunks, so
  // the concatenation already IS the phase order — every entity's
  // metadata-delete commits no later than its content-delete. The one chunk that
  // can straddle the metadata/content boundary commits both in a single atomic
  // log write (the safe direction, never content-before-metadata), so splitting
  // it would only cost a redundant partial commit when the metadata count isn't
  // a multiple of COMMIT_BATCH.
  await commitBatched(
    deps,
    [
      ...deletes.filter((o) => !isContentPath(o.path)),
      ...deletes.filter((o) => isContentPath(o.path)),
    ],
    NO_RECEIPTS,
    (batch) => batch.forEach((o) => tick(o.path)),
  );

  // Phase 3 then 4: drain ALL content puts (every chunk, every commit) before
  // ANY metadata put, so the content-before-metadata invariant holds across chunk
  // boundaries too. Each phase uploads at its own blob kind's chunk size; both at
  // the full fan-out, with large content gated narrower inside it (uploadOne).
  // Extractions after their links (shared's extractionsLast): the dangling-extraction sweep
  // on another device would otherwise meet an extraction whose link is in a later commit.
  const metadataPuts = extractionsLast(puts.filter((o) => !isContentPath(o.path)));
  const contentRefused = await pushPuts(
    deps,
    puts.filter((o) => isContentPath(o.path)),
    CONTENT_PUT_BATCH,
    INDEX_CONCURRENCY,
    outcome,
    orphanedPaths,
    failures,
    tick,
  );
  // A content upload that failed left its op queued — so the metadata phase
  // (which may reference that content) is HELD this cycle, or a puller could
  // land metadata whose content 404s: the exact breach the phase order exists to
  // prevent. Held wholesale because the engine is schema-blind — it can't tell
  // which metadata is safe. The held ops just stay queued; the next drain
  // retries both halves in order.
  //
  // Content the quota gate refused is held behind for the same reason. Asking
  // the gate again would usually be refused too — it reads usage, and usage only
  // grew — but not always: a delete committed by another device, or a purchase
  // that raised the ceiling, can land between the two sign calls, and the
  // metadata phase would then go up without the content it names. The held ops
  // count as blocked: they are stuck behind the refusal, and the next cycle that
  // fits pushes both halves.
  if (contentRefused) {
    recordBlocked(outcome, metadataPuts.length);
  } else if (failures.count === 0) {
    await pushPuts(
      deps,
      metadataPuts,
      INDEX_PUT_BATCH,
      INDEX_CONCURRENCY,
      outcome,
      orphanedPaths,
      failures,
      tick,
    );
  }

  if (failures.count > 0) throw failures.firstError ?? new SyncIncompleteError(failures.count);
  return orphanedPaths;
}

// Drive a homogeneous put set (all content OR all metadata — the caller splits
// and orders them) through sign → PUT → commit, then run what it could not move
// once more — the second pass, L2. Resolves true when the quota gate refused the
// set — the caller holds the metadata phase on it, as it does on a failed upload.
// Web engine's pushPuts carries the account: what the second pass takes, why it
// runs inside the set, and when it is skipped.
async function pushPuts(
  deps: SyncDeps,
  puts: PendingOpRecord[],
  batchSize: number,
  concurrency: number,
  outcome: SyncOutcome,
  orphanedPaths: string[],
  failures: UploadFailures,
  tick: (path: string) => void,
): Promise<boolean> {
  const first = await pushPutPass(deps, puts, batchSize, concurrency, orphanedPaths, tick);
  let refused = first.refused;
  let left = first.left;
  const again = new Set(refused === 0 ? left.filter(isWorthAnotherPass) : []);
  if (again.size > 0) {
    const second = await trace.span(
      'push.again',
      () =>
        pushPutPass(
          deps,
          [...again].map((l) => l.op),
          batchSize,
          concurrency,
          orphanedPaths,
          tick,
        ),
      { ops: again.size },
    );
    refused += second.refused;
    left = [...left.filter((l) => !again.has(l)), ...second.left];
  }
  if (refused > 0) recordBlocked(outcome, refused);
  for (const { error } of left) {
    failures.count += 1;
    if (error !== undefined) failures.firstError ??= error;
  }
  return refused > 0;
}

function isWorthAnotherPass({ error }: LeftOp): boolean {
  return error === undefined || isSecondPassFailure(error);
}

// One pass over a put set: sign → PUT → commit, chunk by chunk, as ONE fan-out
// across the chunks (@stxapps/shared sync/chunked-push.ts, runChunkedPush).
// `batchSize` (≤ both caps) keeps a chunk's sign and its commit a single round
// trip each; it and `concurrency` are the set's kind's. Resolves with how many
// ops the quota gate refused and the ops that did not move.
//
// A chunk is signed while the one before is still uploading, and its PUTs take
// the slots the earlier chunk's free; commits stay in order, one in flight, and a
// failed one stops the set; the set resolves only once its last commit has, and
// a throw waits for what is in flight. The SET_OUTAGE_FAILURES-th transfer to
// spend its L1 tries throws (failedPut), which stops the pass and skips the
// second. Web engine's pushPutPass carries the full account — the sign-ahead's
// two bounds, why content's `lead` is narrow, and what it costs the quota gate's
// view.
async function pushPutPass(
  deps: SyncDeps,
  puts: PendingOpRecord[],
  batchSize: number,
  concurrency: number,
  orphanedPaths: string[],
  tick: (path: string) => void,
): Promise<{ refused: number; left: LeftOp[] }> {
  // Homogeneous by contract (the caller splits the kinds), so the first op names it.
  const kind = puts.length > 0 && isContentPath(puts[0].path) ? 'content' : 'index';
  // Per set, not per chunk: chunks overlap, and the cap is on the set's memory.
  const largeGate = createLimiter(FILE_CONCURRENCY);
  const pass: PassFailures = { count: 0 };
  const left: LeftOp[] = [];

  // The quota gate refuses on the account's usage, never on which paths a
  // chunk holds, so every later chunk of this set would be refused too: they are
  // counted without asking. One refused sign call per put phase, not per chunk —
  // which CONTENT_PUT_BATCH would otherwise multiply against the rate limit.
  const { refused } = await runChunkedPush<PendingOpRecord, SignedUrl, PutResult>({
    ops: puts,
    chunkSize: batchSize,
    concurrency,
    lead: kind === 'content' ? 2 * FILE_CONCURRENCY : 2 * concurrency,
    sign: (batch) => signPushable(deps, batch),
    // Ticked as the transfer settles, not as its chunk commits (pushPending).
    upload: (op, signed) =>
      uploadOne(deps, op, signed, largeGate, pass).finally(() => tick(op.path)),
    commit: commitChunk,
    now: trace.now,
  });
  return { refused, left };

  // Commit one uploaded chunk: the ops its PUTs sent, with the upload receipts
  // they answered with. Which results go in and why: web engine's commitChunk.
  async function commitChunk(pushed: PushedChunk<PendingOpRecord, PutResult>): Promise<void> {
    if (trace.enabled) {
      trace.record({
        name: 'upload',
        start: pushed.uploadStart,
        end: pushed.uploadEnd,
        attrs: { ops: pushed.ops.length, concurrency },
      });
    }
    // A put with nothing local left to send (see uploadOne) can never be
    // satisfied, so it is dropped from the queue rather than committed into a
    // guaranteed `no_object` that requeues it forever. Dropped BEFORE the commit,
    // so the op log never records an op for an object we didn't upload — and by
    // compare-and-delete, so a re-create that landed mid-cycle keeps its own op.
    const orphaned = pushed.ops.filter((_, i) => pushed.results[i].kind === 'orphaned');
    if (orphaned.length > 0) {
      await clearDrainedOps(orphaned);
      orphanedPaths.push(...orphaned.map((o) => o.path));
    }
    // Only a `sent` op is committed: a put committed without its upload is
    // checked against R2 alone, and on an edit the earlier version there would
    // pass for this write's (web engine's commitChunk says why). A failed or an
    // unsigned op is left for the second pass; a superseded one is no failure.
    const receipts = new Map<string, string>();
    const committed = pushed.ops.filter((op, i) => {
      const result = pushed.results[i];
      if (result.kind === 'failed') left.push({ op, error: result.error });
      if (result.kind === 'unsigned') left.push({ op });
      if (result.kind === 'sent' && result.receipt) receipts.set(op.path, result.receipt);
      return result.kind === 'sent';
    });
    const notRecorded = new Set(await commitBatched(deps, committed, receipts));
    for (const op of committed) if (notRecorded.has(op.path)) left.push({ op });
    if (trace.enabled) {
      trace.record({
        name: 'push.chunk',
        start: pushed.signStart,
        end: trace.now(),
        attrs: { kind, ops: pushed.ops.length },
      });
    }
  }
}

// Sign one put chunk, surviving the server's quota gate instead of failing the
// cycle on it.
//
// Why this is not just `signPaths`: `files/sign` answers 403 `quota_exceeded`
// when the account is at its byte or object ceiling (bracemark-api
// lib/quota.ts). Letting that throw made the whole cycle fail, left the chunk
// queued, and re-failed it on every subsequent cycle — a PERMANENT wedge, and
// not confined to the offending blob: a chunk mixes list, tag, pin and settings
// puts, which were all stuck behind it. docs/iap.md promises an over-quota
// account "read-only-plus-delete, never data loss"; a wedged queue is not that.
//
// So a refusal answers `null`, and pushPuts records it on the outcome — with how
// many ops it cost, for the "12 changes aren't syncing" line (shared
// sync/status.ts) — and the cycle completes. There is no partial retry: being out
// of bytes or objects is not something a subset of the chunk fixes.
//
// This used to also handle `upgrade_required`, the free tier's link cap, which
// DID get a partial retry (drop the `links/` paths, push the rest). That whole
// branch is gone with the cap itself: it is enforced on the create surfaces now
// — including the iOS share sheet, which reads the
// count off its snapshot rather than the store it can't open
// (docs/share-sheet.md) — so an over-cap link never becomes a pending op.
//
// Blocked ops stay QUEUED, deliberately — they are the user's data, and they
// must upload the moment the account is back under its limits. The cost is one
// refused sign call per cycle (pushPuts stops a phase at its first refusal, and
// a refused content phase holds the metadata phase unasked), and it is what
// makes recovery automatic rather than something the user has to know to
// trigger.
//
// Any OTHER error still throws: an auth 403, a 5xx that outlived its retries,
// a network failure. Those are real cycle failures.
async function signPushable(
  deps: SyncDeps,
  batch: readonly PendingOpRecord[],
): Promise<Map<string, SignedUrl> | null> {
  try {
    return await signPaths(
      deps.api,
      'put',
      batch.map((o) => o.path),
    );
  } catch (e) {
    if (apiErrorCode(e) !== 'quota_exceeded') throw e;
    // Out of bytes/objects: the WHOLE chunk is refused.
    return null;
  }
}

// Commit a sequence of ops in input order, chunked under the commit cap —
// batches go out sequentially, so the caller's phase ordering is preserved
// across chunks. For each committed put, stamp R2's authoritative `updatedAt`
// onto the local record (a delete has no record left to stamp — the stamp is a
// no-op), then clear the ops it accepted. Resolves with the paths the server
// refused (`failed`, only `no_object` today), which stay queued: a put set runs
// them again in its second pass.
//
// The clear takes the OP ROWS this drain read, not the committed paths, so it
// removes only the writes it actually pushed (clearDrainedOps): an edit made during
// the push sits at the same path under a new `writeId` and must outlive this commit
// — its bytes are not the bytes that just went up. The restamp is unconditional
// even then: R2 does hold that path at `r.updatedAt` now, and the surviving op keeps
// its own older base, which local-wins reconcile never reads against it.
//
// A put goes with its upload receipt when its PUT answered with one, so the
// server records it without asking R2 again; one without is checked against R2
// as before (web engine's commitBatched carries the account).
async function commitBatched(
  deps: SyncDeps,
  ops: PendingOpRecord[],
  receipts: ReadonlyMap<string, string> = NO_RECEIPTS,
  onCommitted?: (batch: PendingOpRecord[]) => void,
): Promise<string[]> {
  const refused: string[] = [];
  for (const batch of chunk(ops, COMMIT_BATCH)) {
    const failed = await trace.span('commit', () => commitOne(deps, batch, receipts), {
      ops: batch.length,
      receipts: batch.filter((o) => receipts.has(o.path)).length,
    });
    refused.push(...failed);
    onCommitted?.(batch);
  }
  return refused;
}

const NO_RECEIPTS: ReadonlyMap<string, string> = new Map();

async function commitOne(
  deps: SyncDeps,
  batch: PendingOpRecord[],
  receipts: ReadonlyMap<string, string>,
): Promise<string[]> {
  const { results, failed } = await deps.api.call(opsCommitEndpoint, {
    ops: batch.map((o) => {
      const receipt = o.op === 'put' ? receipts.get(o.path) : undefined;
      return receipt ? { op: o.op, path: o.path, receipt } : { op: o.op, path: o.path };
    }),
  });
  // All of a batch's restamps ride one transaction (stampItemUpdatedAts) rather
  // than a statement-per-result round trip; each row-gone stamp is still a no-op.
  await trace.span('commit.restamp', () => stampItemUpdatedAts(deps.username, results));
  const accepted = new Set(results.map((r) => r.path));
  await trace.span('commit.clear', () =>
    clearDrainedOps(batch.filter((o) => accepted.has(o.path))),
  );
  return failed.map((f) => f.path);
}

// What one op's upload did (uploadOne) — the commit step sorts its chunk by it.
// Four of the five are the ways an op can fail to move, and they look alike and
// are not:
//
//  - `superseded` — the queue row at this path is no longer this op: a later write
//    replaced it (a re-edit, or a delete), or it is gone. NOT a failure and nothing
//    to retry here: the later write is queued under its own `writeId`, and the
//    cycle that reads THAT op pushes it, with the content it names, in phase
//    order. Checked first, because a path deleted since the queue was read has no
//    row either, and it is a newer intent, not an orphan to heal.
//  - `orphaned` — the queue row IS still this op, and there is a missing record,
//    an entity row without `data`, or a content row whose plaintext file is gone.
//    TERMINAL: a write stores the record and enqueues its op in ONE transaction
//    (mutations.ts), so an op without a payload is never a write that hasn't
//    landed yet; it is a record that went missing underneath a queued op, and
//    nothing will put it back. Retrying that forever wedges the queue above zero,
//    so the commit step drops it. Since the guarded deletes above stopped
//    producing that state it should be unreachable, and stays as the self-heal
//    for a queue already wedged by it.
//  - `failed` — the PUT itself threw (network blip, an expired signed URL on a
//    chunk that outlived the TTL), carrying what it threw. The op stays queued,
//    the set's second pass signs it afresh when a retry can fix the error, and
//    what is still failed after that is recorded on `failures`, so the cycle
//    rejects instead of reporting a false 'idle'. Caught per op, so one bad blob
//    never aborts its chunk before the chunk could commit anything — which on a
//    chunk too big for one TTL window was a deterministic livelock.
//  - `unsigned` — no URL came back: also transient. It stays queued and out of
//    the commit, and the second pass signs it again.
//
// A `sent` op carries its PUT's upload receipt for the chunk's commit — memory
// only, never the queue (web engine's PutResult says why).
type PutResult =
  | { kind: 'sent'; receipt: string | undefined }
  | { kind: 'failed'; error: unknown }
  | { kind: 'unsigned' | 'orphaned' | 'superseded' };

// Encrypt and PUT one op's local blob to its signed URL. This is where the
// platform's two crypto paths meet the two transports (sync/crypto.ts,
// sync/r2.ts): an entity blob encrypts in JS from the row's `data` bytes; a
// `files/` content blob encrypts path-to-path in the native layer from its
// on-disk plaintext into a temp ciphertext file, which uploads natively and is
// deleted either way.
//
// THE WRITE THE OP STANDS FOR, or nothing (web engine's uploadOne carries the
// full account). An op holds no payload; its row is read here, when its own
// upload starts, round trips after the cycle read the queue. So the row is read
// together with the queue row at its path, in one transaction (item-store's
// getItemForOp), and sent only if that row is still the op this cycle holds — a
// write replaces the `writeId` in the transaction that stores its bytes. Without
// it a metadata op queued before the cycle uploaded a record rewritten since,
// naming a `files/` blob this cycle holds no op for: device extraction's image
// landing after its title, or a custom image set on a link with an edit already
// queued. The phase order held over the ops and broke over the bytes.
//
// A large `files/` blob waits for one of FILE_CONCURRENCY slots inside the
// pass's own fan-out, and takes the queue test again once it has one: the wait
// can be long, and a write landing in it replaces the file this op would send.
async function uploadOne(
  deps: SyncDeps,
  op: PendingOpRecord,
  signed: SignedUrl | undefined,
  largeGate: <T>(run: () => Promise<T>) => Promise<T>,
  pass: PassFailures,
): Promise<PutResult> {
  const rec = await readForUpload(op);
  if (typeof rec === 'string') return { kind: rec };

  if (isContentPath(op.path)) {
    const plain = contentFileFor(rec);
    if (!plain) return { kind: 'orphaned' };
    if (!signed) return { kind: 'unsigned' };

    if (plain.size > LARGE_CONTENT_BYTES) {
      return largeGate(async () => {
        const held = await readForUpload(op);
        if (typeof held === 'string') return { kind: held };
        const file = contentFileFor(held);
        return file ? sendContent(deps, op, file, signed, pass) : { kind: 'orphaned' };
      });
    }
    return sendContent(deps, op, plain, signed, pass);
  }

  if (!rec.data) return { kind: 'orphaned' };
  if (!signed) return { kind: 'unsigned' };

  const data = rec.data;
  try {
    const sealed = await trace.span('blob.encrypt', () =>
      encryptEntity(deps.encryptionKey, data, op.path),
    );
    const receipt = await retryTransientBlobTransfer(
      () =>
        trace.span('blob.put', () => putBlob(signed.url, sealed, signed.authorization), {
          bytes: sealed.byteLength,
          ns: syncNamespace(op.path),
        }),
      isTransientBlobError,
    );
    return { kind: 'sent', receipt };
  } catch (err) {
    return failedPut(pass, err);
  }
}

// The op's row if its queue row is still this op, or which way it isn't.
async function readForUpload(op: PendingOpRecord): Promise<ItemRow | 'superseded' | 'orphaned'> {
  const { row, stillQueued } = await trace.span('blob.read', () => getItemForOp(op));
  if (!stillQueued) return 'superseded';
  if (!row) return 'orphaned';
  return row;
}

// A content op's plaintext file, or nothing when there is none to send.
function contentFileFor(rec: ItemRow): File | undefined {
  const plain = dataFileFor(rec.path);
  return rec.hasDataFile && plain.exists ? plain : undefined;
}

async function sendContent(
  deps: SyncDeps,
  op: PendingOpRecord,
  plain: File,
  signed: SignedUrl,
  pass: PassFailures,
): Promise<PutResult> {
  const enc = newTempEncFile();
  try {
    await trace.span('blob.encrypt', () =>
      encryptFile(plain.uri, enc.uri, deps.encryptionKey, op.path),
    );
    // A 5xx, a 429 or a dropped connection is tried again from the same sealed
    // file, one span per attempt (@stxapps/shared sync/blob-transfer.ts,
    // retryTransientBlobTransfer).
    const receipt = await retryTransientBlobTransfer(
      () =>
        trace.span('blob.put', () => putBlobFromFile(signed.url, enc, signed.authorization), {
          bytes: enc.size,
          ns: syncNamespace(op.path),
        }),
      isTransientBlobError,
    );
    return { kind: 'sent', receipt };
  } catch (err) {
    return failedPut(pass, err);
  } finally {
    if (enc.exists) enc.delete();
  }
}

// A PUT that threw, kept for the set's second pass — or, the
// SET_OUTAGE_FAILURES-th of its pass, thrown, which stops the pass: the outage
// stop (web engine's pushPutPass).
function failedPut(pass: PassFailures, err: unknown): PutResult {
  pass.count += 1;
  if (pass.count >= SET_OUTAGE_FAILURES) throw err;
  return { kind: 'failed', error: err };
}

// One `files/` download to `file`, tried again on a 5xx or 429; each attempt
// overwrites what the last one left there (sync/r2.ts, `idempotent`). The 404 a
// caller skips is not transient, so it still reaches the caller on the first try.
function getBlobToFileRetrying(signed: SignedUrl, file: File): Promise<void> {
  return retryTransientBlobTransfer(
    () => getBlobToFile(signed.url, file, signed.authorization),
    isTransientBlobError,
  );
}

// --- download / store / delete ----------------------------------------------

// Fetch, decrypt, and store a set of entries. Content (`files/`) records keep
// only their `updatedAt` — the blob stays lazy (and a CHANGED record drops any
// previously-materialized plaintext so a stale copy isn't served after an
// update: the re-stored row resets `hasDataFile` and the disk file goes with
// it). The index is fetched by one fan-out that signs its GET URLs a batch at a
// time, so the URL set never outgrows about one batch (startPull).
async function storeDownloads(
  deps: SyncDeps,
  entries: Entry[],
  onProgress?: InitialSyncProgressFn,
): Promise<void> {
  if (entries.length === 0) return;
  await trace.span(
    'pull',
    () =>
      feedPull(startPull(deps, onProgress), async (pull) => {
        await pull.add(entries);
      }),
    { entries: entries.length },
  );
}

// A pull in progress — web engine's PullRun, which carries the design: entries
// go in as they are known (a cycle's whole set, or a first sync's listing a page
// at a time) and every index GET rides one fan-out.
interface PullRun {
  // Sort a set of entries and start fetching what it needs. Resolves once they
  // are queued, not fetched.
  add(entries: Entry[]): Promise<void>;
  // Nothing more is coming: resolves once every queued GET has been stored.
  finish(): Promise<void>;
  // The feed failed: stop starting GETs. Resolves once the GETs in flight have
  // stored or failed, so the pull never rejects with one still writing.
  abandon(reason: unknown): Promise<void>;
}

// Run `feed` against a pull and finish it — or, when the feed throws, abandon the
// fan-out so it starts nothing more, wait out the GETs already in flight, and
// rethrow — web engine's feedPull, which says what returning early cost.
async function feedPull(pull: PullRun, feed: (pull: PullRun) => Promise<void>): Promise<void> {
  try {
    await feed(pull);
  } catch (err) {
    await pull.abandon(err);
    throw err;
  }
  await pull.finish();
}

function startPull(deps: SyncDeps, onProgress?: InitialSyncProgressFn): PullRun {
  // The counter's denominator is every index entry this pull is about to fetch,
  // reported only once it is final — at `finish` — because a first sync adds a
  // page at a time and a total that grew under the bar would be the
  // fake-progress failure (web engine's startPull has the rest). Nothing to fetch
  // reports nothing at all, and content records are not counted: their blobs
  // aren't downloaded here, only their rows.
  let done = 0;
  let total = 0;
  let totalKnown = false;
  const report = (): void => {
    if (totalKnown && total > 0) onProgress?.(done, total);
  };
  let downloadStart: number | undefined;

  // THE SECOND PASS (L2): a GET that failed for a reason a fresh try can fix,
  // or a path the sign did not answer, is set aside and run once more by
  // `finish`, freshly signed, after everything else has moved; the
  // SET_OUTAGE_FAILURES-th failure throws instead and stops the fan-out. Web
  // engine's startPull carries the account.
  const setAside: Entry[] = [];
  let failedGets = 0;

  // The paths this pull skipped as unreadable (openPulled), recorded on the
  // account's row when the pull finishes (sync-store's recordUnreadablePaths) —
  // before the caller claims the cursor or the first sync, which is what lets a
  // reader that judges by local absence (the sweeps) trust a completed cycle at
  // all. Once, at the end, as web's: web engine's startPull carries why.
  const unreadable: SkippedPath[] = [];

  // The record as it stood when this pull started, read once and on first use —
  // web engine's startPull. A stored path leaves the record only if it is in
  // here, so an ordinary pull never reads or parses the record per row.
  let recorded: Promise<ReadonlySet<string>> | undefined;
  const recordedPaths = (): Promise<ReadonlySet<string>> =>
    (recorded ??= unreadablePathSet(deps.username));
  const stores = createStoreBatch(deps.username, recordedPaths);

  // `finally`, so the two skips below tick the counter too: an entry dropped
  // for a mid-pull 404 or a blob that will not open still leaves the pull with
  // one fewer thing to do, and a counter that ignored them would stop short of
  // its total and read as a hang on the one screen the user is watching. An
  // entry set aside for the second pass ticks there instead, once. The
  // increment is safe unsynchronized — these callbacks interleave at await
  // points, they don't run in parallel.
  const pullOne = async (
    e: Entry,
    signed: SignedUrl | undefined,
    lastPass: boolean,
  ): Promise<void> => {
    let deferred = false;
    try {
      if (!signed) {
        if (lastPass) throw new SyncIncompleteError(1);
        setAside.push(e);
        deferred = true;
        return;
      }

      // A 5xx, a 429 or a dropped connection is tried again, one span per
      // attempt, as an upload's is.
      const blob = await retryTransientBlobTransfer(
        () =>
          trace.span(
            'blob.get',
            (note) =>
              getBlob(signed.url, signed.authorization).then(
                (bytes) => {
                  note({ bytes: bytes.byteLength });
                  return bytes;
                },
                (err: unknown) => {
                  // Deleted between the op pull / listing and this GET: the delete
                  // op sits past our window and reconciles next sync — skip it,
                  // don't fail the cycle.
                  if (err instanceof BlobRequestError && err.status === 404) return undefined;
                  throw err;
                },
              ),
            { ns: syncNamespace(e.path) },
          ),
        isTransientBlobError,
      );
      if (!blob) return;

      const data = await trace.span('blob.decrypt', () => openPulled(deps, blob, e.path));
      if (!data) {
        unreadable.push({ path: e.path, updatedAt: e.updatedAt });
        return;
      }
      // Batched over a short window, not per chunk: each record arrives after its
      // own GET, and a chunk-sized batch would hold its decrypted blobs in memory
      // and cost the resume-where-interrupted property the staleness skip in `add`
      // depends on. createStoreBatch has the window and why. The span covers the
      // wait for the batch as well as its store.
      await trace.span('blob.store', () => stores.store(toItemRecord(e.path, e.updatedAt, data)));
    } catch (err) {
      if (lastPass || !isSecondPassFailure(err)) throw err;
      failedGets += 1;
      if (failedGets >= SET_OUTAGE_FAILURES) throw err;
      setAside.push(e);
      deferred = true;
    } finally {
      if (!deferred) {
        done += 1;
        report();
      }
    }
  };

  // Index: sign → GET → decrypt → store, one signed batch ahead of the GETs, so
  // the signed-URL set never grows past about one batch and each URL's
  // mint-to-GET latency stays well inside its 1-hour TTL. Each record is stored
  // the moment it's decrypted, so an interrupted run resumes via the staleness
  // skip in `add` (fresh URLs for the shrinking remainder) rather than restarting.
  const fanOutFor = (lastPass: boolean) =>
    createPullFanOut<Entry, SignedUrl>({
      concurrency: INDEX_CONCURRENCY,
      signBatch: SIGN_BATCH,
      sign: (paths) => signPaths(deps.api, 'get', paths),
      run: (e, signed) => pullOne(e, signed, lastPass),
    });
  const fanOut = fanOutFor(false);

  return {
    async add(entries) {
      if (entries.length === 0) return;
      // Skip paths whose local record is already current (same-or-newer server
      // stamp, with the decrypted bytes present for an index path). That makes a
      // re-run of an interrupted first sync RESUME instead of re-downloading
      // everything, keeps a current content record's lazily-materialized file, and
      // makes the echo of our own commit free — on every cycle now, since the cursor
      // no longer skips our commits and each one is listed back once. (Web settles
      // content echoes off an index first, to avoid reading cached blobs; a content
      // row here carries no bytes — they are on disk — so one read serves both.)
      const locals = await bulkGetItems(entries.map((e) => e.path));
      const stale = entries.filter((e, i) => {
        const local = locals[i];
        if (!local || local.updatedAt < e.updatedAt) return true;
        return !isContentPath(e.path) && !local.data;
      });

      const content = stale.filter((e) => isContentPath(e.path));
      const index = stale.filter((e) => !isContentPath(e.path));

      // toItemRecord is the single projector that derives the queryable `item*`
      // columns from the decrypted bytes (data/projection.ts) — the engine stays
      // schema-blind, it just routes every write through it so the projection can't
      // drift from `data`. A content record carries no bytes here, so it projects
      // none (only its `itemType`/`updatedAt`).
      //
      // Guarded (putItemsUnqueued): a path this device edited mid-cycle is absent
      // from the reconcile's pending snapshot, and landing the server copy on it
      // would drop the edit — see that helper. The stale plaintext then goes only
      // for the rows actually re-stored; a spared path's file is still its queued
      // upload's payload. Rows first, files after, the same fail-safe direction as
      // applyDeletes.
      const stored = await putItemsUnqueued(
        deps.username,
        content.map((e) => toItemRecord(e.path, e.updatedAt)),
        await recordedPaths(),
      );
      deleteDataFiles(stored);

      if (index.length === 0) return;
      total += index.length;
      downloadStart ??= trace.now();
      fanOut.add(index);
    },
    async finish() {
      totalKnown = true;
      report();
      let failed: string | undefined;
      try {
        await fanOut.close();
        if (setAside.length > 0) {
          const again = setAside.splice(0);
          await trace.span(
            'pull.again',
            async () => {
              const second = fanOutFor(true);
              second.add(again);
              await second.close();
            },
            { entries: again.length },
          );
        }
      } catch (err) {
        failed = err instanceof Error ? err.name : 'Error';
        throw err;
      } finally {
        if (trace.enabled && downloadStart !== undefined) {
          trace.record({
            name: 'download',
            start: downloadStart,
            end: trace.now(),
            attrs: { entries: total, concurrency: INDEX_CONCURRENCY },
            ...(failed ? { failed } : {}),
          });
        }
      }
      // Only a pull that finished: one that failed or was abandoned claims nothing,
      // so the next one meets the same paths again and records them then.
      await recordUnreadablePaths(deps.username, unreadable);
    },
    abandon(reason) {
      return fanOut.abandon(reason);
    },
  };
}

// Decrypt one pulled blob, or skip it when it does not open under its path
// (BlobUnreadableError) — web engine's openPulled, which carries the reasoning:
// one such path must not fail every cycle for every path. Skipped like a 404:
// nothing stored, the cursor moves on, a local copy stays. Anything else, an
// unknown format version above all, still throws.
async function openPulled(
  deps: SyncDeps,
  blob: Uint8Array,
  path: string,
): Promise<Uint8Array | undefined> {
  try {
    return await decryptEntity(deps.encryptionKey, blob, path);
  } catch (err) {
    if (!(err instanceof BlobUnreadableError)) throw err;
    console.warn(`sync: skipped ${path}, which does not open under its path`);
    return undefined;
  }
}

// openPulled for a fetched `files/` ciphertext, which decrypts path-to-path into
// the path's plaintext location: true once it is there, false when the blob does
// not open under its path (BlobUnreadableError — expo-crypto's decryptFile maps
// the native tag and truncation failures onto it). A failed decrypt leaves no
// output behind, so false needs no cleanup. Anything else still throws.
async function openFetchedFile(deps: SyncDeps, enc: File, path: string): Promise<boolean> {
  try {
    await decryptFile(enc.uri, dataFileFor(path).uri, deps.encryptionKey, path);
    return true;
  } catch (err) {
    if (!(err instanceof BlobUnreadableError)) throw err;
    console.warn(`sync: skipped ${path}, which does not open under its path`);
    return false;
  }
}

// Drop the local records the reconcile judged deleted server-side — RE-TESTING the
// pending queue at apply time (item-store's deleteItemsUnqueued), because both
// callers filtered against the `pending` SNAPSHOT read at the top of the cycle and
// this device keeps writing through the round trips since. See that helper and
// docs/local-first-sync.md, _a sync cycle_, for what the unguarded version cost.
//
// Only the paths it actually deleted lose their disk files: a path spared by the
// guard still has a queued op, and that op's upload reads the plaintext file.
async function applyDeletes(username: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  await trace.span('deletes.apply', () => applyDeletesNow(username, paths), {
    paths: paths.length,
  });
}

async function applyDeletesNow(username: string, paths: string[]): Promise<void> {
  // Rows (plus junction rows) first, disk files after — the fail-safe direction
  // (clear-data.ts): a crash in between leaves orphan files no row points at.
  const deleted = await deleteItemsUnqueued(username, paths);
  deleteDataFiles(deleted.filter(isContentPath));
}

// The local paths a full listing does not show: what a first sync's retry has to
// drop, by the fallback's "local only" row. The caller hands these to
// applyDeletes, which spares any path with an op queued.
async function localOnlyPaths(files: Entry[]): Promise<string[]> {
  const listed = new Set(files.map((f) => f.path));
  const local = await listItemUpdatedAts();
  return [...local.keys()].filter((path) => !listed.has(path));
}

// --- control-plane helpers --------------------------------------------------

// Page the full R2 listing (fallback + first sync). `pageToken` is R2's opaque
// cursor relayed straight back; loop until it comes back null. The listing is
// not a snapshot: pages span concurrent writes, and an object written into a key
// range already passed is simply absent. That is safe for what gets DOWNLOADED
// (every consumer compares `updatedAt`) and is exactly why the listing never
// supplies the CURSOR — both callers end on the log's high-water mark instead
// (logWatermark).
// `onPage` sees each page before the next is asked for.
async function listAllFiles(
  api: ApiClient,
  onPage?: (page: Entry[]) => Promise<void>,
): Promise<Entry[]> {
  const out: Entry[] = [];
  let pageToken: string | undefined;
  do {
    const res = await api.call(filesListEndpoint, { pageToken, limit: FILES_PAGE });
    out.push(...res.files);
    await onPage?.(res.files);
    pageToken = res.nextPageToken ?? undefined;
  } while (pageToken);
  return out;
}

// Mint signed URLs for a set of paths, batched under the contract cap, returned
// as a path→signed-URL map. `get` needs no quota so it batches freely; `put` is
// quota-checked server-side at issuance.
//
// Always asks for the api's blob route (`via: 'api'`), as web-react's engine
// does and for the same reason: R2's S3 endpoint is HTTP/1.1, and URLSession and
// OkHttp each cap a host at a handful of connections (docs/local-first-sync.md,
// _the blob route_). The answer is self-describing, so an api that predates the
// field answers with presigns and the sync still works.
async function signPaths(
  api: ApiClient,
  op: SignOp,
  paths: string[],
): Promise<Map<string, SignedUrl>> {
  const urls = new Map<string, SignedUrl>();
  for (const batch of chunk(paths, SIGN_BATCH)) {
    const res = await api.call(filesSignEndpoint, { op, paths: batch, via: 'api' });
    for (const u of res.urls) urls.set(u.path, u);
  }
  return urls;
}

// Route incremental vs. fallback from the op log's retained-range bounds (docs
// "the ops/list endpoint" routing table). A returning client always has a cursor
// here (incremental only runs post-first-sync — incrementalSyncOnce returns
// before this when the flag is unset), so an empty or out-of-range log
// means the log was wiped/compacted/reset beneath us — re-list R2.
function needsFallback(since: number, page: OpsListResponse): boolean {
  const { oldestUpdatedAt: oldest, newestUpdatedAt: newest } = page;
  if (newest === null) return true; // empty/wiped log under a returning client
  if (since > newest) return true; // cursor ahead — log was reset/restored
  if (oldest !== null && since < oldest) return true; // ops before the cursor were compacted
  return false; // oldest ≤ since ≤ newest — run the keyset query
}

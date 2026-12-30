import type {
  BlobPutResponse,
  BlobTransport,
  CommitFailure,
  CommitOp,
  FilesListResponse,
  OpsCommitResponse,
  SignedUrl,
  SignOp,
} from '@stxapps/shared';
import { SYNC_ERROR } from '@stxapps/shared';

import { accountsDb } from '../db/db-routes';
import { dataMovesRepo } from '../db/repositories/data-moves';
import type { CommitEntry, OpLogFence } from '../do/user-data';
import { callUserData, PUT_GRANT_MS } from '../do/user-data';
import { type DataId, dataIdOf } from '../lib/data-id';
import type { Bindings, SessionContext } from '../lib/env';
import { HttpError } from '../lib/errors';
import { checkPutQuota } from '../lib/quota';
import { type Timer, untimed } from '../lib/server-timing';
import { type BlobGrant, signBlobUrls } from '../r2/blob-token';
import { hmacSecret } from '../r2/hmac-key';
import { mintUploadReceipt, readUploadReceipt, type UploadReceipt } from '../r2/upload-receipt';
import { type ObjectStat, userFilesRepo } from '../r2/user-files';
import { getQuotaCeilings } from './iap';
import { noteTransfer } from './transfer-budget';

// Service layer for the sync endpoints. It holds the POLICY and the cross-store
// orchestration — TTLs, the quota gate, the op→method mapping, the blob token's
// and upload receipt's mint (and the receipt's read), and the R2-then-DO commit
// handshake — delegating all R2 access to r2/user-files (the bucket gateway) and
// all op-log/size access to the per-user DO. ops/list is the one genuinely
// single-store endpoint (a pure DO keyset query), so it stays a direct DO
// passthrough in the route, as does the blob route's read (one gateway call).
// See docs/local-first-sync.md.

// Signed-URL lifetimes, the same for a presign and a blob-route token. PUT URLs
// are short-lived (a commit follows immediately, so a few minutes covers
// retry/backoff); GET URLs live longer because first sync mints them in BATCH and
// the client streams downloads lazily over a session.
const PUT_URL_TTL_SECONDS = PUT_GRANT_MS / 1000; // 5 minutes
const GET_URL_TTL_SECONDS = 60 * 60; // 1 hour

// Fallback full sync (GET /v1/files/list): ONE page of objects under the user's
// prefix with R2's own `LastModified` — the download-authoritative truth the
// client reconciles against. The client drives the paging via `pageToken`
// (opaque); the R2 calls, one per namespace per page, live in the bucket gateway.
//
// ⚠ `assertOpen` first: the bucket alone would answer a half-copied epoch as the whole
// library, and the listing is what a client deletes its own files by.
export async function listUserFiles(
  env: Bindings,
  dataId: DataId,
  pageToken: string | undefined,
  limit: number,
): Promise<FilesListResponse> {
  await assertOpen(env, dataId);
  return userFilesRepo(env).listPage(dataId, pageToken, limit);
}

// The epoch check for what touches the bucket before, or without, a DO call of its own. Not for epoch 0: that
// is every account that never rotated its keys, and an extra call for each of them would
// buy only what the expired session already does (services/data-move.ts leaveEpoch).
async function assertOpen(env: Bindings, dataId: DataId): Promise<void> {
  if (dataId.epoch > 0) await callUserData(env, dataId, (stub) => stub.readGate());
}

// Mint signed URLs (POST /v1/files/sign). Paths arrive already shape-validated by
// the contract (syncPathSchema); the gateway namespaces each under the caller's
// prefix, so cross-user access is structurally impossible. `put` additionally
// clears the per-user quota at issuance (the only place abuse is boundable when
// content is opaque); `get` needs no quota (reading your own data), so download
// URLs batch freely.
//
// `via` picks where the bytes go — R2 directly over a presign, or the api's blob
// route over a token (@stxapps/shared sync/endpoints.ts, blobTransportSchema).
// Absent is `r2`, which is what every client shipped before the blob route
// sends, and what they keep getting. Both grant the same thing for the same
// time, so the gate above is the whole of the authorization either way.
//
// `requestUrl` is the caller's own request URL: the blob route's URL and the
// local-dev blob proxy's both name the origin the caller reached the api on
// (r2/blob-token.ts signBlobUrls; r2/local.ts for why it can't be a constant). A
// presign names R2's S3 endpoint and ignores it.
export async function signUserFileUrls(
  env: Bindings,
  dataId: DataId,
  op: SignOp,
  paths: string[],
  requestUrl: string,
  time: Timer = untimed,
  via: BlobTransport = 'r2',
): Promise<SignedUrl[]> {
  let fence: OpLogFence | undefined;
  if (op === 'put') {
    // The put gate is a plan-aware COST BACKSTOP — byte and object ceilings from
    // the shared entitlements table, applied by checkPutQuota (lib/quota.ts). It
    // does not count links: the free tier's cap is client-side now, and
    // lib/quota.ts's header carries why. The ceilings come from the account's
    // HIGH-WATER plan, not its current one (services/iap.ts foldQuotaCeilings),
    // so a lapsed subscription never makes an already-uploaded library
    // unwritable — the one reason this reads ceilings rather than entitlements.
    //
    // Two independent reads — one DO RPC and one D1 read — so fetch in parallel.
    // Note the check needs nothing about `paths` beyond the fact that this is a
    // put: it compares CURRENT usage against the ceilings, which is what freed
    // this path from the per-batch existence check it used to make.
    //
    // The same DO call answers the op log's fence, which every blob-route PUT
    // token carries into the upload receipt its PUT answers with (do/user-data.ts
    // putGate, r2/upload-receipt.ts). Read here, BEFORE any of the batch's PUTs
    // can land, which is what makes it a fence: every delete the commit has to
    // know about is appended after it.
    //
    // The same call COUNTS the batch toward the month's uploads (do/user-data.ts
    // putGate, services/transfer-budget.ts), before the quota check that reads
    // its usage, so the count is handed back when that check refuses: a full
    // library's queue re-asks every cycle, and is not uploading anything.
    const [gate, ceilings] = await Promise.all([
      time('do-usage', () => callUserData(env, dataId, (stub) => stub.putGate(paths.length))),
      time('d1-ceilings', () => getQuotaCeilings(env, dataId.userId)),
    ]);
    try {
      checkPutQuota(ceilings, gate.usage);
    } catch (err) {
      const counted = gate.puts;
      if (counted) {
        await callUserData(env, dataId, (stub) => stub.refundPuts(paths.length, counted.period));
      }
      throw err;
    }
    await noteTransfer(env, dataId.userId, 'puts', gate.puts);
    fence = gate.fence;
  } else {
    await assertOpen(env, dataId);
  }

  const method = op === 'put' ? 'PUT' : 'GET';
  const expiresIn = op === 'put' ? PUT_URL_TTL_SECONDS : GET_URL_TTL_SECONDS;

  return time('presign', () =>
    via === 'api'
      ? signBlobUrls(hmacSecret(env), dataId, paths, method, expiresIn, requestUrl, { fence })
      : userFilesRepo(env).presignUrls(dataId, paths, method, expiresIn, requestUrl),
  );
}

// What the account stores against the ceiling a put is checked by — the same
// two reads `signUserFileUrls` makes for a put, in parallel, and nothing else:
// no R2 call, because the size map in the user's DO is the quota's own record
// (do/repositories/file-sizes.ts).
export async function getStorageUsage(
  env: Bindings,
  dataId: DataId,
  time: Timer = untimed,
): Promise<{ usedBytes: number; maxBytes: number }> {
  const [usage, ceilings] = await Promise.all([
    time('do-usage', () => callUserData(env, dataId, (stub) => stub.usage())),
    time('d1-ceilings', () => getQuotaCeilings(env, dataId.userId)),
  ]);
  return { usedBytes: usage.totalBytes, maxBytes: ceilings.maxBytes };
}

// Write one object through the blob route (PUT /v1/files/blob), under the grant
// its verified token carries, and answer with the upload receipt the commit can
// take instead of asking R2 again whether the object landed
// (r2/upload-receipt.ts): R2's answer to this PUT, signed, under the fence the
// token carries. The commit, not this, is where the object is recorded
// (commitOps), exactly as after a presigned PUT. A token minted before receipts
// carries no fence, and its PUT answers with none.
//
// `body` is the request's stream when it declares its length, which R2 requires
// of a stream, and otherwise a read of the whole body (routes/blob.ts) — run
// inside `r2-put`, so the metric times the same wait either way.
//
// A grant with a `createSize` is a key rotation's copy (services/data-move.ts): exactly
// that many bytes, and only where nothing is stored yet. If something is, the answer is a
// receipt for THAT, so a copy whose answer was lost reads the same the second time.
export async function putBlob(
  env: Bindings,
  { dataId, path, fence, createSize }: BlobGrant,
  body: ReadableStream | (() => Promise<ArrayBuffer>),
  declaredSize: number | undefined,
  time: Timer = untimed,
): Promise<BlobPutResponse> {
  const secret = hmacSecret(env);
  const repo = userFilesRepo(env);
  const stat = await time('r2-put', async () => {
    const bytes = typeof body === 'function' ? await body() : body;
    if (createSize === undefined) {
      return bytes instanceof ReadableStream
        ? repo.put(dataId, path, bytes)
        : repo.putBytes(dataId, path, bytes);
    }
    const size = bytes instanceof ReadableStream ? declaredSize : bytes.byteLength;
    if (size !== createSize) throw new HttpError(400, 'blob_size_mismatch');
    return (await repo.create(dataId, path, bytes)) ?? repo.head(dataId, path);
  });
  if (!stat || !fence) return {};
  return { receipt: await mintUploadReceipt(secret, { dataId, path, stat, fence }) };
}

// Record committed mutations (POST /v1/ops/commit) — the R2-first, log-last
// handshake, batched. Every `put` is resolved to R2's authoritative
// `LastModified` + size, which the DO stores as the op's cursor clock and quota
// entry, and resolving it is also the existence check upholding the
// op-without-object invariant. Two ways to resolve one:
//
//   - FROM ITS UPLOAD RECEIPT, when it carries one this api can trust
//     (r2/upload-receipt.ts): the blob route's signed record of R2's answer to
//     the PUT. No R2 call at all — which is the point: the check below grows
//     with the user's library, not the commit's size, and a 500-edit commit on
//     a 10,000-link library spent 13.4 s in it (docs/local-first-sync.md,
//     _upload receipts_). The receipt proves the object landed, not that it is
//     still there; the DO's fence checks the gap against the log (do/user-data.ts
//     commitOps, THE FENCE).
//   - FROM R2, for every put without one — a presigned PUT, a client or a token
//     from before receipts, a receipt that is expired, malformed or another
//     user's — exactly as before receipts: a listing per run of keys where the
//     batch is dense, a HEAD per path where it is sparse (r2/user-files.ts
//     statMany, which says why a HEAD per put stopped being enough).
//
// A `put` whose object is MISSING is not logged (that would 404 every puller) but
// is reported in `failed` with reason 'no_object', so the client gets an explicit
// per-path outcome and re-PUTs + re-commits. A `delete` has no surviving object to
// check, so it's stamped on the worker's commit clock and the path's recorded size
// is freed. A single DO RPC then writes every surviving entry (one round trip to
// the user's serialized SQLite) — or, when the fence turns a receipt down, writes
// NOTHING and names the stale paths, and the batch is resolved again with every
// receipted put checked against R2 and written by a second RPC that carries no
// receipts, so it always lands. `results` + `failed` together account for every
// op sent.
//
// The R2 object of every `delete` is removed HERE, server-side — files/sign mints
// only PUT/GET URLs, so the client never DELETEs R2 directly. R2 first, log last,
// the same direction as puts: a commit that dies between the two leaves an absent
// object with no op — invisible to incremental pull, healed by the fallback — and
// a retried delete is a no-op. One bulk binding call keeps the delete-metadata-
// first window the client's op ordering asks for negligible.
export async function commitOps(
  env: Bindings,
  dataId: DataId,
  ops: CommitOp[],
  time: Timer = untimed,
): Promise<OpsCommitResponse> {
  const repo = userFilesRepo(env);
  const now = Date.now();

  // ⚠ BEFORE THE DELETES, which reach the bucket ahead of the DO's own refusal below. In an
  // epoch still being copied they would erase files the copy has already counted as done,
  // and nothing would copy them again.
  await assertOpen(env, dataId);

  const deletes = ops.filter((o) => o.op === 'delete').map((o) => o.path);
  await time('r2-delete', () => repo.deleteMany(dataId, deletes));

  const receipts = await readReceipts(env, dataId, ops, now);
  // `r2-stat` is the existence check's wall time; `r2-list` and `r2-head` beside
  // it are the sums of the calls it made (lib/server-timing.ts). A commit whose
  // every put carried a receipt checks nothing, and reads ~0.
  const unreceipted = ops.filter((o) => o.op === 'put' && !receipts.has(o.path)).map((o) => o.path);
  const objects = await time('r2-stat', () => repo.statMany(dataId, unreceipted, { time }));

  const first = resolveOps(ops, now, objects, receipts);
  if (first.entries.length === 0) return { results: [], failed: first.failed };
  // The DO counts the committed puts toward the month's `commits` in the same call
  // (do/user-data.ts commitOps); a stale batch writes and counts nothing.
  const { results, stale, commits } = await time('do-commit', () =>
    callUserData(env, dataId, (stub) => stub.commitOps(first.entries)),
  );
  if (stale.length === 0) {
    await noteTransfer(env, dataId.userId, 'commits', commits);
    return { results, failed: first.failed };
  }

  // The fence turned at least one receipt down — a delete of its path, or a wipe,
  // landed since its token was signed — and the DO wrote none of the batch. Check
  // every receipted put against R2, as if none had a receipt, and commit the
  // batch again: without fences it cannot be turned down twice.
  const rechecked = await time('r2-stat', () =>
    repo.statMany(dataId, [...receipts.keys()], { time }),
  );
  for (const [path, stat] of rechecked) objects.set(path, stat);
  const second = resolveOps(ops, now, objects, new Map());
  if (second.entries.length === 0) return { results: [], failed: second.failed };
  const retried = await time('do-commit', () =>
    callUserData(env, dataId, (stub) => stub.commitOps(second.entries)),
  );
  await noteTransfer(env, dataId.userId, 'commits', retried.commits);
  return { results: retried.results, failed: second.failed };
}

// The upload receipts in a commit that this api can trust, by path. One the api
// cannot read is left out, and its put is checked against R2 like any other: a
// receipt is a shortcut and never the reason a commit fails (r2/upload-receipt.ts).
// The one failure is a deploy missing the key's root (hmacSecret), and only for
// a commit that carries a receipt — the same deploy fails every files/sign.
async function readReceipts(
  env: Bindings,
  dataId: DataId,
  ops: CommitOp[],
  now: number,
): Promise<Map<string, UploadReceipt>> {
  const receipts = new Map<string, UploadReceipt>();
  const receipted = ops.filter((o) => o.op === 'put' && o.receipt);
  if (receipted.length === 0) return receipts;
  const secret = hmacSecret(env);
  await Promise.all(
    receipted.map(async ({ path, receipt }) => {
      const read = await readUploadReceipt(secret, receipt as string, { dataId, path }, now);
      if (read) receipts.set(path, read);
    }),
  );
  return receipts;
}

// Each op as the DO records it, or as the `failed` entry it becomes. A receipted
// put takes its facts and its fence from the receipt; any other put takes them
// from `objects`, and is `no_object` without one.
function resolveOps(
  ops: CommitOp[],
  now: number,
  objects: Map<string, ObjectStat>,
  receipts: Map<string, UploadReceipt>,
): { entries: CommitEntry[]; failed: CommitFailure[] } {
  const entries: CommitEntry[] = [];
  const failed: CommitFailure[] = [];
  for (const { op, path } of ops) {
    if (op === 'delete') {
      entries.push({ op, path, updatedAt: now, size: 0 });
      continue;
    }
    const receipt = receipts.get(path);
    if (receipt) {
      const { updatedAt, size, fence } = receipt;
      entries.push({ op, path, updatedAt, size, fence });
      continue;
    }
    const object = objects.get(path);
    if (!object) {
      failed.push({ path, reason: 'no_object' }); // op-without-object invariant
      continue;
    }
    entries.push({ op, path, updatedAt: object.updatedAt, size: object.size });
  }
  return { entries, failed };
}

// Wipe the user's whole data plane (POST /v1/data/delete-all). Account deletion has
// its own (services/account.ts eraseAllEpochs), in the same order. Two halves, and the ORDER is the
// op-without-object invariant read in the delete direction:
//
//   1. DO first — clear the op log + quota map (one wipeAll RPC). With the log
//      empty, no op can point at an object the next step removes; a crash
//      between the halves leaves only objects-without-ops, which the R2-listing
//      fallback heals (vs. the reverse order, where surviving put-ops would 404
//      every puller). The emptied log is also the multi-device signal: returning
//      clients route into the download-authoritative fallback and reconcile
//      against the empty namespace — no new sync machinery.
//   2. R2 second — delete every object under the user's prefix, paged.
//
// Idempotent end to end (both halves no-op on empty), so a failure anywhere is
// safely retried by just calling again. Returns the R2 delete count — the
// client's receipt line.
//
// For one epoch, and refused while the account's files are being copied into it: the wipe
// would race the copy. ⚠ With 409, where every other route answers 503 `data_moving`. A
// client reads a 5xx here as "it may have run" and drops the edits it hasn't pushed, in
// every released app too, and nothing ran. Once the copy is open the epoch it left
// may still be there, waiting for the cron, and "delete all my data" means that one too.
export async function deleteAllUserData(
  env: Bindings,
  { dataId, accountDbId }: Pick<SessionContext, 'dataId' | 'accountDbId'>,
): Promise<{ deletedCount: number }> {
  await callUserData(env, dataId, (stub) => stub.wipeAll()).catch((err: unknown) => {
    if (err instanceof HttpError && err.code === SYNC_ERROR.dataMoving) {
      throw new HttpError(409, err.code, err.message);
    }
    throw err;
  });
  const deletedCount = await userFilesRepo(env).deleteAllForEpoch(dataId);
  if (dataId.epoch > 0) {
    const move = await dataMovesRepo(accountsDb(env, accountDbId)).findUnfinished(dataId.userId);
    if (move?.toEpoch === dataId.epoch) {
      await clearEpochs(env, dataIdOf(dataId.userId, move.fromEpoch), dataId);
    }
  }
  return { deletedCount };
}

// Empty every epoch from `from` up to and NOT including `to`, for good: its DO, which stays
// sealed, then its files. The old epoch after a rotation, by the cron and by
// delete-all-data, and with it any the rotation passed over (services/data-move.ts
// stageNextEpoch). ⚠ The caller answers for the account having left them all.
export async function clearEpochs(env: Bindings, from: DataId, to: DataId): Promise<void> {
  for (let epoch = from.epoch; epoch < to.epoch; epoch++) {
    const dataId = dataIdOf(to.userId, epoch);
    await callUserData(env, dataId, (stub) => stub.retire());
    await userFilesRepo(env).deleteAllForEpoch(dataId);
  }
}

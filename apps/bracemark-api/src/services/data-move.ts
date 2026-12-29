import {
  bytesToHex,
  DATA_MOVE_ERROR,
  DATA_MOVE_PAGE,
  type DataMoveCommitFile,
  type DataMoveCommitResponse,
  type DataMoveNextResponse,
  type DataMoveOpenResponse,
  type DataMovePrepareResponse,
  type DataMoveSettleFile,
  type DataMoveSettleResponse,
  type DataMoveSignResponse,
  type DataMoveStatus,
  DOOR_PASSWORD,
  DOOR_RECOVERY,
  ROTATE_KEYS_ERROR,
  ROTATION_LIMIT,
  syncPathSchema,
} from '@stxapps/shared';

import { accountsDb, accountsDbs } from '../db/db-routes';
import { accountKeysRepo } from '../db/repositories/account-keys';
import { type DataMoveEntity, dataMovesRepo } from '../db/repositories/data-moves';
import { usersRepo } from '../db/repositories/users';
import { callUserData, type MoveOver, PUT_GRANT_MS } from '../do/user-data';
import type { ProofCredential } from '../lib/auth-proof';
import { type DataId, dataIdOf } from '../lib/data-id';
import type { Bindings, SessionContext } from '../lib/env';
import { HttpError } from '../lib/errors';
import { signBlobUrls } from '../r2/blob-token';
import { hmacSecret } from '../r2/hmac-key';
import { readUploadReceipt } from '../r2/upload-receipt';
import { userFilesRepo } from '../r2/user-files';
import { authorizeDoorRotation } from './credential';
import { expireOlderEpochs } from './session';
import { clearEpoch } from './sync';
import { noteTransfer } from './transfer-budget';

// Key rotation: an account gets a new DEK, and its library is copied from under the old
// data key to under the new one (docs/cryptography.md, _rotating the DEK_). Five steps,
// and each commit point sits in ONE store, so none needs a transaction across two:
//
//   1. prepare the new epoch's DO as `staging`        rotateKeys
//   2. switch the keys, the doors and the epoch in D1  rotateKeys — no way back from here
//   3. copy every file, on the account's own devices   prepareMove … commitMove
//   4. open the new epoch, in its DO                   openMove
//   5. delete the old epoch                            cleanMoves, the daily cron
//
// ⚠ THE KEYS ARE SWITCHED BEFORE THE COPY, not after. Whoever holds the old DEK can delete
// the account, and that ends at step 2 however long the copy takes. It also means the
// source can't change under the copy: the old epoch is sealed, so there is no catching up.
//
// ⚠ AND THE NEW EPOCH IS `staging` BEFORE D1 POINTS AT IT, never after. A device that met
// a new epoch as an empty, open library would erase its own copy of everything
// (do/repositories/epoch-state.ts).
//
// Nothing here can read a file. The server hands out URLs and keeps the list of what is
// left; both keys stay on the devices.

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const ROTATION_WINDOW_MS = ROTATION_LIMIT.days * DAY_MS;

// How long a cleaned rotation's row is kept: past the limit's window, and a whole past
// month for the totals.
export const DATA_MOVE_KEPT_DAYS = 40;

// How long after opening the old copy stays. Every URL for it is dead by then: a read
// is good for an hour, a write for minutes (services/sync.ts).
const CLEAN_AFTER_MS = HOUR_MS;
const GET_TTL_SECONDS = 60 * 60;

// Pages of the old epoch one `prepare` lists, 1,000 files each. A page is a second or
// two, so this keeps the call well inside the client's deadline.
const PREPARE_PAGES = 5;

// How many unfinished rotations one cron run looks at, the finished ones first
// (data-moves.ts listUncleaned). Past it the rest wait a day, which the daily totals
// would show.
const CLEAN_BATCH = 500;

// Step 1 and 2 (POST /v1/auth/rotate-keys). The route has read the proof and checked that
// the NEW keys signed it; this checks the current ones, as every door change does.
export async function rotateKeys(
  env: Bindings,
  session: SessionContext,
  input: {
    username: string;
    credential: ProofCredential;
    moveId: string;
    fromEpoch: number;
    newKeys: { ed25519: string; mlDsa87: Uint8Array };
    passwordDoor: { wrappedDek: Uint8Array; iv: Uint8Array };
    recoveryDoor: { wrappedDek: Uint8Array; iv: Uint8Array };
    previousDataKey: { wrappedKey: Uint8Array; iv: Uint8Array };
  },
  now: number = Date.now(),
): Promise<{ dataEpoch: number }> {
  const { userId } = session;
  const { shard, user } = await authorizeDoorRotation(env, session, input);
  const moves = dataMovesRepo(shard);

  const stale = () =>
    new HttpError(409, ROTATE_KEYS_ERROR.stale, 'The account changed its keys since');
  if (user.dataEpoch !== input.fromEpoch) throw stale();
  const blocked = await rotationBlock(shard, userId, now);
  if (blocked?.reason === 'unfinished') {
    throw new HttpError(409, ROTATE_KEYS_ERROR.unfinished, 'The last rotation is not finished');
  }
  if (blocked) {
    console.warn(`rotateKeys: refused ${userId} at the rotation limit`);
    throw new HttpError(429, ROTATE_KEYS_ERROR.limit, 'Too many key rotations', {
      'retry-after': String(Math.ceil(((blocked.until ?? now) - now) / 1000)),
    });
  }

  const from = dataIdOf(userId, input.fromEpoch);
  const to = dataIdOf(userId, input.fromEpoch + 1);
  const counts = await callUserData(env, from, (stub) => stub.transferCounts());
  if (!(await callUserData(env, to, (stub) => stub.beginStaging(counts)))) throw stale();

  const keys = accountKeysRepo(shard);
  try {
    await shard.batch([
      moves.insertGuardStmt({
        moveId: input.moveId,
        userId,
        fromEpoch: input.fromEpoch,
        ed25519PublicKey: user.ed25519PublicKey,
        previousDataKey: input.previousDataKey,
        limit: { count: ROTATION_LIMIT.count, since: now - ROTATION_WINDOW_MS },
        now,
      }),
      // Every door, whatever its type: one left behind would still open the old DEK.
      keys.deleteAllByUserIdStmt(userId),
      keys.insertStmt({ userId, doorType: DOOR_PASSWORD, ...input.passwordDoor }),
      keys.insertStmt({ userId, doorType: DOOR_RECOVERY, ...input.recoveryDoor }),
      usersRepo(shard).rotateStmt({
        id: userId,
        ed25519PublicKey: input.newKeys.ed25519,
        mlDsa87PublicKey: input.newKeys.mlDsa87,
        dataEpoch: to.epoch,
        now,
      }),
    ]);
  } catch (err) {
    // The guard, or D1 itself. Which one is only worth telling apart for the answer: a
    // failed batch changed nothing.
    const current = await usersRepo(shard).findById(userId);
    if (current && current.dataEpoch === input.fromEpoch) throw err;
    throw stale();
  }
  // The keys are switched, so from here a failure must not fail the request: `prepare`
  // and the cron both do this again.
  try {
    if ((await moves.createdSince(userId, now - ROTATION_WINDOW_MS)).length >= ROTATION_LIMIT.count)
      console.warn(`rotateKeys: ${userId} reached the rotation limit`);
    await leaveEpoch(env, to);
  } catch (err) {
    console.error('rotateKeys: could not finish leaving the old epoch', err);
  }
  return { dataEpoch: to.epoch };
}

// Why this account can't rotate now, or undefined. `until` only for the limit: the last
// rotation is cleaned by a cron run, and which one depends on when it opened.
async function rotationBlock(
  shard: D1Database,
  userId: string,
  now: number = Date.now(),
): Promise<{ reason: 'unfinished' } | { reason: 'limit'; until: number } | undefined> {
  const moves = dataMovesRepo(shard);
  const [unfinished, recent] = await Promise.all([
    moves.findUnfinished(userId),
    moves.createdSince(userId, now - ROTATION_WINDOW_MS),
  ]);
  // The limit first: it outlasts the other, so it is the answer worth giving.
  if (recent.length >= ROTATION_LIMIT.count) {
    const until = recent[recent.length - ROTATION_LIMIT.count] + ROTATION_WINDOW_MS;
    return { reason: 'limit', until };
  }
  return unfinished ? { reason: 'unfinished' } : undefined;
}

// Seal the epoch before `to`, and end every session that still points at it. EXPIRED, not
// revoked: a revoked device erases edits it hasn't synced. Safe to repeat.
async function leaveEpoch(env: Bindings, to: DataId): Promise<void> {
  await callUserData(env, dataIdOf(to.userId, to.epoch - 1), async (stub) => stub.seal());
  await expireOlderEpochs(env, to);
}

// The old epoch of a session's move. A session at epoch 0 has never rotated, so it has
// nothing to copy.
function sourceOf({ dataId }: SessionContext): DataId {
  if (dataId.epoch === 0) throw over();
  return dataIdOf(dataId.userId, dataId.epoch - 1);
}

function over(): HttpError {
  return new HttpError(409, DATA_MOVE_ERROR.over, 'There is nothing to copy');
}

// A DO answer, or the 409 when the epoch is already open.
function moving<T extends object>(answer: T): Exclude<T, MoveOver> {
  if ('over' in answer) throw over();
  return answer as Exclude<T, MoveOver>;
}

// POST /v1/data-move/prepare. R2 is the source of the list, not the op log, because R2 is
// what is really there.
export async function prepareMove(
  env: Bindings,
  session: SessionContext,
): Promise<DataMovePrepareResponse> {
  const { dataId } = session;
  const from = sourceOf(session);
  await leaveEpoch(env, dataId);

  for (let page = 0; page < PREPARE_PAGES; page++) {
    const state = await callUserData(env, dataId, (stub) => stub.epochState());
    if (state?.state === 'open') throw over();
    if (state?.listed) return { complete: true };
    const { files, after, complete } = await userFilesRepo(env).listSizes(from, state?.listAfter);
    // Only what a client could have written: the paths go into URLs and into the next
    // epoch, and a stray key is not worth stopping a rotation for.
    const valid = files.filter((f) => syncPathSchema.safeParse(f.path).success);
    if (valid.length < files.length) {
      console.error(
        `prepareMove: skipped ${files.length - valid.length} malformed keys of ${dataId.userId}`,
      );
    }
    moving(
      await callUserData(env, dataId, (stub) =>
        stub.recordListing(valid, after ?? state?.listAfter ?? '', complete),
      ),
    );
    if (complete) return { complete: true };
  }
  return { complete: false };
}

// GET /v1/data-move/status.
export async function moveStatus(env: Bindings, session: SessionContext): Promise<DataMoveStatus> {
  const { dataId } = session;
  const status = await callUserData(env, dataId, (stub) => stub.moveStatus(session.id));
  if (status.state === 'open') {
    return {
      state: 'open',
      dataEpoch: dataId.epoch,
      blocked: await rotationBlock(accountsDb(env, session.accountDbId), dataId.userId),
    };
  }
  const { listed, totals, progress } = status;
  return {
    state: 'moving',
    dataEpoch: dataId.epoch,
    listed,
    total: totals.total,
    totalBytes: totals.totalBytes,
    left: totals.todo,
    leftBytes: totals.todoBytes,
    unreadable: totals.unreadable,
    progress,
    previousDataKey: await previousDataKeyOf(env, session),
  };
}

// The old data key, sealed, while the account is still moving into this epoch.
export async function previousDataKeyOf(
  env: Bindings,
  { dataId, accountDbId }: Pick<SessionContext, 'dataId' | 'accountDbId'>,
): Promise<{ wrappedKey: string; iv: string } | undefined> {
  if (dataId.epoch === 0) return undefined;
  const move = await dataMovesRepo(accountsDb(env, accountDbId)).findUnfinished(dataId.userId);
  if (!move?.previousDataKey || move.openedAt !== null || move.toEpoch !== dataId.epoch) {
    return undefined;
  }
  const { wrappedKey, iv } = move.previousDataKey;
  return { wrappedKey: bytesToHex(wrappedKey), iv: bytesToHex(iv) };
}

// POST /v1/data-move/next.
export async function nextMovePaths(
  env: Bindings,
  { dataId }: SessionContext,
  { after, unreadable }: { after?: string; unreadable?: boolean },
): Promise<DataMoveNextResponse> {
  const answer = await callUserData(env, dataId, (stub) =>
    unreadable
      ? stub.unreadableMovePaths(after ?? '', DATA_MOVE_PAGE)
      : stub.nextMovePaths(after ?? null, DATA_MOVE_PAGE, Math.random()),
  );
  return { files: moving(answer).files };
}

// POST /v1/data-move/sign: a read of the old epoch and a create-only write of the new one,
// both through the blob route, which is what can hold a write to an exact size
// (r2/blob-token.ts). No quota check: an account at its ceiling must be able to rotate, and
// the manifest bounds the move to a second copy of what was already accepted.
export async function signMove(
  env: Bindings,
  session: SessionContext,
  { paths, retry }: { paths: string[]; retry?: boolean },
  requestUrl: string,
): Promise<DataMoveSignResponse> {
  const { id, userId, dataId } = session;
  const from = sourceOf(session);
  const { sign, settled, moves } = moving(
    await callUserData(env, dataId, (stub) => stub.signMove(id, paths, retry === true)),
  );
  if (sign.length === 0) return { files: [], settled };
  await noteTransfer(env, userId, 'moves', moves);

  const secret = hmacSecret(env);
  const names = sign.map((f) => f.path);
  const [gets, puts] = await Promise.all([
    signBlobUrls(secret, from, names, 'GET', GET_TTL_SECONDS, requestUrl),
    signBlobUrls(secret, dataId, names, 'PUT', PUT_GRANT_MS / 1000, requestUrl, {
      // The log is empty and nothing can be deleted while the epoch is staging, so the
      // receipt has no gap for a fence to check (do/user-data.ts, THE FENCE).
      fence: { generation: 0, position: 0 },
      sizeOf: new Map(sign.map((f) => [f.path, f.size])),
    }),
  ]);
  return {
    files: sign.map(({ path, size }, i) => ({ path, size, get: gets[i], put: puts[i] })),
    settled,
  };
}

// POST /v1/data-move/settle. A client's word is enough for `unreadable`, which only a key
// can judge and a person confirms. It isn't for `gone` or a new size: those come from R2.
export async function settleMove(
  env: Bindings,
  session: SessionContext,
  files: DataMoveSettleFile[],
): Promise<DataMoveSettleResponse> {
  const recheck = files.filter((f) => f.outcome === 'recheck').map((f) => f.path);
  const objects = await userFilesRepo(env).statMany(sourceOf(session), recheck);
  const entries = files.map(({ path, outcome }) => {
    if (outcome === 'unreadable') return { path, state: 'unreadable' as const };
    const object = objects.get(path);
    return object
      ? { path, state: 'todo' as const, size: object.size }
      : // Size 0, so the storage shown during the move doesn't count it.
        { path, state: 'gone' as const, size: 0 };
  });
  const answer = await callUserData(env, session.dataId, (stub) => stub.settleMovePaths(entries));
  return { states: moving(answer).states };
}

// POST /v1/data-move/commit.
export async function commitMove(
  env: Bindings,
  { id, dataId }: SessionContext,
  files: DataMoveCommitFile[],
): Promise<DataMoveCommitResponse> {
  const secret = hmacSecret(env);
  const sizes = new Map<string, number>();
  await Promise.all(
    files.map(async ({ path, receipt }) => {
      const read = receipt ? await readUploadReceipt(secret, receipt, { dataId, path }) : null;
      if (read) sizes.set(path, read.size);
    }),
  );
  const unreceipted = files.map((f) => f.path).filter((path) => !sizes.has(path));
  const objects = await userFilesRepo(env).statMany(dataId, unreceipted);
  for (const [path, { size }] of objects) sizes.set(path, size);

  const landed = [...sizes].map(([path, size]) => ({ path, size }));
  const answer = await callUserData(env, dataId, (stub) => stub.commitMove(id, landed));
  return {
    done: moving(answer).done,
    failed: files.map((f) => f.path).filter((path) => !sizes.has(path)),
  };
}

// POST /v1/data-move/open. The DO's own transaction is what opens it; the D1 write after
// it only says when the old copy may be deleted, and the cron makes up for a lost one.
export async function openMove(
  env: Bindings,
  session: SessionContext,
  acceptUnreadable: number,
): Promise<DataMoveOpenResponse> {
  const { id, dataId, accountDbId } = session;
  const answer = await callUserData(env, dataId, (stub) => stub.moveOpen(id, acceptUnreadable));
  switch (answer.result) {
    case 'unfinished':
      return { result: 'unfinished' };
    case 'unreadable':
      return { result: 'unreadable', count: answer.count };
    case 'wait':
      return { result: 'wait', retryAfterSeconds: Math.ceil(answer.retryAfterMs / 1000) };
    case 'open':
      if (dataId.epoch > 0) {
        await dataMovesRepo(accountsDb(env, accountDbId)).markOpened({
          userId: dataId.userId,
          toEpoch: dataId.epoch,
          openedAt: answer.openedAt,
          paths: answer.moved,
          unreadable: answer.unreadable,
        });
      }
      return { result: 'open' };
  }
}

// Step 5, from the daily cron (worker.ts). One failure must not stop the rest: the row
// stays uncleaned and the next run takes it up again, and rotation-report counts it.
export async function cleanMoves(
  env: Bindings,
  now: number = Date.now(),
): Promise<{ cleaned: number; purged: number }> {
  let cleaned = 0;
  let purged = 0;
  for (const shard of accountsDbs(env)) {
    const moves = dataMovesRepo(shard);
    for (const move of await moves.listUncleaned(CLEAN_BATCH)) {
      try {
        if (await cleanMove(env, shard, move, now)) cleaned++;
      } catch (err) {
        console.error(`cleanMoves: could not clean a rotation of ${move.userId}`, err);
      }
    }
    purged += await moves.purgeCleaned(now - DATA_MOVE_KEPT_DAYS * DAY_MS);
  }
  return { cleaned, purged };
}

async function cleanMove(
  env: Bindings,
  shard: D1Database,
  move: DataMoveEntity,
  now: number,
): Promise<boolean> {
  const to = dataIdOf(move.userId, move.toEpoch);
  let openedAt = move.openedAt;
  if (openedAt === null) {
    // Opened, but the note of it was lost. The DO is what knows.
    const state = await callUserData(env, to, (stub) => stub.epochState());
    if (state?.state === 'open') {
      openedAt = state.openedAt ?? now;
      await dataMovesRepo(shard).markOpened({
        userId: move.userId,
        toEpoch: move.toEpoch,
        openedAt,
        paths: state.moved ?? 0,
        unreadable: state.unreadable ?? 0,
      });
    }
  }
  if (openedAt === null) {
    await leaveEpoch(env, to);
    return false;
  }
  if (now - openedAt < CLEAN_AFTER_MS) return false;
  await clearEpoch(env, dataIdOf(move.userId, move.fromEpoch));
  await dataMovesRepo(shard).markCleaned(move.moveId, now);
  return true;
}

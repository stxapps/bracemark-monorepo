import { API_V1, defineEndpoint } from '../api/endpoint';
import { wrappedKeySchema } from '../auth/endpoints';
import {
  MAX_COMMIT_OPS,
  MAX_RECEIPT_LENGTH,
  MAX_SIGN_PATHS,
  signedUrlSchema,
  syncPathSchema,
} from '../sync/endpoints';
import { z } from '../zod';

// /v1/data-move/* — copying a library from the old keys to the new ones, after the
// account's keys were rotated (rotateKeysEndpoint, auth/endpoints.ts). The rotation
// itself is already done and can't be undone; what is left is that every file on the
// server is still sealed under the old data key. The account's own devices re-seal
// them, since nobody else holds either key. docs/cryptography.md, _rotating the DEK_.
//
// Until the last file is copied every ordinary sync route answers 503 `data_moving`
// (SYNC_ERROR, sync/endpoints.ts). Then one call opens the new copy.
//
// THE SERVER HOLDS THE ONLY RECORD OF PROGRESS, one state per file. So any device that
// signs in with the new password can go on from wherever the last one stopped, several
// can work at once, and every call here can be repeated.
//
// The order a device calls them in: `prepare` until it says complete, then `next` →
// `sign` → copy → `commit` (and `settle` for what couldn't be copied) until `next` has
// nothing, then `open`.

export const DATA_MOVE_ERROR = {
  // 409: there is nothing to copy. The new copy is already open, by another device or
  // by a call whose answer was lost. Not a failure: the device goes on to a sync.
  over: 'data_move_over',
} as const;

const empty = z.object({});

// POST /v1/data-move/prepare {} → { complete }
// Lists the old copy into the server's record, some pages at a time. Call it again
// until `complete`; it goes on from where the last call, by any device, stopped.
export const dataMovePrepareResponseSchema = z.object({ complete: z.boolean() });
export type DataMovePrepareResponse = z.infer<typeof dataMovePrepareResponseSchema>;
export const dataMovePrepareEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/data-move/prepare`,
  request: empty,
  response: dataMovePrepareResponseSchema,
});

// GET /v1/data-move/status → how far the move is. Changes nothing.
//
// `open` is an account that isn't moving, one that never rotated included. It says
// whether the keys could be changed now, so a person hears no BEFORE they have written
// down a new password: `unfinished` until the last change's old copy is deleted, about a
// day; `limit` until `until` (ROTATION_LIMIT, auth/endpoints.ts). The rotation itself
// checks again. `dataEpoch` names the keys in use: 0 for the first, higher after each change.
//
// While moving: `listed` false means the numbers are still incomplete and shouldn't be shown.
// `total` counts every file; `left` and `leftBytes` what is still to copy; `unreadable`
// what a device couldn't open; `newer` what it couldn't because a later version of the app
// wrote it. `progress` is when any device last finished a file and
// whether it was this session, null when none has yet: a device that is offline and one
// that is gone look the same from here, so the time is all there is to show.
// `previousDataKey` is the old data key, sealed under the new DEK.
export const dataMoveStatusResponseSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('open'),
    dataEpoch: z.number().int().nonnegative(),
    blocked: z
      .object({ reason: z.enum(['unfinished', 'limit']), until: z.number().optional() })
      .optional(),
  }),
  z.object({
    state: z.literal('moving'),
    dataEpoch: z.number().int().positive(),
    listed: z.boolean(),
    total: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    left: z.number().int().nonnegative(),
    leftBytes: z.number().int().nonnegative(),
    unreadable: z.number().int().nonnegative(),
    newer: z.number().int().nonnegative(),
    progress: z.object({ at: z.number(), mine: z.boolean() }).nullable(),
    previousDataKey: wrappedKeySchema.optional(),
  }),
]);
export type DataMoveStatus = z.infer<typeof dataMoveStatusResponseSchema>;
export type DataMoveMoving = Extract<DataMoveStatus, { state: 'moving' }>;
export const dataMoveStatusEndpoint = defineEndpoint({
  method: 'GET',
  path: `${API_V1}/data-move/status`,
  request: empty,
  response: dataMoveStatusResponseSchema,
});

// POST /v1/data-move/next { after?, unreadable? } → { files }
// A page of files still to copy. Without `after` it starts somewhere random, so two
// devices mostly work on different files; with it, it continues and wraps round to the
// start. Nothing is reserved for a device. `unreadable` pages through those and the `newer`
// ones instead, from the start and without wrapping, for "Try again".
export const DATA_MOVE_PAGE = 500;
export const dataMoveNextRequestSchema = z.object({
  after: syncPathSchema.optional(),
  unreadable: z.boolean().optional(),
});
export const dataMoveNextResponseSchema = z.object({
  // With the size of each, so a client can sign only what it can upload while the URLs
  // are good.
  files: z.array(z.object({ path: z.string(), size: z.number().int().nonnegative() })),
});
export type DataMoveNextResponse = z.infer<typeof dataMoveNextResponseSchema>;
export const dataMoveNextEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/data-move/next`,
  request: dataMoveNextRequestSchema,
  response: dataMoveNextResponseSchema,
});

// `done` is final. `gone` is a file the old copy no longer has. `unreadable` is one a
// device couldn't open twice, and `newer` one in a format it doesn't know; either stays
// behind unless a later try succeeds.
export const dataMovePathStateSchema = z.enum(['todo', 'done', 'gone', 'unreadable', 'newer']);
export type DataMovePathState = z.infer<typeof dataMovePathStateSchema>;
const pathStateSchema = z.object({ path: z.string(), state: dataMovePathStateSchema });

// POST /v1/data-move/sign { paths, retry? } → { files, settled }
// For each file still to copy: a URL to read it from the old copy, one to write it to
// the new, and the exact size the write must have. (The re-sealed file is the same
// length: the plaintext and the frame are.) The write is create-only; if the file is
// already there the answer is the same as if this write had landed. A file that needs
// no copy is in `settled`. `retry` also gives out URLs for `unreadable` and `newer` files.
export const dataMoveSignRequestSchema = z.object({
  paths: z.array(syncPathSchema).min(1).max(MAX_SIGN_PATHS),
  retry: z.boolean().optional(),
});
export const dataMoveFileSchema = z.object({
  path: z.string(),
  size: z.number().int().nonnegative(),
  get: signedUrlSchema,
  put: signedUrlSchema,
});
export type DataMoveFile = z.infer<typeof dataMoveFileSchema>;
export const dataMoveSignResponseSchema = z.object({
  files: z.array(dataMoveFileSchema),
  settled: z.array(pathStateSchema),
});
export type DataMoveSignResponse = z.infer<typeof dataMoveSignResponseSchema>;
export const dataMoveSignEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/data-move/sign`,
  request: dataMoveSignRequestSchema,
  response: dataMoveSignResponseSchema,
});

// POST /v1/data-move/settle { files: [{ path, outcome }] } → { states }
// Files that weren't copied. `recheck`: the read answered 404, or the size wasn't the
// one signed for, so the server looks at the old copy itself and records what it finds.
// `unreadable`: the file didn't open under the old key, twice. `newer`: its first byte names
// a format this version of the app doesn't know.
export const dataMoveSettleRequestSchema = z.object({
  files: z
    .array(z.object({ path: syncPathSchema, outcome: z.enum(['recheck', 'unreadable', 'newer']) }))
    .min(1)
    .max(MAX_COMMIT_OPS),
});
export type DataMoveSettleFile = z.infer<typeof dataMoveSettleRequestSchema>['files'][number];
export const dataMoveSettleResponseSchema = z.object({ states: z.array(pathStateSchema) });
export type DataMoveSettleResponse = z.infer<typeof dataMoveSettleResponseSchema>;
export const dataMoveSettleEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/data-move/settle`,
  request: dataMoveSettleRequestSchema,
  response: dataMoveSettleResponseSchema,
});

// POST /v1/data-move/commit { files: [{ path, receipt? }] } → { done, failed }
// Files that landed. The receipt is what the write answered (sync/endpoints.ts,
// commitOpSchema); without one the server looks. `failed` has nothing in the new copy.
export const dataMoveCommitRequestSchema = z.object({
  files: z
    .array(
      z.object({ path: syncPathSchema, receipt: z.string().max(MAX_RECEIPT_LENGTH).optional() }),
    )
    .min(1)
    .max(MAX_COMMIT_OPS),
});
export type DataMoveCommitFile = z.infer<typeof dataMoveCommitRequestSchema>['files'][number];
export const dataMoveCommitResponseSchema = z.object({
  done: z.array(z.string()),
  failed: z.array(z.string()),
});
export type DataMoveCommitResponse = z.infer<typeof dataMoveCommitResponseSchema>;
export const dataMoveCommitEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/data-move/commit`,
  request: dataMoveCommitRequestSchema,
  response: dataMoveCommitResponseSchema,
});

// POST /v1/data-move/open { acceptUnreadable } → what happened
// `open`: the new copy is the library, now or already. `unfinished`: files are left.
// `unreadable`: `count` files can't be copied, `newer` of them because a later version of the
// app wrote them, and the number accepted wasn't `count`; opening without them loses them on
// every device, so a person has to say yes. `wait`: another
// device's uploads may still be landing.
export const dataMoveOpenRequestSchema = z.object({
  acceptUnreadable: z.number().int().nonnegative(),
});
export const dataMoveOpenResponseSchema = z.discriminatedUnion('result', [
  z.object({ result: z.literal('open') }),
  z.object({ result: z.literal('unfinished') }),
  z.object({
    result: z.literal('unreadable'),
    count: z.number().int().positive(),
    newer: z.number().int().nonnegative(),
  }),
  z.object({ result: z.literal('wait'), retryAfterSeconds: z.number().int().positive() }),
]);
export type DataMoveOpenResponse = z.infer<typeof dataMoveOpenResponseSchema>;
export const dataMoveOpenEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/data-move/open`,
  request: dataMoveOpenRequestSchema,
  response: dataMoveOpenResponseSchema,
});

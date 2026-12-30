// The data id: which storage holds an account's data. An account has a DATA
// EPOCH, 0 until its first key rotation and a later one after each, and one epoch
// only ever holds blobs under one key (docs/cryptography.md, _rotating the DEK_).
// The epoch picks the R2 prefix and the Durable Object:
//
//   epoch   R2 prefix            DO name
//   0       users/{uid}/         {uid}
//   n > 0   users/{uid}~{n}/     {uid}~{n}
//
// So an account that has never rotated keeps the names it always had. The new
// prefix sits BESIDE the old one, never inside it: `files/list` discovers whatever
// is under `users/{uid}/` (r2/user-files.ts listPage) and would hand blobs of the
// next epoch to a device that holds the last one's key.
//
// ⚠ AN OBJECT, NOT A STRING, so the compiler keeps it apart from a user id. The
// storage layers take a DataId; the plan, the quota ceilings, the rate limits and
// the log lines take the user id. Passing `{uid}~1` where a user id is expected
// would find no purchase, and a paying account would silently be treated as free.
export type DataId = { readonly userId: string; readonly epoch: number };

// Not in a user id (a UUID, lib/ids.ts), so the string form reads back one way.
const SEPARATOR = '~';

export function dataIdOf(userId: string, epoch: number): DataId {
  return { userId, epoch };
}

// The string form: the DO's name, the R2 prefix's segment, and what a blob token
// and an upload receipt are bound to. Epoch 0 is the bare user id, so tokens and
// receipts minted before epochs existed still verify.
export function dataIdKey({ userId, epoch }: DataId): string {
  return epoch === 0 ? userId : `${userId}${SEPARATOR}${epoch}`;
}

// The inverse, or null for a string dataIdKey never makes.
export function parseDataId(key: string): DataId | null {
  const [userId, epoch, ...rest] = key.split(SEPARATOR);
  if (!userId || rest.length > 0) return null;
  if (epoch === undefined) return { userId, epoch: 0 };
  return /^[1-9]\d{0,8}$/.test(epoch) ? { userId, epoch: Number(epoch) } : null;
}

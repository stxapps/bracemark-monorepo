import { type DataId, dataIdKey } from '../lib/data-id';

// R2 object-key construction, in one place. Every account's blobs live under a
// prefix of their own in the single USER_FILES bucket, named by its data id: the
// user, and the data epoch once the account has rotated its keys (lib/data-id.ts).
// The wire only ever carries the path RELATIVE to that prefix (see syncPathSchema
// in @stxapps/shared). The server derives the prefix from the authenticated session
// and prepends it here, so a client can't name another user's object — the whole of
// the authorization check reduces to "validate the relative shape (the schema),
// then prefix (here)". See docs/local-first-sync.md "storage layout" /
// "authorization & quota".

// The key prefix namespacing one epoch's objects: `users/{uid}/`, or
// `users/{uid}~{n}/`. Trailing slash so it doubles as the `list({ prefix })`
// argument for the fallback listing.
export function userPrefix(dataId: DataId): string {
  return `users/${dataIdKey(dataId)}/`;
}

// The prefixes that together hold EVERY epoch of an account, for account deletion:
// the first epoch's, and the start every later one's shares.
export function allEpochPrefixes(userId: string): string[] {
  return [`users/${userId}/`, `users/${userId}~`];
}

// Full R2 object key for a relative path, e.g.
// (u1 at epoch 0, 'links/l_abc.enc') → 'users/u1/links/l_abc.enc'.
export function userFileKey(dataId: DataId, relativePath: string): string {
  return userPrefix(dataId) + relativePath;
}

// Inverse of userFileKey for a listing: strip the prefix back to the relative wire
// path. Returns null for a key not under the prefix (defensive — `list({ prefix })`
// shouldn't return those, so a non-match is skipped, not served).
export function stripUserPrefix(dataId: DataId, key: string): string | null {
  const prefix = userPrefix(dataId);
  return key.startsWith(prefix) ? key.slice(prefix.length) : null;
}

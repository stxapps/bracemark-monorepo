// CHANGING AN ACCOUNT'S KEYS, as the two apps share it (docs/cryptography.md, _rotating
// the DEK_): what is checked first, the request that does it, and how a lost answer is
// settled. The apps' hooks pass in what differs, which is the crypto package and the
// session (web-react and expo-react, hooks/use-rotate-keys.ts).
//
// Two halves, with a person in between. `prepareRotation` makes the new keys on this device
// and changes nothing. They save the new password and recovery code, and then
// `commitRotation` makes the change, which can't be undone. Copying the files under the new
// key comes after, and is data-move.ts's.

import {
  type ApiClient,
  ApiError,
  apiErrorCode,
  ApiTimeoutError,
  bytesToHex,
  callRotateKeys,
  callWithProof,
  dataMoveStatusEndpoint,
  generateRecoveryCode,
  type ProofSigner,
  readPasswordDoorEndpoint,
  retryAfterMsOf,
  ROTATE_KEYS_ERROR,
  signInEndpoint,
  withRetry,
} from '@stxapps/shared';

export type RotationBlock =
  // The last change is still being finished: its files, or the deletion of its old copy
  // about a day later.
  | 'unfinished'
  // ROTATION_LIMIT. `until` says when it lifts.
  | 'limit'
  // Another device changed the keys while this one was preparing to.
  | 'moved';

/** The keys can't be changed now. Nothing was. */
export class RotationBlockedError extends Error {
  constructor(
    readonly reason: RotationBlock,
    readonly until?: number,
  ) {
    super(`The keys can’t be changed now: ${reason}`);
    this.name = 'RotationBlockedError';
  }
}

/** This device couldn't sync first, so its library may not be the server's. */
export class RotationSyncError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('This device could not sync', options);
    this.name = 'RotationSyncError';
  }
}

/** The new password is the current one, which whoever may know the old keys may know too. */
export class SamePasswordError extends Error {
  constructor() {
    super('The new password is the current one');
    this.name = 'SamePasswordError';
  }
}

/**
 * The request went out and it can't be said yet whether it landed. Committing the same
 * rotation again is safe, and is the way on.
 */
export class RotationUnconfirmedError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('The change was sent but no answer came back', options);
    this.name = 'RotationUnconfirmedError';
  }
}

/** The keys DID change, and only the sign-in after it failed. The new password works. */
export class RotatedSignInFailedError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('The keys changed, but signing in with them failed', options);
    this.name = 'RotatedSignInFailedError';
  }
}

interface SealedDoor {
  wrappedDek: Uint8Array;
  iv: Uint8Array;
}

/** What a crypto package's `rotateAccount` answers. `Key` is its data key's type. */
export interface RotationKeys<Key> {
  current: ProofSigner & { encryptionKey: Key };
  next: ProofSigner & { encryptionKey: Key };
  passwordDoor: SealedDoor;
  recoveryDoor: SealedDoor;
  previousDataKey: { wrappedKey: Uint8Array; iv: Uint8Array };
}

export interface PrepareRotationDeps<Key> {
  api: ApiClient;
  username: string;
  newId: () => string;
  /** One background cycle. Changes refused for storage are not a failure. */
  sync: () => Promise<{ blockedCount: number }>;
  /** Whether a password opens the account as it is. Undefined when that is known already. */
  isCurrentPassword?: () => Promise<boolean>;
  /** Opens the account with the proof the person gave, and makes the new keys. */
  makeKeys: (recoveryCode: string) => Promise<RotationKeys<Key>>;
}

export interface PreparedRotation<Key> {
  username: string;
  /** Shown to the person once, and kept nowhere else. */
  recoveryCode: string;
  /** Changes this device can't sync because the account is full. They stay queued. */
  blockedCount: number;
  keys: RotationKeys<Key>;
  fields: Parameters<typeof callRotateKeys>[3];
}

export async function prepareRotation<Key>(
  deps: PrepareRotationDeps<Key>,
): Promise<PreparedRotation<Key>> {
  const { username } = deps;
  const api = withRetry(deps.api);

  // Asked first, so a person hears no before they write a new password down. The api
  // checks both again.
  const status = await api.call(dataMoveStatusEndpoint, {});
  if (status.state === 'moving') throw new RotationBlockedError('unfinished');
  if (status.blocked) throw new RotationBlockedError(status.blocked.reason, status.blocked.until);

  // Both before the sync: a wrong password should answer in a second.
  if (await deps.isCurrentPassword?.()) throw new SamePasswordError();
  const recoveryCode = generateRecoveryCode();
  const keys = await deps.makeKeys(recoveryCode);

  // The copy is made from the server's files, so an edit this device hasn't sent would
  // wait until the end of it.
  let blockedCount: number;
  try {
    ({ blockedCount } = await deps.sync());
  } catch (cause) {
    throw new RotationSyncError({ cause });
  }

  return {
    username,
    recoveryCode,
    blockedCount,
    keys,
    fields: {
      action: 'rotate-keys',
      username,
      moveId: deps.newId(),
      fromEpoch: status.dataEpoch,
      passwordDoor: doorHex(keys.passwordDoor),
      recoveryDoor: doorHex(keys.recoveryDoor),
      previousDataKey: {
        wrappedKey: bytesToHex(keys.previousDataKey.wrappedKey),
        iv: bytesToHex(keys.previousDataKey.iv),
      },
    },
  };
}

/**
 * Change the keys, then sign in with the new ones. Answers with the new session's token.
 *
 * ⚠ Every failure of the request is settled by reading the password door back, not only a
 * lost answer: once the change has landed this session is over, so a retry inside the
 * call reports `session_expired`, or a conflict, for a change that worked.
 *
 * ⚠ AND ONE UNANSWERED REQUEST OUTLASTS THE NEXT ONE'S REFUSAL. A person presses again while
 * the first is still running, and the second is turned away for its own reasons. That says
 * nothing about the first, so "nothing changed" waits until it can't land any more.
 */
export async function commitRotation<Key>(
  api: ApiClient,
  rotation: PreparedRotation<Key>,
): Promise<{ token: string }> {
  const { username, keys, fields } = rotation;
  try {
    await callRotateKeys(api, keys.current, keys.next, fields);
  } catch (err) {
    if (mayStillLand(err)) unansweredAt.set(rotation, Date.now());
    const landed = await isOurDoor(api, username, fields.passwordDoor);
    const since = unansweredAt.get(rotation);
    const running = since !== undefined && Date.now() - since < UNANSWERED_MS;
    if (landed === null || (!landed && running)) {
      throw new RotationUnconfirmedError({ cause: err });
    }
    if (!landed) throw refusalOf(err);
  }

  try {
    return await callWithProof(withRetry(api), signInEndpoint, keys.next, {
      action: 'sign-in',
      username,
    });
  } catch (cause) {
    throw new RotatedSignInFailedError({ cause });
  }
}

// Whether the account's password door is the one we sent. `null` when nobody answers.
// Bytes, not a try at opening it: the wrap has a fresh random IV every time, so equal
// bytes can only be ours.
async function isOurDoor(
  api: ApiClient,
  username: string,
  door: { wrappedDek: string; iv: string },
): Promise<boolean | null> {
  try {
    const stored = await withRetry(api).call(readPasswordDoorEndpoint, { username });
    return stored.wrappedDek === door.wrappedDek && stored.iv === door.iv;
  } catch {
    return null;
  }
}

// When a rotation's request last went without an answer, and how long that counts. The api
// refuses a proof signed more than five minutes ago (its lib/auth-proof.ts), and a request it
// has begun is over in much less than the other five.
const unansweredAt = new WeakMap<object, number>();
const UNANSWERED_MS = 10 * 60_000;

// No answer, or a server's failure: the request may still be running, and the door read
// just now says only that it hadn't finished. "Nothing changed" could be false a second
// later, so it isn't said.
function mayStillLand(err: unknown): boolean {
  if (err instanceof ApiError) return err.status >= 500;
  return err instanceof ApiTimeoutError || err instanceof TypeError;
}

function refusalOf(err: unknown): unknown {
  switch (apiErrorCode(err)) {
    case ROTATE_KEYS_ERROR.unfinished:
      return new RotationBlockedError('unfinished');
    case ROTATE_KEYS_ERROR.stale:
      return new RotationBlockedError('moved');
    case ROTATE_KEYS_ERROR.limit: {
      const wait = retryAfterMsOf(err);
      return new RotationBlockedError('limit', wait === undefined ? undefined : Date.now() + wait);
    }
    default:
      return err;
  }
}

function doorHex({ wrappedDek, iv }: SealedDoor): { wrappedDek: string; iv: string } {
  return { wrappedDek: bytesToHex(wrappedDek), iv: bytesToHex(iv) };
}

import {
  type ApiClient,
  ApiError,
  ApiTimeoutError,
  readPasswordDoorEndpoint,
  signInEndpoint,
  type SignInPayload,
  type SignInResponse,
} from '@stxapps/shared';

// A create-account whose answer says nothing about whether the account was kept, and
// how both platforms' useCreateAccount settle it (docs/api-contracts.md, _a timeout
// does not mean nothing happened_). The server claims the username and writes the
// account BEFORE it issues the session, so a request can fail after the account is
// already there: the session insert dropped by D1 after its retries
// (docs/server-storage.md, _a write D1 dropped_), or an answer lost on the way back.
// "Please try again" is then wrong — the retry answers `username_taken` for a name
// that is the user's own, and most people pick another one, leaving the first
// account empty and unknown to them. So before giving up the hook asks the password
// door, the way a password change does.
//
// Agnostic on purpose: everything here is the shared contract plus a `sign` closure,
// which both platforms' crypto packages hand back in the same shape.

// An outcome the hook must settle rather than report: a 5xx (the server answered, but
// a 5xx can come after the account rows were written), our deadline, or fetch's
// TypeError for a dropped connection. A 4xx is the server refusing on its merits
// before anything was kept (409 taken, 429 limited, 400/401 a bad proof).
export function createAccountMayHaveLanded(err: unknown): boolean {
  if (err instanceof ApiError) return err.status >= 500;
  return err instanceof ApiTimeoutError || err instanceof TypeError;
}

export type SettledCreateAccount =
  /** The account is ours and a sign-in got it a session: carry on as a success. */
  | { outcome: 'signed-in'; session: SignInResponse }
  /**
   * No password door under the name YET. Usually nothing was kept and "try again" is
   * true; but when our deadline passed while the server was still working (the claim
   * made, the account rows not yet written), the door lands after this read and a
   * retry answers "taken" for the user's own name (docs/api-contracts.md).
   */
  | { outcome: 'not-created' }
  /** Another account's door is under the name: it was taken first. */
  | { outcome: 'taken' }
  /** The door could not be read either, so it is still unknown. */
  | { outcome: 'unknown' }
  /** The account is ours, but the sign-in failed too. */
  | { outcome: 'created-sign-in-failed' };

export type SettleCreateAccountInput = {
  /** Canonical, as signed into the create-account payload. */
  username: string;
  /** The password door exactly as sent, in the payload's hex. */
  passwordDoor: { wrappedDek: string; iv: string };
  publicKey: string;
  sign: (payload: string) => Promise<string>;
};

export async function settleCreateAccount(
  api: ApiClient,
  { username, passwordDoor, publicKey, sign }: SettleCreateAccountInput,
): Promise<SettledCreateAccount> {
  let door;
  try {
    door = await api.call(readPasswordDoorEndpoint, { username });
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return { outcome: 'not-created' };
    return { outcome: 'unknown' };
  }

  // The door this request sent wraps a DEK drawn fresh for it, under a fresh nonce, so
  // a byte-equal door can only be the one it wrote. No Argon2 run: the comparison is the
  // proof, and the keys to sign with are already in hand.
  const ours =
    door.wrappedDek.toLowerCase() === passwordDoor.wrappedDek.toLowerCase() &&
    door.iv.toLowerCase() === passwordDoor.iv.toLowerCase();
  if (!ours) return { outcome: 'taken' };

  // A plain sign-in with the keys that created the account. Its session comes from the
  // same issueSession the create-account call lost, retries included.
  try {
    const payload = JSON.stringify({
      action: 'sign-in',
      username,
      publicKey,
      timestamp: Date.now(),
    } satisfies SignInPayload);
    const session = await api.call(signInEndpoint, { payload, signature: await sign(payload) });
    return { outcome: 'signed-in', session };
  } catch {
    return { outcome: 'created-sign-in-failed' };
  }
}

// The account exists and is the user's, but no session could be had for it. Its own
// error, not the generic one: "try again" would answer "username taken", and a password
// the form generated may not be saved anywhere yet (CREATE_ACCOUNT_COPY.signInFailed).
export class AccountCreatedSignInFailedError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('The account was created, but signing in to it failed.', options);
    this.name = 'AccountCreatedSignInFailedError';
  }
}

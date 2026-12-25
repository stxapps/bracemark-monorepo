'use client';

import { useMutation } from '@tanstack/react-query';

import { useApiClient } from '@stxapps/react';
import {
  ApiError,
  callWithProof,
  deleteAccountEndpoint,
  hexToBytes,
  readPasswordDoorEndpoint,
} from '@stxapps/shared';
import { unlockAccount, WrongPasswordError } from '@stxapps/web-crypto';

import { useAuth } from '../contexts/auth-provider';
import { InvalidCredentialsError } from './use-sign-in';

// The delete-account submit sequence (Settings → Account → Delete account) —
// the same door-fetch → unwrap → sign shape as use-sign-in, but bound to the
// `delete-account` action and finishing with the LOCAL teardown instead of a
// session mint. The password re-entry is the point, not a formality: the server
// refuses this call without a fresh proof signed by the DEK-derived key, so a
// stolen bearer token alone can never erase an account (docs/data-lifecycle.md).
// Web-only for the same reason as use-sign-in: it reaches for web-only crypto
// and the web auth context.

// The server's 409: a subscription that would keep billing (renewing, or in
// dunning). Typed so the form can point the user at the Paddle portal (the
// Subscription section) rather than showing a generic failure.
export class SubscriptionActiveError extends Error {}

export function useDeleteAccount() {
  const api = useApiClient();
  const { username, endSession, beginSignOut } = useAuth();

  return useMutation({
    mutationFn: async ({ password }: { password: string }) => {
      // The session record stores the canonical username (use-sign-in
      // canonicalizes at the boundary), so it feeds the KDF salt and the signed
      // payload as-is.
      if (!username) throw new Error('You must be signed in to delete your account.');

      // Step 1: fetch this account's password-door blob — same pre-auth read as
      // sign-in; the client can't derive anything without it. A 404 while signed
      // in means the account is already gone (a torn-down retry, a tombstone) —
      // surface it as the credential error, the form's catch-all.
      let door;
      try {
        door = await api.call(readPasswordDoorEndpoint, { username });
      } catch (err) {
        if (err instanceof ApiError && err.status === 404) throw new InvalidCredentialsError();
        throw err;
      }

      // Step 2: re-derive the password-KEK and unwrap the DEK — the password
      // check happens HERE, on the GCM tag, exactly as at sign-in. Only the
      // typed miss maps to the credential error; an Argon2 infrastructure
      // failure surfaces as itself.
      let account;
      try {
        account = await unlockAccount(username, password, {
          wrappedDek: hexToBytes(door.wrappedDek),
          iv: hexToBytes(door.iv),
        });
      } catch (err) {
        if (err instanceof WrongPasswordError) throw new InvalidCredentialsError();
        throw err;
      }

      // Step 3: sign the action-bound proof and POST it. The bearer token rides
      // along via authFetch — the server requires BOTH (the session names the
      // account, the proof proves the key).
      const fields = {
        action: 'delete-account',
        username,
      } as const;

      // Make the ML-DSA key now, BEFORE the window below opens. The proof needs it
      // either way, and a remote wipe waits for as long as that window is open: on
      // the web this loads the signing chunk, and an import has no deadline of its own.
      await account.mlDsa87PublicKey();

      // From here until endSession has run, a `session_revoked` for ANY generation
      // of this account MAY be the answer to the POST below: a successful deletion
      // revokes every session of the account before it answers, and a sync request
      // already in flight lands in that gap with exactly that verdict
      // (docs/sessions.md, _a sign-out's own revocation_). It is ours only if the
      // POST succeeds — the server refuses it with that same `session_revoked`
      // when another device revoked this one first, and then the account is still
      // there — so the provider holds the verdict's label until `answered` below
      // (or `close`, which answers no). Keyed by the username, like the endSession
      // below, not by a generation: a resume while the password was being checked
      // mints one the request then carries.
      const deletion = beginSignOut({ username });
      try {
        try {
          await callWithProof(api, deleteAccountEndpoint, account, fields);
          deletion.answered(true);
        } catch (err) {
          if (err instanceof ApiError && err.status === 409) throw new SubscriptionActiveError();
          // 401 = the key didn't match the stored credential (or a stale proof).
          // With a correct password this is unreachable; treat it as a credential
          // miss rather than a generic failure.
          if (err instanceof ApiError && err.status === 401) throw new InvalidCredentialsError();
          throw err;
        }

        // The server tore everything down (including every session); drop the
        // local session + all local data. The default 'signed-out' reason sends
        // the user to the marketing site's landing page, not to /sign-in?next=.
        // Every generation of the deleted account goes (a resume that raced the
        // request was revoked with the rest), but only that account: another one
        // adopted meanwhile keeps its library. Named by this call's `username`,
        // captured when it began — not whatever the auth context holds by now.
        await endSession({ username });
      } finally {
        deletion.close();
      }
      return username;
    },
  });
}

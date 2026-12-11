import { useMutation, useQueryClient } from '@tanstack/react-query';

import { createAccount } from '@stxapps/expo-crypto';
import {
  AccountCreatedSignInFailedError,
  beginWelcome,
  createAccountMayHaveLanded,
  settleCreateAccount,
  useApiClient,
  usernameAvailableQueryOptions,
} from '@stxapps/react';
import {
  ApiError,
  apiErrorCode,
  bytesToHex,
  canonicalizeUsername,
  CREATE_ACCOUNT_ERROR,
  createAccountEndpoint,
  type CreateAccountInput,
  type CreateAccountPayload,
} from '@stxapps/shared';

import { useAuth } from '../contexts/auth-provider';

// The expo sibling of web-react's hooks/use-create-account.ts: the SAME submit
// sequence (username uniqueness → client KDF → sign → session), only the
// platform seams differ — expo-crypto's createAccount (native Argon2id, raw-byte
// encryptionKey) and this package's auth provider / sync store. See the web hook
// for the full rationale on each step; comments here cover the port.
//
// This is the TanStack analog of a redux-thunk: one async unit you "dispatch"
// (mutate), with isPending/error for free and onSuccess as the store update.

// Typed failures so the form can route each to the right field/message. The
// component owns the field-error state; the hook owns the orchestration and just
// signals which kind of failure occurred.
export class UsernameTakenError extends Error {}
export class UsernameCheckError extends Error {}
// The caller's network has created its accounts for the day (429
// `signup_limited`, bracemark-api services/signup-cap.ts). Not retried: it clears
// at the next UTC day, not in seconds.
export class SignupLimitedError extends Error {}

export function useCreateAccount() {
  const api = useApiClient();
  const queryClient = useQueryClient();
  const { setSession } = useAuth();

  return useMutation({
    mutationFn: async (values: CreateAccountInput) => {
      // Canonicalize ONCE at the boundary (trim→NFKC→lowercase) and use that form
      // for everything downstream — the KDF salt, the signed payload, and the
      // client-side stores (session record, syncMeta key).
      const username = canonicalizeUsername(values.username);

      // Step 1: authoritative availability re-check on the exact submitted
      // value. fetchQuery reuses the live query's cache (also canonical-keyed),
      // so a paused-on name resolves instantly; the server still re-checks at
      // creation to close the type→submit race.
      let available: boolean;
      try {
        ({ available } = await queryClient.fetchQuery(
          usernameAvailableQueryOptions(api, username),
        ));
      } catch {
        throw new UsernameCheckError();
      }
      if (!available) throw new UsernameTakenError();

      // Step 2: create the account's keys from (username, password) via the
      // client KDF (Argon2id → HKDF, run native off the JS thread). The root is
      // a fresh random DEK; the password-KEK wraps it. Yields the publicKey, the
      // raw AES-256-GCM key bytes (native has no non-extractable handle —
      // at-rest protection is secure-store's job, see expo-crypto), a `sign`
      // closure, and `passwordDoor` — plus `recoveryDoor` iff a code was set up.
      const account = await createAccount(
        username,
        values.password,
        values.recoveryCode ? { recoveryCode: values.recoveryCode } : undefined,
      );

      // Step 3: prove key ownership by signing a timestamped payload — which also
      // carries the wrapped door(s), so the signature covers exactly what the
      // server persists — then POST it to exchange for a session. The signed value
      // is the EXACT JSON string the server verifies against, so we stringify once
      // and both sign and send that string (see createAccountRequestSchema). The
      // recovery door is included only when the ceremony minted a code.
      const passwordDoor = {
        wrappedDek: bytesToHex(account.passwordDoor.wrappedDek),
        iv: bytesToHex(account.passwordDoor.iv),
      };
      const payload = JSON.stringify({
        action: 'create-account',
        username,
        publicKey: account.publicKey,
        passwordDoor,
        ...(account.recoveryDoor
          ? {
              recoveryDoor: {
                wrappedDek: bytesToHex(account.recoveryDoor.wrappedDek),
                iv: bytesToHex(account.recoveryDoor.iv),
              },
            }
          : {}),
        timestamp: Date.now(),
      } satisfies CreateAccountPayload);
      const signature = await account.sign(payload);

      // POST to exchange the proof for a session. The server re-checks username
      // uniqueness here (the directory claim) to close the step-1→step-3 race; a
      // 409 routes back to the form's error state as UsernameTakenError. This is
      // a write, so it isn't cancelled on unmount.
      let session;
      try {
        session = await api.call(createAccountEndpoint, { payload, signature });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) throw new UsernameTakenError();
        if (apiErrorCode(err) === CREATE_ACCOUNT_ERROR.signupLimited) {
          throw new SignupLimitedError();
        }
        if (!createAccountMayHaveLanded(err)) throw err;
        // The account may be there already: ask the password door rather than say
        // "try again", as on web (lib/settle-create-account.ts in @stxapps/react).
        const settled = await settleCreateAccount(api, {
          username,
          passwordDoor,
          publicKey: account.publicKey,
          sign: account.sign,
        });
        if (settled.outcome === 'taken') throw new UsernameTakenError();
        if (settled.outcome === 'created-sign-in-failed') {
          throw new AccountCreatedSignInFailedError({ cause: err });
        }
        if (settled.outcome !== 'signed-in') throw err;
        session = settled.session;
      }

      // The raw encryptionKey bytes ride back with the session for onSuccess to
      // persist in secure-store alongside the token. The CANONICAL username rides
      // along too (not the raw mutate() input), so the stores are keyed by the
      // one form every later sign-in resolves to.
      return { session, encryptionKey: account.encryptionKey, username };
    },
    // Persist via the auth context in onSuccess (not the component's mutateAsync
    // continuation) because it's hook-level and survives the form unmounting, so
    // a success that lands after navigation isn't lost. setSession both writes
    // the session store and flips app auth state to authenticated, so the UI
    // reacts to the new login. The component keeps only the failure→error
    // mapping, which is UI feedback and fine to drop when gone.
    onSuccess: async ({ session, encryptionKey, username }, { password }) => {
      // The welcome that follows needs the password itself: to mint a recovery code
      // and to show it again (react/lib/welcome-store.ts says why, and that it lives
      // in memory only). Begun BEFORE the session flips the app in, so the first frame
      // of the (app) layout already has it and WelcomeGate never flashes the library.
      beginWelcome({ username, password });
      // A brand-new account has no server data, so mark its first sync done up
      // front (empty cursor) — the app renders immediately with no pull; the
      // sign-in path, which has no such flag, blocks on a full sync instead.
      // Seed inside setSession so the flag is in place by the time the auth flip
      // navigates into the (app) layout. See sync-store.
      await setSession(
        {
          username,
          token: session.token,
          encryptionKey,
        },
        { newAccount: true },
      );
    },
  });
}

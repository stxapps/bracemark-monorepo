import { useMutation } from '@tanstack/react-query';

import { newId, rotateAccount } from '@stxapps/expo-crypto';
import {
  commitRotation,
  type PreparedRotation,
  prepareRotation,
  RotatedSignInFailedError,
  RotationBlockedError,
  useApiClient,
} from '@stxapps/react';

import { useAuth } from '../contexts/auth-provider';
import { useSync } from '../contexts/sync-provider';
import { getSession } from '../data/session-store';
import { type DoorProofInput, mapOpenError, openerForProof, opensNow } from '../lib/door-proof';
import { runIncrementalSync } from '../sync/engine';

export type KeyRotation = PreparedRotation<Uint8Array>;

// Change the account's encryption key (Settings → Account → Change encryption key):
// @stxapps/react's rotate-keys.ts over the expo crypto and session,
// the sibling of web-react's hook. Unlike the two door
// changes beside it, everything derived from the DEK changes, so this ends with a new
// session and a library that has to be copied (contexts/data-move-provider.tsx).
export function useRotateKeys() {
  const client = useApiClient();
  const { username, setSession } = useAuth();
  const { syncNow } = useSync();

  // Makes the new keys. Nothing has changed on the server when this resolves.
  const prepare = useMutation({
    mutationFn: async ({
      proof,
      newPassword,
    }: {
      proof: DoorProofInput;
      newPassword: string;
    }): Promise<KeyRotation> => {
      const session = getSession();
      if (!username || session?.username !== username) {
        throw new Error('You must be signed in to change your key.');
      }
      const api = client.withSession(session);
      return prepareRotation({
        api,
        username,
        newId,
        sync: () => runIncrementalSync({ username, encryptionKey: session.encryptionKey, api }),
        // ⚠ Asked of the door whichever proof was given. Someone who started with the
        // recovery code hasn't typed the current password, so no form can compare the two,
        // and the api never sees either.
        isCurrentPassword: async () => {
          const opens = await opensNow(client, username, newPassword);
          if (opens === null) throw new TypeError('The password door could not be read');
          return opens;
        },
        makeKeys: async (recoveryCode) => {
          const opener = await openerForProof(client, username, proof);
          return rotateAccount(username, newPassword, recoveryCode, opener).catch(mapOpenError);
        },
      });
    },
  });

  // The change itself. ⚠ Safe to call again with the same rotation, and that is how an
  // unconfirmed one is settled.
  const commit = useMutation({
    mutationFn: async (rotation: KeyRotation) => {
      const session = getSession();
      if (session?.username !== rotation.username) throw new RotationBlockedError('moved');
      const { token } = await commitRotation(client.withSession(session), rotation);
      return { rotation, token };
    },
    // Signed out by the change, and not back in: this first refusal is what puts "Sign in to
    // resume" on screen.
    onError: (err) => {
      if (err instanceof RotatedSignInFailedError) syncNow();
    },
    // Hook-level, as sign-in's is: a success that lands after the screen has gone must
    // still be adopted, or this device keeps a session that has ended.
    onSuccess: async ({ rotation: { username: name, keys }, token }) => {
      await setSession({
        username: name,
        token,
        encryptionKey: keys.next.encryptionKey,
        // The old key is in hand here, and this is the device that goes on with the copy.
        move: { previousDataKey: keys.current.encryptionKey, started: true },
      }).catch((cause: unknown) => {
        // The change landed, whatever this device failed to store.
        throw new RotatedSignInFailedError({ cause });
      });
      // Refused until the copy is done, which is what starts it.
      syncNow();
    },
  });

  return { prepare, commit };
}

'use client';

import { type ReactNode, useMemo } from 'react';

import {
  DataMoveContext,
  type DataMoveDevice,
  useApiClient,
  useDataMoveRunner,
} from '@stxapps/react';
import { hexToBytes, readPasswordDoorEndpoint, runDataMove } from '@stxapps/shared';
import { unlockAccount } from '@stxapps/web-crypto';

import { getSession, updateSessionMove } from '../data/session-store';
import { InvalidCredentialsError } from '../hooks/use-sign-in';
import { copyUnderNewKey, withMoveLock } from '../sync/data-move';
import { useAuth } from './auth-provider';
import { useSync } from './sync-provider';

// Finishing a key change in this tab: @stxapps/react's useDataMoveRunner over the web
// session, crypto and locks. Below SyncProvider, which is where "sync is refused because
// files are being copied" is learned, and above everything that shows it: the notice and
// the first-sync gate. bracemark-web only. The browser extension copies nothing; it says
// sync is paused and opens the web app (docs/browser-extension.md).
export function DataMoveProvider({ children }: { children: ReactNode }) {
  const { username, sessionState } = useAuth();
  const { storeStatus, bgSyncStatus, syncNow, retryInitialSync } = useSync();
  const client = useApiClient();
  const live = sessionState === 'active' ? username : null;

  const device = useMemo<DataMoveDevice>(() => {
    // Another tab can put a different account here, so every read checks the name.
    const mine = () => {
      const session = getSession();
      return session && session.username === live ? session : null;
    };
    const required = () => {
      const session = mine();
      if (!session) throw new Error('This session is no longer signed in here');
      return session;
    };
    return {
      username: live,
      moving: storeStatus !== 'checking' && bgSyncStatus === 'moving',
      session: () => {
        const session = mine();
        return (
          session && {
            generation: session.generation,
            holdsKey: session.move !== undefined,
            started: session.move?.started ?? false,
          }
        );
      },
      api: () => client.withSession(required()),
      choose: (generation) => {
        const { move } = required();
        return move
          ? updateSessionMove(generation, { ...move, started: true })
          : Promise.resolve(false);
      },
      unlock: async (password, sealed) => {
        const session = required();
        const door = await client.call(readPasswordDoorEndpoint, { username: session.username });
        const account = await unlockAccount(session.username, password, {
          wrappedDek: hexToBytes(door.wrappedDek),
          iv: hexToBytes(door.iv),
        }).catch((err: unknown) => {
          if (err instanceof Error && err.name === 'WrongPasswordError') {
            throw new InvalidCredentialsError();
          }
          throw err;
        });
        const previousDataKey = await account.openPreviousDataKey({
          wrappedKey: hexToBytes(sealed.wrappedKey),
          iv: hexToBytes(sealed.iv),
        });
        await updateSessionMove(session.generation, { previousDataKey, started: true });
      },
      // Key and token from one record, as a sync cycle's are (docs/sessions.md, _one record
      // per run_).
      run: async (options) => {
        const session = required();
        const { move } = session;
        if (!move) throw new Error('The old key isn’t on this device');
        return withMoveLock(session.username, options.signal, () =>
          runDataMove({
            ...options,
            api: client.withSession(session),
            copy: copyUnderNewKey(move.previousDataKey, session.encryptionKey),
          }),
        );
      },
      forget: (generation) => updateSessionMove(generation, null),
      resync: storeStatus === 'ready' ? syncNow : retryInitialSync,
    };
  }, [live, storeStatus, bgSyncStatus, client, syncNow, retryInitialSync]);

  return (
    <DataMoveContext.Provider value={useDataMoveRunner(device)}>
      {children}
    </DataMoveContext.Provider>
  );
}

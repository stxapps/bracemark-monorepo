// Sending what is queued with nobody looking: the body of bracemark-expo's Android
// background task (its lib/background-upload.android.ts, which owns WHEN). It runs in the
// app's process, often one Android started for it, with no React tree: so no provider has
// loaded the session, and none shows how this went.
// docs/local-first-sync.md, _a push that outlives the screen_.
//
// It is an ordinary cycle, through the engine's single flight, so one the app started
// meanwhile is joined rather than raced.

import { type AuthApiClient, isTransientSyncFailure } from '@stxapps/shared';

import { countPendingOps } from '../data/pending-store';
import { getSession, loadSession, type SessionRecord } from '../data/session-store';
import { isFirstSyncDone } from '../data/sync-store';
import { isSyncRunning, runIncrementalSync } from './engine';

// The session that may push, if there is anything it could push. An expired one waits for a
// sign-in (docs/sessions.md), and before the first sync is done the engine runs no cycle:
// both need the person, so neither is worth waking for.
async function pushableSession(): Promise<SessionRecord | null> {
  const session = getSession() ?? (await loadSession());
  if (!session || session.state === 'expired') return null;
  if ((await countPendingOps(session.username)) === 0) return null;
  return (await isFirstSyncDone(session.username)) ? session : null;
}

export async function hasEditsToPush(): Promise<boolean> {
  return (await pushableSession()) !== null;
}

// `done`: nothing is left that another try could send — it went, or it waits for the person
// (a full account, a failure no retry fixes). `retry`: try again later. Never rejects for a
// failed cycle.
//
// `api` must not report session verdicts (createAuthApiClient): a revoked session wipes this
// device when the app is next open, never from here.
export async function pushInBackground(api: AuthApiClient): Promise<'done' | 'retry'> {
  const session = await pushableSession();
  if (!session) return 'done';
  const push = () =>
    runIncrementalSync({
      username: session.username,
      encryptionKey: session.encryptionKey,
      api: api.withSession(session),
    });
  // ⚠ A cycle the app left running fails as this joins it. Android stopped its timers with
  // the screen, so a request still out meets its deadline the moment the task starts them
  // again (docs/local-first-sync.md, _retrying a failure_, L3's wake-ups). That says
  // nothing about the network now, so it goes again at once: `retry` is half an hour.
  const joined = isSyncRunning(session.username);
  try {
    const outcome = await push().catch((err: unknown) => {
      if (joined && isTransientSyncFailure(err)) return push();
      throw err;
    });
    if (outcome.blocked) return 'done';
    return (await hasEditsToPush()) ? 'retry' : 'done';
  } catch (err) {
    return isTransientSyncFailure(err) ? 'retry' : 'done';
  }
}

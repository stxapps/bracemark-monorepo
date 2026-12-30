import { SESSION_RETENTION } from '@stxapps/shared';

import { sessionsRepo } from '../db/repositories/sessions';
import { retryTransientD1 } from '../lib/d1-retry';
import type { DataId } from '../lib/data-id';
import type { Bindings } from '../lib/env';
import { hashToken, newId, newSessionToken } from '../lib/ids';

// Session lifecycle, SESSIONS_DB-backed. The auth GUARD (middleware/auth.ts)
// does the per-request read directly via sessionsRepo and asks renewSession to
// slide the deadline; this service owns every WRITE — minting, renewing,
// revoking, expiring and purging. See docs/sessions.md.

const DAY_MS = 24 * 60 * 60 * 1000;

// The idle window: a session expires this long after its last successful
// renewal. Sliding, and decided here — no client holds a deadline.
export const SESSION_IDLE_MS = 90 * DAY_MS;
// The minimum interval between successful renewals of one session, which bounds
// the guard's writes to about one per session per day.
export const SESSION_SLIDE_MS = DAY_MS;
// How long a finished session's row is kept — after expiry for an unrevoked row,
// after revocation for a revoked one. A public promise (/privacy,
// /delete-account), so the number lives in @stxapps/shared.
export const SESSION_PURGE_MS = SESSION_RETENTION.days * DAY_MS;

export type IssuedSession = {
  // The RAW token. Returned to the client exactly once; only its hash is stored.
  token: string;
  sessionId: string;
};

// Mint a session for a user. We persist the token HASH (never the raw token) and
// hand the raw token back to the caller to return to the client. `accountDbId`
// is denormalized onto the session so the auth guard can route to the user's
// accounts shard without a directory hop, and `dataEpoch` so it can name the
// account's storage (lib/data-id.ts); left out, it is an account that has never
// rotated its keys, which is what create-account makes.
export async function issueSession(
  env: Bindings,
  user: { id: string; accountDbId: string; dataEpoch?: number },
): Promise<IssuedSession> {
  // A dropped D1 connection is retried (lib/d1-retry.ts), and each attempt mints
  // its own id and token. An attempt that landed unseen leaves a row whose token
  // nobody holds: it is never presented, idles out and is purged like any other.
  // Create-account calls this AFTER the account rows are written, so a failure
  // here leaves an account the caller was told to "try again" for.
  return retryTransientD1(async () => {
    const token = newSessionToken();
    const sessionId = newId();
    const now = Date.now();

    await sessionsRepo(env.SESSIONS_DB).insert({
      id: sessionId,
      tokenHash: await hashToken(token),
      userId: user.id,
      accountDbId: user.accountDbId,
      dataEpoch: user.dataEpoch ?? 0,
      expiresAt: now + SESSION_IDLE_MS,
      now,
    });

    return { token, sessionId };
  });
}

// Slide an authenticated session's idle deadline (the throttle and the
// no-resurrection rules live in the repository's predicate). `now` is the
// guard's own timestamp — the one it judged the session live at.
export function renewSession(
  env: Bindings,
  sessionId: string,
  now: number,
  observedExpiresAt: number,
): Promise<boolean> {
  return sessionsRepo(env.SESSIONS_DB).renew(
    sessionId,
    now,
    SESSION_IDLE_MS,
    SESSION_SLIDE_MS,
    observedExpiresAt,
  );
}

// Sign-out: mark this session revoked. The row stays, so the token answers
// `session_revoked` until cleanup.
export async function revokeSession(env: Bindings, sessionId: string): Promise<void> {
  await sessionsRepo(env.SESSIONS_DB).revokeById(sessionId, Date.now());
}

// Revoke every OTHER session for the caller's account, keeping the caller's own
// alive (identified by `session.id`). Backs "sign out other devices" — the plural
// of revokeSession, and the control whose purpose is to make a lost device
// forget. A password change does NOT use it; see expireOtherSessions.
export async function revokeOtherSessions(
  env: Bindings,
  session: { id: string; userId: string },
): Promise<void> {
  await sessionsRepo(env.SESSIONS_DB).revokeByUserIdExcept(session.userId, session.id, Date.now());
}

// Revoke every session of an account, the caller's included — account deletion.
export async function revokeAllSessions(env: Bindings, userId: string): Promise<void> {
  await sessionsRepo(env.SESSIONS_DB).revokeByUserId(userId, Date.now());
}

// Expire (never revoke) every OTHER unrevoked session — the password change. It
// ends the sessions that exist as completely as a revocation (an expired row
// can't authenticate, and renewal won't revive it), but the user's own devices
// keep their unsynced edits and resume with the new password. It does NOT stop a
// new session: sign-in is a signature from the DEK's keypair, which the change
// leaves as it was, so whoever kept the DEK from the old door (it is served
// pre-auth; anyone who knew the old password could) can mint one with no password
// (docs/sessions.md, _changing the password expires the other sessions_).
export async function expireOtherSessions(
  env: Bindings,
  session: { id: string; userId: string },
): Promise<void> {
  await sessionsRepo(env.SESSIONS_DB).expireByUserIdExcept(session.userId, session.id, Date.now());
}

// Expire the session a sign-in just made, when the account's keys changed under it
// (services/account.ts signIn). Its token is never handed out.
export async function expireLostSignIn(env: Bindings, sessionId: string): Promise<void> {
  await sessionsRepo(env.SESSIONS_DB).expireById(sessionId, Date.now());
}

// Expire every session from before a key rotation, the caller's included. Safe to
// repeat: a session of the new epoch is never touched.
export async function expireOlderEpochs(env: Bindings, { userId, epoch }: DataId): Promise<void> {
  await sessionsRepo(env.SESSIONS_DB).expireOlderEpochs(userId, epoch, Date.now());
}

// The highest epoch a device of this account was ever let into, or null. A rotation asks
// before it takes an epoch (services/data-move.ts stageNextEpoch).
export function highestSessionEpoch(env: Bindings, userId: string): Promise<number | null> {
  return sessionsRepo(env.SESSIONS_DB).highestEpochOf(userId);
}

// Cleanup (the daily cron, worker.ts): drop rows past SESSION_PURGE_MS on their
// own clock. A token whose row is gone gets `session_unknown`, which keeps data.
export function purgeSessions(env: Bindings, now: number = Date.now()): Promise<number> {
  return sessionsRepo(env.SESSIONS_DB).purge(now, SESSION_PURGE_MS);
}

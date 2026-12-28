'use client';

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';

import { endWelcome, useApiClient } from '@stxapps/react';
import { newSessionGeneration, sessionProbeEndpoint, type SessionState } from '@stxapps/shared';

import { clearData } from '../data/clear-data';
import {
  activeRecord,
  clearSession,
  loadSession,
  onSessionChange,
  onSessionVerdict,
  peekSession,
  publishSessionChange,
  saveSession,
  type SessionChangeMessage,
  type SessionCredentials,
  type SessionRecord,
  type SessionVerdictEvent,
  withSessionLock,
} from '../data/session-store';
import { beginInitialSync, seedNewAccount } from '../data/sync-store';

// App-level auth state, and THE LIFECYCLE OWNER (docs/sessions.md, _who acts on a
// 401_): the only code in a web context that writes session state or wipes a
// device. It runs in the web app and in the browser extension's popup and options
// page; the extension's background worker carries the token but never acts on it.
// Only `username`/`status`/`sessionState` enter React state — the bearer token and
// the non-extractable encryptionKey stay in the session store (read where needed
// via getSession), keeping key material out of the component tree.
//
// ⚠ WHAT MAY WIPE THIS DEVICE. Exactly two things: an explicit sign-out here
// (endSession), or a `session_revoked` verdict from bracemark-api for the session
// generation still persisted here. Expiry and an unknown token KEEP everything and
// enter the expired state. No clock, no other status, no codeless or foreign 401
// — and no failed storage read — may reach a wipe. Nothing fails if this is broken
// except a user's only copy, the day the server is gone.

// 'ending' is the TEARDOWN frame: a wipe has started but hasn't finished. It exists
// so the gates can close the app subtree BEFORE the local store empties — see
// teardown for the race that costs. Treat it exactly like 'loading' at every gate
// (render nothing, decide nothing); it is deliberately NOT 'unauthenticated',
// because that is the state that triggers the exit navigation, and that must wait
// until the wipe has actually run.
type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated' | 'ending';
// Why we left 'authenticated'. Lets AuthGuard pick the right destination: a
// deliberate 'signed-out' leaves the app for the marketing site's landing page,
// while 'revoked' (the server told this device to forget — sign out other
// devices, or the account was deleted elsewhere) or a direct visit (reason null)
// goes to /sign-in, which says why. An EXPIRED session never leaves the app at
// all: it stays 'authenticated' with sessionState 'expired'.
type EndReason = 'signed-out' | 'revoked';
// WHICH session an endSession call means, named by the caller when its action
// began — it often lands after a slow request, and the persisted record may have
// moved on since. A sign-out ends one generation: the one whose token it sent, so
// a resume that replaced it meanwhile survives. Deleting an account ends every
// generation of that account — but never another account's library.
export type EndTarget = { generation: string | null } | { username: string };

interface AuthContextValue {
  status: AuthStatus;
  isAuthenticated: boolean;
  username: string | null;
  // 'active' or 'expired' while authenticated, null otherwise. Expired: the
  // library is fully usable, sync is paused, and "Sign in to resume" is on screen.
  sessionState: SessionState | null;
  // Set when status is 'unauthenticated'; null on a direct visit that never had a
  // session this load.
  reason: EndReason | null;
  // Adopt credentials from sign-in / create-account — or RESUME: signing in again
  // with the stored username replaces the token, mints a new generation, sets the
  // session active and KEEPS the local store (with its queued edits) untouched.
  setSession: (
    credentials: SessionCredentials,
    options?: { newAccount?: boolean },
  ) => Promise<void>;
  // The full local teardown — the sign-out PRIMITIVE. Server-side revocation lives
  // in the user-driven useSignOut hook (which POSTs sign-out, then calls this).
  // A `target` that no longer matches the persisted record changes nothing but
  // this context's view of it. Defaults to a deliberate 'signed-out' (→ the
  // marketing site's landing page).
  endSession: (target: EndTarget, reason?: EndReason) => Promise<void>;
  // A window opened before a request that revokes this device's own session, and
  // closed once its endSession has run: the same target, opened with the same
  // EndTarget. useSignOut opens it for its generation (sign-out revokes one row);
  // useDeleteAccount for its username (deletion revokes every row of the account,
  // a resumed one included). While it is open, a `session_revoked` verdict for a
  // record it targets may be the server answering OUR request — a sync request that
  // left before it and landed after the revocation — and then it ends the session
  // as 'signed-out', not as a remote wipe. WHEN it is ours differs by kind:
  //   - a sign-out ends this session whatever its POST answers (the POST is best
  //     effort; endSession follows regardless), so its window is ours from the
  //     moment it opens;
  //   - a deletion ends it only if the server deleted the account. A deletion the
  //     server REFUSES — it answers `session_revoked` itself when another device
  //     revoked this one first, or 409 — leaves the account in place, and the same
  //     verdict is then a remote wipe. So a deletion's window is ours only once
  //     `answered(true)` says the POST succeeded, and a verdict that meets an
  //     unanswered one WAITS for the answer before choosing the label (onVerdict).
  //     `close()` answers false if nothing did, so no path leaves a verdict waiting.
  beginSignOut: (target: EndTarget) => EndWindow;
}

// The handle beginSignOut returns. `answered` is the deletion's; a sign-out only
// closes.
export interface EndWindow {
  answered: (ended: boolean) => void;
  close: () => void;
}

// One open window. `ended` is whether this request ends the session: decided at
// once for a sign-out, at the POST's answer for a deletion; `decided` resolves
// when it is.
interface OpenWindow {
  target: EndTarget;
  ended: boolean | undefined;
  decided: Promise<void>;
  decide: (ended: boolean) => void;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function isEndTarget(record: SessionRecord, target: EndTarget): boolean {
  return 'username' in target
    ? record.username === target.username
    : record.generation === target.generation;
}

export function AuthProvider({ children }: { children: ReactNode }) {
  // 'loading' until hydration resolves, so the UI can hold off on auth-gated
  // decisions instead of flashing a signed-out state. Matches on server + first
  // client render (both 'loading'), so there's no hydration mismatch.
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [username, setUsername] = useState<string | null>(null);
  const [sessionState, setSessionState] = useState<SessionState | null>(null);
  const [reason, setReason] = useState<EndReason | null>(null);
  // For the teardown below: the react-query cache is the one per-account store
  // clearData can't reach (it's in-memory React state, not a device store).
  const queryClient = useQueryClient();
  // For the expired state's probe.
  const api = useApiClient();

  // The latest committed values, for the async handlers below — which run
  // outside render, often after this context's state moved on.
  const statusRef = useRef(status);
  statusRef.current = status;
  const usernameRef = useRef(username);
  usernameRef.current = username;

  // The sign-outs and account deletions this context is running right now
  // (beginSignOut): one entry per window, so two overlapping windows on the same
  // target each close only their own.
  const signingOutRef = useRef(new Set<OpenWindow>());

  // Show a persisted record (or its absence) in React state. `left` explains an
  // absence another context caused.
  const adopt = useCallback(
    (record: SessionRecord | null, left?: EndReason) => {
      if (!record) {
        if (statusRef.current === 'authenticated' || statusRef.current === 'ending') {
          // Torn down elsewhere — that context already wiped. Close this one's UI.
          queryClient.clear();
          setUsername(null);
          setSessionState(null);
          setReason(left ?? 'signed-out');
          setStatus('unauthenticated');
        }
        return;
      }
      // A different account now owns this device's store (another context signed
      // out and in): nothing this context cached belongs to it.
      if (usernameRef.current !== null && usernameRef.current !== record.username) {
        queryClient.clear();
      }
      setUsername(record.username);
      setSessionState(record.state);
      setReason(null);
      setStatus('authenticated');
    },
    [queryClient],
  );

  // Hydrate from IndexedDB once on mount, under the lifecycle lock. No clock is
  // consulted: a record is signed in, in whatever state it was persisted with,
  // however old it is.
  useEffect(() => {
    let active = true;
    withSessionLock(async () => {
      let record = await loadSession();
      // A record from before the session redesign has no generation (and a stale
      // `expiresAt`, dropped unread). It is an ACTIVE session, not a corrupt one:
      // assign its generation here, under the lock, so every context agrees on it.
      if (record && !record.generation) {
        record = { ...record, generation: newSessionGeneration() };
        await saveSession(record);
      }
      // No session: finish any interrupted teardown. The local store holds
      // DECRYPTED bookmarks (and lock verifiers), so residue must go before the
      // next account signs in here — the teardown is several independent clears,
      // and a tab closed mid-wipe can leave plaintext with no session row. This
      // branch is decided by the read just made UNDER THE LOCK, so a concurrent
      // sign-in in another tab can't be mistaken for an absence, and a FAILED read
      // throws past it (below) rather than clearing anything.
      if (!record) await clearData().catch(() => undefined);
      // A session never waits here on the DATA store: its ownership row is claimed
      // before a first sync (sync-store.ts, claimIfStillSignedIn), not at startup,
      // which another tab's long transaction could hold for as long as it runs.
      return record;
    }).then(
      (record) => {
        if (!active) return;
        if (record) adopt(record);
        else {
          setUsername(null);
          setStatus('unauthenticated');
        }
      },
      () => {
        // The session store couldn't be read. That is not "signed out", and it is
        // certainly not permission to clear: resolve to the sign-in screen and
        // touch nothing.
        if (active) setStatus('unauthenticated');
      },
    );
    return () => {
      active = false;
    };
  }, [adopt]);

  // The teardown, for a caller already holding the lifecycle lock (it isn't
  // re-entrant). Order:
  //   1. Delete the session record (failure leaves the library intact), then
  //      'ending' — CLOSE THE GATE FIRST, before a single byte is wiped. Without it
  //      there's a live frame where the store is empty but status is still
  //      'authenticated', so the signed-in subtree stays mounted and its liveQueries
  //      re-fire against a wiped database: every list and tag vanishes, and anything
  //      that reacts to data DISAPPEARING misfires on what looks like a mass delete.
  //      bracemark-web's links page did exactly that (page-provider read its own
  //      `?list=` as deleted and dispatched router.replace into AuthGuard's exit
  //      navigation — two navigators in one frame, which crashed sign-out). It must
  //      not be 'unauthenticated' yet either: that starts the exit navigation, and a
  //      cross-origin location.replace mid-wipe could tear the document down with
  //      decrypted bookmarks still in IndexedDB.
  //   2. the announcement — so every other context stops treating this account as
  //      current before its data goes. A stale sync cycle elsewhere is fenced by the
  //      wipe itself (sync-store.ts, AccountFencedError).
  //   3. the data. If this is interrupted, the record is already gone, so the next
  //      load finishes the wipe (hydration's no-session branch).
  //   4. react-query's in-memory cache: clearData can't reach it, and the
  //      account-scoped reads are keyed by CONSTANTS (['iap','status'], …), so a
  //      second account in this JS context would inherit the first one's answers.
  //      After the record, so an observer that refetches finds no session and sends
  //      no token.
  const teardown = useCallback(
    async (why: EndReason, requireClean = false) => {
      // A failed record deletion must not be followed by a data wipe: otherwise
      // relaunch would adopt a still-persisted session over an empty library.
      await clearSession();
      // The welcome's held password goes with the session it was for
      // (react/lib/welcome-store.ts).
      endWelcome();
      setStatus('ending');
      publishSessionChange({ generation: null, reason: why });
      let cleanupError: unknown;
      await clearData().catch((error: unknown) => {
        cleanupError = error;
      });
      queryClient.clear();
      setUsername(null);
      setSessionState(null);
      setReason(why);
      setStatus('unauthenticated');
      if (requireClean && cleanupError) throw cleanupError;
    },
    [queryClient],
  );

  const setSession = useCallback(
    async (credentials: SessionCredentials, options?: { newAccount?: boolean }) => {
      const record = await withSessionLock(async () => {
        const persisted = await peekSession();
        // Another account's library is still on this device — a sign-in raced a
        // context that adopted a different account. It can't be adopted over that:
        // tear it down first (a same-username sign-in is a RESUME, and keeps it).
        if (persisted && persisted.username !== credentials.username) {
          await teardown('signed-out', true);
        } else if (!persisted) {
          // Also finish residue from an interrupted/failed wipe in this process.
          // No new account may inherit it, even on a retry without a reload.
          await clearData();
        }
        if (options?.newAccount) await seedNewAccount(credentials.username);
        else await beginInitialSync(credentials.username);
        const replaced = persisted?.username === credentials.username ? persisted : null;
        const next = activeRecord(credentials, replaced);
        await saveSession(next);
        publishSessionChange({ generation: next.generation });
        return next;
      });
      adopt(record);
    },
    [adopt, teardown],
  );

  // Decided under the lock against the PERSISTED record, like a verdict: the
  // caller named its target before its request, and a resume (here or in another
  // tab) may have replaced it since. The target is an argument, not something read
  // from this render — a mutation's onSuccess runs the LATEST render's callbacks.
  const endSession = useCallback(
    (target: EndTarget, why: EndReason = 'signed-out') =>
      withSessionLock(async () => {
        const persisted = await loadSession();
        if (!persisted || !isEndTarget(persisted, target)) {
          adopt(persisted);
          return;
        }
        await teardown(why);
      }),
    [adopt, teardown],
  );

  // A server verdict on the token of one generation (auth-api-client.ts). Decided
  // under the lock against the PERSISTED record, so a burst of concurrent failures
  // collapses (the second finds the work done) and a slow answer for a replaced
  // token — a resume in this or another tab — changes nothing.
  const onVerdict = useCallback(
    async ({ verdict, generation }: SessionVerdictEvent) => {
      // A deletion of the signed-in account whose POST hasn't answered can't yet
      // say whether a `session_revoked` is its own (beginSignOut): wait for the
      // answer, OUTSIDE the lock, which the deletion's endSession takes. The wipe
      // waits for that deletion at most — one request, or two when the api asks for
      // the ML-DSA key first, each with its own deadline — and the hook's `finally`
      // closes the window on every path.
      const waiting =
        verdict === 'revoked'
          ? [...signingOutRef.current].filter(
              (w) =>
                w.ended === undefined &&
                'username' in w.target &&
                w.target.username === usernameRef.current,
            )
          : [];
      await Promise.all(waiting.map((w) => w.decided));
      await withSessionLock(async () => {
        let persisted: SessionRecord | null;
        try {
          persisted = await loadSession();
        } catch {
          return; // can't read the truth: preserve everything
        }
        if (!persisted || persisted.generation !== generation) {
          adopt(persisted);
          return;
        }
        // THE ONE WIPE A SERVER CAN TRIGGER: our own `session_revoked` envelope,
        // for the session this device still holds.
        //
        // Unless this context is ending that session itself. useSignOut's POST
        // revokes it before its endSession runs, and useDeleteAccount's revokes
        // every session of the account; a sync request already in flight lands in
        // between with this same verdict. The wipe is the one the action was about
        // to make anyway; only the reason differs. Read as 'revoked', it sent a
        // deliberate sign-out (or deletion) to /sign-in under "signed out from
        // another device" instead of to the marketing site (docs/sessions.md, _a
        // sign-out's own revocation_). A deletion counts only once its POST
        // succeeded: one the server refused leaves the account, and its user must
        // not land where a finished deletion lands (beginSignOut).
        if (verdict === 'revoked') {
          const held = persisted;
          // `waiting` too: a deletion that answered and closed meanwhile has left
          // the set, and its answer still names this verdict.
          const own = [...signingOutRef.current, ...waiting].some(
            (w) => w.ended === true && isEndTarget(held, w.target),
          );
          await teardown(own ? 'signed-out' : 'revoked');
          return;
        }
        // `session_expired` / `session_unknown`: keep everything, pause sync, ask
        // for a sign-in. Persisted, so a relaunch doesn't repeat a cycle it already
        // knows will fail.
        if (persisted.state !== 'expired') {
          persisted = { ...persisted, state: 'expired' };
          await saveSession(persisted);
          publishSessionChange({ generation });
        }
        adopt(persisted);
      });
    },
    [adopt, teardown],
  );

  const beginSignOut = useCallback((target: EndTarget): EndWindow => {
    let resolve = () => undefined as void;
    const entry: OpenWindow = {
      // A copy, so the entry is this window's own even if a caller reuses the object.
      target: { ...target },
      ended: undefined,
      decided: new Promise<void>((r) => {
        resolve = r;
      }),
      decide: (ended) => {
        if (entry.ended !== undefined) return;
        entry.ended = ended;
        resolve();
      },
    };
    // A sign-out is ours from the start; a deletion once its POST says so.
    if (!('username' in target)) entry.decide(true);
    signingOutRef.current.add(entry);
    return {
      answered: (ended) => entry.decide(ended),
      close: () => {
        entry.decide(false);
        signingOutRef.current.delete(entry);
      },
    };
  }, []);

  useEffect(
    () => onSessionVerdict((event) => void onVerdict(event).catch(() => undefined)),
    [onVerdict],
  );

  // Another context changed the record (a sign-in, a resume, an expiry, a
  // teardown) — the message is only a wake-up, so re-read the truth. Returning to
  // the foreground does the same: a tab that slept through a notification must
  // not keep acting on what it last saw.
  useEffect(() => {
    const reconcile = (message?: SessionChangeMessage) => {
      if (statusRef.current === 'loading') return; // hydration will read it
      void withSessionLock(() => loadSession()).then(
        (record) => adopt(record, message?.reason),
        () => undefined, // unreadable: leave this context as it is
      );
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') reconcile();
    };
    const offChange = onSessionChange(reconcile);
    if (typeof document === 'undefined') return offChange;
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onVisible);
    return () => {
      offChange();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onVisible);
    };
  }, [adopt]);

  // THE PROBE (docs/sessions.md, _the expired state on the client_): while
  // expired, one authenticated request with the old token per launch or return to
  // the foreground, when online. Without it an expired device — which schedules no
  // sync — would never hear a retained `session_revoked`. Its answer goes through
  // the api client like any other: `session_revoked` for this generation wipes;
  // `session_expired`, `session_unknown`, a codeless answer or a failure change
  // nothing.
  const expired = status === 'authenticated' && sessionState === 'expired';
  useEffect(() => {
    if (!expired || typeof document === 'undefined') return;
    const probe = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
      void api.call(sessionProbeEndpoint, {}).catch(() => undefined);
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') probe();
    };
    probe();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('online', probe);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('online', probe);
    };
  }, [expired, api]);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      isAuthenticated: status === 'authenticated',
      username,
      sessionState: status === 'authenticated' ? sessionState : null,
      reason,
      setSession,
      endSession,
      beginSignOut,
    }),
    [status, username, sessionState, reason, setSession, endSession, beginSignOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used within <AuthProvider>');
  return ctx;
}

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
import { AppState } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';

import { endWelcome, useApiClient } from '@stxapps/react';
import { newSessionGeneration, sessionProbeEndpoint, type SessionState } from '@stxapps/shared';

import { clearData } from '../data/clear-data';
import {
  activeRecord,
  clearSession,
  loadSession,
  onSessionVerdict,
  saveSession,
  type SessionCredentials,
  type SessionRecord,
  type SessionVerdictEvent,
  withSessionLock,
} from '../data/session-store';
import { beginInitialSync, seedNewAccount } from '../data/sync-store';

// App-level auth state — the expo sibling of web-react's contexts/auth-provider,
// and THE LIFECYCLE OWNER on this platform (docs/sessions.md, _who acts on a
// 401_): the main app process is the only code that writes session state or wipes
// the device. The separate-process iOS share extension inherits the session out of
// the shared-Keychain mirror (session-store) and never acts on a verdict. Only
// `username`/`status`/`sessionState` enter React state — the bearer token and the
// raw `encryptionKey` bytes stay in the session store (read where needed via
// getSession), keeping key material out of the component tree.
//
// ⚠ WHAT MAY WIPE THIS DEVICE. Exactly two things: an explicit sign-out here
// (endSession), or a `session_revoked` verdict from bracemark-api for the session
// generation still persisted here. Expiry and an unknown token KEEP everything and
// enter the expired state. No clock, no other status, no codeless or foreign 401
// — and no failed storage read — may reach a wipe.

// 'ending' is the TEARDOWN frame: a wipe has started but hasn't finished. It
// exists so the gates can close the app group BEFORE the local store empties under
// it — see teardown. Treat it exactly like 'loading' at every gate (render
// nothing, decide nothing); it is deliberately NOT 'unauthenticated', which is the
// state that fires the exit <Redirect>. Same four states as web-react's provider,
// and the pair must stay in step: the ordering rule is the state machine's, so a
// platform that quietly drops the phase re-opens the frame for whatever it adds
// next.
type AuthStatus = 'loading' | 'authenticated' | 'unauthenticated' | 'ending';
// Why we left 'authenticated'. Lets the AuthGuard pick the right destination: a
// deliberate 'signed-out' goes home to '/', while 'revoked' (the server told this
// device to forget) or a direct launch (reason null) goes to /sign-in, which says
// why. An EXPIRED session never leaves the app: it stays 'authenticated' with
// sessionState 'expired'.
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
  // Set when status is 'unauthenticated'; null on a fresh launch that never had a
  // session.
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
  // this context's view of it. Defaults to a deliberate 'signed-out' (→ '/').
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
  // 'loading' until hydration resolves, so auth-gated navigation can hold off
  // instead of flashing a signed-out screen on cold start (there's no SSR here,
  // but the secure-store read is still async).
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [username, setUsername] = useState<string | null>(null);
  const [sessionState, setSessionState] = useState<SessionState | null>(null);
  const [reason, setReason] = useState<EndReason | null>(null);
  // For the teardown below: the react-query cache is the one per-account store
  // clearData can't reach (it's in-memory React state, not a device store).
  const queryClient = useQueryClient();
  // For the expired state's probe.
  const api = useApiClient();

  const usernameRef = useRef(username);
  usernameRef.current = username;

  // The sign-outs and account deletions this process is running right now
  // (beginSignOut): one entry per window, so two overlapping windows on the same
  // target each close only their own.
  const signingOutRef = useRef(new Set<OpenWindow>());

  // Show a persisted record in React state.
  const adopt = useCallback(
    (record: SessionRecord) => {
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

  // Hydrate from secure-store once on mount, under the lifecycle lock. No clock is
  // consulted: a record is signed in, in whatever state it was persisted with,
  // however old it is.
  useEffect(() => {
    let active = true;
    withSessionLock(async () => {
      let record = await loadSession();
      // A record from before the session redesign has no generation (and a stale
      // `expiresAt`, dropped unread). It is an ACTIVE session, not a corrupt one.
      if (record && !record.generation) {
        record = { ...record, generation: newSessionGeneration() };
        await saveSession(record);
      }
      // No session: finish any interrupted teardown. The local store holds
      // DECRYPTED bookmarks (and lock verifiers), plus on-disk plaintext `files/`
      // blobs, so residue must go before the next account signs in here:
      // clearData's table wipe is one transaction, but the file-system deletes
      // can't join it (different medium), so a launch killed mid-clear can leave
      // orphan plaintext blobs with no rows. Decided by the read just made, and a
      // FAILED read throws past it rather than clearing anything.
      if (!record) await clearData().catch(() => undefined);
      // A session never waits here on the DATA store: its ownership row is claimed
      // before a first sync (sync-store.ts, claimIfStillSignedIn), not at
      // startup — the web sibling's rule, kept by the ported pair.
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
        // secure-store couldn't be read. Not "signed out", and never permission
        // to clear: resolve to the sign-in screen and touch nothing.
        if (active) setStatus('unauthenticated');
      },
    );
    return () => {
      active = false;
    };
  }, [adopt]);

  // The teardown, for a caller already holding the lifecycle lock. Order:
  //   1. Delete the session record (failure leaves the library intact), then
  //      'ending' — CLOSE THE GATE FIRST, before a single byte is wiped. Without it
  //      there's a live frame where the store is empty but status is still
  //      'authenticated', so the signed-in group stays mounted and its queries
  //      re-read a wiped database. Nothing here auto-navigates on data vanishing
  //      TODAY (this client keeps its selection in React state, not a URL), but
  //      web's links page did, and it crashed sign-out (docs/data-lifecycle.md,
  //      _the sign-out teardown_). And not 'unauthenticated' yet: that fires the
  //      exit <Redirect> while decrypted bookmarks are still in sqlite, in a
  //      process that OUTLIVES a sign-out — no reload cleans up behind it.
  //   2. the session record (and its shared-Keychain mirror) — so the iOS share
  //      extension stops using the token before the data goes, and an interrupted
  //      wipe is finished by the next launch (hydration's no-session branch).
  //   3. the data. A sync cycle still in flight is fenced by the wipe itself
  //      (sync-store.ts, AccountFencedError).
  //   4. react-query's in-memory cache, keyed by CONSTANTS (['iap','status'], …) —
  //      clearData can't reach it, and a second account in this process would
  //      inherit the first one's answers.
  const teardown = useCallback(
    async (why: EndReason, requireClean = false) => {
      // A failed record deletion must not be followed by a data wipe: otherwise
      // relaunch would adopt a still-persisted session over an empty library.
      await clearSession();
      // The welcome's held password goes with the session it was for
      // (react/lib/welcome-store.ts).
      endWelcome();
      setStatus('ending');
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
        const persisted = await loadSession();
        // Another account's library is still on this device: tear it down before
        // adopting a new one (a same-username sign-in is a RESUME, and keeps it).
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
        return next;
      });
      adopt(record);
    },
    [adopt, teardown],
  );

  // Decided under the lock against the PERSISTED record, like a verdict: the
  // caller named its target before its request, and a resume may have replaced
  // it since. The target is an argument, not something read from this render — a
  // mutation's onSuccess runs the LATEST render's callbacks.
  const endSession = useCallback(
    (target: EndTarget, why: EndReason = 'signed-out') =>
      withSessionLock(async () => {
        const persisted = await loadSession();
        if (!persisted || !isEndTarget(persisted, target)) {
          if (persisted) adopt(persisted);
          return;
        }
        await teardown(why);
      }),
    [adopt, teardown],
  );

  // A server verdict on the token of one generation (auth-api-client.ts), decided
  // under the lock against the PERSISTED record: a burst of concurrent failures
  // collapses, and a slow answer for a replaced token changes nothing.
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
        if (!persisted || persisted.generation !== generation) return;
        // THE ONE WIPE A SERVER CAN TRIGGER: our own `session_revoked` envelope,
        // for the session this device still holds.
        //
        // Unless this process is ending that session itself. useSignOut's POST
        // revokes it before its endSession runs, and useDeleteAccount's revokes
        // every session of the account; a sync request already in flight lands in
        // between with this same verdict. Same wipe, other reason — read as
        // 'revoked', a deliberate sign-out (or deletion) said "signed out from
        // another device" (docs/sessions.md, _a sign-out's own revocation_). A
        // deletion counts only once its POST succeeded: one the server refused
        // leaves the account, and its user must not land where a finished
        // deletion lands (beginSignOut).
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
        // for a sign-in. Persisted (and mirrored to the iOS share extension, which
        // then stops calling the api).
        if (persisted.state !== 'expired') {
          persisted = { ...persisted, state: 'expired' };
          await saveSession(persisted);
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

  // THE PROBE (docs/sessions.md, _the expired state on the client_): while
  // expired, one authenticated request with the old token per launch or return to
  // the foreground. Without it an expired device — which schedules no sync —
  // would never hear a retained `session_revoked`. Its answer goes through the api
  // client like any other; a failure (offline included) changes nothing.
  const expired = status === 'authenticated' && sessionState === 'expired';
  useEffect(() => {
    if (!expired) return;
    const probe = () => void api.call(sessionProbeEndpoint, {}).catch(() => undefined);
    probe();
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'active') probe();
    });
    return () => sub.remove();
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

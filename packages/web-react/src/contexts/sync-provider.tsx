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

import { SESSION_COPY, useApiClient } from '@stxapps/react';
import {
  bgStatusForOutcome,
  type BgSyncStatus,
  createProgressCoalescer,
  createSyncRetryScheduler,
  type InitialSyncProgress,
  type InitialSyncProgressFn,
  isDataMoving,
  isTransientSyncFailure,
  runInitialSyncWithRetries,
  type StoreStatus,
  SYNC_POLL_IDLE_MS,
  SYNC_POLL_MS,
  type SyncCycleProgress,
} from '@stxapps/shared';

import { getSession } from '../data/session-store';
import { claimIfStillSignedIn, isFirstSyncDone } from '../data/sync-store';
import { useUpdateRequired } from '../hooks/use-update-required';
import { runIncrementalSync, runInitialSync, type SyncDeps } from '../sync/engine';
import { installSyncTraceFromFlag } from '../sync/trace';
import { useAuth } from './auth-provider';

// What says a person is at the tab. `wheel`, not `scroll`: the page scrolls itself too.
// A finger's scroll starts with a pointerdown.
const TOUCH_EVENTS = ['pointerdown', 'keydown', 'wheel'] as const;

// The timing spans `measure:sync` reads, when this browser's flag asks for them
// (sync/trace.ts). At module scope so the recorder is in place before any cycle.
installSyncTraceFromFlag();

// Sync state for the signed-in app — deliberately SEPARATE from auth state (see
// auth-provider). Auth answers "do you have a session?" and drives redirects;
// sync answers "is the local store ready?" and drives an in-route loading screen
// (InitialSyncGate), never a redirect. Folding this into AuthStatus/EndReason would
// muddy a type that's specifically about why you became unauthenticated.
//
// The branch is decided by the persisted first-sync flag (sync-store), not by
// remembering whether the user just created vs. signed in:
//   firstSyncDone  → 'ready' immediately, incremental sync runs in background
//   not done       → 'syncing-initial' (blocking full pull), then 'ready'
// Account creation seeds the flag at signup, so it lands in the first branch
// with no network round-trip.
//
// Sync state itself is TWO dimensions, kept as two fields rather than one enum:
//   storeStatus  — the gate: can the app render local data at all? Durable; once
//                  'ready' it stays 'ready' while cycles come and go.
//   bgSyncStatus — the indicator: health of the current/last background cycle. A
//                  failed background cycle coexists with a usable store (that's
//                  the point of local-first), so it must not leave 'ready'.

// StoreStatus (the gate) and BgSyncStatus (the indicator) are the shared,
// platform-free sync vocabulary — defined in @stxapps/shared so a native client
// speaks the same language — and imported above. SyncProvider is one concrete
// producer of them.
// Both progress readouts below (the gate's counter, the Data card's cycle bar)
// repaint through @stxapps/shared's createProgressCoalescer at its
// PROGRESS_FLUSH_MS — ~10 renders a second however fast the engine ticks
// (async/progress.ts carries the reasoning). The coalescing lives HERE rather
// than in the engine deliberately: the engine is React-free (it also runs in the
// browser extension's service worker, which has no renders to schedule), so a
// rendering cadence is not its policy to hold.

interface SyncContextValue {
  storeStatus: StoreStatus;
  bgSyncStatus: BgSyncStatus;
  // The last (or in-flight) cycle's completion, kept alongside bgSyncStatus so a
  // status page can render "last synced …" / the failure reason without threading a
  // second source through. `lastSyncAt` is the epoch ms the last cycle finished —
  // success OR failure; null before any cycle has finished. `lastError` is that
  // cycle's error message, or null when it succeeded.
  lastSyncAt: number | null;
  lastError: string | null;
  // Whether a cycle in 'error' is one the timer will run again. False for a failure
  // that waits for the person (isTransientSyncFailure), and meaningless in any other
  // status. The close guard's: staying in the tab helps only the first.
  syncWillRetry: boolean;
  // How many pending ops the plan/quota gate refused on the last cycle — the
  // detail line for a `blocked-*` status, exactly as `lastError` is the detail
  // for 'error'. 0 whenever nothing was refused.
  blockedCount: number;
  // Determinate progress for the BLOCKING first pull, throttled to
  // PROGRESS_FLUSH_MS — the gate's counter, and the only reason a first sync of a
  // large library doesn't look like a hang. Null means "no number yet": before the
  // pull starts, while it is still listing the manifest (the denominator doesn't
  // exist until that returns), and on every returning visit, where no initial sync
  // runs at all. It deliberately survives the switch to 'ready' so the gate's
  // minimum-visible floor shows a FULL bar for its last moments instead of
  // dropping back to a bare spinner; it's cleared when a run fails, and reset with
  // the rest of the state on retry.
  initialSyncProgress: InitialSyncProgress | null;
  // Determinate progress for the BACKGROUND cycle in flight — the Data card's bar
  // (SyncCycleProgress, @stxapps/shared sync/status.ts): which leg, and how far
  // through it. Null while no leg has a number yet — the op-log page, a
  // fallback's listing, a cycle with nothing to move — which the card reads as a
  // bare "Syncing…". It holds the last leg's final count across the gap to the
  // next leg instead of dropping back to that bare line between them, and is
  // cleared when the cycle settles, either way.
  syncProgress: SyncCycleProgress | null;
  // The blocking first sync failed for a reason that may clear by itself, and is
  // being retried on its own short schedule (@stxapps/shared sync/retry.ts,
  // INITIAL_SYNC_RETRY_DELAYS_MS) — the gate's "Retrying…" line. Stays true until
  // the pull lands or the schedule is spent, when the gate shows its button.
  initialSyncRetrying: boolean;
  // Bumped each time requestSync() runs — i.e. on every local edit on THIS
  // device (pin/unpin/move today; any mutation kicks a cycle the same way). The
  // read edge (useLinks) keys on it to apply the user's own change immediately
  // instead of staging it behind the refresh pill: an edit you just made must
  // never hide behind "new updates".
  localWriteNonce: number;
  // Re-attempt a failed initial sync (the gate's retry).
  retryInitialSync: () => void;
  // Kick a background incremental cycle now — e.g. right after a local edit
  // enqueues a pending op. Doubles as the retry when a background cycle fails
  // (bgSyncStatus 'error'): retrying a failed cycle and running a fresh one are the
  // same operation, so there's no separate retryBgSync. Safe to call eagerly:
  // the engine single-flights per account (overlapping calls coalesce into one
  // trailing rerun). No-op until a session is usable. A failure a retry can fix
  // doesn't wait for it: the provider schedules the next cycle itself.
  requestSync: () => void;
  // The same cycle, asked for by the USER rather than by a write: the ⋯ menu's
  // Sync and the Data card's Sync now / Retry. It does NOT bump
  // `localWriteNonce`, because it is not a local edit — what it brings in is
  // another device's writes, which the read edge must stage behind the refresh
  // pill while the list is engaged, exactly as it would any other pull. Routed
  // through requestSync, a press while scrolled promoted the pull inside the
  // grace window and shifted every row under the reader
  // (e2e SYNC-REFRESH-PILL-*, docs/client-queries.md).
  syncNow: () => void;
  // The same cycle again, for the one caller that WAITS on it: the sign-out
  // flow, which pushes the pending queue before it asks about erasing it
  // (docs/data-lifecycle.md, _the press, and the wait_). Settles when the cycle
  // has, and never rejects — how it went is on `bgSyncStatus` as for any other
  // cycle, and the caller re-reads the queue rather than trusting a verdict.
  // Resolves at once where no cycle can run (an expired session, no session).
  // Separate from syncNow so that one stays a `() => void` a press handler can
  // take as it is.
  syncAndWait: () => Promise<void>;
}

const SyncContext = createContext<SyncContextValue | null>(null);

// `afterCycle` is the engine's SyncDeps.afterCycle, for the account a cycle runs as:
// work that has to run at the end of a successful background cycle, inside its lock
// (see there for what that guarantees and what the work must not do). Passed by the
// app that mounts this provider — bracemark-web's dangling-extraction sweep — and
// never defaulted, so no client inherits a judgment by absence from a shared
// provider. Read through a ref, so a new function each render neither re-runs the
// sync effect nor reaches a cycle already started.
export function SyncProvider({
  children,
  afterCycle,
}: {
  children: ReactNode;
  afterCycle?: (username: string) => Promise<boolean>;
}) {
  const { username, status: authStatus, sessionState } = useAuth();
  const afterCycleRef = useRef(afterCycle);
  useEffect(() => {
    afterCycleRef.current = afterCycle;
  }, [afterCycle]);
  const api = useApiClient();
  const [storeStatus, setStoreStatus] = useState<StoreStatus>('checking');
  const [bgSyncStatus, setBgSyncStatus] = useState<BgSyncStatus>('idle');
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [syncWillRetry, setSyncWillRetry] = useState(false);
  const [blockedCount, setBlockedCount] = useState(0);
  const [initialSyncProgress, setInitialSyncProgress] = useState<InitialSyncProgress | null>(null);
  const [syncProgress, setSyncProgress] = useState<SyncCycleProgress | null>(null);
  const [initialSyncRetrying, setInitialSyncRetrying] = useState(false);
  // Bumped by retryInitialSync() to re-run the effect.
  const [attempt, setAttempt] = useState(0);
  // Bumped by requestSync() — the local-edit signal the read edge keys on.
  const [localWriteNonce, setLocalWriteNonce] = useState(0);
  // A newer build took over this origin's databases (update-required.ts): this
  // tab can no longer read or write them, so it must stop scheduling cycles.
  const halted = useUpdateRequired();

  // Latest background-sync runner; requestSync goes through this ref so its
  // identity stays stable while the account/session underneath changes. Reset to
  // a no-op on cleanup so a late caller can't sync a signed-out account.
  const backgroundSyncRef = useRef<() => Promise<void>>(() => Promise.resolve());
  const requestSync = useCallback(() => {
    // Mark a local edit before kicking the cycle, so the read edge applies this
    // device's own change without waiting on (or staging behind) the sync.
    setLocalWriteNonce((n) => n + 1);
    void backgroundSyncRef.current();
  }, []);
  const syncNow = useCallback(() => void backgroundSyncRef.current(), []);
  const syncAndWait = useCallback(() => backgroundSyncRef.current(), []);

  const retryInitialSync = useCallback(() => {
    setStoreStatus('checking');
    setAttempt((n) => n + 1);
  }, []);

  useEffect(() => {
    // Each effect owns its cancellation flag. A replacement must never revive
    // an older cycle by setting a shared ref back to true.
    let active = true;

    // Only meaningful once auth has settled on a signed-in user; AuthGuard keeps
    // us out of the tree otherwise, but guard anyway.
    if (authStatus !== 'authenticated' || !username) return;
    // The database belongs to a newer build now; nothing here may touch it.
    if (halted) return;

    const session = getSession();
    if (!session) return; // mirror not hydrated yet; the next render will retry

    // EXPIRED (docs/sessions.md): the server wants a sign-in before it syncs
    // again, so schedule nothing — a cycle would only earn the same answer. The
    // store stays exactly as usable as offline; edits keep queueing as pending
    // ops and push on resume. The one thing a pause can't give is a first sync
    // that never finished: that store isn't complete, so the gate says why.
    if (sessionState === 'expired') {
      backgroundSyncRef.current = () => Promise.resolve();
      setBgSyncStatus('paused');
      setBlockedCount(0);
      setInitialSyncProgress(null);
      setSyncProgress(null);
      setInitialSyncRetrying(false);
      void isFirstSyncDone(username).then(
        (done) => {
          if (!active) return;
          if (done) {
            setStoreStatus('ready');
            setLastError(null);
          } else {
            setStoreStatus('error');
            setLastError(SESSION_COPY.paused.beforeFirstSync);
          }
        },
        () => undefined,
      );
      return () => {
        active = false;
      };
    }

    // Each cycle's key and token come from ONE record, read when the cycle starts
    // (docs/sessions.md, _one record per run_). Bound, because a cycle can outlive
    // a sign-out and the next account's sign-in in another tab: read per request,
    // its commit would go out under that account's token. Per cycle, not per
    // effect, because a tab asleep through another tab's resume wakes still
    // `active` — the effect doesn't re-run, and the next cycle must pick up the
    // new token. A record that is no longer this account's runs nothing; the
    // effect re-runs for whatever replaced it.
    const cycleDeps = (): SyncDeps | null => {
      const current = getSession();
      if (current?.username !== username) return null;
      const after = afterCycleRef.current;
      return {
        username,
        encryptionKey: current.encryptionKey,
        api: api.withSession(current),
        ...(after ? { afterCycle: () => after(username) } : {}),
      };
    };
    // Fresh slate for the indicator — a stale 'error' / stale timestamp from a
    // previous account (or a pre-retry run) must not bleed into this one.
    setBgSyncStatus('idle');
    setLastSyncAt(null);
    setLastError(null);
    setSyncWillRetry(false);
    setBlockedCount(0);
    setInitialSyncProgress(null);
    setSyncProgress(null);
    setInitialSyncRetrying(false);

    // The two readouts' coalescers (see the note above SyncContextValue): every
    // tick overwrites the pending value and a burst costs one render.
    // Effect-scoped rather than refs — the scope is exactly right, since a new
    // account (or a retry) re-runs the effect and must not inherit the previous
    // run's count. The `active` check is the flush's, so a timer that outlives the
    // effect paints nothing.
    const initialProgress = createProgressCoalescer<InitialSyncProgress>((p) => {
      if (active) setInitialSyncProgress(p);
    });
    const reportProgress: InitialSyncProgressFn = (done, total) =>
      initialProgress.report({ done, total });
    // Settle at the end of a run. On success the final count is pushed through
    // immediately instead of waiting out the last coalescing window, so the bar the
    // gate holds up during its minimum-visible floor is a full one rather than the
    // second-to-last tick. On failure it's dropped: the error screen carries no bar.
    const settleProgress = (keep: boolean) => {
      if (keep) {
        initialProgress.flush();
      } else {
        initialProgress.cancel();
        setInitialSyncProgress(null);
      }
    };
    // One reporter for every cycle this effect starts, so overlapping
    // backgroundSync calls — which join one engine run — add one listener, not two.
    const cycleProgress = createProgressCoalescer<SyncCycleProgress>((p) => {
      if (!active) return;
      setSyncProgress(p);
      // Something moved, so the api isn't refusing any more (backgroundSync, below).
      if (p.done > 0) setBgSyncStatus((was) => (was === 'moving' ? 'syncing' : was));
    });
    const reportCycleProgress = (step: SyncCycleProgress['step'], done: number, total: number) =>
      cycleProgress.report({ step, done, total });
    const settleCycleProgress = () => {
      cycleProgress.cancel();
      setSyncProgress(null);
    };

    // L3 — a failed cycle that may clear by itself starts the next one on a
    // backoff (5 s, 30 s, 2 min, 10 min, then every 30 min), and a clean one
    // resets it (@stxapps/shared sync/retry.ts, docs/local-first-sync.md
    // _retrying a failure_). One timer for this tab; it dies with the effect, so
    // nothing is scheduled while paused, halted or signed out.
    const retries = createSyncRetryScheduler({ run: () => void backgroundSync() });
    // Wake-ups, not the schedule (at most every 30 s). Coming back online starts
    // a PENDING retry at once, so a device that was offline for a 30-minute step
    // does not sit out the rest of it. Coming back to the tab does that too, and
    // also re-runs a cycle that failed for any reason, or one that settled over
    // 30 s ago; a cycle still in flight then is retried the moment it fails
    // instead of 5 s later. `focus` is the same return for a tab that stayed
    // visible beside another window, which fires no visibilitychange. A tab that
    // stays visible polls, until nobody has touched it for SYNC_POLL_IDLE_MS;
    // the first touch after that is a return like the others. docs/local-first-sync.md, _retrying a failure_.
    const wake = () => retries.wake('online');
    let lastTouchedAt = Date.now();
    const untouched = () => Date.now() - lastTouchedAt >= SYNC_POLL_IDLE_MS;
    const wakeIfVisible = () => {
      if (document.visibilityState !== 'visible') return;
      lastTouchedAt = Date.now();
      retries.wake('foreground');
    };
    // Every click, key and wheel tick lands here, so it only reads a clock.
    const touched = () => {
      if (untouched()) wakeIfVisible();
      else lastTouchedAt = Date.now();
    };
    // Captured, so a handler that stops the event doesn't hide the person.
    const touchOptions = { capture: true, passive: true };
    for (const type of TOUCH_EVENTS) window.addEventListener(type, touched, touchOptions);
    window.addEventListener('online', wake);
    document.addEventListener('visibilitychange', wakeIfVisible);
    window.addEventListener('focus', wakeIfVisible);
    const poll = setInterval(() => {
      if (document.visibilityState === 'visible' && !untouched()) retries.wake('poll');
    }, SYNC_POLL_MS / 4);

    // Returning visit → render local data now, refresh in the background. The
    // outcome lands on the INDICATOR (bgSyncStatus), never the gate: a failed
    // background cycle coexists with a usable store, so storeStatus stays put.
    let latestCycle: Promise<unknown> | undefined;
    const backgroundSync = () => {
      const deps = cycleDeps();
      if (!deps) return Promise.resolve();
      // 'moving' stands through the retries that only ask whether it is over: the notice
      // and the copy it reports on would otherwise come and go with each one.
      setBgSyncStatus((was) => (was === 'moving' ? was : 'syncing'));
      const cycle = runIncrementalSync(deps, reportCycleProgress);
      latestCycle = cycle;
      retries.watch(cycle);
      // Returned for syncAndWait. Both branches below are handled, so it settles
      // with the cycle and never rejects. Each branch paints only the LATEST
      // cycle: a wake-up retries a failed one from inside its settlement, before
      // these run (@stxapps/shared sync/retry.ts, `run`), and the failure must not
      // land on the indicator over the retry already in flight — the very
      // "Sync failed" that retry exists to spare. Callers that joined one engine
      // run share its promise, so they all still paint it.
      return cycle.then(
        (outcome) => {
          if (!active || cycle !== latestCycle) return;
          settleCycleProgress();
          // A completed cycle is 'idle' UNLESS the plan/quota gate refused part
          // of the push — that resolves rather than rejects (the rest of the
          // cycle succeeded), so it would otherwise read as a clean sync while
          // the user's links sit unpushed. The `blocked-*` statuses are settled
          // states, not failures: they clear on the next cycle once the account
          // is upgraded or back under its limits. Which one (and the count) is
          // the engine's answer, mapped in shared so both platforms agree.
          setBgSyncStatus(bgStatusForOutcome(outcome));
          setBlockedCount(outcome.blockedCount);
          setLastSyncAt(Date.now());
          setLastError(null);
        },
        (err: unknown) => {
          if (!active || cycle !== latestCycle) return;
          settleCycleProgress();
          setBlockedCount(0);
          // The account's files are being copied to new keys: a wait, not a failure.
          if (isDataMoving(err)) {
            setBgSyncStatus('moving');
            setLastError(null);
            return;
          }
          setBgSyncStatus('error');
          setSyncWillRetry(isTransientSyncFailure(err));
          setLastSyncAt(Date.now());
          setLastError(err instanceof Error ? err.message : String(err));
        },
      );
    };
    backgroundSyncRef.current = backgroundSync;

    // The first sync's wait between retries, cut short — resolved, never left
    // hanging — when the effect is torn down, so the loop sees it is unwanted.
    let retryWait: { timer: ReturnType<typeof setTimeout>; resolve: () => void } | null = null;
    const waitToRetry = (ms: number) =>
      new Promise<void>((resolve) => {
        retryWait = {
          timer: setTimeout(() => {
            retryWait = null;
            resolve();
          }, ms),
          resolve,
        };
      });

    void (async () => {
      try {
        if (await isFirstSyncDone(username)) {
          if (!active) return;
          setStoreStatus('ready');
          void backgroundSync();
          return;
        }
        if (!active) return;

        // First sign-in on this device: block on the full pull. Its writes are
        // fenced on the account's ownership row; a session adopted by an older
        // build may not have one yet.
        setStoreStatus('syncing-initial');
        await claimIfStillSignedIn(username);
        // A failure that may clear by itself is retried behind the gate's
        // "Retrying…" line, three times, before the gate offers its button
        // (@stxapps/shared runInitialSyncWithRetries). Each attempt reads its
        // own session record, like a cycle; one that is no longer this
        // account's runs nothing, and the effect re-runs for its replacement.
        let ran = true;
        await runInitialSyncWithRetries(
          () => {
            const deps = cycleDeps();
            if (!deps) {
              ran = false;
              return Promise.resolve();
            }
            return runInitialSync(deps, reportProgress);
          },
          {
            onRetry: () => {
              if (!active) return;
              settleProgress(false);
              setInitialSyncRetrying(true);
            },
            sleep: waitToRetry,
            stillWanted: () => active,
          },
        );
        if (!active || !ran) return;

        settleProgress(true);
        setInitialSyncRetrying(false);
        setStoreStatus('ready');
        // Not a second download: a cycle right after the initial pull is usually
        // one empty opsList call (storeDownloads skips current records). It closes
        // the freshness window of the non-snapshot R2 listing and drains any
        // pending ops — the initial sync never pushes — and nothing else would
        // sync until the next local edit. Invariant: reaching 'ready' always
        // kicks a cycle, on both branches.
        void backgroundSync();
      } catch (err) {
        if (!active) return;
        settleProgress(false);
        setInitialSyncRetrying(false);
        // The gate reads 'moving' off the indicator, and shows the copy instead of an
        // error. `retryInitialSync` runs when the copy is over.
        if (isDataMoving(err)) setBgSyncStatus('moving');
        setStoreStatus('error');
        setLastSyncAt(Date.now());
        setLastError(err instanceof Error ? err.message : String(err));
      }
    })();

    return () => {
      active = false;
      backgroundSyncRef.current = () => Promise.resolve();
      initialProgress.cancel();
      cycleProgress.cancel();
      retries.dispose();
      window.removeEventListener('online', wake);
      document.removeEventListener('visibilitychange', wakeIfVisible);
      window.removeEventListener('focus', wakeIfVisible);
      for (const type of TOUCH_EVENTS) window.removeEventListener(type, touched, touchOptions);
      clearInterval(poll);
      if (retryWait) {
        clearTimeout(retryWait.timer);
        retryWait.resolve();
      }
    };
  }, [username, authStatus, sessionState, halted, attempt, api]);

  const value = useMemo<SyncContextValue>(
    () => ({
      storeStatus,
      bgSyncStatus,
      lastSyncAt,
      lastError,
      syncWillRetry,
      blockedCount,
      initialSyncProgress,
      syncProgress,
      initialSyncRetrying,
      localWriteNonce,
      retryInitialSync,
      requestSync,
      syncNow,
      syncAndWait,
    }),
    [
      storeStatus,
      bgSyncStatus,
      lastSyncAt,
      lastError,
      syncWillRetry,
      blockedCount,
      initialSyncProgress,
      syncProgress,
      initialSyncRetrying,
      localWriteNonce,
      retryInitialSync,
      requestSync,
      syncNow,
      syncAndWait,
    ],
  );

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
}

// A SyncContext provider for clients whose sync ENGINE runs in a SEPARATE JS context
// — e.g. a service worker, another tab, or a web worker — rather than in the page that
// mounts this provider. It satisfies the same `useSync` contract the editor hooks
// depend on (useLinkMutations / useTagMutations / … all call `requestSync` after a
// write), but instead of driving runIncrementalSync itself it DELEGATES `requestSync`
// to the caller — which signals that other context to run a cycle. Store/bg status
// (and the last-cycle timestamp/error) are passed in (the caller sources them from
// wherever that context reports them, e.g. `browser.storage`), defaulting to a ready,
// idle store so the editor is usable as soon as the page mounts. `localWriteNonce`
// still bumps on each requestSync so any read edge keyed on it stays correct.
//
// The two progress readouts are passed in the same way, and default to null (no
// number yet) for a caller whose engine reports none. The extension's background
// mirrors them through `browser.storage.session` rather than the status mirror's
// `.local` (bracemark-extension utils/mirrored-sync.ts) — memory-backed,
// so ten writes a second cost an IPC each and no disk.
//
// `syncAndWait` is delegated the same way and is REQUIRED, with no default: it has
// to settle when that other context's cycle does, which only the caller can know,
// and a default that resolved at once would quietly turn the sign-out flow's "sync
// first" back into a question about changes that were about to sync anyway.
export function ExternalSyncProvider({
  children,
  storeStatus = 'ready',
  bgSyncStatus = 'idle',
  lastSyncAt = null,
  lastError = null,
  blockedCount = 0,
  initialSyncProgress = null,
  syncProgress = null,
  requestSync,
  syncAndWait,
}: {
  children: ReactNode;
  storeStatus?: StoreStatus;
  bgSyncStatus?: BgSyncStatus;
  lastSyncAt?: number | null;
  lastError?: string | null;
  blockedCount?: number;
  initialSyncProgress?: InitialSyncProgress | null;
  syncProgress?: SyncCycleProgress | null;
  requestSync: () => void;
  syncAndWait: () => Promise<void>;
}) {
  const [localWriteNonce, setLocalWriteNonce] = useState(0);
  // The session state is this context's own to read (it runs the AuthProvider),
  // and fresher than the mirror: an expiry recorded here shows as 'paused' at
  // once, rather than after the engine's context next writes its status.
  const { sessionState } = useAuth();
  const effectiveBgSyncStatus: BgSyncStatus = sessionState === 'expired' ? 'paused' : bgSyncStatus;
  const requestSyncWithNonce = useCallback(() => {
    setLocalWriteNonce((n) => n + 1);
    requestSync();
  }, [requestSync]);

  const value = useMemo<SyncContextValue>(
    () => ({
      storeStatus,
      bgSyncStatus: effectiveBgSyncStatus,
      lastSyncAt,
      lastError,
      blockedCount,
      // Whatever the engine's context mirrors. An external-engine client renders
      // no gate, so the first-sync count is not a gate's here: the browser
      // extension's popup shows it on its sync pill and detail view, the one wait
      // there long enough to need a number.
      initialSyncProgress,
      syncProgress,
      // Not mirrored: closing this page doesn't stop the engine's context.
      syncWillRetry: false,
      // Not mirrored: the engine's own context retries its first sync, and no
      // external-engine client renders a gate to show it on.
      initialSyncRetrying: false,
      localWriteNonce,
      retryInitialSync: () => undefined,
      requestSync: requestSyncWithNonce,
      // The caller's own signal, unmarked — a user-asked cycle is not a write.
      syncNow: requestSync,
      syncAndWait,
    }),
    [
      storeStatus,
      effectiveBgSyncStatus,
      lastSyncAt,
      lastError,
      blockedCount,
      initialSyncProgress,
      syncProgress,
      localWriteNonce,
      requestSyncWithNonce,
      requestSync,
      syncAndWait,
    ],
  );

  return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
}

export function useSync(): SyncContextValue {
  const ctx = useContext(SyncContext);
  if (!ctx) throw new Error('useSync must be used within <SyncProvider>');
  return ctx;
}

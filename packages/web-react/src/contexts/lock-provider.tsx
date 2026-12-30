'use client';

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { useLiveQuery } from 'dexie-react-hooks';

import { computeCoverage, flattenTree, LISTS_PREFIX, pathFromId } from '@stxapps/shared';
import { createLockVerifier, verifyLockPassword } from '@stxapps/web-crypto';

import type { LockRecord } from '../data/db';
import { APP_LOCK_ID, deleteLock, putLock, readLocks } from '../data/lock-store';
import { deviceUnreadablePathSet } from '../data/sync-store';
import { useLists } from '../hooks/use-lists';
import { onTabInput } from '../lib/tab-input';
import { useSync } from './sync-provider';

// Device-local app/list locks — the UI gates over already-decrypted local data
// (see LockRecord in db.ts for the threat model and the sign-out recovery path).
// This provider owns the one piece of lock state Dexie can't: whether each lock
// is currently UNLOCKED — plain in-memory React state, never persisted, so every
// lock re-engages on reload/tab close by construction. A tab left open re-engages
// them too, once nobody has touched it for a while (the auto-relock effect below).
//
// Locks nest with the list tree: a lock on a list COVERS its whole subtree
// (otherwise Show All / tag views / search would leak the children's links and
// the lock would be decorative). The coverage walk below resolves, per list, the
// NEAREST locked self-or-ancestor lock — that's the lock a password prompt for
// the list verifies against, and unlocking it releases everything it covers.
//
// Enforcement has two edges, both fed from here:
//   - lockedListIds → merged into the link query's `lists.none` (the app's
//     use-links), so every read path — browse, Show All, tags, search, pins —
//     excludes covered links uniformly;
//   - hiddenListIds → pruned from the sidebar tree only (a pure navigation
//     declutter). The link editors' list pickers deliberately do NOT prune these:
//     hiding a list never blocks filing a link into a list you know exists, and
//     the pickers must stay consistent with the extension, which — locks being
//     device-local — can't know a web device's hidden lists anyway.

// A list lock's row state, for settings/sidebar chrome (does this list have its
// own lock, is it currently engaged, does it hide) — distinct from COVERAGE,
// which is about whose links are gated (lockedListIds includes descendants).
export interface ListLockInfo {
  locked: boolean;
  hideList: boolean;
}

export interface Locks {
  // 'checking' while the first locks read is in flight — gates render null (the
  // same no-flash rule as InitialSyncGate) instead of flashing the app open.
  status: 'checking' | 'ready';
  appLock: { exists: boolean; unlocked: boolean };
  // Every list whose links are currently gated (covered by a locked lock,
  // descendants included). use-links merges these into the query exclusion.
  lockedListIds: ReadonlySet<string>;
  // The covered lists that should also disappear from the sidebar/pickers.
  hiddenListIds: ReadonlySet<string>;
  // Per-list lock ROW state (own lock only, no coverage) for settings/sidebar
  // chrome. Absent key = no lock on that list.
  listLocks: ReadonlyMap<string, ListLockInfo>;
  isListLocked: (listId: string) => boolean;
  // Verify against the app lock / the list's covering lock; true opens it.
  unlockApp: (password: string) => Promise<boolean>;
  unlockList: (listId: string, password: string) => Promise<boolean>;
  // Re-engage an already-configured lock RIGHT NOW — drops this session's
  // in-memory unlock so the gate closes without a reload. No password (relocking
  // is free) and no Dexie write; a no-op if the lock doesn't exist or is already
  // engaged. Powers the "Lock now" affordances (sidebar list rows, topbar's
  // overflow "Lock app"). The inverse of unlockApp/unlockList — so it sits here
  // beside them (session interaction), not in LockMutations (persisted writes).
  lockApp: () => void;
  lockList: (listId: string) => void;
}

export interface LockMutations {
  // Enable the app lock. Marks it unlocked for this session — enabling from
  // settings must not slam the gate shut on the spot; it engages on next load.
  setAppLock: (password: string) => Promise<void>;
  // Disable the app lock; false = wrong password.
  removeAppLock: (password: string) => Promise<boolean>;
  // Lock a list. Engages IMMEDIATELY (any stale unlock for the id is dropped) —
  // "Lock" means lock now, matching the old client.
  addListLock: (listId: string, password: string, opts: { hideList: boolean }) => Promise<void>;
  // Remove a list's own lock; false = wrong password.
  removeListLock: (listId: string, password: string) => Promise<boolean>;
}

// How long a tab may go with no input before every lock re-engages. Far longer than
// expo's 60 s: there, leaving the app means putting the phone down, while here people
// read a long page without touching it and have no biometric to make coming back quick.
// docs/locks.md, _auto-relock_.
export const AUTO_RELOCK_AFTER_MS = 15 * 60_000;
const AUTO_RELOCK_CHECK_MS = 30_000;

const LockContext = createContext<(Locks & LockMutations) | null>(null);

export function LockProvider({ children }: { children: ReactNode }) {
  const { storeStatus } = useSync();
  const lists = useLists();

  // undefined on the very first render → status 'checking'.
  const locks = useLiveQuery(() => readLocks(), []);

  // Lock row ids opened this session (APP_LOCK_ID and/or list ids). In-memory
  // only — the whole point; see the header.
  const [unlockedIds, setUnlockedIds] = useState<ReadonlySet<string>>(new Set());

  const listLockRows = useMemo(() => {
    const rows = new Map<string, LockRecord>();
    for (const lock of locks ?? []) if (lock.kind === 'list') rows.set(lock.id, lock);
    return rows;
  }, [locks]);

  // Orphan sweep (the old client's cleanUpLocks): list deletion SYNCS from other
  // devices while locks are device-local, so a lock can outlive its list. Guarded
  // to a ready store with a resolved, non-empty tree — readLists always includes
  // the system lists once resolved, so an empty tree means "still loading", and
  // sweeping then would wrongly drop every list lock.
  useEffect(() => {
    if (storeStatus !== 'ready' || locks === undefined || lists.length === 0) return;
    const listIds = new Set(flattenTree(lists).map((node) => node.item.id));
    const missing = (locks ?? []).filter((l) => l.kind === 'list' && !listIds.has(l.id));
    if (missing.length === 0) return;
    // A list this device could not open is absent here, not deleted: its lock is the only
    // thing keeping its links behind a password once the list heals (the recheck makes
    // that likely), so a lock is dropped only for a list that is not in the unreadable
    // record either.
    let cancelled = false;
    void deviceUnreadablePathSet()
      .then((unreadable) => {
        if (cancelled) return;
        const orphans = missing.filter((l) => !unreadable.has(pathFromId(l.id, LISTS_PREFIX)));
        return Promise.all(orphans.map((l) => deleteLock(l.id)));
      })
      .catch(() => {
        // Best-effort; the rows are invisible in the UI either way and the next
        // lists change retries.
      });
    return () => {
      cancelled = true;
    };
  }, [storeStatus, locks, lists]);

  // Auto-relock: with no input in this tab for AUTO_RELOCK_AFTER_MS, drop EVERY session
  // unlock, as expo does on return from the background. Each tab has its own clock, as it
  // has its own unlocks. Listening only while something is open, so the clock starts at
  // the unlock and a tab with no lock pays nothing.
  //
  // A timestamp, never one long timer: a hidden tab's timers are throttled and a sleeping
  // computer's don't run. The interval still runs in a HIDDEN tab, on purpose — it is
  // what locks the tab before the person is back, since a browser shows the last painted
  // frame before any code here runs. The two events are for a tab the browser froze.
  //
  // ⚠ Input asks whether the time is up BEFORE it resets the clock. The first key after
  // a laptop wakes can come ahead of the interval, and resetting first would keep an
  // hours-old unlock open.
  const anyUnlocked = unlockedIds.size > 0;
  useEffect(() => {
    if (!anyUnlocked) return;
    let lastInputAt = Date.now();
    const relockIfIdle = (): boolean => {
      if (Date.now() - lastInputAt < AUTO_RELOCK_AFTER_MS) return false;
      // Committed before this handler returns, so a tab coming back paints the lock
      // rather than one more frame of the links.
      flushSync(() => setUnlockedIds((prev) => (prev.size === 0 ? prev : new Set())));
      return true;
    };
    const offTabInput = onTabInput((event) => {
      if (!relockIfIdle()) {
        lastInputAt = Date.now();
        return;
      }
      // The key that locks does nothing else. The pane has focus by now, so the browser
      // would type it into the masked password field, and the right password after it is
      // refused. Stopped as well, so it can't act on the app that has just been hidden.
      if (event.type === 'keydown') {
        event.preventDefault();
        event.stopPropagation();
      }
    });
    const timer = setInterval(relockIfIdle, AUTO_RELOCK_CHECK_MS);
    document.addEventListener('visibilitychange', relockIfIdle);
    window.addEventListener('pageshow', relockIfIdle);
    return () => {
      offTabInput();
      clearInterval(timer);
      document.removeEventListener('visibilitychange', relockIfIdle);
      window.removeEventListener('pageshow', relockIfIdle);
    };
  }, [anyUnlocked]);

  const coverage = useMemo(
    () => computeCoverage(lists, listLockRows, unlockedIds),
    [lists, listLockRows, unlockedIds],
  );

  const listLocks = useMemo(() => {
    const infos = new Map<string, ListLockInfo>();
    for (const [id, row] of listLockRows) {
      infos.set(id, { locked: !unlockedIds.has(id), hideList: row.hideList ?? false });
    }
    return infos;
  }, [listLockRows, unlockedIds]);

  const appLockRow = locks?.find((l) => l.kind === 'app');
  const appLockExists = appLockRow !== undefined;
  const appLockUnlocked = appLockRow === undefined || unlockedIds.has(appLockRow.id);

  const markUnlocked = useCallback((id: string) => {
    setUnlockedIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const markLocked = useCallback((id: string) => {
    setUnlockedIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  // Verify a password against one lock row and open it on a match. Reads the row
  // fresh from Dexie (not the liveQuery snapshot) so a just-written lock is
  // always verifiable.
  const unlock = useCallback(
    async (lockId: string, password: string): Promise<boolean> => {
      const row = (await readLocks()).find((l) => l.id === lockId);
      if (row === undefined) return false;
      const ok = await verifyLockPassword(password, row);
      if (ok) markUnlocked(lockId);
      return ok;
    },
    [markUnlocked],
  );

  const unlockApp = useCallback((password: string) => unlock(APP_LOCK_ID, password), [unlock]);

  const unlockList = useCallback(
    async (listId: string, password: string) => {
      // Two locks can gate one list — its OWN row and a locked ancestor's (the
      // covering lock). Try the own row first, then the covering one, so the
      // password opens whichever it belongs to: settings' per-row "Unlock…"
      // matches the row it names, and the main pane's prompt opens the outer
      // door (unlocking an inner one next recompute, if there is one).
      const candidates = [listId];
      const covering = coverage.coveringLockIds.get(listId);
      if (covering !== undefined && covering !== listId) candidates.push(covering);
      for (const lockId of candidates) {
        if (await unlock(lockId, password)) return true;
      }
      return false;
    },
    [coverage, unlock],
  );

  const isListLocked = useCallback(
    (listId: string) => coverage.lockedListIds.has(listId),
    [coverage],
  );

  const setAppLock = useCallback(
    async (password: string) => {
      const verifier = await createLockVerifier(password);
      await putLock({ id: APP_LOCK_ID, kind: 'app', ...verifier });
      markUnlocked(APP_LOCK_ID);
    },
    [markUnlocked],
  );

  const removeAppLock = useCallback(async (password: string): Promise<boolean> => {
    const row = (await readLocks()).find((l) => l.id === APP_LOCK_ID);
    if (row === undefined) return true; // already gone
    if (!(await verifyLockPassword(password, row))) return false;
    // No markLocked here, on purpose. The row and the session unlock are two
    // stores that land at different times — the unlock is React state, the row
    // is a live read that re-runs a beat after the delete — so dropping the
    // unlock now leaves one commit that says "lock exists, not unlocked", and
    // AppLockGate puts the lock pane up over the Settings screen that just
    // removed it. The id left behind is inert: with no row, the app lock reads
    // unlocked whatever the set holds, and setAppLock marks it unlocked anyway.
    await deleteLock(APP_LOCK_ID);
    return true;
  }, []);

  const addListLock = useCallback(
    async (listId: string, password: string, opts: { hideList: boolean }) => {
      // The lock table keys list locks by list id beside the app lock's row, so
      // a list at APP_LOCK_ID would be a put over the app lock. The read edge
      // hands no list that id (RESERVED_LIST_IDS, @stxapps/shared), so this
      // only stops a caller that got one some other way.
      if (listId === APP_LOCK_ID) throw new Error('addListLock: reserved list id');
      const verifier = await createLockVerifier(password);
      await putLock({ id: listId, kind: 'list', ...verifier, hideList: opts.hideList });
      // Drop any stale unlock from an earlier lock on the same list this
      // session — a fresh lock engages immediately.
      markLocked(listId);
    },
    [markLocked],
  );

  const removeListLock = useCallback(async (listId: string, password: string): Promise<boolean> => {
    const row = (await readLocks()).find((l) => l.id === listId && l.kind === 'list');
    if (row === undefined) return true; // already gone
    if (!(await verifyLockPassword(password, row))) return false;
    // No markLocked, for removeAppLock's reason: dropped now, a list unlocked
    // this session reads as locked until the live read catches up, and its links
    // leave every query and come back. The stale id is inert — coverage only
    // consults it for rows that exist — and addListLock drops it on a re-lock.
    await deleteLock(listId);
    return true;
  }, []);

  // Re-lock without a password: just drop the session unlock (markLocked no-ops
  // when the id isn't currently unlocked, so these are safe to call any time).
  const lockApp = useCallback(() => markLocked(APP_LOCK_ID), [markLocked]);
  const lockList = useCallback((listId: string) => markLocked(listId), [markLocked]);

  const value = useMemo<Locks & LockMutations>(
    () => ({
      status: locks === undefined ? 'checking' : 'ready',
      appLock: { exists: appLockExists, unlocked: appLockUnlocked },
      lockedListIds: coverage.lockedListIds,
      hiddenListIds: coverage.hiddenListIds,
      listLocks,
      isListLocked,
      unlockApp,
      unlockList,
      setAppLock,
      removeAppLock,
      addListLock,
      removeListLock,
      lockApp,
      lockList,
    }),
    [
      locks,
      appLockExists,
      appLockUnlocked,
      coverage,
      listLocks,
      isListLocked,
      unlockApp,
      unlockList,
      setAppLock,
      removeAppLock,
      addListLock,
      removeListLock,
      lockApp,
      lockList,
    ],
  );

  return <LockContext.Provider value={value}>{children}</LockContext.Provider>;
}

function useLockContext(): Locks & LockMutations {
  const value = useContext(LockContext);
  if (!value) throw new Error('useLocks must be used within a LockProvider');
  return value;
}

export function useLocks(): Locks {
  return useLockContext();
}

export function useLockMutations(): LockMutations {
  return useLockContext();
}

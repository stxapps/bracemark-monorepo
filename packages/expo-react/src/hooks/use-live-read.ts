// The composite-read reactivity primitive — this platform's stand-in for
// Dexie's liveQuery (web) for reads that drizzle's own `useLiveQuery` can't
// serve: that hook subscribes ONE drizzle query builder, while the read layer's
// entry points (readLinks, readLists, use-settings' pair) each run SEVERAL
// statements and JS post-passes. So instead of tracking touched ranges, this
// re-runs the whole read whenever the underlying tables change — expo-sqlite's
// addDatabaseChangeListener (the connection opens with enableChangeListener —
// db.ts) reports every row change, coarse-grained by table.
//
// Coarseness is fine at this scale: the reads are cheap (SQLite is sync + local,
// decode is memoized via the shared decode-cache), and web's read edge already
// tolerates the same over-firing (any `items` write re-runs every querier; its
// use-links builds a content signature precisely because re-runs often return
// identical content).
//
// Contract, matching dexie-react-hooks' useLiveQuery where it matters to
// callers: `undefined` until the first read resolves, and a STALE value for one
// beat after `deps` change (the new read replaces it when it lands — use-links
// relies on exactly this to tell a stale page from a fresh one via the echoed
// page identity). A failed re-read keeps the last good value: a transient read
// error must not blank a rendered screen; the next change event retries.
//
// During a bulk write (holdLiveReads, data/live-read-invalidation.ts) a change
// only marks the read as having missed one, and the hold's next flush re-runs
// it. The first read and a deps change are never held: a screen that mounts
// mid-import must not sit blank until the import ends.
//
// Under a paused LiveReadPause (contexts/live-read-pause.tsx), which marks a
// screen nobody can see, a change is noted the same way. A hold flush skips a
// paused read, and the read re-runs when the pause lifts.
//
// THE STALE BEAT IS THE CALLER'S TO HANDLE, and there are two ways. use-links
// echoes its page identity through the read and compares. A caller keyed by ONE
// value, whose result means nothing under any other key, takes
// `useKeyedLiveRead` at the bottom of this file instead — which is every hook a
// FlashList-recycled row calls with a per-row key (use-favicon-uri,
// use-image-file-uri). A recycled row is not remounted: the same instance is
// handed the next link, so its held value belongs to the PREVIOUS one, and
// nothing in a row's render says so.

import { useEffect, useRef, useState } from 'react';
import { addDatabaseChangeListener } from 'expo-sqlite';

import { useLiveReadPaused } from '../contexts/live-read-pause';
import { DB_NAME } from '../data/db';
import {
  liveReadsHeld,
  subscribeToHeldFlushes,
  subscribeToLiveReadInvalidations,
} from '../data/live-read-invalidation';

export function useLiveRead<T>(
  read: () => Promise<T>,
  // Re-run keys, spread into the effect deps like dexie's useLiveQuery: the
  // caller lists what its querier closes over (query, limit, …).
  deps: readonly unknown[],
  // The tables whose changes re-run the read. Callers name what they touch
  // (e.g. ['items', 'item_tag_ids']) so an unrelated table's churn (pending_ops
  // during a sync drain) doesn't re-fire every read on screen.
  tables: readonly string[],
  // When a re-run's result `equals` the value held, the held value stays, and
  // with it the identity everything downstream memoizes on: no re-render of the
  // caller, no rebuilt tree, no new name map handed to every mounted row. The
  // table-level change signal can't say WHICH row moved, so most re-runs of a
  // small read (lists, tags, settings) answer exactly what they answered before,
  // and the writes behind them are constant after a fresh sign-in: a pull, each
  // preview image landing (markItemDataFile), each extraction. Without this,
  // every one of those writes re-rendered the links screen's rows, its sidebar
  // and its topbar, which is what a first scroll on a phone stalled on
  // (docs/client-queries.md, _the expo port_, **a re-run that changed nothing
  // keeps its identity**). Not tracked, like `read`: pass a module-level function.
  equals?: (held: T, next: T) => boolean,
): T | undefined {
  const [value, setValue] = useState<T | undefined>(undefined);
  // The value last handed to setValue, for `equals` (set only there, so it is
  // always what the state holds or is about to).
  const heldRef = useRef<T | undefined>(undefined);
  const paused = useLiveReadPaused();
  // Read by the listeners, which outlive the render that set it.
  const pausedRef = useRef(paused);
  // The current effect's `resume`, for the pause effect below to call.
  const resumeRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    let alive = true;
    let running = false;
    let dirty = false;
    // A change that landed while live reads were held or paused (see the header).
    let missed = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    // Serialized re-run: one read in flight at a time; events landing meanwhile
    // set `dirty`, and the loop runs once more — so a burst (every row of a
    // sync-cycle transaction fires its own event) coalesces into at most one
    // trailing read.
    const run = async () => {
      if (running) {
        dirty = true;
        return;
      }
      running = true;
      try {
        do {
          dirty = false;
          try {
            const result = await read();
            if (!alive) return;
            // Compared against the ref, not inside an updater: an updater that
            // returns the held value still renders the caller once whenever React
            // can't bail out eagerly, and this skips the update outright.
            const held = heldRef.current;
            if (held !== undefined && equals !== undefined && equals(held, result)) continue;
            heldRef.current = result;
            setValue(result);
          } catch {
            // Keep the last good value (see the header); the next event retries.
          }
        } while (alive && dirty);
      } finally {
        running = false;
      }
    };

    void run();

    const scheduleRun = () => {
      // Defer to a macrotask so the many per-row events of one transaction,
      // or one explicit multi-table invalidation, batch into a single re-run.
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void run();
      }, 0);
    };

    const onChange = () => {
      if (liveReadsHeld() || pausedRef.current) {
        missed = true;
        return;
      }
      scheduleRun();
    };
    // Re-run a read that missed a change: on a hold's flush, which fires while the
    // hold is still taken, and when the pause lifts, even mid-hold, because the
    // screen is being revealed. Never while paused.
    const resume = () => {
      if (!missed || pausedRef.current) return;
      missed = false;
      scheduleRun();
    };
    resumeRef.current = resume;

    const subscription = addDatabaseChangeListener((event) => {
      // `databaseName` is SQLite's attached-schema name (`main` for the
      // connection opened in db.ts), NOT the database filename. Filtering that
      // field against DB_NAME drops every real native event. The absolute file
      // path is the event field that identifies which open database changed.
      if (!event.databaseFilePath.endsWith(`/${DB_NAME}`)) return;
      if (!tables.includes(event.tableName)) return;
      onChange();
    });
    // sqlite3_update_hook deliberately skips whole-table deletes that SQLite
    // services with its truncate optimization. Those writers explicitly
    // invalidate here after committing rather than forcing a potentially huge
    // library wipe through the slower row-by-row delete path.
    const unsubscribeFromExplicitInvalidations = subscribeToLiveReadInvalidations(
      (changedTables) => {
        if (changedTables.some((table) => tables.includes(table))) onChange();
      },
    );
    const unsubscribeFromHeldFlushes = subscribeToHeldFlushes(resume);

    return () => {
      alive = false;
      subscription.remove();
      unsubscribeFromExplicitInvalidations();
      unsubscribeFromHeldFlushes();
      if (resumeRef.current === resume) resumeRef.current = null;
      if (timer !== null) clearTimeout(timer);
    };
    // The caller-supplied keys ARE the dependency list (dexie's useLiveQuery
    // contract); `read`/`tables` identities are deliberately not tracked so
    // callers can pass inline literals without memoizing them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);

  useEffect(() => {
    pausedRef.current = paused;
    if (!paused) resumeRef.current?.();
  }, [paused]);

  return value;
}

// useLiveRead for a read keyed by one value, WITHOUT the stale beat: after `key`
// changes this reports `undefined` — the same "read in flight" a first mount
// reports — until the read for the NEW key lands. The read echoes the key it
// ran for and a mismatch is dropped here, which is use-links' echoed page
// identity done once for the per-key callers.
//
// The specimen is use-favicon-uri, which held the previous host's `ok` verdict
// for that beat and derived the NEW host's file path from it: a row recycled
// from an icon'd host onto an icon-less one handed expo-image a path with no
// file behind it, on every such recycle, with nothing to show for it but a
// failed load in the device log.
//
// So a caller keeps the two sentinels it already has — `undefined` in flight,
// its own `null` for resolved-empty — and neither can be the previous key's.
// One consequence to hold onto: a read that FAILS after a key change stays "in
// flight" (useLiveRead keeps its last good value, which is the old key's, and
// that is dropped here) until the next change event retries it.
export function useKeyedLiveRead<K, T>(
  key: K,
  read: (key: K) => Promise<T>,
  tables: readonly string[],
): T | undefined {
  const live = useLiveRead(async () => ({ key, value: await read(key) }), [key], tables);
  return live !== undefined && Object.is(live.key, key) ? live.value : undefined;
}

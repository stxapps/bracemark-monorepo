'use client';

// Finishing a key change on this device: whether there is a copy to finish, how far it is,
// and running it (docs/cryptography.md, _rotating the DEK_). Both apps' DataMoveProvider
// call this and pass in a DataMoveDevice; the copy itself is @stxapps/shared's
// runDataMove.
//
// WHO STARTS IT. A device where someone changed the keys, or pressed Continue, goes on by
// itself after a reload or a relaunch: the session record says so (`started`). Any other
// device shows a button, never an automatic start. It may be on mobile data, and the
// first device may be working on it right now.
//
// Nothing here is a record of progress. The server holds the only one, so a run can stop
// at any line and any device can start another.

import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { focusManager, onlineManager } from '@tanstack/react-query';

import {
  type ApiClient,
  createProgressCoalescer,
  createSyncRetryScheduler,
  type DataMoveDeps,
  type DataMoveMoving,
  type DataMoveProgress,
  type DataMoveResult,
  dataMoveStatusEndpoint,
  isTransientSyncFailure,
  needsUpdateToMove,
} from '@stxapps/shared';

// How often a device on screen asks how far the copy is. It is what a device that only
// waits learns the end from, so it is a good deal shorter than the sync timer's tail.
export const DATA_MOVE_POLL_MS = 30_000;

type RunOptions = Pick<DataMoveDeps, 'acceptUnreadable' | 'retryUnreadable'>;
type SealedPreviousDataKey = NonNullable<DataMoveMoving['previousDataKey']>;

/** What the runner needs from a platform. */
export interface DataMoveDevice {
  /** The signed-in account, or null when its session can't be used. */
  username: string | null;
  /** Whether the api refuses to sync because a copy isn't finished. */
  moving: boolean;
  /** The session as it is now, and what its record says about the copy. */
  session: () => { generation: string; holdsKey: boolean; started: boolean } | null;
  /** A client bound to that session. */
  api: () => ApiClient;
  /** Record that this device was chosen. */
  choose: (generation: string) => Promise<unknown>;
  /** Open the old key with the account's password, keep it, and record the choice. */
  unlock: (password: string, sealed: SealedPreviousDataKey) => Promise<void>;
  /** One run of the mover, alone on this device. */
  run: (
    options: RunOptions & Pick<DataMoveDeps, 'onProgress' | 'signal'>,
  ) => Promise<DataMoveResult>;
  /** The copy is over: drop the old key. */
  forget: (generation: string) => Promise<unknown>;
  /** Start syncing again. */
  resync: () => void;
}

export type DataMoveRun =
  | 'off'
  | 'running'
  // It failed in a way that may clear by itself, and is waiting to go on.
  | 'waiting'
  | 'failed'
  // The library holds a file this version of the app can't read. An update fixes that.
  | 'update'
  // Everything else is copied, and these files can't be opened. A person decides.
  | 'unreadable';

export interface DataMove {
  /** Whether there is a copy to show. */
  moving: boolean;
  /** Null until the api has answered. */
  status: DataMoveMoving | null;
  /** This device's own count, only while it is running. */
  progress: DataMoveProgress | null;
  run: DataMoveRun;
  /** How many files couldn't be opened, when `run` is `unreadable`. */
  unreadable: number;
  /** The old key isn't on this device, so Continue has to ask for the password. */
  needsPassword: boolean;
  continueHere: () => void;
  unlock: (password: string) => Promise<void>;
  retryUnreadable: () => void;
  openWithoutUnreadable: () => void;
}

interface Task {
  stop: () => void;
  wake: () => void;
}

export function useDataMoveRunner(device: DataMoveDevice): DataMove {
  const { username, moving } = device;
  const deviceRef = useRef(device);
  useEffect(() => {
    deviceRef.current = device;
  });

  const [status, setStatus] = useState<DataMoveMoving | null>(null);
  const [progress, setProgress] = useState<DataMoveProgress | null>(null);
  const [run, setRun] = useState<DataMoveRun>('off');
  const [unreadable, setUnreadable] = useState(0);
  // Over, but sync hasn't come back yet: nothing is left to show.
  const [over, setOver] = useState(false);
  // The session record isn't React state, so a change this hook makes to it says so.
  const [, recordChanged] = useReducer((n: number) => n + 1, 0);
  const taskRef = useRef<Task | null>(null);
  // A run ended with something only a person can answer. The next poll must not start
  // another over the question.
  const parkedRef = useRef(false);

  const holdsKey = device.session()?.holdsKey ?? false;
  // A key with nothing refused is a copy another device finished while this one was
  // closed. It is asked about once more before the key goes.
  const watching = username !== null && (moving || holdsKey);

  const stopRun = useCallback(() => {
    taskRef.current?.stop();
    taskRef.current = null;
  }, []);

  const finish = useCallback(
    async (generation: string) => {
      stopRun();
      setOver(true);
      setRun('off');
      await deviceRef.current.forget(generation).catch(() => undefined);
      recordChanged();
      if (deviceRef.current.moving) deviceRef.current.resync();
    },
    [stopRun],
  );

  const startRun = useCallback(
    (options: RunOptions = {}) => {
      if (taskRef.current) return;
      parkedRef.current = false;
      const abort = new AbortController();
      const report = createProgressCoalescer<DataMoveProgress>(setProgress);
      let next = options;
      let latest: Promise<DataMoveResult> | undefined;

      const attempt = () => {
        const session = deviceRef.current.session();
        if (!session) return;
        setRun('running');
        const current = deviceRef.current.run({
          ...next,
          signal: abort.signal,
          onProgress: report.report,
        });
        // Another chance is given once, not on every retry of the run.
        next = { ...next, retryUnreadable: false };
        latest = current;
        retries.watch(current);
        current.then(
          (result) => {
            if (abort.signal.aborted) return;
            if (result.result === 'open') {
              void finish(session.generation);
              return;
            }
            stopRun();
            parkedRef.current = true;
            setUnreadable(result.count);
            setRun('unreadable');
          },
          (err: unknown) => {
            // A retry can already be running (createSyncRetryScheduler, `run`).
            if (abort.signal.aborted || current !== latest) return;
            if (isTransientSyncFailure(err)) {
              setRun('waiting');
              return;
            }
            stopRun();
            parkedRef.current = true;
            setRun(needsUpdateToMove(err) ? 'update' : 'failed');
          },
        );
      };
      const retries = createSyncRetryScheduler({ run: attempt });
      taskRef.current = {
        stop: () => {
          abort.abort();
          retries.dispose();
          report.cancel();
          setProgress(null);
        },
        wake: () => retries.wake('online'),
      };
      attempt();
    },
    [finish, stopRun],
  );

  useEffect(() => {
    if (!watching) return;
    let live = true;
    let asking = false;
    const ask = async () => {
      const { session: read, api } = deviceRef.current;
      const session = read();
      if (!session || asking || !focusManager.isFocused()) return;
      asking = true;
      try {
        const answer = await api().call(dataMoveStatusEndpoint, {});
        if (!live) return;
        if (answer.state === 'open') {
          await finish(session.generation);
          return;
        }
        setStatus(answer);
        const now = read();
        if (now?.started && now.holdsKey && !parkedRef.current) startRun();
      } catch {
        // Offline, or a server that can't say. The next tick asks again.
      } finally {
        asking = false;
      }
    };
    void ask();
    const timer = setInterval(() => void ask(), DATA_MOVE_POLL_MS);
    const offFocus = focusManager.subscribe(() => void ask());
    const offOnline = onlineManager.subscribe((online) => {
      if (!online) return;
      void ask();
      taskRef.current?.wake();
    });
    return () => {
      live = false;
      clearInterval(timer);
      offFocus();
      offOnline();
      stopRun();
      parkedRef.current = false;
      setStatus(null);
      setRun('off');
      setOver(false);
    };
  }, [username, watching, finish, startRun, stopRun]);

  const continueHere = useCallback(() => {
    const session = deviceRef.current.session();
    if (!session) return;
    stopRun();
    startRun();
    // Kept for the next launch only, so a failed write costs a press, not this run.
    void deviceRef.current.choose(session.generation).catch(() => undefined);
  }, [startRun, stopRun]);

  const sealed = status?.previousDataKey;
  const unlock = useCallback(
    async (password: string) => {
      if (!sealed) throw new Error('The old key isn’t available');
      await deviceRef.current.unlock(password, sealed);
      recordChanged();
      stopRun();
      startRun();
    },
    [sealed, startRun, stopRun],
  );

  const retryUnreadable = useCallback(() => {
    stopRun();
    startRun({ retryUnreadable: true });
  }, [startRun, stopRun]);

  const openWithoutUnreadable = useCallback(() => {
    stopRun();
    startRun({ acceptUnreadable: unreadable });
  }, [startRun, stopRun, unreadable]);

  return {
    moving: moving && !over,
    status,
    progress,
    run,
    unreadable,
    needsPassword: !holdsKey,
    continueHere,
    unlock,
    retryUnreadable,
    openWithoutUnreadable,
  };
}

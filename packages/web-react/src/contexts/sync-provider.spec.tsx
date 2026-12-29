/**
 * @jest-environment jsdom
 */
// The two ways to kick a cycle, and the one thing that tells them apart. A local
// edit (`requestSync`) bumps `localWriteNonce`, so the read edge applies this
// device's own change at once; a user's Sync (`syncNow`) must NOT, because what it
// brings in is another device's writes, which an engaged list stages behind the
// refresh pill. Routed through requestSync, a press while scrolled shifted every
// row under the reader — e2e SYNC-REFRESH-PILL-WEB-001 is the painted proof, this
// is the rule.

import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';

import {
  ApiError,
  ApiTimeoutError,
  INITIAL_SYNC_RETRY_DELAYS_MS,
  SYNC_ERROR,
  SYNC_POLL_IDLE_MS,
  SYNC_POLL_MS,
  SYNC_RETRY_DELAYS_MS,
  SYNC_RETRY_JITTER,
  SYNC_STALE_AFTER_MS,
} from '@stxapps/shared';

import { SyncProvider, useSync } from './sync-provider';

const mockRunIncrementalSync = jest.fn((_deps: unknown) =>
  Promise.resolve({ blocked: false, blockedCount: 0 }),
);

let mockSessionState: 'active' | 'expired' = 'active';
jest.mock('./auth-provider', () => ({
  useAuth: () => ({ username: 'alice', status: 'authenticated', sessionState: mockSessionState }),
}));
// One client for the provider's lifetime: it is an effect dependency, and a new
// object per render would re-run the effect forever. A bound client only records
// the record it was bound to.
const mockApi = { withSession: (session: unknown) => ({ boundTo: session }) };
jest.mock('@stxapps/react', () => ({
  ...jest.requireActual('@stxapps/react'),
  useApiClient: () => mockApi,
}));
const ALICE = { username: 'alice', token: 'tok-1', generation: 'gen-1', encryptionKey: {} };
let mockSession: { username: string } | null = ALICE;
jest.mock('../data/session-store', () => ({ getSession: () => mockSession }));
let mockFirstSyncDone = true;
const mockClaim = jest.fn((_username: string) => Promise.resolve());
const mockRunInitialSync = jest.fn((_deps: unknown) => Promise.resolve());
jest.mock('../data/sync-store', () => ({
  claimIfStillSignedIn: (username: string) => mockClaim(username),
  isFirstSyncDone: () => Promise.resolve(mockFirstSyncDone),
}));
jest.mock('../sync/engine', () => ({
  runIncrementalSync: (deps: unknown) => mockRunIncrementalSync(deps),
  runInitialSync: (deps: unknown) => mockRunInitialSync(deps),
}));

const wrapper = ({ children }: { children: ReactNode }) => <SyncProvider>{children}</SyncProvider>;

async function readySync() {
  const hook = renderHook(() => useSync(), { wrapper });
  // Reaching 'ready' kicks one cycle of its own; start counting after it.
  await waitFor(() => expect(hook.result.current.storeStatus).toBe('ready'));
  await waitFor(() => expect(hook.result.current.bgSyncStatus).toBe('idle'));
  mockRunIncrementalSync.mockClear();
  return hook;
}

beforeEach(() => {
  mockClaim.mockClear();
  mockRunInitialSync.mockClear();
  mockRunIncrementalSync.mockClear();
  mockSessionState = 'active';
  mockFirstSyncDone = true;
  mockSession = ALICE;
});

// The app's after-cycle work (the engine's SyncDeps.afterCycle) rides on every cycle's
// deps, bound to the account the cycle runs as — and only where the app passed one:
// the provider must never default a judgment by absence onto a client.
describe('afterCycle', () => {
  const depsOfLastCycle = () =>
    mockRunIncrementalSync.mock.calls.at(-1)?.[0] as { afterCycle?: () => Promise<boolean> };

  it('is absent from the deps when the app passes none', async () => {
    const { result } = await readySync();
    act(() => result.current.syncNow());

    expect(depsOfLastCycle()).not.toHaveProperty('afterCycle');
    await waitFor(() => expect(result.current.bgSyncStatus).toBe('idle'));
  });

  it('is handed to the engine bound to the cycle’s account', async () => {
    const afterCycle = jest.fn((_username: string) => Promise.resolve(true));
    const { result } = renderHook(() => useSync(), {
      wrapper: ({ children }: { children: ReactNode }) => (
        <SyncProvider afterCycle={afterCycle}>{children}</SyncProvider>
      ),
    });
    await waitFor(() => expect(result.current.bgSyncStatus).toBe('idle'));
    await waitFor(() => expect(mockRunIncrementalSync).toHaveBeenCalled());

    await expect(depsOfLastCycle().afterCycle?.()).resolves.toBe(true);
    expect(afterCycle).toHaveBeenCalledWith('alice');
  });
});

it('marks a local write for requestSync', async () => {
  const { result } = await readySync();
  const before = result.current.localWriteNonce;
  act(() => result.current.requestSync());
  expect(result.current.localWriteNonce).toBe(before + 1);
  expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(result.current.bgSyncStatus).toBe('idle'));
});

it('runs the same cycle for syncNow without marking a local write', async () => {
  const { result } = await readySync();
  const before = result.current.localWriteNonce;
  act(() => result.current.syncNow());
  expect(result.current.localWriteNonce).toBe(before);
  expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(result.current.bgSyncStatus).toBe('idle'));
});

// The sign-out flow's cycle (docs/data-lifecycle.md, _the press, and the wait_): it
// syncs before it asks about unsynced changes, then re-reads the queue. So the promise
// has to last exactly as long as the cycle — one that settled early would have the flow
// count a queue the push had not reached yet, and ask about changes that were a moment
// from being saved — and it must not reject, because offline is the ordinary reason the
// queue is not empty.
describe('syncAndWait', () => {
  it('settles when the cycle does, and not before', async () => {
    const { result } = await readySync();
    let finish!: () => void;
    mockRunIncrementalSync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ blocked: false, blockedCount: 0 });
        }),
    );
    const before = result.current.localWriteNonce;
    let settled = false;

    let wait!: Promise<void>;
    act(() => {
      wait = result.current.syncAndWait().then(() => {
        settled = true;
      });
    });
    await act(async () => undefined);

    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    // Not a local edit, so nothing for the read edge to promote.
    expect(result.current.localWriteNonce).toBe(before);

    await act(async () => {
      finish();
      await wait;
    });

    expect(settled).toBe(true);
    expect(result.current.bgSyncStatus).toBe('idle');
  });

  it('settles on a failed cycle without rejecting, and leaves the failure on the indicator', async () => {
    const { result } = await readySync();
    mockRunIncrementalSync.mockImplementationOnce(() => Promise.reject(new Error('offline')));

    await act(async () => {
      await expect(result.current.syncAndWait()).resolves.toBeUndefined();
    });

    expect(result.current.bgSyncStatus).toBe('error');
    expect(result.current.lastError).toBe('offline');
  });
});

// A first sync's writes are fenced on the account's ownership row, and a session
// adopted by an older build may have none. The claim is made here, just before the
// pull, and never at startup — where it would wait on the data store.
it('claims the account before a first sync, and only then', async () => {
  mockFirstSyncDone = false;
  const { result } = renderHook(() => useSync(), { wrapper });

  await waitFor(() => expect(result.current.storeStatus).toBe('ready'));
  expect(mockClaim).toHaveBeenCalledWith('alice');
  const [claimed] = mockClaim.mock.invocationCallOrder;
  const [pulled] = mockRunInitialSync.mock.invocationCallOrder;
  expect(claimed).toBeLessThan(pulled);
});

it('claims nothing for a store whose first sync is done', async () => {
  await readySync();

  expect(mockClaim).not.toHaveBeenCalled();
});

// An EXPIRED session (docs/sessions.md): the library stays usable, but the engine
// schedules nothing — a cycle could only earn the same `session_expired` — and the
// indicator says 'paused', not 'error' (nothing failed) and not 'idle' (nothing syncs).
describe('while the session is expired', () => {
  beforeEach(() => {
    mockSessionState = 'expired';
  });

  it('keeps the store open and runs no cycle, not even for a local write', async () => {
    const { result } = renderHook(() => useSync(), { wrapper });

    await waitFor(() => expect(result.current.storeStatus).toBe('ready'));
    expect(result.current.bgSyncStatus).toBe('paused');
    act(() => result.current.requestSync());
    act(() => result.current.syncNow());

    expect(mockRunIncrementalSync).not.toHaveBeenCalled();
    // The edit is still marked, so the read edge shows it at once.
    expect(result.current.localWriteNonce).toBe(1);
  });

  // Nothing to wait for: the sign-out flow goes straight on to the question.
  it('settles syncAndWait at once, with no cycle', async () => {
    const { result } = renderHook(() => useSync(), { wrapper });
    await waitFor(() => expect(result.current.storeStatus).toBe('ready'));

    await expect(result.current.syncAndWait()).resolves.toBeUndefined();

    expect(mockRunIncrementalSync).not.toHaveBeenCalled();
  });

  // The one thing a pause can't give: a first sync that never finished. That store is
  // incomplete, so the gate stays closed and says what will finish it.
  it('holds the gate on a first sync that never finished', async () => {
    mockFirstSyncDone = false;
    const { result } = renderHook(() => useSync(), { wrapper });

    await waitFor(() => expect(result.current.storeStatus).toBe('error'));
    expect(result.current.lastError).toMatch(/sign/i);
    expect(mockRunIncrementalSync).not.toHaveBeenCalled();
  });
});

it.each(['resolve', 'reject'] as const)(
  'keeps sync paused when the old active cycle later %ss',
  async (settlement) => {
    let resolve!: (value: { blocked: boolean; blockedCount: number }) => void;
    let reject!: (error: Error) => void;
    mockRunIncrementalSync.mockImplementationOnce(
      () =>
        new Promise((yes, no) => {
          resolve = yes;
          reject = no;
        }),
    );
    const { result, rerender } = renderHook(() => useSync(), { wrapper });
    await waitFor(() => expect(result.current.bgSyncStatus).toBe('syncing'));

    mockSessionState = 'expired';
    rerender();
    await waitFor(() => expect(result.current.bgSyncStatus).toBe('paused'));
    await act(async () => {
      if (settlement === 'resolve') resolve({ blocked: false, blockedCount: 0 });
      else reject(new Error('the old request failed'));
    });

    expect(result.current.bgSyncStatus).toBe('paused');
    expect(result.current.storeStatus).toBe('ready');
    expect(result.current.lastError).toBeNull();
  },
);

// A cycle's key and token come from ONE record, read when the cycle starts
// (docs/sessions.md, _one record per run_): its requests are bound to that record,
// so a sign-out and the next account's sign-in mid-cycle can't put that account's
// token on the old account's commit.
describe('one record per cycle', () => {
  it('hands the initial pull the record’s key and a client bound to it', async () => {
    mockFirstSyncDone = false;
    const { result } = renderHook(() => useSync(), { wrapper });
    await waitFor(() => expect(result.current.storeStatus).toBe('ready'));

    expect(mockRunInitialSync).toHaveBeenCalledWith(
      expect.objectContaining({ encryptionKey: ALICE.encryptionKey, api: { boundTo: ALICE } }),
    );
  });

  // Per cycle, not per provider run: a resume the provider never saw as a state
  // change (another context's, while this one slept) leaves it `active` with a new
  // token, and the next cycle must send that one.
  it('binds each cycle to the record current when it starts', async () => {
    const { result } = await readySync();
    const resumed = { ...ALICE, token: 'tok-2', generation: 'gen-2', encryptionKey: {} };
    mockSession = resumed;

    act(() => result.current.syncNow());

    expect(mockRunIncrementalSync).toHaveBeenCalledWith(
      expect.objectContaining({ encryptionKey: resumed.encryptionKey, api: { boundTo: resumed } }),
    );
    await waitFor(() => expect(result.current.bgSyncStatus).toBe('idle'));
  });

  it('runs no cycle once the record is another account’s', async () => {
    const { result } = await readySync();
    mockSession = { ...ALICE, username: 'bob' };

    await act(() => result.current.syncAndWait());

    expect(mockRunIncrementalSync).not.toHaveBeenCalled();
  });
});

// L3 and the first sync's own schedule (docs/local-first-sync.md, _retrying a
// failure_). Before them a cycle that failed waited for the next edit, a press or a
// launch: an import that failed one op of 22,972 stalled until someone noticed.
// What fires a retry is shared (@stxapps/shared sync/retry.ts, which pins the
// schedule); these pin that the provider hands it every cycle and every wake-up.
describe('retrying a failed cycle', () => {
  // The longest a step's wait can be, jitter included.
  const past = (ms: number) => ms * (1 + SYNC_RETRY_JITTER) + 1;
  const LONG_AFTER = past(SYNC_RETRY_DELAYS_MS[SYNC_RETRY_DELAYS_MS.length - 1]) * 2;

  afterEach(() => jest.useRealTimers());

  async function failOnce(result: { current: ReturnType<typeof useSync> }, err: unknown) {
    mockRunIncrementalSync.mockImplementationOnce(() => Promise.reject(err));
    await act(() => result.current.syncAndWait());
    expect(result.current.bgSyncStatus).toBe('error');
  }

  it('starts the next cycle itself after a failure that may clear, and stops at a clean one', async () => {
    const { result } = await readySync();
    jest.useFakeTimers();
    await failOnce(result, new ApiError(503, ''));
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);

    await act(() => jest.advanceTimersByTimeAsync(past(SYNC_RETRY_DELAYS_MS[0])));
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(2);
    expect(result.current.bgSyncStatus).toBe('idle');

    await act(() => jest.advanceTimersByTimeAsync(LONG_AFTER));
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(2);
  });

  // A 400 fails the same way every time: a timer would only repeat it, and its
  // error stays on screen for the person.
  it('waits for a person after a failure no retry can fix', async () => {
    const { result } = await readySync();
    jest.useFakeTimers();
    await failOnce(result, new ApiError(400, ''));

    await act(() => jest.advanceTimersByTimeAsync(LONG_AFTER));
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);
    expect(result.current.bgSyncStatus).toBe('error');
  });

  // The device that was offline for a whole step of the backoff — up to 30 min —
  // should not sit out the rest of it once the network is back.
  it('starts a pending retry as soon as the browser is back online', async () => {
    const { result } = await readySync();
    jest.useFakeTimers();
    await failOnce(result, new TypeError('Failed to fetch'));

    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.bgSyncStatus).toBe('idle'));
  });

  it('starts nothing on coming back online with no retry pending', async () => {
    await readySync();
    await act(async () => {
      window.dispatchEvent(new Event('online'));
    });
    expect(mockRunIncrementalSync).not.toHaveBeenCalled();
  });

  // jsdom pretends to be visual, so the tab reads as visible throughout.
  const backToApp = () => document.dispatchEvent(new Event('visibilitychange'));
  // Coming back to the tab: a cycle the trip away broke, a failure that
  // waited for a person, a library that went stale meanwhile
  // (docs/local-first-sync.md, _retrying a failure_).
  it('retries a cycle that fails just after coming back at once, and never shows the failure', async () => {
    const { result } = await readySync();
    let fail!: (err: unknown) => void;
    let land!: (outcome: { blocked: boolean; blockedCount: number }) => void;
    mockRunIncrementalSync
      .mockImplementationOnce(() => new Promise((_, reject) => void (fail = reject)))
      .mockImplementationOnce(() => new Promise((resolve) => void (land = resolve)));
    act(() => result.current.syncNow());
    await act(async () => {
      backToApp();
    });
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);

    // The broken cycle's failure must not land over the retry it started: on a
    // device that retry is a whole cycle long, all of it under "Sync failed".
    await act(async () => {
      fail(new ApiTimeoutError(60_000));
    });
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(2);
    expect(result.current.bgSyncStatus).toBe('syncing');
    expect(result.current.lastError).toBeNull();

    await act(async () => {
      land({ blocked: false, blockedCount: 0 });
    });
    expect(result.current.bgSyncStatus).toBe('idle');
  });

  // The close guard asks only while staying in the tab would help.
  it.each([
    ['one the timer runs again', new ApiTimeoutError(60_000), true],
    ['one it does not', new ApiError(400, ''), false],
  ])('says whether a failure is %s', async (_name, err, willRetry) => {
    const { result } = await readySync();
    jest.useFakeTimers();
    await failOnce(result, err);
    expect(result.current.bgSyncStatus).toBe('error');
    expect(result.current.syncWillRetry).toBe(willRetry);
  });

  it('re-runs a cycle that failed for good on coming back', async () => {
    const { result } = await readySync();
    jest.useFakeTimers();
    await failOnce(result, new ApiError(400, ''));

    await act(async () => {
      backToApp();
    });
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.bgSyncStatus).toBe('idle'));
  });

  it('syncs on coming back once the last cycle is old enough, and not before', async () => {
    await readySync();
    jest.useFakeTimers();
    await act(async () => {
      backToApp();
    });
    expect(mockRunIncrementalSync).not.toHaveBeenCalled();

    await act(() => jest.advanceTimersByTimeAsync(SYNC_STALE_AFTER_MS));
    await act(async () => {
      backToApp();
    });
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);
  });

  // Another window in front leaves the tab `visible`, so only `focus` says it's back.
  it('syncs when the window is focused again', async () => {
    await readySync();
    jest.useFakeTimers();
    await act(() => jest.advanceTimersByTimeAsync(SYNC_STALE_AFTER_MS));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);
  });

  it('polls while the tab is visible, and not while it is hidden', async () => {
    jest.useFakeTimers(); // before the mount, which starts the poll's timer
    await readySync();
    const visibility = jest.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(() => jest.advanceTimersByTimeAsync(SYNC_POLL_MS * 2));
    expect(mockRunIncrementalSync).not.toHaveBeenCalled();

    visibility.mockReturnValue('visible');
    await act(() => jest.advanceTimersByTimeAsync(SYNC_POLL_MS / 2));
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);
    visibility.mockRestore();
  });

  // A tab left visible in an empty room.
  it.each(['pointerdown', 'keydown', 'wheel'])(
    'stops polling once nobody has touched the tab, and syncs at once on a %s',
    async (type) => {
      jest.useFakeTimers();
      await readySync();
      await act(() => jest.advanceTimersByTimeAsync(SYNC_POLL_IDLE_MS));
      expect(mockRunIncrementalSync).toHaveBeenCalled(); // it did poll until then
      mockRunIncrementalSync.mockClear();
      await act(() => jest.advanceTimersByTimeAsync(SYNC_POLL_MS * 10));
      expect(mockRunIncrementalSync).not.toHaveBeenCalled();

      await act(async () => {
        window.dispatchEvent(new Event(type));
      });
      expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);
      // And polling is back.
      await act(() => jest.advanceTimersByTimeAsync(SYNC_POLL_MS * 1.5));
      expect(mockRunIncrementalSync).toHaveBeenCalledTimes(2);
    },
  );

  it('keeps polling for someone who is using the tab, without a sync per click', async () => {
    jest.useFakeTimers();
    await readySync();
    await act(() => jest.advanceTimersByTimeAsync(SYNC_POLL_IDLE_MS - 1_000));
    mockRunIncrementalSync.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event('pointerdown'));
    });
    expect(mockRunIncrementalSync).not.toHaveBeenCalled();
    await act(() => jest.advanceTimersByTimeAsync(SYNC_POLL_MS * 2));
    expect(mockRunIncrementalSync).toHaveBeenCalled();
  });

  it('leaves no retry behind once the provider is gone', async () => {
    const { result, unmount } = await readySync();
    jest.useFakeTimers();
    await failOnce(result, new ApiError(503, ''));
    unmount();

    await act(() => jest.advanceTimersByTimeAsync(LONG_AFTER));
    expect(mockRunIncrementalSync).toHaveBeenCalledTimes(1);
  });
});

describe('a first sync that failed', () => {
  afterEach(() => jest.useRealTimers());

  it('retries on its own behind a "Retrying…" flag, and opens the gate once one lands', async () => {
    jest.useFakeTimers();
    mockFirstSyncDone = false;
    mockRunInitialSync.mockImplementationOnce(() => Promise.reject(new ApiError(503, '')));
    const { result } = renderHook(() => useSync(), { wrapper });

    await waitFor(() => expect(result.current.initialSyncRetrying).toBe(true));
    expect(result.current.storeStatus).toBe('syncing-initial');

    await act(() =>
      jest.advanceTimersByTimeAsync(INITIAL_SYNC_RETRY_DELAYS_MS[0] * (1 + SYNC_RETRY_JITTER)),
    );
    await waitFor(() => expect(result.current.storeStatus).toBe('ready'));
    expect(result.current.initialSyncRetrying).toBe(false);
    expect(mockRunInitialSync).toHaveBeenCalledTimes(2);
  });

  it('offers the gate’s button once its retries are spent', async () => {
    jest.useFakeTimers();
    mockFirstSyncDone = false;
    mockRunInitialSync.mockImplementation(() => Promise.reject(new ApiError(503, '')));
    try {
      const { result } = renderHook(() => useSync(), { wrapper });
      const total = INITIAL_SYNC_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);

      await act(() => jest.advanceTimersByTimeAsync(total * (1 + SYNC_RETRY_JITTER) + 1));
      await waitFor(() => expect(result.current.storeStatus).toBe('error'));
      expect(result.current.initialSyncRetrying).toBe(false);
      expect(mockRunInitialSync).toHaveBeenCalledTimes(INITIAL_SYNC_RETRY_DELAYS_MS.length + 1);
    } finally {
      mockRunInitialSync.mockImplementation(() => Promise.resolve());
    }
  });

  it('offers the button at once for a failure no retry can fix', async () => {
    mockFirstSyncDone = false;
    mockRunInitialSync.mockImplementationOnce(() => Promise.reject(new ApiError(400, '')));
    const { result } = renderHook(() => useSync(), { wrapper });

    await waitFor(() => expect(result.current.storeStatus).toBe('error'));
    expect(result.current.initialSyncRetrying).toBe(false);
    expect(mockRunInitialSync).toHaveBeenCalledTimes(1);
  });
});

// The account's library is being copied to a new encryption key, on this device or another
// (docs/cryptography.md, _rotating the DEK_). The api refuses every sync until it is done.
// That is a wait and not a failure, and it is told apart from one here and nowhere else.
describe('while a key change is being finished', () => {
  const refusal = () => new ApiError(503, JSON.stringify({ error: SYNC_ERROR.dataMoving }));
  // Queued once-answers a test didn't use up must not reach the next one.
  afterEach(() => {
    mockRunIncrementalSync.mockReset().mockResolvedValue({ blocked: false, blockedCount: 0 });
    mockRunInitialSync.mockReset().mockResolvedValue(undefined);
  });

  it('says so, with no error beside it, and the library stays open', async () => {
    const { result } = await readySync();
    mockRunIncrementalSync.mockRejectedValueOnce(refusal());

    await act(() => result.current.syncAndWait());

    expect(result.current.bgSyncStatus).toBe('moving');
    expect(result.current.lastError).toBeNull();
    expect(result.current.storeStatus).toBe('ready');
  });

  // The notice, and the copy it reports on, hang off this status. Falling to 'syncing' for
  // each question would take them down and put them back every time.
  it('stands while the next cycle asks again, and clears when one gets through', async () => {
    const { result } = await readySync();
    mockRunIncrementalSync.mockRejectedValueOnce(refusal());
    await act(() => result.current.syncAndWait());
    let finish!: () => void;
    mockRunIncrementalSync.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ blocked: false, blockedCount: 0 });
        }),
    );

    act(() => result.current.syncNow());
    expect(result.current.bgSyncStatus).toBe('moving');

    await act(async () => finish());
    expect(result.current.bgSyncStatus).toBe('idle');
  });

  it('holds a first sync at the gate at once, and lets it run when the copy is done', async () => {
    mockFirstSyncDone = false;
    mockRunInitialSync.mockRejectedValueOnce(refusal());
    const { result } = renderHook(() => useSync(), { wrapper });

    await waitFor(() => expect(result.current.storeStatus).toBe('error'));
    expect(result.current.bgSyncStatus).toBe('moving');
    expect(mockRunInitialSync).toHaveBeenCalledTimes(1);

    act(() => result.current.retryInitialSync());
    await waitFor(() => expect(result.current.storeStatus).toBe('ready'));
    await waitFor(() => expect(result.current.bgSyncStatus).toBe('idle'));
  });
});

import * as React from 'react';
import { AppState, type AppStateStatus } from 'react-native';
import { act, render } from '@testing-library/react-native';

import type { StoreStatus } from '@stxapps/shared';

import { ShareBridge } from './share-bridge';

// ShareBridge sits above InitialSyncGate in the (app) layout, so it is mounted —
// and its foreground listener armed — for the whole of a first sync. What these
// cases pin is the one thing about that which fails in silence: a drain that
// runs before the store is ready lands its drafts with everything it hands on
// switched off. `fetchPreviewsNow` returns at once until the store is ready, and the
// outbox is empty by the time it would not, so the share never gets its page
// fetch — no error, no pending count, and at extraction mode `saves` no later
// pass that could make up for it.
//
// A first sync is the long version of that window, not the common one. The
// status is `checking` at the start of EVERY launch, and the mount pass runs
// inside it — so each not-ready status gets the case, and `checking` is the one
// that stands for a share found by a cold start.
//
// The Android share activity's handoff comes in through the same pass and is
// held by the same line (share-store's takeShareHandoffs): no draft to drain
// there, but the same page fetch owed.

let mockStoreStatus: StoreStatus = 'ready';
const mockRequestSync = jest.fn();
const mockExtractNow = jest.fn();
// What the hook hands back: a test swaps it to re-run the bridge's effect.
let mockFetchPreviewsNow: (paths: string[]) => void = mockExtractNow;
const mockSyncAndWait = jest.fn<Promise<void>, []>();
const mockHasQueuedShares = jest.fn<boolean, []>();
const mockDrainShareOutbox = jest.fn<Promise<string[]>, [{ keepReadMode?: boolean }?]>();
let mockKeptCopies = false;
let mockPlanKnown = true;
let mockPlanFetching = false;
const mockReadSettingsGeneral = jest.fn<Promise<object | undefined>, []>();
const mockTakeShareHandoffs = jest.fn<string[], []>();
const mockRefreshShareTaxonomy = jest.fn<Promise<void>, []>();

jest.mock('@stxapps/expo-react', () => ({
  drainShareOutbox: (options?: { keepReadMode?: boolean }) => mockDrainShareOutbox(options),
  hasQueuedShares: () => mockHasQueuedShares(),
  readSettingsGeneral: () => mockReadSettingsGeneral(),
  useEntitlements: () => ({
    entitlements: { keptCopies: mockKeptCopies },
    isKnown: mockPlanKnown,
    isFetching: mockPlanFetching,
  }),
  takeShareHandoffs: () => mockTakeShareHandoffs(),
  refreshShareTaxonomy: () => mockRefreshShareTaxonomy(),
  useSync: () => ({
    storeStatus: mockStoreStatus,
    lastSyncAt: null,
    localWriteNonce: 0,
    requestSync: mockRequestSync,
    syncAndWait: mockSyncAndWait,
  }),
  useLinkPreviews: () => ({ fetchPreviewsNow: mockFetchPreviewsNow }),
}));

const DRAFT_PATH = 'links/l_shared.enc';
const HANDOFF_PATH = 'links/l_shared_android.enc';

// Every status the gate is closed in. Typed against the union so a status added
// to it has to be placed here or the file stops compiling.
const NOT_READY = ['checking', 'syncing-initial', 'error'] as const satisfies readonly Exclude<
  StoreStatus,
  'ready'
>[];

// The listeners the component has registered and not yet removed, so a
// foreground can be delivered to exactly what is live.
let listeners: Set<(state: AppStateStatus) => void>;

// Let a pass run to its end: the drain, the snapshot, then the two kicks.
const settle = () => act(async () => undefined);

async function foreground() {
  for (const listener of listeners) listener('active');
  await settle();
}

beforeEach(() => {
  jest.clearAllMocks();
  mockStoreStatus = 'ready';
  mockFetchPreviewsNow = mockExtractNow;
  mockDrainShareOutbox.mockResolvedValue([DRAFT_PATH]);
  mockHasQueuedShares.mockReturnValue(true);
  mockSyncAndWait.mockResolvedValue(undefined);
  mockKeptCopies = false;
  mockPlanKnown = true;
  mockPlanFetching = false;
  mockReadSettingsGeneral.mockResolvedValue(undefined);
  mockTakeShareHandoffs.mockReturnValue([]);
  mockRefreshShareTaxonomy.mockResolvedValue(undefined);
  listeners = new Set();
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    const handler = listener as (state: AppStateStatus) => void;
    listeners.add(handler);
    return { remove: () => listeners.delete(handler) } as ReturnType<
      typeof AppState.addEventListener
    >;
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it.each(NOT_READY)(
  'leaves the outbox alone while the store is %s, then drains what waited',
  async (status) => {
    mockStoreStatus = status;
    const view = await render(<ShareBridge />);
    await settle();
    await foreground();

    expect(mockDrainShareOutbox).not.toHaveBeenCalled();
    expect(mockTakeShareHandoffs).not.toHaveBeenCalled();
    expect(mockRequestSync).not.toHaveBeenCalled();
    expect(mockExtractNow).not.toHaveBeenCalled();
    // The control for the four above: the passes did run. The snapshot is not
    // held back with the drain — its existence is how the sheet knows there is a
    // session.
    expect(mockRefreshShareTaxonomy).toHaveBeenCalledTimes(2);

    // The gate opens. No foreground, no remount: the pass that was skipped runs.
    mockStoreStatus = 'ready';
    await view.rerender(<ShareBridge />);
    await settle();

    expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);
    expect(mockRequestSync).toHaveBeenCalledTimes(1);
    expect(mockExtractNow).toHaveBeenCalledWith([DRAFT_PATH]);
  },
);

it('gives what the Android share activity handed off the same two kicks', async () => {
  // No outbox on Android, so the drain has nothing; the marker is all there is.
  mockDrainShareOutbox.mockResolvedValue([]);
  mockTakeShareHandoffs.mockReturnValue([HANDOFF_PATH]);
  await render(<ShareBridge />);
  await settle();

  expect(mockRequestSync).toHaveBeenCalledTimes(1);
  expect(mockExtractNow).toHaveBeenCalledWith([HANDOFF_PATH]);
});

it('drains on mount and on each return to the foreground once the store is ready', async () => {
  await render(<ShareBridge />);
  await settle();
  expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);

  await foreground();
  expect(mockDrainShareOutbox).toHaveBeenCalledTimes(2);
  expect(mockExtractNow).toHaveBeenCalledTimes(2);
});

it('kicks nothing when the outbox was empty and nothing was handed off', async () => {
  mockDrainShareOutbox.mockResolvedValue([]);
  await render(<ShareBridge />);
  await settle();

  expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);
  expect(mockTakeShareHandoffs).toHaveBeenCalledTimes(1);
  expect(mockRequestSync).not.toHaveBeenCalled();
  expect(mockExtractNow).not.toHaveBeenCalled();
});

// The share extension uploads as it saves, so another device may have edited the link
// before this app opens. The drain keeps a link that is already here, which only protects
// that edit if the sync that brings it ran first. share-drain.spec.ts (expo-react) has the
// drain's half, against the real store and engine.
describe('the sync a drain runs behind', () => {
  // A cycle the test ends itself.
  function holdSync(): () => void {
    let finish!: () => void;
    mockSyncAndWait.mockReturnValue(new Promise<void>((resolve) => (finish = resolve)));
    return finish;
  }

  it('drains only once the sync has settled', async () => {
    const finish = holdSync();
    await render(<ShareBridge />);
    await settle();
    expect(mockSyncAndWait).toHaveBeenCalledTimes(1);
    expect(mockDrainShareOutbox).not.toHaveBeenCalled();

    finish();
    await settle();
    expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);
    expect(mockExtractNow).toHaveBeenCalledWith([DRAFT_PATH]);
  });

  it('drains anyway when the sync runs past its deadline', async () => {
    jest.useFakeTimers();
    try {
      holdSync();
      await render(<ShareBridge />);
      await act(() => jest.advanceTimersByTimeAsync(4_900));
      expect(mockDrainShareOutbox).not.toHaveBeenCalled();
      await act(() => jest.advanceTimersByTimeAsync(200));
      expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('asks for no sync when nothing is waiting', async () => {
    mockHasQueuedShares.mockReturnValue(false);
    await render(<ShareBridge />);
    await settle();
    expect(mockSyncAndWait).not.toHaveBeenCalled();
    expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);
  });

  it('runs one pass at a time when the app returns during the wait', async () => {
    const finish = holdSync();
    await render(<ShareBridge />);
    await foreground();
    expect(mockSyncAndWait).toHaveBeenCalledTimes(1);

    let landFirst!: (paths: string[]) => void;
    mockDrainShareOutbox.mockReturnValueOnce(new Promise((resolve) => (landFirst = resolve)));
    finish();
    await settle();
    expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);

    landFirst([DRAFT_PATH]);
    await settle();
    expect(mockDrainShareOutbox).toHaveBeenCalledTimes(2);
  });

  // The sync can bring the settings blob, which changes `fetchPreviewsNow` and re-runs
  // the effect while the drain that waited on it is still going (it may be fetching a
  // copy's images). Side by side, the second trips over files the first has deleted.
  it('runs one pass at a time when the effect is re-run during a drain', async () => {
    let landFirst!: (paths: string[]) => void;
    mockDrainShareOutbox.mockReturnValueOnce(new Promise((resolve) => (landFirst = resolve)));
    const view = await render(<ShareBridge />);
    await settle();
    expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);

    mockFetchPreviewsNow = jest.fn();
    await view.rerender(<ShareBridge />);
    await settle();
    expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);

    landFirst([DRAFT_PATH]);
    await settle();
    expect(mockDrainShareOutbox).toHaveBeenCalledTimes(2);
  });

  it('drains nothing after a wait the bridge did not outlive', async () => {
    const finish = holdSync();
    const view = await render(<ShareBridge />);
    await settle();
    await view.unmount();
    finish();
    await settle();
    expect(mockDrainShareOutbox).not.toHaveBeenCalled();
  });
});

// A Safari share can carry the page's read-mode copy; whether it is kept is the
// account's call at the drain — the plan and the synced setting, read from the store.
describe('the read-mode copy a Safari draft carries', () => {
  const keepAsked = () => mockDrainShareOutbox.mock.calls.at(-1)?.[0]?.keepReadMode;

  test('kept on a plan with copies when the setting is at its default', async () => {
    mockKeptCopies = true;
    await render(<ShareBridge />);
    await settle();
    expect(keepAsked()).toBe(true);
  });

  test('not kept when the user turned read mode off for a share', async () => {
    mockKeptCopies = true;
    mockReadSettingsGeneral.mockResolvedValue({
      keepReadModeOnShare: false,
      createdAt: 1,
      updatedAt: 1,
    });
    await render(<ShareBridge />);
    await settle();
    expect(keepAsked()).toBe(false);
  });

  // The split: the browser extension's on-save switch is its own key, and turning it
  // off must not stop a share from the phone keeping its copy.
  test('still kept when only the browser extension’s save has read mode off', async () => {
    mockKeptCopies = true;
    mockReadSettingsGeneral.mockResolvedValue({
      keepReadModeOnSave: false,
      createdAt: 1,
      updatedAt: 1,
    });
    await render(<ShareBridge />);
    await settle();
    expect(keepAsked()).toBe(true);
  });

  test('not kept without the plan, and the setting is not even read', async () => {
    await render(<ShareBridge />);
    await settle();
    expect(keepAsked()).toBe(false);
    expect(mockReadSettingsGeneral).not.toHaveBeenCalled();
  });

  // A device with no cached plan renders FREE until the first answer lands. A drain
  // in that window dropped a Plus account's copy for good — it came from the user's
  // own Safari session — and said nothing. So the drain waits for the answer, and
  // when none is coming it keeps the copy.
  describe('on a device with no cached plan', () => {
    beforeEach(() => {
      mockPlanKnown = false;
    });

    test('waits while the first answer is in flight, then keeps on a Plus answer', async () => {
      mockPlanFetching = true;
      const view = await render(<ShareBridge />);
      await settle();
      await foreground();

      expect(mockDrainShareOutbox).not.toHaveBeenCalled();
      expect(mockTakeShareHandoffs).not.toHaveBeenCalled();
      // The control: the passes ran; only the drain was held.
      expect(mockRefreshShareTaxonomy).toHaveBeenCalledTimes(2);

      // The answer lands. No foreground: the held pass runs on its own.
      mockPlanKnown = true;
      mockPlanFetching = false;
      mockKeptCopies = true;
      await view.rerender(<ShareBridge />);
      await settle();

      expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);
      expect(keepAsked()).toBe(true);
    });

    test('drops it once the answer says free', async () => {
      mockPlanFetching = true;
      const view = await render(<ShareBridge />);
      await settle();

      mockPlanKnown = true;
      mockPlanFetching = false;
      await view.rerender(<ShareBridge />);
      await settle();

      expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);
      expect(keepAsked()).toBe(false);
    });

    // Failed, or paused offline: react-query holds a paused query as pending, so
    // waiting on "loading" would hold every share until the network came back.
    test('drains at once and keeps the copy when no answer is coming', async () => {
      mockPlanFetching = false;
      await render(<ShareBridge />);
      await settle();

      expect(mockDrainShareOutbox).toHaveBeenCalledTimes(1);
      expect(keepAsked()).toBe(true);
    });

    test('still obeys the setting when it keeps without an answer', async () => {
      mockReadSettingsGeneral.mockResolvedValue({
        keepReadModeOnShare: false,
        createdAt: 1,
        updatedAt: 1,
      });
      await render(<ShareBridge />);
      await settle();

      expect(keepAsked()).toBe(false);
    });
  });
});

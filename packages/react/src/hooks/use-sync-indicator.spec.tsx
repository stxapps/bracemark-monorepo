import { act, renderHook } from '@testing-library/react';

import type { SyncCycleProgress, SyncPhase } from '@stxapps/shared';

import {
  SYNC_RING_ASKING_MS,
  SYNC_RING_DONE_MS,
  SYNC_RING_MOVING_MS,
  useSyncIndicator,
} from './use-sync-indicator';

const upload = (done: number): SyncCycleProgress => ({ step: 'upload', done, total: 4 });

describe('useSyncIndicator', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function setup() {
    const hook = renderHook(
      ({ phase, progress }: { phase: SyncPhase; progress: SyncCycleProgress | null }) =>
        useSyncIndicator(phase, progress),
      { initialProps: { phase: 'idle' as SyncPhase, progress: null as SyncCycleProgress | null } },
    );
    return {
      kind: () => hook.result.current.kind,
      current: () => hook.result.current,
      set: (phase: SyncPhase, progress: SyncCycleProgress | null = null) =>
        hook.rerender({ phase, progress }),
    };
  }
  const wait = (ms: number) => act(() => void jest.advanceTimersByTime(ms));

  it('shows nothing for a cycle too short to see, start to finish', () => {
    const ring = setup();
    ring.set('syncing', upload(1));
    wait(SYNC_RING_MOVING_MS - 1);
    ring.set('idle');
    wait(SYNC_RING_DONE_MS);
    expect(ring.kind()).toBe('hidden');
  });

  it('fills as things move, then checks, then goes', () => {
    const ring = setup();
    ring.set('syncing', upload(0));
    wait(SYNC_RING_MOVING_MS);
    ring.set('syncing', upload(1));
    expect(ring.current()).toEqual({ kind: 'syncing', fraction: 0.25 });

    ring.set('idle');
    expect(ring.kind()).toBe('done');
    wait(SYNC_RING_DONE_MS);
    expect(ring.kind()).toBe('hidden');
  });

  // The poll of a visible tab: usually one empty answer.
  it('waits longer while a cycle is only asking', () => {
    const ring = setup();
    ring.set('syncing');
    wait(SYNC_RING_ASKING_MS - 1);
    expect(ring.kind()).toBe('hidden');
    wait(1);
    expect(ring.current()).toEqual({ kind: 'syncing', fraction: null });
  });

  it.each<SyncPhase>(['cycle-error', 'capacity-blocked', 'paused', 'moving'])(
    'gives no check to a cycle that ended in %s',
    (phase) => {
      const ring = setup();
      ring.set('syncing', upload(1));
      wait(SYNC_RING_MOVING_MS);
      ring.set(phase);
      expect(ring.kind()).toBe('hidden');
    },
  );
});

'use client';

import { useEffect, useState } from 'react';

import type { SyncCycleProgress, SyncPhase } from '@stxapps/shared';

// What the ring around the links page's ⋯ button shows (sync-ring.tsx in bracemark-web
// and bracemark-expo): nothing, a sync under way, or the moment one finished. Shared so
// the two apps agree on WHEN, and each draws it with what it has.
//
// It says "work is moving", so it stays away from the cycles that aren't anything to a
// person: an edit's own sub-second push, and the empty check a visible tab makes every
// couple of minutes. Failures, a full account and a paused sync are not its business
// either — those stand still, and the button's dot carries them.
export type SyncIndicator =
  | { kind: 'hidden' }
  // `fraction` is 0–1 of the current leg, or null before a cycle knows its size.
  | { kind: 'syncing'; fraction: number | null }
  | { kind: 'done' };

// How long a cycle runs before the ring appears: soon once something is being moved, and
// later while it is still only asking, which on a slow network can be a second by itself.
export const SYNC_RING_MOVING_MS = 400;
export const SYNC_RING_ASKING_MS = 1_500;
// How long the check mark stays. Only ever after a ring, so nothing flashes by itself.
export const SYNC_RING_DONE_MS = 1_500;

export function useSyncIndicator(
  phase: SyncPhase,
  progress: SyncCycleProgress | null,
): SyncIndicator {
  const [kind, setKind] = useState<SyncIndicator['kind']>('hidden');
  const syncing = phase === 'syncing';
  const clean = phase === 'idle';
  const moving = progress !== null;

  useEffect(() => {
    if (syncing) {
      const delay = moving ? SYNC_RING_MOVING_MS : SYNC_RING_ASKING_MS;
      const timer = setTimeout(() => setKind('syncing'), delay);
      return () => clearTimeout(timer);
    }
    // A cycle that ended any way but clean gets no check: its dot says how it ended.
    setKind((was) => (was === 'hidden' || !clean ? 'hidden' : 'done'));
    if (!clean) return;
    const timer = setTimeout(() => setKind('hidden'), SYNC_RING_DONE_MS);
    return () => clearTimeout(timer);
  }, [syncing, clean, moving]);

  // The cycle is over and the effect above hasn't run yet. Its progress is already gone, so
  // drawing 'syncing' here would drop a full ring to the asking arc for a frame.
  if (kind === 'syncing' && !syncing) return { kind: clean ? 'done' : 'hidden' };
  if (kind !== 'syncing') return { kind };
  return {
    kind,
    fraction: progress && progress.total > 0 ? Math.min(1, progress.done / progress.total) : null,
  };
}

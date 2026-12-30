'use client';

import { useId, useInsertionEffect } from 'react';

// Which editors on this page hold work Save hasn't written yet — so a reload the
// APP starts (the "updated, reload" pill, docs/offline-mode.md, _update policy_)
// can ask before it throws that work away. The editors already compute exactly
// this for their dirty close guard (docs/editors.md, invariant 3); they report the
// same flag here. Page-local, in memory: a draft is only ever at risk in the page
// holding it.
const dirtyEditors = new Set<string>();

export function hasUnsavedDrafts(): boolean {
  return dirtyEditors.size > 0;
}

// Report an editor's dirty flag for as long as it is mounted and dirty.
//
// ⚠ An insertion effect, because a lock HIDES an open editor (<Activity>, docs/locks.md,
// _a relock hides, and gives back_) and hiding runs a plain effect's cleanup as if it had
// closed. The draft is still there, so the pill must still ask. Insertion effects are the
// one kind that only a real unmount cleans up.
export function useUnsavedDraft(dirty: boolean): void {
  const id = useId();
  useInsertionEffect(() => {
    if (!dirty) return;
    dirtyEditors.add(id);
    return () => {
      dirtyEditors.delete(id);
    };
  }, [id, dirty]);
}

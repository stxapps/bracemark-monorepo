/**
 * @jest-environment jsdom
 */
// The page-wide "is an editor holding unsaved work?" the update pill asks before it
// reloads (docs/offline-mode.md, _update policy_). An editor counts while it is
// mounted AND dirty — no longer once saved (clean) or closed (unmounted).

import { Activity } from 'react';
import { render, renderHook } from '@testing-library/react';

import { hasUnsavedDrafts, useUnsavedDraft } from './use-unsaved-draft';

it('counts a dirty editor until it is clean or gone', () => {
  const first = renderHook(({ dirty }) => useUnsavedDraft(dirty), {
    initialProps: { dirty: false },
  });
  expect(hasUnsavedDrafts()).toBe(false);

  first.rerender({ dirty: true });
  expect(hasUnsavedDrafts()).toBe(true);

  const second = renderHook(() => useUnsavedDraft(true));
  first.rerender({ dirty: false });
  expect(hasUnsavedDrafts()).toBe(true); // the second is still dirty

  second.unmount();
  expect(hasUnsavedDrafts()).toBe(false);
  first.unmount();
});

// A relock hides an open editor and gives it back (docs/locks.md, _a relock hides, and
// gives back_). The reload pill sits over the lock screen too, and must still ask.
it('goes on counting an editor a relock has hidden', () => {
  function Editor() {
    useUnsavedDraft(true);
    return null;
  }
  const tree = (mode: 'visible' | 'hidden') => (
    <Activity mode={mode}>
      <Editor />
    </Activity>
  );
  const view = render(tree('visible'));
  view.rerender(tree('hidden'));
  expect(hasUnsavedDrafts()).toBe(true);
  view.unmount();
  expect(hasUnsavedDrafts()).toBe(false);
});

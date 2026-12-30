/**
 * @jest-environment jsdom
 */
// The gate's two halves pull against each other, and each fails quietly. A cold start must
// put NOTHING of the app in the page, while a relock must keep everything: the draft in an
// open dialog is what an auto-relock, with nobody there, would otherwise throw away.
//
// The dialog is the real one. It portals to <body>, outside the gate, and while open it
// takes focus and marks the rest of the page `aria-hidden` — so whether the pane can be
// seen and used at all depends on the hide reaching it (docs/locks.md, _a relock hides,
// and gives back_). What is painted is a browser's to say: LOCK-AUTORELOCK-WEB-001.
import { useState } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { Dialog, DialogContent, DialogTitle } from '@stxapps/web-ui/components/ui/dialog';

import { AppLockGate } from './app-lock-gate';

let mockStatus = 'ready';
let mockAppLock = { exists: true, unlocked: false };

jest.mock('@stxapps/web-react', () => ({
  useLocks: () => ({ status: mockStatus, appLock: mockAppLock, unlockApp: jest.fn() }),
}));
jest.mock('@stxapps/web-ui/contexts/sign-out-provider', () => ({
  useSignOutFlow: () => ({ requestSignOut: jest.fn(), signingOut: false }),
}));

const rendered = jest.fn();
function App() {
  rendered();
  const [note, setNote] = useState('');
  return (
    <>
      <p>The app</p>
      <Dialog open>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Edit link</DialogTitle>
          <textarea aria-label="Note" value={note} onChange={(e) => setNote(e.target.value)} />
        </DialogContent>
      </Dialog>
    </>
  );
}
const tree = () => (
  <AppLockGate>
    <App />
  </AppLockGate>
);
const setUnlocked = (view: ReturnType<typeof render>, unlocked: boolean) => {
  mockAppLock = { ...mockAppLock, unlocked };
  act(() => view.rerender(tree()));
};
const shown = (el: HTMLElement) => {
  for (let at: HTMLElement | null = el; at; at = at.parentElement) {
    if (at.style.display === 'none') return false;
  }
  return true;
};

beforeEach(() => {
  rendered.mockClear();
  mockStatus = 'ready';
  mockAppLock = { exists: true, unlocked: false };
});

test('a cold start behind the lock never renders the app', () => {
  render(tree());
  expect(screen.getByLabelText('Password')).toBeTruthy();
  expect(rendered).not.toHaveBeenCalled();
});

test('checking shows neither the app nor the pane', () => {
  mockStatus = 'checking';
  render(tree());
  expect(screen.queryByLabelText('Password')).toBeNull();
  expect(rendered).not.toHaveBeenCalled();
});

test('a relock hides the app and the dialog it opened, and the unlock gives the draft back', () => {
  const view = render(tree());
  setUnlocked(view, true);
  fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'half a thought' } });

  setUnlocked(view, false);
  expect(shown(screen.getByText('The app'))).toBe(false);
  expect(shown(screen.getByLabelText('Note'))).toBe(false);
  const field = screen.getByLabelText('Password');
  expect(field.closest('[aria-hidden="true"]')).toBeNull();
  expect(document.activeElement).toBe(field);

  setUnlocked(view, true);
  expect(screen.queryByLabelText('Password')).toBeNull();
  expect(shown(screen.getByLabelText('Note'))).toBe(true);
  expect(screen.getByLabelText<HTMLTextAreaElement>('Note').value).toBe('half a thought');
});

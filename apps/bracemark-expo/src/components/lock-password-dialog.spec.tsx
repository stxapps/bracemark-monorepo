import * as React from 'react';
import { PortalHost } from '@rn-primitives/portal';
import { act, fireEvent, render, screen } from '@testing-library/react-native';

import { LOCK_COPY } from '@stxapps/react';

import { LockPasswordDialog } from './lock-password-dialog';

// THE FIELD IS NEVER TAKEN AWAY MID-SUBMIT — lock-pane.spec.tsx's last case, on
// the other field that carried `editable={!busy}`. On native that prop drops the
// keyboard (a focused field that goes non-editable loses its focus, and nothing
// returns it), and this dialog's contract is that a rejected password leaves the
// field up for a retry: with the prop, the retry started with a tap back into a
// field that had been typed in a second earlier (docs/soft-keyboard.md, _a
// submit drops it_). Jest has no keyboard to watch, so what is pinned is the
// prop — and the guard it was mistaken for, which is the disabled button.
const tree = (
  onSubmit: (password: string, checked: boolean) => Promise<void>,
  props: Partial<React.ComponentProps<typeof LockPasswordDialog>> = {},
) => (
  <>
    <LockPasswordDialog
      onOpenChange={jest.fn()}
      title="Unlock list"
      description="Enter the password"
      submitLabel="Unlock"
      onSubmit={onSubmit}
      {...props}
    />
    <PortalHost />
  </>
);

const field = () => screen.getByTestId('lock-dialog-password');

test('the field stays editable while a password is being verified, and after it is refused', async () => {
  let refuse: (reason: Error) => void = () => undefined;
  const onSubmit = jest.fn(() => new Promise<void>((_resolve, reject) => (refuse = reject)));
  await render(tree(onSubmit));
  await act(() => Promise.resolve());

  await fireEvent.changeText(field(), 'not-the-password');
  await fireEvent.press(screen.getByTestId('lock-dialog-submit'));
  await act(() => Promise.resolve());

  expect(screen.getByTestId('lock-dialog-submit')).toBeDisabled();
  expect(field().props.editable).not.toBe(false);

  await act(async () => refuse(new Error('Password is not correct')));

  expect(screen.getByTestId('lock-dialog-error')).toBeTruthy();
  expect(field().props.editable).not.toBe(false);
});

test('creating a lock freezes the password and hide option until the write settles', async () => {
  let refuse!: (reason: Error) => void;
  const onSubmit = jest.fn(() => new Promise<void>((_resolve, reject) => (refuse = reject)));
  await render(tree(onSubmit, { mode: 'create', checkboxLabel: 'Hide while locked' }));

  await fireEvent.changeText(field(), 'the-new-password');
  await fireEvent.press(screen.getByTestId('lock-dialog-checkbox'));
  await fireEvent.press(screen.getByTestId('lock-dialog-submit'));

  expect(field().props.editable).toBe(false);
  // Two pressables, each disabled for itself: the row, and the box inside it.
  const [row, box] = screen.getAllByRole('checkbox');
  expect(row).toBe(screen.getByTestId('lock-dialog-checkbox'));
  await fireEvent.press(row);
  expect(row).toBeChecked();
  await fireEvent.press(box);
  expect(row).toBeChecked();
  expect(onSubmit).toHaveBeenCalledWith('the-new-password', true);

  await act(async () => refuse(new Error('Write failed')));
  expect(field().props.editable).not.toBe(false);
  expect(screen.getByTestId('lock-dialog-error')).toBeTruthy();
});

// The reuse warning (docs/locks.md, _the verifier_): shown only when a new lock
// password is being set; a password being checked has nothing to choose.
test('setting a lock password warns against the sign-in password; checking one does not', async () => {
  const { unmount } = await render(tree(jest.fn(), { mode: 'create' }));
  await act(() => Promise.resolve());
  expect(screen.getByTestId('lock-dialog-hint')).toHaveTextContent(LOCK_COPY.createHint);
  await unmount();

  await render(tree(jest.fn()));
  await act(() => Promise.resolve());
  expect(screen.queryByTestId('lock-dialog-hint')).toBeNull();
});

test('a failed verification does not label a password edited during the attempt as wrong', async () => {
  let refuse!: (reason: Error) => void;
  const onSubmit = jest.fn(() => new Promise<void>((_resolve, reject) => (refuse = reject)));
  await render(tree(onSubmit));
  await fireEvent.changeText(field(), 'old-password');
  await fireEvent.press(screen.getByTestId('lock-dialog-submit'));
  await fireEvent.changeText(field(), 'corrected-password');
  await act(async () => refuse(new Error('Password is not correct')));

  expect(screen.queryByTestId('lock-dialog-error')).toBeNull();
  expect(screen.getByTestId('lock-dialog-submit')).not.toBeDisabled();
  await fireEvent.press(screen.getByTestId('lock-dialog-submit'));
  expect(onSubmit).toHaveBeenLastCalledWith('corrected-password', false);
  await act(async () => refuse(new Error('Password is not correct')));
  // The same result belongs on screen when that attempt's input stayed put.
  expect(screen.getByTestId('lock-dialog-error')).toBeTruthy();
});

// An edit undone before the answer arrives leaves the refused text in the field
// (lock-pane.spec.tsx has the reasoning): that refusal is the field's, and shows.
test('a failed verification still shows when the field was edited and put back meanwhile', async () => {
  let refuse!: (reason: Error) => void;
  const onSubmit = jest.fn(() => new Promise<void>((_resolve, reject) => (refuse = reject)));
  await render(tree(onSubmit));
  await fireEvent.changeText(field(), 'not-the-password');
  await fireEvent.press(screen.getByTestId('lock-dialog-submit'));
  await fireEvent.changeText(field(), 'not-the-passwordx');
  await fireEvent.changeText(field(), 'not-the-password');
  await act(async () => refuse(new Error('Password is not correct')));

  expect(screen.getByTestId('lock-dialog-error')).toBeTruthy();
});

// Not this app's login — lock-pane.spec.tsx has the reasoning. Here it was the
// save prompt: setting a lock had iOS offer to replace the saved sign-in
// password with the lock's.
test('the field tells the OS it is not the login', async () => {
  await render(tree(jest.fn()));

  expect(field().props.textContentType).toBe('oneTimeCode');
  expect(field().props.autoComplete).toBe('off');
  expect(field().props.secureTextEntry).toBe(true);
});

// A keystroke must commit INSIDE the portal only. The portal hands its host what
// the dialog rendered one commit late, so a password held on this side of it
// reached the field one keystroke old, and React Native wrote that over the
// character just typed: locks were set with a letter missing (LOCK-LIST-001,
// docs/soft-keyboard.md). Jest has no native field to lose the character, so what
// is pinned is the cause: typing renders nothing on the dialog's own side.
test('typing re-renders the field inside the portal, never the dialog outside it', async () => {
  const onDialogRender = jest.fn();
  await render(
    <>
      <React.Profiler id="dialog" onRender={onDialogRender}>
        <LockPasswordDialog
          onOpenChange={jest.fn()}
          title="Lock list"
          description="Choose a password"
          submitLabel="Lock"
          mode="create"
          onSubmit={jest.fn()}
        />
      </React.Profiler>
      <PortalHost />
    </>,
  );
  await act(() => Promise.resolve());
  onDialogRender.mockClear();

  await fireEvent.changeText(field(), 'l');
  await fireEvent.changeText(field(), 'lo');

  expect(field().props.value).toBe('lo');
  expect(onDialogRender).not.toHaveBeenCalled();
});

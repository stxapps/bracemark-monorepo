/**
 * @jest-environment jsdom
 */
// The notice's controls. When each one is offered is @stxapps/react's dataMoveView, and has
// its table there; what is here is that a press does the thing, and what the password form
// tells the browser and a screen reader.

import { act, fireEvent, render, screen } from '@testing-library/react';

import { DATA_MOVE_COPY, type DataMove } from '@stxapps/react';

import { DataMoveNotice } from './data-move-notice';

jest.mock('@stxapps/web-react', () => ({ InvalidCredentialsError: class extends Error {} }));
jest.mock('@stxapps/web-ui/contexts/sign-out-provider', () => ({ useSignOutFlow: jest.fn() }));
let mockMove: DataMove;
jest.mock('@stxapps/react', () => ({
  ...jest.requireActual('@stxapps/react'),
  useDataMove: () => mockMove,
}));
const { InvalidCredentialsError } = jest.requireMock('@stxapps/web-react');

const show = (patch: Partial<DataMove> = {}) => {
  mockMove = {
    moving: true,
    status: {
      state: 'moving',
      dataEpoch: 1,
      listed: true,
      total: 10,
      totalBytes: 9_000_000,
      left: 5,
      leftBytes: 10,
      unreadable: 0,
      newer: 0,
      progress: null,
    },
    progress: null,
    run: 'off',
    unreadable: 0,
    newer: 0,
    needsPassword: false,
    continueHere: jest.fn(),
    unlock: jest.fn(async () => undefined),
    retryUnreadable: jest.fn(),
    openWithoutUnreadable: jest.fn(),
    ...patch,
  };
  return render(<DataMoveNotice />);
};
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

it('is nothing without a key change under way', () => {
  expect(show({ moving: false }).container.textContent).toBe('');
});

it('continues on this device at a press', () => {
  show();
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('5');
  press(DATA_MOVE_COPY.continue);
  expect(mockMove.continueHere).toHaveBeenCalled();
});

it('gives unreadable files another chance, or finishes without them', () => {
  show({ run: 'unreadable', unreadable: 2 });
  press(DATA_MOVE_COPY.unreadableRetry);
  expect(mockMove.retryUnreadable).toHaveBeenCalled();
  press(DATA_MOVE_COPY.unreadableAccept(2));
  expect(mockMove.openWithoutUnreadable).toHaveBeenCalled();
});

describe('without the old key on this device', () => {
  const field = () => screen.getByLabelText(DATA_MOVE_COPY.passwordLabel);
  const submit = () =>
    act(async () => void fireEvent.submit(field().closest('form') as HTMLFormElement));

  // It only proves who you are, so a password manager must not offer to save it
  // (docs/password-manager.md).
  it('asks for the password in a field no manager takes for a sign-in', () => {
    const { container } = show({ needsPassword: true });
    expect(field().getAttribute('autocomplete')).toBe('one-time-code');
    expect(container.querySelector('[autocomplete="username"]')).toBeNull();
  });

  it('says what is wrong, and sends nothing for an empty field', async () => {
    show({ needsPassword: true });
    await submit();
    expect(screen.getByRole('alert').textContent).toBe(DATA_MOVE_COPY.passwordEmpty);
    expect(mockMove.unlock).not.toHaveBeenCalled();
  });

  it.each([
    ['a wrong password', () => new InvalidCredentialsError(), DATA_MOVE_COPY.passwordWrong],
    ['anything else', () => new Error('offline'), DATA_MOVE_COPY.passwordFailed],
  ])('announces %s', async (_, error, text) => {
    show({ needsPassword: true, unlock: jest.fn(() => Promise.reject(error())) });
    fireEvent.change(field(), { target: { value: 'typed' } });
    await submit();
    expect(mockMove.unlock).toHaveBeenCalledWith('typed');
    expect(screen.getByRole('alert').textContent).toBe(text);
  });
});

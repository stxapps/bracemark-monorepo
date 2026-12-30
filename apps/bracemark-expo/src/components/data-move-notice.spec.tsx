// The native half of web's data-move-notice.spec.tsx: that a press does the thing, that the
// password form is marked the way this platform's managers need, and that the screen is kept
// on for exactly as long as this device is copying.

import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';

import { DATA_MOVE_COPY, type DataMove } from '@stxapps/react';

import { DataMoveKeepAwake, DataMoveNotice } from './data-move-notice';

const mockKeepAwake = jest.fn();
jest.mock('expo-keep-awake', () => ({ useKeepAwake: (tag: string) => mockKeepAwake(tag) }));
jest.mock('@stxapps/expo-react', () => ({ InvalidCredentialsError: class extends Error {} }));
jest.mock('../contexts/sign-out-provider', () => ({ useSignOutFlow: jest.fn() }));
let mockMove: DataMove;
jest.mock('@stxapps/react', () => ({
  ...jest.requireActual('@stxapps/react'),
  useDataMove: () => mockMove,
}));
const { InvalidCredentialsError } = jest.requireMock('@stxapps/expo-react');

function setMove(patch: Partial<DataMove> = {}) {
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
}

beforeEach(() => mockKeepAwake.mockClear());

test('is nothing without a key change under way', async () => {
  setMove({ moving: false });
  await render(<DataMoveNotice />);
  expect(screen.queryByTestId('data-move-notice')).toBeNull();
});

test('continues on this device at a press', async () => {
  setMove();
  await render(<DataMoveNotice />);
  await fireEvent.press(screen.getByTestId('data-move-continue'));
  expect(mockMove.continueHere).toHaveBeenCalled();
});

test('asks for the password without a username beside it, and announces a wrong one', async () => {
  setMove({
    needsPassword: true,
    unlock: jest.fn(() => Promise.reject(new InvalidCredentialsError())),
  });
  await render(<DataMoveNotice />);
  const field = screen.getByTestId('data-move-password');
  expect(field.props.autoComplete).toBe('current-password');

  await fireEvent.changeText(field, 'typed');
  await fireEvent.press(screen.getByTestId('data-move-unlock'));

  expect(mockMove.unlock).toHaveBeenCalledWith('typed');
  expect(await screen.findByText(DATA_MOVE_COPY.passwordWrong)).toBeTruthy();
});

// A phone that locks its screen stops the copy, and one that never does runs its battery
// down over a copy that isn't happening.
test.each([
  ['running', 1],
  ['off', 0],
  ['waiting', 0],
  ['unreadable', 0],
] as const)('keeps the screen on only while copying (%s)', async (run, times) => {
  setMove({ run });
  await render(<DataMoveKeepAwake />);
  expect(mockKeepAwake.mock.calls.length > 0).toBe(times > 0);
});

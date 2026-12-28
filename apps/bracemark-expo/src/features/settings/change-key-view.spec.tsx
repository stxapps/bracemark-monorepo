// The native half of web's change-key-view.spec.tsx, which has every case. What is repeated
// here is the order, because the change can't be undone: nothing is sent until the new
// password has been typed back, and once it may have landed there is no Cancel.

import * as React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';

import { KEY_CHANGE_COPY, RotationUnconfirmedError } from '@stxapps/react';

import { ChangeKeyView } from './change-key-view';

const mockPrepare = jest.fn();
const mockCommit = jest.fn();
jest.mock('@stxapps/expo-react', () => ({
  InvalidCredentialsError: class extends Error {},
  InvalidRecoveryCodeError: class extends Error {},
  useAuth: () => ({ username: 'wit_e2e' }),
  useKeyFile: () => ({ mutate: jest.fn(), isPending: false, isError: false }),
  useSync: () => ({ bgSyncStatus: 'moving' }),
  useRotateKeys: () => ({
    prepare: { mutateAsync: mockPrepare },
    commit: { mutateAsync: mockCommit },
  }),
}));
jest.mock('expo-sharing', () => ({ shareAsync: jest.fn() }));
jest.mock('@tanstack/react-query', () => ({
  ...jest.requireActual('@tanstack/react-query'),
  useQuery: () => ({ data: undefined }),
}));
jest.mock('@stxapps/react', () => ({
  ...jest.requireActual('@stxapps/react'),
  useApiClient: () => ({}),
  useDataMove: () => ({ moving: false }),
  useSignOutOthers: () => ({ mutate: jest.fn() }),
}));

const ROTATION = { username: 'wit_e2e', recoveryCode: 'NEWCODE-1', blockedCount: 0 };
const press = (id: string) => fireEvent.press(screen.getByTestId(id));

async function toSave(): Promise<string> {
  await render(<ChangeKeyView onBack={jest.fn()} />);
  await fireEvent.changeText(screen.getByTestId('change-key-current'), 'old password');
  await press('change-key-prepare');
  return screen.getByTestId('change-key-shown-password').props.children as string;
}

beforeEach(() => {
  mockPrepare.mockReset().mockResolvedValue(ROTATION);
  mockCommit.mockReset().mockResolvedValue({});
});

test('changes nothing until the saved password has been typed back', async () => {
  const password = await toSave();
  const check = screen.getByTestId('change-key-check');
  // Not this account's login yet, and a manager may hold the current one.
  expect(check.props.textContentType).toBe('oneTimeCode');
  expect(check.props.autoComplete).toBe('off');

  await fireEvent.changeText(check, `${password}x`);
  await press('change-key-commit');
  expect(screen.getByText(KEY_CHANGE_COPY.checkMismatch)).toBeTruthy();
  expect(mockCommit).not.toHaveBeenCalled();

  await fireEvent.changeText(screen.getByTestId('change-key-check'), password);
  await press('change-key-commit');
  expect(mockCommit).toHaveBeenCalledWith(ROTATION);
  expect(screen.getByText(KEY_CHANGE_COPY.done)).toBeTruthy();
  expect(screen.getByText(KEY_CHANGE_COPY.doneNext('app'))).toBeTruthy();
  expect(screen.queryByText('NEWCODE-1')).toBeNull();
});

test('can be left before it is sent, and not after', async () => {
  const password = await toSave();
  expect(screen.getByTestId('change-key-cancel')).toBeTruthy();

  mockCommit.mockRejectedValueOnce(new RotationUnconfirmedError());
  await fireEvent.changeText(screen.getByTestId('change-key-check'), password);
  await press('change-key-commit');
  expect(screen.queryByTestId('change-key-cancel')).toBeNull();
  expect(screen.getByText('NEWCODE-1')).toBeTruthy();
});

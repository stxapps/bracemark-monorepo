// The expo sibling of web-react's hooks/use-delete-account.spec.tsx, and the same rule.
// Delete-account's local end names the account the request deleted — the
// `username` this call began with — not whatever the auth context holds when it
// returns: a device that adopted another account meanwhile would wipe THAT one
// (docs/sessions.md). A refused deletion ends nothing. And from the POST until
// that end, the provider's window is open on the same account, so a sync request
// that hears the deletion's own revocation ends the session as this deletion, not
// as "signed out from another device" (docs/sessions.md, _a sign-out's own
// revocation_).

import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react-native';

import { ApiError, deleteAccountEndpoint, readPasswordDoorEndpoint } from '@stxapps/shared';

import { SubscriptionActiveError, useDeleteAccount } from './use-delete-account';

let mockUsername = 'alice';
let releaseDelete: (() => void) | undefined;
let mockDeleteFailure: Error | undefined;
// The provider's window and the calls around it, logged in order.
let mockLog: string[] = [];
const mockEndSession = jest.fn((target: unknown) => {
  mockLog.push(`end ${JSON.stringify(target)}`);
  return Promise.resolve();
});
const mockBeginSignOut = jest.fn((target: unknown) => {
  mockLog.push(`open ${JSON.stringify(target)}`);
  return {
    answered: (ended: boolean) => void mockLog.push(`answered ${ended}`),
    close: () => void mockLog.push(`close ${JSON.stringify(target)}`),
  };
});
const mockCall = jest.fn((endpoint: unknown) => {
  if (endpoint === readPasswordDoorEndpoint) return Promise.resolve({ wrappedDek: '00', iv: '00' });
  if (endpoint === deleteAccountEndpoint) {
    mockLog.push('delete');
    if (mockDeleteFailure) return Promise.reject(mockDeleteFailure);
    return new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
  }
  return Promise.reject(new Error('unexpected endpoint'));
});

jest.mock('@stxapps/react', () => ({ useApiClient: () => ({ call: mockCall }) }));
jest.mock('@stxapps/expo-crypto', () => ({
  unlockAccount: () => Promise.resolve({ publicKey: 'pk', sign: () => Promise.resolve('sig') }),
  WrongPasswordError: class extends Error {},
}));
jest.mock('./use-sign-in', () => ({ InvalidCredentialsError: class extends Error {} }));
jest.mock('../contexts/auth-provider', () => ({
  useAuth: () => ({
    username: mockUsername,
    endSession: mockEndSession,
    beginSignOut: mockBeginSignOut,
  }),
}));

function renderDeleteAccount() {
  // No gc timer: a settled mutation's five-minute cache timer keeps jest alive.
  const client = new QueryClient({ defaultOptions: { mutations: { gcTime: Infinity } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useDeleteAccount(), { wrapper });
}

beforeEach(() => {
  mockUsername = 'alice';
  releaseDelete = undefined;
  mockDeleteFailure = undefined;
  mockLog = [];
  mockEndSession.mockClear();
  mockBeginSignOut.mockClear();
});

it('ends the deleted account, even after this context moved to another one', async () => {
  const { result, rerender } = await renderDeleteAccount();
  let deleted!: Promise<unknown>;
  await act(() => {
    deleted = result.current.mutateAsync({ password: 'pw' });
  });
  await act(async () => {
    while (!releaseDelete) await new Promise((r) => setTimeout(r, 0));
  });

  mockUsername = 'bob'; // adopted while the request was in flight
  await rerender(undefined);
  await act(async () => {
    releaseDelete?.();
    await deleted;
  });
  // TanStack hands the hook its settled state on a timer, which can land after
  // act() has returned — React then warns of an update outside act.
  await waitFor(() => expect(result.current.isSuccess).toBe(true));

  expect(mockEndSession).toHaveBeenCalledTimes(1);
  expect(mockEndSession).toHaveBeenCalledWith({ username: 'alice' });
  // The window spans the POST and the local end, on the same account, and says
  // the deletion succeeded BEFORE the local end, whose lock a waiting verdict
  // would otherwise sit in front of.
  expect(mockLog).toEqual([
    'open {"username":"alice"}',
    'delete',
    'answered true',
    'end {"username":"alice"}',
    'close {"username":"alice"}',
  ]);
});

it('ends nothing when the server refuses the deletion', async () => {
  mockDeleteFailure = new ApiError(409, '{"error":"subscription_active"}');
  const { result } = await renderDeleteAccount();

  await act(async () => {
    await expect(result.current.mutateAsync({ password: 'pw' })).rejects.toBeInstanceOf(
      SubscriptionActiveError,
    );
  });
  await waitFor(() => expect(result.current.isError).toBe(true));

  expect(mockEndSession).not.toHaveBeenCalled();
  // A refusal never says the deletion succeeded, and still closes the window it
  // opened — which answers no, so a verdict waiting on it wipes as 'revoked'.
  expect(mockLog).toEqual(['open {"username":"alice"}', 'delete', 'close {"username":"alice"}']);
});

/** @jest-environment jsdom */
// The server writes the account before it issues the session, so a create-account
// that fails can leave the account written: staging, 2026-12-07, a 500 over an account
// whose name was then "taken" on retry (docs/server-storage.md, _a write D1 dropped_).
// The hook settles such a failure by asking the password door
// (@stxapps/react lib/settle-create-account.ts, whose own spec holds what each door
// answer means). This one holds the wiring: which failures are asked about, and that
// an account found that way goes in like any new one.

import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';

import { AccountCreatedSignInFailedError } from '@stxapps/react';
import {
  ApiError,
  ApiTimeoutError,
  createAccountEndpoint,
  readPasswordDoorEndpoint,
  signInEndpoint,
} from '@stxapps/shared';

import { useCreateAccount, UsernameTakenError } from './use-create-account';

// The door this request sends, as bytes from the crypto mock and as the hex the
// server would hand back.
const OUR_DOOR_HEX = { wrappedDek: '0102', iv: '0304' };

let mockCreateFailure: Error | undefined;
let mockDoorAnswer: () => Promise<unknown>;
let mockSignInFailure: Error | undefined;
const mockCall = jest.fn((endpoint: unknown, _input?: unknown) => {
  if (endpoint === createAccountEndpoint) {
    return mockCreateFailure
      ? Promise.reject(mockCreateFailure)
      : Promise.resolve({ token: 'created' });
  }
  if (endpoint === readPasswordDoorEndpoint) return mockDoorAnswer();
  if (endpoint === signInEndpoint) {
    return mockSignInFailure
      ? Promise.reject(mockSignInFailure)
      : Promise.resolve({ token: 'signed-in' });
  }
  return Promise.reject(new Error('unexpected endpoint'));
});

const mockBeginWelcome = jest.fn();
jest.mock('@stxapps/react', () => ({
  ...jest.requireActual('@stxapps/react'),
  useApiClient: () => ({ call: mockCall }),
  beginWelcome: (...args: unknown[]) => mockBeginWelcome(...args),
  usernameAvailableQueryOptions: () => ({
    queryKey: ['username-available'],
    queryFn: () => Promise.resolve({ available: true }),
  }),
}));
jest.mock('@stxapps/web-crypto', () => ({
  createAccount: () =>
    Promise.resolve({
      ed25519PublicKey: 'pk',
      encryptionKey: 'ek',
      mlDsa87PublicKey: () => Promise.resolve('pq'),
      signProof: () => Promise.resolve({ ed25519: 'sig', mlDsa87: 'pqsig' }),
      passwordDoor: { wrappedDek: new Uint8Array([1, 2]), iv: new Uint8Array([3, 4]) },
    }),
}));
const mockSetSession = jest.fn((..._args: unknown[]) => Promise.resolve());
jest.mock('../contexts/auth-provider', () => ({
  useAuth: () => ({ setSession: mockSetSession }),
}));

function renderWithClient<T>(hook: () => T) {
  // No gc timer: a settled mutation's five-minute cache timer keeps jest alive.
  const client = new QueryClient({
    defaultOptions: { mutations: { gcTime: Infinity }, queries: { gcTime: Infinity } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(hook, { wrapper });
}

async function failureOf(): Promise<unknown> {
  const { result } = renderWithClient(() => useCreateAccount());
  let failure: unknown;
  await act(async () => {
    await result.current
      .mutateAsync({ username: 'Alice', password: 'words' })
      .catch((err: unknown) => {
        failure = err;
      });
  });
  // TanStack settles the hook on a timer that can land after act() returns.
  await waitFor(() => expect(result.current.isError || result.current.isSuccess).toBe(true));
  return failure;
}

const doorRead = () =>
  mockCall.mock.calls.some(([endpoint]) => endpoint === readPasswordDoorEndpoint);

beforeEach(() => {
  mockCall.mockClear();
  mockSetSession.mockClear();
  mockBeginWelcome.mockClear();
  mockCreateFailure = undefined;
  mockDoorAnswer = () => Promise.resolve(OUR_DOOR_HEX);
  mockSignInFailure = undefined;
});

it('creates the account without asking the door when the server answers', async () => {
  expect(await failureOf()).toBeUndefined();
  expect(doorRead()).toBe(false);
  expect(mockSetSession).toHaveBeenCalledWith(expect.objectContaining({ token: 'created' }), {
    newAccount: true,
  });
});

// The specimen: the account landed, the session did not. It must go in as a NEW
// account — the welcome, and the empty first sync — not as a sign-in, which would
// block on a full pull of a library that cannot have anything in it yet.
it.each([
  ['a 500', new ApiError(500, '{"error":"internal_error"}')],
  ['our deadline', new ApiTimeoutError(60_000)],
  ['a dropped connection', new TypeError('Failed to fetch')],
])('goes in as a new account when %s hid one that landed', async (_, err) => {
  mockCreateFailure = err;
  expect(await failureOf()).toBeUndefined();
  expect(mockSetSession).toHaveBeenCalledWith(
    { username: 'alice', token: 'signed-in', encryptionKey: 'ek' },
    { newAccount: true },
  );
  expect(mockBeginWelcome).toHaveBeenCalledWith({ username: 'alice', password: 'words' });
});

it('keeps "try again" when the door shows nothing was created', async () => {
  mockCreateFailure = new ApiError(500, '{"error":"account_create_failed"}');
  mockDoorAnswer = () => Promise.reject(new ApiError(404, ''));
  expect(await failureOf()).toBe(mockCreateFailure);
  expect(mockSetSession).not.toHaveBeenCalled();
});

it('keeps the original failure when the door cannot be read either', async () => {
  mockCreateFailure = new TypeError('Failed to fetch');
  mockDoorAnswer = () => Promise.reject(new TypeError('Failed to fetch'));
  expect(await failureOf()).toBe(mockCreateFailure);
});

it('says taken when a lost answer hid someone else claiming the name', async () => {
  mockCreateFailure = new ApiTimeoutError(60_000);
  mockDoorAnswer = () => Promise.resolve({ wrappedDek: 'ffff', iv: 'ffff' });
  expect(await failureOf()).toBeInstanceOf(UsernameTakenError);
  expect(mockSetSession).not.toHaveBeenCalled();
});

it('says the account exists when it is ours but the sign-in fails too', async () => {
  mockCreateFailure = new ApiError(500, '');
  mockSignInFailure = new ApiError(500, '');
  expect(await failureOf()).toBeInstanceOf(AccountCreatedSignInFailedError);
  expect(mockSetSession).not.toHaveBeenCalled();
});

// A refusal comes before anything is written: the door is not asked.
it('does not ask the door after a 409', async () => {
  mockCreateFailure = new ApiError(409, '{"error":"username_taken"}');
  expect(await failureOf()).toBeInstanceOf(UsernameTakenError);
  expect(doorRead()).toBe(false);
});

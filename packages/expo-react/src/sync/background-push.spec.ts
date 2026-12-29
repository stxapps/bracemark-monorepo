// What the Android background task does with a queue and nobody looking: when it pushes at
// all, and which endings are worth another wake-up. The task itself — registering it, the
// waits between tries — is the app's (bracemark-expo lib/background-upload.android.ts).

import { ApiError, type AuthApiClient } from '@stxapps/shared';

import { hasEditsToPush, pushInBackground } from './background-push';

type Session = { username: string; state: string; encryptionKey: string };
const ALICE: Session = { username: 'alice', state: 'active', encryptionKey: 'key' };

let mockCurrent: Session | null;
let mockStored: Session | null;
let mockPending: number;
let mockFirstSyncDone: boolean;
const mockRun = jest.fn();

jest.mock('../data/session-store', () => ({
  getSession: () => mockCurrent,
  loadSession: () => Promise.resolve(mockStored),
}));
jest.mock('../data/pending-store', () => ({
  countPendingOps: () => Promise.resolve(mockPending),
}));
jest.mock('../data/sync-store', () => ({
  isFirstSyncDone: () => Promise.resolve(mockFirstSyncDone),
}));
jest.mock('./engine', () => ({ runIncrementalSync: (deps: unknown) => mockRun(deps) }));

const api = {
  withSession: (session: unknown) => ({ boundTo: session }),
} as unknown as AuthApiClient;

beforeEach(() => {
  mockCurrent = null;
  mockStored = ALICE;
  mockPending = 2;
  mockFirstSyncDone = true;
  mockRun.mockReset().mockImplementation(async () => {
    mockPending = 0;
    return { blocked: false, blockedCount: 0 };
  });
});

it('loads the session no provider has loaded, and pushes under it', async () => {
  await expect(pushInBackground(api)).resolves.toBe('done');
  expect(mockRun).toHaveBeenCalledWith({
    username: 'alice',
    encryptionKey: 'key',
    api: { boundTo: ALICE },
  });
});

it.each<[string, () => void]>([
  ['nobody is signed in', () => (mockStored = null)],
  ['the session has expired', () => (mockStored = { ...ALICE, state: 'expired' })],
  ['nothing is queued', () => (mockPending = 0)],
  ['the first sync never finished', () => (mockFirstSyncDone = false)],
])('sends nothing and wants no other try when %s', async (_name, arrange) => {
  arrange();
  await expect(hasEditsToPush()).resolves.toBe(false);
  await expect(pushInBackground(api)).resolves.toBe('done');
  expect(mockRun).not.toHaveBeenCalled();
});

it.each<[string, () => Promise<unknown>, 'done' | 'retry']>([
  ['a server that is down', () => Promise.reject(new ApiError(503, '')), 'retry'],
  ['no network', () => Promise.reject(new TypeError('Network request failed')), 'retry'],
  ['an edit left in the queue', async () => ({ blocked: false, blockedCount: 0 }), 'retry'],
  ['a full account', async () => ({ blocked: true, blockedCount: 2 }), 'done'],
  ['a refusal on its merits', () => Promise.reject(new ApiError(400, '')), 'done'],
  ['a session the server ended', () => Promise.reject(new ApiError(401, '')), 'done'],
])('after %s', async (_name, run, expected) => {
  mockRun.mockImplementation(run);
  await expect(pushInBackground(api)).resolves.toBe(expected);
});

// Specs for the bearer token each client sends. The plain client reads the module
// session per request — right for the app, where one lifecycle owner changes it.
// A bound client sends the token of the one record it was bound to, whatever the
// module session becomes: the iOS share extension's upload binds the record its
// owner check passed (share-store.ts, uploadQueuedDraft), because in that process
// a second share can load another account's session between the first upload's
// requests. The second spec is that case, request by request.

import {
  defineEndpoint,
  isRetryableTransportError,
  isTransientSyncFailure,
  SESSION_ERROR,
  z,
} from '@stxapps/shared';

import { getSession, notifySessionVerdict, type SessionRecord } from '../data/session-store';
import { createAuthApiClient } from './auth-api-client';

jest.mock('../data/session-store', () => ({
  getSession: jest.fn(() => null),
  notifySessionVerdict: jest.fn(),
}));

const pingEndpoint = defineEndpoint({
  method: 'POST',
  path: '/v1/test/ping',
  request: z.object({}),
  response: z.object({ ok: z.literal(true) }),
});

function record(username: string): SessionRecord {
  return {
    username,
    token: `token-${username}`,
    encryptionKey: new Uint8Array(32),
    state: 'active',
    generation: `generation-${username}`,
  };
}

let fetchMock: jest.Mock;
const currentSession = getSession as jest.Mock;
const verdicts = notifySessionVerdict as jest.Mock;

function sentTokens(): (string | null)[] {
  return fetchMock.mock.calls.map(([, init]) =>
    new Headers((init as RequestInit | undefined)?.headers).get('authorization'),
  );
}

beforeEach(() => {
  fetchMock = jest.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  currentSession.mockReset().mockReturnValue(null);
  verdicts.mockClear();
});

const api = createAuthApiClient({ baseUrl: 'https://api.test' });

it('the plain client sends the module session’s token at the time of each request', async () => {
  currentSession.mockReturnValue(record('alice'));
  await api.call(pingEndpoint, {});
  currentSession.mockReturnValue(record('bob'));
  await api.call(pingEndpoint, {});
  currentSession.mockReturnValue(null);
  await api.call(pingEndpoint, {});

  expect(sentTokens()).toEqual(['Bearer token-alice', 'Bearer token-bob', null]);
});

// Expo's fetch, the global one on a phone, rejects with a plain Error.
it.each([
  ['signed out', null],
  ['signed in', record('alice')],
])('a request with no answer reads as the network, %s', async (_name, session) => {
  currentSession.mockReturnValue(session);
  fetchMock.mockRejectedValue(new Error('java.net.UnknownHostException: no address'));
  const err: unknown = await api.call(pingEndpoint, {}).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(TypeError);
  expect(isTransientSyncFailure(err)).toBe(true);
  expect(isRetryableTransportError(err)).toBe(true);
});

it('a cancelled request does not', async () => {
  const cancelled = new AbortController();
  fetchMock.mockImplementation(async () => {
    cancelled.abort();
    throw new Error('aborted');
  });
  const err: unknown = await api
    .call(pingEndpoint, {}, { signal: cancelled.signal })
    .catch((e: unknown) => e);
  expect(isTransientSyncFailure(err)).toBe(false);
});

it('a bound client keeps sending its own record’s token after the module session changes', async () => {
  currentSession.mockReturnValue(record('alice'));
  const bound = api.withSession(record('alice'));
  await bound.call(pingEndpoint, {});
  // A second share in the same extension process loaded bob's mirrored session.
  currentSession.mockReturnValue(record('bob'));
  await bound.call(pingEndpoint, {});
  // And a sign-out in between leaves nothing in the module at all.
  currentSession.mockReturnValue(null);
  await bound.call(pingEndpoint, {});

  expect(sentTokens()).toEqual(['Bearer token-alice', 'Bearer token-alice', 'Bearer token-alice']);
});

it('a bound client reports a session verdict under its own record’s generation', async () => {
  currentSession.mockReturnValue(record('bob'));
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ error: SESSION_ERROR.expired }), { status: 401 }),
  );

  await expect(api.withSession(record('alice')).call(pingEndpoint, {})).rejects.toThrow();

  expect(verdicts).toHaveBeenCalledWith(
    expect.objectContaining({ generation: 'generation-alice' }),
  );
});

// The Android background upload's client: a wipe decided with nobody looking.
it('a client told not to report verdicts keeps them to itself, bound or not', async () => {
  fetchMock.mockImplementation(
    async () => new Response(JSON.stringify({ error: SESSION_ERROR.revoked }), { status: 401 }),
  );
  currentSession.mockReturnValue(record('alice'));
  const quiet = createAuthApiClient({ baseUrl: 'https://api.test', reportVerdicts: false });
  await expect(quiet.call(pingEndpoint, {})).rejects.toThrow();
  await expect(quiet.withSession(record('alice')).call(pingEndpoint, {})).rejects.toThrow();
  expect(verdicts).not.toHaveBeenCalled();

  await expect(api.call(pingEndpoint, {})).rejects.toThrow();
  expect(verdicts).toHaveBeenCalledTimes(1);
});

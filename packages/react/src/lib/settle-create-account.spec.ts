// A create-account that failed AFTER the account was written used to say "please try
// again", and the retry then said the user's own name was taken (staging, 2026-12-07,
// docs/server-storage.md, _a write D1 dropped_). The hook now asks the password door
// before it gives up. These pin the two halves that keep that honest: which failures
// get asked about at all, and what each answer from the door means.

import {
  type ApiClient,
  ApiError,
  ApiTimeoutError,
  readPasswordDoorEndpoint,
  signInEndpoint,
} from '@stxapps/shared';

import {
  createAccountMayHaveLanded,
  settleCreateAccount,
  type SettleCreateAccountInput,
} from './settle-create-account';

const SENT: SettleCreateAccountInput = {
  username: 'alice',
  passwordDoor: { wrappedDek: 'a1b2c3', iv: 'd4e5f6' },
  signer: {
    ed25519PublicKey: 'pk',
    mlDsa87PublicKey: () => Promise.resolve('pq'),
    signProof: () => Promise.resolve({ ed25519: 'sig', mlDsa87: 'pqsig' }),
  },
};

let doorAnswer: () => Promise<unknown>;
let signInAnswer: () => Promise<unknown>;
const call = jest.fn((endpoint: unknown, _input: unknown) => {
  if (endpoint === readPasswordDoorEndpoint) return doorAnswer();
  if (endpoint === signInEndpoint) return signInAnswer();
  return Promise.reject(new Error('unexpected endpoint'));
});
const api = { call } as unknown as ApiClient;

beforeEach(() => {
  call.mockClear();
  doorAnswer = () => Promise.resolve(SENT.passwordDoor);
  signInAnswer = () => Promise.resolve({ token: 'tok' });
});

describe('createAccountMayHaveLanded', () => {
  // The server writes the account before it issues the session, so a 5xx is no proof
  // that nothing was kept — the specimen was a 500 over a written account.
  it.each([
    ['a 500', new ApiError(500, '{"error":"internal_error"}')],
    ['a 503', new ApiError(503, '')],
    ['our deadline', new ApiTimeoutError(60_000)],
    ['a dropped connection', new TypeError('Failed to fetch')],
  ])('asks the door after %s', (_, err) => {
    expect(createAccountMayHaveLanded(err)).toBe(true);
  });

  // A refusal comes before the claim and the write, so nothing of ours can be there, and
  // each keeps its own message (taken, limited for the day).
  it.each([
    ['a 409', new ApiError(409, '{"error":"username_taken"}')],
    ['a 429', new ApiError(429, '{"error":"signup_limited"}')],
    ['a 400', new ApiError(400, '')],
    ['a bug', new Error('boom')],
  ])('does not ask after %s', (_, err) => {
    expect(createAccountMayHaveLanded(err)).toBe(false);
  });
});

describe('settleCreateAccount', () => {
  it('signs in with the held keys when the door is the one this request sent', async () => {
    const signProof = jest.fn(SENT.signer.signProof);
    const signer = { ...SENT.signer, signProof };
    expect(await settleCreateAccount(api, { ...SENT, signer })).toEqual({
      outcome: 'signed-in',
      session: { token: 'tok' },
    });
    // The sign-in proves the same keys, for the same canonical name.
    const signInCall = call.mock.calls.find(([endpoint]) => endpoint === signInEndpoint);
    if (!signInCall) throw new Error('no sign-in call');
    const { payload, signatures } = signInCall[1] as { payload: string; signatures: unknown };
    expect(JSON.parse(payload)).toMatchObject({ v: 2, action: 'sign-in', username: 'alice' });
    expect(signProof).toHaveBeenCalledWith(payload);
    expect(signatures).toEqual({ ed25519: 'sig', mlDsa87: 'pqsig' });
  });

  it('says nothing was created when there is no door under the name', async () => {
    doorAnswer = () => Promise.reject(new ApiError(404, ''));
    expect(await settleCreateAccount(api, SENT)).toEqual({ outcome: 'not-created' });
    expect(call).not.toHaveBeenCalledWith(signInEndpoint, expect.anything());
  });

  // A lost answer can hide a 409: another sign-up took the name between the
  // availability check and the claim. Its door is not ours, and signing in to it with
  // our key would only be refused.
  it.each([
    ['wrapped DEK', { ...SENT.passwordDoor, wrappedDek: 'ffffff' }],
    ['nonce', { ...SENT.passwordDoor, iv: 'ffffff' }],
  ])('reads a door with a different %s as taken by someone else', async (_, other) => {
    doorAnswer = () => Promise.resolve(other);
    expect(await settleCreateAccount(api, SENT)).toEqual({ outcome: 'taken' });
    expect(call).not.toHaveBeenCalledWith(signInEndpoint, expect.anything());
  });

  it('matches the door regardless of hex case', async () => {
    doorAnswer = () =>
      Promise.resolve({ wrappedDek: SENT.passwordDoor.wrappedDek.toUpperCase(), iv: 'D4E5F6' });
    expect(await settleCreateAccount(api, SENT)).toMatchObject({ outcome: 'signed-in' });
  });

  // Not 'not-created': that would put "try again" in front of an account that may be
  // there, which is the bug this settles.
  it.each([
    ['a dropped connection', new TypeError('Failed to fetch')],
    ['a 500', new ApiError(500, '')],
    ['our deadline', new ApiTimeoutError(60_000)],
  ])('leaves it unknown when the door read fails with %s', async (_, err) => {
    doorAnswer = () => Promise.reject(err);
    expect(await settleCreateAccount(api, SENT)).toEqual({ outcome: 'unknown' });
  });

  it('reports an account that is ours but could not be signed in to', async () => {
    signInAnswer = () => Promise.reject(new ApiError(500, ''));
    expect(await settleCreateAccount(api, SENT)).toEqual({ outcome: 'created-sign-in-failed' });
  });
});

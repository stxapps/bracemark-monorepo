// The half of a key change that both apps share. What has to be right is what it SAYS after
// a request that didn't answer cleanly: "nothing changed" to someone whose old password has
// just stopped working locks them out, and so does "it changed" to someone who then throws
// the old one away. The server's own rules are the api's to test.

import {
  type ApiClient,
  ApiError,
  ApiTimeoutError,
  dataMoveStatusEndpoint,
  readPasswordDoorEndpoint,
  ROTATE_KEYS_ERROR,
  rotateKeysEndpoint,
  signInEndpoint,
} from '@stxapps/shared';

import {
  commitRotation,
  type PreparedRotation,
  prepareRotation,
  type PrepareRotationDeps,
  RotatedSignInFailedError,
  RotationBlockedError,
  RotationSyncError,
  RotationUnconfirmedError,
  SamePasswordError,
} from './rotate-keys';

const signer = (name: string) => ({
  ed25519PublicKey: `${name}-ed`,
  mlDsa87PublicKey: async () => `${name}-pq`,
  signProof: async () => ({ ed25519: `${name}-sig`, mlDsa87: `${name}-pqsig` }),
  encryptionKey: `${name}-key`,
});
const bytes = (n: number) => new Uint8Array([n]);
const keys = {
  current: signer('old'),
  next: signer('new'),
  passwordDoor: { wrappedDek: bytes(1), iv: bytes(2) },
  recoveryDoor: { wrappedDek: bytes(3), iv: bytes(4) },
  previousDataKey: { wrappedKey: bytes(5), iv: bytes(6) },
};
const OUR_DOOR = { wrappedDek: '01', iv: '02' };
const OLD_DOOR = { wrappedDek: 'aa', iv: 'bb' };

type Answer = unknown | Error | (() => unknown);
function apiThat(answers: Map<unknown, Answer>): { api: ApiClient; asked: unknown[] } {
  const asked: unknown[] = [];
  const call = async (endpoint: unknown) => {
    asked.push(endpoint);
    const answer = answers.get(endpoint);
    const value = typeof answer === 'function' ? (answer as () => unknown)() : answer;
    if (value instanceof Error) throw value;
    if (value === undefined) throw new Error('unexpected endpoint');
    return value;
  };
  return { api: { call } as unknown as ApiClient, asked };
}
const refusal = (status: number, error: string, retryAfter?: number) =>
  new ApiError(status, JSON.stringify({ error }), retryAfter);

beforeEach(() => jest.useFakeTimers({ advanceTimers: true, now: 1_000_000 }));
afterEach(() => jest.useRealTimers());

// Retries wait on real-looking delays; run them out.
async function settle<T>(work: Promise<T>): Promise<T | Error> {
  const caught = work.catch((err: Error) => err);
  await jest.runAllTimersAsync();
  return caught;
}

describe('prepareRotation', () => {
  const deps = (patch: Partial<PrepareRotationDeps<string>> = {}) => ({
    username: 'alice',
    newId: () => 'move-1',
    sync: jest.fn().mockResolvedValue({ blockedCount: 0 }),
    isCurrentPassword: jest.fn().mockResolvedValue(false),
    makeKeys: jest.fn().mockResolvedValue(keys),
    ...patch,
  });
  const open = (blocked?: unknown) =>
    apiThat(new Map([[dataMoveStatusEndpoint, { state: 'open', dataEpoch: 3, blocked }]])).api;

  it('makes the keys from the epoch the server is at, and asks it to change nothing', async () => {
    const { api, asked } = apiThat(
      new Map([[dataMoveStatusEndpoint, { state: 'open', dataEpoch: 3 }]]),
    );
    const made = deps({ sync: jest.fn().mockResolvedValue({ blockedCount: 2 }) });

    const prepared = await prepareRotation({ ...made, api });

    expect(asked).toEqual([dataMoveStatusEndpoint]);
    expect(prepared.fields).toMatchObject({
      username: 'alice',
      moveId: 'move-1',
      fromEpoch: 3,
      passwordDoor: OUR_DOOR,
      recoveryDoor: { wrappedDek: '03', iv: '04' },
      previousDataKey: { wrappedKey: '05', iv: '06' },
    });
    // The code the person is shown is the one the keys were made with.
    expect(made.makeKeys).toHaveBeenCalledWith(prepared.recoveryCode);
    // Changes a full account can't take don't stand in the way. They are said.
    expect(prepared.blockedCount).toBe(2);
  });

  it.each([
    ['one still being finished', { state: 'moving' }, 'unfinished', undefined],
    [
      'the limit',
      { state: 'open', dataEpoch: 3, blocked: { reason: 'limit', until: 99 } },
      'limit',
      99,
    ],
  ])('says no before any work, for %s', async (_, status, reason, until) => {
    const { api } = apiThat(new Map([[dataMoveStatusEndpoint, status]]));
    const made = deps();

    await expect(prepareRotation({ ...made, api })).rejects.toMatchObject({ reason, until });
    expect(made.makeKeys).not.toHaveBeenCalled();
    expect(made.sync).not.toHaveBeenCalled();
  });

  // Whoever may know the old password could open the new key with it, so the change would
  // be for nothing. No form can catch this for someone who came in with the recovery code.
  it('refuses the current password as the new one', async () => {
    const made = deps({ isCurrentPassword: jest.fn().mockResolvedValue(true) });
    await expect(prepareRotation({ ...made, api: open() })).rejects.toBeInstanceOf(
      SamePasswordError,
    );
    expect(made.makeKeys).not.toHaveBeenCalled();
  });

  it('stops when this device can’t sync first', async () => {
    const made = deps({ sync: jest.fn().mockRejectedValue(new TypeError('offline')) });
    await expect(prepareRotation({ ...made, api: open() })).rejects.toBeInstanceOf(
      RotationSyncError,
    );
  });
});

describe('commitRotation', () => {
  const prepared = {
    username: 'alice',
    recoveryCode: 'CODE',
    blockedCount: 0,
    keys,
    fields: {
      action: 'rotate-keys',
      username: 'alice',
      moveId: 'move-1',
      fromEpoch: 3,
      passwordDoor: OUR_DOOR,
      recoveryDoor: { wrappedDek: '03', iv: '04' },
      previousDataKey: { wrappedKey: '05', iv: '06' },
    },
  } as PreparedRotation<string>;
  const commit = (
    rotate: Answer,
    door: Answer,
    signIn: Answer = { token: 'tok-new' },
    // A rotation of its own unless given: what went unanswered is remembered by the object.
    rotation: PreparedRotation<string> = { ...prepared },
  ) =>
    settle(
      commitRotation(
        apiThat(
          new Map<unknown, Answer>([
            [rotateKeysEndpoint, rotate],
            [readPasswordDoorEndpoint, door],
            [signInEndpoint, signIn],
          ]),
        ).api,
        rotation,
      ),
    );

  it('signs in with the new keys', async () => {
    await expect(commit({ ok: true }, OUR_DOOR)).resolves.toEqual({ token: 'tok-new' });
  });

  // Every one of these answers has been given to a change that worked: the first try
  // landed, ended this session, and a retry met the account as it is now.
  it.each([
    ['no answer', new ApiTimeoutError(1)],
    ['a dropped connection', new TypeError('Failed to fetch')],
    ['an ended session', refusal(401, 'session_expired')],
    ['a conflict', refusal(409, ROTATE_KEYS_ERROR.stale)],
  ])('goes on after %s when the door is the one it sent', async (_, failure) => {
    await expect(commit(failure, OUR_DOOR)).resolves.toEqual({ token: 'tok-new' });
  });

  it.each([
    ['no answer, and the old door for now', new ApiTimeoutError(1), OLD_DOOR],
    ['a server error, and the old door for now', new ApiError(503, ''), OLD_DOOR],
    ['a refusal, and nobody to ask', refusal(401, 'session_expired'), new TypeError('offline')],
  ])('claims neither outcome after %s', async (_, failure, door) => {
    await expect(commit(failure, door)).resolves.toBeInstanceOf(RotationUnconfirmedError);
  });

  it.each([
    [ROTATE_KEYS_ERROR.unfinished, 'unfinished', undefined],
    [ROTATE_KEYS_ERROR.stale, 'moved', undefined],
    [ROTATE_KEYS_ERROR.limit, 'limit', 60],
  ])('says nothing changed, and why, after %s', async (code, reason, retryAfter) => {
    const err = await commit(refusal(409, code, retryAfter), OLD_DOOR);
    expect(err).toBeInstanceOf(RotationBlockedError);
    expect(err).toMatchObject({ reason });
    const { until } = err as RotationBlockedError;
    if (retryAfter === undefined) expect(until).toBeUndefined();
    else expect(until).toBeGreaterThanOrEqual(1_000_000 + retryAfter * 1000);
  });

  // "Nothing was changed. Delete the new ones if you saved them", and then the first request
  // lands: those were the only way in.
  it('does not take a second press’s refusal for the first one’s answer', async () => {
    const rotation = { ...prepared };
    const press = (failure: Answer, door: Answer) => commit(failure, door, undefined, rotation);
    const refused = refusal(429, 'rate_limited');

    await expect(press(new ApiTimeoutError(1), OLD_DOOR)).resolves.toBeInstanceOf(
      RotationUnconfirmedError,
    );
    await expect(press(refused, OLD_DOOR)).resolves.toBeInstanceOf(RotationUnconfirmedError);

    // Landed after all, or past the time it could.
    await expect(press(refused, OUR_DOOR)).resolves.toEqual({ token: 'tok-new' });
    jest.setSystemTime(Date.now() + 11 * 60_000);
    await expect(press(refused, OLD_DOOR)).resolves.toBe(refused);
  });

  it('never calls a failed sign-in a failed change', async () => {
    const failed = await commit({ ok: true }, OUR_DOOR, refusal(400, 'nope'));
    expect(failed).toBeInstanceOf(RotatedSignInFailedError);
  });
});

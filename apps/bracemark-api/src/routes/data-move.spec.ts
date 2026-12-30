import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';

import {
  AUTH_PROOF_V2_CONTEXT,
  bytesToHex,
  changePasswordEndpoint,
  createAccountEndpoint,
  DATA_MOVE_ERROR,
  dataDeleteAllEndpoint,
  dataMoveCommitEndpoint,
  dataMoveNextEndpoint,
  type DataMoveNextResponse,
  dataMoveOpenEndpoint,
  type DataMoveOpenResponse,
  dataMovePrepareEndpoint,
  dataMoveSettleEndpoint,
  dataMoveSignEndpoint,
  type DataMoveSignResponse,
  type DataMoveStatus,
  dataMoveStatusEndpoint,
  deleteAccountEndpoint,
  filesListEndpoint,
  filesSignEndpoint,
  filesUsageEndpoint,
  opsCommitEndpoint,
  opsListEndpoint,
  readPasswordDoorEndpoint,
  ROTATE_KEYS_ERROR,
  rotateKeysEndpoint,
  ROTATION_LIMIT,
  SESSION_ERROR,
  type SignedUrl,
  signInEndpoint,
  signOutEndpoint,
  SYNC_ERROR,
  utf8,
} from '@stxapps/shared';

import { at } from '../../test/user-data';
import { app } from '../app';
import { accountKeysRepo } from '../db/repositories/account-keys';
import { dataMovesRepo } from '../db/repositories/data-moves';
import { usernamesRepo } from '../db/repositories/usernames';
import { usersRepo } from '../db/repositories/users';
import { PUT_GRANT_MS, userDataStub } from '../do/user-data';
import { parseDataId } from '../lib/data-id';
import { userFileKey } from '../r2/keys';
import { sweepDeletedAccounts } from '../services/account';
import { cleanMoves } from '../services/data-move';
import { reportRotations } from '../services/rotation-report';
import { issueSession } from '../services/session';

// Key rotation end to end through the real routes (services/data-move.ts): real
// signatures from two sets of keys, a real bucket, and a real DO per epoch. The files are
// text, and "re-sealing" one swaps its first word for another of the same length, which is
// the property the real frame has: the copy is exactly as long as the original.
//
// Most of what is here would be silent if it broke. A new epoch that looked empty for one
// request would make a device delete its own library, with no error anywhere.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const context = utf8(AUTH_PROOF_V2_CONTEXT);
const OLD_DOOR = { wrappedDek: 'aa'.repeat(48), iv: 'ab'.repeat(12) };
const NEW_DOOR = { wrappedDek: 'ba'.repeat(48), iv: 'bb'.repeat(12) };
const NEW_RECOVERY = { wrappedDek: 'ca'.repeat(48), iv: 'cb'.repeat(12) };
const PREVIOUS_DATA_KEY = { wrappedKey: 'da'.repeat(48), iv: 'db'.repeat(12) };

interface Keys {
  ed: CryptoKeyPair;
  edHex: string;
  pqSecret: Uint8Array;
  pqHex: string;
}

async function newKeys(): Promise<Keys> {
  const ed = (await crypto.subtle.generateKey('Ed25519', true, [
    'sign',
    'verify',
  ])) as CryptoKeyPair;
  const raw = (await crypto.subtle.exportKey('raw', ed.publicKey)) as ArrayBuffer;
  const pq = ml_dsa87.keygen(crypto.getRandomValues(new Uint8Array(32)));
  return {
    ed,
    edHex: bytesToHex(new Uint8Array(raw)),
    pqSecret: pq.secretKey,
    pqHex: bytesToHex(pq.publicKey),
  };
}

async function signaturesOf(keys: Keys, payload: string) {
  const ed = await crypto.subtle.sign('Ed25519', keys.ed.privateKey, utf8(payload));
  return {
    ed25519: bytesToHex(new Uint8Array(ed)),
    mlDsa87: bytesToHex(ml_dsa87.sign(utf8(payload), keys.pqSecret, { context })),
  };
}

const payloadOf = (action: string, username: string, fields: object = {}) =>
  JSON.stringify({
    v: 2,
    algs: ['ed25519', 'ml-dsa-87'],
    action,
    username,
    timestamp: Date.now(),
    ...fields,
  });

// Each call from an address of its own: the tight tier would otherwise meet the suite.
let calls = 0;
async function call(
  endpoint: { method: string; path: string },
  body?: unknown,
  token?: string,
  bindings: Partial<typeof env> = {},
  ctx?: ExecutionContext,
): Promise<Response> {
  calls += 1;
  return app.request(
    `http://api.test${endpoint.path}`,
    {
      method: endpoint.method,
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': `203.0.${Math.floor(calls / 250)}.${calls % 250}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(endpoint.method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    },
    // The per-user limits would meet a fast spec. They are pinned in rate-limit.spec.ts.
    { ...env, API_RATE_LIMIT_TIGHT: undefined, API_RATE_LIMIT_ACCOUNT: undefined, ...bindings },
    ctx,
  );
}

// A database that runs `hook` once, just before the first statement matching `sql` is made:
// how a second request is put in the gap between two steps of the first.
function interrupted(db: D1Database, sql: RegExp, hook: () => Promise<unknown>): D1Database {
  let fired = false;
  const hooked = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, key) {
        if (key === 'bind') return (...args: unknown[]) => hooked(target.bind(...args));
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== 'function') return value;
        return async (...args: unknown[]) => {
          if (!fired) {
            fired = true;
            await hook();
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  return new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') {
        return (text: string) => {
          const stmt = target.prepare(text);
          return sql.test(text) ? hooked(stmt) : stmt;
        };
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

async function ok<T>(res: Response): Promise<T> {
  const text = await res.text();
  expect(res.status, text).toBeLessThan(300);
  return JSON.parse(text) as T;
}

const errorOf = async (res: Response) => ({
  status: res.status,
  code: ((await res.json()) as { error?: string }).error,
});

interface Account {
  username: string;
  userId: string;
  keys: Keys;
  token: string;
  epoch: number;
}

async function signIn(username: string, keys: Keys) {
  const payload = payloadOf('sign-in', username);
  return call(signInEndpoint, { payload, signatures: await signaturesOf(keys, payload) });
}

async function newAccount(username: string): Promise<Account> {
  const keys = await newKeys();
  const payload = payloadOf('create-account', username, {
    keys: { ed25519: keys.edHex, mlDsa87: keys.pqHex },
    passwordDoor: OLD_DOOR,
  });
  const { token } = await ok<{ token: string }>(
    await call(createAccountEndpoint, { payload, signatures: await signaturesOf(keys, payload) }),
  );
  const entry = await usernamesRepo(env.DIRECTORY_DB).findByUsername(username);
  return { username, userId: entry?.userId ?? '', keys, token, epoch: 0 };
}

const seal = (word: 'old' | 'new', path: string) => `${word}:${path}`;

async function seed(account: Account, paths: string[]) {
  for (const path of paths) {
    await env.USER_FILES.put(
      userFileKey(at(account.userId, account.epoch), path),
      seal('old', path),
    );
  }
  await ok(
    await call(
      opsCommitEndpoint,
      { ops: paths.map((path) => ({ op: 'put', path })) },
      account.token,
    ),
  );
}

async function rotateRequest(
  account: Account,
  next: Keys,
  { fields = {}, signedBy = next }: { fields?: object; signedBy?: Keys } = {},
) {
  const payload = payloadOf('rotate-keys', account.username, {
    moveId: crypto.randomUUID(),
    fromEpoch: account.epoch,
    newKeys: { ed25519: next.edHex, mlDsa87: next.pqHex },
    passwordDoor: NEW_DOOR,
    recoveryDoor: NEW_RECOVERY,
    previousDataKey: PREVIOUS_DATA_KEY,
    ...fields,
  });
  return {
    payload,
    signatures: await signaturesOf(account.keys, payload),
    newSignatures: await signaturesOf(signedBy, payload),
  };
}

// Rotate, and sign in with the new keys: the state every device finds until the copy ends.
async function rotate(account: Account): Promise<Account> {
  const keys = await newKeys();
  const { dataEpoch } = await ok<{ dataEpoch: number }>(
    await call(rotateKeysEndpoint, await rotateRequest(account, keys), account.token),
  );
  expect(dataEpoch).toBe(account.epoch + 1);
  const { token } = await ok<{ token: string }>(await signIn(account.username, keys));
  return { ...account, keys, token, epoch: dataEpoch };
}

const prepare = async (token: string) => {
  for (;;) {
    const { complete } = await ok<{ complete: boolean }>(
      await call(dataMovePrepareEndpoint, {}, token),
    );
    if (complete) return;
  }
};

const status = async (token: string) =>
  ok<DataMoveStatus>(await call(dataMoveStatusEndpoint, undefined, token));

const transfer = (signed: SignedUrl, method: 'GET' | 'PUT', body?: string) =>
  app.request(
    signed.url,
    {
      method,
      body,
      headers: {
        authorization: signed.authorization ?? '',
        ...(body !== undefined ? { 'content-length': String(body.length) } : {}),
      },
    },
    env,
  );

const read = async (signed: SignedUrl) =>
  new TextDecoder().decode(await (await transfer(signed, 'GET')).arrayBuffer());

const signMove = async (token: string, paths: string[], retry?: boolean) =>
  ok<DataMoveSignResponse>(await call(dataMoveSignEndpoint, { paths, retry }, token));

// One file from the old copy to the new, up to but not including its commit.
async function copy(file: DataMoveSignResponse['files'][number]) {
  const resealed = (await read(file.get)).replace(/^old:/, 'new:');
  const res = await transfer(file.put, 'PUT', resealed);
  const { receipt } = await ok<{ receipt: string }>(res);
  return { path: file.path, receipt };
}

// What a device does until nothing is left. `limit` stops it early, like a closed app.
async function move(token: string, limit = Infinity): Promise<number> {
  let copied = 0;
  let after: string | undefined;
  for (;;) {
    const next = await ok<DataMoveNextResponse>(await call(dataMoveNextEndpoint, { after }, token));
    const page = next.files.map((f) => f.path).slice(0, limit - copied);
    if (page.length === 0) return copied;
    const { files } = await signMove(token, page);
    const landed = [];
    for (const file of files) landed.push(await copy(file));
    if (landed.length > 0) {
      await ok(await call(dataMoveCommitEndpoint, { files: landed }, token));
    }
    copied += landed.length;
    after = page.at(-1);
  }
}

const open = async (token: string, acceptUnreadable = 0) =>
  ok<DataMoveOpenResponse>(await call(dataMoveOpenEndpoint, { acceptUnreadable }, token));

const listed = async (token: string) =>
  (await ok<{ files: { path: string }[] }>(await call(filesListEndpoint, undefined, token))).files
    .map((f) => f.path)
    .sort();

const objectsOf = async (userId: string) =>
  (await env.USER_FILES.list({ prefix: `users/${userId}` })).objects.map((o) => o.key);

const rowsOf = async (userId: string) =>
  (
    await env.ACCOUNTS_DB_1.prepare('SELECT * FROM data_moves WHERE user_id = ? ORDER BY to_epoch')
      .bind(userId)
      .all<Record<string, unknown>>()
  ).results;

// Let the cron run as if `ms` had passed since the move opened.
const cleanLater = (ms = 2 * HOUR_MS) => cleanMoves(env, Date.now() + ms);

const PATHS = ['links/a.enc', 'links/b.enc', 'tags/t.enc', 'files/f.enc', 'settings/layout.enc'];

describe('rotating the keys', () => {
  it('moves the whole library to the new keys, and deletes the old copy', async () => {
    const before = await newAccount('rotate-all');
    await seed(before, PATHS);
    const usage = await ok(await call(filesUsageEndpoint, undefined, before.token));

    const account = await rotate(before);
    await prepare(account.token);
    expect(await status(account.token)).toMatchObject({
      state: 'moving',
      listed: true,
      total: 5,
      left: 5,
      unreadable: 0,
      progress: null,
      previousDataKey: PREVIOUS_DATA_KEY,
    });
    // The settings page keeps its number while the files are on their way.
    expect(await ok(await call(filesUsageEndpoint, undefined, account.token))).toEqual(usage);

    expect(await move(account.token)).toBe(5);
    expect(await status(account.token)).toMatchObject({ left: 0, progress: { mine: true } });
    expect(await open(account.token)).toEqual({ result: 'open' });
    // It can't be done again until the old copy is gone.
    expect(await status(account.token)).toEqual({
      state: 'open',
      dataEpoch: 1,
      blocked: { reason: 'unfinished' },
    });

    expect(await listed(account.token)).toEqual([...PATHS].sort());
    expect(await ok(await call(filesUsageEndpoint, undefined, account.token))).toEqual(usage);
    // One op, newer than any cursor of the old epoch, which is what sends every device to a
    // full listing. An empty log would too, and again on every cycle after it, since a
    // listing over one has no stamp to claim.
    const log = await ok<{ ops: { op: string; path: string }[]; oldestUpdatedAt: number }>(
      await call(opsListEndpoint, undefined, account.token),
    );
    expect(log.ops).toMatchObject([{ op: 'put', path: 'tags/t.enc' }]);
    const { openedAt } = (await userDataStub(env, at(account.userId, 1)).epochState()) ?? {};
    expect(log.oldestUpdatedAt).toBe(openedAt);
    const { urls } = await ok<{ urls: SignedUrl[] }>(
      await call(
        filesSignEndpoint,
        { op: 'get', paths: ['links/a.enc'], via: 'api' },
        account.token,
      ),
    );
    expect(await read(urls[0])).toBe('new:links/a.enc');

    // Not at once: a read of the old copy can still be under way.
    await cleanMoves(env);
    expect(await objectsOf(account.userId)).toHaveLength(10);
    await cleanLater();
    expect(await objectsOf(account.userId)).toEqual(
      [...PATHS].sort().map((p) => `users/${account.userId}~1/${p}`),
    );
    const [row] = await rowsOf(account.userId);
    expect(row).toMatchObject({ paths: 5, unreadable: 0, previous_data_key: null });
    expect(row.cleaned_at).not.toBeNull();
  });

  it('ends the old keys, the old doors and the old sessions at once', async () => {
    const before = await newAccount('rotate-old');
    const other = await issueSession(env, { id: before.userId, accountDbId: '1' });
    const account = await rotate(before);

    expect(await errorOf(await signIn(before.username, before.keys))).toEqual({
      status: 401,
      code: 'invalid_credentials',
    });
    // Expired and NOT revoked: a revoked device erases edits it hasn't synced.
    for (const token of [before.token, other.token]) {
      expect(await errorOf(await call(opsListEndpoint, undefined, token))).toEqual({
        status: 401,
        code: SESSION_ERROR.expired,
      });
    }
    expect(await ok(await call(readPasswordDoorEndpoint, { username: account.username }))).toEqual(
      NEW_DOOR,
    );
    const doors = await accountKeysRepo(env.ACCOUNTS_DB_1).findByUserId(account.userId);
    expect(doors.map((d) => d.doorType).sort()).toEqual(['password', 'recovery']);
  });

  it('hands the old data key to a device that signs in during the move, and not after', async () => {
    const account = await rotate(await newAccount('rotate-previous'));
    const during = await ok(await signIn(account.username, account.keys));
    expect(during).toMatchObject({ previousDataKey: PREVIOUS_DATA_KEY });

    await prepare(account.token);
    await open(account.token);

    const after = await ok(await signIn(account.username, account.keys));
    expect(after).not.toHaveProperty('previousDataKey');
  });

  it.each([
    ['the current keys', 'invalid_credentials'],
    ['the new keys', 'invalid_signature'],
  ])('refuses a request that %s did not sign, and changes nothing', async (who, code) => {
    const account = await newAccount(`rotate-unsigned-${code.length}`);
    const next = await newKeys();
    const stranger = await newKeys();
    const request =
      who === 'the new keys'
        ? await rotateRequest(account, next, { signedBy: stranger })
        : await rotateRequest({ ...account, keys: stranger }, next);

    expect(await errorOf(await call(rotateKeysEndpoint, request, account.token))).toEqual({
      status: 401,
      code,
    });
    expect((await signIn(account.username, account.keys)).status).toBe(200);
    expect(await rowsOf(account.userId)).toEqual([]);
  });

  it('refuses a session of another account', async () => {
    const mine = await newAccount('rotate-mine');
    const theirs = await newAccount('rotate-theirs');
    const request = await rotateRequest(mine, await newKeys());

    expect((await call(rotateKeysEndpoint, request, theirs.token)).status).toBe(401);
    expect(await rowsOf(mine.userId)).toEqual([]);
  });

  // Two devices of one owner, or an owner and a thief: exactly one set of keys lands, whole.
  it('lets one of two rotations sent at once through', async () => {
    const account = await newAccount('rotate-twice');
    const nexts = [await newKeys(), await newKeys()];
    const requests = await Promise.all(nexts.map((k) => rotateRequest(account, k)));

    const results = await Promise.all(
      requests.map((r) => call(rotateKeysEndpoint, r, account.token)),
    );

    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    const winner = nexts[results.findIndex((r) => r.status === 200)];
    const user = await usersRepo(env.ACCOUNTS_DB_1).findById(account.userId);
    expect(user).toMatchObject({ dataEpoch: 1, ed25519PublicKey: winner.edHex });
    expect(await rowsOf(account.userId)).toHaveLength(1);
  });

  it('refuses a request made for an epoch the account has left', async () => {
    const account = await rotate(await newAccount('rotate-stale'));
    const request = await rotateRequest({ ...account, epoch: 0 }, await newKeys());

    expect(await errorOf(await call(rotateKeysEndpoint, request, account.token))).toEqual({
      status: 409,
      code: ROTATE_KEYS_ERROR.stale,
    });
  });

  // A password change that passed its check just before the rotation landed holds a door
  // around the OLD DEK. Stored, the password would open keys the account no longer has.
  it('refuses a door made for the keys before it', async () => {
    const before = await newAccount('rotate-door-race');
    const account = await rotate(before);
    const keys = accountKeysRepo(env.ACCOUNTS_DB_1);
    const late = await keys
      .upsertStmt({
        userId: account.userId,
        dataEpoch: 0,
        doorType: 'password',
        wrappedDek: new Uint8Array(48),
        iv: new Uint8Array(12),
      })
      .run();

    expect(late.meta.changes).toBe(0);
    const door = await keys.findByUserIdAndDoorType(account.userId, 'password');
    expect(bytesToHex(door?.wrappedDek ?? new Uint8Array())).toBe(NEW_DOOR.wrappedDek);
  });

  // The person would keep a password that opens nothing.
  it('says no to a password change that a rotation overtook', async () => {
    const before = await newAccount('rotate-door-late');
    const next = await newKeys();
    const rotation = await rotateRequest(before, next);
    const late = { wrappedDek: 'ea'.repeat(48), iv: 'eb'.repeat(12) };
    const payload = payloadOf('change-password', before.username, { passwordDoor: late });
    const body = { payload, signatures: await signaturesOf(before.keys, payload) };
    const db = interrupted(env.ACCOUNTS_DB_1, /INSERT INTO account_keys/, async () =>
      ok(await call(rotateKeysEndpoint, rotation, before.token)),
    );

    const res = await call(changePasswordEndpoint, body, before.token, { ACCOUNTS_DB_1: db });

    expect(await errorOf(res)).toEqual({ status: 401, code: 'invalid_credentials' });
    expect(await ok(await call(readPasswordDoorEndpoint, { username: before.username }))).toEqual(
      NEW_DOOR,
    );
  });

  // The rotation ends the sessions it finds, and this one is written a moment later.
  it('gives no session to a sign-in that a rotation overtook', async () => {
    const before = await newAccount('rotate-sign-in-late');
    const rotation = await rotateRequest(before, await newKeys());
    const payload = payloadOf('sign-in', before.username);
    const body = { payload, signatures: await signaturesOf(before.keys, payload) };
    const db = interrupted(env.SESSIONS_DB, /INSERT INTO sessions/, async () =>
      ok(await call(rotateKeysEndpoint, rotation, before.token)),
    );

    const res = await call(signInEndpoint, body, undefined, { SESSIONS_DB: db });

    expect(await errorOf(res)).toEqual({ status: 401, code: 'invalid_credentials' });
    const live = await env.SESSIONS_DB.prepare(
      'SELECT id FROM sessions WHERE user_id = ? AND data_epoch = 0 AND expires_at > ?',
    )
      .bind(before.userId, Date.now())
      .all();
    expect(live.results).toEqual([]);
  });

  // Either half unproved would tie the account to a key nobody may hold.
  it.each(['ed25519', 'mlDsa87'] as const)('needs the new %s key to sign too', async (half) => {
    const account = await newAccount(`rotate-half-${half.toLowerCase()}`);
    const request = await rotateRequest(account, await newKeys());
    const forged = await signaturesOf(await newKeys(), request.payload);
    const newSignatures = { ...request.newSignatures, [half]: forged[half] };

    const res = await call(rotateKeysEndpoint, { ...request, newSignatures }, account.token);

    expect(await errorOf(res)).toEqual({ status: 401, code: 'invalid_signature' });
    expect(await rowsOf(account.userId)).toEqual([]);
  });

  // The read is only for a line in the log.
  it('ends the old sessions even when the database fails right after the switch', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = await newAccount('rotate-read-fails');
    const request = await rotateRequest(before, await newKeys());
    let switched = false;
    const db = new Proxy(env.ACCOUNTS_DB_1, {
      get(target, key) {
        if (key === 'batch') {
          return async (statements: D1PreparedStatement[]) => {
            const done = await target.batch(statements);
            switched = true;
            return done;
          };
        }
        return (text: string) => {
          if (switched) throw new Error('D1_ERROR: Network connection lost');
          return target.prepare(text);
        };
      },
    });

    await ok(await call(rotateKeysEndpoint, request, before.token, { ACCOUNTS_DB_1: db }));

    expect(await errorOf(await call(opsListEndpoint, undefined, before.token))).toEqual({
      status: 401,
      code: SESSION_ERROR.expired,
    });
    const old = await userDataStub(env, at(before.userId)).epochState();
    expect(old).toMatchObject({ state: 'sealed' });
    error.mockRestore();
  });

  // A client that times out hangs up, and that cancels the request. Between switching the
  // keys and ending the old sessions it must not be.
  it('is not cut off by a client that goes away', async () => {
    const account = await newAccount('rotate-hang-up');
    const held: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (work: Promise<unknown>) => void held.push(work),
      passThroughOnException: () => undefined,
      props: {},
    } as unknown as ExecutionContext;
    const request = await rotateRequest(account, await newKeys());

    const answer = call(rotateKeysEndpoint, request, account.token, {}, ctx);
    await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
    await Promise.all(held);

    expect(await userDataStub(env, at(account.userId)).epochState()).toMatchObject({
      state: 'sealed',
    });
    await ok(await answer);
  });

  it('ends the old sessions even when the old epoch can’t be sealed', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = await newAccount('rotate-seal-fails');
    const request = await rotateRequest(before, await newKeys());
    const old = env.USER_DATA.idFromName(before.userId).toString();
    const USER_DATA = new Proxy(env.USER_DATA, {
      get(target, key) {
        if (key !== 'get') {
          const value = Reflect.get(target, key) as unknown;
          return typeof value === 'function'
            ? (value as (...a: unknown[]) => unknown).bind(target)
            : value;
        }
        return (id: DurableObjectId) => {
          const stub = target.get(id);
          if (id.toString() !== old) return stub;
          return new Proxy(stub, {
            get(real, method) {
              if (method === 'seal') return () => Promise.reject(new Error('the object was reset'));
              // Called ON the stub: an RPC method is a stub too, and has no `apply` of its own.
              const calls = real as unknown as Record<
                string | symbol,
                (...a: unknown[]) => unknown
              >;
              return (...args: unknown[]) => calls[method](...args);
            },
          });
        };
      },
    });

    await ok(await call(rotateKeysEndpoint, request, before.token, { USER_DATA }));

    expect((await call(opsListEndpoint, undefined, before.token)).status).toBe(401);
    error.mockRestore();
  });

  it('allows a password change while the files are moving', async () => {
    const account = await rotate(await newAccount('rotate-password'));
    const changed = { wrappedDek: 'ea'.repeat(48), iv: 'eb'.repeat(12) };
    const payload = payloadOf('change-password', account.username, { passwordDoor: changed });
    const signatures = await signaturesOf(account.keys, payload);

    await ok(await call(changePasswordEndpoint, { payload, signatures }, account.token));

    const served = await call(readPasswordDoorEndpoint, { username: account.username });
    expect(await ok(served)).toEqual(changed);
    expect((await status(account.token)).state).toBe('moving');
  });
});

describe('the rotation limit', () => {
  async function finish(account: Account): Promise<Account> {
    await prepare(account.token);
    await move(account.token);
    expect(await open(account.token)).toEqual({ result: 'open' });
    return account;
  }

  it('refuses a second rotation until the first one is cleaned', async () => {
    const account = await finish(await rotate(await newAccount('limit-unfinished')));
    const again = async () =>
      call(rotateKeysEndpoint, await rotateRequest(account, await newKeys()), account.token);

    expect(await errorOf(await again())).toEqual({
      status: 409,
      code: ROTATE_KEYS_ERROR.unfinished,
    });
    await cleanLater();
    expect((await again()).status).toBe(200);
  });

  it('refuses the one past the limit before anything changes, and says when to come back', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let account = await newAccount('limit-count');
    for (let i = 0; i < ROTATION_LIMIT.count; i++) {
      expect(await status(account.token)).toEqual({ state: 'open', dataEpoch: i });
      account = await finish(await rotate(account));
      await cleanLater();
    }
    // Said up front too, before anyone writes down a new password.
    expect(await status(account.token)).toMatchObject({
      blocked: { reason: 'limit', until: expect.any(Number) as number },
    });

    const res = await call(
      rotateKeysEndpoint,
      await rotateRequest(account, await newKeys()),
      account.token,
    );
    const wait = Number(res.headers.get('retry-after'));
    expect(await errorOf(res)).toEqual({ status: 429, code: ROTATE_KEYS_ERROR.limit });
    expect(wait).toBeGreaterThan((ROTATION_LIMIT.days - 1) * 86_400);
    expect(wait).toBeLessThanOrEqual(ROTATION_LIMIT.days * 86_400);
    // Still the account it was: the session works and the epoch is readable.
    expect((await call(opsListEndpoint, undefined, account.token)).status).toBe(200);
    expect(warn.mock.calls.flat().join('\n')).toContain(account.userId);
    warn.mockRestore();
  });

  it('never refuses a move that has started', async () => {
    let account = await newAccount('limit-started');
    for (let i = 1; i < ROTATION_LIMIT.count; i++) {
      account = await finish(await rotate(account));
      await cleanLater();
    }
    await seed(account, ['links/last.enc']);
    // The last one allowed: from here every call has to go through.
    await finish(await rotate(account));
  });
});

// The rule everything else rests on. A released app takes an empty log as "list everything
// and delete what isn't listed", so a half-copied epoch must never answer a read.
describe('an epoch that is still being copied', () => {
  it('answers no sync route, and every refusal is a 503', async () => {
    const before = await newAccount('staging-routes');
    await seed(before, PATHS);
    const { token } = await rotate(before);
    const put = { op: 'put', paths: ['links/a.enc'] };
    const get = { op: 'get', paths: ['links/a.enc'] };

    const refused = await Promise.all(
      [
        call(opsListEndpoint, undefined, token),
        call(filesListEndpoint, undefined, token),
        call(filesSignEndpoint, put, token),
        call(filesSignEndpoint, get, token),
        call(filesSignEndpoint, { ...get, via: 'api' }, token),
        call(opsCommitEndpoint, { ops: [{ op: 'put', path: 'links/a.enc' }] }, token),
        call(opsCommitEndpoint, { ops: [{ op: 'delete', path: 'links/a.enc' }] }, token),
      ].map(async (res) => errorOf(await res)),
    );

    for (const answer of refused) {
      expect(answer).toEqual({ status: 503, code: SYNC_ERROR.dataMoving });
    }
    // 409 for this one: a released client takes a 5xx for "it may have run", and drops the
    // edits it hasn't pushed.
    const wipe = await call(dataDeleteAllEndpoint, { username: before.username }, token);
    expect(await errorOf(wipe)).toEqual({ status: 409, code: SYNC_ERROR.dataMoving });
    // A refused delete and a refused wipe left the source whole.
    expect(await objectsOf(before.userId)).toHaveLength(PATHS.length);
  });

  // The commit route deletes from the bucket before it writes the log. A refusal that came
  // only from the log would leave the file counted as copied, and gone.
  it('keeps a copied file when a delete of it is refused', async () => {
    const before = await newAccount('staging-delete');
    await seed(before, ['links/a.enc']);
    const account = await rotate(before);
    await prepare(account.token);
    await move(account.token);

    const ops = [{ op: 'delete', path: 'links/a.enc' }];
    const refused = await call(opsCommitEndpoint, { ops }, account.token);

    expect(await errorOf(refused)).toEqual({ status: 503, code: SYNC_ERROR.dataMoving });
    expect(await objectsOf(account.userId)).toHaveLength(2);
    expect(await open(account.token)).toEqual({ result: 'open' });
    expect(await listed(account.token)).toEqual(['links/a.enc']);
  });

  it('refuses an epoch nobody prepared, rather than answering an empty library', async () => {
    const stray = await issueSession(env, { id: 'staging-stray', accountDbId: '1', dataEpoch: 4 });

    for (const endpoint of [opsListEndpoint, filesListEndpoint, filesUsageEndpoint]) {
      expect(await errorOf(await call(endpoint, undefined, stray.token))).toEqual({
        status: 503,
        code: SYNC_ERROR.dataMoving,
      });
    }
  });

  it('keeps the old epoch sealed after it is cleaned, transfer counts gone', async () => {
    const before = await newAccount('staging-sealed');
    await seed(before, ['links/a.enc']);
    const account = await rotate(before);
    await prepare(account.token);
    await move(account.token);
    await open(account.token);
    await cleanLater();

    // A session that still points at epoch 0, by whatever bug.
    const stray = await issueSession(env, { id: account.userId, accountDbId: '1', dataEpoch: 0 });
    expect(await errorOf(await call(opsListEndpoint, undefined, stray.token))).toEqual({
      status: 503,
      code: SYNC_ERROR.dataMoving,
    });
    const left = await runInDurableObject(userDataStub(env, at(account.userId)), (_i, state) => ({
      state: state.storage.sql.exec('SELECT state FROM epoch_state').toArray(),
      budget: state.storage.sql.exec('SELECT * FROM transfer_budget').toArray(),
      sizes: state.storage.sql.exec('SELECT * FROM file_sizes').toArray(),
    }));
    expect(left).toEqual({ state: [{ state: 'sealed' }], budget: [], sizes: [] });
  });

  it('carries the month’s transfer counts over', async () => {
    const before = await newAccount('staging-counts');
    await seed(before, ['links/a.enc', 'links/b.enc']);
    const account = await rotate(before);
    await prepare(account.token);
    await move(account.token);

    const counts = await userDataStub(env, at(account.userId, 1)).transferCounts();
    expect(counts).toMatchObject({ commits: 2, moves: 2 });
  });

  it('carries them over a staged epoch a failed rotation left behind', async () => {
    const before = await newAccount('staging-counts-late');
    await userDataStub(env, at(before.userId, 1)).beginStaging(
      await userDataStub(env, at(before.userId)).transferCounts(),
    );
    await seed(before, ['links/a.enc', 'links/b.enc']);

    const account = await rotate(before);

    expect(account.epoch).toBe(1);
    const counts = await userDataStub(env, at(account.userId, 1)).transferCounts();
    expect(counts).toMatchObject({ commits: 2 });
  });
});

describe('tokens and receipts of the epoch before', () => {
  it('write to the old copy only, and vouch for nothing in the new one', async () => {
    const before = await newAccount('cross-epoch');
    const { urls } = await ok<{ urls: SignedUrl[] }>(
      await call(
        filesSignEndpoint,
        { op: 'put', paths: ['links/x.enc'], via: 'api' },
        before.token,
      ),
    );
    const { receipt } = await ok<{ receipt: string }>(
      await transfer(urls[0], 'PUT', 'old:links/x.enc'),
    );
    const account = await rotate(before);
    await prepare(account.token);

    // A receipt from epoch 0 is no receipt here, and there is no object either.
    const body = { files: [{ path: 'links/x.enc', receipt }] };
    expect(await ok(await call(dataMoveCommitEndpoint, body, account.token))).toEqual({
      done: [],
      failed: ['links/x.enc'],
    });
    // The token still writes, to the epoch it names and no other.
    await ok(await transfer(urls[0], 'PUT', 'old:links/x.enc'));
    expect(await objectsOf(account.userId)).toEqual([`users/${account.userId}/links/x.enc`]);
    expect(parseDataId(`${account.userId}~1`)).toEqual(at(account.userId, 1));
  });
});

describe('copying', () => {
  async function moving(username: string, paths: string[]): Promise<Account> {
    const before = await newAccount(username);
    await seed(before, paths);
    const account = await rotate(before);
    await prepare(account.token);
    return account;
  }
  const newObject = async (account: Account, path: string) =>
    (await env.USER_FILES.get(userFileKey(at(account.userId, account.epoch), path)))?.text();

  it('signs only what the old copy held, at exactly its size', async () => {
    const account = await moving('copy-sign', ['links/a.enc']);
    const { files, settled } = await signMove(account.token, ['links/a.enc', 'links/never.enc']);

    expect(files.map((f) => [f.path, f.size])).toEqual([['links/a.enc', 15]]);
    expect(settled).toEqual([]);
    for (const body of ['short', 'new:links/a.enc and more']) {
      expect((await transfer(files[0].put, 'PUT', body)).status).toBe(400);
    }
    expect(await newObject(account, 'links/a.enc')).toBeUndefined();
  });

  // The upload landed and its answer was lost, or another device was a moment earlier.
  it('answers a second upload with a receipt for the first, and keeps the first', async () => {
    const account = await moving('copy-twice', ['links/a.enc']);
    const { files } = await signMove(account.token, ['links/a.enc']);
    await copy(files[0]);

    const again = await ok<{ receipt: string }>(
      await transfer(files[0].put, 'PUT', 'xxx:links/a.enc'),
    );

    expect(await newObject(account, 'links/a.enc')).toBe('new:links/a.enc');
    const body = { files: [{ path: 'links/a.enc', receipt: again.receipt }] };
    expect(await ok(await call(dataMoveCommitEndpoint, body, account.token))).toEqual({
      done: ['links/a.enc'],
      failed: [],
    });
  });

  it('commits an upload whose receipt was lost, and can commit it twice', async () => {
    const account = await moving('copy-no-receipt', ['links/a.enc']);
    const { files } = await signMove(account.token, ['links/a.enc']);
    await copy(files[0]);
    const body = { files: [{ path: 'links/a.enc' }] };

    for (let i = 0; i < 2; i++) {
      expect(await ok(await call(dataMoveCommitEndpoint, body, account.token))).toEqual({
        done: ['links/a.enc'],
        failed: [],
      });
    }
    expect(await status(account.token)).toMatchObject({ total: 1, left: 0 });
  });

  it('goes on from where a closed app stopped, listing included', async () => {
    const before = await newAccount('copy-resume');
    await seed(before, PATHS);
    const first = await rotate(before);
    // A second device, before the first one had even listed the files.
    const { token } = await ok<{ token: string }>(await signIn(first.username, first.keys));
    expect(await status(token)).toMatchObject({ state: 'moving', listed: false, progress: null });
    expect(await open(token)).toEqual({ result: 'unfinished' });
    await prepare(token);
    await prepare(first.token);

    expect(await move(first.token, 2)).toBe(2);
    expect(await status(token)).toMatchObject({ left: 3, progress: { mine: false } });
    expect(await move(token)).toBe(3);
    // The first device signed a batch moments ago, so its uploads could still land.
    const waiting = await open(token);
    expect(waiting).toMatchObject({ result: 'wait' });
    await runInDurableObject(userDataStub(env, at(first.userId, 1)), (_i, state) => {
      state.storage.sql.exec(
        'UPDATE move_devices SET last_signed_at = last_signed_at - ?',
        PUT_GRANT_MS,
      );
    });
    expect(await open(token)).toEqual({ result: 'open' });
    expect(await listed(token)).toEqual([...PATHS].sort());
  });

  it('lets two devices work at once', async () => {
    const paths = Array.from({ length: 24 }, (_, i) => `links/${String(i).padStart(2, '0')}.enc`);
    const account = await moving('copy-two', paths);
    const { token } = await ok<{ token: string }>(await signIn(account.username, account.keys));

    await Promise.all([move(account.token), move(token)]);

    expect(await status(token)).toMatchObject({ total: 24, left: 0, unreadable: 0 });
    for (const path of paths) expect(await newObject(account, path)).toBe(`new:${path}`);
  });

  it('tells a device that comes back late that the move is over', async () => {
    const account = await moving('copy-over', ['links/a.enc']);
    await move(account.token);
    await open(account.token);

    const over = { status: 409, code: DATA_MOVE_ERROR.over };
    const files = [{ path: 'links/a.enc' }];
    const settle = { files: [{ path: 'links/a.enc', outcome: 'recheck' }] };
    expect(await errorOf(await call(dataMovePrepareEndpoint, {}, account.token))).toEqual(over);
    expect(await errorOf(await call(dataMoveNextEndpoint, {}, account.token))).toEqual(over);
    expect(
      await errorOf(await call(dataMoveSignEndpoint, { paths: ['links/a.enc'] }, account.token)),
    ).toEqual(over);
    expect(await errorOf(await call(dataMoveSettleEndpoint, settle, account.token))).toEqual(over);
    expect(await errorOf(await call(dataMoveCommitEndpoint, { files }, account.token))).toEqual(
      over,
    );
    expect(await open(account.token)).toEqual({ result: 'open' });
  });

  it('says an account that never rotated has nothing to copy', async () => {
    const account = await newAccount('copy-never');

    expect(await status(account.token)).toEqual({ state: 'open', dataEpoch: 0 });
    expect(await open(account.token)).toEqual({ result: 'open' });
    expect(await errorOf(await call(dataMovePrepareEndpoint, {}, account.token))).toEqual({
      status: 409,
      code: DATA_MOVE_ERROR.over,
    });
  });

  // The client's word is not enough for either: a file wrongly called gone is a file lost.
  it('looks for itself when a file is reported missing or resized', async () => {
    const account = await moving('copy-recheck', ['links/a.enc', 'links/b.enc', 'links/c.enc']);
    const old = (path: string) => userFileKey(at(account.userId), path);
    await env.USER_FILES.delete(old('links/a.enc'));
    await env.USER_FILES.put(old('links/b.enc'), 'old:links/b.enc, longer');

    const files = ['links/a.enc', 'links/b.enc', 'links/c.enc'].map((path) => ({
      path,
      outcome: 'recheck',
    }));
    const { states } = await ok<{ states: { path: string; state: string }[] }>(
      await call(dataMoveSettleEndpoint, { files }, account.token),
    );

    expect(Object.fromEntries(states.map((s) => [s.path, s.state]))).toEqual({
      'links/a.enc': 'gone',
      'links/b.enc': 'todo',
      'links/c.enc': 'todo',
    });
    expect(await move(account.token)).toBe(2);
    expect(await newObject(account, 'links/b.enc')).toBe('new:links/b.enc, longer');
    expect(await open(account.token)).toEqual({ result: 'open' });
  });

  it('needs the exact number of unreadable files accepted, and lets one be tried again', async () => {
    const account = await moving('copy-unreadable', ['links/a.enc', 'links/b.enc', 'links/c.enc']);
    const unreadable = (paths: string[]) =>
      call(
        dataMoveSettleEndpoint,
        { files: paths.map((path) => ({ path, outcome: 'unreadable' })) },
        account.token,
      );
    await ok(await unreadable(['links/a.enc', 'links/b.enc']));
    await move(account.token);
    // `done` is final: a slower device's failure doesn't undo a good copy.
    await ok(await unreadable(['links/c.enc']));

    expect(await status(account.token)).toMatchObject({ left: 0, unreadable: 2 });
    const asks = { result: 'unreadable', count: 2, newer: 0 };
    expect(await open(account.token)).toEqual(asks);
    expect(await open(account.token, 1)).toEqual(asks);

    // Without `retry` an unreadable file is settled; with it, it is handed out again.
    expect((await signMove(account.token, ['links/a.enc'])).files).toEqual([]);
    const next = await ok<DataMoveNextResponse>(
      await call(dataMoveNextEndpoint, { unreadable: true }, account.token),
    );
    expect(next.files).toEqual([
      { path: 'links/a.enc', size: 15 },
      { path: 'links/b.enc', size: 15 },
    ]);
    const { files } = await signMove(account.token, ['links/a.enc'], true);
    const landed = await copy(files[0]);
    await ok(await call(dataMoveCommitEndpoint, { files: [landed] }, account.token));

    expect(await status(account.token)).toMatchObject({ unreadable: 1 });
    expect(await open(account.token, 1)).toEqual({ result: 'open' });
    expect(await listed(account.token)).toEqual(['links/a.enc', 'links/c.enc']);
    expect(await rowsOf(account.userId)).toMatchObject([{ paths: 2, unreadable: 1 }]);
  });

  // An old app marks a file it doesn't know. The rest must still move, and the file must
  // still be there for an app that does.
  it('tells a file from a newer app apart, and takes a copy of it later', async () => {
    const account = await moving('copy-newer', ['links/a.enc', 'links/b.enc', 'links/c.enc']);
    const settle = (path: string, outcome: string) =>
      call(dataMoveSettleEndpoint, { files: [{ path, outcome }] }, account.token);
    await ok(await settle('links/a.enc', 'newer'));
    await ok(await settle('links/b.enc', 'unreadable'));
    expect(await move(account.token)).toBe(1);

    expect(await status(account.token)).toMatchObject({ left: 0, unreadable: 1, newer: 1 });
    expect(await open(account.token)).toEqual({ result: 'unreadable', count: 2, newer: 1 });
    // The number a person agreed to covers both.
    expect(await open(account.token, 1)).toMatchObject({ result: 'unreadable' });

    const { files } = await ok<DataMoveNextResponse>(
      await call(dataMoveNextEndpoint, { unreadable: true }, account.token),
    );
    expect(files.map((f) => f.path)).toEqual(['links/a.enc', 'links/b.enc']);
    const again = await signMove(account.token, ['links/a.enc'], true);
    const landed = await copy(again.files[0]);
    await ok(await call(dataMoveCommitEndpoint, { files: [landed] }, account.token));

    expect(await open(account.token, 1)).toEqual({ result: 'open' });
    expect(await listed(account.token)).toEqual(['links/a.enc', 'links/c.enc']);
  });

  // The count on one device's screen can be out of date by the time its button is pressed:
  // another device tried the files again, and they opened. The contract has no
  // "unreadable: 0", so answering that would fail the client's parse, not ask a person.
  it('opens when every file someone agreed to lose has been copied after all', async () => {
    const account = await moving('copy-accept-late', ['links/a.enc']);
    const files = [{ path: 'links/a.enc', outcome: 'unreadable' }];
    await ok(await call(dataMoveSettleEndpoint, { files }, account.token));
    const { files: again } = await signMove(account.token, ['links/a.enc'], true);
    const landed = await copy(again[0]);
    await ok(await call(dataMoveCommitEndpoint, { files: [landed] }, account.token));

    expect(await open(account.token, 1)).toEqual({ result: 'open' });
    expect(await listed(account.token)).toEqual(['links/a.enc']);
  });

  it('counts a file that was gone toward no storage while the copy runs', async () => {
    const account = await moving('copy-usage', ['links/a.enc', 'links/b.enc']);
    await env.USER_FILES.delete(userFileKey(at(account.userId), 'links/a.enc'));
    const files = [{ path: 'links/a.enc', outcome: 'recheck' }];
    await ok(await call(dataMoveSettleEndpoint, { files }, account.token));

    expect(await userDataStub(env, at(account.userId, 1)).usage()).toEqual({
      fileCount: 1,
      totalBytes: 15,
    });
  });

  it('skips a key no client could have written', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = await newAccount('copy-malformed');
    await seed(before, ['links/a.enc']);
    await env.USER_FILES.put(userFileKey(at(before.userId), 'stray.txt'), 'x');
    const account = await rotate(before);
    await prepare(account.token);

    expect(await status(account.token)).toMatchObject({ total: 1 });
    expect(error.mock.calls.flat().join('\n')).not.toContain('stray.txt');
    error.mockRestore();
  });

  it('moves a library past its plan’s ceiling', async () => {
    const before = await newAccount('copy-quota');
    await seed(before, ['links/a.enc']);
    await userDataStub(env, at(before.userId)).commitOps([
      { op: 'put', path: 'files/huge.enc', updatedAt: Date.now(), size: 10 ** 12 },
    ]);
    const put = { op: 'put', paths: ['links/new.enc'] };
    expect((await call(filesSignEndpoint, put, before.token)).status).toBe(403);

    const account = await rotate(before);
    await prepare(account.token);
    expect(await move(account.token)).toBe(1);
    expect(await open(account.token)).toEqual({ result: 'open' });
  });
});

describe('leaving in the middle', () => {
  it('deletes every epoch with the account', async () => {
    const before = await newAccount('leave-account');
    await seed(before, PATHS);
    const account = await rotate(before);
    await prepare(account.token);
    await move(account.token, 2);
    expect(await objectsOf(account.userId)).toHaveLength(7);

    const payload = payloadOf('delete-account', account.username);
    const signatures = await signaturesOf(account.keys, payload);
    await ok(await call(deleteAccountEndpoint, { payload, signatures }, account.token));

    expect(await objectsOf(account.userId)).toEqual([]);
    expect(await rowsOf(account.userId)).toEqual([]);
    for (const epoch of [0, 1, 2]) {
      const left = await runInDurableObject(
        userDataStub(env, at(account.userId, epoch)),
        (_i, state) =>
          ['op_logs', 'file_sizes', 'move_manifest', 'move_devices', 'transfer_budget'].flatMap(
            (table) => state.storage.sql.exec(`SELECT * FROM ${table}`).toArray(),
          ),
      );
      expect(left).toEqual([]);
    }
  });

  // From another of the owner's devices, after the deletion has cleared the epochs it knew.
  // Nothing comes back for a DO, so what this left would be kept for good.
  it('leaves nothing of a rotation that landed during the deletion', async () => {
    const account = await newAccount('leave-overtaken');
    await seed(account, PATHS);
    const next = await newKeys();
    const rotation = await rotateRequest(account, next);
    const payload = payloadOf('delete-account', account.username);
    const signatures = await signaturesOf(account.keys, payload);
    const db = interrupted(env.DIRECTORY_DB, /UPDATE usernames/, async () => {
      await ok(await call(rotateKeysEndpoint, rotation, account.token));
      const { token } = await ok<{ token: string }>(await signIn(account.username, next));
      await prepare(token);
    });

    const res = await call(deleteAccountEndpoint, { payload, signatures }, account.token, {
      DIRECTORY_DB: db,
    });

    await ok(res);
    const left = await runInDurableObject(
      userDataStub(env, at(account.userId, 1)),
      (_i, state) => ({
        state: state.storage.sql.exec('SELECT state FROM epoch_state').toArray(),
        manifest: state.storage.sql.exec('SELECT path FROM move_manifest').toArray(),
      }),
    );
    expect(left).toEqual({ state: [{ state: 'sealed' }], manifest: [] });
  });

  // A rotation whose batch failed leaves the next epoch staged, with the month's counts.
  it('leaves nothing of an epoch a failed rotation had prepared', async () => {
    const account = await newAccount('leave-half');
    await seed(account, ['links/a.enc']);
    const counts = await userDataStub(env, at(account.userId)).transferCounts();
    for (const epoch of [1, 2]) {
      await userDataStub(env, at(account.userId, epoch)).beginStaging(counts);
    }

    const payload = payloadOf('delete-account', account.username);
    const signatures = await signaturesOf(account.keys, payload);
    await ok(await call(deleteAccountEndpoint, { payload, signatures }, account.token));

    for (const epoch of [1, 2]) {
      const stub = userDataStub(env, at(account.userId, epoch));
      expect(await stub.transferCounts()).toBeNull();
      expect(await stub.epochState()).toMatchObject({ state: 'sealed' });
    }
  });

  // The upload asks nobody whether the account is still there, so the cron clears up after it.
  it('clears a file uploaded after the deletion, in every epoch, and nobody else’s', async () => {
    const other = await newAccount('leave-sweep-other');
    await seed(other, ['links/a.enc']);
    const before = await newAccount('leave-sweep');
    await seed(before, ['links/a.enc']);
    const early = await ok<{ urls: SignedUrl[] }>(
      await call(
        filesSignEndpoint,
        { op: 'put', paths: ['links/b.enc'], via: 'api' },
        before.token,
      ),
    );
    const account = await rotate(before);
    await prepare(account.token);
    const { files } = await signMove(account.token, ['links/a.enc']);
    const payload = payloadOf('delete-account', account.username);
    const signatures = await signaturesOf(account.keys, payload);
    await ok(await call(deleteAccountEndpoint, { payload, signatures }, account.token));
    await transfer(files[0].put, 'PUT', 'new:links/a.enc');
    await transfer(early.urls[0], 'PUT', 'old:links/b.enc');
    expect(await objectsOf(account.userId)).toHaveLength(2);

    // Too soon: a link could still be in use.
    await sweepDeletedAccounts(env, Date.now() + HOUR_MS / 2);
    expect(await objectsOf(account.userId)).toHaveLength(2);

    await sweepDeletedAccounts(env, Date.now() + 2 * HOUR_MS);
    expect(await objectsOf(account.userId)).toEqual([]);
    expect(await objectsOf(other.userId)).toHaveLength(1);
  });

  it('takes the old copy along when all data is deleted right after a move', async () => {
    const before = await newAccount('leave-data');
    await seed(before, PATHS);
    const account = await rotate(before);
    await prepare(account.token);
    await move(account.token);
    await open(account.token);

    await ok(await call(dataDeleteAllEndpoint, { username: account.username }, account.token));

    expect(await objectsOf(account.userId)).toEqual([]);
    expect((await call(opsListEndpoint, undefined, account.token)).status).toBe(200);
  });

  it('can still sign out', async () => {
    const account = await rotate(await newAccount('leave-sign-out'));
    expect((await call(signOutEndpoint, {}, account.token)).status).toBe(200);
  });
});

// The accounts database back at a moment before a rotation, with the buckets and the DOs as
// they were (docs/server-backups.md, _restore drill_). Nothing tells the api it happened. What
// it must not do is take the forgotten rotation's files for the new one's: they are sealed
// under a key the account no longer has, and the good copy is deleted a day later.
describe('after the accounts database was restored to before a rotation', () => {
  async function restore(before: Account, { keepMove = false } = {}): Promise<Account> {
    const db = env.ACCOUNTS_DB_1;
    if (!keepMove) {
      await db.prepare('DELETE FROM data_moves WHERE user_id = ?').bind(before.userId).run();
    }
    await db
      .prepare('UPDATE users SET data_epoch = 0, public_key = ?, mldsa_public_key = ? WHERE id = ?')
      .bind(before.keys.edHex, ml_dsa87.getPublicKey(before.keys.pqSecret), before.userId)
      .run();
    // The drill's own step: the old epoch is the library again.
    await runInDurableObject(userDataStub(env, at(before.userId)), (_i, state) => {
      state.storage.sql.exec("UPDATE epoch_state SET state = 'open'");
    });
    const { token } = await ok<{ token: string }>(await signIn(before.username, before.keys));
    return { ...before, token };
  }

  async function rotateAgain(account: Account): Promise<Account> {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const keys = await newKeys();
    const { dataEpoch } = await ok<{ dataEpoch: number }>(
      await call(rotateKeysEndpoint, await rotateRequest(account, keys), account.token),
    );
    const { token } = await ok<{ token: string }>(await signIn(account.username, keys));
    warn.mockRestore();
    return { ...account, keys, token, epoch: dataEpoch };
  }

  it.each([
    ['its copy was under way', false],
    ['its copy was open', true],
  ])('a new rotation copies every file again when %s', async (_, opened) => {
    const paths = ['links/a.enc', 'links/b.enc', 'links/c.enc'];
    const before = await newAccount(`restore-${opened ? 'open' : 'half'}`);
    await seed(before, paths);
    const first = await rotate(before);
    await prepare(first.token);
    await move(first.token, opened ? Infinity : 2);
    if (opened) await open(first.token);
    // Whose copy a file is has to show, so this one is marked.
    const forgotten = userFileKey(at(before.userId, 1), 'links/a.enc');
    await env.USER_FILES.put(forgotten, 'BAD:links/a.enc');

    const second = await rotateAgain(await restore(before));
    expect(second.epoch).toBe(2);
    await prepare(second.token);
    expect(await status(second.token)).toMatchObject({ total: 3, left: 3 });
    expect(await move(second.token)).toBe(3);
    expect(await open(second.token)).toEqual({ result: 'open' });
    await cleanLater();

    // The forgotten epoch goes with the old one.
    expect(await objectsOf(before.userId)).toEqual(
      paths.map((p) => `users/${before.userId}~2/${p}`),
    );
    const kept = await env.USER_FILES.get(userFileKey(at(before.userId, 2), 'links/a.enc'));
    expect(await kept?.text()).toBe('new:links/a.enc');
    // A device left in the forgotten epoch is signed out with the rest.
    expect((await call(opsListEndpoint, undefined, first.token)).status).toBe(401);
  });

  // More files than one call lists: the listing was cut off half way.
  it('a new rotation passes over an epoch whose listing had only begun', async () => {
    const account = await newAccount('restore-listing');
    const stub = userDataStub(env, at(account.userId, 1));
    await stub.beginStaging(null);
    await stub.recordListing([{ path: 'links/a.enc', size: 1 }], 'links/a.enc', false);

    expect((await rotateAgain(account)).epoch).toBe(2);
  });

  // Nothing was listed or copied, so only its session tells. Left signed in, that device
  // would fill the new rotation's epoch with files sealed under its own key.
  it('a new rotation passes over an epoch a device was only let into', async () => {
    const before = await newAccount('restore-session');
    await seed(before, ['links/a.enc']);
    const first = await rotate(before);

    const second = await rotateAgain(await restore(before));

    expect(second.epoch).toBe(2);
    expect((await call(dataMovePrepareEndpoint, {}, first.token)).status).toBe(401);
  });

  it('a new rotation passes over an epoch only the bucket remembers', async () => {
    const account = await newAccount('restore-bucket');
    await env.USER_FILES.put(userFileKey(at(account.userId, 1), 'links/a.enc'), 'BAD');

    expect((await rotateAgain(account)).epoch).toBe(2);
  });

  // Listed and nothing copied yet: the bucket has nothing to show for it, but the listing is
  // of the library as it was then.
  it('a new rotation passes over an epoch that was only listed', async () => {
    const before = await newAccount('restore-listed');
    await seed(before, ['links/a.enc']);
    const first = await rotate(before);
    await prepare(first.token);
    const back = await restore(before);
    await seed(back, ['links/b.enc']);

    const second = await rotateAgain(back);
    expect(second.epoch).toBe(2);
    await prepare(second.token);
    expect(await status(second.token)).toMatchObject({ total: 2, left: 2 });
  });

  it('takes the forgotten epoch along when all data is deleted', async () => {
    const before = await newAccount('restore-wipe');
    await seed(before, ['links/a.enc']);
    const first = await rotate(before);
    await prepare(first.token);
    await move(first.token);
    const second = await rotateAgain(await restore(before));
    await prepare(second.token);
    await move(second.token);
    await open(second.token);

    await ok(await call(dataDeleteAllEndpoint, { username: before.username }, second.token));

    expect(await objectsOf(before.userId)).toEqual([]);
  });

  // A dump that read the two tables a moment apart.
  it('the cron never empties the epoch the account is in', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = await newAccount('restore-torn');
    await seed(before, ['links/a.enc']);
    const first = await rotate(before);
    await prepare(first.token);
    await move(first.token);
    await open(first.token);
    const { token } = await restore(before, { keepMove: true });

    await cleanLater();

    expect(await listed(token)).toEqual(['links/a.enc']);
    expect(error.mock.calls.flat().join('\n')).toContain(before.userId);
    error.mockRestore();
  });
});

describe('the daily cron', () => {
  it('finishes what a lock cut off half way left: the seal and the sessions', async () => {
    const before = await newAccount('cron-lock');
    const account = await rotate(before);
    // As if the request had died right after the keys were switched.
    await runInDurableObject(userDataStub(env, at(account.userId)), (_i, state) => {
      state.storage.sql.exec('DELETE FROM epoch_state');
    });
    const late = await issueSession(env, { id: account.userId, accountDbId: '1', dataEpoch: 0 });
    expect((await call(opsListEndpoint, undefined, late.token)).status).toBe(200);

    await cleanMoves(env);

    expect((await call(opsListEndpoint, undefined, late.token)).status).toBe(401);
    expect(await userDataStub(env, at(account.userId)).epochState()).toMatchObject({
      state: 'sealed',
    });
    expect((await call(dataMoveStatusEndpoint, undefined, account.token)).status).toBe(200);
  });

  // A person who carries on at once shouldn't wait a day for it.
  it('is not needed for that when a device goes on with the copy', async () => {
    const before = await newAccount('cron-prepare');
    const account = await rotate(before);
    await runInDurableObject(userDataStub(env, at(account.userId)), (_i, state) => {
      state.storage.sql.exec('DELETE FROM epoch_state');
    });
    const late = await issueSession(env, { id: account.userId, accountDbId: '1', dataEpoch: 0 });

    await prepare(account.token);

    expect((await call(opsListEndpoint, undefined, late.token)).status).toBe(401);
    expect(await userDataStub(env, at(account.userId)).epochState()).toMatchObject({
      state: 'sealed',
    });
  });

  it('cleans a move whose opening was never noted', async () => {
    const before = await newAccount('cron-open');
    await seed(before, ['links/a.enc']);
    const account = await rotate(before);
    await prepare(account.token);
    await move(account.token);
    await open(account.token);
    await env.ACCOUNTS_DB_1.prepare(
      'UPDATE data_moves SET opened_at = NULL, paths = NULL WHERE user_id = ?',
    )
      .bind(account.userId)
      .run();

    await cleanLater();

    expect(await rowsOf(account.userId)).toMatchObject([{ paths: 1, previous_data_key: null }]);
    expect(await objectsOf(account.userId)).toEqual([`users/${account.userId}~1/links/a.enc`]);
  });

  it('never deletes the old copy of a move that is not open', async () => {
    const before = await newAccount('cron-unopened');
    await seed(before, ['links/a.enc']);
    const account = await rotate(before);
    await prepare(account.token);
    await move(account.token);

    await cleanMoves(env, Date.now() + 90 * DAY_MS);

    expect(await objectsOf(account.userId)).toHaveLength(2);
    expect(await rowsOf(account.userId)).toMatchObject([{ cleaned_at: null }]);
  });

  // A move nobody finishes stays on the list for good. Enough of them, oldest first, would
  // fill every run, and no old copy would be deleted again.
  it('takes the finished moves before the ones nobody finishes', async () => {
    const waiting = await rotate(await newAccount('cron-waiting'));
    const finished = await rotate(await newAccount('cron-finished'));
    await prepare(finished.token);
    await open(finished.token);
    await env.ACCOUNTS_DB_1.batch([
      env.ACCOUNTS_DB_1.prepare('UPDATE data_moves SET created_at = 1 WHERE user_id = ?').bind(
        waiting.userId,
      ),
      env.ACCOUNTS_DB_1.prepare('UPDATE data_moves SET opened_at = 2 WHERE user_id = ?').bind(
        finished.userId,
      ),
    ]);

    const [first] = await dataMovesRepo(env.ACCOUNTS_DB_1).listUncleaned(1);

    expect(first.userId).toBe(finished.userId);
  });

  it('writes one row of totals that names nobody', async () => {
    // A day of its own, far from the rows the other tests left.
    const day = 30_000;
    const noon = day * DAY_MS + 12 * HOUR_MS;
    const insert = (userId: string, fields: Record<string, number | null>, n = 0) =>
      env.ACCOUNTS_DB_1.batch([
        env.ACCOUNTS_DB_1.prepare(
          'INSERT OR IGNORE INTO users (id, public_key, created_at, updated_at) VALUES (?, ?, 0, 0)',
        ).bind(userId, `pk-${userId}`),
        env.ACCOUNTS_DB_1.prepare(
          `INSERT INTO data_moves (move_id, user_id, from_epoch, to_epoch, created_at, opened_at, cleaned_at, unreadable)
           VALUES (?, ?, 0, 1, ?, ?, ?, ?)`,
        ).bind(
          `${userId}-${n}`,
          userId,
          fields.created ?? 0,
          fields.opened ?? null,
          fields.cleaned ?? null,
          fields.unreadable ?? null,
        ),
      ]);
    await insert('report-a', { created: noon - 5 * DAY_MS, opened: noon, cleaned: noon });
    await insert('report-a', { created: noon, opened: noon, unreadable: 3 }, 1);
    const baseline = await reportRotations(env, (day + 200) * DAY_MS);
    await insert('report-b', { created: noon - 10 * DAY_MS });
    for (let n = 0; n < ROTATION_LIMIT.count; n++) {
      const past = noon - (n + 2) * DAY_MS;
      await insert('report-c', { created: past, opened: past, cleaned: past }, n);
    }

    const totals = await reportRotations(env, (day + 1) * DAY_MS + HOUR_MS);

    expect(totals).toMatchObject({ started: 1, opened: 2, atLimit: 1, unreadable: 3 });
    expect(totals.stuck).toBeGreaterThanOrEqual(1);
    expect(baseline).toMatchObject({ started: 0, opened: 0, atLimit: 0 });
    const row = await env.SESSIONS_DB.prepare('SELECT * FROM rotation_days WHERE day = ?')
      .bind(day)
      .first();
    const { atLimit, ...rest } = totals;
    expect(row).toEqual({ day, at_limit: atLimit, ...rest });
  });
});

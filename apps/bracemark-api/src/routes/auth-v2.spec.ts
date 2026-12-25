import { ml_dsa87 } from '@noble/post-quantum/ml-dsa.js';
import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUTH_PROOF_ERROR,
  AUTH_PROOF_PAYLOAD_MAX,
  AUTH_PROOF_V2_CONTEXT,
  bytesToHex,
  changePasswordEndpoint,
  checkUsernameEndpoint,
  createAccountEndpoint,
  deleteAccountEndpoint,
  putRecoveryDoorEndpoint,
  readPasswordDoorEndpoint,
  signInEndpoint,
  utf8,
} from '@stxapps/shared';

import { app } from '../app';
import { accountsDb } from '../db/db-routes';
import { accountKeysRepo } from '../db/repositories/account-keys';
import { usernamesRepo } from '../db/repositories/usernames';
import { usersRepo } from '../db/repositories/users';
import { createAccount } from '../services/account';
import { checkCredential } from '../services/credential';

// The hybrid proof at the routes (docs/account.md, _the hybrid proof_). auth.spec.ts
// holds v1, which every installed app still sends; what is here is v2 and the line
// between the two. Most of these assert a REFUSAL: the second signature is worth
// something only if there is no way round it.

const context = utf8(AUTH_PROOF_V2_CONTEXT);
const door = { wrappedDek: 'cd'.repeat(48), iv: 'ef'.repeat(12) };
const INVALID = { error: 'invalid_credentials', message: 'Incorrect username or password' };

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

const edSign = async (keys: Keys, payload: string) =>
  bytesToHex(
    new Uint8Array(await crypto.subtle.sign('Ed25519', keys.ed.privateKey, utf8(payload))),
  );

async function proofV2(
  action: string,
  username: string,
  keys: Keys,
  { fields = {}, pqKeys = keys }: { fields?: Record<string, unknown>; pqKeys?: Keys } = {},
) {
  const payload = JSON.stringify({
    v: 2,
    algs: ['ed25519', 'ml-dsa-87'],
    action,
    username,
    timestamp: Date.now(),
    ...fields,
  });
  return {
    payload,
    signatures: {
      ed25519: await edSign(keys, payload),
      mlDsa87: bytesToHex(ml_dsa87.sign(utf8(payload), pqKeys.pqSecret, { context })),
    },
  };
}

async function proofV1(action: string, username: string, keys: Keys) {
  const payload = JSON.stringify({
    action,
    username,
    publicKey: keys.edHex,
    timestamp: Date.now(),
  });
  return { payload, signature: await edSign(keys, payload) };
}

// Its own network per test: these routes are on the tight rate limit, which the suite
// as a whole would spend.
let network = 0;

const post = (path: string, body: unknown, token?: string) =>
  app.request(
    path,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'cf-connecting-ip': `198.51.100.${network}`,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
    },
    env,
  );

const register = (keys: Keys) => ({ fields: { keys: { mlDsa87: keys.pqHex } } });

// An account as today's apps make them: Ed25519 only.
async function seedV1(username: string): Promise<Keys> {
  const keys = await newKeys();
  await createAccount(env, {
    username,
    ed25519PublicKey: keys.edHex,
    doors: [{ doorType: 'password', wrappedDek: new Uint8Array(48), iv: new Uint8Array(12) }],
  });
  return keys;
}

async function createV2(username: string, keys: Keys) {
  return post(
    createAccountEndpoint.path,
    await proofV2('create-account', username, keys, {
      fields: { keys: { ed25519: keys.edHex, mlDsa87: keys.pqHex }, passwordDoor: door },
    }),
  );
}

async function row(username: string) {
  const entry = await usernamesRepo(env.DIRECTORY_DB).findByUsername(username);
  if (!entry) throw new Error(`no account ${username}`);
  const shard = accountsDb(env, entry.accountDbId);
  const raw = await shard
    .prepare('SELECT mldsa_registered_at AS at FROM users WHERE id = ?')
    .bind(entry.userId)
    .first<{ at: number | null }>();
  const user = await usersRepo(shard).findById(entry.userId);
  return {
    shard,
    user,
    key: user?.mlDsa87PublicKey ? bytesToHex(user.mlDsa87PublicKey) : null,
    registeredAt: raw?.at ?? null,
  };
}

describe('v2 proofs', () => {
  beforeEach(() => {
    network += 1;
  });
  afterEach(() => vi.restoreAllMocks());

  it('creates an account with both keys, and signs in to it without sending either', async () => {
    const keys = await newKeys();
    expect((await createV2('hybrid-new', keys)).status).toBe(201);

    const stored = await row('hybrid-new');
    expect(stored.user?.ed25519PublicKey).toBe(keys.edHex);
    expect(stored.key).toBe(keys.pqHex);
    expect(stored.registeredAt).toBeGreaterThan(0);

    const proof = await proofV2('sign-in', 'hybrid-new', keys);
    expect(proof.payload).not.toContain(keys.edHex);
    const res = await post(signInEndpoint.path, proof);
    expect(res.status).toBe(200);
    expect(Object.keys((await res.json()) as object)).toEqual(['token']);
  });

  it('refuses to create an account with an ML-DSA key the caller cannot sign with', async () => {
    const [keys, other] = [await newKeys(), await newKeys()];
    const res = await post(
      createAccountEndpoint.path,
      await proofV2('create-account', 'hybrid-unproven', keys, {
        fields: { keys: { ed25519: keys.edHex, mlDsa87: other.pqHex }, passwordDoor: door },
      }),
    );
    expect(res.status).toBe(401);
    const check = await post(checkUsernameEndpoint.path, { username: 'hybrid-unproven' });
    await expect(check.json()).resolves.toEqual({ available: true });
  });

  // Create-account has no stored key to check against, so each half of its proof is all
  // that shows the caller holds that key. Storing an Ed25519 key nobody proved would give
  // the account a credential its owner can't sign with, or one that is someone else's.
  it('refuses to create an account with an Ed25519 key the caller cannot sign with', async () => {
    const [keys, other] = [await newKeys(), await newKeys()];
    const res = await post(
      createAccountEndpoint.path,
      await proofV2('create-account', 'hybrid-unproven-ed', keys, {
        fields: { keys: { ed25519: other.edHex, mlDsa87: keys.pqHex }, passwordDoor: door },
      }),
    );
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'invalid_signature' });
    const check = await post(checkUsernameEndpoint.path, { username: 'hybrid-unproven-ed' });
    await expect(check.json()).resolves.toEqual({ available: true });
  });

  it('refuses a stale create-account proof', async () => {
    const keys = await newKeys();
    const res = await post(
      createAccountEndpoint.path,
      await proofV2('create-account', 'hybrid-stale-new', keys, {
        fields: {
          keys: { ed25519: keys.edHex, mlDsa87: keys.pqHex },
          passwordDoor: door,
          timestamp: Date.now() - 6 * 60_000,
        },
      }),
    );
    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({ error: 'stale_request' });
  });

  it('refuses a payload past the size limit, however well it is signed', async () => {
    const keys = await newKeys();
    await createV2('oversized', keys);
    const padded = { fields: { pad: 'x'.repeat(AUTH_PROOF_PAYLOAD_MAX) } };
    const res = await post(
      signInEndpoint.path,
      await proofV2('sign-in', 'oversized', keys, padded),
    );
    expect(res.status).toBe(400);
  });

  describe('an account from before v2', () => {
    it('is asked for its key, registers it once, and is not asked again', async () => {
      const keys = await seedV1('old-account');

      const asked = await post(signInEndpoint.path, await proofV2('sign-in', 'old-account', keys));
      expect(asked.status).toBe(409);
      await expect(asked.json()).resolves.toMatchObject({
        error: AUTH_PROOF_ERROR.mlDsaKeyRequired,
      });
      expect((await row('old-account')).key).toBeNull();

      const registered = await post(
        signInEndpoint.path,
        await proofV2('sign-in', 'old-account', keys, register(keys)),
      );
      expect(registered.status).toBe(200);
      const after = await row('old-account');
      expect(after.key).toBe(keys.pqHex);
      expect(after.registeredAt).toBeGreaterThan(0);

      const again = await post(signInEndpoint.path, await proofV2('sign-in', 'old-account', keys));
      expect(again.status).toBe(200);
    });

    // The 409 says "this account rests on Ed25519 alone", which is a list worth having
    // to whoever can break Ed25519. Only a good signature may hear it.
    it('tells nobody else that its key is missing', async () => {
      await seedV1('quiet-account');
      const stranger = await newKeys();
      for (const username of ['quiet-account', 'no-such-account']) {
        const res = await post(signInEndpoint.path, await proofV2('sign-in', username, stranger));
        expect(res.status).toBe(401);
        await expect(res.json()).resolves.toEqual(INVALID);
      }
      const door = await post(readPasswordDoorEndpoint.path, { username: 'quiet-account' });
      expect(Object.keys((await door.json()) as object).sort()).toEqual(['iv', 'wrappedDek']);
    });

    it('does not register a key the caller cannot sign with', async () => {
      const keys = await seedV1('unproven-key');
      const other = await newKeys();
      const res = await post(
        signInEndpoint.path,
        await proofV2('sign-in', 'unproven-key', keys, register(other)),
      );
      expect(res.status).toBe(401);
      expect((await row('unproven-key')).key).toBeNull();
    });

    it('registers one key when two devices sign in at once', async () => {
      const keys = await seedV1('two-devices');
      const proof = await proofV2('sign-in', 'two-devices', keys, register(keys));
      const results = await Promise.all([1, 2, 3].map(() => post(signInEndpoint.path, proof)));
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      expect((await row('two-devices')).key).toBe(keys.pqHex);
    });

    it('does not overwrite a key registered while the proof was being checked', async () => {
      const keys = await seedV1('lost-race');
      const before = await row('lost-race');
      if (!before.user) throw new Error('no user');
      const winner = await newKeys();
      await usersRepo(before.shard).registerMlDsa87Key(
        before.user.id,
        Uint8Array.from(winner.pqHex.match(/../g) ?? [], (h) => parseInt(h, 16)),
      );
      vi.spyOn(console, 'error').mockReturnValue(undefined);

      const { payload, signatures } = await proofV2('sign-in', 'lost-race', keys, register(keys));
      const credential = { v: 2, payload, signatures, mlDsa87PublicKey: keys.pqHex } as const;
      // `before.user` still says "no key", which is what the losing request read.
      await expect(checkCredential(before.shard, before.user, credential)).rejects.toMatchObject({
        status: 401,
      });
      expect((await row('lost-race')).key).toBe(winner.pqHex);
    });
  });

  describe('an account with both keys', () => {
    // What a forged Ed25519 signature looks like from here: that half is good, the other
    // can't be. Both shapes of it, with and without offering a key of the forger's own.
    it('refuses a good Ed25519 half with a wrong ML-DSA half, keeps its key, and says so in the log', async () => {
      const log = vi.spyOn(console, 'error').mockReturnValue(undefined);
      const keys = await newKeys();
      await createV2('forged-half', keys);
      const forger = await newKeys();

      for (const options of [{ pqKeys: forger }, { pqKeys: forger, ...register(forger) }]) {
        const res = await post(
          signInEndpoint.path,
          await proofV2('sign-in', 'forged-half', keys, options),
        );
        expect(res.status).toBe(401);
        await expect(res.json()).resolves.toEqual(INVALID);
      }
      const { key, user } = await row('forged-half');
      expect(key).toBe(keys.pqHex);
      expect(log).toHaveBeenCalledTimes(2);
      expect(log.mock.calls[0]).toEqual([expect.stringContaining('ML-DSA mismatch'), user?.id]);
    });

    it('refuses a good ML-DSA half with a wrong Ed25519 half', async () => {
      const keys = await newKeys();
      await createV2('other-half', keys);
      const other = await newKeys();
      const res = await post(
        signInEndpoint.path,
        await proofV2('sign-in', 'other-half', other, { pqKeys: keys }),
      );
      expect(res.status).toBe(401);
    });

    it('can not have its second signature dropped: a v2 payload is refused as v1', async () => {
      const keys = await newKeys();
      await createV2('stripped', keys);
      const { payload, signatures } = await proofV2('sign-in', 'stripped', keys);
      const res = await post(signInEndpoint.path, { payload, signature: signatures.ed25519 });
      expect(res.status).toBe(400);
    });

    // Not the end state. Installed apps sign v1 only, so it stays accepted until they are
    // gone; this is the test to turn round on the day v2 is required.
    it('still accepts a v1 proof, for now', async () => {
      const keys = await newKeys();
      await createV2('v1-for-now', keys);
      const res = await post(signInEndpoint.path, await proofV1('sign-in', 'v1-for-now', keys));
      expect(res.status).toBe(200);
    });
  });

  it('refuses an ML-DSA signature made under another context', async () => {
    const keys = await newKeys();
    await createV2('wrong-context', keys);
    vi.spyOn(console, 'error').mockReturnValue(undefined);
    const proof = await proofV2('sign-in', 'wrong-context', keys);
    proof.signatures.mlDsa87 = bytesToHex(ml_dsa87.sign(utf8(proof.payload), keys.pqSecret));
    expect((await post(signInEndpoint.path, proof)).status).toBe(401);
  });

  it('refuses a stale proof, and one for another action', async () => {
    const keys = await newKeys();
    await createV2('stale-hybrid', keys);
    const stale = await post(
      signInEndpoint.path,
      await proofV2('sign-in', 'stale-hybrid', keys, {
        fields: { timestamp: Date.now() - 6 * 60_000 },
      }),
    );
    expect(stale.status).toBe(401);
    await expect(stale.json()).resolves.toMatchObject({ error: 'stale_request' });
    const other = await post(
      signInEndpoint.path,
      await proofV2('delete-account', 'stale-hybrid', keys),
    );
    expect(other.status).toBe(400);
  });

  // A crashed teardown leaves a tombstone and no user row, and delete-account then
  // finishes it with no stored key to check a proof against. The tombstone is the whole
  // reason that is safe: without one, a missing row is damage, and a bearer token must
  // not be enough to tear down what is left.
  it('does not finish a deletion that never began: no user row and no tombstone', async () => {
    const keys = await newKeys();
    const { token } = (await (await createV2('dangling', keys)).json()) as { token: string };
    const { shard, user } = await row('dangling');
    if (!user) throw new Error('no user');
    await shard.batch([
      accountKeysRepo(shard).deleteAllByUserIdStmt(user.id),
      usersRepo(shard).deleteStmt(user.id),
    ]);
    const log = vi.spyOn(console, 'error').mockReturnValue(undefined);

    const proof = await proofV2('delete-account', 'dangling', keys);
    expect((await post(deleteAccountEndpoint.path, proof, token)).status).toBe(401);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('missing user'), user.id);
    const entry = await usernamesRepo(env.DIRECTORY_DB).findByUsername('dangling');
    expect(entry?.deletedAt).toBeNull();

    // The control: the tombstone is all that was missing.
    await usernamesRepo(env.DIRECTORY_DB).tombstone('dangling', user.id);
    expect((await post(deleteAccountEndpoint.path, proof, token)).status).toBe(200);
  });

  it('covers the flows behind a session: both doors and delete-account', async () => {
    const keys = await newKeys();
    const { token } = (await (await createV2('hybrid-doors', keys)).json()) as { token: string };
    const stranger = await newKeys();
    vi.spyOn(console, 'error').mockReturnValue(undefined);

    const flows = [
      [changePasswordEndpoint.path, 'change-password', { passwordDoor: door }],
      [putRecoveryDoorEndpoint.path, 'put-recovery-door', { recoveryDoor: door }],
      [deleteAccountEndpoint.path, 'delete-account', {}],
    ] as const;
    for (const [path, action, fields] of flows) {
      const forged = await proofV2(action, 'hybrid-doors', keys, { fields, pqKeys: stranger });
      expect((await post(path, forged, token)).status).toBe(401);
      const good = await proofV2(action, 'hybrid-doors', keys, { fields });
      expect((await post(path, good)).status).toBe(401); // a proof alone is not a session
      expect((await post(path, good, token)).status).toBe(200);
    }
    const gone = await post(signInEndpoint.path, await proofV2('sign-in', 'hybrid-doors', keys));
    expect(gone.status).toBe(401);
  });
});

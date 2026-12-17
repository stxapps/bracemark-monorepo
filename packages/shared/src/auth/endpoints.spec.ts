import { DEFAULT_CALL_TIMEOUT_MS } from '../api/client';
import { CRYPTO_CONTRACT_VECTOR } from '../crypto/contract-vectors';
import type { z } from '../zod';
import {
  AUTH_PROOF_PAYLOAD_MAX,
  authProofRequestSchema,
  changePasswordEndpoint,
  changePasswordPayloadSchema,
  changePasswordPayloadV2Schema,
  createAccountEndpoint,
  createAccountPayloadSchema,
  createAccountPayloadV2Schema,
  deleteAccountEndpoint,
  deleteAccountPayloadSchema,
  deleteAccountPayloadV2Schema,
  putRecoveryDoorEndpoint,
  putRecoveryDoorPayloadSchema,
  putRecoveryDoorPayloadV2Schema,
  signInEndpoint,
  signInPayloadSchema,
  signInPayloadV2Schema,
  signOutEndpoint,
  wireDoorSchema,
} from './endpoints';

// The signed payloads are the only part of this file with runtime behavior worth
// pinning here (the endpoint descriptors are compile-time, and the request/response
// schemas are driven end-to-end by bracemark-api's route specs).
//
// What no route spec asserts is the property the comments claim repeatedly — that
// `action` makes each proof unusable as any other. It carries the whole weight:
// signInPayloadSchema and deleteAccountPayloadSchema have IDENTICAL field sets, and
// zod strips unknown keys, so change-password's extra `passwordDoor` does not stop
// its payload parsing as a delete-account one either. Only the literal separates a
// "prove you can sign in" signature from a "tear this account down" signature.
// bracemark-api's auth.spec.ts covers two of these pairs at the route layer; this is
// the full matrix, at the layer that owns the rule.

const door = { wrappedDek: 'cd'.repeat(48), iv: 'ef'.repeat(12) };
const base = { username: 'alice', publicKey: 'ab'.repeat(32), timestamp: 1_700_000_000_000 };

const payloads: [string, z.ZodType, Record<string, unknown>][] = [
  [
    'create-account',
    createAccountPayloadSchema,
    { action: 'create-account', ...base, passwordDoor: door },
  ],
  ['sign-in', signInPayloadSchema, { action: 'sign-in', ...base }],
  ['delete-account', deleteAccountPayloadSchema, { action: 'delete-account', ...base }],
  [
    'change-password',
    changePasswordPayloadSchema,
    { action: 'change-password', ...base, passwordDoor: door },
  ],
  [
    'put-recovery-door',
    putRecoveryDoorPayloadSchema,
    { action: 'put-recovery-door', ...base, recoveryDoor: door },
  ],
];

describe('the signed auth payloads', () => {
  // Without this the matrix below could pass while every payload was malformed.
  it.each(payloads)('%s accepts its own payload', (_name, schema, payload) => {
    expect(schema.safeParse(payload).success).toBe(true);
  });

  it('refuses every OTHER action’s payload', () => {
    for (const [name, schema] of payloads) {
      for (const [otherName, , otherPayload] of payloads) {
        if (otherName === name) continue;
        const result = schema.safeParse(otherPayload);
        expect({ schema: name, payload: otherName, accepted: result.success }).toEqual({
          schema: name,
          payload: otherName,
          accepted: false,
        });
      }
    }
  });

  // The word the signature binds and the address the proof is sent to are the
  // same word, so neither is renamed alone. put-recovery-door was the one that
  // had drifted: its proof said `put-recovery-door` and its path a bare
  // `/recovery-door`, which is what forced the read onto a path of its own.
  it.each([
    ['create-account', createAccountEndpoint],
    ['sign-in', signInEndpoint],
    ['delete-account', deleteAccountEndpoint],
    ['change-password', changePasswordEndpoint],
    ['put-recovery-door', putRecoveryDoorEndpoint],
  ])('%s is POSTed to the path that names it', (action, endpoint) => {
    expect(endpoint.method).toBe('POST');
    expect(endpoint.path).toBe(`/v1/auth/${action}`);
  });

  it('lets create-account omit the recovery door, but not malform it', () => {
    // The ceremony is skippable (docs/account.md) — an account may start with a
    // password door only.
    const withoutRecovery = { action: 'create-account' as const, ...base, passwordDoor: door };
    expect(createAccountPayloadSchema.safeParse(withoutRecovery).success).toBe(true);
    expect(
      createAccountPayloadSchema.safeParse({ ...withoutRecovery, recoveryDoor: {} }).success,
    ).toBe(false);
  });
});

// Pinning exact lengths is what makes a malformed key or blob a clean 400 at the
// contract boundary instead of a crash deeper in — the wrapped-door lengths are
// fixed by the algorithm (a 32-byte DEK under AES-256-GCM is always 48 bytes out,
// with a 12-byte IV), so anything else is a client bug, not a variant.
describe('the hex wire fields', () => {
  it('accepts a well-formed door', () => {
    expect(wireDoorSchema.safeParse(door).success).toBe(true);
  });

  it('rejects a door that is one nibble off in either direction', () => {
    expect(wireDoorSchema.safeParse({ ...door, wrappedDek: 'c'.repeat(95) }).success).toBe(false);
    expect(wireDoorSchema.safeParse({ ...door, wrappedDek: 'c'.repeat(97) }).success).toBe(false);
    expect(wireDoorSchema.safeParse({ ...door, iv: 'e'.repeat(23) }).success).toBe(false);
  });

  it('rejects non-hex and UPPERCASE hex — one spelling per byte string', () => {
    expect(wireDoorSchema.safeParse({ ...door, iv: 'EF'.repeat(12) }).success).toBe(false);
    expect(wireDoorSchema.safeParse({ ...door, iv: 'gg'.repeat(12) }).success).toBe(false);
  });

  it('rejects a signing key of the wrong length', () => {
    expect(signInPayloadSchema.safeParse({ ...base, action: 'sign-in' }).success).toBe(true);
    for (const publicKey of ['ab'.repeat(31), 'ab'.repeat(33), '']) {
      expect(signInPayloadSchema.safeParse({ ...base, action: 'sign-in', publicKey }).success).toBe(
        false,
      );
    }
  });

  it('requires an integer timestamp', () => {
    expect(
      signInPayloadSchema.safeParse({ ...base, action: 'sign-in', timestamp: 1.5 }).success,
    ).toBe(false);
  });
});

// Every client holds its local sign-out until this request settles, behind a dialog with
// no way out, and the request is best-effort — so its deadline is the longest anyone can
// be made to watch "Signing out…" for nothing. Dropping the field is silent: the call
// falls back to the client default and the wait goes back to a minute, on exactly the
// connection (accepts the request, never answers) where the request cannot succeed.
describe('the sign-out deadline', () => {
  it('is declared in the contract, well under the client default', () => {
    expect(signOutEndpoint.timeoutMs).toBeDefined();
    expect(signOutEndpoint.timeoutMs).toBeLessThanOrEqual(DEFAULT_CALL_TIMEOUT_MS / 4);
  });
});

// A v2 payload is signed by two keys, and its Ed25519 half is a good signature over
// good bytes on its own (docs/account.md, _the hybrid proof_). So if a v1 schema ever
// parsed one, dropping the ML-DSA signature and posting the rest as v1 would work, and
// the second signature would protect nothing. What keeps them apart is that v1 requires
// `publicKey`, and v2 never uses that name: its keys, when it carries them, are `keys`.
describe('a v2 proof payload is never a v1 one', () => {
  const signIn = JSON.parse(CRYPTO_CONTRACT_VECTOR.proofV2.payload) as Record<string, unknown>;
  const keys = { ed25519: 'ab'.repeat(32), mlDsa87: 'cd'.repeat(2592) };

  it.each(payloads)('%s refuses it, with and without keys', (action, schema) => {
    const v2 = { ...signIn, action, passwordDoor: door, recoveryDoor: door };
    expect(schema.safeParse(v2).success).toBe(false);
    expect(schema.safeParse({ ...v2, keys }).success).toBe(false);
    // The control: the v1 field is all that was missing.
    expect(schema.safeParse({ ...v2, publicKey: base.publicKey }).success).toBe(true);
  });
});

// The limit has to clear the biggest payload a client really sends, or every sign-up
// fails at once: a v2 create-account with both doors and the longest username.
describe('the signed payload’s size limit', () => {
  const signatures = { ed25519: 'ab'.repeat(64), mlDsa87: 'cd'.repeat(4627) };
  const biggest = JSON.stringify({
    ...(JSON.parse(CRYPTO_CONTRACT_VECTOR.proofV2.payload) as object),
    action: 'create-account',
    username: 'a'.repeat(64),
    keys: { ed25519: 'ab'.repeat(32), mlDsa87: 'cd'.repeat(2592) },
    passwordDoor: door,
    recoveryDoor: door,
  });

  it('is well clear of the largest real payload', () => {
    expect(biggest.length * 2).toBeLessThan(AUTH_PROOF_PAYLOAD_MAX);
    expect(authProofRequestSchema.safeParse({ payload: biggest, signatures }).success).toBe(true);
  });

  it.each([
    ['v1', { signature: 'ab'.repeat(64) }],
    ['v2', { signatures }],
  ])('refuses one character more, in %s', (_version, proof) => {
    const of = (length: number) =>
      authProofRequestSchema.safeParse({ payload: 'x'.repeat(length), ...proof }).success;
    expect(of(AUTH_PROOF_PAYLOAD_MAX)).toBe(true);
    expect(of(AUTH_PROOF_PAYLOAD_MAX + 1)).toBe(false);
  });
});

// The v1 matrix above, for v2: the literal is all that separates these too.
describe('a v2 proof is for one action only', () => {
  const signIn = JSON.parse(CRYPTO_CONTRACT_VECTOR.proofV2.payload) as Record<string, unknown>;
  const schemas: [string, z.ZodType][] = [
    ['create-account', createAccountPayloadV2Schema],
    ['sign-in', signInPayloadV2Schema],
    ['delete-account', deleteAccountPayloadV2Schema],
    ['change-password', changePasswordPayloadV2Schema],
    ['put-recovery-door', putRecoveryDoorPayloadV2Schema],
  ];

  it('the frozen vector is a sign-in payload', () => {
    expect(signInPayloadV2Schema.parse(signIn)).toEqual(signIn);
  });

  it.each(schemas)('%s accepts its own action and no other', (action, schema) => {
    // Every field any of them wants, so `action` is the only thing left to refuse on.
    const keys = { ed25519: 'ab'.repeat(32), mlDsa87: 'cd'.repeat(2592) };
    const all = { ...signIn, keys, passwordDoor: door, recoveryDoor: door };
    for (const [other] of schemas) {
      expect(schema.safeParse({ ...all, action: other }).success).toBe(other === action);
    }
  });

  it('names exactly its two algorithms, in order', () => {
    for (const algs of [['ed25519'], ['ml-dsa-87', 'ed25519'], ['ed25519', 'ml-dsa-44'], []]) {
      expect(signInPayloadV2Schema.safeParse({ ...signIn, algs }).success).toBe(false);
    }
  });
});

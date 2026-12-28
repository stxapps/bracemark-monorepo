import { API_V1, defineEndpoint } from '../api/endpoint';
import {
  AUTH_PROOF_V2,
  AUTH_PROOF_V2_ALGS,
  MLDSA87_PUBLIC_KEY_BYTES,
  MLDSA87_SIGNATURE_BYTES,
} from '../crypto/params';
import { DELETE_ALL_TIMEOUT_MS } from '../data/endpoints';
import { z } from '../zod';
import { usernameSchema } from './credentials';

// Auth endpoint contracts. Request schemas reuse the pure validators from
// ./credentials so the field rules (length, charset) are defined exactly once
// and enforced identically on the client form and the server.

export const checkUsernameRequestSchema = z.object({
  username: usernameSchema,
});
export type CheckUsernameRequest = z.infer<typeof checkUsernameRequestSchema>;

export const checkUsernameResponseSchema = z.object({
  available: z.boolean(),
});
export type CheckUsernameResponse = z.infer<typeof checkUsernameResponseSchema>;

// POST /v1/auth/check-username { username } → { available }
// Cheap pre-submit check so the create-account form can flag a taken username
// before the KDF + proof-signing dance. Not authoritative — account creation
// still re-checks server-side to close the race.
//
// A POST although it only reads, and the two door fetches below are the same:
// the client sends a GET's input as a query string (api/client.ts), and the
// api's request log stores the request line whole — so as a GET this wrote the
// username into a stored log entry beside the caller's IP. A body is not in that
// log. docs/api-contracts.md, _a GET's query string reaches the request log_.
export const checkUsernameEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/check-username`,
  request: checkUsernameRequestSchema,
  response: checkUsernameResponseSchema,
});

// --- create account ---------------------------------------------------------

// Fixed-length lowercase-hex of `bytes` bytes — the wire form for binary material
// (see crypto/encoding.ts). Pins exact lengths so a malformed key/blob is a clean
// 400 at the contract boundary, not a crash deeper in.
const hexBytes = (bytes: number) =>
  z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`), `expected ${bytes}-byte lowercase hex`);

// The same for the post-quantum fields, which are thousands of bytes long: length and
// alphabet checked apart, so no engine is asked to compile a `{9254}` repeat.
const longHexBytes = (bytes: number) =>
  z
    .string()
    .length(bytes * 2, `expected ${bytes}-byte lowercase hex`)
    .regex(/^[0-9a-f]+$/, `expected ${bytes}-byte lowercase hex`);

// --- the signed proof, v1 and v2 (docs/account.md, _the hybrid proof_) ------------
//
// Every endpoint that takes a proof takes either kind, in the same envelope: the
// payload as the exact string that was signed, and its signature or signatures. The
// api tells them apart by that difference alone, never by reading the payload first.

// The most a signed payload may hold. The largest real one, a v2 create-account with
// both doors, is under 6,000 characters, nearly all of it the ML-DSA key. The bound is
// for the api: it parses and hashes the payload before it knows who sent it, and the
// ML-DSA hash runs in JS. A request schema, so no stored record meets it.
export const AUTH_PROOF_PAYLOAD_MAX = 16_384;
const proofPayload = z.string().max(AUTH_PROOF_PAYLOAD_MAX);

const authProofV1RequestSchema = z.object({ payload: proofPayload, signature: hexBytes(64) });
const authProofV2RequestSchema = z.object({
  payload: proofPayload,
  signatures: z.object({
    ed25519: hexBytes(64),
    mlDsa87: longHexBytes(MLDSA87_SIGNATURE_BYTES),
  }),
});
export type AuthProofV2Request = z.infer<typeof authProofV2RequestSchema>;

export const authProofRequestSchema = z.union([authProofV2RequestSchema, authProofV1RequestSchema]);
export type AuthProofRequest = z.infer<typeof authProofRequestSchema>;

// What every v2 payload carries. ⚠ No `publicKey`, ever: v1 requires that name, and its
// absence is what stops a v2 payload from being posted as a v1 one with the ML-DSA
// signature left off (endpoints.spec.ts pins it).
const authProofV2Base = {
  v: z.literal(AUTH_PROOF_V2),
  algs: z.tuple([z.literal(AUTH_PROOF_V2_ALGS[0]), z.literal(AUTH_PROOF_V2_ALGS[1])]),
  username: usernameSchema,
  timestamp: z.number().int(),
};

// The ML-DSA key of an account that has none stored yet. A client sends it only when the
// api has asked (AUTH_PROOF_ERROR.mlDsaKeyRequired), inside the signed payload.
const registrationKeysSchema = z.object({ mlDsa87: longHexBytes(MLDSA87_PUBLIC_KEY_BYTES) });

// 409: this account has no ML-DSA key stored; sign again with `keys.mlDsa87`. Answered
// only once the Ed25519 signature has verified, so it tells nobody else which accounts
// still rest on Ed25519 alone.
export const AUTH_PROOF_ERROR = {
  mlDsaKeyRequired: 'mldsa_key_required',
} as const;

// A wrapped door as it crosses the wire: the AES-256-GCM ciphertext+tag (any
// door wraps the same 32-byte DEK → 48 bytes) and its 12-byte IV, hex-encoded.
// `doorType` is implied by the endpoint/field it appears in (the wrap AAD binds
// it cryptographically anyway — see dekWrapAad), so the wire shape is identical
// for the password, recovery, and (future) passkey doors.
export const wireDoorSchema = z.object({
  wrappedDek: hexBytes(48),
  iv: hexBytes(12),
});
export type WireDoor = z.infer<typeof wireDoorSchema>;

// A sealed 32-byte key that isn't a door: a rotation's old data key, under a key only the
// new DEK derives (HKDF_INFO_PREVIOUS_DATA_KEY, crypto/params.ts). The same shape as a door on
// the wire, and a different purpose, so a different name.
export const wrappedKeySchema = z.object({
  wrappedKey: hexBytes(48),
  iv: hexBytes(12),
});
export type WireWrappedKey = z.infer<typeof wrappedKeySchema>;

// Back-compat name: the password door has this exact shape. Kept so existing
// references (createAccount payload, password-door fetch) read intently.
export const wirePasswordDoorSchema = wireDoorSchema;

// The exact object the client signs to prove it holds the private key for the
// `publicKey` it's registering (see "the load-bearing sign-in check" in
// docs/account.md). `action` binds the signature to this operation so it can't be
// replayed as a sign-in; `timestamp` bounds replay; `passwordDoor` is the wrapped
// DEK the server persists, so the signature also covers what gets stored. The
// signature is verified over the EXACT JSON string of this object — hence it
// travels as a raw string (createAccountRequestSchema) and is parsed back with
// this schema server-side, never re-serialized.
export const createAccountPayloadSchema = z.object({
  action: z.literal('create-account'),
  username: usernameSchema,
  publicKey: hexBytes(32),
  passwordDoor: wirePasswordDoorSchema,
  // The recovery door is OPTIONAL — the ceremony lets users skip it
  // (docs/account.md). When present it wraps the SAME DEK as the password door,
  // and the signature covers it too, so the server persists exactly what was
  // signed. Absent → the account starts with only a password door (a persistent
  // "no recovery set" nudge lives in settings).
  recoveryDoor: wireDoorSchema.optional(),
  timestamp: z.number().int(),
});
export type CreateAccountPayload = z.infer<typeof createAccountPayloadSchema>;

export const createAccountPayloadV2Schema = z.object({
  action: z.literal('create-account'),
  ...authProofV2Base,
  keys: z.object({
    ed25519: hexBytes(32),
    mlDsa87: longHexBytes(MLDSA87_PUBLIC_KEY_BYTES),
  }),
  passwordDoor: wirePasswordDoorSchema,
  recoveryDoor: wireDoorSchema.optional(),
});
export type CreateAccountPayloadV2 = z.infer<typeof createAccountPayloadV2Schema>;

// POST body: the signed payload as a raw JSON STRING plus its signature (v1) or
// signatures (v2).
// `payload` is a string (not a nested object) on purpose — the server must verify
// the signature over the same bytes the client signed, and re-serializing a parsed
// object could reorder keys and break verification.
export const createAccountRequestSchema = authProofRequestSchema;
export type CreateAccountRequest = z.infer<typeof createAccountRequestSchema>;

// Only the raw bearer `token` (the capability the client authenticates with)
// crosses the wire. The session row's PK (`sessionId`) is server-internal — the
// auth guard resolves a session by hashing the token, and an authenticated logout
// revokes it without the client ever holding its id.
//
// NO `expiresAt`, deliberately. The lifetime is sliding and decided by the server
// (docs/sessions.md, _lifetime_), so any deadline sent here would be stale by the
// next request — and a client holding an expiry is a client that can wipe on its
// own clock. One it never receives, it cannot act on.
export const createAccountResponseSchema = z.object({
  token: z.string(),
});
export type CreateAccountResponse = z.infer<typeof createAccountResponseSchema>;

// POST /v1/auth/create-account → { token }
// Registers an account: verifies proof-of-possession, claims the username, stores
// the public key(s) + wrapped DEK (password door), and returns a fresh session. The
// directory claim re-checks uniqueness server-side to close the type→submit race.
export const createAccountEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/create-account`,
  request: createAccountRequestSchema,
  response: createAccountResponseSchema,
});

// The code of its own this endpoint answers besides 409 (name taken): 429
// `signup_limited`, when the caller's network has created its accounts for the
// day (bracemark-api services/signup-cap.ts). Distinct from the per-second
// `rate_limited` because waiting a minute does not clear it; the Retry-After is
// the time to the next UTC day. Clients branch on the CODE (`apiErrorCode`,
// api/client.ts) and must not auto-retry it.
export const CREATE_ACCOUNT_ERROR = {
  signupLimited: 'signup_limited',
} as const;

// --- sign in -----------------------------------------------------------------

// Step 1 of sign-in is a PRE-AUTH door fetch: the client names a username and
// gets back that account's password-door wrapped DEK, which it unwraps with
// Argon2id(password, salt) to recover the DEK and derive its keys. A wrong
// password fails on the GCM tag client-side — that IS the password check; nothing
// is compared here. Served before authentication because the client can't derive
// anything without the blob (it's the offline-attack oracle the entropy gate
// defends — see docs/account.md "why the wrapped DEK is served pre-auth").
export const passwordDoorRequestSchema = z.object({
  username: usernameSchema,
});
export type PasswordDoorRequest = z.infer<typeof passwordDoorRequestSchema>;

// The response is exactly the wrapped password door — same { wrappedDek, iv } wire
// shape the client sends UP at create-account, reused here for the round trip.
export type PasswordDoorResponse = z.infer<typeof wirePasswordDoorSchema>;

// POST /v1/auth/read-password-door { username } → { wrappedDek, iv }
// (A POST for the username's sake — see checkUsernameEndpoint.)
export const readPasswordDoorEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/read-password-door`,
  request: passwordDoorRequestSchema,
  response: wirePasswordDoorSchema,
});

// The RECOVERY door's pre-auth fetch — the exact analogue of the password-door
// fetch, for the "forgot my password" path. The client names a username and gets
// back that account's recovery-door wrapped DEK, which it unwraps with the
// recovery code (a cheap HKDF, not Argon2id) to recover the DEK. Same offline-
// oracle posture as the password door (served pre-auth, rate-limited), but here
// the code is high-entropy so brute force is infeasible regardless. 404s when the
// account has no recovery door (it was skipped at create) — indistinguishable, on
// this pre-auth path, from a missing account.
export const recoveryDoorRequestSchema = z.object({
  username: usernameSchema,
});
export type RecoveryDoorRequest = z.infer<typeof recoveryDoorRequestSchema>;
export type RecoveryDoorResponse = z.infer<typeof wireDoorSchema>;

// POST /v1/auth/read-recovery-door { username } → { wrappedDek, iv }
// (A POST for the username's sake — see checkUsernameEndpoint. The write is
// put-recovery-door, below.)
export const readRecoveryDoorEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/read-recovery-door`,
  request: recoveryDoorRequestSchema,
  response: wireDoorSchema,
});

// Step 3: the signed proof the client POSTs to exchange for a session. Mirrors the
// create-account payload, but with `action: 'sign-in'` (so a create-account proof
// can't be replayed here, and vice versa) and NO passwordDoor — the door already
// exists server-side; this flow only proves possession of the DEK-derived key. The
// server verifies the signature over the EXACT JSON string, then checks
// `publicKey` against the STORED credential for the username (the load-bearing
// check — see docs/account.md "the two identifiers").
export const signInPayloadSchema = z.object({
  action: z.literal('sign-in'),
  username: usernameSchema,
  publicKey: hexBytes(32),
  timestamp: z.number().int(),
});
export type SignInPayload = z.infer<typeof signInPayloadSchema>;

export const signInPayloadV2Schema = z.object({
  action: z.literal('sign-in'),
  ...authProofV2Base,
  keys: registrationKeysSchema.optional(),
});
export type SignInPayloadV2 = z.infer<typeof signInPayloadV2Schema>;

// POST body: the signed payload as a raw JSON STRING plus its signature (v1) or
// signatures (v2) — a string (not a nested object) for the same reason as
// create-account: the server must verify over the same bytes the client signed.
export const signInRequestSchema = authProofRequestSchema;
export type SignInRequest = z.infer<typeof signInRequestSchema>;

// `token` — no expiry, for the reason createAccountResponseSchema gives.
//
// `previousDataKey` is there only while the account's files are still being copied from its last
// keys (data/data-move.ts): it opens under the DEK the client holds at this moment and won't
// hold later. ⚠ It stays behind the proof, and never joins the pre-auth door fetch: a copy
// taken there would outlast its deletion, and open old ciphertext once the door is cracked.
export const signInResponseSchema = z.object({
  token: z.string(),
  previousDataKey: wrappedKeySchema.optional(),
});
export type SignInResponse = z.infer<typeof signInResponseSchema>;

// POST /v1/auth/sign-in → { token, previousDataKey? }
// Verifies proof-of-possession against the keys stored for the username (v1: the
// presented publicKey must match the stored one), and returns a fresh session.
export const signInEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/sign-in`,
  request: signInRequestSchema,
  response: signInResponseSchema,
});

// --- sign out ---------------------------------------------------------------

// No request fields: the session to revoke is identified by the bearer token
// (the auth guard resolves it), so the body is empty. An object schema (rather
// than nothing) keeps the contract uniform — the client still sends `{}` as JSON.
export const signOutRequestSchema = z.object({});
export type SignOutRequest = z.infer<typeof signOutRequestSchema>;

export const signOutResponseSchema = z.object({
  ok: z.literal(true),
});
export type SignOutResponse = z.infer<typeof signOutResponseSchema>;

// POST /v1/auth/sign-out → { ok: true }
// Revokes the current session server-side (marks its row revoked, so the bearer
// token stops authenticating and answers `session_revoked` from then on).
// Protected: requires the session's bearer token. The client also drops its local
// session regardless, so a network failure here still signs the user out locally
// — the row then idles out and is purged like any other.
//
// Its own deadline, and the one endpoint whose deadline is SHORTER than the
// default. The others that declare one do it because the server legitimately
// works for minutes; this one because the CLIENT is waiting on it for nothing.
// The request is best-effort and the local sign-out is held until it settles
// (use-sign-out.ts, on every platform) — behind a dialog with no way out, since
// what is typed during that wait is erased with the rest. Left on the default,
// that is a full minute on exactly the connection where the request cannot
// succeed: one that accepts it and never answers. Ten seconds is long enough
// for a slow radio and short enough to sit through, and when it fires the cost
// is the one a failed request already had — the row is not revoked.
export const SIGN_OUT_TIMEOUT_MS = 10_000;

export const signOutEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/sign-out`,
  request: signOutRequestSchema,
  response: signOutResponseSchema,
  timeoutMs: SIGN_OUT_TIMEOUT_MS,
});

// Like sign-out, but revokes every OTHER session for the account and KEEPS the
// caller's own — the body is empty for the same reason (the caller is named by
// the bearer token). Session-only, deliberately: this is the plural of sign-out
// (also session-only) and touches no doors or credentials; the server's library
// comes back with a sign-in, so it does NOT require the fresh signed proof that
// door rotations / delete-account do. The devices' unsynced edits don't come back
// (docs/sessions.md, _which tool for which case_). Change-password does NOT
// use it: a password change EXPIRES the other sessions instead of revoking them,
// so they keep their local copy and resume with the new password
// (docs/sessions.md, _changing the password expires the other sessions_).
export const signOutOthersRequestSchema = z.object({});
export type SignOutOthersRequest = z.infer<typeof signOutOthersRequestSchema>;

export const signOutOthersResponseSchema = z.object({
  ok: z.literal(true),
});
export type SignOutOthersResponse = z.infer<typeof signOutOthersResponseSchema>;

// POST /v1/auth/sign-out-others → { ok: true }
export const signOutOthersEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/sign-out-others`,
  request: signOutOthersRequestSchema,
  response: signOutOthersResponseSchema,
});

// --- session probe -------------------------------------------------------------

// No request fields: the session being asked about is the bearer token itself.
export const sessionProbeRequestSchema = z.object({});
export type SessionProbeRequest = z.infer<typeof sessionProbeRequestSchema>;

export const sessionProbeResponseSchema = z.object({
  ok: z.literal(true),
});
export type SessionProbeResponse = z.infer<typeof sessionProbeResponseSchema>;

// GET /v1/auth/session → { ok: true }
// The expired state's probe (docs/sessions.md, _the expired state on the
// client_): one authenticated request with the old token, per launch or return
// to the foreground, so an expired device can still hear a retained
// `session_revoked`. Everything it answers is in the guard — this handler only
// exists so the question has a cheap, side-effect-free address; a live session
// gets `{ ok: true }` (and its idle deadline renewed, like any authed call).
export const sessionProbeEndpoint = defineEndpoint({
  method: 'GET',
  path: `${API_V1}/auth/session`,
  request: sessionProbeRequestSchema,
  response: sessionProbeResponseSchema,
});

// --- delete account -----------------------------------------------------------

// The full account teardown: every synced object, every session, the doors
// (wrapped DEKs — the cryptographic kill), and the account row; the username is
// tombstoned (stays occupied), and the subscription must not be live (409). See
// docs/data-lifecycle.md.
//
// Guarded by a FRESH signed proof, not just the bearer token: this is the one
// action where "stolen session token = total, irreversible loss" is
// unacceptable, so the client must re-enter the password, unwrap the DEK, and
// sign — the same proof-of-possession machinery as sign-in, bound to its own
// `action` literal so neither a sign-in nor a create-account proof can be
// replayed here (and vice versa). The route ALSO requires the bearer token, and
// the server checks the proof resolves to the SAME account the session names —
// a signed proof for account A can never tear down account B.
export const deleteAccountPayloadSchema = z.object({
  action: z.literal('delete-account'),
  username: usernameSchema,
  publicKey: hexBytes(32),
  timestamp: z.number().int(),
});
export type DeleteAccountPayload = z.infer<typeof deleteAccountPayloadSchema>;

export const deleteAccountPayloadV2Schema = z.object({
  action: z.literal('delete-account'),
  ...authProofV2Base,
  keys: registrationKeysSchema.optional(),
});
export type DeleteAccountPayloadV2 = z.infer<typeof deleteAccountPayloadV2Schema>;

// POST body: the signed payload as a raw JSON STRING plus its signature (v1) or
// signatures (v2) — a string (not a nested object) for the same reason as
// create-account/sign-in: the server must verify over the same bytes the client signed.
export const deleteAccountRequestSchema = authProofRequestSchema;
export type DeleteAccountRequest = z.infer<typeof deleteAccountRequestSchema>;

export const deleteAccountResponseSchema = z.object({
  ok: z.literal(true),
});
export type DeleteAccountResponse = z.infer<typeof deleteAccountResponseSchema>;

// POST /v1/auth/delete-account → { ok: true }
// Refuses with 409 `subscription_active` while a subscription would keep
// billing (renewing, or in dunning) — the user cancels via the Paddle portal
// first. A canceled-but-still-entitled subscription does NOT block: the user
// already ended billing, and holding their deletion hostage until the period
// runs out would be hostile (the remaining paid time is forfeited — the client
// says so in its copy).
//
// Delete-all's deadline, because it runs delete-all's wipe (the whole R2 prefix,
// paged) before it answers — see data/endpoints.ts.
export const deleteAccountEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/delete-account`,
  request: deleteAccountRequestSchema,
  response: deleteAccountResponseSchema,
  timeoutMs: DELETE_ALL_TIMEOUT_MS,
});

// --- door management (authed) -------------------------------------------------
//
// Change the password door and generate/regenerate the recovery door. Both are
// TIER-1 door rotations (docs/account.md): the DEK is unchanged, so the public
// keys, derived keys, all data, and any live session stay valid — only one
// `account_keys` row is re-wrapped.
//
// Both are DOUBLE-guarded exactly like delete-account: requireAuth names the
// account, and a FRESH signed proof proves the caller still holds the DEK-derived
// key. That proof is the load-bearing guard here — a stolen session token alone
// can't rotate a door, because forging a valid new wrapped door requires the DEK
// (which the session never carries), and the proof is only producible by someone
// who just opened a real door to recover that DEK. The new wrapped door rides
// INSIDE the signed payload so the signature covers exactly what gets stored.

// Change the password door. The client opened an existing door (current password
// OR recovery code — a client-side detail the server never sees) to recover the
// DEK, re-wrapped it under the new password's KEK, and signs this. `publicKey` is
// unchanged by a password change, so the load-bearing stored-credential check
// still holds.
export const changePasswordPayloadSchema = z.object({
  action: z.literal('change-password'),
  username: usernameSchema,
  publicKey: hexBytes(32),
  passwordDoor: wireDoorSchema,
  timestamp: z.number().int(),
});
export type ChangePasswordPayload = z.infer<typeof changePasswordPayloadSchema>;

export const changePasswordPayloadV2Schema = z.object({
  action: z.literal('change-password'),
  ...authProofV2Base,
  keys: registrationKeysSchema.optional(),
  passwordDoor: wireDoorSchema,
});
export type ChangePasswordPayloadV2 = z.infer<typeof changePasswordPayloadV2Schema>;

export const changePasswordRequestSchema = authProofRequestSchema;
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

export const changePasswordResponseSchema = z.object({ ok: z.literal(true) });
export type ChangePasswordResponse = z.infer<typeof changePasswordResponseSchema>;

// POST /v1/auth/change-password → { ok: true }
export const changePasswordEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/change-password`,
  request: changePasswordRequestSchema,
  response: changePasswordResponseSchema,
});

// Generate or regenerate the recovery door (upsert — same call whether the
// account had one or not). The client minted a fresh recovery code, re-wrapped the
// DEK under its KEK, and signs this. Regenerating invalidates the previous code
// (the old wrapped blob is replaced).
export const putRecoveryDoorPayloadSchema = z.object({
  action: z.literal('put-recovery-door'),
  username: usernameSchema,
  publicKey: hexBytes(32),
  recoveryDoor: wireDoorSchema,
  timestamp: z.number().int(),
});
export type PutRecoveryDoorPayload = z.infer<typeof putRecoveryDoorPayloadSchema>;

export const putRecoveryDoorPayloadV2Schema = z.object({
  action: z.literal('put-recovery-door'),
  ...authProofV2Base,
  keys: registrationKeysSchema.optional(),
  recoveryDoor: wireDoorSchema,
});
export type PutRecoveryDoorPayloadV2 = z.infer<typeof putRecoveryDoorPayloadV2Schema>;

export const putRecoveryDoorRequestSchema = authProofRequestSchema;
export type PutRecoveryDoorRequest = z.infer<typeof putRecoveryDoorRequestSchema>;

export const putRecoveryDoorResponseSchema = z.object({ ok: z.literal(true) });
export type PutRecoveryDoorResponse = z.infer<typeof putRecoveryDoorResponseSchema>;

// POST /v1/auth/put-recovery-door → { ok: true }  (upsert the recovery door)
// The path's last segment is the signed payload's `action`, as it is for every
// endpoint that takes a proof.
export const putRecoveryDoorEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/put-recovery-door`,
  request: putRecoveryDoorRequestSchema,
  response: putRecoveryDoorResponseSchema,
});

// --- key rotation (authed) ----------------------------------------------------
//
// Replace the DEK: new keys, both doors re-made under a new password and a new recovery
// code, and the account's data epoch moved on by one. This request is the whole of what
// can't be undone. The files are still sealed under the old data key when it returns,
// and are copied afterwards (data/data-move.ts). docs/cryptography.md, _rotating the DEK_.
//
// Guarded like the door changes, by the session AND a proof from the keys stored now, and
// by a second pair of signatures from the NEW keys over the same payload, so nobody can
// put keys on an account that they don't hold themselves.
//
// v2 only: no released app that signs v1 can rotate.
export const rotateKeysPayloadSchema = z.object({
  action: z.literal('rotate-keys'),
  ...authProofV2Base,
  // The CURRENT ML-DSA key, only when the api has asked for it (as for every proof).
  keys: registrationKeysSchema.optional(),
  moveId: z.uuid(),
  // The epoch the client believes it is leaving. A mismatch means another device has
  // rotated since.
  fromEpoch: z.number().int().nonnegative(),
  newKeys: z.object({
    ed25519: hexBytes(32),
    mlDsa87: longHexBytes(MLDSA87_PUBLIC_KEY_BYTES),
  }),
  passwordDoor: wireDoorSchema,
  recoveryDoor: wireDoorSchema,
  previousDataKey: wrappedKeySchema,
});
export type RotateKeysPayload = z.infer<typeof rotateKeysPayloadSchema>;

export const rotateKeysRequestSchema = authProofV2RequestSchema.extend({
  newSignatures: authProofV2RequestSchema.shape.signatures,
});
export type RotateKeysRequest = z.infer<typeof rotateKeysRequestSchema>;

export const rotateKeysResponseSchema = z.object({ dataEpoch: z.number().int().positive() });
export type RotateKeysResponse = z.infer<typeof rotateKeysResponseSchema>;

// How often an account may rotate. Each rotation copies the whole library, so this is a
// bound on cost, not on caution. Checked before anything changes, never after: a copy that
// has started is always allowed to finish.
export const ROTATION_LIMIT = { count: 3, days: 30 } as const;

export const ROTATE_KEYS_ERROR = {
  // 409: the last rotation's old copy hasn't been deleted yet, about a day after it
  // finished, or it hasn't finished.
  unfinished: 'rotation_unfinished',
  // 409: the account isn't at `fromEpoch` any more.
  stale: 'rotation_stale',
  // 429: ROTATION_LIMIT. Retry-After is when the next one is possible, days away, so it
  // must not be retried automatically.
  limit: 'rotation_limit',
} as const;

// POST /v1/auth/rotate-keys → { dataEpoch }
// ⚠ A lost answer says nothing about whether it landed, and the caller's own session has
// expired if it did. The client reads the password door and compares it with the one it
// sent: the same bytes mean it landed.
export const rotateKeysEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/auth/rotate-keys`,
  request: rotateKeysRequestSchema,
  response: rotateKeysResponseSchema,
});

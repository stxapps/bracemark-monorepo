import { zValidator } from '@hono/zod-validator';
import { Hono } from 'hono';

import {
  bytesToHex,
  changePasswordEndpoint,
  changePasswordPayloadSchema,
  changePasswordPayloadV2Schema,
  type ChangePasswordResponse,
  checkUsernameEndpoint,
  type CheckUsernameResponse,
  createAccountEndpoint,
  type CreateAccountResponse,
  deleteAccountEndpoint,
  deleteAccountPayloadSchema,
  deleteAccountPayloadV2Schema,
  type DeleteAccountResponse,
  hexToBytes,
  type PasswordDoorResponse,
  putRecoveryDoorEndpoint,
  putRecoveryDoorPayloadSchema,
  putRecoveryDoorPayloadV2Schema,
  type PutRecoveryDoorResponse,
  readPasswordDoorEndpoint,
  readRecoveryDoorEndpoint,
  type RecoveryDoorResponse,
  rotateKeysEndpoint,
  type RotateKeysResponse,
  sessionProbeEndpoint,
  type SessionProbeResponse,
  signInEndpoint,
  signInPayloadSchema,
  signInPayloadV2Schema,
  type SignInResponse,
  signOutEndpoint,
  signOutOthersEndpoint,
  type SignOutOthersResponse,
  type SignOutResponse,
} from '@stxapps/shared';

import { readAuthProof, readCreateAccountProof, readRotateKeysProof } from '../lib/auth-proof';
import type { AppEnv } from '../lib/env';
import { keepRunning } from '../lib/execution';
import { callerNetworkKey } from '../lib/network';
import { requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rate-limit';
import {
  changePasswordDoor,
  createAccount,
  deleteAccount,
  getPasswordDoor,
  getRecoveryDoor,
  isUsernameTaken,
  putRecoveryDoor,
  signIn,
} from '../services/account';
import { rotateKeys } from '../services/data-move';
import { revokeOtherSessions, revokeSession } from '../services/session';
import { claimSignupSlot } from '../services/signup-cap';

// All routes carry their own '/v1/auth/…' path (from the shared contract,
// version prefix and all), so this sub-app is mounted at the root in app.ts.
export const authRoutes = new Hono<AppEnv>()
  .post(
    checkUsernameEndpoint.path,
    // Validates the body against the SAME schema the client used — the contract
    // is enforced on both ends from one definition in @stxapps/shared. (A POST
    // that only reads: the username must not ride in the URL, which the request
    // log stores — see the contract.)
    zValidator('json', checkUsernameEndpoint.request),
    async (c) => {
      const { username } = c.req.valid('json');
      // Typing the payload against the contract makes the handler fail to compile
      // if the response shape ever drifts from checkUsernameResponseSchema.
      const body: CheckUsernameResponse = {
        available: !(await isUsernameTaken(c.env, username)),
      };
      return c.json(body);
    },
  )
  .post(
    createAccountEndpoint.path,
    // Account creation is expensive (a shard write + a session mint) and a prime
    // abuse target, so stack the tight tier on top of the global standard limit.
    rateLimit('tight'),
    // Validate only the OUTER envelope here (authProofRequestSchema: the payload as a
    // string, and its signature or signatures); lib/auth-proof.ts parses what is inside.
    zValidator('json', createAccountEndpoint.request),
    async (c) => {
      // Proof-of-possession: verify the signature (both, in v2) over the exact signed
      // bytes, and that the payload is fresh and for this action, BEFORE provisioning
      // anything.
      const { proof, ed25519PublicKey, mlDsa87PublicKey } = await readCreateAccountProof(
        c.req.valid('json'),
      );

      // The day's cap for the caller's network (services/signup-cap.ts): after the
      // proof, so a malformed request costs no counter write; before the claim, so
      // a refused one provisions nothing. Off where the env leaves it unset.
      await claimSignupSlot(c.env, callerNetworkKey(c));

      const result = await createAccount(c.env, {
        username: proof.username,
        ed25519PublicKey,
        mlDsa87PublicKey,
        // The password door is always present; the recovery door is optional (the
        // ceremony lets users skip it). Both arrive hex-encoded in the signed
        // payload, so the signature covers exactly what we persist.
        doors: [
          {
            doorType: 'password',
            wrappedDek: hexToBytes(proof.passwordDoor.wrappedDek),
            iv: hexToBytes(proof.passwordDoor.iv),
          },
          ...(proof.recoveryDoor
            ? [
                {
                  doorType: 'recovery' as const,
                  wrappedDek: hexToBytes(proof.recoveryDoor.wrappedDek),
                  iv: hexToBytes(proof.recoveryDoor.iv),
                },
              ]
            : []),
        ],
      });

      const body: CreateAccountResponse = {
        token: result.session.token,
      };
      return c.json(body, 201);
    },
  )
  .post(
    readPasswordDoorEndpoint.path,
    // Pre-auth and an offline-attack oracle (it hands the wrapped DEK to anyone who
    // names a username), so stack the tight tier to blunt mass-scraping. Rate-limiting
    // is the defense here; username existence stays observable by design (see the
    // AWARENESS note on getPasswordDoor and docs/account.md).
    rateLimit('tight'),
    zValidator('json', readPasswordDoorEndpoint.request),
    async (c) => {
      const { username } = c.req.valid('json');
      // A missing user/door throws a 404 inside the service; the client maps it to
      // the same "incorrect username or password" as a wrong password, so the UI
      // stays opaque — though the 404-vs-200 is still an existence signal on the
      // wire, which we accept (see getPasswordDoor's AWARENESS note).
      const door = await getPasswordDoor(c.env, username);
      const body: PasswordDoorResponse = {
        wrappedDek: bytesToHex(door.wrappedDek),
        iv: bytesToHex(door.iv),
      };
      return c.json(body);
    },
  )
  .post(
    readRecoveryDoorEndpoint.path,
    // Pre-auth, same offline-oracle posture as the password door (tight tier to
    // blunt scraping). Here the code is high-entropy, so the served blob isn't a
    // brute-force target the way the password door is. 404s when the account has
    // no recovery door (skipped at create) — the client treats that like a wrong
    // code, so the "forgot password" UI stays opaque.
    rateLimit('tight'),
    zValidator('json', readRecoveryDoorEndpoint.request),
    async (c) => {
      const { username } = c.req.valid('json');
      const door = await getRecoveryDoor(c.env, username);
      const body: RecoveryDoorResponse = {
        wrappedDek: bytesToHex(door.wrappedDek),
        iv: bytesToHex(door.iv),
      };
      return c.json(body);
    },
  )
  .post(
    signInEndpoint.path,
    // Credential verification is a prime abuse target, so stack the tight tier.
    rateLimit('tight'),
    // Validate the OUTER envelope only, as create-account does.
    zValidator('json', signInEndpoint.request),
    async (c) => {
      // Read the proof: its shape, its freshness, and that action === 'sign-in' (so a
      // create-account proof can't be replayed here). signIn then runs THE load-bearing
      // check: the proof must hold against the keys STORED for the username.
      const { proof, credential } = await readAuthProof(
        c.req.valid('json'),
        signInPayloadSchema,
        signInPayloadV2Schema,
      );

      const result = await signIn(c.env, { username: proof.username, credential });

      const body: SignInResponse = {
        token: result.session.token,
        previousDataKey: result.previousDataKey,
      };
      return c.json(body);
    },
  )
  .get(
    sessionProbeEndpoint.path,
    // The expired state's probe (docs/sessions.md). Everything it answers is
    // requireAuth's: session_unknown / session_revoked / session_expired, or —
    // for a live session — this { ok: true }, with the idle deadline renewed
    // like any authenticated call. Read-only and cheap, so the global
    // 'standard' tier and requireAuth's per-account tier are enough.
    requireAuth,
    (c) => {
      const body: SessionProbeResponse = { ok: true };
      return c.json(body);
    },
  )
  .post(
    signOutEndpoint.path,
    // Protected: the bearer token names the session to revoke. requireAuth
    // resolves it onto the context (unknown/revoked/expired tokens 401 out
    // before here). No 'tight' tier here (unlike the pre-auth routes above):
    // this is authed, cheap (one idempotent update), and self-limiting — the
    // first call marks the row revoked, so repeats 401 at requireAuth before the
    // handler. Tightening it would also be counterproductive: sign-out should
    // reliably succeed so the token actually gets revoked. The global
    // 'standard' tier and requireAuth's per-account tier are enough.
    requireAuth,
    async (c) => {
      // Marks the row revoked rather than deleting it: the token stops
      // authenticating immediately, and answers `session_revoked` from now on.
      await revokeSession(c.env, c.get('session').id);
      const body: SignOutResponse = { ok: true };
      return c.json(body);
    },
  )
  .post(
    signOutOthersEndpoint.path,
    // "Sign out other devices" — session-only, like sign-out (its plural). No
    // fresh proof: this touches no doors or credentials, and the server's library
    // comes back on each device with a sign-in, so requireAuth is the gate, exactly
    // as for sign-out. It is NOT fully reversible: each device's erase takes the
    // edits it hadn't synced, and a stolen token alone can trigger it — accepted,
    // and stated in docs/sessions.md, _which tool for which case_. Same 'standard' tier reasoning too — authed, cheap,
    // idempotent (a re-run keeps each marker's original revocation time). Each
    // other device erases its local copy the next time it reaches the api.
    requireAuth,
    async (c) => {
      await revokeOtherSessions(c.env, c.get('session'));
      const body: SignOutOthersResponse = { ok: true };
      return c.json(body);
    },
  )
  .post(
    deleteAccountEndpoint.path,
    // The most destructive call on the API — irreversible, whole-account. Tight
    // tier on top of the global limit (the proof verification alone makes it a
    // brute-force target if the bearer token leaked), and DOUBLE-guarded:
    // requireAuth names the account, the fresh signed proof proves the caller
    // still holds the DEK-derived key — a stolen session token alone is never
    // enough to erase an account.
    rateLimit('tight'),
    requireAuth,
    // Validate the OUTER envelope only, as create-account does.
    zValidator('json', deleteAccountEndpoint.request),
    async (c) => {
      // Read the proof: its shape, freshness, and action === 'delete-account' (a
      // sign-in/create-account proof can't be replayed here). deleteAccount then
      // binds it to the SESSION's account and runs the load-bearing
      // stored-credential check + the subscription gate before any teardown.
      const { proof, credential } = await readAuthProof(
        c.req.valid('json'),
        deleteAccountPayloadSchema,
        deleteAccountPayloadV2Schema,
      );

      await deleteAccount(c.env, c.get('session'), { username: proof.username, credential });

      const body: DeleteAccountResponse = { ok: true };
      return c.json(body);
    },
  )
  .post(
    changePasswordEndpoint.path,
    // Tier-1 door rotation, double-guarded like delete-account: requireAuth names
    // the account and the fresh signed proof proves the caller still holds the
    // DEK-derived key (a stolen session token alone can't rotate a door — forging
    // the new wrapped door needs the DEK, which the session never carries).
    rateLimit('tight'),
    requireAuth,
    zValidator('json', changePasswordEndpoint.request),
    async (c) => {
      const { proof, credential } = await readAuthProof(
        c.req.valid('json'),
        changePasswordPayloadSchema,
        changePasswordPayloadV2Schema,
      );

      await changePasswordDoor(c.env, c.get('session'), {
        username: proof.username,
        credential,
        door: {
          wrappedDek: hexToBytes(proof.passwordDoor.wrappedDek),
          iv: hexToBytes(proof.passwordDoor.iv),
        },
      });

      const body: ChangePasswordResponse = { ok: true };
      return c.json(body);
    },
  )
  .post(
    putRecoveryDoorEndpoint.path,
    // Same guards as change-password. Upsert: generates the recovery door if the
    // account had none, or replaces it (invalidating the old code) if it did.
    rateLimit('tight'),
    requireAuth,
    zValidator('json', putRecoveryDoorEndpoint.request),
    async (c) => {
      const { proof, credential } = await readAuthProof(
        c.req.valid('json'),
        putRecoveryDoorPayloadSchema,
        putRecoveryDoorPayloadV2Schema,
      );

      await putRecoveryDoor(c.env, c.get('session'), {
        username: proof.username,
        credential,
        door: {
          wrappedDek: hexToBytes(proof.recoveryDoor.wrappedDek),
          iv: hexToBytes(proof.recoveryDoor.iv),
        },
      });

      const body: PutRecoveryDoorResponse = { ok: true };
      return c.json(body);
    },
  )
  .post(
    rotateKeysEndpoint.path,
    // The door changes' guards, plus the new keys' own signatures (lib/auth-proof.ts).
    // Everything irreversible about a rotation happens in this one call; the files are
    // copied afterwards (routes/data-move.ts).
    rateLimit('tight'),
    requireAuth,
    zValidator('json', rotateKeysEndpoint.request),
    async (c) => {
      const { proof, credential } = await readRotateKeysProof(c.req.valid('json'));
      const door = ({ wrappedDek, iv }: { wrappedDek: string; iv: string }) => ({
        wrappedDek: hexToBytes(wrappedDek),
        iv: hexToBytes(iv),
      });

      // Seen to its end whatever the client does: cut off between switching the keys and
      // ending the old sessions, it would leave those working.
      const rotation = rotateKeys(c.env, c.get('session'), {
        username: proof.username,
        credential,
        moveId: proof.moveId,
        fromEpoch: proof.fromEpoch,
        newKeys: { ed25519: proof.newKeys.ed25519, mlDsa87: hexToBytes(proof.newKeys.mlDsa87) },
        passwordDoor: door(proof.passwordDoor),
        recoveryDoor: door(proof.recoveryDoor),
        previousDataKey: {
          wrappedKey: hexToBytes(proof.previousDataKey.wrappedKey),
          iv: hexToBytes(proof.previousDataKey.iv),
        },
      });
      const body: RotateKeysResponse = await keepRunning(c, rotation);
      return c.json(body);
    },
  );

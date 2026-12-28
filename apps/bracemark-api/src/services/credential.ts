import { AUTH_PROOF_ERROR, bytesToHex, hexToBytes } from '@stxapps/shared';

import { accountsDb } from '../db/db-routes';
import { usernamesRepo } from '../db/repositories/usernames';
import { type UserEntity, usersRepo } from '../db/repositories/users';
import { type ProofCredential, verifyEd25519, verifyMlDsa87 } from '../lib/auth-proof';
import type { Bindings } from '../lib/env';
import { HttpError } from '../lib/errors';
import { timingSafeEqualHex } from '../lib/timing-safe';

// THE load-bearing check (docs/account.md, _the load-bearing sign-in check_ and _the
// hybrid proof_): the proof was made with the keys STORED for this account, and not
// merely with keys of the caller's own. Sign-in, both door rotations and delete-account
// all come through here. Throws unless it holds.
//
// Every miss is the same opaque 401, whichever half failed. The one other answer, "send
// your ML-DSA key", comes only after the stored Ed25519 key has verified the proof, so
// nobody but the account's owner learns that its key is missing. That order also keeps
// the costlier ML-DSA check away from anyone who can't sign at all.
export async function checkCredential(
  shard: D1Database,
  user: UserEntity,
  credential: ProofCredential,
): Promise<void> {
  const invalid = () => new HttpError(401, 'invalid_credentials', 'Incorrect username or password');

  if (credential.v === 1) {
    // The signature verified against the key the proof presented; this is what ties that
    // key to the account. Constant time: the stored key is public-key material, but it
    // is treated as sensitive (never returned, never logged — docs/cryptography.md,
    // _harvest now, decrypt later_), and a short-circuiting compare would let anyone
    // holding a keypair of their own probe it byte by byte against this account.
    //
    // ⚠ Accepted for an account with an ML-DSA key too, while installed apps still sign
    // v1 only. Until that ends, the second signature protects nobody from a forged
    // Ed25519 one (docs/account.md, _the hybrid proof_, "accept v1 and v2, then
    // require v2").
    if (!timingSafeEqualHex(credential.ed25519PublicKey, user.ed25519PublicKey)) throw invalid();
    return;
  }

  const { payload, signatures, mlDsa87PublicKey: presented } = credential;
  if (!(await verifyEd25519(user.ed25519PublicKey, payload, signatures.ed25519))) throw invalid();

  let stored = user.mlDsa87PublicKey;
  if (!stored) {
    if (!presented) {
      throw new HttpError(
        409,
        AUTH_PROOF_ERROR.mlDsaKeyRequired,
        'This account has no ML-DSA key yet; sign again with it included',
      );
    }
    const key = hexToBytes(presented);
    // Proven before it is stored: a key nobody holds would lock the account to it.
    if (!verifyMlDsa87(key, payload, signatures.mlDsa87)) throw invalid();
    const users = usersRepo(shard);
    if (await users.registerMlDsa87Key(user.id, key)) return;
    // Another proof registered one in between. From here it is an ordinary check.
    stored = (await users.findById(user.id))?.mlDsa87PublicKey ?? null;
    if (!stored) throw invalid();
  }

  if (
    (presented && !timingSafeEqualHex(presented, bytesToHex(stored))) ||
    !verifyMlDsa87(stored, payload, signatures.mlDsa87)
  ) {
    // The alarm. The Ed25519 half is good and the ML-DSA half is not, and both keys come
    // from one DEK, so working apps can't produce it. Either someone else's key was
    // registered here, or this proof's Ed25519 half is forged, or one of OUR clients
    // derived another key from the same seed — rule that out before calling it an attack
    // (docs/account.md, _the hybrid proof_).
    console.error('checkCredential: ML-DSA mismatch under a valid Ed25519 proof', user.id);
    throw invalid();
  }
}

// Shared guard for the tier-1 door rotations (change password, put recovery
// door). Binds the fresh signed proof to the authed session's account and runs
// the load-bearing stored-credential check — the SAME defense as delete-account:
// a bearer token alone must never mutate an account's doors. A door rotation on a
// tombstoned/absent account is simply invalid (no tombstone exception like
// deleteAccount's resumed-teardown case — there is nothing to resume). Returns the
// account shard and the row that was checked, for the write that follows. Key rotation
// (services/data-move.ts) passes through here too: it replaces every door at once.
export async function authorizeDoorRotation(
  env: Bindings,
  session: { userId: string; accountDbId: string },
  proof: { username: string; credential: ProofCredential },
): Promise<{ shard: D1Database; user: UserEntity }> {
  const invalid = () => new HttpError(401, 'invalid_credentials', 'Incorrect username or password');

  const entry = await usernamesRepo(env.DIRECTORY_DB).findByUsername(proof.username);
  if (!entry || entry.deletedAt !== null || entry.userId !== session.userId) throw invalid();

  const shard = accountsDb(env, session.accountDbId);
  const user = await usersRepo(shard).findById(session.userId);
  if (!user) throw invalid();
  // The proof must hold against the keys stored now, whatever the write then replaces.
  await checkCredential(shard, user, proof.credential);

  return { shard, user };
}

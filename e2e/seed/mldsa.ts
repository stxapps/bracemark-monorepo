import { requireLocalEnvironment } from '../runner/environment';
import { d1, quote } from './d1';

// An account from before the hybrid proof, made out of a fresh one
// (docs/account.md, _the hybrid proof_). Such an account has its Ed25519 key and
// no ML-DSA-87 key, and its first v2 proof is answered `mldsa_key_required` (409):
// the client signs again with the key inside the payload, and the api stores it.
// Every account made before v2 shipped takes that path once, and no other e2e
// case does, since each provisions a fresh account and a fresh account is
// created with both keys.
//
// Server-side on purpose, like the session purge (sessions.ts). A pre-v2 account
// can't be created any more: every client signs create-account with both keys.
// Clearing the column gives exactly the row such an account has. The migration
// added both columns as NULL (accounts/0002_mldsa_key.sql), and its door and
// Ed25519 key are untouched.
//
// Local only. On staging, the seed accounts made before v2 are the real ones,
// and the first sign-in on a new build registers their key for good.

interface Placement {
  userId: string;
  binding: string;
}

async function placement(username: string): Promise<Placement> {
  // Before any statement: this module must never reach a deployed database.
  requireLocalEnvironment('the ML-DSA key fixture');
  const rows = await d1(
    'DIRECTORY_DB',
    `SELECT user_id, account_db_id FROM usernames
      WHERE username = ${quote(username)} AND deleted_at IS NULL`,
  );
  const row = rows[0];
  if (!row) throw new Error(`no live account named ${username}; was it created?`);
  // The shard's binding, as db/db-routes.ts resolves it (`'1'` ⇒ ACCOUNTS_DB_1).
  return { userId: String(row.user_id), binding: `ACCOUNTS_DB_${String(row.account_db_id)}` };
}

/** The account's stored ML-DSA-87 public key, as lowercase hex, or null when it has none. */
export async function readMlDsaKey(username: string): Promise<string | null> {
  const { userId, binding } = await placement(username);
  const rows = await d1(
    binding,
    `SELECT lower(hex(mldsa_public_key)) AS key FROM users WHERE id = ${quote(userId)}`,
  );
  if (rows.length === 0) throw new Error(`no users row for ${username} in ${binding}`);
  const key = rows[0].key;
  // hex(NULL) is '' in SQLite, not NULL.
  return typeof key === 'string' && key.length > 0 ? key : null;
}

/**
 * Make the account a pre-v2 one: clear its ML-DSA-87 key. Returns the key it
 * held, which its clients derive from the account's DEK, so the caller can check
 * that the registration put back that key and no other.
 */
export async function forgetMlDsaKey(username: string): Promise<string> {
  const held = await readMlDsaKey(username);
  // A fresh account is created with both keys. If this one has none, clearing
  // nothing would leave a case that proves nothing passing anyway.
  if (!held) throw new Error(`${username} holds no ML-DSA key to forget`);
  const { userId, binding } = await placement(username);
  await d1(
    binding,
    `UPDATE users SET mldsa_public_key = NULL, mldsa_registered_at = NULL
      WHERE id = ${quote(userId)}`,
  );
  const left = await readMlDsaKey(username);
  if (left !== null) throw new Error(`${username} still holds an ML-DSA key after the clear`);
  return held;
}

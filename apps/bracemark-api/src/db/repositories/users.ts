// User repository — the account identity + credential, in an ACCOUNTS_DB_N shard
// (always the same shard as this account's account_keys). The username is NOT
// here — it lives in the `usernames` directory (DIRECTORY_DB); this row is keyed
// by the random user_id. The user's actual data lives in the durable object keyed
// by that same user_id.

// Public domain entity (camelCase).
export type UserEntity = {
  id: string;
  // Ed25519 credential (hex). Stable across password changes under the DEK model.
  ed25519PublicKey: string;
  // The ML-DSA-87 half of the same credential, or null until the account registers
  // it (docs/account.md, _the hybrid proof_).
  mlDsa87PublicKey: Uint8Array | null;
  createdAt: number;
  // How many times the account rotated its DEK (lib/data-id.ts).
  dataEpoch: number;
};

// Raw row as it sits in D1 (snake_case columns). Internal to this repo.
type UserRow = {
  id: string;
  public_key: string;
  mldsa_public_key: ArrayBuffer | null;
  created_at: number;
  data_epoch: number;
};

function toEntity(r: UserRow): UserEntity {
  return {
    id: r.id,
    ed25519PublicKey: r.public_key,
    mlDsa87PublicKey: r.mldsa_public_key && new Uint8Array(r.mldsa_public_key),
    createdAt: r.created_at,
    dataEpoch: r.data_epoch,
  };
}

export function usersRepo(db: D1Database) {
  return {
    async findById(id: string): Promise<UserEntity | null> {
      const r = await db
        .prepare(
          `SELECT id, public_key, mldsa_public_key, created_at, data_epoch
             FROM users WHERE id = ?`,
        )
        .bind(id)
        .first<UserRow>();
      return r ? toEntity(r) : null;
    },

    // Returns the prepared INSERT so create-account can batch it atomically with
    // the users/account_keys writes.
    insertStmt(u: {
      id: string;
      ed25519PublicKey: string;
      mlDsa87PublicKey?: Uint8Array;
    }): D1PreparedStatement {
      const now = Date.now();
      return db
        .prepare(
          `INSERT INTO users
             (id, public_key, created_at, updated_at, mldsa_registered_at, mldsa_public_key)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          u.id,
          u.ed25519PublicKey,
          now,
          now,
          u.mlDsa87PublicKey ? now : null,
          u.mlDsa87PublicKey ?? null,
        );
    },

    // Store the account's ML-DSA key, only where there is none. False means one is
    // already there (a concurrent registration): the predicate is what makes "a stored
    // key is never replaced" true under a race, so the caller must look at that one.
    async registerMlDsa87Key(id: string, key: Uint8Array): Promise<boolean> {
      const now = Date.now();
      const { meta } = await db
        .prepare(
          `UPDATE users SET mldsa_public_key = ?, mldsa_registered_at = ?, updated_at = ?
            WHERE id = ? AND mldsa_public_key IS NULL`,
        )
        .bind(key, now, now, id)
        .run();
      return meta.changes === 1;
    },

    // Switch the account to new keys and to its next data epoch, in the batch whose first
    // statement checks that this is still the account that was read (data-moves.ts,
    // insertGuardStmt).
    rotateStmt(u: {
      id: string;
      ed25519PublicKey: string;
      mlDsa87PublicKey: Uint8Array;
      dataEpoch: number;
      now: number;
    }): D1PreparedStatement {
      return db
        .prepare(
          `UPDATE users SET public_key = ?, mldsa_public_key = ?, mldsa_registered_at = ?,
                            data_epoch = ?, updated_at = ?
            WHERE id = ?`,
        )
        .bind(u.ed25519PublicKey, u.mlDsa87PublicKey, u.now, u.dataEpoch, u.now, u.id);
    },

    // The epoch alone, for the check sign-in makes after it has written its session.
    async dataEpochOf(id: string): Promise<number | null> {
      const r = await db
        .prepare(`SELECT data_epoch FROM users WHERE id = ?`)
        .bind(id)
        .first<{ data_epoch: number }>();
      return r ? r.data_epoch : null;
    },

    // Returns the prepared DELETE so account deletion can batch it atomically
    // with the account_keys delete (the credential and its doors leave together,
    // the same all-or-nothing pairing create-account writes them with).
    deleteStmt(id: string): D1PreparedStatement {
      return db.prepare(`DELETE FROM users WHERE id = ?`).bind(id);
    },
  };
}

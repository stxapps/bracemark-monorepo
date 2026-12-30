-- ACCOUNTS database (a SHARD) — full-create snapshot ("fresh DB" shape).
--
-- This schema is applied to EACH account shard (ACCOUNTS_DB_1, ACCOUNTS_DB_2,
-- …). For changes to a LIVE db, add a numbered migration under
-- db/migrations/accounts/ — keep this snapshot and the migration set in lockstep
-- (0001_init.sql + 0002_mldsa_key.sql + 0003_data_epoch.sql together produce this
-- file). See
-- db/migrations/README.md.
--
-- Holds a shard of account rows: `users` (identity + credential),
-- `account_keys` (the wrapped-DEK doors) and `data_moves` (its key rotations). The username is NOT here — it lives in
-- the global `usernames` directory (DIRECTORY_DB), which owns uniqueness and
-- routing. These tables stay TOGETHER in the same shard forever so the
-- credential, its Tier-0 key material and a rotation of both commit in one
-- transaction. Only small,
-- bounded-per-user rows live here (no bulk data — bookmarks are in the USER_DATA
-- durable objects), so a shard holds millions of accounts before the next one is
-- needed. Which shard a user is in is recorded by `account_db_id` in the
-- directory (and denormalized onto the session); resolve it via db/db-routes.ts.

-- Account identity + credential. Keyed by the random server-minted user_id (the
-- DO address). public_key is the Ed25519 credential the server verifies sign-in
-- signatures against (hex) — NOT an identifier. Under the DEK model it is derived
-- from the random DEK, so it is STABLE across password changes (those only
-- re-wrap the DEK; see account_keys) and changes only on a rare DEK rotation.
-- mldsa_public_key is the same credential's post-quantum half, derived from the same
-- DEK; a proof never replaces one that is stored (docs/account.md, _the hybrid proof_).
CREATE TABLE IF NOT EXISTS users (
  id         TEXT PRIMARY KEY,
  public_key TEXT NOT NULL UNIQUE,       -- Ed25519, hex; `ed25519PublicKey` in code
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  mldsa_registered_at INTEGER,           -- when mldsa_public_key was stored (0002)
  mldsa_public_key    BLOB,              -- ML-DSA-87, 2592 bytes; NULL until registered (0002)
  data_epoch INTEGER NOT NULL DEFAULT 0  -- which DEK; one or more higher after each rotation; names where the data lives (0003, lib/data-id.ts)
);

-- The "doors": one wrapped-DEK blob per access method. Each door derives a KEK
-- and AEAD-wraps its own copy of the 32-byte DEK; any one unwraps it.
-- wrapped_dek = AES-256-GCM(KEK, DEK, aad = door_type) — the KEK already binds
-- the user (the password salt folds in the username), so the AAD only binds the
-- door. Same shard as `users`, so create-account writes both in one atomic batch.
CREATE TABLE IF NOT EXISTS account_keys (
  user_id     TEXT NOT NULL REFERENCES users(id),
  door_type   TEXT NOT NULL,            -- 'password' | 'recovery' | 'passkey'
  wrapped_dek BLOB NOT NULL,
  iv          BLOB NOT NULL,            -- GCM nonce for this wrap
  version     INTEGER NOT NULL,         -- bumped on each re-wrap (audit/debug)
  created_at  INTEGER NOT NULL,         -- door first created (stable across re-wraps)
  updated_at  INTEGER NOT NULL,         -- last re-wrap; = created_at at insert (a re-wrap UPDATEs in place, bumping version)
  PRIMARY KEY (user_id, door_type)
);

-- One row per DEK rotation (0003): the keys were switched, and the library is
-- being copied from one epoch's storage to the next. At most one unfinished per
-- account. A cleaned row is kept DATA_MOVE_KEPT_DAYS for the rotation limit and
-- the daily totals, then deleted by the cron (services/data-move.ts).
CREATE TABLE IF NOT EXISTS data_moves (
  move_id              TEXT PRIMARY KEY, -- minted by the client
  user_id              TEXT NOT NULL REFERENCES users(id),
  from_epoch           INTEGER NOT NULL, -- the guard of the switching batch: NULL fails it
  to_epoch             INTEGER NOT NULL, -- the next one never used: from_epoch + 1, but after a restore
  previous_data_key    BLOB,             -- the old data key, sealed under the new DEK; NULL once cleaned
  previous_data_key_iv BLOB,
  paths                INTEGER,          -- files moved, known at open
  unreadable           INTEGER,          -- files given up on, known at open
  created_at           INTEGER NOT NULL, -- the keys were switched
  opened_at            INTEGER,          -- the new epoch became readable
  cleaned_at           INTEGER           -- the old epoch's copy was deleted
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_data_moves_unfinished
  ON data_moves(user_id) WHERE cleaned_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_data_moves_user_created ON data_moves(user_id, created_at);

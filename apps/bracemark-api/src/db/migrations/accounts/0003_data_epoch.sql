-- Migration 0003 (accounts) — the account's data epoch, and its key rotations.
-- Mirrors db/schemas/accounts.sql.
--
-- `users.data_epoch` counts the account's DEK rotations: 0 until the first one.
-- It names where the account's blobs and op log live (lib/data-id.ts), so one
-- epoch only ever holds blobs under one key.
--
-- `data_moves` is one row per rotation: the record that the keys were switched
-- and the library has to be copied from `from_epoch` to `to_epoch`. The partial
-- unique index allows one unfinished rotation per account. `from_epoch` is NOT
-- NULL because it is the guard of the batch that switches the keys: the INSERT
-- reads it from `users` under the caller's conditions, and a NULL there fails
-- the whole batch (db/repositories/data-moves.ts).
--
-- `previous_data_key` is the old data key, sealed under a key only the new DEK
-- derives. The server can't open it. It is cleared once the old copy is deleted.
--
-- Append-only, and existing rows read as epoch 0, which is where their data is.
-- Apply it before deploying the Worker that reads the column.

ALTER TABLE users ADD COLUMN data_epoch INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS data_moves (
  move_id              TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id),
  from_epoch           INTEGER NOT NULL,
  to_epoch             INTEGER NOT NULL,
  previous_data_key    BLOB,
  previous_data_key_iv BLOB,
  paths                INTEGER,
  unreadable           INTEGER,
  created_at           INTEGER NOT NULL,
  opened_at            INTEGER,
  cleaned_at           INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_data_moves_unfinished
  ON data_moves(user_id) WHERE cleaned_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_data_moves_user_created ON data_moves(user_id, created_at);

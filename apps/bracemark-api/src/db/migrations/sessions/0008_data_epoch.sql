-- Migration 0008 (sessions) — the data epoch a session was minted for. Mirrors
-- db/schemas/sessions.sql.
--
-- Copied from the `users` row that checked the sign-in, like account_db_id, so
-- the guard learns where the account's data lives from the row it reads anyway
-- (lib/data-id.ts). A rotation expires every session with an older epoch.
--
-- Append-only, and existing sessions read as epoch 0, which is where every
-- account is. Apply it before deploying the Worker that reads the column.

ALTER TABLE sessions ADD COLUMN data_epoch INTEGER NOT NULL DEFAULT 0;

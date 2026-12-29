-- Migration 0003 (directory) — an index on usernames.deleted_at. Mirrors
-- db/schemas/directory.sql.
--
-- The daily cron lists the accounts deleted in the last few days, to clear any file that
-- landed after its account's deletion (services/account.ts, sweepDeletedAccounts). Without
-- this index that list scans the whole directory every day. It is partial, so signup
-- writes nothing to it and it holds deleted accounts only.
--
-- Append-only: the directory database is already deployed (docs/local-first-sync.md,
-- _schema changes_). Old code ignores the index, and the new query runs without it, so
-- this is safe to apply before or after the deploy.

CREATE INDEX IF NOT EXISTS idx_usernames_deleted_at ON usernames(deleted_at)
  WHERE deleted_at IS NOT NULL;

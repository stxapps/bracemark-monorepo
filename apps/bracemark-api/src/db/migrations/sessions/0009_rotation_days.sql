-- Migration 0009 (sessions) — daily totals of key rotations. Mirrors
-- db/schemas/sessions.sql.
--
-- One row per cron run, zeros included, so a missing day means the cron didn't
-- run and nothing was cleaned. Counted from `data_moves` in every accounts shard
-- (services/rotation-report.ts). Totals only: no user id, and no row per account.
-- Rows are kept ROTATION_DAYS_KEPT days, deleted by the same cron.
--
-- Append-only. Apply it before deploying the code that writes the table.

CREATE TABLE IF NOT EXISTS rotation_days (
  day        INTEGER PRIMARY KEY,
  started    INTEGER NOT NULL,
  opened     INTEGER NOT NULL,
  busiest    INTEGER NOT NULL,
  stuck      INTEGER NOT NULL,
  uncleaned  INTEGER NOT NULL,
  unreadable INTEGER NOT NULL
);

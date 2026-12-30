-- Migration 0010 (sessions) — rotation_days counts the accounts at the rotation limit,
-- where it held the most rotations any one account had made. Mirrors
-- db/schemas/sessions.sql.
--
-- The old figure was one account's, and /privacy says we keep "no figure about one
-- account". The new one answers the same question, whether anybody has used up the limit
-- (services/rotation-report.ts).
--
-- A rename, where a migration is otherwise additive: no released Worker has ever written
-- this table.

ALTER TABLE rotation_days RENAME COLUMN busiest TO at_limit;

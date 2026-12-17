-- Migration 0002 (accounts) — the account's post-quantum sign-in key. Mirrors
-- db/schemas/accounts.sql.
--
-- The ML-DSA-87 half of the hybrid sign-in proof (docs/account.md, _the hybrid
-- proof_), beside the Ed25519 `public_key`, which keeps its meaning: installed apps
-- still sign in with it alone. NULL until the account registers the key, at its next
-- v2 proof. Accounts created with a v2 proof have it from the start.
--
-- The date comes first so that counting registered accounts never reads past it into
-- the 2,592-byte key, which spills to an overflow page.
--
-- Append-only, and no existing row changes. Apply it before deploying the Worker that
-- reads the columns.

ALTER TABLE users ADD COLUMN mldsa_registered_at INTEGER;
ALTER TABLE users ADD COLUMN mldsa_public_key BLOB;

## server storage — the D1 databases, their schema, and the sharding seam

Where the server keeps what it keeps, and why there. The **why it matters** —
that the wrapped DEKs and the `users` row are Tier-0, irreplaceable state, lost
for good if lost — is [account.md](./account.md#storage-durability--the-most-critical-state-in-the-system);
this file is the design that follows from it. Backing it up is
[server-backups.md](./server-backups.md); what R2 and the per-user Durable Object
hold for sync is [local-first-sync.md](./local-first-sync.md). The schema here is
mirrored in `apps/bracemark-api/src/db/schemas/{directory,accounts,sessions}.sql`,
and those files win if the two disagree.

> ⚠ **Two rules here fail silently.** Never put unbounded per-user data in D1
> (_future: sharding D1_, below): it breaks the property that lets a user move
> shards online. And never search shards in sequence for a username: it breaks
> uniqueness. Neither has a test.

> **Tradeoff taken (greenfield):** splitting the directory into its own D1 means
> the Tier-0 set spans **multiple** D1 databases with **separate** PITR timelines,
> and create-account is **claim-then-write**, not one transaction (the three steps
> under _create-account is cross-DB_, below). We
> accept this now to never hit the 10 GB cap and to make adding a shard a
> no-code-change, no-migration event. `users`↔`account_keys` atomicity and
> username uniqueness are both preserved; only the claim↔account link is
> non-transactional (orphan = a reclaimable directory row).

### the split: D1 for the account + keys, R2 for bulk ciphertext

| store                 | holds                                                                       | why                                               |
| --------------------- | --------------------------------------------------------------------------- | ------------------------------------------------- |
| **D1** (SQLite)       | `usernames` (directory) · `users` + `account_keys` (per shard) · `sessions` | relational, `UNIQUE` username, per-db Time Travel |
| **R2** (object store) | the bulk encrypted bookmark blobs                                           | large, cheap, no egress; not key material         |

A wrapped DEK is ~80 bytes (32-byte DEK + IV + GCM tag), so it lives **inline in
D1**, in the same row as its index — not in R2. R2 has no native object
versioning and would force a second store with no shared transaction; D1 keeps
the keys atomic with the credential and gives them free 30-day PITR. Reserve R2
for what it's actually best at — the large bookmark ciphertext — which the
client also holds locally, so an R2 loss degrades to a re-sync, not a death.

Concrete D1 schema, across **three databases** (split now, while greenfield —
see [the sharding seam](#future-sharding-d1--the-seam-is-pre-cut)). The username
is held in its own **`DIRECTORY_DB`** (the global uniqueness namespace, never
sharded), the account rows in account **shards** (`ACCOUNTS_DB_1`, …), and
sessions in **`SESSIONS_DB`** (high-churn, not Tier-0). Mirrored in
`apps/bracemark-api/src/db/schemas/{directory,accounts,sessions}.sql`.

```sql
-- DIRECTORY_DB --------------------------------------------------------------

-- the global uniqueness namespace + username→shard map. PK = the UNIQUE check;
-- the claim is a single `INSERT ... ON CONFLICT DO NOTHING` (race-free).
-- account_db_id is the EXPLICIT shard holding this user's rows (e.g. '1'),
-- assigned at create-account (assignAccountDbId) and resolved by db-routes. NOT
-- NULL — every row self-describes its shard, so adding a shard never rewrites
-- existing rows (they keep their stored id).
CREATE TABLE usernames (
  username      TEXT PRIMARY KEY,        -- canonical (trim→NFKC→lowercase)
  user_id       TEXT NOT NULL,
  account_db_id TEXT NOT NULL,           -- e.g. '1' ⇒ ACCOUNTS_DB_1
  created_at    INTEGER NOT NULL,        -- when the name was claimed
  deleted_at    INTEGER                  -- non-NULL = tombstone (account deleted, name stays occupied)
);
CREATE INDEX idx_usernames_user_id ON usernames(user_id);
CREATE INDEX idx_usernames_created_at ON usernames(created_at); -- the daily signup report
CREATE INDEX idx_usernames_deleted_at ON usernames(deleted_at)  -- the daily sweep of deleted accounts
  WHERE deleted_at IS NOT NULL;

-- ACCOUNTS_DB_N (one per shard) ---------------------------------------------

CREATE TABLE users (
  id         TEXT PRIMARY KEY,           -- random, server-minted (newId())
  public_key TEXT NOT NULL UNIQUE,       -- ed25519 hex — the credential
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  mldsa_registered_at INTEGER,           -- when the key below was stored
  mldsa_public_key    BLOB,              -- ML-DSA-87, 2592 bytes; NULL until registered
  data_epoch INTEGER NOT NULL DEFAULT 0  -- which DEK, higher after each rotation; names the R2 prefix and DO
);

-- one row per door; the wrapped DEK lives inline. Stays in the SAME shard as
-- `users` so credential + key commit together in one batch.
CREATE TABLE account_keys (
  user_id     TEXT NOT NULL REFERENCES users(id),
  door_type   TEXT NOT NULL,             -- 'password' | 'recovery' | 'passkey'
  wrapped_dek BLOB NOT NULL,             -- AES-256-GCM(KEK, DEK), aad = doorType
  iv          BLOB NOT NULL,             -- GCM nonce for this wrap
  version     INTEGER NOT NULL,          -- bumped on each re-wrap (audit/debug)
  created_at  INTEGER NOT NULL,          -- door first created (stable across re-wraps)
  updated_at  INTEGER NOT NULL,          -- last re-wrap; = created_at at insert
  PRIMARY KEY (user_id, door_type)
);

-- one row per DEK rotation (docs/cryptography.md, _rotating the DEK_). The partial
-- unique index allows one unfinished rotation per account. Once its old epoch is
-- deleted a row is kept until 40 days after it was made; the limit counts them.
CREATE TABLE data_moves (
  move_id              TEXT PRIMARY KEY,
  user_id              TEXT NOT NULL REFERENCES users(id),
  from_epoch           INTEGER NOT NULL,
  to_epoch             INTEGER NOT NULL,
  previous_data_key    BLOB,             -- the old data key, sealed under the new DEK
  previous_data_key_iv BLOB,             -- both NULL once the old epoch is deleted
  paths                INTEGER,
  unreadable           INTEGER,
  created_at           INTEGER NOT NULL,
  opened_at            INTEGER,
  cleaned_at           INTEGER
);
CREATE UNIQUE INDEX idx_data_moves_unfinished ON data_moves(user_id) WHERE cleaned_at IS NULL;
CREATE INDEX idx_data_moves_user_created ON data_moves(user_id, created_at);

-- SESSIONS_DB ---------------------------------------------------------------

-- bearer-token sessions. account_db_id denormalized so the auth guard routes
-- "token → user → accounts shard" in one read. No FK (different db); not Tier-0.
CREATE TABLE sessions (
  id            TEXT PRIMARY KEY,
  token_hash    TEXT NOT NULL UNIQUE,
  user_id       TEXT NOT NULL,
  account_db_id TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  last_seen_at  INTEGER NOT NULL,
  revoked_at    INTEGER,                 -- NULL, or when it was explicitly revoked
  data_epoch    INTEGER NOT NULL DEFAULT 0 -- the epoch its data key belongs to
);
CREATE INDEX idx_sessions_user_id ON sessions(user_id);
-- cleanup's two clocks, each a range over one index (sessionsRepo.purge)
CREATE INDEX idx_sessions_purge ON sessions(revoked_at, expires_at);

-- the daily per-network signup cap's counter (services/signup-cap.ts). The
-- network is an HMAC, never an address; the daily cron deletes past days.
CREATE TABLE signup_counts (
  network_hash TEXT NOT NULL,
  day          INTEGER NOT NULL,          -- days since the epoch, UTC
  count        INTEGER NOT NULL,
  cap          INTEGER,                   -- the cap it was counted against
  PRIMARY KEY (network_hash, day)
);
CREATE INDEX idx_signup_counts_day ON signup_counts(day);
```

**Create-account is cross-DB (claim-then-write).** Because the directory and the
account rows live in different databases, there is no single transaction:

1. **Claim** the username in `DIRECTORY_DB` (`INSERT … ON CONFLICT DO NOTHING`) —
   the authoritative, race-free uniqueness gate; a lost race is a clean 409.
2. **Write** `users` + every `account_keys` door in the shard, in one atomic
   `db.batch` (all-or-nothing within the shard).
3. **Compensate**: if step 2 fails, **release** the claim so the name isn't
   orphaned (best-effort; a sweeper backstops it).

Uniqueness is always enforced and `users`↔`account_keys` stay atomic; only the
claim↔account link is non-transactional, and its worst case is a reclaimable
orphan username — never data loss or a uniqueness violation. Claim-then-write
(not write-then-claim) so a routine taken-username fails fast at step 1 before any
shard write, and the only possible orphan is a tiny directory row, not an
unreachable account carrying wrapped DEKs.

### the rules

1. **Account write is one transaction; the username claim is a compensated
   step.** Create-account writes the `users` row and its `account_keys` rows in a
   **single shard transaction** (`db.batch`) — no ordering to get wrong within the
   account. The `usernames` claim is in a different db, so it's the one
   cross-store step: claim first, then write, then release on failure (the orphan
   is a reclaimable directory row — never a half-written account). The bulk
   ciphertext goes to R2 separately, but it is _not_ key material: a missing bulk
   blob is recoverable from the client's local copy, so it isn't Tier-0.
2. **Re-wrap is one atomic UPDATE.** A password change re-derives the
   password-KEK and `UPDATE`s that door's `wrapped_dek` / `iv` / `version` in
   place, atomically. Time Travel is the safety net if a bad write slips through
   — no manual versioned-blob dance needed (that complexity only existed to
   paper over R2's lack of versioning).
3. **A DEK rotation is one shard batch**: the `data_moves` row, both doors, the public
   keys and `data_epoch` change together or not at all. The guard is the INSERT itself:
   it reads the epoch from `users` under the caller's conditions, and a NULL there fails
   the whole batch.
4. **Revoke = delete the door's row**, deliberately (its session is revoked by a
   marker, not deleted: [sessions.md](./sessions.md)). The DEK is unchanged, so
   the other doors keep working — no re-encryption.

### a write D1 dropped

D1 retries a read-only query that fails for a transient reason on its own, and
hands a **write** back: `D1_ERROR: Network connection lost.`, or a message saying
its object was reset. Such a failure does not say whether the write landed, so
whether to retry is the caller's call, made per write
(`apps/bracemark-api/src/lib/d1-retry.ts`, `retryTransientD1`: three tries, a
short jittered wait, only those messages).

The one write that retries today is the session INSERT (`issueSession`), and it
can because each attempt mints its own id and token: an attempt that landed
unseen leaves a row whose token nobody holds, which idles out and is purged.
Specimen, staging, 2026-12-07: create-account's session INSERT failed with the
dropped connection 13 s in, **after** the account rows were written. The client
got a 500 and "Could not create account. Please try again.", and the username
was already its own — a retry with it answers `username_taken`. An e2e case read
it as an account that never came (`IAP-WEB-001`, red as a pass on retry).

⚠ **Before wrapping another write**, the test is the one above: the function must
build the write afresh each time, and an earlier attempt that landed must be
harmless. An `INSERT` with a caller-supplied key, a counter increment
(`signup_counts`) and the username claim are not — a landed claim re-run
answers `username_taken` to its own owner. If every try fails, create-account
still leaves the account written and the session missing. The client settles
that, and the lost answer that looks the same from its side, by asking the
password door ([api-contracts.md](./api-contracts.md), _a timeout does not mean
nothing happened_).

### backups & replication

The export schedule, the off-Cloudflare copy, R2 replication and hygiene, and
the restore drill for the Tier-0 set live in
[server-backups.md](./server-backups.md).

### why not the per-user Durable Object?

We already run a Durable Object per user (`idFromName(userId)`), so it's natural
to ask why the keys don't live there. **Backup is no longer the reason not to** —
SQLite-backed DOs now have **30-day point-in-time recovery, on by default**
(only the legacy KV-backed DOs lack it). The reasons are structural:

1. **You can't reach the DO without D1 first.** The DO is addressed by `userId`,
   but sign-in presents a **username**. The username→userId resolution and the
   global `UNIQUE(username)` constraint can only live in a global store (D1) — a
   per-user DO can't enforce global uniqueness. So D1 is unavoidable regardless;
   the only question is whether the keys join it there.
2. **Keys-in-DO recreates the two-store hazard.** `users` in D1 + wrapped DEK in
   the DO is the same split-brain (ordering, orphans, reconciliation) as
   D1↔R2 — just relocated. Inline in D1 collapses it to one transaction.
3. **The password-door blob is read _pre-auth_.** Serving it from D1 is a cheap
   indexed read; serving it from the DO wakes the user's object on every sign-in
   attempt — including attacker username-probes — adding latency and a
   force-instantiation DoS surface.
4. **One restore timeline, not N.** D1 PITR restores the credential and its keys
   together with one command; DO PITR is per-object, so a _consistent_ restore
   across the registry plus every affected DO is far harder.

The DO's real job is **sync bookkeeping** — the user's op log and `file_sizes`
quota map, where strong per-user ordering matters. The bookmark data itself is
encrypted files in R2, the source of truth
([local-first-sync.md](./local-first-sync.md#source-of-truth-r2-is-truth-the-op-log-is-an-accelerator)).
Keep that bookkeeping there; keep the tiny, pre-auth, Tier-0 wrapped DEK beside
its credential in D1.

### future: sharding D1 — the seam is pre-cut

A single 10 GB D1 holds **millions** of accounts (≈4 KB each, most of it
the ML-DSA key — `users` +
`account_keys`), so actually needing a second shard is years away or never. But
because this is greenfield, the **sharded topology is already in place** (cheapest
it'll ever be) so capacity is never a worry and adding a shard migrates nobody:

- the **`usernames` directory** is its own database, `DIRECTORY_DB` — the global
  uniqueness namespace, never sharded (and ~140M usernames fit in one 10 GB db,
  ~20× the per-shard account capacity);
- the account rows live in shards: `ACCOUNTS_DB_1` today, `ACCOUNTS_DB_2`, … later
  (`users` + `account_keys` always together in one shard);
- every directory/session row carries an explicit **`account_db_id`** (NOT NULL,
  e.g. `'1'`), assigned by `assignAccountDbId()` at create-account — so each row
  self-describes its shard and existing rows are never rewritten when one is added;
- **`db/db-routes.ts`** (`accountsDb(env, accountDbId)`) resolves the id → shard
  binding by **reading** the stored id, never hashing the userId — so a user
  never moves once assigned;
- **sessions** live in their own `SESSIONS_DB`;
- **create-account already pays the cross-DB cost** (claim-then-write +
  compensate; see above) — so adding a shard later changes no code path, only
  data: provision `ACCOUNTS_DB_2`, add its binding + a `case '2'` in
  `db-routes.ts`, and return `'2'` from `assignAccountDbId()`. Existing rows keep
  their stored `'1'`, untouched.

What makes this work — and shard-later trivial — is the access shape, not luck:

- **Shard key = `userId`.** It's random (`newId()`) and uniform, and _every_
  access is "by this user" → a single shard. Routing is a pure function of the
  key, never a scan.
- **Bounded rows per user** (1 in `users`, ≤3 in `account_keys`) means no single
  user can overflow a shard, distribution stays even, and migrating to shards
  later is an **online, user-by-user** move (read a user's handful of rows,
  write them to the target shard, update the directory). This holds _only_
  because per-user-unbounded data (bookmarks) lives in R2 / the per-user DO —
  **never put unbounded per-user data in D1**, or this property breaks.

The one genuinely cross-shard concern is the global **`UNIQUE(username)`**
constraint: usernames can't be unique across shards keyed by `userId`. Solve it
with a tiny global **directory** table — `username → (userId, shardId)` — which
sign-in hits first (it arrives with a username, not a userId) to both resolve
the shard and enforce uniqueness. At ~70 B/row that directory holds **~100M+
usernames in one 10 GB db**, so the unshardable part outscales the sharded part
by an order of magnitude. (Algorithmic `hash(userId) % N` routing avoids a
directory but makes changing `N` a rehash/move; the directory costs one hop but
allows moving individual users and uneven shards.)

Two things to **avoid**, as they would make sharding hard:

- **Sequential / fan-out search** ("try db1, then db2…") — O(N) per lookup and it
  breaks uniqueness ("first match wins" lets two shards both claim a username).
  Always route deterministically via the directory or hash.
- **Cross-user JOINs in D1** (global feeds, social graphs, "search all users") —
  these become cross-shard scatter-gather. Everything today is per-user; keep it
  that way.

### client-side resilience (defense in depth, not a substitute)

- A signed-in device keeps the **data key** locally — not the DEK
  ([account.md](./account.md), the rotation callout) — as a non-extractable
  `CryptoKey` in IndexedDB on web and in the Keychain / Keystore on expo, so a
  transient server hiccup never locks a live session. A _fresh_ device still depends entirely on server durability — which
  is why the D1 backup discipline ([server-backups.md](./server-backups.md)) is
  non-negotiable.
- The user can **download their wrapped-DEK blobs** as a file they keep: a last-ditch
  copy that survives even total server loss, and still useless without a door's secret.
  Nothing reads it back yet ([cryptography.md](./cryptography.md), _the key file_).

> Cloudflare references: [D1 limits (10 GB/db, 50k dbs)](https://developers.cloudflare.com/d1/platform/limits/);
> the backup-side references are in [server-backups.md](./server-backups.md).

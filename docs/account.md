## account & key derivation

How a bracemark account works: there is **no account on the server** in the
traditional sense — the user's `(username, password)` pair _is_ the account.
From it the client deterministically derives a **key-encryption-key** that
unwraps a random **data key**, and from that data key it derives every key it
needs. See [architecture.md](./architecture.md) for package layering,
[api-contracts.md](./api-contracts.md) for how the create-account endpoint is
typed, and [local-first-sync.md](./local-first-sync.md) for what the derived
encryption key protects. The crypto implementation lives in
`@stxapps/web-crypto` (web + extension) and `@stxapps/expo-crypto` (the Expo
client — native Argon2id/HKDF/AES-GCM via react-native-quick-crypto, plus the
`BracemarkFileCrypto` native module for file-level encryption); the frozen
parameters and validators live in `@stxapps/shared` (`crypto/params.ts`,
`auth/credentials.ts`).

### the model: a password-unlocked wallet, with extra doors

> ⚠ **"Password-unlocked", never "password-derived" — the name above is a shape,
> not a mechanism.** The password _opens_ the wallet; it does not _make_ the key.
> The root is a **random DEK** ([the DEK / KEK door model](#the-dek--kek-door-model)
> below); the password derives only a **KEK**, which unwraps a copy of it. So any
> sentence saying the encryption key is _derived from_ your password is false —
> and false in a way that contradicts itself one clause later, because a key
> genuinely derived from the password could not also have a recovery-code door.
> This heading read "password-derived wallet" for a long stretch, and that wording
> was copied out of here onto **eight** user-facing surfaces, /terms, /privacy and
> the store listings among them. In user-facing copy the verb is **unlocks**.
> "Password-derived" remains correct for the KEK itself, and as a name for the
> account _model_ — say which one you mean.

bracemark is an **end-to-end encrypted** bookmark manager: the server never sees
the password, the data key or any private key, and never sees your library in
plaintext. Not "the server stores only ciphertext" — `bracemark-api` also holds
your username, your public key, your sessions and your subscription row in the
clear ([local-first-sync.md](./local-first-sync.md), _the shape of the problem_,
for why that shorthand is barred in every surface that repeats it). What is
ciphertext-only is the library, plus the key material this file is about. That
makes the account model structurally identical to a **crypto wallet**:

- the secret **is** the account — no email, no server-side password reset;
- each **door** derives its key **deterministically**, the same way every time,
  on every device — though the DEK it unwraps is random, and is fetched (wrapped)
  rather than recomputed;
- the default door is the password, and **if it is the only door, there is no
  recovery** — lose it and the data is gone, exactly like a wallet seed phrase.

The one place it differs from a wallet is the part that matters most — **where
the entropy comes from** — and that difference drives every rule below.

|                     | 24-word seed (BIP-39)         | bracemark `(username, password)`                            |
| ------------------- | ----------------------------- | ----------------------------------------------------------- |
| entropy source      | **forced random** (~256 bits) | **user-chosen** — whatever they pick                        |
| offline brute force | infeasible, period            | feasible **if the password is weak**                        |
| per-guess cost      | —                             | Argon2id (64 MiB, ~1–3s) — raises cost, **adds no entropy** |
| recovery            | none                          | optional — see [the doors](#the-doors)                      |

A wallet _forces_ high entropy; bracemark _trusts the user_ to choose it. Argon2id
(memory-hard) makes each guess expensive — this is what defeated the old
SHA-256 "brain wallets" that got drained — and the per-user salt stops shared
rainbow tables. But neither manufactures entropy: **the security of the password
door is bounded by the entropy of the password.** A generated 7-word passphrase
approaches wallet-grade; `Summer2026!` does not.

> The product goal is _wallet-grade safety with better UX_. Two things buy that:
> (1) steering users toward enough password entropy (see [generated
> password](#generated-password-recommended-default)), and (2) the **DEK door
> model** below, which lets us add a recovery code / passkey as _additional_
> doors without giving the server the ability to decrypt anything. UX
> convenience must not quietly become a weak-key generator.

### the DEK / KEK door model

The root of an account is **not** the password. It is a random **DEK** (data
encryption key) — 32 bytes from a CSPRNG, generated once at create-account and
never derived from anything. The keypair and encryption key are derived from the
**DEK**; each access method ("door") derives a **KEK** (key-encryption-key) that
**wraps** (AEAD-encrypts) its own copy of the DEK:

```
                         random DEK  (32 bytes, the real root)
                          │
        ┌─────────────────┼──────────────────┐
        │                 │                  │
   password-KEK      recovery-KEK        passkey-KEK      ← each door derives a KEK
        │                 │                  │
   wrap(DEK)         wrap(DEK)           wrap(DEK)        ← N wrapped blobs,
        │                 │                  │              stored server-side (ciphertext)
        └────── any one unwraps ──▶ DEK ─────┘
                                     │
                                     ├─ HKDF(info="bracemark-auth-seed") ──▶ Ed25519 keypair
                                     │                                     ├─ publicKey  (credential, sent)
                                     │                                     └─ sign()     (private key, never leaves the module)
                                     └─ HKDF(info="bracemark-encryption-key") ──▶ AES-256-GCM key (non-extractable, never sent)
```

Any single door unwraps the same DEK; the DEK derives everything else.

**Why a DEK instead of encrypting the data once per door:** the indirection lets
us **encrypt the data once and open it through many cheap, independently
revocable doors.** Data is encrypted under the DEK; each door wraps only the
32-byte DEK. Adding/removing a door, or changing a password, re-wraps 32 bytes
and **never touches the data**. Without it, every door would have to encrypt all
the data and a password change would re-encrypt everything.

The wrapped blobs are ciphertext, so storing them server-side is safe — the
server holds locked boxes it can't open. It hands a door's blob to anyone who
asks for a username (it's needed _before_ auth); that exposure is the same as
today, where an attacker with the `publicKey` or any ciphertext can mount an
offline Argon2id attack on a weak password.

### the doors

| door              | input entropy     | KDF for the KEK                                   | when                   |
| ----------------- | ----------------- | ------------------------------------------------- | ---------------------- |
| **password**      | low (user-chosen) | **Argon2id** (memory-hard) over the per-user salt | always (primary) — ✅  |
| **recovery code** | high (CSPRNG)     | **HKDF** (input already high-entropy)             | ✅ built (skippable)   |
| **passkey**       | high (PRF secret) | **HKDF** over the WebAuthn PRF output             | later, where supported |

- **password door** — `password-KEK = Argon2id(canonicalizePassword(password),
salt)`, where `salt = SHA-256(APP_SALT ‖ canonicalizeUsername(username))` (the
  per-user salt described below). Memory-hard because the input is low-entropy.
  `canonicalizePassword` (`shared` `crypto/params.ts`) is `trim().normalize('NFC')`
  — part of the frozen contract, so every platform folds it identically before the
  KDF. It differs from the username's `NFKC`+`toLowerCase` on purpose: a password
  is a secret, so we use **canonical** NFC (entropy-preserving, unlike lossy NFKC)
  and keep case, per RFC 8265's OpaqueString profile. `trim()` closes the
  unrecoverable "invisible trailing space at signup" lockout (there is no reset);
  NFC makes a password typed as precomposed `é` vs decomposed `e`+U+0301 derive one
  KEK across keyboards/platforms. On the ASCII generated passphrase it is a no-op.
  "Identically" is held by a vector, not assumed: `normalize` is the engine's,
  and Hermes reaches a different Unicode library on iOS than on Android, so
  `passwordCanonical` (`crypto/contract-vectors.ts`) pins `trim` and NFC on
  composition, Hangul, exclusions and astral input, asserted under jest (Node's
  ICU) and on each device by the `/contract-vectors` screen
  ([e2e.md](./e2e.md), the vectors leg).
  (The generated passphrase joins its words with **`-`**, not spaces — a hyphen is
  a single token to keyboards/autocorrect, avoiding the space-re-entry footgun;
  see `generatePassphrase`.)
- **recovery code** — generated with `crypto.getRandomValues` (≥256 bits, shown
  once as grouped **Crockford base32**). Already high-entropy, so a cheap
  `recovery-KEK = HKDF(normalizeRecoveryCode(code), info="bracemark-recovery-kek")`
  suffices. The KDF runs over the **normalized** string (uppercase, hyphens
  dropped, Crockford confusables `O→0`/`I,L→1` repaired), so a code typed with its
  display grouping still unwraps. Generator + normalizer are in `shared`
  (`crypto/recovery-code.ts`) so web and native produce/parse the identical form.
- **passkey** — needs the **WebAuthn PRF extension** (built on `hmac-secret`):
  the authenticator returns a stable per-credential pseudorandom secret, and
  `passkey-KEK = HKDF(prfSecret, …)`. A plain passkey only _signs_ — it can't
  decrypt — so PRF is what turns it into a door. PRF is on Chrome + Safari with
  platform authenticators but not universal; fall back to password/recovery
  where it's missing. A platform passkey synced via iCloud Keychain / Google
  Password Manager is a **per-device door the platform backs up for free** — the
  door users are least likely to lose.

**Wrapping format.** Wrap with an **AEAD** (AES-256-GCM) so a wrong/tampered
blob fails cleanly, and bind each blob to its door with the AAD so a malicious
server can't pass off one door's blob as another's:

```
blob = AES-256-GCM(key = KEK, plaintext = DEK, aad = doorType)
stored per door: { doorType, iv, ciphertext+tag }
```

The AAD is **only the `doorType`, deliberately not the user.** The KEK already
binds the user — the password door folds the username into its salt (so a
cross-user blob unwraps with a different KEK and fails the GCM tag anyway), and
the recovery/passkey KEKs come from a per-user secret. Re-binding the user in the
AAD would be redundant _and_ would couple every door to the username, so a future
username change (which by design re-wraps only the password door) would have to
re-wrap the username-independent doors too. `doorType` is the one piece of
context not already carried by the KEK, so it is the whole AAD. (Defined once as
`dekWrapAad` in `crypto/doors.ts`, part of the frozen contract.)

> **Security floor = the weakest door.** An attacker takes the easiest of the
> doors, so every door must be strong: the recovery code CSPRNG-generated, the
> passkey hardware-backed. The recovery code is the one humans mishandle —
> generate it, never let users type their own.

### rotation & revocation — two tiers

| tier              | trigger                                             | work                                                                                                      | publicKey / data |
| ----------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ---------------- |
| **door rotation** | change password, add/remove recovery, revoke device | re-derive that one KEK; re-wrap or **delete** that blob                                                   | **unchanged**    |
| **DEK rotation**  | DEK believed exposed                                | new DEK; re-derive keypair (**publicKey changes**) + enc key; **re-encrypt all data**; re-wrap every door | changes — rare   |

Revoking a device is just deleting that door's wrapped blob (plus revoking its
session, a retained marker on the `sessions` row, never a delete:
[sessions.md](./sessions.md)) — no re-encryption, as long as the DEK itself wasn't
exposed.

> **STATUS — door rotation ✅ built; DEK rotation not.** Change-password and
> generate/regenerate-recovery are wired as tier-1 rotations: prove an existing
> door (current password **or** recovery code) to recover the DEK, re-wrap it, and
> `upsert` that one `account_keys` row — the publicKey and data are untouched.
> **Sessions:** change-password additionally **expires every other session**
> (keeping the caller's own — the UI stays signed in on this device) via
> `expireOtherSessions` (`sessions.expireByUserIdExcept`): a password change can't
> un-leak already-copied data, and it **does not lock out anyone who kept the
> DEK.** It ends every session that exists, and from then on the old password
> opens nothing. A signed-in device keeps only the data key, never the DEK, so an
> ordinary one resumes only with the new password. But sign-in is a signature
> from the keypair the DEK derives, checked against `users.public_key`, and the
> password door is served pre-auth: anyone who knew the old password could fetch
> it, unwrap the DEK and keep it without signing in at all. After the change they
> can still sign a fresh proof, mint a session with no password, and decrypt
> anything saved afterwards. The remedy that ships is a new account from an
> export, then deleting the old one (the tombstone refuses the old keypair's
> proofs); the FAQ's `change-password` answer says so, and the leaked-password
> note just below is why. EXPIRED, not revoked — those devices answer `session_expired`,
> keep their copy and unsynced edits, and resume with the new password
> ([sessions.md](./sessions.md), _changing the password expires the other
> sessions_). Regenerating a recovery code does **not** touch sessions (it isn't a
> "someone may be in my account" action; it only invalidates the old code).
> **"Sign out other devices"** (POST `/v1/auth/sign-out-others`,
> `useSignOutOthers`) is the revocation: session-only (`requireAuth`, no fresh
> proof — the plural of sign-out), it marks every other session revoked and keeps
> the caller's own, and each of those devices erases its local copy the next time
> it connects. The server's library comes back with a sign-in; a device's unsynced
> edits don't, and a stolen token alone can trigger it. None of the three tools
> covers every case: [sessions.md](./sessions.md), _which tool for which case_.
> Endpoints POST `/v1/auth/change-password` and POST
> `/v1/auth/put-recovery-door` (`routes/auth.ts`, `services/account.ts`), each
> double-guarded like delete-account (bearer token **and** a fresh signed proof, so
> a stolen session alone can't rotate a door); client crypto
> `changePasswordDoor` / `regenerateRecoveryDoor` (`web-crypto/derive.ts`), hooks
> `useChangePassword` / `useRecoveryCode`. **DEK rotation is deferred** (own
> project) — see the leaked-password note next.

> **A leaked password needs DEK rotation, not a password change.** Changing the
> password is only a door rotation: the DEK is **unchanged**, and the wrapped blob
> is served pre-auth, so an attacker who learned the password can still fetch a
> blob and unwrap the same DEK — deleting the old password-door row server-side
> can't un-capture a copy they already pulled, and an attacker who already
> unwrapped the DEK keeps it forever (it derives the credential + encryption key).
> So the real remedy for a suspected compromise is **DEK rotation** (tier-2): mint
> a new DEK, re-derive the keypair (**publicKey changes**), **re-encrypt all
> data**, re-wrap every door, and revoke all sessions. That touches the sync
> engine, so it is its own project — surfaced later as a settings "Reset account
> security" action. Honest limit: rotation locks the attacker out going forward
> but **cannot** re-protect ciphertext they already exfiltrated — which is exactly
> why steering users to a high-entropy passphrase up front matters most.
> Until it is built, the remedy we can offer is a new account: export, create
> one, import, delete the old (the order and its costs are in
> [sessions.md](./sessions.md), _which tool for which case_). It also leaves one
> exposure open: whoever holds the DEK can sign the fresh proof that
> delete-account needs, so they can erase the account outright.

### the derivation pipeline

One synchronous pass, run inside a Web Worker (Argon2id is ~1–3 s of CPU, kept
off the main thread). On **sign-in**:

```
(username, password)
        │  salt = SHA-256(APP_SALT ‖ canonicalUsername)
        ▼
   Argon2id(password, salt)  ──▶  password-KEK
        │
        │  AEAD-unwrap the fetched password-door blob   (wrong password fails on the GCM tag)
        ▼
       DEK (32 bytes)
        │
        ├─ HKDF(info="bracemark-auth-seed") ──▶ Ed25519 keypair → publicKey, sign()
        └─ HKDF(info="bracemark-encryption-key") ──▶ AES-256-GCM key
```

On **create-account** the DEK is generated fresh (not unwrapped), then wrapped
under each chosen door.

- **Per-user salt** — `SHA-256(APP_SALT ‖ canonicalizeUsername(username))`.
  Folding the unique username in means two users who pick the _same_ password
  derive different `password-KEK`s, with nothing stored server-side beyond the
  wrapped blob. `APP_SALT` is the app-wide domain separator against precomputed
  tables shared across apps. The username is a **public, deterministic** salt:
  it de-duplicates passwords but doesn't hide a targeted user, so the real cost
  against a focused attacker is Argon2id's memory-hardness, not the salt.
- **`DEK`** and the derived sub-keys never leave `@stxapps/web-crypto`; only the
  public key / signatures cross the boundary.
- **`publicKey`** is the Ed25519 public key (hex). It is a **credential**, not an
  identifier — see [the two identifiers](#the-two-identifiers).

These parameters are a **frozen cross-platform contract** in `crypto/params.ts`:
web, extension, and the Expo client must all use the exact same
`APP_SALT`, `ARGON2_PARAMS`, HKDF labels, AEAD scheme, and `canonicalizeUsername`
rule, or a door fails to unwrap the DEK and the user is locked out. **They can
never change once real users exist.** (The DEK is random, so it is _not_ part of
the frozen contract — only the machinery that derives KEKs and unwraps it is.)

**Until launch, "never" had an exception, and it has now expired.** The rule
protects _existing users' keys_, and before the first release there were none,
so these constants were in fact rewritten during the rename
(`bracemark.app-salt.v1.…`, `bracemark-auth-seed`, `bracemark-encryption-key`,
`bracemark-recovery-kek`) at the cost of regenerating every golden vector below.
That was a greenfield licence, not a standing one, and real accounts exist now:
**rotating a constant means minting a `.v2.` label beside it, never editing this
one.**
The contract is pinned by **golden vectors** (`crypto/contract-vectors.ts` in
`@stxapps/shared` — salt, KEK, wrapped password door, **recovery-KEK + wrapped
recovery door**, derived keys, signature, packed blob, and a **passphrase
wordlist hash** pin, generated once from the real web pipeline): both
`web-crypto`'s and `expo-crypto`'s specs assert the same vectors, so a platform
that drifts fails CI instead of locking users out.

### username — rules and why

Defined once in `auth/credentials.ts` (`usernameSchema`) and enforced
identically on the form and the server:

| rule             | value                                        | why                                                          |
| ---------------- | -------------------------------------------- | ------------------------------------------------------------ |
| length           | **3–32** chars                               | short enough to type, long enough to be distinct             |
| charset          | `[a-zA-Z0-9_-]`                              | unambiguous, URL-safe, no Unicode confusables in the handle  |
| shape            | alphanumeric groups joined by one `_` or `-` | no punctuation-only, leading, trailing or doubled separators |
| canonicalization | `trim → NFKC → lowercase`                    | one deterministic form (`canonicalizeUsername`)              |
| reserved names   | `RESERVED_USERNAMES` set                     | no account can impersonate the product or a system/role      |

The **length floor is an identity choice, not a security one**: the username is
the salt, but a salt needs to be _unique_ (the server's `UNIQUE` handle
guarantees that) not high-entropy, and `APP_SALT` supplies the cross-app
namespace — so a 3-char handle is a perfectly strong salt and a longer minimum
would buy no security. The **reserved-name blocklist** _is_ the meaningful
username hardening: exact-match (so `admin123` is fine) against the CANONICAL
form, so casing can't smuggle a reserved handle past. It lives in `usernameSchema`
and therefore holds on the **server** too (every auth endpoint validates it).

The two separators support natural multi-word handles without admitting the
larger punctuation and Unicode surface. Requiring an alphanumeric group on each
side keeps the public handle readable and prevents names such as `___`, `_alice`,
`alice-`, or `alice--01`; `_` and `-` remain distinct rather than canonicalizing
to one another.

The set covers **two products, deliberately**: the legacy spellings `brace`,
`braceto`, and `braceapp` stay reserved alongside the `bracemark*` entries, so
neither this app's name nor its predecessor's can be impersonated by an account
handle while the two coexist.
They were not cleaned up during the rename and should not be.

The username does double duty: it is the **public handle** (the server's
case-insensitive `UNIQUE` key) _and_ the **password door's salt input**. Because
the canonicalization rule is folded into KEK derivation it is part of the frozen
contract. But note the DEK model **decouples the username from the data**: it
salts only the `password-KEK`, not the DEK. So a rename re-derives that one KEK
and re-wraps the DEK — it does **not** re-key data — which makes an editable
username feasible later if we want it (re-wrap + update the `UNIQUE` handle),
rather than "create a new account and migrate." Until that's built, treat it as
effectively permanent — and what building it takes is
[below](#if-usernames-become-editable).

On **account deletion** the username is **tombstoned, never released**: the
directory row stays (with `deleted_at` set), so the handle can't be
re-registered and mistaken for the previous owner, and sign-in answers for it
exactly as for a name that never existed. Release-after-cooldown is a policy we
can loosen into later — never the reverse. See
[data-lifecycle.md](./data-lifecycle.md).

#### if usernames become editable

**The clients bind to the account by username, and they do so on purpose.** No
client holds a `userId`. Every client-side "is this still the same account?"
check compares usernames:

- the pending-op queue and the sync bookkeeping row, keyed on it in Dexie and
  expo-sqlite
- the per-account sync lock name
- the favicon writes
- the share draft's `owner` stamp and the taxonomy snapshot
  ([share-sheet.md](./share-sheet.md))
- resume's "same account" test ([sessions.md](./sessions.md))
- the `{ username }` body that delete-all-data sends and the server checks
  ([data-lifecycle.md](./data-lifecycle.md))

None of these is frozen. All of it is local state or one request field, and a
later build can migrate it like any other local schema. Nothing frozen holds the
username as a binding either. The server keys every account row and object by
`user_id` and holds the name only in the `usernames` directory. The blob AAD is
the version byte plus the path, and the doors' AAD leaves the username out
(`crypto/doors.ts`) so a rename re-wraps only the password door. That is why the
binding shipped as the username: moving it later costs no more than moving it
now, and only a feature that may never ship would need it moved.

**A rename fails closed, and a release fails open.** The old handle stays
tombstoned after a rename, so it never names another account. A client still
holding it then treats the account's own state as foreign: Save answers
`'account-changed'`, the drain deletes the account's own queued drafts, resume
refuses, and delete-all gets a 409. Each of those loses work, but none crosses
an account. A **released** handle is the opposite case: a new account inherits
every binding above. That is why releasing handles is blocked until these
bindings move to an id that a re-registration cannot change (the ⚠ in
[sessions.md](./sessions.md), _the expired state on the client_). The cooldown above is not a policy
change alone.

A rename has to do the following:

1. **Tombstone the old handle, permanently.** If the old name can be
   re-registered, the rename has become a release.
2. **Tell every device, and choose how each one catches up.** The cheap route
   ends every session at the rename. Every other device then drops to
   _expired_, and its resume, pre-filled with the old name, is the
   different-account path, so that device's unsynced ops and queued share
   drafts are lost. The rename screen has to say so. The route that keeps that
   work has the server return the current handle on an authed response. A
   client that sees a different name then rewrites old to new in one
   transaction, across the pending ops, the sync row and the share snapshot.
   Every local row belongs to the signed-in account, because sign-out wipes, so
   no ownership question comes up. The iOS share extension can still stamp a
   draft from the stale snapshot after that rewrite, so the drain must also
   accept the one previous name the rewrite recorded.
3. **Cover the builds that predate rename.** They neither rewrite nor
   understand the change. Gate the feature on a minimum app version, or end
   their sessions. The failures are safe, as above, but they are confusing.
4. **Leave the frozen contract alone.** The password door is re-derived from the
   new name and re-wrapped, the directory row moves, and no data is re-keyed.

If a stable client-side id is ever needed (for release, say), a DEK-derived tag
such as an HKDF label over the DEK is enough. It is stable across a rename and a
password change, a re-registered handle gets a different DEK and so a different
tag, and nothing new crosses the wire. The tag changes only on a DEK rotation,
which re-keys everything anyway. Sending the server's `userId` to clients would
also work, but nothing needs it.

### password — rules and entropy

There are **two** length schemas, on purpose — length plays a different role at
sign-in than at create-time. Read them as a _length_ floor and a hashing bound,
**not** a security guarantee:

- **`passwordSchema` — sign-in (8–128).** Permissive by design: at sign-in,
  length is **not** a security control (the credential check is the door's GCM tag
  failing to unwrap); `min 8` only pre-filters obviously-empty input before an
  expensive Argon2id. It must **never** be raised above the shortest creatable
  password, or it locks valid accounts out — and there is no reset.
- **`newPasswordSchema` — create / change (`NEW_PASSWORD_MIN_LENGTH` = 20 … 128).**
  The policy floor for the typed-your-own path. A hard length floor is
  defense-in-depth **behind** the zxcvbn gate (zxcvbn is a heuristic and can be
  fooled; length can't be tricked past), which matters because a human-chosen
  8-character password is routinely ~20–30 bits and brute-forceable offline once an
  attacker has the `publicKey` or any ciphertext. Kept separate from the sign-in
  schema so tightening it later never strands an existing shorter password. Cheap
  in UX terms: the default is the generated ~77-bit passphrase, so this only bites
  users who insist on typing their own. 20 is not independent of the entropy gate
  below — see `PASSWORD_MIN_GUESSES_LOG10`.
- **max 128** bounds the Argon2id input; well above any real passphrase.

Rough entropy targets, for calibration:

| secret                                       | approx. entropy | verdict                            |
| -------------------------------------------- | --------------- | ---------------------------------- |
| human "strong" password (`Summer2026!`)      | ~25–35 bits     | **weak** — do not rely on it       |
| 7-word BIP-39 passphrase (generated default) | ~77 bits        | **good** — approaches wallet-grade |
| 8-word BIP-39 passphrase                     | ~88 bits        | strong                             |
| BIP-39 24-word seed                          | ~256 bits       | wallet reference point             |

> **STATUS — ✅ built (an edited password).** Once the generated words are edited
> into the user's own, the new-password field — create-account's and Settings →
> change password's, one component (`NewPasswordField`, below) — runs **zxcvbn** (`@zxcvbn-ts`, dynamically imported
> so it stays out of the initial bundle; the CANONICAL password is scored, and the
> username is fed as a penalty term on both)
> and **disables submit below `PASSWORD_MIN_GUESSES_LOG10`** — 10^18
> guesses ≈ 60 bits — with a strength meter
> (`web-ui/components/auth/password-strength.tsx`), alongside the
> `newPasswordSchema` 20-char floor above. The **generated** path is ~77 bits by
> construction and bypasses the gate.
>
> **Gate on `guessesLog10`, never on zxcvbn's 0–4 `score`.** The score is a
> 5-bucket label over the same estimate, and its top bucket is open-ended
> (`guesses >= 1e10` ≈ 33 bits) — measured, score 4 covers everything from
> `Summer2026Bracemark!` (~35 bits) to the generated 7-word passphrase (~121 bits). A
> `score >= 3` gate therefore admitted ~27 bits, which behind Argon2id (64 MiB,
> t=3) is hours on a single GPU. `guessesLog10` is uncapped and is the real signal.
> The meter still displays the score, but `usePasswordStrength` clamps it to
> sub-passing whenever either floor blocks submit, so meter and gate stay one signal
> (no "green meter, disabled button"). The bands, their labels and that clamp are one
> copy for both platforms, in `@stxapps/react` (`lib/password-strength-bands.ts`):
> the top band is the gate, and `STRONGEST_DISPLAY_SCORE` is derived from the band
> count, which is what the generated words show without being scored.
>
> **Which dictionaries the estimate is scored against is part of the gate.** zxcvbn
> models anything it fails to match as 10^length, so with the 20-char floor above, a
> password the dictionaries miss clears 10^18 on **length alone** — the dictionary
> set is therefore not a detail of the library, it is the policy. Both language packs
> load: `@zxcvbn-ts/language-common` (49k leaked passwords + the 7.8k-word EFF
> diceware list) **and `@zxcvbn-ts/language-en`** (26.7k common words, 4.9k first
> names, 88.8k last names, 29.8k wikipedia titles). `en` was missing at first, and the
> hole was exactly the shape you'd expect — measured against the 18 floor,
> `thequickbrownfoxjumps` scored 19.1 and **passed**, `ilovemydogsomuchyess` 18.1 and
> **passed**; with `en` they score 15.6 and 17.6 and are refused. Nothing failed while
> it was missing: it lints, types and tests clean, and the only symptom is a weaker
> gate. Hence `loadPasswordScorer` is exported from both platform copies and pinned by
> a spec on each side (`password-strength.spec.ts`, web-ui and bracemark-expo), which
> drives the real loader over that same corpus — a pack pruned from one manifest can't
> pass. This does not make the estimate sound; it closes the part of the overestimate a
> shipped dictionary can close. The rest is what the 60-bit headroom is for.
>
> **The meter's top band is green, and the field always says something.** The bands
> run destructive → amber → emerald, bar fill and label sharing one tone per band;
> the top band is a literal green rather than `bg-primary`, which is a chroma-0
> neutral and so filled a _passing_ meter with black on white (and near-white on
> black in dark mode, where it barely separates from the unlit track) — no success
> signal at all. Underneath it, username and password each keep a permanent message
> line whose every state is filled, resting state included: the states cycle on
> almost every keystroke, so a message that only exists sometimes reflows the card
> under the user's hands, and — the substantive half — a conditional chain hides its
> own gaps. The old one had two: a username the server reported **taken** printed
> nothing while Continue sat disabled, and so did a valid-length password while
> zxcvbn was still loading. A slot that must always say something turns both into
> code you can see. The live availability verdict is also gated on the query
> answering the name **currently** in the field — it lags by the 400ms debounce, and
> "Username is available" about a name already typed past is the one direction that
> line must never be wrong in.
>
> **A third gap was the same shape, one level down: the estimator that never
> arrives.** zxcvbn reaches web as a code-split chunk over the network (~800 KB
> gzipped, ~1.7 MB raw — `language-en` is most of it), so it can be lost to a dead
> connection or 404 against a stale build after a deploy. The load had no `catch`, so
> that rejection went unhandled and the scorer stayed absent for good: the field held
> the in-flight rung, "Checking strength…", and submit stayed disabled with no way
> out — a permanent state wearing a self-resolving message, which is exactly the
> failure the always-say-something slot exists to prevent, reached from the one
> direction the slot couldn't see. `usePasswordStrength` now reports `failed`
> alongside the (still null) score, and the ladder splits the two: `Couldn't check.
Try again.`, `warn` — the same sentence and the same tone as the username ladder's
> transient-failure rung, because it is the same event. The gate is unmoved; no
> estimate never opens it. **Typing is the retry** — the hook re-imports on the next
> keystroke, serialized so a fast typist can't stack attempts — which is what makes
> that sentence literal without spending the slot's ~33-character line on a button.
> This is the ladder's one platform-conditional rung, and deliberately so: native
> `require()`s the packs out of a bundle already on disk (Metro has no code
> splitting), where the equivalent failure is a broken app binary, not a field state.
>
> Both ladders live in `@stxapps/react` (`lib/field-messages.ts`) —
> `usernameMessage` and `newPasswordMessage`, one copy for web and native alike, so
> the same input can't be described differently on two platforms or between
> create-account and change-password. Only the tone→class map is per-platform
> (`MESSAGE_TONE`, beside each platform's strength meter, so a passing message is the
> same green as a passing meter).
>
> **Every rung has a width budget of ~33 characters, and nothing enforces it.** The
> permanent slot removes reflow only while every state renders on ONE line, and line
> count is a property of string × width, not of the string — so the budget has to be
> set by the narrowest surface, which is not the one the card is designed against.
> Web's auth card is `max-w-sm`, so its message slot is 334px only above a ~430px
> viewport; it tracks the viewport below that (293px at 390px, 223px at 320px — and
> 320px is the reflow width [WCAG 1.4.10] as well as what 200% zoom on a 640px window
> gives). Native is narrower still and scales text to 1.3× on top
> ([accessibility.md](./accessibility.md), _font scaling_), leaving ~185px effective.
> A rung over budget wraps, and a slot that changes height walks the submit button
> down the form — the exact failure the permanent slot exists to prevent, reintroduced
> on the surfaces least able to spare the space. Nothing catches it: lint, types and
> tests all pass, and the symptom only appears on a phone.
>
> Eight of the fifteen strings were over when this was first measured, the widest at
> 337px, and the passing rung cleared the old (mistaken) ~335px reading of the rule by
> a single pixel. Two consequences worth keeping: the messages on the credential
> schemas in `shared` are bare predicates rather than sentences with a subject ("At
> least 3 characters." over "Username must be at least 3 characters") because they
> only ever render under the field that already carries the label; and the **passing**
> rung says `Save it somewhere safe.` rather than naming a password manager or
> repeating the meter's verdict. The meter is always directly above the line and owns
> the verdict — doubling it also overclaims, since zxcvbn is a weakness detector, not
> a strength certificate — and prescribing a manager both presumes the user has one
> and is narrower than the app's own answer (the marketing site's FAQ: a manager is
> best, a locking notes app or paper both work). "Somewhere safe" is the phrase the
> rest of the ceremony already uses.
>
> **Each ladder is also the gate for its field.** `tone === 'ok'` is exactly
> `newPasswordSchema` passing _and_ `guessesLog10 >= PASSWORD_MIN_GUESSES_LOG10` for
> the password, and a valid, settled, CURRENT "available" for the username. Callers
> read the verdict off the message instead of re-deriving those conditions beside it,
> so a disabled button can't end up under a line saying everything looks fine. Note
> what this makes strict on purpose: while availability is refetching, the field says
> "Checking availability…" and submit is closed, because the button should agree with
> the sentence rather than with a cached answer the line no longer stands behind.
>
> **A refused check is a wait, not a failure.** `check-username` is rate-limited
> per network, so a room signing up together on one wifi can use up its allowance.
> `usernameAvailableQueryOptions` retries only what the shared transport policy
> calls retryable (a 429, a 5xx, a dropped connection), on that policy's timing
> (`retryDelayMs`, the server's `Retry-After` first,
> [api-contracts.md](./api-contracts.md), _transport retry_). So a 429 holds the
> field on "Checking availability…" until its window clears and the answer lands.
> It doesn't reach `Couldn't check. Try again.`, a rung that says the check is
> stuck, with submit closed, for a state that clears by itself. The same options
> ride into the submit-time `fetchQuery`, which would otherwise not retry at all.
> Only a failure that outlasts the retries reaches the warn rung.
>
> **`tone` carries two signals, and is not a severity scale.** `ok` is the gate
> above. `error` is separately what both forms spell `aria-invalid` / `data-invalid`
> as — a claim to a screen reader that the value the user _typed_ is rejected
> ("Username, invalid entry"), plus the destructive border. So the rung for an
> availability request that **failed** — offline, server down, non-2xx — is `warn`
> (the app's status-amber, the meter's "Fair" pair and expo's
> `ErrorText tone="warning"`), which is neither: it blocks, because the name can't be
> confirmed, but it must not mark a possibly-free name invalid and send the user to
> re-type the one thing that isn't wrong. `muted` is the resting and in-flight rungs,
> which also block but clear themselves — and that is why `warn` exists rather than
> reusing it, since leaving a stuck state `muted` made it look exactly like the two
> that need nothing from the user.
>
> That failure rung reads `isError` specifically, which is what separates it from the
> **unsettled** one underneath: no data and no error is the frame between mount and
> fetch start, or a request aborted by a newer keystroke, and it says "Checking
> availability…" like the debounce rung above rather than claiming anything broke. It
> is worth knowing why there is no third case here — `enabled` gates on the canonical
> name while the ladder parses the raw one, but `usernameSchema` is ASCII-only and
> canonicalizes inside its own reserved check, so trim→NFKC→lowercase is identity on
> anything that already parsed. A raw pass is a canonical pass, and a **disabled**
> query can therefore only sit behind the invalid-format rung, never reach these two.
>
> Two caveats worth knowing. zxcvbn models an unmatched password as **10^length**
> guesses — ~3.32 bits/char, **independent of charset** — so it _underestimates_
> truly random strings (a 16-char CSPRNG password is ~95 bits but models as 53, and
> is rejected here) and character-class rules would not move the number at all.
> That's the concrete reason this app has **no composition rules** (and NIST
> SP 800-63B advises against them anyway). Conversely it can _overestimate_ patterned
> passwords its dictionaries miss — it can't know the user's dog's name — which is
> what the 60-bit headroom buys. Both caveats argue the same thing: the estimate is a
> weakness detector, not a strength certificate, which is why the **generated**
> passphrase is the default and an edited password is only an escape hatch.

### every field that takes a secret reveals it

`PasswordInput` — `web-ui/components/auth/password-input.tsx`, ported at
`bracemark-expo/features/auth/password-input.tsx` — is the **only** spelling of a
secret field on either platform. A masked input hides the one thing that would let
a user fix a typo, and this account model has no reset: a mistyped secret at
create-time permanently locks the data encrypted under it, and at sign-in the only
feedback is a failure message that can't say _which_ character was wrong. NIST
SP 800-63B says the same thing from the other side — verifiers SHOULD offer to
display the entered secret — and it's why there is no separate "confirm password"
input at the field level: same typo protection, half the typing, and it composes
with the generated-passphrase path below.

The rule is **universal, and that is the point.** It covers both auth forms,
`NewPasswordField` (create + Settings → change password), the current-password and
recovery-code doors, the fresh-password proof on delete-account, and both lock
surfaces — `LockPane` and `LockPasswordDialog` on both platforms
(`docs/locks.md`). The lock dialog is the one where the toggle is load-bearing
rather than pleasant: it _creates_ a secret with no recovery path at all, so a
typo there costs a sign-out that wipes every lock. Those six sites spent a stretch
on a raw `Input` instead, which put an eye on `/signin` and no eye on the
delete-account confirm two clicks away — the same secret, typed into two fields
that disagreed about whether it could be checked.

Create-account's password has to show more than the field holds: seven generated
words run to about 45 characters and a phone's field shows about 30. On both
platforms the field stays the same single-line field, and the whole password shows in
a read-only box under it while revealed (`onShownChange`). The box reserves two lines
at least (`min-h-[2lh]` on web, a two-line zero-width ghost beside the text on native),
because 27–62 characters wrap to one line or two by chance and Regenerate otherwise
moved the form; a length floor in `generatePassphrase` was the other fix and is the
wrong one, since line count depends on width and font scale, and filtering draws by
length would cost the clean 77 bits. ⚠ **A reveal must not
change which element the field is.** Native once toggled `multiline`, which replaces
the native view, and iOS read a filled secure field going away as a submission:
pressing the eye raised **Save Password?** before any account existed, in the app and
not in Safari. Web had the same shape, a `<textarea>` while shown, and dropped it for
the same risk (never measured on a browser) and for one of its own: every press of the eye unmounted a filled password field,
losing focus and caret, jumping the layout and leaving the ref `null`. On web the box
is `aria-hidden`, because the revealed field is a text input a screen reader already
reads whole, and a live region there would speak the password on every keystroke.

Two things the component settles, neither of which lints:

- **Callers must not pass `type="password"` / `secureTextEntry`.** Both ports
  spread `{...props}` _after_ their own, so a leftover one wins: the field stays
  masked while the eye keeps flipping its `aria-label` / `aria-pressed`. The
  toggle looks present and does nothing.
- **The reveal is per-mount `useState`, default off, and must not become a
  persisted preference.** On the auth screens that's merely tidy; on the lock
  surfaces it's the threat model, which `docs/locks.md` names as a friend
  scrolling your unattended phone — i.e. exactly the person standing next to the
  screen the toggle would have left revealed.

### generated password (recommended default)

> **STATUS — ✅ built.** The words and the strength floor are below. How the two
> forms that ask for a new password present them is _creating an account_ and
> _changing a password_, next.

The cleanest way to get wallet-grade entropy with better-than-wallet UX is to
**offer a generated passphrase as the default**, and let users override with
their own only behind a strength gate. As built:

- **generated 7-word passphrase is the default** (~77 bits), from the BIP-39
  English wordlist (2048 words = 11 bits each, unbiased 11-bit sampling) via
  `crypto.getRandomValues` — never `Math.random`. `generatePassphrase` lives in
  `shared` (`crypto/passphrase.ts`) so native shares it; the wordlist is pinned by
  a hash golden-vector so it can't silently drift. The words are just a
  high-entropy `password` and flow through the password door unchanged — **no
  derivation change**, only UI;
- **one real field, already holding the words.** There is no generated/typed switch:
  the words sit in a visible `new-password` input, editing them is choosing your
  own, and an edited value meets the floors above. A manager's suggestion lands in
  the same field, which is where it is welcome, because whatever is accepted simply
  IS the new password. Under it: the meter, the message line ("Generated for you."
  while untouched) and one row of text buttons, **Copy on the left, Regenerate on
  the right**. Settings → change password had a block of its own until 2026-11-03:
  the words shown wallet-style in an `<output>` with Copy, an **"I've saved this"**
  checkbox gating the submit, and a "Choose my own" switch to a typed field. It
  went for three reasons. It was two shapes for a manager to read, each needing
  its own measurement. On the default one the only field a manager could save from
  was a `hidden` input set by script (`exposeGenerated`), which Chrome 155 read
  and nobody had tried in Safari, the browser that ignores a value set by script
  at create-account. And its checkbox asked for a tick **before** the submit,
  when a manager offers its update only **after** it, so for most people the tick
  was a promise rather than a fact;
- **the choose-a-password block is ONE component per platform** —
  `NewPasswordField` + `useNewPassword`
  (`web-ui/components/auth/new-password-field.tsx`, native twin in
  `bracemark-expo/src/features/auth/`), rendered by create-account and
  by Settings → change password. It owns the field, the meter, the message line,
  the Copy/Regenerate row and **the gate**: the hook returns `{ password, ok }`, and
  a caller spells its submit's `disabled` as `!ok` and nothing else. The two
  surfaces once carried near-verbatim copies of it, and those drifted: Settings
  scored the typed password with **no penalty terms** while create-account fed it
  the username, so a username-derived password could be rejected at signup and
  accepted at rotation. Both pass `username` now. Change password also passes its
  **current password** when that is the proof, and the ladder refuses a new
  password whose canonical form equals it ("That’s your current password.") — it
  cleared the floor when it was set, so nothing else would stop a rotation to the
  same door. The recovery-code path passes none: that user has said they don't
  know it. The words sit one layer further down again, beside the message ladders
  (`NEW_PASSWORD_COPY`, `react/lib/new-password-copy.ts`); only the label differs,
  "Password" at create-account and "New password" in Settings. On web the component
  renders the **Field kit** even though the rest of Settings hand-rolls a `Label`
  over a `flex flex-col gap-2` column: `Field`'s vertical variant _is_ that column,
  so nothing moves, and this block wants the `data-invalid` cascade the kit gives
  it. That Field-vs-`Label` split is otherwise **per surface** and deliberate —
  auth forms use the kit, Settings and the link editors don't
  (`web-ui/components/ui/field.tsx`);
- **the recovery code keeps the wallet panel**, `ShowOnceSecret` in
  `web-ui/components/auth/` with a native twin in `bracemark-expo/src/features/auth/`:
  the code full-width → the controls that change WHICH code you get → **Copy,
  full-width** → an optional "I've saved this" checkbox. Copy is not a convenience
  there, it IS the step: no password manager offers to save a code shown on a page,
  so the panel exists to get it somewhere safe, and the label carries the "Copied"
  state in words instead of only in an `aria-label`. Regenerate goes **above** Copy
  because it silently invalidates a copy already taken, and nothing ever checks a
  recovery code, so a stale copy would surface only when the code is needed. Settle,
  then commit. No caller passes the checkbox any more: both places that show a code —
  the welcome and Settings — show one that is already live (_a recovery code in
  Settings_ says why that drops the box).

This keeps the promise: a user _can_ pick their own username and password (good
UX), but the **safe path is the default path** (wallet-grade entropy), rather
than relying on every user to invent a strong secret.

### ⚠ creating an account

> **STATUS — ✅ built** (`web-ui/components/auth/create-account-form.tsx`, native twin
> in `bracemark-expo/src/features/auth/`; the welcome is `WelcomeGate`,
> `bracemark-web/src/components/welcome-gate.tsx` and
> `bracemark-expo/src/components/welcome-gate.tsx`). The words are in
> `CREATE_ACCOUNT_COPY` and `WELCOME_COPY`, `react/lib/create-account-copy.ts`.

**One step:** a username, the `new-password` field already holding generated words
(meter, message line, Copy left and Regenerate right, the eye and the whole-password
box), and **Create account**, which creates the account and signs in. That is the
shape every password manager knows as a sign-up, and the reason for it is the
manager:

- **Whatever is in the field when the button is pressed simply is the password.** A
  manager's own suggestion (Safari's "Use Strong Password", Chrome's "Suggest strong
  password") is welcome here, not a trap: there is nothing later for it to disagree
  with.
- **The form goes away only once the account exists**, which is when a manager offers
  to save. One save, with the new password, at the right time. Measured on Chrome
  (`create-account`, `create-account-own`, [e2e.md](./e2e.md), _measuring the password
  manager_): one submission, `signup-new-password` as the new password, after the
  account is made.
- **Safari saves the untouched words too.** It skipped a value set by script at the
  three-step form's Continue, but at **Create account** it offered **Save Password?**
  for the generated words, once the account existed (macOS, 2026-11-04,
  [password-manager.md](./password-manager.md), _Safari and iOS AutoFill_). The iOS
  app does not; there the welcome's check is the save.

**It replaced a three-step ceremony** (2026-11-03), whose order was: the password, a
recovery code, then a sign-in-shaped check, with nothing created until the check
passed. Every part of that cost something on some browser:

- step 1's filled `new-password` field went away **before the account existed**, and
  the iOS app read that as a submission — **Save Password?** over the recovery step,
  for an account not yet made ([password-manager.md](./password-manager.md), _the iOS
  app_);
- the check had to read as a **login** to Safari, which rested on two exact strings,
  and when Safari offered anyway, the form needed an "adopt" branch to switch to the
  password Safari had already saved;
- Back, Regenerate and a browser's earlier save could leave a saved copy that no
  longer matched.

The recovery code and the check were worth keeping, so they moved **after** the
account, to the welcome, below. A failed check there is no longer "nothing exists,
start again" — but a held password and a real password change cover everything that
gave.

Errors: a username taken at the last moment is said under the username
(`UsernameTakenError`); anything else under the button. One of those has words of
its own: past the server's **daily per-network cap** (below), where it is
enforced, the api answers 429 `signup_limited`, the hooks throw `SignupLimitedError`, and the form says to try
again tomorrow (`CREATE_ACCOUNT_COPY.signupLimited`) rather than "try again", which
would only fail again. The button is disabled
until both message lines pass and while the account is being created (its label
says "Creating account…"), and `submit` also returns while pending, because a
keyboard's Return is not disabled with the button and a second create comes back as
`UsernameTakenError` on an account just made. The username is `readOnly`, not
`disabled`, while pending: a manager reads it as the form goes away.

**The daily per-network cap.** `POST /v1/auth/create-account` counts the accounts
each caller network creates per UTC day, against that network's cap
(`bracemark-api/src/services/signup-cap.ts`). A network is an IPv4 address, or an
IPv6 /64, because a /64 is what one line or one server holds
(`networkKeyOf`, `shared/src/net/ip.ts`; the per-second limiters key on it too).

**A high cap, enforced, with the report watching far below it.** A signup past
the cap is refused only where `SIGNUP_CAP_ENFORCE` is `"1"`, which both deployed
envs set. Anywhere else it is counted, logged once per network per day
(`signupCap: … went past N today (observing, not refused)`), and let through —
observe mode, kept for trying out a new number. Any fixed number per network is a
guess, and a wrong one turns away real people on shared wifi without anyone
hearing about it. So the deployed cap is set far above what a room of people
signing up together makes in a day: it is the hard stop, not the alarm. The
alarm is the daily report, whose busiest-network figure shows a source long
before it reaches the cap. Lower the cap from that figure's history, never on a
guess.

**Switching to enforce needs no /privacy change, and neither does retuning.**
/privacy was worded to hold in both modes: its notice says we count "and cap them
if we need to", its _Technical and security data_ carve-out names counters that
"apply our rate limits and watch for abuse", and its retention line ties them to
the period they count, not to a number. A cap's number, the families being set
apart, how a network is keyed, or a longer counting window move none of that.
What does need /privacy first is new data going somewhere new: a human check
(Turnstile sends browser signals to Cloudflare; App Attest and Play Integrity
bring in Apple and Google), or counts kept well past the period they cover.

**One cap per address family, at the same number today, because either unit can
be thousands of people.** A shared network (a campus, an office, a venue's wifi)
is one IPv4 address behind NAT, or one IPv6 /64: IPv6 gives each device its own
address, but every address on the network shares the /64, and dual-stack devices
prefer IPv6, so a crowd lands in the /64's bucket. The one difference runs the
other way: a carrier's NAT puts thousands of unrelated customers behind one IPv4
address, which IPv6 has no equivalent of. Nothing in a request says how many share
it (`request.cf` names the network's owner, not its size). So the IPv6 cap is not
the tighter one: "a /64 is one household or one server" is true of homes, phones
and rented servers, but not of shared wifi, and a tighter /64 cap would refuse
exactly the crowd. Against someone making accounts in bulk the cap is only a
speed bump, since they rotate addresses whatever the number, so its real cost is
the people it refuses by mistake. Two settings rather than one so each family can
be tuned from the daily report on its own; anything that isn't a /64 takes the
IPv4 cap. `SIGNUP_CAP_IPV4_PER_DAY` and `SIGNUP_CAP_IPV6_PER_DAY` are per env:
production and staging 200 and 200, enforced (high enough for a crowd, and for
the staging e2e suites), development unset, which is off and counts nothing. If bulk
signups ever get past an enforced cap, the answer is a human check (Turnstile on
the web, App Attest and Play Integrity in the apps), not a lower number.

The count sits in `SESSIONS_DB` as an HMAC of the network, never the address,
with the cap it was counted against. The HMAC keeps addresses out of a dump of
the table and no further: we hold the key, and an IPv4 row can be matched by
trying every address. **⚠ /privacy rests on the counter being deleted shortly
after its day.** The carve-out in its _Technical and security data_ (the one copy
of request data we keep ourselves) and the counters' line under _How long we keep
it_ both say so, and a counter kept for days past the period it counts makes
both false with nothing failing, so /privacy changes first. They deliberately say nothing about
how a counter is keyed, which would be false of the per-second limiters (/privacy
itself says they hold the address briefly), nor that the cap always limits
anything: whether an env enforces it is one setting, and /privacy has to hold
either way.

The daily cron keeps the cap's figures as totals, then drops past days
(`services/signup-report.ts`). For each finished day since its last run whose
counts it can still read, it writes one `signup_days` row: how many networks
went past their cap (with the caps in force and whether they refused or
observed) and the busiest network's signups — no network and no hash. ⚠ A row
means the cron saw that day's counts, so zeros are written for yesterday only,
where finding none means nobody signed up. An older day with no counts left gets
no row: a skipped run leaves its counts in place and they are written exactly,
but after a report that failed the purge has taken them, and zeros there would
read as a quiet day. A missing day is one the cron did not see. The rows are kept 40 days, long enough to read a
whole past month back, and are what the report reads; the per-network rows they
come from still go the next day, as /privacy says. It also logs one line with
yesterday's figures and the last 24 h of new accounts, for an incident. The
cap's two figures are what it is decided from: a busiest network far above the
cap on an ordinary day, with no jump in the total, is a crowd on shared wifi, and
a lone network far above it on the day the total jumps is a source worth
refusing. The cap runs after the signature check and before the username claim,
so a refused request provisions nothing. Many people can share one address, which is why the
message names the network, not the person.

**⚠ iOS re-offers over a prefilled field**, and a second accept mints a second
password. `new-password-field.tsx` leaves the field once a manager has filled it,
on a timer ([password-manager.md](./password-manager.md), _Safari and iOS AutoFill_).

### the welcome

> **STATUS — ✅ built** (`WelcomeGate`, web and native, mounted under
> `InitialSyncGate` in each `(app)` layout).

Once, after create-account, for the account just made, a gate covers the app: a
content swap like `InitialSyncGate`, never a redirect, so finishing it uncovers the
library the user is already in. Three steps, each skippable, and the order is the
design:

| step                         | shows                                                                                                 | exits                                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------- |
| 1. Your account is ready     | **Create recovery code**; once made, the wallet panel without its checkbox                            | **Continue**; **Skip for now**        |
| 2. Check your saved password | read-only username; `current-password`; **Sign in to check**; **Forgot your password? Show it again** | **Continue** once it passes; **Skip** |
| 3. You’re all set            | **Import bookmarks** (to Settings → Data); **Start using Bracemark**                                  | either ends the welcome               |

- **The code first**, because copying it replaces the clipboard: the check after it
  cannot then be passed by pasting back a password copied on the create form, which
  proves nothing about the saved copy.
- **The code is made when asked for, not before.** An account whose code nobody saw
  would read as "has a recovery code" and silence Settings' nudge. Made, it is live:
  the line says so, and there is no "I've saved it" checkbox, for _a recovery code in
  Settings_'s reasons.
- **The check is a login**, in shape and in words, so a manager offers the copy it
  saved. It is a local compare of canonical forms against the held password:
  derivation is deterministic, so a match is a sign-in that works. Empty (spaces
  included) gets "Please enter a password"; a mismatch, "That doesn’t match…". Sign in
  to check stays live (gating it on a match would make it a hint oracle).

**⚠ The password is held in memory for the welcome's lifetime, and nowhere else**
(`react/lib/welcome-store.ts`). Two steps need it: minting the code proves a door
(`useRecoveryCode`, the password proof — nothing to type), and **Show it again** is
the second look for someone who saved nothing. That person cannot get it back later:
signed in, a password change needs the password or a code, and signed out, there is
no door at all. `useCreateAccount`'s `onSuccess` begins the welcome **before** the
session flips the app in, so the gate never flashes the library. It is never written
to storage, it ends when the welcome finishes, on every session teardown (both auth
providers' `teardown` call `endWelcome`), and on reload — which therefore skips the
welcome; Settings' "no recovery code" nudge still covers the code. The gate shows only
when the held username is the session's.

**⚠ The safety net under Safari, now a password change.** If Safari reads the check
as a sign-up anyway and its strong password is taken, it has already saved that
password under this username, over the real one: a saved copy that cannot sign in, on
an account with no reset. So when the check fails **and** `:autofill` matches the
field (the browser filled it), web offers **Use this password instead**: a real
password change, proved with the held password, behind the same floor any new
password meets (`newPasswordMessage`, zxcvbn); the held password is updated to it. A
value typed by hand never gets the offer, since adopting a typo would undo the check;
an engine without the selector throws and gets the plain mismatch. **Native has no
such path**: React Native has no `:autofill`, and bracemark-expo gets no strong-password
offer from iOS, with no shared web credentials. Linking them would likely bring the
offer into the app, so that decision needs this section read first
([password-manager.md](./password-manager.md), _the apps and the website are not
linked_).

Measured on Chrome (`create-account-welcome`): the refused check is no submission;
the passed one is a login with the same pair, which in a fresh profile, where nobody
pressed Save at the create, Chrome offers to save again, and in a profile that saved
it has nothing to offer. Never the code.

#### ⚠ the check's two strings are load-bearing

Safari decides between a sign-up and a login from the words on the page, and gives a
login's treatment only with **both** a submit that says "Sign in" and a control that
says "Forgot your password?". Lose either, and Safari offers its strong password on
the check, and saves it over the real one once accepted. That is why the check says
**Sign in to check** and **Forgot your password? Show it again**, why
`welcome-gate.spec.tsx` pins both, and why a copy edit to either needs a Safari
re-measure. The measurements, the second layer (`:autofill`) and what is still
unmeasured are in [password-manager.md](./password-manager.md), _how Safari tells a
login from a sign-up_.

**Rejected.** A warning alone leaves the trap in place. A plain text check field
loses the offer only by showing the password and giving a manager nothing to save
([password-manager.md](./password-manager.md)). A visible single-line field for the
words cannot show them: a phone's field holds about 30 characters of 45. Asking for
the password again on the welcome instead of holding it was weighed and dropped: it
would cost "Show it again", and someone who saved nothing would have no way to see it
before signing out with no door left.

### ⚠ changing a password

> **STATUS — ✅ built** (`ChangePasswordView` in
> `apps/bracemark-web/src/app/(app)/settings/[section]/_account/account-section.tsx`,
> native twin in `bracemark-expo/src/features/settings/account-section.tsx`).

Settings → change password is the ordinary shape a manager knows: a proof (the
current password, or the recovery code for someone who lost it), then the same
`NewPasswordField` create-account uses, already holding generated words,
then **Change password**. `HiddenUsername` names the account, so a manager knows
which saved login an update belongs to. bracemark-expo uses a visible read-only
field instead (_naming the account on native_, below).

**The save is asked for after the change, not before it.** A manager offers to update
only once the submit has landed and the form is gone, so there is no "I've saved it"
checkbox. The done screen says what to do with that offer ("If your browser or
password manager offers to update your saved password, accept it.") and keeps the new
password one press away (**Show my new password**, with Copy) until the user leaves
through **Done** or the back link.
That is the welcome's "Forgot your password? Show it again" in the one place a change
can have it, and it serves whoever declined the update or uses no manager.

⚠ **There is no check, and the welcome's must not be copied here.** Right after a
change, a manager that declined the update still holds the **old** password for this
username. A login-shaped check would be offered that one, fail as a mismatch, and the
switch branch would then offer to make the old password the new one, which the ladder
refuses. The welcome's check works because, for a new account, the only thing a
manager can hold is what it saved at the create.

Measured on Chrome: one update offer, with `cp-new-password` as the new password. On
Safari for macOS: "update the password saved for ⟨username⟩", for the untouched
words too, and the updated copy signed in. On iOS in the app there is no update offer at all, so the
reveal is the only way there ([password-manager.md](./password-manager.md)).

#### ⚠ naming the account on native

bracemark-expo's change password carries `AccountUsernameField` above the proof
field, and the welcome's check a username of its own: both are
`LockedUsernameInput`, visible, enabled and locked, because native has no hidden
input a manager still reads, and iOS skips a disabled one (`editable={false}`). On
Android the field is what lets Google Password Manager update the right login after
a change. On iOS it is what makes the welcome's check offer to save a new account's
password, the only place the app gets that offer. ⚠ Recovery code and delete account
must not have one: their password only proves who you are, and with the account's
name beside it every manager measured offered to save it as the form went away, on
delete account for an account already gone. The measurements are in
[password-manager.md](./password-manager.md), _the iOS app_, _naming the account on
native_ and _a password that only proves who you are_.

### a recovery code in Settings

> **STATUS — ✅ built** (`RecoveryCodeView`, beside `ChangePasswordView`).

⚠ The current password here only proves who you are, so it names no account and, on
web, says `one-time-code`: a manager fills it and offers no save
([password-manager.md](./password-manager.md), _a password that only proves who you
are_).

The current password, then **Generate recovery code** (or **Generate new code**, which
retires the old one at once). The code is live by the time it is shown, and the screen
leads with that in a ✓ line: "Your recovery code is set up." or "Your new recovery code
is active, and your previous one has stopped working." (`RECOVERY_CODE_COPY.minted`).
Then "Save it somewhere safe, apart from your password.", the wallet panel **without**
its checkbox, "This is the only time it’s shown. If you lose it, generate a new one here
while you still have your password." — forward-looking, so it covers leaving unsaved and
a loss months later alike, and conditional, because minting needs the password the code
exists to replace — and an always-live **Done** beside the usual back link.

⚠ **Which of the two the screen says is decided when Generate is pressed, not when the
view opens.** The view needs to know whether the account already had a code, and the
lookup (`useHasRecoveryDoor`) can still be in flight when it opens: a reload, then a
quick tap, on a slow network. Captured at mount, "not answered yet" read as "none", so
the form left out the warning that the existing code would stop working, and the
receipt said "set up" over a code it had just killed. Nothing caught it locally, where
the lookup always answers first. Staging did (`WEB-ACCOUNT-008`), and `WEB-ACCOUNT-010`
and `NATIVE-ACCOUNT-004` now hold the lookup locally ([e2e.md](./e2e.md), _a door
rotation whose answer is lost_). So the copy follows
the lookup until the press, warns while it is unknown, and the submit waits for the
answer (the same request, not a second one) before it mints.

**The two done screens are one shape**, because they do one job: the ✓ line (what is
already true, where Sign out other devices puts its receipt too), one muted line of what
to do, the secret, then **Done**, 24 below whatever precedes it. They differ in one place
on purpose. The recovery code is shown at once, since no manager saves it and seeing it
IS the task. The new password waits behind **Show my new password**, since its save is
the manager's update offer, and showing it unasked puts the account password on screen
for whoever is nearby. Change password's note on what a rotation does not protect comes
last, under a hairline, as on its form. Sign out other devices hands nothing over, so its
receipt and the back link are enough and it has no Done.

It used to gate Done on "I've saved my recovery code" and drop the back link, as
friction against leaving unsaved. That read as a confirm step: a user could take the
code to count only once ticked and Done pressed. And leaving unsaved is a chore rather
than a loss, because anyone who can still sign in mints another here. The welcome's
recovery step after create-account has no checkbox either, for the same reason
(_the welcome_).

### sign-in with a recovery code

> **STATUS — ✅ built.** The escape hatch when the password is lost.

Sign-in offers a **"Use a recovery code"** path (`sign-in-form.tsx`,
`useSignInWithRecovery`): the client fetches the recovery door pre-auth (POST
`/v1/auth/read-recovery-door`, the twin of the password-door fetch — 404s when the
account skipped recovery), HKDFs the recovery-KEK over the normalized code,
unwraps the **same DEK**, and derives the **same keypair** — so the resulting
session is indistinguishable from a password sign-in (same `action: 'sign-in'`
proof, same `publicKey`). Because the reason to be here is a forgotten password,
the intended follow-up is to set a new one (change-password accepts the recovery
opener). _Nice-to-have not yet wired: forcing that set-new-password step
immediately after a recovery sign-in; today the user does it from Settings._

**The username crosses the switch between the two doors, both ways; the secret
does not.** The person who presses "Use a recovery code" has usually just typed
their username and failed the password, so `SignInForm` hands the username to the
door it swaps in, and the focus lands on that door's empty secret. The carried
value stays editable: "Incorrect username or password" does not say which was
wrong. Only the expired state's `lockedUsername` makes it read-only
([sessions.md](./sessions.md)). A password is never copied into the code field, nor
a code into the password field.

### when a submit is allowed to be `disabled`

The rule across every credential surface — the two auth forms and Settings →
Account alike: **disable only when something else on screen already says why,
permanently and adjacently.** A disabled button is silent in every channel —
`disabled` drops it from the tab order, `disabled:pointer-events-none` kills
hover, and nothing is announced — so it is only honest when the blocker is either
a **permanent message line** under the offending field (create-account, where the
ladder _is_ the gate) or a **labelled checkbox** immediately above it
(`ShowOnceSecret`'s optional confirm, which no caller passes today). Everything
else stays live and answers the click with an announced error, which is the one
channel a disabled button doesn't have
([accessibility.md](./accessibility.md), _the one rule_). Qualifying is a
permission, not an obligation: delete-account's confirm box would satisfy this
rule and deliberately doesn't take it (below).

An in-flight request is the third allowed case, and there the **label** carries
the state ("Signing in…", "Deleting account…") — the greyed rectangle announces
nothing by itself.

So: the welcome's Sign in to check is always live (gating it on a live match would
make the button a hint oracle for the password being re-typed); password sign-in
submits empty and lets validation speak — its fields are RHF-uncontrolled, so an
emptiness gate read through `watch` can also go stale against a password-manager
fill; and **no submit disables on an empty required field any more**. Five did,
each with nothing on screen explaining it — recovery sign-in, delete-account's
password, change-password's proof field, the recovery-code mint's password, and
their expo twins. They now submit and answer in the slot that field's other errors
already use. Delete-account reports the empty password and the unticked box in the
same pass, so satisfying one doesn't reveal the other — and that is precisely why
its confirm box, legible enough to gate on, does **not** hold the button down. A
checkbox gate can only ever report the miss it is gating on, so a user who typed a
password but didn't tick would meet a dead button naming neither requirement, and
wouldn't hear about the password until after ticking. `ShowOnceSecret`'s box, where a
caller passes it, has neither problem: it is the only requirement on its step, and
attests to an act performed off-screen ("I've saved it") that the disable exists to
teach. The one
emptiness gate that _stays_ is delete-account's `subscriptionBlocks`, which has a
`SettingsNotice` above it stating the block in full and linking where to fix it.

Recovery sign-in was the worst of the five and got the deepest fix: it hand-rolled
two `useState` fields plus a `string | null` error, which is how it drifted from
its password twin in the first place. It now runs the same react-hook-form setup
over a shared **`recoverySignInSchema`** (`useRecoverySignInForm` in
`@stxapps/react`), so it has per-field errors and a submit-level `root` like the
password path. The `recoveryCodeSchema` inside it is deliberately as permissive as
`passwordSchema`: it checks only that something survives `normalizeRecoveryCode`,
with **no length equality against the canonical 52 chars**. This is the door you
reach for when the password is already gone, the GCM tag is a free exact check
seconds later, and a format rule is the kind of thing that outlives the format.

### the two identifiers

A common source of confusion: an account has **one identifier and one
credential**, not "two ids."

| name        | what it is                                                                                                                       | derived/stored where                                             | sent to server?        |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------- |
| `userId`    | the account's **stable primary key** — random, server-minted (`newId()`); also the Durable Object address (`idFromName(userId)`) | bracemark-api `users` table                                      | issued _by_ the server |
| `publicKey` | the **credential** — Ed25519 public key the server verifies signatures against                                                   | derived on the client from the DEK; stored as `users.public_key` | yes (it's public)      |

Why keep a separate random `userId` instead of using the `publicKey` as the id:

- **stability / addressing** — a stable `userId` is the immutable DO address and
  foreign-key target. With the DEK model the `publicKey` is now **stable across
  password changes** (a password change only re-wraps the DEK; the DEK-derived
  keypair is unchanged) and changes _only_ on the rare DEK rotation — but
  `userId` stays the one value safe to denormalize (e.g. into `sessions`) and
  reference everywhere. `public_key` is **not denormalized into `sessions`**:
  `user_id` is immutable and read on every request; `public_key` is read only at
  sign-in.
- **no credential leakage** — a separate id keeps the public key in exactly one
  place rather than sprinkled across sessions, op-logs, and every reference.

**One credential, many doors — and why that's not a contradiction.** There are
now several doors, but they are about **decryption** (unwrapping the DEK), not
**authentication**. The server still verifies exactly one thing: a signature
from the DEK-derived `publicKey`. So `publicKey` stays a single **column** on
`users`, not a 1:N `credentials` table — the multiplicity lives in the
`account_keys` table (one wrapped-DEK row per door), not in server credentials.
A passkey or
recovery code unwraps the DEK, after which the client derives the same keypair
and authenticates with it; no door is its own server credential.

So: identify by `userId` (and the human-facing `username`), **authenticate** by
a signature the `publicKey` verifies. The client proves ownership by signing a
timestamped `{ publicKey, username, action, timestamp }` payload with the
Ed25519 private key at create-account / sign-in.

> **The load-bearing sign-in check.** The server **cannot** verify that a
> keypair was honestly derived — a client can sign a valid payload with _any_
> keypair and _any_ username. That is fine, but only if the server, on sign-in,
> checks the presented `publicKey` against the **stored** `users.public_key` for
> that username — not merely that the signature is internally valid. The flow:
> (1) client sends username → server returns the **password-door** wrapped blob;
> (2) client unwraps the DEK with `Argon2id(password, salt)` (a wrong password
> fails on the GCM tag), derives the keypair, and signs; (3) server verifies the
> signature against `payload.publicKey`, confirms
> `payload.publicKey === users.public_key` for the username, and checks `action`
>
> - a fresh `timestamp`. Skipping the comparison in step 3 would let anyone
>   "sign in" with their own key. On create-account there is no stored key yet, so
>   that comparison is replaced by the `username` UNIQUE check, the presented
>   `publicKey` is stored, and the door blobs are stored alongside it.

> **Replay window — accepted.** The proof is bound to its `action` and a fresh
> `timestamp` (±5 minutes, `TIMESTAMP_WINDOW_MS` in `lib/auth-proof.ts`), but
> there is **no server-issued nonce**: within that window, anyone holding a
> captured signed payload can replay it to mint additional sessions. TLS makes
> capture the hard part — which also means a sign-in **request body is as good
> as a bearer token** to whoever can read it, so request bodies must never be
> logged on the auth paths. A replayed create-account proof is harmless (the
> directory claim 409s); a replayed sign-in proof mints a session for the
> attacker, the same prize as a stolen session token, with the same lifetime: a
> 90-day idle window that slides while it is used ([sessions.md](./sessions.md),
> _lifetime_), until the owner signs out other devices or changes the password.
> We accept this: the exposure window is minutes, the capture vector (TLS
> interception, body logging) already yields live bearer tokens anyway, and a
> nonce costs an extra round trip on every sign-in. **Upgrade path, if replay
> ever needs to be closed completely:** (a) a server-issued **single-use
> challenge** — client fetches it (e.g. alongside the password-door blob),
> echoes it in the signed payload, server consumes it on verify; or (b) cheaper,
> a **single-use signature cache** — reject any signature already seen within
> the timestamp window (a small TTL'd KV/DO set; the window bounds its size).
> Both are payload/endpoint changes only — the frozen derivation contract
> (`crypto/params.ts`) and the DEK/door model are untouched.

> **STATUS — built:** create-account and sign-in are both wired end-to-end. The
> DEK indirection, wrapped-blob storage, and the `users.public_key` column exist
> (`services/account.ts`); the client derives `publicKey` and signs at both
> create-account (`use-create-account.ts`) and sign-in (`use-sign-in.ts`). The
> three-step sign-in check above is implemented: POST `/v1/auth/read-password-door`
> serves the blob (step 1), `unlockAccount` unwraps + signs client-side (step 2),
> and POST `/v1/auth/sign-in` runs `verifyAuthProof` then `signIn`, which compares
> `payload.publicKey === users.public_key` (step 3). Still open: the
> **orphan-claim sweeper**. (Username existence is observable **by design** —
> `POST /v1/auth/check-username` requires it for signup — so the pre-auth blob
> fetch is rate-limited but deliberately not existence-masked; that's an accepted
> property, not a gap. See [why the wrapped DEK is served
> pre-auth](#why-the-wrapped-dek-is-served-pre-auth--the-offline-attack-surface).)

### why the wrapped DEK is served pre-auth — the offline-attack surface

Step 1 of the sign-in check hands the **password-door `wrapped_dek` to anyone who
names a username**, before any authentication. It has to: the client can't derive
anything until it has the blob. So the blob is an **offline brute-force oracle** —
an attacker fetches it once, then locally runs `Argon2id(guess, salt)` → try to
AEAD-unwrap → the GCM tag confirms a hit, with **no server round-trip and so no
rate-limit**. This is the same exposure direct derivation had (the `publicKey`
was the oracle then); the DEK model neither adds nor removes it.

**The defense is entropy, not secrecy of the blob.** Like a wallet, the
derivation is semi-public and the entropy is the wall: against a 7-word generated
passphrase (~77 bits) the freely-served blob is not a practical risk, while
`Summer2026!` falls regardless of how the blob is served. This is why the open
items lead with the **entropy gate + generated passphrase** rather than gating
the blob — that is the load-bearing mitigation.

**Could we gate the blob behind a proof instead?** Requiring the client to prove
knowledge of a password-derived secret before the server releases the blob would
convert the _offline_ attack into an _online_, rate-limitable one. Two limits
make this a poor trade _today_:

- A naive "store a KEK public key, require a challenge signature" only helps if
  that verifier is **never served pre-auth** (otherwise it's just another offline
  oracle), and it still **does not survive a DB breach**: the verifier sits in the
  same row as the `wrapped_dek`, so a dump yields the blob and it's offline-
  attackable anyway. Gating defends only the _pre-auth-fetch_ vector — a random
  external scraper — and mostly only when the password is weak, which is exactly
  what the entropy gate removes. It overlaps heavily with "require strong
  passwords" while adding frozen-contract surface.
- The _correct_ strong form is a **PAKE — specifically OPAQUE** (asymmetric PAKE).
  Its `export_key` output is designed precisely to encrypt a client-side secret
  like our DEK, and because a server-held OPRF key participates in deriving the
  KEK, the blob alone is useless without online interaction (and the OPRF key can
  live in a KMS so a DB-only breach stays safe). That is genuinely "best" for the
  password door — at the cost of real complexity, scarce audited Workers
  implementations, and a frozen-contract commitment.

**The DEK indirection keeps OPAQUE a future, isolated swap.** Each door wraps the
same DEK independently, so the password door could later become OPAQUE (use its
`export_key` as that door's KEK) **without touching the DEK, the data, or the
recovery/passkey doors**. High-entropy doors (recovery code, passkey-PRF) never
need a PAKE — offline-attacking a 256-bit secret is infeasible — so a hybrid
(password = OPAQUE, others = plain KEK-wrap) composes cleanly with the model.

**Decision (pre-launch):** keep the blob served pre-auth; lean on the entropy
gate + generated passphrase as the real defense; add cheap **rate-limiting** on the
blob-fetch path to blunt mass-scraping. Username existence stays observable **by
design** — `POST /v1/auth/check-username` requires it for signup, so masking the
blob fetch in isolation would buy nothing; it is rate-limited, not existence-masked.
Treat OPAQUE as the documented upgrade path for the password door, adopted only
if online-only (or KMS-isolated breach-resistant) password protection becomes a
requirement; skip the naive KEK-signature half-measure.

> ⚠ **This section is published.** `bracemark-site`'s `/security` page states the
> pre-auth blob and the offline attack on it in plain language — that a weak
> password can be guessed at locally, with no round-trip to rate-limit — because
> volunteering a residual a reader could derive from an AGPL repository is the
> move the rest of the property is built on. Two consequences. The **decision**
> above is now a public disclosure as well as an internal one, so revisiting it
> (adopting OPAQUE for the password door, or gating the blob) means editing that
> page in the same change; the page describes the build, not an eternal. And the
> **argument** there rests entirely on the entropy gate — it says Argon2id buys
> time and only entropy buys safety — so weakening the generated-passphrase
> default, or letting a low-entropy password through, falsifies a public page as
> well as a design decision. The `ARGON2_PARAMS` numbers on that page are
> _imported_ from `crypto/params.ts`, so those cannot drift silently the way
> /extractor's hand-written caps can ([hosting.md](./hosting.md), `/security`);
> the prose around them can.

### post-quantum posture — one primitive is not, and it only signs

Every primitive in the derivation is current, but **not every one is
post-quantum**. A cryptographically relevant quantum computer breaks the
**asymmetric** pieces (Shor) and only dents the **symmetric** ones (Grover,
roughly halving the security bits):

| primitive   | job                                    | against a quantum attacker                               |
| ----------- | -------------------------------------- | -------------------------------------------------------- |
| AES-256-GCM | encrypts the library; wraps the DEK    | ✅ ~128-bit effective — the reason it's 256              |
| HKDF-SHA256 | derives KEKs, the auth seed, the key   | ✅ safe                                                  |
| Argon2id    | password → KEK                         | ✅ safe — the bound is still password entropy            |
| **Ed25519** | signs the create-account/sign-in proof | ❌ **broken** — private key recoverable from `publicKey` |

**What breaking Ed25519 buys an attacker: authentication, not confidentiality.**
There is no public-key _encryption_ anywhere in the model — the keypair only
signs. Recovering the Ed25519 private key from the (stored, not secret)
`publicKey` lets an attacker forge [the sign-in proof](#the-two-identifiers) and
mint a session, and with it fetch, overwrite or delete the user's R2 objects. It
does **not** lead to the DEK or the AES key: those sit behind HKDF under a
different label, and HKDF is one-way. So the library stays unreadable, and a
forged write still fails the GCM tag on every device; the residual is
**vandalism of the server copy**, which each device's local store
([local-first-sync.md](./local-first-sync.md)) survives. Likewise "harvest now,
decrypt later" does not reach the library — what is stored is already
AES-256-GCM ciphertext; recorded TLS traffic yields only what the server holds in
the clear anyway, plus session tokens long expired by the time it could be read.

**Why the Bitcoin-style size argument does not apply.** A post-quantum
signature is ~38× an Ed25519 one (ML-DSA-44: 2,420 bytes against 64; public key
1,312 against 32). That is decisive for a chain that stores every signature
forever; here a signature is sent once per sign-in, verified, and discarded, and
the public key is one column per user. Size is not the obstacle.

**The upgrade path — additive, like every rotation here.** ML-DSA key generation
is deterministic from a 32-byte seed (FIPS 204), so a post-quantum keypair
derives from the DEK exactly as the Ed25519 one does: a new HKDF label minted
**beside** `bracemark-auth-seed`, never an edit of it (the frozen-contract rule
under [the derivation pipeline](#the-derivation-pipeline)). The data, the AES
key and every door's wrapped blob are untouched — no re-encryption. What changes
is the sign-in proof (a hybrid Ed25519 + ML-DSA signature, both verified), a
second public-key column, and a new golden vector. **The ordering is the
tripwire:** an existing account registers its new public key by signing in with
the old Ed25519 proof, and that bootstrap is only trustworthy while Ed25519 still
holds. Migrate while that is true; an account that never signs in during the
window keeps a forgeable credential, bounded by the vandalism residual above.

**Decision:** no migration yet — no such computer exists, and the exposure is
integrity, not secrecy. Revisit when a hybrid becomes the platform default (the
way TLS adopted hybrid ML-KEM key exchange) or an audited ML-DSA implementation
is available to both clients (`@noble/post-quantum` is the candidate, from the
same family as the `@noble/ed25519` they already share). **Never describe
Bracemark as "quantum-safe" or "post-quantum" in user-facing copy** until the
sign-in proof is; "the library is encrypted with AES-256" is true today, "quantum-safe" is not
([brand-assets.md](./brand-assets.md), the claim boundary).

### storage durability — the most critical state in the system

The DEK model introduces a hard new dependency that direct derivation did not
have. Spell it out, because the failure is fatal and silent:

> **The wrapped-DEK blobs and the `users` table are Tier-0, irreplaceable
> state. If they are lost, the account is dead — permanently, with correct
> credentials.** The DEK is _random_; nothing can recompute it. Lose every
> wrapped copy and all doors are gone, so the encrypted bookmarks — which still
> sit safely in storage — can never be decrypted again. This is strictly worse
> than the old direct-derivation model, where `(username, password)` alone
> regenerated the keys from nothing. Recovery doors do **not** save you here: a
> recovery code is a _KEK_, not a copy of the DEK, so it only defends against
> _forgetting the password_ — never against _us losing the blob_. Different
> failure mode, no overlap.

The `users` row is equally load-bearing: it is the auth credential
(`public_key`) and the uniqueness namespace (`username`). Losing it loses
sign-in and orphans the data.

So this Tier-0 state — the `users` row **and** its wrapped DEKs — lives in **D1**
(`account_keys` inline with `users`, in the same shard, so they commit together).
The `usernames` directory is also Tier-0 (it's the only path from a handle to an
account) but lives in its own D1; the two are backed up as one set. Only the
**bulk encrypted bookmarks** (large, and already mirrored by the client's
local-first copy) go to R2.

> **Tradeoff taken (greenfield):** splitting the directory into its own D1 means
> the Tier-0 set spans **multiple** D1 databases with **separate** PITR timelines,
> and create-account is **claim-then-write**, not one transaction (the three steps
> in the schema section above). We
> accept this now to never hit the 10 GB cap and to make adding a shard a
> no-code-change, no-migration event. `users`↔`account_keys` atomicity and
> username uniqueness are both preserved; only the claim↔account link is
> non-transactional (orphan = a reclaimable directory row).

#### the split: D1 for the account + keys, R2 for bulk ciphertext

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

-- ACCOUNTS_DB_N (one per shard) ---------------------------------------------

CREATE TABLE users (
  id         TEXT PRIMARY KEY,           -- random, server-minted (newId())
  public_key TEXT NOT NULL UNIQUE,       -- ed25519 hex — the credential
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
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
  revoked_at    INTEGER                  -- NULL, or when it was explicitly revoked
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

#### the rules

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
3. **Revoke = delete the door's row**, deliberately (its session is revoked by a
   marker, not deleted: [sessions.md](./sessions.md)). The DEK is unchanged, so
   the other doors keep working — no re-encryption.

#### backups & replication

The export schedule, the off-Cloudflare copy, R2 replication and hygiene, and
the restore drill for this Tier-0 set live in
[server-backups.md](./server-backups.md).

#### why not the per-user Durable Object?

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

#### future: sharding D1 — the seam is pre-cut

A single 10 GB D1 holds **millions** of accounts (≈1 KB each — `users` +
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

#### client-side resilience (defense in depth, not a substitute)

- An active client caches the **unwrapped DEK** locally (IndexedDB, as a
  non-extractable `CryptoKey`), so a transient server hiccup never locks a live
  session. A _fresh_ device still depends entirely on server durability — which
  is why the D1 backup discipline ([server-backups.md](./server-backups.md)) is
  non-negotiable.
- Optionally let the user **download their wrapped-DEK blob** as an explicit
  user-held backup file — a last-ditch copy that survives even total server loss
  (still useless without a door's secret).

> Cloudflare references: [D1 limits (10 GB/db, 50k dbs)](https://developers.cloudflare.com/d1/platform/limits/);
> the backup-side references are in [server-backups.md](./server-backups.md).

### rollout — adopt the architecture now, ship doors later

The architecture is the decision; the doors are incremental. Doing the DEK
indirection **before real users exist** is the whole point — afterwards, adding
it is a re-key migration of every account.

- **Phase 0 — ✅ done.** The root is a random DEK with a **single password door**.
  UX is identical to direct derivation, but every later door is additive (wrap
  another copy of the DEK), not a migration.
- **Phase 1 — ✅ done (web).** The generated **recovery code** is a second door
  (skippable at create, add/replace in Settings), plus the generated-passphrase
  ceremony, the zxcvbn gate, recovery sign-in, and change-password / recovery-code
  door management. Expo parity is the remaining slice of this phase.
- **Phase 2 — later.** Add the **passkey (PRF)** door where supported — the
  platform-synced, per-device door that actually survives.
- **Also later.** **DEK rotation** (the compromise remedy — see the rotation
  section) and **expo-crypto / expo-react parity** of the door API + hooks (the
  `shared` generators already work on both, pinned by the golden vectors).

Messaging shifts from "don't lose your password" to **"lose _all_ your doors and
the data is gone."**

### open items before launch

- **DEK indirection (Phase 0)** — adopt the random-DEK root + password door
  _before_ the first real user; it's free now and a migration later.
- **`APP_SALT`** — ✅ set to a real 256-bit high-entropy constant
  (`crypto/params.ts`, `bracemark.app-salt.v1.…`). It can never change after the
  first real user; a hypothetical rotation mints a `.v2.` constant rather than
  editing it.
- **Entropy gate** — ✅ built (zxcvbn `guessesLog10 >= PASSWORD_MIN_GUESSES_LOG10`
  on an edited password — **never** the 0–4 `score`, see above — over both language
  packs, plus the meter + hard length floor described above).
- **Generated passphrase** — ✅ built (the "Secure your account" ceremony +
  skippable recovery code + recovery sign-in + change-password/recovery door
  management). Remaining: **DEK rotation** (compromise remedy) and **expo parity**.
- **Change password in Safari** — ✅ measured 2026-11-04: it offers to update for the
  untouched words (_changing a password_).
- **Create-account on a real Mac** — ✅ run 2026-11-04 on staging, Safari 26.5.2: saved
  after the account existed. **On a real iPhone** — not run
  ([password-manager.md](./password-manager.md), _open_).
- **No-recovery messaging** — ✅ built: the create-account UI states "there is no
  reset" and the skippable recovery step; a persistent "no recovery set" nudge
  lives in Settings → Account.
- **Server credential + key storage and signature verification** — **✅ built**.
  Storage: `createAccount` claims the username in `DIRECTORY_DB`, writes
  `users.public_key` + `account_keys` (wrapped DEK inline) atomically in the shard,
  and releases the claim on failure. The **create-account contract** (POST
  `/v1/auth/create-account`) and the **load-bearing sign-in check** (POST
  `/v1/auth/read-password-door` → `unlockAccount` client-side → POST `/v1/auth/sign-in`,
  which verifies the signature then matches `payload.publicKey` against the stored
  key — see [the two identifiers](#the-two-identifiers)) are both wired
  (`services/account.ts`, `routes/auth.ts`). Still open: the **orphan-claim
  sweeper** (reclaim claims with no backing `users` row) — its home is the daily
  cron that already runs session cleanup (`worker.ts` `scheduled`,
  [sessions.md](./sessions.md)).
- **CSP on bracemark-web** — the bearer token and the (non-extractable) encryption
  key live in IndexedDB, readable by any JS on the origin (see the SECURITY note
  in `data/session-store.ts`); a strong CSP is the real mitigation — chiefly
  `connect-src` pinned to self + the api origin, so injected script can't
  exfiltrate what it reads. bracemark-web is a static export, so the header is
  attached by the per-tier **CloudFront response headers policy**, not
  `next.config` — see [hosting.md](./hosting.md#security-headers--where-the-csp-has-to-live) for the policy details
  and CSP gotchas (`'wasm-unsafe-eval'` for Argon2, no nonces on static export,
  `worker-src`). Built: enforced on both tiers, and held there by the staging
  suite ([hosting.md](./hosting.md#checking-the-deployed-candidate)).
- **OPAQUE password door (future, optional)** — the documented upgrade path if
  online-only (or KMS-isolated breach-resistant) password protection becomes a
  requirement; swap the password door's KEK for OPAQUE's `export_key` in isolation
  — no DEK/data/other-door change. Skip the naive KEK-signature half-measure.
- **Storage durability** — schema/topology is **✅ built**: three databases
  (`DIRECTORY_DB`, `ACCOUNTS_DB_1`, `SESSIONS_DB`), `account_keys` with the
  **wrapped DEK inline** in the shard, and the `account_db_id` routing seam. Still
  open: the backups — tracked in
  [server-backups.md](./server-backups.md#still-open).

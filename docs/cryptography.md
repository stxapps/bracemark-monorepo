## cryptography — every primitive, what breaking it costs, and how we change it

The inventory of every cryptographic primitive in the product, what each one
protects, what a user loses if it breaks, and the machinery for replacing one
without locking anyone out. It exists so that the next piece of news about an
algorithm — a new attack, a standard withdrawn, a scare that turns out to be
nothing — is answered from a table, not rediscovered under pressure.

The derivation itself (the DEK, the doors, the frozen parameters) is
[account.md](./account.md); the blob frame and what the server still learns is
[local-first-sync.md](./local-first-sync.md), _crypto boundary_; sessions are
[sessions.md](./sessions.md); what we may say about any of it in public is
[brand-assets.md](./brand-assets.md). This file indexes them by primitive and
owns three things none of them does: **the threat table**, **rotation**, and
**agility**.

> ⚠ **Tripwires in this file, each silent if broken:**
>
> - A frozen constant is never edited. A new algorithm, label or format is
>   minted **beside** the old one, with its own golden vectors, and readers keep
>   the old branch. Editing one locks every existing user out of their library,
>   and no test fails until a real account fails to open
>   ([account.md](./account.md), _the derivation pipeline_).
> - An account's post-quantum sign-in key is registered under its Ed25519 proof,
>   which is only trustworthy while Ed25519 holds. The window for that is open
>   now and will close; see _the sign-in key_.
> - "Quantum-safe" and "post-quantum" describe nothing in Bracemark until the
>   hybrid sign-in proof is REQUIRED. It is built, but a v1 proof is still accepted
>   beside it, so it stops nobody yet. "The library is encrypted with AES-256" is true
>   today ([account.md](./account.md), _post-quantum posture_).

### the inventory

Every primitive the product runs, grouped by who holds the key. "If it breaks"
is what an attacker gets, not how likely it is.

**On the device — the end-to-end layer.** Only a signed-in device ever holds
these keys.

| primitive                   | standard                           | job                                                             | where                                                                              | if it breaks                                                               |
| --------------------------- | ---------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| AES-256-GCM                 | FIPS 197, SP 800-38D               | encrypts every synced blob; wraps the DEK in each door          | `web-crypto` `aes.ts`, `blob.ts`; `expo-crypto` `aes.ts`; Swift/Kotlin `BlobFrame` | **the library is readable** — the one break that costs secrecy             |
| HKDF-SHA-256                | RFC 5869 (SP 800-56C's two-step)   | DEK → Ed25519 seed + AES key; recovery code → recovery KEK      | `derive.ts` (both platforms)                                                       | sub-keys stop being independent; the library with them                     |
| Argon2id (64 MiB, 3 passes) | RFC 9106 — **not** a NIST standard | password → password KEK                                         | `argon2.ts` (hash-wasm on web, quick-crypto on expo)                               | weak passwords get cheaper to guess; the bound was always password entropy |
| SHA-256                     | FIPS 180-4                         | the per-user Argon2 salt                                        | `shared` `crypto/salt.ts`                                                          | nothing secret: the salt is public by design                               |
| CSPRNG                      | platform                           | the DEK (32 bytes), the recovery code (32 bytes), every IV, ids | `crypto.getRandomValues`, quick-crypto `randomBytes`, `SecureRandom`, CryptoKit    | everything above, at once; there is no second line                         |
| **Ed25519**                 | RFC 8032, FIPS 186-5               | signs the create-account, sign-in and door-change proofs        | `@noble/ed25519` in `derive.ts`; verified in `bracemark-api` `lib/auth-proof.ts`   | **account access, not secrecy** — see _the sign-in key_                    |
| PBKDF2-SHA-256 (600,000)    | SP 800-132                         | the device-local app/list lock verifier                         | `lock-verifier.ts` (both platforms)                                                | a lock opens; it gates already-decrypted data and never encrypted anything |

Argon2id is the one choice off NIST's list, deliberately: it is memory-hard,
which PBKDF2 is not, and a password is the one low-entropy input in the system
([account.md](./account.md), _the doors_). Say so wherever the list is called
"NIST-standard" — it is not, quite.

**On our server — keys only we hold.** None of these protects the library; they
authorise transfers and authenticate callers.

| primitive                              | job                                                            | where                                                                | if it breaks                                                   |
| -------------------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------- | -------------------------------------------------------------- |
| 256-bit session token, SHA-256 at rest | the bearer credential; only its hash is stored                 | `bracemark-api` `lib/ids.ts`                                         | a session; never the library                                   |
| HMAC-SHA-256 (HKDF from the R2 key)    | blob-route tokens, upload receipts, the signup-cap network key | `r2/blob-token.ts`, `r2/upload-receipt.ts`, `services/signup-cap.ts` | one object's transfer, until expiry; ciphertext only           |
| SigV4 (HMAC-SHA-256)                   | presigned R2 URLs                                              | `r2/presign.ts`                                                      | the same, against R2 directly                                  |
| HMAC-SHA-256                           | verifies Paddle's webhook signature                            | `lib/paddle.ts`                                                      | a forged billing event                                         |
| ES256 (P-256)                          | our App Store Server API JWT                                   | `lib/appstore.ts`                                                    | someone queries Apple as us; the public key is Apple's to hold |
| RS256                                  | our Google service-account JWT                                 | `lib/playstore.ts`                                                   | the same, against Google                                       |

**In transit — chosen by the platforms.** TLS on every origin. We pick the CDN
and the minimum client OS; the key exchange and certificates are the
providers'.

| what            | state                                                                                                                                                                                                                                                                                                                                                                            |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| key exchange    | `X25519MLKEM768` (hybrid ML-KEM) negotiated by `app.`, the apex, `api.` and `extractor.` — checked 2026-12-04 with `openssl s_client -groups X25519MLKEM768` (OpenSSL ≥ 3.5)                                                                                                                                                                                                     |
| the client side | current Chrome, Firefox and Safari offer the hybrid; iOS 26 (our floor) does by default; **the Android app brings its own**: Android's Conscrypt offered only X25519 on 13, 16 and 17 (checked 2026-12-17), so `modules/bracemark-tls` bundles one that offers the hybrid ([expo-build.md](./expo-build.md), _android TLS_). Builds up to 1.5.1 don't have it and stay on X25519 |
| certificates    | `api.` ECDSA P-256; `app.` and the apex RSA-2048 — managed by Cloudflare and AWS, rotated by them                                                                                                                                                                                                                                                                                |
| the R2 endpoint | not checked: its host carries the account id, which no tracked file names                                                                                                                                                                                                                                                                                                        |

Re-run the key-exchange check after any CDN or plan change. A host that drops
the hybrid falls back silently: the site works, and recorded traffic is no
longer protected by anything newer than X25519.

### what a break costs a user

The design splits **secrecy** (can anyone read the library) from **access**
(can anyone act as the account), and the split is the reason most news about
public-key cryptography does not reach the library.

- **Secrecy rests only on symmetric primitives and hashes**: AES-256-GCM, HKDF,
  Argon2id, and the entropy of the password and the recovery code. No public-key
  algorithm ever encrypts or transports a key that opens the library. A quantum
  computer's best known attack on AES-256 (Grover) leaves about 128 bits; NSA's
  CNSA 2.0 suite still specifies AES-256.
- **Access rests on Ed25519.** Breaking it lets an attacker sign the proofs:
  mint sessions, delete the account, overwrite the password door so the real
  password stops opening it, sign out other devices (which wipes their copies),
  and write or delete server objects. Every forged write still fails the GCM tag
  on every device, so the library is never silently altered. But the damage is
  not only to the server copy: "sign out other devices" makes each device
  **erase its local copy** the next time it connects ([sessions.md](./sessions.md),
  _which tool for which case_), so a forged session plus a delete-account can
  leave no copy at all. An export the user keeps is the one copy outside that
  reach, and it is unencrypted. The damage is **destruction, never disclosure**.
- **The weakest door is still the password.** The wrapped password door is
  served to anyone who names a username, so a weak password is offline-guessable
  today and will be cheaper tomorrow, quantum or not
  ([account.md](./account.md), _why the wrapped DEK is served pre-auth_). No
  algorithm change touches this; entropy at creation does.

### the sign-in key

Ed25519 is the one primitive in our own code that both kinds of news reach: a
quantum computer breaks it (Shor), and since 2026-12-02 some cryptographers read
NSA's advisory as saying 256-bit elliptic curves may be weaker than believed
**without** one (see _the 2026-12 review_). Either way the remedy is the same,
and it is the one [account.md](./account.md) already designed: a second
signature beside it.

**The target: Ed25519 + ML-DSA-87, both verified.**

- **ML-DSA-87, not -44 or -65.** It is NIST's highest category (FIPS 204), the
  level CNSA 2.0 specifies, and what CIRG advised after the 2026-11-30 lattice
  papers ("choose the highest security level each application can support"). A
  proof is sent once per sign-in, so the cost is bytes we can afford: a 2,592-byte
  public key and a 4,627-byte signature, against 32 and 64.
- **Hybrid, not a swap.** The two rest on different mathematics, so an attacker
  needs both broken. That is what the advice after the lattice papers asked for,
  and it is why Ed25519 stays.
- **Derived, not stored.** ML-DSA key generation is deterministic from a 32-byte
  seed, so the keypair comes from the DEK under a new HKDF label beside
  `bracemark-auth-seed` — no new secret, nothing to back up, and the same public
  key on every device. That determinism is also the alarm: an account whose
  registered ML-DSA key differs from what its own DEK derives was registered by
  someone else.
- **Registration needs the DEK, and a signed-in device doesn't keep it** (it
  keeps only the data key — [account.md](./account.md), the rotation callout).
  So an existing account registers on its next password or recovery-code
  sign-in, or when the app asks for the password once. An account that never
  does stays Ed25519-only, and the server can count them, per shard:
  `SELECT COUNT(*), COUNT(mldsa_registered_at) FROM users`.
- **The proof carries its algorithms.** Today's payload names none; the new one
  names both, so a third can be added without guessing from lengths. Its format,
  and how an account registers its key, are [account.md](./account.md), _the
  hybrid proof_.
- **Then require it.** Once registration has run long enough, the server refuses
  an Ed25519-only proof for an account that has an ML-DSA key — which is what
  stops a forged Ed25519 proof from mattering at all.

**Two implementations, held to one key.** The phones use
`react-native-quick-crypto`, whose OpenSSL has ML-DSA-87; the web clients and the
Worker use `@noble/post-quantum` (Web Crypto in Workers has no ML-DSA). The golden
vectors pin both to the same public key, and OpenSSL reproduces noble's
deterministic signature byte for byte.

| ML-DSA-87, median ms (2026-12-17, release builds) | native: key / sign | noble: key / sign | Argon2id |
| ------------------------------------------------- | ------------------ | ----------------- | -------- |
| Lenovo tablet, Snapdragon 680 (Android 13)        | 7.1 / 15.1         | 109 / 153         | 473      |
| iPhone 12 (iOS 26.5)                              | 2.8 / 5.7          | 31 / 58           | 102      |
| Galaxy S23 (Android 17)                           | 2.6 / 3.6          | 29 / 42           | 142      |

Both run once per sign-in, so native adds next to nothing beside Argon2id, and noble
would hold the JS thread for a quarter of a second on the tablet. ML-DSA-65 under
noble saved about a fifth there, no reason to take the lower level.

**`@noble/post-quantum` 0.8.0 has had no independent audit**, as its README says; its
author audited 0.6.1. We accept that because it only ever stands beside Ed25519: a
proof that fools it, or a secret key it leaks, still needs a forged Ed25519
signature to be worth anything once v2 is required. And it can't reach the library:
its seed is an HKDF output, which says nothing about the DEK it came from.
Look again when an audit is published.

### harvest now, decrypt later

A recorder copies ciphertext today and waits for the means to read it. What
that gets them depends on what they copied, and **in this design the copy that
matters most needs no breach at all**: the wrapped password door is served to
anyone who names a username ([account.md](./account.md), _why the wrapped DEK
is served pre-auth_), and it is the whole account. Crack its password and you
have the DEK; the DEK derives the sign-in key, so you can sign in as the user
and download the library, past and future, without ever having harvested a
blob. The library's ciphertext matters to a harvester only if it came from a
breach of our storage or a backup.

| harvested                                          | what protects it                                   | does a future break read it?                                                                              |
| -------------------------------------------------- | -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| the library (R2 blobs, any backup)                 | AES-256-GCM under a key that never leaves a device | only a break of AES-256 itself, or of the password that opens the DEK                                     |
| a wrapped password door                            | Argon2id + the password's entropy                  | a weak password, by cheaper guessing — and then **everything**, by signing in. The real exposure here     |
| a wrapped recovery door                            | 256 bits from a CSPRNG                             | no                                                                                                        |
| recorded TLS traffic, hybrid key exchange          | X25519 **and** ML-KEM-768                          | only if both break                                                                                        |
| recorded TLS traffic, classical key exchange       | X25519 alone                                       | if X25519 breaks: usernames, public keys, session tokens, and any URL sent to the link-extraction service |
| `users.public_key` (D1, backups, proofs in flight) | nothing — it is public-key material                | it is the input to breaking Ed25519; see _the sign-in key_                                                |

Three consequences shape the plan:

- **The password's entropy is the account's long-term security**, and nothing
  else in this file can raise it after the fact. The generated default
  ([account.md](./account.md), _generated password_) is the defence that works
  against a door copied today and attacked for a decade.

- **A session token is harvestable for as long as it lives**, and a session
  slides for as long as the device is used ([sessions.md](./sessions.md)) with
  the same token. Issuing a new token on renewal bounds a captured one to one
  renewal interval.
- **Treat the public key as sensitive even though it is public-key material.**
  It is never returned by any endpoint or logged today; keep it that way, and
  out of analytics, exports and support tooling. The three checks against the
  stored key (sign-in, a door change, delete account) compare it in constant
  time (`lib/timing-safe.ts`), so a caller with a keypair of their own can't
  read it out byte by byte. A v1 proof, which older builds send, still carries
  it every time; a v2 proof carries it only at create-account
  ([account.md](./account.md), _the hybrid proof_). What an attacker can't see,
  they can't start on.

### the doors against a harvest

The recovery door is already as strong as a door gets: 256 bits from a CSPRNG,
symmetric all the way down, so an offline attack is infeasible with or without a
quantum computer (Grover leaves 128 bits). Its risk is how a person keeps it.

The password door is the one a harvester can take with a username. What holds it
today:

- **the entropy gate** — a typed password must clear zxcvbn's 10^18 guesses
  (about 60 bits) and 20 characters; the default is a generated ~77-bit
  passphrase ([account.md](./account.md), _password — rules and entropy_);
- **Argon2id at 64 MiB**, which makes each guess cost memory as well as time;
- **nothing asymmetric.** No algorithm break helps; only guessing does. That is
  the property this week's news makes valuable.

For scale, at an assumed 10,000 guesses a second per GPU (generous for 64 MiB
Argon2id), searching half of a 60-bit space is on the order of a million
GPU-years, and 77 bits is about 130,000 times that. Hardware a hundred times
cheaper takes about 7 bits off. A quantum computer does not help in practice:
Grover's square-root speed-up needs Argon2id run as a reversible circuit over
64 MiB of quantum memory, sequentially.

**The alternatives, and why the current door stays:**

| design                                                                                                              | stops the harvest by username                       | survives a database breach                                         | if elliptic curves fall                                                                                                           | cost                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| **today**: door served pre-auth, entropy gate                                                                       | no                                                  | no — the same offline guessing                                     | unaffected                                                                                                                        | none new                                                                                                                                              |
| **OPAQUE** (RFC 9497 OPRF over ristretto255 / P-256)                                                                | yes, while the OPRF holds                           | yes, if the OPRF key is kept apart                                 | **collapses to today's**: one login transcript, recorded now, plus a discrete-log solve later recovers the OPRF key — harvestable | complexity, scarce audited Workers code; no standardised post-quantum OPRF exists                                                                     |
| **gate + server pepper**: release the door and a per-user HMAC value only after a password-derived verifier matches | yes — guessing becomes online and rate-limited      | yes, unless the pepper leaks with it                               | unaffected — HMAC and hashes only                                                                                                 | the pepper is a new Tier-0 secret: lose it and every password door is dead; a classical-only TLS recording of one sign-in gives that user's door back |
| **two secrets** (a password plus a high-entropy key kept on devices)                                                | the door can't be cracked even if taken             | yes                                                                | unaffected                                                                                                                        | a second secret to bring to every new device; lose both and the account is gone                                                                       |
| **passkey PRF door** (planned)                                                                                      | it adds a door; the password door remains the floor | yes — its KEK comes from a key that never leaves the authenticator | unaffected — the PRF is HMAC inside the authenticator                                                                             | platform support; only fixes the floor if a user may remove the password door                                                                         |

Read across, OPAQUE — which [account.md](./account.md) used to call the "best"
password door — loses its edge under exactly this week's threat, and the
designs that survive it are the symmetric ones. The current door is already
symmetric; what it lacks is the gate, and the gate's price is a secret whose
loss locks out every user without a recovery code. So the order is: keep the
entropy gate as the wall; build the passkey door and let a user who has it and
a recovery code drop the password door; revisit **gate + pepper** only once the
pepper can live somewhere its loss and its leak are both survivable.

### rotation — on events, not on a calendar

A key changes for a reason, and none of the reasons is a date.

**What a rotation can and can't undo depends on what was copied.**

- **Copied ciphertext** — from a breach of our storage or a backup — stays
  under the key it was written with. No rotation reaches it.
- **A copied password door that hasn't been cracked yet** is the case rotation
  _does_ fix, completely. The door alone holds no ciphertext, and once the DEK
  is rotated, the old DEK it opens signs nobody in and decrypts nothing on our
  servers. But only if the rotation **comes with a new password**: a door
  re-wrapped under the same password falls the moment the old one is cracked,
  because cracking it is learning the password.

**So a schedule buys little, and a strong password buys it all.** Regular DEK
rotation with a new password would race a slow cracker working on a
medium-strength password — which the entropy gate already refuses at
creation, so in practice it races only a typed password whose zxcvbn estimate
was too generous. Against a generated one there is no race to run. The cryptoperiod
limits don't bind either: AES-GCM with random 96-bit IVs is limited to 2³²
encryptions per key (SP 800-38D), and an account writes a blob per change.

**The three events, and what each needs:**

| event                                                  | what changes                                                                                                        | built?                                                          |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| a door's secret may be known (password, recovery code) | that door's KEK and wrapped blob — **if the old secret was strong**                                                 | ✅ tier 1 ([account.md](./account.md), _rotation & revocation_) |
| the DEK or the data key may be known                   | a new DEK; every blob re-encrypted; every door re-wrapped, under a **new** password and recovery code; new keypairs | ❌ — today's remedy is a new account from an export             |
| an algorithm is retired                                | the same re-encryption, under the new algorithm's format version                                                    | ❌ — the same machinery as DEK rotation, with a format change   |

**The first row collapses into the second more often than it looks.** Every
door can have been copied at any time, by anyone with the username, and nobody
can tell. So a guessable password, once suspected, is a suspected DEK: changing
the password is the right step only when the old one could not have been
cracked from a copy. The second row also covers a device lost while signed in
and unlocked: it holds the data key, not the DEK, so revoking its session is
the first step, and a rotation is for when the key may have been extracted.

**Only a device can do it.** We hold no key, so we cannot rotate one. Every
rotation runs on a signed-in device, with the user's password or recovery code
for anything that needs the DEK. What we can do is make it one step: the app
does the work, and the user is asked for their password once.

**What rotation does and doesn't fix.** After a DEK rotation, the server holds
only blobs under the new key, and the old ones age out of backups within the
retention period ([server-backups.md](./server-backups.md), 30 days). That
closes the server copy to whoever held the old key. It does not reach a copy
they already took; nothing can.

### agility — what makes the next change routine

NIST's crypto-agility paper (CSWP 39) asks for algorithms that can be replaced
without stopping the system, and for explicit algorithm identifiers. What we
already have, and what we don't:

**Already built:**

- **The blob frame carries a version byte**, and the AAD leads with it
  ([local-first-sync.md](./local-first-sync.md)), so a new cipher is a new
  version and a new decoder branch, read side by side with v1.
- **Doors are typed**, and the DEK model makes a door change a 32-byte re-wrap.
- **Every derivation label is versioned by minting** — `.v2.` beside `.v1.`,
  never an edit — and **golden vectors** hold web, expo, Swift and Kotlin to
  the same bytes.
- **Hybrid TLS** on every origin we serve.

**Missing, in the order they matter:**

1. **Requiring the new proof.** The v2 proof names its algorithms and the account
   records which keys it registered ([account.md](./account.md), _the hybrid proof_),
   but v1 is still accepted. Ending that needs 2 and 3.
2. **A per-account notice**: the server marks an account that needs a step from
   its owner (register a key, rotate a DEK), and the apps show it on the next
   open. We hold no email, so the app is the only channel that reaches every
   user; the blog, its feed and our social accounts reach the rest.
3. **A minimum client version** the server can raise, so a retired algorithm's
   last writers can be told to update rather than silently failing.
4. **A key identifier in the blob frame.** v1 records the format, not which
   DEK generation sealed a blob, so mid-rotation a reader would have to try
   keys. The next frame version carries both, in its header and its AAD.
5. **The re-encryption engine** — DEK rotation — which algorithm retirement
   reuses. It touches the sync engine, which is why it is its own project.
   **Re-seal on write, then sweep:** every blob a device writes goes out under
   the current key and format, and a background pass re-seals the rest and
   records when none is left. Re-sealing only what is touched is enough for
   retiring an algorithm early, never for a suspected key: a blob nobody edits
   would stay under the exposed key for ever.

**The rules for adding an algorithm:**

- **Beside, never instead.** Readers keep every old branch until the data under
  it is gone.
- **Combine different mathematics.** Lattices and elliptic curves today; a
  hash-based signature (SLH-DSA) is the candidate if lattices weaken further.
  Post-quantum algorithms are young, and the 2026-11-30 papers lowered
  long-term confidence in structured lattices without breaking anything.
- **Public-key encryption starts hybrid, at the top level.** There is none
  today. If shared lists ever need a key exchange, it begins as X25519 plus
  ML-KEM-1024 (or a combined KEM at that level), never a classical one to be
  upgraded later: whatever it seals is harvestable from the day it ships.
- **Golden vectors before code ships**, asserted on every platform.
- **Accept old and new, then require new** — never a flag day.

### triggers — what we do when

| if                                                      | then                                                                                                    |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| a practical attack on Ed25519 / Curve25519 is published | require the hybrid proof for every registered account; prompt the rest; count who remains               |
| a practical attack on ML-DSA or structured lattices     | add SLH-DSA as a third signature through the same identifier; keep Ed25519                              |
| AES-256 or GCM is credibly weakened                     | new blob format version, DEK rotation for every account, old blobs retired                              |
| SHA-256 or HKDF is credibly weakened                    | new labels under SHA-384/512, new vectors; affects derivation, so a DEK rotation follows                |
| an origin stops negotiating hybrid TLS                  | treat it as an incident: fix the provider setting before anything else                                  |
| a client platform drops below hybrid TLS                | raise the minimum OS or bundle a TLS stack; say which in the release notes                              |
| a scare with no paper                                   | read the primary sources, update the table in _the 2026-12 review_ form, and say what we know and don't |

### the 2026-12 review

**Recorded 2026-12-04.** On 2026-11-30 Anthropic published papers on a quantum
attack on module-lattice problems — the mathematics under ML-KEM and ML-DSA —
which the authors and CIRG describe as asymptotic and impractical at the
standardised parameter sets. On 2026-12-02 NSA advised owners of national
security systems to accelerate the move to post-quantum cryptography after
"recent discoveries" disclosed by AI companies, while the joint NSA/CISA/ONCD
statement said they "do not present an immediate and widespread threat".
Filippo Valsorda read the advisory's list of algorithms to inventory as meaning
256-bit elliptic curves (P-256, Curve25519, Ed25519) are likely weaker than
believed, probably classically; others, including Adam Back, read it as
restating a decade-old rule. The attack details are not public. No source
claimed AES-256, SHA-2 or HMAC were affected.

What we concluded, against this file's inventory:

- **The library's secrecy is unaffected**: it rests on AES-256 and hashes only.
- **Ed25519 moves from "later" to "now"**: [account.md](./account.md)'s
  "no migration yet" assumed the only threat was a quantum computer that does
  not exist. A classical weakening needs none.
- **TLS is protected by the hybrid** on every origin we checked, if X25519
  falls.

The work this started, in order: check what the Android app negotiates; a new
session token on each renewal; the hybrid ML-DSA-87 proof with algorithm
identifiers and the per-account notice; DEK rotation. Each lands in the doc it
changes, and this section stays as the record of why.

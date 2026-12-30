# E2E next

Temporary implementation roadmap for whole-flow coverage across Bracemark's four
clients: the web app, the browser extension, Android, and iOS.

This file owns the ordered backlog and completion state. It does not replace the
permanent records:

- [`docs/testing.md`](../docs/testing.md) decides which test layer owns a claim.
- [`docs/e2e.md`](../docs/e2e.md) records the lasting E2E architecture and its
  tripwires.
- [`docs/app-drivers.md`](../docs/app-drivers.md) records the browser/device
  drivers and their limits.
- [`e2e/README.md`](./README.md) contains current run instructions.

When this roadmap is complete, move any lasting decisions into the appropriate
document above and delete this file. Do not preserve a stale completed backlog.

## Deployed staging

The deployed web and receipt-verified mobile Release targets are implemented.
The authoritative admission list is `cases.json`'s `environments`; operational
commands, local-only fixture exclusions and release qualification limits live
in [STAGING.md](./STAGING.md). Results are recorded per invocation, separately
from historical local measurements below. The CSP is enforced on both tiers; a
report-only header does not pass the enforcing browser checks.
Server extraction is admitted to staging on a disposable account granted Plus
through staging's remote D1 (`stagingGrants`); the other Plus journeys could
ride the same grant and are not admitted yet.

Validation checkpoint (2026-10-09): all 26 admitted web cases finished without
retries: 24 passed, including hosting, CORS and all 22 product journeys. Both
enforcing CSP cases failed because the deployed app serves report-only CSP.
Android R8 Release and ad hoc signed iOS simulator Release builds completed;
each platform passed a selected six mobile cases plus both encrypted
cross-client contracts. The first iOS attempt exposed missing Keychain
entitlements from disabled simulator signing; the builder now signs and
verifies nested signatures, and preflight refuses the unsigned installation.
Android preflight probes now have finite limits after a stalled ADB transport.
Runner checks (6), browser CSP detector checks (2), registry (156 cases), lint
and typecheck passed. Exact run IDs, receipts, device versions and retained
failed attempts are in [STAGING.md](./STAGING.md#measured-staging-verification--2026-10-09).

CSP enforcement checkpoint (2026-10-09, later): CloudFront now sends the
enforcing policy on all four distributions, and all 30 admitted web cases pass
under it without retries — both formerly red enforcement cases, the marketing
site's refusals and its pages/converter case, the service worker/manifest case,
and `IAP-WEB-001` under the deployed policy. The first enforced run had two
failures from the new violation guard alone: the staging marketing site was
serving an old build whose zod chunk tripped an `eval` violation; redeploying
it cleared both. `check:headers -- production` passed against the deployed
production build on 2026-11-06
([STAGING.md](./STAGING.md#measured-production-headers--2026-11-06)), and the
manual pass followed the same day. Open: run the two server-extraction journeys
against staging — they are admitted, but have not run there until the D1-only token
exists ([STAGING.md](./STAGING.md#the-two-cases-that-grant-a-plan)). Details:
[STAGING.md](./STAGING.md#measured-csp-enforcement--2026-10-09).

The selected native slice
does not qualify every admitted native case, physical devices or store builds;
their existing release checklists and local-only legs remain separate.

## Outcome

The goal is not to repeat every unit assertion through four user interfaces. The
goal is that every important boundary has one accurate proof at the lowest layer
that can observe it:

| Layer                      | What it must prove                                                                                                                     |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| Unit/component/native unit | Validation, parsing, policy matrices, state machines, error handling, accessibility contracts, native constants                        |
| Functional E2E             | Real IndexedDB/SQLite/SecureStore, persistence, navigation, gestures, system surfaces, and mounted-screen reactivity                   |
| Cross-client E2E           | Encryption compatibility, sync, conflicts, and a write made by one client becoming readable on another                                 |
| Visual checkpoint          | Paint, clipping, scroll position, keyboard geometry, responsive layout, light/dark appearance                                          |
| Release qualification      | Real biometrics, payment providers, installed PWA behavior, and store/browser surfaces that local automation cannot represent honestly |

Coverage is complete when each supported user journey and each platform-specific
boundary has an owner in that table. A large number of duplicated E2E cases is
not itself completeness.

## Current baseline

Present in the tree today; this table is an inventory, not a claim that every row
has just passed on every platform. It names journeys, not a count: the cases
themselves are [`cases.json`](./cases.json), and `npm run check:registry -w
@stxapps/e2e` prints how many each surface has.

| Surface           | Current coverage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Web               | Playwright: session reload, sign-out teardown, delete account, a server-revoked session's wipe, an expired and an unknown session's pause and resume, a delayed revoke after resume, one-link persistence, two mounted writes, editor round trip, dirty-editor close guard, link lifecycle, list creation round trip, live picker taxonomy, pointer drag reorder/reparent, filtered views, hidden/locked destinations, text search, advanced search restore, scroll reset, bulk selection, bulk actions, bulk Trash, bulk copy, app lock, covering list lock, mounted delete-all repaint, refresh pill under a scrolled reader, capacity-blocked push, server extraction on save, Generate all, extractor-down retry, 1,000-link paging, the held first-read skeleton, open-page offline read/write/reconnect, offline export, a 500/404 api's read/write/reload/export/reconnect, the real Paddle overlay opened and closed, plan gates opening after a manual grant, a lapsed plan's data and gates, kept copies read back in the reader's tabs with a copy deleted, a server read-mode copy with its image kept from the reader and read back                                                                                                                                                       |
| Native            | Maestro: password sign-in/cold start, recovery sign-in, delete account/cold start, two mounted link inserts, editor round trip/cold start, dirty-editor close guard, link lifecycle, settings-to-picker taxonomy, touch drag reorder/reparent, filtered views, text search, advanced search round trip, bulk selection recycling, bulk actions, bulk Trash, bulk copy, app lock/relock, covering list lock, auto-relock window, mounted delete-all repaint, two document-picker imports, refresh pill under a scrolled list, save at offset zero in the viewport, offline conflict (Android), seven native-share boundaries across iOS and Android, device extraction on save, Generate all at `all`, 1,000-link paging, the held first pull, bulk mode at an offset, keyboard clearance and dismissal, offline cold-start read/write/reconnect, offline export (iOS, Android), a 500/404 api's read/write/cold-start/export/reconnect (Android), a server-revoked session's wipe and return, an expired and an unknown session's pause and resume, the App Store product and StoreKit sheet (iOS), plan gates opening after a manual grant, and kept copies in the reader's tabs, measured at both widths, with the screenshot viewer, and the capture screen keeping a read-mode copy with its image |
| Contract          | Frozen device vectors plus web to mobile and mobile to web encrypted round trips                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Browser extension | Playwright: profile auth, save/saved/restore/boundary states, two-way sync, live extraction, a read-mode copy and a screenshot kept from a live page and read in the web reader, MV3 worker restart, and the full-library wall lifting after a manual grant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| PWA               | `e2e-pwa`, against the production export: an offline cold launch, an offline write that syncs, and an offline in-app route to Export among them; real installation is release qualification                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Visual            | `e2e-visual`: the named checkpoints in `e2e/visual.json` — web captures at wide/narrow × light/dark, phone captures including some at a large text size — compared review-only with a machine-local baseline                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Automation        | No CI workflow currently runs these targets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Before adding broad new coverage, capture a fresh result for every existing case:

- [x] `BASE-001` Run the complete web suite.
- [x] `BASE-002` Run all four native flows on iOS.
- [x] `BASE-003` Run all four native flows on Android.
- [x] `BASE-004` Run vectors, web to mobile, and mobile to web on iOS.
- [x] `BASE-005` Run vectors, web to mobile, and mobile to web on Android.
- [x] `BASE-006` Update the state table in `docs/e2e.md` with the measured
      results, versions, and any still-pending leg.

## Rules for every new case

1. Name the exclusive risk the case catches. If a component test can observe the
   same failure, write or keep the component test instead.
2. Drive public UI, operating-system surfaces, and network boundaries. Do not
   import app or UI source into `e2e`; `@stxapps/shared` remains addressing only,
   never the expectation oracle.
3. Use roles, accessible labels, and stable `testID`s for controls. Body copy is
   an assertion only when the wording itself is the contract, never a navigation
   selector.
4. Assert user data by its deterministic fixture value. Do not assert global
   counts on an account shared by multiple cases.
5. Persistence claims require a real reload or cold start. Reactivity claims must
   pass without one.
6. Sync claims require a second client or profile to read the result. Seeing a
   local write on the writer is not a sync assertion.
7. Viewport claims require pixels or bounds. Accessibility visibility alone does
   not prove paint, scroll offset, clipping, or keyboard clearance.
8. No fixed sleeps when the product exposes a settled state. Wait for the UI,
   network, sync phase, or file that represents completion.
9. Every destructive case owns a disposable account. Seeded development accounts
   are for humans and published captures, not specs.
10. A retry is diagnostic evidence, not a green result. A case that passes only
    after retry is flaky and must fail the quality gate.
11. Do not add test-only shortcuts around account creation, encryption, local
    writes, sync, or the extractor's SSRF boundary.
12. Keep secrets and credentials out of source, logs, screenshots, reports, and
    uploaded artifacts. CI accounts use an ephemeral local stack.

## Run tiers

Every case carries exactly one primary tier and may carry extra traits.

| Tier      | Purpose                                                                                                         | Expected cadence                              |
| --------- | --------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| `smoke`   | A client launches, authenticates, performs its core write, and reads it after the relevant persistence boundary | Pull requests affecting that client           |
| `full`    | Complete deterministic product journeys and platform behavior                                                   | Main/nightly; selected affected pull requests |
| `release` | Real hardware, store, provider, or browser chrome that cannot be represented locally                            | Release candidate                             |

Additional traits: `online`, `destructive`, `scale`, `visual`, `ios`, `android`,
`pwa`, and `extension`.

## Phase 1 — make the harness deterministic

### Native runner

- [x] `HARNESS-NATIVE-001` Add required platform and device selection to the
      mobile runner. Pass Maestro the selected device explicitly; fail if the
      resolved device does not match.
- [x] `HARNESS-NATIVE-002` Accept `smoke`/`full` and include/exclude traits, then
      select Maestro flows through tags rather than directory ordering.
- [x] `HARNESS-NATIVE-003` Give every invocation a unique artifact directory
      containing JUnit, detailed HTML where useful, screenshots, recordings when
      motion is the subject, command metadata, and debug logs.
- [x] `HARNESS-NATIVE-004` Record platform, device id/model, OS version, Maestro
      version, app build identity, Metro URL, and stack origins in a run manifest.
      Never record passwords, recovery codes, tokens, or signed proofs in an
      uploaded manifest.
- [x] `HARNESS-NATIVE-005` Validate Android boot completion and the required port
      reversals before provisioning an account.
- [x] `HARNESS-NATIVE-006` Validate the Expo dev-client deep link and serving
      checkout before the first flow.
- [x] `HARNESS-NATIVE-007` Run ordering-sensitive or destructive flows with their
      own provisioned account. Do not depend on the state left by a previous flow.

### Browser runner

- [x] `HARNESS-WEB-001` Automate the existing port-owner/cwd preflight before
      reusing servers on ports 3000 and 8787. In CI, always own the processes the
      job drives.
- [x] `HARNESS-WEB-002` Mark a pass-after-retry as a failed/flaky run while
      retaining the retry trace.
- [x] `HARNESS-WEB-003` Keep the persistent-profile fixture required by the
      non-extractable `CryptoKey`, but provide an isolated-app helper for every
      destructive, sign-out, ordering, or multi-profile case.
- [x] `HARNESS-WEB-004` Add case/trait filtering without introducing a Jest
      config or a target named `test`.

### Shared fixtures and case registry

- [x] `HARNESS-FIXTURE-001` Add a small machine-readable case registry containing
      id, title, surface, tier, traits, fixture, flow/spec path, and artifact
      expectations. It organizes execution; it must not import product source or
      provide expectation values.
- [x] `HARNESS-FIXTURE-002` Give every run a collision-free id and every created
      entity a readable, namespaced value.
- [x] `HARNESS-FIXTURE-003` Continue generating scale archives from
      `e2e/seed/library.ts`, but import them into fresh disposable accounts. Never
      bind a spec to `seed_free_full`, `seed_plus_full`, or the published-capture
      account.
- [x] `HARNESS-FIXTURE-004` Define three fixture sizes: empty, small journey
      library, and scale library. Use the smallest one capable of exposing the
      failure.
- [x] `HARNESS-FIXTURE-005` Reserve `.invalid` URLs for deterministic non-extracted
      links and define a separate explicitly-online fixture set for extraction.

### Failure evidence

- [x] `HARNESS-ARTIFACT-001` Keep Playwright trace and screenshot on failure for
      functional cases; add video only to flows where motion or system chrome is
      the subject.
- [x] `HARNESS-ARTIFACT-002` Add named native screenshots after meaningful stable
      checkpoints, not after every tap or character.
- [x] `HARNESS-ARTIFACT-003` Capture the accessibility hierarchy with a native
      failure so selector ambiguity and covered nodes can be diagnosed.
- [x] `HARNESS-ARTIFACT-004` Establish artifact retention and redaction rules
      before uploading anything from CI.

## Phase 2 — browser-extension functional target

Add a distinct `e2e-extension` Nx target. Extract reusable build/load/profile and
sign-in support from `shot/extension.ts`; do not make specs depend on the
published-screenshot account or its live URL catalog.

Playwright's bundled Chromium and a persistent context remain required. The
automated popup path may use a staged build with the narrow additional `tabs`
permission, as the screenshot leg does, but the suite must state that this does
not prove the real toolbar click's `activeTab` grant. That final boundary belongs
to release qualification.

- [x] `EXT-AUTH-001` Sign in through the browser extension and remain signed in
      after closing and reopening its page/profile.
- [x] `EXT-SAVE-001` Save an unsaved HTTP page with a chosen list, tags, and note;
      observe the saved state without reopening.
- [x] `EXT-SAVED-001` Open a page the account already holds and render the
      already-saved state instead of the editor.
- [x] `EXT-RESTORE-001` Open a page whose link is in Trash and restore the existing
      entity rather than creating a duplicate.
- [x] `EXT-BOUNDARY-001` Open a non-HTTP browser page and show the unsupported-page
      state.
- [x] `EXT-SYNC-001` Create a link in the web app, request sync from the browser
      extension, and observe it there.
- [x] `EXT-SYNC-002` Save in the browser extension, sync, and observe the link in
      a separate web profile.
- [x] `EXT-EXTRACT-001` On a controlled live page, save and verify the active-tab
      title/image extraction result reaches the web app.
- [x] `EXT-SERVICE-WORKER-001` Exercise a sync request after the MV3 background
      worker has suspended and restarted.
- [ ] `EXT-RELEASE-001` Manually install the production Chrome build, invoke the
      real toolbar action, and prove the `activeTab` grant exposes the current
      page.
- [ ] `EXT-RELEASE-002` Build and lint Firefox, then manually smoke sign-in, save,
      reopen, and sync in the supported Firefox release.
- [ ] `EXT-RELEASE-003` Run `e2e:extension:edge`, then manually invoke Edge's
      real toolbar action, and install the package Edge Add-ons delivered.

## Phase 3 — core deterministic journeys

### Accounts and sessions

Keep the existing account cases and add only boundaries not already observable
below E2E.

- [x] `WEB-ACCOUNT-001` Existing: session survives a browser reload.
- [x] `WEB-ACCOUNT-002` Existing: sign-out from a user list leaves for the
      marketing site without a teardown race.
- [x] `WEB-ACCOUNT-012` A browser that appends to a web worker's URL, as in-app
      browsers do, can still create an account and sign back in.
- [x] `NATIVE-ACCOUNT-001` Existing: password sign-in survives a cold restart;
      run on iOS and Android.
- [x] `NATIVE-ACCOUNT-002` Existing: a wrong recovery code fails and the real one
      signs in; run on iOS and Android.
- [x] `ACCOUNT-DELETE-001` Delete an account from an isolated web account; prove
      the session ends and a later sign-in is refused.
- [x] `ACCOUNT-DELETE-002` Repeat the user-visible delete-account boundary on iOS
      and Android, without re-testing the server's entire deletion matrix.

### Link lifecycle and editors

- [x] `WEB-LINK-001` Existing: a link added through quick-add survives reload.
- [x] `WEB-LINK-002` Existing: two links added to an already-mounted view both
      remain visible.
- [x] `NATIVE-LINK-001` Existing: two links added to an already-mounted FlashList
      both remain visible; run on iOS and Android.
- [x] `LINK-EDITOR-001` Web: create with list/tags/note, edit title/note/list/tags,
      reload, and assert the edited values.
- [x] `LINK-EDITOR-002` Native: the same persistence boundary through the native
      add and modal edit surfaces; run on iOS and Android.
- [x] `LINK-CLOSE-001` Web and native: a dirty editor refuses an accidental close
      and permits an explicit discard. Keep field validation at component level.
- [x] `LINK-LIFECYCLE-001` Web: pin, archive, unarchive, move to Trash, restore,
      then permanently delete one deterministic link.
- [x] `LINK-LIFECYCLE-002` Native: exercise the same state boundaries through
      native menus and confirmation surfaces on iOS and Android.
- [x] `LINK-MOVE-001` Web and native: file one link and a bulk selection into a
      list created from the Move to picker, through every box it sits in — web's
      row submenu, bulk dialog and narrow sheet; native's one dialog from the row
      menu and the bulk bar. The create-then-move pairing stays at component level.

### Lists, tags, filters, and search

- [x] `WEB-TAXONOMY-001` Existing: a list created in Settings appears in the links
      sidebar.
- [x] `TAXONOMY-EDITOR-001` Web: create and rename one list and tag; verify editor
      pickers immediately see them.
- [x] `TAXONOMY-EDITOR-002` Native: repeat the cross-surface read on iOS and
      Android.
- [x] `TAXONOMY-DND-001` Web: perform one sibling reorder and one list reparent
      with real pointer drag-and-drop; verify order/tree after reload.
- [x] `TAXONOMY-DND-002` Native: perform the corresponding real touch gestures on
      iOS and Android; verify order/tree after cold restart.
- [x] `FILTER-001` Web and native: choose a user list, a tag, Show All, Archive,
      and Trash and assert a deterministic member/non-member pair in each view.
- [x] `FILTER-HIDDEN-LOCKED-001` Prove hidden/locked lists remain valid editor
      destinations while their contents remain absent from unauthorized reads.
- [x] `SEARCH-001` Web and native: commit a text search, clear it, and verify the
      URL/route and visible result set agree.
- [x] `SEARCH-002` Web and native: commit representative advanced list/tag/text
      clauses, leave the page, and restore the search through history/navigation.
- [x] `SEARCH-SCROLL-001` After paging and scrolling one view, change query/sort
      and prove the new view starts at its top rather than inheriting the old
      offset.

### Bulk editing

- [x] `BULK-001` Web: select links, extend a range, Select all, and prove selection
      survives virtualization while the view remains fixed.
- [x] `BULK-002` Native: select multiple links, scroll them off/on screen, and
      prove selection survives FlashList recycling on iOS and Android.
- [x] `BULK-ACTIONS-001` Web and native: batch move, retag, archive/remove, and
      pin/unpin representative mixed-state links; assert only eligible rows
      change.
- [x] `BULK-TRASH-001` Web and native: restore and permanently delete from Trash
      through the bulk confirmation path.
- [x] `BULK-COPY-001` Web and native: copy ordered URLs without leaving bulk mode.
      Clipboard formatting remains unit-tested; E2E proves platform permission and
      feedback.
- [x] `BULK-COPIES-001` Web and native: Delete copies from the ⋯ menu through its
      confirmation, over the kept-copies backup; the same selection then offers
      it disabled, and on web a second client reads the copies gone.

### Locks

- [x] `LOCK-APP-001` Web: configure an app lock, reload, prove no app content
      flashes, reject a wrong password, and unlock with the real password.
- [x] `LOCK-APP-002` Native: configure, cold-start, reject/unlock, and manually
      relock on iOS and Android.
- [x] `LOCK-LIST-001` Web and native: lock a parent list, prove descendant content
      is absent from browse/search/tag views and from the DOM/accessibility tree,
      then unlock through the covering lock.
- [x] `LOCK-AUTORELOCK-001` Native: unlock, background beyond the grace period,
      foreground, and prove the lock re-engages; separately prove a brief
      background does not relock.
- [x] `LOCK-SWITCHER-001` Native: go home with a link open and find it in the app
      switcher's card; set the app lock, go home again and find the card empty; come
      back to an app that answers.
- [x] `LOCK-AUTORELOCK-WEB-001` Web: with an edit half written, leave the tab
      untouched past the limit, prove the app and the list both relock, then
      unlock each and find the edit as it was; a shorter absence does not relock.
- [x] `LINK-DRAFT-WEB-001` Web: with an edit hidden by its list's relock, edit another
      link and go to Settings and back, then unlock, reopen the editor and find the
      note and the picked image, under the line that says so; saved, the line is gone.
- [x] `LINK-DRAFT-001` Native: the same journey on a phone, after a minute in the
      background instead of a wait.
- [ ] `LOCK-BIOMETRIC-RELEASE-001` On a real iPhone with enrolled biometry, verify
      opt-in, success, cancel-to-password fallback, disable, and re-enrollment or
      unavailable behavior.
- [ ] `LOCK-BIOMETRIC-RELEASE-002` Repeat the supported biometric path on a real
      Android device. Both biometric checklists: `e2e/mobile/RELEASE.md`.

## Phase 4 — cross-client sync and viewport behavior

Do not attempt every pair in a four-client complete graph. Use hub-and-spoke
coverage: every client must write; at least one independent client must read; and
both native operating systems must run the frozen crypto and web/mobile round
trips.

The `-002` contract lines are the Android runs of the registry's one
`CONTRACT-*-001` id per leg, which carries both platform traits; the run
manifest names the platform. `SYNC-CONFLICT-001` runs on Android only, the one
platform whose route to the api the runner can cut and restore
(`docs/e2e.md`, _cross-client sync_).

- [x] `CONTRACT-VECTORS-001` Existing: frozen vectors pass on iOS.
- [x] `CONTRACT-VECTORS-002` Existing: frozen vectors pass on Android.
- [x] `CONTRACT-WEB-MOBILE-001` Existing: web writes, iOS reads.
- [x] `CONTRACT-WEB-MOBILE-002` Existing: web writes, Android reads.
- [x] `CONTRACT-MOBILE-WEB-001` Existing: iOS writes, web reads.
- [x] `CONTRACT-MOBILE-WEB-002` Existing: Android writes, web reads.
- [x] `SYNC-EXT-WEB-001` Covered by `EXT-SYNC-001`/`002`: browser extension and
      web each write and the other reads.
- [x] `SYNC-REFRESH-PILL-WEB-001` Keep one web profile scrolled and engaged, write
      from a second profile, sync, prove rows do not jump, press the refresh pill,
      and prove the new row becomes the top state.
- [x] `SYNC-REFRESH-PILL-IOS-001` Repeat with an engaged iOS list and a web writer.
- [x] `SYNC-REFRESH-PILL-ANDROID-001` Repeat with an engaged Android list and a web
      writer.
- [x] `SYNC-PREVIEW-ENGAGED-WEB-001` Keep one web profile scrolled with its own
      extraction blocked, extract the link on a second profile, sync, and prove the
      title paints in place with no refresh pill (docs/client-queries.md, _the staged
      snapshot rule_).
- [x] `SYNC-PREVIEW-ENGAGED-IOS-001` / `-ANDROID-001` Repeat with an engaged native
      list and a web writer, and prove by bounds that the row above stays put and
      the preview row's top doesn't move while its height changes. The
      `late-previews` render leg can't stand in: its flings page the list, and a
      page change promotes what was held (docs/e2e.md, _the render leg_).
- [x] `SYNC-LOCAL-TOP-001` At native offset zero, add a link and prove through
      bounds/pixels that the newest row is in the viewport rather than merely in
      the accessibility tree.
- [x] `SYNC-CONFLICT-001` Make concurrent offline edits to one link on web and one
      native client, reconnect in a controlled order, and prove the documented
      conflict result on both. Keep the conflict matrix itself at unit level.
- [x] `SYNC-BLOCKED-001` Exercise a real capacity-blocked push and prove the
      client reports a capacity state rather than a generic network failure.
- [x] `SYNC-CURSOR-001` Hold one profile's commit while a second profile saves and
      pushes a link, release it, and prove the first profile still receives that
      link.
- [x] `SYNC-LISTING-001` Sign a profile in while another keeps saving, with its
      first sync's listing paged and held after page one, and prove it receives a
      link that sorted behind the listing as well as one ahead of it.
- [x] `SYNC-RETRY-001` Cut a first sync short after one link is stored, delete
      that link for good from another profile, press Try again, and prove the
      link is gone from the retried profile.
- [x] `SYNC-TABS-001` Hold one tab's upload of an edit while a second tab of the
      same profile edits the link again, prove the second tab's sync waits, and
      read the later edit from an independent profile.

## Phase 5 — data lifecycle

Archive structure, parsers, policy, quota decisions, and cross-platform archive
compatibility remain unit/native-contract responsibilities. E2E covers the file
surface, orchestration, progress/receipt, visible result, and later sync.

- [x] `DATA-DELETE-ALL-WEB-001` Existing: wipe in one tab and prove an already-open
      links tab repaints without reload while system lists remain.
- [x] `DATA-DELETE-ALL-NATIVE-001` Existing: wipe over an already-mounted native
      links route and prove it repaints without relaunch on iOS and Android.
- [x] `DATA-IMPORT-WEB-001` Import a small real Bracemark archive through the web
      file surface, assert the receipt, visible list/tag/link/image, and sync to an
      independent client.
- [x] `DATA-IMPORT-WEB-002` Import one representative interop file and exercise the
      user-visible quota choice/cancel path. Parser-format matrices stay in unit
      tests.
- [x] `DATA-IMPORT-WEB-003` Leave the import view mid-run and reopen it: the run is
      still shown through to its receipt, and no second run can start.
- [x] `DATA-IMPORT-NATIVE-001` Import the small archive through the iOS document
      picker, assert the receipt and visible result, then cold-start.
- [x] `DATA-IMPORT-NATIVE-002` Repeat the system-picker boundary on Android.
- [ ] `DATA-EXPORT-WEB-RELEASE-001` Through a real browser save dialog, create each
      offered export format and verify filename plus receipt. Archive contents are
      verified below E2E.
- [ ] `DATA-EXPORT-NATIVE-RELEASE-001` On iOS and Android, create representative
      exports, prove the OS share surface opens and the receipt matches the run.
- [ ] `DATA-EMPTY-001` Export an empty/fully-filtered library and prove a file is
      still produced with the empty-run receipt.

If a system picker cannot be driven reliably on a supported OS/runtime, keep the
case in the release checklist rather than replacing the picker with an app mock
and calling it E2E.

## Phase 6 — native share surfaces

- [x] `SHARE-ANDROID-001` Launch a real `ACTION_SEND` HTTP URL with a multi-word
      title, choose a list/tags, change the system appearance and back under the
      half-filled sheet, save, close, and observe the link in the already-running
      main app without relaunch.
- [x] `SHARE-ANDROID-002` Start from a killed main app, share and save, then launch
      the app and prove the pending write drains and syncs.
- [x] `SHARE-IOS-001` From Safari's system share sheet, enter the iOS share
      extension, choose a list/tags, save, return to Safari, then foreground the
      main app and prove the outbox drains.
- [x] `SHARE-IOS-002` Share while signed out and prove the extension shows the
      signed-out state without launching the main app.
- [x] `SHARE-IOS-003` With each picker up in the iOS share extension, flick down
      from its list and from its header and prove the sheet stays; then prove the
      same flick dismisses it from the compose screen.
- [x] `SHARE-IOS-004` Open five iOS share extension sheets in one process, closed
      by Save, Close and a swipe down, and prove from the controller's own memory
      marks that each tore down and that none opened higher than the last.
- [x] `SHARE-IOS-005` With an earlier share still in the outbox, prove the next iOS
      share extension sheet offers the list and tag it created, and that the main app
      ends up with one of each.
- [x] `SHARE-IOS-MEMORY-RELEASE-001` (manual, `mobile/RELEASE.md`) On a real
      iPhone running a release build, lap both pickers five times and save,
      proving the extension is never killed at its memory cap — which no
      simulator enforces.
- [x] `SHARE-BOUNDARY-001` On both platforms, cover no-URL and quota states at the
      system boundary. Detailed state-machine permutations remain component tests.
- [x] `SHARE-CREATE-001` On Android, create a list and tag inside the share surface,
      save, and prove the main app receives identical top-level entities exactly
      once. The shared state machine remains component-covered on iOS, whose
      XCTest tree returns to Safari after extension text entry.
- [x] `SHARE-CROSS-CLIENT-001` After a successful share, prove a web profile can
      read the uploaded link without requiring another native edit.
- [x] `SHARE-EXTRACT-ANDROID-001` Start from a killed main app, share a public
      page under a title it does not have, launch the app, and prove the row takes
      the page's own title at the default `saves` mode — the share activity's
      handoff to the main app's extractor.
- [x] `SHARE-EXTRACT-IOS-001` The same journey from Safari. The iOS share
      extension is handed the document's real title, so no row can tell a fetched
      page from an unfetched one; the oracle is that the "links without a preview"
      prompt never comes up for the drained link.

The iOS system-sheet entry gesture must be followed by an assertion on an element
only the share extension renders. A successful tap command is not evidence that
the process boundary was crossed.

## Phase 7 — extraction

Create a deliberately-online, stable public fixture origin with pages for a known
title/image, redirects, missing metadata, and a controlled failure. It must be
reachable by the real extractor without weakening SSRF rules and must contain no
user or production data.

- [ ] `EXTRACT-FIXTURE-001` Establish the public fixture and document ownership,
      cache headers, expected bytes, and availability monitoring. **Deliberately
      not built (2026-09-22):** the cases below use example.com only (a known
      title, and a real 404 for the permanent failure); image, redirect and
      no-metadata proofs stay at unit level. `docs/e2e.md`, _what e2e may not
      assert_, records the trade.
- [x] `EXTRACT-WEB-001` Opt in to server extraction, save the known page, and prove
      its title/image become visible asynchronously. Title only: example.com has
      no image.
- [x] `EXTRACT-WEB-ALL-001` Import a small pending library, run Generate all,
      observe progress settle, and verify representative success/failure rows.
- [x] `EXTRACT-EXT-001` Covered by `EXT-EXTRACT-001`: active-tab extraction from
      the live DOM reaches another client.
- [x] `EXTRACT-NATIVE-001` In saves mode, save the known page and prove Expo's
      device extractor writes the result without calling the server extractor;
      run on iOS and Android.
- [x] `EXTRACT-NATIVE-ALL-001` In all mode, run Generate all on pending imported
      rows and prove completion on iOS and Android.
- [x] `EXTRACT-OFFLINE-001` Make extraction unavailable, prove link saving remains
      successful and pending, restore connectivity, and prove retry can enrich it.
      Web: the extractor is cut at the network boundary while the api stays up.

- [x] `EXTRACT-READ-MODE-WEB-001` Turn on server read mode in the reader, keep a
      copy of a real article with _Include images_, and prove the article and its
      figure draw from the stored blobs, then again after a reload. The article is
      a help page on bracemark.com, not example.com (`docs/e2e.md`, _what e2e may
      not assert_). Admitted to staging; it rests on Free not enforcing its CPU limit (`workers-paid`).
- [x] `CAPTURE-NATIVE-001` On the capture screen, keep a read-mode copy of the
      same article with its image, and prove the reader draws both before and
      after a cold start; iOS and Android. Local only: a native run can't grant
      Plus on staging.

The deliberately-online cases carry the `internet` trait (every stack-backed
case already carries `online`) and are `full`, so they never block a smoke run;
`--omit-trait internet` gives an offline/local run.

## Phase 8 — scale, loading, and offline operation

### Scale and viewport states

- [x] `SCALE-WEB-001` Import the generated 1,000-link archive into a disposable
      account, page beyond the first result set, and prove a known later row becomes
      reachable without duplicate pinned rows.
- [x] `SCALE-IOS-001` Repeat the infinite-scroll boundary on iOS.
- [x] `SCALE-ANDROID-001` Repeat the infinite-scroll boundary on Android.
- [x] `SKELETON-WEB-001` Delay the real initial read/sync boundary and capture the
      painted list/card skeleton plus accessible loading announcement.
- [x] `SKELETON-NATIVE-001` Capture the corresponding real native loading state on
      iOS and Android without replacing the data hook. The first pull of a
      1,000-link library, held by freezing the api; the list bones are not
      holdable natively and stay at component level (`docs/e2e.md`, _scale,
      loading and offline_).
- [x] `VIEWPORT-BULK-001` Enter/exit native bulk mode at a non-zero offset and
      prove the FlashList cells remain painted and the offset remains stable.
- [x] `VIEWPORT-KEYBOARD-001` At representative native editor/search/share
      surfaces, capture the keyboard-present checkpoint and prove focused fields,
      controls, and dismissal gestures remain reachable. The share surface is
      Android-only: the iOS extension's panel leaves the accessibility tree
      while the keyboard is up. The Android drag that dismisses the search
      keyboard used to arrive as a press on a row (4 of 8 runs red). That was
      `input swipe` dropping its moves, not the app, and the runner now drags
      with explicit touch events (`docs/app-drivers.md`, _`input swipe` can
      arrive as a tap_).

### Offline and reconnect

- [x] `OFFLINE-WEB-001` While the page remains open, go offline, read cached data,
      create/edit a link, reconnect, and prove the queue drains with no press and
      another profile receives the queued write.
- [x] `OFFLINE-IOS-001` Repeat local read/write/reconnect on iOS.
- [x] `OFFLINE-ANDROID-001` Repeat local read/write/reconnect on Android.
- [x] `PWA-001` Add a separate production-build PWA target; install/register the
      real service worker, complete one online launch, then cold-launch the app
      shell and cached library with the origin unavailable. Chrome installs
      under automation but never opens the standalone window, so the installed
      cases register the real worker themselves to wait for activation; the app
      registers at sign-in in any display mode (`PWA-004`), and the install
      surfaces are `PWA-RELEASE-001`'s.
- [x] `PWA-002` Create an offline edit in the installed PWA, reconnect, and prove
      it syncs to an independent client.
- [x] `OFFLINE-EXPORT-WEB-001` With the browser offline, export the local
      library from an open Data page, a write made offline included.
- [x] `OFFLINE-API-ERROR-WEB-001` With the api answering 500 and then 404, stay
      signed in, read, write, reload, export, and drain to another profile.
- [x] `SESSION-INVALID-WEB-001` A session revoked from another device wipes the
      open page's store and lands on sign-in; signing back in restores it.
- [x] `PWA-003` With origin and network gone, reach Export in-app and export a
      library including an offline write.
- [x] `PWA-008`–`PWA-011` Update the installed worker to builds that differ
      (`pwa/fixtures/build.ts`): a changed page and a new asset replace the old
      precache; a cold launch after a deploy takes the new worker unasked; a
      build that cannot install leaves the old one working and the fix after it
      takes over; a build whose page runs no script is installed and replaced on
      the browser's own check.
- [x] `PWA-012`/`PWA-013` Launch against an origin that accepts connections and
      never answers, and one that answers 500: both open the installed build
      from the precache (the first within seconds), and an unknown path still
      gets the origin's 404.
- [x] `PWA-014` Sign back in on a page the service worker controls, with the
      app's origin stopped: the key is derived from the precached worker script.
- [ ] `PWA-UPGRADE-001` Install from the **previously released** export, then
      serve the candidate and prove the takeover, the new page with the origin
      gone, and an intact library. Every case above replaces a build with one
      derived from it in the same run (docs/offline-mode.md, _testing_). No
      longer blocked: the first release exists, so its deploy tag is the
      previous build to install from.
- [x] `OFFLINE-EXPORT-IOS-001` / `OFFLINE-EXPORT-ANDROID-001` Save a link with
      the api cut (frozen on iOS, route removed on Android), reach Export in-app,
      and read both links out of the exported file.
- [x] `OFFLINE-API-ERROR-ANDROID-001` With the api route pointed at a stand-in
      answering 500 and then 404, stay signed in, read, write, cold-start,
      export, and drain to a web profile. Android only: the iOS simulator has no
      per-device api route to point elsewhere.
- [x] `BACKGROUND-UPLOAD-ANDROID-001` Save a link with the api route removed, leave
      the app, give the route back and run the app's WorkManager job: a web profile
      reads the link with the app never reopened, and the job is gone. Android only:
      iOS has no job to run.
- [x] `SESSION-INVALID-NATIVE-001` A session revoked from a web profile wipes
      the device's SQLite store on its next request and lands on sign-in; signing
      back in on the same install restores the library.
- [x] `SIGN-OUT-RESIDUE-NATIVE-001` Sign in to an account holding a link and a
      list, export as plain text, sign out, and read every file in the app's
      sandbox: the link's host and path and the list's name are each in a file
      before the sign-out and in none after it.
- [x] `SESSION-UNKNOWN-NATIVE-001` The account's session rows purged from local
      D1: the device pauses sync, keeps its library and a link saved while
      paused, and resumes with the same password.
- [ ] `PWA-RELEASE-001` Install and smoke the PWA through real supported browser
      chrome on the release device/browser matrix. Do not treat display-mode
      emulation alone as installation proof.

A network-fault proxy owned by `e2e` may be introduced if it can delay/drop real
API and extractor traffic without changing product source or weakening security
boundaries. Prefer that over app-only failure switches.

No proxy was needed: every client reaches this Mac's api directly, so the
runner signals the api process instead (`runner/api-pause.ts` — freeze, thaw,
throttle), and Android keeps its `adb reverse` cut.

## Phase 9 — subscriptions and IAP

Per-PR automation uses real local account state and the existing `manual`
entitlement source. It proves application behavior without pretending to be a
store transaction. Provider purchases stay in a separate release lane.

- [x] `IAP-WEB-001` Free account: open the web subscription surface, prove the
      available plan/price/checkout affordance, and exercise cancel/return without
      completing a real payment. The real sandbox transaction and overlay, closed
      twice (the second press re-uses the transaction) and reopened by the
      `?_ptxn=` payment link.
- [x] `IAP-NATIVE-001` Free account: fetch/display store products and open/cancel
      the native purchase sheet on the supported test build, without asserting a
      purchase occurred. **iOS only:** the simulator reaches the App Store sandbox
      catalog signed out; the AVD has no Google account, so Play's half is
      `IAP-PLAY-RELEASE-001`. Found and fixed a cancel reported as an error.
- [x] `IAP-ENTITLEMENT-001` Grant a local manual plan, refresh each client, and
      prove paid gates open consistently in web, browser extension, iOS, and
      Android.
- [x] `IAP-DOWNGRADE-001` Remove/lapse the local entitlement and prove existing
      paid-state data remains readable while gated create affordances close. Web;
      the lapse is the manual row canceled with a past expiry, and a second client
      signing in afterwards reads the nested data too.
- [ ] `IAP-RESTORE-001` Exercise Restore purchases in store sandbox and prove
      verify-before-finish grants the correct account. **Release qualification
      (2026-09-23):** it needs a store account that already holds a purchase,
      which no simulator or emulator here has; checklist in
      `e2e/mobile/RELEASE.md`.
- [ ] `IAP-PADDLE-RELEASE-001` Complete a Paddle sandbox checkout and verify
      checkout, webhook/reconciliation, displayed entitlement, cancellation, and
      trial wording. Checklist: `e2e/web/RELEASE.md`.
- [ ] `IAP-APPLE-RELEASE-001` Complete and restore a StoreKit sandbox purchase on
      an App Store-compatible build; verify server lookup, entitlement, and
      unfinished-transaction replay after a controlled verify failure. Checklist:
      `e2e/mobile/RELEASE.md`.
- [ ] `IAP-PLAY-RELEASE-001` Complete and restore a Play license-tester purchase
      from the required track-installed build; verify entitlement and
      acknowledgement behavior. Checklist: `e2e/mobile/RELEASE.md`.

Never add a test endpoint that directly marks an account paid. The manual grant
is an existing production state; provider-specific truth must come from the
provider sandbox.

## Visual checkpoints

Functional assertions remain authoritative. Screenshots make paint-only defects
reviewable and prove the viewport claims semantic selectors cannot.

- [x] `VISUAL-001` Define named checkpoints for signed-out, empty, populated list,
      populated cards, search, add, edit, bulk mode, settings sections, app lock,
      list lock, delete receipt, and native share states. 26 in
      `e2e/visual.json`, over `VISUAL-APP-001`, `-LOCK-001`, `-SHARE-001`,
      `-FONT-001`.
- [x] `VISUAL-002` Capture light and dark appearances for every checkpoint whose
      color/contrast differs materially. Every non-large-text checkpoint takes
      both, and a dark capture no darker than its light twin fails the run.
- [x] `VISUAL-003` Capture wide and narrow web layouts, plus the canonical iOS and
      Android phone profiles. Add tablet/large-screen coverage only when the
      product supports it. It does now: the iPad and tablet-AVD profiles are
      `e2e:visual:ios:ipad` and `e2e:visual:android:tablet` (docs/e2e.md,
      _narrow and wide_), not yet run on a device.
- [x] `VISUAL-004` Add large-font checkpoints for the highest-risk native forms,
      dialogs, and share surfaces. Thirteen, in `VISUAL-FONT-001`: the first
      five, then advanced search and all seven settings sections with the
      library in them. The fixed-height arithmetic itself is a spec
      (bracemark-expo's `components/ui/line-budget.spec.tsx`); these are for
      what it cannot see.
- [x] `VISUAL-005` Freeze or mask timestamps, progress counters, status chrome,
      random ids, and other unstable regions before considering pixel gating.
- [x] `VISUAL-006` Begin new screenshot comparisons as review-only. Promote a
      checkpoint to a blocking visual assertion only after repeated runs show it
      is deterministic and its failure has a clear owner. Review-only on all
      three profiles, each with an accepted machine-local baseline; none is
      gated yet, and a gate needs an `owner` in the catalog. Promotion — and
      where a shared baseline lives — stays open for CI (`CI-*`).

Do not reuse the published-store screenshot fixture as a visual-test baseline.
It deliberately depends on live public pages and serves a different purpose.

## Desired Nx targets

Keep one `@stxapps/e2e` project and its cross-client ownership. Add explicit
targets rather than a bare `e2e` fan-out that cannot satisfy device/build
prerequisites honestly.

```text
e2e-web
e2e-extension
e2e-pwa
e2e-mobile --platform ios|android --suite smoke|full --device <id>
e2e-contract --platform ios|android --device <id>
e2e-visual --platform web|ios|android [--device <id>] [--accept]
```

Keep all E2E targets uncached. A cached pass after application code changed is
worse than no result.

## CI rollout

Introduce automation in stages so infrastructure failures do not hide product
failures.

### Pull requests

- [ ] `CI-PR-001` Run lint, typecheck, unit/component suites, and native unit
      suites where their platform is available.
- [ ] `CI-PR-002` Run web smoke against a job-owned local stack.
- [ ] `CI-PR-003` Build and run browser-extension smoke in bundled Chromium.
- [ ] `CI-PR-004` For native-affecting changes, run Android smoke.
- [ ] `CI-PR-005` For native-affecting changes, run a small iOS smoke on a macOS
      runner.
- [ ] `CI-PR-006` Upload failure evidence after redaction; never upload run
      credentials.

### Main/nightly

- [ ] `CI-NIGHTLY-001` Run full web and browser-extension suites.
- [ ] `CI-NIGHTLY-002` Run full Android and iOS deterministic suites.
- [ ] `CI-NIGHTLY-003` Run vectors and both contract directions on both native
      platforms.
- [ ] `CI-NIGHTLY-004` Run scale, offline, PWA, and explicitly-online extraction
      cases.
- [ ] `CI-NIGHTLY-005` Publish one summary keyed by case id, platform, attempt,
      duration, and artifact link.

### Release candidate

- [ ] `CI-RELEASE-001` Complete the real-device biometric checks.
- [ ] `CI-RELEASE-002` Complete iOS and Android share-surface checks.
- [ ] `CI-RELEASE-003` Complete Chrome/Firefox browser-extension checks and real
      PWA installation checks.
- [ ] `CI-RELEASE-004` Complete Paddle, App Store, and Play sandbox/provider
      checks.
- [ ] `CI-RELEASE-005` Record device, OS, app build, browser, and provider
      environment beside each result.

## Definition of done for a case

A checkbox above closes only when all of these are true:

- The case states the exclusive real-runtime risk it covers.
- Setup is deterministic and independent of human-modified accounts.
- Controls use stable selectors; user data uses namespaced fixture values.
- Assertions prove the intended boundary: persistence, reactivity, sync,
  viewport, system integration, or provider truth.
- The case fails when its guarded behavior is deliberately broken or bypassed.
- It passes repeatedly without relying on retries or fixed sleeps.
- Failure output identifies the step and retains sufficient evidence.
- The case is assigned to the correct tier and CI/release cadence.
- Relevant permanent design or operational documentation is updated.

## First implementation slice

Do these in order:

1. Finish `BASE-001` through `BASE-006`.
2. Implement `HARNESS-NATIVE-001` through `007` and artifact output.
3. Add the job-owned web smoke workflow for the six existing web cases.
4. Add the browser-extension fixture and `EXT-AUTH-001`, `EXT-SAVE-001`, and
   `EXT-SYNC-002`.
5. Implement the three refresh-pill cases; they cover the highest-value gap
   between unit correctness and mounted viewport behavior.
6. Add search/filter/editor journeys.
7. Add native share, locks, scale/offline, extraction, and lifecycle cases.
8. Add provider and real-hardware release qualification last.

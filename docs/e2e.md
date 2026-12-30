## e2e

Whole-flow tests: a real build, a real browser or device, a whole flow. This is
layer two of the three in [testing.md](./testing.md) — read that first, because
most of the value here comes from knowing what does **not** belong at this layer.
Everything below assumes the push-work-down rule and only argues about what
survives it.

`e2e/` is one Nx project, `@stxapps/e2e`. It is deliberately **not** part of
`npm run test`.

### four client surfaces, plus the stitched contracts

| surface       | driver             | what only it can prove                                                           |
| ------------- | ------------------ | -------------------------------------------------------------------------------- |
| **web**       | `@playwright/test` | Dexie survives a reload, cross-origin sign-out, real Argon2id in a real browser  |
| **extension** | `@playwright/test` | unpacked MV3 profile/session, popup writes, worker restart, web cross-read       |
| **pwa**       | `@playwright/test` | the production export's service worker: offline launches, updates between builds |
| **native**    | Maestro            | real expo-sqlite, secure-store, cold-start session, per-platform navigation      |
| **contract**  | both, stitched     | one password → the same keys → the same blobs, **web ⇄ mobile**                  |
| **vectors**   | Maestro, no stack  | the FROZEN table against real quick-crypto, on device                            |

The third one is the reason this layer exists at all. `web-crypto` and
`expo-crypto` each carry a `contract-vectors.spec.ts`, and those prove both
implementations agree with a frozen table of vectors. What they cannot prove is
the round trip: real Argon2id in a browser → the real api → a real R2 blob → back
out through `react-native-quick-crypto` on a device. `ARGON2_PARAMS` and the
encrypted-blob framing are explicitly frozen cross-platform contracts
(`packages/shared/src/crypto/params.ts`, [local-first-sync.md](./local-first-sync.md)),
and drift in either is **silent** until a user with two devices finds it.

Both directions are run, and they are not redundant: web→mobile proves
expo-crypto can decrypt what web-crypto sealed, mobile→web proves the reverse. A
packing bug on one side only shows up in one of the two.

The **vectors** leg (`runner/vectors.ts` → `mobile/contract/vectors.yaml`) is the
third, and it exists because a round trip has a blind spot that no amount of
running it harder will fix: it proves the two platforms agree with **each other**,
so a param changed on both in one release round-trips perfectly and locks every
existing user out of their own data. That leg pins the frozen bytes themselves,
against the real `react-native-quick-crypto` — the C++ Argon2id/HKDF/AES-GCM that
`@stxapps/expo-crypto`'s jest suite replaces with a Node shim. It drives a
dev-only screen (`/contract-vectors`) rather than asserting through the UI,
because what it needs to compare is bytes, and it needs no account, no api and no
`npm run dev` at all.

The **key change** legs (`runner/key-change.ts`) cross the same boundary with a whole
library ([cryptography.md](./cryptography.md), _rotating the DEK_). In
`CONTRACT-KEY-NATIVE-001` the device makes the change and its app is killed during the
copy (on Android after its first batch; iOS shows Maestro no count to wait for); the next
launch must go on from there and finish with no press, which needs the old key back out of the Keychain or Keystore. The runner slows the
api (`runner/api-pause.ts`) so the kill lands in the middle, and reads `data_moves` to
prove that it did. In
`CONTRACT-KEY-WEB-001` a browser makes the change and copies nothing, and a device with
an empty store finishes it, so native opens the old key that web sealed. Both libraries
hold kept copies, because native re-seals `files/` from file to file, a path nothing
else runs. Both end in a fresh browser that draws a screenshot the device sealed, and
is refused with the old password. Local only: they read D1 and slow the api.

### why `e2e/` and not `apps/bracemark-web-e2e`

Nx's generators default to an `<app>-e2e` sibling. That is wrong here, for four
reasons in descending weight:

- **`apps/` is an enumerated contract.** CLAUDE.md and
  [architecture.md](./architecture.md) list exactly six apps and call them
  properties. Two entries that aren't apps would force a caveat explaining that
  the list doesn't mean what it says.
- **Web e2e is not a bracemark-web artifact.** It drives web + api + extractor
  together, and the contract runs drive web _and_ expo. Filing either inside one
  app's folder misattributes ownership; the contract runs have no single owner at
  all.
- **Cache hygiene.** Anything under `apps/bracemark-web/` is in that project's
  `default` named input, so every e2e edit would bust the web build cache. A
  sibling project doesn't.
- **npm workspaces.** `e2e` is listed in the root `workspaces`, so
  `@playwright/test` is declared in `e2e/package.json` rather than at the root.
  That matches the existing convention: jest is pinned at the root because ten
  projects use it, vitest lives in the two app manifests because only they do.

```
e2e/
  playwright.config.ts    extension.playwright.config.ts    pwa.playwright.config.ts
  global-setup.ts
  cases.json              case ids, tiers, traits, fixtures and artifact contract
  fixtures.json           fixture sizes and deterministic/online URL contract
  visual.json             the named visual checkpoints (_visual checkpoints_)
  visual.playwright.config.ts
  paths.ts                the one answer to where a run writes
  web/                    playwright specs + fixtures
  extension/              unpacked-extension specs, shared driver, release checks
  pwa/                    installed-production-build specs + the origin they own
  visual/                 web visual checkpoint specs + their capture helper
  mobile/flows/           maestro flows, run standalone
  mobile/shots/           maestro flows for the native store captures
  mobile/contract/        maestro legs of a contract run (parameterised)
  runner/                 wrappers, filters, preflights and cross-client orchestration
  seed/                   the dev accounts and their archives — not tests (below)
  shot/                   the published screenshots — not tests either (below)
  .artifacts/             gitignored — traces, reports, run manifests, profiles
  credentials/            gitignored — what `npm run seed:accounts` created
```

### staying out of `npm run test`

`npm run test` means "unit and component, fast, cached". A browser-driving target
has different cache semantics and belongs behind its own name. Three things keep
that true, and the first is the one that will bite:

- **Never put a jest config in `e2e/`.** `@nx/jest/plugin` infers a `test` target
  from its mere presence, and the project would silently join `nx run-many -t test`.
- Specs are named `*.e2e.ts`, never `*.spec.ts` — a second line of defence behind
  the first, and the reason `testMatch` is set explicitly.
- Targets are `e2e-web`, `e2e-extension`, `e2e-pwa`, `e2e-mobile`,
  `e2e-contract`, `e2e-visual`. No target is called `test`.

Inferred from the project's own files, `@stxapps/e2e` gets `typecheck` and `lint`
for free and no `build`. Both are worth having: a stale selector type is a free
catch, and the project is tagged, so the module boundary below is enforced.

**The e2e targets set `cache: false`.** Nx would otherwise key a run on `e2e/`'s
own files, and report a cached pass after an app change that broke the flow —
which is strictly worse than not caching at all.

### the module boundary

`e2e` is tagged `type:e2e` + `platform:agnostic`, with one constraint in
`eslint.config.mjs`: it may depend only on `type:shared`.

The rule behind the rule: **e2e drives the built apps over the wire and the
screen — it is a client of them, never a consumer of their source.** Importing app
or UI internals would let a refactor "fix" a broken flow, which is the one thing
this layer exists to prevent.

`@stxapps/shared` is allowed for **addressing** — the `LinkQuery` URL grammar
([search.md](./search.md)), sync paths — and never for **expectations**. Copy,
crypto and formatting must be spelled out in the spec. A spec that asserted
against `listing-copy.ts` could not catch a copy regression, and the contract runs
must import no crypto at all, because two independent implementations agreeing is
the entire claim. `web/fixtures/links.ts` re-spells `displayUrl`'s rule by hand
for exactly this reason.

### the browser this repo drives

**`@playwright/test`, launching system Chrome for the web app and bundled
Chromium for the browser extension** (or system Edge for it: _the Edge run_,
below). The runner is worth its
dependency for auto-retrying `expect(locator)` assertions, the trace viewer, and
worker fixtures; hand-rolling retry logic is the reinvention this repo's
dependency culture exists to avoid.

What it is _not_ allowed to bring **on its own** is its browser bundle — ~550 MB
into `~/Library/Caches/ms-playwright/`, which no install here populates. That is
what made the original root devDependency `playwright-core` rather than
`playwright`.

**The first sanctioned reason to fetch it deliberately is `bracemark-extension`.**
Google Chrome will not load an unpacked extension from the command line and says
nothing when it declines, so driving the popup needs Playwright's own Chromium
(`npx playwright install chromium`) — see `docs/app-drivers.md`, _driving
bracemark-web_, and the extension section of `.claude/skills/verify/SKILL.md`.

Exactly two entrypoints use it: the `e2e-extension` functional target and
`shot/extension.ts`, the store-screenshot leg (_the published screenshots_,
below). Every web-app spec still goes through `CHROME_PATH` on a Chrome run (the
second download, Playwright's Firefox, is _firefox_ below). The browser
extension is the exception because its subject is the unpacked build, which
system Chrome cannot load from command-line flags at all.

**No suppression is needed to keep it that way, and none is configured.** At
1.62.1 none of `@playwright/test`, `playwright`, or `playwright-core` declares an
`install`/`postinstall` hook — the browsers come only from an explicit
`npx playwright install`, which nothing here runs. npm's own record of this is
`hasInstallScript` in `package-lock.json`: sixteen packages in this tree carry it
(`sharp`, `esbuild`, `workerd`, `@swc/core`, …) and none of the three Playwright
entries is among them.

This was not always obvious. A root `.npmrc` carrying
`playwright_skip_browser_download=1` lived here briefly, on the belief that the
hook existed and had to be silenced. It never suppressed anything — the empty
browser cache that seemed to confirm it was empty for the simpler reason — and it
cost two `npm warn Unknown … config` lines on **every** npm command in the
workspace (one for the file, one more because npm re-exports the key into the
environment of each nested `npm run` that `nx` spawns). It is gone. Do not
reintroduce it, or its `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`-from-`.zshenv`
variant, without first confirming there is a hook to suppress.

`@playwright/test` is pinned `^1.62.1`, so a future minor could in principle bring
a download hook back. The tell used to be `~/Library/Caches/ms-playwright/`
appearing at all; it no longer is, because the extension exception above puts a
browser there on purpose. `hasInstallScript` in the lockfile diff is the check
that still means something — a populated cache does not.

Because it borrows the system browser it is pinned against whatever Chrome is
installed, and Chrome auto-updates. Expect an occasional bump when a new Chrome
breaks a protocol assumption; `E2E_CHROME_PATH` overrides the location, and
`/Applications/Chromium.app` works the same way.

#### firefox

**The second sanctioned download is Playwright's Firefox**
(`npx playwright install firefox`), for `e2e-web:firefox`,
`e2e-web:firefox:staging` and `e2e-extension:firefox` (_the Firefox
browser-extension target_, below). It cannot be the system Firefox: Playwright drives
Firefox through its own patched build (the Juggler protocol), and a stock
Firefox from `/Applications` does not speak it. So the version under test is the
one this Playwright release pins (`firefox-1538`, Firefox 153 at 1.62.1), and it
moves when Playwright does — not when the user's Firefox updates.

`E2E_BROWSER` picks the engine once per process (`runner/browser.ts`), the way
`E2E_ENVIRONMENT` picks the tier, and the two compose: `e2e-web:firefox:staging`
is Firefox against dryrunbase.com. Two places read it — `launchApp` for every
signed-in context, and `playwright.config.ts` for the default `page` the
anonymous staging checks use — so a spec never names a browser.

**Firefox runs a subset, by registry admission.** A web case's `browsers` field
(_cases, suites and fixtures_, below) lists the engines it runs on; omitted means
Chrome only, and every Firefox case also runs on Chrome but one:
`DATA-ROUNDTRIP-WEB-002`, the backup round trip, whose subject Chrome's native
save dialog puts out of a driver's reach. Running all of `web/`
twice would roughly double the longest run to re-prove React and Dexie logic that
does not depend on the engine. What is admitted is what Gecko does its own way:

- **Crypto and the session** — Argon2id's wasm in a `blob:`-started worker, and
  a non-extractable `CryptoKey` kept in IndexedDB across a reload
  (`WEB-ACCOUNT-001`, `LOCK-APP-001`).
- **IndexedDB lifecycle** — the sign-out and delete-account wipes, a second
  account's database on one profile, and the `versionchange`/`blocked`
  handshake between an old tab and a newer build (`WEB-ACCOUNT-002`,
  `ACCOUNT-DELETE-001`, `WEB-ACCOUNT-004`, `VERSION-SKEW-WEB-001`/`-002`).
- **Cross-tab coordination** — two tabs' syncs serialized (`SYNC-TABS-001`).
- **The read edge** — Dexie writes under `liveQuery`, and virtual scrolling,
  paging and range selection on Gecko's scroll metrics (`WEB-LINK-001`,
  `SCALE-WEB-001`, `BULK-001`).
- **Pointer drag** — the list tree's reorder and reparent (`TAXONOMY-DND-001`).
- **Files** — import through the file input, zip reading and image blobs
  (`DATA-IMPORT-WEB-001`), export through the download fallback Firefox always
  takes, since it has no `showSaveFilePicker` (`OFFLINE-EXPORT-WEB-001`), and the
  export round trip in every format (`DATA-ROUNDTRIP-WEB-001`/`-002`, _what e2e
  may not assert_, below).
- **Offline** — `navigator.onLine` and a failed cycle (`OFFLINE-WEB-001`).
- **The deployed CSP, on staging** — Firefox enforces `worker-src`, `blob:` and
  `'wasm-unsafe-eval'` by its own rules, so a policy that passes Chrome can still
  refuse Argon2 or the converter's worker in Firefox. The refusal cases
  (`STAGING-CSP-001`/`-002`/`-003`/`-005`) and every staging-admitted journey
  above run under it, with the violation guard on.

Left on Chrome by necessity: `BULK-COPY-001` (Playwright cannot grant Firefox
`clipboard-read`), `STAGING-CSP-004` (it asks Chrome's DevTools protocol for the
manifest) and every other CDP-driven path, the PWA target (Playwright supports
service workers in Chromium only), and the browser extension's popup, sign-in and
sync, whose Firefox build remains `EXT-RELEASE-002`'s manual check — only its page
scripts have an automated Firefox case (_the Firefox browser-extension target_,
below). Admit another case by adding `firefox`
to its `browsers` and running it on both engines; the rule is the one above —
something Gecko does differently has to be on the path.

**⚠ A Firefox that never starts.** Sometimes headless Firefox launches, prints
`Juggler listening to the pipe`, and then never finishes starting. Its stderr
carries `RenderCompositorSWGL failed mapping default framebuffer, no dt`, and its
profile keeps `.startup-incomplete`. The software compositor had no surface for
the first frame, so the browser window never paints. Firefox runs its delayed
startup (`browser-init.js`) only after that first `MozAfterPaint`. Juggler answers
Playwright's `Browser.enable` only after `browser-idle-startup-tasks-finished`.
So `launchPersistentContext` hangs. It shows as a case timing out at 90s with one
`launchPersistentContext` in its trace and no other call, or as a
`browserType.launchPersistentContext: Timeout 180000ms exceeded`.

This is Gecko's bug, not ours. It is the hang tracked in Mozilla bug 1693011
(headless with software rendering). In the run that exposed it, it hit two
launches in one run (2026-11-25, Firefox 153, macOS 26). Both came while the
machine was under memory pressure, with swap in use. Twenty quiet launches did
not reproduce it, and neither did thirty-two under full CPU load. A healthy launch
takes about 1.5s, and about 5s on a loaded machine.

So `launchApp` (`web/fixtures/launch.ts`) bounds every Firefox launch at 30s.
After a timeout it relaunches once on a fresh profile, and it writes a `Firefox
did not finish starting` line to the log. Playwright kills the stalled process
when the launch times out. Like the driver-loss rerun (_artifacts and retries_, below), this
does not retry a verdict, because the first attempt never reached the app. A
second stall in a row still fails the case. Do not drop the bound to make the
relaunch "cleaner". Without it, the 90s test budget runs out first, and the case
fails with no relaunch at all.

#### the browser extension functional target

`e2e-extension` builds the development Chrome MV3 bundle (`e2e-extension:staging`
builds the staging one — _deployed staging and mobile Release builds_, below),
refuses it unless its manifest grant and scripts name the run's own api and web
origins and no other tier's (`runner/extension-bundle.ts`), copies it under the
run's artifact directory, adds `tabs` to that copy, and launches it in a fresh
persistent headed bundled-Chromium profile per case. Headed is required because
this runtime does not register the unpacked MV3 worker in its default headless
mode. The target runs one worker: every case already pairs that browser with a
system-Chrome account client, and two simultaneous pairs stalled both auth
ceremonies in measurement. The copy matters twice: the store
manifest remains unchanged, and the profile preserves the origin-bound,
non-extractable encryption key across popup and browser restarts. Each case also
owns a disposable account; the sync cases use an independent system-Chrome web
profile as the other client.

The `tabs` addition lets popup.html run as an attachable tab and still read the
real active page behind it. It is not a substitute for the shipped manifest's
toolbar-created `activeTab` grant. `EXT-EXTRACT-001` and `EXT-EXTRACT-002` share
a second copy with one additional host permission — only the local web origin — so
the background can inject the title/image collector into their controlled page
(`-002` moves that page in place first and checks the save takes the new
address's tags: docs/link-extraction-keep.md, _⚠ a page moved in place_). `EXT-KEEP-001` stages a
third copy, with `<all_urls>`: its screenshot is `captureVisibleTab`, which Chrome
allows only with `<all_urls>` or an `activeTab` grant — a page can frame other
origins, so a host permission on the page's own origin is refused, and the popup
says "Couldn’t keep a copy" while read mode, an injected script, is kept fine
(measured 2026-11-16). The case turns the controlled page into an article, saves it
on Plus (the save asks for read mode by itself), taps _Screenshot_, and opens both
copies in a separate web profile's reader — the only case where a kept copy is
taken rather than imported. The run manifest
records all three copies' differences and `activeTabToolbarGrantProven: false`.
`EXT-RELEASE-001` in `e2e/extension/RELEASE.md` owns the real Chrome-toolbar
boundary; the Firefox production-build smoke, the Edge check
(`EXT-RELEASE-003`) and the Safari check (`EXT-RELEASE-004`, through the Mac app,
which no automated run reaches) are beside it.

#### the Firefox browser-extension target

`e2e-extension:firefox` (`npm run e2e:extension:firefox`) runs the
browser-extension cases only Firefox can answer: an entry with `browsers:
["firefox"]`, which the registry allows on the extension surface as that one value
(a case is one harness or the other, never both). Playwright loads no extension
into Firefox, so it does not share the popup harness above. Each case launches
**Playwright's pinned Firefox** (the sanctioned download, _firefox_, above), headless,
with Marionette — Firefox's own remote protocol, so no other driver — in a fresh
profile, installs a small probe extension (`extension/firefox/probe/`) as a
temporary add-on, and lets it inject the **Firefox production build's own**
scripts into pages the case serves from `127.0.0.1` (`extension/firefox/fixture.ts`).
So it needs no stack, no account and no `npm run dev`, takes seconds, and is
local-only by construction; the runner refuses staging.

`EXT-EXTRACT-003` is the first: the title/image collector (`page-meta.js`) on a page
read as it stands, and on one that moved in place by `pushState` and has to be read
again from its own address, with the page's cookie. It exists because Firefox runs
that file as a content script, where DOM objects behave unlike Chrome's or jsdom's:
a spread of a `URLSearchParams` iterator threw there on every page, so every Firefox
save arrived with no title or image while every spec and Chrome case passed
(docs/link-extraction-keep.md, _⚠ a page moved in place_). Reverting that fix fails
the case with Firefox's own "entries() is not iterable". Two traps met building
it, both silent: a new tab is `about:blank` and already `complete` before it
loads, so an injection that waits only for `complete` lands in the blank page
("Missing host permission for the tab"); and the probe's origin placeholder appears
twice in its source, so a single `replace` left the code pointing nowhere and the
probe never reported. Add a case here for anything else the browser extension
injects or runs that Firefox could do differently: `read-mode.js` is the obvious
next one.

`EXT-SIGN-OUT-001` signs out through the options page and checks both an
already-open popup and a popup opened after a browser-profile restart. The
options dialog must disappear and the session must remain absent across that
restart.

Popup and background remain real extension contexts. The worker-restart case
stops the installed MV3 service-worker version through CDP, observes its stopped
state, then uses the popup's public Sync request to wake it back to running and
observes the pulled link through the live popup. There is no app source import,
storage-state shortcut, or test-only message.

#### the Edge run

`e2e-extension:edge` (`npm run e2e:extension:edge`) runs the same Chromium
cases as `e2e-extension`, in the system Microsoft Edge (`EDGE_PATH` in
`web/fixtures/env.ts`, overridden by `E2E_EDGE_PATH`) instead of Playwright's
bundled Chromium. The runner sets `E2E_EXTENSION_BROWSER=edge`, and
`launchExtensionProfile` passes Edge as the `executablePath`. Nothing else
changes: the same build, the same staged copies, and the same system-Chrome web
client for the sync cases. The run manifest records `browser.name: "edge"` and
Edge's version, and the run id carries `-edge`. The first run, on Edge 158 on
2026-11-26, passed all thirteen cases in 1.9 minutes, `EXT-BOUNDARY-001`'s
`chrome://extensions/` included.

It is a release check, not a per-change one. Run it before an Edge Add-ons
submission, and when Edge's major version moves; it is step 1 of
`EXT-RELEASE-003` in `e2e/extension/RELEASE.md`, whose other steps are the Edge
toolbar and the package the store delivers. The registry does not name Edge: Edge
Add-ons takes the Chrome package unchanged, so every Chromium case is an Edge case,
and `browsers` stays a choice between harnesses (Chromium or Firefox), not between
Chromium brands.

**Why the system Edge works when the system Chrome does not.** Google removed
`--load-extension` from branded Chrome builds in Chrome 137. Edge is a branded
build too, but it still honours the switch, measured on Edge 158 on 2026-11-26.
Headed and headless both registered the MV3 worker, though the fixture stays
headed for both browsers. Microsoft has announced nothing either way, so Edge could
drop the switch in any release, and the failure would be quiet: Edge launches, and
no service worker appears. On Edge that symptom means the switch is gone, not that
the run is broken. The fallback is the manual load in `EXT-RELEASE-003`.

**What it cannot see.** The toolbar's `activeTab` grant (the harness's `tabs`
copy stands in for it, as on Chromium); Windows, where most Edge users are,
since this Mac runs only Edge for macOS; and enhanced security mode, which turns
off the JIT on sites a user rarely visits and runs WebAssembly in an interpreter.
That mode is off in a fresh profile and has not been measured against Argon2id
sign-in.

#### the PWA target

`e2e-pwa` runs a controlled local bracemark-web **production** build. The
staging web target also runs production output, but this target owns its origin
and can replace builds or take the server away: the serwist service worker (`src/sw.ts` — the
precache, a network-only rule for cross-origin requests, then `@serwist/next`'s
`defaultCache`) is built by `serwist build`
after `next build` and is disabled outright in development
(`SerwistProvider disable`), so local `e2e-web` cases never meet it. Staging cases do run with the deployed
worker, but do not own the CDN or its update schedule. What the
worker must and must not do, and the cases it still needs, is
[offline-mode.md](./offline-mode.md).

`runner/pwa.ts` builds `nx build @stxapps/bracemark-web -c development` — a
production-mode build of `.env.development`'s origins, through the same
`envFile` mechanism `staging` uses ([env-files.md](./env-files.md)) — copies
`out/` into the run directory at once, and refuses the copy unless it has a
`sw.js` and a bundle that names the local api and neither deployed one. The
spec then serves that copy ITSELF (`pwa/fixtures/origin.ts`, the same file
mapping `nx start` does), because "the origin is unavailable" has to be a
refused connection the case can cause and undo between two steps. The origin is
`localhost:3001`: `:3000` is the dev server's during every other run, and
`:3001` is the other origin the development api's `CORS_ORIGINS` allows. The
preflight requires the port free — the marketing site's dev server also wants it.

⚠ **That build runs beside a live `next dev`, and its Nx outputs must not
include `.next/dev`.** Next 16 keeps the dev server's whole state there —
`.next/dev/cache/turbopack` included — apart from what `next build` writes,
which is what lets the two share a checkout. The `build` target's outputs are
therefore `.next/!(cache|dev)` in both Next apps' `package.json`. They were
`.next/!(cache)`, which swept the dev directory into every cache entry (507 MB
of it) and, on a cache **hit**, had Nx restore that stale copy over the one the
running server was using. Nothing failed in the run that did it: `e2e-pwa`
passed, and afterwards the dev server answered every route with a bare 500 and
logged `Failed to restore task data (corrupted database or bug)` /
`Unable to open static sorted file`. A cache miss does no harm, so the first
run after a source change was fine and the next one was not. Recovery is to
stop the server and remove `apps/bracemark-web/.next/dev`.

⚠ **Chrome installs the app under automation but never opens its standalone
window, and nothing fails when it doesn't.** CDP `PWA.install` is real — it
applies Chrome's installability checks and refuses a wrong manifest id — but a
`PWA.launch`-ed app still reports `display-mode: browser` (measured, Chrome 153),
and Chrome ignores `display-mode` in media emulation. That no longer matters to
registration — bracemark-web registers its worker after sign-in in any display
mode (`inner-layout.tsx`; `PWA-004` proves it in a plain tab) — so the installed
cases' own registration only makes them wait for activation before going
offline. The run manifest records `standaloneWindowProven: false`;
`PWA-RELEASE-001` (`web/RELEASE.md`) owns the real install surfaces. Emulating
the display mode would not be installation proof even if it worked.

⚠ **`offline: true` does not take the network away from the service worker,
and nothing fails when it doesn't.** Chromium's offline emulation covers the
page, not fetches the worker makes itself, and the worker re-fetches every
cross-origin request (its network-only rule). Measured: an "offline" page's
`GET /v1/auth/session` reached the local api through its worker. So
`pwa/fixtures/pwa.ts`'s `openProfile({ offline: true })` also aborts every
request leaving the app's origin — context routing does reach worker requests —
and `restoreNetwork()` undoes both. Before that, "the api is gone" in
`PWA-002`/`003` was not actually true. Keep it in any new offline case.

What the cases prove, on a profile that is closed and reopened (a cold
launch — `pwa/fixtures/pwa.ts` keeps the profile where `launch.ts` deletes it):
`PWA-001`, that with the origin stopped and the browser offline the document
comes from the worker (`response.fromServiceWorker()`), the library comes back
from IndexedDB, and an in-app view change still works; `PWA-002`, that a link
and an edit made there are queued, reported as a failed cycle, and reach an
independent profile once origin and network return; `PWA-003`, that with both
still gone the menu's Settings link and the section list's Data link — client
route changes whose payloads only the worker can supply — reach Export, and a
plain-text export carries the synced link and one written offline, with the
device clock two years ahead (no client clock may end a session,
[sessions.md](./sessions.md)); `PWA-004`, that a plain tab registers the worker
at sign-in and, offline, reaches a Settings section it never opened online —
from the precache, since the case asserts no runtime entry for it; `PWA-005`,
that no cache the origin owns holds a cross-origin key after a full session, that
no runtime cache holds a query-keyed one before sign-out or after, and that
sign-out keeps the worker; `PWA-006`, that
a never-visited query URL loads cold and offline; `PWA-007`, that a new worker
(the staged export with a changed `sw.js`, served from a copy) takes over two
open tabs, both show the "updated, reload" pill, the untouched one keeps working,
and Reload lands on the new worker; `PWA-008`–`011`, the same handover between
builds that **differ** (below); `PWA-012`, that a launch against an origin which
accepts connections and never answers opens from the precache within seconds;
`PWA-013`, that an origin answering 500 opens from the precache too, while an
unknown path still gets the origin's 404; `PWA-014`, that signing back in on a
page the service worker controls derives its key from the precached worker script
([offline-mode.md](./offline-mode.md), _a web worker's script_). Cut the worker's caching
(`precacheEntries` AND `runtimeCaching` emptied) and `PWA-001` fails at the
worker assertion. Emptying the precache alone does NOT fail it — the online
launch the case makes first leaves `defaultCache` holding the document and its
chunks — so the claim is "the worker brings it back", not "the precache does".

**The update cases deploy derived builds, and read the worker with the origin
stopped.** The run stages one real export, so `pwa/fixtures/build.ts` makes a
later build out of it by changing what a deploy changes: a page (`/links`,
marked, with a new revision), a new content-addressed asset, the build stamp
(`/build.json` and that page's `<html data-build>`, which the update pill
compares), and the worker script naming them. Every build is derived from the pristine export, never from
the last one deployed. `PWA-008` proves the new worker replaces the changed page
and deletes the old copy; `PWA-009`, that a cold launch after a deploy takes the
new worker with nothing asking; `PWA-010`, that a build whose precache names a
missing file never takes over, leaves the old build working, and is followed by
the fix; `PWA-011`, that a build whose page has no script at all is installed
and then replaced on the browser's own check. Five things about writing one:

- ⚠ **A document says which build the WORKER holds only when the origin is
  stopped, and nothing fails when you forget.** The worker hands a navigation
  the network's copy whenever the origin answers ([offline-mode.md](./offline-mode.md),
  _what answers a navigation_), so with the origin up a marker in the page proves
  the deploy happened and nothing about the worker. The first draft of `PWA-009`
  asserted the launch after a deploy was still the old build and failed on
  exactly that. Stop the origin first, or read the precache
  (`precachedRevisions`).
- ⚠ **Do not wait for a worker event.** Chrome checks for an update by itself
  about a second after a navigation, and a check the case asks for is merged
  with one already in flight — so an `updatefound` listener attached by the case
  can miss its event and hang until the timeout. `requestUpdateCheck` returns
  nothing on purpose; read the outcome from state: `precachedRevisions` for a
  worker that activated, `StaticOrigin.answered(path)` — the origin's own log of
  what it served — for an install that met a 404.
- **A failed install is followed by a relaunch.** It hangs rather than fails
  ([offline-mode.md](./offline-mode.md), _a failed install hangs_): the stuck
  worker stays `installing` for five minutes, and a check made meanwhile
  installs nothing. `PWA-010` closes the profile and reopens it to meet the
  fixed build.

- ⚠ **The explicit registration has to match the app's, type included.** The
  installed cases register the worker themselves to wait for activation
  (`installAndRegister`). The app registers `/sw.js` as a **module** worker; a
  bare `register('/sw.js')` asks for a classic one, which the browser treats as
  a different worker and installs a second time, replacing the app's a moment
  after it activated. Every installed case ran a worker type production never
  runs, and a page load issued in that moment never completed — handed to the
  first worker just as it was discarded (measured: no fetch event reached either
  worker, 40 seconds on). Nothing failed on either count; the cases escaped the
  hang only because each saves a link and syncs before its first page load.
- ⚠ **"The origin is unavailable" has three shapes, and `stop()` is only one.**
  `StaticOrigin.stop()` refuses connections, which fails at once — so a case
  built on it opens instantly whether or not the worker has a navigation
  timeout, and cannot tell. `respond('stall')` accepts every connection and
  never answers (`PWA-012`), which is the shape that leaves a browser waiting;
  `respond(500)` answers every request with that status (`PWA-013`). Pick the
  shape the claim is about.

These are not two `next build`s: the chunk graph is the staged export's
throughout. The pair that matters most — the previously **released** build
against the candidate — is not exercised yet. It could not exist before the
first release, and it can now (`PWA-UPGRADE-001`, `e2e/NEXT.md`).

#### the fixture constraint — read this before touching `web/fixtures/`

**The standard Playwright auth fixture cannot work in this app.** The session
lives in IndexedDB (`bracemark-session`) and holds a **non-extractable
`CryptoKey`** — deliberately, so an XSS can use the key but never exfiltrate it
(`packages/web-react/src/data/session-store.ts`, [account.md](./account.md)).
Playwright's `storageState` serialises to JSON; a non-extractable CryptoKey is
structured-cloneable but not JSON-serialisable. So "sign in once, replay
storageState into every test" is out — and it fails by handing you a _signed-out
page_, not by erroring.

What works is a real on-disk profile: `launchPersistentContext` keeps IndexedDB
and the key comes back still non-extractable. **The unit of reuse is a browser
profile, not a state blob.** Hence:

- the context is **worker-scoped**, and the account is created through the real UI
  once per worker;
- two workers, because each pays one Argon2id derivation (64 MiB, t=3) at setup;
- every test in a worker **shares one account and one accumulating data set**.
  Namespace anything you create with `unique()` (`web/fixtures/data.ts`, which the
  runners share so their `.invalid` URLs have the same shape a spec's do), never
  assert on a global count,
  and never sign out — `account.e2e.ts`'s sign-out test buys its own isolated app
  via `launchApp` for exactly that reason. That spec creates a list and signs out
  from **it**, not from bare `/links`: the teardown race it guards only reproduces
  on a user list, since the default selection is a system list that can never look
  deleted ([data-lifecycle.md](./data-lifecycle.md), _the sign-out teardown_).

Do **not** speed setup up by weakening `ARGON2_PARAMS`. They are a frozen
cross-platform contract, and a run that derived with different numbers would stop
testing derivation at all.

Two smaller findings from making this work, both of which look like bugs in your
code when you hit them:

- **Playwright already instruments a persistent context.** `use.trace` /
  `use.screenshot` apply to it, and starting tracing by hand in a fixture fails
  with `Tracing has been already started`.
- **The empty destructuring pattern `async ({}, use)` is required**, not stylistic
  — Playwright parses the signature for fixture dependencies and rejects a plain
  identifier. It trips `no-empty-pattern`, so those two sites carry a scoped
  eslint disable.

#### what e2e may not assert

**Extracted titles.** bracemark-extractor's SSRF guard blocks `localhost`,
`*.localhost`, `.local` and every private/reserved IP, and states outright that it
allowlists nothing (`apps/bracemark-extractor/src/lib/ssrf.ts`,
[link-extraction.md](./link-extraction.md)). A local fixture server is therefore
unreachable **by design**, and weakening that guard to serve a test would trade
the app's real security boundary for convenience.

So specs add links at `https://…invalid/…` — the reserved TLD, guaranteed not to
resolve — extraction fails, and the row keeps its URL fallback, which is stable
and assertable. **Assert on what the user typed, never on what was extracted.**
Extraction has five vitest specs against the real `HTMLRewriter`; that is the
right layer for it.

**The exception is the `internet` cases, and it is narrow on purpose.** The
`EXTRACT-*` cases (Phase 7) do assert an extracted title — and so does the
`SHARE-EXTRACT-*` pair, whose subject is the page fetch a share is owed — and
they get it from
one real public origin: `example.com`, IANA's reserved documentation domain —
the `onlineExtraction` table in [`e2e/fixtures.json`](../e2e/fixtures.json), read
by `e2e/web/fixtures/extraction.ts`, which both runners use. A run-scoped `?e2e=`
query keeps each saved URL unique (the origin ignores it), and any other path on
the origin answers a real **404**, which `verdictForStatus` settles as
`permanent` — so the one host gives a known title AND a controlled permanent
failure, and a `.invalid` URL still supplies the transient one.

It is a host we do not own, which bounds the claim. It has no `og:image` and never
redirects, so **the preview image, redirect handling and a no-metadata page are
not proved end to end** — they stay in the extractor's and expo-react's unit
specs. A fixture origin of our own (a small Worker with pages for each) was
proposed and deliberately not built: it would add a public deployment to own,
monitor and keep honest; `EXTRACT-FIXTURE-001` in `e2e/NEXT.md` stays open as the
record of that choice. Nothing weakens the SSRF guard either way.

**A kept read-mode copy is the one claim example.com can't carry**, and it gets
an origin we already own instead of a new one. example.com's 577 bytes are not
an article — Readability answers `not-an-article` — so `EXTRACT-READ-MODE-WEB-001`
and `CAPTURE-NATIVE-001` read **a help page on the production marketing site**,
`bracemark.com/docs/create-an-account` (`bracemark-article-page` in
`fixtures.json`): already public, already monitored as the site, allowed by its
robots.txt — which matters, because read mode honours robots.txt and the title
fetch doesn't — and an article with one figure, so the image pack is proved
too. Two things it can't be swapped for: **staging's own marketing site**, which
answers `Disallow: /` and so settles every page `robots-disallowed`; and a local
page, which the SSRF guard refuses. The page is product copy and gets edited, so
the cases pin a section heading and the figure count and nothing else, and the
`.mdx` carries a comment naming them — change either and change `fixtures.json`
in the same edit. A deploy of the marketing site can therefore turn these red,
which is the cost of a page that is ours.

Those cases carry the **`internet`** trait, and it is not `online`: every
stack-backed case already carries `online`, so only `--omit-trait internet`
yields a run with no third-party dependency. A red `internet` case whose
`fetch` to example.com itself failed is an availability fact, not a product one —
`curl -sI https://example.com/` settles which before anything else is read.

**The export round trip — what may not be asserted about it.** Three things
kept export ⇄ import out of this layer, and two of them still hold.

- **A whole-library comparison.** `e2e` may depend on `type:shared` alone and
  drives the apps over the wire, so it cannot call the orchestrators, and
  comparing two libraries entity-by-entity through the DOM is the worst
  available oracle.
- **A golden file, or any assertion of what a format drops.** The interop
  formats are lossy BY DESIGN ([data-lifecycle.md](./data-lifecycle.md)), so a
  file-to-file comparison — or a check that the app's HTML has no note, or that
  no pin crosses — would encode today's lossiness as the contract.
- **A stubbed save dialog.** `exportAllData` claims the backup's destination
  through `window.showSaveFilePicker`, which system Chrome implements — a
  **native dialog Playwright has no API for**. Stubbing it with `addInitScript`
  would leave the browser proving nothing about the save path, the only part the
  browser could prove. This one no longer blocks the case: **Firefox has no
  `showSaveFilePicker`**, so its backup takes the real `downloadBlob` path every
  Firefox user takes — a product path, not a stub (_firefox_, above).

So the round trip runs (`web/export-round-trip.e2e.ts`), narrowly. One seeded
row carries every field some format promises — nested list, two tags, custom
title, note, image, pin — beside a plain row and a trashed one. Each format is
exported through the real download, its file name and receipt checked, and the
file imported into a **fresh account**: a restore onto a new device, and the
only shape that tests what the file carries, since importing back into the
source dedupes everything. Then that format's promises are read off the one
row, and nothing it drops is asserted. Trash is the exception, because leaving
it out of the interop formats IS the promise, printed beside the options.
`DATA-ROUNDTRIP-WEB-001` takes HTML, CSV and plain text on both engines, since
they download everywhere; `DATA-ROUNDTRIP-WEB-002` takes the backup on Firefox
only — every field back, the trashed link in Trash — and re-imports it into its
source, where skip-existing-by-path must write nothing. Both were checked
against a deliberately broken app: a backup that dropped Trash failed `-002` on
its restore receipt, and a CSV with the note column blanked failed `-001` on the
note. Chrome's native dialog is the one export path left to a person
(`DATA-EXPORT-WEB-RELEASE-001`, `e2e/web/RELEASE.md`).

The archive's internals stay at the unit layer, with a real zip container in
both packages' `data/export-import.spec.ts` and golden cross-platform archives
in `shared` ([testing.md](./testing.md), _the ported pair_). The plain-text
export is also driven for a narrower claim — that the local library leaves the
device with the server gone (_scale, loading and offline_, below) — and asserts
only the URLs it must contain and the receipt's this-device's-copy warning.

**A real Paddle purchase.** Every paid state is reachable without one — the seed
writes a `manual` purchase row straight into D1 (_seeding a dev account_ below),
which is a real product state rather than a test hook. What a checkout run would
add on top of that is Paddle's overlay: a third-party iframe on `*.paddle.com`
whose DOM is not ours and changes without notice, a sandbox card, possibly a 3DS
step, and then a wait of seconds to minutes for the webhook that actually flips
the plan. Worse, it is not idempotent — a green run leaves a live sandbox
subscription behind, and the next run's `already_subscribed` 409
([iap.md](./iap.md), _checkout_) refuses to start, so the spec would have to
cancel through Paddle's API in teardown to be runnable twice. The half of that
flow that CAN go wrong silently is config rather than UI, and it is checked
without a browser by `npm run check:paddle`; the delivery half is a manual
release check ([iap.md](./iap.md), _exercising Paddle locally_,
`IAP-PADDLE-RELEASE-001`). `IAP-WEB-001` goes exactly as far as a payment
does not: it creates the real sandbox transaction, opens the real overlay, and
closes it (_subscriptions_, below).

**The iOS share extension's memory cap.** The failure is real and silent — iOS
kills an app extension at a per-process cap and the sheet is simply gone
([share-sheet.md](./share-sheet.md), _almost no memory to spare_) — and no case
here can hold it, for three reasons that do not reduce to one. **The simulator
enforces no cap**, so nothing a flow does there can be killed. **A footprint
budget on the build these flows drive is noise**: the dev build's first picker
adds anywhere from 3 to 10 MiB from run to run and a second lap through both adds
another 4, against the ~14 MiB the one known regression cost (`footprint` on the
simulator's process, iOS 26.5). **And the build whose numbers hold still is one
this target cannot launch** — a release build repeats to within 0.2 MiB with a
picker up, but every flow starts through the dev-client link. So it is a
measurement and a release check, not a case: the numbers and how to take them are
in share-sheet.md, and the cap itself is `SHARE-IOS-MEMORY-RELEASE-001`
(`e2e/mobile/RELEASE.md`), on a phone, where it exists. A case that asserted
"under N MiB" on the simulator would go red on a Metro change and stay green
through the regression it was written for.

**Keyboard dismissal.** The flows reach for Maestro's `hideKeyboard`, which is a
**native** command — it puts the keyboard away without touching the app's own
affordances. ⚠ **Not on the auth screen on iOS** (sign-in, recovery, `/resume`):
there the flows go through `subflows/dismiss-keyboard.yaml`, which taps the
heading (`auth-screen-title`) on iOS and keeps `hideKeyboard` on Android. On
iOS, Maestro 2.8.0's `hideKeyboard` is a press-and-drag on the MIDDLE OF THE
SCREEN — a 27pt flick in 50ms, then a sideways one if the keyboard is still up
— and on the auth screen the middle is a form field. From SDK 58 that flick
drops the keyboard and then focuses the field it started on, so every iPhone
sign-in failed as "Couldn't hide the keyboard" (2026-12-15; the subflow's
header has the measurements). The same middle-of-the-screen press is why the
two add-link flows no longer use it: the add panel's middle is its backdrop, so
the step closed the surface mid-form and the run failed on a Save button that was no longer
there (docs/soft-keyboard.md, _the add panel_). **On Android it is a BACK press**
— `input keyevent 4`, sent whether or not a keyboard is up — so wherever the
field has already blurred, it reaches the app instead and the topmost
`BackHandler` answers it. `shots/store.yaml`'s search step lost its search UI
that way, one line after the `pressKey: Enter` that had already dropped the IME,
and the run stayed green around a capture of the unfiltered library. Prefer
leaving it out where the form is already above the keyboard, and reach for it
only where an input is still focused — if the flow has just submitted, the step
is at best a no-op and at worst a navigation.
So the flows that use it prove nothing about the app's own dismissal paths
(return/done, tap-outside, scroll-to-dismiss). One case does:
`VIEWPORT-KEYBOARD-001` measures three representative surfaces against the
keyboard's real frame and dismisses each by the app's own gesture (_scale,
loading and offline_, below). Everything else stays a **manual** check — the
mechanisms are RN defaults that jest doesn't render, one case cannot visit every
field, and iOS's share sheet cannot be driven with its keyboard up — and
[soft-keyboard.md](./soft-keyboard.md) carries the contract, the surfaces to
check, and the four ways Maestro itself misleads you on this (portals and
keyboard-covered panels dropping out of the tree, the autocorrect strip
intercepting taps, and `appId` deciding what is addressable).

#### uncaught exceptions and console errors

A case asserts on what a person sees, so an exception the app throws on the way
there still passes it: the screen came out right, and the error went to a
console nobody reads. Every context `launchApp` opens is therefore watched the
way the CSP is (`web/fixtures/page-errors.ts`, next to `csp.ts`). That covers
the worker's, an isolated app's, and a reader a case launches by hand. Only our
origins are watched; Paddle's checkout is Paddle's.

- **An uncaught exception fails the test.** This means a thrown error or an
  unhandled promise rejection in one of our documents (Playwright's
  `weberror`). The `pageErrorGuard` auto fixture checks the record at teardown,
  in the web fixture and in the browser extension's fixture (its web half). The
  failure message gives each exception's message, page and first frames. A
  case that provokes one on purpose has no opt-out yet. Add one when such a
  case exists, not before.
- **A console error is reported, never failed.** Chrome writes "Failed to load
  resource" for every request that does not succeed. The suite provokes those by
  design: a session case's 401s, an api a case stopped, the local rate limit's
  429 (_⚠ one IP, one bucket_, below). So a gate would be an allowlist of the
  suite's own fixtures. Each test's errors are attached to its report entry and
  appended to `page-errors.jsonl`. At the end, the runner (`runner/page-errors.ts`,
  for the web, browser-extension and visual targets) prints three groups and
  writes them to `page-errors.json`: exceptions; `console.error` lines the
  app's own code wrote, which are the leads; and failed loads by status and
  origin, which are mostly the cases doing their job.

Every URL is kept as origin plus path: a failed load of a presigned R2 GET
would otherwise put its signature in a result file (`measure/network.ts`, _a
signed URL is a credential_). Reports from the worker-shared context are
charged to the test running when they arrive, as CSP violations are. Not seen:
an error inside a worker's own scope (the service worker, Argon2's worker),
which raises nothing on a page; and the browser extension's own pages, which
`launchApp` does not open. The PWA target launches its own profiles and is not
watched either. Its cases take the origin away on purpose, and they would need
their own reading of what counts.

**What the first run found** (2026-12-09, 82 web tests): one exception, in
`VERSION-SKEW-WEB-002`. After a newer build upgrades `bracemark-session`, Save
in the old tab's Edit link dialog rejects with `DatabaseClosedError`. The
dialog's `onSubmit` had no `catch`, so the rejection was unhandled and the person
saw the button go back to Save with no message. The case had passed on the
dialog staying open. Fixed in the same change: the web dialog and its expo twin
(`link-edit-panel.tsx`) catch the failure and show "Could not save your changes.
Please try again." in the footer, and the case now asserts that alert. The 107
failed loads were all the suite's own doing (401s, a stopped api, the rate
limit), and the app wrote no `console.error` of its own.

### driving the native apps

Maestro, for the reasons in [app-drivers.md](./app-drivers.md) (_the driver: Maestro, not
Appium_) — one YAML flow across the iOS simulator, the Android emulator and a real
device, no server, no session to hold, and `maestro hierarchy` as a text dump of
the view tree.

Flows bind to the **accessibility tree**, which makes
[accessibility.md](./accessibility.md) load-bearing twice over: a control with no
accessible identity is untestable as well as inaccessible. Flows bind to `testID`
and accessible labels, **never to body copy** — copy in this repo changes often,
and a flow keyed to a sentence turns every wording edit into a red run.

The repo-specific gotchas:

- **Android's document picker keeps the current folder breadcrumb behind its
  navigation drawer.** If it reopens Downloads, an unscoped `Downloads` text
  selector can match that breadcrumb and tap the Recent row covering it. The
  import flow scopes both its wait and tap to DocumentsUI's `roots_list`, then
  asserts the staged filename and the app's import receipt.
- **The iOS document picker: tap the file's thumbnail, by its tile's id.** Two
  taps look right and select nothing. The centre of the tile is the file name,
  and a tap there reports COMPLETED. A fixed screen point hits whatever tile is
  first, and that is not always the staged file: "On My iPhone" gains an empty
  `Downloads` folder at some point in a simulator's life, and it sorts ahead of
  `phase5-….zip`. `DATA-IMPORT-NATIVE-001` opened that folder and waited out its
  60s for an import that never began (iOS 26.5, 2026-12-22). So the import flows
  match the tile by id and tap at `point: '50%, 25%'`, which is relative to the
  matched element.

- **`launchApp` resumes, it does not cold-start.** Every flow that assumes a root
  screen needs its state wiped first, or it passes alone and fails in a directory
  run because the previous flow left the app deep in a navigation stack. That
  failure looks exactly like Maestro's batch-mode driver bug and is not one.
- **…though "resumes" means the STORED state, not the process.** A bare
  `launchApp` on an app that is already running stops it first. Measured on both
  platforms by `LOCK-AUTORELOCK-001`: Home then `launchApp` relocked the app after
  a few seconds away, because the in-memory unlock went with the process. A flow
  that means "bring it back to the foreground" says `launchApp: stopApp: false`.
- **…but `clearState: true` wipes expo-dev-client's state too**, which is why the
  wipe goes through `flows/subflows/cold-launch.yaml` rather than `launchApp`.
  `clearState` is `pm clear`: it takes the dev launcher's
  recently-opened-apps registry and the dev menu's `isOnboardingFinished` with it,
  so the next launch shows the launcher's "enter the dev server URL" home screen,
  and then floats the dev-menu sheet over whatever loaded. Both are
  expo-dev-client chrome, neither is assertable, and a flow that ignores them
  fails as a timeout on its first `tapOn`. The subflow launches by dev-client deep
  link instead — bundle URL and `disableOnboarding=1` both stated up front, so
  neither screen has a reason to appear. One link covers both platforms: the
  param rides on the inner URL, which is what Android reads as the manifest URL
  and iOS as `expoUrl`. The hand-driven twins are the app's `ios:open` and
  `android:open` (`npm run ios:open -w @stxapps/bracemark-expo`). Its cost is that local mobile legs assume a
  **dev** build with Metro up. Staging Release uses plain `launchApp` instead
  (see _deployed staging and mobile Release builds_). The published-captures leg
  opts out of the wipe altogether — _the published screenshots_, below.
- **Android needs `adb reverse tcp:8787 tcp:8787`** (and `8788` for the
  extractor, `8081` for Metro — `npm run expo:android:reverse` does all three). Both
  `.env.development` files point at `http://localhost:8787` and
  `EXPO_PUBLIC_*` is inlined by Metro at bundle time, so one value has to serve the
  iOS simulator and the Android emulator both. Reversing the port teaches the
  emulator that localhost means the host; switching to `10.0.2.2` instead would
  fork the env per platform, which [env-files.md](./env-files.md) is shaped
  specifically to avoid. The same reversal is what lets a PHYSICAL Android device
  run `bracemark-web` without a certificate —
  [device-testing.md](./device-testing.md).
- **⚠ The runner refuses a bundle that names another api — and it reads the
  value, it does not search for it.** `EXPO_PUBLIC_API_URL` is fixed when Metro
  starts, and an active pair in the gitignored `apps/bracemark-expo/.env.local` —
  the physical-device switch ([device-testing.md](./device-testing.md), _one
  bundle, one set of origins_) — outranks the committed file. The app still
  launches and Metro is still healthy; every online flow then fails at sign-in
  with nothing in the api log, which reads as stale dev servers. So when a run
  selects an `online` case, the native preflight fetches the bundle the device is
  about to load and compares its api origin with the one the runner provisions
  against. The error prints the repair that leaves the file alone: the pair in
  Metro's own environment, which outranks every env file. What it reads is the
  `process.env` preamble Expo's serializer writes into a development bundle,
  which is where the app's `expo/virtual/env` gets the value. A plain search for
  `http://localhost:8787` would always pass — a development bundle also carries
  the committed `.env.development` as a module of its own, whatever the app is
  using (measured on Expo SDK 54 with Metro started on another origin: both
  strings present, once each). For the same reason an unreadable preamble fails
  the run instead of passing it (`runner/native-run.ts`, `assertBundleNamesApi`).
- **On Android a dev build's LogBox toast takes taps ABOVE itself.** Its container
  is a `SafeAreaView` pinned 20px off the bottom, and the inset padding leaves a
  transparent strip over the visible toast that swallows touches — measured on the
  Pixel 8 AVD, from y≈2019px down. A tap there reports COMPLETED and does nothing.
  The toast that raised it in `link-lifecycle.yaml` is a `console.error` from
  `@rn-primitives`' close hook: 50ms after a row menu closes it returns
  accessibility focus to the ⋯ trigger, and RN's bridgeless UIManager logs
  `sendAccessibilityEvent() dropping event: Cannot find view with tag #…` when
  that view is no longer in the committed tree. It runs whether or not a screen
  reader is on. **It is a race with the list's re-render, not "the item removed
  its row"**: across two runs of that flow on the Pixel 8 AVD it fired on exactly
  Pin, Archive, Unarchive and Restore — Pin removes nothing — and never on Unpin or
  Remove, while the same six actions driven one flow at a time in a long-lived
  session logged it 0 times in 30. What decides it was not pinned down; the step
  that raises it is read off `device-logcat.txt` against `commands.json`'s
  timestamps plus durations (start times alone put it a step late). That flow
  unpins its link so the menus it
  presses stay short of the strip, and runs `flows/subflows/dismiss-logbox.yaml`
  before pressing the FAB, which the toast covers outright — a FAB press there
  left no add panel, and no toast either — its ✕ sits under the FAB's centre. The
  subflow is a no-op without a toast and presses the ✕ as a point inside the
  toast's own bounds, not the screen's; a flow that presses low on an Android
  screen after a row-removing menu action owes it the same call. Release builds
  carry no LogBox, so this is harness-only — and the logged error is not what a
  TalkBack user meets either: with TalkBack on, Archive logged nothing and still
  lost focus, which is its own problem ([accessibility.md](./accessibility.md),
  _focus after a row leaves the list_).
- **A flow's `env:` block is not a default — it wins.** Measured on Maestro
  2.8.0: a value in a flow's own `env:` beats `-e` from the command line, and a
  subflow's `env:` beats both `-e` and the caller's `runFlow: env:`. A default
  written there turns the runner's per-run value into a silent no-op, while
  `command.json` still lists the key the runner passed — so no flow carries
  `env:` defaults. A parameter a hand run may omit takes its default inside the
  expression instead, `${NAME || 'default'}`: an unset variable is `undefined`,
  not an error. `flows/subflows/cold-launch.yaml` does this for
  `EXPO_DEV_CLIENT_LINK`, and `E2E_WIDTH` is read the same way — unset is
  narrow (_narrow and wide_); every other parameter is required.
- **…and an EMPTY `runFlow: env:` value arrives as `undefined`, not `''`.**
  `flows/subflows/add-link-filed.yaml` takes `LIST: ''` to mean "leave the default",
  and its first guard, `${LIST !== ''}`, was true for the empty value: the branch
  ran and a link the case needed tag-less was tagged, which surfaced three screens
  later as a search result that should not have matched. Guards on optional
  parameters test truthiness (`${!!LIST}`).
- **iOS keeps checkbox state in the accessibility VALUE, where `checked:` does not
  look.** RN maps `aria-checked` to Android's `checked` attribute, which Maestro's
  `checked: true` reads, and on iOS to the value "checkbox, checked", which it
  does not — the selector fails on a row that is plainly checked.
  `flows/subflows/assert-selection.yaml` asserts `checked` on Android and copies
  the value off the named node on iOS.
- **A composite row name is not an inventory.** A link row's accessible name
  folds in its first tag chip and then "Show 1 more tag", not the second tag, so
  tags past the first are read through the tag views
  (`flows/bulk-actions.yaml`). And on iOS the tree does not always carry the row's
  inner checkbox ("Select <url>") beside the pressable row ("Select <url>, <monogram>,
  <url>, <host>"): the flows match the name with its optional tail,
  `Select .*<url>(,.*)?`.
- **"Visible" is not "unobstructed".** A scroller's rows stay in the tree under a
  pinned footer or header, count as visible, and take a tap that lands on the bar
  instead — reported COMPLETED, changing nothing. Measured in the advanced-search
  sheet: the Tags row at y 800–836 under the footer at 794–830. Scroll such a row
  with `scrollUntilVisible: centerElement: true` before pressing it
  (`flows/search-advanced.yaml`); the one field that cannot be centred, the first,
  is filled before anything scrolls.
- **`centerElement` is one-sided, so it can park a row under the header.** It
  stops once the element has reached the far side of a line 20% of the screen past
  the middle (`UiElement.isElementNearScreenCenter`) — scrolling down, any centre
  above y 611 on an 874-tall screen, right up to the top — and it gets there with
  a whole swipe (505–524 measured on the iPhone), not a correction. `BULK-002` read
  a row's centre at exactly 611 and stopped at y 98 under the links topbar: the
  press reported COMPLETED, opened the drawer, and the failure surfaced as the next
  assertion, on a tree the drawer had emptied. It flakes rather than failing
  outright because the same fixture and the same swipes bring the row back to
  nearly the same place, right at that line: three repeats centred it at 104, 122
  and 142 against a topbar ending at 117, so a few points of jitter decide the run.
  A flow that presses a row far down a long list stops on the row below it with
  `above: { id: bulk-count }` instead (`flows/bulk-select.yaml`); ⚠ `above` and
  `below` compare top edges only, so anchoring on the pressed row itself would
  allow it under the bar. `subflows/select-row.yaml` still centres, so a row it
  scrolls is exposed to the same overshoot. `SCALE-IOS-001` cannot stop on the row
  below, whose title repeats through the library, so it centres and the runner then
  drags the pair clear of the edge from their measured bounds (`bringIntoList`).
  It failed without that on 2026-12-22: upper row at 106, list from 118.
- **Maestro's text regex is case-insensitive.** `.*<url>.*Pinned.*` matched a url
  whose slug said "bulk-pinned-first" before any pin existed, and every pin wait in
  the flow passed on it. Anchor on what only the state adds — `, Pinned` with its
  comma — and keep state words out of fixture slugs.
- **An open menu or dialog empties iOS's tree, so `assertNotVisible` passes.**
  `@rn-primitives`' portals are `accessibilityViewIsModal`, which hides every other
  node from XCUITest while they are up. A menu item whose tap did not register
  left its menu open, and the two "this row is no longer pinned" assertions after
  it passed against a tree with no rows in it. After a menu or dialog action, wait
  for something the screen always shows (`links-more-options`) before asserting
  absence, and assert the selection count before acting on a selection.
- **The "links without a preview" prompt covers the middle of the links screen.**
  Every `.invalid` link lacks a preview, so the prompt is up in these flows, and it
  holds the upper half of the screen over the list — where `centerElement` parks a
  row. A press there lands on the prompt, and a row scrolled toward it is parked
  at the list's top edge with its neighbour above gone from the tree. Every flow
  that selects or scrolls rows dismisses it first (`flows/bulk-actions.yaml`,
  `flows/bulk-select.yaml`, …).
- **Android 13+ floats its clipboard preview over the bottom-left corner.** After
  a copy, a tap on the bulk bar's ✕ opened the system clipboard editor ("From
  Bracemark") instead of leaving the mode. `flows/bulk-copy.yaml` leaves the mode
  with the hardware back press there.
- ⚠ **The LogBox badge is not always a number, and `dismiss-logbox` fails
  SILENTLY when it isn't.** RN renders it as `count <= 1 ? '!' : count`
  (`LogBoxNotificationCountBadge`), so a lone log — the common case — names the
  toast `"!, <message>"`, which a `[0-9]+, .+` matcher does not match. The `when:`
  evaluates false and the subflow reports SKIPPED, indistinguishable from the
  no-op it reports when no toast is up. The caller then presses into a toast that
  is still covering the bottom of the screen, the press CLOSES the toast instead
  of doing what it meant to — and since that removes the toast, anything dumping
  the hierarchy afterwards sees an innocent screen. The tap reports COMPLETED and
  the failure surfaces one step later naming whatever the press should have
  opened. The matcher therefore spells both forms. Specimen: `FILTER-001` on
  Android, 2026-09-20 — `add-link-url not found` on the add following a row-menu
  action, with `sendAccessibilityEvent() dropping event: Cannot find view with
tag #N` in the toast. That error is RN-internal and not worth chasing: the app
  makes no accessibility calls at all, so it is the platform dispatching to a
  view the driver just unmounted, and release builds have no LogBox to show it.
- ⚠ **A long press on an empty, unfocused iOS field places the caret instead of
  raising the edit menu**, so `Paste` never exists to tap. `flows/bulk-copy.yaml`
  reads the pasteboard back through the system paste and so focuses the Note
  field first. The trap is that the step fails identically whether the platform
  write landed or not: measured on iOS 26.5, `xcrun simctl pbpaste` held both
  URLs in display order while the flow reported the app broken.
- ⚠ **A drawer row pressed mid-slide is a COMPLETED tap on nothing, on Android.**
  The press on `links-open-navigation` often returns ~0.2s later, before the
  drawer has moved (Maestro's log has no "Something has changed" for it), so the
  next `tapOn` finds its row while the drawer is arriving. Android clips the
  row's bounds to the part on screen, and Maestro presses the centre of that
  first reading although its log says "aimed via settled hierarchy". A settled
  row spans x 116–909 on the Pixel 8 AVD; the reads that failed were `[0,92]`
  and `[0,193]`, pressed at x 46 and 96, in the gutter left of the rows. A sliver
  of `[0,395]` lands at 197 and works, which is why the same case passes when it
  is run again. `LINK-MOVE-001`, `FILTER-001` and `BULK-ACTIONS-001` each failed
  this way on 2026-12-23, one per run, with the drawer open in the failure
  screenshot. So a flow never presses the drawer button itself: it runs
  `subflows/open-links-navigation.yaml` or `subflows/open-settings-navigation.yaml`,
  which wait for a row to be on screen and then for the slide to end. In that
  order, since the settle alone can end on two frames from before the slide.
- ⚠ **`tapOn` an id aims at the centre of the element's UNCLIPPED bounds**, so a
  field a scroller cuts off is tapped through whatever covers it, and the tap
  reports COMPLETED. `scrollUntilVisible` does not help: it read the same bounds as
  100% visible. `BULK-COPY-001` failed this way on the iPhone 18 Pro, iOS 27.2
  (2026-12-22, both runs). With a URL on the pasteboard, iOS 27 adds a "Paste from
  Bracemark" strip to an empty URL field's keyboard (top edge 546, not 573). The add
  panel's body then ended at y 478 with Note at 461–523, so the tap at 492 hit the
  footer, which dropped the keyboard and focused nothing. The long press after it
  met the unfocused field of the rule above. The flow now puts the keyboard away
  before it taps Note. Typing a URL first removes the strip, which is why
  `LINK-CLOSE-001` and `VIEWPORT-KEYBOARD-001` tap the same field with the keyboard
  up and pass.
- **To wait for a surface to clear the iOS keyboard, assert the field `above`
  `id: inputView`** (the keyboard's host), then `waitForAnimationToEnd`. The second
  alone ends on any two matching frames, including two from before the move.
- **A press made while a surface is still leaving is swallowed.** A row's ⋯
  pressed as soon as the add panel dropped out of the tree opened no menu on iOS,
  so `flows/subflows/add-link.yaml` waits for the saved row and for animations to
  end before handing the screen back.
- ⚠ **A tap into a surface the keyboard moves lands where the target WAS.**
  `tapOn` aims from a hierarchy snapshot and presses up to a second later, and
  the keyboard moves most of the surfaces a flow types into: the lock dialog's
  KeyboardAvoidingView slides it up, the add panel rides the keyboard, and the
  auth screens and the lock pane are KeyboardAwareScrollViews that scroll the
  field clear as it rises, falls or resizes. A snapshot from before the move
  sends the tap to chrome that drops the keyboard
  ([soft-keyboard.md](./soft-keyboard.md), _dismissal_), to the keyboard itself,
  or to the neighbouring field, and `inputText` then types into nothing or into
  the wrong field and still reports COMPLETED. Measured on iOS 26.5: a lock-dialog
  tap aimed at y 360 with the field settled at 259–277, from a snapshot 0.1s
  before the keyboard's `didShow` (the submit read "Please enter a password");
  a sign-in whose keyboard collapsed 26ms after the password tap's snapshot, the
  device briefly reporting a hardware keyboard, so the password went into
  Username; and 4 of 71 add-panel taps aimed at the URL field's pre-rise y 681,
  settled at 407, which passed only by beating the keyboard by ~0.2s. Three rules:
  - A field that **focused itself on arrival** is typed into with no tap:
    `flows/subflows/type-autofocused.yaml` (the add panel's URL, the search box,
    the recovery username, the lock dialog through `subflows/lock-dialog.yaml`).
    On Android such a field already reads `focused=true`, and relying on the
    autofocus also asserts it.
  - Any **other** tap into such a surface waits for `waitForAnimationToEnd`
    first — the sign-in fields (`subflows/sign-in-fields.yaml`), the recovery
    code, and the lock pane, whose autofocus a rejected attempt's submit undoes
    (`subflows/unlock-pane.yaml`).
  - What can be **read back** is: the sign-in flows assert the username after
    the password, so a misplaced keystroke fails there rather than five minutes
    on as a links screen that never came. A wait cannot stop a move that starts
    after the snapshot (the sign-in's), and a pass after a retry counts as red
    here (_artifacts and retries_), so the read-back is what makes it legible.

  (`parts/visual-app-lock-gate.yaml` still taps the lock dialog's field, into a
  dialog `parts/visual-app-lock-dialog.yaml` has already waited out.)

- ⚠ **On Android the tap that focuses a field also sets its caret, and
  `eraseText` only deletes backwards from it.** A tap lands on the field's centre,
  which in the lock pane is 16 characters in (Pixel 8 AVD): a refused
  28-character password kept its last 12, the real one was typed in front of
  them, and the retry read as a lock refusing its own password — no count fixes
  it. `subflows/unlock-pane.yaml` carries the answer and the measurements: erase,
  send the caret to the end with Dpad Down, erase again, re-tap. ⚠ Dpad Down on a
  caret already at the end moves the FOCUS to the next control instead, which is
  why that order, and why it runs only where a refusal is showing. iOS puts a
  secure field's caret at the end on tap. `recovery-sign-in.yaml` meets the same
  `eraseText` from the other side (a caret at index 0) and remounts the form
  instead.

- ⚠ **An element tap on Android costs ~2.8s, and most of it is Maestro waiting,
  not the app.** Across the full phone run of 2026-10-25 (964 taps): median
  2.84s, none under ~2.25s, against ~1.5s on the iPhone simulator — 47 minutes
  of that run's 127 in `tapOn` alone. Maestro's log splits each tap in two, and
  both halves have a floor:
  - **before aiming** (`Tapping on element` → `Tap aimed via settled hierarchy`,
    p10 1.24s, p50 1.28s): `Maestro.tap` settles the screen with the flow's
    `appId`, and on Android that runs `AndroidDriver.waitForWindowToSettle`,
    which polls `isWindowUpdating` for a FIXED 750ms — its `do … while (now <
deadline)` never exits early, even once settled — and then, when the window
    never reported updating, runs the hierarchy loop on top.
  - **after the tap** (`Tapping at` → `Something has changed…`, p10 1.08s, p50
    1.39s): `hierarchyBasedTap` (Android; iOS takes `screenshotBasedTap`) dumps
    the hierarchy, compares it with the last, and sleeps 200ms until two dumps
    match — so this half is as long as the screen keeps moving after the press.

  It is not dump cost: a found-at-once `assertVisible`, one dump, is a median
  174ms on Android and 207ms on iOS. Measured 2026-10-27 (headless Pixel 8
  AVD), ten taps on the landing screen's static tagline: before aiming 1.24s
  every time, after the tap 0.28s. So the first half is Maestro's alone, even on
  a screen where nothing moves, and the second half in real flows (median 1.55s)
  is the app's own motion after the press — navigation, the keyboard, sheets —
  which is what the next step needs waited out. ⚠ **The emulator's animation
  scales do not shorten it:** the same three cases (NATIVE-LINK-001,
  LINK-EDITOR-002, LOCK-LIST-001) took 621s at the defaults and 604s with
  `window_animation_scale` and `animator_duration_scale` at 0, the after-tap
  median 1.57s against 1.55s — noise, because that motion is driven from JS,
  not by platform animators. Do not reach for `transition_animation_scale` 0
  either: it is the one React Native and Reanimated read as "reduce motion"
  (`AccessibilityInfoModule`, `NativeProxy`), so every run would test the
  reduced-motion path instead of the default one. ⚠ And **`waitToSettleTimeoutMs` cannot
  remove the floor**: it reaches only the inner hierarchy loop, the 750ms window
  ignores it, and the fallback after the window drops it altogether. Read from
  Maestro 2.8.0's bytecode and the same code on upstream `main` at 2.12.0
  (2026-10-26), so an upgrade does not fix it either. Typing is the other half
  of Android's excess: `inputText` goes a character at a time, ~0.16s each
  (a URL ~9s, a password ~6s; 20 minutes of the same run), and `pasteText` is no
  way round it — it is `inputText` of Maestro's own host-side copy. That is why
  the throwaway password is 24 characters, the shortest length measured to clear
  the strength gate with margin, rather than the 44 it was
  (`web/fixtures/account.ts`).
  Feedback shorter than a tap — bulk Copy's 1.5s "Copied" — has reverted before
  any assertion can run, so `flows/bulk-copy.yaml` asserts it on iOS only and
  proves the clipboard write on both through the system Paste.

- ⚠ **An optional `assertVisible` costs ~17s every time its target is absent.**
  It waits out Maestro's own lookup timeout before it WARNs, and a WARNED step
  fails nothing, so nothing points at it. Two such waits — the dev-client "Open"
  alert in `subflows/cold-launch.yaml` and the late "Save Password?" sheet after
  `subflows/sign-in.yaml`'s poll — ran on every iOS case and never once found
  their target in the kept runs (0 of 84, 0 of 129), ~25 minutes of the 129 a
  full iPhone run took on 2026-10-25. Both are now `extendedWaitUntil` with
  `timeout: 3000` and `optional: true`. Use that form for a "maybe it comes"
  wait; an optional `assertVisible` inside a `repeat … while` poll is fine,
  since the poll ends the moment its condition holds. Find the next one with a
  sum of WARNED durations over a run's `commands.json` files. The optional
  `tapOn` after each wait still pays a lookup of its own when nothing is there
  (3.2–4.3s on 2026-10-27), and gating it `when: visible:` instead saves
  nothing: the condition is a timed lookup too (3.55s, measured the same day).
- **Maestro's `PATH` entry is in `.zshenv`, not `.zshrc`.** `runner/lib.ts` falls
  back to `~/.maestro/bin/maestro` anyway, so a shell that lost it gets a working
  run instead of `ENOENT`.
- ⚠ **Android reports a node's bounds CLIPPED to its scroller; iOS reports the
  real frame.** A row half under the list's top edge reads, on the Pixel 8 AVD,
  as a short box starting exactly on the edge — `[0,279][1080,306]`, 27px of a
  ~200px row, holding nothing but its border — so "inside the list" is true of a
  sliver and a paint check on it reads blank. `runner/mobile.ts`'s
  `paintedRows` counts only rows at (near) full height, and `VIEWPORT-BULK-001`
  compares the anchor row's offset on iOS only, its identity on both.
- **The iOS hierarchy's root reports `[0,0][0,0]`**; the window is among its
  direct children. Scale a box onto a screenshot by `screenBox` in
  `runner/hierarchy.ts`, never by the root — and never by the union of every
  node, since a scroller's content runs far past the screen.
- **A row at the very bottom of a scrolled drawer is never "100% visible" on the
  AVD.** Show All under a 24-list, 40-tag library sat painted whole at
  `[21,2111][912,2206]` of 2400 while `scrollUntilVisible` kept scrolling and
  timed out; `flows/scale.yaml` passes `visibilityPercentage: 50`.
- **Maestro's directional `swipe` does not start where you think.** With the
  keyboard up on iOS, `swipe: direction: UP` moved the links list not at all —
  the gesture began on the keys. A drag whose start point matters is generated
  from measured bounds (`writeDragFlow` with a short `duration`,
  `VIEWPORT-KEYBOARD-001`).
- ⚠ **`rightOf:` is not "on the same row".** Every settings row's ⋯ is named
  "List actions", and `tapOn: 'List actions'` with `rightOf: Private` pressed
  **My List's** — the first ⋯ right of the name, rows above included. The
  COMPLETED tap opened a real menu, the flow then locked the wrong list, and it
  failed two steps later on a lock pane that never appeared (`VISUAL-LOCK-001`,
  iOS 26.5). A control on a named row is pressed as a point from `sameRow` in
  `runner/hierarchy.ts`, the way the drag-and-drop grips are. Other flows still
  use `rightOf` on lists they have just created; the row order is what spares
  them, so check it before copying one.
- ⚠ **A system string can carry a NO-BREAK SPACE, and then no selector typed
  with a space matches it.** StoreKit's prompt reads "Sign in to Apple Account"
  in the hierarchy and is `Apple\u00A0Account` in the bytes (iOS 26.5), so
  `visible: 'Sign in to Apple Account'` and even `'.*Apple Account.*'` time out
  with the words on screen, and a host-side `===` misses it too. `xxd` the dump
  before concluding a node is unreachable; `flows/subscription-store.yaml` matches
  that one character with `.`. (The share sheet's "label is in
  `accessibilityText`, not `text`" note — [share-sheet.md](./share-sheet.md) —
  presented identically and was never byte-checked.)
- ⚠ **A StoreKit prompt outlives the app.** It belongs to the store, not to
  Bracemark, so a run that stops with it up leaves it over the NEXT case's cold
  launch — measured: the following `sign-in.yaml` timed out on "Sign in" behind a
  "Sign in to Apple Account" sheet the relaunch never touched. Press its Cancel
  (a plain `tapOn: Cancel` resolves) before re-running anything on that device.

#### gestures and waits the runner performs

Some native cases need something between flows that no flow can express, so a
case may be a sequence of steps (`CaseStep` in `runner/native-run.ts`): its
registered flow first, then committed part flows in `mobile/flows/parts/` — outside
the directory glob, since each assumes the state the previous step left — and
host-side steps between them. A host step measures, waits, synthesizes a gesture,
acts as ANOTHER client, or cuts the device off the api; the flows it generates
are written under the case's artifacts so the exact gesture is on record. Every
assertion about what the app shows stays in a committed flow, with one
exception: a claim in BOUNDS — where a row is painted relative to the list — is
checked by the host step that read them, since a flow can only say "visible".

- **A touch drag measured off the screen** (`TAXONOMY-DND-002`). A native settings
  row lifts on a long press of its grip (gesture-handler `activateAfterLongPress`,
  200ms — `settings/drag-sort.tsx`). Maestro's `swipe` presses and moves at once,
  so the finger has to stay inside the touch slop for that long: measured on the
  Pixel 8 AVD, 3s and 6s swipes over ~250px never lifted the row and 15s did; the
  iPhone 17 Pro simulator lifted at 3s and still does at 15s. A swipe also takes
  only literal coordinates, validated when the YAML is parsed (`${…}` and
  percentages with variables both fail to parse), and its element-anchored form
  ends at 10% from the screen edge — inside the table's auto-scroll band, where the
  drop never lands. So `runner/hierarchy.ts` reads `maestro hierarchy`, finds the
  grip on the same row as the named rename field, and writes a one-command
  15-second swipe in the driver's own units (points on iOS, pixels on Android). A
  reorder is a vertical drag onto the target row's centre; a reparent is a purely
  horizontal drag two grips wide, which keeps the slot and projects the row one
  level under the row above.
- **Real time as the stimulus** (`LOCK-AUTORELOCK-001`, `LOCK-DRAFT-001`,
  `LINK-DRAFT-001`). expo's lock provider
  relocks after 60s in the background, and there is no settled state to poll while
  the app is away and no simulator clock to advance. The runner waits 75s between
  the flow that backgrounds the app and the part that foregrounds it — rather than
  a flow spelling a minute as an assertion expected to fail.
- **Another client's write** (`SYNC-REFRESH-PILL-IOS-001`/`-ANDROID-001`). A
  separate web profile signs into the same account, saves a link and pushes it
  (`writeFromWeb`), so the device can learn of it only by pulling.
- **Bounds** (`SYNC-REFRESH-PILL-*`, `SYNC-LOCAL-TOP-001`). `runner/hierarchy.ts`
  reads a row's box (`rowBoxByText`, the widest node whose name carries the url)
  against the list's own (`links-list`). ⚠ **"In the tree" is not "on screen"
  here, on either platform:** FlashList keeps a prepended row mounted ABOVE the
  viewport, where every selector, `assertVisible` included, still finds it. The
  refresh-pill case compares one fixture row's box before and after the pull
  (it must be identical) and requires the pulled row to be unmounted until the
  pill is pressed, then painted inside the list within one row of its top.
- **Off the api and back** (`SYNC-CONFLICT-001`, Android only).
  `adb reverse --remove tcp:8787` is a device that cannot sync while Metro's 8081
  keeps serving the bundle; the runner restores the mapping after the case
  whether it passed or not. The iOS simulator shares the host's loopback, so
  there is no per-device equivalent — see the next item for what iOS gets instead.
- **A frozen or a slow server** (`OFFLINE-IOS-001`, `SKELETON-NATIVE-001`).
  `runner/api-pause.ts` signals the api's own `workerd` process: `SIGSTOP`
  freezes it, `SIGCONT` thaws it, and `throttle` alternates the two (stopped
  900ms of every 1000). The fault is a HANG, not Android's refusal — the kernel
  still accepts the connection and the request waits — and nothing is lost: on
  thaw every held request is served. It stalls every client of the local api at
  once, so it is a serial-runner tool only, and the thaw is registered on exit,
  SIGINT and SIGTERM as well as in the case's cleanup: a frozen api outliving a
  run wedges every later one with nothing to say why. If a run was killed hard
  (SIGKILL) and the stack stopped answering, `kill -CONT` the 8787 listener.
- **Pixels** (`VIEWPORT-BULK-001`, `SKELETON-NATIVE-001`). A cell that drew
  nothing is still in the tree with bounds, so the painted half of a viewport
  claim reads a device screenshot (`simctl io … screenshot`, `screencap -p`)
  through `runner/pixels.ts` — a minimal PNG decoder, the twin of
  `seed/png.ts` — and requires ink (luma off the box's dominant colour) inside
  each row's box. Painted rows measured ~0.08–0.15 on both devices; a blank cell
  is ~0; the floor is 0.02.
- **The app switcher's card** (`LOCK-SWITCHER-001`). The picture is the OS's, so it is
  read as ink too. On iOS from the files iOS keeps it in (`Library/SplashBoard/Snapshots`
  in the app's container, which `sips` converts), because Maestro's swipe up from the home
  screen doesn't open the switcher. On Android from a screenshot of Recents, opened by
  `KEYCODE_APP_SWITCH`. The same card is read first with no lock set and must show the
  link, or an empty one would prove nothing ([locks.md](./locks.md), _the app switcher_).
- **The keyboard's frame** (`VIEWPORT-KEYBOARD-001`). `runner/keyboard.ts`: on
  iOS the keyboard is in Maestro's tree as its `inputView` host, whose frame
  includes the suggestion strip; on Android the IME is its own window and not in
  the app's tree at all, so the frame is the touchable region `dumpsys window
InputMethod` reports while the window is visible. Every "reachable" claim is a
  control's bounds wholly above that frame's top.
- **Whether a keyboard is up at all** (`LOCK-APP-002`). The same reader, asked
  twice between the case's flows: UP on the gate a cold start lands on, DOWN on
  the gate "Lock app" raises, and then a part that unlocks it anyway. It is a
  host step because no flow can say it — the Android IME is in no tree, and
  `subflows/unlock-pane.yaml` taps the field before it types, so a flow that only
  unlocked would pass over an autofocus that had stopped working, or one that had
  come back where it must not. The browser's half of the same rule is focus, not
  a keyboard, and is asserted in `web/locks.e2e.ts` (`LOCK-APP-001`,
  `LOCK-FOCUS-WEB-001`); what each case pins is in
  [locks.md](./locks.md), _a hand relock does not ask to be undone_.
- **A tap on a region, not a control** (`VIEWPORT-KEYBOARD-001`).
  `writeTapFlow` taps a coordinate read off the controls around it — the add
  panel's header level with its ✕, the empty links pane above the keyboard, the
  share sheet's gap under its field — because what is being tapped is the surface's own dismiss layer
  ([soft-keyboard.md](./soft-keyboard.md), _dismissal_), which has no name.
- **Across a real share boundary** (`SHARE-*`). A host step opens Safari with
  `simctl openurl` or launches Android's exported `ShareActivity` with a real
  `ACTION_SEND`; committed Maestro parts make every assertion on the system
  sheet, the share tree, or the foregrounded app. On iOS the system row still
  needs the measured coordinate tap described in [share-sheet.md](./share-sheet.md)
  (on Safari 27, measured inside the sheet, not on the screen),
  immediately followed by a `share-*` testID that only the extension renders.
  On Android the helper quotes each `adb shell` word before passing a multi-word
  subject, and the already-running case records the app PID on both sides of the
  share. That case also changes the system appearance and puts it back
  (`cycleAppearance`, `runner/device-look.ts`) between choosing the list and tag
  and pressing Save — which is why the sheet is driven by two parts,
  `share-pick.yaml` and `share-save.yaml`, where one would read better. A
  configuration change `ShareActivity` does not declare recreates it and the
  sheet comes back on the default list; the second part opens by asserting the
  two rows again. Appearance and not rotation, because the sheet is opened over
  the launcher, which does not rotate on a phone — a rotation step there would
  pass without the display ever turning. So `orientation` and `screenSize` in
  that list are held by a hand check only ([share-sheet.md](./share-sheet.md),
  _the shape_). The killed-app case removes only the API reverse while saving so the
  next launch has a real pending op to drain; cleanup restores it even after a
  failure. Cross-client proof signs a separate persistent web profile into the
  account and requires exactly one row after an explicit native sync.
  `SHARE-CREATE-001` is Android-only: after the first text edit in an iOS share
  extension, XCTest exposes Safari's tree and routes later taps there even while
  the extension remains painted. iOS still proves the real system handoff,
  existing taxonomy pickers, save, outbox drain and cross-client upload; the
  shared create state machine stays at component level. Do not replace the
  missing iOS gesture with screen coordinates and call it a pass.
  `SHARE-IOS-005` covers what comes after that gesture on iOS: a host step writes the
  first share's draft into the App Group outbox (`queueIosShare`), and a real second
  sheet has to offer the list and tag only that draft knows
  ([share-sheet.md](./share-sheet.md), _a run of shares_). The draft's shape is a copy of
  share-store's `shareDraftSchema`: a field that becomes required there is needed here too,
  and the case then fails with the list missing from the picker.
  The `SHARE-EXTRACT-*` pair is the killed-app shape with the one thing every
  other share case avoids: a page the device can fetch (example.com, so
  `internet`). Its subject is the page fetch a share is owed at the default
  `saves` mode, which only the main app can make and only if it is told which
  link arrived ([share-sheet.md](./share-sheet.md), _the main app's half_). The
  two platforms need different oracles, because the two shells are handed
  different titles. Android's `EXTRA_SUBJECT` is the run-scoped title, which the
  page does not have, so the row has something to change FROM and the part
  waits for the page's own. Safari gives the iOS share extension the document's
  real title, so there the provisional title and the extracted one are the same
  string and no row can tell a fetched page from an unfetched one. The iOS part
  reads the "links without a preview" prompt instead: it arms two seconds after
  a link is seen pending with nothing fetching it, so it comes up for a draft
  drained into a dead `fetchPreviewsNow` and never for one a live `fetchPreviewsNow` took.
  ⚠ That oracle is an ABSENCE, so the part first waits — optionally, and
  expecting to time out — for the prompt's `Dismiss`, and only then asserts it
  is not there. Asserted straight after the row appears it would pass on a
  prompt that had not armed yet.
- **One flick, opposite outcomes** (`SHARE-IOS-003`). The host's own sheet
  answers a downward drag on the iOS share extension, and the two pickers ask
  native to hold that off while they are up
  ([share-sheet.md](./share-sheet.md), _the pickers hold the system's swipe
  off_). Nothing in the tree says whether the hold is on, so the claim is made
  with a gesture: a host step reads the screen and writes a 50ms flick to the
  bottom edge (`writeDragFlow`), from inside each picker's scroller and from its
  header, and a committed part asserts the picker is still up; then the SAME
  header flick on the compose screen must take the sheet away. Both halves are
  needed. A flick too weak to dismiss anything passes on the pickers alone, and
  a guard that never lets go passes there too — it is the compose flick that
  fails for either. ⚠ The speed is the gesture, and a slower one is not a safer
  one: with the hold removed, the ~175pt pull from a picker's scroller dismisses
  the sheet at 50ms and at 100ms only starts the dismissal and settles back
  (iOS 26.5, iPhone 17 Pro) — so at 100ms those steps stayed green with no
  guard at all, which is how the first draft of this case was written. ⚠ The
  header flick never starts within 60pt of the screen's top (`fromHeader`,
  `runner/mobile.ts`): on the iPhone Duo's outer screen the header begins at
  y=24, and a flick from there pulls down Notification Center instead, which
  fails as a picker that went away (iOS 27.2, 2026-12-23). No text is entered,
  for `SHARE-CREATE-001`'s reason. ⚠ **A swiped-away extension lands on the system
  share sheet, not on Safari** — a swipe cancels the request where the sheet's
  own Close completes it — so the far-side assertion is that sheet's container,
  `ActivityListView`, and the flow then taps outside the popover to hand the
  next case a bare Safari. The container and not its Bracemark row, because on
  iOS 27 the row is drawn but not in the tree
  ([share-sheet.md](./share-sheet.md), _the sheet on iOS 27_).
- **Five sheets, one process, a number at the end** (`SHARE-IOS-004`). iOS
  keeps the share extension's process between shares, so a sheet that does not
  free its React Native runtime leaves it resident, and the next sheet opens
  that much higher. On 2026-12-14 every sheet did, about 70 MB each on the
  simulator, and phones lost the sheet on the third or fourth share in a row
  ([share-sheet.md](./share-sheet.md), the ⚠ paragraph on "do not stack").
  Nothing on screen shows it, so the case shares the api's health document five
  times and closes the sheets three ways: Save, the sheet's Close, a swipe down
  (`SHARE-IOS-003`'s flick, from the compose header), Save, Close. Save and
  Close tear down through `close()`, the swipe through `viewDidDisappear`. The
  swipe goes third, not last, because a sheet's teardown shows at the NEXT
  sheet's open. Then a host step reads the controller's own `share-memory`
  marks back with `log show` on the simulator (`runner/share-memory.ts`) and
  asserts three things. All five ran in one pid, or the run proves nothing. Each
  of the first four logged `cleanup` before the next opened, so a path that
  skips teardown fails by name. And no sheet from the second on opened more
  than 10 MB above the second, where four healthy sheets spread ~1 MB. The
  first sheet is left out of that bar: a fresh process opens low, and the second
  pays its high-water mark. The simulator has no cap, so this reads the growth
  only; the cap is `SHARE-IOS-MEMORY-RELEASE-001`'s, on a phone
  ([mobile/RELEASE.md](../e2e/mobile/RELEASE.md)). `--share-sheets <n>` (4 or
  more, 5 by default) runs the three closes in turn for `n` sheets, for a leak
  too small for five to show. Thirty found one at ~2 MB a swipe that five had
  read as ~1 MB of drift ([share-sheet.md](./share-sheet.md), the ⚠ paragraph
  on the swipe). A long run is a measurement, not a gate, and takes ~1 minute
  a sheet. The same 10 MB bar applies: after the fix, twelve sheets read 2.5 MB
  above the second, levelling off (2026-12-14).

#### accounts for a mobile run

Maestro cannot create one: every flow starts signed in, and a native
create-account flow would be a second copy of a form jest already covers. So
`runner/mobile.ts` provisions a throwaway account **through the browser for each
flow** and hands the credentials to `maestro test` as `-e` parameters. Accounts
are not shared across flows: a destructive or failed case cannot change the
starting state of the next case.

Two things are done to that account before the device signs in, while the
browser that created it is still open (`provisionAccount`'s `prepare`). A case
whose subject is a Plus lever — nesting, the search editor, locks — gets the
existing `manual` grant (`web/fixtures/plan.ts` over `seed/plan.ts`), so the
device's sign-in reads the entitlement; the web specs take the same grant. And a
`scale` case gets its paged library imported through Settings → Data and synced
(`web/fixtures/library.ts`), so the device pulls it on sign-in. The grant goes
through `wrangler d1 execute --local`, which retries `SQLITE_BUSY` and nothing else:
parallel web workers granting at once contend for the one local SQLite file.

⚠ **`wrangler d1 execute --json` reports a failed statement on stdout**, as
`{"error": {"text": …}}`, with stderr empty — and a child-process error's message
is the command line plus stderr. So the reason is in neither the message nor the
trace unless `d1Once` (`e2e/seed/d1.ts`) puts it there, and a check written
against the message matches nothing. That is how the busy retry came to retry
nothing: a grant that lost the race failed its case on the first attempt with a
bare `Command failed`, and Playwright's own retry passed it, so the suite reported
a flake rather than a broken guard. Holding a write lock on the local directory
database while a statement runs is the whole reproduction.

That is not a shortcut around native key derivation — signing in on the device
runs the full Argon2id + HKDF path there, which is the thing under test. It is
also why the web fixture replaces the generated passphrase in create-account's
password field: a secret we chose can be passed along, one the app generated would
have to be scraped off a screen.

**The recovery code is the exception, and it has to be.** `recovery-sign-in.yaml`
needs one, and a recovery code cannot be chosen — it is CSPRNG-minted by the
client and never user-supplied by design (`crypto/recovery-code.ts`: "we GENERATE
it and never let users type their own"). So the mobile runner provisions the
recovery case with `withRecovery`, which takes the ceremony's recovery exit and
reads the code off the show-once panel by its `aria-label`. That is scraping a secret out of the DOM
— the thing the paragraph above avoids — but the preference there was
chosen-over-scraped, and here there is no chosen form to prefer. The code is
captured in its **display** form, hyphens included, because that is what a user
would have saved and what the flow should type back;
`normalizeRecoveryCode` strips the grouping before it is key material, so the
round trip is part of what gets exercised.

A recovery door is **additive** — the same account still signs in by password
identically (see [account.md](./account.md), _the doors_) — but the runner does
not reuse that fact as an ordering dependency. The contract runners provision
their own accounts without recovery.

Passwords and recovery codes are never written to the run manifest or command
metadata. They exist only long enough to pass the selected flow, and text
artifacts are redacted again after the case. Because the recovery-code input is
readable rather than masked, its automatic Maestro screenshots are deleted; the
named post-sign-in checkpoint is retained after the form has unmounted. Inspect
all remaining native screenshots before any upload. CI must upload only the
documented run directory after that review, never process environment or shell
history.

Contract legs live in `mobile/contract/`, outside the `mobile/flows/` glob, because
a parameterised leg run without its `-e` values fails on unset variables rather
than on anything meaningful.

#### the testID contract

What the flows bind to. These are an interface, not decoration: renaming one
breaks a flow silently — the YAML still parses, and the run fails as a timeout on
a missing element rather than as anything that names the cause.

All of them are in the app:

| testID                                  | where                                                                                                 |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `sign-in-username`                      | `src/features/auth/sign-in-form.tsx`                                                                  |
| `sign-in-password`                      | `src/features/auth/sign-in-form.tsx`                                                                  |
| `sign-in-submit`                        | `src/features/auth/sign-in-form.tsx`                                                                  |
| `sign-in-error`                         | ” — the submit-level `root` error                                                                     |
| `sign-in-use-recovery`                  | ” — the toggle into the recovery door                                                                 |
| `sign-in-recovery-username`             | ” — `RecoverySignIn`                                                                                  |
| `sign-in-recovery-code`                 | ” — `RecoverySignIn`                                                                                  |
| `sign-in-recovery-submit`               | ” — `RecoverySignIn`                                                                                  |
| `sign-in-recovery-error`                | ” — `RecoverySignIn`                                                                                  |
| `sign-in-use-password`                  | ” — the toggle back out                                                                               |
| `auth-screen-title`                     | `src/features/auth/auth-screen.tsx` — the heading; iOS taps it to drop the keyboard                   |
| `links-screen`                          | `src/app/(app)/links/index.tsx` (a root marker)                                                       |
| `links-open-navigation`                 | `src/features/links/topbar.tsx`                                                                       |
| `sidebar-rail-hide`                     | `src/features/links/sidebar-rail.tsx` — puts the docked rail away (wide windows only)                 |
| `sidebar-rail-show`                     | ” — docks it again, in the topbar's leading slot                                                      |
| `sidebar-rail-width`                    | ” — the docked rail's width grip, an adjustable whose text ends in its step's name                    |
| `links-nav-list-<id>`                   | `src/features/links/sidebar.tsx` — a drawer row                                                       |
| `links-nav-tag-<id>`                    | ” — the tag rows                                                                                      |
| `links-nav-all`                         | ” — Show All                                                                                          |
| `links-nav-section-<section>`           | ” — the `lists` and `tags` section headers (collapse/expand)                                          |
| `links-more-options`                    | `src/features/links/more-options-menu.tsx`                                                            |
| `links-sync`                            | ” — the Sync menu item (`syncNow`)                                                                    |
| `links-open-settings`                   | ” — the Settings menu item                                                                            |
| `links-list`                            | `src/features/links/main.tsx` — the FlashList, the viewport bounds are read against                   |
| `links-refresh-pill`                    | `src/features/links/shared.tsx` — the "New updates" pill                                              |
| `links-empty`                           | ” — the settled empty state, never the loading bones; a scroller, its bounds are the empty pane       |
| `add-link-url`                          | `src/features/links/link-add-panel.tsx`                                                               |
| `add-link-save`                         | ” — the submit, whose label flips Save→Confirm                                                        |
| `add-link-optional`                     | ” — the "List, tags & note" disclosure                                                                |
| `add-link-list`                         | ” — the optional fields, each named like its label                                                    |
| `add-link-tags`                         | ”                                                                                                     |
| `add-link-note`                         | ”                                                                                                     |
| `add-link-cancel`                       | ” — the explicit discard                                                                              |
| `edit-link-title`                       | `src/features/links/link-edit-panel.tsx`                                                              |
| `edit-link-list`                        | ”                                                                                                     |
| `edit-link-tags`                        | ”                                                                                                     |
| `edit-link-note`                        | ”                                                                                                     |
| `edit-link-save`                        | ”                                                                                                     |
| `edit-link-cancel`                      | ” — the explicit discard                                                                              |
| `list-picker-search`                    | `src/components/links/list-command.tsx`                                                               |
| `list-picker-create`                    | ” — the Create row                                                                                    |
| `tag-picker-search`                     | `src/components/links/tags-command.tsx`                                                               |
| `tag-picker-create`                     | ” — the Create row                                                                                    |
| `tag-picker-rows`                       | ” — the rows' scroller, for `childOf`                                                                 |
| `tag-picker-done`                       | `src/components/links/tags-field.tsx`                                                                 |
| `link-options`                          | `src/features/links/link-row-menu.tsx` — a row's ⋯                                                    |
| `link-menu-<action>`                    | ” — `edit` `pin` `unpin` `archive` `unarchive` `remove` `restore` `delete`                            |
| `link-menu-read`                        | ” — **Read**: the reader on a link with a copy, the capture screen on one without                     |
| `link-destroy-submit`                   | `src/features/links/link-destroy-confirm.tsx`                                                         |
| `reader-tab-<tab>`                      | `src/features/reader/reader-screen.tsx` — `read` `screenshot`; their BOXES are measured               |
| `reader-screenshot`                     | ” — the screenshot in its tab; a press opens the viewer                                               |
| `reader-screenshot-close`               | `src/features/reader/screenshot-viewer.tsx` — the viewer's ✕                                          |
| `reader-keep-read-mode`                 | `src/features/reader/reader-screen.tsx` — _Keep a read-mode copy_, to the capture screen              |
| `reader-close`                          | `src/features/reader/topbar.tsx` — the ✕ (`<prefix>-close`; the capture screen's is `capture-`)       |
| `links-title`                           | `src/features/links/topbar.tsx` — the view the route projects                                         |
| `links-search-toggle`                   | ” — summons the search row                                                                            |
| `links-search-input`                    | `src/features/links/search-bar.tsx`                                                                   |
| `links-search-clear`                    | ”                                                                                                     |
| `links-search-advanced`                 | ” — opens the advanced sheet                                                                          |
| `advanced-search-<field>`               | ” — `text-all` `text-any` `text-none` `url` `title` `note`                                            |
| `advanced-search-submit`                | ” — also `-clear`, `-close` (the sheet's ✕, `components/ui/sheet.tsx`)                                |
| `links-select-links`                    | `src/features/links/more-options-menu.tsx` — enters bulk edit                                         |
| `links-lock-app`                        | ” — relocks the app                                                                                   |
| `links-view-options`                    | ” — opens the View options sheet (`src/features/links/view-options.tsx`)                              |
| `view-<control>`                        | `src/features/links/view-options.tsx` — `layout` `sort-on` `sort-order`, `view-options-close`         |
| `view-<layout>-<option>`                | `src/components/layout-options-controls.tsx` — the sheet's options; a choice's item adds `-<value>`   |
| `bulk-count`                            | `src/features/links/bulk-edit-bar.tsx`                                                                |
| `bulk-<action>`                         | ” — `exit` `select-all` `copy` `move` `more` `remove` `restore` `delete`                              |
| `bulk-menu-<action>`                    | ” — `edit-tags` `pin` `unpin` `archive` `unarchive` `delete-copies`                                   |
| `bulk-delete-copies-submit`             | ” — Delete copies' confirm, behind `bulk-menu-delete-copies`                                          |
| `bulk-tags-save`                        | `src/features/links/bulk-tags-dialog.tsx`                                                             |
| `list-picker-rows`                      | `src/components/links/list-command.tsx` — the rows' scroller, for `childOf`                           |
| `list-menu-<action>`                    | `src/features/settings/lists-section.tsx` — `move-to` `lock` `unlock` `remove-lock`                   |
| `app-lock-set`                          | `src/features/settings/misc-section.tsx` — also `app-lock-remove`                                     |
| `layout-source-<source>`                | `src/features/settings/appearance-section.tsx` — `sync` `local`; also `theme-source-<source>`         |
| `appearance-<source>-<layout>-<option>` | `src/components/layout-options-controls.tsx` — e.g. `appearance-sync-list-tag-lines`, its items `…-3` |
| `lock-dialog-<part>`                    | `src/components/lock-password-dialog.tsx` — `password` `checkbox` `submit` `error`                    |
| `app-lock-pane`                         | `src/components/app-lock-gate.tsx` — the gate is up                                                   |
| `list-lock-pane`                        | `src/features/links/main.tsx` — a locked list's pane is up                                            |
| `lock-pane-<part>`                      | `src/components/lock-pane.tsx` — `password` `unlock` `error`                                          |
| `settings-open-navigation`              | `src/features/settings/topbar.tsx`                                                                    |
| `settings-close`                        | ” — returns to the links route                                                                        |
| `settings-title`                        | ” — the active section's label                                                                        |
| `settings-nav-<section>`                | `src/features/settings/sidebar.tsx`                                                                   |
| `settings-back`                         | `src/features/settings/settings-kit.tsx` — a sub-view's back link (its label repeats the title)       |
| `measure-stall-reading`                 | `src/features/settings/data-section.tsx` — measurement bundles only (`measure:data:<platform>`)       |
| `measure-begin-<label>`                 | `src/components/measure-probe.tsx` — also `measure-end`; measurement bundles only                     |
| `export-data-format-<format>`           | ” — `bracemark` `netscape` `csv` `text` export radio rows                                             |
| `extraction-mode-<mode>`                | `src/features/settings/link-previews-section.tsx` — `off` `saves` `all` radio rows                    |
| `extraction-count-<bucket>`             | ” — the number in `done` `pending` `will-retry` `wont-retry`                                          |
| `extraction-progress`                   | ” — "N of M links previewed."                                                                         |
| `extraction-generate-all`               | ” — also `extraction-pause`, which replaces it while the job runs                                     |
| `delete-all-open`                       | `src/features/settings/data-section.tsx`                                                              |
| `delete-all-confirm`                    | ” — the confirmation checkbox row                                                                     |
| `delete-all-submit`                     | ” — the destructive action                                                                            |
| `delete-all-complete`                   | ” — renders only after a successful wipe                                                              |
| `delete-account-open`                   | `src/features/settings/account-section.tsx`                                                           |
| `delete-account-password`               | ” — the fresh-proof password re-entry                                                                 |
| `delete-account-confirm`                | ” — the confirmation checkbox row                                                                     |
| `delete-account-submit`                 | ” — the destructive action                                                                            |
| `change-password-open`                  | `src/features/settings/account-section.tsx` — the Account row                                         |
| `change-password-username`              | ” — the read-only username above the proof                                                            |
| `change-password-current`               | ” — the current-password proof                                                                        |
| `change-password-new`                   | ” — the new-password field (`NewPasswordField`); its revealed box is `change-password-new-shown`      |
| `change-password-submit`                | ” — Change password                                                                                   |
| `change-password-show-new`              | ” — the done screen's "Show my new password"                                                          |
| `change-password-shown-new`             | ” — the new password that opens, as text                                                              |
| `change-password-done`                  | ” — the done screen's Done                                                                            |
| `change-key-open`                       | `src/features/settings/account-section.tsx` — the Account row                                         |
| `change-key-<part>`                     | `src/features/settings/change-key-view.tsx` — `current` `prepare` `shown-password` `check` `commit`   |
| `data-move-notice`                      | `src/components/data-move-notice.tsx` — the library is still being copied to a new key                |
| `data-move-gate`                        | ” — the same, in place of a first sync that can't start                                               |
| `data-move-continue`                    | ” — copy on this device                                                                               |
| `recovery-code-open`                    | `src/features/settings/account-section.tsx` — the Account row                                         |
| `recovery-code-current`                 | ” — the current-password proof                                                                        |
| `recovery-code-submit`                  | ” — Generate (its label is the state: "Generate new code", "Generating…")                             |
| `recovery-code-minted`                  | ” — the done screen's ✓ line, whose words say whether a previous code was retired                     |
| `recovery-code-shown`                   | ” — the code, as text (`ShowOnceSecret`'s `testID`)                                                   |
| `recovery-code-done`                    | ” — the done screen's Done                                                                            |
| `create-account-username`               | `src/features/auth/create-account-form.tsx` — the one step                                            |
| `create-account-password`               | ” — the password (`NewPasswordField`); its revealed box is `create-account-password-shown`            |
| `create-account-submit`                 | ” — Create account                                                                                    |
| `create-account-error`                  | ” — a failure other than a taken username                                                             |
| `welcome-create-recovery`               | `src/components/welcome-gate.tsx` — step 1, Create recovery code                                      |
| `welcome-skip-recovery`                 | ” — Skip for now                                                                                      |
| `welcome-recovery-code`                 | ” — the code, as text (`ShowOnceSecret`'s `testID`)                                                   |
| `welcome-recovery-continue`             | ” — Continue, once the code is shown                                                                  |
| `welcome-check-username`                | ” — step 2, the check's locked username (`LockedUsernameInput`)                                       |
| `welcome-check-password`                | ” — step 2, the check's password                                                                      |
| `welcome-check-submit`                  | ” — Sign in to check                                                                                  |
| `welcome-check-error`                   | ” — its empty / mismatch message                                                                      |
| `welcome-show-password`                 | ” — "Forgot your password? Show it again"                                                             |
| `welcome-shown-password`                | ” — the held password, as text                                                                        |
| `welcome-check-continue`                | ” — Continue, once the check passes                                                                   |
| `welcome-skip-check`                    | ” — Skip                                                                                              |
| `welcome-import`                        | ” — step 3, Import bookmarks                                                                          |
| `welcome-start`                         | ” — step 3, Start using Bracemark                                                                     |
| `share-title`                           | `src/features/share/share-specimen.tsx` — the payload title                                           |
| `share-url`                             | ” — the normalized address                                                                            |
| `share-add`                             | `src/features/share/share-screen.tsx` — the Save action                                               |
| `share-list-row`                        | ” — the current destination disclosure                                                                |
| `share-tags-row`                        | ” — the current tag-set disclosure                                                                    |
| `share-saved`                           | ” — the durable-save confirmation                                                                     |
| `share-signed-out`                      | ” — the no-session terminal state                                                                     |
| `share-no-url`                          | ” — the no-HTTP-URL terminal state                                                                    |
| `share-quota`                           | ” — the at-cap terminal state                                                                         |
| `share-list-input`                      | `src/features/share/share-list-picker.tsx`                                                            |
| `share-list-create`                     | ” — the new-list action                                                                               |
| `share-tag-input`                       | `src/features/share/share-tags-picker.tsx`                                                            |
| `share-tag-create`                      | ” — the new-tag action                                                                                |
| `share-close`                           | `src/features/share/share-kit.tsx` — the process/surface exit                                         |
| `share-back`                            | ” — a picker's header control, back to the compose screen                                             |
| `share-backdrop`                        | ” — the dismiss layer behind the panel; a flow asserts its ABSENCE, never taps it                     |
| `subscription-plan`                     | `src/features/settings/subscription-section.tsx` — the current plan's name                            |
| `subscription-refresh`                  | ” — re-reads `GET /v1/iap/status`                                                                     |
| `subscription-price-<plan>`             | ” — the upgrade card's price: the store's, or the planning placeholder                                |
| `subscription-upgrade-<plan>`           | ” — the upgrade card's button; enabled only once the store returned the product                       |
| `subscription-restore`                  | ” — Restore purchases                                                                                 |
| `subscription-notice`                   | ” — the result notice; also `subscription-error`                                                      |
| `paywall`                               | `src/contexts/paywall-provider.tsx` — the upgrade dialog is up                                        |
| `paywall-<action>`                      | ” — `upgrade` `dismiss`                                                                               |
| `contract-vectors-pass`                 | `src/app/contract-vectors.tsx` (dev-only)                                                             |
| `contract-vectors-fail`                 | ” — carries the failing check names in its text                                                       |
| `vector-<check>`                        | ” — one per vector, `PASS`/`FAIL`/`RUNNING`                                                           |
| `tls-check-pass`                        | `src/app/tls-check.tsx` (dev-only) — every fetch negotiated the hybrid key exchange                   |
| `tls-check-fail`                        | ” — carries the failing check names                                                                   |
| `tls-<check>`                           | ” — one per check: `provider` (Android), `fetch`, `expo-fetch`                                        |

The `contract-vectors` and `tls-check` ids are the groups NOT in the shipped
app: each screen returns a `<Redirect>` in production. Exactly one of `-pass`/`-fail` ever
renders, and neither renders while checks are still running, so a flow that
asserts the pass marker cannot pass by catching the screen mid-run.

The `share-*` group is the opposite special case: none of those ids is in the
main app route tree. Seeing one after Safari's system sheet or Android's
`ACTION_SEND` is the far-side proof that the dedicated share host mounted; a
successful system tap or `am start` status alone is not a pass.

The recovery-door ids are deliberately **distinct** from the password ones rather
than shared. The two modes never mount together, so reuse would work — but the
flows read as prose, and `sign-in-recovery-submit` says which door was opened
where a second `sign-in-submit` would not. The two mode toggles are ids for the
same reason everything else here is: their labels are sentences ("Forgot your
password? Use a recovery code"), and a flow keyed to a sentence turns a wording
edit into a red run. The two error ids exist so the failure paths — a wrong
password, a wrong recovery code — have something legal to assert on; the message
text itself is copy.

The `links-nav-*` group is derived from the row's SELECTION, not its label, and
the three system lists are the only ones a flow can name outright
(`links-nav-list-my-list`, `-archive`, `-trash` — `MY_LIST_ID` and friends in
`packages/shared/src/sync/system-lists.ts`); a user list or tag gets the same
shape around its uuid. Two reasons, and the second is the load-bearing one.
Every label here is renameable user data — even the system three
(`settings/lists-section.tsx`). And with the drawer open, the links topbar is
still in Android's hierarchy behind it showing the current list's name, so
`tapOn: 'My List'` is ambiguous there and resolves to the node underneath:
[app-drivers.md](./app-drivers.md), _a text match can resolve to a node under the
drawer_.

A user list or tag row is reached without knowing its uuid by requiring BOTH
halves on one element — `id: 'links-nav-list-.*'` (Maestro's `id` is a regex) and
`text:` the fixture's name. The pair cannot resolve to the topbar title, which
carries the name and no id, and the flows use it wherever a list they created is
the destination (`link-editor.yaml`).

**The editor field ids exist because the fields' names repeat their labels.**
Every native editor draws a muted `<Text>` label over each control, and the
control's accessible name starts with the same word — measured on iOS, the add
panel exposes a `List` label node ahead of the `List: …` combobox, and a `Note`
label ahead of the textarea — so `tapOn: 'List'` resolves to the label. The picker
ids are FIXED rather than props: every host (both editors, the move-to and bulk
dialogs) mounts one picker at a time, which is the same bargain the share sheet's
`share-tag-create` makes. Tag rows inside a picker take no id; they are checkboxes
named by the tag, and a removal is scoped to the picker's rows with `childOf: {
id: 'tag-picker-rows' }` — required on Android, whose tree keeps the editor behind
the portaled picker, where the Tags trigger renders each chosen name as its own
text node; an unscoped tap on the name hit that node. The row menu's `link-menu-*`
ids are the drawer rule again: the menu is a portal over the list, and "Archive"
is also a drawer row and, once there, the topbar's title.

**A combobox's name carries its value.** The native `ListSelect` trigger was
named plain `List`, which overrode the child text, so neither VoiceOver nor a flow
could read which list a link was filed in. It now reads `List: Work / Reading`,
as `TagsField` already read `Tags: reading, work` ([accessibility.md](./accessibility.md),
_naming things that have no visible label_), and the editor flows assert the
persisted list and tags through those two names. A pin reaches the row's name the
same way: the pinned badge's label is folded into it ("…, journal.example.net,
Pinned"), so `link-lifecycle.yaml` asserts the pin on the row itself as well as
off the menu (`link-menu-unpin` replacing `link-menu-pin`). It did not for a long
time, and the flow read the menu alone: the label was an `aria-label` on an icon,
which react-native-svg drops ([accessibility.md](./accessibility.md), the note at
the top).

`add-link-save` is the sharpest case for why these are ids and not text: its label
is `Save` until a malformed/duplicate/trashed warning relabels it `Confirm`, so
there is no stable string to tap even setting the rule aside. The URL field also
carries `aria-label="URL"`, which is not a substitute — see below.

What the flows do bind to by name is an **accessible label**, never body copy:
`add-link.yaml`'s `tapOn: 'Add link'` resolves to the FAB's `aria-label`
(`add-link-fab.tsx`), which is why that one needs no id.

**A `testID` and an `aria-label` are different jobs; the sign-in fields needed
both.** They were `Input`s whose only label was a visually adjacent `<Text>`, with
no `aria-label` and no association — RN has no `<label for>` — so VoiceOver
announced an unnamed text field. That is the same class of miss
[accessibility.md](./accessibility.md) exists to catch, and it is why "an
unlabelled control is untestable as well as inaccessible" is the framing above
rather than a slogan. The fields now carry `aria-label` and `aria-invalid`
alongside their ids, matching `new-password-field.tsx`.

### cross-client sync

Hub and spoke, not a complete graph: every client writes, at least one
independent client reads, and both native platforms run the frozen vectors and
both web ⇄ mobile directions. The contract legs keep ONE registry id each across
iOS and Android (`CONTRACT-*-001`, with both platform traits); a result line
names its platform from the run manifest.

| case                                            | client that writes → client that reads                     |
| ----------------------------------------------- | ---------------------------------------------------------- |
| `CONTRACT-WEB-MOBILE-001`                       | web → iOS, web → Android                                   |
| `CONTRACT-MOBILE-WEB-001`                       | iOS → web, Android → web                                   |
| `CONTRACT-KEY-NATIVE-001`                       | iOS → web, Android → web, under a new key                  |
| `CONTRACT-KEY-WEB-001`                          | web → iOS → web, web → Android → web, under a new key      |
| `EXT-SYNC-001` / `-002`                         | web → browser extension, browser extension → web           |
| `SYNC-REFRESH-PILL-WEB-001`                     | web profile → an engaged web profile                       |
| `SYNC-PREVIEW-ENGAGED-WEB-001`                  | web profile's extraction → an engaged web profile          |
| `SYNC-PREVIEW-ENGAGED-IOS-001` / `-ANDROID-001` | web profile's extraction → an engaged native list          |
| `SYNC-REFRESH-PILL-IOS-001` / `-ANDROID-001`    | web profile → an engaged native list                       |
| `SYNC-CONFLICT-001`                             | web ⇄ Android, both offline, on one link                   |
| `SYNC-BLOCKED-001`                              | web → the server's quota gate → an independent web profile |
| `SYNC-CURSOR-001`                               | two web profiles saving at once, one commit held           |
| `SYNC-LISTING-001`                              | a web profile signing in while another one saves           |
| `SYNC-RETRY-001`                                | a first sync cut short, a delete elsewhere, then the retry |
| `SYNC-TABS-001`                                 | two tabs of one profile → an independent web profile       |
| `SYNC-RETURN-WEB-001`                           | web profile → a web window coming back into focus          |

**The refresh pill is reached through the ⋯ menu's Sync, and that is the
point.** A press is the one trigger whose moment the case controls, and it caught
that path promoting past the pill
([client-queries.md](./client-queries.md), _the staged snapshot rule_). It is not
the only one: a return to the window and a visible tab's poll run cycles too
([local-first-sync.md](./local-first-sync.md), _retrying a failure_).
`SYNC-RETURN-WEB-001` covers the return, with a `focus` event it sends itself, since
Playwright holds every page focused. The poll stays at unit level.

**`SYNC-CLOSE-GUARD-001` closes the page with `runBeforeUnload`**, which a plain
`page.close()` skips. It holds an upload to keep an edit unsent, so it also sees the
ring round the ⋯ button.

**`SYNC-CONFLICT-001` proves the documented LWW result, not a merge.** The device
reconnects first and pushes its title; the web profile reconnects second, finds
the server changed since its base, resolves local-wins, and pushes over it
([local-first-sync.md](./local-first-sync.md), _conflict policy_). Both clients
end on the web title; the device's edit is the one the policy drops, and the
case asserts it is gone from the device after a pull. The conflict matrix itself
(fast-forward vs conflict, apply-time re-reads) stays at unit level. The device's
push is read off Settings → Data ("Last synced" with nothing waiting), because
the ⋯ trigger's name reads the same during a cycle as after one.

**`SYNC-CURSOR-001`, `-LISTING-001`, `-RETRY-001` and `-TABS-001` are the cases where
two clients are busy at the same moment**,
which every row above them avoids: there one client writes and another reads
afterwards, in turn. Each used to end with the two sides disagreeing in silence
— the cycle complete, the queue drained, the indicator idle
([local-first-sync.md](./local-first-sync.md), _the cursor is a claim_ and _two
tabs, one queue_). The engine's specs hold the decisions, against a server model
and two copies of the module; what only this layer has is the real things those
stand in for — the Durable Object's clamp and keyset pull, R2's paged listing,
two profiles with a store each, two tabs with ONE store and a Web Lock between
them, and the gate's own Try again.

They are built on one instrument, `web/fixtures/hold.ts`: **hold one request of
one page, and release it on command.** A uniform delay cannot produce these
races — every client slows down together and the order of arrivals never
changes. They need one transfer of one client to stay out while another client
gets a whole cycle in, and holding a single request is exactly that: the held
request is the app's own and goes on unmodified, and every other page's traffic
is untouched, so whatever the other client then does it does unaided. Three
things about using it:

- **A device's first sync starts inside `launchApp`**, the moment its sign-in
  lands, so a route added after `launchApp` returns is already too late for it.
  `LaunchOptions.prepare` runs on the fresh context before the account ceremony
  for that reason (`SYNC-LISTING-001`, `SYNC-RETRY-001`).
- **Only two things are ever changed on the wire, and each case names its own.**
  `SYNC-LISTING-001` rewrites the listing's `limit`, so that six links page the
  way six thousand do — a legal answer, since the api may return fewer than it
  was asked for. `SYNC-RETRY-001` fails blob downloads, which is the dropped
  connection it is about. No clock is mocked and no response body is edited.
- **`SYNC-RETRY-001` must recognise a blob read in every shape the stack sends
  one.** Through the api's blob route a read has no key in its URL: every read
  is the same POST to `BLOB_PATH`, and the path is in the token in its body
  ([api-contracts.md](./api-contracts.md)). Only a presigned R2 URL or the dev
  proxy has a URL ending in `.enc`. When the route arrived, the case matched only
  `.enc` and let every POST through as an upload. So it broke nothing, the
  first sync went through, and the case waited for a Try again that never came.
  It reads the token's payload for that reason, and a new read shape needs
  adding there. This case is in `web`, so its failure also skips the dependent
  `capacity` project.
- **`SYNC-RETRY-001` then sits out the gate's own retries, about a minute of
  them.** A dropped connection is transient, so the gate retries it behind
  "Retrying…" on `INITIAL_SYNC_RETRY_DELAYS_MS` before it offers Try again
  ([local-first-sync.md](./local-first-sync.md), _retrying a failure_), and every
  one of those attempts meets the same broken downloads. The case waits for the
  line and then the button, with a deadline derived from that schedule.
- **The library is built through the app, never from the paged-library
  fixture.** That fixture's ids all sort after any random id, so a link saved
  during a listing could never land BEHIND it and the case would pass on the
  engine that lost links.
- **The behind link is looked for by scrolling, not by its absence.** The case
  saves until one link lands ahead of the listing, which can take a couple of
  dozen saves; the behind link is the oldest of them, and past ~18 rows the
  virtualizer has not mounted it. Read as `toHaveCount(0)`, that was a flake
  that looked exactly like the bug the case guards — the reader had downloaded
  the link, and it was in the store, one screen down.

`SYNC-TABS-001` reads the server the only honest way — through a device that
has nothing but what the server gives it — because the failure it guards left
the local store correct and the server wrong.

⚠ **`SYNC-BLOCKED-001` fills a real account with real bytes, and nothing lowers
the ceiling for it.** Eleven 10 MiB preview files (`web/fixtures/heavy-library.ts`,
random so they cannot compress) against the free plan's 100 MiB: content puts
drain before metadata puts and the gate reads usage as it stood before each sign
batch, so the one content chunk lands and the links behind it are refused. The
case asserts the Data card's storage-full sentence and the ⋯ trigger's "storage
full" name, that neither turns into "Sync failed" after a retry, and that an
independent profile never receives the refused links. It ends by deleting all
data, which is what gives the local R2 its 110 MiB back — a run that FAILS before
that line leaves them in `apps/bracemark-api/.wrangler/` until
`npm run clean:local` (_cleaning local state_, below).
Writing the size map directly, or a test-only ceiling, would prove the UI
against a state the server never reached.

### scale, loading and offline

The Phase 8 cases, and the one decision in each that a reader would otherwise
have to rediscover.

**Paging a real library** (`SCALE-WEB-001`, `SCALE-IOS-001`/`-ANDROID-001`). The
generated library pins every 37th link, so most pins sit pages deep in the date
order — exactly where the pinned overlay's "excluded from the rest"
([client-queries.md](./client-queries.md), _the pinned overlay_) either holds or
shows the link twice. The fixture computes Show All's expected order from the
entities it hands the importer. On web every rendered row carries the
virtualizer's `data-index`, so the case requires each deep pin's two date
neighbours to be CONSECUTIVE indices and the known last row to sit at exactly
`pins + rest − 1` — one extra row anywhere above it and that index is off by
one. Native has no index, and its rows print a title the generator repeats
every 24 links, so a flow can only scroll to a row that prints its (unique)
address: the runner picks deep pins whose upper neighbour is such a row, and
reads the two neighbours' bounds back to back (`assertClosedOver`). Breaking the
exclusion (`readRest` handed no pinned paths) fails the web case on its first
pin, counted twice. The native case's first wait, `PIN_0` straight after the
drawer pick, is also the only thing that sees a pick land away from the top: the
rows it arrives at look right, and the failure reads as a missing pin
([client-queries.md](./client-queries.md), _the row key_ under pagination).

**The web first read, held** (`SKELETON-WEB-001`). The skeleton exists only
until the links page's first `readLinks` answers — tens of milliseconds — so a
second tab of the same origin (`web/fixtures/store-hold.ts`) holds a read-write
transaction on the `items` store, and IndexedDB queues the app's own read-only
one behind it. It is contention, not a stub: nothing in the app is replaced,
nothing is written, and it is the wait a long import in another tab really
causes. The session, `syncMeta` and `localSettings` stay readable, so the shell
comes up; the card variant is reached through the DEVICE layout setting for
that reason — the synced one lives in `items` too and would read as the default
while held. The case checks the bones are painted inside the viewport (a grid,
for cards), the status region's polite announcement, and the rows arriving on
release without a reload. Observed while held and not chased: the sidebar says
"No tags yet" and lists no system lists — a read that has not answered is drawn
as an empty one.

**The native loading state** (`SKELETON-NATIVE-001`). The native bones are not
reachable honestly: expo-sqlite answers on the device in a frame, and nothing
outside the app can hold that read without replacing the data hook — which is
the one thing the case may not do. What a person with a real library does wait
through on a new phone is the first pull, "Decrypting your links…", and the
network is something a runner can hold. So the case signs in to a 1,000-link
account with the api throttled (unthrottled, the whole pull finished inside the
seconds it took to get iOS's "Save Password?" sheet off it), freezes the api
once the first-pull progressbar is on screen, reads it held — its bounds, and
ink in the band around it — and thaws: the SAME pull finishes into the links
screen with no retry or relaunch. The list bones stay covered at component
level. They DO show on the Pixel 8 AVD straight after that pull — photographed
once, with the topbar's title still blank — because the first read of a
thousand links lands in frames busy enough that a single Maestro wait for the
rows failed in under a second on a hierarchy read; `parts/loading-released.yaml`
paces that wait. A slow frame is not a lever, so nothing asserts on it. Android
also folds the progressbar's value into its name ("Decrypting your links, 440 of
2,073 items"), where iOS names it by the label alone; the parts match both.

**Bulk mode at an offset** (`VIEWPORT-BULK-001`). The claim is the scroll
position, and the position is the row crossing the list's top edge: FlashList
anchors that one. Rows BELOW it may legitimately move — bulk mode hides each
row's ⋯, so a title that wrapped around it re-measures a line shorter (measured
on iOS: the first fully visible row rose 20pt while the anchor held). Every
full-height row in the list must also carry ink in every state.

**The keyboard** (`VIEWPORT-KEYBOARD-001`). Three surfaces: the add panel (URL
on arrival, then the multiline Note, which return cannot dismiss), the links
search box, and — Android only — the share sheet's tag picker, whose field
submits instead of blurring. Each is measured against the keyboard's real
frame, then dismissed by the app's own path: a tap on the panel's chrome, a drag
on the results, a tap on the sheet's gap — never `hideKeyboard`. Each dismissal
must leave the surface and its draft in place. The search box is visited twice,
because its pane is two different things: over results the exit is the drag, and
over a search that matched nothing the list is not mounted at all — the empty
state stands in for it, and has to be a scroller to answer anything
([soft-keyboard.md](./soft-keyboard.md), _dismissal_, 2). There the runner taps
the bare pane above the keyboard and then, with the box refocused, drags it;
after each the search must still be committed, the box still holding its word.
Both gestures are made on both platforms, and they are not one check twice: the
drag is `on-drag`'s on iOS and `"handled"`'s on Android. iOS's share sheet is left out
because its panel leaves the accessibility tree while the keyboard is up
([soft-keyboard.md](./soft-keyboard.md), _verifying any of this_); a pass there
would be a coordinate tap with nothing to confirm against.

⚠ **On Android the drag is explicit touch events, because `input swipe` can
arrive as a tap.** The case was intermittently red there (4 of 8 runs): the drag
on the search results opened the link under the finger. That was the driver,
not the app. `input swipe` waits for the app to finish each injected event and
spends only what is left of its duration on moves. A touch-down the dev build
was slow to finish, which happened right after Maestro had typed and read the
hierarchy, left no time for any move, so the app got a DOWN on a row and an UP
far above it. No view saw a move, so the list never took the gesture and the
row's `Pressable` fired on release. A finger cannot produce that, because the
platform delivers a busy app its batched moves before the UP. The runner now
drags with one `input motionevent` per step (`androidDrag`,
`runner/mobile.ts`), and `keyboardGone` still requires the search box on screen
afterwards, so a regression to a tap is still caught by name. Measurements and
the AOSP mechanism: [app-drivers.md](./app-drivers.md), _`input swipe` can
arrive as a tap_.

⚠ **An iOS simulator can hide its software keyboard with Simulator's setting
correctly off.** The simulated device remembers a hardware keyboard
(`HardwareKeyboardLastSeen` in its `com.apple.keyboard.preferences`) and then
minimizes the software one to nothing — measured on iOS 26.5: a caret and an
edit menu, no keys. Every earlier keyboard-shaped flow would have passed on it.
The iOS preflight now refuses such a device and prints the `simctl` commands
that clear it — a device REBOOT, not a SpringBoard restart, which left
SpringBoard segfaulting mid-run for hours afterwards
([app-drivers.md](./app-drivers.md), _the software keyboard_).

**Offline** (`OFFLINE-WEB-001`, `OFFLINE-IOS-001`/`-ANDROID-001`, `PWA-*`). Web
cuts the browser with `context.setOffline` on a page that stays open; the dev
server has no worker, so a reload is the PWA target's. Android removes its api
route (a refusal); iOS freezes the api (a hang) — the two platforms meet the two
fault shapes a phone does. The native part starts with a cold start while cut
off, which is secure-store and SQLite with no server to ask. Every case ends
with an independent web profile reading the drained queue, pulled until it
does, since a device given the api back may still be pushing.

`OFFLINE-WEB-001` found an app bug on its first run: offline, one sidebar click
took the open links page to Chrome's error page — `router.push` fetches the
route's RSC payload and falls back to a full document load when it cannot. The
links page's view changes now go through the History API
([search.md](./search.md), _two writers, not a mirror_); the same click
before the fix fails the case at its first view change.

**`OFFLINE-WEB-001` reconnects without a press.** Once the network is back it
touches nothing and waits for `pendingOps` to empty. The retry the failed
cycle scheduled, started at once by `online`, is the only thing that can empty
it ([local-first-sync.md](./local-first-sync.md), _retrying a failure_, L3). It
used to press Sync there, which drained the queue by hand and could not see
that layer. It reads the queue, not the ⋯ button: the button reads plain "More
options" while a cycle is still running, too. Measured 2026-10-23 against the
provider with `retries.watch(cycle)` removed in the running dev server: the
case failed with "the queue did not drain on its own" (received 2). In the
same run, `SYNC-RETRY-001` without the first sync's local-only drop failed on
the deleted link (`toHaveCount(0)`, received 1).

**The server gone** (`OFFLINE-EXPORT-WEB-001`, `OFFLINE-API-ERROR-WEB-001`,
`SESSION-INVALID-WEB-001`, `PWA-003`, and the native four below). The question
they answer together: a
signed-in, synced user whose server disappears keeps a working library and can
take it away. Each fault shape gets its own case, because the app must answer
them differently:

- **No network.** `OFFLINE-EXPORT-WEB-001` exports as plain text (an ordinary
  download; the backup's save dialog is out of reach — _what e2e may not
  assert_) with the browser offline, and the file carries a link written offline
  and never pushed. The receipt must say the file is this device's copy.
- **The api answers, wrongly.** `OFFLINE-API-ERROR-WEB-001` fulfils every api
  request with 500, then 404 — WITH CORS headers, or the browser would refuse
  the response and the app would see the offline case again (a probe during
  authoring counted real 500s and 404s arriving). Only the api is gone, so the
  page can reload, and that is the sharp half: a boot that read either status as
  "signed out" would wipe a library it could no longer re-download. It then
  exports, and drains the queue to a second profile once the api returns.
- **The api says the session is dead.** `SESSION-INVALID-WEB-001` revokes the
  session the way a user does — Sign out other devices, from a second profile —
  so the next request earns a real 401. That, and only that, ends in the
  teardown: the local store is counted empty by table name (as `store-hold.ts`
  addresses it) and the page lands on `/sign-in?next=`. Signing back in brings
  the library back from the server — and the sign-in screen says this device
  was signed out from another. Which 401s may wipe is
  [sessions.md](./sessions.md)'s rule.
- **The api says the session is over, but not to forget.** Every other ending
  keeps the library. `SESSION-EXPIRED-WEB-001` expires the session the way a
  user does — a password change on a second profile (`session_expired`); the
  page pauses sync in both its tabs, keeps its library and an edit queued while
  paused through a reload, resumes in the other tab with the new password, and
  the queued edit reaches a fresh reader. `SESSION-UNKNOWN-WEB-001` replaces the
  stored token with one the server never issued — what a purged row looks like
  from the device (`session_unknown`) — and resumes the same way.
  `SESSION-UNKNOWN-NATIVE-001` is its twin on a device, where the stored token
  is out of reach: the runner deletes the account's session rows from local D1
  instead (`seed/sessions.ts`, beside the plan grant in `seed/plan.ts`; both go
  through `seed/d1.ts`).
  `SESSION-RACE-WEB-001` holds a menu sign-out request while another tab resumes,
  requires the sign-out dialog to close after the superseded request settles,
  then delivers a revoked response for the old token. The replacement session
  and a link queued after resume must survive that response and a reload.
  `WEB-ACCOUNT-003` reloads with the device clock two years ahead: still signed
  in, library intact.
- **Two accounts take turns on one profile.** `WEB-ACCOUNT-004` signs out, creates
  a second account on the same profile, writes and syncs as it, signs out, and
  signs the first back in. The second account starts empty and its first write
  lands; the first finds its own library and nothing of the second's. It pins
  `setSession`'s order — wipe, then claim or seed the store's ownership, then
  persist — which a single-account case never exercises: a seed that lands
  before the wipe fails the second account's first write, and a sign-in that
  leaves the claim to a sync cycle fails the first account's pull.
- **No username in an address or a header.** `WEB-ACCOUNT-005` takes the same
  three journeys — Settings → Account's recovery-door check, a second account's
  creation, the first one signing back in — and records every request the
  profile sends the api. Neither username may appear in a URL or a header value
  of any of them, and each lookup's body must have named one, which is the
  positive control: a client that stopped asking would otherwise pass with
  nothing to have leaked. It is the browser's half of a published sentence
  ([api-contracts.md](./api-contracts.md), _a GET's query string reaches the
  request log_) — a `fetch` built beside the contract client, or a header a
  wrapper adds, passes every unit spec. Admitted to staging, where it is also
  the deploy gate for that sentence: a tier still running the GET lookups never
  sends the POSTs the positive controls wait for.
- **A web worker that cannot start** ([account.md](./account.md), _the derivation
  pipeline_). `WEB-ACCOUNT-012` wraps `Worker` to append `?fbclid=…` to its URL, as
  in-app browsers do, and requires the main-thread fallback's console line for both
  the account's creation and the sign-in after it. Admitted to staging, where the
  fallback also has to run under the deployed CSP.
- **A key change finished on another device** ([cryptography.md](./cryptography.md),
  _rotating the DEK_). `WEB-ACCOUNT-013` changes the key in one profile, aborts its
  first `data-move/sign` so no file is copied, and closes it. A second profile, signed in
  beforehand, must pause, keep its library and a link added meanwhile, resume with the new
  password, and offer the button rather than start alone. After it finishes, a third
  profile with an empty store must read every link, the queued one included, and the old
  password must be refused. Miniflare's R2 answers here, so it says nothing about how R2
  itself treats the create-only PUT.
- **A key change cut off by a reload** (the same section). `WEB-ACCOUNT-014` holds the
  copy back as `013` does, leaves the page, lets the copy through and opens the app again.
  It must finish with nobody pressing anything, which needs the old key to come back out of
  IndexedDB able to open files, and the session record must hold no old key afterwards.
- **A door rotation whose answer is lost** ([api-contracts.md](./api-contracts.md),
  _a timeout does not mean nothing happened_). Each drops an answer at the browser
  with `page.route`, and records whether the save reached the server, which is
  the half of "lost" the case is about. `WEB-ACCOUNT-009` changes the password
  twice on one form: a save that never arrived ends on "Please try again", and
  one that landed with its reply cut ends on the done screen, settled by the door
  test. A second profile signed in beforehand is then expired, and the new words
  sign in. `WEB-ACCOUNT-011` cuts the reply to the welcome's first mint after it
  landed, requires the "create one again now" message, and signs in with the
  code the next press shows, which proves that code is the live one.
  `WEB-ACCOUNT-010` holds Settings' recovery-code lookup instead, then opens the
  view and presses Generate. The warning must show while the answer is unknown,
  the mint's first request must come after the release (request order, not a
  timer), and the receipt must say the old code was retired. Before the fix only
  staging's latency showed this (`WEB-ACCOUNT-008`), so it is held locally now.
  `NATIVE-ACCOUNT-004` is its twin on a device: the runner freezes the api
  between the sign-in and the view (`runner/api-pause.ts`) and thaws it once
  Generate waits. The freeze stays under the api client's 60 s deadline, because
  a timed-out lookup is also read as "had one" and would pass for the wrong
  reason. 010, 011 and `NATIVE-ACCOUNT-004` were each run against the code
  before their fix, and fail on the assertion they exist for. All four are local
  only, as every interception schedule is.
- **A newer build takes the database.** `VERSION-SKEW-WEB-001`/`002` open each
  local database one version up from a second tab, under an open editor with a
  typed title: the upgrade must not block, the old tab shows the update-required
  banner, and the draft is still on screen ([offline-mode.md](./offline-mode.md),
  _version skew_). The data case then opens a fresh tab, which must show the
  banner while still signed in, not `/sign-in`. The session-schema case also
  attempts Save: the obsolete tab must refuse the write and keep the draft
  available to copy. Isolated profiles: the upgrade is permanent for the profile.

⚠ **An offline DEV-SERVER tab cannot reach Settings.** Found writing
`OFFLINE-EXPORT-WEB-001`: offline, the menu's Settings link took the open page to
Chrome's error page — the same `router.push`-falls-back-to-a-document-load as the
sidebar bug above, on a route the History API fix does not cover. The dev server
runs no service worker (`SerwistProvider disable` in development), so nothing
can supply the route's payload. The web case therefore opens `/settings/data`
in a second tab before the network goes. In the production build a plain tab
registers the worker at sign-in, and the precache carries every route's RSC
payload, so the in-app route works offline there: `PWA-004` proves it in a tab,
`PWA-003` in the installed app.

**The server gone, on a device** (`OFFLINE-EXPORT-IOS-001`/`-ANDROID-001`,
`OFFLINE-API-ERROR-ANDROID-001`, `SESSION-INVALID-NATIVE-001`,
`SESSION-EXPIRED-NATIVE-001`, `SESSION-UNKNOWN-NATIVE-001`). The same three
questions, each answered from outside the app. Export reaches Settings in-app —
native navigation needs no network, so the tab's gap has no native twin — and
the runner reads the plain-text file out of the export's own directory in the
app's cache, `bracemark-exports/<run>/` (`runner/device-files.ts`: the simulator's
data container, or `run-as` on Android's debuggable build), since Maestro sees
the share sheet and not the file. ⚠ That directory's name is written twice, in
`@stxapps/expo-react`'s `data/cache-files.ts` and in the runner, because the
runner asks the app nothing: when the export moved there from the cache root
the reader kept looking in the root, and nothing said so until these cases were
next run on a device. The revoked session is counted the same way: `bracemark-data.db` and its
WAL copied off the device and read with `sqlite3`, non-empty before the revoke
and empty after.

The 500/404 case is **Android only**, and not for want of a lever on iOS: the
emulator reaches the api through its `adb reverse` mapping, so pointing that
mapping at a stand-in (`runner/api-fault.ts`) is a per-device fault that leaves
the real api serving everyone else. The simulator shares this Mac's loopback,
so its `:8787` IS the real api's listener — the only fault it can be given is
the freeze, a hang. The stand-in's body is plain text, not the api's error
shape: a server that has gone does not speak the contract. Its cold start under
404 is the native reload, and must restore the session.

**A push from off screen** (`BACKGROUND-UPLOAD-ANDROID-001`). With the api's route
removed, the device saves a link and is sent to the Home screen. The runner gives the route
back, runs the WorkManager job the app registered (`runner/android-jobs.ts`; its own delay is
15 minutes at least), waits for the job to be gone, and reads the link from a web profile.
The app is never opened again, and its timers are stopped while it is away, so only the job
can have sent it. The case also fails on a job registered with nothing to send. Android only:
iOS has no job to run ([local-first-sync.md](./local-first-sync.md), _a push that outlives
the screen_). ⚠ The process stays alive throughout, because a dev client started with no
screen has no bundle. A job that starts the app from nothing is
`BACKGROUND-UPLOAD-RELEASE-001`'s, by hand (`e2e/mobile/RELEASE.md`).

The receipt's wording is not the subflow's to assert: the cases above export
with the api out of reach and follow it with
`subflows/assert-export-local-copy.yaml`, which finds the sentence that calls
the file this device's copy; `SIGN-OUT-RESIDUE-NATIVE-001` exports online, where
there is no such sentence.

Two things the export flow waits on deliberately (`subflows/export-plain-text.yaml`):

- **The share sheet, not the receipt.** A finished export presents the sheet
  over its own receipt, and the receipt paints a beat FIRST — so the shape
  "poll for the receipt, dismiss a sheet if one is up" ends on the bare receipt
  and the sheet lands on it afterwards (both orders measured on the Pixel 8
  AVD). The flow waits for the sheet, which the run always presents, and puts
  it away before reading the receipt. The measurement leg
  (`measure/flows/dismiss-share-sheet.yaml`) does the same.
- **⚠ Android 16's chooser is titled "Sharing 1 file"**, not "Share": a match on
  `'Share'` does not find it on that image, so both flows match
  `'Sharing \d+ files?'`.

**What a sign-out leaves on a device** (`SIGN-OUT-RESIDUE-NATIVE-001`). The
unit specs under the teardown each guard a place the code knows it writes — the
tables, the freed pages, the cache directories it names
([data-lifecycle.md](./data-lifecycle.md), _what an empty table does not mean_).
This case asks the device instead, and asks about all of it: the runner reads
**every file in the app's sandbox** (`runner/device-files.ts`, `scanAppSandbox`)
and reports which hold a string the case seeded. The account arrives with one
link and one list written on the web; the device signs in, shows both, and
exports the library as plain text, the largest plaintext the app writes outside
its store. The markers are the link's host, its path and the list's name — host
and path apart, so a writer that escapes the slash between them still matches
both — and, on Android, the account's username. Each must be in at least one
file **before** the sign-out, or finding none after would prove nothing; none
may be in any file after it.

Android's sandbox comes across as one `tar` stream through `run-as` and is
scanned on this Mac; iOS is read in place, the data container plus the App
Group container the share extension reads (`simctl get_app_container … groups`),
since the taxonomy's mirror there is plaintext too
([share-sheet.md](./share-sheet.md)). A scan that finds no `bracemark-data.db`
fails rather than passes: the store outlives a sign-out as an empty file, so its
absence means the wrong place was read.

Both scans are written beside the case's artifacts (`N-sandbox-before.json`,
`N-sandbox-after.json`) with **every file they read**, and the second list is the
other half of the case: an inventory of what a signed-out device still holds,
which is where a writer nobody listed shows up. Reading it is a person's job —
no assertion can say whether a file it did not expect is harmless.

Measured 2026-10-08 on the Pixel 8 AVD (Android 16) and the iPhone 17 Pro
simulator (iOS 26.5), green on both. Before the sign-out the markers were in the
export and in the store's WAL, and on iOS the list's name was also in the App
Group's `share/taxonomy.json`; after it, in nothing. The sign-out removed the
export and that mirror and emptied the store.

**The username is a marker because the second list is where it was found.** On
its first run the case was green and the inventory was not: Android's list still
held React Native's OkHttp cache, `cache/http-cache/`, sixteen files of this
app's own api GETs — `password-door?username=…` among the request URLs. Nothing
in the teardown reaches that directory, so the fix went to the source:
bracemark-api now marks every response `no-store`
([api-contracts.md](./api-contracts.md), _no response is cacheable_), and the
same list then held that directory's `journal` and nothing else. With the
username a marker, the header's removal turns this case red on Android.

⚠ **Not on iOS, and the reason is the harness.** These runs are dev builds, and
the dev client's network inspector stores every response in the simulator's
URL cache whatever the api says (same section of api-contracts.md): the
username is in `Library/Caches/com.bracemark.app/Cache.db-wal` after a
sign-out, with `no-store` in place, on a correct app. A marker that can never
be absent proves nothing, so iOS keeps the three content markers, and **what a
release build's URL cache keeps is not measured by any run here**.

⚠ What it cannot see, none of which fails it:

- **Plaintext that is not text.** The markers are searched as UTF-8 and UTF-16
  bytes, so a zip export, a decoded preview image and the OS's app-switcher
  snapshot hold them invisibly.
- **Anything fetched from a saved site.** The link is `.invalid`, so no page,
  preview or favicon was ever downloaded for it and there is nothing of that
  kind on the device to leave behind (_what e2e may not assert_).
- **A process killed mid-write.** What a kill leaves in the scratch directory is
  pinned in `@stxapps/expo-react`'s `lib/device-link-previews.spec.ts`; a flow
  cannot time a kill.
- **Anything it did not seed**, and on iOS the username (above).

**`OFFLINE-EXPORT-IOS-001` is the case the call deadline answers.** With the api
frozen — connections accepted, never answered — only a deadline ends the
export's opening sync refresh. A refusal (Android's removed route) or a 500/404
fails fast without one. When the case was written no api call had a deadline,
and the export sat on "Refreshing from the server…" for the flow's whole
six-minute budget. Every contract call now has one
([api-contracts.md](./api-contracts.md), _deadlines_), so the refresh's first
call fails the cycle after 60 s and the export carries on as this device's
copy. Measured 2026-11-02 on the iPhone 17 Pro simulator (iOS 26.5): green, the
leg from the save to the receipt taking 1m 16s.

⚠ **Green here does not pin the single try.** `ApiTimeoutError` is deliberately
not retried (`api/retry.ts`). Retrying it would cost `withRetry`'s four tries,
about four minutes on the sync step, which still fits the flow's budget, so this
case stays green. `retry.spec.ts` is what catches that.

### subscriptions

The Phase 9 cases, and the line each draws between what a run may do to a
store and what it may not. Nothing here buys anything. A paid state is the
existing `manual` purchase row (`web/fixtures/plan.ts` over `seed/plan.ts`) —
a production state, and the one the api's fold already treats as a comp — and
its end is the same row **canceled with a past expiry** (`lapsePlan`), which
is how a comp ends: a deleted row is a state no account reaches. Provider
truth — a card, a webhook, a store receipt, a restore — is release
qualification (`web/RELEASE.md`, `mobile/RELEASE.md`), because it needs a
sandbox account and leaves a live sandbox subscription behind.

| case                  | surface                              | what it proves                                                                                                                                                                                                                                                                                |
| --------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `IAP-WEB-001`         | web                                  | a free account's card prices from Paddle's preview; Upgrade creates a real sandbox transaction and opens the overlay; closing it returns the card live, with no error and still free; a second press re-uses the transaction; the `?_ptxn=` payment link opens the checkout and strips itself |
| `IAP-NATIVE-001`      | iOS                                  | the App Store sandbox returns the Plus product (the button enables, the price is the store's); Upgrade raises StoreKit's own prompt; Cancel returns the card live, with no error and still free                                                                                               |
| `IAP-ENTITLEMENT-001` | web, browser extension, iOS, Android | a grant written while the client is running reaches it through that client's own refresh — the Subscription section's Refresh, or the popup's next open — and the same press that opened the paywall now opens the feature                                                                    |
| `IAP-DOWNGRADE-001`   | web                                  | after a lapse, nested lists and their links stay readable on this client and on one that signs in only now; nesting and the app lock route to the paywall again                                                                                                                               |

**Every case owns its account, `IAP-WEB-001` included.** A checkout parks a
`paddle_checkouts` row on the account, and until the abandonment reaper takes it
(~12h, [iap.md](./iap.md), _reconciliation_) every free status read of that
account pays a Paddle round trip. On the worker-shared account that would be
every later case's status read.

**`IAP-WEB-001` also runs against staging**, as the one journey that puts
Paddle's script, frame, styles, images and connections under the deployed CSP
(_deployed staging and mobile Release builds_, below). It needs nothing local —
a free account and the staging api's own sandbox key — and leaves the same trace.

**What `IAP-WEB-001` leaves in the Paddle sandbox:** one `ready` transaction per
run, never paid — the second press inside `CHECKOUT_REUSE_MS` re-uses it. That is
the same trace `npm run check:paddle` makes (which cancels its own); an
unpaid `ready` transaction has no documented expiry and charges nothing. It
needs the network (Paddle.js from Paddle's CDN, the api's call to the sandbox)
and the api's `bracemark-paddle-key-development` keychain item, so it carries
`internet`. The overlay's close control has no accessible name; the case
presses it by Paddle's own `data-testid` (`wideOverlayCloseIcon`) — the one
selector another company can break, and it would go red there rather than
closing the overlay some other way no person could.

**`IAP-NATIVE-001` is iOS only, and the reason is the store.** The iPhone
simulator answers the App Store sandbox catalog with no account signed in, so
the product and the purchase request are real; with its sandbox account signed
OUT — how a simulator comes — the request stops at StoreKit's "Sign in to Apple
Account" prompt, a sheet with nothing behind it that can charge, and that prompt
is the case's far-side proof. The Pixel 8 AVD has Google Play but no Google
account: Play Billing answers nothing, and the card correctly keeps its
`$48/year` placeholder with the button off. Signing a Google account into an
emulator is a human's credential decision, and a sideloaded build is not the
build Play bills anyway, so Play's half is `IAP-PLAY-RELEASE-001`. For the same
reason **`IAP-RESTORE-001` is release qualification**: a restore that proves
anything needs a store account that already holds a purchase.

It found an app bug on its first run, fixed in the same change: **backing out of
the store sheet printed "User cancelled the purchase flow" as an error under
the card.** expo-iap 4.x rejects `requestPurchase` with the sheet's outcome as
well as emitting it to the error listener, and `lib/iap.ts` recognised a cancel
only in the listener, so the rejection reached the section's catch. The jest
suite mocked `requestPurchase` as resolving, which is exactly the assumption
the library broke.

**The browser extension's plan gate is the link cap**, the only one it has: the
case imports the 200-link paged library on the web, and the popup at the cap
shows the full-library wall and hands "Upgrade to Plus" to the web app's
Subscription page. The popup is a fresh document on every open, so reopening it
is its whole refresh. ⚠ Read it only once BOTH inputs to the gate have settled —
the synced pill for the count, and the popup's persisted last-known plan for the
entitlement (`awaitPlus`'s signal on web). The editor is on screen for the frame
before the count loads whatever the plan, and a first version of the case
passed that way against a popup whose cap ignored the plan.

**Refresh is the subject, so nothing reloads.** `subscriptionStatusQueryOptions`
holds a 5-minute `staleTime` (_granting Plus is two steps_, above), so a
running client learns of a grant only by asking; the web case moves between
Settings sections by the rail's links and the native one by the settings drawer,
so the gate's answer is the Refresh's rather than a fresh document's.

### narrow and wide

bracemark-expo changes shape at one window width, 768, and asks nothing else
about the device ([safe-area.md](./safe-area.md), _wide windows on native_). So
a native run is made at a **width**, on a device wholly on one side of that line,
and every case says which widths it has been written for.

| run                                        | width    | on                                                      | selects                                 |
| ------------------------------------------ | -------- | ------------------------------------------------------- | --------------------------------------- |
| `e2e:ios:iphone`, `e2e:android:phone`      | `narrow` | the iPhone 17 Pro simulator, the `bracemark-pixel8` AVD | every native case — the full suite      |
| `e2e:ios:ipad`, `e2e:android:tablet`       | `wide`   | an iPad (A16) simulator, the `bracemark-tablet` AVD     | the cases whose entry admits `wide`     |
| `e2e:visual:<platform>:<device>`           | either   | the same four                                           | the four checkpoint cases, at both      |
| `e2e:contract:ios`, `e2e:contract:android` | `narrow` | the phone                                               | the contract — it never sees the window |
| every `…:staging` native script            | `narrow` | the phone                                               | staging admission, as before            |
| `e2e:web`, project `web`                   | `wide`   | 1280×900, local Chrome                                  | every web case — the full suite         |
| `e2e:web`, project `narrow`                | `narrow` | 390×844, local Chrome                                   | the cases whose entry admits `narrow`   |

**The axes do not multiply, and that is the design.** Width matters only to
layout; the environment matters only to the server path; the data path —
crypto, sync, sessions, import and export — is the same at every width. So the
full functional suite runs once per platform on the phone; a small set chosen
per case runs on the tablet; the visual matrix, the cheapest coverage layout
has, takes all four devices; and neither the contract nor staging is split by
width, since a round trip through the crypto and a deployed api never see the
window. Web is split the other way round, because its suite was written at the
other width: the full functional run is wide (1280×900), and a chosen set runs
again narrow (_the narrow web project_, below). Firefox and staging are not split
by width either, and the visual run takes both layouts as Playwright projects.

**A device's width is its upright width, read off the screen**
(`runner/width.ts`): the short side against 768 — `wm size` over `wm density`
on Android, the simulator device type's screen on iOS (`capabilities.plist`'s
`ScreenDimensionsCapability` since Xcode 26.6, `profile.plist`'s `mainScreen*`
before; neither found throws — a missing size once read as `NaN`, which is below
768, so every iPad passed as narrow). A phone is narrow (Pixel 8
411dp, iPhone 17 Pro 402pt), a tablet wide in both orientations (the tablet AVD
800dp, the iPad (A16) 820pt). The **iPad mini is narrow** (744pt upright), which
is why the class is not the product family: an "iPad" run on one would
photograph drawers and call them rails. Run on the wrong side, the preflight
refuses before an account exists. The 768 is bracemark-expo's `WIDE_MIN_WIDTH`
(`src/lib/window-class.ts`), repeated rather than imported, since e2e never
imports an app — keep the two in step.

**A wide device runs in ONE orientation, and the two devices take different
ones.** Both clear 768 upright, so a tablet in portrait is the wide layout, not a
phone's: the rails dock and the forms are dialogs either way round. What turns
with the device is the room inside that layout. Portrait gives the narrowest
pane beside the rail (the iPad's 820 − 240 = 580pt at the upright default width,
down to 500 at the 320 it can be stepped to: the card grid's columns, the
bulk bar's overflow, a long name's truncation). Landscape gives the least height,
and with the keyboard up the least of all: the tablet AVD on its side leaves
about 250dp for a sheet (`flows/link-close-guard.yaml`), and that is where a
dialog squeezed above the keys meets its pinned footer. The iPad simulator boots
upright and the tablet AVD on its side (`hw.initialOrientation`,
[app-drivers.md](./app-drivers.md), _the tablet AVD_), so the two wide legs
cover both pressures without a second pass of either. Both pressures turned up
on the first runs. On the tablet on its side, a locked list's pane raised the
keyboard over the docked rail's lower half, Show All included
(`flows/lock-list.yaml`). And height bites upright too once the keyboard is up:
`SEARCH-002`'s last checklist row sat under the dialog's footer on the iPad
(`flows/search-advanced.yaml`). Keep that
split rather than run the wide suite in both orientations, which would double
the slowest legs for layouts each device already exercises. Turning **while a
surface is up** is a different claim, and it gets a case of its own, the way
`WINDOW-RESIZE-ANDROID-001` crosses 768 with the add panel open:
`WINDOW-ROTATE-IOS-001` and `WINDOW-ROTATE-ANDROID-001` turn each tablet a
quarter and back with the panel up and the keyboard on it (below).

**`widths` in `cases.json`: missing means the width a surface's cases were written
at** — narrow on native, wide on web (`widthsOf`, `runner/registry.ts`). It is a
native and web field only, and a web entry always keeps `wide`, since the desktop
run is every web case's baseline (`npm run check:registry` refuses the rest). A
native case is admitted to `wide` once its flows hold on a tablet and an iPad. A
flow written on a phone can tap `links-open-navigation` or
`settings-open-navigation`, which a docked rail does not have, or a `point:`
measured on a phone's screen, and either fails on a tablet as a timeout naming
neither cause. Admitted wide today:

- `NATIVE-ACCOUNT-001`, `NATIVE-LINK-001` — the smoke pair, so `--suite smoke`
  means something on a tablet;
- `SEARCH-001`, `VIEWPORT-KEYBOARD-001` — the topbar's search row, and the
  keyboard against the dialogs, all read from the hierarchy rather than from
  phone geometry;
- `RAIL-WIDE-001` (wide only) — both rails docked, a row press that keeps the
  links rail, put away and brought back, put away across a cold start;
- `LAYOUT-WIDE-001` (wide only) — the add panel, the link editor and advanced
  search as centred `max-w-lg` dialogs, and the add panel's backdrop taking a tap
  on the docked rail (safe-area.md's ⚠ _an overlay drawn in the links SCREEN
  stops at the docked rail_). Each surface is read off a full-width field: no
  wider than 512pt and centred in the WINDOW is the dialog, wider is a sheet
  (`surfaceShape`, `runner/mobile.ts`);
- `WINDOW-RESIZE-ANDROID-001` (wide only) — the add panel open with a URL in it
  while the runner shrinks the display to 600dp with `wm size` and restores it:
  the panel switches shape both ways and keeps the URL, which an activity
  recreated for an undeclared `smallestScreenSize` would lose. Its cleanup resets
  the display whatever happens. iOS has no scriptable resize; an iPad's Split
  View is release qualification ([expo-build.md](./expo-build.md), _devices_);
- `WINDOW-ROTATE-IOS-001`, `WINDOW-ROTATE-ANDROID-001` (wide only, one flow) —
  the add panel open with a URL in it and the keyboard up while the runner
  turns the device a quarter from however it is held, then back: after each
  turn the panel is still the centred dialog, the URL is still in it, the
  keyboard is still up, and the field and Save are above the keys. A tablet is
  wide both ways round, so a turn never crosses 768. What it changes is the
  window under an open surface: on iOS the avoider's window height and the
  keyboard frame are re-read in the middle of an edit, and on Android the
  activity has to take `orientation|screenSize` without being recreated. Each
  turn is followed by a wait that reads the turn off the hierarchy's screen box,
  because a rotation command that returned is not a window that turned. iOS
  turns with Maestro's `setOrientation`
  (`parts/window-rotate-{landscape,portrait}.yaml`). Android is turned by the
  runner with `user_rotation`, a quarter on from `dumpsys`'s `mRotation`.
  Maestro's Android `setOrientation` writes `user_rotation` counted from the
  display's NATURAL orientation, so its PORTRAIT is 0, which is landscape on the
  tablet AVD and leaves it as it was. The cleanup puts the device back whatever
  happens: the two rotation settings as they were read on Android, and the
  starting orientation on iOS;
- `FILTER-001`, `LOCK-LIST-001` — the docked links rail as the navigator: five
  views and a locked list's pane chosen from it, its rows never closing a drawer
  (`subflows/open-links-navigation.yaml`, which presses the drawer button on a
  phone and nothing on a tablet);
- `LINK-CLOSE-001` — the dirty guard on the two forms as dialogs, whose
  accidental door on a tablet is the backdrop beside them, for the editor too:
  the narrow sheet's swipe-down is disabled there
  (`subflows/tap-sheet-backdrop.yaml` holds both widths' points);
- `TAXONOMY-DND-002` — the touch drags in Settings → Lists, in a pane beside
  the docked settings rail;
- `SEARCH-002` — advanced search as a dialog, and the Settings round trip
  through the docked settings rail;
- `SHARE-ANDROID-001` — the share activity's centred panel on a tablet, its
  pickers and the configuration change under it;
- `SHARE-CREATE-001` — a list and a tag typed into the pickers and created
  with the keyboard up, in that panel on the tablet on its side;
- `READER-NATIVE-001` — the reader's tabs, which change shape at `sm`: split
  across the bar on a phone, the fitted pill on a tablet. The runner measures
  both triggers off the hierarchy at each width (`readerTabs`,
  `runner/mobile.ts`), because the failure it was written for is invisible to an
  assertion: `flex-1 sm:flex-none` laid both triggers out ZERO wide on every
  wide window, labels gone, while each trigger kept its testID and its name
  ([theme.md](./theme.md), the uniwind `flex` note). The copies come from a
  backup imported on the web (`web/fixtures/kept-copies-library.ts`), since
  only the browser extension takes a screenshot;
- the four checkpoint cases.

**Left narrow on purpose: the rest of the Android share cases.**
`SHARE-ANDROID-002`, `SHARE-EXTRACT-ANDROID-001` and `SHARE-CROSS-CLIENT-001`
save through the same panel with the defaults `SHARE-ANDROID-001` already drives
wide; what they test is the data path behind it — a killed app's pending write,
the device extractor, sync to the web — which no window width changes.
`SHARE-BOUNDARY-001`'s two states are text in that panel (its no-link state is
photographed wide by `VISUAL-SHARE-001`), and it is also an iOS case, so a wide
entry would put it on the iPad, which cannot reach the share sheet (below).

**Not admitted, and why: the iOS share cases.** On an iPad, Safari's share sheet
is a popover and the extension a centred card, and **neither is in the tree
Maestro reads**. That holds under Safari's app id, the extension's
(`com.bracemark.app.ShareExtension`) and SpringBoard's: the hierarchy holds the
status bar and a "dismiss popup" region, so a flow cannot press Bracemark's row
or see `share-add` arrive (measured on the iPad (A16), iOS 26.5, 2026-10-23,
with the extension plainly up in the screenshot). `SHARE-IOS-*` stay
phone-only, and on `e2e:visual:ios:ipad` the checkpoints inside the extension are
skipped and not owed (`IOS_SHARE_CHECKPOINTS`, `runner/visual-catalog.ts`). The
iPad's share card is driven by hand ([share-sheet.md](./share-sheet.md), _On an
iPad the sheet floats_). The same blindness is why the iPad simulator needs
AutoFill off ([app-drivers.md](./app-drivers.md), _the iPad simulator_).

**⚠ A flow branches on `E2E_WIDTH`, never on what is visible.** The runner
passes the run's width to every Maestro invocation (`runner/native-run.ts`), the
way it passes `E2E_BUILD_VARIANT`, and a flow that differs by width says
`when: true: ${E2E_WIDTH !== 'wide'}` — `subflows/open-links-navigation.yaml`,
`subflows/open-settings-navigation.yaml`, `subflows/tap-sheet-backdrop.yaml`,
`link-close-guard.yaml`, `search-advanced.yaml`, `lock-list.yaml`,
`parts/visual-settings.yaml`. A
`when: visible` on the drawer button instead
would race the screen it is on: right after Settings is opened the button is
still sliding in, the check reads false on a phone, the drawer is never opened,
and the next tap times out — sometimes. Unset, as in a hand-run `maestro test`,
it reads as narrow, so every phone path is the one it always was.

**What the first wide runs found.** Measured 2026-10-23 on the iPad (A16)
simulator, iOS 26.5, and the `bracemark-tablet` AVD, Android 16, Maestro 2.8.0,
each leg alone: **iOS 11/11** of the cases admitted wide, over two invocations
(`--from` after a fix), and **Android 13/13**, over four. Every red in between
was the harness, none the app — the split every first run here has had (_state
today_, below) — and each fix is written where it bites:

- **iPadOS draws two system surfaces outside Maestro's tree:** the Save
  Password card after a sign-in, and the share sheet with the extension in it.
  The first is a device setting ([app-drivers.md](./app-drivers.md), _the iPad
  simulator_); the second is why the iOS share cases are not admitted (above).
- **A dialog squeezed above the keys hides what a phone's sheet shows.**
  `SEARCH-002`: the last checklist row under the dialog's footer on the iPad
  upright, so a wide run puts the keyboard away first
  (`flows/search-advanced.yaml`). `VIEWPORT-KEYBOARD-001`: the add panel's Note
  below the fold on the tablet on its side (`parts/keyboard-add-note.yaml`), and
  on the iPhone Duo's outer screen. ⚠ On iOS a field scrolled out of the panel
  keeps its unclipped frame in the tree, so a bare `scrollUntilVisible` passes at
  once and the tap lands on whatever covers it, there a key. The scroll asks for
  Note `above` the footer's Save instead (2026-12-23).
  `LOCK-LIST-001`: a lock pane's keyboard over the docked rail, tablet on its
  side (`flows/lock-list.yaml`).
- **A point measured as a share of a phone's width.** The LogBox toast's ✕ at
  96% of the toast is its body on the tablet, and a press there opens the
  inspector over the app (`subflows/dismiss-logbox.yaml`) — the trap
  [app-drivers.md](./app-drivers.md) records for the drawer scrim, met again.

Two earlier unknowns are settled. `RAIL-WIDE-001`'s `assertNotVisible` on a
put-away rail passed on both: a closed `front` drawer's off-screen rows are not
visible to Maestro on either platform. And the tablet AVD's four invocations,
run with nothing else driving a device, never met the `DeviceServerDiedException`
its first day did. **Still unknown: the wide visual legs**, not yet run — so
the `relative-time` strip's size (twice-and-a-bit the ⋯'s width, an estimate of
"Mar 2009" in `text-xs` plus the gap) is unchecked against a wide baseline;
widen it if one shows a date's edge.

#### the narrow web project

bracemark-web changes shape at `md` (768, its `MD_QUERY`), and below it five
surfaces take another form: the links rail is a drawer behind the page title
(`sidebar-drawer.tsx`), search is a row the topbar summons, quick-add is a bottom
sheet, Move to (a link's and a list's) is a sheet, and the settings rail is a
section menu in the topbar. The bulk toolbar folds Edit tags, Pin, Unpin, Archive
and Delete copies into its ⋯ below a 1060px pane (`COLLAPSE_WIDTH`), which every
narrow window is. A case whose
journey crosses one of them carries `"widths": ["wide", "narrow"]`, and
`playwright.config.ts` runs it a second time in the `narrow` project at the
visual catalog's 390×844 (`web/fixtures/layout.ts`, `WEB_VIEWPORTS`). The window is
the worker's `layout` option, so every profile a fixture opens is that size from
its first paint, and nothing is resized with a surface up. Admitted narrow, each
for the fork it crosses:

| case                              | the narrow shape it drives                                           |
| --------------------------------- | -------------------------------------------------------------------- |
| `WEB-ACCOUNT-001`, `WEB-LINK-001` | the smoke pair; quick-add as the sheet                               |
| `LINK-CLOSE-001`                  | the sheet's guard: Escape, and a press on its overlay                |
| `FILTER-001`, `WEB-TAXONOMY-001`  | the drawer: five views picked from it, a new list read in it         |
| `SEARCH-001`                      | the summoned row: commit and clear                                   |
| `SEARCH-002`                      | advanced search from the row; the section menu inside Settings       |
| `BULK-ACTIONS-001`                | the bulk toolbar's overflow menu                                     |
| `TAXONOMY-DND-001`                | a pointer drag at phone width; the tree in the drawer                |
| `LOCK-LIST-001`                   | a list's Move to sheet; a locked list's pane reached from the drawer |
| `READER-WEB-001`                  | the reader's tabs split across the bar, measured; the screenshot     |

`LINK-MOVE-001` and `LOCK-FOCUS-WEB-001` keep the narrow legs they switch to
inside the case. Each makes a claim about the crossing itself — the link row's
sheet beside its submenu, and focus kept in the drawer as the window narrows.

**⚠ The helpers branch on the window the harness set (`isNarrow`), never on
what is visible** — the native rule, for the native reason: the drawer's door
exists only below `md`, and "press it if it's there" reads false while a sheet
is still leaving. `openSidebarItem`, `moveListUnder`, `openNavigation`,
`openSearchBox` and `openSettingsSection` take the narrow path themselves, so a
spec states its journey once. Two things the first narrow run met, each a
selector that was only ever right at one width: the settings topbar is a
`header` inside `main`, so it is no `banner`; and the list's Move to sheet is named for
the list (`Move “<name>” to`), where the link row's is plain `Move to`.

**It is still not a phone.** Desktop Chromium at 390px has no touch, no visual
viewport moving under a soft keyboard and no Safari toolbars, so the iOS Safari
specimens in [safe-area.md](./safe-area.md) — the advanced-search footer behind
the toolbar among them — stay a device check. The `narrow` project runs on local
Chrome only: Firefox admission and staging are not split by width
(_firefox_, _deployed staging and mobile Release builds_). `capacity` waits for
both projects, so it still runs last and alone. Run one window by itself with
`npm run e2e:web:narrow` or `e2e:web:wide`: the target plus the wrapper's
`--width`, which it passes to the config as `E2E_WIDTH`. The config then keeps
only that window's projects, with `capacity` in the wide one, still waiting on
`web`, and narrows the selection to the cases that width admits. A `--case`
that width does not admit is refused by name. `--width narrow` is refused on
Firefox and staging, which have no `narrow` project.

⚠ **It is `--width` and not Playwright's `--project` because `nx` drops that
flag silently.** `--project` is one of `nx run`'s own options (so are `-c`,
`--verbose`, `--parallel` and `--help`). After `npm run e2e:web --`, `nx` takes
it and passes nothing on, so the run is the whole suite with no warning. Only a
second `--` would get it through. `runner/web.ts` refuses a `--project` that
does reach it, pointing to `--width`, so there is one way to pick a window. Any
new wrapper flag needs a name `nx` does not own, or it vanishes the same way.

### visual checkpoints

Functional cases stay authoritative. A visual checkpoint is a **named
screenshot**, taken the same way every run, so a paint-only defect — a token
that went wrong in dark mode, a sheet that clips at a large text size, a row
that renders blank — shows up in a review instead of in a user's report. It is
its own target, `e2e-visual`, because what it produces is a comparison, not a
pass:

```sh
npm run e2e:visual:web
npm run e2e:visual:ios:iphone                         # the one booted iPhone
npm run e2e:visual:ios:ipad                           # the one booted iPad
npm run e2e:visual:android:tablet -- --device <serial> # or name the device
npm run e2e:visual:web -- --accept                    # this run becomes the baseline
```

**The catalog is [`e2e/visual.json`](../e2e/visual.json)**, the visual twin of
`cases.json`: every checkpoint by name, the case that captures it, its platforms
and appearances, its masks, and whether it is gated. `npm run check:registry`
holds the two together — every checkpoint names a case that runs on each of its
platforms, every checkpoint case owns at least one checkpoint, a gate needs an
owner — and the capture helpers look each name up and throw on one the catalog
does not define. What a checkpoint must LOOK like is never written anywhere but
the accepted baseline.

| case               | surfaces                 | what it photographs                                                                                                 |
| ------------------ | ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `VISUAL-APP-001`   | web, iOS, Android        | signed out, empty, list and card layouts, search, add, edit, bulk mode, seven settings sections, the delete receipt |
| `VISUAL-LOCK-001`  | web, iOS, Android (Plus) | a locked list's pane, the Set app lock dialog, the app gate                                                         |
| `VISUAL-SHARE-001` | iOS, Android             | the share surface's editor and its no-link state                                                                    |
| `VISUAL-FONT-001`  | iOS, Android             | at a large text size: sign-in, add, edit, the upgrade dialog, advanced search, all seven settings sections, share   |

**The matrix.** Every checkpoint is taken in light and dark. The web takes each
at two layouts — `wide` (1280×900) and `narrow` (390×844) — and they are two
Playwright **projects**, not a resize: the add surface is a popover wide and a
sheet narrow, so resizing with it open would photograph something nobody sees.
Each project drives its own account from scratch. The devices are web's pair
in native form (_narrow and wide_, above): narrow on the canonical phones, the
iPhone 17 Pro simulator and the Pixel 8 AVD, and wide on an iPad (A16) simulator
and the `bracemark-tablet` AVD, each held the way it boots — the phones upright,
the iPad upright at 820pt, the tablet on its side at 1280dp — so the docked rails
([safe-area.md](./safe-area.md), _wide windows on native_) are photographed on
both platforms. All four native checkpoint cases run at both widths. A device's
baseline is its own: the comparison profile is `<platform>-<model>-<os>`
(`runner/visual.ts`), so the iPad is never compared with the iPhone. A wide row
prints its relative date, which a phone's never does, so the native
`relative-time` mask is real there: the strip left of each row's ⋯, since the
date folds into the row's accessible name and has no node of its own
(`runner/visual-native.ts`). There is still no landscape-phone profile. The large-text case sets iOS's content size to
`extra-extra-extra-large` and Android's `font_scale` to 1.3 — both at or past the
app's 1.3 cap ([accessibility.md](./accessibility.md), _font scaling_), so the
capture is the largest text the app will ever lay out. The iOS share sheet is in
it too, and shows the exemption that section records: it does not scale. After
the upgrade dialog it imports the fixed library and photographs advanced search and
every settings section — the surfaces with the most fixed-height controls, tab
strips and table rows. Sign-in, add, edit and the upgrade dialog
never see the library; the share sheet, taken last, now opens over the About
section rather than the links page. **This case is the second line, not the first.** Whether a pinned box
holds its text at the cap is arithmetic, and bracemark-expo's
`components/ui/line-budget.spec.tsx` does it on every run; a baseline diff only
reports a CHANGE, so a box that already clipped when its baseline was accepted
passes here forever. Review a new large-text baseline for clipping before
accepting it — that review is the only thing this case adds for a clip.

**The appearance is the SYSTEM's, and the account's theme is left alone.** A
fresh account's theme is `system` (`DEFAULT_THEME`, [theme.md](./theme.md)), so
the web leg emulates `prefers-color-scheme` and waits for the `.dark` class, and
a device leg flips `simctl ui … appearance` or `cmd uimode night` and the app
follows through Uniwind's `Appearance` listener — exactly as it follows a
person's Control Centre toggle. The flip is live on both platforms: Android's
MainActivity declares `uiMode` in its `configChanges`, so the screen under test
is re-themed rather than recreated. ⚠ **`fontScale` is not declared**, so a text
size change recreates the activity: the large-text case sets it before its cold
launch and puts it back after (`runner/device-look.ts`). ⚠ **And every Android
`font_scale` write is a configuration change, which leaks a second wifi icon
into a frozen status bar** (_the published screenshots_, below) — the freeze is
re-entered after each one. That freeze now lives in `runner/status-bar.ts`,
shared by this target and the store captures.

⚠ **On the tablet AVD, Gboard answers a text size change with a banner that
covers the form.** "Keyboard font size updated" sits on top of the keyboard until
its OK is pressed, and on the tablet on its side it hides `sign-in-password`, so
`VISUAL-FONT-001` stops at sign-in with "Element not found" (2026-12-27; the
phone AVD passed without help). It comes back on each change to 1.3. The way
round it: set `font_scale` to 1.3 by hand, focus any text field, press OK, then
start the run, which finds the size already set. Put it back to 1.0 afterwards,
since the runner restores what it found.

**A dark capture that is not darker than its light twin fails the run.** It is
the one thing a flip can get wrong silently: the screen holds perfectly still
in the OLD appearance for a frame or two after the switch, and a stability
check alone would photograph it as the new one. The device leg therefore also
skips frames that still match the previous appearance before it waits for two
agreeing frames. Measured against a helper whose flip was a no-op: all six dark
captures of the lock case flagged at a luma ratio of 1.00, and the run red.

**Determinism is built, not hoped for.** The cases import one fixed library
(`web/fixtures/visual-library.ts`) — the one fixture in `e2e/` whose values are
constants rather than `unique()`, because a screenshot compared with yesterday's
must show the same words. Its links are `.invalid`, carry settled `done`
extractions with generated previews, hang off a fixed timestamp, and pin
`deviceExtractionMode: 'off'`, so nothing on screen waits on the network. What
still moves is **masked**, never frozen by stubbing the app: the web's relative
date column, the run's username, the Data section's "Last synced …", and the
soft keyboard's frame, whose suggestion strip is not the app's. Masks paint
Playwright's magenta on the web and the same colour over hierarchy bounds on a
device (`runner/visual-native.ts`). The device status bar is frozen for the
whole run. A capture is taken once two consecutive frames agree —
`animations: 'disabled'` and a hidden caret on the web, a tolerance on a device,
where a blinking caret is a few hundred pixels. (The frozen status bar is
frozen in the PIXELS only: iOS's hierarchy still reports the real time — `7:06
PM` in a dump taken beside a `9:41` capture — so do not read the clock off a
dump to check the freeze.)

⚠ **The freeze does not cover iOS's back-link breadcrumb.** An app opened
while Safari is in front gets "◀ Safari" beside the clock — so the share
cases, which end in Safari, left it on the cold launch after them: every run on
`large-font-sign-in` (baked into the first accepted iOS baseline; gone again by
the add panel), and the next run's `signed-out`, which came back `changed` at
0.12% against a baseline taken from a fresh boot.
Which captures carried it depended on case order and on what the device was
doing before the run, not on the app. The runner now terminates Safari before
every iOS case, so each cold launch comes from SpringBoard and the breadcrumb is
never drawn.

**Review-only, until a checkpoint is promoted.** `runner/visual-compare.ts`
diffs each capture against the baseline for its **device profile** —
`web-chrome`, or `<platform>-<model>-<os>` — with a per-channel tolerance and a
changed-pixel ratio from the catalog, and writes `visual/report.html` with the
baseline, the capture and a diff side by side. A `changed` capture fails
nothing. It fails the run only when its checkpoint is `gate: true`, which the
catalog allows only with an `owner`; none is gated yet. Every compare also
extends a per-capture **streak** of consecutive same-as-baseline runs (in the
profile's `history.json`), and the report stars the captures past the catalog's
`promotionStreak` — that is the evidence a promotion is argued from. What fails
every run regardless is the harness breaking its own contract: a capture the
catalog owes that was never taken, or the dark check above.

⚠ **Baselines are machine-local, and that is deliberate for now.** They live in
`e2e/.artifacts/visual/baselines/<profile>/`, gitignored, written only by
`--accept`, and only after a run that captured everything. A raster is a fact
about a machine's browser build, simulator runtime and fonts as much as about
the app, so a baseline committed from one machine would read as `changed` on
the next; and a public repo of app screenshots is a publishing decision
([brand-visuals.md](./brand-visuals.md)). Clearing `.artifacts` clears them, and
the next run reports every capture `new`. Where a shared baseline lives is the
first question CI has to answer before any checkpoint is gated.

Not photographed, on purpose: the **Subscription** section, whose price is the
store's or Paddle's live answer (the `IAP-*` cases own it); the share sheet's
**saved** state, which dismisses itself after 1.2s and cannot be held for two
appearances; and the store captures' fixture — `shot/` depends on live public
pages and serves a different purpose.

The device legs make one app change to be drivable: `links-empty`, the settled
empty state's testID (_the testID contract_, above), so the flow waits for the
empty screen rather than for body copy or the loading bones.

#### accessibility at the checkpoints

Each web checkpoint is also read by **axe-core** (`@axe-core/playwright`,
`visual/fixtures/a11y.ts`), once per appearance, right after its photograph and
on the same settled state. It runs WCAG 2.0–2.2 A and AA rules only, not axe's
`best-practice` set, so what it lists is a failure against the standard. It does
not list advice. It is the runtime half of [accessibility.md](./accessibility.md)'s
lint: `jsx-a11y` reads the JSX, while axe reads what rendered. That covers the
dark theme's contrast, the name a control actually got, and the role on the
element a state actually drew. Lint can see none of those.

**Report-only, as the screenshots are.** Each capture writes
`a11y/<capture>.json` in the run directory. At the end, `runner/a11y.ts` groups
every capture's violations by rule, worst impact first. It prints them and
writes `a11y.json` beside `run.json`. Nothing fails a run. A rule tripping on a
screen nobody touched would turn a review run red for a reason other than the
change under review. Gating a rule is a later decision, argued from a run that
is clean of it, as a checkpoint's promotion is.

What it cannot cover: the device legs, where there is no DOM (the hierarchy
checks in accessibility.md stay the native tool); anything off the checkpoint
list; and whatever a screen reader does with the page beyond its static
markup — live-region timing, focus order across a transition. Those stay manual.

**What the first run found** (2026-12-09, 84 captures): two rules. **target-size**
(WCAG 2.2, 2.5.8) fails on the ✕ inside the tags field's chips
(`web-ui` `tags-field.tsx`, `Remove <tag>`): a 12×12 button with 12px of safe
space, in the edit and search checkpoints. accessibility.md's _tap targets_
lists the web tag chips as under 44 but passing WCAG; their remove button is
not. **color-contrast** fails on bulk mode's destructive text over
`bg-destructive/10`, light theme: 3.9:1 against 4.5:1.

### deployed staging and mobile Release builds

Environment and compilation are independent: staging chooses deployed services;
Release chooses optimized native code and bundled JS. `e2e-web:staging`,
`e2e-extension:staging`, `e2e-mobile:staging`, and `e2e-contract:staging` use
the exact dryrunbase.com origins, start no servers, and select only cases whose
registry entry admits `staging`. Default runs stay local. Origin overrides
cannot silently send a local run to staging or a staging run to production.

The operational commands and coverage exclusions are in
[e2e/STAGING.md](../e2e/STAGING.md). `runner/environment.ts` resolves the four
roles once; `cases.json` makes admission explicit per case, with local-only as
the default. A requested unsupported case fails before account provisioning.
Staging uses fresh Free accounts and serial browser execution, preserving the
real Cloudflare limits. One of those limits is ours: staging's api caps the accounts
one network creates per UTC day at 200, for IPv4 and IPv6 alike
(`SIGNUP_CAP_IPV4_PER_DAY`, `SIGNUP_CAP_IPV6_PER_DAY`, [account.md](./account.md),
_creating an account_). A day of repeated full staging runs from one machine can
reach it, and the symptom is the create-account form saying to try again tomorrow. Direct session edits, process/network fault injection,
and Android `run-as` sandbox reads remain local, and the D1 helper refuses
staging so an accidental call cannot mutate unrelated local state.

**The plan grant is the one direct write that follows a case to staging.** A web
or browser-extension case that declares `"stagingGrants": ["plan"]` puts its own
disposable account on Plus by writing the `manual` purchase row to staging's
**remote** D1 — the same row, for the same reason, as the local seed (_the split
down the encryption boundary_, below): a plan is plaintext server state no
client can author, and a grant with no provider behind it is a product state the
deployed api already folds. The alternatives were each worse. A Paddle sandbox
checkout is not automated and leaves a live subscription (_what e2e may not
assert_). An endpoint that grants a plan is a test hook on a public host. A
standing paid account is shared state between runs and between machines, and
seeded the way local ones are its password would be a hash of a public constant
— so `seed:accounts` refuses staging outright.

⚠ **The write is deliberately narrow, and nothing but its own guards keeps it
so.** `planD1` (`e2e/seed/d1.ts`) is the only path, and it carries directory
statements for `seed/plan.ts` alone; `d1`, which takes any binding, still refuses
staging. The credential is its own keychain item with D1 Edit on the staging
account — not the deploy token, and with no fallback to it or to
`wrangler login`. The web and browser-extension runners prove it before
Playwright creates an account, the registry admits the declaration on those two
surfaces only (`PLAN_GRANT_SURFACES`, `runner/registry.ts`), and the write
refuses any run that did not declare a grant, so importing `plan.ts` from
another entrypoint reaches nothing. `--env staging` pins the `database_id`, so
no token and no exported account id can turn it into a production write.
Widening any of these — a second binding, a third runner, the deploy token
"just for now" — passes every check there is. The second runner was admitted
deliberately: the browser extension's link-cap case (`IAP-ENTITLEMENT-001`)
needs a paid account and has no other way to get one, and `runner/extension.ts`
carries the web runner's preflight and mark line for line. Setup and the
operational detail: [e2e/STAGING.md](../e2e/STAGING.md).

The shared persistent browser profiles remain required for non-extractable
IndexedDB keys. Staging uses the deployed app and marketing site, preserves TLS
validation and browser CSP enforcement, and starts no Next/Wrangler server. The
image import/cross-profile case exercises real presigned R2 uploads and reads.
Dedicated hosting/CORS cases cover deployed HTML/build identity and both Workers.
CSP cases require an enforcing response header and actual browser refusal of an
unapproved script and connection, on the app and on the marketing site — two
distributions, two policies. Report-only produces a red enforcement gate;
transport failures cannot count as a CSP block. The external sentinel has a
successful intercepted response if mistakenly allowed. This policy deliberately
allows inline Next bootstrap scripts; these cases do not claim inline-script
refusal or a complete security audit.

A refusal proves one thing is blocked. Two more checks cover the two ways a
policy goes wrong with every refusal still green. **The hosting case pins the
whole header** against `staging/policy.ts`, source by source, on both origins'
documents and their 404 pages: a policy that _allows_ too much — `'unsafe-eval'`,
a wildcard R2 host, the other tier's api — changes no journey. **The app fixture
fails any test whose journey raised a `securitypolicyviolation`**
(`web/fixtures/csp.ts`, the `cspGuard` auto fixture), in every context the test
opened: a policy that is _missing_ a host breaks a path the journey walks through
but may not assert on, and with no `report-uri` the browser's console is the only
other record. Local runs are under no CSP and never trip it. It does not see a
violation raised inside a worker's own scope, only the refusal to start one, and
it ignores third-party documents — Paddle's checkout reports against Paddle's
policy, not ours.

Two cases exist because the browser, not the app, fetches the resource:
`STAGING-CSP-004` waits for the signed-in app's service worker to activate and
asks Chrome for the manifest the way its installability check does
(`worker-src`, `manifest-src`). `STAGING-CSP-005` is the marketing site's
counterpart to the guard, which only signed-in journeys carry: it walks the
site's pages under the same watcher and converts a file in the bookmark
converter, whose `blob:`-started worker is the one allowance that policy makes
beyond `'self'`. And `IAP-WEB-001` is admitted to staging, where
the real Paddle overlay opens under the deployed policy — `script-src`,
`frame-src`, `style-src`, `img-src` and `connect-src` in one journey.
That journey runs against Paddle's sandbox, so one live-only behaviour is out of
its reach: on a live account, Paddle.js also injects Paddle Retain's
`public.profitwell.com` script, which production's `script-src` blocks on
purpose. A clean staging run does not mean a clean production console
([hosting.md](./hosting.md#security-headers--where-the-csp-has-to-live), the
ProfitWell bullet).
`EXTRACT-WEB-001` and `EXTRACT-WEB-ALL-001` are admitted for the extractor's
sake: with the plan granted as above, they send a real extraction from the
shipped bundle to the deployed Worker under the policy. The pinned header and
the CORS case's fetch from the page hold the extractor origin too, but neither
uses the origin the bundle was built with, and neither asks the Worker to fetch
anything. `EXTRACT-READ-MODE-WEB-001` is admitted beside them, for read mode, and
runs in every staging run. A real article costs tens of milliseconds of CPU, past
the Workers Free plan's documented 10 ms, and staging is on Free — but Free has
been measured letting those requests finish (up to 88 ms, every one answered —
[e2e/STAGING.md](../e2e/STAGING.md), _the cases that grant a plan_), so the case
needs no upgrade, and a pass doesn't say which plan the account is on. It carries
the **`workers-paid`** trait as a label only: if Free starts enforcing,
`npm run e2e:web:staging -- --omit-trait workers-paid` drops it from staging.

`check:headers` runs the header comparison and the refusals outside the runner,
against either tier. It is the only thing here that may name production: it
reads headers and makes two requests the browser must refuse, so it creates
nothing — the reason journeys are barred from production does not apply to it.

`build-release:staging` regenerates native output, pins staging API/site values
above dotenv precedence (with `BRACEMARK_NONPROD_RELEASE=1`, the opt-in past
`metro.config.js`'s production guard — [env-files.md](./env-files.md),
_bracemark-expo_), and builds an Android release APK or iOS Release
simulator app with ad hoc signing enabled for Keychain access. It records source
revision, SHA-256 and Android's R8 mapping.
Before testing, native preflight verifies the installed binary against that
receipt, refuses debuggable Android apps, and verifies iOS nested code signatures.
Android's ADB queries and installed APK copy have finite time limits so a stalled
transport fails preflight. The cold-launch subflow selects
plain `launchApp: clearState: true` for Release and the dev-client link for local
debug. Release needs no Metro or reverse mappings. iOS simulator Release is not
a store IPA or real-iPhone qualification. Frozen vectors stay local because the
screen redirects away in Release; both encrypted cross-client round trips run
against staging.

A staging native run takes the same two defaults a local one does, and both are
safe for the same reason — the preflight, not the argument, is what admits the
build. With no `--release-receipt` it uses the newest receipt of that platform
under `.artifacts/releases/` and prints its path; with no `--device`, the one
device that platform has up. A stale receipt or the wrong device cannot pass on
a default: the installed app is still hashed against whichever receipt was
chosen before an account exists. So `npm run e2e:ios:iphone:staging` and its
three siblings run with nothing after them, once `e2e:build:<platform>:staging`
has built and the artifact it printed is installed.

Run manifests record environment, origins, exclusions and, for mobile, the
Release receipt independently of the runner checkout. A receipt establishes build
configuration and identity, while flow results establish runtime behavior. A
subset pass never replaces the complete security gate or the real-device/store
checklists. Tests leave disposable staging accounts; there is no automatic cloud
cleanup or deployment in a runner.

### running it

Every local target needs the stack already running, and **no runner starts
it**:

```sh
npm run dev # api :8787, web :3000, extractor :8788
```

⚠ **No saves during a run.** `next dev` watches the tree, and each save sends
connected pages a Fast Refresh rebuild that can reload them. A reload during a slow
submit discards the form. Change password and the recovery code are the slow ones:
an Argon2id derivation, then the api. `WEB-ACCOUNT-006` and `-008` then time out on
a confirmation that never renders, on retry too. Nothing in the failure names the
cause; only the trace's console shows `[Fast Refresh] rebuilding`. The run record's
`checkout.dirty` does not tell you either, since a tree can be dirty and still. Any
writer in this checkout counts: your editor's format-on-save, or an agent session.
(Another clone can't trigger it: the preflight refuses a stack from another checkout.)
If the tree has to change during a run, run
against the production export, which has no watcher. Staging, where both are
admitted too, is not the fix: the failure is not a difference in environment.
[app-drivers.md](./app-drivers.md) has the native twin of this rule.

`e2e-web` and `e2e-visual` require all three legs, `e2e-extension` web and api,
`e2e-pwa` the api alone, and the native and contract runners all three for any
`online` case — frozen vectors are the exception because they have no account or
server. The native targets additionally need Metro and an installed Expo
development build.

Every entrypoint owns a preflight. Each resolves the listeners it needs on 3000,
8787 and 8788 to their process cwd, so a stack belonging to another checkout is
refused rather than used, and a leg with no listener fails at once with the
instruction above. Native resolves Metro in the Expo
dev-client link, requires it to report a running packager from this checkout,
and records the link and all stack origins. It also requires the selected device
to be booted, the development build to be installed, and Android to have
completed boot with the 8081/8787/8788 reverse mappings. With an `online` case
selected it also fetches the bundle Metro serves and requires its api origin to
be the one the run provisions against (_driving the native apps_). A failed
preflight happens before account provisioning.

⚠ **"The development build" is checked, not assumed** (`runner/dev-build.ts`):
on Android the package must be `DEBUGGABLE`, on iOS the app must carry
`EXDevLauncher.bundle`. Until 2026-10-27 the preflight checked only that _an_
app was installed, and a staging run leaves its Release build on the device.
That build launches, ignores the dev-launcher link, and runs its embedded
bundle against the api it was built for. Every online case then failed 300s
into sign-in with "Incorrect username or password" on screen and no request in
the local api's log: the throwaway account exists only locally, and the Metro
bundle check above passed, because it reads what Metro serves rather than what
the device runs. So after a staging run, put the dev build back with
`npm run expo:ios -- --no-bundler`, or on Android
`adb uninstall com.bracemark.app && npm run expo:android -- --no-bundler` — a
debug APK cannot update one signed with the upload key in place. The refusal
prints the line for its platform. An `app-debug.apk` already built under
`apps/bracemark-expo/android/app/build/outputs/apk/debug/` can be `adb install`ed
after the uninstall instead of rebuilding.

The listeners are checked **before** anything waits for a leg to answer. The
wait (`waitForHttp`, 90s) is for a wrangler that is still booting — Next is up
well before local D1/R2 are — and in the other order a run begun without
`npm run dev` sat silent for those 90 seconds and then printed the instruction it
could have printed at once.

**Why no runner starts the stack.** The Playwright targets once did, through
`webServer`, and that second definition of "the stack" went wrong three times
where `npm run dev` could not. Keyed to the web origin alone, it reused an
orphaned Next listener while the api was absent and nothing started one. Split
into legs, it was a leg short — no extractor — and the three `EXTRACT-*` web
cases failed on every run started from free ports. And Playwright stops what it
started with SIGKILL to the process group, which took `nx` and left the Next
server it had spawned on :3000 with the other end of its output closed: the next
run got a 200 from it and reused it, the server then spun at full CPU on its
first log write and answered nothing more, and every case timed out setting up
its app fixture with no step named (measured 2026-10-11: `/` 200 in 0.03s,
`/links` 200, then no answer in 10s and the process at ~120% CPU). A started leg
also had its output discarded, so a failed run showed nothing the api had said.
One command in one terminal has none of this, and the native runners, the seed
and the captures needed it regardless. If a run times out in a fixture with the
stack apparently up, look for a `next dev --port 3000` whose parent is pid 1 and
stop it.

```sh
npx nx e2e-web @stxapps/e2e
npx nx e2e-web @stxapps/e2e --headed   # watch it; `npm run e2e:web:headed` adds the pacing
npm run e2e:web:narrow                 # one window: the cases admitted at 390×844
npm run e2e:web:wide                   # the other: `web`, then `capacity`
npx nx e2e-web:report @stxapps/e2e
npx nx e2e-extension @stxapps/e2e
npx nx e2e-pwa @stxapps/e2e   # builds the production export itself; needs :3001 free

# The one booted device of that platform and width (_narrow and wide_, above).
npm run e2e:ios:iphone          # the full suite, on a phone
npm run e2e:ios:ipad            # the cases admitted wide, on an iPad
npm run e2e:android:phone
npm run e2e:android:tablet
npm run e2e:contract:ios        # a phone, always
npm run e2e:contract:android

# With two of one width up, name one: ids come from `xcrun simctl list devices booted` or `adb devices`.
npm run e2e:ios:iphone -- --device <udid> --suite full
npx nx e2e-contract @stxapps/e2e -- --platform android --device <serial>
```

The platform is mandatory and the device is passed to every Maestro invocation.
`--device` may be left out locally: the run then takes the **one** device that
platform has up **at the run's width** and says which (`runner/device.ts`), and
refuses — listing them — rather than choose between two, so having both
platforms booted is not ambiguous, nor an iPhone beside an iPad, nor two
simulators of one width once `--device` names one. A `--device` on the other
side of 768 is refused by the preflight. The manifest records the device and
the width either way. The full legs should still be run
serially because they share the local stack and are intentionally expensive.
The vectors case remains first in a full contract run. Run it alone with
`--case CONTRACT-VECTORS-001`.

The six targets also have root scripts. `npm run e2e:web`, `e2e:extension` and
`e2e:pwa` are the target as it stands. `e2e:web:narrow` and `e2e:web:wide` are
`e2e-web` with `--width`, one window of the two it runs (_the narrow web project_). The other three need a platform, so their
scripts carry it and there is no bare one. A native script also names the
device class, which is its `--width`: `e2e:ios:iphone` / `e2e:ios:ipad` and
`e2e:android:phone` / `e2e:android:tablet` for `e2e-mobile`, the same four after
`e2e:visual:` for `e2e-visual`, and `e2e:contract:ios` / `e2e:contract:android`
with no class, since the contract runs on a phone only. Each is the target plus
`--platform` and `--width`, not a target of its own, the way `e2e:web:headed` is.
`e2e:web:firefox` and `e2e:web:firefox:staging` are the Firefox subset, local
and deployed (_firefox_, above), `e2e:extension:firefox` the browser
extension's Firefox cases (_the Firefox browser-extension target_, above), and
`e2e:extension:edge` the browser extension's Chromium cases in system Edge
(_the Edge run_, above). The staging scripts put the mode last:
`e2e:extension:staging`, `e2e:ios:iphone:staging`, `e2e:contract:android:staging`,
`e2e:build:ios:staging` — and there is no `ipad` or `tablet` staging script. There
is deliberately no bare `npm run e2e`: no honest fan-out
can boot, build, select, and prepare both native platforms. `expo:ios` and
`expo:android` are prerequisites, not tests; see [expo-build.md](./expo-build.md).
For a run you walk away from, boot the AVD with
`npm run expo:android:emulator:phone:headless` (or `…:tablet:headless`): a
hidden emulator window is demoted to background scheduling by macOS and the run
crawls, while the iOS simulator is unaffected ([app-drivers.md](./app-drivers.md),
_a hidden emulator window is a throttled emulator_). Those four
`expo:android:emulator:*` scripts set the three reverse mappings on their own
emulator once it has booted, so a fresh boot needs no separate step; an
emulator started any other way, or one whose adbd has restarted, needs
`npm run expo:android:reverse` — with both AVDs up, with `ANDROID_SERIAL=<serial>`
in front, since a bare `adb reverse` refuses to choose between two devices. A Metro on another
port — a second checkout's Metro already holding 8081 — is named the way the
flows are told: `EXPO_DEV_CLIENT_LINK` with that port in its inner url, and the
Android preflight then requires that port reversed in place of 8081.

To watch a web run, `npm run e2e:web:headed` opens the browser window and paces
it: the root script is `e2e-web` with `--headed --slow-mo 250 --workers 1`, not
a target of its own, so there is one definition of the run and the flags compose
with `--case` after `--`. `--slow-mo <ms>` is the wrapper's flag, not
Playwright's — it holds every browser operation back by that long, and a later
one overrides the script's. It also eats into the same test timeouts, so pace a
selected case rather than the suite. ⚠ **Playwright's `--headed` alone does
nothing here, and says nothing.** It sets `use.headless`, which reaches only a
browser Playwright launches; every web case runs in a persistent context that
`web/fixtures/launch.ts` launches itself (_the fixture constraint_). So
`runner/web.ts` turns the two flags into `E2E_HEADED` and `E2E_SLOW_MO`, and
`launchApp` reads those. A headed run stayed headless before it did, and a bare
`playwright test --headed` that skips the wrapper still does.
`npm run e2e:web:headed:staging` is the same pair of flags on `e2e-web:staging`;
it carries no `--workers 1` because staging already runs one worker.

#### cases, suites and fixtures

The optional `environments` field selects local/staging admission independently
of tier. Missing means local-only; the `release` tier remains manual
qualification, not the optimized build variant. Automated staging cases retain
smoke/full tiers. `stagingGrants` names the server state a staging-admitted web
or browser-extension case writes outside the app — only `["plan"]` exists — and
is what lets the runner ask for the credential before it creates anything
(_deployed staging and mobile Release builds_, above). The optional `browsers`
field, on automated web cases only, is the same kind of admission for the engine:
missing means Chrome only, and `["chrome", "firefox"]` adds the case to
`e2e-web:firefox` (_firefox_, above). The two axes are independent, and a case
runs in every combination its entry lists.

[`e2e/cases.json`](../e2e/cases.json) is the machine-readable registry. Every
case has an id, surface, primary `smoke`, `full`, or `release` tier, traits,
fixture size, path, and expected artifacts. `npm run check:registry -w
@stxapps/e2e` rejects duplicate ids, missing paths, and tag drift. Ids are unique
**per surface**: a journey proven on web and on native (`LINK-CLOSE-001`) keeps one
id on both entries so their results line up, and every runner selects within its
own surface, so one invocation never picks up both. Automated
`full` includes smoke and full but never release qualification; `smoke` selects
only smoke. `--case`, `--include-trait`, and `--omit-trait` are repeatable or
comma-separated and work across the wrappers:

```sh
npm run e2e:web -- --suite smoke
npm run e2e:web -- --case WEB-LINK-001
npm run e2e:extension -- --case EXT-AUTH-001
npm run e2e:ios:iphone -- --device <udid> --omit-trait destructive
npm run e2e:android:phone -- --from TAXONOMY-DND-002
```

⚠ **A runner flag's name must be one `nx` doesn't claim.** The root scripts are
`nx <target> …`, and npm hands `nx` the flags after its own `--` with no separator
left, so `nx` (23.1) reads them first — and it takes every `--exclude…` flag as its
own and drops it, silently. The leave-out flag was `--exclude-trait` until
2026-11-20, so `npm run e2e:ios:iphone -- --exclude-trait destructive` ran the
destructive cases with nothing said, and the example above was written that way.
It is `--omit-trait` now; the old name is refused by name wherever it still arrives
(`npx nx … -- --exclude-trait`), and through `npm run` it can't arrive at all, so
an old habit fails only as an exclusion that didn't happen. Before naming a new
flag, keep clear of `--exclude…` and `--skip…`, and check it survives
`npm run <script> -- --flag x`: the runner's own `tsx runner/…` line, printed
first, shows what arrived (`runner/cli.ts`, `RETIRED_EXCLUDE_FLAG`).

`--from <case-id>` picks a native run back up where one failed: it drops every
selected case ahead of the named one and runs that case and the rest. The id is
the registry's, not the flow name Maestro prints: the runner prints
`<case-id>: <flow>` above each flow and names the failed case as a failed run
ends. It is
applied last, to what the other filters left, and refuses an id they dropped
rather than run everything (`runner/registry.ts`). The unit is the **case**, not
the flow: a case the runner drives as a chain — `taxonomy-dnd.yaml`, a host-side
drag, then a part under `mobile/flows/parts/` — restarts at its first flow on a
fresh account, because each part stands on the state the ones before it left.
`e2e-mobile` and `e2e-contract` only: they take the selection one case at a
time, in registry order, so "ahead of" is the order the run had. Playwright
orders and parallelises its own, so the web wrappers pass the flag through and
Playwright refuses it by name; `e2e-visual` refuses it itself.

⚠ **On web the selection is applied per Playwright project, not as `--grep`**
(`runner/web.ts` passes it as `E2E_GREP`; `playwright.config.ts` gives it to both
projects). A command-line filter reaches only the projects it selects directly,
and Playwright runs a DEPENDENCY project whole — and `capacity` depends on `web`
so that it runs last and alone. Under `--grep`, any selection that included
`SYNC-BLOCKED-001` therefore ran every test in `web`: `--exclude-trait internet`
ran the three `internet` cases (which is how it was found, on a stack with no
reachable extractor), and `--case SYNC-BLOCKED-001` ran the whole suite before
its one case. Nothing said so — the run manifest listed only the cases asked
for, and the cases that should not have run passed or failed like any other. A
case added behind a new project dependency needs the same `grep` on its
project.

Two traits are easy to confuse. `visual` marks any case whose claim is in
pixels or bounds — `SKELETON-*` and `VIEWPORT-*` carry it and run in their
ordinary targets. `baseline` marks the visual checkpoint cases, whose output is
a comparison with an accepted baseline: `e2e-visual` selects only those, and
every other runner refuses them by name (`--case VISUAL-APP-001` on `e2e-web`
says to use `e2e-visual`), since run anywhere else they would photograph into a
run nothing reviews.

[`e2e/fixtures.json`](../e2e/fixtures.json) defines the fixture sizes: `empty`
(the normal fresh account), `small` (the minimum multi-entity journey state),
and `scale` (an archive generated from
`e2e/seed/library.ts` and imported into a fresh account). The `SCALE-*` cases
take the generated 1,000-link library itself (`web/fixtures/scale-library.ts`,
the `plus-full` shape, with the Plus grant a thousand links needs); the other
`scale` cases take the 60-link paged library (`web/fixtures/library.ts`), whose
row order is known outright. No test uses the human
seed accounts or the published-capture account. Offline deterministic links use
the reserved `.invalid` TLD; a case that deliberately exercises extraction must
carry the `internet` trait and use the separate public fixture table in that file
(_what e2e may not assert_, above). The registry check enforces that every entry
in that table is `https` and tagged `internet`.

#### ⚠ one IP, one bucket — the local rate limit

`bracemark-api` limits a signed-in request twice (`middleware/rate-limit.ts`): the
`standard` baseline buckets by **IP + path**, sized for everyone behind one
address, and the `account` tier, which `requireAuth` applies, buckets by **user +
path**, sized for one person. Locally every client is `127.0.0.1` — both
Playwright workers, every tab a case opens, the browser extension, both
simulators — so the whole machine is one network, and the seeded accounts are
signed into by every worker and tab at once, so one account's bucket is shared
by the run. `/v1/iap/status` carries no query string, so they all collide on a
single key. Both are therefore **deliberately raised to 6000 a minute in the
`development` env only**, far above the deployed tiers
([`wrangler.jsonc`](../apps/bracemark-api/wrangler.jsonc)).
Do not lower either back to match the deployed tiers for realism: a full web run
429s, and nothing in the resulting failure says "rate limit". The bindings stay
wired rather than removed so the middleware path and the env's shape still match
the deployed tiers; the 429 envelope and the client backoff are proved at unit
level (`app.spec.ts`, `middleware/rate-limit.spec.ts`, `middleware/auth.spec.ts`,
shared `api/retry.spec.ts`),
never here.

Two specimens, both from one run (web, 2026-09-18, the 23 then-existing cases),
and both disguised:

- **A dialog that opens — the wrong one.** `LOCK-APP-001` took 8× 429 on
  `/v1/iap/status`, so `useEntitlements` never left `FREE_SUBSCRIPTION_STATUS`.
  A Plus-gated control renders on the free plan too; it just opens the paywall.
  The trace shows a click that landed and a dialog that opened, and the page
  snapshot shows the upsell — nothing anywhere names the plan.
- **A wipe that looks hung.** `WEB-DATA-001` took 5× 429 on `/v1/ops/list`. The
  api answers `Retry-After: 60` and the client half honours the hint (shared
  `api/retry.ts`, four tries), so a single 429 parks that call for 60–75s; and
  `deleteAllData` awaits the in-flight cycle _before_ its own server call, so the
  receipt sits behind minutes of backoff while the spinner says "Deleting all
  your data…". Raising the case's expect timeout chases a backoff window rather
  than the wipe and cannot win — 60s was tried, and did not.

Both passed alone throughout, because one case never fills a bucket. A red suite
whose cases are individually green is this until proven otherwise.

#### ⚠ a 503 the api never sent — `wrangler dev`'s dropped connection

`bracemark-api` returns no 503 anywhere, yet the local one answers one now and
then: `POST /v1/auth/sign-in 503 Service Unavailable`, `OPTIONS /v1/iap/status
503`, with the body `Your worker restarted mid-request…` — and the worker never
restarted. Measured 2026-10-27 on wrangler 4.105.0, with a one-line log added
to `wrangler-dist/ProxyWorker.js` for the run and removed after. **What
happens:** `wrangler dev` puts a proxy worker on :8787 in front of ours, and its
forward to our worker sometimes fails with `Network connection lost.` — an idle
keep-alive connection closed by the far side just as the proxy reuses it
(workers-sdk #14641, open). Three runs of the web account cases met it 9 times:
7 were `GET`s, which the proxy silently retries, and 2 were an `OPTIONS` and a
`POST`, which it cannot, so they became the 503s.

**Why it says "restarted":** to tell a real reload from a plain network error,
4.105.0 compares the failed request's full URL with the bare worker URL. These
two never match, so every error counts as a restart (#14593, fixed in 4.114.0).
Upgrading changes only the label. From 4.129.1 a `POST` or `OPTIONS` that meets
the race still fails, now as `Error inside ProxyWorker … Network connection
lost`, and a preflight is still not retried (#16216, open). So the cost is the
same either way: an occasional red case whose request most likely never
reached our code. That is what a reused, already-closed connection implies, but
a connection cut mid-response was not ruled out.

**How to read one:** a single failed request with that body, or a 503 or
"Network connection lost" in the api log, on a case that passes when re-run.
Specimen: `WEB-ACCOUNT-*`, 2026-10-27, first run after `npm run dev` —
"Could not sign in. Please try again.", a `sign-in 503` in the api log, then 8
of 8 green twice running. Second specimen: `WEB-ACCOUNT-011`, 2026-12-07, also
the first run after the stack came up — the welcome's mint lost its
`read-password-door` (`POST … 503 (331ms)` beside two `OPTIONS /v1/iap/status
503` in the api log; a CORS refusal in the trace, since the proxy's 503 carries
no `Access-Control-Allow-Origin`), so the case saw "Could not create a recovery
code…" instead of the lost-answer message it stages, and `put-recovery-door` was
never reached; its retry passed. A pass-after-retry still counts as red here (_artifacts
and retries_), so re-run the case instead of raising its timeouts. Do not answer
it with a client retry on 503 for `POST`s either: sign-in carries a signed,
timestamped payload, and a write may already have landed.

#### ⚠ granting Plus is two steps, and the second one is silent

`grantPlus` ([`web/fixtures/plan.ts`](../e2e/web/fixtures/plan.ts)) writes the
`manual` purchase row to local D1 and verifies it landed. That is the server
half only. The client still has to fetch `GET /v1/iap/status` and honour it —
deliberately, because the alternative is priming the cache and proving the UI
against a state no client ever reached.

So **a web case calls `grantPlusAndLoad(page, username)`**, never bare
`grantPlus`. It grants, loads `/links`, and blocks until that client holds Plus.
Three details are what make it a wait rather than a `reload()` and a hope:

- `subscriptionStatusQueryOptions` holds a **5-minute `staleTime`**, so a client
  that already answered `free` never re-asks on its own. Only a fresh document
  gets a fresh queryClient. Before this existed, two of the five call sites had
  a hand-rolled `page.reload()` and three had nothing.
- It waits on the **persisted last-known copy**, not on the response, because
  `writeCachedStatus` runs in the hook's effect — which only happens after React
  has rendered with the fresh value. A `waitForResponse` resolves one render
  early, and one render early is the entire window.
- `awaitPlus` is module-private. The failure being closed here is "someone
  forgot the second call", so there is exactly one entry point.

The native runner keeps calling bare `grantPlus`: it grants **before** the device
signs in, so that device's first status fetch already carries the plan.

#### artifacts and retries

Every invocation gets `.artifacts/runs/<run-id>/`. Web and browser extension
write their HTML report, failure screenshot, retained failure trace, command,
and run manifest there. The extension manifest also records bundled Chromium,
the staged permission differences, and that the toolbar grant was not proven.
Native writes a secret-free run manifest plus per-case JUnit, Maestro
manifest/commands/logs/screenshots, named stable checkpoints, sanitized command
metadata, and an accessibility hierarchy when a case fails. The manifest names
the platform, device/model/OS, Maestro, installed app build, Metro URL, stack
origins, checkout commit, selected cases, and timings.

Playwright still retries once to retain diagnostic evidence, but
`failOnFlakyTests` makes a pass-after-retry exit red. Native flows do not retry,
with one exception that is not a retry of a verdict: when Maestro's iOS driver dies
in the status-bar race ([app-drivers.md](./app-drivers.md), _the status-bar race_),
the attempt never judged the app, and a suite that stops at its first failure would
lose every case after it to a keyboard animation. `runner/driver-loss.ts` matches
that death and nothing else — the fatal resolve inside the status-bar fetch, which
walks SpringBoard and not the app, paired with `DeviceUnreachableException` in the
same step's report — or SpringBoard's pid changing across a failed case, which is
the driver's XCTest layer crashing SpringBoard and leaving the app on the Home
screen ([app-drivers.md](./app-drivers.md), _the software keyboard_). A match moves the case's artifacts to
`cases/<id>-driver-lost/`, records it as `driverLost` in `run.json`, and runs the
case once more from the top on a fresh account, because the first attempt may have
stopped anywhere and left anything on the server. A second loss in one case is red,
as is every other failure. Read `driverLost` before calling a run clean. Videos remain off until a
case specifically owns motion or system chrome. Passing local artifacts are
disposable; keep failures until resolved. Never upload environment dumps or
shell history, and inspect native screenshots before uploading a run because a
device can paint user input that text redaction cannot see.

Open the latest web report with `npx nx e2e-web:report @stxapps/e2e`; traces and
native evidence live below the run directory printed by the wrapper. Test
passwords and recovery codes are not persisted, so a failed throwaway account
is intentionally not reusable.

Local api state lives in `apps/bracemark-api/.wrangler/`. No run resets it, on
purpose: a throwaway account per worker is cheaper and less brittle than clearing
that directory, and it means two runs never contend for the same rows.

#### cleaning local state

So that directory only grows, and fast: the local R2 keeps each object in its own
file, so a 200-byte link costs a whole 4 KiB block, and two weeks of runs reached
696,300 files — 2.7 GiB on disk for 168 MiB of rows. `npm run clean:local` is the
way back, per clone, and a dry run until it is given `--apply`:

```sh
npm run clean:local                                 # dry run: runs, releases, accounts
npm run clean:local -- --apply                      # do it
npm run clean:local -- gradle --apply               # the Android output, by name
```

| part       | removes                                                                 | keeps                                                                  |
| ---------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `runs`     | passing runs under `.artifacts/runs/`                                   | failures, whatever a `latest-*.json` names, the rest of `.artifacts`   |
| `releases` | older and unfinished builds under `.artifacts/releases/`                | the newest of each platform, with and without `--probe`, by `builtAt`  |
| `accounts` | `e2e_<12 hex>` accounts: D1 rows, R2 objects and blobs, Durable Objects | every other account and its sessions: signed-in devices stay signed in |
| `gradle`   | `android/build` and `.cxx`: `node_modules`, native modules, the app     | sources and `build.gradle`; nothing else in the app's `android/`       |

A new D1 table holding a row per user goes in `D1_TABLES`; `clean-local.test.mjs`
reads the migrations and fails until it does.

`gradle` is opt-in because it is not free: everything in it regenerates, but the
next Android build recompiles every native library.

⚠ **Never prune the newest release build by hand.** A staging run re-hashes the
artifact on disk against its receipt before it hashes the installed app
(`readReleaseReceipt`, `runner/release-artifact.ts`), and on Android `mapping.txt`
too. Delete either and the next staging run fails with the right app still
installed. The refusal to delete a failed run is deliberate for a related reason:
`runs` removes the passing runs that would prove a failure resolved, so a person
reads each failure and deletes it by name.

A build kept to compare the next SDK against goes in `e2e/baselines/`, which no part
touches. Left under `.artifacts/releases/`, it goes once a newer build exists
([dependency-upgrades.md](./dependency-upgrades.md), _at every Expo SDK bump_).

`accounts` is why this is a script and not a line in this file, and it carries the
one rule worth knowing before changing it. **It goes behind wrangler, into
Miniflare's private storage**, because no public door fits: the delete-account
route needs a password nobody kept, and local R2 has no bulk delete. So its layout
(the `_mf_objects` table, one file per blob, one database per Durable Object) is an
assumption a wrangler bump can break. Every assumption is checked before the first
write, and a failed check **refuses that part** rather than guessing, including a
database that has lost a table and a blob directory that has moved: a row deleted
while its blob sits elsewhere would orphan the file with nothing left to name it. A
refusal is not an emergency: this is test data, so the reset under _six things that will
surprise you_ below is always there.

⚠ **Never read this state with `?immutable=1`.** Every database here is in WAL
mode, and a `wrangler dev` stopped by a signal can leave committed rows in the
`-wal`, which an immutable read ignores: the row count looks right and is not. The
stack has to be stopped to do this at all, so a plain read-only open is both safe
and correct. A Durable Object's `-wal` and `-shm` belong to it, and go with it.

### seeding a dev account

`e2e/seed/` is not a test. It is `init` for a session of looking at the app by
hand: six accounts on the local stack, two of them with a full library, so
"Show more", the list/tag tree, filtering, drag-and-drop and the search editor
have something to work on without anyone typing 190 links into a form — one
holding the worst a real library renders (_the worst-case account_, below), and
one holding the most it holds by count: `plus-large`'s 300 lists and 300 tags
(`seed/large.ts`), the size at which the iOS share sheet's list picker, with
every row mounted, took the share extension to its memory cap
([share-sheet.md](./share-sheet.md), _300 lists and 300 tags, and a copy at the
cap_).

```sh
npm run dev            # the stack, as always
npm run seed:accounts            # all six accounts
npm run seed:accounts -- free-full   # or just one
npm run seed:fixtures            # the archives only — no browser, no api
```

⚠ **`seed:accounts` regenerates the archives itself; it does not consume
`seed:fixtures`' output.** They are derived from `seed/library.ts` and cost
milliseconds, so a stale zip on disk is a trap with no upside — it would import
yesterday's library and report a clean run. `seed:fixtures` exists to let you
LOOK at what is about to be imported, or to hand the file to an account you
already have, not to be step one of a pipeline.

Credentials land in `e2e/credentials/accounts.json` (gitignored, and **not**
under `.artifacts`: they outlive the run that made them, so clearing run output
must not take them with it). The catalog:

| key          | username          | plan | library                                          |
| ------------ | ----------------- | ---- | ------------------------------------------------ |
| `free-empty` | `seed_free_empty` | Free | nothing — the first-run screens                  |
| `plus-empty` | `seed_plus_empty` | Plus | nothing — paid, and still empty                  |
| `free-full`  | `seed_free_full`  | Free | 190 links, 8 flat lists, 14 flat tags            |
| `plus-full`  | `seed_plus_full`  | Plus | 1,000 links, 24 nested lists, 40 flat tags       |
| `plus-worst` | `seed_plus_worst` | Plus | the worst case — 112 links, 109 lists, 100 tags  |
| `plus-large` | `seed_plus_large` | Plus | by count — 120 links, 300 nested lists, 300 tags |

#### the split down the encryption boundary

The seed is two mechanisms, not one, and which half does what is forced:

- **The library goes in through the app.** Links, lists, tags and pins are E2E
  encrypted — bracemark-api holds AES-GCM blobs it cannot read (_crypto
  boundary_, [local-first-sync.md](./local-first-sync.md)) — so there is no
  database to seed them into. The only writer that can produce them is a
  signed-in client holding the key. So `seed/library.ts` generates the entities,
  `seed/archive.ts` packs them into a real Bracemark backup, and the seed picks
  that file in Settings → Data → Import. It lands through `bulkWriteEntities`
  like any other local edit ([data-lifecycle.md](./data-lifecycle.md)).
- **The plan goes in through D1.** A subscription is the opposite: plaintext
  server state. `seed/plan.ts` writes a `manual` purchase row with a null expiry
  — the source that already exists for comps and lifetime grants — via
  `wrangler d1 execute --local`. Nothing test-only was added to bracemark-api to
  make this work, and `needsRefresh` skips `manual` rows because there is no
  provider to ask ([iap.md](./iap.md)). The same row is how a staging journey
  gets a plan, written `--remote` to its own disposable account — but the
  **seed** stays local: these four accounts are never created on staging
  (_deployed staging and mobile Release builds_, above).

Accounts are still created through the real create-account form, Argon2id and
all: the rule in `web/fixtures/account.ts` — there is no seeding shortcut and
there should not be one — holds here too. The only thing the seed adds is
`launchApp`'s `create` option, which chooses the credentials instead of minting
throwaway ones, because these accounts are meant to be signed back into tomorrow.

#### six things that will surprise you

- **Re-seeding does not update an account that already exists.** A backup merge
  is skip-existing **by path**, so an account seeded before you edited
  `seed/library.ts` keeps its old entities. That is the right behaviour for a
  restore and the wrong one for iterating on a fixture: use Settings → Data →
  Delete all data first, then re-run `seed:accounts`. Re-running with no edits is
  a genuine no-op, which is what makes a half-finished run safe to repeat. (The
  shot account answers the same trap with a flag — `shot:account --fresh` —
  because its fixture is a hand-edited URL list that changes more often.)
- **An account synced by a build from before the blob path binding comes back
  empty.** Its blobs fail the tag, and the pull skips them
  ([local-first-sync.md](./local-first-sync.md), _crypto boundary_): signing in
  completes, with none of the old records. Re-seeding does not fill it — a
  backup merge skips existing paths, and the old blobs are still there — and
  usernames are never released, so it cannot be recreated under the same name
  either. Delete all data and then re-seed, or reset the local api's state:
  stop the api, `rm -rf apps/bracemark-api/.wrangler/state`,
  `npm run d1:migrate`, start it again, sign any device or browser profile out
  of the old accounts, then re-run `seed:accounts`. The reset also drops every
  throwaway e2e account, which is fine — nothing reuses them.
- **`accounts.json` is what an existing account signs in with.** A fresh
  account gets the derived password (`seedPassword`, `seed/catalog.ts`); a
  re-seed of one that already exists types whatever the file holds for it,
  falling back to the derived one. So a password changed by hand in Settings →
  Account keeps working for the seed **only if you write it into the file** —
  forget, and the re-seed stops at sign-in with "Incorrect username or
  password" (it fails at once, not after the sign-in wait). Lost the
  password altogether? Reset the local api's state, as in the surprise above.
- **The seed waits for sync, and must.** An import lands in Dexie and pushes in
  the background, and the browser profile is deleted when the run ends. Close
  early and the account exists, the plan is granted, and the library is nowhere —
  an empty account with nothing to explain it. The wait reads the Data section's
  own sync row and requires the settled reading three polls running, because both
  halves of it can lie for one frame after a navigation.
- **The free library is 190 links, and that is not a round number by accident.**
  Free holds 200 and a backup over the cap is refused **whole** (the
  take-what-fits prompt is the interop path only), so the fixture is sized under
  it with room to add a few by hand and watch the create surfaces refuse.
- **The free trees are flat**, because that is what a free account that never
  imported looks like, and the fixture is for exercising the create surfaces. It
  is not the only reachable shape: a backup restores `parentId` verbatim on any
  plan and an import builds the tree its folder paths name, so a nested free
  account is a state the product does produce — the one a downgrade or a
  migration leaves behind. Seed that deliberately if it is what you are testing.

#### what the generator guarantees

Everything you would search for or point at is a pure function of the account
key: ids (`seed-link-0042`, `seed-list-00` — readable on purpose, they show up in
URLs), urls, titles, tags and list membership are identical on every machine and
every re-seed. Topics and hosts are assigned round-robin, so the distribution is
predictable rather than merely plausible — a thousand-link library holds 41 or 42
links per topic, and "rust" is a number you can count, not "some results".

Timestamps are the one exception: they walk backwards from the moment you seed,
so the library reads as one someone has been keeping. Every state worth seeing is
deliberately represented — links in Trash and Archive, a failed and a permanent
extraction (both render `host(url)` with a monogram), a user `customTitle` over an
extracted title, notes, pins spread through the library rather than sitting on
top, and a generated preview image on every third link so the `files/` half of the
backup format is exercised at all.

The root lists rank **ahead of My List**, where the app's own create would have
put them (`editors.md`, _every create lands in the same place_). The root group
is shared with the three system lists, which are code defaults holding the first
keys of the keyspace and are in no backup; a fixture that ranks its roots from an
open start mints those same keys and ties with all three. That is a state the
product reaches only across devices or an import, and the seed used to hand it to
every account by accident — it is how the settings table's "Move up" was found
throwing on a tied pair. An account seeded before that change keeps its tied
ranks (the first surprise above); the app now moves through them, so it only
matters if you want the order to match.

#### the worst-case account

`plus-full` is kind data: titles that fit on a line, hosts that read cleanly, two
tags a link. Every screen was built against something like it, so it cannot show
what a screen does with the data it was not built against. `plus-worst` holds
that data, generated by `seed/worst.ts` instead of `seed/library.ts`, and it is
what the `break-ui` skill (`.claude/skills/break-ui/`) points a screen at.

Two rules decide what goes in, and they matter more than the list:

- **Plausible or at the limit, never random.** Each value is either something a
  real page, import or person produces, or sits at the bound the writers enforce
  ([data-limits.md](./data-limits.md), _what is bounded_). The bounds are
  imported from `shared`, and the cut is made by the writers' own `cleanTitle` and
  `cleanName`, so the title is 300 characters cut mid-word the way the extractor
  cuts, and the sentence-tag is 199 because the cut lands on a space the writer
  then trims.
- **A state the product reaches.** The url saved as raw text is
  `normalizeUrl`'s confirm-and-save path, the preview with no blob is the
  manifest's `omitted` record, and the future date comes from another device's
  clock. A worst case the product cannot produce would report a bug nobody can
  hit.

What it holds, spread across the first rows of My List rather than stacked on
row one: a title at `LINK_TITLE_MAX`, a note at `LINK_NOTE_MAX`, a list name at
`LIST_NAME_MAX`, one link carrying all `LINK_TAGS_MAX` tags, and a
`TREE_MAX_DEPTH`-deep list chain ("Imported" > "Bookmarks bar" > …, the shape
a browser export re-imported into itself makes) with a link at the bottom.
There are RTL, CJK, Thai, Vietnamese and emoji-first titles, names and tags, a
German compound and an unbreakable tracking url, three links titled "Home", a
pair of urls that differ only at the end, and HTML entities the row must not
decode. On the image side: a panorama, a tall strip, a transparent logo and a
missing blob. A user list is named "Archive", one list holds exactly one link
and one holds none, and the timestamps run from three days in the future,
through "just now", back to 2009. My List holds exactly 101 links, two pages and
one row, so the last "Show more" loads a single link. The volume case is
`plus-full`; this account is not about volume.

Hosts are `.invalid` and `.test`, so no extraction retry reaches a real site.
It is a dev account, not a visual baseline: a checkpoint photographs
`web/fixtures/visual-library.ts`, whose values are frozen for comparison, and
no spec may depend on this one. The first surprise above applies to it as it
does to the rest: after editing `seed/worst.ts`, delete all data before you
re-seed.

### the published screenshots

`e2e/shot/` is the seed's odd cousin, and sits beside it rather than inside it: a
fifth account whose only job is to be photographed — `npm run shot:account` makes it,
the other `shot:*` legs photograph it. Everything this project publishes a picture of
the product for is made here — the marketing site's figures (the links page under "A private
library is still a library" on the landing page, and the ones its `/docs` pages
show), the screenshots `apps/bracemark-web`'s
`manifest.json` hands Chrome's install dialog, and the browser extension's Chrome
Web Store and AMO listings, and the native captures used to compose the App Store
and Play Store phone and tablet listings.

**ONE PRODUCER, THREE CONSUMERS, and they do not share a browser.**
`shot/account.ts` builds the account — import, plan, extraction drain, synced
settings — and nothing else photographs anything. Then `web.ts` drives
bracemark-web through `launchApp` and system Chrome; `extension.ts` drives the
browser extension's popup, and has to launch Playwright's own Chromium with an
unpacked build (_the browser this repo drives_, above); `mobile.ts` drives the
native app with Maestro on exactly one booted platform. The three consumers share
the account and nothing else — a prerequisite rather than a coupling: each signs
in, and each refuses to run against an account `shot:account` has not built, naming
it in the error.

```sh
npm run dev              # api + web + extractor (the extractor is the point)
npm run shot:preflight   # check the URL list — seconds, no browser
npm run shot:account        # the account: import → extract → previews → sync
npm run shot:account -- --fresh   # …after wiping the account's data first
npm run shot:web         # every web scene
npm run shot:web -- library-narrow search-narrow   # …only these
npm run shot:ext         # the browser extension's popup
npm run shot:ext -- ext-sync                   # …only this PNG (the flow still runs whole)
npm run shot:mobile -- ios      # five native iPhone captures
npm run shot:mobile -- android  # five native Pixel captures; boot it separately
npm run shot:mobile -- ios --fresh             # …wiping the device first (see below)
npm run shot:mobile -- ios --tablet            # the same five on the iPad Pro 11", on its side
npm run shot:mobile -- android --tablet        # …and on the tablet AVD
npm run shot:tour -- save phone browse         # footage: one link saved, shared, filed, searched
npm run shot:tour -- clean                     # …and its two links taken out again
```

**Why the whole thing is a folder of its own.** It was `seed/shot/` until the
split made the cost visible: `seed/` is the DEV-ACCOUNT seed — four accounts a
human signs into — and this is an asset pipeline that happens to need an account,
which is why the paragraph above has always had to call it a cousin. Now `seed/`
holds only what `seed:fixtures` and `seed:accounts` need, and `shot/` holds the
fixture (`library.ts`, the 26 URLs), what to photograph (`scenes.ts`), the
producer and the legs — and the producer stays with them because every leg
imports `./library`: moving it alone would have separated one thing from itself
and left the two folders importing each other.

**Every entry point's path is its target with a slash for the colon**, which is
the rule the move bought and the reason `seed:shot` became `shot:account`:

| target           | file                |                                       |
| ---------------- | ------------------- | ------------------------------------- |
| `seed:fixtures`  | `seed/fixtures.ts`  | the four backup archives              |
| `seed:accounts`  | `seed/accounts.ts`  | the four dev accounts                 |
| `shot:preflight` | `shot/preflight.ts` | check the URL list                    |
| `shot:account`   | `shot/account.ts`   | build the account the pictures are of |
| `shot:web`       | `shot/web.ts`       | the site figure + the PWA scenes      |
| `shot:ext`       | `shot/extension.ts` | the browser extension's popup         |
| `shot:mobile`    | `shot/mobile.ts`    | the native store captures             |
| `shot:tour`      | `shot/tour.ts`      | the footage: states of one real save  |

`shot:ext` is the one abbreviation. Nothing else needs remembering: `seed/` is the
dev accounts, `shot/` is the published pictures, and the `shot:*` legs after
`shot:account` are the pipeline in the order you run them.

**Why the producer is its own step.** It is minutes of real network and the same
minutes whatever is being photographed, so a re-capture after a viewport moved by
40px should cost the screenshot and nothing else — and before the split it cost
the whole drain, because the only entry point that could photograph the web
scenes also rebuilt the account. The split also puts `--fresh` where the wipe
belongs: on the thing that owns the account, not on three legs that merely look
at it. **There is deliberately no bare `npm run shot`**, for the reason there is
no bare `npm run e2e` (_running it_, above): the three consumers have different
prerequisites — a booted simulator, Playwright's Chromium, one platform at a time
— so a script that fanned out to all of them could only fail in the middle.

Out comes one PNG per scene in `e2e/.artifacts/shot/`, and for `library-list` the
run also prints the `tools/scripts/make-image-variants.sh` line that turns it into
the `.webp` variants `SCREENSHOT` in `apps/bracemark-site/src/app/page.tsx` points
at — likewise for `search-advanced` and its entry in
`apps/bracemark-site/src/content/figures.ts`; the other docs figures are cut the
same way, at the widths their entries there list. The mobile runner freezes the platform status bar, captures four app scenes
plus the real platform share surface, verifies the native raster, and restores
the status bar. The fourth app scene is the reader on the library's one kept
read-mode copy (`SHOT_READ_URL` in `shot/library.ts`), opened last and by
address — `bracemark://read?link=<id>`, with the id derived by `shotLinkId` —
so the three before it are taken exactly as they were before it existed. Run iOS and Android separately: iOS uses Safari plus the share
extension; Android uses Chrome behind `ShareActivity`. These are raw captures,
not finished store canvases.

**`shot:tour` records footage rather than scenes**, and it is the one leg that
writes to the account it photographs. It saves a page through the browser
extension's popup, shares another out of Safari on a booted iPhone simulator, then
opens their list in the web app and searches it — taking a picture after every
input, into `e2e/.artifacts/shot/tour/<leg>/`, with a `<leg>.json` that says what
was pressed and where. A film cut from it shows only states the app was in. Four
things about it:

- **Run `save phone browse` together, in that order.** `save` starts by removing
  both links, `browse` needs both, and the rows print how long ago each was saved.
- **Finish with `clean`**, or the next `shot:web` photographs a library with two
  links the fixture does not have.
- **The popup's window is set to the popup's own height**, as the browser would. In
  a taller one an open picker runs on below the edge and the take presses a row
  nobody can see.
- **The phone leg needs `ffmpeg`.** The share sheet's "Saved" closes itself after
  1.2 seconds, too soon for Maestro, so that frame is cut from the recording. It
  also needs the app signed in to the account already, which `shot:mobile -- ios`
  leaves it.

**`--tablet` is the same five scenes on the `wide` device**, written beside the
phone's as `tablet-<platform>-<scene>.png`. The runner passes `E2E_WIDTH=wide`,
so the flows take the docked-rail path the wide e2e cases take (_narrow and
wide_, above), and `shots/subflows/tablet.yaml` holds the device the way a
tablet listing shows it: on its side, and in the list layout every other
published picture uses. Three things differ from the phone leg, each for a
reason:

- **The layout is pressed, not assumed.** The subflow selects Settings → Appearance's
  layout **Sync** tab (by its id, `layout-source-sync` — the section has a theme Sync
  tab above it), which renders the synced `linksLayout` that `shot/account.ts`
  asserts is the list (`useListLayout`). The tab is the device-local
  `linksLayoutSource` and writes nothing that syncs; it is pressed on every run
  because a Device-tab choice left on a simulator would otherwise be
  photographed. The card grid was tried first and dropped: beside a docked rail
  its covers took half the pane, a picture of other people's photographs.
- **The fourth scene selects `Lisbon` in the rail** instead of opening a drawer:
  on a tablet the rail is in every picture, so the drawer scene does not exist.
  The list holds six links for this picture's sake (`shot/library.ts`, the last
  four entries, and why they are not Wikivoyage).
- **⚠ The iPad's share capture is driven by hand.** Maestro cannot see the share
  popover or the extension's card on an iPad (_not admitted, and why: the iOS
  share cases_, above), so `share.yaml` would time out on `share-add` with the
  card plainly up. The runner opens Safari, prints the four steps, waits for
  Enter, and only then has Maestro press the shutter (`shots/shutter.yaml`) —
  its raster rather than `simctl io`'s, so the picture is on its side like the
  other four. ⚠ The Enter has to reach the runner itself: under
  `npm run shot:mobile` the prompt never received a newline piped in from a
  script (nx runs the task without that stdin), while
  `npx tsx shot/mobile.ts ios --tablet`, run from `e2e/`, took it. Typing it in
  a terminal is the path the step was written for; an agent driving the leg
  needs the direct form. Android's tablet share runs `share.yaml` unchanged
  (`SHARE-ANDROID-001` already drives that panel wide).
- **⚠ The share pictures photograph the page behind the sheet, and the page
  is not ours.** Wikipedia's own "Download the Wikipedia app" banner (a yellow
  card with an Install button) appeared over the top of the article on
  2026-11-19 — on the iPhone, and once in three runs on the Android tablet.
  `share.yaml` taps its ✕ on iOS and asserts it gone; on Android it is not in
  the tree Maestro reads, so a rerun is the fix and the picture has to be
  looked at. Chrome's own "loading flags from a command-line file" snackbar is
  the other one: the flags file below causes it, the phone's sheet covers it
  and the tablet's centred panel does not, so the runner now waits it out
  before starting the share.
- **⚠ Chrome's toolbar is in the Android tablet's share picture**, above the
  sheet, and an AVD's Chrome is never updated — so a few months after the
  system image it swaps ⋮ for a red update badge, and the store picture
  advertises a stale browser. The runner pins Chrome's
  `--force-update-menu-type=none` before opening the page (`pinChromeFlags`,
  `shot/mobile.ts`, which says why Chrome also has to be the debug app).

The raster is the device check, and it is stricter than the e2e runs': **the
iPad must be the iPad Pro 11-inch**, its own 2420×1668 on its side, and the
tablet AVD must give its 1920×1200. Not the 13" iPad, although the App Store's
required iPad slot is 13": the slot fixes the uploaded file's size, not the
screen it shows, and on the 11" the same layout is 1210pt wide instead of 1376 —
beside the 280pt rail (the landscape default step) the type lands about 14% larger and the lists fill
the pane, where the 13" left rows of empty width and a half-empty pane. The two
were compared side by side (`verifyTablet`, `shot/mobile.ts`). Do the iPad
simulator's setup on it ([app-drivers.md](./app-drivers.md), _the iPad
simulator_): AutoFill Passwords off, or the first sign-in never finishes.
Boot it alone; the runner refuses a second booted simulator.

Two iOS fixes apply to the phone leg as well, because the defects were there all
along and only showed at tablet size:

- **⚠ A held iPad's raster is upright, and only its metadata says otherwise.**
  Maestro writes the panel's portrait buffer plus an orientation tag (EXIF and
  XMP), which every viewer honours and every header-reader ignores. The runner
  drops both tags and turns the pixels by what they said (`bakeOrientation`),
  so the file IS landscape rather than displaying as it.
- **⚠ iOS photographs the hand-off breadcrumb.** Open Safari from the app and
  the status bar reads `◀ Bracemark`; start the app over Safari and it reads
  `◀ Safari` — a frozen, correct status bar with a back-link no fresh device
  shows. The runner quits the app being left before each hand-off (`quitApp`),
  so the next one opens from the home screen. The phone set's share picture
  predates this and carries one.

**The mobile leg restarts the app; it does not wipe it.** `mobile/shots/store.yaml`
goes through `shots/subflows/start.yaml` rather than straight to
`flows/subflows/sign-in.yaml`, and the difference is `clearState`. The wipe is
load-bearing for the REGRESSION flows — they run as a directory and each has to be
state-independent (_launchApp resumes_, above) — and inherited baggage here: this
leg runs two flows in one order against a durable account, so the wipe only buys
the landing screen, Argon2id on the device, and a first sync of the whole library
plus a favicon per host, every run, to reach the state the device was already in.
So: `stopApp`, `launchApp`, and the session comes back with it (it lives in
expo-secure-store + expo-sqlite, which `flows/sign-in.yaml` is the regression for).
If no session comes up — a device that has never run this — the subflow falls
through to the cold path by itself, so a first run needs no special invocation.
The warm start is also the better picture: the favicon cache is device-local, so
the icons are on disk before the capture and the half-loaded icon column below
cannot happen.

`--fresh` is the one case that wants the wipe back: the run straight after
`npm run shot:account -- --fresh` rebuilt this account's data, where a warm device would
otherwise photograph the library it already held while sync caught up. It is a
runner flag rather than a flow `env:` default because — measured on Maestro 2.8.0
— a flow-level `env:` value **beats** `-e` from the command line instead of
yielding to it, so a default would have made the flag a silent no-op.

**`--fresh` is also the cure for a device signed into SOMEONE ELSE.** The warm
start trusts whatever session it finds, and the e2e suites leave theirs behind —
a reader case's two `e2e-reader-….invalid` links, a seeded account's grid. The
run then fails on its first wait (`.*wikihow.com.*`, the shot library's first
row) with the other account on screen, which is the tell. Measured 2026-11-19 on
the iPhone, the iPad and the phone AVD alike: after any e2e run on a device, the
first shot run on it wants `--fresh`. On the iPad that cold path itself failed
the same day at `sign-in-fields.yaml`'s `hideKeyboard` (the password typed, no
keyboard to hide); signing in by hand once — `sign-in-submit` by id, since the
text `Sign in` also matches the card's heading — and then running warm worked.

⚠ **Run the shot legs from the checkout whose api is on :8787.** Every leg
reads the account's server state straight out of D1 — `findUserId`, and
`grantPlan` in `shot:account` — through `wrangler d1 execute --local`, which
runs in THIS checkout's `apps/bracemark-api` and so opens this checkout's
`.wrangler/` state. With another checkout's `npm run dev` holding the port, the
legs ask one database and sign in against another. The symptom is not a refusal:
`shot:account` reads the username as free, prints "creating account", and then
finds Create account disabled, because the api that is actually serving already
has that username. Unlike the e2e runner, the shot legs do not check whose api
they are talking to; resolve the port's owner first (`.claude/skills/verify/SKILL.md`,
_a port can belong to another clone_, has the command).

⚠ **Android's frozen status bar is entered with `exit` first, and the reason is a
leak that outlives the run.** SystemUI demo mode is not idempotent the way the
broadcast makes it look: `enter` builds its `DemoStatusIcons` only when there is
not one already, so a second `enter` moves nothing and cannot repair a container
that has gone wrong. One goes wrong on any CONFIGURATION CHANGE — a density,
font-scale or theme change reaches `StatusBarIconControllerImpl
.onDensityOrFontScaleChanged` → `refreshIconGroups()`, which destroys and re-adds
every icon group while `mIsInDemoMode` is still true, because `destroy()` is only
`mGroup.removeAllViews()` and the demo container hangs off the group's parent. The
wifi holder coming back then calls `DemoStatusIcons.addModernWifiView` a SECOND
time; it de-dups nothing and overwrites its own reference, so the first view is
orphaned in the container, still drawn, and the removal path can never reach it
again. **The status bar carries two wifi icons** from then on, in every capture,
and nothing in the run fails — a picture of a device the emulator is not.
Measured on the API 36 emulator: one extra icon per config change, a `font_scale`
write taking the collapsed bar 1 → 2 → 3 and the shade header with it. Demo mode
also outlives an interrupted run, `clearStatusBar` reaching the device only from
`main`'s `finally`, so the count is INHERITED by the next run. `freezeStatusBar`
therefore sends `exit` before `enter` — the one command that tears the container
down — after the `sysui_demo_allowed` write, since an unavailable
`DemoModeController` drops commands rather than queuing them. iOS needs no
equivalent: `simctl status_bar override` sets state, it does not build views.

⚠ **The mobile leg needs `deviceExtractionMode: 'all'`, and the reason is not
extraction.** Favicons are the one enrichment that never syncs
([link-extraction-favicons.md](./link-extraction-favicons.md)), so the titles and
covers the web run wrote reach the phone and the icons
do not — the device has to guess `https://{host}/favicon.ico` itself, and expo
gates that guess on the mode reaching `all`. Every link on this account arrived by
sync, so the shipped `saves` default does not cover them either: the captures ran
for a while with the mode at `off` and produced a column of real covers beside a
column of empty chips, which is what a half-loaded app looks like. The value is
seeded in `shot/library.ts` rather than clicked the way `serverExtraction` is
— it is in no plan, so there is no grant to prove, and it has no device-local
override, so the synced value wins outright. On this account it costs nothing:
`all` arms the drain, but the web capture has already resolved every facet, so the
drain finds no work and the only requests are six favicons. Two consequences worth
knowing before reading a capture. It photographs an **opt-in** state, deliberately,
exactly as the site's figure does with `serverExtraction`. And `standardebooks.org`
serves no `/favicon.ico` at all (it declares a PNG instead), so row 3 wears the
quiet plate on the phone and in the figure alike — one cause, the deferred
`faviconUrl` step in the extract contract, and not something a different URL fixes.

**`scenes.ts` is WHAT, `web.ts` is HOW, and the split is the point.** The
account, the import, the extraction drain and the waits are one apparatus every
picture needs; the only things that vary are a viewport, a URL and what "finished"
means on that screen. A scene declares `viewport`, `scale`, `goto`, an optional
`prepare` and a `settle`; the file it produces is `<id>.png` at `viewport × scale`
device pixels. A scene may also declare a `frame` — a locator — and is then
photographed through it: the PNG is that element's box at the same density
(grown by `bleed` CSS px of page on every side, when it sets one), and the
viewport is only the room the element is given. Nothing in `e2e/` knows where a
picture ends up.

⚠ **A scene's geometry is a contract with something off-stage, and nothing in this
repo checks both ends.** `library-list` answers to the marketing site:

| where                   | what                    | why                                                                                                                                       |
| ----------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `viewport.width` = 1000 | the capture's CSS width | sets the type size in the figure (1088/1000 ≈ 1.09x) **and** the air between a title and the date column, which grows straight with width |
| `viewport.height` = 760 | `56 + 6*107 + 62`       | six whole rows, the seventh cut past its host line and before its tags                                                                    |
| `aspect-[25/19]`        | the frame, in page.tsx  | the capture's own ratio, so `object-cover` crops nothing                                                                                  |

Move one and the other two are wrong — silently. A frame that no longer matches
the capture just starts slicing the bottom row somewhere ugly, and a width change
re-scales every glyph in the picture. `scale: 3` is the odd one out and is **not**
a design number: `make-image-variants.sh` refuses to upscale and the site ships a
2200px variant, so a 1000px-wide capture has to be rastered at 3x to feed it. That
is why `launchApp` takes a `deviceScaleFactor` at all.

The `library-{narrow,wide}` and `search-*` scenes answer to the **install dialog**
instead, and their contract is stricter: each is exactly one of the two PWA sizes
(1170x2532 narrow, 2560x1600 wide), the compositor refuses a capture whose pixels
disagree with the size it expects, and `npm run check:assets` refuses a
`manifest.json` that declares a size the file does not have. What each size is and
why is `docs/brand-visuals.md`, _the generated pictures_.

`search-advanced` answers to a **docs figure** — `advanced-search` in
`apps/bracemark-site/src/content/figures.ts`, shown on `/docs/search` — and it is
the one framed scene: the Advanced search panel, 320 CSS px wide, at DPR 3 so a
figure drawn at the panel's own width has a 960px file for a DPR-3 phone. Its
viewport height is room rather than design. The panel is capped at `70dvh` (or
the room below its trigger, if less — [safe-area.md](./safe-area.md), _popups &
dialogs_) and scrolls inside that cap, so a viewport too short for it does not fail and does
not look wrong: it photographs with Clear and Search pinned under a checklist
that is cut off. The scene's `settle` measures both scroll boxes and fails the
run instead. The draft in the picture is built through the real controls and
never committed, and the figure's alt text and caption read that draft back —
change one and the other two are describing a different picture
([architecture.md](./architecture.md), _the marketing site's `/docs`_).

Five more scenes are docs figures, each with a way to come out wrong that fails
nothing:

| scene               | the frame                   | what goes wrong silently                                                                                                                                                                                                                                              |
| ------------------- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `select-links`      | the whole 390x420 viewport  | a tick below the fold is still clickable — Playwright scrolls the row into view — so the capture is of a scrolled list under a count naming rows that have left the picture; and the height is counted off how this library's first three titles wrap                 |
| `sync-status`       | the Sync row                | its second line is a clock ("just now", then "N min ago"), so it depends on how many scenes ran first; the scene presses Sync now to pin it                                                                                                                           |
| `import-over-limit` | the import's question       | pressing "Import 10 links" instead of leaving the question unanswered fills the account, and every later run photographs a different sentence                                                                                                                         |
| `edit-link`         | the Edit link dialog        | the preview is read from local bytes only, so the dialog can be open and complete-looking over an empty plate; and the picture is of a link with NO title of its own — retitle the library's first link and the figure's caption describes a state it no longer shows |
| `recovery-code`     | the welcome's card and 16px | pressing Create recovery code instead of stopping before it makes the code in the picture a working door to an account                                                                                                                                                |

`import-over-limit` is also the one scene that is **not a picture of the shot
account**: the question is only asked of a free plan, which the shot account's
Plus grant removes. It declares `account: 'free-full'` — the seeded dev account
with 190 of the plan's 200 links (_seeding a dev account_, above) — so
`npm run seed:accounts` is a second prerequisite for it, checked before the
first launch. Like `scale`, the account is fixed per browser context, so
`web.ts` launches once per (DPR, account) pair. The picture prints the plan's
cap, which no page is otherwise allowed to type; the site's `figures.spec.ts`
fails when the plan table stops agreeing with it.

`recovery-code` is the one scene that **starts signed out** (`account:
SIGNED_OUT`) and makes its own throwaway account: create-account is one step, and
the recovery code is offered after it, on the welcome's first step
([account.md](./account.md), _the welcome_). The scene stops there, before
**Create recovery code**, so the picture shows the offer and no code, and the
account behind it has none — a code is live the moment it is shown, so a picture
of one would print a working door. `launchApp` takes `signedOut` for it and skips
its own ceremony; the scene's `prepare` runs the create (`submitCreateAccount`). It is also the one
scene with a `bleed`: the auth card's top-right corner is the brand's fold rather
than a radius, so the frame is grown by a margin of the page and the card's own
edge is in the picture, where every other framed capture leaves its edge to the
site's `<Figure>`.

`library-window` answers to a **store listing**, and its width is the contract:
1152 CSS px is the content width of the browser window the compositor draws
around it, so the capture lands at 1:1 and the app's own type is never resampled.
Its height is deliberately more than the frame shows — the window runs off the
bottom of the picture the way the card's pane does. DPR 2 rather than 3, because
this one is composed into a 1x canvas and a third raster would be thrown away.

⚠ **One launch per DPR.** `deviceScaleFactor` is a **browser-context** option, not
a page one, so scenes at different `scale` cannot share a launch — `web.ts`
groups on it and calls `launchApp` once per group. Setting it per page does not
fail; it silently photographs everything at the first context's density.
`page.setViewportSize()` per scene _within_ a group is fine, which is why the
viewport is the thing that varies freely and the scale is not. The account setup
runs on the first group only; later groups sign back in and wait for the pull,
which is why `prepareAccount` ends on a `waitForSync` — a half-pushed library is a
partial one to the next context.

#### the browser extension leg

`shot/extension.ts` photographs the popup for the two store listings. Three
of its rules are silent ones — each is a way to get a picture that renders
perfectly and shows the wrong thing.

⚠ **The popup is photographed as a TAB, and a tab cannot see the tab behind it.**
The real popup window is not attachable: `chrome.action.openPopup()` opens
something that never enters `context.pages()` and fires no `page` event, and the
OS route needs a screen-recording grant. A tab at 360 CSS px lays out identically
(the browser sizes that window to the document, so 360 is the whole viewport
either way), which is what makes the leg possible. But `SaveFlow` reads
`tabs.query({ active: true, currentWindow: true })`, and the manifest is
`activeTab`-only **by design** — the grant is created by the user's click on the
toolbar action, which no harness can perform. Without it the query returns a tab
with its `url` and `title` stripped, `SaveFlow` finds no saveable page, and what
gets photographed is **"Nothing to save here"**.

So the leg **stages a copy** of the build with `tabs` added to its permissions and
loads that. It is a copy, in `.artifacts/`, rebuilt every run; `.output/` and the
source are untouched and no store sees it. The alternative — faking `tabs.query`
with `addInitScript` — was refused on the same principle the rest of this
directory runs on: it would make the harness author the one thing the picture is
of. Here every string in the specimen is the browser's real answer about a page
that is genuinely open.

⚠ **It is the DEVELOPMENT build or it is pointed at production.** `nx build` is
`wxt build`, i.e. `api.bracemark.com`, which knows nothing about the local seeded
account. `nx build:development` is the same bundle with
`WXT_PUBLIC_API_URL=localhost:8787`; only that value differs, so the pixels are the
production build's. The leg runs it itself.

⚠ **Nothing is saved, and that is what makes the run repeatable.** The obvious
script — open the editor, press Save, photograph the receipt — works exactly once:
the save writes a link, so the next run opens on the "already saved" screen and
scene one silently becomes scene two. Instead the leg opens **two** tabs: a page
the library does not hold (the editor) and one it does (the receipt, by the
revisit path — the same component with the same content). Undoing a save would
otherwise mean deleting the link _and_ emptying the trash through bracemark-web,
in a second browser, to leave the account as it was found.

⚠ **Which pages those are is a fact about `library.ts`, and the leg now checks it
before it does anything else.** The receipt's page has to be a link the library
still holds, in the list the picture names (`In Lisbon`); the editor's has to be
one it does not hold. The library is arranged for other pictures — its first
seven rows are the landing figure's fold — so a row this leg names has twice been
dropped or moved to another list in a change that never opened `extension.ts`.
Neither time did anything fail where the cause was: the run built the extension,
signed in twice, photographed the first scene and died half a minute later on a
locator. `assertFixtureAgrees` reads both URLs back through `shotLinkList` and
refuses to start, naming the list the link is actually in.

One consequence, worth knowing before trying to "fix" it: on the revisit path the
specimen's tile is the live tab's **favicon**, never the extracted cover. The
upgrade `Complete.tsx` describes belongs to the save path, where the extension
extracts the active tab itself; a link saved elsewhere carries an `imageId` whose
bytes the extension has not pulled (`sync-runner.ts` materializes `files/`
lazily). The leg asserts the tile is _an image_ rather than a host monogram, which
is the outcome that would actually look broken.

**It also drives the real pickers**, so the list and the tags in the picture are
chosen the way a person chooses them — and it waits for those popovers to
**detach**, not merely to close. They are Radix popovers with an exit animation:
`Escape` returns immediately, and a capture on the next line catches the panel
mid-fade, printing a ghost of the tag list straight through the Note field and the
Save button. Invisible in the diff and in the log; obvious in the picture, which
is how it was found.

**It photographs the LIST layout, and that is a step the card grid did not need.**
The swap is argued at the top of `web.ts` and in `SCREENSHOT`'s own comment.
`shot:account` sets it through the Settings → Appearance radio (`useListLayout()`) because
`linksLayout` **syncs** and this account is reused, so one manual click in the app
would otherwise silently photograph cards on the next run — and `shot:web`
re-reads that radio before it photographs anything, since the seeding and the
capture are now separate runs and a human can sit between them. Set, once;
checked, every time.

⚠ **The shared seed helpers live in `seed/steps.ts`, and the reason is a silent
failure.** `seed/accounts.ts` and `seed/fixtures.ts` both end in a top-level
`await main()`, and only `fixtures.ts` was guarded on being the entry module.
While the shot run imported `importArchive`/`waitForSync` from the unguarded one,
that import **re-seeded all four dev accounts** before the capture started — no
error, no failed check, just the seed's own receipts in the log and ten wasted
minutes, because the seed is idempotent. The steps both seeds share now live in a
module that runs nothing, so neither seed imports the other; both guards stay as
backstops. A new top-level `await` in a module something imports is the same bug
again.

**It is not a fifth entry in `SEED_USERS`, deliberately.** `npm run seed:accounts`
fans out over that list, and this account does not belong in a dev session's 2x2: it exists
for one asset, its library is a hand-typed list rather than the generator, and —
alone in `e2e/` — it fetches real, public URLs off the machine it runs on. It has
its own entry point for all three reasons.

**Nothing in the picture is authored.** The archive carries twenty-six bare URLs,
their list membership and their tags, and no `extractions/` entities at all — absence
counts as pending, so every link lands in the drain's queue. The run then turns on
the `serverExtraction` opt-in through the real Switch, presses **Generate all**,
and waits for the section's own "N of N links previewed" before it photographs
anything. Every
title and every cover in the shipped image was fetched by `bracemark-extractor`
and written back by the client. That is the whole design: the band's claim is
about what the product looks like, and the placeholder it replaces is a labelled
box precisely because a convincing mock grid is the trap this site has fallen into
once already (the hero's hand-typed ciphertext).

**What is IN the library is decided by the hero paragraph, not by taste.** That
paragraph names the four things a saved library is a picture of — "what you are
reading, buying, worrying about, and working on" — and the figure four screens
below it is the only place the site can show that being true. So the lists answer
it one for one: `Reading`, `Interview prep`, `Health`, `Shopping`, with everything
else as texture. It is a deliberately narrow test, because the loose version of it
("more personal categories, so the privacy point lands") admits `Invest` as
happily as `Health` and ends up arguing a different product. Two boundaries come
with it. `Health` goes as far as blood pressure, sleep and walking — what a person
reads after a routine checkup — and no further: a symptom, a diagnosis or a drug
name is a confession, and a confession makes a reader think the picture was
staged. And a **video** is not a candidate however far below the fold it sits,
because `shot:preflight` gates every URL in the file rather than the seven in
frame: an item that can be deleted, made private or fronted by a consent wall is
an item that can block every future capture.

**Four things that are load-bearing and look like details:**

- **The library is not `seed/library.ts`'s.** That generator speaks rust,
  Postgres, Kubernetes and WASM over `example.com` hosts, with a failed extraction
  every eleventh link and a preview image every third. All three are wrong here:
  fake hosts have no covers, a column two-thirds monograms argues against the band
  it sits in, and the vocabulary casts the user as a distributed-systems engineer —
  the exact repair `HeroPanel`'s comment records making, twice. The shot library is
  the hero's persona: an interview on Thursday, a checkup, a trip, a tenancy,
  dinner, a bike, a chair to replace, something to read.
- **The URL list is checked, not trusted.** `shot:preflight` asks the local
  extractor about every URL and fails on any that is not `ok` _with an
  `imageUrl`_ — a title-only result is a fine saved link and a bad row. It goes
  through the extractor rather than `curl` because the two disagree: a zone behind
  Cloudflare answers a Worker where it 403s a shell. Run it after any edit to the
  list. A URL that has 404'd or lost its og:image since costs one monogram in the
  column of covers, which is invisible in a diff and obvious in the shipped PNG.
  Only the top seven links are in frame, so an edit near the top of
  `SHOT_LINKS` is the one to re-check hardest. It then reports a second, **host**
  pass — `/favicon.ico` on each distinct host, which is a property the per-URL
  pass structurally cannot see, since a host can serve every page and og:image
  here perfectly and still have no icon at the guessed path. That one **warns
  rather than fails**: the hole is a 14dp plate rather than a monogram filling the
  row, the render path calls it a correct final state, and no edit to this file
  repairs it.
- **The drain is two mechanisms, and each has a way of looking finished when it
  is not.** `Generate all` starts it — the auto drain would not, being
  displayed-scoped, visibility-gated and budget-capped by design (web-react's
  `LinkPreviewsProvider`), where generate-all is the one mode that is finite rather
  than attention-bounded. But `generateAll()` is client state on the provider, so
  **a full page load ends the job**: a first version of `fillPreviews` polled by
  re-visiting the settings page every thirty seconds, cancelling the drain on
  every pass, and sat at zero previewed while the log read like a slow network. Phase
  one therefore stays on the page it started on and watches the Pause button
  disappear. Then phase two, for a different failure: a link whose fetch fails
  _transiently_ (a slow site against the extractor's 8s per-hop timeout, or a 429
  from its own per-IP cap during the image pass) gets a `failed` facet, which
  leaves the pending bucket at once and does not come back for
  `backoff(attempts)` — ten minutes, doubling. The screen then reads Pending 0,
  **Generate all disabled** (it gates on the pending count), two cards blank:
  settled-looking, and not settled, with no button to press. Only the auto drain
  retries it, and only for rows it can see — the list is virtualized, so a
  failure below the fold is never re-scanned while the run parks at the top.
  That stuck three short of the library and looked exactly like a bad URL list.
  Phase two walks the whole list, which is the gesture the provider's cost model
  is built around.

  **And the bug that hid behind both of those.** "Generate all" is
  `disabled={pendingCount === 0}`, where `pendingCount` comes from the same
  on-demand liveQuery — which has no result for the first moment after the
  section mounts. Sampling `isEnabled()` there reads the button as disabled
  because the count is _unknown_, not because there is nothing to do, so the
  click was skipped, generate-all never ran, and phase two's scrolling dragged the
  whole library in by itself. It still finished, which is why it survived a dozen
  captures: the only symptom was `previewed 0/25` logged between two phases that
  both appeared to work, and the shortfall it produced was misread for a while as
  the extractor's per-IP cap. Read the progress line BEFORE the button — waiting
  for the line is waiting for that query to answer, so the button's state means
  something by the time it is read. With the click actually landing, a clean run
  previews the whole library in one pass and finishes in under a minute.

- **The rail is a height budget, and adding a list spends it.** The frame is
  760px tall: the lockup takes 56 and the filter box 40, the Lists header 34, and
  every row after that is 32 with a 2px gap. The system three (My List / Archive /
  Trash) plus ten of ours make 13 rows and fill it to about 604, which leaves
  **four whole tag rows** and a fifth cut through — where the eight-list library
  before it showed six. So a list added to `LISTS` is a tag removed from the
  picture's rail, and both arrays are ordered on that basis. Nothing checks this:
  the arithmetic is read off `sidebar.tsx`'s Tailwind classes, and those are free
  to move under it. Re-count it against the capture. Note also that the system
  three are **interleaved** among the user's, not stacked above them (`use-lists`
  merges one tree ordered by `rank`), so `LISTS` order decides a list's
  neighbours rather than its row number. The tags do not vanish with the rail rows — every row in the main
  column prints its own chips — but the rail is where a scanning eye reads them.
  The same budget is why the tree is **one pair deep** (`Weekends > Lisbon`): the
  nest costs no row, since both lists already existed, and it puts the first item
  of the Plus footnote under the figure ("Nested lists, hidden lists, the app
  lock…") into the picture that footnote sits under.

**Reach for `--fresh` whenever you edit the URL list.** A Bracemark backup merges
skip-existing **by path**, so re-running against the account that already holds
these ids imports nothing — you would photograph the old library while the log
reports a clean import, which is the same trap the four seeded accounts carry
(_four things that will surprise you_). It is also the way out of a stuck drain:
the `backoff(attempts)` ladder lives on the facet and survives re-runs, so a link
that has failed three times is 40 minutes from its next attempt and a fresh run
can spend its whole budget waiting for one retry window. A wipe drops the facets
and the next import starts the ladder at zero.

The capture is the default **My List** view (`/links`). Its seven links are the
visible fold every lead frame draws; the remaining nineteen stay distributed
through the ten named lists, so the drawer and global search still show a real
filed collection. Keeping the title and the visible rows in the same list also
means no compositor has to rewrite product chrome.

### measuring the data path

`e2e/measure/data-web.ts` (`npm run measure:data:web`) reports how long import
and export hold bracemark-web's main thread, at library sizes you pick. It is
the measurement behind [data-lifecycle.md](./data-lifecycle.md), _main-thread
cost_, and it lives here because it needs everything a whole-flow case needs: a
real account, the plan grant, the Settings → Data controls, and Chrome.

**It is not a test, and it is in no suite**, for the same reason `shot/` isn't.
Timing on a dev machine running the whole local stack is noisy, so a pass/fail
threshold either flaps or is set so loose it never fires. It prints a table and
writes `results.json` into `.artifacts/measure/<run>/`. A person reads the
longest task against the bands in the doc and records the reading there.

```sh
npm run dev                                         # the api; the web origin is its own
npm run measure:data:web                            # 10,000 links, CPU 4x slower
npm run measure:data:web -- --links 10000,50000 --cpu 6
npm run measure:data:web -- --trace                 # + a DevTools trace per leg
npm run measure:data:web -- --dev                   # the dev server on :3000 instead
npm run measure:data:web -- --skip-build            # stage the existing out/
```

Per size it runs six legs on two fresh Plus accounts: an **HTML bookmarks
import** into an empty library (the interop path), a **backup restore** of a
realistic library (`seed/library.ts` at the `plus-full` shape, scaled, without
its preview images), and **four exports** from that library once it has
synced. The sync wait is unmeasured: straight after a restore the engine is
still pushing everything, and an export's opening refresh would measure the
push.

What each design choice protects against:

- **The production export, by default.** React's development build does several
  times the main-thread work of the production one. The run builds the export
  against the local api with the PWA runner's build (`runner/web-export.ts`,
  split out of `runner/pwa.ts` so importing it doesn't start a PWA run) and serves
  it on :3001 itself, like the PWA target. `--dev` is for readable function
  names only; label a `--dev` reading as such.
- **The CPU slowdown applies inside each leg's window only.** It goes through
  CDP (`Emulation.setCPUThrottlingRate`), so it is Chromium-only. Argon2id at
  account creation runs at full speed, as does everything between legs.
- **The instrument is the browser's own.** `longtask` entries give the headline
  number. Both observers are installed by an init script before the app's code
  runs. A leg that navigates mid-window throws, because the observers and
  `performance.now()` belong to one document.
- **⚠ The init script is a string, not a function.** tsx compiles with
  esbuild's `keepNames`, which wraps named inner functions in a `__name(…)`
  helper that exists in node and not in the page. A function-form init script
  throws in the browser before installing anything. The first run did exactly
  that, and the only symptom was the "no instrument" guard on its first leg.
- **Every run starts with a positive control.** `calibrate` runs a fixed amount
  of work as an ordinary page task at 1× and at the chosen factor. The run stops
  unless both read as long tasks and the slowdown shows. That rule came from a
  specimen: a leg that reports no long task is only good news if the instrument
  would have seen one, and code run synchronously inside a DevTools-protocol
  command (a `page.evaluate` body, the `change` event `setInputFiles` fires) is
  not reported as a long task at all. The 1× reading also records the machine's
  speed for comparing readings.
- **Frame attribution names the entry point, not the owner.**
  `long-animation-frame` entries list the scripts that _started_ a stall.
  Promise continuations run inside the task that resolved them, so an export's
  decode loop shows up as Dexie's `IDBRequest.onsuccess` and a restore's
  classify loop as zip.js's `TextWriter`. What consumed the time is `--trace`
  plus the DevTools Bottom-Up tab. On a production trace the names are
  minified, so run `--dev --trace` for them: the dev build inflates the times,
  but the same code owns the tasks.
- **Export takes the download path.** The init script deletes
  `showSaveFilePicker`, so the backup goes down the Safari/Firefox fallback
  (`downloadBlob`), which Playwright catches as a download. That is a real product
  path doing the same main-thread work. It is not the save-dialog stub rejected
  above under _what e2e may not assert_: that rule is about proving the save, and
  this measures the build-up to it. Each export leg checks the deletion took, so
  a Chrome that moved the method would fail loudly, not hang on an invisible
  dialog.

#### the sync leg — `measure:sync`

`e2e/measure/sync.ts` breaks a bracemark-web sync down by phase, by request and
by server call, so a fix goes where the time actually is. The instruments, what
each reading settles, and the reasons behind them are in
[local-first-sync.md](./local-first-sync.md), _measuring a sync_. This section is
how to run it.

```sh
npm run measure:sync:staging                        # dryrunbase.com, 1,000 links, all four legs
npm run measure:sync:staging -- --links 1000,5000
npm run measure:sync:staging -- --no-sw             # the app's service worker blocked
npm run measure:sync:staging -- --legs push         # push only (pull, incremental, floor)
npm run measure:sync:staging -- --legs bulk-edit --bulk 10,100,500 --links 10000  # Workers Paid first (⚠ below)
npm run measure:sync:staging -- --legs bulk-delete --delete 500
npm run measure:sync:staging -- --no-images --cpu 4
npm run dev && npm run measure:sync                 # the local stack, for client-side questions
```

Per size: a fresh Plus account restores a backup of `seed_plus_full`'s shape,
scaled and with its preview images (**push**). A second browser signs in to it
(**pull**, the `initial` cycle). The first imports 100 more links and the second
opens a page whose cycle pulls them (**incremental**). Then the pull's own GET
URLs are fetched again with no engine around them, at 6, 12, 24 and 48 at once
(**floor**). The first browser then bulk-edits the newest 10, 100 and 1,000 links
(`--bulk`): Bulk edit, select, Edit tags, a new tag, Save — one `links/` put per
link — read once on its own push and once on the second browser's pull of it
(**bulk-edit**). Last, it moves 100 links (`--delete`) to Trash, unmeasured, and
deletes them permanently from there: no upload, the commit carries each delete
and removes the object itself, read on both browsers again (**bulk-delete**). A
bulk leg reports the links it actually changed: Select all takes every loaded
row, so it overshoots a size that is not a whole page (60 asked was 114 done on
a 120-link library), and a small library can fall short.
Each leg prints its highlights, the engine's phase table, the network
by request kind and the api's Server-Timing. Each also writes
`<leg>-<links>.spans.json`, `.network.json` and `.waterfall.json` into
`.artifacts/measure/<run>/`, beside `results.json`. The waterfall is a Chrome
trace: open it in ui.perfetto.dev.

- **⚠ A bulk edit is only as sparse as the library is large.** The restored
  library's link ids are scattered over the key space (`measure/library.ts`,
  `scatterIds`), as the app's own random ids are; the seed numbers them in date
  order, and the newest N would be adjacent keys. That matters to the commit's
  existence check, which pages through R2 in key order
  ([local-first-sync.md](./local-first-sync.md), _measuring a sync_, item 8): N
  edits among L links cost about L / 1,000 listing pages. At the default 1,000
  links every bulk commit is one page, so the sparse case needs `--links 10000`
  or more, and a push of that size first. That is what a commit WITHOUT upload
  receipts pays — 13.4 s for a 500-op chunk on 10,000 links (2026-10-19). With
  them a current client's commit checks nothing in R2 (`r2-stat` ~0), so a
  `bulk-edit` leg against a current deploy reads the receipts, and the sparse
  check is left to old clients and to a batch the receipt fence sends back
  ([local-first-sync.md](./local-first-sync.md), _upload receipts_).
- **⚠ Staging must be running this checkout.** The spans and the header ship in
  the deployed app and api, and an older deploy has neither. The run refuses on
  the first leg when the page has no trace recorder, and notes a leg whose api
  responses carried no Server-Timing. Only responses that went on the wire
  count: one the service worker answered shows the page no Server-Timing, so a
  leg whose every api call was a GET (a deletes-only pull) is not noted.
- **⚠ A 10,000-link staging run needs Workers Paid first.** Staging normally
  runs on Workers Free. Upgrade the staging Cloudflare account to Workers Paid
  before any `--links 10000` (or larger) run against it. The runner doesn't
  check the plan, so nothing stops a run started without it.
  [STAGING.md](../e2e/STAGING.md), _Sync measurement_, has the scale.
- **The local stack can't answer the network question.** Blob bytes go through
  the api's blob route on every tier now ([local-first-sync.md](./local-first-sync.md),
  _the blob route_), but locally that api is `wrangler dev` on loopback over
  miniflare's bucket — no edge, no R2 latency, no HTTP/3 — and the dev server
  registers no service worker. A local reading prices the client: IndexedDB, the
  engine, re-renders. Specimen, 2026-10-19, before the blob route: 1,000 links
  (2,363 files) pushed in 9 s locally, with 2,365 CORS preflights (one per PUT,
  through the dev proxy), against roughly ten minutes against staging. That put
  the missing time on the real path, and the staging reading in
  local-first-sync.md, _measuring a sync_, says where.
- **The window opens at the file pick, not at the receipt.** An import kicks
  cycles while it is still writing, so the push starts before the import ends.
  The report splits the two.
- **Settled is read from IndexedDB and the trace, without navigating.** The
  pending-ops count reads `bracemark-data`/`pendingOps`, and the queue has to be
  empty with a cycle finished since and no new span for 2 s. `waitForSync`
  (`seed/steps.ts`) navigates, and a reload aborts the cycle under measurement
  and drops its spans with the document. A queue that sits still for a minute
  gets the Data card's action pressed, and the press is reported: the engine
  should never need one. That action is "Sync now" after a clean cycle and
  "Retry" after a failed one, because a failed background cycle used to schedule
  no retry of its own. So a run that pressed only "Sync now" sat at "6 waiting to
  sync" forever after one R2 timeout (specimen, 2026-10-19, `--no-sw` on
  staging). A transient failure now starts its own next cycle 5 s later, well
  inside that minute (local-first-sync.md, _retrying a failure_), so a press
  still means the engine needed a person. A failed cycle is reported too, and so
  is a failed `initial` cycle, whose pull leg is then a partial pull.
- **A request answered and then aborted is not a failure.** The R2 helpers abort
  their deadline's signal once a transfer settles, so Chrome reports most blob
  requests as canceled after a 200. They are counted as `aborted after the
answer`, because an abort before the body drains can cost the socket. Watch the
  socket count.
- **The floor is GET-only, and its URLs and tokens never touch disk.** A PUT
  floor would overwrite the account's objects with bytes the app didn't write. A
  GET URL — or the blob-route token beside it — is a credential for an hour, so
  `network.ts` keeps only origin + path in every file it writes and records no
  request header at all. It counts the blob route's `/v1/files/blob` as blob
  traffic (`blob PUT`, `blob GET`, `blob OPTIONS`), beside presigned R2's.
- **The plan grant on staging** is `measure/sync.ts`'s own door into staging D1,
  with the same preflight as the web runner ([STAGING.md](../e2e/STAGING.md)).
- **bracemark-expo has the same spans and no runner yet.** Build the bundle with
  `EXPO_PUBLIC_SYNC_TRACE=1` in Metro's environment, and every cycle prints a
  `[sync-trace]` table to Metro or the device log
  ([env-files.md](./env-files.md), _bracemark-expo_). Import through the app and
  read the push's cycles there.

#### the native leg — `measure:data:ios`, `measure:data:android`

`e2e/measure/data-mobile.ts` measures the same flows on bracemark-expo through
Maestro: two fresh Plus accounts per size, the HTML import and the backup
restore through the real document picker, the sync wait (polled off the Data
card, three settled readings in a row, like `waitForSync`), then the four
exports in the restore's session. The flows are `e2e/measure/flows/`, outside
the case registry.

```sh
npm run dev                                         # api + web; accounts are made on web
npm run measure:data:ios                            # the one booted simulator
npm run measure:data:android -- --links 1000,10000
npm run measure:data:ios -- --device <udid>         # one of several booted
npm run measure:data:android -- --memory-trace      # + memory.jsonl, every 10 s
npm run measure:data:ios -- --memory-trace          # the same, off the simulator
npm run measure:data:android -- --staging           # the exports, on a staging Release build
```

The root scripts carry `--platform`. Without `--device` the run takes the one
device that platform has up, as the e2e runners do (`runner/device.ts`), and
refuses rather than choose between two.

- **The instrument is a stall probe in the app**, because React Native has no
  Long Tasks API. `expo-react` `lib/stall-probe.ts` is a 16 ms timer whose
  lateness is the JS thread's blocking. The import and export hooks window it,
  and the Data view renders the reading as `measure-stall-reading` text, which
  the runner reads off the accessibility tree. It exists only in a bundle built
  with `EXPO_PUBLIC_MEASURE_STALLS=1`, which only this runner sets.
- **Every leg carries a calibration.** The probe times a fixed loop 1.5 s after
  launch and must see it as a stall, or the runner stops. That is the same
  positive control as web's `calibrate`, and it is also the number that makes
  a simulator reading comparable to a phone's.
- **It reads memory too** (`e2e/measure/memory.ts`): a snapshot when each leg
  ends and on both sides of the restore's sync wait, taken after the probe's
  window closes so it costs the stall readings nothing. The table gets a
  _memory after_ column, and the report ends with the sync's before → after.
  On Android it is `dumpsys meminfo`: live malloc (`Native Heap` → `Heap
Alloc`) with the swapped share alongside. On iOS it is the host's
  `footprint` on the simulator's app process (its pid from that simulator's
  own `launchctl list`): the malloc zones' dirty pages with `phys_footprint`
  alongside. **The two answer different questions.** Both read _growth_, which
  is what found the leak below, and iOS needs its own reading because its
  native half is not Android's (expo-sqlite's iOS binding has no statement
  release step at all). Only Android reads _cost_: the simulator has the Mac's
  memory, never swaps and never meets the per-app limit a phone's iOS kills an
  app at, so its `phys_footprint` is never headroom. `--memory-trace` adds
  `memory.jsonl` to the run directory, one reading every 10 s, which shows the
  shape of a growth between two snapshots. It is off by default because each
  Android dump is a binder call into the app while a probe window may be open.
  The debug native shell (⚠ below) makes the absolute numbers higher than a
  release build's on both platforms, so compare growth between runs, never a
  reading against a phone. This is how the statement leak showed up
  ([data-lifecycle.md](./data-lifecycle.md), _readings — expo_, **2026-10-24,
  the statement leak**): the sync left ~320 MB behind, and the stall readings
  could only show it indirectly, as exports run out of swap.
- **`--staging` reads the exports on a Release build** (no local stack). It
  drives the staging Release build with the probe that the device has installed
  (**`--staging`**, under _the render leg_, below, for the build and the
  preflight), signs in to staging's seed `plus-full`, waits out the pull, and
  runs the four exports. It runs **only the exports**: the imports would push a
  library into a deployed tier on every run, while an export reads the device's
  own copy and sends nothing. The library is the staging account as it stands
  (1,000 seed-shaped links with the seed's 64×64 previews), not a restore of
  `--links`. So `--links` and `--no-exports` are refused, and a reading compares
  with a local one for the same size and shape, not byte for byte. It is what
  tells the debug shell's share of an export apart from the JS's.
- **⚠ A production bundle on the development client, with the api pinned.**
  A release build against localhost is unsupported ([env-files.md](./env-files.md),
  _bracemark-expo_), so the runner starts its own Metro with
  `--no-dev --minify`, and **that makes Metro load `.env.production`, which
  names the production api**. The origins are exported in Metro's environment
  (a shell variable outranks every env file) along with
  `BRACEMARK_NONPROD_RELEASE=1`, without which `metro.config.js`'s production
  guard refuses a production-mode bundle aimed at localhost
  ([env-files.md](./env-files.md), _bracemark-expo_), and the runner fetches the
  served bundle and refuses to continue unless it names the local api and no
  deployed one. Metro must not already be on :8081. `--no-dev` also turns
  `__DEV__` off, so everything gated on it is live in this run and in staging Release runs,
  but not in local debug Maestro
  run: the app-store review prompt is the one that matters, because the simulator
  shows its sheet on every ask. The flows here only import and export, which the
  prompt ignores — a flow that saved ten links through the add panel would have
  the sheet rise over it ([expo-dependencies.md](./expo-dependencies.md),
  _expo-store-review_).
- **The development client must be built from this checkout.** One built
  earlier loads the new JS and dies on a native module it doesn't have
  (specimen: `Cannot find native module 'ExpoStoreReview'`). The runner only
  checks that the app is installed, so after a native dependency change run
  `npm run expo:prebuild` and `npm run expo:ios` / `expo:android` first.
- **iOS Files hides a known extension.** A staged `measure-bookmarks-300.html`
  is listed as `measure-bookmarks-300`, so the import flow matches the file's
  stem (`IMPORT_FILE_STEM`), not its name.
- **The export flow waits for the share sheet, not the receipt.** Export
  presents the sheet once a run finishes, a beat after the receipt paints, so a
  poll for the receipt ends before the sheet lands on it (_scale, loading and
  offline_). `dismiss-share-sheet.yaml` waits for the sheet under the run's
  budget, then puts it away. The iOS sheet has no Close control: it is a
  popover, and iOS exposes the dimmed area as `PopoverDismissRegion` ("dismiss
  popup") over the whole screen, so the flow taps near the top. Android's
  chooser is titled "Sharing 1 file" on Android 16, not "Share", and a back
  press closes it.
- **The Data sub-views repeat their title in their back link**, so the flows
  bind to `settings-back`, not the text.
- **⚠ The iPhone Duo is measured folded.** Maestro drives only its outer
  screen: half open or open, its taps land nowhere, so both runners refuse those
  postures up front (`windowWidth`, `measure/native.ts`;
  [dependency-upgrades.md](./dependency-upgrades.md), _driving the Duo_). Folded
  is a phone window (466 pt). The inner screen's wide layout is the iPad's
  reading, and the Duo's own inner screen is checked by hand.
- **⚠ Right after a cold boot, Files may not list the staged file yet.** On the
  Duo's first run after a reboot (2026-12-18) the picker said "On My iPhone is
  Empty" with the file on disk, and the import failed on `IMPORT_FILE_STEM`. The
  same run a few minutes later found it. Re-run before reading anything into it.
- **⚠ The export button is scrolled to, never assumed on screen.** On the
  iPhone Duo's outer screen (466 × 678 pt) the four format cards fill the
  Export view: Plain text is cut off at the foot and `export-data-submit` is
  below the fold, so a bare `tapOn` failed with "Element not found" on the first
  Duo run (2026-12-18), after an import and a restore had passed. Every iPhone
  before it was tall enough to hide that. `flows/export.yaml` and the suite's
  `subflows/export-plain-text.yaml` now `scrollUntilVisible` the format and the
  button first; on a screen where both show it does nothing. Scrolled there, the
  button then sat under the probe's floating Settings controls, and the tap opened
  `settings-about` instead: the export never started, and the run waited out its
  30-minute budget for a share sheet. No window opens on the Data view, so the
  controls are not drawn there (`settings/[section].tsx`).

A simulator or an Apple-silicon emulator runs at the Mac's speed, with nothing
like Chrome's CPU throttle. For phone numbers, run the same command against a
physical Android phone over USB: `adb reverse` reaches the local stack exactly as
it does from the emulator.

#### the memory leg — `measure:memory:ios`, `measure:memory:android`

`e2e/measure/memory-release.ts` reads the app's memory on **Release builds**, one
against another, because the data and render legs read it on the development
client, and the debug shell can move on its own. SDK 58 doubled the simulator's
malloc there while a Release build moved a fifth (_Readings — SDK 58, iOS 27 and
the iPhone Duo_, below). It installs each build it is given in turn and drives
the same steps on each: a wiped sign-in to a seed account (`plus-full` unless
`--account` says otherwise), the pull settled, the links screen, Show All, 16
flings (`--flings 8` each way), and a rest (`--rest 30`, seconds). Memory is read
at each point by `memory.ts`, as the other native legs read it.

```sh
npm run e2e:build:ios:staging    # the current tree, into .artifacts/releases/
npm run measure:memory:ios -- --device <udid> \
  --app e2e/.artifacts/releases/<older>/Bracemark.app \
  --app e2e/.artifacts/releases/<newer>/Bracemark.app
```

- **Staging artifacts, so no local stack.** Each talks to dryrunbase.com, where the
  seed accounts exist with `e2e/credentials/accounts.json`'s passwords. Run one at
  every Expo SDK bump against the last release's artifact: keep that artifact
  until the bump's reading is in.
- **⚠ It uninstalls the app before each build**, a development client included.
  Run it on a `simctl clone` kept for it (as `--release` does, above), never on a
  simulator whose development build another runner needs.
- **⚠ Its own sign-in** (`flows/memory-sign-in.yaml`): an older build lacks the
  testIDs the suite's flows now use. The suite's sign-in dismisses the keyboard
  by tapping `auth-screen-title`, added with SDK 58, so an SDK 54 build failed
  there. The memory flow submits with the keyboard's Return key instead, which
  both builds wire (`returnKeyType="go"`, `onSubmitEditing`). It also keeps
  putting the "Save Password?" sheet away for as long as the sign-in takes: the
  suite's five quick checks were spent before the sheet rose, and the wait then
  sat out five minutes behind it.
- **`render-show-all.yaml` takes `PROBE: '0'`** for a build with no probe: it then
  waits for the drawer's own Show All row to go instead of the probe's control.
- Simulators only for iOS: the footprint is read from the Mac. A physical
  iPhone's is Instruments' Activity Monitor template (`xcrun xctrace record
--template 'Activity Monitor' --device <udid> --all-processes`), whose
  `activity-monitor-process-live` table carries `memory-physical-footprint` per
  process. Nothing here drives one yet (_a physical iPhone is read by hand_):
  record one long trace (`--time-limit 8m`) while a person does the steps, and
  read the app's row per second. ⚠ `maestro driver-setup --apple-team-id
<team>` cannot build the phone's driver on any Maestro release so far (2.4–2.14
  reported). The CLI jar's `maestro-driver-ios.xcodeproj` has a
  `MaestroDriverLib` target whose sources and `Info.plist` the jar doesn't
  carry, so the build fails with "Build input file cannot be found:
  …/MaestroDriverLib/Info.plist" (Maestro issues #3218 and #3608, the latter
  closed with "physical devices aren't supported"; #3218 waits on Maestro 3.0).
  Read on 2026-12-21 off `maestro-cli-2.14.0.jar` and the 2.8.0 backup: neither
  holds a `MaestroDriverLib/` folder. The 2026-12-18 failure on a missing
  provisioning profile was a first attempt racing Xcode's regeneration of the
  wildcard team profile. A rerun got past signing and hit this.

#### finding what owns a native stall

The probe says how long the JS thread was held, not by what. Web's answer is
`--trace`. The native one is a Hermes CPU profile over the Chrome DevTools
Protocol, the same channel React Native DevTools uses, and it needs no DevTools
window:

- **Serve a production bundle unminified**: `npx expo start --no-dev` without
  `--minify`, with the same exported origins, `BRACEMARK_NONPROD_RELEASE=1` and
  `EXPO_PUBLIC_MEASURE_STALLS=1` as the runner (see ⚠ above: `--no-dev` still loads `.env.production`). That
  keeps function names and costs nothing measurable. Its comments do still name
  the deployed api, so check the live `baseUrl`, not a substring.
- **The render leg does all of this itself with `--profile`**
  (`measure/hermes-profile.ts`): an unminified bundle, a profile around each
  scroll and tree-leg window written beside `results.json` as
  `scroll-<layout>-<run>.cpuprofile` or `<leg>-<run>.cpuprofile`, and a summary
  printed per window. The summary splits Fabric's host calls from the
  JS, and lists the busiest functions inclusive, with React's own scheduler
  frames left out so the components show. `npx tsx measure/hermes-profile.ts
<file> [top]` summarizes a saved profile again at any depth. The sampler costs
  time of its own, so a profiled run's readings are for attribution only. To
  name a frame, read its line in the bundle: start Metro as the runner does,
  without `--minify`, and fetch the URL the profile's frames carry.
- **Metro's inspector lists the runtimes** at `http://localhost:8081/json/list`.
  Open the target's `webSocketDebuggerUrl` and send `Profiler.start`, then
  `Profiler.stop` after the flow. `Profiler.enable` is answered "Unsupported
  method" (2026-10-28), and `start` does not need it. The reply is a
  `.cpuprofile` that Chrome DevTools opens, or that a script can walk: a
  contiguous run of busy samples is one task, and the frames above it name the
  owner. A cold launch replaces the runtime, so attach after it.
- **⚠ Attach to the `React Native` target only, never to `UI`.** The app lists a
  second Hermes runtime for Reanimated's worklets. Attaching the profiler there
  killed the app with `EXC_BAD_ACCESS` inside `CDPHandlerImpl::processPendingFuncs`.
  On the screen the flow simply loses the app, so it looks like a flaky launch.
- **Pure code needs no device.** The Hermes that ships with the app runs on the
  Mac: `apps/bracemark-expo/ios/Pods/hermes-engine/destroot/bin/hermes -O
bundle.js`. Bundle the code under test with esbuild, then lower it with
  `@react-native/babel-preset` (`enableBabelRuntime: false`, so the helpers
  inline), because that CLI rejects `class` and `async` the way the app's
  transform never shows it. Time the step at two or three sizes: a curve that
  quadruples when the input doubles is the finding. This is how the Netscape
  parser's quadratic regex was found (data-lifecycle.md, _readings — expo_).

#### the render leg — `measure:render:*`

`e2e/measure/render-mobile.ts` and `e2e/measure/render-web.ts` measure what
the links list costs the JS thread to **draw**, not to load: a fast scroll down
it and back, and the docked rail put away and brought back, in each link
layout. They are what to re-run when a link item, the list, or anything per-row
(a hook, a live read, a menu) changes. A scroll that shows blank space, or a
rail toggle that hangs, is the symptom they turn into a number — through dropped
frames and stalls, its cause. Blank space itself is not read (⚠ under **the
anchor sampler**, below), and a row that jumps is read on web only (`anchor`). Two **tree
legs** do the same for the surfaces that mount a row per list and per tag
([client-queries.md](./client-queries.md), _the tree surfaces mount every
row_): the links sidebar and the Settings → Lists and Tags tables.

```sh
npm run dev                                          # api + web, as for the data leg
npm run measure:render:ios                           # the one booted simulator
npm run measure:render:ios -- --device <udid>        # an iPad, for the rail leg too
npm run measure:render:android -- --layouts list --repeat 5
npm run measure:render:web                           # 1,000 links, CPU 4x slower
npm run measure:render:web -- --trace                # + a DevTools trace per run
npm run measure:render:android -- --legs first-session,scroll --layouts list  # cold vs warm
npm run measure:render:ios -- --legs late-previews --layouts list              # previews pulled mid-scroll
npm run measure:render:ios -- --library worst --legs sidebar,settings
npm run measure:render:web -- --library worst --legs sidebar,settings
npm run measure:render:android -- --library worst --legs settings --repeat 1 --profile
npm run measure:render:ios -- --device <udid> --legs scroll --release  # an installed Release build
npm run measure:render:web -- --options max            # the heaviest display options
npm run measure:render:ios -- --options min --layouts card
npm run measure:render:web -- --data seed --options default  # the library every reading before 2026-12-06 used
```

Each run restores one fresh Plus account from a `plus-full`-shaped backup of
`--links` links (1,000 by default) **with** its preview images — the **varied**
library unless `--data seed` says otherwise, under the `--options` preset (both
below) — waits for the sync to settle, then for each layout runs the legs below. The native runner
restores the library **on web** and signs the device in to pull it. That is not
the data leg's on-device picker import: an iPad's Files picker is a remote view
that exposes nothing to XCUITest, neither its sidebar nor its tiles, and the
rail leg needs a wide window. A pull is also how a second device gets a library
anyway. The data leg refuses an iPad up front for the same reason.
`flows/import.yaml` does take the docked-settings route, so an Android tablet
runs it.

- **first-session**: the scroll below, from a **first sign-in**, per run. Native
  signs the device in from a wiped state (`flows/sign-in-settle.yaml` clears the
  app's data), web opens a new browser profile, so no preview image the window's
  rows show has been fetched there before. Each run is its own sign-in, so each
  is cold. It runs before the other legs, which then sign in afresh (⚠ below).
- **late-previews** (opt-in): previews pulled while the list moves. Per run, a
  fresh account is restored on web with its links only, and the device (or a
  new web profile) signs in and pulls bare rows. Then web restores the previews:
  every extraction and preview image (`measure/library.ts`,
  `writeSplitBackups`). The window presses the ⋯ menu's Sync, which is
  `syncNow`, so no grace window promotes for it. Native then flings down three
  times `--flings` (`flows/render-late-down.yaml`), rests 20 s away from the top
  while the pull's tail lands, and flings back up (`flows/render-late-up.yaml`).
  Web wheels down at 200 ms a notch, waits until its IndexedDB holds every
  extraction, rests 2 s, and wheels back up. Each run restores an account of its
  own, which is why the leg is not in the default set.
- **scroll**: native flings the list down `--flings` times and back up as many
  (`flows/render-scroll.yaml`). Web sends a fast wheel scroll over the list's
  own scroller.
- **rail**: `--toggles` hide/show pairs of the docked links rail. Wide windows
  only, so on native it needs a tablet simulator or the `bracemark-tablet` AVD.
  On a phone the rail is a drawer and the leg is skipped.
- **idle** (native only): the probe's window held open 20 s on the links screen
  at rest, with no gesture and no driver attached (`flows/probe-begin.yaml`, the
  runner's own wait, `flows/probe-end.yaml`). It runs before the warm legs and is
  what they are read against: whatever it reads is the instrument, not the app
  (**the idle window**, below).

⚠ **Both run on Show All, not on the view the app opens on.** The links screen
opens on My List, and a 1,000-link `plus-full` library spreads its links over 24
lists: My List holds 31. The legs ran there until 2026-11-01, which meant 31 rows
in a run that said 1,000. The wheel took 2,329 of the 12,000 px asked for, the
flings hit the end and bounced, nothing paged, and the list never outran the
render, which is the case the leg exists for. A short list reads as a fast one and
no check said otherwise.

- **Each scroll run reaches Show All through another view.** The change is the
  reset: both apps put the list at the top and back to its first page when the
  view changes, so three runs are one run. Without it, runs 2 and 3 would start
  wherever the flings stopped, with every page already loaded.
- **`flows/render-show-all.yaml` collapses sections rather than scrolling to the
  row.** Show All sits below the rail's fold at this size, and on a wide window
  `scrollUntilVisible` swipes down the screen's middle, which is the list. It
  opens both sections again, because the sidebar leg needs them open and the rail
  at its top.
- **Both legs now have a positive control.** Web requires half the wheel's distance
  to land. Native requires the row that was at the top to be gone at the turn: an
  assert between the two directions, on the row's whole label up to its relative
  time, because a title repeats every 24 links and the time can tick over. The
  same pattern is asserted visible before the window opens, since a pattern that
  matched nothing would call any list gone.

Then, once and in whatever layout was picked last, the tree legs:

- **sidebar**: `--toggles` collapse/expand pairs of the links sidebar's Lists
  and Tags sections (`flows/render-sidebar.yaml`). Lists collapses first and
  expands last, because a big open tree pushes the Tags header out of reach.
- **settings**: from Settings → Misc, a switch to About, to Lists and to Tags,
  each window closed once the section's rows are in
  (`flows/render-settings.yaml`). The report has one row per section.
- **dialogs** (native only): from the bulk bar with every link selected
  (`flows/bulk-enter.yaml`), TOGGLES open/close pairs of the Move to dialog
  (`dialogs-move`, ListCommand's tree) and of the Edit tags dialog
  (`dialogs-tags`, TagsCommand's rows) — the pickers a link is filed with
  (`flows/render-dialogs.yaml`). From the bulk bar and not a row's menu because
  the row menu's Edit tags pushes the editor screen, which covers the probe's
  controls. Web's pickers are cmdk lists, and a web run skips the leg. ⚠ The
  probe's controls sit at `bottom-36` for this leg: flush with the bottom they
  lay over the bulk bar's buttons, the flow's tap on Move to landed on a probe
  control, and the dialog never opened.

Last, the **search** leg: per query, a committed text search, timed to its
answer (**readings — search**, below). The queries are `render-web.ts`'s `SEARCH_QUERIES`:
`example`, which every seeded url holds, so the first page fills from the first
rows walked; `postgres`, one link in 24; and a word no link holds, which walks
the whole library before it can say so. Web times Enter to the answer on screen,
off the DOM; native times the links screen's view change to that view's rows,
in the app (`answerMs`, `lib/stall-probe.ts`), and the window counts stalls from
that change, not from the typing before it (`flows/render-search.yaml`).

`--legs` picks any of
`idle,first-session,late-previews,scroll,rail,browse,anchor,sidebar,settings,dialogs,search,views`
(all but `late-previews` by default; `idle` and `dialogs` are native-only, and a
web run skips them). `browse`, `anchor` and `views` run on both, by different
instruments (below).

**The quick pass** is the user's first hour with a big library, one run each,
about 10 minutes a platform, and the place to start before a full run:

```sh
npm run measure:render:web -- --layouts list --repeat 1 --legs first-session,scroll,anchor,search,views
npm run measure:render:ios -- --layouts list --repeat 1 --legs first-session,scroll,search,anchor,late-previews --record
npm run measure:render:web -- --data live --legs browse --skip-build     # previews extracted while reading
npm run measure:render:ios -- --data live --layouts list --repeat 1 --legs browse --record
```

- **views** (both): a list, then a tag, picked in the sidebar (`VIEW_TARGETS`). Web
  starts from an empty search and times the click to the first row (`answerMs`).
  Native starts from Show All and times the view change to that view's rows, in the
  app, as the search leg does (`views-list`/`views-tag` windows,
  `flows/render-views.yaml`), so opening the drawer is not in the reading. The tag is
  picked with Lists collapsed, as `render-show-all.yaml` picks its tag, and Lists
  is opened again after the window. The targets are `plus-full`'s, so a native run
  under another `--library` skips the leg.
- **browse** (both): reading down the list rather than flinging it — ten short
  scrolls on web, eight short drags on native, each followed by a pause long enough
  to settle on. ⚠ **The previews drain takes only rows the user SETTLES on** (the
  displayed-rows report waits 300 ms of stillness), so a fling extracts nothing:
  the first `--data live` scroll windows read 0 previews extracted, by design, not
  failure. On web the anchor is tracked over each pause; on native the row at the top
  is read off the view hierarchy before and after each pause.
- **anchor**, on native: per View options control (`NATIVE_OPTION_STEPS`, default
  preset only), from Show All flung to its middle, the first whole row read off the
  hierarchy, the change made through the real sheet
  (`flows/render-view-option.yaml`) and the row read again. Net only: a jump the list
  corrects while the sheet still covers it is not seen. A row label leads with the
  missing-image letter (`L, lab.example.dev/…`), which comes and goes with the image
  option, so it is stripped from the key; kept, the image step read a row as lost
  that had not moved.

**Live extraction (`--data live`).** Every link points at a page of the production
marketing site's docs and blog, read from `bracemark.com/sitemap.xml` at run time
(41 pages on 2026-12-06), each with a unique `?e2e=m<i>` query the site ignores. No
link has an extraction, and the account allows both paths: `serverExtraction` (web's
drain, worked by the local extractor) and `deviceExtractionMode: 'all'` (expo's). The
runners also check both through the real controls before measuring
(`ensureServerExtraction`, `flows/render-extraction-all.yaml`), and web counts the
previews each window extracted as its positive control. Why this origin:
**an origin we own** is what the read-mode cases already use, and an extractor's
SSRF guard refuses a local page. The drains take displayed rows only, so a run
fetches what its windows show, a few hundred pages from our own CDN. ⚠ **The local
extractor has to accept the export's origin**: its `development` `CORS_ORIGINS`
listed only `:3000`, so the render leg's export on `:3001` had every extraction
refused at the preflight and read 0 with no error anywhere. It lists both now, like
the api's. What this does not measure: the page fetch and parse cost on a phone's
JS thread at real network latency, which only a device run carries.

**Many hosts (`--data hosts`).** The varied library with its links spread over
about 330 hosts for 1,000 links (`measure/library.ts`, `spreadHost`): four in ten
on a few popular hosts, the rest on a tail of hosts holding up to three links saved
around the same time. The seed's 18 hosts are a handful of favicon fetches a
session. A real library's tail puts a new host on most rows, and favicons never
sync ([link-extraction-favicons.md](./link-extraction-favicons.md)), so a first
sign-in fetches one per host it shows, each ending in a `favicons` write that
re-runs the reads of the rows showing that host. Previews and extractions are kept,
so favicons are the only thing left to fetch, apart from the seed's few failed
extractions retrying. The account allows both clients' favicon paths, and the
runners check each through the real control, as under `live`: `serverExtraction`
(web's guess goes through the extractor's proxy) and `deviceExtractionMode: 'all'`
(expo's un-gestured guess). Run it on `first-session` and `browse`: those are the
windows that meet hosts the device has not asked about. Later windows find the
cache warm.

```sh
npm run measure:render:web -- --data hosts --layouts list --repeat 1 --legs first-session,browse
npm run measure:render:ios -- --data hosts --layouts list --repeat 1 --legs first-session,browse
```

- **Two kinds of host, because no run may reach a site we do not own** and the
  extractor's SSRF guard refuses a local one. The popular hosts are four origins of
  ours that serve a real `/favicon.ico` (`OWNED_HOSTS`: bracemark.com,
  app.bracemark.com, status.bracemark.com, stxapps.com; multi-size ICO, 11–32 KB, up
  to about a second each). Their icons are fetched, sniffed, stored `ok`, and swapped
  in for the monogram on about a third of the rows, which is the decode and the image
  mount. The tail is `.invalid`: every fetch fails fast and records `none`, and it is
  what makes the queue long (four in flight). Not the `www.` hosts, which redirect,
  since following a redirect is each fetcher's own call. Not brace.to or
  justnote.cc, which are being retired. What it still leaves out: a site that hangs
  until the timeout, an oversized icon, an HTML page served as one (the last two are
  unit-tested, `extract/favicon.ts`). Every url keeps `example` (in the tail's host,
  in an owned link's path), so the search leg's `every` query still matches every one.
- **⚠ An owned host is kept off every row a device shows before the window opens**:
  the newest 80 links (`FIRST_SCREENS`, the first screens of Show All at any width),
  the pinned block above them, My List, where the app lands, and `seed-tag-00`, the
  view native passes through on its way to Show All (it held 16 owned links, and an
  iPhone run fetched all three icons there before its window opened). Otherwise those
  icons are cached during the sign-in and the layout pick, and the window never sees
  one land. They are also kept off a link whose extraction failed: the `all` drain
  retries it, and a page of ours would answer.
- **Each first-session window counts its favicon rows** before, after, and after
  8 s at rest: web from its Dexie `favicons` table, native from the app's sqlite,
  read from outside the app (`countAppRows`, `runner/device-files.ts`). That is the
  positive control. A cold window that wrote none throws, because then the guess
  never ran (server previews off, no extractor, or the device mode below `all`),
  and the window measured a list with nothing landing on it. So does one that stored
  no real icon (`ok`) in the window or the rest after it: only the tail answered,
  so the window held no decode and no swap. That means bracemark.com was
  unreachable from the extractor or the device. The native count needs a simulator
  or a debuggable Android build, which `run-as` can read.

`--library worst` restores the `plus-worst` library (109 lists down a 100-deep
chain, 100 tags, names at their bounds) instead of the `plus-full` shape, and
`--library large` the `plus-large` one (300 lists, 300 tags; `seed/large.ts`)
— shape and count, the two ways a tree gets big. Both refuse a `--links`
beside them: their size is fixed. The tree legs are what they are for.
`plus-full`'s 24 lists and 40 tags are not where anyone feels the tree surfaces
— which is also why a change to them is read on `plus-full` too: it is where a
virtualizer's own overhead would show, with nothing to virtualize.

⚠ **The varied library (`--data`, default `varied`).** `plus-full` as the seed
builds it under-reads every way a link item can vary, and nothing said so: its
eight title templates run 25–50 characters, so at list width and in a medium card
nearly every title is one line and title lines 1, 2 and 3 drew the same rows; its
links carry zero to three tags, so tag lines 2 and 3 were almost never reached; and
its preview is a 64×64 PNG on one link in three, where a real one is up to 1024 px
(`PREVIEW_MAX_DIMENSION`). An app holds a decoded image as pixels, about 16 KB
against 2.2 MB, so the memory readings below say nothing about a phone's limit.
`varied` (`measure/library.ts`, `varyLibrary`) keeps every id, url, list, pin, date
and count, and so the search leg's arithmetic (`postgres` is still 42 links of
1,000), and changes three things: titles to a spread of lengths (median 74
characters, 90th percentile 188, a tenth CJK / Hangul / Arabic with emoji), one link
in seven to five to eight tags, and every link whose extraction is done (869 of
1,000) to a preview of 1024×536, 1024×1024 or 600×315. The images are flat PNGs from
the seed's encoder: 7.2 MB over the sync and full-size once decoded. So the memory is
real, and the decode CPU is not a photo's. `--data seed` restores the old library, the
only way to compare with a reading from before 2026-12-06. Both refuse
`--library worst|large`, which are fixed.

**The options presets (`--options`, default `default`).** Every reading before
2026-12-06 was taken at the default display options, one point in the space
[link-layouts.md](./link-layouts.md) opens. `measure/layout-presets.ts` holds three:
`default` (no `layout.enc`), `max` (title and tag lines 3, the list name on, small
cards, the tall banner, the card's info line with a date: the most height and the most
cells a commit can hold) and `min` (one line each, no preview image, large cards).
The preset rides in the restored backup as `settings/layout.enc`, so a device gets it
with the library's pull and no runner drives the options UI. The layout pick
afterwards writes `linksLayout` alone and merges the rest. Web checks it took:
`pickLayout` reads `Max title lines` back off Settings → Appearance and fails the run
on a mismatch. ⚠ Native has no such check yet. A device that read the defaults would
be reported as the preset.

**The anchor sampler (web).** Dropped frames are the cost. Whether the list holds
its place is measured by `VIEW_SCRIPT` in `render-web.ts`, a second
`requestAnimationFrame` loop over the scroller (marked `data-measure-scroller`):

- **anchor**: the first row link whose top is inside the viewport, tracked by its
  address and found again every frame (a row can remount). Reports its largest and
  final move on screen, the frames it moved over a pixel, and the frames it was
  unmounted. It runs only while nothing scrolls, so any move is a jump: during
  `late-previews` from the turn to the end of the rest, as previews land on a still
  list, and in the **anchor** leg.
- **The anchor leg**: per layout and run, Show All wheeled 5,000 px down and left
  to rest, then two windows. **anchor rail**: the rail hidden and shown. A width
  change re-measures the mounted rows and leaves the unmounted ones at their old
  heights, and in the card layout it can change the column count, which recomposes
  every row. **anchor title-lines**: the cap moved as far as it goes (1 ↔ 3) in View
  options, the non-modal popover opened and closed outside the window. That runs
  `remeasureAll` ([client-queries.md](./client-queries.md), _estimated vs. measured
  row heights_), which puts every unmounted row back at its estimate. An anchor
  that holds reads 0 px. A recomposed card grid may move the row by design, so read
  a card reading against the column count.
- The sampler reads layout once a frame, in its own rAF, before the paint that lays
  out anyway. That costs little but not nothing, so windows that don't report it
  don't run it.
- **First reading**, dev server at 1× CPU, 300 varied links, `--options max`,
  2026-12-06, one run each, so a check that the leg works and not a number to
  record: the rail held the list at 0 px. Title lines 3 → 1 moved the list's top row
  140 px in one frame, and the card's 442 px. The card's rail reading, 1,436 px at
  most and 21 px at the end, includes the small cards' column count changing. From
  `--options min`, title lines 1 → 3 moved the list's top row 980 px, also in one
  frame. In both directions the jump is the size of the estimate error above the
  viewport: `remeasureAll` resets the unmounted rows to their estimates and keeps
  `scrollTop`. That was the bug, fixed below.
- **After the fix** (`useRemeasureHoldingAnchor`, client-queries.md, _estimated vs.
  measured row heights_), same setup, two runs each: title lines 3 → 1 read 0 px in
  both layouts. 1 → 3 read 20 px on the list (the row straddling the top edge is the
  one held, and its own growth, one title line, moves the row under it) and 0 px on
  the card. The card's rail read 142–151 px: the column count changed, so most
  cards changed rows and the tracked one cannot stay put.

⚠ **On web, blank space is not measured, and a page script can't measure it.** A sampler
that checked each frame for viewport the rows didn't cover was built beside the
anchor and read 0. On the card layout at 6× CPU on the dev server, a window with
62 s of blocking and 4,357 dropped frames still read 0. It is 0 by construction:
the virtualizer renders the new range synchronously in the scroll handler, which
runs before rAF in the same frame, so every frame a page script samples is already
covered. The blank a person sees comes in the frames Chrome's compositor scrolls on
its own while the main thread is busy, and no page script runs in those. Dropped
frames are the nearest reading. A direct one needs the compositor's own output: a
DevTools trace with screenshots, or a screen recording. That is the same route
native needs, since FlashList 2 dropped its blank-area tracking (`useBenchmark`
reports JS frames only).

**Native blank space: `--record`** (iOS simulator so far). Each scroll, first-session,
late-previews and browse window is screen-recorded (`simctl io recordVideo`) and read
frame by frame (`measure/blank-video.ts`): decoded small and grey, a pixel row in the
list's band counts as empty when it is one flat tone, and a run of empty rows taller
than 15% of the screen is a blank band. Every link row draws a title and a rule, so
painted rows never make one. Two controls, run on real frames: an untouched clip
reads 0 of 91 frames, the same clip with a white band painted across reads 91 of 91.
⚠ **The probe's readout draws over the list** (lower leading corner), and its text
broke every pixel row it crossed, so a blank band behind it could never read as flat:
the first readings were taken with it unmasked. It is masked now, and a band painted
only beside it reads 91 of 91. The encoder shares the Mac's CPU with the simulator,
so a recorded window's dropped frames are not comparable with an unrecorded one's.

- **⚠ The mask is read off the screen, per window** (`screenBand`, `render-mobile.ts`).
  It was fixed at an iPhone 17 Pro's proportions (x to 47%, y 57–82%), but the probe
  sits in points from the bottom (`bottom-36`), so on a shorter screen it sits
  higher, and on a narrow one its controls wrap into more rows. On the iPhone Duo's
  outer screen they covered about y 47–74% (2026-12-18), so the fixed mask left the
  readout's upper rows unmasked: the false-low case above, back again on one device
  and silent. Each window now unions the probe's own boxes from the hierarchy,
  padded upward because the readout grows upward as a reading wraps, and falls back
  to the fixed mask when it finds none.
- **⚠ The iPhone Duo has two screens, and simctl won't pick one.** `simctl io …
screenshot` and `recordVideo` without `--display` fail there with "Cannot choose
  between 2 displays" (Xcode 27.2), and `enumerate` reports both powered whichever
  way the device is folded. `simulatorDisplay` (`blank-video.ts`) screenshots each
  and records the one that is not flat black: display 1 folded (the outer screen),
  3 open (the inner). One-screen simulators are recorded as before.
- **Only the list's columns are judged.** The Duo's outer screen keeps its status
  strip down the trailing edge, beside the list, and its stacked clock and Wi-Fi
  icons would break every pixel row they cross, near the list's top. The band
  ends at the `links-list` box's right edge.

⚠ **Metro's transform cache is keyed on the public env** (`metro.config.js`,
`cacheVersion`). `EXPO_PUBLIC_MEASURE_STALLS` is inlined at transform time and
Expo's cache key never held its value, so a cache warmed by a production Metro
without it served a bundle with no probe. The run's bundle check passed (the
readout's testID is in the code either way), and the first leg failed on a
`measure-begin-*` control that was not on screen. Clearing the cache by hand
(`rm -rf "$TMPDIR/metro-cache"`) was the workaround, and on 2026-12-10 a run
without it hit exactly that. Now each set of `EXPO_PUBLIC_*` values gets a cache
of its own, which also keeps a later production bundle from reusing a
transform with the probe or a local api inlined. The first run after the env
changes pays a cold build, about 18 s on the iPhone simulator's bundle.

Each leg runs `--repeat` times (3 by default) and the report prints every run
and the median. Why it is built the way it is:

- **The headline is dropped frames, not stalls.** Scroll jank is a run of
  blocks each a little over a frame, and none of them reaches the 50 ms that
  counts as a stall or a long task. A row that costs 30 ms to mount, mounted
  every frame, reads as zero stalls while FlashList runs out of rendered rows.
  On native the stall probe counts each late tick's lateness in whole frames
  (`droppedFrames`, `lib/stall-probe.ts`). On web a `requestAnimationFrame`
  loop counts frame gaps over one and a half budgets. That loop is an init
  script string for main-thread.ts's ⚠. Longest task and blocking are still
  reported: a rail toggle is one big commit, and the longest stall is the
  reading there.
- **The native window is opened from the screen.** The data leg's windows are
  opened by the import and export hooks. A scroll has no run to hang one on, so
  a measurement bundle draws small `measure-begin-<label>` / `measure-end`
  controls and the readout in the bottom-leading corner of the links screen
  (`scroll`, `rail`, `sidebar`) and of the settings screen (`settings-about`,
  `settings-lists`, `settings-tags`), from `components/measure-probe.tsx`. On
  the links screen they sit clear of the FAB and of the swipe path. They render
  nothing in any other build. A reading carries its label, and the runner
  refuses one that is not the leg it just ran. That is why each settings switch
  has its own label: the three run back to back, and one shared label would
  accept the previous switch's reading. With Settings up there are two readouts
  in the tree, the covered links screen's and Settings', so `readProbe` takes the
  one with the leg's label.
- **⚠ The floating readout takes no touches.** It wraps as a reading grows, and
  on an iPhone's Export screen it came to cover the submit button's centre, so the
  data leg's tap landed on the text. The flow reported the tap as done and waited
  30 minutes for a share sheet from an export that never started. Anything added
  to `RenderMeasureControls` draws over every Settings view, so it needs the same
  `pointerEvents="none"` unless it is a control.
- **⚠ The controls wrap.** Their row is narrower than its labels on a phone.
  Unwrapped, adding `first-session` pushed `end` off the right edge of a Galaxy
  S23, and every window failed on a control nothing could reach. Simulators and
  the emulator were wide enough to hide it.
- **An expand is the first load, made repeatable.** The links sidebar mounts
  with the links screen, as drawer content always does, and Settings is a modal
  over that screen, so nothing unmounts it within a session. Expanding a section
  mounts every row it holds in one commit, with nothing else in the window.
  That is the same row work the first load pays, beside the list's first paint.
  On a phone the rail is a drawer over the controls, so the window also holds
  the drawer opening and closing. That is the path a person takes there, and it
  makes a narrow sidebar reading incomparable with a wide one.
- **A settings window waits for a row, not the title.** The topbar's
  `settings-title` commits with the switch. The Lists and Tags tables fill one
  commit later, when their live read answers (`useLiveRead` on expo, Dexie's
  `liveQuery` on web). All the rows land in that one commit, so the first row's
  rename field (`List name`, `Tag name`) stands for the whole table. About has
  no table. It is the baseline, so a section's reading less About's is what its
  table costs.
- **⚠ A tree window ends at quiet, not at the tap.** The trees mount a slice a
  frame (`lib/use-progressive-count.ts`), so the first row is on screen while
  the rest are still coming, and a window closed there misses the fill. On the
  tree legs, `measure-end` closes the window once the JS thread has gone 500 ms
  without a stall, capped at 10 s (`endStallWindowWhenQuiet`, `stall-probe.ts`).
  The first readings after slicing landed were taken with the end at the tap.
  They read low, and they were thrown away. `scroll` and `rail` still end at
  the tap, so their recorded readings stay comparable.
- **⚠ The idle window — the probe had a floor on Android, and it was most of
  every Android reading.** Until 2026-12-02 the probe's timer asked for 16 ms.
  React Native fires timers from the display's frame callback, and Android's
  `JavaTimerManager` re-arms a repeating timer at `frameTimeMillis + interval`
  and fires it only when that is _strictly less_ than a later frame's time, in
  whole milliseconds. At 60 Hz the frames truncate 16, 17, 17 ms apart, so a
  16 ms timer skipped every third frame on an idle thread, and each skip read as
  a dropped frame. The Pixel 8 AVD's `idle` window read 555–590 dropped frames,
  0 stalls, over 33 s, every one of them a single-frame gap (the window's gap
  histogram, `lateness`, read `[707, 583, 2, 1]`), against 640–825 for a
  scroll window. So the AVD readings recorded before that date are mostly the
  floor, and "dropped frames follow the window's length" (the 2026-12-01
  readings below) was this, not the UI thread. On Android the timer now asks
  for 10 ms, which is due before every frame at 60 and 90 Hz and every second at
  120, so a tick lands on each frame it can, and a gap is counted as before:
  its lateness past 16 ms in whole frames. iOS keeps the 16 ms timer, so its
  readings are the same instrument as every recorded one. That split is
  measured, not assumed: a 10 ms timer counted by web's rule (over one and a
  half frames, `round(gap / 16.7) − 1`) on the iPhone 17 Pro simulator, same
  session, read warm scrolls of 140 and 144 against 131 and 112 on the old
  probe, and iOS gains nothing by it, its idle window reading 0 either way.
  Read `idle` first in any run: a floor that comes back is in it.
- **⚠ On a phone, the display's refresh rate is a floor too, and a bigger one.**
  The probe's ticks come from the display's frame callback, so a display that
  slows down when nothing moves slows them with it. A Galaxy S23 with Motion
  smoothness on Adaptive sat at 10–30 Hz (SurfaceFlinger's `activeMode` read
  24 Hz mid-run), and its `idle` windows read 1,028–1,065 dropped frames and
  23–25 stalls, one of 2,379 ms: at 30 Hz every tick is a frame late, and at
  10 Hz every tick is a stall. Scroll windows read the same, about 1,000, because
  the display slows between flings. Held at 120 Hz, the same phone's `idle` read
  0 dropped frames and 0 stalls (2026-12-02). So the Android runners now hold the
  display at its highest supported rate for the run (`holdRefreshRate`,
  `measure/native.ts`: AOSP's `min_refresh_rate` and `peak_refresh_rate`, each
  put back as it was when the run ends) and record the rate in `results.json`. A
  run killed before its `finally` leaves them set: `adb shell settings delete
system min_refresh_rate` and the same for `peak_refresh_rate` undo it. The S23
  readings of 2026-12-01 below were taken at the adaptive rate, so their dropped
  frames and stall counts include this floor.
- **⚠ On Android the runners type through adb, not Maestro.** On the S23 with
  Samsung Keyboard, Maestro's `inputText` took about 10 s a character, so a
  16-character username ran into its driver's 120 s deadline after 12 and the
  run died there, every time. `adb shell input text` typed the same 16 in
  0.36 s. So the render leg's sign-in (`signInByAdb`: `flows/sign-in-open.yaml`,
  `sign-in-password.yaml`, `sign-in-submit.yaml`) and its search window
  (`render-search-open.yaml`, `render-search-commit.yaml`) have Maestro open and
  submit the form and adb type between, on every Android device. It types
  `[A-Za-z0-9_-]` only, which every username and generated password here is, and
  refuses anything else rather than mangle it in the device shell. iOS keeps the
  one-flow forms. Taps are slow on that phone too, about 11 s each while Maestro
  waits for the view tree to settle, so a phone run takes several times an AVD's
  (the next bullet has the numbers).
  `requestAnimationFrame` is no alternative, though it reads clean at idle: on
  bridgeless React Native it is `setTimeout(0)` re-armed from JS
  (`TimerManager.cpp`), so it skips a frame whenever JS answers late and read
  nearly twice the timer under a scroll (1,272 against 699).
- **⚠ On a physical Android device, Maestro's waits set a window's length, not
  the flings.** Medians per `tapOn` from Maestro's own logs
  (`~/.maestro/tests/<run>/maestro.log`), 2026-12-06. A tap has three parts:
  finding the element (command start to `Tapping on element`), aiming
  (to `Tap aimed via settled hierarchy`), and waiting after the tap (to
  `Something has changed`).

  | device                                    | taps | find  | aim   | after  |
  | ----------------------------------------- | ---- | ----- | ----- | ------ |
  | iPhone 17 Pro simulator                   | 428  | 0.2 s | 0.2 s | 0.9 s  |
  | Galaxy S23, Android 16                    | 89   | 0.5 s | 1.7 s | 11.2 s |
  | Lenovo Tab M10 Plus (3rd gen), Android 13 | 134  | 3.0 s | 4.2 s | 6.7 s  |

  Finding is one hierarchy dump. On the tablet a dump takes seconds, so every
  part is slow, and a popover that opens at once is followed by about 10 s of
  nothing before the next tap. The S23 dumps fast, but its after-tap wait ran
  about 11 s on the links screen and 6–7 s in Settings, for a reason not yet
  read. Swipes are paced the same way: in a scroll window they started a median
  3.4 s apart on the simulator, 3.8 s on the S23 and 6.2 s on the tablet. So the
  same 16 flings made windows of 56, 71 and 150 s, mostly waiting. Read a device
  window **per fling, never per second**. Don't compare a window made by hand
  (about 1.5 s a fling) with a driven one by rate.

- **On Android the probe also sees the UI thread.** React Native's timers are
  driven from it there, so a tick waits out native view creation as well as
  JS. A Hermes profile of the same window can read less busy time than the
  probe reads blocking, and the difference is the mount on the UI thread. iOS
  readings do not show this.
- **The sidebar flow waits on each library's first row**, `<prefix>-list-00`
  and `<prefix>-tag-00`, not on `my-list`. A seeded library's root lists rank
  ahead of the system three (`seed/library.ts`, `buildLists`), and in
  `plus-worst` that puts My List under the hundred-deep chain, off the screen.
- **Preview images are in, and the sync is at rest.** The image slot is part of
  what a row costs to mount, so the backup carries the images the data leg
  leaves out. A sync still pushing writes `items` rows throughout the window,
  and every live read on screen re-runs on each one. That is a real state, but
  not the one being measured.
- **⚠ So every leg but `first-session` measures a warm library, and the first
  session is where a phone stalled.** A 1,000-link restore takes the bulk hold.
  A small account's pull does not, and neither does a preview image landing,
  which happens once per row a scroll first shows. On a Galaxy S23, straight
  after a first sign-in to a few-link account, each landing re-rendered every
  mounted row, and the flings showed blank space
  ([client-queries.md](./client-queries.md), _the expo port_, **a re-run that
  changed nothing keeps its identity**). In hindsight the iPad Release table
  below shows it: a first list pass of 118 dropped frames against 3 later, put
  down to "first sight". `first-session` is that reading. It waits the pull out
  before its window: a race with the pull reads differently every run, and the
  specimen's stalls went on long after a few-link pull had ended. So what it
  holds is the preview landings, plus a favicon or an extraction where the
  account's on-device mode is `all` (the seed's is the default, `saves`).
  Only the rows My List showed while the pull ran are warm, and on web, where
  sync fetches no image either, none are. Compare it with `scroll` in the same
  run: the gap is what a first sight costs.
- **The fling is a fling.** A 150 ms swipe over 45% of the screen hands the
  list momentum. That is the scroll that outruns the render, not a reading pace.
  ⚠ The flow sends the swipes back to back, but Maestro waits between them
  (3.4 s on the simulator, 6.2 s on a slow tablet: the bullet on Maestro's waits,
  above). So most of a fling's momentum is spent before the next one starts, and
  a swipe rarely catches the list mid-flight. By hand, about 1.5 s apart, it
  does.
- **⚠ The native commit runs on the JS thread, built for debug.** A Hermes
  profile of the list's fling (_finding what owns a native stall_, below)
  showed most of each stall in `[Host Function] completeRoot`. That is Fabric's
  C++ commit (shadow-tree diff and Yoga layout), executed on the thread the
  probe watches, and the development client's debug shell compiles it
  unoptimized. So the render leg reads high against a Release build in a way
  the data leg does not. The specimen that settled where the rest of the cost
  sits, measured on the iPad (A16) simulator, 2026-10-27: after the row fixes in
  [client-queries.md](./client-queries.md), _the expo port_, replacing the whole
  row with a bare `View` + `Text`, or removing the ⋯ menu, paging, MVCP, the
  viewability callback, or setting `drawDistance` 100, each left the scroll at
  160–186 dropped frames. The same swipes over the topbar, where nothing
  scrolls, read 0. So what is left is FlashList's per-scroll commits, not
  anything a row does. Judge a row change by its delta between runs on one
  build, and judge absolute smoothness on a Release build.
- **⚠ `--release` is the reading of absolute smoothness.** It drives the Release
  build already on the device, with no Metro, and refuses `--profile`, because
  that build has no inspector. On its own it expects a build that carries the
  probe and **the local api**, which no runner builds and no receipt checks: build
  it by hand from `apps/bracemark-expo` with `xcodebuild`, as in
  `runner/release-build.ts`, with `NODE_ENV=production`,
  `BRACEMARK_NONPROD_RELEASE=1`, `EXPO_PUBLIC_API_URL=http://localhost:8787`,
  `EXPO_PUBLIC_SITE_URL=http://localhost:3001` and `EXPO_PUBLIC_MEASURE_STALLS=1`
  in its environment. Then `simctl clone` a simulator that is already set up and
  install on the clone. The clone keeps the device's settings, and the original
  keeps its development build. A new simulator fails at sign-in with AutoFill on
  ([app-drivers.md](./app-drivers.md)). That route is iOS only: an Android
  Release build refuses the local stack's cleartext
  ([env-files.md](./env-files.md), _bracemark-expo_).
- **`--staging` is the Release reading on any platform, Android included.** It
  implies `--release` and drives a **staging** Release build that carries the
  probe, built and checked like the suite's staging build:

  ```sh
  npm run e2e:build:android:staging -- --probe   # → .artifacts/releases/staging-probe-android-…/
  adb -s <serial> uninstall com.bracemark.app    # the dev client's signature differs
  adb -s <serial> install <that>/app-release.apk
  npm run measure:render:android -- --device <serial> --staging --legs scroll --layouts list
  ```

  `--probe` sets `EXPO_PUBLIC_MEASURE_STALLS=1` and writes `probe: true` into
  the receipt. ⚠ No bundle check can confirm it: the readout's testID
  `measure-stall-reading` is in every build, with or without the probe (read
  off both APKs, 2026-12-21), and the probe adds only a call. The check is at
  run time: `readProbe` fails a window unless the probe has its calibration. The
  runner hashes the installed app against the newest probe receipt, or against
  `--release-receipt <release.json>`, and refuses any other build. **The suite's
  staging run never picks a probe build by default** (`latestReleaseReceipt`
  keeps the two apart), because the probe draws controls of its own over the
  app. Nothing is restored: the device signs in to the seed account that already
  exists on staging (`plus-full`, or `plus-<library>` for `--library`), with
  `e2e/credentials/accounts.json`'s password. So no library is pushed into the
  deployed tier, and the library, its previews (the seed's 64×64 ones) and its
  display options are whatever that account holds. `--links`, `--data` and
  `--options` are refused, as is `late-previews`, which restores accounts of its
  own. `results.json` says `environment: "staging"` and names the receipt's
  commit. ⚠ Installing it replaces the development client, so reinstall that
  (`npm run expo:android`) before a runner that needs Metro.

- **⚠ A physical iPhone is read by hand.** Nothing here drives one: it would need
  WebDriverAgent signed for the phone ([app-drivers.md](./app-drivers.md)). The
  probe's readout is drawn on the screen and logged nowhere. So on the iPhone 12
  (2026-12-06), a person tapped `measure-begin-<label>`, made the gesture, tapped
  `end` and took a screenshot, then AirDropped it to the Mac to be read. The
  setup, as run:
  - **The local stack** (`npm run dev`). Its Workers bind `0.0.0.0`, so the phone
    reaches them by the Mac's `.local` name ([device-testing.md](./device-testing.md)).
  - **A production Metro carrying the probe, on the `.local` origins.** Run it from
    `apps/bracemark-expo`, after clearing the transform cache (⚠ below):
    `BRACEMARK_NONPROD_RELEASE=1 EXPO_PUBLIC_API_URL=http://$(scutil --get LocalHostName).local:8787 EXPO_PUBLIC_SITE_URL=http://$(scutil --get LocalHostName).local:3001 EXPO_PUBLIC_MEASURE_STALLS=1 npx expo start --no-dev --minify --port 8081 < /dev/null`.
    Check the bundle as `assertMeasurementBundle` does: the live `baseUrl` names
    the `.local` api. Whether the probe is in it no bundle check can tell (the
    readout's testID is in every bundle): the readout drawing a calibration
    on screen is the check. The bundle still
    mentions `api.bracemark.com`, but only in comments and a permission string.
  - **The development build:** `npx expo run:ios --device <hardware UDID>`, which
    builds, installs and leaves the app to that Metro
    ([expo-build.md](./expo-build.md), _`ios:lan`_).
  - **The account.** No runner restores a library and then stops, so a one-off
    script ran `launchApp` → `grantPlusAndLoad` → `restoreLibrary`
    (`render-web.ts`), the path `render-mobile.ts` takes, and printed the
    credentials for the phone.
  - **A hand-made window is not a driven one.** 16 flings by hand took 18–23 s.
    Maestro took 56–150 s for the same 16 (the bullet on Maestro's waits, above).
    Compare by fling and by longest stall, not by rate.
  - **A Release build for the phone** takes the environment in the bullet above,
    but with the `.local` origins in place of `localhost`, since `localhost` on
    the phone is the phone. It needs no Metro. Not yet run.
- **Production bundle, calibrated.** It uses the same `measure/native.ts`
  harness as the data leg: production JS on the development client with the api
  pinned, plus the probe's calibration on every reading. A simulator runs at the
  Mac's speed, so compare runs with runs on one device, and use a physical
  Android phone for phone numbers.
- **Memory.** Every window is followed by a reading of the app's memory
  (`measure/memory.ts`, the data leg's: `dumpsys meminfo` on Android, `footprint`
  on the simulator), and `first-session` and `late-previews` take one just before
  the window too, because theirs fetch and decode a preview per row they show and
  an app killed for its memory shows the probe nothing at all. The read is a
  binder call into the app on Android, so it is taken after the probe's reading,
  never inside a window. The data leg's caveats hold: the debug shell inflates
  the numbers, the simulator reads growth only, and the AVD's swap is zram that
  moves between runs. The first readings, Pixel 8 AVD, 1,000 links, 2026-12-02:
  `first-session` took the native heap from 284 to 281–283 MB and PSS from
  470–476 to 473–492 MB per window; `idle`, `scroll` and `search` sat in the same
  band (269–310 MB heap). A thousand previews leave nothing behind that this sees.
  ⚠ Those were the seed's 64×64 previews on one link in three (**the varied
  library**, above), so they do not speak for real preview sizes. Re-read on
  `--data varied`.

**Readings — expo, 2026-10-27**, measured on **My List, 31 rows** (⚠ above), so
compare them with nothing since. iPad (A16) simulator (iOS 26.5),
production bundle on the debug shell, 1,000 links, 8 flings / 5 toggles,
median of 3. _Before_ is HEAD, _after_ is the three row fixes in
[client-queries.md](./client-queries.md), _the expo port_: rows read through
the shared keyed cache, `readLinks` shares unchanged rows, and the row's
`itemWidth` is bucketed.

| leg         | dropped frames | longest stall | blocking         |
| ----------- | -------------- | ------------- | ---------------- |
| scroll list | 187 → 168      | 689 → 635 ms  | 1,812 → 1,490 ms |
| rail list   | 202 → 166      | 276 → 201 ms  | 2,364 → 1,795 ms |
| scroll card | 244 → 203      | 122 → 132 ms  | 1,446 → 969 ms   |
| rail card   | 197 → 178      | 374 → 355 ms  | 2,464 → 2,138 ms |

What is left is the per-scroll commit described under ⚠ above, not row work.

**Readings — on Show All, 2026-11-01**, the first on the whole library and the
baseline from here on. Production bundle on the debug shell, 1,000 links, 8 flings
/ 5 toggles, median of 3, from `327f944` plus this change. Web is the production
export at 4× CPU on Chrome 156, every run landing all 12,000 px. Each cell is
dropped frames / longest stall / blocking. The rail is wide-only.

| leg         | iPad (A16), iOS 26.5 | Pixel 8 AVD, Android 16 | web              |
| ----------- | -------------------- | ----------------------- | ---------------- |
| scroll list | 390 / 231 / 2,676 ms | 649 / 142 / 92 ms       | 2 / no long task |
| scroll card | 80 / 58 / 20 ms      | 590 / 71 / 21 ms        | 2 / no long task |
| rail list   | 60 / 107 / 233 ms    | —                       | 0 / no long task |
| rail card   | 105 / 186 / 797 ms   | —                       | 0 / no long task |

**The iPad's list layout reads as the outlier above, and that reading is the
debug shell's.** Measured on the same simulator 2026-11-02, from `f2dac08`, in a
Release build. Each cell is dropped frames / longest stall / blocking, and every
run took the same flings as the table above.

| scroll, 1,000 links, Show All | list               | card           |
| ----------------------------- | ------------------ | -------------- |
| first pass, rows never seen   | 118 / 99 / 730 ms  | 15 / none / 0  |
| later passes                  | 3 and 1 / none / 0 | 0–2 / none / 0 |

The first card pass is a run with no list before it, on its own fresh account.
This is still a simulator at the Mac's speed: nothing here measures a physical
iPad.

- **`blocking` overstates the gap.** It counts only what runs past 50 ms, so it
  is not proportional to work. A profile of the debug runs had the list busy for
  10.9–12.3 s and the card for 3.8–3.9 s, three times the work, where blocking
  differs a hundredfold: the card's blocks sit just under the line and the list's
  go over it. The list had 55–56 tasks over 50 ms, longest 298 ms. The card had 13–24,
  longest 87 ms.
- **The cost is cells per commit, not a function.** Those list tasks are the card's
  tasks with more of everything: Fabric's commit, React's walk over the mounted
  cells, and little of it named app code (`LinkRow`'s own render is 71–210 ms of
  the whole window). `propagateParentContextChanges` tops the JS and is not a
  changed context: React runs it on every bailout, walking the ancestors.
- **The date column is not why.** It is the one thing only this layout at this
  width draws (`link-row.tsx`), so it was the first suspect. Its formatting is
  about 1 µs a row on the app's Hermes, and `RelativeTime` does not appear in the
  profile.
- **Paging is not why.** The async read path was 1,526 ms of the long tasks in the
  first list run and 40 ms in the second, on the same flings. What the first pass
  pays is first sight: the preview images' lazy fetch and the first reads of
  tags, lists and pins.
- **⚠ The leg's order hides that.** List runs first, so a card run after it reads
  warm, with the images on disk. Compare layouts' first passes only across
  separate `--layouts` runs.
- **⚠ The debug shell is slow in JS too, not only in the commit.** The probe's
  calibration, the same 15,000,000-iteration loop, takes 776–796 ms there and
  436 ms in Release. A production bundle on the development client is production
  JS on a slower engine.

**Readings — the first session, 2026-12-01**, the first on a physical phone. A
Galaxy S23 (Android 16) on a Release build carrying the probe and the local api,
and web's production export at 4× CPU on Chrome. 1,000 links (`plus-full`
shape), list layout, Show All, 8 flings each way on the phone and 60 wheel
notches each way on web, median of 3, from `f77af4ea` plus the identity fix
([client-queries.md](./client-queries.md), _the expo port_, **a re-run that
changed nothing keeps its identity**). Each cell is dropped frames / longest
stall or long task / blocking. _Before_ and _after_ are the batched flag
writes and the small-entity decode memo described there.

| leg           | S23, before         | S23, after          | web               |
| ------------- | ------------------- | ------------------- | ----------------- |
| first-session | 753 / 78 / 1,126 ms | 734 / 85 / 1,014 ms | 36 / no long task |
| scroll        | 682 / 78 / 832 ms   | 670 / 78 / 909 ms   | 9 / no long task  |

- **Web needs nothing here.** The cold profile reads like the warm one, and
  neither has a long task. Dexie re-runs a live query only for a write in the
  ranges it read, so a preview landing wakes its own image and nothing else.
- **On the phone, the batch and the memo are within the noise.** Cold blocking
  fell about a tenth, and dropped frames moved less than runs differ. Both stay
  in: they cut work that grows with the tree and the fling, and `plus-full`'s 24
  lists and 40 tags are not a big tree. But they are not where the phone's
  scroll goes.
- **Cold costs the phone a tenth more than warm, not a multiple.** What the
  identity fix took away (every row re-rendered per landing) was the multiple;
  the specimen's blank space went with it. What is left, warm or cold, is the
  scroll itself: about 670 dropped frames and 55 stalls just under 80 ms over 16
  flings. That is the per-scroll commit this section's ⚠ already names, and on
  Android the probe also counts the UI thread's native mounting. A `--profile`
  run on a development build is what would split the two. ⚠ These are the 16 ms
  timer's counts (**the idle window**, above), and no idle window was read on
  the phone. Its display runs up to 120 Hz, where a skipped tick comes about
  8 ms late and the old count never saw it, but at 60 Hz it had the AVD's floor.
  Read `idle` on the phone before taking 670 as the scroll's.
- **⚠ The first `scroll` run is a first sight too.** Its sign-in has shown My
  List only, so its Show All images are as cold as `first-session`'s (775 and
  745 dropped frames, against 673/682 and 670/642 for runs 2 and 3). Compare
  `first-session` with runs 2 and 3, or read the median as slightly warm-biased.

**Readings — late previews, 2026-12-01**, the leg's first readings and the
question it was built for. The staged-snapshot fix now promotes a preview while
the list is engaged ([client-queries.md](./client-queries.md), _the staged
snapshot rule_). Does painting it mid-scroll cost anything, and should it wait for
the scroll to rest? Measured on the iPhone 17 Pro simulator (production bundle on
the debug shell) and web's production export at 4× CPU. 1,000 links, list layout,
median of 3. _Held_ is the same tree with the preview promotion switched off,
which is the old behaviour. Each cell is dropped frames / longest stall or long
task / blocking.

|               | promoted mid-scroll  | held                     |
| ------------- | -------------------- | ------------------------ |
| iPhone 17 Pro | 761 / 575 / 4,975 ms | 770 / 558 / 5,115 ms     |
| web, 4× CPU   | 18 / 105 / 55 ms     | 22 / 116 / 66 ms (1 run) |

- **Painting a preview mid-scroll costs nothing measurable**, so it does not wait
  for the scroll to rest. On expo it renders only the rows whose preview moved
  (`viewOf`, memoized items). Web re-renders the mounted rows. Web's rows are
  inline in each layout, not memoized components, and its readings stay clean
  anyway, so memoizing them was not worth the refactor.
- **⚠ The cost is the pull, and it is large.** The same iPhone's warm `scroll`
  reads 75 / 93 ms, and here the longest stall is about 560 ms in either column.
  A profiled run had the JS thread busy 29.7 s over 196 s. 11.6 s of that was
  Fabric's commit, which is the scroll's own and present in every scroll leg.
  About 9 s was the sync engine's async path: its spans, 2.6 s of SQLite
  `transaction`, `runSync` and `getAllSync`. Then 1.7 s of young-gen GC and about
  0.5 s of URL parsing. The pull does its work in long synchronous chunks, and
  that is where a first session's jank goes.
- **Taken apart by task, the chunks were the pull's stores.** Six of the seven
  tasks over 250 ms were `putItemsUnqueued`, the longest 1,315 ms. Each pulled
  record was its own transaction of about eight statements, built by drizzle and
  prepared each time, and at the fan-out's 96 GETs they ran back to back with no
  frame between. The seventh, 566 ms, was `deleteDataFiles` building a `Directory`
  per file. The stores now batch over 50 ms (`createStoreBatch`,
  [local-first-sync.md](./local-first-sync.md), _who enforces ordering_), and
  the directory is resolved once. Same leg, median of 3. _Before_ on the Pixel 8
  is the same tree with the batch capped at one record.

| late-previews, list | before                 | after                  |
| ------------------- | ---------------------- | ---------------------- |
| iPhone 17 Pro       | 761 / 575 / 4,975 ms   | 506 / 165 / 802 ms     |
| Pixel 8 AVD         | 2,931 / 634 / 6,527 ms | 2,556 / 228 / 1,865 ms |

The sign-in pull's wall time didn't move (about 38 s on the iPhone, both
ways). The Pixel 8's dropped frames are its window's length, as below: the
16 ms timer's floor (**the idle window**, above).

- **⚠ The leg cannot read staleness, so it doesn't try.** A count of rows still
  showing a bare url at the turn read 0 in both columns. The flings page the
  list, and a page change promotes whatever was held. Web's pull lands within
  about 2 s anyway. A staleness check that can't fail belongs nowhere, so the
  count was taken out. `SYNC-PREVIEW-ENGAGED-WEB-001` / `-IOS-001` /
  `-ANDROID-001` are the check, and each fails without the fix.
- **The list does not page while the pull runs on web.** A 60-notch fast wheel
  reached 5,203 of 12,000 px, against every px at rest. That is why the leg's web
  wheel is slow and its control asks only that the list left its first screen.

**Readings — the render legs, 2026-12-01**, after the identity fix and the
staged-snapshot fix, on the simulators and AVDs (production bundle on the debug
shell, 1,000 links, median of 3; the tablet AVD, 2). Each cell is dropped frames
/ longest stall.

| leg                | iPhone 17 Pro | iPad (A16)                 | Pixel 8 AVD  | tablet AVD   |
| ------------------ | ------------- | -------------------------- | ------------ | ------------ |
| first-session list | 163 / 111 ms  | 412 / 264 ms               | 700 / 131 ms | 722 / 129 ms |
| scroll list        | 75 / 93 ms    | 330 / 228 ms               | 640 / 76 ms  | 684 / 91 ms  |
| first-session card | 31 / 0        | 76 / 65 ms                 | —            | —            |
| scroll card        | 12 / 0        | 58 / 57 ms                 | —            | —            |
| rail list / card   | —             | 59 / 102 ms · 107 / 164 ms | —            | 729 / 99 ms  |

The tree legs on both simulators read as on 2026-10-28 or lower. **⚠ On the AVDs,
dropped frames follow the window's length, not the work.** Every leg reads about
17 a second, the rail included (729 over 41 s). That was put down to the probe
counting the UI thread; it was the 16 ms timer skipping every third frame
(**the idle window**, above), fixed 2026-12-02. Compare these AVD columns by
longest stall and blocking only. The
Pixel 8's first run calibrated at 2,554 ms against about 800 for the others,
which is the slowed emulator under _a hidden emulator window is a throttled
emulator_ ([app-drivers.md](./app-drivers.md)). Read the calibration before the
reading.

**Readings — the idle window, 2026-12-02**, the Pixel 8 AVD (Android 16),
production bundle on the debug shell, 1,000 links, list layout, 8 flings, each
run listed. _Before_ is the 16 ms timer, _after_ the 10 ms one (**the idle
window**, above). Each cell is dropped frames.

| window                          | before        | after       |
| ------------------------------- | ------------- | ----------- |
| idle, 33 s                      | 590, 589, 585 | 7, 7, 7     |
| scroll (run 1 is a first sight) | 825, 684, 690 | 113, 61, 38 |

So a warm scroll on the AVD drops tens of frames, not about 680: the AVD columns
recorded before this are mostly floor. Longest stall and blocking moved by no
more than runs differ, and the calibration read the same (772–830 ms seen),
which is what says stalls were never affected. A 10 ms timer counted by web's
rule read idle 3, 3, 9 and scrolls 272, 162, 146 in an earlier run: that rule
counts a 26–31 ms gap as a frame, and on Android the JS side of a tick lands
that late often enough to matter.

**Readings — search, 2026-12-02**, the search leg's first. Web is the production
export at 4× CPU on Chrome; native is the Pixel 8 AVD, production bundle on the
debug shell, the 1,000-link row on the 16 ms probe (stalls and answers read the
same on every version of it). `plus-full` shape, median of 3. Each cell is answered in /
longest task or stall.

| query | web, 1,000    | web, 10,000    | AVD, 1,000   | AVD, 10,000      |
| ----- | ------------- | -------------- | ------------ | ---------------- |
| every | 221 ms / none | 1,227 / 267 ms | 267 / 239 ms | 1,961 / 1,932 ms |
| topic | 208 ms / none | 1,125 / 249 ms | 310 / 193 ms | 1,869 / 1,770 ms |
| none  | 269 ms / none | 1,282 / 255 ms | 263 / 198 ms | 1,793 / 1,754 ms |

- **⚠ What a basic search matched didn't change its cost; the library's size
  did.** `example` fills its page from the first rows walked and still cost what
  `none` cost, on both platforms: a `text` or `title` word read every link record
  and bulk-read the extraction of every one that passed before it paged.
- **⚠ On expo it was one block.** At 10,000 links each search was a single stall
  of 1.6–2.3 s on the JS thread: the SQLite walk and the decode ran synchronously,
  with no frame between chunks. The AVD runs at the Mac's speed, so a phone reads
  longer. Web's read was split by IndexedDB's callbacks, and only the decode loop
  showed, as one task of about 250 ms.
- **At 1,000 links neither platform has anything to fix.** Web has no long task.
  The AVD's ~200 ms stall is the view's swap, not the walk: `none`, which walks
  everything, reads no longer than `every`.
- **Memory doesn't move with it.** The 10,000-link device's native heap sat at
  282–302 MB across idle and all nine searches.

**After the chunked walk, 2026-12-02** ([client-queries.md](./client-queries.md),
_IndexedDB indexes do the heavy lifting_): the walk joins a chunk of 200 at a time
and stops at the page, and on expo yields between chunks. 10,000 links, the same
setups, median of 3; each cell is answered in / longest task or stall, with the
table above's reading before the arrow.

| query | web, 10,000                     | AVD, 10,000                        |
| ----- | ------------------------------- | ---------------------------------- |
| every | 1,227 / 267 → **268 / 88 ms**   | 1,961 / 1,932 → **110 / 96 ms**    |
| topic | 1,125 / 249 → **344 / 83 ms**   | 1,869 / 1,770 → **584 / 84 ms**    |
| none  | 1,282 / 255 → 1,189 / **87 ms** | 1,793 / 1,754 → 3,401 / **115 ms** |

- **A word that matches nothing is slower on expo, and no longer a freeze.** It
  still walks all 10,000; the walk is now stalls of about 100 ms with frames
  between them, and it answers about 1.6 s later. A profiled run (`--profile`)
  had the thread busy 2.6 of 3.3 s, about 1 s of it in SQLite's `getAllSync` and
  most of the rest in drizzle mapping full rows; the yields' frame waits were
  about 0.6 s. Where that goes next is in client-queries.md, _measured_.

**Readings — the Galaxy S23, 2026-12-02**, a debug development build (not the
Release build of 2026-12-01) with the production bundle, Android 16, 10,000 links
(`plus-full` shape), list layout, Show All, each run listed. _Adaptive_ is the
phone's own Motion smoothness setting, which let the display fall to 10–30 Hz;
_120 Hz_ is the display held there (**the idle window**, ⚠ the display's refresh
rate, above). Each cell is dropped frames / stalls / longest stall.

| window                          | adaptive                                                        | 120 Hz                                                 |
| ------------------------------- | --------------------------------------------------------------- | ------------------------------------------------------ |
| idle, 33 s                      | 1,028 / 24 / 75 ms · 1,038 / 25 / 93 ms · 1,065 / 23 / 2,379 ms | 0 / 0 / 0 · 0 / 0 / 0 · 0 / 0 / 0                      |
| scroll (run 1 is a first sight) | 1,145 / 93 / 104 ms · 1,019 / 63 / 85 ms · 1,006 / 66 / 169 ms  | 284 / 24 / 153 ms · 173 / 2 / 53 ms · 183 / 2 / 122 ms |

Search on the same phone at 120 Hz. _Old walk_ is the read before the chunked
walk, one run each; _chunked walk_ is the current one (**after the chunked walk**,
above), every run, the last `none` lost to a sidebar assertion on the way to Show
All, not to the app. Each cell is answered in / longest stall.

| query | old walk         | chunked walk                               |
| ----- | ---------------- | ------------------------------------------ |
| every | 2,209 / 2,179 ms | 135 / 103 ms · 135 / 106 ms · 139 / 110 ms |
| topic | 1,972 / 1,868 ms | 733 / 124 ms · 416 / 83 ms · 496 / 102 ms  |
| none  | 2,237 / 2,181 ms | 3,241 / 106 ms · 2,127 / 91 ms             |

- **The phone's floor was the display, all of it.** Held at 120 Hz, `idle` reads
  nothing. Adaptive, it read about 31 dropped frames a second and a stall every
  second and a half, from a JS thread doing nothing.
- **A warm scroll on the phone drops about 180 frames over 16 flings**, on a
  debug build, against about 1,000 with the display free to slow. The
  2026-12-01 Release readings above (670 warm) were taken with the display free,
  so they carry that floor too; a Release run at 120 Hz is what would say what a
  phone in hand drops.
- **The old walk froze the phone for about 2 s on every search**, whatever it
  matched: each was one stall nearly as long as its answer. The chunked walk's
  longest stall in any search window was 124 ms; a word every link holds answers
  in a sixteenth of the time, and a word nothing holds takes about as long as
  before (2.1–3.2 s against 2.2 s) as many short tasks instead of one.

**Readings — five devices on the varied library, 2026-12-06**, the first on
`--data varied` (**the varied library**, above) and the first across real
hardware. Every phone ran a **debug development build** carrying the production
bundle. 1,000 links, default options, list layout, Show All, 8 flings each way,
**one run each**, from `3437a086` with uncommitted changes. The two Android
phones were held at their top refresh rate. The iPhone 12 was read by hand
(**a physical iPhone is read by hand**, above). Each cell is dropped frames /
stalls / longest stall / blocking, then the window's length.
_Calibration_ is the probe's fixed JS loop: lower is a faster engine.

| device                                                 | calibration    | first-session                            | scroll                                  |
| ------------------------------------------------------ | -------------- | ---------------------------------------- | --------------------------------------- |
| iPhone 17 Pro simulator, iOS 26.5                      | 777–829 ms     | 287 / 26 / 239 ms / 819 ms, 56 s         | 271 / 26 / 263 ms / 683 ms, 56 s        |
| iPhone 12, iOS 26.5, by hand                           | 776 ms         | 418 / 28 / **1,202 ms** / 4,559 ms, 23 s | 257 / 26 / 379 ms / 2,197 ms, 18 s      |
| Galaxy S23, Android 16, 120 Hz                         | 847–1,083 ms   | 429 / 33 / 350 ms / 1,582 ms, 61 s       | 453 / 38 / 239 ms / 1,578 ms, 71 s      |
| Lenovo Tab M10 Plus (3rd gen), Android 13, 60 Hz, wide | 2,031–2,070 ms | 1,470 / 120 / 367 ms / 12,773 ms, 108 s  | 1,653 / 131 / 477 ms / 12,735 ms, 150 s |

The idle floor read 0 / 0 on the S23 and 55 dropped frames / 2 stalls / 54 ms
longest over 45 s on the tablet. Neither iOS device was read idle; the
simulator's reads 0 (**the idle window**, above). The Pixel 8 AVD was not run
on the varied library. Its last warm scrolls, on the seed's library (**the idle
window** readings, 2026-12-02), read 38–113 dropped frames and 51–79 ms
longest: the Mac's speed. It is no proxy for a phone.

Search on the same devices. Each cell is answered in / longest stall.

| query            | simulator   | iPhone 12    | S23          | tablet             |
| ---------------- | ----------- | ------------ | ------------ | ------------------ |
| every `example`  | 82 / 71 ms  | 114 / 103 ms | 151 / 123 ms | 392 / 343 ms       |
| topic `postgres` | 323 / 81 ms | 189 / 86 ms  | 514 / 143 ms | **1,477** / 373 ms |
| none `zqxjvk`    | 158 / 51 ms | 147 / 0      | 366 / 127 ms | 968 / 297 ms       |

- **Blocking per fling separates the devices.** Simulator 43–51 ms, S23 99 ms,
  iPhone 12 137 ms warm, tablet about 800 ms. The tablet's engine is about 2.4×
  the S23's, and its blocking is 8×. Blocking counts only the part of a stall
  past 50 ms, so a slower engine pushes stalls that were just under the line
  over it, and the total climbs faster than the engine slows (the iPad's
  _`blocking` overstates the gap_, above, is the same effect). The tablet also
  ran wide, landscape, more rows to a screen. That was not separated out.
- **⚠ Cold reads like warm, so the cost is the scroll's own commit.** First-session
  and scroll are within runs' noise on the simulator, the S23 and the tablet. That
  is the per-scroll commit of **the native commit runs on the JS thread**,
  above, and not the first sight of a preview or the pull. Work on the phones'
  scroll belongs there. The exception is the iPhone 12's first-session: about
  twice its scroll, with a 1,202 ms stall, the longest any device read. One run,
  by hand, so it has to be repeated on a fresh account before it means anything.
- **The search cost is the topic word everywhere.** `postgres` matches 42 links,
  so filling a page walks most of the library. It answered in under 0.6 s on
  every phone but the tablet, where it took 1.5 s.
- **Memory.** No app was killed. The simulator's footprint reached 838 MB after
  `late-previews` (555–616 MB in the other windows). A simulator never kills
  for memory, so the check that matters is the iPhone 12 (4 GB), which stayed
  up through the session; its memory was not read. Tablet PSS 511–573 MB with
  50–71 MB swapped late in the run. S23 PSS 559–603 MB.
- **What these do not say.** Each is one run on a debug build. On the iPad
  simulator a Release build dropped 1–3 frames where the debug build dropped
  390 (_the iPad's list layout_, above). So "rough on the tablet" may not be
  what an installed app does. **A Release build on the tablet is the reading
  that decides whether a budget device needs scroll work.** Blank space was not
  read on any phone. The simulator's recordings read 0 blank frames of 20,666
  across `first-session`, `scroll`, `late-previews` and `browse`.

**Readings — many hosts, 2026-12-10**, the first on `--data hosts` (**many
hosts**, above), list layout, Show All, against `--data varied` the same day.
Web is the production export at 4× CPU; iOS is the iPhone 17 Pro simulator on
the production bundle. Each cell is dropped frames / longest task or stall /
blocking.

| leg                    | web, varied         | web, hosts               | iOS, varied        | iOS, hosts, before                         | iOS, hosts, after                      |
| ---------------------- | ------------------- | ------------------------ | ------------------ | ------------------------------------------ | -------------------------------------- |
| first-session (median) | 38 / none / 0, of 3 | 51 / none / 0, of 3      | 315 / 215 / 889 ms | 417–494 / 243–264 / 1,479–2,565 ms, 2 runs | 335–347 / 172–196 / 789–819 ms, 2 runs |
| browse                 | 15 / none / 0       | 26–31 / none / 0, 2 runs | —                  | 112 / 236 / 351 ms                         | 67 / 100 / 114 ms                      |

_Before_ and _after_ on iOS are the changes listed below. The app's memory
after each window read the same either side of them (276–287 MB malloc,
572–592 MB footprint).

- **The first runs failed their own positive control, both ways round.** Web's
  favicon guess recorded the `image` tier's 429 as `none` for a week
  ([link-extraction-favicons.md](./link-extraction-favicons.md), the ⚠ on 429s),
  so whether an owned host's icon landed depended on whether its request fell in
  a refused burst: about half the runs read 0 icons. iOS warmed every owned icon
  on `seed-tag-00` before its window opened (the ⚠ above). Both are fixed. The
  readings here are from after both.
- **Web: within noise of `varied` now.** Before the 429 fix the hosts window read
  93–123 dropped frames with a 116–119 ms long task. After it, the drain holds
  through the 10 s `Retry-After`, so most of the window's favicon writes land in
  the 8 s rest after it, and single runs range 21–97 on the same code. Read
  web's hosts leg by its median, never one run.
- **iOS: the difference was mostly not favicons, and most of it is gone.** A
  `--profile` window (unminified, ~12 s busy) put the favicon code at about
  400 ms. Three fixes, measured profile against profile:
  - **expo-file-system's `Directory` was rebuilt on every lookup** — once per
    favicon and once per preview image as rows mount — and its constructor joins
    the path through the URL polyfill on the JS thread: 913 ms, down to 208 ms
    with both store directories built once (`file-store.ts`,
    `favicon-store.ts`).
  - **The previews provider committed every viewable-rows report**, about 180
    fibers deep, and re-ran its wake read each time: 278 of 694 commits over
    eight swipes, a dev-build commit hook said. It now commits once the list has
    held still for 250 ms ([link-extraction.md](./link-extraction.md), _expo:fg_);
    the wake read went from 360 ms to 90 ms.
  - The favicon path itself, 352 ms to 87 ms, mostly the directory above.
  - **Then the `File`s and the rows' hosts, cached** (`lib/bounded-cache.ts`:
    capped, least recently used, cleared by the wipes). The keyed live caches
    re-read every watched row's file on each write to its table, so the same
    `File`s were rebuilt over and over, and every row re-parsed its url for its
    host. The URL polyfill went from 714 ms to 128 ms of the window, and busy
    from 11.8 s to 10.5 s.
- **⚠ What is left is the tree's depth, and no provider is changing value.**
  `propagateParentContextChanges` (~1.0 s, unchanged by all of the above) is
  React 19's lazy context propagation: every component that bails out walks its
  `return` chain to the root, stopping only at a fiber that itself bailed in the
  same render (`ReactFabric-prod.js`, the `262144` flag), which no ancestor of
  a re-rendering list ever is. The downward half, which a provider's new value
  would cost, read 34 ms. A `LinkRow` sits 397 fibers deep (131 of them context
  providers), most of them the router's three nested navigators: the root stack,
  `(app)`'s stack and the links drawer. FlashList re-renders its view holders on
  nearly every scroll frame, and each one that bails pays that walk. So the cost
  is renders × visible rows × depth, and of the three only the depth is ours to
  change: flattening the navigators is the lever, and an architecture decision,
  not a fix. A commit hook over the dev build (`__REACT_DEVTOOLS_GLOBAL_HOOK__`,
  counting the components that re-rendered with their props unchanged) is how to
  tell a new self-triggered render apart from FlashList's own.
- **`hosts` and `varied` still differ in two things on iOS:** the many hosts, and
  `deviceExtractionMode: 'all'`, which `hosts` needs to license the favicon guess
  and `varied` leaves off. After the fixes they read alike, so separating them is
  no longer worth a third library.

**Readings — SDK 58, iOS 27 and the iPhone Duo, 2026-12-18**, the first after the
Expo SDK 54 → 58 move (React Native 0.81 → 0.88, React 19.1 → 19.3, FlashList
2.0 → 2.3, expo-sqlite and expo-file-system majors) and the first on iOS 27.
Production bundle on each simulator's SDK 58 debug development build, `--data
varied`, 1,000 links, default options, list layout, Show All, `--record`, **one run
each**, from `772183f3` with this change's runner fixes. The Duo was folded and
upright, on its outer screen (466 × 678 pt, narrow); half open and open are not
drivable (⚠ above). Each cell is dropped frames / longest stall / blocking; search
is answered in / longest stall.

| leg                   | iPhone 17 Pro, iOS 26.5 | iPhone 18 Pro, iOS 27.2 | iPhone Duo, iOS 27.2 | iPhone 17 Pro, SDK 54 (12-06) |
| --------------------- | ----------------------- | ----------------------- | -------------------- | ----------------------------- |
| idle                  | 0 / 0 / 0               | 0 / 0 / 0               | 0 / 0 / 0            | —                             |
| first-session         | 60 / 171 / 189 ms       | 108 / 250 / 287 ms      | 51 / 199 / 337 ms    | 287 / 239 / 819 ms            |
| scroll                | 71 / 139 / 171 ms       | 71 / 226 / 249 ms       | 30 / 146 / 201 ms    | 271 / 263 / 683 ms            |
| late-previews         | 274 / 243 / 979 ms      | 268 / 336 / 814 ms      | 233 / 184 / 712 ms ¹ | —                             |
| search `example`      | 68 / 55 ms              | 79 / 68 ms              | 96 / 83 ms           | 82 / 71 ms                    |
| search `postgres`     | 215 ms / none           | 234 / 56 ms             | 280 / 87 ms          | 323 / 81 ms                   |
| search `zqxjvk`       | 157 ms / none           | 146 ms / none           | 169 / 57 ms          | 158 / 51 ms                   |
| sign-in pulls (three) | 40–42 s                 | 53–67 s                 | 59–93 s              | —                             |
| blank frames          | 0 of 11,713             | 0 of 12,235             | 0 of 14,181          | 0                             |
| malloc after (each)   | 525–554 MB              | 529–570 MB              | 529–563 MB           | 276–287 MB (12-10)            |

The iPhone 18 Pro is a `simctl clone` of the one in [dependency-upgrades.md](./dependency-upgrades.md)
with the Duo's SDK 58 development build installed on it, so the original keeps its
Release build (`--release`, above, for the clone's reasoning).

- **⚠ SDK 58 roughly doubled the development build's malloc on the simulator, on
  both iOS versions, and a Release build barely moved.** 525–563 MB after every
  window against 276–287 MB on SDK 54, and a footprint of 1,056–1,174 MB after
  `late-previews` (838 MB before). It is the SDK, not iOS 27 or the Duo: the iOS
  26.5 phone reads the same. It is flat, not growing: the data leg's sync left it
  where it was (522 → 522 MB). The Release builds answer whether users pay it
  (**the memory leg**, below): SDK 54 against SDK 58, staging Release on the iOS
  27 simulator, the same account and steps.

  | step            | SDK 54 Release (`46fa328e`) | SDK 58 Release (`6611c916`) |
  | --------------- | --------------------------- | --------------------------- |
  | synced          | 72 MB malloc / 157 MB       | 78 / 189 MB                 |
  | links screen    | 64 / 154 MB                 | 78 / 195 MB                 |
  | Show All        | 71 / 171 MB                 | 76 / 200 MB                 |
  | after 16 flings | 68 / 175 MB                 | 87 / 225 MB                 |
  | rested 30 s     | 68 / 174 MB                 | 87 / 224 MB                 |

  So in Release the move costs 30–50 MB of footprint (a fifth to a quarter) and
  6–19 MB of malloc; the doubling is the debug shell's. One run each, in that
  order.

  **Android, the same comparison** on the Pixel 8 AVD (`measure:memory:android`,
  staging APKs of the same two commits): native heap 83–93 MB on SDK 54 and 88–91
  MB on SDK 58, step for step, with less swapped (2–8 MB against 21–45 MB). So on
  Android the move costs nothing a Release build shows; the development build's
  424–505 MB heap is the debug shell's.

  **On the Lenovo tablet** (physical, Android 13), the same two APKs, native heap
  through the five steps, nothing swapped by either:

  | step            | SDK 54 Release (`46fa328e`) | SDK 58 Release (`6611c916`) |
  | --------------- | --------------------------- | --------------------------- |
  | synced          | 70 MB                       | 81 MB                       |
  | links screen    | 71 MB                       | 73 MB                       |
  | Show All        | 71 MB                       | 84 MB                       |
  | after 16 flings | 76 MB                       | 84 MB                       |
  | rested 30 s     | 75 MB                       | 82 MB                       |

  Pulls of 34.5 s and 33.9 s. So the budget tablet pays 2–13 MB of native heap
  for the move, about a tenth, and a PSS of 273–287 MB on SDK 58. SDK 54 was read
  on 2026-12-18 and SDK 58 on 2026-12-21, one run each. ⚠ The SDK 58 reading
  took three tries. The first hung for 15 minutes, with Maestro never reaching
  its driver after the sync. The second sat out its five-minute wait behind
  Google Password Manager's "Save password to Google?" sheet: the tablet has a
  Google account, and the sign-in put away only iOS's sheet. Both sign-ins
  (`memory-sign-in.yaml`, and `sign-in-submit.yaml` for the render leg's
  Android sign-in) now press Back on that sheet for as long as the sign-in
  takes. Back, never a button, because Google's next sheet puts "Never" where
  "Not now" was.

  **On the iPhone 12** (iOS 26.5, 4 GB), the SDK 58 staging Release built for the
  device and driven by hand through the same steps, read by Instruments' Activity
  Monitor every second for 8 minutes: 61 MiB at the sign-in screen, 119 MiB during
  the pull, 132–133 MiB synced, a peak of **153 MiB** over Show All and a minute
  of hard flings, then flat at 150 MiB for five minutes. About a twentieth of the
  phone's memory, and below the simulator's 189–225 MB for the same build. It was
  `seed_plus_full` on staging, whose previews are the seed's 64×64 ones (**the
  varied library**, above), so a library of full-size previews will read higher.

- **The scroll's commit got much cheaper with the move.** Warm scroll and the first
  session read a quarter to a fifth of SDK 54's dropped frames on the same phone,
  at a lower longest stall. That is FlashList 2.3 and React Native 0.88 on the
  per-scroll commit (**the native commit runs on the JS thread**, above); nothing
  in the app's rows changed.
- ¹ **The Duo's first `late-previews` read 740 / 420 / 4,005 ms, and it was noise.**
  The iOS 27 iPhone read the leg like the iOS 26.5 one, and two more runs on the
  Duo read 233 / 184 / 712 ms and 209 / 202 / 685 ms (the cell is the first). The
  outlier was the first window of a cold session, its Metro bundle freshly built.
  A one-run reading that stands out gets a repeat before it gets a cause.
- **The sign-in pull is slower on iOS 27, and the app only slightly so.** Each
  run signs in three times, and every pull on iOS 27 read 53–93 s against
  40–42 s on iOS 26.5, the same library and bundle. **⚠ That number was mostly
  the instrument.** The sync trace (`EXPO_PUBLIC_SYNC_TRACE=1` in the runner's
  environment, read with `simctl spawn <udid> log stream --predicate 'process ==
"Bracemark" AND eventMessage CONTAINS "sync-trace"'`) split it on 2026-12-21.
  Each simulator ran `measure:render:ios -- --legs first-session --layouts list`,
  three wiped sign-ins to a 1,000-link varied restore (2,073 blobs, 600 KB):

  |                             | iOS 26.5 iPhone 17 Pro | iOS 27.2 Duo         |
  | --------------------------- | ---------------------- | -------------------- |
  | pull, as the runner read it | 33.3 / 33.9 / 35.6 s   | 71.1 / 52.7 / 43.8 s |
  | the `initial` sync cycle    | 10.3 / 9.7 / 10.0 s    | 14.5 / 13.6 / 10.4 s |
  | blob GET p50                | 374–398 ms             | 572 / 496 / 391 ms   |
  | one hierarchy dump          | 8.3–9.4 s (93 KB)      | 11.7–12.4 s (174 KB) |

  The runner's pull was `waitForSync` until its **third** settled poll. Each poll
  is a Maestro hierarchy dump plus 3 s, so on iOS 26.5 the whole reading was
  three polls: 3 × (8.5 + 3) ≈ 34 s, after a sync that had finished before the
  first one. On the Duo three polls are ≈ 45 s, which its third run read. The
  first two needed more, while a slower cycle was still running. What iOS 27
  costs the app is the cycle: up to 4.5 s, all in network waits (blob GETs and
  `files/sign` to the local api about 1.4× slower), level with iOS 26.5 by the
  third run. Nothing on the JS thread moved (`blob.decrypt` 325–410 ms in
  total, `blob.store` p50 36–41 ms), so there is no profile to take. Whether the
  waits are iOS 27's network stack or the simulator settling after its boot is
  not settled: the cycles shrank run by run. The dumps differ partly because
  the trees do: the Duo's outer screen shows more rows. `waitForSync` now returns
  the time to its **first** settled poll (`native.ts`), and the runners print
  that, so a pull now reads one poll late, not three. It isn't comparable with
  any pull reading above this one.

- **Android, the same day**, the AVDs (Android 16) on the SDK 58 development
  build, headless and alone on the Mac, 60 Hz, same library and bundle. Each cell
  is dropped frames / longest stall / blocking; search is answered in.

  | leg                           | Pixel 8 AVD                     | tablet AVD (wide)  |
  | ----------------------------- | ------------------------------- | ------------------ |
  | idle                          | 0 / 0 / 0                       | 0 / 0 / 0          |
  | first-session                 | 99 / 197 / 217 ms               | 40 / 78 / 39 ms    |
  | scroll                        | 22 / 137 / 102 ms (median of 3) | 93 / 167 / 317 ms  |
  | rail                          | —                               | 33 / 84 / 34 ms    |
  | late-previews                 | 570 / 283 / 3,515 ms            | —                  |
  | search (every / topic / none) | 195 / 488 / 404 ms              | 110 / 433 / 347 ms |
  | sign-in pulls                 | 27–28 s                         | 28 s               |

  **The Lenovo Tab M10 Plus (3rd gen)**, Android 13, wide, the SDK 58 development
  build, calibrated at 2,003–2,017 ms as on 2026-12-06 (2,031–2,070 ms), so its
  rows compare with that table's (**Readings — five devices on the varied
  library**, above). Each cell is dropped frames / stalls / longest stall /
  blocking, one run each.

  | leg               | 2026-12-06, SDK 54            | 2026-12-18, SDK 58               |
  | ----------------- | ----------------------------- | -------------------------------- |
  | idle              | 55 / 2 / 54 ms / —            | 40 / 0 / 0 / 0                   |
  | first-session     | 1,470 / 120 / 367 / 12,773 ms | 1,155 / 123 / 249 / **5,142 ms** |
  | scroll            | 1,653 / 131 / 477 / 12,735 ms | 1,056 / 109 / 222 / **4,852 ms** |
  | rail              | —                             | 915 / 75 / 251 / 2,724 ms        |
  | search `postgres` | 1,477 ms answered / 373 ms    | 1,146 ms answered / 295 ms       |

  SDK 58 took about 60% off the budget tablet's blocking and halved its longest
  scroll stall, and it is still the device to beat: about 300 ms of blocking per
  fling, and a topic search over a second, on the development build.

  **Its Release reading, 2026-12-21**, the first `--staging` run
  (`measure:render:android -- --staging --legs scroll --layouts list`). An
  Android Release build refuses the local stack's cleartext
  ([env-files.md](./env-files.md), _bracemark-expo_), so it ran on the SDK 58
  staging Release with the probe, signed in to staging's `plus-full`: the seed
  library with 64×64 previews, not this table's varied one, and the account's own
  display options. Calibration 1,402 ms against the development build's
  2,003–2,017. Scroll, three runs, each cell dropped frames / stalls / longest
  stall / blocking: **816 / 24 / 144 / 1,206 ms, then 541 / 0 / 0 / 0 and
  493 / 0 / 0 / 0**, over windows of 225, 161 and 144 s (the development
  build's one run: 141 s). So in Release the tablet's scroll holds the JS
  thread only on the first pass, when rows mount for the first time, and not
  at all after. The development build's 4,852 ms of blocking was the debug
  shell's unoptimized commit (**the native commit runs on the JS thread**,
  above). The dropped frames halve and don't vanish: in runs 2 and 3 they are
  ticks one to three frames late (342 and 335 one frame late, 98 and 79 two),
  none long enough to count as a stall.

  The other legs, the same day and build
  (`--staging --legs first-session,rail,search --layouts list`), against the
  development build's one run of 2026-12-18 above. Release cells are the median
  of three: dropped frames / stalls / longest stall / blocking, and for search
  the answer time.

  | leg                         | development build, 2026-12-18 | Release, 2026-12-21         |
  | --------------------------- | ----------------------------- | --------------------------- |
  | first-session               | 1,155 / 123 / 249 / 5,142 ms  | 736 / 21 / 163 / 1,458 ms   |
  | scroll (above)              | 1,056 / 109 / 222 / 4,852 ms  | 541 / 0 / 0 / 0             |
  | rail                        | 915 / 75 / 251 / 2,724 ms     | 1,100 / 42 / 137 / 1,094 ms |
  | search every / topic / none | 292 / 1,146 / 740 ms          | 180 / 488 / 397 ms          |

  Release takes the blocking down by 60–100% on every leg, keeps every stall
  under 170 ms, and answers a topic search in under half a second. What a user
  of the budget tablet still feels is the first pass: a first session holds the
  thread for 1.3–1.6 s over its flings, in stalls of up to 165 ms, and a rail
  toggle about 200 ms per hide/show pair. The rail's dropped frames rose because
  its windows were longer (168–224 s against 154 s): per second it is about the
  same, 5.2 against 5.9. The pull settled in 9.0–9.2 s each time (the first
  settled poll, `waitForSync`). ⚠ The library is staging's seed `plus-full`, not
  the varied one the development column read, so search matches differ in
  number, and the search cells compare loosely. Not yet
  read in Release: the card layout, and a varied library, which would need a
  varied account on staging.

  A first scroll run read a 362 ms stall, and three more read 134–147 ms: one run
  is not a reading. ⚠ **A booted simulator slows the AVD.** A first tablet pass
  calibrated at 2,402 ms against 883 ms, with only an idle iOS clone left booted
  beside it; shut every device the leg does not use (app-drivers.md, _boot only
  the device a leg runs on_). Read the calibration before the reading.

- **⚠ Hiding the tags line loses the reading position on every native device.**
  The native **anchor** leg's `tags` step (View options → tags none) moved the top
  row −36 px on the Duo and the iPhone 18 Pro, −181 px on the iPhone 17 Pro, and
  off the screen on the Pixel 8, where title lines, tag lines and the image held
  at 0–20 px. Web holds it at 0, through `useRemeasureHoldingAnchor`
  ([client-queries.md](./client-queries.md), _estimated vs. measured row
  heights_); native has no counterpart and leans on FlashList's own position
  keeping, which did not hold it here. Why is not read yet. **⏸ Deferred,
  2026-12-21 (the owner's call).** No cause read and no fix costed. A fix would
  be a native counterpart of the hold: snapshot the top row's link and offset
  before the re-layout, and scroll back to it after. Before writing one, read
  why FlashList's own position keeping lets go on this change and not on the
  others. Untested on native, and the same exposure: another device's
  `layout.enc` change re-lays the list out mid-read, which web's hook covers
  ([client-queries.md](./client-queries.md), _estimated vs. measured row
  heights_). The anchor leg's `tags` step keeps reading it, so a FlashList
  upgrade that fixes it shows up there.
- **The Android data leg** (1,000 links, two runs): import HTML 183 / 156 ms
  longest, restore 250 / 192 ms, exports HTML 245 / 307, CSV 74 / 73, plain text
  0 / 0, backup **360 / 423 ms** against 156 ms on 2026-10-24
  ([data-lifecycle.md](./data-lifecycle.md), _readings — expo_). The AVD swapped
  224–432 MB through it, against a development build whose native heap grew with
  SDK 58 (424–505 MB), and swap is what slowed the exports before. A Release build
  of SDK 58 holds 88–91 MB and barely swaps (**Android, the same comparison**,
  above), so the backup export's rise looked like the debug shell's.
  **A Release build confirmed it (2026-12-21).** `measure:data:android --
--staging` on the same Pixel 8 AVD, the SDK 58 staging Release with the probe
  (`6611c916`+dirty), signed in to staging's `plus-full`, two runs: the backup
  export held the thread **90 / 90 ms longest, 63 / 58 ms blocking**, and
  HTML, CSV and plain text 0 ms each. The calibration read 614 / 628 ms. That is
  under SDK 54's 156 ms on the development build, with more to write: staging's
  library carries the seed's preview images (2,085 items pulled), and the local
  restore's has none. Its wall time (56 s and 27 s) is the image downloads,
  which leave the JS thread idle. So users don't pay the rise; it lives in the
  development build. Release still swaps on the AVD: 87–99 MB native heap with
  29–56 MB swapped. The pulls took 28.1 s and 27.2 s. Not proven by this: an
  SDK 54 Release reading of the same export, the strict A/B. None was taken, and
  the SDK 54 tree would need its own probe build.
- **Web, the same day** (React 19.1 → 19.3, Next 16.1 → 16.5), the production
  export at 4× CPU on Chrome 159, same library, median of 3: first-session 48
  dropped frames and scroll 7, **no long task in any of the six runs**, as on
  2026-12-10. Anchors held at 0 px in every View options step. Search answered in
  128 / 187 / 254 ms (`example` / `postgres` / `zqxjvk`), the views in 178 ms (a
  list) and 200 ms (a tag). A first one-run pass read a 190 ms long task in
  first-session; that window overlapped two simulators shutting down on the same
  Mac, and the repeat never saw one. Keep the Mac quiet through a web window.
- **The data leg on the Duo** (`measure:data:ios`, 1,000 links): import HTML 154 ms
  longest / 297 ms blocking, restore 83 / 276 ms, the four exports 0–132 ms longest,
  the restore's sync 48.6 s. Every leg is under 200 ms, so iOS 27's picker and
  share sheet cost the data path nothing a reading shows.

**Readings — the tree legs, 2026-10-28**, iOS 26.5 simulators and a Pixel 8
emulator (Android 16), production bundle on the debug shell, `plus-worst` (109
lists down a 100-deep chain, 100 tags), 5 toggle pairs, median of 3. Each cell
is longest stall / blocking. _Before_ is `0d888d3`. _After_ is the slicing, the
memoized rows and the idle-seeded drag style ([client-queries.md](./client-queries.md),
_the tree surfaces mount every row_), read with the quiet end above.

| leg            | iPad (A16)                    | iPhone 17 Pro                 | Pixel 8 emulator                |
| -------------- | ----------------------------- | ----------------------------- | ------------------------------- |
| sidebar        | 452 / 2,609 → **97 / 190**    | 385 / 3,017 → **86 / 203**    | 623 / 5,957 → **132 / 952**     |
| settings about | 238 / 193 → 118 / 68          | 230 / 244 → 115 / 65          | 218 / 281 → 189 / 336           |
| settings lists | 1,162 / 1,127 → **324 / 940** | 1,186 / 1,202 → **277 / 773** | 1,407 / 2,841 → **752 / 3,878** |
| settings tags  | 958 / 928 → **282 / 598**     | 1,025 / 1,065 → **281 / 605** | 1,221 / 1,866 → **555 / 2,727** |

The `bracemark-tablet` AVD (wide, docked rail), same runs: sidebar 779 / 7,033 →
**246 / 1,656**, Lists 1,218 / 2,534 → **746** / 4,187, Tags 1,111 / 2,105 →
**541** / 3,183, About 384 / 461 → 235 / 185. Its before was read on the
change reverted in the working tree, with only the flows' testIDs kept.

On iOS every reading fell. On both Android AVDs the longest stall fell by half
or more, and the tables' total blocking rose by one to one and a half seconds. The probe there also reads the UI
thread (⚠ above), and a Hermes profile of the Lists switch shows the JS side
down from 3.7 s busy to 2.3 s, so the rise is native mounting paid once per
slice. The phone sidebar includes the drawer opening and closing, which no
longer re-renders the rows. `plus-full` (24 lists, 40 tags) before the change,
for scale: the sidebar read 95–163 ms longest on all three, and the tables
300–565 ms. Web, production export at 4× CPU: `plus-worst`'s sidebar reads
60–98 ms longest, its Lists table 91–133 ms and its Tags table 50–57 ms, and
`plus-full` has no long task in any tree leg.

### measuring the password manager

`e2e/measure/password-manager.ts` (`npm run measure:password-manager`) reports
what Chrome's password manager makes of each form that takes the account's
password: which field it reads as the current password, which as the new one,
and whether it offers to save. It also checks that Chrome offers nothing for a
lock password, which is a secret but not this site's login. It reads `chrome://password-manager-internals`,
open in a second tab of the same profile, which logs exactly that while it is
open.

It exists because the save prompt is browser chrome, outside the page and out of
Playwright's reach, and because every way of getting it wrong is **silent**: the
field a manager saves from is invisible or missing, and every flow passes either
way. The specimen is change password's old generated panel, where Chrome offered
to save the **old** password ([password-manager.md](./password-manager.md),
_Chrome_). `WEB-ACCOUNT-006` pins the visible `new-password` field that
replaced it; this is the measurement that shows Chrome actually reads it, and the thing to re-run
when any form that takes a password changes shape. The second specimen runs the
other way. The lock surfaces said `off`, which Chrome ignores on a password
field, so setting a lock or unlocking one made Chrome offer to replace the saved
sign-in password with the lock password. They now say `one-time-code`
([password-manager.md](./password-manager.md), _the lock password is not a login_).
The results of every run, and what each platform does that no script reads, are
kept in [password-manager.md](./password-manager.md); this section is how to run
the scripts.

```sh
npm run dev                                         # the api and the web app
npm run measure:password-manager                    # all twelve flows, about two minutes
npm run measure:password-manager -- --flow change-generated,create-account
npm run measure:password-manager -- --headed
```

Twelve flows, each on a fresh account in a fresh profile — change password
(current password + the generated words kept, current password + a password typed
over them, recovery code + the words kept), Settings → Recovery code, create-account with the generated words and
with a typed password (both one step, the welcome skipped), create-account through
the whole welcome — a recovery code, then a refused and a passed check
(`create-account-welcome`), change password
with a wrong current password before the right one (`change-wrong-current`),
sign-in after a trip through the recovery door and back (`sign-in-switch`), delete
account (`delete-account`), and the two lock flows (`lock-app`: set the app lock, close Settings, unlock;
`lock-list`: lock a list, close Settings, unlock it in place) — each against the
submissions it should produce: the fields, Chrome's decision, and how many. A
lock flow's expected count is **zero**, and so is delete account's: its password
opens nothing once the form goes away. As a `current-password` it logged an `ASK`,
with the hidden username and without it. Under `off` the app-lock flow logged two
`ASK the user` lines, one for the set and one for the unlock, and the list flow
logged one. A field Chrome chose that has no id prints as `#<renderer id>`
rather than `—`, so a lock field is not mistaken for no field. The recovery-code view's
count is **zero** too: its password only proves who you are. It was an `ASK` with the
current password, never the code, while the view carried `HiddenUsername`
([password-manager.md](./password-manager.md), _a password that only proves who you
are_). Create-account's is **one** submission, the create
itself, with `signup-new-password` as the new password: the form is one step, and goes
away only once the account exists (docs/account.md, _creating an account_). The
welcome flow adds a second, its passed check — a login with the same pair, which a
fresh profile that never pressed Save is offered again; the refused check is none,
and the recovery code never appears. The check field is `current-password`, because
the check is a login and not a sign-up: on a `new-password` field there Safari
offered its own password ([password-manager.md](./password-manager.md), _how
Safari tells a login from a sign-up_). Every
change-password flow expects `cp-new-password` as the new password, the generated
words included. It
prints a ✓/✗ line per flow and exits non-zero on a difference, and writes each
flow's raw log to `.artifacts/measure/<run>/`. Last run 2026-11-02 on Chrome
156.0.8078.74, from `11c763e` with this token change in the working tree: all
eight as expected, so the parse the notes above read on Chrome 155 still holds. Re-run 2026-11-03 on Chrome 156.0.8078.80 against a production-mode build
(`nx build -c development`, served with `serve out`), after the reveal stopped
swapping its input for a textarea and change password moved to the visible field:
all eight as expected, every change-password flow taking `cp-new-password` as the new
password. Under `next dev` the same run could not finish: the page reloaded
mid-submit, at create-account and at change password alike. That was put down to
Turbopack compiling the Argon2 worker on first use, and **that was wrong: the cause
was files saved during the run** (_running it_, ⚠ _no saves during a run_).
`WEB-ACCOUNT-006` and `-008` failed the same way at the time, in a dirty checkout,
with `[Fast Refresh] rebuilding` in the traces, retries included. Re-tested later the
same day on a freshly started `next dev`, so the worker had not been compiled yet:
both passed, first try. Then, with a file in the settings page's import graph
rewritten every 3s: both failed, retries included, with the same errors and 30–87
rebuilds per trace. The export has no watcher, which is all its passes showed. Run once more the same day
with the four flows added after it: all twelve as expected; and again after
create-account became one step with the welcome after it, on the eleven flows above:
all eleven as expected. Run 2026-11-04 under `next dev`, with `delete-account` added
and its field marked `one-time-code`: all twelve as expected. ⚠ On the 2026-11-03 run
`nx build @stxapps/bracemark-web -c development` baked **`https://api.bracemark.com`**
into the export (its log said `Environments: .env.production`), so the `envFile` did
not take; exporting `.env.development` into the shell first (`set -a; .
apps/bracemark-web/.env.development; set +a`) gave a local build. Check the bundle
names `localhost:8787` before serving one, as `runner/web-export.ts` does.

**It is not a test, and it is in no suite.** The internals page is a debugging
surface, not a contract, and the system Chrome auto-updates, so a suite gated on
its wording would go red on a Chrome release with nothing wrong in the app. A
log the parser no longer understands prints `?` — read the raw log before
reading anything into it.

Its limits, which it cannot see past:

- **It reads Chrome only.** Safari and iOS AutoFill need the real app. The results
  so far are in [password-manager.md](./password-manager.md), and [app-drivers.md](./app-drivers.md), _driving real Safari on macOS_ and
  _driving Safari in the iOS Simulator_, is how to reach it.
- **The log names fields, never values.** "The prompt carries the new password"
  is inferred from which field Chrome took as the new one.
- **Every profile is fresh, with no saved login**, so Chrome's offer is always
  to _save_. What it does against a login it already holds — update, or nothing
  for an unchanged one — and the prompt it stops opening on its own after being
  dismissed for a site a few times are a real profile's to show. So is the
  _fill_ side of a lock field: with nothing saved there is nothing to suggest,
  so a lock flow shows the save half only.

#### the native leg — `measure:autofill:android`

`e2e/measure/autofill-android.ts` (`npm run measure:autofill:android`) reads what
Android hands the autofill service on bracemark-expo's three Account views that
take the account's password. On change password: whether a field hinted `username`,
holding a value as long as the account's name, comes before the proof field. On
recovery code and delete account: that there is no such field. It signs one fresh
account in three times, opens each view and focuses the proof field
(`measure/flows/account-view-focus.yaml`). That focus is the fill request. Then it
runs `dumpsys autofill`, which writes the request's `AssistStructure` to logcat
while the framework's log level is verbose. The script sets that level and puts it
back afterwards. Nothing is submitted.

The flow signs in on its own rather than through `subflows/sign-in.yaml`. On an
emulator with a Google account signed in, Google Password Manager offers to save
the login in a sheet over the app after every sign-in, and that subflow dismisses
the sheet on iOS only. ⚠ **So does every Android case in the suite**: with a Google
account on the AVD, each one stops at sign-in behind the sheet. The suite's AVDs
have none ([app-drivers.md](./app-drivers.md), _the AVDs_). Take the account off
again after measuring with one.

```sh
npm run dev                         # api + web (the account is made there)
npm run expo:start                  # Metro, from this checkout
npm run measure:autofill:android    # the one attached device; about four minutes
npm run measure:autofill:android -- --device emulator-5556
```

It prints ✓/✗ per view, with each field's label, hints and value length. `missing`
means no username node where one belongs, `after` means one that comes after the
password, and `named` means one on delete account. It exits non-zero on any of them, and writes each view's raw logcat to
`.artifacts/measure/<run>/`. It reads the structure, not a manager's decision, so
it needs no Google account on the AVD. It is not a test, for the same reason as
the Chrome leg: the dump's format is a debugging surface, and a dump it no longer
parses prints `?`. Run 2026-11-04 on the Pixel 8 AVD: all three ✓. With the field
hidden everywhere, the views that should name the account came back `missing`, so
the measure can fail. Re-run 2026-12-18 on the Pixel 8 AVD with the hybrid sign-in proof
(and SDK 58, Maestro 2.14): all three ✓. Recovery code has expected no username since later the same
day. What Google Password Manager decides from these structures was
measured by hand with a Google account signed in
([password-manager.md](./password-manager.md), _the Android app_).

iOS has nothing like it, since an app cannot read what AutoFill was given. The
iOS results were taken by hand on a throwaway simulator, reading the sheet and the
Passwords app through Maestro ([password-manager.md](./password-manager.md), _naming the account on
native_).

### measuring kept copies

`e2e/measure/kept-copies.ts` (`npm run measure:kept-copies`) reports how many
bytes each kind of copy costs the byte quota, taken from real pages: a read-mode
copy, a screenshot, and the preview image every plan stores beside them. It
exists because the pricing page prints Plus's storage ceiling, and a ceiling is
only meaningful next to what fills it. Before it ran, every size in
[link-extraction-keep.md](./link-extraction-keep.md) was an estimate.

It runs **the browser extension's own code** inside each page, bundled with
esbuild the way `tools/scripts/generate-reader-capture.ts` bundles the read-mode
capture: `readerDocFromPage` and `encodeReaderDoc` for read mode, `resizeImage`
with `SCREENSHOT_MAX_DIMENSION` / `SCREENSHOT_JPEG_QUALITY` for the screenshot,
and `selectTitleImage` over the page's meta plus `resizeImage` at its defaults
for the preview. The capture quality is read out of the extension's
`utils/capture.ts` rather than restated. Every figure includes the encryption
frame (`web-crypto` `lib/blob.ts`), so it is what R2 stores and the quota counts.
Two things are not the extension's, and neither moves a figure: the viewport
comes from `page.screenshot` instead of `captureVisibleTab` (both are Chromium's
compositor output, re-encoded the same way), and the page is a fresh profile.
The preview's meta collector is the extension's own as well — web-react's
`collectPageMeta`, which the extension injects as a bundled file.

**The article's images** are measured with the read-mode copy that keeps them
([link-extraction-keep.md](./link-extraction-keep.md), _images in read mode_):
`readerCaptureFromPage` hands back the address of every figure, each is fetched from
the page's own context — which is where an image host that refuses a cross-origin
read shows up, the gap this leg sizes — and `encodeReaderImage` encodes what came
back. Every image is encoded at several settings in one run (`IMAGE_SETTINGS`, the
first being what ships), so the cap and the quality are chosen from one table rather
than from runs against sites that changed in between. The summary reports the
addresses found and kept per copy, why the rest were not kept, one image's stored
size, a pack's, and a link's with images on. A run with images takes about six
minutes.

The pages are `measure/kept-copies-pages.ts`: public articles and pages that
aren't articles, in about the proportion a library saves them, since read mode
is only kept from an article and the screenshot is the copy for everything else.
A page that has moved or refuses a headless browser is reported as failed and
left out. Replace it rather than retrying it.

```sh
npm run measure:kept-copies                                       # 1440×900 at 2x, a laptop
npm run measure:kept-copies -- --dpr 1 --width 1920 --height 1080 # a desktop monitor
npm run measure:kept-copies -- --kind page --limit 10             # ten non-articles
npm run measure:kept-copies -- --settle 5000                      # wait longer after load
```

It needs no dev stack and no account: it loads each page once in a fresh
context of the local Chrome (`E2E_CHROME_PATH`), so a consent banner is in the
screenshot, as it is in a first save. It reaches real sites, so it never runs in
CI. It prints one line per page and a summary (median, p90, max and mean per
facet, and the total for a link that keeps everything), and writes
`results.json` and `summary.txt` to `.artifacts/measure/<run>/`. Its results are
kept in [link-extraction-keep.md](./link-extraction-keep.md), _why these three_.
Re-run it when a capture's cap or quality, the reader format, or the page list
changes.

### measuring server read mode

`e2e/measure/server-read-mode.ts` (`npm run measure:server-read-mode`) runs the
extractor's read-mode guards over the same real pages — the parser pass, the walk
and the meter ([link-extraction-server.md](./link-extraction-server.md), _cost on
the Worker_) — and says whether any of them turns a real page away. The guards were
calibrated on pages on our own disk and on pages built to be slow; this is the run
against the web.

It runs **the extractor's own code**, bundled by path with esbuild as the
kept-copies leg bundles the browser extension's (e2e may import no app): `safeFetch`
with its user agent and redirect walk, `readCappedBytes` at `MAX_HTML_BYTES`, the
robots.txt reader, and `readModeFromHtml`, in a read-mode-only request's order —
robots.txt first, so a page it disallows is never fetched. Beside the verdict it
records each guard on its own (the walk's cost against `MAX_READ_MODE_COST`, the
meter's units against `MAX_READ_MODE_WORK`) and, for a page a guard refused, plain
Readability and the walker with no guard: blocks back means a **false refusal**.

It is Node, not workerd, so the **times** are Node's; the **verdicts** are counted,
not timed, so they are production's. The unguarded run has no bound, which is fine
for this list and is why the leg never points at an arbitrary one. It reaches real
sites, so it never runs in CI; it needs no browser, account or dev stack.

```sh
npm run measure:server-read-mode                   # every page
npm run measure:server-read-mode -- --kind article # articles only
npm run measure:server-read-mode -- --limit 5
```

It prints one line per page and a summary (refusals by guard, false refusals,
headroom against each cap, times) and writes `results.json` and `summary.txt` to
`.artifacts/measure/<run>/`. Its results are kept in
[link-extraction-server.md](./link-extraction-server.md), _cost on the Worker_.
Re-run it when a read-mode cap, weight or guard changes, or the page list does.

### auditing the marketing site

`e2e/measure/site.ts` (`npm run measure:site`) runs **Lighthouse** over the
marketing site (bracemark-site). It covers performance, Core Web Vitals,
accessibility, best practices and SEO, per page, at mobile and desktop. Those
pages are the public front door and are template-driven, so one fix in a shared
layout clears a row for every page. Nothing else here measures them.

```sh
npm run measure:site                          # build the production export, audit it
npm run measure:site -- --all                 # every page in the sitemap
npm run measure:site -- --paths /,/pricing --form mobile
npm run measure:site -- --skip-build          # audit the export already in out/
npm run measure:site -- --origin https://bracemark.com
```

**What it audits.** By default it runs `nx build @stxapps/bracemark-site` (the
production env, so robots.txt allows indexing and the SEO category means
something). It stages the export in the run directory and serves it on :3001
with the PWA target's static origin, so the marketing site's dev server must be
stopped first. The pages come from the export's own `sitemap.xml`, the hand-kept
list that `sitemap.spec.ts` holds complete. One `/docs/*` page and one `/blog/*`
page stand in for each family, since they share a template; `--all` takes every
page.

⚠ **Local is not the CDN.** The static origin sends no security headers, no
compression and no HTTP/2, the same as `nx start` ([hosting.md](./hosting.md),
_previewing a production build locally_). So the transfer-size and header audits
read worse here than on bracemark.com. `--origin` audits a deployed host
instead. Staging's marketing site answers `Disallow: /` on purpose, so its SEO
category always fails "page is blocked from indexing". That is the design, not a
finding.

**Not a test.** It fails nothing on a score. Lab numbers from one laptop run
move by several points from run to run, so a change is argued from the reports,
not a threshold. It exits non-zero only when Lighthouse could not audit a page.
It prints a score table (performance, accessibility, best practices, SEO, LCP,
CLS, TBT) and then the failing audits (score under 90), grouped across pages,
most widespread first. It writes one HTML report per page and form factor, plus
`results.json`, to `.artifacts/measure/<run>/`. Chrome is the system one, on a
fresh chrome-launcher profile, and Lighthouse resets storage before each page.

There is no field data. CrUX publishes an origin only past a traffic threshold,
and bracemark.com is not known to meet it. The lab run is the only reading until
it does.

**What the first run found** (2026-12-09, 15 pages × 2): accessibility and SEO
were 100 everywhere. Best practices lost points on four runs to **React error
#418, a hydration mismatch**. It is intermittent on the `PageShell` pages
(`/support`, `/privacy`, `/terms`, `/about`, `/security`): a plain headless load
of the same export hit it on 0–3 of 4 loads per page, and never on `/`. Those
are also the mobile runs whose LCP read around 8s against about 2s elsewhere,
which fits a root that fell back to client rendering. A bisect on the dev server
(2026-12-09, Next 16.1.7) narrowed it without finding it. It fires on a
**reload**, never on a client-side navigation: 3 to 8 of 12 reloads on
`/support`, 6 of 12 on `/pricing` (no `PageShell`), none on `/`. At that
moment the DOM is already correct (`header, main, footer` inside the layout
div, nothing removed or moved), yet React reports wanting `<main>` while it is
standing on `<article>`, one level too deep. Removing the layout's own
`<head>` block, then `SiteHeader`, did not stop it. So the trigger is not in
the site's markup. Re-measure after a Next upgrade before digging further. Every page run listed
render-blocking CSS (about 0.9s of mobile FCP), 613 KiB of unused JavaScript and
legacy-JavaScript polyfills. Document latency is the local server's missing
compression, not a finding.

**After Next 16.5** (2026-12-18, the same 15 pages × 2, a fresh production build):
best practices read **100 on all 30 runs**, so error #418 did not show. It was
intermittent before (0–3 loads in 4), so one clean run narrows it without closing
it. Accessibility and SEO stayed at 100 everywhere. Mobile performance read 91–98
on every page but two:

- **`/` read 62 once, with 4.2 s of blocking time**, and 95 on both re-runs
  (`--skip-build --paths / --form mobile`). It was the first page of the run;
  re-run an outlier before reading anything into it.
- **`/blog/introducing-bracemark` reads 73–83, with LCP at 4.6–5.7 s, on all three
  runs.** The LCP element is the demo video's poster, `/video/demo.poster.png`,
  a 203 KB PNG that Lighthouse puts at 190 KiB of savings, and nothing marks it
  for early fetch (`lcp-discovery-insight`: no `fetchpriority=high`). This is the
  one finding the run turned up, and it is content, not the template: a compressed
  poster, fetched early, is the fix.

The four audits that fail on every page (render-blocking CSS, unused JavaScript,
legacy JavaScript, network dependency tree) are the ones listed above.

### state today

Web, native, and contract were measured 2026-09-16 from commit
`eb9119b2c393413d15bb85d2bc392c0022de283b` with the Phase 1 harness changes
present in the working tree. Extension was measured the same day from commit
`6a214440e5789e660934809fffcb9d966ae1b9df` with the Phase 2 changes present in
the working tree:

| surface          | measured result                                                                  |
| ---------------- | -------------------------------------------------------------------------------- |
| web              | **6/6 passed** — Playwright 1.62.1, system Chrome 152.0.7977.83                  |
| extension        | **9/9 passed** — Playwright 1.62.1, bundled Chromium 151.0.7922.34               |
| iOS native       | **4/4 passed** — iPhone 17 Pro simulator, iOS 26.5, app 1.0.0 (1), Maestro 2.8.0 |
| Android native   | **4/4 passed** — `sdk_gphone64_arm64`, Android 16, app 0.0.0 (1), Maestro 2.8.0  |
| iOS contract     | **3/3 passed** — frozen vectors, web→mobile, mobile→web                          |
| Android contract | **3/3 passed** — frozen vectors, web→mobile, mobile→web                          |

The iOS native matrix was completed across two invocations. Sign-in passed in
the first; before recovery provisioning, an orphaned same-checkout Next process
owned port 3000 but stopped answering. The runner now checks web responsiveness
as well as port ownership. Recovery, add-link, and delete-all then passed in one
filtered invocation. Android's first preflight also exposed an ADB formatting
assumption (space versus tab between serial and state); the parser is now
whitespace-agnostic, and the complete four-flow rerun passed.

They have now been run, and the earlier note that "their first real run will find
things" turned out to be the accurate part of this doc. It found four, and the
split matters: **three were bugs in the harness, one is in the app.**

The harness three are recorded where they bite — `subflows/sign-in.yaml`
(iOS AutoFill's "Save Password?" sheet, which covers the app in a window the app
does not own), the `.*…*` matchers in the three link flows (Maestro matches text
as a regex against the WHOLE accessible name, and a link row's is a composite),
and `recovery-sign-in.yaml` (`eraseText` deletes backwards from a caret that sits
at index 0 after a rejected submit, so it cleared nothing and the real code was
typed IN FRONT of the wrong one). All three presented as the app being broken,
which is the reason each carries its reasoning inline rather than a fix.

The app one was real and is fixed: **a link saved on the device stayed absent
until the app was relaunched.** The write itself was fine — the duplicate check
saw the link immediately, and a cold start showed it — but `useLiveRead` filtered
expo-sqlite events by `databaseName`. Native reports the attached schema there
(`main`); the database filename is in `databaseFilePath`, so every real insert
event was discarded. The hook now filters the file path instead.

`flows/add-link.yaml` keeps the failure shape intact: it saves one link into an
empty account (mounting FlashList), then saves a second into that already-mounted
list and asserts both without a relaunch or refresh. Persistence alone is not a
pass; the screen where the user saved the link has to update immediately.

The Phase 3 account cases were measured the same day from commit
`9358e0ad994063c38d6a78884aafb559194d2af7` with their changes present in the
working tree, on the same browser, simulator, emulator and Maestro as above:

| surface        | measured result                                                                            |
| -------------- | ------------------------------------------------------------------------------------------ |
| web            | **9/9 passed** — `WEB-ACCOUNT-001`/`002` and `ACCOUNT-DELETE-001`, three repeats, no retry |
| iOS native     | **3/3 passed** — `NATIVE-ACCOUNT-001`/`002` and `ACCOUNT-DELETE-002`                       |
| Android native | **3/3 passed** — the same three flows                                                      |

Both delete-account cases were also run against a client that skipped the
delete-account POST but still ended its local session. Each failed at its
refused-sign-in assertion, which is the half a local sign-out cannot fake.

The Phase 3 link lifecycle and editor cases were measured 2026-09-16 from commit
`ca3c815b96d7d9d2a0d6fbbbcab7a6683b18b76e` with their changes present in the
working tree, on the same browser, simulator, emulator and Maestro as above:

| surface        | measured result                                                                                                             |
| -------------- | --------------------------------------------------------------------------------------------------------------------------- |
| web            | **15/15 passed** — `WEB-LINK-001`/`002`, `LINK-EDITOR-001`, `LINK-CLOSE-001`, `LINK-LIFECYCLE-001`, three repeats, no retry |
| iOS native     | **4/4 passed** — `NATIVE-LINK-001`, `LINK-EDITOR-002`, `LINK-CLOSE-001`, `LINK-LIFECYCLE-002`                               |
| Android native | **4/4 passed** — the same four flows                                                                                        |

The three new web cases were each run against a deliberately broken client and
failed at the step that guards the break: quick-add's dirty guard removed (at the
Escape check), the edit dialog's guard removed (at its Escape check), the edit
dropping the list change (at the moved-list read after reload), Restore sending
the link back to Trash, Pin as a no-op, and the delete confirmation skipping the
delete. The native flows have **not** yet had that check; it is the open half of
their definition of done.

`LINK-MOVE-001` — "Move to" into a list created from the picker — was measured
2026-10-04 from commit `eb04d46` with its changes present in the working tree:
web 3/3 with no retry (the row submenu, the bulk dialog and the narrow sheet in
one case), iOS 1/1 and Android 1/1 (the one dialog, from the row menu and from
the bulk bar). The web case was run against three deliberately broken clients
and failed at the step that guards each: the picker field's ArrowLeft guard
removed (at the caret read, where Radix had closed the submenu instead), and the
create landing without its move in the submenu and in the page-level surface (at
the row that should have left the list). The native flow needed no staged
break. Its first run opened the dialog onto a render error — the create hook
sat inside the dialog's portaled content, above which `SyncProvider` is not
mounted — with every jest spec green ([editors.md](./editors.md), _bulk edit_;
[testing.md](./testing.md), _coverage today_).

Two things about driving it are recorded where they bite. A submenu that opens
to the LEFT closes under a teleported pointer: Radix reads the direction of the
last pointermove inside the parent menu, and Playwright's one-jump `hover()`
starts from an x of 0, so it always reads "right" (`web/link-move.e2e.ts`,
`openMoveToField`). And an `EXPO_PUBLIC_API_URL` override in
`apps/bracemark-expo/.env.local` naming the Mac's `.local` host — the
real-device setup in [device-testing.md](./device-testing.md) — passes on the
iOS simulator and fails every Android emulator flow at sign-in, with nothing
reaching the api: on that network the emulator did not resolve the name, which
is conditional rather than constant (device-testing.md, _one bundle, one set of
origins_). The native preflight now refuses such a bundle and prints the repair
(_driving the native apps_).

The Phase 4 cross-client cases were measured 2026-09-18 from commit
`1ea5a58b130d3d8c85396fb1fd70eea4ce285431` with their changes present in the
working tree — system Chrome 153.0.8010.48, bundled Chromium 151.0.7922.34, the
iPhone 17 Pro simulator on iOS 26.5, `sdk_gphone64_arm64` on Android 16, app
1.0.0 (1), Maestro 2.8.0:

| surface          | measured result                                                                                |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| iOS contract     | **3/3 passed** — frozen vectors, web→mobile, mobile→web                                        |
| Android contract | **3/3 passed** — the same three                                                                |
| extension        | **2/2 passed** — `EXT-SYNC-001`/`002`                                                          |
| web              | **6/6 passed** — `SYNC-REFRESH-PILL-WEB-001`, `SYNC-BLOCKED-001`, three repeats each, no retry |
| iOS native       | **2/2 passed** — `SYNC-REFRESH-PILL-IOS-001`, `SYNC-LOCAL-TOP-001`                             |
| Android native   | **3/3 passed** — `SYNC-REFRESH-PILL-ANDROID-001`, `SYNC-LOCAL-TOP-001`, `SYNC-CONFLICT-001`    |

They found two app bugs, both fixed in the same change, and neither visible to
any unit test (details in [client-queries.md](./client-queries.md), _the staged
snapshot rule_):

- **A user's Sync opened the local-write grace window**, so a pull landed
  straight under a scrolled reader. On web every row moved down by one (80px),
  on native the pill never lit. The menus and Data cards now call `syncNow`.
- **The native pill hid the row it promoted.** Promotion and an animated
  scroll-to-top raced FlashList's content anchor, leaving the new row a row
  above the viewport on iOS — mounted, and "visible" to every selector.

Each new case was also run against the behaviour it guards and failed: the web
refresh-pill case at the anchor row's position with the menu on `requestSync`;
the native one at its held step (Android); local-top without
`autoscrollToTopThreshold` (Android); the capacity case with the engine
rethrowing `quota_exceeded`, at "Sync failed — Retry" in 20s; and the iOS pill at
its bounds check with each of the two earlier `applyAndScrollTop` orders.
`SYNC-CONFLICT-001` has not had that check: breaking local-wins means changing
the reconcile, which its unit specs own.

The Phase 7 extraction cases were measured 2026-09-22 from commit `59a9dad` with
their changes present in the working tree — system Chrome, the iPhone 17 Pro
simulator on iOS 26.5, `bracemark-pixel8` on Android, Maestro 2.8.0, against
live example.com:

| surface        | measured result                                                                                           |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| web            | **9/9 passed** — `EXTRACT-WEB-001`, `EXTRACT-WEB-ALL-001`, `EXTRACT-OFFLINE-001`, three repeats, no retry |
| iOS native     | **2/2 passed** twice — `EXTRACT-NATIVE-001`, `EXTRACT-NATIVE-ALL-001`                                     |
| Android native | **2/2 passed** twice — the same two, with the device's route to the extractor removed                     |

They found one app bug, fixed in the same change: **Expo's Generate all never
finished when eight pending links in a row sat on dead hosts.** A drain step in
which no host answered was read as "the device is offline" and rethrown for a
backoff with the cursor unmoved, so the same step was retried forever — Pause
over "0 of 27", nothing logged, and the auto drain wedged the same way. The step
now asks NetInfo, and records the links as transient failures when the device is
connected ([link-extraction.md](./link-extraction.md), _expo drains in the
foreground_).

Each case was also run against the behaviour it guards and failed: the web
auto drain disabled (`EXTRACT-WEB-001` at the extract request,
`EXTRACT-OFFLINE-001` at the first refused attempt), the generate-all batch
skipped (`EXTRACT-WEB-ALL-001` at the settled progress line), the drain's
transport retry removed (`EXTRACT-OFFLINE-001` at the post-reload retries),
the add panel's `fetchPreviewsNow` removed (`EXTRACT-NATIVE-001` at the title, iOS),
and the dead-host stall above (`EXTRACT-NATIVE-ALL-001`, iOS, before the fix).
iOS cannot remove the extractor from one simulator — it shares this Mac's
loopback — so "without calling the server extractor" is proved on Android only;
expo has no extractor origin configured at all.

The two kept-copy cases on the article fixture were measured 2026-11-20 from
commit `fc6a0860` with their changes in the working tree — system Chrome, the
iPhone 17 Pro simulator on iOS 26.5, `bracemark-pixel8` on Android, against live
bracemark.com: `EXTRACT-READ-MODE-WEB-001` passed alone and beside the other three
web extraction cases (4/4, no retry), and `CAPTURE-NATIVE-001` passed on iOS
(99 s) and Android (91 s). Each failed against the behaviour it guards: the web
case with the image pack never collected (at the figure count) and with the copy
never stored (at the heading); the native case, on iOS, with the capture's images
switched off (at `reader-figure-image`). Neither tells the capture screen's
in-page image encode from its native-fetch fallback — the figure lands either
way — so `createImageBitmap`/`OffscreenCanvas` in the WebView stays an open item
in [link-extraction-keep.md](./link-extraction-keep.md), _images in read mode_.
`EXTRACT-READ-MODE-WEB-001` then passed against staging the same day, on
Workers Free, with its one read at 67 ms of CPU and allowed
([e2e/STAGING.md](../e2e/STAGING.md), _the cases that grant a plan_).

The Phase 8 scale, loading, viewport and offline cases were measured 2026-09-23
from commit `783141b` with their changes present in the working tree — system
Chrome 153.0.8010.53, Playwright 1.62.1, the iPhone 17 Pro simulator on iOS 26.5,
`bracemark-pixel8` (`sdk_gphone64_arm64`, Android 16), app 1.0.0 (1), Maestro
2.8.0:

| surface        | measured result                                                                                                                                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| web            | **33/33 passed** in one invocation — the full suite with `SCALE-WEB-001`, `SKELETON-WEB-001`, `OFFLINE-WEB-001`, no retries, 3.9 min                                                                  |
| pwa            | **2/2 passed** — `PWA-001`, `PWA-002`, against a freshly built and staged production export                                                                                                           |
| iOS native     | **5/5 passed** in one invocation — `SCALE-IOS-001`, `SKELETON-NATIVE-001`, `VIEWPORT-BULK-001`, `VIEWPORT-KEYBOARD-001`, `OFFLINE-IOS-001`; the keyboard case twice more on its final drag            |
| Android native | **4/5** in one invocation — `SCALE-ANDROID-001`, `SKELETON-NATIVE-001`, `VIEWPORT-BULK-001`, `OFFLINE-ANDROID-001`; `VIEWPORT-KEYBOARD-001` **4 of 8 runs**, every red one the open tap-through below |

One app bug, fixed in the same change: **offline, a view change in the open web
app navigated to the browser's error page** (`router.push` → the History API;
_scale, loading and offline_ above, and [search.md](./search.md)). One harness
tripwire, now a preflight: the iOS device's own hardware-keyboard memory
(`HardwareKeyboardLastSeen`) hid the software keyboard with Simulator's setting
correctly off. Three iOS runs were lost to SpringBoard segfaults inside the
simulator (a null dereference in Apple's process, with SafariViewService in the
same second), each sending the app to the Home screen between a flow and the
runner's next hierarchy read. All three followed a `launchctl stop` of
SpringBoard made to clear the keyboard flag; none recurred after a device
reboot, which is now the documented fix.

Each web case was also run against the behaviour it guards and failed:
`SCALE-WEB-001` with `readRest` handed no pinned paths (at the first pin,
counted twice), `SKELETON-WEB-001` with the skeleton rendering nothing (at the
status region), `OFFLINE-WEB-001` against the pre-fix `router.push` (at the
first view change), and `PWA-001` with the worker's precache and runtime caching
both emptied (at the worker assertion). The native cases have **not** had that
check yet — the same open half as the Phase 3 native flows.

The Phase 9 subscription cases were measured 2026-09-23 from commit `ee36b43`
with their changes present in the working tree — system Chrome 153.0.8010.53,
Playwright 1.62.1, bundled Chromium 151.0.7922.34, the iPhone 17 Pro simulator on
iOS 26.5 with its App Store sandbox account signed out, `bracemark-pixel8`
(`sdk_gphone64_arm64`, Android 16, no Google account), app 1.0.0 (1), Maestro
2.8.0, against the Paddle and App Store sandboxes:

| surface        | measured result                                                                                     |
| -------------- | --------------------------------------------------------------------------------------------------- |
| web            | **9/9 passed** — `IAP-WEB-001`, `IAP-ENTITLEMENT-001`, `IAP-DOWNGRADE-001`, three repeats, no retry |
| extension      | **3/3 passed** — `IAP-ENTITLEMENT-001`, three repeats, no retry                                     |
| iOS native     | **2/2 passed** twice — `IAP-NATIVE-001`, `IAP-ENTITLEMENT-001`                                      |
| Android native | **1/1 passed** twice — `IAP-ENTITLEMENT-001`; `IAP-NATIVE-001` is iOS-only (_subscriptions_, above) |

One app bug, fixed in the same change: a backed-out store sheet reported as an
error (_subscriptions_). One harness tripwire, now a gotcha: StoreKit's title
carries a no-break space that no typed selector matches.

Every case was also run against the behaviour it guards and failed: `IAP-WEB-001`
with the overlay's `onClosed` a no-op (at the first return to the card),
`IAP-ENTITLEMENT-001` with the web and the expo Refresh not re-reading (at the
refreshed plan, web and iOS) and with the cap ignoring the plan (the browser
extension, at the wall), `IAP-DOWNGRADE-001` with nesting grandfathered for an
account that already had nested lists (at the nesting paywall — a mutation
`IAP-ENTITLEMENT-001` stays green under), and `IAP-NATIVE-001` against the
pre-fix `openStoreCheckout` (at the error notice, iOS).

The visual checkpoints were measured on the web 2026-09-23 from commit
`055b09f` with their changes present in the working tree — system Chrome
153.0.8010.53, Playwright 1.62.1 — and on the devices 2026-09-24 from commit
`84e16cb` with the two harness fixes below in the working tree — the iPhone 17 Pro
simulator on iOS 26.5, `bracemark-pixel8` (`sdk_gphone64_arm64`, Android 16),
app 1.0.0 (1), Maestro 2.8.0. Every native leg ran alone, not beside the other
platform's:

| surface | measured result                                                                                                              |
| ------- | ---------------------------------------------------------------------------------------------------------------------------- |
| web     | **76 captured and accepted**, then **76/76 same** on the next full run                                                       |
| iOS     | **4/4 cases, 47 captured and accepted** in one invocation (23.7 min), then **47/47 same** on the next (23.8 min)             |
| Android | **4/4 cases, 47 captured and accepted** in one invocation (37.7 min), then **45/47 same** on the next (21.1 min) — see below |

Two harness faults, both caught by a repeat and fixed in the same change. iOS's
"◀ Safari" breadcrumb (_visual checkpoints_, above): the first iOS repeat read
`signed-out` as `changed` at 0.12%. And the Android repeat's two misses were
`app-lock-dialog`, at ~1%: the dialog identical, the Settings page behind its
scrim some 50px higher, because `scrollUntilVisible` stops wherever the swipe's
fling runs out. The flow now scrolls on to the page's end
(`parts/visual-app-lock-dialog.yaml`); with it the lock case read **6/6 same**
twice on Android and once on iOS, against the baselines already accepted. One
iOS lock run before that failed in `visual-list-lock.yaml` with the lock
password never typed ("Please enter a password"): the tap on the auto-focused
field, aimed mid-slide, landed on the dialog's chrome and dropped the keyboard.
It is a gotcha now (_driving the native apps_), fixed in every flow with that
shape. The device
had been booted without Simulator.app open, which the logs show played no part.
The part's two failures on 2026-09-23 were not this: the password went in both
times, and each failed later, on the wrong-row lock of the `rightOf:` gotcha
(same list). One Android run was lost before all this, with the two
device legs started together: its sign-in typed `ee2e_…` for `e2e_…` and the
account refused it. Every leg since has run alone.

The comparison was run against the two things it exists to catch, on the web
lock case, and flagged both: the locked list's one-line description reworded
(its four captures `changed`, at 0.14–0.49% against the 0.05% threshold), and
the appearance flip made a no-op (all six dark captures, luma ratio 1.00, the
run red). No checkpoint is gated, and none has reached the catalog's
`promotionStreak` of five: the longest same-as-baseline streak is three runs.

`SHARE-IOS-003` was measured 2026-10-01 from commit `d38ace8` with its changes
present in the working tree, on the iPhone 17 Pro simulator, iOS 26.5, app 1.0.0
(1), Maestro 2.8.0: **passed**, twice, in about six minutes a run. It was then run
against both things it exists to catch and failed at the step that guards each:
with `holdSwipe` removed from the pickers, at the first held check — the pull
from the list picker's scroller took the sheet away (`share-back` not visible);
and with the guard's cleanup removed, so the hold is never given back, at the
last one, after all four picker flicks had passed — the compose screen could no
longer be swiped away (`share-add` still visible). Its first draft flicked at
100ms and passed the first of those two with no guard at all; that is recorded
with the case (_gestures and waits the runner performs_).

The `SHARE-EXTRACT-*` pair was measured 2026-10-11 from commit `62ea83c` with
its changes present in the working tree — the iPhone 17 Pro simulator on iOS
26.5, `bracemark-pixel8` (`sdk_gphone64_arm64`, Android 16), app 1.0.0 (1),
Maestro 2.8.0, against live example.com: **passed**, twice on each platform, in
about three minutes a run. Each was then run against the behaviour it guards
and failed at the step that guards it:

- `SHARE-EXTRACT-ANDROID-001` with ShareBridge's pass no longer collecting the
  handoff — at the title wait: after 60s the row was still on its
  `EXTRA_SUBJECT`. That is every Android share before the handoff existed, not
  a race.
- `SHARE-EXTRACT-IOS-001` with the drain no longer held for a ready store — at
  the absence check: the prompt's `Dismiss` was up for the link the cold start
  had just drained. Until this run, that a cold start's first pass hands its
  links to a dead `fetchPreviewsNow` was read from source
  ([share-sheet.md](./share-sheet.md), _the main app's half_).

One harness fault, found by the iOS case's first run and fixed in the same
change: Safari's one-time coachmark came up before example.com had painted, and
while it is up the page is not in the tree, so the wait on the page ran out
under it. `subflows/open-system-share.yaml` now waits for the page OR the
coachmark, dismisses the coachmark, and then waits for the page. The other iOS
share cases never met it — the api's health document paints first. The new
order has only run on a simulator whose coachmark was already dismissed, which
is the state the probe that found it left behind.

The cases those changes could reach were re-run the same day, each leg
alone: Android **11/11** (`NATIVE-ACCOUNT-001`,
`SHARE-ANDROID-001`/`002`, `SHARE-BOUNDARY-001`, `SHARE-CREATE-001`,
`SHARE-CROSS-CLIENT-001`, `EXTRACT-NATIVE-001`, `EXTRACT-NATIVE-ALL-001`,
`SKELETON-NATIVE-001`, `SIGN-OUT-RESIDUE-NATIVE-001`,
`SESSION-EXPIRED-NATIVE-001`) and iOS **9/9** (`NATIVE-ACCOUNT-001`,
`SHARE-IOS-001`–`003`, `SHARE-BOUNDARY-001`, `SHARE-CROSS-CLIENT-001`,
`EXTRACT-NATIVE-001`, `SIGN-OUT-RESIDUE-NATIVE-001`,
`SESSION-EXPIRED-NATIVE-001`).

The PWA update and navigation cases were measured 2026-10-05 from commit
`c6e089e` with their changes present in the working tree — system Chrome
154.0.8037.93, Playwright 1.62.1: **13/13 passed** (`PWA-001`–`013`) in one
invocation, 2.0 min, no retries. Each new case was then run against what it
exists to catch and failed:

- `PWA-008` with the changed page keeping its old revision — at the reload with
  the origin gone: the old page came back;
- `PWA-010` with the "uninstallable" build made installable — at the first
  check that build A was still in the precache;
- `PWA-009` with the pill ignoring builds, as it did before — at the no-pill
  assertion on the launch after a deploy;
- `PWA-009` and `PWA-011` with page loads answered from the precache first — both
  at their first assertion: the launch after a deploy was the old page;
- `PWA-012` and `PWA-013` with the navigation listener removed, so Serwist's
  precache strategy answered — `PWA-013` at the status (the 500 came through),
  and `PWA-012` at the launch itself, which had **not opened after its
  five-minute budget**. That is the measurement behind the timeout
  ([offline-mode.md](./offline-mode.md), _what answers a navigation_).

Four things the first drafts or the fixture got wrong are recorded with the
target (_the PWA target_, above): a document read with the origin up says
nothing about the worker, a wait on a worker event can hang, a stopped origin
cannot show a stall, and a registration of the wrong type installs the worker
twice.

### the red full suite, and what it was

The web suite was red for a while with every case passing alone, which is the
signature described under _one IP, one bucket_ above. It is green now. Measured
2026-09-20 from commit `26eae3e` with the fixes below present in the working
tree, system Chrome 153.0.8010.48, the iPhone 17 Pro simulator on iOS 26.5,
`bracemark-pixel8` on Android, app 1.0.0 (1), Maestro 2.8.0:

| surface        | measured result                                                                  |
| -------------- | -------------------------------------------------------------------------------- |
| web            | **25/25 passed** in one invocation — the full suite, no retries, 2.2 min         |
| iOS native     | 15/16 in one leg; `BULK-COPY-001` green on its own after the focus-first fix     |
| Android native | 9 cases in one leg, then `FILTER-001` red; green on its own after the LogBox fix |

**Nothing was wrong with the app.** All four failures were in the harness, which
is now the fourth time that has been the split (see _state today_ above), and
each one presented as a product bug:

- `LOCK-APP-001` and `WEB-DATA-001` were the shared rate-limit bucket — an
  entitlement read stuck on free opening a paywall, and a wipe apparently hung
  behind a `Retry-After: 60` backoff. Raising the case's expect timeout to 60s
  was tried first and could not have worked; the limit was the lever.
- `BULK-COPY-001` was the iOS edit menu never opening on an unfocused field, with
  `simctl pbpaste` proving the app's write had been correct all along.
- `FILTER-001` was the LogBox toast eating the FAB press, because the
  dismissal subflow matched only a numeric badge and a lone log renders `!`.

Neither native leg has a clean single-invocation pass yet: iOS stopped at
`BULK-COPY-001` and Android at `FILTER-001`, and the Android cases after it have
not run since. Both legs need one uninterrupted re-run before this table can
claim a repeat for every native case.

### the cases where two clients are busy at once

`SYNC-CURSOR-001`, `SYNC-LISTING-001`, `SYNC-RETRY-001` and `SYNC-TABS-001`
(_cross-client sync_, above) were measured 2026-10-06 from commit `8227000` with
their changes present in the working tree — Playwright 1.62.1, system Chrome
154.0.8037.98, bundled Chromium for the browser extension, the iPhone 17 Pro
simulator on iOS 26.5, app 1.0.0 (1), Maestro 2.8.0:

| surface      | measured result                                                          |
| ------------ | ------------------------------------------------------------------------ |
| web          | **52/52 passed** in one invocation — the full suite, no retries, 4.6 min |
| extension    | **10/10 passed** in one invocation, 1.4 min                              |
| iOS contract | **3/3 passed** — frozen vectors, web→mobile, mobile→web                  |
| iOS native   | **8/8 passed** — the slice that rides the sync engine, one invocation    |

The native slice is not the native suite. The engine change is client-side on
both platforms and has no native case of its own (expo has one runtime per
store, so there is no second tab to race, and its cursor cases are drift guards
at unit level), so what was run is what would notice the engine being wrong:
`NATIVE-ACCOUNT-001`, `NATIVE-LINK-001`, `DATA-DELETE-ALL-NATIVE-001`,
`SYNC-REFRESH-PILL-IOS-001`, `SYNC-LOCAL-TOP-001`, `EXTRACT-NATIVE-001`,
`EXTRACT-NATIVE-ALL-001` and `OFFLINE-IOS-001`. Android, the PWA target and the
rest of the native suite were not run for this change.

**Each of the four was also run against the engine it guards**, which is the
half a green run cannot show. With the source mutated in the running dev server
and the case run alone, no retry: `SYNC-RETRY-001` without the first sync's
local-only drop left the deleted link on the retried profile (`toHaveCount(0)`,
received 1), and `SYNC-TABS-001` without the cycle lock found no cycle queued
behind the other tab's (`queued`, received false). `SYNC-CURSOR-001` and
`SYNC-LISTING-001` had been run against the engine before the cursor change,
where each failed on the link that never arrived.

Two things about the run itself, both harness:

- **The first attempt at a full run failed three cases, none of them these.**
  It was started on spare ports beside another checkout's stack, and the
  `EXTRACT-*` cases need the extractor, whose development CORS allows the
  default web origin only. On `npm run dev`'s own ports all three pass. Run this
  suite on the default ports, or exclude `internet`.
- **Excluding `internet` did not exclude them**, which is what turned a port
  mix-up into a red run: the selection went to Playwright as `--grep`, and a
  dependency project ignores it (_cases, suites and fixtures_, above). Fixed in
  the same change.

Nothing here runs automatically. There is still no CI ([testing.md](./testing.md)),
and the only git hook guards `internal/`.

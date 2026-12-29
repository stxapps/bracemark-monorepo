## link extraction

How bracemark fills in a saved link's **title, image, read-mode text, screenshot,
and saved page copy** — the metadata a bare URL doesn't carry. (The **favicon**
is deliberately absent from that list — a device-local, per-host cache, never a
facet and never synced; see _favicons_ below.)

This is the hub of four files. It holds what every facet shares: who may fetch,
the capability tiers, the writer-split data model, the extraction entity, the
queue and its drains, imports. Each sibling is one concern on top of it:

- [link-extraction-favicons.md](./link-extraction-favicons.md) — the per-host
  icon cache, and why it is not a facet;
- [link-extraction-server.md](./link-extraction-server.md) — `bracemark-extractor`,
  the opt-in server path;
- [link-extraction-keep.md](./link-extraction-keep.md) — the kept copies: read
  mode, screenshot, page copy — when they're taken, their formats, their gate;
- [reader.md](./reader.md) — reading a kept copy, and the user's highlights and
  notes on it (planned).

See
[local-first-sync.md](./local-first-sync.md) for the encrypted-file data path
this rides on (one entity per `*.enc` blob, file-level LWW), the `pins/`
precedent for the LWW-isolation move repeated here, and the `links/` vs `files/`
split; [architecture.md](./architecture.md) for package layering;
[browser-extension.md](./browser-extension.md) for the bracemark-extension auth flow
the privileged client builds on; and [account.md](./account.md) for the data key
that protects every blob written here.

**Naming — "page copy", never "archive".** The saved-page capture is the
`pageCopy` facet, stored as `extraction.pageCopyId`, metered by
`entitlements.maxPageCopies`, and shown to users as "page copy". The word
**archive is reserved for the ARCHIVE_ID system list** (`sync/system-lists.ts`)
— a link the user filed away, which has nothing to do with capturing page
bytes. The two senses shared the word until they were split (the meter was
`maxArchivedLinks`, which read like a cap on the Archive list and was not).
Keep them apart in code, comments, and UI copy.

**Naming — "extraction" is the mechanism, "preview" is the feature.** _Extraction_
names the machinery this file describes, which serves every facet: the
`extractions/` entity and its `'extraction'` item type, the facets and their
verdicts (`sync/extraction.ts`, `extract/`), the queue reads, the extract client,
the browser extension's `extraction-worker.ts` (which takes all three facets), the dangling-extraction sweep, and the service that
does the server half (the _link-extraction service_ to a user —
[brand-assets.md](./brand-assets.md), _terminology_). Several are **stored or
sent**, and those may never be renamed: `serverExtraction` and
`deviceExtractionMode` in `settings/general.enc`, the `extractions/` path, the
`'extraction'` item and bundle kinds, the extractor's routes, and the `EXTRACT-*`
case ids in `e2e/cases.json`. The expo section's `extraction-*` test ids name that
setting and its counts, and the Maestro flows use them.

_Preview_ — **link preview**, a title and an image — is the FEATURE a user sees,
and everything built only for it is named for it. That includes the **drain**: the
providers fill the `titleImage` facet and nothing else (read mode is never drained —
_when a copy is taken_ in [link-extraction-keep.md](./link-extraction-keep.md) rules
out the rule that would), so they are `LinkPreviewsProvider` / `useLinkPreviews`
(`contexts/link-previews-provider.tsx` in web-react and expo-react), with
`generateAll` / `isGeneratingAll` for the _Generate all_ job and expo's
`fetchPreviewsNow` for a save made on the phone, and `useLinkPreviewCounts`
(`hooks/use-link-preview-counts.ts`) for its numbers. They were
`ExtractionProvider`, `useExtraction`, `extractAll`, `extractNow` and
`useExtractionCounts` until 2026-11-12. So are the per-tier runners the drains call,
which fetch a title and an image and nothing else: web-react's
`lib/server-link-previews.ts` and expo-react's `lib/device-link-previews.ts` (with
`DevicePreviewTier` / `DevicePreviewOptions`), beside `server-read-mode.ts` and
`store-read-mode.ts` for the other facet — named by what they produce, as their
siblings are. They were `server-extraction.ts` and `device-extraction.ts`, a generic
name that read as covering read mode too. Not renamed: `server-extraction-gate.spec.tsx`,
which tests the gate on the `serverExtraction` SETTING and is named for it. On the
surface: Settings → _Link previews_
(`_link-previews/link-previews-section.tsx`, expo's `link-previews-section.tsx`),
the _Server previews_ switch, the links-page previews banner, _Generate all_ and its
handlers (`askGenerateAll` …), and the editors' _Reset to preview_ and
`previewTitle`. No user-facing string says "extract". The settings section was
_Extraction_ until 2026-11-11, when read mode moved out to a section of its own and
what stayed was only previews. If a drain ever takes a second facet, it is
extraction again, and so is its name.

### the shape of the problem

A saved link starts as just a URL. To enrich it you must **fetch the page** (for
title/image/read-mode) or **render it** (for screenshot/page-copy). Two hard
constraints decide where that can happen:

- **CORS.** A `fetch()` to an arbitrary third-party URL from a web app — main
  thread _or_ a Web Worker, same rules — is blocked for almost every site. The
  browser tab in `bracemark-web` simply **cannot** retrieve arbitrary page HTML. A
  Web Worker doesn't change this; it only helps with CPU-bound parsing of HTML
  something else already fetched.
- **Rendering.** Screenshots and full page copies need a real rendering engine
  (headless browser). A tab can't screenshot a remote URL it isn't displaying.

The contexts that escape CORS are the ones that aren't a web-app `fetch`:

- a **browser extension** with host permissions (background fetch — raw HTML —
  or, on the active tab, the live DOM);
- a **native mobile app** (no CORS on native HTTP; a WebView to render);
- a **server** that fetches on the user's behalf.

So extraction is inherently a **multi-client** concern, and the central design
question is _who does the work_ — which is also a **privacy** question, because
whoever fetches the URL learns the URL.

### the stance: privacy-first, off by default, clients do the work

bracemark is a **privacy-focused** bookmark manager: the api never sees your
library in plaintext (see [local-first-sync.md](./local-first-sync.md) — _crypto
boundary & what the server still learns_). Extraction is the one feature that wants to break that,
so the posture is deliberately conservative:

- **Everything un-gestured is OFF by default.** The axis is **gestured vs.
  un-gestured**, not client vs. server. Fetching the page the user _just saved on
  this device, in this gesture_ is covered by the save itself — the same reason
  the extension's active-tab capture has never carried a toggle — so an `expo:fg`
  save-time extraction needs no opt-in. What is off by default is every fetch the
  user did **not** just ask for: back-filling links that arrived by sync from
  another device, draining a bulk import, and the per-host favicon cache that
  rides along. Each of those is a **new** disclosure of this device's IP to a site
  the user never pointed it at, so each waits for expo's `deviceExtractionMode` to
  reach `all` (see _expo drains in the foreground_). Extraction in the **web** app is gated
  regardless of the gesture — not because a newly saved link is un-gestured, but because the
  only way the browser can extract any pending link is through a **server**. The separate,
  stricter `serverExtraction` opt-in covers both a new save once its row is visible and older
  pending links as they come into view (see _the web drains in-page_). So "we leak as little as possible"
  stays the default, and no setting has to be found to get a title for the link
  you just saved on the device in your hand.
- **…but "needs no opt-in" is not "cannot be declined."** The gestured path has
  its own off position — `deviceExtractionMode: 'off'`, the bottom of the ladder
  (_expo drains in the foreground_). It exists because everything else here is
  built for the user who chose an end-to-end-encrypted bookmark app precisely so
  that nobody sees their library, and "this app always fetches the pages you save,
  from your IP, and you can't stop it" would be the one hole in that. It is not
  the default (a fresh install that previewed nothing would look broken, and would
  push people toward the _broader_ setting), and it is not offered by the first-run
  banner — but it is always one tap away in Settings, and every fetching path
  honors it: the page, the preview image, and both favicon paths.
- **The clients do the work, never the sync server.** `bracemark-api` stays a blind
  sync broker — it never fetches a user's URLs, so it never learns them. All
  extraction runs in clients the user already installed and trusts: the
  **browser extension** and the **Expo app** — or `bracemark-web` _orchestrating_
  the opt-in `bracemark-extractor` for the pending links it displays (it holds the
  key and writes the result back; see _who extracts and what wakes it_).
  `bracemark-api` never fetches a URL either way.
- **No third-party extraction service.** A separate blind service can't write
  results back under E2E (it has no key), so it could only offer poll-and-hope;
  and it would leak every URL to a new party. Rejected on both privacy and cost.

The accepted cost of "clients only" is spelled out under _the web-only gap_
below. This supersedes any earlier sketch of a `bracemark-api`-assisted title fetch:
weighed against the privacy stance, having the server fetch URLs — even
transiently, even unstored — is a leak we choose not to take by default.

> **Why not `bracemark-api` even though Workers _could_ do it?** A Worker `fetch` +
> `HTMLRewriter` would extract title/image cheaply (Workers bill CPU-ms, not
> wall-clock, so awaiting a slow remote site is mostly un-billed I/O — cost is a
> non-issue), and "synchronous endpoint" need not block the UI (fire-and-forget
> after the save, patch the title in when it lands). So the blocker is **not**
> latency or cost — it's that the server would see the URL. That's why server
> extraction never lives in `bracemark-api`: it's its own explicit, second opt-in,
> distinct from client extraction, in a **separate app on a separate origin**
> (`bracemark-extractor`) — never a route in the blind sync broker — because its
> privacy profile is strictly worse. See _server extraction_.

### capability tiers — not every client can do every job

Fetching a URL is easy wherever there's no CORS; **screenshots and page copies are
the hard part, and only an _active page context_ does them well.** This
asymmetry drives the whole result/queue design.

| client / mode                          | title + image      | read mode          | screenshot                       | page copy   |
| -------------------------------------- | ------------------ | ------------------ | -------------------------------- | ----------- |
| extension — **icon click, active tab** | ✅ live DOM        | ✅ Readability     | ✅ `captureVisibleTab`, the fold | ▹ not built |
| ~~extension — background, queued URL~~ | —                  | —                  | —                                | —           |
| mobile — **share sheet**               | ⚠️ host-provided   | ▹ Safari, iOS only | ❌                               | ❌          |
| mobile — **foreground**                | ✅                 | ▹ WebView          | ❌ not planned for now           | ▹ not built |
| mobile — **background queue**          | ⚠️ best-effort     | ⚠️                 | ❌                               | ❌          |
| `bracemark-extractor` Worker           | ✅                 | ▹ raw HTML         | ❌                               | ❌          |
| import                                 | ⚠️ export-provided | ❌                 | ❌                               | ❌          |

▹ marks a cell designed but not built; the read-mode, screenshot and page-copy
columns are [link-extraction-keep.md](./link-extraction-keep.md)'s subject, cell by
cell — including why the screenshot stays with the browser extension and page copy is
deferred (_the scope each copy stops at_). The title + image column is this file's.

The struck row is the **decision below**: the extension _could_ bg-fetch queued
URLs with an `<all_urls>` host grant, but we **don't** — that capability moves to
`bracemark-extractor` / mobile background.

The two mobile rows split a real platform seam. The **share sheet** is a
memory-constrained, short-lived share _extension_ — it can't reliably stand up a
WebView to render, fetch, or screenshot — so it captures only **host-provided
metadata** (a title the originating app hands it) as a **provisional
`extraction.title`** and leaves the actual extraction to the queue; it is a save
context, not an extractor (the same provisional-seed pattern a Brace.to import
uses for its extractor's title — see _imported links_ — so it emits **no
`extractedBy` tier of its own**, and the
`extractedBy` enum stays `expo:fg | expo:bg`, no share-sheet value). The
**foreground** (the full app open) is mobile's true active-context tier: native
fetch / a controllable WebView give it title+image, and are what its read mode and
screenshot are designed on — the `expo:fg` active-page tier, peer to the extension's
active tab. (The share sheet's one planned exception is iOS read mode: Safari runs
the extension's preprocessing JS inside the live page, so a Readability pass there
costs the share extension nothing but the string it hands on —
[link-extraction-keep.md](./link-extraction-keep.md), _expo_.)

The **`import`** row is the same shape one step further out: a bulk import does
**no fetch of its own** — it seeds a provisional `extraction.title` from the
export (a title only, never an image, hence `⚠️ export-provided` not
`best-effort`: nothing is _fetched_, so nothing can be "best effort") and hands
every link to a drain, later worked by `bracemark-extractor` or Expo at
`deviceExtractionMode: 'all'` (see _imported links_). The extension has no
background drain and merely opening an already-saved link does not recapture it.
So the share sheet and `import` are both **save contexts that seed a title, never
extractors** — the ✅ rows are the contexts that actually fetch.

Two consequences baked into the design:

- **Background queue processing (where it exists) is metadata only.** A queued
  URL has no open tab, so it can't be screenshotted without opening one (heavy,
  flaky). On mobile, background time is a few unreliable seconds. So:
  **the kept copies are captured from an active context** (icon click, the
  foreground app, a share from Safari); the one exception is a raw-HTML read mode
  on an explicit job, at a tier anything live outranks. Don't fight the platforms
  to background them.
- A link extracted at a **low tier** (background raw-HTML, no screenshot) should
  be **upgradable** when a **higher-tier** client later sees it — which means the
  system must record _who_ produced the current result (`extractedBy`, from which the
  tier is derived). See
  _the extraction entity_.

#### the extension is active-context only (no `<all_urls>`)

The extension deliberately **does not** do background bg-fetch extraction, even
though it technically could. Background fetching of arbitrary saved URLs requires
a broad host grant (`<all_urls>` in `host_permissions`), and that grant is a poor
trade:

- **Install warning.** A required `<all_urls>` grant shows Chrome's scariest
  install warning — _"Read and change all your data on all websites"_ — before the
  user has any context for why a bookmark saver needs it. Worst-case install
  conversion. `optional_host_permissions` only defers the prompt to a contextual
  moment; it doesn't remove it, and still draws review scrutiny.
- **Store review.** A required broad host grant trips heightened review on both
  the Chrome Web Store and Firefox AMO (mandatory source review + a written
  justification). "We background-fetch pages you saved elsewhere" is exactly the
  pattern reviewers read as possible exfiltration/injection.
- **It buys the extension's _weakest_ tier.** `<all_urls>` unlocks only the
  background **bg-fetch** tier (title+image from raw HTML, no screenshot/page-copy).
  The extension's _unique, irreplaceable_ value — active-tab DOM,
  `captureVisibleTab`, page copy — needs only **`activeTab` + `scripting`**, which
  carry **no broad-host warning at all**. So the broad grant costs the biggest
  install-funnel hit to add the lowest-quality capability.
- **That capability has a better home.** The background/bg-fetch residual
  (cross-device pickups, bulk-import draining) is what the
  **`bracemark-extractor`** server path owns anyway — _"interactive saves justify
  avoiding `bracemark-extractor`; imports justify building it"_ (see _imported links_,
  _server extraction_). Paying `<all_urls>` to build a flaky,
  MV3-ephemeral version of that is the wrong split — and dropping it is part of why
  `bracemark-extractor` is now a **necessary** app, not a someday one.

So the extension extracts **only from the focused active tab** (`extractedBy:
'extension:fg'`, active-page tier) and runs **no headless background extraction
sweep** — its background service worker does sync only. The tier/queue machinery
below (`extractedBy`, the facet bookkeeping, the pending-work query) stays
tier-agnostic and shared; it's the _bg-fetch arm in the extension_ that's dropped,
not the model. The accepted cost: a link saved on another device isn't silently
back-filled by a desktop extension in the background, and opening that already-saved
link in the extension does not trigger a recapture. It needs Expo set to `all` or
`bracemark-extractor` (if opted in); otherwise it stays the _web-only gap_.

**Why this _doesn't_ extend to the mobile app (`bracemark-expo`).** The instinct is
that the same logic forbids background extraction on mobile too — it doesn't,
because the reason above is **permission-shaped, and mobile has no equivalent
cost**. A native app has **no CORS and no host-permission model**: it `fetch`es any
URL without declaring per-host access, so there is **no `<all_urls>`-equivalent
install warning** and no broad-host store-review flag (the native-HTTP escape hatch
this doc opens with). The entire load-bearing argument against the extension's
background sweep — the warning + the review — is simply **absent** on mobile, so
reusing the conclusion would be cargo-culting it without its premise. What _does_
limit mobile background is **reliability/battery, not permissions** — iOS
`BGAppRefreshTask`/`BGProcessingTask` windows are opportunistic and unpredictable,
Android has Doze/WorkManager throttling — and that's a reason to cap it at
**best-effort**, not to forbid it. Privacy doesn't argue against it either: a
background mobile fetch is a trusted, key-holding client doing local E2E work, the
same privacy profile as the extension's _foreground_ capture — no new party learns
the URL. So `bracemark-expo` **keeps** background extraction (`expo:bg`, bg-fetch tier),
best-effort: the **foreground** (full app) is its active-context tier — the share
sheet is only a constrained save context that seeds a host-provided provisional
title — an opportunistic background drain handles the residual, and the
bulk-import drain still belongs to
`bracemark-extractor` (don't promise mobile-background throughput). One-line contrast:
**the extension's background is dropped for a permission cost mobile doesn't pay;
mobile's background stays, capped at best-effort for a reliability limit the
extension's design never turned on.** The shape of expo's drain — foreground
first, `expo:bg` after, and why it never calls `bracemark-extractor` at all — is _expo
drains in the foreground_.

### who extracts and what wakes it

Capability tiers say what each client _can_ do; the trigger says which pending
links it actually works. There is deliberately no universal "only at save time"
rule:

| client / context                 | what wakes title+image extraction                                                       | tier        | cost / privacy                                                         |
| -------------------------------- | --------------------------------------------------------------------------------------- | ----------- | ---------------------------------------------------------------------- |
| **browser extension save**       | every successful save kicks a capture from the live active tab                          | active-page | free, private, best                                                    |
| **mobile / foreground save**     | `fetchPreviewsNow` fetches the link just saved; the share sheet hands it off to the app | active-page | free, private                                                          |
| **mobile / foreground browse**   | at mode `all`, pending displayed links are fetched as they come into view               | active-page | free; each site sees the device's request                              |
| **web app / visible links**      | with `serverExtraction` on, pending displayed links wake the in-page drain              | server      | server sees the URL — opt-in, off by default (see _server extraction_) |
| **web or mobile / Generate all** | an explicit full-library pending scan                                                   | server / fg | finite user-driven job                                                 |
| **mobile / Update preview**      | a tap on the capture screen re-reads ONE link from the live page in its WebView         | active-page | Plus (`keptCopies`); written over whatever tier held it                |

The web row corrects two easy misreads of _the stance_. First, "the web app
can't extract" is true only of **fetching** — a `bracemark-web` tab can't `fetch`
an arbitrary URL (CORS). But the web app **holds the data key**, so it can still
_orchestrate_ extraction: `POST` the URL to `bracemark-extractor`, get plaintext
title+image back, encrypt, and write the result into `extractions/`/`files/`
itself. Second, that work is **not attached only to the save call**. The
`LinkPreviewsProvider` observes pending state; once server extraction is enabled it
works the pending rows currently displayed. A new save is covered when its row
appears, and so are older, synced, and imported links as the user browses.
**Generate all** switches the same provider to a finite full-library scan. With
the opt-in off, all of those rows remain in the documented _web-only gap_.

A mobile save reaches the active-page row above only from the **foreground** app.
The mobile **share sheet** is the one save context that **doesn't** extract inline
— it's a constrained share _extension_, so it captures only host-provided metadata
as a provisional `extraction.title`, leaves the `titleImage` facet **pending**, and
lets the foreground/background queue do the real extraction later (the same
provisional-seed pattern as a Brace.to import's extracted title — see _imported
links_, _capability tiers_).

**How a share-sheet save reaches that fetch is per platform**, because the two
shells reach the store differently. The iOS drain returns the links it landed
and `ShareBridge` passes them to `fetchPreviewsNow`. Android's share activity writes
the store itself, so no drain returns its link: it leaves a handoff marker that
the same pass collects ([share-sheet.md](./share-sheet.md), _the Android
handoff_). The marker is not a convenience. Below `all` the un-gestured drain is
off, so `fetchPreviewsNow` is the only thing that fetches for a save — and an Android
share that never reached it stayed pending for good, with a provisional title
and no image.

Note what the mobile/foreground row does **not** carry: an opt-in. The fetch is
local, to a host the user just handed the app, in the gesture that asked for the
link to be saved — so the save _is_ the consent, exactly as it is for the
extension's active-tab capture (the gestured/un-gestured split in _the stance_).
Expo's `deviceExtractionMode` gates the un-gestured residual — links that arrived
by sync or import, and their favicons — at `all`; this row rides the default
`saves`. Only the bottom position, `off`, stops it.

**The save surface determines the immediate path.** Saving through the browser
extension is the most private and highest-quality route: that save always kicks
the active-tab capture. Saving through `bracemark-web` creates a pending link; if
server extraction is on, the visible-row drain sends it to
`bracemark-extractor`. There is no implemented web-to-extension handoff or
presence preference that reroutes a web-app save through the extension. Both
clients still participate in the synced bus: the web app is the primary,
full-sync client, and the extension is a **selective-sync** client (see _what each
client syncs_).

Two consequences:

- **Pending state is the shared handoff.** The extension and Expo save paths kick
  their own capture, while the web and Expo browse drains observe the same
  missing `titleImage` facet. That is what lets one loop cover a new visible save,
  a cross-device pickup, and a **bulk import** without a separate queue (see
  _imported links_).
- **No web→extension _save handoff_.** It's tempting to route a web-app save
  _directly_ to a same-browser extension so the extension extracts it. The
  current product has no such channel: the web app writes the link, its own
  displayed-row drain handles it when enabled, and ordinary sync eventually
  puts the link in the extension's store. The extension is active-context only
  and does not headlessly extract that synced URL. A future content-script
  presence bridge is deferred; it may announce that the extension is installed,
  carry a cheap "sync now" nudge, or return bytes already in the browser's favicon
  cache (see _favicons_), but it must never carry the URL or the save itself.

### the data model: user data in `links/`, everything machine-derived in `extractions/`

The split is **by writer**, and getting the axis right is the whole game:

1. **`links/{id}.enc` — user-authored only.** `url`, `listId`, `tagIds`,
   `customTitle`, `customImageId`, `note`. Every field is written by a user gesture
   (save, edit, tag, move, annotate). Nothing a background actor produces touches
   this file.
2. **`extractions/{id}.enc` — everything a machine derives.** Both the **display
   result** (`title`, `imageId`, `readModeId`, `screenshotId`, `pageCopyId`) _and_ the
   **coordination/provenance** bookkeeping (the per-facet who/when/quality/retry
   map). `{id}` repeats the link's id; one file per link, shadowing `links/{id}.enc`.

Why this beats the older "display result in `links/`, bookkeeping in `extractions/`"
split (which divided by _render-need_, not writer): with title/image in `links/`,
completing an extraction did a **read-merge-write on the user's file**, which under
file-level LWW could **silently clobber a concurrent user edit** — change list,
retag, set `customTitle`. The two-field `customTitle ?? title` rule prevented a
_field_ collision but not the _file_-level one, and the damaging direction
(extraction overwriting a user's list/tags/title) is the **one unrecoverable race in
the whole design** — extraction never re-derives a user's list assignment. The
writer-split makes it **impossible by construction**: extraction writes only
`extractions/`, so it can never overwrite a `links/` field.

Two things fall out, both wins:

- **No more two-file completion.** Extraction completion now writes **one** file
  (`extractions/`, result + bookkeeping together), not two. A 5 000-link import is
  ~5 000 sync ops, not ~10 000.
- **Races that remain are self-healing.** The only LWW races left inside
  `extractions/` are between two extraction writes (e.g. two devices finishing two
  facets in one sync window) — idempotent, re-extract fixes them. No user data is
  ever on the losing side.

One **deletion race** survives the split and is handled by a **janitor, not
accounting**: destroy deletes `links/` + `extractions/` + `files/` together, but a
concurrent extraction write-back from another device can land after them,
resurrecting the machine half without its link — a **dangling extraction**. Nothing
ever reads it (every join goes link → extraction), but it skews the facet counts
(its outcome token counts against no link, so `pending` under-counts) and leaks
storage — the blob plus the `files/` content it references, in R2 against the quota
and in every device's local store, with no other reclamation path. So it's fixed by
deletion: `sweepDanglingExtractions` (web-react and expo-react, one rule between
them: shared's `danglingExtractionPaths`, `sync/sweeps.ts`) scans extraction paths
against their co-keyed links (keys only — blobs are read only when a dangling is
actually found) and tears each one down content-before-entity through the normal
delete mutations, queuing the server deletes. Expo asks its store for the
extractions with no link row in one statement (`pathsWithoutShadow`), not for
every extraction path: its driver is synchronous and the sweep runs after the
first cycle of every launch, so a read the size of the library would block the JS
thread to find, nearly always, nothing. **bracemark-web and bracemark-expo**
both run it, at the **end of a successful sync cycle and inside that cycle's lock**
(the engine's `afterCycle`, handed to the app's `SyncProvider` by its
`SyncProviderWithSweep`; the cycle runs once more to push the deletes). Web runs it
once per visit, expo at most once a day per mount, since a phone's process lives
on in the background for days. Before both apps ran it, a library used only on
phones never had its danglings reclaimed. ⚠ Nowhere else does absence mean much, and even there it is not proof
(below). Mid-pull it means nothing: the
fallback listing walks in path order, `extractions/` sorts before `links/`, and a
pull's GETs land in any order — in another tab as much as this one, which is why
the lock and not this tab's own status is the gate. After a cycle that **failed**
it doesn't either: what that cycle pulled stays stored while its cursor stays put,
so an extraction can sit there without the link the next cycle brings; a failed
cycle never reaches its end. The same order shapes the push: the queue is read in path
order and committed in chunks of 500, so a large import with its previews could commit
an extraction in an earlier chunk than its link, and another device that cycled between
the two commits would sweep it. The push commits extractions after the links
(shared's `extractionsLast`); a link and its extraction in one chunk are one log write. That
narrows the window and does not close it: a link whose upload fails, or is superseded
mid-cycle, stays queued while its extraction commits.
And only a **full-sync** client may run it: the test is "link
absent locally" and the remedy is a remote delete, so a selective-sync client (see
_what each client syncs_ below) would judge healthy extractions dangling and delete
them for every device. ⚠ A completed cycle is not a complete store either: a link
blob that does not open under its path is skipped and the cycle completes without
it ([local-first-sync.md](./local-first-sync.md), _crypto boundary_). So the sweep
also passes over any extraction whose link is in the pull's record of skipped paths
(`unreadablePaths` on the account's sync bookkeeping row, kept on both platforms).
Without that, one link blob this device could not read deleted that link's
extraction and its image, screenshot and page copy on every device. The record
outlives the session because the cursor is past the skipped link: a later
session's cycle completes without meeting it again. A recheck fetches recorded
paths again on a backoff and takes out the ones that now open or are gone
([local-first-sync.md](./local-first-sync.md), _crypto boundary_).

⚠ **Known gaps: a successful cycle can still lack a link the server holds**, and
the sweep then deletes that link's extraction and its `files/` for every device:

- **A skip by a tab still running a build from before the record.** It skips
  without recording into a store this build has already proven. A store whose
  row predates the record is no longer a gap: until a full listing (a first sync
  or a fallback) has completed with the record in place
  (`unreadableRecordCompleteAt` on the bookkeeping row), both sweeps refuse to
  run, and the engines force that fallback on the next cycle (and, if it fails,
  again on a backoff rather than on every retry —
  [local-first-sync.md](./local-first-sync.md), _crypto boundary_). The fallback
  downloads every path missing here, so a link an older build skipped fails
  again and is recorded this time. Every web row from before the record and
  every expo row migration 1 brought up starts that way.
- **An expo build from before the record, run after a newer one** (a downgrade:
  a sideloaded Android build, an older TestFlight one). It opens the migrated
  database, reads past the columns it doesn't know, and skips without recording
  while `unreadable_record_complete_at` stays set. After the update comes back,
  the sweeps trust a record that is missing those skips. The newer build can't
  see that it happened, since the older one writes nothing that says so. The
  same shape as the tab above, and as rare.
- **An op log restored beneath a device's cursor, then written to.** The next
  commit is stamped above the stale cursor, so the cycle is routed incremental
  rather than to the fallback and never lists the ops the restore lost; the
  device never gets those links at all. A fallback that failed partway and is
  followed by such a cycle leaves its half-done pull uncompleted the same way.
- **A queued put whose local record went missing** (a queue an older build
  wedged). The push drops it as orphaned, and the path stays absent unless that
  cycle's own window lists it.
- **A browser without Web Locks.** Only the tab's own cycles are held off, so
  another tab's pull can be in flight.

If a sweep races an edit-vs-delete link resurrection, the loss is the machine
half only: the link re-queues as pending and re-extracts.

**A replaced blob is reclaimed by the writer.** A re-capture or a tier upgrade mints a
new file id, and the extraction's old ref goes with the merge. Every reader of blobs
above works from the CURRENT refs, so the predecessor was unreachable the moment it
was replaced — on every device, for as long as the account lived. `writeExtraction`
(both platforms) now diffs the refs inside its read-merge (`replacedExtractionFileIds`)
and deletes what the write dropped after the put lands, metadata before content. An
interruption between the two leaves the blob orphaned, which is where every replaced
blob used to end up anyway. A link's custom image is reclaimed the same way, by
`useLinkMutations.update` on both platforms: it takes the replaced id from the
record it re-reads before merging, not from the editor's snapshot, so an image
another device set meanwhile is the one deleted, not leaked.

**⚠ A blob belongs to one link.** Every path that removes a ref deletes what it
named — destroy, the reclaims above, the dangling sweep — and none asks whether
another record names the same id: that check would mean decoding the library, or a
new index on both platforms, per delete, and it could still only see this device's
copy while the delete reaches every device. So nothing may write one blob for two
links. Extraction gives each link in a same-URL group its own copy of the preview
(`server-link-previews.ts`, `device-link-previews.ts`), and an import gives each row its
own copy of an image several rows name (`import/project.ts`); the same image saved
twice costs its bytes twice. Libraries written before that (a same-URL group's
shared preview, an import's shared custom image) keep their shared blobs, and
nothing splits them: destroying one of those links, or replacing its image, deletes
the blob under the others, which then fall back to no image. Accepted — a preview
re-extracts; a shared custom image does not.

The cost is a **render-time join**: drawing a row needs both files, co-keyed by the
same `{id}` (the UI resolves `customTitle ?? extraction.title ?? host(url)` and
`customImageId ?? extraction.imageId`). For the virtual-scrolled window that's a
primary-key batch get + one extra decrypt per visible row — cheap; and sort/filter
(date/list/tag) is unaffected because those keys all stay on the `links/` record.
The one real edge is **title search**, which now spans two stores — see
[client-queries.md](./client-queries.md).

> **One source of truth per field still holds.** The displayed title resolves
> `customTitle ?? extraction.title`; each value lives in exactly one file
> (`customTitle` in `links/`, `title` in `extractions/`), never copied across.

**The write edge enforces that split, because nothing downstream would report a
breach of it.** The join produces a `LinkView` — `title`, `imageId`, `readModeId`,
`screenshotId`, `pageCopyId` on top of the stored link — and that view is what every UI call
site hands to a mutation whose signature says `LinkItem`. The two are assignable,
so there is no type error; `linkSchema` is a `looseObject`, so the extra keys pass
validation and are PRESERVED (that is what lets a newer client's field round-trip
through an older one); the projector indexes none of those names; and `toLinkView`
overwrites every one of them on read. So a view written into `links/{id}.enc` is invisible
on the device that wrote it while being encrypted and pushed to every other one,
re-spread by each later write of that link — and it squats on names a future
`linkSchema` could claim, `title` above all, since that name lived in this
namespace before the split. `writeLink` and `bulkWriteLinks` therefore strip the
join first (`toLinkItem`, which strips by the same `LINK_VIEW_FIELDS` the
compiler holds to `LinkViewFields`; both live beside `toLinkView` in
`@stxapps/shared` `sync/link-view.ts`, written once for both platforms). Only one path could reach it — the recreate fallback, where a link deleted
on another device is rewritten from the caller's snapshot because there is no
stored blob to merge onto — which is exactly why it went unnoticed.

### the preview image is a downloaded blob, never the remote URL

Extraction discovers the preview image as a **URL** (og:image / lead image). The
tempting shortcut is to store that URL and render `<img src>` straight from it —
no download, no `files/{id}.enc`, no quota, faster first paint. **Don't.**
`extraction.imageId` is a downloaded, encrypted `files/{id}.enc` blob; the URL is
only an _input to the fetch_, never persisted. **Who runs that fetch splits by
client:** an extension/mobile save downloads the og:image directly (native /
no-CORS); a web-app save **can't** — JS can't read cross-origin image bytes, an
`<img>` would only _render_ the URL (the per-paint leak this section forbids,
below) — so the bytes come through `bracemark-extractor`'s image proxy (see _server
extraction_). Either path ends with the bytes as an encrypted `files/{id}.enc`
blob, never the remote URL. Three reasons, heaviest first:

- **It would reintroduce the exact leak this whole doc avoids.** A remote URL in
  the always-resident `extractions/` blob means every device that renders the list
  `fetch`es that third-party host on every paint — beaconing the user's IP, that
  they saved the page, and timing to an arbitrary party (and its CDN/trackers),
  on _every viewing device, forever_, including the web-only client that
  otherwise never touches the URL. The **asymmetry** is the point: the
  _extracting_ client already fetched the page and already learned the URL — it's
  paid the privacy cost (see _the stance_) — so _it_ downloading the image bytes
  costs nothing extra, and once it writes the encrypted blob every other device
  reads only ciphertext through sync. Download = pay the privacy cost **once, at
  the client that already knows**; remote URL = pay it on **every render, on every
  device**.
- **It would break the offline / local-first promise.** An encrypted
  `files/{id}.enc` image is stable, synced, and offline-available — and
  lazy-fetched on scroll, so storing it costs nothing up front (see
  [local-first-sync.md](./local-first-sync.md) — _metadata vs content_; same
  heavy-media rule as `pageCopyId`/`screenshotId`/`customImageId`). A remote
  URL rots, gets hotlink-protected, silently changes content, needs the network,
  and is dark offline.
- **It would break the blob convention.** `imageId` is typed as a bare
  `files/{id}.enc` ref — "a field name types its blob" (see
  [local-first-sync.md](./local-first-sync.md) — _plaintext typing_) — the same
  rule as `screenshotId` / `pageCopyId` (its siblings in `extractions/`) and the
  user's `customImageId` in `links/`. A plaintext,
  externally-mutable `https://…` string is a new pattern the sync encryption path
  never sees, and a stored pointer-to-plaintext the encrypted blob isn't.

The cost is real and accepted: a one-time download, the bytes against the
per-user quota, and IndexedDB content accumulation (bounded by the deferred
content-cache LRU — see [local-first-sync.md](./local-first-sync.md) _deferred_).
It buys the privacy guarantee, and the cheaper "just use the URL" path is cheaper
**precisely because it leaks**. If first-paint latency ever matters, leave
`imageId` **absent** until the blob lands — the card shows no preview, the same
_web-only gap_ behavior — rather than rendering the remote URL as a placeholder,
because the placeholder _is_ the leak.

### favicons: a device-local host cache — never a facet, never synced

The site icon beside a row's host is enrichment that deliberately sits **outside**
everything in this file: not a facet, not in `extractions/`, no `files/` blob, not
synced. It is a per-host cache on each device (`db.favicons` on web, the sqlite
`favicons` table plus icon files on expo), filled under each client's existing
extraction opt-in and wiped with the account. The whole design — why the axis is
host rather than link, the two expo fillers and their ordering rule, the one icon
verdict all three fillers share, the `_favicon` bridge, and the sources rejected
(a third-party favicon service; a direct `<img>` from the web app) — is
[link-extraction-favicons.md](./link-extraction-favicons.md).

### manual overrides: `customTitle` / `customImageId`

A user can manually set a link's title and image. The override is a **pair of
optional fields on `linkSchema`** — `customTitle` and `customImageId` (a
`files/{id}.enc` ref to a user-picked image) — **not a new entity**. They sit in
`links/` beside `tagIds`/`listId` because a manual override is a **low-frequency
user edit** made in the same gesture as editing those; a separate
`customTitle/{id}.enc` would force one user edit to write two files and race them
under LWW. (The extracted counterparts, `title`/`imageId`, are the _opposite_ — a
machine writer on its own schedule — which is exactly why they live in
`extractions/`, not here.)

**Two fields across two files, so extraction and the user can never collide.** The
two halves split cleanly by writer _and_ by file:

- **extraction owns `extraction.title` / `extraction.imageId`** — the
  discovered/provisional values, in `extractions/`. It writes them unconditionally on
  completion or tier-upgrade, and **never reads or writes the `custom*` fields** (it
  doesn't even open `links/`).
- **the user owns `links.customTitle` / `links.customImageId`** — written only by the
  explicit "edit title/image" action, in `links/`.

The UI renders **`customTitle ?? extraction.title ?? host(url)`** (a sign-in or bot page's
title counting as none — _a page that is a wall_) and
**`customImageId ?? extraction.imageId`**, so a manual edit always wins. Three
properties fall out for free:

- **Re-extraction is safe.** A higher-tier client re-extracting `titleImage`
  rewrites `extraction.title`/`imageId` and the override — in a different file — is
  untouched. No "is this user-set?" flag, no conditional in the write path: the
  extractor stays a blind writer. This is why the separate-field shape beats a single
  `title` + `titleSource` provenance flag.
- **Revert is trivial.** Clearing `customTitle` (delete the field) falls back to the
  still-present `extraction.title` — the discovered value was never destroyed; if
  extraction never ran, it falls through to `host(url)`.
- **No shared LWW point at all.** A manual override writes `links/`; a concurrent
  extraction backfill writes `extractions/`. Different files — so unlike the old
  layout there is **no clobber window between them whatsoever**, not even a bounded
  one.

> **Save-time title is sticky.** Any title the user types — whether **at save** or in
> a later edit — goes into `customTitle` and is **never** overwritten by extraction.
> `extraction.title` holds only the **provisional** value, filled when `titleImage`
> lands (or pre-seeded from a Brace.to import — see _imported links_). An unnamed link
> shows `host(url)`, derived at render, until extraction fills `extraction.title` (or
> stays a bare host on a web-only client — the _web-only gap_). So a user-named link
> keeps its name forever; an unnamed one upgrades from host → og:title when extraction
> runs.
>
> **A _provided_ title is sticky whenever the user could have typed it.** The
> test is not whether a source _marks_ a title user-authored — almost none can —
> but whether the user had the chance to rename it there:
>
> - **An imported title → `customTitle`**, from every interop format. A browser
>   bookmark, a Raindrop or Pocket row and a LinkWarden `name` are all renamable
>   in their source, and none of their files says whether that happened: a real
>   Raindrop export carries a renamed title exactly as it carries a fetched one
>   (see [data-lifecycle.md](./data-lifecycle.md), _importing from Raindrop.io_).
>   Only a source that keeps both halves (Brace.to) splits them, the extractor's
>   half going to `extraction.title`. A title that only restates the address is
>   dropped rather than frozen — it is what a producer writes when it has none.
> - **A share-sheet host hint → `extraction.title`**, provisional. The host app
>   hands over the page's title at the moment of sharing; nobody named it, so a
>   later og:title or a higher tier may replace it.
>
> The asymmetry that decides it: a wrongly-frozen title is one edit away from
> fixed — clearing `customTitle` falls through to the extracted title, which
> extraction still fills underneath — whereas overwriting a provisional that
> lived only in `extraction.title` is **unrecoverable**. An imported title is also
> rarely the worse one: a browser captured it in a live tab, often signed in, and
> a service like Raindrop ran its own extractor, while an import is only ever
> enriched by a background fetch, which can land on the sign-in page, the consent
> wall or the bot check instead (_imported links_). What the sticky side costs is a bad title in the file ("Amazon") staying until someone
> edits it. Protect a sticky title via `customTitle` (preserved + revertable),
> **never** a "don't-replace" flag on `extraction.title` (which can't tell a seed
> from a low-tier result and would also block legitimate tier upgrades).

### the extraction entity

`extractions/{id}.enc` plaintext (mirrors `pinSchema`: `id` repeats the link's
id, one self-contained file per link). Lives in `@stxapps/shared`
(`sync/entities.ts`), `z.looseObject` so older clients round-trip unknown fields.

The entity holds both halves of the machine-derived state: the **display result**
(the fields the UI renders) and the **bookkeeping**. A link is no longer **one**
extraction with **one** lifecycle: title+image, read-mode, screenshot, page copy,
keywords, tags, summary, and (deferred) vectors are **independent jobs** — each
produced by a different client/tier at a different time, each able to be pending
(no entry) while another is `done`. So the bookkeeping is a **map of facet →
state**, not a flat `status`:

```ts
export const facetSchema = z.looseObject({
  status: z.enum(['done', 'failed', 'permanent']),
  // done → success; failed → transient (retry after backoff);
  // permanent → hard failure (404/410, robots block) — never retry.
  // there is no 'pending': a facet with no entry (or a link with no
  // extractions/ file at all) IS pending — absence is the signal.
  extractedBy: z.string().optional(), // who ran the last attempt — a `platform:env`
  // string (extension:fg | expo:fg | expo:bg | server), NOT a device id. (The extension
  // is active-context only — it emits extension:fg only, never extension:bg; the :bg tier
  // comes from Expo background / bracemark-extractor. See "the extension is active-context only".)
  // Quality (the upgrade axis) is DERIVED from it by the shared tierOf() helper —
  // :fg → active-page beats :bg → bg-fetch beats server. No stored `tier` field: it's a
  // pure function of extractedBy (storing it beside its input is the same drift-prone
  // two-field invariant we avoid with nextEligibleAt). Left a z.string() (not an enum) so
  // a future platform/env round-trips through older clients; tierOf() ranks an unknown
  // value conservatively low.
  extractedAt: z.number().int().optional(), // when the last attempt ran — success time when done, last try when failed
  attempts: z.number().int(), // backoff counter — retry when now >= extractedAt + backoff(attempts)
});

export const extractionSchema = z.looseObject({
  id: z.string(), // = the link's id ({id} of links/{id}.enc)
  // display result — what the UI renders, the machine-written half of a link's
  // display (the user-written half, customTitle/customImageId, is on linkSchema):
  title: z.string().max(LINK_TITLE_MAX).optional(), // discovered/provisional og:title (or a Brace.to import's)
  imageId: z.string().optional(), // og:image preview — a files/{id}.enc ref, never the remote URL
  readModeId: z.string().optional(), // read-mode copy — files/{id}.enc, a gzipped ReaderDoc, from `readMode`
  pageCopyId: z.string().optional(), // saved page copy — files/{id}.enc, from the `pageCopy` facet
  screenshotId: z.string().optional(), // above-the-fold screenshot — files/{id}.enc, from `screenshot`
  // bookkeeping — partialRecord: a missing facet key = pending (not yet done):
  facets: z.partialRecord(
    z.enum([
      'titleImage',
      'readMode',
      'screenshot',
      'pageCopy',
      'keywords',
      'tags',
      'summary',
      'vectors',
    ]),
    facetSchema,
  ),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type Facet = z.infer<typeof facetSchema>;
export type Extraction = z.infer<typeof extractionSchema>;
```

**A present display field never implies its facet ran.** The facet map is the
**sole** authority for done/pending — never infer "`titleImage` is done" from a
non-empty `title`. `extraction.title` may legitimately hold a value while
`titleImage` is **absent** (= pending): a **provisional seed** from a Brace.to
import's extracted title or a share-sheet host hint (see _imported links_,
_capability tiers_). This is
deliberate and load-bearing — the seed is left pending **on purpose** so the
normal loop fetches the real og:title and replaces it. Two reasons it's a value
_without_ a facet, not a facet:

- **A facet records an extraction _attempt_** (`extractedBy` = who ran it,
  `extractedAt` = when, `attempts` = the retry count). A seed involves **no
  fetch** — nothing was extracted — so there is nothing truthful to put in those
  fields. Absence is the honest encoding; a `'server'`/`'importer'` `extractedBy`
  would record an attempt that never happened.
- **Marking the facet `done` to capture provenance would be doubly wrong:**
  semantically false (no attempt), and it would move the link off the
  well-defined **pending** path onto the under-specified **upgrade** path (see
  _deferred / open_) — `done` facets aren't re-run by the normal loop, only by a
  higher-tier sighting — which suppresses the very enrichment the import needs.
  And `extractedBy` has no reader but `tierOf()`, which already ranks a pending
  (absent) facet below every real tier, so a seed needs no tier of its own.

Each facet answers the same questions independently:

- **who / when** → `extractedBy` / `extractedAt` — a who/when pair describing the
  **last extraction attempt** (the success on a `done` facet, the last try on a
  `failed` one). `extractedBy` is a **`platform:env` string** (`extension:fg`,
  `expo:fg`, `expo:bg`, `server` — the extension emits `:fg` only, never
  `extension:bg`, being active-context only), **not a device id** — nothing reads
  it for identity (no claim lease, no per-device coordination), only for quality.
  **quality** → **derived** from `extractedBy` by the shared `tierOf()` helper:
  `:fg` → active-page beats `:bg` → bg-fetch beats `server`. There is **no stored
  `tier` field** — it's a pure function of `extractedBy`, and a derived value beside its
  input is the same drift-prone two-field invariant we reject for `nextEligibleAt`.
  `tierOf()` lives in `shared` next to `backoff()` (so every client agrees) and ranks an
  **unrecognized** value conservatively low, so a future `platform:env` a newer client
  emits round-trips through older clients (the `looseObject` rule — an unknown _enum
  value_ would instead fail to parse, which is why `extractedBy` stays a `z.string()`)
  without ever wrongly out-ranking a known active-page result.
- **retry, but not forever** → for a transient `failed`, the deciding client
  computes eligibility itself: retry once `now >= extractedAt + backoff(attempts)`.
  We **don't store a `nextEligibleAt`** — it's fully derived from `extractedAt`
  - `attempts` given the shared `backoff()` curve (which lives in `shared`, so
    every client agrees), and storing a derived value alongside its inputs is the
    same fragile two-field invariant we avoid elsewhere. A hard failure is the
    explicit **`status: 'permanent'`** (404/410, robots block) — never retried, no
    timestamp arithmetic, no implicit "failed-with-no-deadline = permanent" rule to
    get wrong. Because this is **synced**, one device's `permanent` (or fresh
    `failed`) stops _every_ device retrying that facet — not the per-device thrash a
    device-local marker would give. (The extractor's 429 `Retry-After` IS honored,
    but at the transport level — the drain's in-memory retry timer waits it out
    (link-previews-provider `scheduleRetry`) and a wholesale transport failure is
    never recorded per-link — so no synced deadline field is needed. If a
    _per-link_ server deadline ever appears, it isn't derivable from `attempts`
    and earns its own field at that point — until then, don't pre-pay it.)
- **`permanent` is a user-facing fact, and three surfaces now say so in prose.**
  The settings pane used to render `done`/`pending`/`failed` as three stats, with
  `readExtractionFacetCounts` folding `permanent` **into `failed`** — one number
  merging a count that moves with one that can't, which is why the settled half
  read as a stuck queue. **The fold was the bug**, and no sentence could sit under
  that stat without being false for the other half of it: a transient `failed`
  past its backoff _is_ picked up again by the ordinary drain, so "we stop
  retrying these" was wrong about part of the very number it explained.
  `ExtractionFacetCounts` now carries four buckets and the panes render a 2×2 —
  `With preview` / `Pending` on top, **`Will retry` / `Won't retry`** paired
  underneath, so the distinction reads as one thing rather than two unrelated
  numbers. The two failure fields are named as a pair too —
  **`failedTransient` / `failedPermanent`** — and neither is the schema's
  spelling: `ExtractVerdict` is `'failed' | 'permanent'`, so copying it faithfully
  would have reused the bare `failed` that caused this bug and left the pair
  reading as two unrelated things. These are display buckets, mapped
  `failed → failedTransient`, `permanent → failedPermanent`, both or neither. The
  old `failed` field was **removed rather than narrowed** so a stale reader fails
  to compile instead of quietly under-counting by the permanent share.

  Three constraints on anything that touches this again. **`pending` must stay
  "no facet at all"** — it is what both panes gate _Generate all_ on and print in
  the confirm line, so folding the cooling-transient links into it (tempting: to a
  user they _are_ pending) would enable a button that drains nothing, the same
  failure the trash exclusion exists to prevent. **Every bucket subtracts its own
  trashed share**, so the four sum to the live library and the "N of M previewed"
  denominator stays honest — and so trashing a link genuinely does drop `Won't
retry`, which is why its copy says the count won't come down _on its own_ rather
  than that it is frozen. **`Will retry` never gives up**: the curve caps at a day
  and a 403 converts itself to `permanent` when the ladder tops out, so links
  migrate out of it on their own. For the whole first public stretch every surface explained a missing
  preview as a **client-or-plan** matter (which device saved it; the web-app
  exception; the opt-in), and not one said a **page** can simply refuse — so a
  user who took the opt-in, ran _Generate all_ and was left on `Failed: 34` had
  nothing anywhere telling them that number was finished rather than broken.
  Three surfaces now carry it and they are pinned to `verdictForStatus` exactly
  the way `/extractor`'s blocking advice is (_server extraction_): /faq's
  `no-title-image` (`apps/bracemark-site/src/content/faq.tsx`) at length, and —
  now that the label carries the "we have stopped" half — one line of causes
  beside the stats in each settings pane
  (`apps/bracemark-web/src/app/(app)/settings/[section]/_link-previews/`,
  `apps/bracemark-expo/src/features/settings/link-previews-section.tsx`). Widen or
  narrow the permanent set in `extract/retry.ts` and all three describe a product
  that no longer exists, with no lint error, type error or failing test — the
  copy names login/paywall pages, non-HTML targets and hosts that turn away
  automated requests because that is what 401/403/451 and the synthetic `415`
  settle as today. Note the shape of the claim: it says **we stop retrying**, not
  that the page is unreachable — a `permanent` verdict is our decision about a
  ladder that topped out, not a fact about the site, and the honest version is
  the one a user can check by opening the link themselves. The missing half is
  still open: a per-link **manual capture** trigger would turn this from a dead
  end into something the user can act on (_deferred / open_).

- **cross-device dedup** → **none, by design.** There is no claim lease. A lease
  would force an extra _write-claim-then-sync before extraction_ on the critical
  path, yet stay best-effort anyway (two devices waking in the same poll window
  both see "unclaimed" and both extract). The failure it guards against —
  duplicate extraction — is **self-healing**: the same URL yields the same
  title/image (idempotent) and file-level LWW keeps one write; the cost is a
  wasted fetch, not a wrong result. This is the same "don't reach for distributed
  locking" call, taken to its conclusion for a single user with a few devices.
  The one place duplicate work actually stings is a **bulk import** (two devices
  grinding the same thousands of URLs); the answer there is **deterministic
  sharding** (partition by `id` hash so devices self-divide with zero
  coordination), not a synced lease — and it's **deferred** until it proves real,
  since the device the import landed on usually drains it alone (see _imported
  links_).
- **upgrade** → a client whose **derived tier** (`tierOf(extractedBy)`) beats a `done`
  facet's may re-extract it (e.g. you open the real page in the extension —
  `extension:fg` → active-page — after a `server` extraction by `bracemark-extractor`,
  or an `expo:bg` mobile background fetch, only got title + image).

**Path layout — one flat file per link, facets inside; not one prefix per
facet.** We deliberately keep `extractions/{id}.enc` (flat — fits the existing
`{prefix}{id}.enc` / `ID_KEYED_PREFIXES` grammar) rather than splitting to
`extractions/{facet}/{id}.enc`. A per-facet split would fully isolate each facet's
write, but it multiplies extraction objects per link by the facet count (~8×),
turns the single-segment key into a 2-level path the sync engine doesn't parse
today, and only buys protection against a **rare, self-healing** race: two
devices completing two _different_ facets of the _same_ link inside one sync
window file-level-clobber each other, and the lost `done` simply looks pending
and re-extracts (idempotent — and since `extractions/` holds no user data, the
clobber only ever costs re-doable machine work). Keeping every facet in one blob
also makes the cross-facet
**upgrade** decision a single-file read. **Flip condition:** if you later want
**selective sync by facet** (a constrained client syncing only the facets it can
produce) or a facet turns individually high-churn, split _that_ facet out — and
split **facet-first** (`extractions/{facet}/{id}.enc`, the per-facet queue-scan
axis), never link-first. Don't pre-pay it.

Wire it the standard three-step (see `paths.ts` header — _adding a namespace_):
add `EXTRACTIONS_PREFIX = 'extractions/'` to `paths.ts`, add it to
`ID_KEYED_PREFIXES`, add `extractionSchema` here — with the **display fields**
(`title?`, `imageId?`, `readModeId?`, `screenshotId?`, `pageCopyId?`, all
`files/{id}.enc` refs except the inline `title`, same plaintext-typing rule — see
[local-first-sync.md](./local-first-sync.md) _plaintext typing_) alongside `facets`.

⚠ **A blob a facet produces is named by a display field, and the field joins
`EXTRACTION_FILE_REF_FIELDS`** (`sync/extraction.ts`). That list is how every reader
of blobs finds them — the backup's referenced-files walk and its restore gate, both
exporters, both destroy paths, the dangling-extraction sweep, and `writeExtraction`'s
reclaim of a replaced blob — through `extractionFileIds`. The read-mode copy was first
written as a facet passthrough (`facets.readMode.fileId`), which the `looseObject`
round-tripped without complaint and none of those knew about: no export carried it, no
restore brought it back, and every delete left it in R2 against the quota. Nothing
reported it — no type error, no failing test, no symptom until a byte count.
`extraction.spec.ts` now compares the list against the schema's string fields, which
catches a new field left off it, not a ref kept somewhere else.
`linkSchema` keeps only the **user-authored** fields, including the manual overrides
`customTitle?` / `customImageId?` (see _manual overrides_); it carries **none** of
the extracted display fields — that's the writer-split (see _the data model_).

#### the title a page gives

`selectTitle` (`@stxapps/shared` `extract/page-title.ts`, a port of Defuddle's rules, MIT)
picks among `og:title`, `twitter:title`, `<meta name=title>` and `<title>`: the first that
says more than whose site it is, with the site's name taken off. A name is cut **only when
something says it is the site's** — `og:site_name`, `application-name`, or the host. Defuddle
also cuts any short last segment; that rule was left behind, because it turns "Intro to AI |
Part 2" into "Intro to AI". At the front only the whole name is cut, and before a dash only
the host's own ("GitHub - owner/repo" loses it; "BBC News - Breaking news…" and "GitHub
Copilot · Your AI pair programmer" keep theirs). A front page keeps its title whole. A title
is refused as an unrendered template only when it **opens** with one: Defuddle refuses any
brace, which left "What does {} mean in JavaScript?" with no title. The first version was
read against 68 public pages on 2026-12-29: every cut was a site's
name or a breadcrumb. An existing title changes only when its link is fetched again.

⚠ **Head tags only.** No `<h1>` and no JSON-LD: the phone's scanner stops at `</head>`, so a
client that read them would title the same page differently. A new field goes into every
collector at once — `html.ts`, `scan-meta.ts`, `page-meta.ts` — and into the two lists that
name the fields, `HEAD_FIELDS` (`page-meta.ts`) and `META_FIELDS` (the capture screen's
`use-page-capture.ts`), which drop what they don't name without a word. Then regenerate the
capture scripts (`tools/scripts/generate-reader-capture.ts`).

#### a page that is a wall

⚠ **A `200` is not the page.** X answers a fetcher's request for any post with an empty page
titled "X"; Reddit answers with "Reddit", or a redirect to its sign-in form. Each was stored
as a success, over whatever title the share sheet had given, and never fetched again, so
every link to either site read the same. `selectTitleImage` now answers with a `wall` and no
title or image (`extract/page-wall.ts`) when:

- the title is only the site's name, by the host, on a page that isn't the front page and
  has no preview image of its own;
- the fetch was redirected to a sign-in path the link didn't name;
- the title is one of a **short** list: bot checks any site can send, and the few sites whose
  wall the host alone doesn't give away. The rules catch a site nobody listed; the list is
  for what they can't, and an entry is a page that was seen.

A walled link takes a facet with the `reason` and **no title**, so a provisional one stays.
Only-the-site's-name settles `permanent`; a sign-in redirect or a bot check climbs the 403
ladder, being often about the address that asked (`verdictForWall`). The browser extension
writes `failed`, so another client may still do better than the tab did.

**Titles already stored** are judged where they are read: `extractedTitle`
(`sync/extraction.ts`) answers undefined for a wall's, and the row shows its address. ⚠ Every
surface that shows an extracted title goes through it or `resolvedLinkTitle`, never
`extraction.title`. Such a link is also fetched **once** more, when a drain that is on sees it
on screen (`isPreviewEligible`): every facet a current client writes carries `wallChecked`
(`newTitleImageFacet`), and only a `done` without it is re-opened. The counts in Settings and
_Generate all_ still hold it as done.

#### posts that answer by oEmbed

X and Reddit won't show a post to a fetcher but answer about it at their own public embed
endpoint. So for a post's address that endpoint is asked **instead of** the page
(`extract/oembed.ts`): X gives the author and the words, Reddit the title, neither an image.
An address that only redirects to a post (Reddit's `/s/` share links, a shortener) is fetched
as a page first and asked about where it lands, even when it lands on a refusal. The
endpoint's status is the link's: a deleted post's `404` settles it.

This is not the third-party service _the stance_ rules out. The endpoint belongs to the site
the link points at, which would have had the page request; it gets the post's id and nothing
else of the address — no share token, no tracking parameter. **That is the test for a third
one.** A service that unfurls other people's links fails it.

#### three collectors, one meaning — and only one of them decodes for free

WHICH tag becomes a link's title/image is `selectTitleImage` in `@stxapps/shared`
(`extract/select.ts`), shared by all three extracting clients so a tier upgrade
is an improvement and not a change. What each client does BEFORE that differs,
because each parses a page with what its runtime has:

| client                | parser                                  | character references     |
| --------------------- | --------------------------------------- | ------------------------ |
| `bracemark-extension` | the live DOM, via `executeScript`       | decoded by the DOM, free |
| `bracemark-extractor` | `HTMLRewriter` (`lib/html.ts`)          | **decoded by us**        |
| `bracemark-expo`      | a markup scanner (`parse-html-head.ts`) | **decoded by us**        |

The scanner itself is `@stxapps/shared` `html/scan-meta.ts` (`scanHtmlMeta`);
`parse-html-head.ts` is its expo caller. It reads the head, stopping at the first
`</head>` outside a comment, a raw-text body or a tag, and only when that head
declared no og, Twitter or `image_src` tag does it read on through the body, as the
live DOM and `HTMLRewriter` do, which both find a `<meta>` anywhere. Both reads stop at
`MAX_HEAD_CHARS`, **1 MiB** (1,048,576), counted in bytes decoded and so at most as
many characters scanned. That is close to what the extractor reads, not equal to it:
`MAX_HTML_BYTES` is 1,000,000 bytes, so the device reads ~48 KB further. Every
measured YouTube offset below sits under both caps.

**Why 1 MiB.** Measured 2026-11-22 over 87 pages fetched with the app's User-Agent
(the kept-copies set plus ~25 large sites). Every page but YouTube's had its title
and image within 128 KB. Every YouTube page needed ~900 KB: a watch page declares
og:title at 828–856 KB, inside a head the size of its inline data, and a channel page
at 876 KB, in the body after a head that closes at 825 KB. Nothing fell between. At
the old 256 KB the app took no title or image from any YouTube link. With the change,
those five pages went from nothing to title and image, and no other page's result
moved.

**What it costs, on Hermes.** Most of it is the **decode**, not the scan: Expo's
`TextDecoder` is JavaScript, ~0.4 s per MiB on an M1 (measured 2026-11-26). So the
read comes in two steps (`collectHtmlMeta`): the first 64 KiB (`FIRST_READ_BYTES`,
~25 ms to decode), which is the answer when the head closed inside it and declared a
field — every page measured above but YouTube's — and otherwise the whole cap. A head
that closed inside the first read is settled: the walk ends at any span the read cut
(below), so no `</head>` it reaches can move in a longer read. The scan itself stops at
`</head>` and reads nothing past it; an honest markup-dense MiB read whole takes ~55 ms
(M1 Hermes, `through: 'document'`). When the body is needed, its read **starts where the
head's stopped** (`scanHtmlBodyMeta`), so no character is walked twice. Until
2026-11-27 it was a second whole-page scan, and a hostile head the size of the cap that
declared nothing cost two. The worst hostile shape found (a flood of `<meta>` tags,
each with a run of bare attribute names) now takes ~0.33 s for `parseHtmlHead` on M1
Hermes (was ~0.65 s), and the whole `collectHtmlMeta` ~0.78 s with the cap's decode (was
~1.1 s), perhaps three or four times that on a low-end Android phone (measured
2026-11-27). Each read follows its own
page fetch (`CONCURRENCY` in `device-link-previews.ts`), so they never run back to back
as one long stall.

Its second caller is the live-DOM collector, after an in-page move: a page whose head went
stale re-fetches its own address and scans the answer through the whole document,
since a page enforcing Trusted Types (YouTube) can't parse a string into a DOM
([link-extraction-keep.md](./link-extraction-keep.md), _⚠ a page moved in place_). It
lives in `shared`, imports by relative path only, and is reached by subpath, because
it is bundled into scripts that run inside a stranger's page.

⚠ **Text the DOM reads as text is text to the scanner** for every construct below,
and the ones it still reads differently are listed after them. The body read exists for
pages whose head declares nothing, and
on those a `<meta property="og:image">` written by a visitor — in a comment box's
`<textarea>`, a `<noscript>`, an `alt`, a CDATA section, a string inside an inline
script — would choose the stored preview and the fetch it triggers. So the scanner
reads the page as the HTML tokenizer does, tag by tag: comments, bogus comments
(`<!DOCTYPE …>`, `<?…>`, `</ …>`) and CDATA are skipped, and a comment ends where the
tokenizer ends one (`-->`, `--!>`, and the empty `<!-->` and `<!--->`); every raw-text or
out-of-document element (`script`, `style`, `title`, `textarea`, `xmp`, `iframe`,
`noembed`, `noframes`, `noscript`, `template`) is skipped to its own end tag (any case,
and only where the name ends there, at the tokenizer's whitespace, `/` or `>`:
`</titles>` closes nothing, nor does `</script` before a no-break space); `plaintext`
ends the read; and a tag's attribute values are skipped whole. Tag names match in ASCII
case only, as the tokenizer lowercases them: `<linK>` (U+212A KELVIN SIGN) is not a
`<link>`. **A span that never closes runs to the end of the input, as in a browser** —
a comment, a CDATA section, a raw-text body, a tag, a quoted attribute value — so the
read ends there, and the walk never guesses. That is also the honest reading of a
capped input: a script or a value cut by the cap goes on past it. (Until 2026-11-26 the
scanner read on past an unclosed span to keep a broken page's later tags, and so read a
cut script's strings as tags. A quoted value kept that rule until 2026-11-27: its tag
ended at the next `>`, and a visitor's text inside a page's long `data-props="…"` cut by
the cap became tags, a spoofed preview and its fetch.) Repeated attributes take the
first, and a bare name the empty value, as `getAttribute` does. The specs
(`scan-meta.spec.ts`) put a forged tag in each of those places.

**What the scanner still reads differently**, each found against parse5
(2026-11-26) and left because none lets a single injected string choose a preview the DOM
would not: a `<template>` whose content holds `</template` inside a nested template,
raw-text element, comment or attribute (the scanner ends the template there); an `=`
the tokenizer reads as part of a name (`<img ="…`) or of an unquoted value (`alt=a="…`),
whose quote the scanner skips as a value; a CDATA section in HTML content, skipped to
its `]]>` where the DOM's bogus comment ends at the first `>`; a script's double-escaped
state (`<script><!--<script>…`); on a page with no `</head>`, an SVG or MathML
`<title>` before any other; and inline `<svg>`/`<math>`, where every raw-text name
(`<style>`, `<title>`, `<script>`…) is an ordinary element to the DOM but raw text to the
scanner. That last one cuts both ways: the scanner misses a `<meta>` the DOM reads inside
such an element, and when the element's content opens a comment or a quoted value that
closes after its end tag (`<svg><style><!--</style><meta …>-->`), it collects a `<meta>`
the DOM keeps inside that comment. Each needs markup the page itself wrote before the
visitor's, or a second injection point.

⚠ **The scanner must stay linear on a hostile page**, and on Hermes linear is not
enough: count the calls. Every construct it reads — a comment, a raw-text body, a
`<meta …>` — is an opener then a closer. The obvious regex for one
(`/<meta\b[^>]*>/g`, `/<!--.*?-->/gs`) goes quadratic when openers never close: it
scans to the end, fails, and starts over from the next opener. That is true on V8
too. The drain fetches pages nobody gestured for (the whole-library job, back-fill),
on the JS thread, so a page built this way was a stall of tens of seconds. Measured
on the Hermes CLI (RN 0.81, M1, re-measured 2026-11-26), the regexes before the first
rewrite: `<!--x` × 48,000 took 32 s, `<meta ` × 40,000 27 s, one 30,000-letter
attribute name with no `=` 10 s. And a regex `exec` costs about a microsecond on
Hermes however little it matches, so a linear scan that makes one call per `=` still
spent 0.5 s on one `<meta>` holding `= ` 512 K times. Since 2026-11-26 that is 16 ms.

So the walk (`scanTags`) makes a call or two per tag and crosses everything between in
one native call: the next `<` by `indexOf`, a run of text `<`s by one regex, a tag name
by char codes, and a name is compared in place, never sliced: its first letter and
length pick the names it could be, and only those are compared. A closer is searched once and jumped past, and a
missing one ends the read. The `>` that ends a tag is the first one **outside a quoted
value**, as the HTML tokenizer has it: a tag with no quote before its first `>` ends
there (the next `"` and `'` are kept until the walk passes them, so no stretch is
searched twice for a quote), and one with a quote goes to `tagEnd`, whose one regex
finds either a `>` or an `=` opening a quoted value, and jumps past its closer. The
first `>` alone cut `content="Home > Shop"` at "Home ", losing a title the live DOM and
`HTMLRewriter` read whole. A quote that never closes swallows the rest of the page, as
in a browser. `parseAttrs` makes the value optional,
so a name with no `=` is consumed rather than backtracked through, and reads at most
64 attributes of a tag.

The specs pin each hostile shape twice, **the small one first**: at 64 KB against
50 ms, then at the full cap against a 250 ms budget (a few ms linear on V8, 0.4–14 s
under the old regexes). A synchronous call can't be interrupted by jest's timeout, so
the order is the point: a quadratic revert fails a 64 KB check and the full-cap run
never starts. With the full cap first, one revert held the expo suite for 188 s before
it failed; now it fails in ~15 s there (the expo suite still runs its earlier cases at
the cap first), and in ~1 s in the shared suite (`scan-meta.spec.ts`), which has its own
64 KB cases, so a revert in the walk fails fast where the walk lives. Neither runs Hermes, so
neither can see a revert to a call per `=`; the Hermes figures above are the record.

The regex spelling is one more tripwire. A body matched lazily is `.*?` under
the `s` flag, **never `[\s\S]*?`**: on Hermes the class spelling costs time in
proportion to the rest of the input on every match. The strip pass read 178 ms
against 2 ms on a 244 KB head before the first rewrite took the regex out of it. V8 runs
both spellings alike; the `REGEX_SYNTAX` lint rule in `eslint.config.mjs` catches
it. The same trap hit the Netscape import parser
([data-lifecycle.md](./data-lifecycle.md), _readings — expo_).

`HTMLRewriter` decodes **nothing** — not a `text()` chunk (a `<title>` is RCDATA)
and not `getAttribute`, which is the surprising half, since the DOM method of the
same name does. So both raw-HTML parsers run every collected value through
`decodeHtmlEntities` (`shared/html/entities.ts`), which is exactly what the DOM
would have done: without it a blog with no og:title stores
`Kleppmann&rsquo;s blog`, and an og:image spelled `?w=1200&amp;h=630` is fetched
with a literal `&amp;` in its query string. `lib/html.spec.ts` asserts the
runtime behaviour against the real `HTMLRewriter` rather than trusting this
paragraph.

**Decode at the parse boundary, exactly once — never in `cleanTitle`.** The
normalizer is downstream of all three clients, and the extension's value has
already been decoded by the DOM; a page that wants to display `&amp;` writes
`&amp;amp;`, so a second decode there would turn it into `&` for everyone. Same
shape as the selection rule: parse per platform, agree afterwards.

The bytes become text before any of that, and the **charset** follows the same
split: sniff once, decode per platform. Two readers start from raw bytes:
bracemark-expo's head scanner (`decodeHtmlBytes`, `parse-html-head.ts`) and
`bracemark-extractor`'s server read mode (`decodeHtml`, `lib/read-mode.ts`). Both
ask `declaredCharset` (`shared/html/charset.ts`) which charset the page names.
The `Content-Type` parameter wins, then a `<meta>` in the first 1024 bytes,
HTML's own prescan. Until that function existed each reader had its own copy, and
the copies had drifted: different header patterns, a 1 KB vs. a 2 KB window, one
lowercasing and one not. The **decode** can't be shared. workerd's `TextDecoder`
knows every WHATWG label, but the one on Hermes knows only UTF-8. A shared
`new TextDecoder(label)` would throw on the phone for every latin-1 page, fall
back to UTF-8 and store a garbled title, and nothing would report it. So expo
decodes the windows-1252 family through `decodeCp1252` (`isWindows1252Label`
names that family), and the server hands the label to its own decoder.

### the queue is a query, not a structure

Extension and Expo saves kick their own extraction, while the web app and Expo at
`all` use this loop for every pending link in scope — including a newly saved row,
cross-device pickups, and bulk imports (see _who extracts and what wakes it_).
There is still
**no separate queue object**: a client's extraction work loop is a query over
synced state:

- **title + image:** a link with no `extractions/` file (absence _is_ pending), or
  a `titleImage` facet whose `status` is `failed` and now past its backoff
  (`now >= extractedAt + backoff(attempts)`). A `permanent` facet is skipped;
  there's no lease to check. This is the only facet any drain works **on its own**.
- **the kept copies (read mode, screenshot, page copy):** never drained
  incidentally. Absence still means "not taken", but not "owed": a library where
  every link lacks a screenshot is the normal state, not a backlog. Each is taken
  on a gesture (the save that asked for it, a per-link action) or by an explicit,
  scoped bulk job that reuses this loop's cursor and the same pending test over
  its own facet — [link-extraction-keep.md](./link-extraction-keep.md), _when a
  copy is taken_.

The loop: **extract** → **write back** (the result _and_ bookkeeping into
`extractions/`, heavy bytes into `files/` — never `links/`, which the extractor
never touches) → all of it syncs as ordinary encrypted blobs through the existing
engine. There is no claim step — a rare double-extraction is
resolved by idempotency + file-level LWW, not prevented by a lease (see _the
extraction entity_). The **headless background** drain of this loop belongs to the
clients that can run against a queued URL with no live tab — the **Expo app**
(an alarm sweep) and, for `bracemark-web`/desktop, the **`bracemark-extractor`** server they
call; **`bracemark-web` itself drains in-page** (see _the web drains in-page_ below), and
the **extension does not run a background drain at all** (it's active-context only —
see _the extension is active-context only_), so its only role in this loop is the
**active-context** capture on a save. All run against the **same
contract** — the reason the schema (including the shared `backoff()` curve) lives in
`shared`.

**Cadence is backlog-driven, not a fixed tick.** First separate the two costs the
word "poll" hides: the **local queue scan** (querying synced Dexie state for
pending work) is **free** — run it on every wake; only the **network sync poll**
(`ops/list`, to _discover_ another device's changes) costs anything, and that's
what cadence sizes. Because the loop is a query, a client sizes that sync poll to
how much is pending: **idle (a long alarm — around an hour) when the query is
empty**, ramping up to work a backlog down when it isn't (a fresh import, a batch
of cross-device saves), then settling back. The idle interval is a **ceiling /
backstop, not a fixed tick** — an hour is fine because `title+image` back-fills and
nothing waits on it, but a backlog must _not_ wait an hour between chunks. This
replaces a fixed fast poll — a 1-minute alarm spends a request every minute to
almost always find nothing, the worst case for a single-user app whose data
changes a few times a day. An empty poll returning "nothing pending" is the
**intended** steady state, not waste. Pair it with cheap local wake triggers so
freshness doesn't wait on the long alarm — browser start, popup/icon open, and a save
performed _in_ the extension. A deferred content-script bridge could add a
**"sync now" nudge**, but it is not part of today's path (see _who extracts and
what wakes it_). **Don't reach for server push** for title+image: enrichment is
asynchronous and nothing blocks the save on it. (Push only becomes interesting if the
extension ever becomes the authoritative background worker for a facet — which the
active-page facets aren't.)

#### the web drains in-page, scoped to what's on screen

`bracemark-web` has **no background service worker** — its sync engine already runs
in-page, and so does its drain: the **`LinkPreviewsProvider`** (web-react), the
counterpart of the Expo alarm sweep and the extension's active-context role. Because
it's in-page it isn't alarm-paced; it's **`liveQuery`-reactive** — the pending query
re-runs on every store change (a save, an import, a cross-device link landing) and
wakes the drain, no fixed tick.

The cost shape is different enough from the headless clients to call out. Each
pending link is a **paid `bracemark-extractor` request** (HTML fetch + maybe an image
proxy), and an open tab can be **abandoned** — so the web drain must never bill the
server for work no one is watching. Three gates impose that, all of them UX/cost
**shaping on top of** the extractor's own non-negotiable per-IP caps (see _server
extraction_), never a substitute for them:

- **Visibility gate (automatic drain).** The _incidental_ drain runs only while the
  tab is **visible**; a hidden/backgrounded tab spends nothing on enrichment the user
  never asked for. **"Enrich all" is exempt** — it's explicit and finite (see below).
- **Displayed-scoped automatic drain.** The automatic drain works **only the pending
  subset of the links currently on screen** — the page the main pane has rendered,
  reported into the provider — not a blind walk of the whole library. So **work
  tracks attention**: a 30 000-link bulk import left in an open tab never enriches
  past what the user actually scrolled into view. This is still _the queue is a
  query_ — it's the **same `titleImage`-pending facet**, just queried over the
  displayed paths instead of the full library. A per-session **backstop cap** still
  trips for a user who deep-scrolls a huge library in one sitting, surfacing
  "enrich the rest?" rather than draining unbounded.
- **Explicit "enrich all".** Draining the **whole** library is a conscious,
  user-driven job — a full-library pending scan, lifted out of the displayed scope
  and the backstop cap. Unlike the automatic drain it **keeps running while the tab is
  hidden**, so the user clicks once and walks away instead of babysitting the tab. It
  isn't visibility-bounded because it's bounded by being **finite**: the cursor walk
  drains to the end of the library and then **ends the job** (it does _not_ stay armed
  to re-fire on later synced/imported links), with the extractor's per-IP caps as the
  hard floor; `pause()` stops it early. This is the **opt-in moment** a bulk import
  names ("enrich my whole library?" — see _imported links_), so the app **confirms at
  the button** ("Enrich all _X_ links?") and surfaces progress + controls rather than
  running behind the user's back.

On a **retryable** transport failure (a `429` from the extractor's per-IP cap, a
`5xx`, a network blip) the drain doesn't fail the job — it schedules a backed-off
**re-entry** into the loop (`scheduleRetry`). It deliberately does **not** use the
sync engine's `withRetry` wrapper (see [api-contracts.md](./api-contracts.md) —
_transport retry_): that blocks inline, but this loop must stay cancellable by
`pause()`, gated on tab visibility, and single-flighted — so it reuses the shared
retry _policy_ (`isRetryableTransportError` / `retryAfterMsOf` / `jitteredDelayMs`)
with its own _mechanism_. The scheduled re-wake is load-bearing for _enrich all_: a
failed batch writes no facets, so nothing else re-wakes the loop — the retry timer
is the only thing that resumes it after a `429`.

#### expo drains in the foreground — and never calls `bracemark-extractor`

`bracemark-expo` runs the same loop as the web drain above, with the platform swapped
in three places and one hard exclusion.

**It never calls `bracemark-extractor`.** Not "not yet" — permanently. The extractor
exists to buy back a capability its caller lacks, and expo lacks nothing here:
native HTTP has no CORS, so the app fetches the page's HTML and the og:image bytes
itself. Routing through the server would be a strict **downgrade on every axis** —
the result would land at `extractedBy: 'server'` (the floor of `tierOf`) written by
a client that can produce `expo:fg` (the ceiling); it would spend a paid,
rate-limited request on work the phone does for free; it would disclose the URL to
a party that would otherwise never see it; and it sits behind the
`entitlements.serverExtraction` plan gate, so free mobile users would get nothing
where on-device extraction serves everyone. So `serverExtraction` is **not an expo
setting**: expo round-trips it (`looseObject`) for the web clients that honor it
and never reads it, and never renders it — a toggle whose effect is invisible on
the device holding it is worse than no toggle. The one thing expo forgoes is
**bulk-import throughput** (a Worker fans out; a phone does not) — a speed
difference on a back-fill nothing waits on, not a missing capability.

**The gate is `deviceExtractionMode`, expo's own setting.** A synced account
preference beside `serverExtraction` in `settingsGeneralSchema` — and a **ladder**,
not a boolean, because the gestured/un-gestured split it encodes has three
positions worth naming rather than two:

| mode    | what this device fetches                                             |
| ------- | -------------------------------------------------------------------- |
| `off`   | nothing, ever — not even for a link saved right here                 |
| `saves` | **the default** — links saved on this device, and their favicons     |
| `all`   | also the residual: synced/imported links, and the host favicon guess |

`saves` is exactly where the old boolean's `false` sat and `all` where its `true`
did, so the only new behavior is `off` (_the stance_ — "needs no opt-in" is not
"cannot be declined"). It is **synced**, not device-local, because it's the same
account-level trust decision `serverExtraction` is ("my devices may fetch the pages
I save"), and a second phone should inherit it rather than re-ask; if a
metered-connection qualifier is ever wanted, that's a device-local companion (the
theme / links-layout sync-vs-device precedent), never a second copy of this
preference. Defaulting to `saves` is not the same as burying `all`: the app should
offer it at the first moment it means something — the links screen showing
un-previewed links — so the honest default costs one tap rather than a settings
expedition.

The persisted value is a free `z.string()` narrowed by `coerceDeviceExtractionMode`
at the read edge, like `linksLayout`/`sortOn` — so a mode a newer client invents
round-trips here instead of dropping the whole settings blob. The difference is
that this fallback has a **direction**: unknown coerces to `saves`, never up to
`all`, so a blob from the future can't become network activity nobody agreed to.
A stricter mode added later must therefore be one old clients coerce _down_ to.

**`fetchPreviewsNow` reads the mode from the store, at the gesture.** That same
fallback is why. The hook's value is a render's copy, and `useSettings` answers
`saves` until its read of the settings blob lands — so an `fetchPreviewsNow` captured
by such a render would fetch for an account set to `off`, and nothing would show
it: the fetch succeeds. `ShareBridge` can be holding exactly that closure when a
first sync ends. It hands over what waited in the render the gate opens, and a
bulk pull lets live reads re-run only on a flush every two seconds, so that
render may not have seen the settings blob the pull just stored. So the hook's
value is only the cheap exit, and the gate is one read of the settings row
inside the run, before any request leaves the device; a read that fails fetches
nothing. The opt-in the run passes down (`optedIn`) comes from the same read.
The un-gestured drain needs no such step: it is armed by `all`, and a render
still on the default can only leave it off.

**`expo:fg` is the tier that's built; `expo:bg` is the extra.** The foreground
drain is the direct analogue of the web provider — expo-react's
`contexts/link-previews-provider.tsx` over `lib/device-link-previews.ts`, with
`AppState === 'active'` in place of the visibility gate, FlashList's viewable rows
in place of the virtualizer window feeding `reportDisplayedLinkPaths`, and the same
explicit "Generate all" / `pause()` pair. ⚠ **The viewable rows become the drain's
page only once the list has held still for 250 ms** (an empty report, the pane
leaving, commits at once). FlashList reports on nearly every frame of a fling, and
each committed report re-rendered the provider deep under the router's navigators
and re-ran the wake read on the JS thread: 278 of 694 commits over eight swipes on
the iPhone simulator, measured 2026-12-10. The drain works the rows a reader stopped
on, so it gives up nothing. It covers save-time extraction,
cross-device back-fill of what the user is actually looking at, and the
whole-library job. Two honest platform notes on it. First, the gestured save gets
its own entry point, `fetchPreviewsNow(linkPaths)` — outside the queue, the budget and
the opt-in (the gestured/un-gestured split in _the stance_); the add screen calls
it after a create, and ShareBridge for what the share sheet saved — the links the
iOS outbox drain landed, and the ones the Android share activity handed off —
since a share-sheet save reaches the app only there. Second, web's "generate-all keeps
running while the tab is hidden" is **not literally available** on iOS: a
backgrounded app is suspended, so the drain isn't cancelled on background (a quick
app switch resumes from the in-memory cursor) but progress can't be promised. The
`expo:bg` sweep (`BGAppRefreshTask` / WorkManager) is a genuinely separate, weaker
thing — native task wiring, opportunistic windows, metadata-only — and is worth
building **after** the foreground drain, not instead of it.

**The gates stay; what they bound changes.** On web the three cost layers exist to
bound a **bill** — every pending link is a paid extractor request. Here every fetch
is free, so the same layers survive for different reasons: battery and cellular
data, politeness to the hosts being fetched (pace per-host; don't trip bot
protection), and not doing invisible work for an app the user backgrounded. Two
calibration consequences: "Generate all" needs **no cost confirmation** (nothing is
billed — it gets a button, a progress readout, and Pause, and says it uses the
connection), and the per-session auto backstop can sit looser than web's, since
overshooting spends the user's battery rather than the project's money. The
_settings section_ shape follows from the same swap: expo gets the section
bracemark-web's `_link-previews/link-previews-section.tsx` header anticipates being dropped —
same "Link previews" surface, but no plan gate and no upsell branch (on-device
extraction is free on every plan), no two-step confirm, and in place of a toggle it
renders `deviceExtractionMode` as three radios. The default is also **offered**
rather than buried: the links screen shows a one-time, dismissible banner when the
mode is still `saves` and links are actually waiting for a preview (the raw pending
count less what the save path is fetching right now, not the gated exact tally — the
banner exists to ask the question the gate would otherwise silence; see _the
links-page offer_). It arms on `saves` **specifically**, not on "anything
below `all`": `saves` is the default nobody chose, which is what an offer is for,
whereas `off` is a decision, and re-asking someone who picked "never contact these
sites" is nagging. The dismissal is device-local while the setting it offers is
synced, so a second phone still gets its one offer.

**Offline is the OS's call, never the batch's alone.** Every expo link is its own
fetch, so a rejected fetch cannot say whether the host is dead or the phone is.
`runDeviceTitleImageBatch` (`lib/device-link-previews.ts`) lets the batch decide
first — if any link in it got an HTTP response, the unanswered ones are dead
hosts and are recorded `failed` — and asks NetInfo only when NOTHING answered:
`isConnected === false` rethrows a `TypeError` so the drain backs off with no
backoff burned; connected records every link as a transient failure. Both
halves are load-bearing, and the second was once missing: the drain retries a
thrown step with its cursor unmoved, so a step of eight dead hosts in a row —
which an old bookmarks import easily holds — was retried forever, and Generate
all sat on Pause over "0 of N" with nothing logged. A captive network lands on
the recorded side, which costs each link one transient backoff step and never a
`permanent`. Web has no such branch: the extractor answers per URL
(`fetch_failed`), and only a failure of the extractor request itself is
wholesale. `EXTRACT-NATIVE-ALL-001` guards it end to end
([e2e.md](./e2e.md), _state today_).

⚠ **"The device that saved the link" describes the Expo DEFAULT, not the product.**
`all` is the position where a
device fetches pages for links it never saved — synced, imported, saved in the web
app — as they come into view, so a sentence scoped to the save is wrong in two
directions at once: it under-describes what leaves the phone (a privacy claim), and
it sells a paid server for work a free phone already does. Both halves had shipped.
The corrected set, which is also the list to re-read before adding another claim:
the store description and paid-plan card; /faq's `previews` and `no-title-image`;
/privacy's _Link previews_; the home page's screenshot caption, capture card,
Previews feature bullet, and trade-band Previews row; the /pricing previews pair;
/extractor's opening paragraph; the web links-page offer, settings pane, and
free-plan subscription line; and Expo's preview offer, settings pane, and
free-plan subscription line. The rule any of them can be rebuilt from:
**the extension attempts extraction on its successful saves; Expo covers its own
saves by default and displayed pending links at `all`; web covers displayed pending
links when server extraction is enabled; and Generate all is the explicit full scan**.
Wherever a surface says what covers imports and web saves, the phone at `all` is the
free answer beside the paid one. Nothing catches a regression: the copy type-checks,
lints, renders, and reads plausibly, which is how it survived the first public
stretch.

#### plain-HTTP links on a phone — https first, then stop asking

⚠ **A release build of bracemark-expo cannot make a plain-HTTP request.** Android
forbids cleartext traffic (only the debug manifest sets `usesCleartextTraffic`), and
iOS's App Transport Security refuses it (`NSAllowsArbitraryLoads` is false; only local
networking is excepted). The refusal happens on the device: no request leaves, and the
fetch fails like any network error, with nothing that says why. Until 2026-11-11 a link
saved as `http://` therefore got no title or preview on a phone and was recorded a
transient `failed` — retried up to daily, for good, under "Will retry". A debug build
reaches plain HTTP, which is why nothing on a developer's device showed it.

What the phone does instead (`lib/device-link-previews.ts`, expo-react):

- **`https://` first.** A plain-HTTP link with no explicit port (`httpsUpgradeOf`,
  `@stxapps/shared` url/url.ts) is fetched over `https://` first — page, preview image,
  and an article's images (`lib/reader-images.ts`) — and the capture screen's WebView
  loads the https twin first, falling back on a load error — and when the saved address
  fails too (on a release build, a plain-HTTP-only site always does), both of its
  actions go off and it says the page didn't load, rather than offering a tap that can
  only fail. Verified on a staging Android release build 2026-11-11. Most sites still saved as
  `http://` answer on `https://`, so this is what gets them a preview. If the https twin
  isn't the page, the saved address is tried, and its answer stands.
- **An https answer that isn't the page is not the link's verdict.** A 404 or a bot wall
  over `https://` is a different URL's answer; settled `permanent` it would stop every
  device, the server path included, from fetching the page the saved address names.
- **Then stop asking — on this device only.** A plain-HTTP link reached over neither,
  while the device is online, is tagged `reason: 'insecure-http'` on its **third**
  failure in a row (about an hour and a quarter up the backoff ladder — enough to rule
  out a site that was briefly down). The facet stays a transient `failed`: `permanent`
  is synced and would stop bracemark-web's server path too, and that path fetches plain
  HTTP fine — it is what fills these links in. So the tag is a note from the phone to
  itself (`INSECURE_HTTP_REASON`, shared sync/extraction.ts): expo's picks go through
  `isFacetEligibleOnPhone` (queries.ts), which skips it, and its Settings counts move it
  from "Will retry" to "Won't retry" through a second facet token beside `failed`
  (projection.ts) — whose line names the cause. Every other client reads an ordinary
  `failed`. A later success replaces the state and the tag with it; the capture screen's
  _Update preview_ is the manual route on a plan with `keptCopies`; on free, the editor's
  own title and image.
- **An insecure preview image settles title-only.** A plain-HTTP `og:image` reached over
  neither is `none`, not `transient`: the title already landed, and a retry would fail
  the same way.

Not done: allowing plain HTTP for page fetches (an Android network-security config that
keeps the api on TLS; an ATS exception on iOS, which Apple asks a reason for). The
upgrade covers most of what it would buy without widening what the app may fetch.

#### the links-page offer — same banner, two different asks

Both apps put a one-time, dismissible banner on the links screen, armed on nearly the
same condition (previews still off, undismissed here, and a pending count above zero,
from `readRawPendingTitleImageCount` — the over-count, since the exact tally is gated
on the very thing being asked about — and never over a locked list, where Main shows
the lock pane and a library-wide count is chrome for content the user can't see) and
retired by the same device-local flag
(`previewsPromptDismissed` in each app's `localSettings`, so a second browser or phone
still gets its one offer). What each banner OFFERS is not the same thing, and
bracemark-web's `_components/previews-prompt.tsx` is therefore a sibling of
bracemark-expo's, not a port of it:

- **expo** offers `deviceExtractionMode: 'all'` — free, on-device, no new party — so
  the banner flips it in place: one tap puts the count it just quoted in reach of the
  foreground drain, rather than sending the user on a settings expedition. It is
  explicit about HOW that backlog gets worked, though, because the drain it arms is the
  **displayed-scoped** one: the links fill in as they come into view, capped by
  `AUTO_BUDGET` per session, and "Generate all" in Settings → Link previews is what does
  the library in one go. That is the same truth-in-advertising point the Plus bullet
  below makes; the difference is that nothing here is billed, so the banner can flip the
  setting AND say what follows, where web's has to hand the user to the toggle instead.
- **bracemark-web, Plus/Pro** offers `serverExtraction`, which admits `bracemark-extractor`
  to the URLs it fetches. The banner **does not flip it**: the button goes to
  Settings → Link previews. Two reasons, and either alone is sufficient. Consent —
  a list-chrome button is a thinner surface than the toggle that names the service
  (this is the doc's _second, explicit opt-in_, not a default nobody chose). And
  truth in advertising — enabling the opt-in alone starts only the
  displayed-scoped auto drain, so the quoted N would barely move; the thing that
  clears it is "Generate all", which is confirm-gated **because each link is a paid
  request**, and that confirm belongs next to the toggle, not in a banner.
- **bracemark-web, free** can't take that opt-in at all (`serverExtraction` is a Plus
  entitlement), and free/web-only is exactly the population with the most
  un-previewed links — so hiding the banner there would hide it where it matters
  most, while making it a bare paywall would turn an honesty affordance into an
  upsell. It offers the **browser extension** instead: free, local, and the best
  extractor there is (_capability tiers_) — the same nudge _the web-only gap_ already
  calls the right answer for this user. The copy is explicit that installing it
  previews links **as you save them** rather than back-filling these, since it's
  active-context only; Plus is named once, second, as what does the back-fill.

**What the two banners COUNT parted company as well, and `fetchPreviewsNow` is why.** On
bracemark-web nothing extracts until the opt-in flips, so the raw count is a fair proxy
for "links waiting": a pending link stays pending until the user acts. On expo it is
not — the gestured path fetches a link saved on this device at `saves`, outside the
gate, so that link is raw-pending for the length of its own fetch (15s page + 20s image)
and then settles itself. Counting it put the banner on screen for a few seconds after
every save on a single-device account and then took it away again: an offer flashing in
and out, quoting a link `all` was never needed for. So expo renders the **residual** —
raw pending minus what the gestured path holds right now (`gesturedInFlightCount` on the
extraction context: counted from the paths handed to `fetchPreviewsNow`, incremented before
its first await so the window between the row landing and the claim is covered too),
required to hold for a short settle window so the order the live read and the context
update land in can't matter. What survives that subtraction is exactly the set `saves`
will never touch — synced from another device, saved on the web app, imported — which is
what the banner is offering to cover. bracemark-web needs none of it and keeps the raw
count.

An upgrade doesn't re-arm the banner (one flag, both variants). That's deliberate:
by the time someone has upgraded they have been through Settings, which is where the
durable surface lives.

### imported links: the bulk path

Bulk import (a `bookmarks.html` export, Pocket/Raindrop/Pinboard, …) is the one
workload _save-time extraction can't own_, and the reason the queue path above
isn't optional. An interactive save is one link, at human pace, on the client
with the most context; an import is the inverse on every axis:

- **volume** — hundreds to thousands at once, not one-at-a-time;
- **no active context** — no live tab per link, so screenshot/page-copy are out and
  title+image is **bg-fetch tier at best** (raw HTML), never active-page;
- **the importer is usually the web app** — a dropped export file — which can't
  `fetch` at all.

So imported links flow through the **queue, not the save-time path**, and they
need **no new structure**: an imported link is a `links/{id}.enc` with **no
`extractions/` file**, which _is_ the pending signal — the normal loop picks it
up, and the `attempts`-driven backoff (retry once `now >= extractedAt +
backoff(attempts)`) already gives retry pacing for free. The one thing the queue
does _not_ give for free here is cross-device dedup: with no claim lease, two
devices draining the same thousands both fetch them (idempotent, so still
correct, just wasteful). If that ever bites, **deterministic sharding** by `id`
hash divides the work with zero coordination — deferred, because the device the
import landed on usually drains it alone (see _the extraction entity_). A title
carried in the export lands as sticky **`customTitle`**, not as a provisional
`extraction.title`: the file can't say whether the user renamed the link, a
rename overwritten is gone for good, and the title it carries came from a live
tab or the source's own extractor — rarely worse than the bg-fetch tier this
path is limited to (see _manual overrides_). Extraction still
runs for every imported link: it is where the image comes from, and the
extracted title it writes underneath is what clearing `customTitle` falls back
to. The exception is a source that keeps the two halves apart — Brace.to, whose
export carries `custom.title` (what the user typed) beside
`extractedResult.title` (what its extractor found), so the two route to
`customTitle` and `extraction.title` respectively (see
[data-lifecycle.md](./data-lifecycle.md), _importing from Brace.to_). That is the
one case an import writes an `extractions/` file up front — the pending signal
then is the **absent `titleImage` facet**, not an absent file (the queue query
already keys on the facet).

**Imports are where `bracemark-extractor` stops being avoidable.** For a one-off web
save it's a nicety; for a bulk import, client-only draining is genuinely weak. A
web-only user gets thousands of bare URLs forever — and the **extension can't help
here at all**: it has no background bg-fetch, and opening its popup on an
already-saved imported link does not start extraction (see _the extension is
active-context only_). That leaves Expo's foreground drain at `all` (plus any
future, opportunistic `expo:bg` drain) or `bracemark-extractor`. A bulk import is
also the natural **opt-in moment** ("enrich my
whole library?" — in `bracemark-web` this is the explicit _enrich all_ drain, see _the
web drains in-page_). So the honest framing: _interactive saves justify **avoiding**
`bracemark-extractor`; imports justify **building** it_ — different workloads, different
answers.

The real concerns for the bulk path are throughput, not latency (enrichment
back-fills; the library is usable immediately):

- **batch and pace.** `bracemark-extractor` takes `POST { urls }` (plural) and
  IP-rate-limits — send chunks and respect backoff, never thousands of
  singletons. Same for an Expo background drain: pace per-host so one site isn't
  hammered (and bot-protection isn't tripped).
- **watch sync-op volume.** Each completion writes **one** `extractions/` blob
  (result + bookkeeping together — the writer-split removed the second, `links/`
  backfill write), so a 5 000-link import is ~5 000 writes through sync — still a
  burst, but half what the old layout cost.
- **progress is free** — "enriching 4 231 of 5 000…" is a count of links whose
  `extractions/` has no `done` `titleImage` facet, the same query the loop runs.
- **quality is upgradable.** Imports land at `server`/`bg-fetch` tier; opening the
  real page in the extension later upgrades to active-page via the existing tier
  rule. "Import cheap now, improve on first real visit" needs no new mechanism.

### everything is async; nothing blocks the save

The save path is unchanged: writing `links/{id}.enc` makes the link exist
**immediately** (see [local-first-sync.md](./local-first-sync.md) — _push_). All
extraction is **fire-and-forget after that** — the user never waits on a fetch or
a render, on any client. Results arrive later and the UI updates reactively when
the patched `extractions/` blob lands in Dexie (`liveQuery`); the join against the
unchanged `links/` row re-resolves the displayed title/image. This holds regardless
of tier: an active-tab capture and a background catch-up are both post-save, off the
critical path.

### what each client syncs — the extension is a selective-sync client

An extraction worker does **not** need the user's whole library, and the sync
engine already lets it opt out cheaply: `ops/list` returns **metadata only**
(`{ op, path, updatedAt }`), and **downloading a blob is per-path and
client-driven** (see [local-first-sync.md](./local-first-sync.md) — _a sync
cycle_). So a client chooses which namespaces it materializes, with **no new
endpoint and no server change** — it just pulls the op-list and skips the GETs for
prefixes it doesn't care about. This is the selective-sync flip the entity section
flags, realized at the namespace granularity rather than the facet one.

For an extension whose job is extraction + save, the minimum working set is:

- **eagerly: `links/` + `extractions/`.** Both are needed — and `extractions/`
  **alone is not enough**:
  - a freshly-saved link has **no** `extractions/` file (its absence _is_ the
    pending signal), so new work is only discoverable from the `links/` namespace.
    Note the subtlety: **discovering** pending work needs only the link **paths** —
    the set difference (all link ids _minus_ those carrying a `done`/`permanent`
    `titleImage` token), both sides keyed off the op-list + the `*itemFacetStatuses`
    index, a primary-key prefix scan with no blob. So _detection_ alone would let
    `links/` ride at the **metadata-only** disposition (path + `updatedAt`, blob
    deferred — the same `data: undefined` mode `files/` uses). What forces the
    **full** link blob is the next two bullets, not detection. (Note: for the
    _extension_ the URL inside `links/{id}.enc` is **not** an extraction input — it's
    active-context only, so it extracts the focused tab's live DOM, never a synced
    URL. The URL-from-blob need is real only for the bg-fetch clients that drain
    queued URLs headlessly — **Expo background / `bracemark-extractor`** — not for the
    extension);
  - the extension popup's **"is this tab already saved?" dedup** (`readLinkByUrl`)
    is an `itemUrl` index hit, and `itemUrl` is **projected only from the decrypted
    link blob** — so the popup needs `links/` blobs resident, not just paths;
  - write-back of `title`/`imageId` is a **read-merge-write of the `extractions/`
    blob** that must round-trip its unknown fields (the `looseObject` rule), so the
    current extraction blob (if any) has to be in hand — but the link blob is never
    rewritten.
    For 10 000 links this is ~2.5 MB (`links/`) + the `extractions/` set (now holds
    the titles/refs too, no longer tiny, but still small) — trivial. So we keep
    `links/` at **full download**, not metadata-only: the two-line saving isn't worth
    losing popup dedup. (The engine
    _does_ have a latent third disposition — `skip` / metadata-only / full, today
    selected by `pathFilter` + the hardcoded `isContentPath` `files/` rule; promoting
    a namespace to metadata-only is the knob to reach for **only** when a heavy
    namespace is genuinely never read by that client, which `links/` isn't here.)
- **lazily / never: `files/`.** Heavy content is on-demand for **every** client
  already; the extension fetches a `files/` blob only to **upgrade** an existing
  screenshot/page-copy, never routinely.
- **pulled for the popup UI, not for extraction: `settings/` `lists/` `tags/`.**
  None are extraction inputs — they ride along because the popup renders more than a
  headless extractor. `settings/` feeds the ThemeProvider (`useSettings()` →
  `readSettingsGeneral()` resolves the synced theme / links layout). `lists/` and
  `tags/` feed the save **Editor**'s list/tag pickers (the shared `ListSelect` /
  `TagsField`, whose options come from the local store via `useLists()` →
  `readLists()` and `useTags()` → `readTags()`) — without them the editor shows only
  the system lists and zero existing tags. These are the "if the extension grows a
  browse/library UI it'll want these too" namespaces, now realized: a UI decision,
  not an extraction requirement. All three are small blob sets, so the cost is
  negligible.
- **skip entirely: `pins/`** — a browse-only ordering concern the popup never reads,
  and not an extraction input.

The cursor still advances across **all** ops (it's the global high-water mark);
selective sync only changes which blobs get downloaded, not how the cursor moves.

### server extraction: a separate `bracemark-extractor`, anonymous

The escape hatch from _the stance_: a separate Worker on its own origin
(`extractor.bracemark.com`) that fetches a page for a client that can't, returns
plaintext to that client, and keeps nothing. It is the **second, explicit opt-in**
(`serverExtraction`), never the default, and only the web/desktop clients call it —
`bracemark-expo` never does (_expo drains in the foreground_). Its invariants
(anonymous, plaintext-return-only, stream-don't-store, never-log-the-URL, an honest
user agent with a public page behind it), the image proxy, the abuse caps and the
published constants that tie it to `/extractor` are
[link-extraction-server.md](./link-extraction-server.md).

### the web-only gap (a conscious stance)

A user on **`bracemark-web` only** — no browser extension, no phone — **and opted out of
server extraction** gets **no enrichment**: a saved link stays a bare URL with
whatever title they typed. Opted _in_, the web app orchestrates
`bracemark-extractor` for pending links as they appear on screen, including a
newly saved row, and **Generate all** covers the rest (see _who extracts and what
wakes it_); there is no gap. Opted out, the gap is the direct, intended consequence of
"clients do the work, the server stays blind." It is **not** a bug to paper over:

- it keeps the default maximally private (nothing fetches your URLs until you
  install a client that does it locally);
- it's a gentle nudge toward the extension, which is the best extractor anyway
  (active-tab DOM + screenshot) — and on a free account that nudge is the links
  page's own banner, which offers the extension rather than the opt-in this user
  can't take (_the links-page offer_);
- the link-editor popover's promise that "the title is back-filled later" simply
  doesn't apply to this user — they only ever have the title they entered.

For this user the escape hatch is the **server extraction** path — a separate
`bracemark-extractor` app on its own origin (see _server extraction_) — a separate,
explicit opt-in, never the default. The app itself is a committed build (it's how
web/desktop users get any enrichment at all now that the extension is
active-context only); the _gap_ is simply what remains for the user who declines
that opt-in.

### deferred / open

- **Re-extract / upgrade UX.** The derived tier (`tierOf(extractedBy)`) _enables_
  upgrading a low-tier result, but the trigger (automatic on a higher-tier sighting vs. a manual
  "re-extract" button) is an open product call.
- **expo beyond `titleImage`/foreground.** Two separate follow-ons to the
  foreground drain (_expo drains in the foreground_), neither blocking it: the
  **`expo:bg` sweep** (`BGAppRefreshTask` / WorkManager — best-effort, metadata
  only, and the one place per-host pacing really matters), and the app's
  **active-page facets** — read mode and screenshot off its own WebView and the
  iOS share extension's Safari preprocessing, which is what makes `expo:fg` a true
  peer of the extension's active tab rather than just a better-placed bg-fetch
  ([link-extraction-keep.md](./link-extraction-keep.md), _expo_).
- **Manual capture.** A user-facing "fetch metadata / capture now" action for
  links that auto-extraction missed (a `failed` link, or a web-only user who
  installs the extension later) — the loop already supports re-running; this just
  exposes a trigger.
- **Read mode, screenshot and page copy** — when each is captured, by which
  client, in what format, and what is deliberately not built yet:
  [link-extraction-keep.md](./link-extraction-keep.md), _deferred_. The server
  path's own open questions (non-HTML targets, `robots.txt` before read mode
  ships there) are [link-extraction-server.md](./link-extraction-server.md),
  _deferred / open_; favicon accuracy is
  [link-extraction-favicons.md](./link-extraction-favicons.md), _deferred_.

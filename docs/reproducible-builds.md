## reproducible builds

Whether anyone outside can check that what we serve was built from the public
source, which platforms that is worth doing on, what has to change in the build
to get there, and what we may say once it ships. Today the answer is "nobody
can", and every public surface says so.

Neighbours: [brand-assets.md](./brand-assets.md) (_the source — what we may
claim_: the claim boundary this doc would move, and the surfaces that carry it),
[hosting.md](./hosting.md) (_deploying the static sites_, _which commit is live_
and `/deploy.json`, _which build is in a store_), [offline-mode.md](./offline-mode.md)
(_which build is this page_: the `BUILD_ID` the update pill depends on),
[env-files.md](./env-files.md) (which env files are committed, so which inputs a
stranger has), [browser-extension.md](./browser-extension.md) (_releasing to the
stores_), [expo-build.md](./expo-build.md) (why the store apps are a different
problem).

> **STATUS — built, not yet passing everywhere, and not promised.** The check
> exists: `tools/scripts/verify-build.mjs`, run by
> `.github/workflows/verify-build.yml` ([how to run it](#checking-it-yourself)).
> Results so far, all from **one machine** (macOS), on 2026-12-16:
>
> - **Browser extension: passes.** The Chrome Web Store, Edge Add-ons and
>   Firefox Add-ons each serve a package that matches a rebuild at its tag
>   ([below](#bracemark-extension--it-already-matches-the-store)).
> - **Web app, two local builds: match.** Since Next's build ID now follows
>   `BUILD_ID` ([below](#bracemark-web--two-builds-now-match)), two production
>   builds with the same supplied `BUILD_ID` are byte-identical, 183 files,
>   `sw.js` included.
> - **Web app against the live site: fails, as expected, until the next
>   deploy.** The live deploy predates that change, so its Next build ID is
>   random. Every one of the 165 mismatches traces back to that ID and nothing
>   else ([below](#the-first-run-against-the-live-site)). The first production
>   deploy after the change is the first that can pass.
>
> Nothing has run on a second machine yet; the workflow's first run is that.
> `/security` says "We are not promising either one is coming", so ⚠ **nothing
> public changes until this ships**
> ([the claim](#the-claim--what-changes-when-it-ships)).

### what it proves, and what it doesn't

Three separate questions. Public source answers the first; reproducible builds
add the second; nothing here answers the third.

| question                                                   | today              | with reproducible builds          |
| ---------------------------------------------------------- | ------------------ | --------------------------------- |
| What does the code do?                                     | anyone can read it | same                              |
| Is what the host serves **now** built from commit X?       | nobody can check   | **anyone** can check, at any time |
| Was what **my browser** ran on a given load built from it? | nobody can check   | still nobody can check            |

Seen as threats, the second row is where the value is. Without it, a bad build
served to **everyone** cannot be detected from outside. That covers a
compromised deploy machine, a build step that injects code the repo does not
contain, an untracked file that leaked into a build, or a change someone was
made to ship. With it, **one** person running **one** command catches any of
those, and the deploy history makes it hard to do quietly for long.

What is left is a **targeted** attack: a different bundle served to one user, or
for one request. For a web app that is the server's ordinary power, since it
sends the code on every load that the worker doesn't answer, and
reproducible builds do nothing about it. It is a much smaller threat than the
one removed. It takes control of the serving path rather than just the build,
it is aimed rather than broadcast, and any user who happens to compare catches
it.

Also **not** covered:

- **A malicious dependency in `package-lock.json`.** It is in the source, so the
  build reproduces it faithfully. Reading the lockfile is the defence, not
  rebuilding.
- **The Workers** (bracemark-api, bracemark-extractor). Cloudflare does not
  expose a deployed script to the public, so there is nothing to compare
  against. The encryption design keeps the server out of what the claim is
  about, with one exception: `bracemark-extractor` receives plaintext URLs from
  anyone who turned `serverExtraction` on
  ([link-extraction.md](./link-extraction.md)). That exception stays a
  read-the-source claim.

### per platform — what it is worth, what it costs

| app                     | worth          | why                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ----------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **bracemark-extension** | **highest**    | The store serves one versioned package to everyone, so the per-user gap mostly closes. A staged rollout serves two versions at once, which is still two known packages. Compare after unpacking, minus the store's signature files: Chrome adds `_metadata/`, Firefox adds `META-INF/`. Firefox Add-ons already asks for source and build steps when a package is bundled; check what that review covers before relying on it. |
| **bracemark-web**       | **high**       | The web app is where key derivation and encryption run for most users, and "the server can serve different JS" is the standard objection to an encrypted web app. Most of the work is done ([below](#bracemark-web--two-builds-now-match)).                                                                                                                                                                                    |
| bracemark-site          | low, but cheap | The marketing site holds no keys and runs no crypto. It is the same Next static export, so once the web app reproduces it may come for free. Do it only if it does.                                                                                                                                                                                                                                                            |
| bracemark-expo, Android | low, costly    | Play App Signing re-signs the app, and Play builds per-device split APKs from the bundle, so the comparison is unzip-and-strip-signatures per split. The Hermes bytecode has to be deterministic too. Possible, not cheap.                                                                                                                                                                                                     |
| bracemark-expo, iOS     | not practical  | App Store binaries are encrypted per device, so a user has no bytes to compare without decrypting a jailbroken device's copy. Say so rather than leave it out.                                                                                                                                                                                                                                                                 |

So the claim, when it exists, is **per platform** and names the ones it does not
cover. "Our builds are reproducible", unqualified, would be false the first
time someone asked about the iPhone app.

### bracemark-web — two builds now match

The JS was already deterministic. Two strings were not:

- **Next's own build ID**, random per `next build`. On Next 16.5 it lands in
  every HTML file, in every RSC payload (the `.txt` files an in-app move
  fetches), and in a **folder name**: `_next/static/<id>/` holds
  `_buildManifest.js`, `_ssgManifest.js` and `_clientMiddlewareManifest.js`.
- **Our `BUILD_ID`**, which `next.config.js` mints from the build's start time,
  and which ends up in every document (`<html data-build>`) and in
  `/build.json`.

`sw.js` follows from both. Its precache list holds the `.txt` payloads'
revisions, `/build.json`'s, and the `_next/static/<id>/` URLs. It does not
precache the HTML.

An earlier measurement, on Next 16.1 and before any change, counted 16 differing
files out of 217. That count is out of date: 16.5 writes the ID into far more
files, and the export is smaller. What carries over is that every JS chunk
matched.

⚠ **Do not pin `BUILD_ID` to the commit.** It looks like the obvious fix, and
[hosting.md](./hosting.md#which-commit-is-live--deploy-tags) already rejected it.
`BUILD_ID` is what the update pill compares
([offline-mode.md](./offline-mode.md#which-build-is-this-page--one-stamp-two-places)).
A new value on every commit means a new worker and an "updated, reload" pill on
every deploy, including one that changed nothing in the app, such as a
docs-only commit. Nothing fails. Users just get told to reload for nothing, on
every release. The same goes for any id derived from the commit.

**The recommended approach: keep the id as it is, and let the verifier supply
it.** `BUILD_ID` is a label, not code. The live site already publishes it, at
`/build.json`. So the rebuild reads the live value and builds with it:

```bash
BUILD_ID="$(curl -s https://app.bracemark.com/build.json | jq -r .id)" \
  npx nx build @stxapps/bracemark-web --skip-nx-cache
```

Then the two random strings become one supplied one:

- **Next's build ID follows `BUILD_ID`.** `generateBuildId` in `next.config.js`
  returns the first 21 characters of the SHA-256 of `BUILD_ID`, in base64url.
  That was the single code change. It leaves the pill's behaviour exactly as it
  is, because the pill never read Next's id.
- ⚠ **Hashed, not `BUILD_ID` itself.** Next's ID becomes a folder name and a
  URL path, and `BUILD_ID` is an ISO timestamp. Its `:` is not portable in
  either, and a Windows checkout cannot even create the folder. Nothing would
  fail on a Mac or in the bucket, so the problem would surface only for a
  verifier on another OS.
- **`--skip-nx-cache` is required, both ways.** `BUILD_ID` is not an Nx input, so
  a cached build would replay whatever id it was built with. That is correct
  for deploys and wrong for a verification. The flag also keeps the
  verification out of the cache: Nx does not store a task's result when the
  flag is on. Without it, a rebuild with a supplied id would be cached under the
  same hash a deploy looks up, and a later deploy could replay that id.
- A supplied label is not a hole in the proof. It is inlined as a string into
  an attribute and a JSON field, and every byte of code around it is still
  compared. The same holds for its hash in Next's ID.

Read [offline-mode.md](./offline-mode.md) before touching `next.config.js`. The
`??=` there is load-bearing (static generation runs in worker processes that
must see the main process's id), and `generateBuildId` derives from the value
it settles on, so every worker computes the same Next ID.

### bracemark-extension — it already matches the store

Nothing had to change for this. WXT's output has no build id or timestamp in
it, so one clean build at the tag (`npm ci`, then `npx nx build` or
`build:firefox` with `--skip-nx-cache`) gives the same bytes as the build that
was uploaded. On 2026-12-16, all three stores were checked with
`tools/scripts/verify-build.mjs` (one machine, macOS): the Chrome Web Store,
Edge Add-ons and Firefox Add-ons each serve 1.3.2, and each package matched a
rebuild at its tag, 20 files of 20. What the script does, per store:

1. Download what the store serves. The Chrome Web Store and Edge Add-ons serve
   a CRX, a zip with a signed header in front, which the script strips. Firefox
   Add-ons names its current file in its public API, with a SHA-256 the script
   checks. The ids are read from `packages/shared/src/stores/listings.ts`.
2. Read `manifest.json`'s `version`, and rebuild at `<store>/<version>`. A store
   build is only ever compared with its own tag, and a version with no tag is a
   failure in itself. Edge has its own `edge/` tag but the Chrome build.
3. Compare both ways, file by file, since both sides are a whole package.

What is expected to differ, and nothing else:

- **The store's signature folder**, which only the live copy has: `_metadata/`
  from Chrome and Edge, `META-INF/` from Firefox.
- **`"update_url"` in `manifest.json`**, which Chrome and Edge add. The manifests
  are compared as parsed JSON with that key removed, not as bytes. Firefox adds
  nothing to its manifest, so there no key is ignored.

That makes this the strongest platform for the claim in the
[table above](#per-platform--what-it-is-worth-what-it-costs), and close to the
cheapest. What is still missing is the second machine, which the first
scheduled run of the workflow is ([keeping it true](#keeping-it-true)).

### what a stranger needs to rebuild

- **The commit.** `/deploy.json` names it (`commit`, `dirty`). It is
  self-reported, which is fine here: the comparison is what checks it. A
  `dirty: true` deploy cannot be reproduced by anyone, by definition, and
  production refuses one without `--allow-dirty`.
- **The lockfile**, which is committed, and `npm ci`, not `npm install`.
- **The env files.** bracemark-web's `.env.production` and `.env.staging` are
  committed, and so are the browser extension's ([env-files.md](./env-files.md)).
  A gitignored `.env*.local` present on the deploy machine is also loaded by
  Next and WXT. The dirty-tree check cannot see it
  ([hosting.md](./hosting.md#which-commit-is-live--deploy-tags): "ignored files
  are outside the check"). A reproducible-build check **does** catch it, because
  the stranger's build lacks it and differs. That is a side benefit worth
  having on its own. ⚠ It holds only for a build somewhere the file is not: a
  stranger's machine, the CI runner, or a fresh `git worktree`. A rebuild in the
  deploy machine's own checkout loads the same file, matches, and catches
  nothing. So the script always builds in a new worktree, and in a scrubbed
  environment: no `NEXT_*`, `WXT_*`, `VITE_*`, `NX_*`, `BRACEMARK_*`, `NODE_ENV`
  or `CI` from the caller's shell, which a deploy's build would also pick up.
- **A Node version.** `.nvmrc` pins the exact one, which the deploys use, the
  workflow sets up, and the script warns about when the commit it builds pins
  another. Whether a different Node or npm changes the output is unmeasured. ⚠
  Bump `.nvmrc` when the deploy machine's Node moves, or every check compares
  builds from two Nodes. The root `package.json`'s `engines` (`>=24.0.0`) is
  the floor for development, a different thing.
- **An OS.** Unmeasured too. The deploys run on macOS, and a verifier is as
  likely to be on Linux. Absolute paths, file-ordering and line endings are the
  usual suspects.

### comparing against the live site

- **Walk the rebuild and fetch each file from the live host, not the reverse.**
  The bucket keeps old `_next/` chunks on purpose, because old tabs need them
  ([hosting.md](./hosting.md), _deploying the static sites_). Live has more
  files than any one build, and that is not a mismatch.
- **Exclude `deploy.json`**, which the deploy script writes and no build
  produces.
- **Map each file to the URL a browser would use.** The clean-URL CloudFront
  function (`tools/cloudfront/rewrite-url.js`) rewrites `/support` to the key
  `support.html` and canonicalizes with a 301, so a `.html` path may redirect
  rather than return the file. Also request no compression, or decompress
  before comparing.
- **Compare against the matching tier.** Each tier is built separately, with its
  origins inlined, so a staging rebuild never matches production.
- **Report per file**, with a diff for the ones that differ. "165 files differ"
  is useless to a stranger. "This file differs at byte 19, and here are the
  bytes around it on each side" is something they can judge for themselves.
  The script prints that for every file, and `--report <dir>` keeps both copies.

#### the first run against the live site

On 2026-12-16 the script rebuilt the commit production named
(`web/20261211-113336`, on Next 16.1, before Next's ID followed `BUILD_ID`) and
compared all 250 files with `app.bracemark.com`. 85 matched and 165 did not.
Every mismatch traced back to Next's random build ID:

- **161 files** became identical once the live ID was swapped for the
  rebuild's: every HTML file and every RSC payload.
- **3 files** answered 404, because they sit in `_next/static/<id>/` and the
  rebuild's ID names another folder.
- **`sw.js`.** Its precache list holds the same 223 entries on both sides. The
  revisions that differ are exactly those of files that carry the ID, and the
  entries come in another order, because they are globbed in path order and the
  ID is part of the path. The rest of the script differs only in the
  minifier's choice of short names. Those names follow character frequencies,
  and the list it inlines shifts them.

So apart from the one string the change now fixes, production was already a
faithful build of its commit.

### checking it yourself

From a clone of the public repo, on the Node that `.nvmrc` names:

```bash
node tools/scripts/verify-build.mjs web                    # app.bracemark.com
node tools/scripts/verify-build.mjs chrome edge firefox    # the browser extension in each store
```

`npm run verify:build -- web` is the same. It needs `git` and network access,
and nothing installed in the clone. It builds in a new worktree of its own and
removes it afterwards (`--keep` leaves it). It exits 0 when every file matches
and 1 when anything differs, and prints each difference. `--report <dir>` also
writes both copies of every differing file. `--tier staging` checks the staging
web app instead.

### keeping it true

Determinism regresses **silently**. A dependency bump, a new plugin or a
`Date.now()` in a build script breaks it, and no lint rule, type error or test
notices. A one-off measurement is worth nothing a month later. So:

- **Run the comparison after every production deploy, in GitHub Actions**
  (`.github/workflows/verify-build.yml`). The
  deploy stays on the deploy machine, exactly as today. It ends by pushing a
  `web/<date>-<time>` tag ([hosting.md](./hosting.md#which-commit-is-live--deploy-tags)).
  On a normal run that push comes last, after the invalidation has completed
  and the new `sw.js` is published. With `--no-invalidate` or `--no-wait` the
  tag is pushed anyway, with `sw.js` still the previous build's and the edge
  possibly stale. A check run then is expected to go red: finish the deploy,
  then re-run the check. A workflow triggered by that tag push runs the
  comparison:
  1. Read the live `/deploy.json`. If its `commit` is not the tag's commit, a
     later deploy has already replaced this one. Report that and stop, since that
     deploy's own tag runs its own check.
  2. Check out the commit, set up Node from `.nvmrc`, and run `npm ci`.
  3. Read the live `/build.json` and build with
     `BUILD_ID=<that> npx nx build @stxapps/bracemark-web --skip-nx-cache`.
  4. Compare against the live host as described in
     [the section above](#comparing-against-the-live-site). Fail the job on any
     mismatch, with the per-file report in its log, and both copies of each
     differing file as a downloadable artifact.
  5. Read `/deploy.json` again. If a deploy landed during the check, the
     comparison means nothing in either direction. Report that and stop.
- **Run it daily too, for the web app and the browser extension in every
  store.** A store tag is pushed when a build is **submitted**, not when the
  store starts serving it
  ([hosting.md](./hosting.md#which-build-is-in-a-store--store-tags)). So no tag
  push marks the moment a store build goes live, and the store checks run on a
  schedule instead. Each compares whatever version that store serves now
  against that version's tag. The daily web run also catches anything that
  changes the bucket between deploys.
- **That one workflow is also the second machine.** The runner is Linux, with
  the Node from `.nvmrc`, and with none of the deploy machine's gitignored files.
  So its first run is the cross-machine measurement, the `.env*.local` check
  ([above](#what-a-stranger-needs-to-rebuild)) and the post-deploy check, all at
  once. If that first run differs, the cause is OS or Node drift, and fixing it
  is the work. Re-run it by hand (`workflow_dispatch`) on each Node, Next, Vite
  or WXT major ([dependency-upgrades.md](./dependency-upgrades.md)).
- **The comparison is one script, and the workflow only calls it.** A stranger
  runs the same script on their own machine with the same arguments, so the
  workflow file doubles as the instructions. Keep everything that matters in
  the script, not in workflow YAML a stranger would have to translate.
- **What a red run means.** A mismatch says the claim is false for that deploy.
  Usual causes: something in the build stopped being deterministic, or a
  gitignored file leaked into the deploy machine's build. A third is a deploy run
  with `--skip-build`, whose `out/` may come from another tree than the commit
  `/deploy.json` names. In each case the check is doing its job.
- **The check run by us is the floor, not the proof.** A workflow in our own
  repo is still us. Its value is that it catches our drift on a clean machine
  and leaves a public log. The public value comes only from someone else being
  able to run it, so the script and its instructions are part of the feature,
  not a follow-up.

### the claim — what changes when it ships

⚠ **Announce nothing before it ships.** `/security` says "We are not promising
either one is coming", and its source comment rules out "yet" or "coming soon"
on that paragraph. A roadmap line here would be a promise the page explicitly
refuses to make.

**When it ships, what may be said** is the second row of the table, per
platform: anyone can check that the files `app.bracemark.com` serves are built
from a named commit, and here is how. **What still may not be said:**
"verify what you are running", or anything implying that a given page load was
checked. The per-user gap remains, and the copy has to state it, the same way
it states the current gap today. The words _verifiable_ and _transparent_ stay
out, for the reason [brand-assets.md](./brand-assets.md) gives.

**The surfaces that change together**, because the boundary has to read the same
everywhere ([brand-assets.md](./brand-assets.md), _the source — what we may
claim_, whose claim-boundary paragraph is the first thing to rewrite):

- `/security`, _What this page does not prove_
- `/about`, _See for yourself_
- `/faq`, `source` (`src/content/faq.tsx`)
- `/privacy`, _Security_
- the landing page's _If we disappear_ band. Its copy makes no verification
  claim, but its source comment states the boundary, so it moves with it.
- the repo's `README.md` and `SECURITY.md`, which both state the gap

⚠ **Open copy inconsistency, today.** `/privacy` ("reproducible builds we do not
publish yet"), `/faq` `source` ("we don't publish them yet") and `README.md`
("we don't publish them yet") all say **"yet"**. `/security` says we are not promising it is coming. The two can't
both be the stance. Settle it in [brand-assets.md](./brand-assets.md) first,
then make the surfaces agree. It stands whether or not this work goes ahead.

### plan

In order of value per effort. Each step is useful even if the next never
happens.

1. **bracemark-web, one machine — done (2026-12-16).** `generateBuildId` derives
   from `BUILD_ID`, and two production builds with the same supplied id are
   byte-identical, `sw.js` included, on Next 16.5
   ([above](#bracemark-web--two-builds-now-match)).
2. **The compare script — done (2026-12-16).** `tools/scripts/verify-build.mjs`,
   run by hand against production from a fresh worktree. It fails only on
   Next's random ID, which step 1 removes
   ([above](#the-first-run-against-the-live-site)).
3. **The workflow and an exact Node — written, not yet run.** `.nvmrc` pins
   24.23.0, and `.github/workflows/verify-build.yml` runs the script on each
   `web/*` tag and daily ([keeping it true](#keeping-it-true)). It runs once it
   is pushed. Its first runs are the cross-machine measurement.
4. **bracemark-extension — done on one machine (2026-12-16).** The Chrome Web
   Store, Edge Add-ons and Firefox Add-ons each match a rebuild at their tag
   ([above](#bracemark-extension--it-already-matches-the-store)). The daily run
   keeps checking.
5. **Next: a production deploy of the web app**, so that what is live has
   Next's ID following `BUILD_ID`. Then confirm that the tag-push run and a
   daily run both pass, for every target, on Linux. Until both have, there is
   no second machine behind any of this.
6. **Then the claim**, per platform, on every surface at once.
7. **Android and iOS:** not planned. Name them in the claim as not covered.

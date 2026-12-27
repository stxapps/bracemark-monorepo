## architecture

Living reference for how the workspace is organized: what each app and package
is, the dependency rules between them and how they're enforced, which manifest
declares which dependency version, and how the source is resolved and bundled.

**This file is not the doc index.** The routing table — which of the ~20 files
in `docs/` covers which subject — lives in the workspace `CLAUDE.md`, so it sits
in context from the start of a session instead of at the top of a long file you
have to already be reading. Sections below link to their neighbours directly;
the ones that come up most from here are [setup.md](./setup.md) (the one-time
scaffold commands), [expo-dependencies.md](./expo-dependencies.md) and
[expo-build.md](./expo-build.md) (how bracemark-expo's dependencies are wired, and
how it's built), and [hosting.md](./hosting.md) (which host each app answers).

### apps

**Naming — never write "extension" bare.** Two unrelated things here are
extensions: the **browser extension** (`bracemark-extension`, wxt —
[browser-extension.md](./browser-extension.md)) and the iOS **share extension**
(a target inside `bracemark-expo` — [share-sheet.md](./share-sheet.md)). Qualify
which one on first mention; bare "extension" is fine afterwards inside a doc
that only discusses one of them (share-sheet.md does exactly this). Say
**"browser extension"**, never "web extension" — `web` is already taken by
bracemark-web, the `web-*` packages, and `platform:web` (which covers
bracemark-extension too), and `web/extension` is established shorthand for bracemark-web
_vs._ bracemark-extension. Apple calls a browser extension in Safari a "Safari web
extension"; here it is **the browser extension's Safari build**, because it is the
same wxt code, not a third extension.

**Naming — `bracemark-web` and `bracemark-site` are different properties, not two
words for the same one.** `web` / `expo` / `extension` sit on the **platform**
axis: three builds of one product, the thing a signed-in user works in.
`bracemark-site` is not on that axis at all — it is the public `bracemark.com`
property (landing, docs, blog, legal), which nobody signs into. In prose, write
**"the marketing site"** on first mention; "the site" is fine afterwards inside a
passage that only discusses one of them. The split is enforced by more than
convention: the site has no auth stack, no data layer, and its own origin (see
[hosting.md](./hosting.md#the-hosts) — _the hosts_).

- **bracemark-web** — Next.js web app, served at `app.bracemark.com`. Its `/`
  is a bare redirect (`/links` or `/sign-in`, whichever the session says); the
  public landing that used to live there is now bracemark-site's. Traffic goes
  the other way too: a deliberate sign-out (and account deletion) leaves this
  origin for the apex landing page, since what's left after the session ends is
  a marketing surface, not an app one (`AuthGuard`, `NEXT_PUBLIC_SITE_URL`) —
  **except from an installed PWA**, whose manifest scope is `/` on `app.*`.
  Leaving the origin from a standalone window doesn't navigate the window, it
  hands the user to the platform's in-app browser and strands them outside the
  app; a site → app bounce can't undo that, so an installed sign-out stays here
  on `/sign-in` (`AuthGuard`'s `isInstalled`).
- **bracemark-site** — Next.js marketing site, served at the apex
  `bracemark.com`: the landing page, `/link-saver`, `/pricing`, `/about`, `/docs`, `/blog`,
  `/tools/bookmark-converter`,
  `/terms`, `/privacy`, `/support`, `/contact`, `/delete-account` (the URL
  Play's Data safety form asks for). Static export like bracemark-web, and
  deliberately **thin** — it depends on `@stxapps/shared` and `@stxapps/web-ui`
  and nothing else, so no auth stack, no Dexie, no crypto ships to the apex
  (its MDX compiler is build-time only — _the marketing site's `/docs`_, below). It
  links to bracemark-web across origins (`NEXT_PUBLIC_APP_URL`) rather than
  rendering any signed-in UI. What it shares with the app it shares through
  `shared` — the store-listing URLs (`stores/listings.ts`) are the first
  instance, and the plan/price table (`iap/plans.ts`) is the one that matters
  most: a marketing pricing page that hand-copies quotas is the classic drift.
  It also calls `bracemark-api` for public data (stats, health), which is why the
  apex is a real CORS origin and not a redirect-only host.

The marketing site's bookmark converter is a client component inside a static
page. It reads supported bookmark exports in a browser worker and uses pure
code in `@stxapps/shared` to inspect and serialize HTML, CSV, and URL text.
ZIP decoding stays at the site boundary, using native streams from zip.js. It does
not import the signed-in web app's data layer or send file content to an API. The
shared conversion checks its output by parsing it again before a download is
offered; the page lists skipped rows, metadata the output cannot hold, and
fields a destination browser may ignore. Both file bytes and row count are
bounded; the worker is terminated if conversion takes too long.

- **bracemark-extension** — browser extension (wxt)
- **bracemark-api** — backend API (hand-written, not nx-generated)
- **bracemark-extractor** — Cloudflare Workers + hono server that fetches
  link metadata (title/image; read-mode deferred) for clients that can't reach the
  URL themselves (`bracemark-web`, including its bulk imports). A separately installed
  browser extension does not receive or extract saves made through the web app. Its **own app on
  its own origin** `extractor.bracemark.com`, **separate from `bracemark-api`** (the blind sync
  broker) so that "`api.bracemark.com` never sees your library in plaintext" stays
  code-provable —
  the extractor is the one component that fetches arbitrary user URLs. A pure
  function (returns plaintext, holds no key, persists nothing — no D1/R2/DO
  bindings, only CORS config + rate limiters), anonymous, off-by-default and opt-in.
  Not "someday": the design **needs** it now that the browser extension is
  active-context only (no background bg-fetch), so web/desktop users have no
  other bulk-enrichment path. Two endpoints, contract-typed in `@stxapps/shared` (`extract/endpoints.ts`):
  `POST /v1/extract` (per-URL `{ title, image }` metadata) and `POST /v1/fetch-image`
  (a stateless, stream-don't-store image proxy). All arbitrary-URL fetches go through
  one `safeFetch` choke point — SSRF guard re-validated on every redirect hop,
  per-response byte ceiling, timeout, content-type allowlist. See
  [link-extraction-server.md](./link-extraction-server.md).
- **bracemark-expo** — Expo mobile app. The crypto/account layer is
  `@stxapps/expo-crypto` below; the RN-specific React logic — including the
  local-first data layer (write edge, sync engine, and read edge) — lives in
  `@stxapps/expo-react` below.
  The client stack mirrors the web apps with the RN equivalents: **expo-router**
  for file-based routing (routes in `src/app/`, the analogue of bracemark-web's
  Next.js App Router — the same `(app)`/`(auth)` route groups and
  `layout`→`_layout`, `page`→`index` renames; entry is `expo-router/entry`, not
  a hand-written `registerRootComponent`. One divergence: expo-router has **no**
  `_`-private-folder convention, so unlike bracemark-web's colocated
  `_components`/`_panes`, screen code lives **outside** `src/app/` in
  `src/components`/`src/features` — every file under the app root is a route.
  See expo-dependencies.md — _expo-router_), **Uniwind**
  for Tailwind classes (styling — a Metro-plugin, Tailwind **v4** CSS-first
  binding; see the version note below), **react-native-reusables** for
  shadcn-style components (copied into the app like shadcn on web — into
  `src/components/ui/`, by hand from the Uniwind registry variant, since its
  CLI needs tsconfig path aliases this app doesn't have; see expo-dependencies.md — there
  is no `expo-ui` package: with a single expo app, components live in the app
  until a second expo surface exists), **expo-sqlite + drizzle**
  as the Dexie analogue (drizzle's `useLiveQuery` ≈ Dexie `liveQuery`),
  **expo-file-system** for decrypted file blobs (see `expo-crypto`),
  **FlashList** in place of TanStack Virtual, and the same TanStack Query /
  react-hook-form / zod as web (TanStack Query's online/focus detection is
  browser-only, so `expo-react`'s `useQueryManagers` rewires it to
  NetInfo/AppState). Styling is now **Tailwind v4 across the whole workspace**:
  Uniwind requires Tailwind v4 (unlike NativeWind v4, which pinned Tailwind v3
  and forced a version split), so every Tailwind consumer — bracemark-expo plus
  each web project (`bracemark-web`, `bracemark-extension`, `web-ui`) — pins
  `tailwindcss@^4.x` itself; there is no root `overrides` split anymore
  (see expo-dependencies.md — _uniwind_).
- **bracemark-macos** — the Mac app, a native Xcode project (SwiftUI, no
  JavaScript of its own). Safari takes a browser extension only inside an app,
  a macOS or iOS app that carries it as a target, so this is that app: one
  window that says whether the extension is on and opens Safari's settings, and
  a "Bracemark Extension" target that carries `bracemark-extension`'s Safari
  build. The extension's code stays in `bracemark-extension` (`wxt build -b
safari`); `tools/scripts/macos-app.sh` builds it through Nx and copies it in,
  and the Xcode target copies that folder into the appex. It is named for the
  platform, not for Safari, because the same app can grow into a full Mac app.
  `bracemark-desktop` stays free for a cross-platform app downloaded outside the
  stores (Electron, say), which can't easily carry a Safari extension anyway.
  Its bundle id is `com.bracemark.app`, bracemark-expo's, so it joins the iOS
  app's App Store record as its macOS app (universal purchase). Safari on iPhone
  and iPad is not here: it would be a target inside `bracemark-expo`, beside the
  share extension, not a second iOS app. How it is built, what Safari needed, and
  how to drive it: [browser-extension.md](./browser-extension.md), _Safari_.

A separate **bracemark-docs** app was planned here once. It's gone:
`bracemark-site` owns `/docs` as a path on the apex, so the docs accrue SEO
authority to the one domain instead of a second host — how it is built is the
next section.

### the marketing site's `/docs`

The maintained knowledge base: task guides using the labels the apps actually
print, concept explanations, and factual comparisons. `/faq` gives short answers;
`/security`, `/extractor` and `/delete-account` present the main product
explanations. A FAQ answer that needs more detail links to a docs page, and docs
pages link to the relevant product page without repeating its pitch. Comparison
pages need explicit criteria, sources and a review date so their facts stay
current.

| piece                               | what it is                                                                                                                                                                                                        |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/content/docs/index.ts`         | the manifest — groups, reading order, and each page's slug, title and description (the meta description, printed as the lede)                                                                                     |
| `src/content/docs/<slug>.mdx`       | the prose, starting at `##` — the page prints its own `<h1>` from the manifest                                                                                                                                    |
| `src/app/docs/[slug]/page.tsx`      | the one route; `generateStaticParams` from the manifest, `dynamicParams = false`                                                                                                                                  |
| `src/lib/mdx/load.ts`               | reads the file and compiles it with `@mdx-js/mdx` at build time                                                                                                                                                   |
| `src/lib/mdx/headings.ts`           | the heading-id rule and the rehype plugin that stamps it — the "On this page" column                                                                                                                              |
| `src/components/mdx-components.tsx` | everything a page may use beyond Markdown: `<AppLink path=…>`, `<StoreLink store=…>`, `<FreeLinks />`, `<DemoClip />`, `<Figure name=…>`, `<Chart name=…>`, `<SignaturePanel />`, and on-site links via next/link |
| `src/content/figures.ts`            | the pictures `<Figure>` may show — each one's files (`public/figures/`), size, alt text and caption                                                                                                               |
| `src/content/charts.ts`             | the charts `<Chart>` may draw — each one's readings, axis, alt text and caption; `components/line-chart.tsx` draws them                                                                                           |
| `.mdx-prose` (`globals.css`)        | the styling, as `.legal-prose` does for /terms and /privacy — so a page stays plain Markdown; a table scrolls in `.mdx-table` and a fenced code block in `.mdx-code`, so neither can widen a phone's page         |

The last six rows are shared with `/blog` (next section), which is why they are
named for MDX rather than for docs; what only docs uses — `components/docs-nav.tsx`
— stays named for it.

**We compile the MDX; `@next/mdx` doesn't.** Next 16 builds with Turbopack, which
accepts remark/rehype plugins only as serializable strings, and the heading plugin
is a function that hands its results back through a closure. Compiling in
`load.ts` keeps plugins as plain functions and `next.config.js` untouched. It all
runs during `next build` under `output: 'export'`: `@mdx-js/mdx` and `remark-gfm`
are build-time dependencies of the site, the pages ship as HTML with no MDX
runtime, and the `new Function` that `evaluate` uses never reaches a browser or
the apex CSP. That is why adding them doesn't break the site's "thin" rule above,
which is about what ships to the apex.

**The manifest is an import, not a folder walk**, for `sitemap.ts`'s reason: that
module runs from Next's build output, where the source tree isn't. So the sitemap,
the static params, the sidebar and prev/next all read one list, and
`src/content/docs/docs.spec.ts` holds the manifest and the folder to each other.
The docs index and each page also set their own canonical URL and social preview
metadata; each article's title and description come from that same manifest.
Every page on the site builds both through one function, `pageMetadata` in
`src/lib/metadata.ts` ([hosting.md](./hosting.md#sitemapxml-and-json-ld)).

**A page imports nothing.** Numbers come from `@stxapps/shared` through the
component map (`<FreeLinks />` reads the plan table, never a typed 200), a store
listing through `<StoreLink>` (shared's `stores/listings.ts`, the same URLs as the
landing page's badges), and a link into the app goes through `<AppLink>`, because
the app's origin differs per tier and a cross-origin link must not be a next/link ([hosting.md](./hosting.md),
_crossing an origin_). A tag not in the map fails the build.

⚠ **MDX is outside every checker the rest of the site has** — ESLint, prettier and
`tsc` never read it, so the workspace's `’` and `“ ”` rule
([brand-assets.md](./brand-assets.md), _the mechanics_) and every link are
unguarded unless `docs.spec.ts` checks them. It does, reading the MDX as text:
no imports or exports, only mapped components, no `# ` heading, typographic quotes
in prose, and every `/docs/…#anchor`, `/faq#id` and site path resolving. Reading
as text rather than compiling is forced — `@mdx-js/mdx` and the unified stack are
ESM-only and dozens of packages deep for jest — and it is only sound while
**headings are plain text** (no code, emphasis, links or JSX), so a heading's id is
computable from its source line. The spec holds that too. What it can't check is
the copy itself: run each page through the `brand-review` skill, and write the
steps from the UI strings, click for web and tap for the apps.

**A figure is one surface at the size the app draws it, and most pages have
none.** A docs picture is read for its labels, and a "how do I…" page is mostly
read on a phone: a capture of the whole app lands in a 358px column at a quarter
of its size, showing that a screen exists and none of what it says. So a figure
is a panel, a popup or a sheet — a few hundred CSS px wide — shown at that width
and never wider, and its files are that width at each pixel density
(`<name>-<width>.webp`, cut by hand with `tools/scripts/make-image-variants.sh`
and committed, like the landing page's). A page earns one where the reader has to
recognise a control the prose can only name — a form with a dozen fields, a mode,
a state — and not where the page states a rule, or where the screen belongs to
somebody else's product (the "Move from…" pages: their menus change without
telling us, and those pages link the vendor's own instructions).

Each is drawn with a hairline ring at the radius the app's own panels have. An
entry's `edge` is for the two captures that is wrong for: `dialog`, the same ring
at a dialog's larger radius, and `own`, no ring, for a row or box cut out at a
border it already carries.

**A drawing the site already makes is embedded, not photographed.**
`<SignaturePanel />` on the encryption page is the landing page's own hero panel
(`components/hero-panel.tsx`) — the same component, so it is type a screen reader
reads and it cannot fall behind the strings it is set in. A component embedded
in a page wears `.mdx-embed`, which hands back what `.mdx-prose` would otherwise
push into it: the paragraph margin, the muted ink and the prose leading.

Everything about a figure except where it goes is its entry in
`content/figures.ts` — a page writes `<Figure name="advanced-search" />` and
nothing else — so the alt text and the caption are in a file ESLint reads.
`content/figures.spec.ts` holds that list to `public/figures/` in both
directions and to each file's pixel size, and to the pages: a figure no page
shows, or a page naming a figure that does not exist, fails there.

**A chart is drawn, not pictured.** `<Chart name="share-sheet-memory" />` draws
the entry in `content/charts.ts` at build time: the lines as an SVG stretched to
the plot, and every label, dot and axis number as HTML type, so a phone column
reads the same 12px labels a desktop does, and no script ships. It plots only
readings a run printed, never points filled in between two ends, and the page
that shows it must state every one of them: `content/charts.spec.ts` looks for
each series in the page's prose as the page writes a list ("124, 196, 268, 340,
and 411"), so the chart and the post can't disagree. Emphasis, not two hues:
the series the chart is about wears `--color-signal`, the other is grey context,
and each is named at its line's end. The grey is under 3:1 on white, so those
end labels are what make it legal; the header of `charts.ts` has the check.

⚠ **Nothing holds a figure to the product.** A capture of a panel that has since
gained a field renders exactly as well as a current one, and these are not
stamped in `assets.stamp.json` — they draw no tagline and no caption for
`check:assets` to compare. Each entry names the `e2e/shot` scene that takes it
([e2e.md](./e2e.md), _the published screenshots_); re-taking one is a line on the
regenerate list in [brand-visuals.md](./brand-visuals.md), _the generated pictures_.
The alt text describes the capture state by state, so it is re-read against
every re-take.

### the marketing site's `/blog`

Dated product news and first-hand notes live at `/blog`; task instructions and
current reference facts stay in `/docs`. Each post is an MDX file under
`src/content/blog/`, compiled by the same build-only loader as docs. The typed
blog manifest supplies slugs, titles, summaries, and publication/update times to
the index, static article paths, metadata, sitemap, and RSS feed. An article's
visible date, `BlogPosting` JSON-LD, and feed date therefore come from one value.
The article page reuses the docs component map and prose rules, without the docs
sidebar, and sets them a step larger in a narrower column: `.blog-prose` on top
of `.mdx-prose` (17/18px in `--color-prose`, against docs' muted 16px) inside
PageShell's `document` width, because a post is read top to bottom and a docs
page is scanned. The post source imports nothing. `content/blog/blog.spec.ts` checks its
file/manifest parity, mapped components, date format, and internal links, since
MDX is outside the TypeScript and ESLint passes described above.

Unpublished posts wait in `content/blog/draft/`. The spec reads only the folder's
top level and the article page loads only manifest slugs, so a draft is neither
checked nor built. To publish one, move it up a level and add its manifest entry.
The spec then holds it to every rule above. The repository is public, so a
committed draft can be read on GitHub before the post is live.

A post that reports a point-in-time result is one of a series, not a page kept
current. Each source security review gets its own post, its slug carrying the
month (`source-security-review-2026-10`), and links to its own dated report in
the repository's `security-reviews/`, which is not revised after publication
either. A later review adds a new post and report beside them; the earlier post
changes at most by a line pointing to its successor, with `updatedAt` set. The
report stays in the repository rather than in the marketing site's `public/`:
the site is a static export, so a markdown file there would be served raw, and
the report's links pin the source revision it describes.

The launch post opens on `<DemoClip />`, the one moving picture on the site: a
plain `<video>` over two files in `public/video/`, served from the apex itself
and started by the reader. Why it is a file here rather than a hosted player is
[hosting.md](./hosting.md), _security headers_; what it is drawn from, and what
makes it stale, is [brand-visuals.md](./brand-visuals.md), _the generated
pictures_.

`app/feed.xml/route.ts` emits an RSS 2.0 summary feed as a static GET response
during `next build`; no request-time server runs at the apex. Its item GUID is
the article's permanent URL, and `pubDate` stays at the original publication
time when an article is updated. `lib/blog/feed.spec.ts` guards XML escaping and
the date rule. Search remains absent while the docs and blog fit ordinary
navigation.

### libs

#### @stxapps/shared

- used by any app
- Types, constants, validation, pure utils

#### @stxapps/react

- used by bracemark-web, bracemark-extension, bracemark-expo
- hooks, contexts, React utilities, no-ui components
- **not** bracemark-site: the marketing site renders no stateful UI, so it stops
  at `shared` + `web-ui`

#### where a copy module goes

User-facing STRINGS get their own modules, so that a sentence rendered on more
than one surface has exactly one definition ([brand-assets.md](./brand-assets.md)
has the why, and the drift that produced the rule). There are two homes for them
and the deciding question is **who reads the module**, not what the strings say:

| read by                                                                   | lives in                                                                                               |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| anything OUTSIDE a React tree — a build config, a manifest, page metadata | `shared` — `brand/brand.ts` (the name, the company, the source), `stores/listing-copy.ts` (the stores) |
| only React components, on both platforms                                  | `react` — `lib/*-copy.ts` (`new-password-copy`, `recovery-code-copy`, `lock-copy`, `appearance-copy`)  |

The first row is load-bearing: `bracemark-extension`'s `wxt.config.ts` reads
`BROWSER_EXTENSION_LISTING` to write `manifest.json`, and `bracemark-site`'s
`layout.tsx` reads `BRAND` for Next's metadata export. Neither is a component, and
a build config reaching into the React layer to generate a manifest would be
wrong even though the boundary rules permit it.

The second row is not about a React dependency — none of those modules imports
React, and all of them would compile in `shared`. Keep them out of it anyway:
`shared` is `platform:agnostic` and carries a portability contract that `react`
does not (one compilation, three engines — see _the globals a `platform:agnostic`
package may assume_ below, and `bracemark-api`'s `shared-portability.spec.ts`,
which executes it inside workerd). Strings cannot violate that contract, but
growing the package with content only a React tree ever renders dilutes what
those guards point at.

One thing that is NOT copy and must stay in `react`: `lib/field-messages.ts`. It
computes `(tone, text)` from form state, so it is presentation logic tied to the
React form contract, not a string table. Its neighbours sit beside it because
they are read by the same components, not because it is one of them.

The same question places pure LOGIC both apps share. `lib/chip-fit.ts` (how many
tag chips fit a strip, from the chip's Tailwind geometry) is read only by the
layouts that draw that chip, so it lives in `react` even though it imports
nothing from React — it sat in `shared`'s `sync/` until that was noticed. The
test is what the module's numbers describe: a component's px and classes →
`react`; the data model → `shared`. So `sync/sort.ts` and `sync/tree-dnd.ts` stay
in `shared` despite serving a UI command and a drag surface: their outputs are
rank writes and a `move()` plan, and `tree-dnd` enforces `tree.ts`'s depth and
`system-lists.ts`'s no-children rules — the model's invariants, which belong
beside the model. Only the px calibration and the gesture layer stay in each app.

#### @stxapps/web-ui

- used by bracemark-web, bracemark-extension, bracemark-site
- web-only ui components
- bracemark-site uses the presentational end of it (Button, the store/brand
  icons, `lib/utils`, `styles.css`) but **not** `contexts/theme-provider`, which
  reads settings through `web-react` — see the note in the site's root layout
- `components/links/*` is the shared link-editing surface — the pickers both
  editors render (`list-select`, `tags-field`), the at-cap wall
  (`link-quota-banner`), and `host-monogram`, the deterministic letter-on-hue
  tile that fills an icon-less host's **preview slot** (not the chip beside its
  host line, which falls back to a plate so the row escalates once — see
  [link-extraction-favicons.md](./link-extraction-favicons.md)). A piece lands here the
  moment a SECOND surface draws it: the monogram moved out of bracemark-web's
  `link-media.tsx` when bracemark-extension's popup specimen became its second
  consumer, because "same site, same tile" has to hold across the popup and the
  library it saves into (see [browser-extension.md](./browser-extension.md), _the
  popup and options surfaces_)

#### @stxapps/web-crypto

- used by bracemark-web, bracemark-extension, and web-react
- web-only crypto-global primitives: KDF, AES-256-GCM, and id minting
  (`newId`, a `crypto.randomUUID()` wrapper; bracemark-api keeps its own copy since
  it's `platform:worker` and can't import this `platform:web` package)
- also owns the **blob frame** (`blob.ts` — `packBlob`/`unpackBlob` +
  `encryptEntity`/`decryptEntity`): the `[version(1) || iv(12) || ciphertext+tag]`
  wire/at-rest layout wrapped around the AES-256-GCM primitive, sealed with the
  blob's sync path as AAD ([local-first-sync.md](./local-first-sync.md), _crypto boundary_). Lives here (not in
  `web-react`, whose sync engine is the caller) so the framing sits next to the
  primitive it frames and the golden-vector spec (below) can assert the real
  `unpackBlob`. On expo the same frame is produced two ways (see `expo-crypto`);
  web has no native content path, so this is its only framer.

#### @stxapps/expo-crypto

- used by bracemark-expo only
- expo-only crypto — the `platform:expo` sibling of `web-crypto`: the same
  account derivation pipeline (docs/account.md) and AES-256-GCM primitives,
  implemented on React Native. Heavy compute runs **native**: Argon2id, HKDF,
  and AES-GCM go through `react-native-quick-crypto` (C++ JSI/Nitro); Ed25519
  stays on the same `@noble/ed25519` as web (signing is microseconds, and
  sharing the library makes credential drift structurally impossible). Also
  ships the **`BracemarkCrypto` pod** (`ios/` Swift, `android/` Kotlin, autolinked
  by `expo prebuild`), which hosts two Expo modules. **`BracemarkFileCrypto`**
  (Swift CryptoKit / Kotlin `javax.crypto`): whole-file
  encrypt/decrypt path-to-path in the native layer, writing and reading the
  frozen v1 blob frame (bound to the blob's sync path) — file bytes never enter
  the JS heap; the app stores content
  DECRYPTED on device (the Dexie-`data` analogue) and e.g. `expo-image` renders
  straight from the plaintext `file://` path. **`BracemarkSharedKeychain`** is the
  pod's second module — iOS-only (registered under `apple.modules`, no Kotlin
  counterpart), it reads/writes generic-password items under an explicit App
  Group access group, the one Keychain capability `expo-secure-store` doesn't
  expose; it's what lets the separate-process iOS share extension see the
  session (docs/share-sheet.md). The **small ENTITY blobs** take the
  JS-side path instead: `blob.ts` (`packBlob`/`unpackBlob` + `encryptEntity`/
  `decryptEntity`, the sibling of `web-crypto`'s) frames the identical v1 layout
  in JS over the `react-native-quick-crypto` AES — so the same wire frame is
  produced on whichever side of the JSI boundary suits the payload size (native
  for `files/` content, JS for KB-sized entity JSON). The frozen parameters stay
  in `shared`; the golden vectors (`shared` `crypto/contract-vectors.ts`) are asserted by
  both this package's and `web-crypto`'s specs, so "web and native derive
  identical keys/blobs" is a test rather than a review claim — within two limits
  that file's header states: no CI runs them yet, and the expo suite shims quick-crypto
  onto Node, so the on-device primitives and the Swift/Kotlin `BracemarkFileCrypto`
  framer are unproven until there's a device/simulator harness. One deliberate
  divergence: the account's `encryptionKey` is raw bytes, not a non-extractable
  `CryptoKey` (native has no such handle) — at-rest protection is
  `expo-secure-store`'s job.

#### @stxapps/web-react

- used by bracemark-web, bracemark-extension, web-ui (auth forms) — **not**
  bracemark-site, which has no session and no local store
- web-only React hooks/contexts/logic — the web-only sibling of `@stxapps/react`
  (same React-logic layer, but free to use browser-only APIs like IndexedDB and
  Web Crypto). Home for things shared across the web apps that aren't components
  (those live in `web-ui`) or pure crypto (that lives in `web-crypto`). In
  particular it owns the **local-first stack** shared by bracemark-web and
  bracemark-extension: the auth + sync providers (`contexts/`), the Dexie store and
  data layer (`data/`), the hand-rolled sync engine (`sync/`), and the
  editor/auth hooks (`hooks/`). These reach the API through `useApiClient()` /
  `SyncDeps.api` — the `@stxapps/react` seam each app binds to its own baseUrl —
  so nothing here imports an app's `process.env`.

#### @stxapps/expo-react

- used by bracemark-expo only
- expo-only React hooks/contexts/logic — the `platform:expo` sibling of
  `web-react` (same React-logic layer, but free to use React Native and Expo
  APIs). Home of the bracemark-expo local-first stack as it gets built: the
  expo-sqlite + drizzle store and data layer (write edge in `data/mutations.ts`
  - `data/item-store.ts`/`data/projection.ts`, sync engine in `sync/`, and the
    **read edge** — `data/queries.ts`, web-react queries.ts's SQLite port, plus
    the `useLiveRead` change-listener hook standing in for Dexie's liveQuery and
    the `useLists`/`useTags`/`useSettings` hooks over it; the shared query
    GRAMMAR — `LinkQuery`, `emptyQuery`, `excludeLists` — was hoisted to
    `@stxapps/shared` `sync/link-query.ts` when this second engine arrived, the
    same move as `WithPath`/`LinkItem` → `sync/items.ts` and, when bracemark-expo's
    settings tables grew a drag surface, the settings tree's drag projection →
    `sync/tree-dnd.ts` beside the `sync/tree.ts` helpers it builds on — each
    platform keeping only its px calibration and its own gesture layer
    (docs/editors.md)), the remaining editor
    hooks — plus: the session store
    (`data/session-store.ts`, web-react's sibling — expo-secure-store-backed
    since the key is raw bytes; `AFTER_FIRST_UNLOCK` for background sync, plus a
    sandbox sentinel file so an iOS reinstall doesn't resurrect the Keychain's
    old session), the first slice of the expo-sqlite + drizzle store
    (`data/db.ts` — lazy-opened, change-listener on for drizzle's `useLiveQuery`,
    idempotent DDL, the shipped version 1 that changes only by migration from
    here (docs/local-first-sync.md, _schema changes_) — holding the `locks`
    table behind `data/lock-store.ts`, web lock-store's sibling; lock verifiers
    are deliberately NOT in secure-store — they're one-way PBKDF2 pairs gating
    already-decrypted data, and the pure covering logic both platforms share is
    `computeCoverage` in `@stxapps/shared` `sync/lock-coverage.ts`), the
    ON-DEVICE EXTRACTION stack (`lib/device-link-previews.ts` — the worker that
    fetches each page natively, parsed by `lib/parse-html-head.ts` and decided by
    `@stxapps/shared` `extract/select.ts`, which every extracting client shares so
    a tier upgrade is an improvement rather than a change — driven by
    `contexts/link-previews-provider.tsx`, the `platform:expo` sibling of web's; it
    never calls `bracemark-extractor` and rides its own `deviceExtractionMode` ladder, see
    docs/link-extraction.md), and
    `useQueryManagers` (rewires TanStack Query's browser-only
    online/focus managers to NetInfo and AppState). The Expo runtime it imports
    (`expo`, for the native binary `expo/fetch` transport) and the native modules
    it builds on (`expo-sqlite`, `expo-file-system`, `expo-secure-store`, NetInfo) are
    **peerDependencies** — the
    app owns them so Expo autolinking sees them (the same pattern `expo-crypto`
    uses for `react-native-quick-crypto`). See _dependency versions_ below for the
    version each slot declares, and why `expo-modules-core` is declared nowhere.

### dependency rules

Keep the dependency graph acyclic and layered. From lowest to highest:
`shared` → `web-crypto` → `web-react` → `web-ui` → apps. `web-crypto` sits
below the React-logic layer in the type dimension (so React logic may build on
crypto primitives), but because it's `platform:web` the only thing that
actually imports it there is the `platform:web` sibling `web-react` — the
platform-agnostic `react` can't reach it. `web-crypto` itself depends only on
`shared` and is also consumed directly by apps.

- `shared` must not import from any other workspace package.
- `react` may import `shared` and `web-crypto` (at the type layer) — not
  `web-ui`. In practice the platform-agnostic `react` lib still can't reach
  `web-crypto` (it's `platform:web`); only the `platform:web` sibling
  `web-react` does.
- `web-ui` may import `shared`, `react`, and `web-react` (it's the UI layer,
  above the React-logic layer) — not the other way around. Most `web-ui`
  components are presentational and don't reach for `web-react`, but the auth
  forms (`components/auth/*`) do: they pair the shared field UI with the
  `useSignIn` / `useCreateAccount` submit hooks that live in `web-react`.
- `web-crypto` may import `shared` only.
- `expo-crypto` is the `platform:expo` sibling of `web-crypto` (same crypto
  layer): it may import `shared` only. Only `bracemark-expo` (and future
  `platform:expo` React-logic packages) can consume it.
- `web-react` is the web-only sibling of `react` (same React-logic layer, but
  `platform:web`): it may import `shared`, `react`, and `web-crypto`. Apps and
  `web-ui` (for the auth forms) consume it; it must not import `web-ui`.
- `expo-react` is the `platform:expo` sibling of `web-react` (same React-logic
  layer): it may import `shared`, `react`, and `expo-crypto`. Only `bracemark-expo`
  consumes it.
- Apps may import any package; **packages must never import an app.**
- `web-ui`, `web-crypto`, and `web-react` are web-only — do not import them from
  code meant to run on Expo/native; `expo-crypto` and `expo-react` are
  expo-only — do not import them from web/worker code (`react` and `shared`
  stay platform-agnostic).

These rules are **enforced at lint time** by `@nx/enforce-module-boundaries`
(config in `eslint.config.mjs`) — an illegal import fails `npm run lint`.
Enforcement is driven by two tag dimensions set in each project's
`package.json` under `nx.tags`:

| project             | type          | platform            |
| ------------------- | ------------- | ------------------- |
| shared              | `type:shared` | `platform:agnostic` |
| react               | `type:react`  | `platform:agnostic` |
| web-ui              | `type:ui`     | `platform:web`      |
| web-crypto          | `type:crypto` | `platform:web`      |
| expo-crypto         | `type:crypto` | `platform:expo`     |
| expo-react          | `type:react`  | `platform:expo`     |
| web-react           | `type:react`  | `platform:web`      |
| bracemark-web       | `type:app`    | `platform:web`      |
| bracemark-extension | `type:app`    | `platform:web`      |
| bracemark-api       | `type:app`    | `platform:worker`   |
| bracemark-macos     | `type:app`    | `platform:macos`    |
| bracemark-extractor | `type:app`    | `platform:worker`   |
| bracemark-expo      | `type:app`    | `platform:expo`     |

- **type** enforces the layering: a project may depend only on its own layer
  and lower ones (`app` → `ui` → `react` → `crypto` → `shared`). `crypto` sits
  below `react` so React logic can build on it, and is also consumed directly by
  apps (`app` → `crypto` → `shared`).
- **platform** enforces portability: `agnostic` may depend only on `agnostic`;
  `web`/`worker`/`expo` may also use `agnostic` but never each other. (`worker`
  is the Cloudflare Workers runtime — web-standards, not Node — see `bundling
bracemark-api` below; `expo` is React Native/Hermes — no DOM, no Web Crypto.)

When you add a new package, give it both a `type:` and a `platform:` tag, and
add a matching `type:crypto`-style constraint block if it's a new layer.

#### the globals a `platform:agnostic` package may assume

The tags above govern what a package may **import**. This governs what it may
**reach for without importing** — and it's the same portability question, one
level down. `shared` and `react` are compiled once and run on three engines:
browsers, workerd (`bracemark-api`) and Hermes (`bracemark-expo`). Every ambient
global they touch is a claim that all three provide it, and until this was
written down nothing checked the claim. `crypto.getRandomValues` in
`crypto/passphrase.ts` typechecked, passed jest (node has `crypto`), passed lint,
and threw `ReferenceError: Property 'crypto' doesn't exist` the moment
`bracemark-expo`'s create-account screen mounted — Hermes has no `crypto` global
at all.

The root cause was a config that asserted the wrong thing: those packages
compiled with `types: ["node"]`, which declares `crypto`, `Buffer`, `process`,
`require` and `__dirname` for source that must run where none of them exist.
Two mechanisms replace it, and **both are needed because neither is sufficient**:

- **The ambient surface is pinned by `lib`, not by `@types/node`.** Both agnostic
  packages compile with `"lib": ["es2022", "webworker", "webworker.iterable"]`
  and `"types": []` (the nx asset-module typings aside). `webworker` is the
  closest published lib to the three-way intersection — `fetch`/`Response`/`URL`/
  `TextEncoder`/`AbortSignal`/`setTimeout` yes, `document`/`window`/`localStorage`/
  `Buffer`/`process` no. Node types stay available to the **spec** tsconfigs; the
  tests really do run on node.
- **The rest is refused by name**, in `tools/eslint/agnostic-globals.mjs`, wired
  into both packages' `eslint.config.mjs`. No published lib describes Hermes — it
  is the floor, and `crypto` is in `webworker` — so the last gap has to be a
  hand-maintained deny list. It runs in both directions: browser/worker-only
  names (`document`, `indexedDB`, `caches`) because Hermes lacks them, and
  React-Native-only names (`setImmediate`, `__DEV__`) because the browser and
  workerd lack them. Each entry carries the fix in its message.

Reaching for a denied global is allowed as a **one-off with an
`eslint-disable-next-line` and a comment naming the platform that makes it safe**
— that's what the two `crypto.getRandomValues` sites do, since that one member is
portable (native on web and workerd, installed on Hermes by
`apps/bracemark-expo/src/polyfills.ts`). Adding a name to the deny list is cheap;
taking one off means verifying it on all three engines first, and usually means a
new polyfill. Keep the disable comment on the line it excuses: a comment between
the directive and the code detaches it, and `npm run fix` then deletes it as
unused.

The runtime counterpart is a `__DEV__` boot audit in `src/polyfills.ts` that
fails the native app at launch, naming any global from this contract that Hermes
turns out not to have — see [expo-dependencies.md](./expo-dependencies.md),
_runtime polyfills_. Lint refuses globals that **aren't** portable; the audit
catches ones that are **supposed** to be and aren't. Neither can see import
**order** — a module that reads `globalThis.crypto` at its own init (as
`@noble/hashes` does) still loses if it evaluates first, which is why
`polyfills.ts` is the first import of both native entries.

### project versions — `0.0.0` unless a store reads it

**A `version` exists only where something reads it and something forces it to
move.** That is true in exactly three places, and every other `package.json` in
the workspace says `0.0.0` and is never bumped.

| where                                       | value   | read by                                                                   |
| ------------------------------------------- | ------- | ------------------------------------------------------------------------- |
| `apps/bracemark-expo/app.config.ts`         | real    | both stores, the iOS share extension, Settings → About                    |
| `apps/bracemark-extension/package.json`     | real    | wxt copies it into `manifest.json`; the stores, the options page          |
| `apps/bracemark-macos/Config/Base.xcconfig` | real    | `MARKETING_VERSION` / `CURRENT_PROJECT_VERSION`: App Store Connect, About |
| `apps/bracemark-macos/package.json`         | `0.0.0` | nothing — an Nx project file for a project with no JavaScript             |
| `apps/bracemark-expo/package.json`          | `0.0.0` | nothing — a number here would be a second opinion on the one above        |
| bracemark-web, -site, -api, -extractor      | `0.0.0` | nothing                                                                   |
| root, every `packages/*`, `e2e`             | `0.0.0` | nothing — all private, consumed as `"*"`                                  |

`0.0.0` rather than the `0.0.1` the Nx generators write, because it cannot be
mistaken for a release and so does not invite a `0.0.2`. **A freshly generated
project arrives at `0.0.1` — set it to `0.0.0`** in the same edit that fixes its
sibling ranges to `"*"` (_dependency rules_, above). Nothing fails if you don't;
it is simply the one manifest that then looks versioned.

The two real ones move because a store refuses an upload that reuses a number —
the Chrome Web Store and AMO for the browser extension, App Store Connect and
Play for the app, whose `ios.buildNumber` and `android.versionCode` move
separately from its `version` ([expo-build.md](./expo-build.md), _versions — one
key, three consumers_). The two do not track each other: different stores,
different cadences.

**A build number resets per version on iOS only.** App Store Connect needs an
iOS build number to be unique only within its version, so `ios.buildNumber`
goes back to 1 when `version` moves (`ios/1.4.1-1`). Play orders builds by
`android.versionCode` alone, so that number only goes up. The Mac app's
`CURRENT_PROJECT_VERSION` behaves like Android's even though it shares the iOS
app's App Store record. macOS compares `CFBundleVersion` itself to decide whether
an update is newer, so each Mac upload needs a build number higher than every
earlier Mac build, of any version. After `1.0.0 (2)` comes `1.0.1 (3)`, never
`1.0.1 (1)` (Apple's TN2420). Each build script checks its own rule before the
archive starts: `ios-bundle.sh` against that version's builds, `macos-app.sh`
against every Mac build. A per-version check on the Mac would answer 1 for a
new version and pass a reset that App Store Connect then refuses at upload.

The bump commit says when a number moved, not what shipped;
that is a tag per store,
[hosting.md](./hosting.md#which-build-is-in-a-store--store-tags), _which build is
in a store_.

**The four deployed apps are unversioned on purpose.** Nobody is ever "on" an old
bracemark-web — every visitor gets the last deploy — so a number there would have
no reader and no reason to move, and would be wrong from the second deploy on.
What a deploy needs recorded is the **commit**, per app and per tier, and the
deploy scripts record it themselves: [hosting.md](./hosting.md#which-commit-is-live--deploy-tags),
_which commit is live_. The things on the server side that genuinely are versions
— an API contract, a schema, a backup format — are numbered where they live, not
in a manifest.

### dependency versions

Where the previous section governs _what_ a project may import, this one governs
_which version_ it gets. **This section is about the Expo projects only**
(`bracemark-expo`, `expo-crypto`, `expo-react`) — see _the web side is different_ at
the end for why it stops there.

Expo is the special case because `react`, `react-native`, `expo-modules-core`, and
every autolinked native module must resolve to **exactly one** copy. Two copies
means duplicate native module registration, a second React, or Metro resolving one
while autolinking binds the other — and the symptom is an opaque native crash, not
a version error. What makes that hard to hold is that the Expo SDK version-locks
its whole native constellation **by exact pin**, and moves those pins on patch
releases. So any manifest that restates one of those versions is a second opinion
that can only agree by luck, and npm nests a duplicate the moment it disagrees.
Hence: **a version is chosen in exactly one place, and everyone else defers.**

| slot                       | version              | why                                                       |
| -------------------------- | -------------------- | --------------------------------------------------------- |
| root `package.json`        | real pin             | single source of truth                                    |
| app (`bracemark-expo`)     | `*`                  | never published; a range here can only conflict with root |
| package `dependencies`     | real range           | the package's own contract; not singletons                |
| package `peerDependencies` | real floor, else `*` | the app + root decide the version                         |
| package `devDependencies`  | **absent**           | nothing needs it — see below                              |

- **Root pins; the app declares `*`.** The app is private and never published, so
  a range in it can only ever disagree with root. (One deliberate exception:
  `tailwindcss@^4.x`, which root does _not_ pin — see expo-dependencies.md, _uniwind_.)
- **A workspace sibling — any `@stxapps/*` — is `"*"` in `dependencies`, and
  whoever imports one has to declare it by hand — an app and a package alike.**
  Nothing checks either half, and both silences trace to `@nx/dependency-checks`
  needing a `build` target. On a package manifest the rule bails at the top
  (`if (!buildTarget) return {}`) because no `@stxapps/*` package has one — their
  targets are `typecheck`, `lint`, `test`. On an app manifest it does run, but it
  counts a workspace sibling as an expected dependency only when that sibling
  carries the same build target, so an unbuilt `@stxapps/*` never joins the list.
  What the rule earns us in an app is the **external** deps: drop `zod` from
  `bracemark-api` and `npm run lint` fails and `--fix` re-adds it, while dropping
  `@stxapps/shared` from the same manifest passes clean. Resolution
  succeeds anyway through npm workspace hoisting, so the miss is invisible —
  `bracemark-api` and `bracemark-extractor` imported `shared`, and `bracemark-web`
  imported `react` and `web-react`, undeclared, for a long stretch. Re-check with
  a scan of `from '@stxapps/…'` against each manifest; there is no rule for it.
  Note that `npm install <pkg> --workspace <app>` writes `^0.0.0`, NOT `*`: every
  package here is version `0.0.0` (_project versions_, below), and a caret on a
  `0.0.x` version pins to that exact patch, so a version that ever moved would
  send npm to the registry looking for a private package. Fix the line to `"*"`
  after running it.
- **`react` is pinned _exactly_, not with a caret** — `react` and `react-dom` are
  both `19.3.0`, the version `expo/bundledNativeModules.json` names for SDK 58
  (`19.1.0` on SDK 54). React Native ships its **own** copy of the renderer built for one
  exact React version (RN 0.88.2 → 19.3.0), and the legacy Paper renderer
  (`Libraries/Renderer/shims/ReactNative`) _throws_ on any mismatch:
  `Incompatible React versions: … must have the exact same version`. Fabric's
  renderer has no such assertion, so the app boots — the throw only surfaces when
  something reaches Paper, which `react-native-gesture-handler` does eagerly
  (`RNRenderer` ← `GestureDetector/utils.js`). A caret silently floats to the next
  minor the next time the tree is re-solved and breaks the drag surfaces on device
  and the bracemark-expo suite. `react` is part of the version-locked constellation —
  pin it like `react-native` itself. Note `scheduler` follows react (0.28.0 on 19.3).
  The test renderer is pinned exactly for the same one-copy reason, to a different
  owner: `test-renderer` (React Native Testing Library 14's renderer, which
  replaced `react-test-renderer`) is `1.3.0` because `jest-expo` depends on exactly
  that version — a root `~1.3.3` nested a second copy under jest-expo.
  **Follow any react bump with `npm dedupe`:** every radix package peers on
  `react`, so changing the pin re-solves all of them and npm strands ~185 nested
  `@radix-ui/*` duplicates (measured: +137 KB in bracemark-web's bundle). `npm dedupe`
  collapses them back to one copy each — verify with
  `find node_modules -type d -path '*@radix-ui/react-primitive' | wc -l` (expect 1).
- **`@expo/vector-icons` is a root devDependency that nothing imports**, and
  it must stay. jest-expo's preset maps `react-native-vector-icons` to it in
  `moduleNameMapper`, and `@nx/jest`'s inferred `test` target (Nx 24) turns
  every value in that map into an `externalDependencies` input. If no package of
  that name is installed, Nx refuses to run the target at all: _The
  externalDependency '@expo/vector-icons' for '@stxapps/bracemark-expo:test'
  could not be found_. Through SDK 54 `expo` depended on it, so it was always
  installed; SDK 58's `expo` dropped it. Jest, Metro and the app bundles don't
  need it (checked 2026-12-16: with it uninstalled, `export:embed` built the
  app and share bundles for iOS and the app bundle for Android). Its only other
  effect is Expo CLI's Metro aliasing `react-native-vector-icons` to it, which
  nothing here imports. The version is whatever `expo/bundledNativeModules.json`
  names. Drop it only if jest-expo removes the mapping or Nx stops inferring
  inputs from it, and confirm that `npx nx test @stxapps/bracemark-expo` still
  runs.
- **A package's `dependencies` carry real ranges** (`@noble/*`, `drizzle-orm`,
  `zod`, …) — they're the package's genuine contract and none are singletons.
  ⚠ **`zod` floors at `^4.6.6` in all seven manifests that name it, and that
  floor is a security fix**, not a restatement: GHSA-mrhx-c7xc-m3w5 (high,
  memory exhaustion validating oversized constrained collections) covers
  `<4.6.6`, and the api and the extractor validate untrusted request bodies
  with zod. A lower floor lets a re-solve drop below the fix.
- **A package's native/singleton `peerDependencies` are `*`** — the app owns them
  so Expo autolinking sees them, and root owns the version. Keep a real floor only
  where it encodes something you'd actually break on (`react: ^19.0.0`,
  `@tanstack/react-query: ^5.101.0`), not as a restatement of the root pin.
- **The expo packages declare no `devDependencies` at all** — not even the usual
  `*` mirror of their peers. The mirror's only job would be to make `typecheck`/
  `jest` resolve, but resolution is plain Node upward traversal
  (`packages/expo-crypto/src` → … → root `node_modules`, hit) and never reads the
  package's own manifest; and `lint --fix` won't repopulate one either — the
  **peer** line would count as the declaration, and on a package manifest
  `@nx/dependency-checks` doesn't even run (no `build` target — see the sibling
  bullet above). A mirror would therefore
  carry no information the peer line doesn't — while reintroducing exactly the
  drift that nests a duplicate. This leans on npm workspace hoisting and is only
  sound because these packages are private and consumed as source by `bracemark-expo`
  alone; publishing them, or moving to a strict store like pnpm, would mean
  bringing real devDeps back.

**Never declare expo's internal, exactly-pinned transitives — `expo-modules-core`
above all.** `expo` depends on it at an _exact_ version on SDK 54 (`expo@54.0.36` →
`expo-modules-core@3.0.30`) and a tilde from SDK 55 (`expo@58.1.3` → `~58.2.2`),
so any second declaration is a competing opinion that
can only agree by luck. It also moves on expo **patch** releases (`expo@54.0.30` →
`3.0.29`), so a well-meant `~3.0.30` (i.e. `>=3.0.30 <3.1.0`) silently nests a
duplicate the moment expo steps outside that window — in either direction. The SDK
is its sole owner: `expo-crypto` declares it **only** as a peer `*` and carries no
devDep for it, which resolves (verified via `npm ls`) to expo's exact `3.0.30`,
deduped to one hoisted copy. A bare `*` is safe **only** because expo's exact edge
constrains the intersection — on its own it would resolve to `latest`, which is
`57.x` (the package renumbered to track SDK versions). `lint --fix` won't
repopulate a pin: `@nx/dependency-checks` doesn't run on `expo-crypto`'s manifest
at all (no `build` target), and the peer would count as the declaration if it did.
The app, where the rule DOES run, gets the same outcome a different way — via
`ignoredDependencies: ['expo-modules-core']` in the root `eslint.config.mjs`.

**`*` is safe in a package peer, NOT in the root manifest.** The intersection
argument above holds only where some _other_ edge is exact. A package's
`peerDependencies` always has one (expo's), so `*` there resolves to expo's
version. The **root** manifest is resolved on its own, so a root `*` resolves to
`latest` — measured 2026-07-27: root `@expo/cli: "*"` + `@expo/metro-config: "*"`
installed **57.x** at `node_modules/@expo/*` and pushed expo's 54.x copies down
into `node_modules/expo/node_modules/`, which is strictly worse than the range it
replaced (anything resolving by bare specifier would load the SDK 57 copy).
`npm dedupe` does **not** repair that — only restoring a real range at root
re-hoisted them. So when root defers a version, defer with a real range that
admits the intended one (`~58.0.27`), never with `*`.

**The hoisting exception — `@expo/cli` and `@expo/metro-config` stay declared at
root.** These two _are_ expo internals (`expo@58.1.3` → `@expo/cli ^58.1.25`,
`@expo/metro-config ~58.0.27`; exact pins on SDK 54), so the rule above would say
delete them. Don't: two third parties resolve them by **bare specifier** from
their own directory, and Node's upward traversal from `node_modules/<pkg>/` can't
see a copy nested under `node_modules/expo/`:

- `uniwind/dist/metro/transformer.cjs` does `require('@expo/metro-config')` — that
  is the Metro transform worker, i.e. all styling.
- `@nx/expo`'s `start`/`prebuild` executors do
  `require.resolve('@expo/cli/build/bin/cli')` — i.e. `nx start`, `nx prebuild`.

Their root declarations exist to keep both **hoisted**, not to pick a version:
root restates expo's own ranges (`^58.1.25`, `~58.0.27`) and simply admits what
expo resolves. This is also why `apps/bracemark-expo/metro.config.js` keeps the bare
`require('@expo/metro-config')` and ignores expo-doctor's advice to switch to the
`expo/metro-config` sub-export — the sub-export works, but the root declaration
would still be required, so the change buys nothing. A comment at that call site
records it. If you ever bump the SDK far enough that expo's pins leave those
tilde windows, widen the ranges rather than deleting the lines.

**The `@expo/metro` override is gone (SDK 58).** Through SDK 54 the root carried
`"overrides": { "@nx/expo": { "@expo/metro": "~54.2.0" } }`, because
`@nx/expo@23` declares an optional peer `@expo/metro: ">= 55.0.0"` that nothing on
SDK 54 could satisfy, and npm nested a copy into each consumer instead of hoisting
one. On SDK 58 expo's own `~58.1.1` satisfies the peer, so the override went with
the bump. The lesson it left stands: **an override prevents, it does not repair**
— once a lockfile holds a nested layout, adding one does not re-hoist it.

**Metro's own packages follow `@expo/metro`, and a stale hoist outlives the
bump.** `@expo/metro` pins one Metro exactly (`0.88.2` on SDK 58), and the
hoisted `metro`, `metro-cache`, `metro-transform-worker` and the rest must be that
one: uniwind declares them as `*` **peers** and its Metro transformer loads
whatever is hoisted. A `*` peer is satisfied by anything, so a plain
`npm install` after the SDK bump kept SDK 54's `0.83.3` hoisted and nested the
new one under `@expo/metro` — styling would have transformed with the old Metro,
with no error. The repair was to delete every `node_modules/metro*` entry from
`package-lock.json` and re-solve (nothing else moved). Check after any SDK bump:
`node -p "require('metro/package.json').version"` must print `@expo/metro`'s
pinned Metro. React Native's own CLI and `@react-native/metro-config` carry a
different Metro nested (`0.87.3` on RN 0.88.2); Expo builds with `@expo/metro`, so
that copy is theirs and harmless. The root `metro-config`/`metro-resolver`
devDeps (`@nx/expo`'s fallback) track the same version, `~0.88.2`.

So an Expo SDK bump edits **one** file: the root `package.json`.

**Checking alignment.** The authority for "what does this SDK want" is
`node_modules/expo/bundledNativeModules.json`, and `npx expo-doctor` (run from
`apps/bracemark-expo`) diffs the installed tree against it. Two of its checks fail
here **by design** — the Metro config (on SDK 58 it reports
`resolver.nodeModulesPaths` missing Expo's defaults: the Nx monorepo's
`withNxMetro`) and `@expo/metro-config` installed directly (the hoisting
exception above). (Through SDK 54 a third, the React Native Directory check,
failed on the local native modules too; on SDK 58 it passes.) A
failure in _Check that packages match versions required by installed Expo SDK_
is the real signal. Do **not** read versions off npm's
`latest` tag: Expo adopted unified versioning at SDK 55, so every `expo-*`
package renumbered to track the SDK major and `latest` is always the newest
SDK's — `expo-font` is `14.0.12` on SDK 54 while npm `latest` is `57.x`, and
`expo-modules-core` is `3.0.30` against a `latest` of `57.x`. Use the `sdk-54`
dist-tag (`npm view expo-font dist-tags`) or `npx expo install --check`; note the
latter writes into `apps/bracemark-expo/package.json`, so move any version it
proposes up to root and leave the app at `*`.

#### the web side is different — don't propagate this

`shared`, `react`, `web-crypto`, `web-ui`, `bracemark-web`, `bracemark-site`,
`bracemark-extension`, and the worker apps deliberately do **not** follow the
above, and shouldn't be "fixed" to match. They use ordinary npm conventions: each
manifest is self-describing, with real ranges (the two Next apps each own
`next: ~16.5.1`; `web-ui` owns its radix/lucide deps; `react` and `web-ui` keep
`react`/`react-dom` peer+devDep mirrors at `^19.0.0`). Root pins the RN/Expo
constellation for the Expo side; it is not a version registry for the web side.

In particular **`next` does not belong in the root manifest** — it is not a second
hoisting exception alongside `@expo/cli`. The bare-specifier concern is real
(`@nx/next`'s inference plugin does `require('next/constants')` from inside
`node_modules/@nx/next/`, which only resolves to a hoisted copy), but nothing
competes to nest `next` the way `expo`'s exact pins nest `@expo/*`: both Next apps
declare the same range, so npm hoists it, and root's `@nx/next` peers on
`next: >=14.0.0 <17.0.0`, which keeps a copy at the root either way. A root
declaration would add only a fourth opinion to drift from.

That's not inconsistency — the hazard that motivates the Expo rule doesn't exist
here:

- **No autolinking, no native constellation.** Nothing on web is version-locked as
  a set by an SDK, so there's no pin for a second manifest to contradict.
- **Web ranges intersect by construction.** `^19.0.0` in `web-ui` and in
  `bracemark-web` both admit the root's exact `19.3.0`, so npm dedupes to one copy
  without anyone deferring to anyone. The Expo problem is specifically that
  `react-native` (`0.88.2`) is pinned **exactly** by the SDK, leaving no room for a
  range to agree.
- **The web devDeps do real work.** `web-ui`'s `tailwindcss: ^4.3.0` and
  `bracemark-web`'s `@serwist/cli` aren't peer mirrors — they're genuine build-time
  deps with real ranges that carry real information.

`react` is a singleton on web too (two copies ⇒ "Invalid hook call"), so the
_concern_ isn't unique to Expo — but the ranges above already prevent it, and the
failure is legible when it does happen, unlike a native crash. When in doubt on
the web side, follow normal npm practice, not this section.

### module resolution in packages

Packages are `bundler=none` — apps consume their raw `.ts` source, so each
consuming bundler (Turbopack, Vite/wxt, Metro/Expo) resolves the package's
internal relative imports itself. Use **extensionless, bundler-style imports**
in package source:

```ts
// ✅ portable across every bundler that consumes the source
export * from './lib/theme';
// ❌ NodeNext convention — Turbopack/Metro resolve it literally and 404,
//    since the file on disk is theme.ts, not theme.js
export * from './lib/theme.js';
```

This requires `moduleResolution: bundler` (with `module: esnext` or
`preserve`) — which is now the **`tsconfig.base.json` default** (`module:
esnext`, `moduleResolution: bundler`), so packages and apps inherit it without
per-project overrides. Only two projects override `module`: `packages/shared`
uses `module: preserve`, and `bracemark-api`'s `tsconfig.spec.json` drops to
`commonjs`/`node10` for ts-jest.

The same applies to **apps**: extensionless source only works if a bundler is
in the path. `bracemark-web` (Turbopack) and `bracemark-extension` (Vite/wxt) bundle by
nature. `bracemark-api` is bundled at build time too — see below — so it uses
`moduleResolution: bundler` and extensionless imports as well. Since every
current project is bundled, `bundler` is the base default rather than a
per-project override.

#### the barrel is the API — except where a barrel is the cost

Every package's `exports` map is `"."` → `src/index.ts`, and consumers import
that: one entry point, one place to see what a package offers. `web-ui` is the
long-standing exception (a shadcn component library, whose components are meant
to be deep-imported — hence its `@stxapps/web-ui/**` entry in the
`enforce-module-boundaries` `allow` list).

The second exception is narrower and is a **memory** rule, not an API one. A
barrel costs whatever it re-exports, because **Metro does not tree-shake**: an
`index.ts` of 60 `export *`s compiles to 60 eager `require`s, so importing one
symbol from `@stxapps/expo-react` executes every provider, every hook, the sync
engine and the import/export path. In an app that is a one-time cost paid at
startup on a bundle that holds all of it anyway. In the **iOS share extension**
— a separate process, re-created on every share, with its own memory budget —
it is paid per share, for code that process will never call. So a handful of
files carry **explicit subpath exports** beside the `"."` entry:

| package                | subpath                                                                                                               | who names it, and why                                                                                                                                                                                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@stxapps/expo-react`  | `./data/share-store`                                                                                                  | the share sheet's data seam — the alternative is the whole package                                                                                                                                                                                                                                              |
| `@stxapps/expo-react`  | `./data/share-theme-store`                                                                                            | the sheet's pre-paint theme read, on the same cold path ([theme.md](./theme.md))                                                                                                                                                                                                                                |
| `@stxapps/expo-react`  | `./lib/auth-api-client`                                                                                               | the app's `lib/api-client` binding, which the sheet threads into Save                                                                                                                                                                                                                                           |
| `@stxapps/expo-crypto` | `./lib/ids`                                                                                                           | `newId` alone, without the AES + Argon2 stack behind the barrel                                                                                                                                                                                                                                                 |
| `@stxapps/expo-crypto` | `./lib/shared-keychain`                                                                                               | `session-store`'s three-function native wrapper, same reason                                                                                                                                                                                                                                                    |
| `@stxapps/shared`      | `./reader/reader-doc-core`                                                                                            | the read-mode version, caps and link check without zod — what `reader-doc-from-page` takes, for the same in-page reason                                                                                                                                                                                         |
| `@stxapps/shared`      | `./reader/reader-doc-from-dom`, `./reader/reader-images`, `./reader/page-capture`, `./image/sniff`, `./image/preview` | the walker, the pack budget, the capture screen's message protocol, the raster sniff and the preview caps — zod-free values for the same in-page bundles (expo's capture-screen script imports all of them through web-react)                                                                                   |
| `@stxapps/shared`      | `./html/scan-meta`, `./url/url`                                                                                       | the markup scanner and `canonicalUrlKey`, for `page-meta`'s re-read of a stale head inside the page — the same in-page reason                                                                                                                                                                                   |
| `@stxapps/web-react`   | `./lib/reader-doc-from-page`                                                                                          | the read-mode converter — bundled into scripts that run INSIDE a page (the browser extension's injected file, the iOS share preprocessing, expo's WebView capture), where the barrel would carry Dexie and the sync engine into a stranger's page                                                               |
| `@stxapps/web-react`   | `./lib/page-meta`, `./lib/webview-capture`                                                                            | the live-page title/image collector (the browser extension's injected file and expo's WebView) and the WebView capture's page half — the same in-page reason. The image encoders they reach (`reader-image`, `resize-image`, `reader-images`) import `shared` by subpath for it, though they stay in the barrel |

They are declared, not reached for: a deep import that isn't in `exports` fails
to resolve. Add one only when a real cold-start path demands it, keep it out of
`index.ts`'s way (the barrel still re-exports the same file), and remember the
counterpart rule — the extensionless spelling above applies to the `exports`
targets too (`./src/lib/ids.ts` is a real path; there is no `.js` on disk).

The consumer side of this rule, and the numbers behind it, live in
[share-sheet.md](./share-sheet.md), _keep `index.share.js` lean_ — including the
lint rule that enforces it for the one tree where it is load-bearing.

### client component props in bracemark-web

Props on an exported component in a `'use client'` file go in a **named
`interface`**, never an inline type literal:

```ts
// ✅
interface LockPaneProps {
  onUnlock: (password: string) => Promise<boolean>;
}
export function LockPane({ onUnlock }: LockPaneProps) {}

// ❌ warns, falsely — see below
export function LockPane({ onUnlock }: { onUnlock: (password: string) => Promise<boolean> }) {}
```

The reason is Next's TypeScript plugin (`"plugins": [{ "name": "next" }]` in
`apps/bracemark-web/tsconfig.json`). Its client-boundary rule warns 71007,
_"Props must be serializable for components in the `use client` entry file …
Rename `onSubmit` … to `onSubmitAction` to indicate it is a Server Action"_, on
every function-typed prop it sees. On a **real** server→client boundary that is
a genuine check. But the rule fires on _any_ file carrying the directive, not
just files a server component imports — the plugin's other rules gate on
`isAppEntryFile` (a `page.*`/`layout.*` inside the app dir), this one doesn't.
So a leaf component that only ever renders inside other client components gets
flagged for callbacks that never cross a boundary. Next's own source concedes
the check is nothing but a name match:

> there's no difference between a Server Action and a normal function until
> TypeScript exposes directives in the type of a function.
>
> — `next/dist/server/typescript/rules/client-boundary.js`

Taking the message's advice would rename ~every callback in the app to
`…Action`, asserting a Server Action where there is none. The `interface` is the
honest way out: the rule reads the first parameter's type and returns early
unless that type is an inline type literal (`ts.isTypeLiteralNode`), and an
`interface` declaration isn't one, so the check never runs.

Three things worth knowing before you touch this:

- **`type Props = { … }` does not work.** A type alias to an object literal
  still has a `TypeLiteralNode` as its symbol declaration, so the rule descends
  into it exactly as before. It has to be `interface`.
- **The warning never reaches CI.** `tsc` ignores `plugins` — that's
  language-service config, so it is editor-only. `npm run typecheck` and
  `next build` never saw it, which is why this convention is about noise, not
  correctness. The plugin's only knob is all-or-nothing
  (`{ "name": "next", "enabled": false }`), and turning it off would also lose
  the metadata-export, route-config and server-boundary checks that _do_ apply
  to real app entries.
- **Name it `<ComponentName>Props`.** Several of these files export more than
  one component (`table-kit.tsx` exports three), so a bare `Props` doesn't
  scale.

Only exported top-level components are checked, so components local to a file
are unaffected and can keep an inline literal. If the warnings ever reappear
after a Next upgrade, this is the first thing to re-check — the escape hatch
rests on that `isTypeLiteralNode` early return, not on a documented option.

### bundling bracemark-api

`bracemark-api` runs on **Cloudflare Workers**, with `src/worker.ts`
(`export default app`) as the entry. **wrangler** bundles it (esbuild under the
hood), inlining the workspace `@stxapps/*` packages from source — the same way
the web apps consume them, so the extensionless internal imports resolve.
Third-party deps (`hono`, `@hono/zod-validator`) are inlined too, since Workers
has no `node_modules` at runtime. There is **no Node entry** — bracemark-api does not
run on Node, so there is no `main.ts` / `@hono/node-server`.

Targets live in `apps/bracemark-api/package.json` under `nx.targets` (the same place
bracemark-web/bracemark-extension keep theirs). Since no plugin infers `build`/`deploy`
for this app, each target declares `"executor": "nx:run-commands"` **explicitly**
— the bare `options.command` form only resolves when a plugin already provides
the target to merge onto (as `@nx/next` does for bracemark-web's `build`):

- **dev** — `wrangler dev --env development`: runs the Worker in a local runtime
  (workerd/miniflare) with **local emulation** of D1/R2 (state under
  `.wrangler/`). The local-only `development` env in `wrangler.jsonc` supplies
  `CORS_ORIGINS=http://localhost:3000`. Add `--remote` to run on a real edge
  preview against the real bindings instead. Bindings live only under `env.*`,
  so `--env` is required.
- **build** — `wrangler deploy --env staging --dry-run --outdir dist`: bundles
  and validates without deploying (no auth needed). Real deploys use the
  `deploy` target (`wrangler deploy --env staging|production`); what each tier's
  hosts and bindings are called, and why the two tiers are isolated accounts, is
  in `docs/hosting.md`.
- **typecheck** — `tsc --noEmit` (wrangler/esbuild don't type-check); this is the
  type gate. Declared as an explicit `typecheck` **npm script** in
  `package.json` (`tsc --noEmit -p tsconfig.app.json && … -p tsconfig.spec.json`,
  app sources then specs) rather than left to the `@nx/js/typescript` plugin's
  inferred target: that inferred target is `tsc --build`-based and auto-disables
  itself into a green-exiting `echo` whenever a referenced tsconfig sets
  `noEmit: true` — which `tsconfig.spec.json` does (you don't emit test files).
  Left inferred, `npm run typecheck` would silently skip bracemark-api. An npm script
  named `typecheck` overrides the inferred target (the same reason bracemark-web's own
  `tsc --noEmit` script works), so nx runs the real `tsc`.

  Both passes are **self-contained — no prior build required.** `tsconfig.spec.json`
  deliberately **compiles the app sources directly** (`include: src/**/*.ts`) instead
  of pulling app types via a project `reference` to the composite `tsconfig.app.json`.
  A `tsc -p` reference resolves the referenced composite project's types from its
  emitted `dist/*.d.ts` — which this `--noEmit` typecheck never writes — so a
  reference made `npx nx typecheck @stxapps/bracemark-api` fail with `TS6305` on a clean
  clone or after any add/move/rename/delete under `src` (stale `dist/`). Compiling
  from source removes that `dist/` dependency entirely. The split still pulls its
  weight: the **app pass** (`tsconfig.app.json`, Workers-only types, no `node`) is
  the portability gate on app source; the **spec pass** adds the specs and
  `node` / `cloudflare:test` types. **Do not re-add the `references` block to
  `tsconfig.spec.json`** — it reintroduces the prebuilt-`dist/` requirement.

esbuild remains a single workspace-root devDependency for `@serwist/cli`'s
optional-peer service-worker build in `bracemark-web` (don't redeclare it per-app).

## hosting — origins, hosts, and the local production preview

Which app answers which hostname, why the origins are split the way they are, and
how to run a production build on your own machine. This is the half of the deploy
story that the **source depends on**: env files bake these hosts into bundles,
`CORS_ORIGINS` lists them, and the extractor's separate origin is a security
property the code is written to preserve.

Companions: [env-files.md](./env-files.md) for the config side (how each app
receives its per-environment values), [architecture.md](./architecture.md) for
what each app is, and [account.md](./account.md) for the threat model the CSP
below serves.

> **Staging is deployed.** The staging E2E run on 2026-10-09 verified the app,
> marketing site, both Workers and encrypted R2 file transfers. **The CSP is
> enforced on both tiers** as of the same day: all four CloudFront policies send
> `Content-Security-Policy` and no report-only header. Staging's then passed
> the whole staging suite with no document violating it; production serves no
> build yet, so its policy is checked by header and by a browser refusal, not by
> a journey. Results and what is still open:
> [e2e/STAGING.md](../e2e/STAGING.md).

### the hosts

Two deploy tiers, `staging` and `production`, on **two different registrable
domains** rather than one domain split by subdomain:

| tier         | site (marketing) | web (the app)        | api                  | extractor                  |
| ------------ | ---------------- | -------------------- | -------------------- | -------------------------- |
| `staging`    | `dryrunbase.com` | `app.dryrunbase.com` | `api.dryrunbase.com` | `extractor.dryrunbase.com` |
| `production` | `bracemark.com`  | `app.bracemark.com`  | `api.bracemark.com`  | `extractor.bracemark.com`  |

Production has a fifth host the table leaves out because nothing in this repo
deploys to it: `status.bracemark.com`, the status page, built and served from its
own repo on GitHub — [the status page](#the-status-page--statusbracemarkcom).

Within each domain the pattern is `<role>.<domain>`, and the site is the
exception that proves the rule — it has no `<role>.` label because it **is** the
zone apex. Why the two tiers don't share a domain is
[below](#why-staging-is-a-separate-registrable-domain).

**Stable custom domains are required, not a nicety.** The frontends bake their
API URL in at build time, so pointing a bundle at a `*.workers.dev` or
`*.cloudfront.net` name would mean rebuilding every app whenever an infra
subdomain changed.

**Each host names its app, and so does the env var that carries it** —
`NEXT_PUBLIC_EXTRACTOR_URL` → `extractor.*`, never `extract.*`. That agreement is
load-bearing rather than tidy: while the var was spelled
`NEXT_PUBLIC_EXTRACT_URL`, an `extract.` host got derived from the var name and
sat in `.env.production` as a host that appears in no table anywhere. Keep the
two spellings in step.

**Two web origins per tier, and both are real API clients.** `app.*` is the
application (bracemark-web); the **apex** is the marketing site
(bracemark-site), which also calls the api for public data — stats and the health
check. Both therefore appear in `CORS_ORIGINS`, and neither is a redirect-only
host. They are separate origins with different security headers, which is the
whole reason they are separate distributions rather than one site with a path
prefix.

**`app.*` is also the PWA scope.** bracemark-web ships a `display: standalone`
manifest with no explicit `scope`, so the scope derives from `start_url: "."` and
stops at that origin. The apex is outside it, which means any app → site
navigation is out-of-scope for an installed user and gets handed to the
platform's in-app browser rather than staying in the app window. That is correct
for the links it applies to — Settings → About and the legal pages are one-way
trips off the app — and it is exactly why sign-out is **not** one of them. See
[architecture.md](./architecture.md#apps), _apps_.

**The extractor is a separate Worker on its own origin**, never a route on the
api. It `fetch`es arbitrary user-supplied URLs, and keeping it off `api.*` is
what makes "`api.bracemark.com` never sees your library in plaintext" provable from the
code rather than asserted in prose. It has no storage bindings at all — no D1, no
R2, no Durable Objects. See [link-extraction-server.md](./link-extraction-server.md).

### crossing an origin — `window.location`, never the router

Two web origins means bracemark-web has navigations that leave it, and **which API
performs one is not a style choice**:

| destination                            | use                                                                                        |
| -------------------------------------- | ------------------------------------------------------------------------------------------ |
| **same origin** (`/links`, `/sign-in`) | `next/navigation` — `redirect()` in render, `router.push`/`replace` in handlers            |
| **another origin** (the apex, legal)   | `window.location.replace` / `.assign`, from an effect or handler — **never during render** |

Same-origin is where the router earns its keep: a client-side transition, no
document reboot, no re-reading the session out of IndexedDB, and `redirect()` in a
gate's render throws before commit so protected content never paints.

Cross-origin it earns nothing and costs something real. Hand `redirect()` or
`router.replace()` an external URL and both land in the same place —
`navigate-reducer` sets `mpaNavigation`, which `app-router.tsx` handles by calling
`location.replace` **and then throwing mid-render**, under a comment that reads
_"This is a side effect in render. Don't try this at home, kids."_ It stays thrown
only while nothing dispatches to the router; anything that does clears the flag, so
the next render runs past the throw with more hooks than the aborted one, React
fails with _"Rendered more hooks than during the previous render"_, and that error
takes the pending navigation down with it. The user ends up stranded on the page
they were trying to leave. There is nothing on the other side of the trade: no
prefetch, no client transition, no history entry to reuse — the browser is
leaving. All the router adds is a state machine a concurrent dispatch can disturb.

This is not theoretical and it is not silent: sign-out crashed exactly this way,
and `e2e/web/account.e2e.ts` still fails if the exit is put back through
`redirect()`. Sign-out is the one navigation this applies to today
(`components/auth-guard.tsx` — see [data-lifecycle.md](./data-lifecycle.md), _the
sign-out teardown_, for the other half of that defence); Settings → About and the
legal pages are ordinary `<a>` links, which is the third correct answer whenever
the user is the one choosing to leave. Note the PWA-scope caveat above: an
installed sign-out stays on this origin rather than leaving for the apex at all.

### why staging is a separate registrable domain

Staging lives on `dryrunbase.com` rather than anywhere under `bracemark.com`.
This is forced, not stylistic — a hard Cloudflare constraint meeting the two-tier
isolation:

- **Each tier is its own Cloudflare account**, and **a zone lives in exactly one
  account.** `bracemark.com` is in the production account.
- **A Workers custom domain requires its zone to be in the same account as the
  Worker**, so the staging api and extractor need a zone the _staging_ account
  owns.
- Therefore staging hosts cannot be children of `bracemark.com` — flat
  (`staging-app.bracemark.com`) or nested (`app.staging.bracemark.com`) alike,
  because both resolve out of the production account's zone.

> **This supersedes an earlier design.** Staging used to nest under
> `staging.bracemark.com`, delegated to the staging account as its own zone via
> `NS` records. **That does not work on a non-Enterprise plan:** Cloudflare only
> accepts an apex domain when adding a site, and treating a subdomain as an
> independent zone ("Subdomain support") is
> [an Enterprise-only feature](https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-subdomain/).
> On every other plan a subdomain is just a DNS record inside the parent zone —
> which puts it in the production account, defeating the isolation.

Folding staging into the production account was the other way out, and it was
rejected: it would put staging and production D1/R2 under one set of credentials
and one blast radius, which is the single thing the two-account split exists to
prevent. A second domain costs ~$10–15/year and that isolation is worth more.

It also turns out **cleaner** than the design it replaces. Staging is now a plain
apex zone, so a one-label `*.dryrunbase.com` wildcard covers `app.`, `api.` and
`extractor.` — no two-label wildcard, no delegation records, and `bracemark.com`
never references staging at all. Production keeps the clean apex hosts that end
users actually see.

**The cost of a real domain: staging is as crawlable as production.** Nothing
about `dryrunbase.com` is private — it resolves publicly and serves the same
pages. Both static apps therefore generate `robots.txt` per tier from
`src/app/robots.ts` and emit `Disallow: /` on staging; they shipped an identical
allow-everything static file in both tiers until that existed, which duplicated
the whole marketing site on a second indexable domain. The switch is
`ALLOW_INDEXING`, required in every env file —
[env-files.md](./env-files.md#robotstxt-is-per-tier) has the reasoning, including
why staging gets no `noindex` meta tag to go with it.

The name had to be **obviously not the product**, and `dryrunbase.com` is: "dry
run" is what a staging tier does, and nothing in it reads as Bracemark. It
carries none of the brand's SEO or trademark weight, which is precisely what a
staging host should be worth.

### checking the deployed candidate

`npm run e2e:web:staging` tests the deployed app at `app.dryrunbase.com` and
marketing site at `dryrunbase.com`, with the real Workers and R2.
(`npm run e2e:extension:staging` drives this checkout's staging browser-extension build
against the same tier; it is the only run that reaches R2 from a
`chrome-extension://` origin — `e2e/STAGING.md`, _browser extension_.) It checks
HTML, security headers, app build identity, Worker CORS and deliberate browser
CSP refusals on both origins. `--include-trait security` runs the deployment
checks alone. Three things hold the policy, and each catches what the other two
cannot:

- **the refusals** — the browser must raise an `enforce` violation for an
  unapproved script and an unapproved connection. A report-only header fails
  them, which is the point: it blocks nothing.
- **the pinned header** — `e2e/staging/policy.ts` is the whole policy, source by
  source, and the hosting case compares it with what CloudFront sends. A refusal
  cannot see what a policy _allows_, so `'unsafe-eval'` added to quiet a console
  message, a wildcard R2 host or the other tier's api would all pass it.
- **the violation guard** — every signed-in journey fails if the browser reports
  a CSP violation along the way (`e2e/web/fixtures/csp.ts`), asserted or not.
  That is what catches a host the policy is _missing_.

The test runner changes no CDN policy and deploys nothing. Its one write outside
the app is a `manual` purchase row in staging's D1, for the two server-extraction
journeys that need a paid plan — made with a D1-only token of its own, never the
deploy token below. Operational details and coverage limits:
[e2e/STAGING.md](../e2e/STAGING.md).

**Production is not a runner target**, so none of that runs there. What can is
`npx nx check:headers @stxapps/e2e -- production`: the same header comparison
and the same browser refusals, which create nothing and need no build behind the
CDN. It says the policy is the designed one and is enforced. It cannot say a
build works under it — the first production deploy needs that looked at by hand.

### security headers — where the CSP has to live

bracemark-web is `output: 'export'`, so **there is no Next server and
`next.config`'s `headers()` never runs**. The CSP that [account.md](./account.md)
names as the XSS mitigation for the bearer token and encryption key in IndexedDB
can therefore only be set by the CDN in front of the bucket. Note the trap in the
provider names: only bracemark-api and bracemark-extractor run on **Cloudflare**,
and they serve JSON rather than HTML, so the app's CSP is a **CloudFront**
artifact even though the backend is on Cloudflare.

One policy per tier, not one shared policy, because `connect-src` must name that
tier's own api and extractor origins. Keep them otherwise identical.

**It is enforced, on both tiers and both apps.** It shipped as
`Content-Security-Policy-Report-Only` first and moved to the enforcing header
once staging served a build to run against. Three consequences of that:

- **A violation is now a broken feature, and still a silent one.** The policy
  carries no `report-uri`, so the only record is the console of the browser that
  hit it. What stands in for a report endpoint is the staging suite's violation
  guard (_checking the deployed candidate_, above) — which sees only what a
  journey walks through.
- **Change the CDN's policy and `e2e/staging/policy.ts` in the same pass**, and
  staging before production. The pinned header goes red on any difference in
  either direction, so the table is where a new host gets argued for.
- **Trial a tightening as Report-Only _beside_ the enforcing header**, never in
  place of it: the two are independent headers, and swapping one for the other
  turns the protection off for the length of the trial. The guard counts a
  report-only violation as a failure too, so the suite says what the candidate
  would break.

The constraints baked in:

- `script-src` needs `'wasm-unsafe-eval'` — hash-wasm's Argon2.
- **`'unsafe-eval'` is deliberately absent, and one thing in the source keeps it
  that way.** zod 4 JIT-compiles a parser for every object schema through
  `new Function`, and probes for eval support with a `new Function('')` whose
  _caught_ throw is still a reported violation — so a bare `import { z } from 'zod'`
  anywhere puts an `eval` violation in the console on every page load, with the app
  working perfectly either way. `packages/shared/src/zod.ts` sets zod's `jitless`
  and re-exports `z`; lint restricts the bare specifier. That costs nothing (no
  runtime we ship to can eval), but it has to be set before a schema is
  constructed, not before it is parsed. →
  [api-contracts.md](./api-contracts.md#z-comes-from-shared-and-it-is-jitless).
- A static export cannot mint per-request nonces, so Next's inline bootstrap
  scripts need either a build-time hash union (regenerated every deploy) or
  `'unsafe-inline'`, with `connect-src` as the load-bearing exfiltration block.
- `worker-src 'self' blob:` — **which half Turbopack's workers need changed in
  Next 16.2, so keep both.** The serwist service worker registers from a
  same-origin script, so it needs `'self'`. The Argon2 worker
  (`new Worker(new URL('./argon2.worker.ts', import.meta.url))`) needed `blob:` up
  to Next 16.1, whose runtime started it from a small bootstrap `Blob`. Since 16.2
  it starts from a same-origin file, `_next/static/chunks/turbopack-worker-….js`,
  and needs `'self'`. `blob:` stays for zip.js's codec workers
  ([data-lifecycle.md](./data-lifecycle.md)) and for an older build still open or
  rolled back to. A refused Argon2 worker no longer stops a sign-in: the key is
  derived on the main thread ([account.md](./account.md), _the derivation
  pipeline_), so the symptom is a frozen page and a console line.
- `connect-src` is `'self'`, that tier's api and extractor origins, **and that
  tier's R2 endpoint** — `https://<cloudflare-account-id>.r2.cloudflarestorage.com`.
  R2 is the one that gets forgotten, because it is the one data path that need
  not touch the api: `packages/web-react/src/sync/r2.ts` PUTs and GETs the
  encrypted blobs over whatever URL `files/sign` answered, and that is a presign
  of R2 whenever the api serving the page's build predates the blob route, or a
  build that predates it is the one running
  ([local-first-sync.md](./local-first-sync.md), _the blob route_). A current
  build against a current api goes through the api's own origin instead, so a
  staging run of today's checkout no longer exercises R2 here at all — which is
  exactly why the entry has to stay until no such build or api is left, not until
  a test notices. Omit it while one is and the app still signs
  in, still lists links, and silently loses every image, screenshot and page copy —
  a console violation is the only symptom, and local runners do not execute
  under a CSP. The staging image-import/cross-profile case exercised this path
  with the deployed headers, and its violation guard fails on the violation
  itself rather than on the missing image — but against a tier serving the blob
  route it moves its images through the api, so it now guards the api origin's
  entry, not this one. Name the tier's **exact** account host rather than
  `https://*.r2.cloudflarestorage.com`; the wildcard authorises every Cloudflare
  account's R2 as a destination, and the id it hides is already visible to any
  signed-in user in devtools.
- `img-src` needs `blob:`. Favicons and link images are decrypted locally and
  rendered from `URL.createObjectURL` (`use-object-url.ts`, behind
  `use-favicon-url.ts` and `use-image-file-url.ts`), never fetched from the site
  they came from — which is also why neither `img-src` nor `connect-src` needs a
  bare `https:`. Extraction and favicon fetches go through the extractor origin,
  and that property is worth more than any directive here: keep it.
- Both of the above are what makes `'unsafe-inline'` on `script-src` survivable,
  so every host added to `connect-src` widens the one control that is holding —
  add deliberately.
- `frame-ancestors` is ignored in a `<meta>` tag and only works from a real
  header, which is another reason this cannot live in the app.
- **Paddle.js** ([iap.md](./iap.md)) loads from Paddle's CDN and opens checkout as
  an overlay `<iframe>`. Every host involved (`cdn.paddle.com`, `buy.paddle.com`,
  `checkout-service.paddle.com`, and their `sandbox-*` peers) is one label under
  `paddle.com`, so a single `https://*.paddle.com` per directive covers sandbox
  and live alike — the Paddle allowances are **identical across tiers**, and only
  the api, extractor and R2 `connect-src` hosts differ. Add it to `script-src`,
  `frame-src`, `connect-src`, `img-src` and `style-src`. The `connect-src` entry
  is the one that widens the exfiltration block above; that is the price of
  overlay checkout. Re-check this against Paddle's own CSP guidance at
  integration time.
- **The ProfitWell violation on production is expected — never allowlist it.**
  On the live tier, Paddle.js injects a second script by itself:
  `https://public.profitwell.com/js/profitwell.js?auth=<the client token>`,
  which is Paddle Retain (formerly ProfitWell: churn analytics, cancellation
  flows, in-app messages). We don't ask for it. `lib/paddle.ts` passes no
  `pwCustomer`, and Paddle documents Retain as built into Paddle.js, so there is
  no separate snippet to leave out. Our `script-src` blocks it, and Chrome logs
  `Loading the script 'https://public.profitwell.com/…' violates … "script-src …"`
  from Paddle's `profitwell.gateway.ts` whenever Settings → Subscription loads
  Paddle.js. **Keep it that way.** `public.profitwell.com` is not under
  `*.paddle.com`, so it is a second third-party script from a second origin, and
  admitting it falsifies the sentence /privacy and the FAQ's _trackers_ answer
  both print: one screen loads Paddle's script, and that script is the only
  third-party code in Bracemark. It would also put analytics on that screen,
  next to the FAQ's "We ship no analytics or advertising code". The block costs nothing we use: we don't run
  Retain, and price preview and the overlay checkout come from `*.paddle.com`
  alone. Three things keep the line from being noticed:
  - **It only happens in production.** Paddle's own wording is "Paddle.js
    doesn't load Retain on sandbox accounts". Development and staging run
    against the sandbox, so `IAP-WEB-001` on staging and the staging CSP guard
    that fails on any violation ([e2e.md](./e2e.md)) can never see it. A
    production console is the only place it shows up.
  - **There is no opt-out in the integration.** Paddle documents none for
    Paddle.js (Retain is listed as "optional", and that means passing
    `pwCustomer`, not a switch for the injection). If a Retain toggle on the
    live account's dashboard turns out to stop the injection, prefer that over
    living with the line. It is account config, not code, so check it when the
    live account is set up again.
  - **The console line is the cost, and it is accepted.** A policy edit is the
    only way to silence it, and that edit is the one this bullet exists to
    prevent. If someone reports it as a bug, point them here.

**The other security headers are not the CSP and are not free of choices.** HSTS,
`nosniff` and a `strict-origin-when-cross-origin` referrer policy are the
uncontroversial three. Two are not:
`X-Frame-Options` should be **`DENY`**, agreeing with `frame-ancestors 'none'` —
nothing frames either app, and Paddle is the app framing _them_. And
**`X-XSS-Protection` should be omitted**, not set: the auditor it enabled is gone
from Chrome and Edge, was never in Firefox, and had bypasses that could leak
cross-origin data. It is in every "security headers" preset you will be offered,
including AWS's own managed one, which is the only reason it needs saying.

Two more sit outside every such preset and are worth setting by hand.
**`Cross-Origin-Opener-Policy: same-origin-allow-popups`** severs `window.opener`
for anything that opens the app cross-origin, which is worth more here than on an
ordinary site given what the app holds in memory — `same-origin-allow-popups`
rather than plain `same-origin` so a popup the app itself opens keeps working
(Settings → Subscription reaches Paddle's portal through `window.open`). And a
**`Permissions-Policy`** disabling the features neither app uses — camera,
microphone, geolocation, and the sensor family. **`payment` stays out of that
list, deliberately — naming it in either direction breaks checkout.** Its
default allowlist is `self`, which lets the page delegate it through an iframe's
`allow` attribute, and Paddle.js creates its checkout iframe (overlay and inline
alike) with `allow="payment"` — that delegation is what gives Apple Pay and
Google Pay in the checkout the Payment Request API. `payment=()` would take the
wallets away. Naming Paddle's origin instead would pin one host into a header
that must track whichever one Paddle.js loads — the checkout host differs
between sandbox and live, so the two tiers would need different values — and a
Permissions-Policy allowlist takes exact origins, so the `https://*.paddle.com`
wildcard that works throughout the CSP is invalid in it. COEP is not wanted — it
buys cross-origin isolation for `SharedArrayBuffer`, which the Argon2 worker does
not need.

**`Connection-Allowlist` is deliberately absent, because it blocks the product.**
It reads like the fix for the gap this section keeps circling: a
[separate response header](https://github.com/WICG/connection-allowlists), not a
CSP directive, that shipped in Chrome 152. It is deny-by-default over fetches,
WebRTC, DNS prefetch and navigations, and `connect-src` covers only the first of
those. Navigations are the catch. Tested
2026-11-02 in Chrome 156, with a local page sending
`Connection-Allowlist: (response-origin)`: a `fetch` to another origin, a real
click on a `target="_blank"` link, a real click on a same-tab link, and
`window.open(url, '_blank', 'noopener')` were all blocked, and all four reached
the other origin without the header. A saved link can point anywhere, so no list
can name the destinations, and opening one is what the app is for.

- **There is nothing to carve out with.** Beyond the patterns the header takes
  only `redirects`, `webrtc` and `report-to`. `"https://*/*"` would let links
  through and let everything else through with them.
- **Per-route doesn't rescue it.** `/sign-in` could carry a list, but the spec
  warns that a same-origin context with a looser policy escapes a stricter one,
  and the key lives in IndexedDB where every route can read it. A client-side
  hop would also keep the first document's policy, which would then block links
  on `/links`. That last part is reasoning, not a test.
- **`-Report-Only` is not a harmless first step here.** In the same test it
  blocked nothing and printed nothing to the console, so it needs a `report-to`
  endpoint to say anything at all, which is new collection for /privacy to
  describe, to learn what this paragraph already says.

Reopen this if the header gains a way to exempt navigations. The explainer floats
one (`allow-navigation={same-origin,same-site,cross-origin}`), and with it this
would be worth adding on top of the CSP in Chromium browsers, whatever other
vendors do. Until then the stronger move is the other half of the problem above:
replacing `script-src 'unsafe-inline'` with a build-time hash union, which stops
injected script instead of limiting where it can send things.

**The marketing site gets its own, much smaller policy — do not reuse the app's.**
The apex holds no credentials, runs no crypto and has no service worker, so it
needs none of `wasm-unsafe-eval` or the Paddle allowances; checkout happens in
the app. A tight `default-src 'self'` plus its tier's api origin in `connect-src`
is almost the whole policy. Copying bracemark-web's would silently widen the apex
to every host the app needs, for nothing.

**The one addition is `worker-src 'self' blob:`.** The site does run a dedicated
worker, the bookmark converter's (`src/app/tools/bookmark-converter/`), and
Turbopack starts it exactly as it does the app's Argon2 worker (above): from a
`blob:` up to Next 16.1, from the site's own origin since 16.2. The policy was
`worker-src blob:` alone, and the first 16.5 build on staging had every file
answered with "Could not check this file" while the rest of the site looked fine
(2026-12-24). Both tiers' headers gained `'self'` the same day; `blob:` stays until no
older build can be served. The
converter now falls back to the main thread when its worker is refused
(`convert-file.ts`), so a wrong header costs a frozen page rather than the tool, and
`STAGING-CSP-005` is what still fails on it.

**The demo clip needs nothing, and that is why it is a file.** The launch post
plays an mp4 from `public/video/` (`<DemoClip />`,
`apps/bracemark-site/src/components/mdx-components.tsx`). The policy has no
`media-src`, so the browser falls back to `default-src 'self'`, which a
same-origin file satisfies. A hosted player is the other way to put a video on a
page and it costs two things at once: a `frame-src` for someone else's origin in
both tiers' policies and in `e2e/staging/policy.ts`, and the sentence /privacy
and the FAQ both print — that Bracemark loads no third-party code outside one
screen of the app. Serving it from a second bucket or a media subdomain would
keep the sentence and still need a `media-src`; under `public/` it rides the
deploy that already exists, and CloudFront answers the `Range` requests Safari
will not play a video without.

### clean URLs — the CloudFront function

`tools/cloudfront/rewrite-url.js`, associated with the **viewer request** event on
both of a tier's distributions.

The buckets are private and reached through an Origin Access Control, so the origin
is the S3 **API**, not an S3 website endpoint: no index document, no directory
semantics, no clean URLs. `next build` writes the page for `/support` to the key
`support.html`, which means that without a function the only URL that works is
`/support.html`. Everything either app's URL space assumes is this one file:

| request                                   | what happens                                                                    |
| ----------------------------------------- | ------------------------------------------------------------------------------- |
| `www.<domain>/x`                          | 301 to the apex (only the site has a `www.` alias)                              |
| `/support/`, `/support///`                | 301, trailing slashes stripped                                                  |
| `/support.html`                           | 301 to `/support` — `/index.html` is exempt, see below                          |
| `/`                                       | rewritten to `/index.html`                                                      |
| `/favicon.ico`, `/_next/**`, `/links.txt` | passed through — a dot in the last segment means a real file                    |
| `/.well-known/security.txt`               | passed through by that same rule ([below](#well-knownsecuritytxt))              |
| `/.well-known/apple-developer-merchant…`  | passed through by exact path — no dot ([below](#apple-pay-domain-verification)) |
| `/settings/misc`                          | rewritten to the key `settings/misc.html`                                       |

The redirect rules are evaluated together and emit **one** 301, so
`https://www.bracemark.com/support/` is a single hop, and every redirect carries the
query string through verbatim and lands on an absolute `https://` URL. Both of those
matter: `/links?list=inbox&q=…` is bracemark-web's whole addressing scheme
([search.md](./search.md)), and a redirect built from the request path alone is an
open redirect — a request for `//evil.com/` would answer `Location: //evil.com`,
which a browser reads as scheme-relative and follows off-site.

**What the distribution has to be configured with, for the above to hold:**

- **No default root object.** The function serves `/` itself, so the setting is
  redundant — and when it is set, CloudFront may resolve `/` to `/index.html` before
  the function runs, which is what `/index.html`'s exemption from the `.html`
  redirect is guarding. Without the exemption the two together answer the apex
  homepage with a 301 to `/index` (the rule strips the extension, so it does not
  produce `/`), cached for an hour. Leave the field empty; the exemption is there
  because "distribution has no default root object" is something a compliance
  scanner will flag as missing, and someone will eventually fill it in.

  The exemption is why the root is the one page with two live URLs — `/index.html`
  and `/index` both answer 200 beside `/`, and only the page's own
  `<link rel="canonical">` (the bare origin, [below](#sitemapxml-and-json-ld))
  tells a search engine which one counts. Redirecting them (`/index.html` → `/`) is a one-line change and is
  deliberately not made: it converts that same misconfiguration from an ugly
  redirect into an **infinite** one on `/`, taking the homepage down, and the
  function cannot detect the case — a default-root-object rewrite arrives
  byte-identical to a viewer requesting `/index.html`. If the duplicates ever need
  to go, drop the two keys at the origin instead of redirecting them.

- **Custom error responses: 403 _and_ 404 → `/404.html`, with response code 404.** A
  path matching no key (`/nope` → `/nope.html`) 404s at S3, or 403s if the bucket
  policy grants only `s3:GetObject` and not `s3:ListBucket` — this is what turns
  either into each app's own 404 page (`not-found.tsx`). CloudFront fetches that page
  itself, so it does not come back through the function.
- The **CSP and the other security headers** belong to a response headers policy, not
  to this function — _[security headers](#security-headers--where-the-csp-has-to-live)_
  above.

A deploy touches none of it: `deploy-static.sh` uploads objects and invalidates.

**One function per tier — `rewrite-url-staging`, `rewrite-url-production` — each
shared by that tier's two distributions, and both published from this one file.**
Sharing within a tier is the point: web and site want identical rules, and one
publish updates both.

Splitting across tiers is a deliberate copy rather than a constraint, and it is the
only thing that makes a change testable. A function has exactly two stages,
`DEVELOPMENT` and `LIVE`, and publishing promotes the code to every associated
distribution at once — no per-distribution rollout, no canary. One function across
all four distributions would make every publish a production publish. So: edit the
file, push it to the staging function, test, publish, click through
`dryrunbase.com` and `app.dryrunbase.com`, then send the identical file to
production.

```bash
# once per tier
aws cloudfront create-function --name rewrite-url-staging \
  --function-config 'Comment=clean URLs for the static sites,Runtime=cloudfront-js-2.0' \
  --function-code fileb://tools/cloudfront/rewrite-url.js

# every change after that: update -> test -> publish (each --if-match takes the
# ETag the previous call returned)
aws cloudfront update-function  --name rewrite-url-staging --if-match <ETag> \
  --function-config 'Comment=clean URLs for the static sites,Runtime=cloudfront-js-2.0' \
  --function-code fileb://tools/cloudfront/rewrite-url.js
aws cloudfront test-function    --name rewrite-url-staging --if-match <ETag> \
  --stage DEVELOPMENT --event-object fileb://event.json
aws cloudfront publish-function --name rewrite-url-staging --if-match <ETag>
```

`test-function` runs the real runtime against an event object you write by hand (the
shape is in [AWS's event-structure reference](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/functions-event-structure.html))
and reports compute utilization alongside the result. It is the only faithful test
there is: `nx start` serves the export through `serve`, whose own `index.html`
resolution exercises none of these rules
([below](#previewing-a-production-build-locally--nx-start)).

`tools/cloudfront/rewrite-url.test.mjs` pins the table above — `npm run test:cloudfront`,
node's own runner, 200ms, deliberately outside `npm run test` (docs/testing.md, _the
things outside the two runners_). It cannot judge runtime compatibility or compute
utilization, so it comes before `test-function` rather than instead of it. What it is
really there for is the two rules whose deletion is otherwise silent: the `/index.html`
exemption and the absolute `Location`.

**The file must stay under 10 KB, comments included** — a CloudFront quota that
can't be raised. It sits at roughly 8.5 KB, so a long new comment is a real budget
question rather than a theoretical one; the test asserts the ceiling, so it fails in
node rather than at `create-function`.

### request logging on the static hosts

⚠ **Off, published, and declared nowhere in this repo.** The four distributions
and their four buckets are configured in AWS, not in a file here, so nothing —
no lint rule, no type error, no test in either runner — can notice logging being
switched on. Two things make that more than housekeeping:

- **bracemark-web's page URL can carry words a person typed.** A search is the
  URL ([search.md](./search.md), _the query is the URL_), and a page load goes to
  the origin first, so CloudFront receives those words in a request line — and
  again in the `Referer` of any same-origin request made from that page, which a
  standard log records as a field of its own. It
  **sees** them regardless; whether they are **written down** is this setting.
- **/privacy says we keep no copy** — "we keep no separate copy of our own" of
  the request data, and of those search words by name
  (`apps/bracemark-site/src/app/privacy/page.tsx`, _Technical and security
  data_). A CloudFront standard log delivered to a bucket of ours would be
  exactly that copy, under a retention period we would then be choosing. The
  sentence's one carve-out, counters for our limits and abuse, each deleted
  shortly after the period it counts, covers the api's signup cap
  ([account.md](./account.md), _creating an account_), its monthly transfer
  count ([local-first-sync.md](./local-first-sync.md), _authorization & quota_)
  and the Workers' per-second limiters. A request log is not a counter and has
  no period to end, so it doesn't fall inside it.

Read back with the AWS CLI on 2026-10-13, both tiers:

| what                                                        | all four                          |
| ----------------------------------------------------------- | --------------------------------- |
| distribution `Logging.Enabled` (standard logging to S3)     | `false`, no bucket                |
| real-time log configs (account-wide list, and per behavior) | none                              |
| WAF web ACL (its own request log)                           | none attached                     |
| Lambda@Edge associations                                    | none                              |
| the viewer-request function, `LIVE` stage                   | byte-identical to the repo's file |
| bucket server access logging                                | not configured                    |

And three account-wide reads, which are not per distribution:

| what                                                          | the account |
| ------------------------------------------------------------- | ----------- |
| CloudWatch log deliveries — sources, deliveries, destinations | none        |
| a `/aws/cloudfront/function/…` log group                      | none exists |
| CloudTrail trails, every region                               | none        |

The function matters because a CloudFront Function's `console.log` is its own
log channel, to CloudWatch, and `rewrite-url.js` reads the query string to
rebuild a redirect's `Location`. It logs nothing, the deployed copy is the
tracked one, and the log group such a line would create has never been made.
Both bracemark-web distributions use the managed `CachingOptimized` cache policy
with no origin request policy, which forwards no query string to S3, so the
words stop at the edge either way.

**The deliveries row is the one a read of the distribution misses.** CloudFront
has two standard-logging mechanisms, and the newer one is set up as a CloudWatch
Logs _delivery_ rather than on the distribution, so `Logging.Enabled: false`
says nothing about it. It is also the one a console walkthrough is likeliest to
create. No trail means no CloudTrail data events on the buckets either — those
would have recorded object reads by key, not a viewer's query string.

To repeat the read after any change in the AWS console:

```sh
aws cloudfront get-distribution-config --id <id> \
  --query 'DistributionConfig.{log:Logging,waf:WebACLId,rt:DefaultCacheBehavior.RealtimeLogConfigArn}'
aws cloudfront list-realtime-log-configs
aws s3api get-bucket-logging --bucket <bucket>   # prints nothing when off
aws logs describe-delivery-sources --region us-east-1
aws logs describe-log-groups --region us-east-1 --query 'logGroups[].logGroupName'
aws cloudtrail list-trails
```

The last three need more than the deploy permissions: an identity holding only
CloudFront and S3 access is refused them, and a refusal is not an empty list.
`CloudWatchLogsReadOnlyAccess` and `AWSCloudTrail_ReadOnlyAccess` are enough.

**Turning any of it on is a /privacy change first.** If a fault ever needs
access logs, the page says so before the setting moves, and the search words in
the request line are the reason the order matters.

### the status page — `status.bracemark.com`

Whether each part of production is answering, at an address that does not go
down with it. **It is not in this repo**: `github.com/stxapps/bracemark-status`,
public, AGPL-3.0 like this one, no dependencies. Its README has the mechanics —
what a check is, how the record is kept, how to write an incident — and this
section has only what binds the two repos together.

**Why GitHub, and why that is the whole design.** The API and the link-preview
service run on Cloudflare; the marketing site and the web app are served by
CloudFront. A status page on either provider shares a failure with half of what
it reports on — Cloudflare Pages was rejected for exactly that. GitHub Actions
runs the checks (every 15 minutes, off the hour; minutes are free in a public
repo) and GitHub Pages serves the result, so neither the checker nor the page
depends on what it watches. GitHub's own cron skips most of the runs it is asked
for, so a Google Cloud Scheduler job starts each run through `workflow_dispatch`,
and the cron line stays as the fallback and as the clock that notices if the
dispatches stop. Production only — staging has no status page. The marketing site links to it
from the footer's Company column, /support and the FAQ's `status` answer, and
both apps link to it from Settings → About — all through `STATUS` in
`packages/shared/src/brand/brand.ts`. Not from a sync error: the same message
covers "you are offline", where a link to a page you cannot load points the
blame the wrong way, and errors keep their fixed shape
([brand-assets.md](./brand-assets.md), _errors have a fixed shape_).

**What it requests**, from GitHub's runners, up to three tries of 10 seconds
each:

| part                    | request                                  | up when                   |
| ----------------------- | ---------------------------------------- | ------------------------- |
| the website             | `https://bracemark.com/`                 | 2xx                       |
| the web app             | `https://app.bracemark.com/`             | 2xx                       |
| our API                 | `https://api.bracemark.com/health`       | 2xx and `{"status":"ok"}` |
| link-extraction service | `https://extractor.bracemark.com/health` | 2xx and `{"status":"ok"}` |

⚠ **Both `/health` routes are a contract with another repo.** Moving one,
putting it behind auth or a rate limit a GitHub runner can trip, or changing its
body shape marks that Worker **down** on a public page, and nothing in this repo
— no type, no test — knows the status page exists. The routes carry a comment
saying so (`apps/bracemark-api/src/app.ts`, `apps/bracemark-extractor/src/app.ts`).
Note what `/health` does **not** prove: it answers from the Worker without
touching D1, R2 or the Durable Object, so "up" means the Worker answers, not that
sync works. A deeper probe is a change to the route, made here, with its cost
(each check would then read storage) weighed here.

⚠ **What starts the checks can't live on Cloudflare or AWS either.** A cron
trigger on a Worker in this repo is the obvious, convenient home for that
dispatch, and the wrong one: it would stop along with the API, on the one day
the page is needed. The trigger is on Google because Google is neither. The
token, the job and the fallback are in the status repo's README.

⚠ **The `CNAME` is DNS only — grey cloud, never proxied.** The record is
`status → stxapps.github.io` in the `bracemark.com` zone. Proxied, the page would
be served through the Cloudflare network it exists to be independent of, and
GitHub could not issue its certificate. What stays shared even unproxied is the
DNS itself: the zone is Cloudflare's, so a Cloudflare DNS outage takes the name
down too, and the page says so in its own _How this page works_. Moving that
one name to a non-Cloudflare DNS provider would need a separate domain; it was
judged not worth it.

⚠ **/privacy names GitHub, and the page's own copy makes the trackers claim.**
/privacy's scope line lists `status.bracemark.com`, _Technical and security
data_ names GitHub as a holder of request logs, and _Who else processes it_
lists it — all for this page alone. The page loads nothing from any other
origin (a `default-src 'none'` CSP meta tag, and a test in its repo), which is
what keeps the FAQ's _trackers_ answer — "anywhere in Bracemark" — true of it.
Adding an analytics script, a font CDN or an embedded widget to the status page
falsifies both, from a repo whose CI cannot see either sentence. Its user-facing
copy is held to [brand-assets.md](./brand-assets.md) (_the voice_, _terminology_)
like any other surface; the two Workers carry their terminology names there.

### `/.well-known/security.txt`

RFC 9116, served from the site only, and the first URL a security researcher
fetches — it 404'd for the whole of this site's public life while `SECURITY.md` in
the repository already carried every fact it needed.

It is a **route handler** (`apps/bracemark-site/src/app/.well-known/security.txt/route.ts`,
`export const dynamic = 'force-static'`, the same declaration `app/robots.ts`
needs under `output: 'export'`), not a file in `public/`, for exactly one field.
RFC 9116 makes `Expires` mandatory and recommends under a year, so a hand-written
file dated the day it was added becomes an **invalid** document on a schedule
nobody set — and an expired security.txt reads as an abandoned one, which is worse
than none. Deriving it from the build date renews it on every deploy and bounds
the failure at how long we go without shipping. Note this is the opposite call
from `TERMS_UPDATED` / `PRIVACY_UPDATED` in `lib/site.ts`, which are typed by hand
on purpose: those **date a claim** and must move only when a human decides the
document changed. This dates nothing — it is a freshness marker on a contact
address.

Three things it depends on, none of which announces itself:

- **The export writes the dotfolder and the deploy syncs it.** `next build` emits
  `out/.well-known/security.txt`, and `deploy-static.sh`'s `aws s3 sync` of
  `$OUT_DIR` carries hidden directories with no extra flag. Verified in the
  export, not assumed.
- **The CloudFront function passes it through on the dot in `security.txt`**, not
  on anything about `.well-known` — the leading dot on the folder is incidental
  and must stay that way. `rewrite-url.test.mjs` pins the case, because a rule
  that grew a dotfolder branch would take the file off the air with a 404 nobody
  on our side ever requests.
- **`Canonical` takes `SITE_URL`**, which is hard-coded to production for the
  reason `lib/site.ts` gives, so a staging build publishes production's canonical.
  Same cosmetic mismatch as `og:url` there, and it costs nothing: staging is
  `Disallow: /` and nobody fetches this from it. It is _not_ caught by
  `verify_tier`, whose forbidden list is built from `NEXT_PUBLIC_*_URL` origins
  only — the bare apex is not one of them, which is the same reason the
  `/extractor` User-Agent survives a staging deploy
  ([above](#deploying-the-static-sites--deploy-staticsh)).

**`Policy:` points at `/security`, not at `SECURITY.md` on GitHub.** It pointed
at the file first, because for a stretch the file was the only policy document
there was. An on-origin target is better for the same reason `Canonical` exists: a
researcher holding this file is holding a claim about `bracemark.com`, and
resolving it should not depend on a link to a third-party host still pointing
where it did. `/security` prints the windows itself and links the repository for
the scope.

**The disclosure windows are committed in FOUR places**, and the values are no
longer typed in any of them but one: `SECURITY.md`, the "Reporting a security
problem" block on /support, the reporting section on /security, and — indirectly —
the `Policy:` line here, which decides which of the other three a researcher's
tooling reads first. Moving one and missing another is not a cosmetic slip: it
publishes two different promises to the one audience that reads a missed window as
a stall and goes public, and it fails no lint rule, no type check and no build.

The windows themselves live in `SECURITY_ACK_WINDOW` / `SECURITY_TRIAGE_WINDOW`
(`apps/bracemark-site/src/lib/site.ts`), so the two pages cannot disagree with each
other. `SECURITY.md` is markdown and can import nothing, so its copy stays typed
and `app/security/reporting-terms.spec.tsx` holds it — and the rendered text of
both pages — against those constants, plus the no-bounty statement and the
credit-you sentence, which are phrased per surface and so are asserted as present
rather than verbatim. The two fields on this file that decide where a report lands,
`Contact` and `Policy`, are pinned by `route.spec.ts` beside it (`@jest-environment
node`: a route handler returns a `Response`, which jsdom does not define). Word
forms rather than numerals in the constants, because a constant should not quietly
restyle published copy — same instinct as `brand.spec.ts` pinning the third copy of
the licence claim ([brand-assets.md](./brand-assets.md#the-source--what-we-may-claim)).
So the windows are still a decision to make deliberately in four places; what
changed is that forgetting one of them now fails `npm run test` rather than
shipping.

### `/sitemap.xml` and JSON-LD

The marketing site only — `app.bracemark.com` is an app behind an auth gate and
publishes neither.

**The sitemap** is `apps/bracemark-site/src/app/sitemap.ts`, the same
`force-static` metadata route as `robots.ts`, and production's robots.txt names
it ([env-files.md](./env-files.md#robotstxt-is-per-tier) has why staging's does
not). Three things to know:

- **The page list is typed by hand, and `sitemap.spec.ts` is what keeps it
  whole.** The module runs inside Next's build output, where walking `src/app/`
  would look in the wrong place, so the spec walks the tree instead and fails on
  any `page.tsx` the list is missing. A page that should stay out goes in the
  spec's `UNLISTED` set, with its reason. A dynamic route (`[slug]`) fails the
  spec outright unless it is in the spec's `DYNAMIC_ROUTES`: its URLs have to be
  enumerated in `sitemap.ts` from whatever its `generateStaticParams` reads. The
  routes today are `/docs/[slug]` and `/blog/[slug]`, each backed by its own
  manifest ([architecture.md](./architecture.md), _the marketing site's `/docs`_
  and _the marketing site's `/blog`_).
- **Clean URLs only**, the form the CloudFront function answers 200 for
  ([above](#clean-urls--the-cloudfront-function)). `/about/` or `/about.html` is a
  301, which a search console reports as a sitemap error. The function passes
  `/sitemap.xml` through on its dot, pinned in `rewrite-url.test.mjs` beside
  `robots.txt`; `deploy-static.sh` uploads it in the documents pass.
- **No `changefreq` or `priority`, and no generated `lastmod`.** Google ignores
  the first two and trusts `lastmod` only where it has proven accurate. Blog
  articles alone carry it, from their author-set publication or substantive
  update time; ordinary pages never get a build timestamp.
- **Every listed page names its own URL as canonical**, through
  `alternates.canonical` in its own metadata, and the same spec holds each one
  to its sitemap entry. A missing canonical leaves the choice to the search
  engine. A wrong one is worse, and fails silently: one copied from the page it
  was cloned from declares this page a duplicate of that one, and Google drops it
  from the index while it renders and builds as before. **Never set it in the
  root layout.** Metadata merges down the tree, so every page without its own
  would inherit `/` as its canonical.
- **Its social card names it too.** `og:url`, `og:title`, `og:description` and
  the twitter pair come from the same function as the canonical, `pageMetadata`
  in `src/lib/metadata.ts`, and the spec holds `og:url` to the sitemap entry as
  well. Only `/` inherits the root layout's card, which is its own. The trap is
  that Next merges metadata **one level** deep. A page with no `openGraph` of its
  own inherits the layout's whole object, and until 2026-10-27 twelve pages did:
  every link to `/pricing` shared as a card for the home page. A page that sets
  `openGraph` replaces the whole object, **card images included**, because the
  `opengraph-image.png` / `twitter-image.png` file conventions resolve into it.
  Every docs page and blog post shipped with no card image for that reason.
  `pageMetadata` carries the images through from the parent metadata, so a page
  should never set `openGraph` or `twitter` by hand.
- **Its description fits in 160 characters**, held by the same spec for every
  listed page, because a search result cuts a longer one off mid-sentence. `/`
  has none of its own and takes the root layout's.

`/feed.xml` is a static GET route compiled from the blog manifest at build time.
The CloudFront clean-URL function passes the dotted path through. The deploy
script uploads `.xml` with the documents, then overwrites the
feed object with `application/rss+xml; charset=utf-8`, because `aws s3 sync`
infers generic XML from the extension rather than preserving the route's header.

**The JSON-LD** is `apps/bracemark-site/src/lib/structured-data.ts`, rendered by
`components/json-ld.tsx`: an `Organization` + `WebSite` + `SoftwareApplication`
graph on the landing page, an `FAQPage` on `/faq`, a `BlogPosting` on each post,
and a `TechArticle` plus `BreadcrumbList` on each docs page.

- **It holds no copy of its own.** Every string is a constant a visible page
  already prints — `BRAND.descriptor` as the app's description, `COMPANY` for the
  publisher, the four listings plus `SOCIAL` and `SOURCE` as the app's `sameAs`,
  the base prices from `@stxapps/shared` as its offers (lifetime only while
  `LIFETIME_ON_SALE`), and the FAQ's own answers. Nobody reads structured data
  rendered, so a sentence that existed only there would be a public claim no
  review ever saw ([brand-assets.md](./brand-assets.md)). No `aggregateRating`
  for the same reason — which also means no app rich result, since Google
  requires one; the graph is for entity identity, not a snippet.
- **The Organization is the legal entity, not the brand**: the one /terms and
  /privacy name, with the company's own site as its `url`. Bracemark is the
  `SoftwareApplication` it publishes.
- **The FAQ answers are extracted from JSX without rendering it** —
  `react-dom/server` is refused in a server component. `plainText()` walks
  `children`, and calls a plain function component that has none (`MailLink`
  prints its `address` prop). A component whose text is not its children would
  lose words there silently, so `structured-data.spec.tsx` compares every
  answer against the DOM's `textContent`.
- **The CSP does not apply.** `application/ld+json` is a data block the browser
  never executes, so it needs no hash and no `'unsafe-inline'`
  ([above](#security-headers--where-the-csp-has-to-live)). `<` is escaped as
  `\u003c` so a string containing `</script>` cannot close the tag.

- **A blog post carries its publisher in full**, the same `Organization` node
  under the same `@id`, not a bare `{ "@id" }` pointing at the landing page.
  Google reads each page's structured data on its own, so a reference into
  another page's graph is a publisher with no name. Its `image` is the
  `opengraph-image.png` card the page already publishes.

- **A docs page is a `TechArticle` with a two-step breadcrumb**, Docs › the
  page, built from the docs manifest: the H1, the description printed under it,
  and the group (its eyebrow) as `articleSection`. Two steps because Google needs
  every step but the last to be a URL, and a group has none. **No dates**: the
  page shows none, and a hand-kept manifest date that nobody updates would tell an
  engine a page was checked when it was not. `structured-data.spec.tsx` holds each
  article to its manifest entry and each breadcrumb step to a sitemap URL.

**`/llms.txt`** is a static GET route (`app/llms.txt/route.ts`, built by
`lib/llms-txt.ts`) in the [llmstxt.org](https://llmstxt.org/) shape: `# Bracemark`,
the site description as its summary, a section per docs group, the footer's links,
and the blog.

- **It is for agents, not rankings.** Server-log studies through mid-2026 found
  AI search crawlers almost never fetch the file; coding agents and documentation
  tools do. Nothing on the site may claim it does more than that.
- **It holds no copy of its own**, under the same rule as the JSON-LD: the summary
  is `SITE_DESCRIPTION` (`lib/site.ts`, argued in `app/layout.tsx`), each entry is
  a manifest's title and meta description, and the site section is
  `FOOTER_LINKS`. A better line for a page is a better meta description on it.
- **`lib/llms-txt.spec.ts` holds it to the sitemap**: every docs page and post
  listed once with its own description, and every own-origin link a sitemap URL,
  because a renamed page or a trailing slash is a 404 or a 301 the agent will not
  route around.
- **No `<link rel="llms">`** on the pages: it is not part of the convention.
  `llms-full.txt` (the docs as plain markdown) is not built yet.
- The CloudFront function passes it through on its dot (`rewrite-url.test.mjs`).
  The deploy script re-uploads it as `text/plain; charset=utf-8` after the sync,
  as it does the feed, because sync publishes `.txt` as bare `text/plain` and the
  file carries curly quotes.

### IndexNow — the key file

[IndexNow](https://www.indexnow.org/) is a ping that tells Bing (and Yandex,
Seznam, Naver, Yep — **not** Google, which reads the sitemap only) that a URL
changed. Bing's index is the one ChatGPT search draws on, so this is the fast
path for a new blog post to reach it. The marketing site only.

- **The key is `apps/bracemark-site/public/<key>.txt`**, a file holding nothing but
  the key, and the engines fetch it before trusting a ping. It is public by
  design, which makes it an identifier rather than a credential. It is a plain
  `public/` file, not a route like `security.txt`, because nothing in it ever
  needs to change. The CloudFront function passes it through on its dot, pinned
  in `rewrite-url.test.mjs`, and `deploy-static.sh` uploads it in the
  documents pass.
- **The key is typed in three places**: the filename, the file's contents, and
  `KEY` in `tools/scripts/indexnow.sh`, plus the test case. Rotate all of them
  together. The script fetches the key file and compares it with `KEY` before it
  sends anything. An engine may answer `202` and verify later, so a stale file
  would otherwise fail with no error on our side.
- **Staging serves the file too.** That's harmless: a key is valid only for the
  host it is pinged for, and nothing ever pings `dryrunbase.com`.
- **Ping after a production deploy, never before**, and only the URLs that
  changed: `tools/scripts/indexnow.sh https://bracemark.com/blog/<slug>`.
  `--sitemap` submits every URL in the live sitemap. Use it for the first
  submission and after a URL-wide change, not on every deploy. Resubmitting
  unchanged pages is what the protocol asks sites not to do, and a host that does
  it gets `429`s. `--dry-run` prints the payload without sending it.

Bing Webmaster Tools itself was verified by importing the Search Console
property, so no `BingSiteAuth.xml` file or DNS record depends on the tree.

### Apple Pay domain verification

Paddle offers Apple Pay in its checkout only on a domain Apple has verified, and
Apple verifies by fetching
`/.well-known/apple-developer-merchantid-domain-association` from **every domain a
checkout opens on** ([Paddle's guide](https://developer.paddle.com/concepts/payment-methods/apple-pay)).
Checkout happens only in bracemark-web, so the file lives in
`apps/bracemark-web/public/.well-known/` and the marketing site has none. It is
not ours to write: download it from **Paddle > Checkout > Website approval > Apple
Pay verification** (the domain must already be approved under _Domain approval_),
deploy, then click **Verify** there. It is a public verification file, not a
credential, so it is committed.

Not to be confused with `apple-app-site-association`, which is for universal links
and shared web credentials — neither of which Bracemark uses. The visible cost is
that iOS keeps a password saved in Safari apart from bracemark-expo, though it can
still be chosen by hand ([password-manager.md](./password-manager.md), _the apps
and the website are not linked_).

Three things it depends on, none of which announces itself:

- **The CloudFront function passes it through by exact path.** It is the one real
  file in either export with no dot in its name, so rule 5 misses it and rule 6
  would rewrite it to a `.html` key that doesn't exist — a 404 that shows up only
  as a failed **Verify**. `rewrite-url.test.mjs` pins the pass-through, and that it
  is exact rather than a `.well-known/` prefix (the reason is in
  [`security.txt`](#well-knownsecuritytxt) above).
- **No redirect in front of it.** Paddle requires the domain not sit behind a
  redirect or proxy. The file is fetched on `app.<domain>`, which has no `www.`
  alias, and the canonical path triggers none of rules 1–3.
- **Each tier is a separate verification.** Staging (`app.dryrunbase.com`) uses
  the sandbox Paddle account ([iap.md](./iap.md#config-per-env)), so Apple Pay on
  staging means verifying there too. `public/` is shared by both tiers' builds, so
  if the sandbox and live dashboards hand out different files, one committed copy
  cannot serve both.

### previewing a production build locally — `nx start`

Both web apps are `output: 'export'`, and **`next start` refuses to run against a
static export** — it exits with `"next start" does not work with "output: export"
configuration. Use "npx serve@latest out" instead.` So the `start` and
`serve-static` targets `@nx/next` infers (`nx.json`, `startTargetName`) are dead
on arrival in their default form.

They cannot simply be deleted, because those targets are **inferred by the
plugin** — removing the `nx.targets` override in `package.json` just reverts them
to a bare, still-broken `next start`. Instead both apps override the command to
serve the exported directory, which is what Next itself points you at:

```bash
npx nx build @stxapps/bracemark-web && npx nx start @stxapps/bracemark-web   # :3000
npx nx build @stxapps/bracemark-site && npx nx start @stxapps/bracemark-site # :3001
```

`start` depends on `build`, so the build above is implicit, and each app declares
`serve` as a devDependency for it. The ports match the dev servers (see
[env-files.md](./env-files.md#bracemark-site--nextjs-static-export)) — run the
preview or the dev server, not both.

This is the closest local stand-in for the real path, but it is **not** a
faithful one: the clean-URL rewrites live in a CDN function and the security
headers live in a response headers policy, so neither is exercised here. `serve`
does its own `index.html` resolution, which is enough to catch broken relative
asset paths and little more.

### naming conventions

One suffix scheme — `staging` / `production` — across everything, so a glance
tells you the tier: `bracemark-<resource>-<tier>`. The Worker auto-suffixes its
`name` (`bracemark-api` → `bracemark-api-staging`), so the env name _is_ the
tier, with no separate `-prod` shorthand.

| resource            | staging                                                                                              | production                                                                                                    |
| ------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| S3 bucket (web)     | `bracemark-web-staging`                                                                              | `bracemark-web-production`                                                                                    |
| S3 bucket (site)    | `bracemark-site-staging`                                                                             | `bracemark-site-production`                                                                                   |
| Worker name / env   | `bracemark-api-staging` / `staging`                                                                  | `bracemark-api-production` / `production`                                                                     |
| Extractor Worker    | `bracemark-extractor-staging` / `staging`                                                            | `bracemark-extractor-production` / `production`                                                               |
| CloudFront function | `rewrite-url-staging`                                                                                | `rewrite-url-production`                                                                                      |
| D1 databases        | `bracemark-directory-db-staging`, `bracemark-accounts-db-1-staging`, `bracemark-sessions-db-staging` | `bracemark-directory-db-production`, `bracemark-accounts-db-1-production`, `bracemark-sessions-db-production` |
| R2 bucket           | `bracemark-user-files-staging`                                                                       | `bracemark-user-files-production`                                                                             |

**The domains are the deliberate exception**: staging's hosts are
`*.dryrunbase.com`, carrying neither the brand nor the tier suffix, for the
reason given [above](#why-staging-is-a-separate-registrable-domain). The
CloudFront function is the smaller one: it is named for what it does rather than
for the product, because its code says nothing about Bracemark and a second static
site in the same account would use it unchanged. The `*-dev`
peers (`bracemark-directory-db-dev`, `bracemark-user-files-dev`, and the rest)
are the local `wrangler dev` bindings and are never deployed.

### deploying the static sites — `deploy-static.sh`

Both web apps are `output: 'export'`, so deploying one is "upload a directory to
S3 and invalidate the CDN". `tools/scripts/deploy-static.sh` does that, and the
root `package.json` wraps it:

```bash
npm run deploy:web:staging       npm run deploy:web:production
npm run deploy:site:staging      npm run deploy:site:production
```

It builds for the tier, checks the artifact, syncs, then invalidates — and for
bracemark-web, checks the service worker before the sync and again after the
invalidation (_the worker check_, below). The
distribution id comes from `CLOUDFRONT_DISTRIBUTION_ID_<APP>_<TIER>` (e.g.
`CLOUDFRONT_DISTRIBUTION_ID_WEB_PRODUCTION`), read from the shell first and then
from the gitignored root `.env.local` the script parses in its preflight
([env-files.md](./env-files.md#whats-committed-vs-ignored)) — the ids are not
committed. `--distribution-id` overrides it for one run; `--dry-run`,
`--skip-build` and
`--no-invalidate` are there for the obvious reasons, and a production run
prompts for the bucket name unless `--yes` is passed. It also records the commit
it shipped and refuses uncommitted work on production — `--allow-dirty`,
`--no-push`, and _[which commit is live](#which-commit-is-live--deploy-tags)_
below.

**It builds rather than uploading whatever is in `out/`, and then verifies the
tier.** This is the enforcement half of _built once per tier, never promoted_
[below](#cors--frontendbackend-wiring): a bundle carries its API and app origins
inlined, so pushing a staging `out/` to the production bucket yields a site that
looks entirely correct until someone tries to sign in — pointing at
`api.dryrunbase.com`, holding the Paddle sandbox token. The script reads every
`NEXT_PUBLIC_*_URL` out of both tiers' env files, reduces each to its **origin**
(scheme + host), and refuses to upload a bundle that mentions the other tier's.
An origin shared by both tiers cancels out of the comparison, so adding a
third-party one doesn't blunt it.

**Keyed on the origin, not the registrable domain** — even though the domain is
what actually separates the tiers
([above](#why-staging-is-a-separate-registrable-domain)). bracemark-site's own
_content_ names `bracemark.com` in prose that is deliberately tier-independent:
`support@`/`security@`/`abuse@bracemark.com`, the "bracemark.com and
app.bracemark.com" scope lines in /terms and /privacy, and the
`https://bracemark.com/extractor` User-Agent that /extractor publishes to the
operators of sites we fetch ([link-extraction-server.md](./link-extraction-server.md)).
None of that moves per tier, so a domain-keyed check rejects **every**
`deploy:site:staging` and no rebuild can fix it. An origin misses all of it and
still catches what a mis-tiered bundle actually carries — the other tier's baked
`https://api.*` / `https://app.*` values.

**Satisfied by any one of this tier's origins, not all of them**, because
bracemark-site declares `NEXT_PUBLIC_API_URL` but never mentions the api at all;
an all-of check would reject every site deploy for the opposite reason.

Matching is by substring, so `https://dryrunbase.com` catches
`https://dryrunbase.com/support`. The trap that leaves is an env file naming a
bare apex that _prefixes_ a hard-coded content URL — give bracemark-site a
`NEXT_PUBLIC_SITE_URL=https://bracemark.com` and the /extractor User-Agent above
starts matching again. It fails loudly at deploy rather than shipping something
wrong, but it is the reason that one origin is still hard-coded in
`apps/bracemark-site/src/lib/site.ts`.

The check is not decoration: bracemark-web's `metadataBase` and `og:url` were
hard-coded to `https://app.bracemark.com`, so every staging build advertised
production's origin in its card metadata. That is now
`NEXT_PUBLIC_APP_URL` ([env-files.md](./env-files.md#bracemark-web--nextjs-static-export)).

**Four cache classes, keyed off the path rather than a list of filenames.**

| what                                                   | `Cache-Control`                               | `--delete` |
| ------------------------------------------------------ | --------------------------------------------- | ---------- |
| `_next/**` — content-hashed, build-ID-scoped           | `max-age=31536000, immutable`                 | no         |
| images, icons and `.mp4` — stable names                | `max-age=604800`                              | yes        |
| documents — `.html`, `.txt`, `.xml`, `*.json`          | `max-age=0, must-revalidate, s-maxage=604800` | yes        |
| bracemark-web's `sw.js`, and `deploy.json` (both apps) | `max-age=0, must-revalidate`                  | —          |

Uploaded in that order, so a client loading a page mid-deploy can always resolve
the chunks it was just handed. The second class is an extension list in
`deploy-static.sh`, and an extension missing from it is not an error: the file
falls into the documents and is revalidated on every request, which is how a
video would have shipped had `.mp4` not been added beside the image types. The `.txt` files are Next 16's RSC payloads and
travel with the HTML, not with the assets — they must not outlive it.

**A document is revalidated by the browser and held by the edge.** `max-age=0,
must-revalidate` makes every browser load ask; `s-maxage` is read by shared
caches only, so CloudFront answers that question itself until the deploy's `/*`
invalidation drops its copy. Both distributions use the managed
`CachingOptimized` cache policy, which honours `s-maxage` (its 1-second minimum
TTL is what the documents fell to before). The difference is the edge-to-S3 round
trip on every view: measured from the Bangkok POP in November 2026, a `RefreshHit`
— the edge revalidating its copy against S3 — took ~0.9 s to first byte, a `Hit`
~0.13 s. bracemark-web pays it too: its worker answers a navigation from the network
first ([offline-mode.md](./offline-mode.md), _what answers a navigation_), so
every launch was a `RefreshHit`. The invalidation is what keeps this correct,
and the week is the bound for a deploy run without one (`--no-invalidate`): the
same week the media class already accepts.

**⚠ bracemark-web's `/sw.js` is never held at the edge, and goes up last.** The
documents pass excludes it; `deploy-static.sh` uploads it on its own once the
invalidation has completed, and only then runs the live worker check below. In
the other order a browser that re-fetches `/sw.js` mid-invalidation installs the
new worker, and its precache fetches each page **through the edge**, which can
still hold the previous build's HTML for a week, and files that HTML under the
new revision. Nothing fetches it again until a later deploy changes the
revision, so the device opens the old build offline under a worker that counts
itself current, and every URL still answers 200
([offline-mode.md](./offline-mode.md), _`/sw.js` is permanent_, case 3). The
order this script uses is harmless: an old worker on new pages is
what every deploy already produces, and it updates on the next navigation.
Nothing fails if this order is undone — no check reads the precache's
**content** — so keep `sw.js` out of the documents class. `deploy.json` is
revalidated for a different reason: it is written before the invalidation and
must be true with `--no-invalidate` as well. `_next/`
is the one pass without `--delete`: a client on the previous build is still
fetching chunks by hash, and deleting them mid-session breaks navigation. That
means old builds accumulate — a build is ~10 MB, so they are left to.

**Never expire `_next/` with an S3 lifecycle rule by age.** The pass is
`--size-only`, so a chunk whose hash survives a build is never re-uploaded and
keeps the `LastModified` of the deploy that **first** uploaded it — a vendor
chunk can be months old and still loaded by the live build. An "expire after
_N_ days" rule on the prefix therefore deletes files the current build needs,
N days after they first shipped, with no deploy anywhere near it: the app
starts failing chunk loads and CloudFront answers each with `/404.html`. If old
builds ever need pruning, prune by **reference** — delete the `_next/` keys that
none of the last few builds' `out/` contains — never by age. Old tabs rely on
this rule once the service worker can hand them a new build
([offline-mode.md](./offline-mode.md), _version skew_).

**The worker check — bracemark-web only.** A browser that has installed the
service worker keeps it until a new one finishes installing, and that install
is all-or-nothing: one precache URL that does not answer 200 and the new worker
never takes over, in any browser, with no error anywhere
([offline-mode.md](./offline-mode.md), _`/sw.js` is permanent_). Nothing local
can rule that out, because whether a URL resolves is decided here — by the
clean-URL function and the keys in the bucket. So `deploy-static.sh` runs
`tools/scripts/check-service-worker.mjs` twice:

- **Before the sync**, against `out/`: every URL in the worker's precache
  manifest names a file in the export, by the function's own mapping (`/links` →
  `links.html`, never `links/index.html`), and only `/_next/static/` entries lack
  a revision. A failure here publishes nothing.
- **After the invalidation completes and `/sw.js` is published**, against the
  tier's own host (`NEXT_PUBLIC_APP_URL` from its env file): `/sw.js` answers
  200, as JavaScript, with no redirect, byte-identical to `out/sw.js`; and every
  manifest URL answers 200. A failure here exits non-zero with the bucket
  **already updated** — fix and redeploy; the message says what is at stake.
  A request that gets no answer at all (a dropped connection) is retried, since
  it says nothing about the worker. If the host still can't be reached, the
  script says the deploy is complete but **not checked**, and prints the command
  that finishes the check. There is nothing to redeploy then.

`--no-invalidate` and `--no-wait` publish everything **except** `/sw.js`, since
the edge may still hold the previous build's pages, and skip the second half.
The script says so and how to finish: once the invalidation has completed,
re-run `npm run deploy:web:<tier> -- --skip-build`, which syncs nothing new,
invalidates, publishes the worker and checks it. Until then installed browsers
stay on the previous worker, which is safe.
`npm run check:service-worker` is the first half alone. A change to
`tools/cloudfront/rewrite-url.js` is the other moment to run the second half —
it can turn a precached URL into a 404 without any deploy of the app.

**No `--acl public-read` anywhere.** Buckets created since April 2023 have ACLs
disabled by default (`BucketOwnerEnforced`), which makes that flag an
`AccessControlListNotSupported` error rather than a no-op — and the buckets are
private regardless, reached only through CloudFront via an Origin Access
Control. Public read is a distribution concern here, not an object one.

The CSP and the clean-URL rewrites are **not** the script's business — they live
in a response headers policy and in `tools/cloudfront/rewrite-url.js`, per _security
headers_ [above](#security-headers--where-the-csp-has-to-live) and _[clean
URLs](#clean-urls--the-cloudfront-function)_. A deploy never touches them.

### deploying the workers — `deploy-worker.sh`

The two Cloudflare Workers deploy the other way round from the static apps:
there is no artifact to upload and nothing to invalidate, because `wrangler`
bundles and ships in one step and a Worker deploy is live the moment it returns.
`tools/scripts/deploy-worker.sh` is the sibling of `deploy-static.sh` and takes
the same shape, and the root `package.json` wraps it:

```bash
npm run deploy:api:staging        npm run deploy:api:production
npm run deploy:extractor:staging  npm run deploy:extractor:production
```

It resolves the tier's credential, proves that credential points at the tier it
claims to, compiles, applies the D1 migrations remotely, deploys, and then
health-checks the custom domain. `--dry-run`, `--skip-migrate`, `--no-deploy`,
`--no-smoke`, `--allow-todo` and `--yes` are there for the obvious reasons, and a
production run prompts for the Worker name unless `--yes` is passed. Like the
static deploy it records the commit it shipped and refuses uncommitted work on
production — `--allow-dirty`, `--no-push`, and
_[which commit is live](#which-commit-is-live--deploy-tags)_ below.

**There is no per-tier artifact here, and that is the one way it differs from
the static deploy.** A Worker bundle bakes nothing: config is read at runtime
from `c.env` ([env-files.md](./env-files.md#bracemark-api--hono-on-cloudflare-workers)),
so the same bytes are correct for either tier and there is no equivalent of
`deploy-static.sh`'s `verify_tier`. What the script guards instead is the
_destination_.

**The credential is the whole guard, so the script will not run without the
right one.** Each tier is its own Cloudflare account
([above](#why-staging-is-a-separate-registrable-domain)), and neither
`wrangler.jsonc` names an account — so nothing in this repo pins where a deploy
lands. Three consequences the script is built around:

- **A per-tier API token, out of the login keychain, never from a file in the
  worktree.** The tier's account id lives in a gitignored `.env.<tier>.local`
  beside `wrangler.jsonc` and that is fine — it is an identifier, and leaking it
  grants nothing. A token is a credential and is the only thing scoping a deploy
  to one tier, so it is kept where the AWS half of this deploy keeps its own
  (outside the tree) and put into the environment for the length of one command.
- **No fallback when the keychain misses.** Bare `wrangler` would quietly use an
  OAuth session from `wrangler login`, which authenticates the **user** rather
  than an account — and one user owns both tiers, so that session reaches
  production. The script dies instead.
- **The account check mirrors `verify_tier`**: it reads this tier's expected id
  and the other tier's out of the two gitignored files, and refuses to deploy
  with a credential that can see the wrong one. It is a second opinion rather
  than the guard — a token minted against a single account cannot reach the other
  one at all, which is what actually makes this safe — so a token without the
  permission to answer gets a warning, not a failure.

**Migrations run before the deploy, and always `--remote`.** Every D1 migration
is additive by rule (`apps/bracemark-api/src/db/migrations/README.md`), so old
code runs fine against a new schema and new code may not run against an old one;
migrate-then-deploy is the only ordering safe in both directions.
`wrangler d1 migrations apply` **defaults to the local miniflare database** when
given neither `--local` nor `--remote`, and reports success — so the flag is not
a preference, it is the difference between migrating production and writing to a
file under `.wrangler/`. The script lists each binding's pending migrations
first, which doubles as the check that its `database_id` is real and reachable by
the token in hand. bracemark-extractor has no storage bindings at all and skips
this entire phase.

**bracemark-api carries a cron trigger** (`triggers.crons`, declared per env in
`wrangler.jsonc`, daily): the `scheduled` handler in `src/worker.ts` purges
finished session rows on their two retention clocks
([sessions.md](./sessions.md)), logs the last 24 h of new accounts and drops
past days of the signup cap's counter ([account.md](./account.md), _creating an
account_), and clears files that landed just after their account was deleted
([data-lifecycle.md](./data-lifecycle.md), _the full teardown_). It ships with the deploy like any other config;
`wrangler dev` never fires it, and `curl
"http://127.0.0.1:8787/cdn-cgi/handler/scheduled"` runs it locally.

**Unfilled `TODO:` values are fatal on production and a warning on staging.**
`wrangler` prints every `vars` value in its dry-run summary, which is the only
place a placeholder that was never filled in is visible: a `TODO:` string is a
perfectly valid string, so it deploys, and the symptom is a runtime one — a
checkout selling a price id that does not exist. Staging is where those get
filled in one at a time as the accounts behind them come into existence, so a
hard stop there would block the deploys you need to make progress; on production
every one of them is a live billing path. `--allow-todo` overrides.

**The first deploy of a tier is also what provisions its custom domain.** With
that environment's `routes` entry uncommented, `wrangler deploy` writes the
hostname's DNS record and certificate into the zone — which is why the zone has
to be in the same account as the Worker, and why the health check at the end can
legitimately fail for a few minutes on a first run while the certificate issues.

**What a deploy does not touch: secrets.** They are set out of band, per Worker
per environment — `bracemark-api-staging` and `bracemark-api-production` are
different Workers, so each needs its own complete set, with no inheritance from
the top level (the same rule that applies to `vars` and every binding). Use
`wrangler secret bulk --env <tier>` rather than one interactive `secret put` per
value; two of the api's secrets are multiline PEMs. A deploy never deletes a
secret. It **does** replace `vars` from `wrangler.jsonc`, which is intended —
that file is their source of truth, so `--keep-vars` is deliberately absent.

⚠ **The converse is the one that bites: setting a secret does not apply
`vars`.** `wrangler secret put` and `secret bulk` each create a new Worker
version, and that version carries the `vars` of the one before it — it never
reads `wrangler.jsonc`. So a credential whose two halves sit on either side of
that line is half-configured until the next **deploy**, and nothing says so: the
secret command succeeds, the tree is correct, and the `TODO:` gate above reads
the config about to ship, not the one already running. Play's service account
is exactly that pair — `PLAY_SA_PRIVATE_KEY` is a secret, `PLAY_SA_EMAIL` a var
— and it ran that way: the address was committed and the Worker's secrets set
within minutes of each other, no deploy followed on either tier, and the
placeholder stayed live. The
first real Play notification then had its token exchange refused
(`playAccessToken: token endpoint 400`), the notify route answered 500 as
designed for a store-side failure ([iap.md](./iap.md)), and Pub/Sub redelivered
into it for days — about one request every fifteen seconds per tier, every one
logged, none of it visible from the client. Staging recovered on its next
deploy and the notifications still being redelivered were then accepted;
production's stopped arriving, never accepted, days before it got one.

Two readings tell a config-only version from a real deploy, and both are worth
a look after setting a secret: `wrangler versions list --env <tier> --json`
carries `annotations["workers/triggered_by"]` — `secret` or `version_upload` —
and `wrangler versions view <version-id> --env <tier>` prints the `vars` that
version actually runs with. **A var and a secret that belong together ship
together: set the secret, then deploy.**

**Per-Worker secrets, not Secrets Store.** `wrangler secret` sets an encrypted
variable on one Worker, arriving as `c.env.NAME`; Cloudflare's Secrets Store is a
separate account-level product bound through `secrets_store_secrets`, for a
secret shared across many Workers. Nothing here is shared — every secret belongs
to bracemark-api alone (the extractor has none: v1 is anonymous, with no session
and no key), and the tiers are already separated by account — so it would buy no
reuse while adding a `store_id` to this public config and a dependency on a
product still in open beta.

### ⚠ releasing the key change — the order

Change encryption key ([cryptography.md](./cryptography.md), _rotating the DEK_) touches
every app, and only one order leaves nobody stuck:

1. **The api**, with its migrations. Nothing changes for anyone: every account is at
   epoch 0.
2. **The marketing site.** /privacy has to name the new records before the first one can
   exist. Set its date to the day it goes out.
3. **The phone apps**, approved and out.
4. **The web app, then the browser extension.** Once the web app can start a change, a
   phone must be able to finish it.

An app older than the change can't start or finish one. It keeps its library and asks its
owner to sign in again.

### which commit is live — deploy tags

The four deployed apps carry no version number
([architecture.md](./architecture.md#project-versions--000-unless-a-store-reads-it),
_project versions_), so "which commit is live, and what was live before it" is
answered by the deploy scripts instead, in `tools/scripts/deploy-commit.sh`,
which both source.

**Every successful production deploy tags the commit it shipped:**

```
<app>/<utc date>-<utc time>         web/20261013-091500
```

```bash
git tag -l 'web/*'                                # every production deploy of web
git diff <tag> HEAD -- apps packages              # what is not out yet
```

The name is short on purpose — it is read in a git client's ref column, where a
long one is cut off — so it says neither "deploy" nor "production". A tag under
`web/`, `site/`, `api/` or `extractor/` **is** a production deploy, by this
convention and nothing else: keep every other tag out of those four namespaces.
(`ios/`, `android/`, `macos/`, `chrome/`, `edge/` and `firefox/` are the store releases:
[below](#which-build-is-in-a-store--store-tags).) The time is UTC, to the second — a Worker deploys in under a minute, and two
deploys of one app must not want the same name.

The tag is created when the deploy becomes real — after the S3 syncs, after
`wrangler deploy` returns — not at the end of the script, because a failed
invalidation or health check leaves the new code live all the same. It is
lightweight, not annotated: an annotated tag needs an identity and may ask to be
signed.

**The script then pushes it to `origin`**, because a step left to memory is a
step that gets skipped, and a tag that never leaves one clone is a history the
other clone cannot see. Three things bound that push:

- **Only a tag whose commit `origin` already has.** Pushing a tag uploads the
  commit it points at, so a deploy made from unpushed commits would otherwise
  publish them — to a public repo, ahead of the push that was going to — as a
  side effect of deploying. "Already has" is read from this clone's
  remote-tracking branches, without a fetch. A tag held back this way is not
  lost: every production deploy pushes **all** deploy tags of the four apps that
  `origin` can now take, not only its own, so it goes out with the next one —
  or by hand, with the `git push origin <tag>` line the script prints.
- **Never fatal, never a prompt.** By then the deploy is live, so a failed push
  is a warning (and is retried by the next production deploy, the same way). It
  runs with `GIT_TERMINAL_PROMPT=0`: a missing credential fails rather than
  asking for one. The static deploy pushes last, after the invalidation, so a
  push that stalls is never standing between an updated bucket and its CDN.
- **`--no-push`** tags without pushing, for the run where that is wanted.

A pushed tag is **public and, in practice, permanent** — forks and mirrors keep
it. It is the same kind of statement as `/deploy.json` below: the operator's
record of what was shipped, not a claim about the bytes being served.

**A pushed `web/` tag starts a check of those bytes.** The `verify-build`
workflow rebuilds the commit `/deploy.json` names and compares it with what
`app.bracemark.com` serves, file by file
([reproducible-builds.md](./reproducible-builds.md#keeping-it-true)). A tag
pushed late, by a later deploy, finds `/deploy.json` naming another commit and
ends green, saying so. That deploy's own tag runs the real check.

**Staging is not tagged.** Its tag history could never be trusted to be complete
— a dirty tree deploys there, untagged, and staging is exactly where uncommitted
work is tried — and what only a tag can answer (what was live before, what to
roll back to, what is not out yet) are production questions. What is on staging
_now_ is answered by the deployed thing itself, below, which covers every deploy,
dirty ones included, from any clone. The cost is the static apps' staging
history: `/deploy.json` is overwritten by each deploy, so what was there before
is not recorded anywhere (a Worker's is, in `wrangler versions list`).

**A deploy builds the working tree, not `HEAD`**, so the tag is only true when
those are the same thing. Uncommitted or untracked changes anywhere in the repo
are **fatal on production and a warning on staging** — the same split as the
`TODO:` check above, for the same reason. A dirty deploy that goes ahead (staging,
or production with `--allow-dirty`) is stamped `<sha>-dirty` and, on production
too, is **not tagged**. Ignored files are outside the check, which is its one
limit: the per-tier env files are ignored and are inputs too.

**Because a tag can still be local, and staging has none, the deployed thing can
also be asked directly:**

| app                       | where                              | read with                             |
| ------------------------- | ---------------------------------- | ------------------------------------- |
| bracemark-web, -site      | `/deploy.json` in the bucket       | `curl https://<host>/deploy.json`     |
| bracemark-api, -extractor | the Worker version's tag + message | `wrangler versions list --env <tier>` |

The Worker version's tag is the commit (`<sha>` or `<sha>-dirty`); its message is
the git tag's name, or `untagged: staging` / `untagged: dirty tree` when there is
no git tag to name.

`/deploy.json` is `{ commit, dirty, deployedAt, tag }` — `tag` only when the
deploy was tagged, so never on staging. It is written by the
script straight to the bucket at **deploy** time and is deliberately not a field
of the build — not of bracemark-web's `/build.json`, say. `nx build` is cached
and `--skip-build` exists, so a commit baked in at build time names the commit of
the _build_, which need not be the one being deployed; and declaring the commit a
build input to fix that would mint a new build id — hence a service worker
update and an update pill — for every deploy that changed nothing in the app
([offline-mode.md](./offline-mode.md), _which build is this page_). The
documents pass of the sync excludes `deploy.json` so that `--delete` does not
remove the previous copy a moment before it is replaced.

It is the **operator's record, not a claim**. A self-reported sha proves nothing
about the bytes served beside it, so it does not move the boundary in
[brand-assets.md](./brand-assets.md), _the source — what we may claim_: still
"see for yourself what we do", never "verify what you are running". What would
move it is a rebuild that matches the served bytes:
[reproducible-builds.md](./reproducible-builds.md).

**Rolling back.**

- **A static app:** check out the previous `<app>/…` tag, `npm ci`, and run the
  same deploy command. It is a rebuild, so the result is a new build id and a new
  tag pointing at the old commit — which is the truth.
- **A Worker:** `wrangler rollback <version-id> --env <tier>` puts a previous
  version back in seconds, no rebuild; find the id by its commit in
  `wrangler versions list`. It does **not** undo a D1 migration — those are
  additive by rule, which is precisely what leaves the older code safe against
  the newer schema. **Safe against the schema is not safe against the clients.**
  Apps already released keep sending what they were built to send, and the phone
  ones can't be rolled back with it. ⚠ So once any client that signs v2 proofs is
  out, **never roll the api back past the commit that first accepts them**
  (`99f81b12`): an older api answers 400 to every one, which is every sign-in, new
  account, password change and account deletion from an updated app.
  ⚠ **And never past the commit that made key rotation ready to ship (`542dd213`) once it is out**: an
  older api doesn't know that an account's library moves when its key changes
  ([cryptography.md](./cryptography.md), _rotating the DEK_). It looks in the old place,
  finds nothing, and answers an empty library, and every device of that account **erases its
  own copy**. An edit made meanwhile goes to the old place and is gone again after rolling
  forward. Fix forward instead, for both. `deploy-worker.sh` refuses either one on
  production (`tools/scripts/api-floor.sh`, where the next such commit is added), but
  **`wrangler rollback` asks nobody**. The first rule also sets the order of that release: the api first, then the web
  app, the browser extension and the mobile builds. A rollback done this way creates no tag: tag the commit by
  hand if the history should show it.

### which build is in a store — store tags

The commit that bumps a version is not the commit that ships: a bump is followed
by testing and fixes, and the build comes from wherever that ends. So the bump
commit records when the number moved, and a tag records what was sent to the
store, in `tools/scripts/store-release.sh`:

| store            | tag                               | build            | after submitting      |
| ---------------- | --------------------------------- | ---------------- | --------------------- |
| App Store        | `ios/<version>-<buildNumber>`     | `ios:bundle`     | `npm run ios:tag`     |
| Google Play      | `android/<version>-<versionCode>` | `android:bundle` | `npm run android:tag` |
| Chrome Web Store | `chrome/<version>`                | `zip`            | `npm run tag:chrome`  |
| Edge Add-ons     | `edge/<version>`                  | `zip:edge`       | `npm run tag:edge`    |
| Firefox Add-ons  | `firefox/<version>`               | `zip:firefox`    | `npm run tag:firefox` |
| Mac App Store    | `macos/<version>-<buildNumber>`   | `bundle`         | `npm run tag`         |

The first two run from `apps/bracemark-expo`, the next three from
`apps/bracemark-extension`, and the last from `apps/bracemark-macos`, the Mac app
that carries the browser extension's Safari build. Its numbers are
`MARKETING_VERSION` and `CURRENT_PROJECT_VERSION` in `Config/Base.xcconfig`; the
Safari build inside it keeps the browser extension's own version.

```bash
git log firefox/1.1.0..firefox/1.2.0 -- apps packages   # what a release contained
git diff ios/1.2.0-1 HEAD -- apps packages              # what is not submitted yet
```

The name is the store's own number rather than a time, because that is what a
bug report, the console and Settings → About all print, and a store refuses a
reused number, so the name cannot collide. Each store has its own namespace
because each gets its own artifact on its own schedule: an iOS build 2 can carry
a fix Android never needed. Two tags on one commit is normal.

**A tag here means uploaded and submitted.** Whoever uploads a build runs its tag
command as soon as the submission for review goes through, not after the store
releases it, so a tag never waits on a review and cannot be forgotten in the
days one takes. Tagging stays its own command for every store, never the last
step of an upload script. A build the store then rejects keeps its tag: the
build that replaces it has a new number, which every store requires, and its
own tag. So the tags of one version can include a build nobody got, and which
build a store is serving is a question for its console. With automatic release
the two meanings differ only there.

**The commit is recorded at build time, not read at tag time.** A deploy can tag
`HEAD` because it builds and ships in one run. A store release cannot, since the
upload and the submission are separate steps, most of them by hand, so `HEAD` at
tag time can be a later commit, and a tag on it would be wrong with nothing to say so. Each
build command therefore wraps its build and writes a gitignored
`<store>.store-build` beside the artifact, holding the tag, the commit and the
time. The tag command reads that, however much later it runs. The version and
build number are read back from the native project or archive the build used,
not from `app.config.ts`, so the tag names what the artifact carries.

**Run the tag command before the next build of a different version.** The record
holds the last successful build, and is the only place its commit is written
down. A build that replaces an untagged build warns, and prints the `git tag`
line that records it by hand. A failed build leaves the record alone.

**It holds the last build, not the last upload**, so a rebuild under the same
number after uploading points the record at the wrong commit. That is why the
command shows the commit, its subject and how far behind `HEAD` it is, and asks,
unless `--yes` is passed.

**What refuses, and when.** A dirty tree, or a tree that changed during the build,
is a warning at build time, because a trial build is a normal thing to want, and
a refusal at tag time, because no commit then holds what was sent. The fix is to
commit, rebuild, and submit that build. Unlike a production deploy there is no
`--allow-dirty`. The tag command also refuses a tag that already exists and a
commit no longer in the branch's history, meaning it was amended or rebased.

A refusal at tag time would come after the build is submitted, so `ios:upload`
and the Mac app's `upload` make the same check first, with `store-release.sh check`. It also refuses an archive
that does not match the record, which is one built without its bundle script. The other
four uploads are by hand, so nothing stands between the build and the console, and
the warning at the end of the build is the last word: read it before uploading.

**A store build also warns on release notes** that `npm run check:release-notes`
would reject, as a warning rather than a stop: a trial build needs no notes, and a
notes commit made after the build changes nothing that ships.

⚠ **`zip`, `zip:edge` and `zip:firefox` are not cached by Nx, and must stay that way.** The
record depends on git state, which Nx does not hash. With caching on, a cache hit
would restore the zip and an old record together: build on a dirty tree, commit
those same files, and the next `nx zip` replays the refusal for a tree that is now
clean. A zip takes seconds, and a store artifact is the last thing to want
replayed from a cache.

The push follows the rules of the deploy tags above, in the same code:
`tag_deploy` and `push_deploy_tags` in `tools/scripts/deploy-commit.sh`, with the
six store namespaces added to `DEPLOY_TAG_PATTERNS`. A namespace missing from that
list is never pushed, and the script blames origin for it. `macos/` was missing
until `edge/` was added. A tag whose commit `origin`
does not have yet stays local, and goes out with the next production deploy or
store tag. A pushed tag is just as public and permanent, and just as much the
operator's record rather than a claim about the bytes in a store.

**Builds from before this script have no record**, and the command says so. Tag
one by hand only when its commit is known for certain; a guessed tag is worse
than none.

### cors & frontend↔backend wiring

Each frontend tier points at the matching api tier, and each api tier allows only
its own frontend origins back (`CORS_ORIGINS`, never `*`) — both the `app.` host
and the apex, per _the hosts_ above. The full table lives in
[env-files.md](./env-files.md#wiring-the-frontends-to-the-backend); keep the two
in sync.

Both Workers answer a preflight with a two-hour `Access-Control-Max-Age` (`maxAge`
in each `app.ts`), so a browser asks once per URL rather than before every call —
the default it replaces is five seconds. Two hours is Chromium's ceiling; a longer
value would only reach Firefox. The entry is per URL, query string included, which
is why it pays in full on the extractor (`POST /v1/extract` and
`POST /v1/fetch-image` are one URL each — and the second is a POST only because
this makes it affordable: a page of previews costs one preflight, not one per
image) and on the api's POSTs, and not on a GET whose cursor moves. It delays nothing that matters:
an origin added to `CORS_ORIGINS` works at once, and one removed loses the
response at once, because the allow-list is read on every response and not only
on the preflight.

**The blob route rides `CORS_ORIGINS`, and asks one preflight per two hours.**
`PUT /v1/files/blob` ([local-first-sync.md](./local-first-sync.md), _the blob
route_) carries its token in `Authorization` and is preflighted — but it is one
URL for every object, so the two-hour `maxAge` above covers a whole sync with one
preflight. That is the point of the shape: a presigned URL is unique per object,
so its preflight is never reused. A browser reads with `POST /v1/files/blob` and
the token as a `text/plain` body, a CORS-simple request that is never
preflighted at all; the same doc has the measurement that ruled out a GET. The browser extension reaches it under its `host_permissions` for the
api host, without CORS at all.

**R2 needs a CORS policy of its own, and `CORS_ORIGINS` is not it.** A presigned
blob PUT/GET — what `files/sign` answers a client that names no transport, or an
api that predates the blob route answers everyone — goes from the browser
straight to `<account-id>.r2.cloudflarestorage.com`, so the api's CORS
middleware never sees it — the **bucket** answers the preflight, and a new bucket
has no policy at all. Forget it and every PUT dies at preflight with _"No
'Access-Control-Allow-Origin' header is present"_, while sign-in, lists and link
edits all keep working. Local dev cannot surface it: under `wrangler dev`, blobs go
through the api's own proxy route (`r2/local.ts`), which `CORS_ORIGINS` already
covers. Like secrets, the policy is set out of band, once per tier's bucket, with
that tier's token — and it is **the same policy on both tiers**:

```json
{
  "rules": [
    {
      "allowed": { "origins": ["*"], "methods": ["GET", "PUT"] },
      "maxAgeSeconds": 7200
    }
  ]
}
```

```bash
npx wrangler r2 bucket cors set bracemark-user-files-<tier> --file <that json> --env <tier>
npx wrangler r2 bucket cors list bracemark-user-files-<tier> --env <tier>
```

- **`*`, because the browser extension is a caller too, and its origin cannot
  be listed.** Its `host_permissions` name only the api
  (`apps/bracemark-extension/wxt.config.ts`), so its R2 transfers are ordinary
  cross-origin requests and need this policy exactly as bracemark-web's do. An
  allow-list cannot hold its origin: Chrome's `chrome-extension://<id>` is
  fixed per store listing, but Firefox's `moz-extension://<uuid>` and Safari's
  `safari-web-extension://<uuid>` are **random per install**. The policy used to
  name `app.*` only, on the reasoning that the extension's permissions kept it
  out of R2. They don't, and the staging extension's first sync died at
  preflight. Neither local dev nor the staging web suite can catch that: the
  first goes through the api's proxy, and the second runs only as `app.*`.
- **`*` grants nothing a presigned URL doesn't already grant.** CORS protects
  credentials the browser attaches on its own (cookies, a network position),
  and this endpoint honours none: the signature in the URL is the whole
  credential, and anyone holding the URL can already replay it outside a browser.
  A `*` response also can't be read with credentials, by spec. What bounds the
  exposure is the presign: one object, one method, a short expiry (five minutes
  for a PUT, an hour for a GET — `services/sync.ts`), over AES-GCM ciphertext. This is **not** a precedent for
  `CORS_ORIGINS`, which guards an authenticated api and stays an allow-list.
  bracemark-web's own control over where it may send bytes is its CSP
  `connect-src` ([above](#security-headers--where-the-csp-has-to-live)), and that
  still names the exact account host.
- **Don't fix the extension with `host_permissions` instead.** A host
  permission would skip CORS for the extension, but the exact host puts the
  Cloudflare account id into a committed env file and the published manifest. The
  wildcard `*.r2.cloudflarestorage.com` reaches every account's R2, which is the
  shape the CSP rejects. Either way, users see an install warning naming an opaque
  storage host. With `*` on the bucket, the permission would add nothing.
- **No `headers`.** `putBlob` sends a raw byte body and no custom header to R2,
  so the preflight asks for none. The `authorization` it sends goes only with a
  blob-route URL — `files/sign` returns one only beside those — and never to a
  presign. If the client starts sending a header to R2, add it here in the same
  change.
- **No `exposeHeaders`.** The client reads only the status and the body.
- **`maxAgeSeconds` matches the Workers' two hours, and buys nothing here.** A
  preflight is remembered per URL, and every presigned PUT URL is its own and dies
  after five minutes — so each PUT is preflighted whatever the value, and any value
  of 300 or more behaves identically. The number matches the Workers' only so that
  nobody goes looking for a reason it differs. The GET sends no header and is never
  preflighted.

Deploy artifacts are **built once per tier**, never promoted: `NEXT_PUBLIC_API_URL`
and `NEXT_PUBLIC_APP_URL` are baked at build time, so staging and production are
genuinely different bundles from the same commit. A staging build of the site
linking to production's app is exactly the cross-tier leak the split exists to
prevent.

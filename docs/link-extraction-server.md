## link extraction — the server path, `bracemark-extractor`

The opt-in server that fetches pages for the clients that can't: what it is, the
invariants it is built on (separate app, separate origin, anonymous,
plaintext-return-only, stream-don't-store, never-log-the-URL, an honest user
agent with a page behind it), and the public page those invariants are printed
on. Split out of [link-extraction.md](./link-extraction.md), which says **when** a
client calls it (the web drain, _Generate all_, imports) and why the default
never does; this file is what happens on the other end of that call.
[link-extraction-keep.md](./link-extraction-keep.md) has the read-mode facet this
path also serves (_robots.txt and read mode_, below, is the part of it that lives here), [api-contracts.md](./api-contracts.md) the contract-first
endpoint shape and the no-cache rule, and [hosting.md](./hosting.md) its origin.

### the service

The escape hatch from [link-extraction.md](./link-extraction.md), _the stance_ —
letting a server fetch URLs when no capable
client is installed — is the **second, explicit opt-in**, never the default. It is
**necessary, not deferred**: once the extension went active-context only (no
background bg-fetch — see [link-extraction.md](./link-extraction.md), _the extension
is active-context only_), `bracemark-extractor`
became the **only** bulk-enrichment path for `bracemark-web`/desktop users and the
realistic one for large imports, so it's a committed app to build, not a someday.
"Necessary to build" is **not** "on by default", though — server extraction stays
the second opt-in below. Its clients are the **web/desktop** ones: `bracemark-expo`
never calls it — that would be a strict downgrade from a client that fetches
natively (see [link-extraction.md](./link-extraction.md), _expo drains in the
foreground_) — so everything here is about the
browser that can't fetch for itself. It is a **separate app**, not a route in
`bracemark-api`:

- **A new nx app, `bracemark-extractor` (`type:app`, `platform:worker`), on its own
  origin `extractor.bracemark.com`** — distinct from the blind sync broker on
  `api.bracemark.com`. The two have **opposite trust and egress postures**: the broker
  only ever touches D1/R2 and ideally reaches nothing outbound; the extractor must
  `fetch` arbitrary, user-supplied URLs. Separate apps let each hold only the
  bindings it needs, keep "`api.bracemark.com` never sees your library in plaintext" a clean,
  code-provable claim, and give server extraction an independent kill switch /
  opt-in / jurisdiction. Workers is a _good_ fit precisely because its sandbox
  can't reach your private network or cloud IMDS (`169.254.169.254`), which
  neutralizes the classic server-side-fetch SSRF.
- **Pure function, never a writer.** `bracemark-extractor` takes
  `POST { urls, facets? } → [{ url, ok, title?, imageUrl?, titleImageReason?, readMode?, readModeImages?, readModeReason?, error? }]`
  — a **per-URL result array** (partial success, never all-or-nothing, so each link's facet records
  its own `done` / `failed` / `permanent`) — **plaintext**, and returns it to
  the requesting client. The **client** (which holds the data key) does the E2E
  write-back into `links` / `files` / `extraction`. The extractor **holds no key,
  persists nothing, writes no blob** — so what it can leak is transient (a URL it
  saw mid-fetch), not stored. Results it produces carry `extractedBy: 'server'`
  (`tierOf` → server, the lowest quality, above nothing), so any active-page client can
  later **upgrade** them.
- **The preview image is streamed through, never stored.** The metadata response
  carries the og:image as a **URL string** (`{ title, image: url, readMode }`), not
  bytes. That string is enough for an extension/mobile client (it fetches the image
  itself, no CORS), but **not** for the web app — the same wall that sends it to
  `bracemark-extractor` for the HTML also stops JS reading cross-origin image bytes
  (an `<img>` would _render_ the URL but tainted-canvas / opaque-response block
  reading it into an encryptable blob — and rendering the remote URL _is_ the
  per-paint leak [link-extraction.md](./link-extraction.md), _the preview image is a
  downloaded blob_ forbids). So
  `bracemark-extractor` doubles as a **stateless image proxy**: a single interactive
  save **inlines** the image bytes in the extraction response (one round trip); a
  bulk import gets URLs only and the client pulls each image from
  `POST /v1/fetch-image`, which **streams the remote bytes through and
  buffers/persists nothing**. The
  client encrypts the streamed bytes into `files/{id}.enc` itself. ⚠ "Persists
  nothing" has to hold on the **receiving** side too, and for a while it did not:
  the proxy answered `Cache-Control: public, max-age=86400, immutable`, on the
  argument that the browser's cache would serve a re-view. No client re-views —
  each reads the bytes once and stores them itself — so what that header bought
  was a second, readable copy in the browser's HTTP cache, keyed by a URL that
  named the image or the saved site's `favicon.ico` (the proxy was a GET then,
  the address in its query string), and outliving a sign-out
  (measured in Chrome: one cache entry per proxied image). Every response of this
  Worker is `no-store` now, by one middleware in its `app.ts`, as bracemark-api's
  is ([api-contracts.md](./api-contracts.md), _no response is cacheable_). The
  cost is the dedupe the cache did by accident: two links sharing one preview
  image are two proxy fetches. We deliberately
  **don't** have the extractor store the image in R2 and return a signed URL: for a
  one-shot, single-reader download that adds a plaintext-at-rest object, a
  lifecycle/cleanup burden, and _more_ hops
  (fetch→store→GET→re-encrypt→re-upload) — strictly worse than streaming it through
  once (R2's free-egress / CDN benefit needs repeated reads, which this isn't). The
  image fetch is an arbitrary-URL fetch like the HTML, so it carries the **same SSRF
  guard + size/time/`content-type: image/*` caps**. The extractor **never resizes or
  transcodes** — that would force a full-image decode (real CPU + the 128 MB isolate,
  risking OOM) and kill the streaming-is-free property that makes the proxy cheap; any
  thumbnailing is a deferred **client** step done before encrypt, which is also where
  it belongs to bound the storage quota (a capped-dimension re-encode, not the
  full-res original).
- **Anonymous, not session-bound.** Requiring a logged-in session id would
  convert the leak from "the server saw this URL" into "the server can tie this
  URL to _this account_" — a **strictly worse** leak than the one this whole doc
  is built to avoid. So v1 is **anonymous**: IP-based rate limiting (already in
  place) plus an SSRF guard and strict size/time caps; the extractor never learns
  _who_ is asking. The abuse-control upgrade that **preserves** anonymity is blind
  capability tokens (Privacy Pass / VOPRF): `api.bracemark.com` issues unlinkable
  tokens to real logged-in users, `extractor.bracemark.com` verifies validity without
  learning which user — deferred, documented as the direction.
- **Abuse caps are load-bearing, not a v2 nicety.** An anonymous endpoint that
  fetches any URL and streams bytes is an **open proxy / DDoS reflector / bandwidth
  amplifier** by default, and the binary image proxy widens that surface past the
  HTML path. So the caps are part of v1, not hardening-later: a hard **per-response
  byte ceiling** (abort the stream once exceeded — never relay a 4 GB file), a
  **timeout**, a **`content-type` allowlist** (`text/html` for extraction, `image/*`
  for the proxy), and a **per-IP egress budget**. IP rate-limiting alone is weak
  (botnets, shared NAT) — which is the real argument for prioritizing the Privacy
  Pass token path above, not deferring it forever. And the SSRF guard's teeth are
  **redirect handling**, not just the sandbox: a public URL can `30x` →
  `127.0.0.1` / `169.254.169.254`, and decimal/hex-encoded IPs or non-`http(s)`
  schemes slip naive checks — so fetch with `redirect: 'manual'` and re-validate
  **every hop**, on both the HTML fetch and the image proxy.
- **Never log the URL.** The extractor's whole reason to exist is that the URL it
  sees stays transient — so observability must be **aggregate-only** (counts,
  latency, error rates), never the URL itself. It was a config footgun rather
  than a code one for as long as the proxy was `GET /v1/image?url=…`: the address
  landed in the request line, so default Cloudflare request logs / Logpush would
  have **persisted** exactly the URLs the design promises not to retain.
  **In the code now:** the proxy is `POST /v1/fetch-image { url }`, so — like
  `/v1/extract` — it takes the address in the body, and no request line this
  Worker receives names a page
  ([api-contracts.md](./api-contracts.md#a-gets-query-string-reaches-the-request-log);
  `routes/image.spec.ts` pins that no GET answers). **Configured, still:**
  `wrangler.jsonc` sets `observability.logs.invocation_logs: false`,
  which drops the automatic request-line log and keeps the deliberate ones (the
  error handler and `extractOne` both log an error's **name** and nothing else —
  the whole error would be one runtime message quoting its input away from
  storing the URL; `lib/errors.spec.ts` pins the handler). The
  zone's Logpush setting is the other half and lives outside this repo.
  ⚠ **This setting is now published.** /privacy's _Technical and security data_
  section cites it — that the one service handed a page address runs with the log
  that would record its request line switched off — as the answer to "how long do
  you keep request logs", in place of a retention period we do not control and
  could not keep true. So flipping `invocation_logs` back on here falsifies a
  live sentence in the privacy policy whatever the request line holds, and
  nothing connects the two: no lint rule, no type error, and no test in either
  runner reads a `wrangler.jsonc` against a page. (The sentence used to end
  "because that line is where the address would appear"; the clause went when
  the proxy became a POST, and the page claims nothing about the body.)
  (`bracemark-api` is the other way round and equally published:
  its invocation log is **on**, and the same section of /privacy says so and
  says no address it logs contains a username —
  [api-contracts.md](./api-contracts.md#a-gets-query-string-reaches-the-request-log).
  What would falsify the page on _either_ Worker is `logpush`, or tracing: both
  `wrangler.jsonc` files pin `observability.traces.enabled` to `false`, because
  a trace is a second stored record with a span per outbound fetch, and here
  that fetch is the saved address.) The claim on that page is scoped to
  **our settings** on purpose and must stay that way — the zone-level channel
  above is exactly what a widened "we do no request logging" would be wrong
  about.
- **It identifies itself, and the address it gives has to answer.** Every fetch
  carries `bracemark-extractor/1.0 (+https://bracemark.com/extractor)` — honest,
  never a spoofed browser (`lib/safe-fetch.ts`), because a service that fetches
  strangers' sites anonymously and won't say who it is has picked the wrong side
  of its own argument. The consequence is that the UA **publishes a URL into the
  access log of every site this opt-in service fetches**, so `/extractor` is a
  route the marketing site owes them: what it is, why it came, the caps, and how
  to block it (`apps/bracemark-site/src/app/extractor/page.tsx`). Two things that
  page pins, neither of which anything can check for you:
  - **Its numbers are these constants.** The timeout, redirect cap, HTML ceiling,
    image ceiling and batch cap are printed as prose on a public page, and
    `bracemark-site` does not depend on `bracemark-extractor` — so moving
    `FETCH_TIMEOUT_MS`, `MAX_REDIRECTS`, `MAX_HTML_BYTES`, `MAX_IMAGE_BYTES`,
    `MAX_EXTRACT_URLS`, `MAX_EXTRACT_READ_MODE_URLS` or `MAX_ROBOTS_BYTES` silently
    turns a published commitment into a false one,
    with no failing test. Move the page in the same change.
  - **Its blocking advice is `verdictForStatus`.** The page tells an operator to
    answer `403` because that is what the retry ladder settles as `permanent`;
    `429`/`5xx` stay transient forever by design (`extract/retry.ts`). Change that
    mapping and the advice quietly stops working for the people who took it.
  - **The backlog is disclosed too, and that disclosure depends on the CLIENT.**
    _It is a fetcher, not a crawler_ used to open "there is no queue, no schedule
    and no index behind it" — true of the service, and read by the audience it was
    written for as a claim about volume, which it cannot carry: a drained import
    sends one site as many requests as that person saved pages of it, together. The
    page now says whose queue it is and what bounds a burst (`BATCH` =
    `MAX_EXTRACT_URLS` per request, one request in flight per drain —
    web-react `contexts/link-previews-provider.tsx`), which pins it to the web drain's
    SHAPE and not just to a constant: give the drain concurrent batches, or let a
    second surface call the extractor on its own, and the page describes a politeness
    the code no longer keeps. Nothing checks it — `bracemark-site` can't see either
    file.
  - **robots.txt is obeyed for read mode, and disclosed as ignored for the rest.**
    The title and the preview image are fetched without reading it — one-shot
    fetches a person asked for, the posture of a chat app's link unfurl — and a
    read-mode request reads it first (_robots.txt and read mode_, below). The page
    says exactly that split, in those words: _It reads your robots.txt before it
    keeps an article_. So the split is now a published **promise** in one direction
    and a disclosure in the other, and either half moving — read mode skipping the
    file, the title starting to obey it, a different group counting — is a change to
    that section in the same release. The read-mode batch cap
    (`MAX_EXTRACT_READ_MODE_URLS`) and the robots.txt read's own ceilings
    (`ROBOTS_TIMEOUT_MS`, `MAX_ROBOTS_BYTES`) joined the numbers it prints.
    Network-abuse reports land at `abuse@bracemark.com` (`ABUSE_EMAIL`,
    `apps/bracemark-site/src/lib/site.ts`), an address that exists for this service
    specifically — nothing else in the product generates a reason to write to it.

The **app is committed** (a necessary build, see above) and so are the invariants
(separate app, separate origin, anonymous, plaintext-return-only, stream-don't-store,
never-log-the-URL, honest-UA-with-a-page-behind-it); what stays
**off by default** is the _feature_ — server extraction never runs until the user
takes the second, explicit opt-in. Read mode through this service has an opt-in of its
own, `serverReadMode`, beside `serverExtraction` rather than inside it: previews send
every pending link as it comes into view, read mode one link per press, so they are two
consents to the same service, each off by default
([link-extraction-keep.md](./link-extraction-keep.md), _per client_, bracemark-web).

### deferred / open

- **Non-HTML & JS-rendered targets (`bracemark-extractor`).** Saved URLs aren't all
  server-rendered HTML: PDFs and a direct image (which _is_ the preview) each need
  their own handling (X and Reddit posts have theirs —
  [link-extraction.md](./link-extraction.md), _posts that answer by oEmbed_), and a JS-shell
  SPA may carry no server-side og tags at all (the extractor runs no JS — `server`
  tier is raw-HTML only). v1 should **detect `content-type` and degrade gracefully**
  (fall back to `title = host`) rather than return garbage; richer per-type handling
  (PDF title, eventual Browser-Rendering JS execution) is the open scope
  call.
- **Server read mode is built; the robots.txt question it opened is settled — below.**

### robots.txt and read mode

Server read mode (`facets: ['readMode']` on `POST /v1/extract` — the contract,
`@stxapps/shared` extract/endpoints.ts; the facet's design,
[link-extraction-keep.md](./link-extraction-keep.md)) is the one facet that reads the
site's `robots.txt` first. Of the three ways this was open to land — honour it for every
facet, for read mode only, or only for a rule naming this UA — it is the **second**:

- **Read mode only.** A title is promotional and a publisher usually wants it in the
  unfurl; the article body is what they sell, so the people with a reason to object to
  a server keeping it are the people `robots.txt` speaks for. The title and image stay
  unconditional, so a blanket `User-agent: *` / `Disallow: /` aimed at crawlers never
  costs a user their titles.
- **The group for `bracemark-extractor`, else `*`** — RFC 9309's choice of group, so a
  site that disallows every crawler disallows this read mode too, and a site can allow
  this service alone with a group of its own. Longest match wins, Allow on a tie, `*` and
  `$` understood, percent-encoding normalized (`lib/robots.ts`, pinned by
  `robots.spec.ts`).
- **Status rules from the RFC**: a 4xx (or a redirect walk the SSRF guard refuses) is no
  file, so no rules; a 5xx, a timeout or a network failure is _unreachable_, which the RFC
  reads as a full disallow — here `robots-unavailable`, a **transient** answer for that
  request, never a settled one.
- **Which page's file**: the FINAL page's, after redirects — a shortener's robots.txt
  says nothing about the article it points at. A readMode-only request also reads the
  requested origin's file BEFORE the page and doesn't fetch a page it disallows; with
  `titleImage` too, the page is fetched either way and the first read runs beside it.
- **Stateless — no cache.** One read per origin per request (`createRobotsReader`),
  dropped with it. Not the Workers `caches` API: a cached `robots.txt` keyed by host is a
  record on our side that someone saved a page from that host, which _persists nothing_
  rules out. The cost is a small extra request per origin, on read-mode requests only.
- **A disallow is `permanent` for the server tier, not for the link.** The client
  records `readMode` `permanent` with `reason: 'robots-disallowed'`
  (`readModeVerdictOf`, extract/retry.ts), so nothing re-asks the server; a person who
  opens the page and keeps a copy with the browser extension still can — that is their
  own browser reading the page they are looking at, which no robots rule speaks to.
- **Never on a device.** Decided 2026-11-11: no capture a user's own device makes reads
  `robots.txt` — the browser extension's, an iOS share from Safari, the expo capture
  screen, and an on-device read of a page's raw HTML on a save if one is ever built
  ([link-extraction-keep.md](./link-extraction-keep.md), _per client_, bracemark-expo).
  `robots.txt` speaks to crawlers acting for themselves; a device fetching the one page
  its user just saved, on that save, from that user's address, is the user's agent, and
  the copy it keeps is encrypted to that user. The rule above is about **our server**
  keeping a publisher's article body, and stays where that is true.

What is still open: whether the **title** should ever honour a rule that names this UA
specifically (the third option, a deliberate `bracemark-extractor` block made
mechanical). Today that block is honoured by a `403`, which the page advises.

**Cost on the Worker.** Read mode parses the page into a DOM (linkedom) and runs
Readability over it, where the title is a streaming head scan. The pipeline is
`lib/read-mode.ts`; the guards below each have a module beside it —
`read-mode-limits.ts` (the parser pass and the walk), `read-mode-meter.ts` (the
meter) and `read-mode-readability.ts` (Readability's slow paths made linear). Measured on Node over
synthetic article pages (not yet on workerd, and not on real pages): ~45 ms of CPU at
35 KB of HTML, ~0.4 s at 300 KB, ~0.9 s at 1.5 MB — and the read stops at
`MAX_HTML_BYTES`. Over **real** pages (2026-11-11, the 55 of `measure:kept-copies`'
62 that answered a plain fetch; Node on an M1, so V8 like workerd but not workerd):
median 25 ms, p90 127 ms, max 494 ms — and 16 of 54 under 10 ms. Readability also
threw on 2 of them under linkedom; `readModeFromHtml` now catches that and answers
`not-an-article`, where the route's catch-all had made it a transient failure the
client asked again about, forever. Most of those are past the Workers Free plan's
documented 10 ms CPU limit, so
⚠ **read mode needs the Workers Paid plan on the account that serves it** before it is
turned on for anyone. **Free has been seen not enforcing that limit**, and that changes
nothing here: on staging (Free), 2026-11-20, twelve read-mode requests over our own help
pages took tens of milliseconds of CPU (a minute's median 32–36 ms, the worst 88 ms) and
every one was answered, `success` in the Worker's
analytics ([e2e/STAGING.md](../e2e/STAGING.md), _the cases that grant a plan_). That is
an observation of one account on one day, not a limit anyone has promised; a request Free
does hold to it would die for CPU and the whole batch come back a 5xx, which
the client reads as a transport failure: nothing is recorded, and only another explicit ask
sends it again. So a read-mode pass on Free proves nothing about the plan, and nothing in
this repo can check which plan an account is on. `EXTRACT-READ-MODE-WEB-001` is the journey
that runs read mode on staging, in every staging run on that evidence (same section).
The cost also depends on the page's
SHAPE, not only its size, and a depth limit and an element limit are not a bound on it. Three
costs:

- **Parsing** (linkedom, which is htmlparser2 underneath) costs time in the square of the
  nesting — htmlparser2 keeps its open elements in an array it `unshift`s and searches —
  so 10,000 nested `<div>`s parse in 13 ms and 160,000 in 24 s. A page can nest that deep
  without writing a single `<div>`: htmlparser2 ignores `/>` on an element that isn't void, never
  closes `<thead>` or `<colgroup>` by itself, and closes a `<p>` or `<li>` only when it is
  the innermost element. An estimate of that off the string was passed four ways, by pages
  that then took 7–11 s in workerd. So the parse is preceded by a pass of the SAME parser
  with the options linkedom gives it, building no tree: it counts every element the parser
  opens and closes, and stops the moment the depth passes `MAX_READ_MODE_DEPTH`, the
  elements `MAX_READ_MODE_ELEMENTS`, or the text runs and comments `MAX_READ_MODE_NODES`
  (`withinReadModeMarkup`). Stopped there, the parser's array never grows past the depth
  limit, so the pass is linear.
- **Readability** on the parsed tree is super-linear in two directions, and in both it pays
  for NODES, not elements: linkedom keeps an element's attributes in the same list as its
  children, and text runs and comments are nodes too, so every walk steps through all of
  them. In nesting: the same 74 KB, 250 deep and 5,000 elements took 0.4 s with one
  article and 10 s with another (23.5 s in workerd), and 240 nested `<div>`s around one
  `<p>` with 155,000 attributes took 207 s. In width: it re-reads a parent's `children`
  after every sibling it appends to the article, and linkedom builds that list afresh each
  time, stepping over every attribute and child node on the way, so 59,000 sibling
  paragraphs took 173 s in workerd and 4,900 among 55,000 comments 17 s. The walk after the
  parse therefore weighs each element's depth squared by its attributes and its children
  that aren't elements, and each parent's element children by its child nodes and
  attributes, and stops at `MAX_READ_MODE_COST`.
- **Readability's repeated work.** It copies an element's attributes one by one when it
  renames it, re-reading a list linkedom rebuilds on every read (40,000 attributes on one
  `<div>`: 135 s in workerd); re-reads an `<embed>`'s attributes under every container above
  it; re-reads every element's text whole for each element above it (one 900 KB text run 240
  deep: 10.8 s); and runs all of it again, up to four times, when the article it finds is short
  (a 19 KB embed under 50 containers that forced every retry: 175 s). A prediction from the
  tree's shape can't bound that, and each review found another path the walk couldn't see. So
  it is **counted as it happens**: while Readability, the second parse and the walker run, a
  meter wraps the linkedom reads that work goes through (`attributes`, `childNodes`,
  `children`, `textContent`, `innerHTML`, the tag queries), charges each by its length weighted
  to time (an attribute entry ~22 ns on Node, a character of text ~1 ns), charges each retry the
  walk's prediction for one more pass, and stops the read past `MAX_READ_MODE_WORK` (2e7) as
  `not-an-article`. A clock can't do it: a Worker's clock doesn't move during synchronous work.
  The walk still prices one pass, and each element's attributes squared, before Readability
  starts. The rest of what was found slow is work inside one string, made linear: a title
  compared word by word with every heading (960 KB of `og:title`: 55 s) goes through a Set; a
  wrapper's attributes, which Readability copies onto its only child level after level down a
  chain (32 s), are removed from `<div>`s and `<section>`s first, since nothing after reads
  them; whitespace runs in `<meta property>` become one space; and a `srcset`, or an image's
  lazy-loading attribute, that Readability's regex would retry from every character (81 KB:
  24 s) is dropped — including a few valid but unusual forms (a leading or doubled comma, an `h`
  descriptor), where the image keeps its `src`. The methods replaced or wrapped are
  Readability's internals, and a spec fails if an upgrade renames one. The shared walker
  (`reader-doc-from-dom.ts`), which the live-page captures use too, trims with `trimEnd()` and
  a scan instead of an end-anchored regex (a `<pre>` of 160,000 spaces and a letter: 40 s).

What the meter doesn't count — one pass's node walks, the parse, the string work made linear,
a getter Readability starts using in an upgrade — the checks above price or remove, so
production also keeps the Worker's own CPU limit (`limits.cpu_ms`, 5 s per request, in
`wrangler.jsonc`) as the backstop: a request that slipped past them all
would die as a 5xx instead of running for minutes. Staging has no such backstop it can count
on — Free refuses `cpu_ms`, and its own 10 ms went unenforced above — so there the checks
are the only bound. Every page the reviews built to be slow,
scaled to the largest the walk and the meter accept, took at most about 2.5 s in workerd, and all but
one sibling shape the walk prices under 1.4 s; that is the shapes found, not a bound. The
meter's weights are Node's: a later review measured the heaviest attribute shapes at up to
~190 ns a unit in workerd, about eight times the ~22 ns they assume, so the budget allows about
3 s of workerd CPU per read (a page the meter refuses spends up to ~2.9 s first), and a
read-mode request of five such pages would meet `cpu_ms` and fail as a whole. Left for a later
release: a heavier attribute weight needs its own calibration, and a flat cut of the budget
would squeeze honest pages (the heaviest real page in the run below spends 4.7e6). The caps
are a judgement from local pages, not real traffic: none of 616 local HTML files is refused;
the heaviest (a 1 MB export of 10,000 bookmarks, 19,000 elements) weighs 3.2e7 against the
walk's 4e7, spends 1.1e6 of the meter's 2e7, took 0.9 s in workerd, and has 19,000 text runs
against 60,000; the real pages above sit one to three orders of magnitude under that, and none
carries more than 11 attributes on an element. Pages generated to look honest read: a 1 MB
article 40 wrappers deep spends 7e6, and up to 750 KB a docs page with a large sidebar, a
comment thread 30 replies deep and a card grid all read; at 1 MB the sidebar and the thread
are refused by the walk, and a pretty-printed table from 750 KB by the node limit. The walk
also refuses long runs of sibling paragraphs that Readability alone reads in 0.1–0.26 s on Node
(measured 2026-11-18): past about 4,350 side by side near the top of a page (a book on one
page), 3,250 under 40 wrappers, or 1,700 there when each holds a link and an emphasis (650 KB).
Its width term charges every parent as if it were the one Readability's sibling loop runs over,
which on this shape is ten to twenty times what it costs. Left as it is for the 20 Nov 2026
deploy, because the width term is the guard on 59,000 siblings (173 s) and a change to it needs
its own review; a browser-extension copy of such a page is unaffected. Whether a real page is
refused is `measure:server-read-mode`'s question ([e2e.md](./e2e.md), _measuring server read
mode_). Run 2026-11-18 over the kept-copies page list: of 62 pages, 52 were read (2
disallowed by robots.txt, 2 robots-unavailable, 6 answered an error status), none was refused by
any guard, and 38 kept a copy. The closest page came to 25% of the walk's cap and 24% of the
meter's budget (medians 2.2% and 0.3%); `readModeFromHtml` took a median of 34 ms on Node, p90
122 ms, max 486 ms, and 12% of pages were under 10 ms. A
`robots.txt` verdict has a step budget (`MAX_ROBOTS_MATCH_STEPS`) after which the answer is a
disallow. That is why a read-mode request is
capped at `MAX_EXTRACT_READ_MODE_URLS` and why only an explicit per-link ask sends one
(web-react `lib/server-read-mode.ts`); no drain batches read mode.

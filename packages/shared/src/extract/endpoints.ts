import { API_V1, defineEndpoint } from '../api/endpoint';
import { readerDocSchema } from '../reader/reader-doc';
import { LINK_TITLE_MAX } from '../sync/entities';
import { z } from '../zod';

// bracemark-extractor contract — the page fetch (title/image, and read mode on request)
// + the image proxy.
//
// Defined once here in `shared` (the lowest, platform-agnostic layer), exactly
// like the auth/sync contracts, so the `bracemark-extractor` Worker validates against
// the same schema every client (bracemark-web, the future bracemark-expo) builds its typed
// fetch from. See docs/api-contracts.md and docs/link-extraction-server.md.
//
// bracemark-extractor is a SEPARATE app on its OWN origin (extractor.bracemark.com), distinct
// from the blind sync broker (api.bracemark.com) — so these endpoints are never mounted
// on bracemark-api. They share the `/v1` version prefix (the version is part of the
// wire contract, not the origin); a long-lived client can stay pinned to /v1.
//
// The extractor is a PURE FUNCTION: it returns PLAINTEXT and persists nothing. The
// client (which alone holds the data key) does the E2E write-back into
// `extractions/`/`files/`. The extractor holds no key and writes no blob, so what
// it can leak is transient (a URL it saw mid-fetch), never stored.

// A caller-supplied URL to extract/proxy. http(s) only and length-capped at the
// contract boundary — the first line of the SSRF guard (a non-web scheme is a
// clean 400 here, never reaches the fetch). The `redirect`-hop re-validation and
// private-IP blocking still run server-side on every hop (see the extractor's
// ssrf guard); this is the cheap front gate, not the whole defense.
export const httpUrlSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return false;
    }
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  }, 'expected an http(s) URL');

// Plural by design: a bulk import sends chunks, never thousands of singletons
// (docs "imported links" — batch and pace). Capped so one request can never fan
// out to more than this many arbitrary-URL fetches (each one a Workers subrequest
// + egress), the same abuse-gate role `MAX_COMMIT_OPS`/`MAX_SIGN_PATHS` play for
// sync — over the cap the whole request 400s at the contract before any fetch runs.
export const MAX_EXTRACT_URLS = 20;

// The facets one extract request can ask the server for — the subset of the extraction
// facets (sync/entities.ts) a raw-HTML fetch can produce. Screenshot and page copy need a
// browser rendering the page, so they are never the server's (docs/link-extraction-keep.md,
// _per client_). One fetch of the page serves every facet asked for, under one SSRF guard
// and one rate-limit hit — which is why read mode is a field on this route rather than a
// second endpoint.
export const EXTRACT_FACETS = ['titleImage', 'readMode'] as const;
export const extractFacetSchema = z.enum(EXTRACT_FACETS);
export type ExtractFacet = z.infer<typeof extractFacetSchema>;

// The batch cap when `readMode` is among the facets. Each result then carries a whole
// article (up to the walker's READER_DOC_MAX_CHARS, though a real one is tens of KB),
// and each page costs Readability's parse on the Worker's CPU rather than a streaming
// head scan — so a read-mode request is a handful of pages, never a drain's page of
// twenty. Over it the request 400s at the contract, like MAX_EXTRACT_URLS.
// apps/bracemark-site/src/app/extractor/page.tsx prints this number: move both.
export const MAX_EXTRACT_READ_MODE_URLS = 5;

// How many of an article's images a client asks the image proxy for when it keeps a
// read-mode copy with its pictures (`readModeImages` on the result, below) — where a
// title's preview is one. The CLIENT's cap, in web-react `lib/server-read-mode.ts`,
// and here rather than there because it is a number a site operator is told: each is
// one more request to wherever the page says its images are. The proxy's own per-
// address rate limit is what the Worker enforces; this is what our app asks for.
// apps/bracemark-site/src/app/extractor/page.tsx prints this number: move both.
export const MAX_READ_MODE_PROXY_IMAGES = 12;

// Why a result that was asked for `readMode` carries none, when the page itself was
// fetched (`ok: true`). A free STRING on the wire, not an enum, so a newer server's
// reason never fails an older client's parse of the whole response; a client narrows
// it through `readModeVerdictOf` (extract/read-mode.ts), where an unknown reason is a
// transient failure.
//  - 'not-an-article'     — Readability found no article: a product page, an app shell,
//                           a JS-rendered page whose HTML holds no text. Settled.
//  - 'not-html'           — the address isn't a document (a PDF, an image). Settled.
//  - 'robots-disallowed'  — the site's robots.txt disallows this path for
//                           bracemark-extractor (or for `*`). Settled for the server
//                           tier; a client reading the live page may still take one.
//  - 'robots-unavailable' — robots.txt could not be read (a 5xx, a timeout), which
//                           RFC 9309 treats as a full disallow until it can. Transient.
export const READ_MODE_REASONS = {
  notAnArticle: 'not-an-article',
  notHtml: 'not-html',
  robotsDisallowed: 'robots-disallowed',
  robotsUnavailable: 'robots-unavailable',
} as const;
export type ReadModeReason = (typeof READ_MODE_REASONS)[keyof typeof READ_MODE_REASONS];

// Per-URL failure reasons. An enum (not a free string) so the client can branch:
//  - 'blocked'          — SSRF guard rejected the URL or a redirect hop (private
//                         IP, non-http(s) scheme). Permanent: don't retry.
//  - 'bad_status'       — upstream returned a non-2xx. The code itself is relayed in
//                         `status` (404/410 → the link's facet records `permanent`;
//                         5xx/429 → transient `failed`), since the enum alone can't
//                         split those and the verdict SYNCS to every device.
//  - 'unsupported_type' — content-type not in the allowlist for this endpoint.
//  - 'too_large'        — upstream body exceeded the per-response byte ceiling.
//  - 'timeout'          — upstream didn't respond within the cap.
//  - 'fetch_failed'     — the fetch threw (DNS, TLS, connection reset).
// The client maps these onto the facet's `failed`/`permanent` status + backoff.
export const extractErrorSchema = z.enum([
  'blocked',
  'bad_status',
  'unsupported_type',
  'too_large',
  'timeout',
  'fetch_failed',
]);
export type ExtractError = z.infer<typeof extractErrorSchema>;

// One URL's result. PARTIAL SUCCESS, never all-or-nothing (docs "Pure function,
// never a writer"): each entry stands alone so the client records that link's own
// facet `done`/`failed`/`permanent`. `url` echoes the request input so the client
// can correlate without relying on array order.
//
// The preview image is reported TWO ways, by a client-signaled tradeoff (see
// `inlineImage` on the request):
//   - `imageUrl` — the discovered og:image as a URL STRING, always present when
//     found. Enough for an extension/mobile client (it fetches the image itself, no
//     CORS); the web app, which can't read cross-origin image bytes, normally pulls
//     it through the image proxy (POST /v1/fetch-image) in a second round trip.
//   - `imageBase64` — the og:image fetched + base64-inlined, set ONLY when the client
//     asked for `inlineImage` on a SINGLE-URL request and the fetch succeeded. Saves an
//     interactive web-app save that second round trip; the client base64-decodes,
//     encrypts, and writes `files/{id}.enc` itself. The extractor still STORES nothing
//     (docs "stream-don't-store"); the inline path is a one-shot buffer of one small
//     preview, never the bulk/proxy path. No content-type accompanies the bytes — the
//     client resizes/renders by sniffing them (`<img>` and `createImageBitmap` both
//     detect the format from the bytes), so a MIME label would be dead weight.
// `imageUrl` stays populated even when `imageBase64` is, so a client whose inline
// fetch the server omitted (too large / failed) can still fall back to the proxy.
export const extractResultSchema = z.object({
  url: z.string(),
  ok: z.boolean(),
  // The page's own title (extract/page-title.ts), or a post's from its site's embed
  // endpoint (extract/oembed.ts), capped like the entity's `title`
  // (LINK_TITLE_MAX). On graceful degradation (non-HTML target) this is the bare
  // host, mirroring the client's `host(url)` fallback — never garbage.
  title: z.string().max(LINK_TITLE_MAX).optional(),
  // og:image / lead-image, resolved to an absolute URL against the final (post-
  // redirect) page URL. Absent when none was found.
  imageUrl: httpUrlSchema.optional(),
  // Why an `ok` result that was asked for `titleImage` has neither title nor image: the page
  // that answered was a wall (PAGE_WALL_REASONS, extract/page-wall.ts). A free string, for
  // READ_MODE_REASONS' reason, and optional, so a client from before it reads the result as
  // a page that had no title — which shows the link's address, the right thing.
  titleImageReason: z.string().optional(),
  // The og:image bytes, base64-encoded — present ONLY on an opt-in single-URL
  // `inlineImage` request whose image fetch succeeded (under the SSRF guard + a
  // dedicated inline byte cap); absent otherwise, in which case the client uses
  // `imageUrl` + the proxy. No content-type is returned alongside: the client sniffs
  // the bytes to resize/render them, so a stored MIME would never be read.
  imageBase64: z.base64().optional(),
  // Present iff `ok === false`.
  error: extractErrorSchema.optional(),
  // The UPSTREAM HTTP status, relayed only with `error: 'bad_status'` — the one error
  // whose retryability the enum can't express (404 is permanent, 503 is not). It exists
  // so the server tier reaches the SAME verdict a client fetching the page itself would
  // (`verdictForStatus`, extract/retry.ts): the facet's permanent/failed state syncs, so
  // two tiers disagreeing would make a link's fate depend on which device saw it first.
  // Optional, not required, so a client stays compatible with an extractor that predates
  // it (the fallback is the enum's transient default).
  status: z.number().int().optional(),
  // The page's read-mode copy — only when the request asked for `readMode`, the page
  // was HTML, robots.txt allowed it, and Readability found an article. Blocks, never
  // HTML (reader/reader-doc.ts): the server runs the same walker every live-page capture
  // runs (reader/reader-doc-from-dom.ts), so a server copy reads like an extension one.
  // Parsed with the stored-bytes schema (no `.max()`), and the client re-parses it before
  // it encrypts anything.
  readMode: readerDocSchema.optional(),
  // The article's images, beside the copy and only with one: the address of each
  // figure the walker gave a key to (`block.image` in `readMode`). The client that
  // keeps images fetches these through the image proxy, packs what it could keep, and
  // settles the document with `applyReaderImages` before it stores anything; a client
  // that doesn't settles it with nothing kept. Either way the list is DROPPED — it is
  // never stored, and the address is deliberately not a field of the document
  // (reader/reader-doc.ts, `image`). Optional, so an extractor that predates it is a
  // copy with no pictures rather than a failed parse.
  readModeImages: z.array(z.object({ key: z.string(), url: httpUrlSchema })).optional(),
  // Why `readMode` is absent on an `ok` result that asked for it (READ_MODE_REASONS).
  readModeReason: z.string().optional(),
});
export type ExtractResult = z.infer<typeof extractResultSchema>;

export const extractRequestSchema = z
  .object({
    urls: z.array(httpUrlSchema).min(1).max(MAX_EXTRACT_URLS),
    // Opt-in: inline the og:image bytes in the result (base64) so an interactive save
    // skips the second /v1/fetch-image round trip. HONORED ONLY for a single-URL request
    // — a batch/import gets `imageUrl` only (inlining N images would bloat the JSON and
    // defeat the streaming proxy). The decision is the CLIENT's, never the server's:
    // only the client knows "interactive single save" vs "bulk-import drain"
    // (urls.length is a weak proxy a chunked import would fool). The server merely
    // enforces the single-URL guard + the inline byte cap.
    inlineImage: z.boolean().optional(),
    // Which facets to produce. Absent means `['titleImage']` — what every client before
    // read mode sent, so an older client's request means what it always meant. A
    // `readMode` request may name at most MAX_EXTRACT_READ_MODE_URLS urls.
    facets: z.array(extractFacetSchema).min(1).max(EXTRACT_FACETS.length).optional(),
  })
  .refine(
    (request) =>
      !request.facets?.includes('readMode') || request.urls.length <= MAX_EXTRACT_READ_MODE_URLS,
    {
      message: `a readMode request takes at most ${MAX_EXTRACT_READ_MODE_URLS} urls`,
      path: ['urls'],
    },
  );
export type ExtractRequest = z.infer<typeof extractRequestSchema>;

// The facets a request asks for, defaulted — the server's reading of `facets`.
export function extractFacetsOf(request: Pick<ExtractRequest, 'facets'>): Set<ExtractFacet> {
  return new Set(request.facets ?? ['titleImage']);
}

export const extractResponseSchema = z.object({
  results: z.array(extractResultSchema),
});
export type ExtractResponse = z.infer<typeof extractResponseSchema>;

// POST /v1/extract { urls, inlineImage?, facets? }
//   → { results: [{ url, ok, title?, imageUrl?, imageBase64?, error?, status?,
//                   readMode?, readModeReason? }] }
//
// Its own deadline, sized from the extractor's upstream limits
// (bracemark-extractor lib/safe-fetch.ts): each page is up to MAX_REDIRECTS + 1
// hops at FETCH_TIMEOUT_MS each (6 × 8 s), and a single-URL inline extract then
// fetches the image the same way, one after the other — ~96 s before the
// extractor can answer a slow-but-healthy request. A `readMode` request adds the
// robots.txt read of the final page's origin after the page (lib/robots.ts:
// MAX_REDIRECTS + 1 hops at ROBOTS_TIMEOUT_MS, 6 × 3 s), and a readMode-ONLY request
// reads it before the page too — ~84 s; with titleImage and the inline image, the first
// read runs beside the page fetch, so 48 + 18 + 48 = ~114 s. A batch resolves its URLs
// concurrently, so it fits the same bound. Raising any of those limits means raising
// this.
export const EXTRACT_TIMEOUT_MS = 2 * 60_000;

export const extractEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/extract`,
  request: extractRequestSchema,
  response: extractResponseSchema,
  timeoutMs: EXTRACT_TIMEOUT_MS,
});

// --- POST /v1/fetch-image — stateless image proxy ---------------------------

// The image proxy streams the remote image bytes THROUGH and persists nothing
// (docs "stream-don't-store"): the client encrypts the streamed bytes into
// `files/{id}.enc` itself. It exists because the web app can't read cross-origin
// image bytes (CORS / tainted-canvas), and rendering the remote URL directly is
// the per-paint leak the design forbids.
//
// Same arbitrary-URL fetch as /extract, so it carries the SAME SSRF guard +
// size/time caps, plus a `content-type: image/*` allowlist. Never resizes or
// transcodes (that would force a full decode + risk OOM and kill the streaming-
// is-free property) — thumbnailing is a deferred CLIENT step before encrypt.
export const fetchImageRequestSchema = z.object({
  url: httpUrlSchema,
});
export type FetchImageRequest = z.infer<typeof fetchImageRequestSchema>;

// POST /v1/fetch-image { url } → the raw image bytes (a streamed binary body,
// NOT JSON).
//
// A POST although it only reads, for bracemark-api's reason (auth/endpoints.ts,
// checkUsernameEndpoint) at its sharpest: `url` is an address someone saved, and
// a query string is part of the request line — which a request log, a firewall
// event and an HTTP cache all key on or store. It was `GET /v1/image?url=…`, on
// the argument that an <img> can issue nothing else; no <img> ever pointed here
// (rendering through the proxy is not how a preview is shown — the client reads
// the bytes once and stores them itself), so nothing needed the GET.
// docs/api-contracts.md, _a GET's query string reaches the request log_.
//
// Unlike every other endpoint, the success response is a binary STREAM, so the
// client fetches it directly (`res.body` / `res.arrayBuffer()`) rather than
// through `callEndpoint` (which JSON-parses) — same way sync blob bytes go direct
// to R2, never through a JSON contract. The descriptor is still defined here so
// the path/method and the `url` request-validation live in ONE place the server
// and clients share; `response` is `z.unknown()` precisely because there is no
// JSON success body to parse (an error still returns the uniform `{ error }`
// JSON, handled out-of-band by the client's non-2xx branch).
//
// Its own deadline, covering the whole call, body included. The extractor answers
// only once its redirect walk has landed (MAX_REDIRECTS + 1 hops at
// FETCH_TIMEOUT_MS each, 6 × 8 s — /extract's page bound, with no second fetch
// after it), which leaves over a minute for the body. A total rather than the
// idle deadline web-react's R2 getBlob keeps: the body is at most MAX_IMAGE_BYTES
// (10 MB), and an og:image or a favicon is far under that, so this is a stall
// detector, not a speed expectation. Raising a cap there means revisiting this.
export const FETCH_IMAGE_TIMEOUT_MS = 2 * 60_000;

export const fetchImageEndpoint = defineEndpoint({
  method: 'POST',
  path: `${API_V1}/fetch-image`,
  request: fetchImageRequestSchema,
  response: z.unknown(),
  timeoutMs: FETCH_IMAGE_TIMEOUT_MS,
});

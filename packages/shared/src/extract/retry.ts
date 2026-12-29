import { type Facet } from '../sync/entities';
import { backoff, EXTRACTION_BACKOFF_MAX_MS } from '../sync/extraction';
import { type ExtractError, type ExtractResult, READ_MODE_REASONS } from './endpoints';
import { PAGE_WALL_REASONS } from './page-wall';

// The PERMANENT/TRANSIENT axis for one link's failed extraction — `permanent` (never
// retry) vs `failed` (retry once cooled past `backoff` — sync/extraction.ts).
//
// This decision is SYNCED, not local: `isFacetEligible` settles `permanent` for every
// device, so if two tiers classify the same outcome differently, a link's fate depends on
// which device happened to see it first. That's why the whole axis lives here in `shared`
// — same reason as `tierOf`/`backoff` — with one rule per input VOCABULARY and one
// adapter to join them:
//
//   isPermanent(error)              — the extract contract's `ExtractError` enum, all the
//                                     extractor can say about a URL it fetched itself.
//   verdictForStatus(status, …)     — a raw HTTP status, what a client that did its own
//                                     fetch has (bracemark-expo's on-device extraction, and
//                                     the extractor's `bad_status` code once it's relayed).
//   verdictForExtractError(…)       — the contract adapter: prefer the status when the
//                                     result carried one, else fall back to the enum.
//
// Callers pass `priorAttempts` as a THUNK because only one branch (403) needs it and
// reading it costs a store hit + a blob decode; the common paths stay decode-free.

// The two terminal states a FAILURE can settle into (`done` is the success half of
// `facetSchema.status`).
export type ExtractVerdict = Exclude<Facet['status'], 'done'>;

// Which extract errors are permanent. `blocked` (SSRF reject) and the content caps
// (`unsupported_type`, `too_large`) won't change on a retry; a timeout or a fetch failure
// might, so those stay transient.
//
// `bad_status` is deliberately NOT classified here — it spans 404 (permanent) and 503
// (transient), and the enum alone can't tell them apart. Prefer `verdictForExtractError`,
// which routes a result carrying `status` to `verdictForStatus`; this function's
// `bad_status` → transient is the fallback for a result without one (an older extractor).
export function isPermanent(error: ExtractError | undefined): boolean {
  return error === 'blocked' || error === 'unsupported_type' || error === 'too_large';
}

// A raw upstream HTTP status → the link's verdict. `permanent` links are never retried by
// ANY device, so the bar for it is "a later attempt cannot succeed".
//
// Synthetic statuses are welcome: a client that couldn't even fetch reports the status the
// server WOULD have (bracemark-expo uses `0` for a non-http(s) URL, `415` for a non-HTML
// content-type, `204` for an empty body), which lands them on the same rules as the real
// ones rather than a parallel vocabulary.
export async function verdictForStatus(
  status: number,
  priorAttempts: () => number | Promise<number>,
): Promise<ExtractVerdict> {
  // Retryable by definition: rate limits, request timeouts, and server faults.
  if (status === 408 || status === 425 || status === 429 || status >= 500) return 'failed';

  // Bot walls are the awkward case: a `403` is frequently PER-IP and transient (a CDN
  // challenge, a shared mobile IP in a penalty box), so retrying is often right — but a
  // site that simply refuses this client will return it forever, and a link retried until
  // the heat death of the app is worse than one settled. So: retry it up the normal backoff
  // ladder, and give up once the ladder has topped out at EXTRACTION_BACKOFF_MAX_MS.
  if (status === 403) {
    const attempts = await priorAttempts();
    return backoff(attempts + 1) >= EXTRACTION_BACKOFF_MAX_MS ? 'permanent' : 'failed';
  }

  // Everything else — 404/410/451, the auth walls, and the synthetic codes above — the
  // server answered on the merits and the answer won't change for us.
  return 'permanent';
}

// One `ExtractResult` failure → the link's verdict, for the server tier. The status is the
// better signal whenever the extractor relayed one (`bad_status` carries the upstream code),
// so a 404 through bracemark-extractor settles exactly as a 404 fetched on-device does; without
// one, the enum is all there is.
export async function verdictForExtractError(
  error: ExtractError | undefined,
  status: number | undefined,
  priorAttempts: () => number | Promise<number>,
): Promise<ExtractVerdict> {
  if (error === 'bad_status' && status !== undefined) {
    return verdictForStatus(status, priorAttempts);
  }
  return isPermanent(error) ? 'permanent' : 'failed';
}

// A page that answered 200 but is a wall (page-wall.ts) → the link's verdict. A bot check or
// a sign-in redirect is often about the ADDRESS asking — a shared Workers or mobile IP — so
// it takes the 403 ladder, where another device may still get through. A page that says only
// its site's name is what that site sends every client that doesn't run it: settled. A
// reason this build doesn't know (a newer server's) stays transient, on the ladder.
export async function verdictForWall(
  reason: string,
  priorAttempts: () => number | Promise<number>,
): Promise<ExtractVerdict> {
  if (reason === PAGE_WALL_REASONS.siteName) return 'permanent';
  return verdictForStatus(403, priorAttempts);
}

// One `ExtractResult` → the `readMode` facet's verdict, for the server tier: `done` when
// the copy came back; otherwise the page fetch's own verdict when the fetch failed, or the
// result's `readModeReason` (endpoints.ts, READ_MODE_REASONS). The settled reasons are
// answers about the PAGE — no article in its HTML, not a document, the site's robots.txt
// says no — that a retry from this tier can't change, so they're `permanent` and ride on
// the facet as its `reason`. `robots-unavailable`, and any reason this build doesn't
// know (a newer server's), stays transient. A live-page client may still take a copy
// later, at its own tier: an explicit ask is never gated on a server verdict.
export async function readModeVerdictOf(
  result: Pick<ExtractResult, 'ok' | 'error' | 'status' | 'readMode' | 'readModeReason'>,
  priorAttempts: () => number | Promise<number>,
): Promise<{ status: Facet['status']; reason?: string }> {
  if (!result.ok) {
    return { status: await verdictForExtractError(result.error, result.status, priorAttempts) };
  }
  if (result.readMode) return { status: 'done' };
  const reason = result.readModeReason;
  if (
    reason === READ_MODE_REASONS.notAnArticle ||
    reason === READ_MODE_REASONS.notHtml ||
    reason === READ_MODE_REASONS.robotsDisallowed
  ) {
    return { status: 'permanent', reason };
  }
  return { status: 'failed', ...(reason ? { reason } : {}) };
}

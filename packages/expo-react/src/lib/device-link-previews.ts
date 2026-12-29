import NetInfo from '@react-native-community/netinfo';
import { File } from 'expo-file-system';

import { newId } from '@stxapps/expo-crypto';
import {
  type ExtractVerdict,
  hostFromUrl,
  httpsUpgradeOf,
  idFromPath,
  imageHeaderSize,
  INSECURE_HTTP_REASON,
  isImageDecodable,
  isRenderableIconBytes,
  LINKS_PREFIX,
  mapLimit,
  MAX_OEMBED_BYTES,
  newTitleImageFacet,
  type OEmbedRequest,
  oembedRequestFor,
  PAGE_WALL_REASONS,
  selectFaviconUrl,
  selectTitleImage,
  sniffImageMime,
  titleFromOEmbed,
  verdictForStatus,
  verdictForWall,
} from '@stxapps/shared';

import { newScratchFile } from '../data/cache-files';
import { putFavicon, readFavicon } from '../data/favicon-store';
import {
  type ExtractionFields,
  type ExtractionPatch,
  writeExtraction,
  writeFile,
} from '../data/mutations';
import { type LinkItem, readExtraction } from '../data/queries';
import { probeImageSize, resizeImage } from './image';
import { collectHtmlMeta, type parseHtmlHead } from './parse-html-head';
import { USER_AGENT } from './user-agent';

// The ON-DEVICE extraction worker: fill a page of links' `titleImage` facet by fetching
// each page HERE, on the phone, then write back — the (resized) image into `files/`, the
// title/imageId display fields + the facet's done/failed bookkeeping into
// `extractions/{id}.enc`. The expo sibling of web-react's `runServerTitleImageBatch`
// (that header is canonical for the WRITE half: writer-split — never `links/{id}.enc`;
// titles before images; per-link outcomes recorded, never thrown; `titleImage` only).
//
// What differs is the FETCH half, and it differs completely:
//
//  - NO `bracemark-extractor`, ever (docs/link-extraction.md — _expo drains in the
//    foreground_). Native HTTP has no CORS, so there's nothing the server buys back
//    here; routing through it would downgrade the tier (`server` = 1 vs `expo:fg` = 3),
//    spend a paid rate-limited request, disclose the URL to a party that would otherwise
//    never see it, and sit behind a plan gate on-device extraction doesn't need.
//  - NO BATCH REQUEST. Web sends one `extractMany` and the server fans out; here each
//    link is its own fetch, pooled at CONCURRENCY. So there is no "the request failed"
//    event to propagate — see _when this throws_ below, which is the one place the
//    web worker's error contract had to be rebuilt rather than ported.
//  - The IMAGE lands as a FILE, not bytes: fetched bytes go to a temp file, get probed
//    for dimensions and resized path-to-path, and only the resized file is stored
//    (file-store.ts's doctrine — content stays out of the JS heap).
//  - The page's DECLARED FAVICON is captured in the same breath (the doc's carve-out):
//    we already hold the HTML of a host this device just contacted, so `<link rel=icon>`
//    costs no disclosure the page fetch didn't already pay, and beats favicon-provider's
//    `/favicon.ico` guess on accuracy. It happens ONLY here, never as a standalone fetch —
//    and with the un-gestured opt-in OFF it's restricted to the page's OWN host, since the
//    "already paid for" argument doesn't reach the third-party CDN an icon href may name.
//
// WHEN THIS THROWS. Web propagates a wholesale transport failure because one failed
// request tells it nothing about any link, and recording `failed` on all of them would
// burn every link's backoff. The same hazard exists here in one shape only: the device
// is OFFLINE (or the radio dropped), where every fetch rejects for a reason that has
// nothing to do with the hosts. So a link whose fetch threw at the TRANSPORT level (no
// HTTP response at all) is held back rather than recorded; at the end of the batch, if
// some other link in it did get a response, the held-back ones are genuinely per-host
// failures and are recorded as such. If NOTHING got a response, the batch alone cannot
// tell a dropped connection from a batch of dead hosts, so it asks the OS (NetInfo, the
// same `isConnected !== false` reading query-managers gives TanStack Query): offline →
// the original `TypeError` is rethrown, which `isRetryableTransportError` classifies as
// retryable, so the drain stops and backs off with no backoff burned; connected → the
// hosts are dead and are recorded like any other per-host failure.
//
// ⚠ That second branch is not an edge case. The drain retries a thrown step with its
// cursor UNMOVED, so a step whose every link sat on a dead host — eight expired domains
// in a row, which an old bookmarks import easily holds — was retried forever: Generate
// all showed Pause over "0 of N" with nothing logged, and the auto drain was wedged the
// same way. EXTRACT-NATIVE-ALL-001 (e2e/mobile/flows/extract-all.yaml) found it and
// guards it. A connected-but-captive network lands on the recorded side: each link burns
// one transient backoff step and is retried later, never settled `permanent`.
//
// Every other per-link outcome
// (HTTP status, unparseable page, image failure) is RECORDED and never thrown, so the
// drain always makes progress and never re-picks the same link forever.

// The `platform:env` tier string this run writes into every facet (`tierOf` ranks quality
// from it — `:fg` = 3, the active-page ceiling). Foreground drains pass `expo:fg`; the
// deferred `BGAppRefreshTask`/WorkManager sweep will pass `expo:bg`, which ranks below it
// so a later foreground sighting can UPGRADE what a background sweep wrote.
export type DevicePreviewTier = 'expo:fg' | 'expo:bg';

export interface DevicePreviewOptions {
  // Is the extraction mode `all` — i.e. is UN-GESTURED work permitted? The drain only ever
  // runs when it is; `fetchPreviewsNow` also runs at `saves`, because the save IS the gesture
  // (neither runs at `off`, which the provider checks). It licenses exactly
  // one extra thing in here: fetching a declared favicon from a host OTHER than the page's
  // own. The carve-out that lets us capture an icon at all is "this costs no disclosure the
  // page fetch didn't already pay" — true for the page's own host, false for the third-party
  // CDN a `<link rel=icon>` may point at, which the save gesture never implied. So with the
  // opt-in off, a cross-origin icon is skipped rather than fetched.
  optedIn: boolean;
}

// How many links are fetched at once. Sized for the RADIO and the target hosts, not a
// server's fan-out: wide enough that a screenful fills quickly, narrow enough that a
// scroll through 20 distinct hosts doesn't open 20 sockets, drain the battery in a burst,
// or look like a crawler to any one of them.
const CONCURRENCY = 3;

// Per-request leashes. The page fetch is what a user may be watching fill in, so it gets
// a short one; the image is decoration arriving after the title already landed, so it can
// wait a little longer.
const PAGE_TIMEOUT_MS = 15_000;
const IMAGE_TIMEOUT_MS = 20_000;

// Byte ceilings, enforced AFTER the body lands: RN's fetch has no streaming reader, so
// this can't abort mid-transfer (the same limitation favicon-provider documents). It
// still bounds what we DECODE, PARSE and STORE, which is the part that costs.
const MAX_PAGE_BYTES = 4 * 1024 * 1024;

// A plain-HTTP link this device reached over neither `https://` nor `http://` is tagged
// `insecure-http` on its THIRD such failure in a row, not its first: one unreachable
// moment can be a site that is briefly down, and the tag stops this device retrying for
// good (shared sync/extraction.ts, INSECURE_HTTP_REASON). With the backoff ladder that is
// about an hour and a quarter of failures — long enough to rule out a blip.
const INSECURE_HTTP_AFTER_FAILURES = 3;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
// A declared favicon's own cap (and the sniff that goes with it) is `@stxapps/shared`'s
// `isRenderableIconBytes` — one verdict for every filler on both platforms, so they can't
// drift apart on what counts as an icon.

// Extract one page of links' `titleImage` facet on-device. Returns the number of links
// processed (for the caller's auto-budget). Throws only in the offline case described in
// the header; every per-link outcome is recorded.
export async function runDeviceTitleImageBatch(
  username: string,
  links: LinkItem[],
  tier: DevicePreviewTier,
  opts: DevicePreviewOptions,
): Promise<number> {
  if (links.length === 0) return 0;

  // De-dupe URLs (the same article saved twice shares one fetch) and map each URL back to
  // every link that carries it, so one result covers them all — web's grouping, verbatim.
  const linksByUrl = new Map<string, LinkItem[]>();
  for (const link of links) {
    const group = linksByUrl.get(link.url);
    if (group) group.push(link);
    else linksByUrl.set(link.url, [link]);
  }

  // Links whose fetch never reached a server, and the first such error — resolved once
  // the whole batch is in (see _when this throws_).
  const unreached: { targets: LinkItem[]; insecure: boolean }[] = [];
  let unreachedErr: unknown;
  let reachedSomething = false;

  await mapLimit([...linksByUrl.entries()], CONCURRENCY, async ([url, targets]) => {
    try {
      const outcome = await extractOne(username, url, targets, tier, opts);
      if (outcome.reached) reachedSomething = true;
      else {
        unreached.push({ targets, insecure: outcome.insecure });
        unreachedErr ??= new TypeError('device extraction: network request failed');
      }
    } catch (err) {
      // A throw from the WRITE half (store/file failure) or a bug — not a statement about
      // the host, but recording a transient failure is still the safe move: the link is
      // retried after a backoff instead of being re-picked on the very next scan.
      unreachedErr ??= err;
      await settle(username, targets, tier, 'failed');
      reachedSomething = true;
    }
  });

  if (unreached.length > 0) {
    // Some host answered, so the failures were about those hosts, not the connection.
    // Nothing answered and the OS says the device is offline: record nothing (no backoff
    // burned) and let the drain back off — a TypeError is what `isRetryableTransportError`
    // wants. Nothing answered while CONNECTED: every host in the batch is dead, which is a
    // per-host fact and is recorded, or the drain re-picks this same step forever.
    if (!reachedSomething && (await deviceIsOffline())) {
      throw unreachedErr ?? new TypeError('device extraction: network request failed');
    }
    for (const { targets, insecure } of unreached) {
      // A plain-HTTP link this build cannot fetch, failed often enough to rule out a
      // passing outage, carries the reason that stops THIS kind of client retrying it —
      // still a transient `failed`, so a client that can fetch it still will
      // (INSECURE_HTTP_REASON, shared sync/extraction.ts).
      const tagged = insecure && (await priorAttempts(targets)) >= INSECURE_HTTP_AFTER_FAILURES - 1;
      await settle(username, targets, tier, 'failed', tagged ? INSECURE_HTTP_REASON : undefined);
    }
  }

  return links.length;
}

// The OS's connectivity verdict, read only when a whole batch went unanswered. A failed
// read is treated as offline — the old behaviour, and the one that burns no backoff.
async function deviceIsOffline(): Promise<boolean> {
  try {
    return (await NetInfo.fetch()).isConnected === false;
  } catch {
    return true;
  }
}

// One URL's whole life: fetch → parse → select → title write → image write → favicon.
// Returns false ONLY when the fetch never reached a server (the caller defers those);
// every other outcome is recorded here and returns true.
async function extractOne(
  username: string,
  url: string,
  targets: LinkItem[],
  tier: DevicePreviewTier,
  opts: DevicePreviewOptions,
): Promise<{ reached: boolean; insecure: boolean }> {
  // A post whose site walls its pages but answers for it at its own embed endpoint is asked
  // there (shared extract/oembed.ts) — before the page when the address says so, and after
  // it when only the redirect does (Reddit's share links).
  const asked = postOf(url);
  if (asked) return extractPost(username, asked, targets, tier);

  const page = await fetchPage(url);
  if (page.kind === 'unreached') return { reached: false, insecure: page.insecure };
  const landed = page.finalUrl && oembedRequestFor(page.finalUrl);
  if (landed) return extractPost(username, landed, targets, tier);
  if (page.kind === 'status') {
    const verdict = await verdictForStatus(page.status, () => priorAttempts(targets));
    await settle(username, targets, tier, verdict);
    return { reached: true, insecure: false };
  }

  // PASS 1 — the title, written on its own with the facet left PENDING, so the list fills
  // with real titles before any image is fetched (web's two-pass ordering; the image pass
  // below sets the terminal state). A page that genuinely has no title settles `done`
  // anyway: there's nothing to come back for, and `host(url)` is the render fallback.
  const collected = collectHtmlMeta(page.bytes, page.contentType);
  const { title, imageUrl, wall } = selectTitleImage(collected, page.finalUrl, new URL(url));
  if (wall) {
    // Not the page the link names. Nothing is written over the title it has — the share
    // sheet's, often the only good one there will be.
    const verdict = await verdictForWall(wall, () => priorAttempts(targets));
    await settle(username, targets, tier, verdict, wall);
    // A site's empty shell still declares the site's icon; a sign-in page is another's.
    if (wall !== PAGE_WALL_REASONS.signIn) {
      await captureDeclaredFavicon(username, collected, page.finalUrl, opts);
    }
    return { reached: true, insecure: false };
  }
  if (title) await writeAll(username, targets, { fields: { title } });

  // PASS 2 — the image, then the TERMINAL facet write. A transient image failure leaves
  // the facet `failed` so backoff retries it (the image isn't lost to a passing blip) with
  // the title from pass 1 already visible; anything else settles `done`.
  //
  // ONE BLOB PER LINK, never one shared by the group: a blob is owned by the extraction
  // that names it, and every path that removes a ref deletes what it named — a re-capture
  // replacing it (writeExtraction), a destroy, the dangling sweep. Two links naming one
  // blob means either link's re-extraction deletes the other's preview on every device.
  // The same article saved twice costs its preview twice; that is the price.
  const image = await loadImage(imageUrl);
  const imageIds = new Map<LinkItem, string>();
  if (image.kind === 'file') {
    try {
      for (const target of targets) {
        const imageId = newId();
        await writeFile(username, imageId, image.file); // content before metadata
        imageIds.set(target, imageId);
      }
    } finally {
      deleteQuietly(image.file);
    }
  }
  const state = newTitleImageFacet(image.kind === 'transient' ? 'failed' : 'done', tier);
  await Promise.all(
    targets.map((target) => {
      const imageId = imageIds.get(target);
      const fields: ExtractionFields = imageId ? { imageId } : {};
      return writeExtraction(username, idFromPath(target.path, LINKS_PREFIX), {
        fields,
        facet: 'titleImage',
        state,
      });
    }),
  );

  // The carve-out (header): capture the icon this page DECLARED, since we're already here.
  await captureDeclaredFavicon(username, collected, page.finalUrl, opts);
  return { reached: true, insecure: false };
}

function postOf(url: string): OEmbedRequest | undefined {
  try {
    return oembedRequestFor(new URL(url));
  } catch {
    return undefined;
  }
}

// A post's title from its site's embed endpoint: one small JSON answer, no image. The
// endpoint's status is the link's, as a page's is — a deleted post's 404 settles it.
async function extractPost(
  username: string,
  post: OEmbedRequest,
  targets: LinkItem[],
  tier: DevicePreviewTier,
): Promise<{ reached: boolean; insecure: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PAGE_TIMEOUT_MS);
  let status: number;
  let title: string | undefined;
  try {
    const res = await fetch(post.endpoint, {
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      signal: controller.signal,
    });
    // An answer with no title in it is no use to any later try: the synthetic 415.
    status = res.ok ? 415 : res.status;
    if (res.ok) {
      const body = await res.text();
      if (body.length <= MAX_OEMBED_BYTES) title = titleFromOEmbed(post.provider, body);
    }
  } catch {
    return { reached: false, insecure: false };
  } finally {
    clearTimeout(timer);
  }
  if (title === undefined) {
    const verdict = await verdictForStatus(status, () => priorAttempts(targets));
    await settle(username, targets, tier, verdict);
  } else {
    await writeAll(username, targets, {
      fields: { title },
      facet: 'titleImage',
      state: newTitleImageFacet('done', tier),
    });
  }
  return { reached: true, insecure: false };
}

// --- the fetches -------------------------------------------------------------

type PageResult =
  | { kind: 'html'; bytes: Uint8Array; contentType: string | undefined; finalUrl: URL }
  // The server answered, but not with a page we can use — classified by status.
  // `finalUrl` when a request was made: where its redirects led.
  | { kind: 'status'; status: number; finalUrl?: URL }
  // No HTTP response at all (offline, DNS, TLS, timeout) — the caller defers this.
  // `insecure`: the link is plain HTTP and neither its https twin nor the address itself
  // answered — on a release build the second is refused before it leaves the device.
  | { kind: 'unreached'; insecure: boolean };

// `res.url` is the post-redirect location; RN leaves it empty on some paths, so fall back to
// the requested URL rather than resolving relative hrefs against nothing.
function finalUrlOf(res: Response, target: URL): URL {
  try {
    return res.url ? new URL(res.url) : target;
  } catch {
    return target;
  }
}

// Fetch a link's HTML — `https://` FIRST for a plain-HTTP link (docs/link-extraction.md,
// _plain-HTTP links on a phone_). This app's release builds cannot make a plain-HTTP
// request: Android forbids cleartext and iOS's App Transport Security refuses it, so the
// `http://` attempt fails on the device, with no response and no error worth reading.
// Most sites saved as `http://` answer on `https://`, and that answer is used when it is
// a page. Otherwise the address itself is tried — which a debug build (and a local
// network host) can still reach — and its answer stands; if neither answered, the result
// says so, for the batch to tag (INSECURE_HTTP_AFTER_FAILURES).
//
// An https answer that isn't a page (a 404, a bot wall) is NOT taken as the link's
// verdict: the link is the http address, and settling it `permanent` on the strength of
// a different URL would stop every device, the server path included, from fetching the
// page that address names.
async function fetchPage(url: string): Promise<PageResult> {
  const upgraded = httpsUpgradeOf(url);
  if (!upgraded) {
    const page = await fetchPageAt(url);
    return page.kind === 'unreached' && isPlainHttp(url)
      ? { kind: 'unreached', insecure: true }
      : page;
  }
  const secure = await fetchPageAt(upgraded);
  if (secure.kind === 'html') return secure;
  const plain = await fetchPageAt(url);
  return plain.kind === 'unreached' ? { kind: 'unreached', insecure: true } : plain;
}

function isPlainHttp(url: string): boolean {
  return /^http:\/\//i.test(url);
}

// One address's HTML. Non-http(s) is reported as a synthetic `0` status (permanent —
// nothing to fetch); a non-HTML content-type is reported as `415` (also permanent: a PDF
// or an image URL is never going to become a page with an og:title).
async function fetchPageAt(url: string): Promise<PageResult> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return { kind: 'status', status: 0 };
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return { kind: 'status', status: 0 };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PAGE_TIMEOUT_MS);
  try {
    const res = await fetch(target.toString(), {
      headers: { Accept: 'text/html,application/xhtml+xml', 'User-Agent': USER_AGENT },
      signal: controller.signal,
      // Follow redirects: the page we end up at is the one whose metadata we mean, and
      // its FINAL url is what relative og:image/icon hrefs resolve against.
      redirect: 'follow',
    });
    const finalUrl = finalUrlOf(res, target);
    if (!res.ok) return { kind: 'status', status: res.status, finalUrl };

    const contentType = res.headers.get('content-type') ?? undefined;
    if (contentType !== undefined && !/^\s*(text\/html|application\/xhtml)/i.test(contentType)) {
      return { kind: 'status', status: 415 };
    }

    const bytes = new Uint8Array(await res.arrayBuffer());
    // Over the cap we keep the PREFIX rather than discarding the response: everything we
    // want is in `<head>`, so a truncated giant page still extracts correctly.
    const body = bytes.byteLength > MAX_PAGE_BYTES ? bytes.subarray(0, MAX_PAGE_BYTES) : bytes;
    if (body.byteLength === 0) return { kind: 'status', status: 204 };

    return { kind: 'html', bytes: body, contentType, finalUrl };
  } catch {
    // Transport: offline, DNS, TLS, or our own abort. Indistinguishable per-link, which
    // is exactly why the batch — not this function — decides what it meant.
    return { kind: 'unreached', insecure: false };
  } finally {
    clearTimeout(timer);
  }
}

type ImageOutcome =
  // A temp file holding the (already resized) preview. The caller stores it and deletes it.
  | { kind: 'file'; file: File }
  // Nothing to fetch, or nothing usable came back — settle `done`, title-only.
  | { kind: 'none' }
  // Retryable image failure — leave the facet for a retry. `unreached`: no response at
  // all, as opposed to a 429/5xx.
  | { kind: 'transient'; unreached?: boolean };

// Fetch the selected preview image and prepare it for `files/`: bytes → temp file → probe
// dimensions → resize. All three primitives are image.ts's; the PROBE is required, not
// incidental — see its header for why a downloaded image can't skip it.
//
// A plain-HTTP image is tried over `https://` first, as the page is (fetchPage). One the
// device reached over neither settles the link title-only (`none`) rather than
// `transient`: on a release build the plain-HTTP attempt never leaves the device, so a
// retry would fail the same way, daily, for good — while the title had already landed.
async function loadImage(imageUrl: string | undefined): Promise<ImageOutcome> {
  if (!imageUrl) return { kind: 'none' };
  if (!isPlainHttp(imageUrl)) return loadImageAt(imageUrl);
  const upgraded = httpsUpgradeOf(imageUrl);
  if (upgraded) {
    const secure = await loadImageAt(upgraded);
    if (secure.kind === 'file') return secure;
  }
  const plain = await loadImageAt(imageUrl);
  return plain.kind === 'transient' && plain.unreached ? { kind: 'none' } : plain;
}

async function loadImageAt(imageUrl: string): Promise<ImageOutcome> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(imageUrl, {
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal,
    });
    if (!res.ok) {
      // Same split as the web worker's proxy errors: a throttle/5xx is worth retrying,
      // a plain 4xx means this image is simply not available to us.
      return res.status === 429 || res.status >= 500 ? { kind: 'transient' } : { kind: 'none' };
    }

    const file = await previewFileFromBytes(new Uint8Array(await res.arrayBuffer()));
    return file ? { kind: 'file', file } : { kind: 'none' };
  } catch {
    // Transport error on the image alone — the title already landed, so this is worth one
    // more try later rather than settling the link without a preview.
    return { kind: 'transient', unreached: true };
  } finally {
    clearTimeout(timer);
  }
}

// Fetched bytes → a capped preview FILE the caller stores and then deletes, or undefined
// when they are not a preview image. The one pipeline every preview this device stores
// goes through, whoever fetched the bytes: the native fetch above, or the capture
// screen's WebView, which fetches the image inside the page (with the site's session)
// and posts the bytes across — untrusted, so they get exactly this treatment.
//
// The sniff is the real content check: an og:image pointing at an HTML error page has to
// become nothing, not a file the UI can't render. It stays the RASTER sniff even though
// the icon path's is now wider — a stored preview is measured, capped and re-encoded on
// its way in (probeImageSize → resizeImage, both raster-only), so an SVG accepted here
// would skip the cap and land whole in the user's quota.
//
// Sized from its HEADER before any decoder opens it (`imageHeaderSize`): a byte ceiling
// doesn't bound a decode — a small PNG can claim 20000 × 20000 — and on Android
// `probeImageSize` is itself a full decode, so an image past IMAGE_MAX_DECODE_PIXELS is
// refused here rather than discovered there (@stxapps/shared image/header-size.ts).
export async function previewFileFromBytes(bytes: Uint8Array): Promise<File | undefined> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) return undefined;
  if (sniffImageMime(bytes) === undefined) return undefined;
  if (!isImageDecodable(imageHeaderSize(bytes))) return undefined;

  let temp: File | undefined = newTempFile();
  try {
    temp.writeSync(bytes);
    const size = await probeImageSize(temp.uri);
    if (!size) return undefined; // decoder refused it — not an image we can show.

    const capped = await resizeImage({ uri: temp.uri, width: size.width, height: size.height });
    if (capped.uri === temp.uri) {
      const file = temp;
      temp = undefined; // handed to the caller; don't delete it here
      return file;
    }
    return new File(capped.uri);
  } finally {
    if (temp) deleteQuietly(temp);
  }
}

// The native fetch of one preview image, as a capped file or undefined — for a caller
// outside the drain (the capture screen's _Update preview_, when the page could not
// fetch the image itself). The caller stores the file and deletes it.
export async function fetchPreviewImageFile(imageUrl: string): Promise<File | undefined> {
  const outcome = await loadImage(imageUrl);
  return outcome.kind === 'file' ? outcome.file : undefined;
}

// The page's declared `<link rel="icon">`, cached for the host — the accuracy upgrade over
// favicon-provider's `/favicon.ico` guess, allowed here because this device just fetched
// the page (docs/link-extraction-favicons.md, the expo carve-out). Never records
// `none` on failure: "this page's declared icon didn't load" is not "this host has no
// icon", and writing `none` would poison the guess path that might still succeed.
//
// Keyed by the FINAL (post-redirect) host, which is the host that actually declared the
// icon. A cross-host redirect (`t.co/x` → `example.com`) therefore fills `example.com`'s
// row while the UI, keyed on the SAVED url's host, still asks for `t.co` — a miss, not a
// wrong answer, and the guess path fetches `t.co/favicon.ico`, which is the correct icon
// for a row labelled `t.co`. Re-keying this to the saved host would paint the first
// destination's icon on every other link saved through the same shortener.
async function captureDeclaredFavicon(
  username: string,
  collected: ReturnType<typeof parseHtmlHead>,
  finalUrl: URL,
  { optedIn }: DevicePreviewOptions,
): Promise<void> {
  try {
    const iconUrl = selectFaviconUrl(collected, finalUrl);
    if (!iconUrl) return;

    const host = hostFromUrl(finalUrl);
    if (host === '') return;
    // Un-gestured opt-in off ⇒ we're here on a save gesture, which pays for this page's own
    // host and nothing else. See DevicePreviewOptions.
    if (!optedIn && hostFromUrl(new URL(iconUrl)) !== host) return;
    // Only when the host has no bytes yet. NOT `isFaviconStale`: a fresh `none` row is not
    // stale, and deferring to it would let the guess path's miss block the more accurate
    // source for FAVICON_RETRY_MS — the exact inversion the two-filler rule (favicon-store's
    // `putFaviconNone` header) exists to prevent. `readFavicon` folds the file check, so an
    // `ok` here means real bytes on disk, which is the one thing worth skipping for.
    if ((await readFavicon(host))?.status === 'ok') return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
    try {
      const res = await fetch(iconUrl, {
        headers: { 'User-Agent': USER_AGENT },
        signal: controller.signal,
      });
      if (!res.ok) return;
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!isRenderableIconBytes(bytes)) return;
      await putFavicon(username, host, bytes);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Decoration on top of decoration: a failure here can never affect the link's verdict.
  }
}

// --- outcome classification --------------------------------------------------

// The status → `failed`/`permanent` rules are `@stxapps/shared`'s `verdictForStatus`
// (extract/retry.ts), NOT expo's own: the verdict SYNCS (a `permanent` facet stops every
// device retrying), so the server tier — which reaches the same rules through
// `verdictForExtractError` once bracemark-extractor relays the upstream code — and this one
// must classify a 404 identically, or a link's fate would depend on which device saw it
// first. Our synthetic statuses (`0`/`415`/`204` from fetchPage) are part of that shared
// vocabulary. All that's left here is reading the attempt count the 403 ladder asks for.

// How many times this link's `titleImage` has already failed. Passed as a THUNK so it's
// read only for the `403` ladder and the common paths stay decode-free. Group members share
// a URL but not a facet, so the MAX is the honest count for the decision.
async function priorAttempts(targets: LinkItem[]): Promise<number> {
  let attempts = 0;
  for (const link of targets) {
    const extraction = await readExtraction(idFromPath(link.path, LINKS_PREFIX));
    attempts = Math.max(attempts, extraction?.facets.titleImage?.attempts ?? 0);
  }
  return attempts;
}

// --- writes + small helpers --------------------------------------------------

// Apply one extraction patch to every link in a group (links sharing a URL). Identity comes
// from the PATH — the one authority a round-tripped blob can't drift from — same as the
// pending query, not from any `id` copy inside the blob.
function writeAll(username: string, links: LinkItem[], patch: ExtractionPatch): Promise<unknown> {
  return Promise.all(
    links.map((link) => writeExtraction(username, idFromPath(link.path, LINKS_PREFIX), patch)),
  );
}

// Record a terminal outcome with no fields — the "we never got a usable page" write.
// `reason` rides on the facet as a passthrough field (INSECURE_HTTP_REASON).
function settle(
  username: string,
  links: LinkItem[],
  tier: DevicePreviewTier,
  status: ExtractVerdict,
  reason?: string,
): Promise<unknown> {
  return writeAll(username, links, {
    facet: 'titleImage',
    state: newTitleImageFacet(status, tier, reason),
  });
}

// A scratch location for one in-transit image. Under the cache dir on purpose (transient by
// definition — an OS purge costs nothing) and uniquely named so pooled links never collide;
// the caller deletes it when the write settles. In cache-files.ts's scratch directory rather
// than loose in the cache dir, because this is PLAINTEXT — a saved link's preview — and a
// process killed mid-extraction leaves it behind: there, the sign-out sweep finds it.
function newTempFile(): File {
  return newScratchFile(`extract-${newId()}`);
}

function deleteQuietly(file: File): void {
  try {
    if (file.exists) file.delete();
  } catch {
    // A leftover is the sign-out sweep's (cache-files.ts), not a reason to fail an extraction.
  }
}

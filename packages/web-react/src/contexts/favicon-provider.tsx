'use client';

// On-demand favicons for the UI — the FaviconProvider is to `db.favicons` what
// FileContentProvider is to `files/` blobs: the seam that lets a rendered row pull
// bytes it can't fetch itself. It exposes one call:
//
//   requestFavicon(host) — "a mounted row is showing this host and has no icon".
//
// Fire-and-forget: the fetch writes the bytes into `db.favicons`, and the
// requesting row's liveQuery repaints when they land (useFaviconUrl does both
// halves). Mounting is the display signal, same as the preview images.
//
// KEYED BY HOST, WHICH IS THE WHOLE POINT. A page of 200 Hacker News links asks 200
// times and buys exactly ONE fetch; the second link on a known host buys none, ever
// again on this device. That's what makes an icon-per-site affordable when an
// icon-per-link would not be — see FaviconRecord in db.ts.
//
// WHY THE PROXY. The web app can't read cross-origin image bytes (CORS / tainted
// canvas), and pointing an <img> straight at `https://host/favicon.ico` is the
// per-paint third-party leak the design forbids — the same reason the og:image goes
// through POST /v1/fetch-image (extract/endpoints.ts). So a favicon rides that existing
// proxy verbatim: no new endpoint, and POST /v1/extract is untouched, so the
// metadata path does no extra work.
//
// WHAT THE PROXY DOESN'T DECIDE: whether the bytes are an ICON. Its `image/*`
// allowlist is a passthrough of the UPSTREAM's declared content-type (an HTML 404
// served as `image/x-icon` sails through it), and its `MAX_IMAGE_BYTES` ceiling is
// 10 MB — the og:image abuse floor it shares with the preview path, sized for a
// hero image and no statement about icons. Both would land here as an `ok` row
// that NEVER expires (favicon-store.ts), charged to the origin's storage quota.
// So the verdict is applied on THIS side, to bytes in hand, by the same
// `isRenderableIconBytes` expo's fillers use (@stxapps/shared extract/favicon.ts)
// — one definition of "is this an icon" across both platforms. The proxy ceiling
// stays the outer bound; we just don't mistake it for the inner one.
//
// We guess `/favicon.ico` rather than reading `<link rel="icon">` from the page,
// which resolves on most sites and costs no contract change. Hosts that declare an
// icon elsewhere record `none` and show the monogram; teaching the extractor's
// HTMLRewriter to return a `faviconUrl` (it already scans `link[rel~="image_src"]`)
// is the accuracy upgrade, and this store is where it would land.
//
// GATED ON THE serverExtraction OPT-IN, unlike FileContentProvider: that provider
// fetches the user's own encrypted bytes from our own R2, whereas this is a
// third-party origin fetch through the extractor — the same trust decision as the
// og:image, so it rides the same switch. With the opt-in off (or no extractor
// configured) this is inert and every row shows its monogram.

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
} from 'react';

import { useExtractClient } from '@stxapps/react';
import { ApiError, isRenderableIconBytes, retryAfterMsOf } from '@stxapps/shared';

import { isFaviconStale, putFavicon, putFaviconNone, readFavicon } from '../data/favicon-store';
import { useSettings } from '../hooks/use-settings';
import { useAuth } from './auth-provider';

// Favicons have no batch endpoint (one POST /v1/fetch-image each), so unlike
// FileContentProvider there's nothing to micro-batch — the queue exists only to
// BOUND FAN-OUT. Scrolling into a run of all-distinct hosts would otherwise fire a
// request per row at once. ⚠ The cap bounds CONCURRENCY, not RATE: a host that
// fails fast (no such site) frees its slot in milliseconds, so a scroll through
// new hosts runs at the stagger's pace and still outruns the extractor's `image`
// tier. What keeps that from costing icons is the 429 handling in the pump.
const MAX_IN_FLIGHT = 4;

// A favicon is decoration: it must never compete with the link's own preview image
// (or a sync round trip) for the connection pool. Small enough not to be noticed.
const STAGGER_MS = 60;

// How long the drain waits after a 429 that carried no Retry-After. The extractor
// always sends one (the `image` tier's window, 10 s); this is only the fallback.
const RATE_LIMITED_PAUSE_MS = 10_000;

interface FaviconContextValue {
  // Ask for `host`'s favicon to be fetched and cached. Fire-and-forget: observe the
  // bytes reactively (useFaviconUrl). Duplicate, in-flight, and already-resolved
  // hosts are no-ops.
  requestFavicon: (host: string) => void;
}

const FaviconContext = createContext<FaviconContextValue | null>(null);

export function FaviconProvider({ children }: { children: ReactNode }) {
  const { username } = useAuth();
  const extractClient = useExtractClient();
  const { serverExtraction } = useSettings();

  // No URL leaves the browser until the opt-in is on and an extractor is
  // configured — mirrors LinkPreviewsProvider's `enabled` gate.
  const enabled = Boolean(username) && serverExtraction && extractClient !== null;

  // Latest identities for the async drain, so a fetch started before a render never
  // uses a stale client or runs after the opt-in was switched off.
  const clientRef = useRef(extractClient);
  clientRef.current = extractClient;
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  // Each entry carries the account signed in when its host was ADMITTED, which
  // is the only account it may be fetched or written for (the pump below). That
  // is this provider's account as of its latest render — not the account whose
  // link the asking row is showing.
  const queueRef = useRef<{ host: string; owner: string }[]>([]);
  // Queued or in flight — the single-flight guard. A host stays here after it
  // resolves: the Dexie row (`ok` or `none`) is the durable answer, so re-asking is
  // pointless, and the hook won't anyway once its liveQuery sees the row.
  const handledRef = useRef(new Set<string>());
  const inFlightRef = useRef(0);
  // Until when the extractor has refused this device (a 429), in epoch ms; 0 when
  // it hasn't. Session memory like the two above, and not account-bound: the
  // limit is keyed on the network, so a new account on this device shares it.
  const pausedUntilRef = useRef(0);

  // The account the session memory above belongs to; the reset below COMPARES it
  // rather than trusting `[username]` alone. Web's file-content-provider carries the
  // reasoning: a bare dependency also fires on mount, and a parent's effect runs after
  // its children's, so the wipe would take anything asked inside this provider's own
  // first commit — and a first-run flag doesn't survive StrictMode's double mount.
  const memoryUsernameRef = useRef(username);

  // A different account's hosts mean nothing here — drop the session memory. (The
  // ROWS are dropped separately, by clearData on sign-out.)
  useEffect(() => {
    if (memoryUsernameRef.current === username) return;
    memoryUsernameRef.current = username;
    queueRef.current = [];
    handledRef.current.clear();
  }, [username]);

  // The account signed in as of the latest render: stamped onto a host as it is
  // admitted, and compared with that stamp as its entry reaches the front (the
  // pump below is identity-stable, so it can't close over a render's value).
  const usernameRef = useRef(username);
  usernameRef.current = username;

  // THE DRAIN ENDS WITH THE PROVIDER. Nothing above stops it: the queue is a ref
  // and each fetch re-arms the next from its own `finally`, and the provider sits
  // under the auth gate, so a sign-out is an UNMOUNT — no render ever hands it a
  // null username or a closed opt-in to notice. A browser tab never showed this,
  // because sign-out navigates off the origin and the document goes with the
  // queue. The installed app stays, and there the loop ran on by itself: one
  // request per queued host through the extractor for the signed-out account's
  // saved sites, each answer then written into the table clearData had just
  // emptied. So unmounting empties the queue and marks the drain dead; a fetch
  // already out finishes and then finds the mark (or, in the commit between the
  // wipe and this cleanup, the store's own fence — data/favicon-store.ts).
  //
  // A flag that only ever goes one way — never "alive", set by the mount effect: a
  // row's effect runs BEFORE this provider's (children first), so a request made
  // in the provider's own first commit would find it not yet alive and be dropped.
  const stoppedRef = useRef(false);
  const mountedRef = useRef(false);
  useEffect(() => {
    // The Set is never replaced, only cleared, so this is the one the cleanup wants.
    const handled = handledRef.current;
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Decided a microtask later, not here. StrictMode's mount → cleanup → mount
      // runs this cleanup and re-mounts in the same synchronous commit; taken at
      // face value that reads as the provider going away, and it would drop every
      // host the rows asked for in that first commit — for good, since they stay
      // marked handled. A real unmount is still unmounted by then.
      queueMicrotask(() => {
        if (mountedRef.current) return;
        stoppedRef.current = true;
        queueRef.current = [];
        handled.clear();
      });
    };
  }, []);

  const pump = useCallback(() => {
    // Refused by the extractor's rate limit: nothing goes out until its window
    // has passed. The fetch that was refused re-arms the pump for that moment.
    if (Date.now() < pausedUntilRef.current) return;
    while (inFlightRef.current < MAX_IN_FLIGHT && queueRef.current.length > 0) {
      const entry = queueRef.current.shift();
      if (entry === undefined) return;
      // The account that ADMITTED this host — not whoever is signed in as it
      // reaches the front, and not whoever is signed in when the answer lands.
      // The account can change under the queue without an unmount: another tab
      // signs in as someone else and this one adopts the session in place. The
      // reset above is an EFFECT, so it runs after the render that already
      // moved `usernameRef`, and a timer can pump in between: this drain's own
      // stagger, or a row's settle (use-favicon-url.ts). An owner read HERE
      // would be the new account's, whose ownership row the store's fence accepts
      // (data/favicon-store.ts): the previous account's host, fetched and then
      // written into the next account's cache.
      const { host, owner } = entry;
      inFlightRef.current += 1;
      void (async () => {
        try {
          if (usernameRef.current !== owner) {
            // Left over from the previous account (above). Dropped at once,
            // ahead of the cache read, so it holds its slot no longer than this
            // call: with slots free, a request the new account makes before the
            // reset runs is pumped now, where it would otherwise wait behind a
            // full burst of these and be swept by the reset. (With every slot
            // held by requests still out, it is swept all the same.) Forgotten,
            // so that account can ask for the host itself.
            handledRef.current.delete(host);
            return;
          }
          const client = clientRef.current;
          if (!enabledRef.current || !client) {
            // Switched off mid-queue: forget the host so turning the opt-in back
            // on can re-ask, and write no row (a `none` here would be a lie about
            // the SITE rather than about our permission to look).
            handledRef.current.delete(host);
            return;
          }
          if (stoppedRef.current) return;
          // Re-check under the single-flight guard: another tab or an earlier
          // request may have resolved this host since it was queued.
          const existing = await readFavicon(host);
          if (stoppedRef.current || usernameRef.current !== owner) return;
          // And again after the read: the opt-in may have been switched off, or the
          // extractor changed, while it was out — checked above only before it.
          if (!enabledRef.current || clientRef.current !== client) {
            handledRef.current.delete(host);
            return;
          }
          if (!isFaviconStale(existing)) return;

          let icon: Uint8Array | undefined;
          try {
            const bytes = await client.fetchImage(`https://${host}/favicon.ico`);
            // The proxy got us bytes; whether they're an ICON is our call — see the
            // header. Anything else records `none`, so the row doesn't cache an
            // unrenderable (or oversized) blob under an `ok` that never expires.
            icon = isRenderableIconBytes(bytes) ? bytes : undefined;
          } catch (error) {
            // ⚠ A 429 is OUR extractor refusing this device, not the site answering,
            // so it is the one failure that records nothing. Recorded as `none`, it
            // stood for FAVICON_RETRY_MS — a week — and a first scroll through a big
            // library sends far more than the `image` tier allows (about 65 hosts in
            // the render leg's first window against 30 per 10 s), so a third of the
            // sites a new user saw kept a monogram for a week (docs/e2e.md,
            // _many hosts_, 2026-12-10). So the host goes back to the FRONT of the
            // queue, still handled (a row re-asking would only queue it twice), and
            // the whole drain waits out the server's Retry-After: every request in
            // that window would be refused too.
            if (error instanceof ApiError && error.status === 429) {
              queueRef.current.unshift(entry);
              pausedUntilRef.current = Math.max(
                pausedUntilRef.current,
                Date.now() + (retryAfterMsOf(error) ?? RATE_LIMITED_PAUSE_MS),
              );
              return;
            }
            // Every other failure records `none` — 404 (no such icon),
            // unsupported_type (an HTML error page), blocked, a 502 for a site that
            // would not answer, or a transport error: the icon is decoration, so
            // there's no case where retrying it on the next render is worth a
            // request, and the row ages out via FAVICON_RETRY_MS.
            icon = undefined;
          }
          // Unmounted while the request was out: the answer belongs to nobody.
          if (stoppedRef.current) return;
          if (icon === undefined) await putFaviconNone(owner, host);
          else await putFavicon(owner, host, icon);
        } catch {
          // The write itself failed (quota, private mode), or the store fenced it
          // (the account signed out under the fetch). Nothing to do — the row stays
          // absent, the icon stays a monogram, and a later mount re-asks.
        } finally {
          inFlightRef.current -= 1;
          if (!stoppedRef.current && queueRef.current.length > 0) {
            setTimeout(pump, Math.max(STAGGER_MS, pausedUntilRef.current - Date.now()));
          }
        }
      })();
    }
  }, []);

  // `enabled` is a dep (not just read off the ref) so flipping the opt-in changes
  // this callback's IDENTITY, which re-runs the mounted rows' request effects and
  // fills their icons in place. Without it, turning server extraction on would only
  // take effect for rows mounted afterwards — which navigation happens to cause
  // today, but only by accident of /settings being its own route.
  const requestFavicon = useCallback(
    (host: string) => {
      if (!enabled || host === '') return;
      const owner = usernameRef.current;
      if (!owner) return;
      if (handledRef.current.has(host)) return;
      handledRef.current.add(host);
      queueRef.current.push({ host, owner });
      pump();
    },
    [enabled, pump],
  );

  const value = useMemo<FaviconContextValue>(() => ({ requestFavicon }), [requestFavicon]);

  return <FaviconContext.Provider value={value}>{children}</FaviconContext.Provider>;
}

export function useFavicon(): FaviconContextValue {
  const ctx = useContext(FaviconContext);
  if (!ctx) throw new Error('useFavicon must be used within <FaviconProvider>');
  return ctx;
}

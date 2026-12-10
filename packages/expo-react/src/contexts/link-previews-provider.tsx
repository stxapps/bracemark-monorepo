// The on-device extraction LOOP DRIVER — the expo port of web-react's
// contexts/link-previews-provider (that header is canonical: the trigger is OBSERVING
// pending state rather than hooking the save path, which is what makes it cover
// cross-device saves and imports for free; the three cost layers; the single-flight
// drain with a queued rerun; the backed-off self-resume). What follows is only what
// DIFFERS on this platform, and why.
//
//  - THE GATE IS `deviceExtractionMode`, not `serverExtraction`, and there is no extractor
//    client to check (docs/link-extraction.md — _expo drains in the foreground_). Expo
//    never calls `bracemark-extractor`: native HTTP has no CORS, so the server buys back
//    nothing and would only downgrade the tier, cost a paid request, and disclose the URL.
//    It's a LADDER, not a boolean (entities.ts DEVICE_EXTRACTION_MODES), and the two ends
//    land in different places here: `all` is what arms the drain below (`enabled`), while
//    `off` is checked inside `fetchPreviewsNow` — the only gate that can stop a gestured save.
//
//  - `fetchPreviewsNow` IS NEW — the gestured path (see below). Web has no equivalent because
//    on web every extraction goes through a server and is therefore gated regardless.
//
//  - THE COST LAYERS SURVIVE, BOUNDING SOMETHING ELSE. On web they bound a BILL (every
//    pending link is a paid request). Here every fetch is free, so the same three layers
//    exist for battery, cellular data, politeness to the hosts being fetched, and not
//    doing invisible work for an app the user backgrounded. Two calibration consequences:
//    "Generate all" needs no cost confirmation, and AUTO_BUDGET can sit looser than web's
//    (overshooting spends the user's battery, not the project's money).
//
//  - APPSTATE REPLACES `visibilitychange`, with a caveat worth stating plainly: web's
//    layer-3 promise that "generate-all keeps running while hidden" is NOT literally
//    available on iOS — a backgrounded app is SUSPENDED, so JS stops whether we want it
//    to or not. We therefore do not CANCEL an generate-all on background (a quick app
//    switch resumes seamlessly from the in-memory cursor, which is the honest thing we
//    can offer), but we cannot promise progress the way a hidden browser tab can. That's
//    a platform divergence, not a bug; the real background sweep is the deferred
//    `expo:bg` task (BGAppRefreshTask / WorkManager).
//
//  - THE WAKE SIGNAL IS `useLiveRead` over ['items', 'item_facet_statuses'] instead of
//    liveQuery. Same reactive contract; naming both tables (and only those) keeps a sync
//    drain's `pending_ops` churn from re-firing the read on every queued op.
//
//  - THE STEP IS A SMALL LINK POOL, not `MAX_EXTRACT_URLS`. There's no batch endpoint to
//    fill: a step is STEP links fetched at CONCURRENCY (device-link-previews.ts), so the
//    number is about the radio and the target hosts, not a server's fan-out.
//
//  - TWO PATHS REACH THE SAME WORKER, so they share an in-flight set (`inFlightPathsRef`).
//    Web has one path and needs none of this; here `fetchPreviewsNow` runs OUTSIDE the drain by
//    design, and at mode `all` both can pick the same link. See the ref's comment.

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AppState, type AppStateStatus } from 'react-native';

import {
  coerceDeviceExtractionMode,
  hostFromText,
  isRetryableTransportError,
  jitteredDelayMs,
  retryAfterMsOf,
} from '@stxapps/shared';

import {
  type LinkItem,
  type LinkScanCursor,
  readLinksPendingTitleImageForLinkPaths,
  readLinksPendingTitleImagePage,
  readRawPendingTitleImageCount,
  readSettingsGeneral,
} from '../data/queries';
import { unreadablePathSet } from '../data/sync-store';
import { useLiveRead } from '../hooks/use-live-read';
import { useSettings } from '../hooks/use-settings';
import { runDeviceTitleImageBatch } from '../lib/device-link-previews';
import { useAuth } from './auth-provider';
import { useFavicon } from './favicon-provider';
import { useSync } from './sync-provider';

// The tables whose changes wake the drain: a link arriving (`items`) or an outcome being
// recorded (`item_facet_statuses`). Deliberately NOT `pending_ops` — a sync drain writes
// one row per queued op, and re-running a read for each would be pure churn.
const WAKE_TABLES = ['items', 'item_facet_statuses'];

// How many links one drain step processes before pushing and re-scanning. A step is STEP
// page fetches pooled at device-link-previews's CONCURRENCY — small on purpose, so the list
// visibly fills in a few links at a time and a background/pause is never more than a
// couple of seconds of over-commit (a step doesn't check mid-batch).
const STEP = 8;

// The backstop ceiling for the AUTOMATIC (displayed-scoped) drain, per session. Web sizes
// this to bound a bill; here it bounds battery and data, so it can be looser — the
// displayed scope already tracks attention, and this only catches someone deep-scrolling
// a huge library in one sitting. Resets when the provider remounts (a fresh entry into the
// signed-in app), so a big library extracts a chunk per visit, or all at once when asked.
const AUTO_BUDGET = 40 * STEP;

// Backoff for auto-resuming after a RETRYABLE failure. On this platform that means one
// thing — the device was offline for the whole step (device-link-previews's header: nothing
// answered, so nothing was recorded and no backoff was burned) — so the retry ladder is
// what gets the drain moving again when the radio comes back, before any wake fires.
// `retryAfterMsOf` is still consulted for completeness, but there's no server of ours to
// send one; only an origin site could.
const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 60_000;

// How long the list must hold still before its viewable rows become the drain's page
// (`reportDisplayedLinkPaths`). Above a fling's frame-to-frame gap and below the
// notice of a reader who stopped on a row whose preview is missing.
const DISPLAYED_SETTLE_MS = 250;

interface LinkPreviewsContextValue {
  // Is un-gestured on-device extraction live at all (mode `all`, store ready)? When false,
  // the automatic drain and `generateAll` are no-ops — but `fetchPreviewsNow` still works, unless
  // the mode is `off`, which stops that too.
  enabled: boolean;
  // NO progress counts here — the exact numbers carry a trash-correction join, so they
  // live in the on-demand useLinkPreviewCounts hook (web's split, verbatim).
  isRunning: boolean;
  isGeneratingAll: boolean;
  autoLimitReached: boolean;
  // Start the explicit full-library drain: lifts the auto cap and walks the library
  // newest-first until it's drained, then ends the job. No cost confirmation needed
  // (nothing is billed) — but it uses the connection, so the button should say so.
  generateAll: () => void;
  pause: () => void;
  // Report the link paths currently DISPLAYED (FlashList's viewable rows). The automatic
  // drain extracts the pending subset of these and only these.
  reportDisplayedLinkPaths: (linkPaths: string[]) => void;
  // THE GESTURED PATH — extract these links ONCE, right now, outside the queue and the
  // budget, and above the `saves`/`all` line (it still needs a signed-in, ready store,
  // and it still honors `off`).
  //
  // This is the save the user just made ON THIS DEVICE: the app fetches a page the user
  // literally just handed it, so the save IS the consent — the same reason the browser
  // extension's active-tab capture has never carried a toggle (docs/link-extraction.md —
  // _the stance_: the axis is gestured vs. un-gestured, not client vs. server). Call it
  // from the add panel after a successful create, and from ShareBridge for what the
  // share sheet saved (the iOS outbox drain's links and the Android share activity's
  // handoff — a share-sheet save reaches the app only there).
  //
  // The rule that keeps this honest: ONE save is automatic, N-at-once is a prompt. An
  // import is a gesture too, but it's a thousand hosts — so it gets the explicit
  // "Generate previews for N links?" moment (i.e. `generateAll`) instead of auto-draining.
  //
  // It also fires the FAVICON guess for these links' hosts (favicon-provider's
  // `requestFaviconNow`), on the same licence: without it, a link saved here with the
  // opt-in off would get its title and preview image but a monogram where its icon goes,
  // which is not what the settings section and the previews prompt tell the user.
  fetchPreviewsNow: (linkPaths: string[]) => void;
  // How many links the GESTURED path is fetching RIGHT NOW — `fetchPreviewsNow`'s runs only,
  // never the drain's. It exists for the previews prompt, and the asymmetry it repairs is
  // this platform's alone: on web nothing extracts until the opt-in flips, so a raw-pending
  // link stays pending, while here a link saved on this device is fetched at `saves` by
  // `fetchPreviewsNow` and is therefore raw-pending for the length of its own fetch (up to 15s
  // page + 20s image, device-link-previews.ts). Counting that link as "waiting for a preview"
  // made the banner flash on every save of a single-device account and then retire itself —
  // an offer to cover links this device will NEVER pick up, quoting one it was already
  // picking up.
  //
  // Counted from the paths HANDED IN and incremented SYNCHRONOUSLY, before the async claim,
  // so the gap between the link's row landing (which wakes the banner's read) and
  // `fetchPreviewsNow` claiming it is covered too. The cost of counting paths rather than claims
  // is that an already-settled path (a re-save) is counted for the length of one no-op run;
  // that errs toward hiding a passive offer for a few seconds, which is the safe side.
  gesturedInFlightCount: number;
}

const LinkPreviewsContext = createContext<LinkPreviewsContextValue | null>(null);

export function LinkPreviewsProvider({ children }: { children: ReactNode }) {
  const { username } = useAuth();
  const { storeStatus, requestSync } = useSync();
  const { deviceExtractionMode } = useSettings();
  // The gestured favicon entry point, for `fetchPreviewsNow` — see its comment. Requires
  // <FaviconProvider> ABOVE this provider, which the (app) layout does.
  const { requestFaviconNow } = useFavicon();

  // Every condition the un-gestured loop needs, in one gate. The mode is the
  // privacy-load-bearing one: no un-gestured request leaves the device below `all`.
  const enabled = Boolean(username) && storeStatus === 'ready' && deviceExtractionMode === 'all';

  // Foreground state, AppState's answer to `visibilitychange`. `active` (state) re-runs the
  // effect to resume; `activeRef` lets a running loop notice mid-drain and stop at the next
  // iteration — the same pair web uses, and the reason a suspended-then-resumed app picks
  // up where it stopped rather than restarting the scan.
  const [active, setActive] = useState(() => AppState.currentState === 'active');
  const activeRef = useRef(active);
  activeRef.current = active;
  useEffect(() => {
    const onChange = (next: AppStateStatus) => setActive(next === 'active');
    const subscription = AppState.addEventListener('change', onChange);
    return () => subscription.remove();
  }, []);

  const budgetRef = useRef(AUTO_BUDGET);
  const [autoLimitReached, setAutoLimitReached] = useState(false);

  const [displayedLinkPaths, setDisplayedLinkPaths] = useState<string[]>([]);
  const displayedLinkPathsRef = useRef(displayedLinkPaths);
  displayedLinkPathsRef.current = displayedLinkPaths;
  // ⚠ A report is COMMITTED only once the list has held still for DISPLAYED_SETTLE_MS.
  // FlashList fires onViewableItemsChanged on nearly every frame of a fling, and each
  // committed report re-renders this provider — some 180 fibers deep, under the router's
  // three navigators — changes the wake read's deps, runs that read on the JS thread, and
  // commits again with its answer. Committed per report, it was 278 of the 694 commits
  // eight swipes down Show All made on the iPhone simulator (2026-12-10, a commit hook
  // over the dev build), each paying React's per-bailout walk to the root
  // (`propagateParentContextChanges`, ~1 s of a 12 s first-session window). The drain
  // works the rows the user STOPPED on, so nothing it does needs the frames in between.
  // An empty report — the pane unmounting — commits at once: the drain must stop working
  // a page nobody is looking at, not a beat later. Deduped either way, so an unchanged
  // page keeps a stable reference (this array is a read dep).
  const displayedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reportDisplayedLinkPaths = useCallback((linkPaths: string[]) => {
    if (displayedTimerRef.current !== null) clearTimeout(displayedTimerRef.current);
    displayedTimerRef.current = null;
    const commit = () =>
      setDisplayedLinkPaths((prev) =>
        prev.length === linkPaths.length && prev.every((path, i) => path === linkPaths[i])
          ? prev
          : linkPaths,
      );
    if (linkPaths.length === 0) commit();
    else
      displayedTimerRef.current = setTimeout(() => {
        displayedTimerRef.current = null;
        commit();
      }, DISPLAYED_SETTLE_MS);
  }, []);
  useEffect(
    () => () => {
      if (displayedTimerRef.current !== null) clearTimeout(displayedTimerRef.current);
    },
    [],
  );

  // Resume point for the whole-library walk — a ref, so the drain advances it across steps
  // without re-scanning from the top (what keeps generate-all O(library), not O(library²)).
  const generateAllCursorRef = useRef<LinkScanCursor | undefined>(undefined);

  const generatingAllRef = useRef(false);
  const [isGeneratingAll, setIsGeneratingAll] = useState(false);

  // A rerun goes to `drainRef` — the CURRENT effect run's drain — never to the finishing
  // run's own closure: a dep change mid-drain cancels that closure while it still holds
  // `runningRef`, so it would drop the rerun its successor queued (web's provider has the
  // full case).
  const runningRef = useRef(false);
  const rerunRef = useRef(false);
  const drainRef = useRef<(() => Promise<void>) | null>(null);
  const [isRunning, setIsRunning] = useState(false);

  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const retryDelayRef = useRef(RETRY_BASE_MS);

  // The links a fetch is running for RIGHT NOW, in EITHER path. `runningRef` single-flights
  // the drain against itself; this is what keeps the drain and `fetchPreviewsNow` off the same
  // link, which they otherwise reach together at mode `all`: the save wakes the drain (a new
  // `items` row, displayed and still pending) while `fetchPreviewsNow`'s page fetch — up to 15s —
  // is in flight, and a link stays pending until its TERMINAL facet write lands in pass 2.
  // What losing that race costs is more than a wasted fetch: both runs reach extractOne's
  // pass 2, each writes a `files/` image blob, the second `extractions/` write wins, and the
  // loser's blob ends up referenced by nothing — synced, charged against the byte quota, and
  // never reclaimed (the delete paths only ever reach REFERENCED blobs, and
  // sweepDanglingExtractions is about extractions without links, not files without
  // referrers).
  //
  // Deliberately in-memory and released in a `finally`, never a persisted mark: a mark that
  // outlived the fetch (an offline `fetchPreviewsNow`, a killed app) would strand the link where
  // no path looks at it again. And deliberately in-PROCESS only — cross-DEVICE duplication
  // stays unguarded on purpose (docs/link-extraction.md — _the extraction entity_,
  // cross-device dedup: self-healing, and a lease would cost a write-then-sync on the
  // critical path). The asymmetry is the price: there coordination costs a synced lease,
  // here it costs a Set.
  const inFlightPathsRef = useRef(new Set<string>());

  // The gestured in-flight tally the context exposes (see its entry on the type). STATE,
  // not a ref, because the previews prompt has to re-render when it changes — and kept to
  // the gestured path alone so the drain's per-step claims, which no consumer reads, don't
  // churn the context value through the links list.
  const [gesturedInFlightCount, setGesturedInFlightCount] = useState(0);

  // Take up to `limit` of these links that no other path is already fetching, marking them
  // in flight. The caller MUST hand the result to `releaseInFlight` in a `finally`.
  // Claiming (rather than filtering then slicing) is what keeps `limit` honest: a link
  // skipped here must not spend a slot the caller was going to pay for.
  const claimInFlight = useCallback((links: LinkItem[], limit = Infinity): LinkItem[] => {
    const claimed: LinkItem[] = [];
    for (const link of links) {
      if (claimed.length >= limit) break;
      if (inFlightPathsRef.current.has(link.path)) continue;
      inFlightPathsRef.current.add(link.path);
      claimed.push(link);
    }
    return claimed;
  }, []);

  const releaseInFlight = useCallback((links: LinkItem[]) => {
    for (const link of links) inFlightPathsRef.current.delete(link.path);
  }, []);

  // Cheap wake signal for the AUTO drain: is anything on the displayed page pending AND
  // eligible right now (backoff respected)? O(displayed), re-run on the two wake tables.
  // Inert in generate-all mode, where the raw count below is the signal instead.
  const probe = useLiveRead(
    () =>
      !enabled || isGeneratingAll || !username
        ? Promise.resolve([])
        : unreadablePathSet(username).then((skip) =>
            readLinksPendingTitleImageForLinkPaths(displayedLinkPaths, Date.now(), skip),
          ),
    [enabled, isGeneratingAll, displayedLinkPaths, username],
    WAKE_TABLES,
  );

  // Generate-all wakes off the RAW pending count (four index counts, no decode, no trash
  // join) — a strict over-count, so 0 always means "nothing to do" and a rare trashed-
  // pending false positive costs one library walk that finds nothing. Gated to generate-all
  // mode so no count query runs on writes in normal operation.
  const rawPending =
    useLiveRead(
      () => (enabled && isGeneratingAll ? readRawPendingTitleImageCount() : Promise.resolve(0)),
      [enabled, isGeneratingAll],
      WAKE_TABLES,
    ) ?? 0;

  const hasWork = isGeneratingAll ? rawPending > 0 : (probe?.length ?? 0) > 0;

  const generateAll = useCallback(() => {
    generatingAllRef.current = true;
    generateAllCursorRef.current = undefined; // walk the whole library from the newest link
    setAutoLimitReached(false);
    setIsGeneratingAll(true);
  }, []);

  const pause = useCallback(() => {
    generatingAllRef.current = false;
    // Spend the rest of the auto budget too, so Pause fully stops rather than letting the
    // incidental drain quietly carry on. A later generateAll() is the only resume.
    budgetRef.current = 0;
    if (retryTimerRef.current !== null) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setIsGeneratingAll(false);
  }, []);

  // The gestured path (see the context type). Deliberately NOT part of the drain: no
  // queue, no budget, no cursor, no opt-in — one pass over these links, fire and forget,
  // with the same per-link outcome recording as the drain so a failure backs off instead
  // of spinning. It runs at `expo:fg` like everything else here. The ONE thing it shares
  // with the drain is the in-flight set, which is not a gate on the gesture — it only
  // stops the two paths fetching the same link twice (see inFlightPathsRef).
  const fetchPreviewsNow = useCallback(
    (linkPaths: string[]) => {
      if (!username || storeStatus !== 'ready' || linkPaths.length === 0) return;
      // `off` is the one position that reaches in here: it means "this device never
      // contacts a site you save", and a save gesture is not an exception to it —
      // it's the exact thing being declined. `saves` and `all` both proceed.
      //
      // This test is the cheap exit, not the gate: it reads the mode this RENDER
      // holds, and the gate is the re-read below.
      if (deviceExtractionMode === 'off') return;
      // Before the first await, so nothing observes the save as un-owned (see the type).
      setGesturedInFlightCount((n) => n + linkPaths.length);
      void (async () => {
        let links: LinkItem[] = [];
        try {
          // THE MODE IS READ FROM THE STORE, at the moment of the gesture, before
          // anything leaves the device. `deviceExtractionMode` above is a render's
          // copy, and useSettings answers `saves` until its read of the settings
          // blob lands — so a caller holding an `fetchPreviewsNow` from a render that was
          // still on the default would fetch for an account set to `off`. One
          // caller can: ShareBridge hands over what waited out a first sync in the
          // very render the gate opens, and a bulk pull lets live reads re-run only
          // on a flush every two seconds (live-read-invalidation.ts), so that
          // render may not have seen the settings blob the pull just stored.
          // Nothing would show it: the fetch succeeds, and the link gets a preview
          // its owner asked never to have fetched. The store has no such lag — the
          // blob is a row by the time the pull that brought it has returned. A
          // read that fails lands in the catch below and fetches nothing.
          const mode = coerceDeviceExtractionMode(
            (await readSettingsGeneral())?.deviceExtractionMode,
          );
          if (mode === 'off') return;
          // Anything the drain already has in flight is dropped, not waited on — it's the
          // same fetch at the same tier, so the gesture is already being served (see
          // inFlightPathsRef). Only reachable at mode `all`; at `saves` the drain can't run,
          // so nothing is ever dropped here.
          links = claimInFlight(
            await readLinksPendingTitleImageForLinkPaths(
              linkPaths,
              Date.now(),
              await unreadablePathSet(username),
            ),
          );
          if (links.length === 0) return;
          // The icon rides the same gesture as the page (favicon-provider's two entry
          // points): fired FIRST so a ~1 KB `/favicon.ico` isn't queued behind a page
          // fetch that can take 15s. Both fillers may now race for these hosts — the
          // capture below and this guess — which is safe by favicon-store's rule that
          // `ok` never gets downgraded, and mostly moot since each re-checks the row.
          // Hosts come from the CLAIMED links, so a re-save of an already-extracted link
          // doesn't re-ask (its icon was captured when it was extracted), and a link the
          // drain is mid-fetch on gets its icon from that run's capture instead.
          requestFaviconNow([...new Set(links.map((link) => hostFromText(link.url)))]);
          await runDeviceTitleImageBatch(username, links, 'expo:fg', {
            optedIn: mode === 'all',
          });
          requestSync();
        } catch {
          // Offline, or a store hiccup: nothing was recorded (device-link-previews's header),
          // so the link stays pending and the normal drain picks it up on the next wake —
          // no reason to surface anything at the save site.
        } finally {
          releaseInFlight(links);
          setGesturedInFlightCount((n) => Math.max(0, n - linkPaths.length));
        }
      })();
    },
    [
      username,
      storeStatus,
      requestSync,
      requestFaviconNow,
      deviceExtractionMode,
      claimInFlight,
      releaseInFlight,
    ],
  );

  useEffect(() => {
    // Foreground gates the AUTO drain only (cost layer 1). Generate-all is exempt in the
    // same sense web means it — we don't stop it — though on iOS the OS suspends us
    // anyway; see the header's caveat.
    if (!enabled || !username || !hasWork || (!active && !isGeneratingAll)) return;

    let cancelled = false;

    const scheduleRetry = (err: unknown) => {
      if (retryTimerRef.current !== null) return;
      const hintMs = retryAfterMsOf(err);
      const baseMs = hintMs !== undefined ? Math.max(hintMs, RETRY_BASE_MS) : retryDelayRef.current;
      retryDelayRef.current = Math.min(retryDelayRef.current * 2, RETRY_MAX_MS);
      retryTimerRef.current = setTimeout(() => {
        retryTimerRef.current = null;
        if (!cancelled) void drain();
      }, jitteredDelayMs(baseMs));
    };

    const drain = async () => {
      if (runningRef.current) {
        rerunRef.current = true;
        return;
      }
      runningRef.current = true;
      setIsRunning(true);
      try {
        for (;;) {
          if (cancelled) return;

          if (generatingAllRef.current) {
            // Page the whole library newest-first via the forward cursor — each step
            // resumes where the last left off.
            const page = await readLinksPendingTitleImagePage(
              Date.now(),
              STEP,
              generateAllCursorRef.current,
              await unreadablePathSet(username),
            );
            // A link `fetchPreviewsNow` is mid-fetch on is skipped for this walk, not deferred:
            // the cursor moves past it either way, and its outcome is being written by the
            // run that holds it (see inFlightPathsRef).
            const claimed = claimInFlight(page.links);
            try {
              if (claimed.length > 0) {
                await runDeviceTitleImageBatch(username, claimed, 'expo:fg', { optedIn: true });
                retryDelayRef.current = RETRY_BASE_MS; // a clean step clears accrued backoff
                requestSync(); // push this step's `files/` + `extractions/` writes
              }
            } finally {
              releaseInFlight(claimed);
            }
            if (page.cursor === null) {
              // End of library: the job is FINITE, so end it rather than staying armed to
              // re-fire on every later synced/imported link. A fresh generateAll() re-arms.
              generatingAllRef.current = false;
              generateAllCursorRef.current = undefined;
              setIsGeneratingAll(false);
              break;
            }
            generateAllCursorRef.current = page.cursor;
            continue;
          }

          // Auto mode: the displayed page's pending subset, capped by the session budget.
          if (!activeRef.current) return;
          if (budgetRef.current <= 0) {
            setAutoLimitReached(true);
            break;
          }
          const take = Math.min(STEP, budgetRef.current);
          // The claim doubles as the step's slice — a link `fetchPreviewsNow` holds is skipped
          // without spending a slot of `take` (see claimInFlight). Breaking when the whole
          // displayed page is claimed is safe: the run holding it writes an outcome to
          // `item_facet_statuses`, which is a wake table, so the drain re-fires with the
          // real remainder rather than sitting on a lost wakeup.
          const links = claimInFlight(
            await readLinksPendingTitleImageForLinkPaths(
              displayedLinkPathsRef.current,
              Date.now(),
              await unreadablePathSet(username),
            ),
            take,
          );
          if (links.length === 0) break;

          try {
            // `optedIn: true` is not an assumption — `enabled` gates this whole effect on
            // mode `all`, so the drain cannot run at a lower position.
            const processed = await runDeviceTitleImageBatch(username, links, 'expo:fg', {
              optedIn: true,
            });
            retryDelayRef.current = RETRY_BASE_MS;
            budgetRef.current -= processed;
            requestSync();
          } finally {
            releaseInFlight(links);
          }
        }
      } catch (err) {
        // The only wholesale failure this platform has: the whole step failed at the
        // transport level, i.e. the device is offline (device-link-previews records nothing in
        // that case, so no backoff was burned and the cursor/budget are untouched). Clear a
        // queued rerun so a mid-drain trigger doesn't restart us straight back into it —
        // unless this run was cancelled, whose rerun belongs to its successor.
        if (!cancelled) rerunRef.current = false;
        if (
          !cancelled &&
          isRetryableTransportError(err) &&
          (activeRef.current || generatingAllRef.current)
        ) {
          scheduleRetry(err);
        }
      } finally {
        runningRef.current = false;
        setIsRunning(false);
        if (rerunRef.current && (activeRef.current || generatingAllRef.current)) {
          rerunRef.current = false;
          void drainRef.current?.();
        }
      }
    };

    drainRef.current = drain;
    void drain();
    return () => {
      cancelled = true;
      if (drainRef.current === drain) drainRef.current = null;
      if (retryTimerRef.current !== null) {
        clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, [
    enabled,
    username,
    hasWork,
    active,
    isGeneratingAll,
    requestSync,
    claimInFlight,
    releaseInFlight,
  ]);

  const value = useMemo<LinkPreviewsContextValue>(
    () => ({
      enabled,
      isRunning,
      isGeneratingAll,
      autoLimitReached,
      generateAll,
      pause,
      reportDisplayedLinkPaths,
      fetchPreviewsNow,
      gesturedInFlightCount,
    }),
    [
      enabled,
      isRunning,
      isGeneratingAll,
      autoLimitReached,
      generateAll,
      pause,
      reportDisplayedLinkPaths,
      fetchPreviewsNow,
      gesturedInFlightCount,
    ],
  );

  return <LinkPreviewsContext.Provider value={value}>{children}</LinkPreviewsContext.Provider>;
}

// Read drain state + drive the explicit controls. Throws outside a provider rather than
// returning null-safe defaults, which would hide a mounting bug — mount
// <LinkPreviewsProvider> above any consumer (the (app) layout does).
export function useLinkPreviews(): LinkPreviewsContextValue {
  const ctx = useContext(LinkPreviewsContext);
  if (!ctx) throw new Error('useLinkPreviews must be used within <LinkPreviewsProvider>');
  return ctx;
}

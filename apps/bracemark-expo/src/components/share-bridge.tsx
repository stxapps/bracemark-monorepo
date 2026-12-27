import { useEffect, useRef } from 'react';
import { AppState } from 'react-native';

import {
  drainShareOutbox,
  hasQueuedShares,
  readSettingsGeneral,
  refreshShareTaxonomy,
  takeShareHandoffs,
  useEntitlements,
  useLinkPreviews,
  useSync,
} from '@stxapps/expo-react';
import { coerceDeviceExtractionMode, keepOnSaveOf, withTimeout } from '@stxapps/shared';

// The MAIN APP's half of the share sheet (docs/share-sheet.md), as a renderless
// component mounted inside <SyncProvider> (it reads useSync): keeps the two App
// Group artifacts flowing in both directions.
//
//  - INBOUND (outbox → store): drain the iOS share extension's queued drafts
//    through the write edge on mount and on every return to foreground — the
//    moments the user comes back after sharing — ONCE THE STORE IS READY (see
//    the effect), and behind a sync when a draft is waiting. A drain that landed
//    drafts calls requestSync(), so the pending ops push now and the read edge
//    shows the user their own share at once (localWriteNonce semantics). It also
//    hands the landed paths to `fetchPreviewsNow`: a share IS a save gesture made on
//    this device, so its page fetch needs no opt-in (docs/link-extraction.md —
//    _the stance_); the outbox is simply the only door it can arrive through,
//    since the separate-process extension can't fetch or write the store
//    itself. This is why the component now sits inside <LinkPreviewsProvider>
//    as well as <SyncProvider>.
//
//    ANDROID arrives by the other door and ends in the same place. Its share
//    activity writes the store itself, so there is no draft to drain — but it
//    mounts no providers, so it cannot fetch the page either. It leaves a
//    handoff marker per save, and the pass collects them
//    (`takeShareHandoffs`) into the same list: the same two kicks, under the
//    same ready-store rule. The sync kick is not redundant there. The share
//    activity's own is best-effort — declined during a first sync, lost with a
//    reaped process, failed offline — and nothing else pushes on a return to
//    the foreground.
//  - OUTBOUND (store → snapshot): rewrite the taxonomy snapshot after every
//    drain (a draft can mint new lists/tags), after every completed sync cycle
//    (lastSyncAt — a pull may have changed lists/tags), and on every local
//    edit (localWriteNonce — a rename/new list must reach the sheet before
//    the cycle that pushes it finishes). Locks never enter the snapshot —
//    the sheet's pickers filter only Trash, like every editor picker
//    (docs/editors.md) — so lock edits are no concern here.
//
// The drain and the snapshot are platform no-ops on Android (the share activity
// writes and reads the store live), the handoff one on iOS. All of it is
// failure-tolerant: this bridge must never take the app tree down over a share
// artifact — a missed pass self-heals on the next signal.
// The synced kept-copies setting's read-mode half for a SHARE, from the store —
// `keepReadModeOnShare`, the phone's own key, not the browser extension's
// `keepReadModeOnSave` (entities.ts says why they split): whether a shared page's copy
// is kept, and whether it keeps the article's images too. The second is
// also this device's FETCH mode — the text arrived in the draft, but the images are
// requests this app makes to the saved site's hosts, and `off` stops all of those
// (docs/link-extraction.md, _the stance_). A read that fails keeps nothing.
async function readModeOnSave(): Promise<{ copy: boolean; images: boolean }> {
  try {
    const settings = await readSettingsGeneral();
    const keep = keepOnSaveOf(settings);
    return {
      copy: keep.readModeOnShare,
      images:
        keep.readModeImages && coerceDeviceExtractionMode(settings?.deviceExtractionMode) !== 'off',
    };
  } catch {
    return { copy: false, images: false };
  }
}

// How long a drain waits for the sync it runs behind. Long enough for an ordinary cycle
// on a phone network, short enough that a share made offline still shows up soon after
// the app opens.
const SYNC_BEFORE_DRAIN_MS = 5_000;

export function ShareBridge() {
  const { storeStatus, lastSyncAt, localWriteNonce, requestSync, syncAndWait } = useSync();
  const { fetchPreviewsNow } = useLinkPreviews();
  const { entitlements, isKnown, isFetching } = useEntitlements();
  // THE DRAIN ALSO WAITS FOR THE PLAN — but only while an answer is on its way.
  // A device with no cached plan (a first sign-in, or the first launch after a
  // sign-out wipe) renders FREE until `GET /v1/iap/status` answers, and a drain
  // in that window dropped a Plus account's Safari copy for good: the copy came
  // from the user's own Safari session, so nothing can take it again, and
  // nothing said so. Waiting costs nothing, since the drafts are durable in the
  // outbox (below). `isFetching`, not `isLoading`: offline, react-query PAUSES
  // the query as pending with nothing in flight, and waiting on that would hold
  // every share until the network came back.
  const planPending = !isKnown && isFetching;
  const canDrain = storeStatus === 'ready' && !planPending;
  // No answer is coming (the request failed, or is paused offline, with nothing
  // cached): keep the copy. The same fail-open as the sheet's link cap
  // (docs/share-sheet.md, _the plan's link cap_) — guessing free costs a paying
  // user something unrecoverable; guessing Plus lets a free account keep the copy
  // of every Safari share drained while its plan is unknown, on every launch until
  // a plan is cached (an account kept offline from its first sign-in keeps them
  // all). They are ordinary copies, within the free plan's storage: `keptCopies` is
  // a client-side gate by design (docs/iap.md, _enforcement_).
  const entitled = isKnown ? entitlements.keptCopies : true;
  const entitledRef = useRef(entitled);
  entitledRef.current = entitled;
  // One pass at a time. Two side by side would drain the same files, and each would trip
  // over the ones the other had deleted. A ref, not the effect's own variable: the sync a
  // drain waits on can re-run the effect while that drain is still going.
  const lastPassRef = useRef(Promise.resolve());

  useEffect(() => {
    let live = true;
    const run = async () => {
      // SYNC FIRST, when a draft is waiting. The share extension has usually uploaded
      // it already, and another device may have edited the link since; the drain keeps
      // a link that is already here, so the edit has to be here before it looks
      // (docs/share-sheet.md, _the drain never undoes an edit_). A cycle that fails or
      // runs long doesn't hold the share back: past the deadline it drains anyway.
      if (canDrain && hasQueuedShares()) {
        await withTimeout(syncAndWait(), SYNC_BEFORE_DRAIN_MS, 'sync before drain').catch(
          () => undefined,
        );
      }
      // The effect was re-run or torn down during a wait. Its replacement has a pass of
      // its own, with the current `fetchPreviewsNow` and store status; this one's are stale.
      if (!live) return;
      // THE DRAIN WAITS FOR A READY STORE; the drafts wait in the outbox, where
      // they are durable. This component is mounted above InitialSyncGate, so it
      // is live through the whole first sync, and everything a drain hands on is
      // inert until that finishes: `fetchPreviewsNow` returns at once
      // (link-previews-provider), and by the time it would not, the outbox is empty
      // and nothing offers the link again — at extraction mode `saves` that was
      // a share with no page fetch, ever. The sync kick is declined too (the
      // engine runs no cycle before the first sync is done — sync/engine.ts
      // carries what happened when it did), and the draft's list is checked
      // against a store that is still filling. `canDrain` is a dependency, so the
      // pass that was skipped runs the moment the gate opens. (It also holds
      // while the plan's first answer is in flight — see above.)
      //
      // "Not ready" is not only a first sync. The status starts at `checking`
      // on EVERY launch, for as long as one read of the bookkeeping row takes,
      // and the mount pass runs inside that window, closed over the
      // `fetchPreviewsNow` of that first render. Draining there handed every share
      // a cold start found — the usual way one is found — to an `fetchPreviewsNow`
      // that returned at once.
      //
      // The Android handoff waits on the same line, for the same reason.
      //
      // The snapshot is NOT held back: its existence is what tells the sheet
      // there is a session at all (share-store's loadShareTaxonomy).
      //
      // A draft from Safari can carry the page's read-mode copy. Whether it is
      // kept is the account's call, made HERE at the drain: the plan
      // (`keptCopies`, from the entitlement hook's last-known copy — or kept when
      // there is no answer at all, above — read through a ref so a status change
      // doesn't re-run the drain) and the synced save
      // setting, read from the STORE now rather than a render's copy that answers
      // the defaults until it loads (docs/link-extraction-keep.md, the
      // read-at-the-save tripwire). A read that fails keeps nothing.
      const keep =
        canDrain && entitledRef.current ? await readModeOnSave() : { copy: false, images: false };
      const applied = canDrain
        ? [
            ...(await drainShareOutbox({
              keepReadMode: keep.copy,
              keepReadModeImages: keep.images,
            })),
            ...takeShareHandoffs(),
          ]
        : [];
      await refreshShareTaxonomy();
      if (applied.length > 0) {
        requestSync();
        fetchPreviewsNow(applied);
      }
    };
    const pass = () => {
      lastPassRef.current = lastPassRef.current.then(run).catch(() => undefined);
    };
    pass();
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active') pass();
    });
    return () => {
      live = false;
      sub.remove();
    };
    // requestSync and syncAndWait are identity-stable (sync-provider); fetchPreviewsNow changes only
    // when the session/store readiness or the extraction opt-in does, and a
    // re-run is harmless — the drain is idempotent, and an empty outbox or an
    // empty handoff is a no-op.
  }, [canDrain, requestSync, syncAndWait, fetchPreviewsNow]);

  useEffect(() => {
    // Skip the initial render (nothing synced/edited yet — the mount pass above
    // already refreshed); react to real signals only.
    if (lastSyncAt === null && localWriteNonce === 0) return;
    void refreshShareTaxonomy().catch(() => undefined);
  }, [lastSyncAt, localWriteNonce]);

  return null;
}

import { Stack } from 'expo-router';

import {
  DataMoveProvider,
  FaviconProvider,
  FileContentProvider,
  LinkPreviewsProvider,
  LockProvider,
} from '@stxapps/expo-react';

import { AppLockGate } from '../../components/app-lock-gate';
import { AuthGuard } from '../../components/auth-guard';
import { BackgroundUploadBridge } from '../../components/background-upload-bridge';
import { DataMoveKeepAwake } from '../../components/data-move-notice';
import { InitialSyncGate } from '../../components/initial-sync-gate';
import { ShareBridge } from '../../components/share-bridge';
import { SwitcherCover } from '../../components/switcher-cover';
import { SyncProviderWithSweep } from '../../components/sync-provider-with-sweep';
import { WelcomeGate } from '../../components/welcome-gate';
import { PaywallProvider } from '../../contexts/paywall-provider';
import { SignOutProvider } from '../../contexts/sign-out-provider';

// The signed-in app group — `/links`, `/settings`. Mirrors bracemark-web's
// `src/app/(app)`. A plain Stack for now; this is where a Tabs/Drawer navigator
// would go if the mobile app wants bottom tabs for links/settings.
//
// Gate stack, in the SAME order as bracemark-web's `(app)/layout.tsx`, whose header
// carries the matching list — keep the two in step. Nesting depth tracks
// dependency strength: session-only providers sit shallow, ready-store ones
// deeper, gates last. The only deliberate difference from web is
// platform-specific: the render-null ShareBridge here. Both apps mount their
// SyncProvider as SyncProviderWithSweep, which carries the dangling-extraction
// and orphaned-file sweeps.
//
// Guard vs Gate is a rule, not decoration: a GUARD's non-pass branch NAVIGATES
// (it redirects off the route), a GATE's swaps content in place and never leaves
// it. That is why only the guards take part in the sign-out teardown ordering
// (docs/data-lifecycle.md) — nothing that can't navigate can misfire during it.
// The "Redirects." / "Never redirects." notes below are that rule, applied; the
// app's third guard, HomeGuard, sits on the landing route outside this group.
//   AuthGuard    — "do you have a session?" It redirects to `/sign-in` (or `/`
//                  on a deliberate sign-out) when there's no session —
//                  client-side, since the local-first session lives on-device
//                  (secure-store), so there's no server to gate. Reads the
//                  AuthProvider mounted in the root `_layout`.
//   SyncProvider — runs initial/incremental sync and exposes
//                  storeStatus/requestSync to the app. Never redirects.
//                  Mounted as SyncProviderWithSweep (the two sweeps after a
//                  successful cycle).
//   BackgroundUploadBridge — render-null: registers Android's background upload when the
//                  app is left with edits unsent, and drops it on the way back.
//   DataMoveProvider — finishing a key change: copies the library to the new
//                  encryption key, and says so to the notice and the first-sync
//                  gate (docs/cryptography.md, _rotating the DEK_). Needs
//                  SyncProvider, which is what learns that sync is refused.
//   SignOutProvider — the hoisted sign-out flow: a sync first when a change
//                  hasn't synced, the question for what that could not save,
//                  and the cover over the app while the sign-out runs. Needs
//                  the session and SyncProvider (the cycle it waits on), and
//                  must sit ABOVE AppLockGate — the lock pane's "forgot the
//                  password" link opens it, and a dialog under the gate
//                  unmounts while the app is covered.
//   FileContentProvider — on-demand `files/` blobs for the link preview
//                  images. Only needs the session + api client, so it sits with
//                  the sync-layer providers, above the gates (web's placement).
//   FaviconProvider — the per-host icon cache, beside it for the same reason
//                  (web's placement); it needs only the extraction opt-in and
//                  its rows are device-local.
//   LinkPreviewsProvider — the on-device extraction drain (title + preview image
//                  per link). Needs the session AND a ready store, so it sits
//                  inside SyncProvider — and it must sit inside FaviconProvider
//                  too: `fetchPreviewsNow` fires the gestured favicon guess through
//                  `useFavicon`, which THROWS outside its provider. (FileContent
//                  above is not a dependency; it's shallower only because it
//                  depends on less.) The links screen consumes it (viewable-row
//                  reporting) and so does the settings section. Locked lists get NO
//                  special-casing here: locks are a display deterrent over
//                  already-decrypted data (docs/locks.md), and fetching a page
//                  shows a shoulder-surfer nothing.
//   LockProvider — the device-local app/list locks state. Needs SyncProvider
//                  (its orphan sweep waits for a ready store) and serves both
//                  AppLockGate here and the links/settings lock surfaces.
//   SwitcherCover — render-null: hides the app in the app switcher and in Recents while
//                  any lock is set (docs/locks.md, _the app switcher_). Above
//                  AppLockGate, so it is there while the lock screen is up.
//   AppLockGate  — the device-local app lock (Settings → Misc). A content
//                  swap, never a redirect; sync keeps running behind the lock
//                  screen since the sync providers sit above it. Sits ABOVE
//                  InitialSyncGate so the lock screen is the first thing shown
//                  (it covers even the decrypting screen).
//   InitialSyncGate — "is the local store ready?" Renders a decrypting screen
//                  on first sync, then the app. Never redirects (sync-provider).
//   WelcomeGate  — the welcome after create-account (recovery code, a check of
//                  the saved password, import or start), once, for the account
//                  just made; then the app. A content swap, never a redirect. Below
//                  InitialSyncGate, whose new-account path renders at once.
//   PaywallProvider — the hoisted upgrade dialog behind the entitlement gates
//                  (locks, nested lists). Must stay BELOW AppLockGate — the
//                  mirror image of SignOutProvider above: its dialog portals out
//                  to the root PortalHost, and what takes it down under a
//                  relock is reading the gate's `useAppCovered()`
//                  (docs/locks.md, _overlays over a relock_). Hoisted beside
//                  SignOutProvider it would stay painted over the lock pane.
//
// ShareBridge is the share sheet's app-side half (docs/share-sheet.md): it
// drains the iOS share extension's outbox through the write edge on
// launch/foreground and keeps the App Group taxonomy snapshot fresh after syncs
// and local edits. It reads useSync AND useLinkPreviews (a drained share is a
// gestured save, so it gets the same immediate page fetch the add panel's
// does), so it sits inside both — hence its place under LinkPreviewsProvider
// rather than directly under SyncProvider. (The Android share activity's inline
// sync kick lives in saveSharedDraft itself, not here; what it cannot do from
// its own root — that page fetch — it hands off, and this collects it.)
export default function AppLayout() {
  return (
    <AuthGuard>
      <SyncProviderWithSweep>
        <BackgroundUploadBridge />
        <DataMoveProvider>
          <DataMoveKeepAwake />
          <SignOutProvider>
            <FileContentProvider>
              <FaviconProvider>
                <LinkPreviewsProvider>
                  <ShareBridge />
                  <LockProvider>
                    <SwitcherCover />
                    <AppLockGate>
                      <InitialSyncGate>
                        <WelcomeGate>
                          <PaywallProvider>
                            <Stack screenOptions={{ headerShown: false }}>
                              {/* "Sign in to resume" for an expired session
                              (docs/sessions.md) — modal: a form with a keyboard,
                              over a library that stays open. */}
                              <Stack.Screen
                                name="resume"
                                options={{ presentation: 'modal', animation: 'slide_from_bottom' }}
                              />
                            </Stack>
                          </PaywallProvider>
                        </WelcomeGate>
                      </InitialSyncGate>
                    </AppLockGate>
                  </LockProvider>
                </LinkPreviewsProvider>
              </FaviconProvider>
            </FileContentProvider>
          </SignOutProvider>
        </DataMoveProvider>
      </SyncProviderWithSweep>
    </AuthGuard>
  );
}

import {
  DataMoveProvider,
  FaviconProvider,
  FileContentProvider,
  LinkPreviewsProvider,
  LockProvider,
} from '@stxapps/web-react';
import { SignOutProvider } from '@stxapps/web-ui/contexts/sign-out-provider';

import { AppLockGate } from '@/components/app-lock-gate';
import { AuthGuard } from '@/components/auth-guard';
import { CloseGuard } from '@/components/close-guard';
import { InitialSyncGate } from '@/components/initial-sync-gate';
import { SyncProviderWithSweep } from '@/components/sync-provider-with-sweep';
import { WelcomeGate } from '@/components/welcome-gate';
import { LinkEditDraftsProvider } from '@/contexts/link-edit-drafts-provider';
import { PaywallProvider } from '@/contexts/paywall-provider';

// Guard for the signed-in app (/links, /settings, …). The stack below, in
// order — kept in the SAME order as bracemark-expo's `(app)/_layout.tsx`, whose
// header carries the matching list. Nesting depth tracks dependency strength:
// session-only providers sit shallow, ready-store ones deeper, gates last.
//
// Guard vs Gate is a rule, not decoration: a GUARD's non-pass branch NAVIGATES
// (it redirects off the route), a GATE's swaps content in place and never leaves
// it. That is why only the guards take part in the sign-out teardown ordering
// (docs/data-lifecycle.md) — nothing that can't navigate can misfire during it.
// The per-entry "Redirects." / "Never redirects." notes below are that rule,
// applied. Expo has a third guard, HomeGuard, on the landing route this app
// doesn't have.
//   AuthGuard       — "do you have a session?" (client-side: the session lives
//                     in IndexedDB, not a cookie, so the server can't gate).
//                     Redirects.
//   SyncProvider    — runs initial/incremental sync and exposes
//                     storeStatus/requestSync. Never redirects. Mounted as
//                     SyncProviderWithSweep, which hands it the once-per-session
//                     dangling-extraction janitor to run at the end of a
//                     successful cycle, inside the cycle lock — bracemark-web
//                     only, on purpose: see that file's header for why a
//                     selective-sync client must never inherit it.
//   CloseGuard      — asks before the tab closes on an edit that hasn't been sent.
//                     Draws nothing. Above the gates, so a tab showing the lock
//                     screen still asks.
//   DataMoveProvider — finishing a change of the encryption key on this device:
//                     whether the library is still being copied to the new key, how
//                     far it is, and the copy itself. Reads the sync status, so it
//                     sits inside SyncProvider, and above the gate and the notice
//                     that both draw it. Never redirects.
//   SignOutProvider — the hoisted sign-out flow (@stxapps/web-ui): a sync first
//                     when a change hasn't synced, the question for what that
//                     could not save, and the cover over the page while the
//                     sign-out runs. Needs the session and SyncProvider (the
//                     cycle it waits on), and sits above AppLockGate because
//                     the lock pane's "forgot the password" link is one of its
//                     callers.
//   FileContentProvider — on-demand `files/` blobs for the link preview images.
//                     Needs only the session + api client, so it sits shallow,
//                     with the sync-layer providers and above the gates.
//   FaviconProvider — the per-host icon cache, beside it for the same reason:
//                     it needs only the extract client + the serverExtraction
//                     opt-in, and its rows are device-local.
//   LinkPreviewsProvider — the extraction drain. Needs the session AND a ready
//                     store, so it sits inside SyncProvider. Nothing between it
//                     and FileContent/Favicon binds them HERE — that pair is
//                     above it only because it depends on less. On expo the
//                     Favicon half is a real dependency (its `fetchPreviewsNow` calls
//                     `useFavicon`), so the order is not free to change: the two
//                     stacks stay in step.
//   LockProvider    — app + list locks state. Needs SyncProvider (its orphan
//                     sweep waits for a ready store) and serves both AppLockGate
//                     here and the links page's list-lock surfaces.
//   AppLockGate     — the device-local app lock (Settings → Misc). Sits BELOW
//                     the sync providers so sync keeps running behind the lock
//                     screen, and ABOVE InitialSyncGate so the lock screen is
//                     the first thing shown (it covers even the decrypting
//                     screen). Never redirects.
//   InitialSyncGate — "is the local store ready?" Renders a decrypting screen on
//                     first sync, then the app. Never redirects (sync-provider).
//   WelcomeGate     — the welcome after create-account (recovery code, a check of
//                     the saved password, import or start), once, for the account
//                     just made; then the app. A content swap like the gates above,
//                     never a redirect. Below InitialSyncGate, whose new-account
//                     path renders at once, so the welcome is the first thing seen.
//   PaywallProvider — the hoisted upgrade dialog behind the entitlement gates.
//   LinkEditDraftsProvider — unsaved link edits whose editor went away without Save
//                     or Cancel. Above the pages, since leaving /links is what drops
//                     them, and below AuthGuard, so a sign-out takes them too.
// This layout stays a server component and just composes the client wrappers.
export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <AuthGuard>
      <SyncProviderWithSweep>
        <CloseGuard />
        <DataMoveProvider>
          <SignOutProvider>
            <FileContentProvider>
              <FaviconProvider>
                <LinkPreviewsProvider>
                  <LockProvider>
                    <AppLockGate>
                      <InitialSyncGate>
                        <WelcomeGate>
                          <PaywallProvider>
                            <LinkEditDraftsProvider>
                              {/* NO WRAPPER ELEMENT HERE, on purpose. Every screen under
                            this layout is already its own `h-dvh` frame carrying
                            its own `safe-area` (links/page.tsx,
                            settings/layout.tsx), so a box here is either dead
                            weight or actively harmful: a height would restate what
                            those frames set for themselves, and PADDING would ADD
                            to their `h-dvh` — separate elements, so border-box
                            can't absorb it — hanging their bottom edge past the
                            fold. That is the blanket bug from inner-layout.tsx one
                            level lower. A bare `min-h-dvh` div used to sit here; it
                            constrained nothing. docs/safe-area.md. */}
                              {children}
                            </LinkEditDraftsProvider>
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

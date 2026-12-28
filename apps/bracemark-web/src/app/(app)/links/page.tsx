import { PreviewsPrompt } from './_components/previews-prompt';
import { LinksPageProvider } from './_contexts/page-provider';
import { LinksViewStateProvider } from './_contexts/view-state-provider';
import { Main } from './_panes/main';
import { Sidebar } from './_panes/sidebar';
import { Topbar } from './_panes/topbar';

import { DataMoveNotice } from '@/components/data-move-notice';
import { SyncPausedNotice } from '@/components/sync-paused-notice';

// The links page. A server component that just composes the client pieces: the
// two-pane frame (full-height sidebar on the left; a topbar above the scrolling
// main pane on the right), all wrapped in LinksPageProvider so the sidebar (sets
// selection), topbar (layout switch + selection name), and main (reads both)
// share one state. LinksViewStateProvider wraps the topbar + main column (not
// the sidebar): the topbar's bulk-edit toggle writes the same view state the
// main pane's rows and dialogs read.
//
// Below `md` it is a ONE-pane frame: the rail hides itself and the topbar's
// title summons it as a drawer instead (see those two files, and the settings
// layout — the same trade at the same breakpoint). Nothing here needs to know:
// the rail is `hidden md:flex`, so the main column simply takes the width it
// gives up, and no JS measures a breakpoint the CSS already matched. The same is
// true of the width the user drags the rail to, or collapsing it from `md` up —
// both are the rail's own (sidebar.tsx); the main column just takes what's left.
//
// `h-dvh`, not `h-screen`: on mobile browsers `100vh` is the viewport with the
// URL bar RETRACTED, so a `h-screen` app shell hangs its bottom edge behind the
// bar until you scroll — and this frame is exactly one screen tall by design
// (the panes scroll inside it), so that bottom edge is the list's last row and
// the page has no scroll of its own to bring it back. The dynamic unit tracks
// the bar. The (app) layout deliberately wraps this in nothing at all — see its
// note; a height wrapper there would only repeat what this element already says.
//
// `safe-area` rides on that SAME element, which is the whole trick: `box-sizing:
// border-box` means the insets come out of the 100dvh rather than adding to it,
// so the frame is still exactly one screen tall and its panes simply get a
// smaller content box. Applied to a PARENT instead — which is what the blanket
// `.safe-area` div in inner-layout.tsx used to be — it would push this frame's
// bottom edge below the fold by the top+bottom insets, undoing the paragraph
// above. Nothing in here needs its own inset as a result. docs/safe-area.md.
//
// `data-no-scrollbar-gutter` follows from the same `overflow-hidden`: a frame
// that is exactly one screen tall can never scroll the document, so web-ui's
// blanket `scrollbar-gutter: stable` would reserve a strip at the window's right
// edge that nothing can ever use — sitting just outside the list pane's own
// scrollbar, so the page appears to have two. It belongs on THIS element and not
// on a `min-h-dvh` screen, which does scroll. web-ui/src/styles.css carries the
// full note.
//
// No 'use client' here — this is pure composition of client components, with no
// hooks or handlers of its own. The provider owns its own Suspense boundary (it
// reads the selection from the URL via useSearchParams), so this stays a plain
// server component. The (app) layout already gates the page behind auth + first
// sync, so by the time it renders the local store is ready to read.
export default function LinksPage() {
  return (
    <LinksPageProvider>
      <div data-no-scrollbar-gutter="" className="flex h-dvh overflow-hidden safe-area">
        <Sidebar />
        <LinksViewStateProvider>
          <div className="flex min-w-0 flex-1 flex-col">
            <Topbar />
            {/* Sync paused — the expired session's notice (docs/sessions.md).
                Renders null unless the server asked for a sign-in; above the
                previews offer, because it is the one of the two that concerns
                whether today's edits reach other devices. */}
            <SyncPausedNotice />
            {/* The other reason sync waits: the encryption key was changed and the
                library is still being copied to the new one. Never both at once. */}
            <DataMoveNotice />
            {/* The first-run link-previews offer — renders null unless previews are
                still off AND links are actually waiting, and never over a locked
                list (see the component). Above Main so it reads as chrome rather
                than a row, and outside it so a layout switch can't remount it. */}
            <PreviewsPrompt />
            <Main />
          </div>
        </LinksViewStateProvider>
      </div>
    </LinksPageProvider>
  );
}

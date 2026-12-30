'use client';

import { Activity, type ReactNode, useRef } from 'react';

import { LOCK_COPY } from '@stxapps/react';
import { useLocks } from '@stxapps/web-react';

import { LockPane } from './lock-pane';

// Holds the whole signed-in app behind the device-local app lock (Settings →
// Misc). A CONTENT SWAP like InitialSyncGate, not a redirect — and mounted ABOVE
// it in the (app) layout, so the lock screen is the first thing shown (it covers
// even the decrypting screen, and the first sync proceeds behind it: the sync
// providers sit above this gate).
//
// 'checking' — the first locks read (one IndexedDB read) — renders nothing, the
// same no-flash guarantee as InitialSyncGate: a device with no app lock must
// never flash a lock screen, and a locked one must never flash the app.
// Whether the lock is UNLOCKED is in-memory only (lock-provider), so a reload
// always re-engages it.
//
// ONCE THE APP HAS BEEN SHOWN, A RELOCK HIDES IT RATHER THAN UNMOUNTING IT, as expo's
// gate does. The auto-relock can land on any screen with nobody there: unmounted, it
// would take a half-written note, or a recovery code that is shown once. <Activity> is
// what makes that cheap here. It hides what the app PORTALED as well (dialogs, menus) and
// runs every effect's cleanup, so a dialog open at the relock lets go of its focus trap,
// its scroll lock and the `aria-hidden` it put on the page, and the pane can be used.
// Effects run again on unlock: what that asks of a component is in docs/locks.md, _a
// relock hides, and gives back_.
//
// ⚠ Never mounted before the first unlock (`shown`): a hidden <Activity> still renders
// its children, so a cold start would put the links in the page behind the lock.
export function AppLockGate({ children }: { children: ReactNode }) {
  const { status, appLock, unlockApp } = useLocks();
  const shown = useRef(false);

  if (status === 'checking') return null;

  const locked = appLock.exists && !appLock.unlocked;
  if (!locked) shown.current = true;

  return (
    <>
      {shown.current && <Activity mode={locked ? 'hidden' : 'visible'}>{children}</Activity>}
      {locked && (
        // The insets live on this wrapper, not on LockPane's className: the pane
        // roots at `px-6 py-8`, and `safe-area` is a plain `padding` declaration
        // too, so the two would collide on one element (docs/safe-area.md). The
        // wrapper owns the height and the insets; the pane fills what's left.
        // Full-screen only in this gate — the in-pane list-lock caller renders
        // inside the links frame, which already carries its own.
        <div className="flex min-h-dvh flex-col safe-area">
          <LockPane
            className="flex-1"
            title={LOCK_COPY.app.title}
            description={LOCK_COPY.app.description}
            onUnlock={unlockApp}
          />
        </div>
      )}
    </>
  );
}

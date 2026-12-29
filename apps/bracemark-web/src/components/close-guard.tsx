'use client';

import { useEffect } from 'react';

import { useSync, useUnsentEdits, useUpdateRequired } from '@stxapps/web-react';

import { isReloadingPage } from '@/lib/reload-page';

// Asks before the tab closes on an edit that hasn't been sent. The edit itself is safe —
// it is in this browser's store and goes out the next time Bracemark opens HERE — but
// until then no other device has it, and nothing said so: people organized on the web,
// closed the tab, and found the old library on the phone.
//
// Only while staying would help: a cycle is running, or one failed and the timer will try
// again — not one that failed for good (`syncWillRetry`), or a single edit the server won't
// take would have every close ask, for ever. Not offline, and not when sync is paused or
// the account is full — those have a notice of their own, and holding the tab open changes
// nothing. Not in a tab a newer build has shut out of the store either, whose way forward
// is a reload, nor for a reload the app itself starts (lib/reload-page.ts).
//
// The listener is attached only then, never left on: a page with a `beforeunload`
// listener is kept out of Firefox's back/forward cache. The words in the dialog are the
// browser's; a page can't set them.
export function CloseGuard() {
  const { bgSyncStatus, syncWillRetry } = useSync();
  const unsent = useUnsentEdits();
  const halted = useUpdateRequired();
  const guarding =
    unsent &&
    !halted &&
    (bgSyncStatus === 'syncing' || (bgSyncStatus === 'error' && syncWillRetry));

  useEffect(() => {
    if (!guarding) return;
    const ask = (event: BeforeUnloadEvent) => {
      if (!navigator.onLine || isReloadingPage()) return;
      event.preventDefault();
    };
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [guarding]);

  return null;
}

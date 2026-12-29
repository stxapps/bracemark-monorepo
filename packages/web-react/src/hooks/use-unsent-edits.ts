'use client';

// Whether this account has an edit of its OWN still queued — one a person made, as
// against the title, image and kept copies a preview fetch queues behind their back.
// Closing the tab on the second loses nobody any work, and asking about it would teach
// people to click through the question (bracemark-web's close-guard.tsx). A link's custom
// image is a `files/` op, and its link's own op waits beside it, so it still counts.
// False while signed out or before the first read resolves.

import { useLiveQuery } from 'dexie-react-hooks';

import { useAuth } from '../contexts/auth-provider';
import { hasUnsentEdits } from '../data/pending-store';

export function useUnsentEdits(): boolean {
  const { username } = useAuth();
  return (
    useLiveQuery(() => (username ? hasUnsentEdits(username) : false), [username], false) ?? false
  );
}

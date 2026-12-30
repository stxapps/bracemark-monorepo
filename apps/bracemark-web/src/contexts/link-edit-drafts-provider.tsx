'use client';

// What the link editor held when it went away with neither Save nor Cancel, kept until that
// link's editor opens again (docs/editors.md, invariant 3). The dialog guards its own close,
// but it can go without closing: Back leaves the page under it, and a list's relock hides it
// while the rest of the app stays in use, so Settings or another link's editor drops it
// unseen (docs/locks.md, _what a lock takes with it_).
//
// Above the PAGES, because the links page is what unmounts. Below AuthGuard, because that is
// what ends it: a sign-out unmounts this with everything else, so no draft outlives its
// account. In memory only, so a reload loses it, as the help page says.
//
// A ref and not state: nothing renders from it. An editor reads it once, as it opens.

import { createContext, type ReactNode, useContext, useRef } from 'react';

// What the user has decided about the custom image this session: leave it alone,
// replace it with picked bytes, or clear the override back to the extracted one.
export type ImageDraft = { kind: 'keep' } | { kind: 'pick'; bytes: Uint8Array } | { kind: 'clear' };

// ⚠ ONLY the fields the user changed. The link can be written meanwhile, by another device or
// another editor, and a draft holding every field would put the old values back over that at
// the next Save, in fields nobody touched.
export interface LinkEditDraft {
  title?: string;
  listId?: string;
  tagIds?: string[];
  note?: string;
  image?: ImageDraft;
}

// By link path.
type LinkEditDrafts = Map<string, LinkEditDraft>;

const LinkEditDraftsContext = createContext<LinkEditDrafts | null>(null);

export function LinkEditDraftsProvider({ children }: { children: ReactNode }) {
  const drafts = useRef<LinkEditDrafts>(null);
  drafts.current ??= new Map();
  return (
    <LinkEditDraftsContext.Provider value={drafts.current}>
      {children}
    </LinkEditDraftsContext.Provider>
  );
}

export function useLinkEditDrafts(): LinkEditDrafts {
  const drafts = useContext(LinkEditDraftsContext);
  if (!drafts) throw new Error('useLinkEditDrafts must be used within LinkEditDraftsProvider');
  return drafts;
}

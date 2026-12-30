// Who owns the link editor's open state (link-edit-panel.tsx). Mounted by
// `(app)/links/_layout.tsx` beside LinkAddHost, so every row menu in the section
// reaches it through `useLinkEdit()` — hoisted for web's reason (its
// LinkEditDialog is hoisted too): the row that asked for the editor is
// virtualized and can repaint or recycle under it, which must not take the
// draft with it. The editor is a ui/sheet.tsx sheet, drawn here as a sibling
// AFTER the covered Drawer.
//
// It also keeps the edits an editor left unsaved (`unsaved`). Here and not above the screens,
// where web has to put them: Settings and the reader are pushed over this section, which
// stays mounted. A sign-out unmounts it, and they go with it.

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react';

import { LinkEditPanel, type LinkEditTarget, type UnsavedLinkEdits } from './link-edit-panel';

type LinkEdit = { openEdit: (target: LinkEditTarget) => void };

const LinkEditContext = createContext<LinkEdit | null>(null);

export function LinkEditHost({ children }: { children: ReactNode }) {
  const [target, setTarget] = useState<LinkEditTarget | null>(null);
  const unsaved = useRef<UnsavedLinkEdits>(null);
  unsaved.current ??= new Map();
  const closeEdit = useCallback(() => setTarget(null), []);
  const value = useMemo(() => ({ openEdit: setTarget }), []);
  return (
    <LinkEditContext.Provider value={value}>
      {children}
      <LinkEditPanel target={target} unsaved={unsaved.current} onClose={closeEdit} />
    </LinkEditContext.Provider>
  );
}

export function useLinkEdit(): LinkEdit {
  const value = useContext(LinkEditContext);
  if (!value) throw new Error('useLinkEdit must be used within LinkEditHost');
  return value;
}

'use client';

// Transient view state for the topbar + main pane that decides WHEN a background
// sync is allowed to repaint the list. The list is index-virtualized and sorted
// newest-first, so applying a sync mid-interaction shifts the rows under the user
// (the read edge, useLinks, holds results back instead — see its `hasPending` /
// refresh pill). "Mid-interaction" is six things, tracked here:
//
//   scrolled    — the active layout reports its scroll container left the top.
//                 Applying at the top is harmless (it's a newest-first feed), so we
//                 only guard once scrolled away. One layout is mounted at a time, so
//                 a single flag suffices; layouts reset it on mount/unmount.
//   openMenus   — a row's options menu is open; its trigger lives in a virtualized
//                 row, so a repaint can move or unmount it out from under the user.
//                 Counted (not a bool) so an open landing as another closes can't
//                 leave it stuck.
//   editing     — the link edit dialog is open. The dialog itself is hoisted to the
//                 page level (one instance, portaled) exactly so a repaint can't
//                 unmount it with a row, but repainting the list under a modal is
//                 still disorienting — same guard, same reason as openMenus. This is
//                 also WHERE the "which link is being edited" state lives: a menu
//                 item in a virtualized row requests it, the page-level dialog
//                 renders it (see LinkEditDialog).
//   destroying  — same hoisting for the Trash view's "Delete permanently"
//                 confirmation (see LinkDestroyConfirm). A LIST of links: the bulk
//                 toolbar's delete confirms the whole selection at once; the row
//                 menu passes a single-element list.
//   retagging   — same hoisting for the bulk-edit toolbar's "Edit tags" dialog
//                 (see BulkTagsDialog): the toolbar requests it with the
//                 selection, the page-level dialog renders it.
//   moving      — same hoisting for "Move to" (see LinkMoveSurface). Two
//                 callers, as with `destroying`: the toolbar passes the whole
//                 selection, a row menu passes its one link — and the row menu
//                 only does so BELOW `md`, where it drops its submenu (that
//                 submenu is 464px of demand on a 375px screen; the arithmetic
//                 is in move-to-surface.tsx). The write lives with the surface,
//                 not with its callers, which is what keeps one Move-to
//                 instead of three.
//   bulkEditing — bulk-edit mode is on (topbar toggles it, rows become selectable,
//                 the BulkEditToolbar shows). Selection is by row, so rows shifting
//                 mid-multi-select is exactly the disruption this flag exists for.
//                 The selection itself lives here too (`selectedLinks`, keyed by
//                 the stable `link.path` row key): the topbar enters the mode, the
//                 virtualized rows toggle membership, the toolbar acts on it.
//
// It also holds the narrow-width search chrome (`searchOpen` / `searchVisible`),
// for the same reason the flags above live here: the topbar's toggle and the bar
// itself are siblings that must not disagree. Below `md` the basic search box is
// not persistent topbar chrome — there is no room for it beside a title and four
// actions — so the Search action summons it as a row under the bar, exactly as
// bracemark-expo does (docs/search.md). Above `md` the box is inline in the
// topbar and neither flag does anything.
//
// `preSearch` and `restorePreSearch` are the exception to that width split: they
// are not chrome but a DESTINATION — the last non-search view, and the one body
// that returns to it. Every exit from a committed search goes through it (the
// toggle below `md`, the box's ✕ and an emptied box at every width), so no two
// of them can land the user somewhere different.
//
// It holds one thing that is neither: `wide`, the live `md` media query. It's
// here because the alternative is a matchMedia listener PER ROW — the row menus
// need it to choose between an anchored submenu and the hoisted Move-to surface,
// and rows are virtualized — and because a hook that seeds `false` and corrects
// in an effect must be mounted before the surface it gates opens, or it flashes
// the wrong container for a frame (move-to-surface.tsx's header).
//
// This is deliberately SEPARATE from page-provider (URL/layout state): it's
// ephemeral interaction state, never persisted, never in the URL. It does WATCH
// the page query (read-only) for one thing: navigating to another view exits
// bulk-edit mode, so a selection made in one view can never be acted on from
// another (Remove and Delete-permanently mean different things per view).
//
// And it watches the LOCKED LISTS (useLocks), because everything above that holds a
// link holds a copy the read edge can no longer take back: when a list locks, its
// rows leave the page (useLinks, `withoutLockedRows`), so its links must leave the
// selection and the dialogs in the same commit (docs/locks.md, _what a lock takes
// with it_). The editor is hidden rather than closed, and comes back on unlock.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { DEFAULT_LIST_ID } from '@stxapps/shared';
import { type LinkView, useLocks } from '@stxapps/web-react';
import { MD_QUERY, useMediaQuery } from '@stxapps/web-ui/hooks/use-media-query';

import { type Selection, useLinksPage } from './page-provider';

// A selection the sidebar can point at one row for — everything except the
// no-single-axis 'none' a text search resolves to. What `preSearch` can hold:
// restoring one can never force the search bar back open.
export type SimpleSelection = Exclude<Selection, { kind: 'none' }>;

// Where leaving a committed search lands when no simple selection has been seen
// yet — the default inbox (serializes to the bare `/links`).
const HOME_SELECTION: SimpleSelection = { kind: 'list', id: DEFAULT_LIST_ID };

// An open edit-dialog request: the link's row snapshot (the dialog re-resolves
// freshness at save time — useLinkMutations.update re-reads before merging) and
// optionally which section to land focused ('tags' for the menu's "Edit tags",
// 'note' for its "Edit note" — the note has no read-only surface of its own, so
// reading one IS opening the editor on that field).
export interface LinkEditRequest {
  link: LinkView;
  focus?: 'tags' | 'note';
}

interface LinksViewStateValue {
  // True while a repaint would disrupt the user: scrolled past the top, a row
  // menu is open, a page-level dialog is up, or bulk-edit mode is on. useLinks
  // stages sync results while this holds.
  engaged: boolean;
  // The active layout's scroll position crossed (or returned to) the top.
  setScrolled: (scrolled: boolean) => void;
  // A row menu opened (true) or closed (false).
  setMenuOpen: (open: boolean) => void;
  // The user summoned the search row below the topbar (the topbar's search
  // toggle, below `md` only). Explicit chrome INTENT, distinct from the
  // rendered `searchVisible` below — a committed search shows the row with
  // `searchOpen` false.
  searchOpen: boolean;
  setSearchOpen: (open: boolean) => void;
  // The row's rendered visibility — the single home for `searchOpen ||
  // selection.kind === 'none'` that both the topbar toggle and the row itself
  // read, so they can't drift. The `none` disjunct is the one invariant the
  // query can express: a committed search that resolves `selection` to 'none'
  // has no other surface below `md` (no rail highlight, generic title), so the
  // row force-shows even when `searchOpen` is false (a Back into a `?text=`
  // URL). Only OR the two — the query alone can't decide it, since a
  // single-list/tag advanced search projects to a SIMPLE selection and the row
  // must survive that commit. (Bulk-edit suppression is separate: the row and
  // that toolbar are the same 3rem of a phone screen, so the topbar hides the
  // row on `bulkEditing` on top of this.)
  searchVisible: boolean;
  // The last view that was NOT a search — where leaving a committed search
  // lands. TRACKED off `selection`, not snapshotted when the row is summoned:
  // ABOVE `md` the box is persistent and that toggle never fires, so a
  // snapshot-only `preSearch` is null for every desktop viewport — where the
  // box's ✕ is the sole exit from a search. Below `md` it also covers the row
  // that force-shows without being opened (the `none` disjunct — a Back into a
  // `?text=` URL), where a snapshot is null or stale from an earlier open.
  // Null only until the first simple selection is seen — a cold load straight
  // into a search URL, which has no single-axis view to go back to.
  preSearch: SimpleSelection | null;
  // Leave a committed search: restore `preSearch`, or the default inbox when
  // there isn't one. The single body behind every exit — the topbar's toggle,
  // the box's ✕, and Enter on an emptied box — so the three can't drift to
  // different destinations. A no-op unless `selection` is 'none': with a plain
  // list/tag view committed there is no search to leave, so an emptied box just
  // empties.
  restorePreSearch: () => void;
  // The link edit dialog: the open request (null = closed) and its controls.
  editing: LinkEditRequest | null;
  // The open editor's link is in a list that is locked now: the dialog stays mounted, its
  // draft with it, and is not shown until the list is unlocked.
  editorHidden: boolean;
  openEditor: (link: LinkView, focus?: 'tags' | 'note') => void;
  closeEditor: () => void;
  // The permanent-delete confirmation: the links awaiting it (null = none; an
  // empty request is ignored, so a non-null value always has at least one).
  destroying: LinkView[] | null;
  requestDestroy: (links: LinkView[]) => void;
  closeDestroy: () => void;
  // The bulk "Edit tags" dialog: the links awaiting it (null = closed; an empty
  // request is ignored, so a non-null value always has at least one).
  retagging: LinkView[] | null;
  requestRetag: (links: LinkView[]) => void;
  closeRetag: () => void;
  // The "Move to" picker: the links awaiting a destination (null = closed; an
  // empty request is ignored, so a non-null value always has at least one). The
  // CALLER decides the targets — the toolbar filters trashed links out, the row
  // menu never offers the item in Trash — so the surface moves what it's given.
  moving: LinkView[] | null;
  requestMove: (links: LinkView[]) => void;
  closeMove: () => void;
  // The `md` breakpoint, live. See the header for why it lives here.
  wide: boolean;
  // Bulk-edit mode: the topbar toggles it, rows toggle selection while it's on,
  // the BulkEditToolbar acts on the selection. Exiting clears the selection.
  bulkEditing: boolean;
  enterBulkEdit: () => void;
  exitBulkEdit: () => void;
  // Row snapshots keyed by `link.path` (the row key). Snapshots may go stale
  // under a held-back sync, which is fine: the mutations re-read the current
  // blob before acting (see useLinkMutations.update/destroy).
  selectedLinks: ReadonlyMap<string, LinkView>;
  toggleSelected: (link: LinkView) => void;
  // Shift-click range: select every row between the last-toggled anchor and
  // `link` (inclusive) within the currently displayed order `orderedLinks`,
  // adding them to the selection. Falls back to a plain toggle when there's no
  // usable anchor (first click, or the anchor scrolled out of the list). The
  // anchor stays put so repeated shift-clicks re-extend from the same origin.
  selectRange: (link: LinkView, orderedLinks: readonly LinkView[]) => void;
  // Replace the selection with the given rows / clear it without leaving
  // bulk-edit mode — the two sides of the toolbar's Select-all checkbox.
  selectAll: (links: LinkView[]) => void;
  clearSelected: () => void;
  // The table is the chosen layout and the account has it, but the pane is too
  // narrow for it, so the list is rendering (resolve-layout.ts). Main reports
  // it; View options says so, or picking Table there would look like it did
  // nothing (view-options-popover.tsx).
  tableTooNarrow: boolean;
  setTableTooNarrow: (tooNarrow: boolean) => void;
}

const LinksViewStateContext = createContext<LinksViewStateValue | null>(null);

export function LinksViewStateProvider({ children }: { children: React.ReactNode }) {
  const [scrolled, setScrolled] = useState(false);
  const [tableTooNarrow, setTableTooNarrow] = useState(false);
  const [openMenus, setOpenMenus] = useState(0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [preSearch, setPreSearch] = useState<SimpleSelection | null>(null);
  const [editing, setEditing] = useState<LinkEditRequest | null>(null);
  const [destroying, setDestroying] = useState<LinkView[] | null>(null);
  const [retagging, setRetagging] = useState<LinkView[] | null>(null);
  const [moving, setMoving] = useState<LinkView[] | null>(null);
  const [bulkEditing, setBulkEditing] = useState(false);
  const [selectedLinks, setSelectedLinks] = useState<ReadonlyMap<string, LinkView>>(new Map());
  // The `link.path` a shift-click range extends FROM — the last row toggled on
  // its own. A ref (not state): it only feeds the next selectRange call, never
  // renders. Kept in sync by toggleSelected; reset whenever the selection is
  // replaced wholesale (selectAll / clearSelected / exitBulkEdit).
  const anchorPathRef = useRef<string | null>(null);

  const setMenuOpen = useCallback((open: boolean) => {
    setOpenMenus((n) => Math.max(0, n + (open ? 1 : -1)));
  }, []);

  const openEditor = useCallback((link: LinkView, focus?: 'tags' | 'note') => {
    setEditing({ link, focus });
  }, []);
  const closeEditor = useCallback(() => setEditing(null), []);

  const requestDestroy = useCallback((links: LinkView[]) => {
    if (links.length > 0) setDestroying(links);
  }, []);
  const closeDestroy = useCallback(() => setDestroying(null), []);

  const requestRetag = useCallback((links: LinkView[]) => {
    if (links.length > 0) setRetagging(links);
  }, []);
  const closeRetag = useCallback(() => setRetagging(null), []);

  const requestMove = useCallback((links: LinkView[]) => {
    if (links.length > 0) setMoving(links);
  }, []);
  const closeMove = useCallback(() => setMoving(null), []);

  const wide = useMediaQuery(MD_QUERY);

  const enterBulkEdit = useCallback(() => setBulkEditing(true), []);
  const exitBulkEdit = useCallback(() => {
    setBulkEditing(false);
    setSelectedLinks(new Map());
    anchorPathRef.current = null;
  }, []);
  const toggleSelected = useCallback((link: LinkView) => {
    anchorPathRef.current = link.path;
    setSelectedLinks((prev) => {
      const next = new Map(prev);
      if (next.has(link.path)) next.delete(link.path);
      else next.set(link.path, link);
      return next;
    });
  }, []);
  const selectRange = useCallback(
    (link: LinkView, orderedLinks: readonly LinkView[]) => {
      const anchorPath = anchorPathRef.current;
      const targetIndex = orderedLinks.findIndex((l) => l.path === link.path);
      const anchorIndex =
        anchorPath === null ? -1 : orderedLinks.findIndex((l) => l.path === anchorPath);
      // No usable anchor (or either endpoint scrolled out of the current list):
      // fall back to a plain toggle, which also (re)sets the anchor.
      if (anchorIndex === -1 || targetIndex === -1) {
        toggleSelected(link);
        return;
      }
      const [lo, hi] =
        anchorIndex <= targetIndex ? [anchorIndex, targetIndex] : [targetIndex, anchorIndex];
      setSelectedLinks((prev) => {
        const next = new Map(prev);
        for (let i = lo; i <= hi; i++) next.set(orderedLinks[i].path, orderedLinks[i]);
        return next;
      });
    },
    [toggleSelected],
  );
  const selectAll = useCallback((links: LinkView[]) => {
    setSelectedLinks(new Map(links.map((link) => [link.path, link])));
    anchorPathRef.current = null;
  }, []);
  const clearSelected = useCallback(() => {
    setSelectedLinks(new Map());
    anchorPathRef.current = null;
  }, []);

  // A list locked: drop its links from the selection, and close any dialog that
  // holds one. ⚠ DURING RENDER, not in an effect — React re-renders before it
  // commits, so no commit shows "3 selected" over rows that are gone, with a Move
  // to beside it that would take them out of the locked list. Dropped for good,
  // not filtered: unlocking must not bring back a selection nobody can remember
  // making. A dialog closes whole rather than losing some of its links, because a
  // confirmation must not change what it confirms while it is being read. The editor is
  // the one that stays, hidden: it alone holds typing (`editorHidden`).
  const { lockedListIds } = useLocks();
  const [prunedFor, setPrunedFor] = useState(lockedListIds);
  if (prunedFor !== lockedListIds) {
    setPrunedFor(lockedListIds);
    const locked = (link: LinkView) => lockedListIds.has(link.listId);
    const kept = [...selectedLinks].filter(([, link]) => !locked(link));
    if (kept.length < selectedLinks.size) setSelectedLinks(new Map(kept));
    if (destroying?.some(locked)) setDestroying(null);
    if (retagging?.some(locked)) setRetagging(null);
    if (moving?.some(locked)) setMoving(null);
  }

  const editorHidden = editing !== null && lockedListIds.has(editing.link.listId);

  // Navigating to another view (sidebar click, back button, deep link) exits
  // bulk-edit mode — see the header comment. Keyed on the query's identity, the
  // same stable reference useLinks depends on. `selection` (the same hook's
  // lossy projection) feeds the derived `searchVisible` below.
  const { query, selection, setSimpleQuery } = useLinksPage();
  const searchVisible = searchOpen || selection.kind === 'none';
  const prevQueryRef = useRef(query);
  useEffect(() => {
    if (prevQueryRef.current === query) return;
    prevQueryRef.current = query;
    exitBulkEdit();
  }, [query, exitBulkEdit]);

  // Remember every non-search view as it passes, so leaving a search can return
  // to one. `selection` is memoized on `query` (page-provider), so this runs on
  // navigation, not on render.
  useEffect(() => {
    if (selection.kind === 'none') return;
    setPreSearch(selection);
  }, [selection]);

  // Every exit from a committed search, in one place — see `restorePreSearch`.
  const restorePreSearch = useCallback(() => {
    if (selection.kind !== 'none') return;
    setSimpleQuery(preSearch ?? HOME_SELECTION);
  }, [selection, preSearch, setSimpleQuery]);

  const value = useMemo<LinksViewStateValue>(
    () => ({
      engaged:
        scrolled ||
        openMenus > 0 ||
        (editing !== null && !editorHidden) ||
        destroying !== null ||
        retagging !== null ||
        moving !== null ||
        bulkEditing,
      setScrolled,
      setMenuOpen,
      searchOpen,
      setSearchOpen,
      searchVisible,
      preSearch,
      restorePreSearch,
      editing,
      editorHidden,
      openEditor,
      closeEditor,
      destroying,
      requestDestroy,
      closeDestroy,
      retagging,
      requestRetag,
      closeRetag,
      moving,
      requestMove,
      closeMove,
      wide,
      bulkEditing,
      enterBulkEdit,
      exitBulkEdit,
      selectedLinks,
      toggleSelected,
      selectRange,
      selectAll,
      clearSelected,
      tableTooNarrow,
      setTableTooNarrow,
    }),
    [
      scrolled,
      openMenus,
      setMenuOpen,
      searchOpen,
      searchVisible,
      preSearch,
      restorePreSearch,
      editing,
      editorHidden,
      openEditor,
      closeEditor,
      destroying,
      requestDestroy,
      closeDestroy,
      retagging,
      requestRetag,
      closeRetag,
      moving,
      requestMove,
      closeMove,
      wide,
      bulkEditing,
      enterBulkEdit,
      exitBulkEdit,
      selectedLinks,
      toggleSelected,
      selectRange,
      selectAll,
      clearSelected,
      tableTooNarrow,
    ],
  );

  return <LinksViewStateContext.Provider value={value}>{children}</LinksViewStateContext.Provider>;
}

export function useLinksViewState(): LinksViewStateValue {
  const ctx = useContext(LinksViewStateContext);
  if (!ctx) {
    throw new Error('useLinksViewState must be used within a LinksViewStateProvider');
  }
  return ctx;
}

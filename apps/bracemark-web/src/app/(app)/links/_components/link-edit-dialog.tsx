'use client';

// The full link editor: a centered modal dialog covering exactly the
// user-authored `links/{id}.enc` fields — custom title, custom image, list,
// tags, note (docs/link-extraction.md "manual overrides"). One Save = one
// writeLink, one LWW unit; pinning is deliberately NOT here (a separate
// `pins/` entity, fully served by the row menu — a form that wrote two files
// would race two LWW points). It's a dialog, not a route: an edit session is
// ephemeral, private draft state, which the page-provider's URL doctrine keeps
// out of the URL (`/links/{id}` stays reserved for a future link DETAIL view).
//
// Rendered ONCE at the page level (Main, beside the pane rather than in it, so a locked
// list swapping the pane out leaves it mounted) and driven by the hoisted `editing`
// state in view-state-provider: rows are virtualized and repaint under sync, so
// a row-owned dialog could unmount mid-edit — the row menu only *requests* the
// edit. While open it holds `engaged`, so background sync results are staged
// rather than repainting the list under the modal.
//
// Title/image follow the override-wins model: the inputs edit `customTitle` /
// `customImageId`, the placeholders/preview fall back to the extracted values,
// and CLEARING an override (blank title / "Reset to preview") deletes the
// field so the display falls back to `extraction.title ?? host(url)` — revert
// is trivial because the discovered value was never destroyed.

import { Activity, useEffect, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { ImageOff, ImagePlus } from 'lucide-react';

import {
  extractedTitle,
  hostFromText,
  LINK_NOTE_MAX,
  LINK_TITLE_MAX,
  TRASH_ID,
} from '@stxapps/shared';
import {
  linkIdOf,
  type LinkPatch,
  type LinkView,
  readExtraction,
  readFileBytes,
  resizeImage,
  useLinkMutations,
  useObjectUrl,
  useUnsavedDraft,
} from '@stxapps/web-react';
import { ListSelect } from '@stxapps/web-ui/components/links/list-select';
import { TagsField } from '@stxapps/web-ui/components/links/tags-field';
import { Button } from '@stxapps/web-ui/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@stxapps/web-ui/components/ui/dialog';
import { Input } from '@stxapps/web-ui/components/ui/input';
import { Label } from '@stxapps/web-ui/components/ui/label';
import { Textarea } from '@stxapps/web-ui/components/ui/textarea';

import { useLinksViewState } from '../_contexts/view-state-provider';

import { type ImageDraft, useLinkEditDrafts } from '@/contexts/link-edit-drafts-provider';

export function LinkEditDialog() {
  const { editing, editorHidden, closeEditor } = useLinksViewState();
  // Closed = fully unmounted (no exit animation — deliberate), so the form below
  // initializes its draft from the link at every open; the key remounts it when
  // an open dialog is retargeted at another link.
  if (!editing) return null;
  // Hidden, not closed, while the link's list is locked: the title and note it shows are
  // what the lock covers, and the draft must survive a relock nobody asked for. <Activity>
  // hides the portaled dialog too, and lifts its focus trap and scroll lock with it
  // (docs/locks.md, _a relock hides, and gives back_).
  return (
    <Activity mode={editorHidden ? 'hidden' : 'visible'}>
      <LinkEditForm
        key={editing.link.path}
        link={editing.link}
        focus={editing.focus}
        onClose={closeEditor}
      />
    </Activity>
  );
}

// Order-sensitive equality is fine here: the draft starts FROM link.tagIds, so
// any reordering means the user removed and re-added — a real edit either way.
function sameIds(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function LinkEditForm({
  link,
  focus,
  onClose,
}: {
  link: LinkView;
  focus?: 'tags' | 'note';
  onClose: () => void;
}) {
  const { update, saveCustomImage } = useLinkMutations();

  // The extraction supplies the fallbacks the overrides sit above: the
  // placeholder title and the image shown after "Reset to preview". Live, so
  // a backfill landing mid-edit updates them.
  const id = linkIdOf(link);
  const extraction = useLiveQuery(() => readExtraction(id), [id]);
  const previewTitle = extractedTitle(link.url, extraction);

  // Draft state, snapshotted from the row at open (this component mounts per
  // open — see LinkEditDialog). Title/note hold the OVERRIDE/typed value, not
  // the resolved display value: blank title = "no override". A field the user left unsaved
  // last time, in an editor that went away under them, starts from what they had.
  const drafts = useLinkEditDrafts();
  const [left] = useState(() => drafts.get(link.path));
  const [title, setTitle] = useState(left?.title ?? link.customTitle ?? '');
  const [listId, setListId] = useState(left?.listId ?? link.listId);
  const [tagIds, setTagIds] = useState<string[]>(left?.tagIds ?? link.tagIds);
  const [note, setNote] = useState(left?.note ?? link.note ?? '');
  const [image, setImage] = useState<ImageDraft>(left?.image ?? { kind: 'keep' });
  const [saving, setSaving] = useState(false);
  // Set when the last Save threw. Cleared by the next press, so a retry that
  // lands closes the dialog with nothing left over.
  const [saveFailed, setSaveFailed] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Where focus lands on open. Radix would otherwise focus the first focusable
  // (the title input) and override any per-field autoFocus, so we drive it
  // ourselves from the dialog's onOpenAutoFocus (below) via these refs.
  const titleRef = useRef<HTMLInputElement>(null);
  const tagsRef = useRef<HTMLDivElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  // The stored image the preview shows when no fresh pick is pending: the
  // override-wins resolution, except 'clear' previews the post-clear fallback
  // (the extracted image, or nothing). Local bytes only (readFileBytes) — a blob
  // this device hasn't materialized just shows the empty hint.
  const storedImageId =
    image.kind === 'clear' ? extraction?.imageId : (link.customImageId ?? extraction?.imageId);
  const storedBytes = useLiveQuery(
    () => (storedImageId ? readFileBytes(storedImageId) : Promise.resolve(undefined)),
    [storedImageId],
  );
  const storedUrl = useObjectUrl(storedBytes);
  // The draft holds the picked bytes and never a URL: a relock hides this form and gives
  // it back (below), and a URL kept in state would come back already revoked.
  const pickedUrl = useObjectUrl(image.kind === 'pick' ? image.bytes : undefined);
  const previewUrl = image.kind === 'pick' ? pickedUrl : storedUrl;

  const onPickImage = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Allow re-picking the same file after a clear: the input's value is
    // consumed here so the next change always fires.
    e.target.value = '';
    if (!file) return;
    // Cap dimensions at pick time (the client-thumbnailing step — see
    // resize-image.ts / docs/editors.md) so the draft holds exactly the bytes
    // that will be stored and the preview reflects them, not a full-size original
    // kept in state. resizeImage returns the input untouched when it's already
    // within the cap and never throws, so a pick can't be rejected. saveCustomImage
    // resizes again on Save — a no-op on these already-capped bytes, kept as the
    // backstop for any other caller.
    const bytes = await resizeImage(new Uint8Array(await file.arrayBuffer()));
    // Preview from the resized bytes, not the file, so what the user sees is what
    // gets stored.
    setImage({ kind: 'pick', bytes });
  };

  // Does closing now lose anything? Mirrors the field-by-field comparison
  // onSubmit uses to build its patch, so "dirty" means exactly "Save would
  // write something". Image dirt tracks the patch rule too: a fresh pick always
  // counts, but clearing when there was no override is a no-op, not a change.
  const imageDirty =
    image.kind === 'pick' || (image.kind === 'clear' && Boolean(link.customImageId));
  const titleDirty = title.trim() !== (link.customTitle ?? '');
  const listDirty = listId !== link.listId;
  const tagsDirty = !sameIds(tagIds, link.tagIds);
  const noteDirty = note.trim() !== (link.note ?? '');
  const isDirty = titleDirty || listDirty || tagsDirty || noteDirty || imageDirty;
  // Also reported page-wide, so the "updated, reload" pill asks before a reload
  // would discard it (docs/offline-mode.md, _update policy_).
  useUnsavedDraft(isDirty);

  // Kept as it is typed, not on the way out: an unmount can't tell being left from being
  // finished. Save and the deliberate closes are what finish it (`finish`).
  useEffect(() => {
    if (!isDirty) {
      drafts.delete(link.path);
      return;
    }
    drafts.set(link.path, {
      ...(titleDirty && { title }),
      ...(listDirty && { listId }),
      ...(tagsDirty && { tagIds }),
      ...(noteDirty && { note }),
      ...(imageDirty && { image }),
    });
  }, [
    drafts,
    link.path,
    isDirty,
    titleDirty,
    title,
    listDirty,
    listId,
    tagsDirty,
    tagIds,
    noteDirty,
    note,
    imageDirty,
    image,
  ]);
  const finish = () => {
    drafts.delete(link.path);
    onClose();
  };

  const onSubmit = async (e: React.SubmitEvent) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setSaveFailed(false);
    try {
      // Minimal patch: only what actually changed, so an untouched Save is a
      // no-op (no write, no updatedAt bump reordering the date-modified sort).
      // A cleared field is an EXPLICIT undefined — writeLink drops the key, the
      // display falls back (the trivial-revert property).
      const patch: LinkPatch = {};
      const trimmedTitle = title.trim();
      if (trimmedTitle !== (link.customTitle ?? '')) {
        patch.customTitle = trimmedTitle === '' ? undefined : trimmedTitle;
      }
      if (listId !== link.listId) patch.listId = listId;
      if (!sameIds(tagIds, link.tagIds)) patch.tagIds = tagIds;
      const trimmedNote = note.trim();
      if (trimmedNote !== (link.note ?? '')) {
        patch.note = trimmedNote === '' ? undefined : trimmedNote;
      }

      // Content-before-metadata: the new `files/` blob lands before the link
      // references it. The replaced one is `update`'s to reclaim, read off the
      // record it re-reads — not off this snapshot, which another device may
      // have changed while the dialog was open.
      if (image.kind === 'pick') {
        patch.customImageId = await saveCustomImage(image.bytes);
      } else if (image.kind === 'clear' && link.customImageId) {
        patch.customImageId = undefined;
      }

      if (Object.keys(patch).length > 0) await update(link, patch);
      finish();
    } catch {
      // A write that threw — the local database closed under a newer build
      // (docs/offline-mode.md, _version skew_, where the banner says why), or
      // storage refusing it. The dialog stays open with the draft intact, and
      // says so: before this, the rejection escaped the handler unhandled and
      // the button simply went back to Save (docs/e2e.md, _uncaught exceptions
      // and console errors_). Twin: bracemark-expo `link-edit-panel.tsx`.
      setSaveFailed(true);
    } finally {
      setSaving(false);
    }
  };

  return (
    // Guard only the ACCIDENTAL close vectors — a backdrop click and Escape are
    // the strays. When there are unsaved changes, swallow those so a misplaced
    // click can't drop a typed note or picked image; the user must then reach for
    // Save or one of the two deliberate doors, which call `finish` directly and
    // bypass this — the Cancel button below, and the corner X via DialogContent's
    // `onClose`. A deliberate discard stays one click, from either.
    <Dialog open onOpenChange={(open) => !open && !isDirty && onClose()}>
      {/* Scroll the fields region (below) rather than the whole dialog, so the
          header and Save/Cancel footer stay pinned when the form (image preview
          + tags + note) outgrows a short screen. The CAP that region shrinks
          against is DialogContent's own `max-h-(--dialog-max-h)`; this used to
          spell its own `max-h-[calc(100dvh-2rem)]` here, which was both a
          duplicate and wrong — a 1rem half-gutter against a ~59px top inset put
          the title under the dynamic island in an installed PWA
          (docs/safe-area.md, _popups & dialogs_). `flex flex-col` overrides the
          base `grid` purely so the region below can be a `min-h-0 flex-1` row. */}
      <DialogContent
        className="flex flex-col"
        onClose={finish}
        // Radix's default open-autofocus grabs the first focusable — the title
        // input — so "Edit note"/"Edit tags" would still land on title. Take
        // over: focus the field the opener asked for. The tags trigger rings
        // itself off its own focus state (see TagsField), so a plain focus() is
        // enough for all three.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          if (focus === 'note') noteRef.current?.focus();
          else if (focus === 'tags') tagsRef.current?.focus();
          else titleRef.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Edit link</DialogTitle>
          <DialogDescription className="truncate">{link.url}</DialogDescription>
          {/* Said, because Save writes the whole draft: someone back to add a tag would
              otherwise save an old note with it. In the pinned header, so opening on the
              tags or the note doesn't scroll it away. */}
          {left && isDirty && (
            <p role="status" className="text-xs text-pretty text-muted-foreground">
              These are your unsaved changes from before. Cancel discards them.
            </p>
          )}
        </DialogHeader>

        {/* `gap-6`, the step between the dialog's three REGIONS — header, body,
            footer. The `<form>` is plumbing (the submit button has to sit inside
            it), not a region of its own, so it carries DialogContent's own gap
            rather than a smaller one; the body below keeps the 16 between its
            fields and 6 inside each. */}
        <form className="flex min-h-0 flex-1 flex-col gap-6" onSubmit={onSubmit} noValidate>
          {/* The scrollable body. overflow-y-auto clips at the border box on
              every side, so the -m-1 p-1 pair gives the 3px focus rings room
              (the note textarea's would otherwise be cut off at the bottom)
              while the negative margin keeps the layout where it was. */}
          <div className="-m-1 flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-1">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="edit-title" density="dense">
                Title
              </Label>
              <Input
                ref={titleRef}
                id="edit-title"
                autoCapitalize="sentences"
                autoCorrect="on"
                spellCheck
                maxLength={LINK_TITLE_MAX}
                placeholder={previewTitle ?? hostFromText(link.url)}
                value={title}
                onChange={(e) => setTitle(e.target.value)}
              />
              {/* The placeholder isn't selectable, so someone who wants to tweak
                  just part of the extracted title has no seed to edit. Offer one
                  ONLY while the field is blank (no override yet) and a real
                  extracted title exists — seeding host(url) isn't worth editing,
                  and once there's content this affordance can't clobber it.
                  Note: seeding turns the live fallback into a frozen override,
                  which is exactly what editing the title means. */}
              <div className="flex items-baseline justify-between gap-2">
                <p className="text-xs text-muted-foreground">
                  Leave blank to use the page’s own title.
                </p>
                {title.trim() === '' && previewTitle && (
                  <button
                    type="button"
                    className="shrink-0 text-xs text-primary underline-offset-2 hover:underline"
                    onClick={() => setTitle(previewTitle)}
                  >
                    Edit it instead
                  </button>
                )}
              </div>
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="edit-list" density="dense">
                List
              </Label>
              {/* No Trash target: trashing is the menu's Remove, never a "move".
                  Locked/hidden lists stay pickable — hiding only declutters the
                  sidebar, it never blocks filing into a list you know exists. */}
              <ListSelect
                id="edit-list"
                value={listId}
                onValueChange={setListId}
                excludeIds={[TRASH_ID]}
                allowCreate
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="edit-tag" density="dense">
                Tags
              </Label>
              <TagsField ref={tagsRef} id="edit-tag" value={tagIds} onChange={setTagIds} />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="edit-note" density="dense">
                Note
              </Label>
              {/* The row menu's "Edit note" lands here (focus === 'note'): the
                  note has no read-only surface — the layouts are fixed-height, so
                  a row can only badge it — and at LINK_NOTE_MAX a textarea reads
                  as well as any viewer would, with the edit already in hand.
                  Focusing also scrolls it into view. */}
              <Textarea
                ref={noteRef}
                id="edit-note"
                maxLength={LINK_NOTE_MAX}
                placeholder="Optional note"
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              {/* "Preview image": the field's name in View options, Appearance and
                  the help pages (appearance-copy.ts, CARD_IMAGE_COPY) — the image
                  chosen here IS the link's preview image, shown on its card and
                  its list row. */}
              <Label htmlFor="edit-image" density="dense">
                Preview image
              </Label>
              {/* The card banner's exact shape (`aspect-12/7`, card-layout.tsx),
                  so the preview crops what the card will crop. It didn't before:
                  with only `max-h-40` the box took the IMAGE's aspect and
                  object-cover was inert for anything landscape, so the field
                  resized per image and cropped only portraits. The list layout's
                  thumb is 8:5, close enough that the card — the one surface
                  showing the image large — is the crop worth previewing.

                  LAST field, and full width because of it. This sat between
                  Title and List, capped at `max-w-80` (320px → 187 tall),
                  because a full-width 12:7 preview is 233 in the dialog's 400px
                  body and crowded List/Tags/Note out of a region that already
                  scrolls. Nothing follows it now, so height costs only a scroll
                  taken by someone who came for the image — and dropping the cap
                  also drops the ~80px of dead space that sat beside it, which
                  the buttons couldn't fill without taking the preview down to
                  ~212 wide, too small for the one thing this field exists to
                  show. The buttons stay BELOW, so label, preview and buttons
                  share the form's single left edge, which is what makes three
                  elements read as one field, and the preview shares its right
                  edge with every input above it.

                  Order: title → list → tags → note → image. The middle three
                  are exactly what the create surfaces collect, in the same order
                  (docs/editors.md, "the editing surfaces"), so the two fields
                  only a full edit has book-end that run instead of splitting it,
                  and the rarely-overridden one sits past the fields edited on
                  every visit — the trip the row menu's "Edit note" exists to
                  skip went past this preview.

                  The slot keeps its size with NO image, which is not cosmetic:
                  the two buttons below would otherwise move under the pointer —
                  up when "Reset to preview" clears to nothing, down when
                  `storedUrl` (a LIVE read) materializes bytes mid-edit. Being
                  last retired its other reason, that a growing field shoved the
                  note out from under someone typing in it. Dashed, so an empty slot doesn't
                  read as content. The copy avoids "no preview image": an
                  image-less card is not blank (LinkPreviewImage's `panel`
                  fallback paints the host's hue), and this state also covers a
                  blob this device simply hasn't materialized. */}
              {previewUrl ? (
                <img
                  src={previewUrl}
                  alt=""
                  className="aspect-12/7 w-full rounded-md border border-border object-cover"
                />
              ) : (
                <div className="flex aspect-12/7 w-full items-center justify-center rounded-md border border-dashed border-border bg-muted/40 px-3">
                  <p className="text-center text-xs text-muted-foreground">
                    No preview image &mdash; cards show a colored panel.
                  </p>
                </div>
              )}
              {/* `flex-wrap`, because the pair doesn't fit side by side in the
                  body of a narrow phone's dialog, and neither button can give:
                  Button is `shrink-0 whitespace-nowrap`. Unwrapped, the excess
                  became a horizontal scrollbar on the whole form — the scroller
                  above is `overflow-y-auto`, which makes `overflow-x` compute
                  to `auto` too. Wrapped rather than stacked at a breakpoint:
                  the fit depends on the labels and the text size, not on a
                  viewport width, and both buttons carry a leading icon behind
                  the same `pl-2`, so on two lines the icons and labels still
                  share an edge. */}
              <div className="flex flex-wrap gap-1.5">
                <input
                  ref={fileInputRef}
                  id="edit-image"
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => void onPickImage(e)}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => fileInputRef.current?.click()}
                >
                  <ImagePlus data-icon="inline-start" className="size-4" />
                  Choose image
                </Button>
                {(image.kind === 'pick' || (image.kind === 'keep' && link.customImageId)) && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => setImage({ kind: 'clear' })}
                  >
                    <ImageOff data-icon="inline-start" className="size-4" />
                    Reset to preview
                  </Button>
                )}
              </div>
            </div>
          </div>

          {/* A right-aligned row at EVERY width, overriding DialogFooter's
              stacked default below `sm` (full-width Save over full-width
              Cancel). That default is the confirmation shape, where the buttons
              are the dialog; on an editor it spends a second row of a pinned
              footer against a capped, scrolling body, sizes a ghost Cancel to
              match Save, and made this the one link editor whose footer
              differed from its add twin's (docs/editors.md, _the editing
              surfaces_). */}
          <DialogFooter className="flex-row items-center justify-end">
            {/* In the pinned footer, beside the button that failed — the body
                scrolls, and a message at its end could mount out of sight.
                `role="alert"` so a press that fails is announced
                (docs/accessibility.md, _the one rule_). */}
            {saveFailed && (
              <p role="alert" className="mr-auto min-w-0 text-xs text-pretty text-destructive">
                Could not save your changes. Please try again.
              </p>
            )}
            <Button type="button" variant="ghost" size="sm" onClick={finish}>
              Cancel
            </Button>
            <Button type="submit" variant="default" size="sm" disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

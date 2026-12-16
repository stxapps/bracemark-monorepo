// The editable-table kit: the parts the Lists and Tags sections share — the RN
// port of bracemark-web's `(app)/settings/_components/table-kit.tsx`, component
// for component.
//
// WHY THIS EXISTS — the same argument settings-kit.tsx makes, one level down.
// settings-kit is the design system for a settings SECTION (the pane, the
// headings, the bordered row, the notice). Lists and Tags are not that shape:
// they are editable tables, and the two of them had a byte-identical create row,
// rename field, sort menu and error runner typed out twice. That is not
// "self-contained by design", it is two copies drifting.
//
// What belongs here is what both tables have in common. What does NOT is
// everything the two tables genuinely disagree about: Lists nests (depth,
// projection, "Move to", locks), Tags is flat — those stay in their sections,
// where the disagreement is the point. The rule of thumb: if a change to one
// table should obviously happen to the other, it lives here.
//
// This file grew out of `rows.tsx`, which held only CreateRow. What used to live
// beside it — `ActionRow` and `BackLink` — moved into settings-kit.tsx as
// `SettingsRow` (its drill-down shape) and `SettingsBackLink`; they were the same
// two shapes the kit had to declare anyway. The drag handle stays in
// drag-sort.tsx, with the layer it belongs to. Pure ordering (`sortedByName`,
// `SortDir`) is neither platform's business and lives in `@stxapps/shared`
// (sync/sort.ts), one copy for all four tables.

import { type ComponentRef, type RefObject, useMemo, useRef, useState } from 'react';
import { ScrollView, TextInput, View } from 'react-native';
import { ArrowDownAZ, ArrowDownZA, ArrowUpDown, Check, Plus, X } from 'lucide-react-native';

import type { SortDir } from '@stxapps/shared';

import { ErrorText } from '../../components/error-text';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../../components/ui/alert-dialog';
import { Button } from '../../components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import { Icon } from '../../components/ui/icon';
import { Input } from '../../components/ui/input';
import { ScrollClaim } from '../../components/ui/scroll-claim';
import { Text } from '../../components/ui/text';

// One error slot plus the two ways these tables fire a mutation at it. Both
// clear the slot first, so the notice always describes the latest attempt.
//
// The asymmetry in what they take is deliberate: `run` takes the promise (the
// mutation is already in flight and the row shows its optimistic result), while
// `runAwait` takes a THUNK so that a synchronous throw out of the mutation call
// itself lands in the same catch — which is what the create path's hand-written
// try/catch did before it moved here.
export function useOpRunner() {
  const [error, setError] = useState<string | null>(null);

  // Fire-and-forget: surface a failure in the notice, that's all.
  const run = (op: Promise<unknown>) => {
    setError(null);
    void op.catch((e: unknown) => setError(message(e)));
  };

  // Awaited: CreateRow clears its field only on success, so this re-throws after
  // recording the message, which keeps the typed value for a retry.
  const runAwait = async <T,>(op: () => Promise<T>): Promise<T> => {
    setError(null);
    try {
      return await op();
    } catch (e) {
      setError(message(e));
      throw e;
    }
  };

  return { error, run, runAwait };
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// A row's Delete: check first, then raise DestroyConfirm with the refusal or the
// confirm — never the runner's notice, which sits above the table and so a
// screen away from a row deep in it, in a page ScrollView that nothing scrolls
// back up. Web's peer carries the full argument. The request is an ID, settled
// before anything mounts; `latest` drops a check a newer request or a close has
// overtaken.
export function useDestroyRequest<T extends { id: string }>(
  blocker: (item: T) => Promise<string | null>,
) {
  const [destroyRequest, setDestroyRequest] = useState<{
    id: string;
    blocker: string | null;
  } | null>(null);
  const latest = useRef(0);

  const requestDestroy = (item: T) => {
    const token = ++latest.current;
    const settle = (reason: string | null) => {
      if (token === latest.current) setDestroyRequest({ id: item.id, blocker: reason });
    };
    blocker(item).then(settle, (e: unknown) => settle(message(e)));
  };
  const closeDestroy = () => {
    latest.current++;
    setDestroyRequest(null);
  };

  return { destroyRequest, requestDestroy, closeDestroy };
}

// The two faces of a row's Delete — blocked (the refusal and an OK) or clear (a
// destructive confirm that stays up until destroy resolves, since destroy
// re-checks and a late refusal lands here as an ErrorText). Web's peer is the
// canonical doc. Two mechanical divergences, both LinkDestroyConfirm's
// (features/links/link-destroy-confirm.tsx), which also carries the scroller's
// reasoning — an item NAME is interpolated, and names are unbounded:
//
//   - the confirm is a plain destructive Button, not AlertDialogAction — the
//     rn-primitives Action closes the root before its press handler runs;
//   - the header is left-aligned by ui/alert-dialog's own TextClassContext, so
//     no override is needed.
export function DestroyConfirm({
  noun,
  blocker,
  description,
  onDestroy,
  onClose,
}: {
  noun: string;
  // useDestroyRequest's verdict: the refusal to show, or null to ask to confirm.
  blocker: string | null;
  // The confirm's body — what goes, and that it can't come back.
  description: string;
  onDestroy: () => Promise<void>;
  onClose: () => void;
}) {
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onConfirm = async () => {
    if (deleting) return;
    setDeleting(true);
    setError(null);
    try {
      await onDestroy();
      onClose();
    } catch (e) {
      setError(message(e));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <AlertDialog open onOpenChange={(open) => !open && !deleting && onClose()}>
      <AlertDialogContent>
        {/* `shrink grow-0`, both halves, for LinkDestroyConfirm's reasons — the
            same unbounded name in the same alert dialog. `grow-0` is the one
            that is easy to drop: a ScrollView's own `flexGrow: 1` fills the
            content's `max-h-full` cap, and a "Delete list?" confirm rendered
            full screen with the buttons a thumb's travel from its message. */}
        <ScrollView className="shrink grow-0" nestedScrollEnabled>
          {/* ScrollClaim: LinkDestroyConfirm's reason. */}
          <ScrollClaim className="gap-3">
            <AlertDialogHeader>
              <AlertDialogTitle>
                {blocker ? `Can’t delete this ${noun}` : `Delete ${noun}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>{blocker ?? description}</AlertDialogDescription>
            </AlertDialogHeader>
            {error && <ErrorText>{error}</ErrorText>}
          </ScrollClaim>
        </ScrollView>
        <AlertDialogFooter>
          {blocker ? (
            <AlertDialogCancel>
              <Text>OK</Text>
            </AlertDialogCancel>
          ) : (
            <>
              <AlertDialogCancel disabled={deleting}>
                <Text>Cancel</Text>
              </AlertDialogCancel>
              <Button variant="destructive" disabled={deleting} onPress={() => void onConfirm()}>
                <Text>{deleting ? 'Deleting…' : 'Delete'}</Text>
              </Button>
            </>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

// The create-an-item row pinned at the top of the table. The plus focuses the
// field — which is what starts an item, and raises the keyboard — and turns into
// a cancel once the field is active (focused or non-empty); a confirm (check)
// appears on the right. Confirming hands the name to onCreate (both sections
// prepend into the root group at rank 0).
//
// `noun` is the singular ("list", "tag") and drives every label, so the two
// tables cannot end up describing the same control differently.
export function CreateRow({
  noun,
  maxLength,
  onCreate,
}: {
  noun: string;
  // The writer's name cap (LIST_NAME_MAX / TAG_NAME_MAX), so the field stops
  // where the mutation would cut. RenameField has none: an over-long name stored
  // before the cap stays whole until it is edited, and the mutation cuts that.
  maxLength: number;
  onCreate: (name: string) => Promise<unknown>;
}) {
  const [value, setValue] = useState('');
  const [focused, setFocused] = useState(false);
  const active = focused || value !== '';
  const inputRef = useRef<ComponentRef<typeof TextInput> | null>(null);

  // Blur as well as clear, which also drops the keyboard: the settings ScrollView
  // is keyboardShouldPersistTaps="handled" (scroll-host.tsx), so a tap on the
  // cancel button reaches it with the field still focused and the keyboard still
  // up. Leaving it that way desyncs native focus from `focused` — and the next tap
  // on the (now) plus would focus() an already-focused field, firing no focus
  // event, so `active` would never come back and the button would be dead again.
  const reset = () => {
    setValue('');
    setFocused(false);
    inputRef.current?.blur();
  };
  const confirm = async () => {
    if (value.trim() === '') return reset();
    try {
      await onCreate(value);
      // Keep focus for the next name — this is the one path that clears the field
      // without ending the edit, so it must not go through reset().
      setValue('');
    } catch {
      // Keep the typed value for a retry; onCreate already surfaced the error.
    }
  };

  return (
    <View className="flex-row items-center gap-1 border-b border-border px-1 py-1.5">
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={active ? 'Cancel' : `New ${noun}`}
        // Whichever icon is showing, do what it says: cancel, or start an item by
        // focusing the field (which raises the keyboard and flips `active`, so
        // this button becomes the cancel). No mousedown/click split to worry
        // about as on web — a tap that blurs the field has already re-rendered
        // the icon to Plus by the time onPress lands, so the two agree.
        onPress={() => {
          if (active) reset();
          else inputRef.current?.focus();
        }}
      >
        <Icon as={active ? X : Plus} className="size-4 text-muted-foreground" />
      </Button>
      <Input
        ref={inputRef}
        value={value}
        placeholder={`New ${noun}`}
        aria-label={`New ${noun} name`}
        maxLength={maxLength}
        className="h-9 min-w-0 flex-1 border-transparent bg-transparent px-2 shadow-none"
        onChangeText={setValue}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        onSubmitEditing={() => void confirm()}
      />
      {active && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Create ${noun}`}
          onPress={() => void confirm()}
        >
          <Icon as={Check} className="size-4 text-muted-foreground" />
        </Button>
      )}
    </View>
  );
}

// Inline rename. Uncontrolled so typing never round-trips through the store;
// commits when editing ends (blur or return). `key` it by the stored name at the
// call site so an external rename (another device) refreshes the field.
//
// A COMMIT THAT DOESN'T LAND PUTS THE STORED NAME BACK, and the row lying is
// why. Uncontrolled means the field holds what was typed until something
// replaces it, and the call site's `key` is the STORED name — which a failed
// write never changes — so nothing remounts this and the row goes on showing a
// name no store holds, on every device, until the section is left and re-entered.
// The section's notice says so a screen away (`useOpRunner`), and that is the
// half of the problem a message cannot fix: the table itself has to stop
// asserting the rename happened. Two commits never land, and both revert here:
//
//   - a BLANK name — the mutations treat it as "no rename", not as an error, so
//     nothing throws and nothing would otherwise take the empty field back;
//   - a REJECTED write, which is the local store failing (every other throw in
//     `rename` is a state the UI prevents). `onRename` therefore returns the
//     promise — call sites pass `runAwait`, which records the message for the
//     notice AND re-throws, exactly as CreateRow keeps its typed value on
//     failure.
//
// The revert is a REMOUNT (the key below), not a write through the ref: RN has
// no `input.value = …` (the web twin's spelling), and `setNativeProps` is not a
// road to go down on Fabric for something a key already does. Editing has ended
// by the time either revert runs — `onEndEditing` fires on blur and on submit,
// and `blurOnSubmit` is the single-line default — so nothing here can steal a
// focus the user still has.
export function RenameField({
  name,
  label,
  onRename,
  inputRef,
}: {
  name: string;
  // The accessible name of the field itself — "List name", "Tag name". The
  // visible text is the value, so without this the field announces as unlabelled.
  label: string;
  // Resolves when the rename is stored, rejects when it isn't — the field reads
  // the rejection, never the message (the notice's job).
  onRename: (name: string) => Promise<unknown>;
  inputRef?: React.RefObject<ComponentRef<typeof TextInput> | null>;
}) {
  const [revision, setRevision] = useState(0);
  const revert = () => setRevision((r) => r + 1);

  return (
    <Input
      key={revision}
      ref={inputRef}
      defaultValue={name}
      aria-label={label}
      className="h-9 border-transparent bg-transparent px-2 shadow-none"
      onEndEditing={(e) => {
        if (e.nativeEvent.text.trim() === '') return revert();
        void onRename(e.nativeEvent.text).catch(revert);
      }}
    />
  );
}

// A row's handlers as one object whose functions never change identity, each
// calling the latest render's version. What lets a table's row be memoized: its
// handlers used to be fresh closures per row per render, so every render of the
// section — each frame of a progressive fill among them — re-rendered every row
// already on screen (lists-section.tsx, tags-section.tsx). The keys are read
// once, so pass the same set every render.
export function useStableActions<T extends { [K in keyof T]: (...args: never[]) => unknown }>(
  actions: T,
): T {
  const latest = useRef(actions);
  latest.current = actions;
  return useMemo(() => {
    const call =
      (key: string) =>
      (...args: unknown[]) =>
        ((latest.current as Record<string, unknown>)[key] as (...a: unknown[]) => unknown)(...args);
    return Object.fromEntries(
      Object.keys(latest.current).map((key) => [key, call(key)]),
    ) as unknown as T;
  }, []);
}

// The inline name field's focus pair, for a row that offers Rename in its kebab.
// Deferred by a beat: the menu closes on select, and focusing inside that
// teardown loses the focus to it. (Web's peer has the same problem and solves it
// with Radix's onCloseAutoFocus, which RN has no equivalent of.)
export function useRenameFocus(): {
  nameRef: RefObject<ComponentRef<typeof TextInput> | null>;
  focusName: () => void;
} {
  const nameRef = useRef<ComponentRef<typeof TextInput> | null>(null);
  const focusName = () => {
    setTimeout(() => nameRef.current?.focus(), 50);
  };
  return { nameRef, focusName };
}

// The table's sort toolbar, right-aligned above it. Sorts whatever group the
// caller decides — the whole table, or one row's children.
export function SortMenu({
  disabled,
  onSort,
}: {
  disabled?: boolean;
  onSort: (dir: SortDir) => void;
}) {
  return (
    <View className="-mb-1 flex-row justify-end">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {/* Quiet by WEIGHT, not by size or colour, and aligned by its label
              rather than its box — web's peer carries the full argument for both.
              `font-normal` sits on the LABEL here because the weight lives in
              buttonTextVariants' `text-sm font-medium`, not on the Pressable —
              the same split the "Advanced" disclosure makes in
              features/links/link-add-panel.tsx.

              `-mr-3` cancels the size variant's `px-3` exactly, as it does on
              web, so the word lands on the table's right border. The press
              background overhangs by those 12px into the pane's gutter — 12 of the
              16 on a phone, leaving 4px to the screen edge (tight, and the reason
              the inset and this margin have to be read together), 12 of the 24 on a
              tablet, where `md:` widens it. Which way the pull can grow is
              therefore a function of the phone inset; see settings-kit.tsx for why
              the pane steps, and lists-section.tsx's pane for what earns the narrow
              value. Web's peer lands on the same 4px, so the two platforms agree.
              The leading icon keeps the
              padding trim the Button derives from its children, so it stays 10px
              before the glyph and 12px after the word.

              `hitSlop={6}` lifts the `sm` box's 36 to 48, the chrome's plain value
              (docs/accessibility.md, _a 36dp box is not a 44pt target_). The
              half-gap rule is nowhere near binding: the pane's `gap-8` less the
              `-mb-1` leaves 28 to the table, and the nearest pressable inside it
              (CreateRow, past the border and its `py-1.5`) is ~35 down; above is
              the header's or the notice's text. Sideways the row holds nothing
              else, and slop past the screen edge on the right costs nothing. */}
          <Button variant="ghost" size="sm" disabled={disabled} className="-mr-3" hitSlop={6}>
            <Icon as={ArrowUpDown} className="size-4" />
            <Text className="font-normal">Sort</Text>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onPress={() => onSort('asc')}>
            <Icon as={ArrowDownAZ} className="size-4" />
            <Text>A → Z</Text>
          </DropdownMenuItem>
          <DropdownMenuItem onPress={() => onSort('desc')}>
            <Icon as={ArrowDownZA} className="size-4" />
            <Text>Z → A</Text>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}

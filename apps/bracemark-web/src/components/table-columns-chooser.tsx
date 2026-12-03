'use client';

// The table's column chooser (docs/link-layouts.md, _the table_): which columns
// show, and in what order. Rendered in three places, from this one component —
// under the Table radio in Settings → Appearance, in the links page's View options
// popover, and behind the table's own "+N hidden" header button — so they can't
// drift.
//
// The chosen columns come first, in their order, each with a Show checkbox, a
// drag grip, and Move up / Move down — the same drag-sort the Lists and Tags
// editors use (dnd-kit, a 5px activation distance so a click on the grip isn't a
// drag, and the sortable keyboard coordinates), and the same explicit buttons
// beside it, because a drag is no path at all for a keyboard or a screen reader
// (docs/accessibility.md). The columns not chosen follow, unchecked; checking one
// adds it at the end.
//
// THE TITLE LEADS THE LIST, FIXED (`TitleRow`). It is always the table's first
// column and can't be hidden or moved, and the list reads top to bottom as the
// table reads left to right — so without it the first row was really the second
// column, and nothing in the popover or the "+N" list said where the title went
// (only Appearance has room for the sentence). It is a STATIC row, not a disabled
// checked checkbox: dimmed reads as "unavailable now", and a screen reader hears
// "checkbox, checked, dimmed" with no reason (docs/accessibility.md, _a
// `disabled` button says nothing either_). Not in the Tab order — there is
// nothing to do with it — and outside the sortable items, so nothing drops above
// it.
//
// `onChange` takes the whole new order. The writer keeps any column entry a newer
// client wrote (mergeLayoutOptions).
//
// `grouped` is Settings → Appearance's frame, the same one the Card and List options
// wear there (layout-options-controls.tsx): a bordered `rounded-lg` panel of 48px
// rows inset `px-3`, hairlines between. The popover and the header's "+N" list stay
// bare, the popover being the frame. Rows without a grip — the title's and the
// unchosen ones — are indented by the grip's width (size-8 + gap-2) ON TOP of that
// inset, so every checkbox and label lines up down the panel.
//
// `hidden` is the table's own fit (fitTableColumns): chosen columns the window is
// too narrow for right now. They stay checked — the choice is kept, and comes back
// on a wider window — and are marked "Doesn't fit", or the header's "+N" opens a
// list where every row looks shown and nothing says which N.

import { useEffect, useRef } from 'react';
import {
  closestCenter,
  DndContext,
  type DragEndEvent,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';

import { TABLE_COLUMN_COPY } from '@stxapps/react';
import { arrayMove, TABLE_COLUMN_IDS, type TableColumnId } from '@stxapps/shared';
import { Button } from '@stxapps/web-ui/components/ui/button';
import { Checkbox } from '@stxapps/web-ui/components/ui/checkbox';
import { Label } from '@stxapps/web-ui/components/ui/label';
import { cn } from '@stxapps/web-ui/lib/utils';

import { DragGrip, useDropHold } from '@/app/(app)/settings/_components/table-kit';

// A move button's hit target: `after:` slop, which draws nothing — the Lists/Tags
// editors' TABLE_ROW_BUTTON_TARGET, fitted to this row: about 34 × 44 at any
// pointer, ONE PIXEL SHORT of the edges on purpose. That file's arithmetic is right
// (each value is one more than the slop it buys; measured there with
// elementFromPoint). But its rows have a 1px separator between neighbours' targets,
// and these don't: at the full reach — `-inset-y-[7px]`, `-inset-x-[2px]` — two
// targets met exactly at the row boundary and in the pair's 2px gap, and sub-pixel
// rounding at a 2× display gave the later-painted one a sliver of its neighbour's
// side (the row below's up button, and down over up). One pixel short leaves that
// sliver to neither, which never takes more than half the gap
// (docs/accessibility.md, _a web target on a touch screen_).
const MOVE_TARGET = 'relative after:absolute after:-inset-x-px after:-inset-y-[6px]';

// Named interfaces, not inline literals, for props: Next's TS plugin flags every
// callback in an inline literal in a 'use client' file as a would-be Server Action
// (docs/architecture.md, _client component props_).
interface ChosenRowProps {
  id: TableColumnId;
  idPrefix: string;
  isFirst: boolean;
  isLast: boolean;
  doesNotFit: boolean;
  onHide: () => void;
  onMove: (delta: -1 | 1) => void;
  className?: string;
}

function ChosenRow({
  id,
  idPrefix,
  isFirst,
  isLast,
  doesNotFit,
  onHide,
  onMove,
  className,
}: ChosenRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
  });
  const label = TABLE_COLUMN_COPY[id].label;
  const checkboxId = `${idPrefix}-column-${id}`;
  return (
    <li
      ref={setNodeRef}
      className={cn('flex min-h-11 items-center gap-2', className, isDragging && 'opacity-50')}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <DragGrip {...attributes} {...listeners} aria-label={`Drag ${label} to reorder`} />
      <Checkbox id={checkboxId} checked onCheckedChange={onHide} />
      {/* Inside the label, so the checkbox's accessible name carries it too. */}
      <Label htmlFor={checkboxId} className="min-w-0 flex-1 font-normal">
        {label}
        {/* The space keeps the accessible name two words ("Tags Doesn’t fit");
            the Label's flex gap does the visual spacing. */}
        {doesNotFit && (
          <>
            {' '}
            <span className="text-xs text-muted-foreground">Doesn’t fit</span>
          </>
        )}
      </Label>
      {/* Up and down as ONE stepper, 2px apart rather than the row's 8, so the
          pair reads as a unit. Each stays a 32px box, the grip's and every
          Lists/Tags row button's size, with an `after:` hit area (MOVE_TARGET)
          rather than a bigger box: a 36 or 40 pair outweighed the column name. */}
      <div className="flex shrink-0 items-center gap-0.5">
        <Button
          variant="ghost"
          size="icon-sm"
          className={MOVE_TARGET}
          aria-label={`Move ${label} up`}
          disabled={isFirst}
          onClick={() => onMove(-1)}
        >
          <ChevronUp className="size-4" />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          className={MOVE_TARGET}
          aria-label={`Move ${label} down`}
          disabled={isLast}
          onClick={() => onMove(1)}
        >
          <ChevronDown className="size-4" />
        </Button>
      </div>
    </li>
  );
}

// The fixed first row: a ✓ where the checkboxes are, "Title", and why it can't
// change — a grip-wide indent (size-8 + gap-2, the unchosen rows' `pl-10`) so the
// glyph and the label line up with the rows below. As the "Chosen columns" list's
// first item a screen reader hears "Title, Always first, 1 of N"; the ✓ is
// decoration, since the words already say it.
function TitleRow({ className }: { className?: string }) {
  return (
    <li className={cn('flex min-h-11 items-center gap-2', className)}>
      <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center">
        <Check className="size-3.5 text-muted-foreground" />
      </span>
      {/* "Title" is the table header's own word (table-layout.tsx). The space keeps
          the spoken name two words, like "Doesn’t fit" below. */}
      <span className="min-w-0 flex-1 text-sm">
        Title <span className="text-xs text-muted-foreground">Always first</span>
      </span>
    </li>
  );
}

interface TableColumnsChooserProps {
  columns: readonly TableColumnId[];
  // Return the write's promise where there is one: a rejected write lets the held
  // order go at once rather than at the hold's backstop (see `commit`).
  onChange: (columns: TableColumnId[]) => void | Promise<unknown>;
  idPrefix: string;
  // Chosen columns the table couldn't fit just now — see the header.
  hidden?: readonly TableColumnId[];
  // Settings → Appearance's frame — see the header.
  grouped?: boolean;
}

// What a new order is held against (table-kit's useDropHold): the ids in sequence.
const columnOrder = (columns: readonly TableColumnId[]) => columns.join(' ');

export function TableColumnsChooser({
  columns: liveColumns,
  onChange,
  idPrefix,
  hidden = [],
  grouped = false,
}: TableColumnsChooserProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  // EVERY change shows from the render it is made in, ahead of the write and the
  // live read that confirms it — the Lists/Tags editors' useDropHold, which says
  // why. Without it a drop eased the row back toward its old slot, jumped it 70px
  // when the new order arrived, and slid it home over ~200ms (measured per frame in
  // the View options popover). A move or a toggle goes through it too: they wait on
  // the same read, so they lagged a beat behind the press.
  const { shown: columns, hold } = useDropHold<readonly TableColumnId[]>(liveColumns, columnOrder);
  const commit = (next: TableColumnId[]) => hold(next, Promise.resolve(onChange(next)));
  const unchosen = TABLE_COLUMN_IDS.filter((id) => !columns.includes(id));

  // Checking or unchecking a column MOVES it between the two lists, which mounts
  // a new checkbox and drops the old one — and focus with it, to the page (or,
  // in a popover, out of it). So the toggled column's checkbox is focused again
  // once the new order renders. A move up/down keeps its element (keyed by id),
  // so only the toggles need this.
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    if (!refocus.current) return;
    document.getElementById(refocus.current)?.focus();
    refocus.current = null;
  }, [columns]);
  const toggle = (id: TableColumnId, next: TableColumnId[]) => {
    refocus.current = `${idPrefix}-column-${id}`;
    commit(next);
  };

  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (!over || active.id === over.id) return;
    const from = columns.indexOf(active.id as TableColumnId);
    const to = columns.indexOf(over.id as TableColumnId);
    if (from < 0 || to < 0) return;
    commit(arrayMove([...columns], from, to));
  };

  // The two row shapes: a grip row, and one indented to where the grip rows'
  // checkboxes start (40px bare; 12 + 40 inside the panel's `px-3`).
  const gripRow = grouped ? 'min-h-12 px-3' : undefined;
  const indentedRow = grouped ? 'min-h-12 pr-3 pl-13' : 'pl-10';
  const hairlines = grouped ? 'divide-y divide-border' : undefined;

  return (
    <div className={cn('flex flex-col', grouped && 'rounded-lg border border-border')}>
      <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
        <SortableContext items={[...columns]} strategy={verticalListSortingStrategy}>
          <ul aria-label="Chosen columns" className={hairlines}>
            <TitleRow className={indentedRow} />
            {columns.map((id, index) => (
              <ChosenRow
                key={id}
                className={gripRow}
                id={id}
                idPrefix={idPrefix}
                isFirst={index === 0}
                isLast={index === columns.length - 1}
                doesNotFit={hidden.includes(id)}
                onHide={() =>
                  toggle(
                    id,
                    columns.filter((c) => c !== id),
                  )
                }
                onMove={(delta) => commit(arrayMove([...columns], index, index + delta))}
              />
            ))}
          </ul>
        </SortableContext>
      </DndContext>
      {unchosen.length > 0 && (
        // `border-t`: the hairline between the two lists, which `divide-y` on each
        // list can't draw.
        <ul
          aria-label="Other columns"
          className={cn(hairlines, grouped && 'border-t border-border')}
        >
          {unchosen.map((id) => {
            const checkboxId = `${idPrefix}-column-${id}`;
            return (
              // The grip's width (size-8 + gap-2) as padding, so the checkboxes line
              // up with the chosen rows' above.
              <li key={id} className={cn('flex min-h-11 items-center gap-2', indentedRow)}>
                <Checkbox
                  id={checkboxId}
                  checked={false}
                  onCheckedChange={() => toggle(id, [...columns, id])}
                />
                <Label htmlFor={checkboxId} className="min-w-0 flex-1 font-normal">
                  {TABLE_COLUMN_COPY[id].label}
                </Label>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

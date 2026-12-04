import { useState } from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';

import { TABLE_COLUMN_COPY } from '@stxapps/react';
import type { TableColumnId } from '@stxapps/shared';

import { TableColumnsChooser } from './table-columns-chooser';

// The column chooser behind the table's "+N", in View options and in Settings →
// Appearance (docs/link-layouts.md, _the table_). Its columns come back through a
// Dexie write and a live read a render or two after a press, so what only this
// component can get wrong is what it shows IN BETWEEN — the held order
// (table-kit's useDropHold) — and the fixed Title row it leads with.
//
// The harness plays the store: `onChange` hands back a write the test settles by
// hand, and the live columns only move when the test lands them, so "shows before
// the read" and "lets go when the write fails" are separate, visible states.

// jsdom has no layout and no pointer capture; dnd-kit's sensors and Radix's
// checkbox reach for both. Seams, not subjects.
beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => undefined;
  Element.prototype.releasePointerCapture ??= () => undefined;
});

type Write = { next: TableColumnId[]; resolve: () => void; reject: (e: Error) => void };
let writes: Write[] = [];
let land: (columns: TableColumnId[]) => void = () => undefined;

function Store({ initial }: { initial: TableColumnId[] }) {
  const [live, setLive] = useState(initial);
  land = (columns) => act(() => setLive(columns));
  return (
    <TableColumnsChooser
      idPrefix="spec"
      columns={live}
      onChange={(next) =>
        new Promise<void>((resolve, reject) => {
          writes.push({ next, resolve, reject });
        })
      }
    />
  );
}

beforeEach(() => {
  writes = [];
});

const chosen = () =>
  within(screen.getByRole('list', { name: 'Chosen columns' }))
    .getAllByRole('listitem')
    .map((item) => item.textContent?.replace('Always first', '').trim());

const label = (id: TableColumnId) => TABLE_COLUMN_COPY[id].label;

describe('TableColumnsChooser', () => {
  it('leads the chosen list with the title, a row with nothing to operate', () => {
    // The list reads top to bottom as the table does left to right; without this
    // row the first entry was really the second column. Static, not a disabled
    // checkbox: that reads as "unavailable" and is announced as dimmed with no
    // reason given.
    render(<Store initial={['host', 'tags']} />);
    const [title] = within(screen.getByRole('list', { name: 'Chosen columns' })).getAllByRole(
      'listitem',
    );
    expect(title.textContent).toBe('Title Always first');
    expect(within(title).queryByRole('checkbox')).toBeNull();
    expect(within(title).queryByRole('button')).toBeNull();
    expect(chosen()).toEqual(['Title', label('host'), label('tags')]);
  });

  it('shows a move in the render it is pressed in, ahead of the write and its read', async () => {
    render(<Store initial={['host', 'tags', 'updatedAt']} />);
    fireEvent.click(screen.getByRole('button', { name: `Move ${label('tags')} up` }));
    expect(writes.map((w) => w.next)).toEqual([['tags', 'host', 'updatedAt']]);
    // The live columns are still the old order here — this is the held one.
    expect(chosen()).toEqual(['Title', label('tags'), label('host'), label('updatedAt')]);
    await act(async () => writes[0].resolve());
    land(['tags', 'host', 'updatedAt']);
    expect(chosen()).toEqual(['Title', label('tags'), label('host'), label('updatedAt')]);
  });

  it('lets a failed write go at once, back to what the store holds', async () => {
    // Not at the hold's 1.5s backstop: the write's own rejection releases it, so
    // the caller has to hand its promise back (`onChange` returns it).
    render(<Store initial={['host', 'tags']} />);
    fireEvent.click(screen.getByRole('button', { name: `Move ${label('tags')} up` }));
    expect(chosen()).toEqual(['Title', label('tags'), label('host')]);
    await act(async () => writes[0].reject(new Error('offline')));
    expect(chosen()).toEqual(['Title', label('host'), label('tags')]);
  });

  it('moves a checked column into the chosen list at once, and keeps focus on it', () => {
    render(<Store initial={['host']} />);
    const others = screen.getByRole('list', { name: 'Other columns' });
    fireEvent.click(within(others).getByRole('checkbox', { name: label('url') }));
    expect(chosen()).toEqual(['Title', label('host'), label('url')]);
    // A new checkbox in the other list — focus followed it rather than falling to
    // the page (or out of the popover).
    const moved = within(screen.getByRole('list', { name: 'Chosen columns' })).getByRole(
      'checkbox',
      { name: label('url') },
    );
    expect(document.activeElement).toBe(moved);
  });
});

// Epoch-state repository — whether this data epoch may be read and written, in the
// same per-epoch DO SQLite as the op log (../user-data.ts). One row, or none.
//
//   staging  the account's keys were switched to this epoch and its files are still
//            being copied in from the one it left
//   open     the ordinary state: the epoch is the account's library
//   sealed   the account moved on to the next epoch, or was deleted
//
// ⚠ NO ROW MEANS `open` FOR EPOCH 0 AND "REFUSE" FOR EVERY OTHER. Epoch 0 is every
// account that has never rotated its keys, and those DOs were never told about
// states. A later epoch is always given `staging` before anything points at it, so
// one with no row is a bug, and answering it as an empty, open library would make
// every device of the account erase its own copy (docs/local-first-sync.md, _a new
// epoch must never look empty_).

export type EpochState = 'staging' | 'open' | 'sealed';

// What the row holds beside the state: how far the old epoch's listing has got
// (`list_after` is the last key listed, `listed` that there are no more), and what
// opening it settled, kept so a repeated `open` gives the same answer.
export type EpochStateRow = {
  state: EpochState;
  listAfter: string | null;
  listed: boolean;
  openedAt: number | null;
  moved: number | null;
  unreadable: number | null;
};

type Row = {
  state: EpochState;
  list_after: string | null;
  listed: number;
  opened_at: number | null;
  moved: number | null;
  unreadable: number | null;
};

export function epochStateRepo(sql: SqlStorage) {
  return {
    read(): EpochStateRow | null {
      const r = sql
        .exec<Row>(
          `SELECT state, list_after, listed, opened_at, moved, unreadable
             FROM epoch_state WHERE id = 1`,
        )
        .toArray()[0];
      if (!r) return null;
      return {
        state: r.state,
        listAfter: r.list_after,
        listed: r.listed === 1,
        openedAt: r.opened_at,
        moved: r.moved,
        unreadable: r.unreadable,
      };
    },

    set(state: EpochState): void {
      sql.exec(
        `INSERT INTO epoch_state (id, state) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET state = excluded.state`,
        state,
      );
    },

    // Record a page of the old epoch's listing. The cursor only moves forward, so
    // two devices listing at once can't set each other back: each page starts at a
    // cursor this row held, so everything below the furthest one has been listed.
    advanceListing(after: string, complete: boolean): void {
      sql.exec(
        `UPDATE epoch_state
            SET list_after = MAX(COALESCE(list_after, ''), ?), listed = MAX(listed, ?)
          WHERE id = 1`,
        after,
        complete ? 1 : 0,
      );
    },

    open(openedAt: number, moved: number, unreadable: number): void {
      sql.exec(
        `UPDATE epoch_state SET state = 'open', opened_at = ?, moved = ?, unreadable = ?
          WHERE id = 1`,
        openedAt,
        moved,
        unreadable,
      );
    },
  };
}

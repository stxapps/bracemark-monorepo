// Move-manifest repository — what a key rotation still has to copy into this epoch,
// in the epoch's own DO SQLite (../user-data.ts). Two tables, both dropped to empty
// when the epoch opens:
//
//   move_manifest  one row per file the old epoch held, with its size there
//   move_devices   one row per session that has worked on the move
//
// THE MANIFEST IS THE ONLY RECORD OF PROGRESS. No device keeps any, so a move goes on
// from wherever it stopped, on any device that can sign in, and two devices can work
// on it at once without knowing of each other.
//
// `done` IS FINAL. A device that finds a path gone or unreadable after another one
// copied it changes nothing; a copy that lands for a path in any other state does make
// it done, because a good copy wins.

// `newer` is a file in a format the device that tried it doesn't know. Like `unreadable`, a
// person can finish without it; unlike it, a later version of the app may well open it.
export type MovePathState = 'todo' | 'done' | 'gone' | 'unreadable' | 'newer';

export type ManifestEntry = { path: string; size: number };

export type MoveTotals = {
  total: number;
  totalBytes: number;
  todo: number;
  todoBytes: number;
  done: number;
  gone: number;
  unreadable: number;
  newer: number;
};

export type MoveDevice = {
  sessionId: string;
  lastSignedAt: number | null;
  lastProgressAt: number | null;
};

export function moveManifestRepo(sql: SqlStorage) {
  const statesOf = (paths: string[]): Map<string, { size: number; state: MovePathState }> => {
    // One JSON parameter unpacked by json_each, not a placeholder per path: a full
    // batch is past SQLite's bound-parameter limit (op-logs.ts, lastDeletesAfter).
    const rows = sql
      .exec<{ path: string; size: number; state: MovePathState }>(
        `SELECT path, size, state FROM move_manifest
          WHERE path IN (SELECT value FROM json_each(?))`,
        JSON.stringify(paths),
      )
      .toArray();
    return new Map(rows.map((r) => [r.path, { size: r.size, state: r.state }]));
  };

  const todoAfter = (after: string, limit: number): ManifestEntry[] =>
    sql
      .exec<ManifestEntry>(
        `SELECT path, size FROM move_manifest
          WHERE state = 'todo' AND path > ? ORDER BY path LIMIT ?`,
        after,
        limit,
      )
      .toArray();

  return {
    statesOf,

    // A listed file. Already known is left as it is, so listing again repeats nothing.
    add({ path, size }: ManifestEntry): void {
      sql.exec(
        `INSERT OR IGNORE INTO move_manifest (path, size, state) VALUES (?, ?, 'todo')`,
        path,
        size,
      );
    },

    // Every state but `done`, which only `finish` sets and nothing undoes.
    settle(path: string, state: Exclude<MovePathState, 'done'>, size?: number): void {
      sql.exec(
        `UPDATE move_manifest SET state = ?, size = COALESCE(?, size)
          WHERE path = ? AND state <> 'done'`,
        state,
        size ?? null,
        path,
      );
    },

    finish(path: string, size: number): void {
      sql.exec(`UPDATE move_manifest SET state = 'done', size = ? WHERE path = ?`, size, path);
    },

    // A page of files still to copy. It continues after `after`, and wraps round to
    // the start when it runs out, so a device that began in the middle sees them all.
    next(after: string, limit: number): ManifestEntry[] {
      const page = todoAfter(after, limit);
      if (page.length >= limit || after === '') return page;
      const seen = new Set(page.map((f) => f.path));
      const wrapped = todoAfter('', limit - page.length).filter(
        ({ path }) => path <= after && !seen.has(path),
      );
      return [...page, ...wrapped];
    },

    // The files nobody could copy, `newer` ones included.
    unreadableAfter(after: string, limit: number): ManifestEntry[] {
      return sql
        .exec<ManifestEntry>(
          `SELECT path, size FROM move_manifest
            WHERE state IN ('unreadable', 'newer') AND path > ? ORDER BY path LIMIT ?`,
          after,
          limit,
        )
        .toArray();
    },

    // Where a device's first page starts: `fraction` of the way through what is left.
    // Two devices that both began at the top would be handed the same pages, and copy
    // the same files.
    todoAt(fraction: number): string {
      const { n } = sql
        .exec<{ n: number }>(`SELECT COUNT(*) AS n FROM move_manifest WHERE state = 'todo'`)
        .one();
      const row = sql
        .exec<{ path: string }>(
          `SELECT path FROM move_manifest WHERE state = 'todo' ORDER BY path LIMIT 1 OFFSET ?`,
          Math.min(Math.floor(n * fraction), Math.max(0, n - 1)),
        )
        .toArray()[0];
      return row?.path ?? '';
    },

    totals(): MoveTotals {
      return sql
        .exec<MoveTotals>(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(size), 0) AS totalBytes,
                  COALESCE(SUM(state = 'todo'), 0) AS todo,
                  COALESCE(SUM(CASE WHEN state = 'todo' THEN size END), 0) AS todoBytes,
                  COALESCE(SUM(state = 'done'), 0) AS done,
                  COALESCE(SUM(state = 'gone'), 0) AS gone,
                  COALESCE(SUM(state = 'unreadable'), 0) AS unreadable,
                  COALESCE(SUM(state = 'newer'), 0) AS newer
             FROM move_manifest`,
        )
        .one();
    },

    // One file that was copied, the smallest: what the opened epoch's log starts with
    // (../user-data.ts moveOpen).
    smallestDone(): string | null {
      const row = sql
        .exec<{ path: string }>(
          `SELECT path FROM move_manifest WHERE state = 'done' ORDER BY size, path LIMIT 1`,
        )
        .toArray()[0];
      return row?.path ?? null;
    },

    signedBy(sessionId: string, now: number): void {
      sql.exec(
        `INSERT INTO move_devices (session_id, last_signed_at) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET last_signed_at = excluded.last_signed_at`,
        sessionId,
        now,
      );
    },

    progressBy(sessionId: string, now: number): void {
      sql.exec(
        `INSERT INTO move_devices (session_id, last_progress_at) VALUES (?, ?)
         ON CONFLICT(session_id) DO UPDATE SET last_progress_at = excluded.last_progress_at`,
        sessionId,
        now,
      );
    },

    devices(): MoveDevice[] {
      return sql
        .exec<{
          session_id: string;
          last_signed_at: number | null;
          last_progress_at: number | null;
        }>(`SELECT session_id, last_signed_at, last_progress_at FROM move_devices`)
        .toArray()
        .map((r) => ({
          sessionId: r.session_id,
          lastSignedAt: r.last_signed_at,
          lastProgressAt: r.last_progress_at,
        }));
    },

    clear(): void {
      sql.exec(`DELETE FROM move_manifest`);
      sql.exec(`DELETE FROM move_devices`);
    },
  };
}

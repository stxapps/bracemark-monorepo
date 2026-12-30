import type { RotationTotals } from './data-moves';

// Rotation-days repository — the daily totals of key rotations
// (migrations/sessions/0009_rotation_days.sql), in SESSIONS_DB. Written by the daily
// cron (services/rotation-report.ts). Nothing here names an account.

export function rotationDaysRepo(db: D1Database) {
  return {
    // Replaces, so a cron run repeated on the same day writes the same row again.
    async write(day: number, t: RotationTotals): Promise<void> {
      await db
        .prepare(
          `INSERT OR REPLACE INTO rotation_days
             (day, started, opened, at_limit, stuck, uncleaned, unreadable)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(day, t.started, t.opened, t.atLimit, t.stuck, t.uncleaned, t.unreadable)
        .run();
    },

    // Delete every day before `day`. Returns the number of rows removed.
    async purgeBefore(day: number): Promise<number> {
      const res = await db.prepare(`DELETE FROM rotation_days WHERE day < ?`).bind(day).run();
      return res.meta.changes;
    },
  };
}

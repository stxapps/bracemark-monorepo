// Data-moves repository — one row per key rotation, in the ACCOUNTS_DB_N shard of the
// account it belongs to (migrations/accounts/0003_data_epoch.sql). The row is written in
// the same batch that switches the keys, and outlives the copy by DATA_MOVE_KEPT_DAYS for
// the rotation limit and the daily totals (services/data-move.ts, rotation-report.ts).

export type DataMoveEntity = {
  moveId: string;
  userId: string;
  fromEpoch: number;
  toEpoch: number;
  previousDataKey: { wrappedKey: Uint8Array; iv: Uint8Array } | null;
  createdAt: number;
  openedAt: number | null;
  cleanedAt: number | null;
};

type DataMoveRow = {
  move_id: string;
  user_id: string;
  from_epoch: number;
  to_epoch: number;
  previous_data_key: ArrayBuffer | null;
  previous_data_key_iv: ArrayBuffer | null;
  created_at: number;
  opened_at: number | null;
  cleaned_at: number | null;
};

const COLUMNS = `move_id, user_id, from_epoch, to_epoch, previous_data_key, previous_data_key_iv,
                 created_at, opened_at, cleaned_at`;

function toEntity(r: DataMoveRow): DataMoveEntity {
  return {
    moveId: r.move_id,
    userId: r.user_id,
    fromEpoch: r.from_epoch,
    toEpoch: r.to_epoch,
    previousDataKey:
      r.previous_data_key && r.previous_data_key_iv
        ? {
            wrappedKey: new Uint8Array(r.previous_data_key),
            iv: new Uint8Array(r.previous_data_key_iv),
          }
        : null,
    createdAt: r.created_at,
    openedAt: r.opened_at,
    cleanedAt: r.cleaned_at,
  };
}

export type RotationTotals = {
  started: number;
  opened: number;
  atLimit: number;
  stuck: number;
  uncleaned: number;
  unreadable: number;
};

export function dataMovesRepo(db: D1Database) {
  return {
    // The guard of the batch that switches an account's keys (services/data-move.ts), as
    // its first statement. ⚠ `from_epoch` IS THE CHECK: the subquery answers NULL when
    // the account has moved on since it was read (its epoch or its key), or when it has
    // used up the rotation limit, and the column's NOT NULL then fails this INSERT and
    // with it the whole batch, which D1 rolls back. So two requests that both passed the
    // checks before it can't both switch the keys. A rotation that isn't cleaned yet
    // fails it too, on the unique index.
    insertGuardStmt(m: {
      moveId: string;
      userId: string;
      fromEpoch: number;
      toEpoch: number;
      ed25519PublicKey: string;
      previousDataKey: { wrappedKey: Uint8Array; iv: Uint8Array };
      limit: { count: number; since: number };
      now: number;
    }): D1PreparedStatement {
      return db
        .prepare(
          `INSERT INTO data_moves
             (move_id, user_id, from_epoch, to_epoch, previous_data_key, previous_data_key_iv, created_at)
           VALUES (?1, ?2,
             (SELECT data_epoch FROM users
               WHERE id = ?2 AND data_epoch = ?3 AND public_key = ?4
                 AND (SELECT COUNT(*) FROM data_moves WHERE user_id = ?2 AND created_at > ?5) < ?6),
             ?10, ?7, ?8, ?9)`,
        )
        .bind(
          m.moveId,
          m.userId,
          m.fromEpoch,
          m.ed25519PublicKey,
          m.limit.since,
          m.limit.count,
          m.previousDataKey.wrappedKey,
          m.previousDataKey.iv,
          m.now,
          m.toEpoch,
        );
    },

    // The one rotation of an account that isn't cleaned yet, or null.
    async findUnfinished(userId: string): Promise<DataMoveEntity | null> {
      const r = await db
        .prepare(`SELECT ${COLUMNS} FROM data_moves WHERE user_id = ? AND cleaned_at IS NULL`)
        .bind(userId)
        .first<DataMoveRow>();
      return r ? toEntity(r) : null;
    },

    // When each rotation since `since` was made, oldest first: the limit's window.
    async createdSince(userId: string, since: number): Promise<number[]> {
      const { results } = await db
        .prepare(
          `SELECT created_at FROM data_moves
            WHERE user_id = ? AND created_at > ? ORDER BY created_at`,
        )
        .bind(userId, since)
        .all<{ created_at: number }>();
      return results.map((r) => r.created_at);
    },

    // The cron's work list: the opened ones first, longest open first, since those have an
    // old copy to delete. ⚠ Not oldest first over all of them. A move nobody finishes is
    // never cleaned, so enough of those would fill every run for good. They come last,
    // newest first: an old one was sealed by a run long ago.
    async listUncleaned(limit: number): Promise<DataMoveEntity[]> {
      const { results } = await db
        .prepare(
          `SELECT ${COLUMNS} FROM data_moves WHERE cleaned_at IS NULL
            ORDER BY opened_at IS NULL, opened_at, created_at DESC LIMIT ?`,
        )
        .bind(limit)
        .all<DataMoveRow>();
      return results.map(toEntity);
    },

    // Note that a move opened. Only the first call writes, so a repeated one can't move
    // the time the old copy is deleted from.
    async markOpened(m: {
      userId: string;
      toEpoch: number;
      openedAt: number;
      paths: number;
      unreadable: number;
    }): Promise<void> {
      await db
        .prepare(
          `UPDATE data_moves SET opened_at = ?, paths = ?, unreadable = ?
            WHERE user_id = ? AND to_epoch = ? AND opened_at IS NULL`,
        )
        .bind(m.openedAt, m.paths, m.unreadable, m.userId, m.toEpoch)
        .run();
    },

    // The old copy is gone, and with it the only thing the old key opened.
    async markCleaned(moveId: string, now: number): Promise<void> {
      await db
        .prepare(
          `UPDATE data_moves SET cleaned_at = ?, previous_data_key = NULL, previous_data_key_iv = NULL
            WHERE move_id = ?`,
        )
        .bind(now, moveId)
        .run();
    },

    // Drop cleaned rows made before `before`. Returns how many.
    async purgeCleaned(before: number): Promise<number> {
      const res = await db
        .prepare(`DELETE FROM data_moves WHERE cleaned_at IS NOT NULL AND created_at < ?`)
        .bind(before)
        .run();
      return res.meta.changes;
    },

    // Account deletion's part of the shard batch. Before the `users` row, which these
    // rows reference.
    deleteAllByUserIdStmt(userId: string): D1PreparedStatement {
      return db.prepare(`DELETE FROM data_moves WHERE user_id = ?`).bind(userId);
    },

    // This shard's totals for the finished day [from, to).
    async totals(q: {
      from: number;
      to: number;
      limit: { count: number; since: number };
      stuckBefore: number;
      uncleanedBefore: number;
    }): Promise<RotationTotals> {
      const r = await db
        .prepare(
          `SELECT
             (SELECT COUNT(*) FROM data_moves WHERE created_at >= ?1 AND created_at < ?2) AS started,
             (SELECT COUNT(*) FROM data_moves WHERE opened_at >= ?1 AND opened_at < ?2) AS opened,
             (SELECT COUNT(*) FROM (SELECT user_id FROM data_moves
                WHERE created_at > ?3 GROUP BY user_id HAVING COUNT(*) >= ?6)) AS atLimit,
             (SELECT COUNT(*) FROM data_moves
               WHERE opened_at IS NULL AND created_at < ?4) AS stuck,
             (SELECT COUNT(*) FROM data_moves
               WHERE cleaned_at IS NULL AND opened_at < ?5) AS uncleaned,
             (SELECT COALESCE(SUM(unreadable), 0) FROM data_moves
               WHERE opened_at >= ?1 AND opened_at < ?2) AS unreadable`,
        )
        .bind(q.from, q.to, q.limit.since, q.stuckBefore, q.uncleanedBefore, q.limit.count)
        .first<RotationTotals>();
      return r as RotationTotals;
    },
  };
}

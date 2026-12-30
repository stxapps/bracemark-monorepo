import { ROTATION_LIMIT } from '@stxapps/shared';

import { accountsDbs } from '../db/db-routes';
import { dataMovesRepo, type RotationTotals } from '../db/repositories/data-moves';
import { rotationDaysRepo } from '../db/repositories/rotation-days';
import type { Bindings } from '../lib/env';

// The daily cron's key-rotation figures, one row of totals per run (rotation_days). They
// are counted from `data_moves`, whose rows name an account and are kept a few weeks;
// these name nobody. A zero row says nobody rotated, and NO row says the cron didn't run,
// so nothing was cleaned that day either.

const DAY_MS = 86_400_000;

export const ROTATION_DAYS_KEPT = 40;

// A rotation older than this and still not open: that account's devices can't sync.
export const STUCK_AFTER_DAYS = 7;
// Open for longer than this and the old copy is still there: the cleaning isn't working.
export const UNCLEANED_AFTER_DAYS = 2;

export async function reportRotations(
  env: Bindings,
  now: number = Date.now(),
): Promise<RotationTotals> {
  const today = Math.floor(now / DAY_MS);
  const query = {
    from: (today - 1) * DAY_MS,
    to: today * DAY_MS,
    limit: { count: ROTATION_LIMIT.count, since: now - ROTATION_LIMIT.days * DAY_MS },
    stuckBefore: now - STUCK_AFTER_DAYS * DAY_MS,
    uncleanedBefore: now - UNCLEANED_AFTER_DAYS * DAY_MS,
  };
  const sum: RotationTotals = {
    started: 0,
    opened: 0,
    atLimit: 0,
    stuck: 0,
    uncleaned: 0,
    unreadable: 0,
  };
  for (const shard of accountsDbs(env)) {
    const t = await dataMovesRepo(shard).totals(query);
    sum.started += t.started;
    sum.opened += t.opened;
    sum.atLimit += t.atLimit;
    sum.stuck += t.stuck;
    sum.uncleaned += t.uncleaned;
    sum.unreadable += t.unreadable;
  }
  await rotationDaysRepo(env.SESSIONS_DB).write(today - 1, sum);
  return sum;
}

// For the daily cron: drop the rows older than ROTATION_DAYS_KEPT.
export function purgeRotationDays(env: Bindings, now: number = Date.now()): Promise<number> {
  return rotationDaysRepo(env.SESSIONS_DB).purgeBefore(
    Math.floor(now / DAY_MS) - ROTATION_DAYS_KEPT,
  );
}

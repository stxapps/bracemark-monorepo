import {
  createExecutionContext,
  createScheduledController,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

import { sessionsRepo } from './db/repositories/sessions';
import { usernamesRepo } from './db/repositories/usernames';
import { hashToken, newId } from './lib/ids';
import { SESSION_PURGE_MS } from './services/session';
import worker from './worker';

const DAY_MS = 24 * 60 * 60 * 1000;

// The cron entry the runtime calls (wrangler.jsonc `triggers.crons`). Its sweep's
// rules are pinned in middleware/auth.spec.ts; this pins that the entry is wired
// and actually runs it.
describe('scheduled', () => {
  it('purges session rows past their retention', async () => {
    const tokenHash = await hashToken(`tok_${newId()}`);
    await sessionsRepo(env.SESSIONS_DB).insert({
      id: newId(),
      tokenHash,
      userId: 'u_cron',
      accountDbId: '1',
      dataEpoch: 0,
      expiresAt: Date.now() - SESSION_PURGE_MS - DAY_MS,
    });

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(await sessionsRepo(env.SESSIONS_DB).findByTokenHash(tokenHash)).toBeNull();
  });

  it('clears the files of an account deleted yesterday', async () => {
    const directory = usernamesRepo(env.DIRECTORY_DB);
    await directory.claim({ username: 'cronswept', userId: 'u_cron_swept', accountDbId: '1' });
    await env.DIRECTORY_DB.prepare('UPDATE usernames SET deleted_at = ? WHERE username = ?')
      .bind(Date.now() - DAY_MS, 'cronswept')
      .run();
    await env.USER_FILES.put('users/u_cron_swept/links/a.enc', 'late');

    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);

    expect(await env.USER_FILES.head('users/u_cron_swept/links/a.enc')).toBeNull();
  });
});

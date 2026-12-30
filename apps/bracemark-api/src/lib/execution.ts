import type { Context } from 'hono';

import type { AppEnv } from './env';

type Waiter = { waitUntil(promise: Promise<unknown>): void };

// The runtime's hold on work that outlives the response, or undefined where there is none:
// `app.request()` in tests has no execution context, and Hono's getter throws.
export function executionOf(c: Context<AppEnv>): Waiter | undefined {
  try {
    return c.executionCtx;
  } catch {
    return undefined;
  }
}

// Let `work` go on when the client goes away, which otherwise cancels the handler at
// whatever `await` it is on. The runtime gives it up to 30 seconds from then. For a request whose steps must not be left half done. The
// caller still awaits `work` for its answer.
export function keepRunning<T>(c: Context<AppEnv>, work: Promise<T>): Promise<T> {
  executionOf(c)?.waitUntil(work.catch(() => undefined));
  return work;
}

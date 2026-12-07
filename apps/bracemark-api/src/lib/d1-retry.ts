// Retrying a D1 call that failed for a reason D1 itself calls transient — the
// connection to the database dropped, or its Durable Object was reset under the
// query. Cloudflare retries read-only queries on its own; a WRITE it hands back,
// so a caller whose write is safe to repeat retries here.
//
// "Safe to repeat" is the caller's whole obligation, and the failure is exactly
// the case where it matters: a dropped connection does not say whether the write
// landed. So the caller passes a function that builds its write from scratch on
// each attempt — a fresh id where one is minted — never a prepared statement
// re-run, and must be fine with an earlier attempt having landed unseen.
//
// Measured on staging, 2026-12-07: create-account's session INSERT failed with
// `D1_ERROR: Network connection lost.` after the account rows were written, and
// the user was told to try again with a username that was already theirs
// (docs/server-storage.md, _a write D1 dropped_).

const TRANSIENT = [
  'Network connection lost',
  'storage caused object to be reset',
  'reset because its code was updated',
];

export function isTransientD1Error(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return TRANSIENT.some((needle) => message.includes(needle));
}

// Three tries in all, a short wait before each retry. The first failure can take
// many seconds to arrive (the staging one took 13), so the waits are not what
// bounds the request; the client's own deadline is.
export const D1_TRIES = 3;
const BASE_DELAY_MS = 100;

export async function retryTransientD1<T>(
  attempt: () => Promise<T>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let i = 1; ; i += 1) {
    try {
      return await attempt();
    } catch (err) {
      if (i >= D1_TRIES || !isTransientD1Error(err)) throw err;
      console.warn(`D1 transient error, retry ${i} of ${D1_TRIES - 1}:`, String(err));
      await sleep(BASE_DELAY_MS * 2 ** (i - 1) * (1 + Math.random()));
    }
  }
}

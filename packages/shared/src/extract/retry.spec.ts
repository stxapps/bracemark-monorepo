import { backoff, EXTRACTION_BACKOFF_MAX_MS } from '../sync/extraction';
import {
  isPermanent,
  readModeVerdictOf,
  verdictForExtractError,
  verdictForStatus,
  verdictForWall,
} from './retry';

// The attempt count at which the backoff ladder tops out — the point the 403 rule gives up
// at. Derived by WALKING `backoff` itself, not by restating its curve: a copy of the formula
// keeps agreeing with a ladder that has changed shape (a different multiplier, jitter), so
// the 403 cases below would go on passing while testing a boundary that no longer exists.
const LADDER_TOP = (() => {
  let attempts = 1;
  while (backoff(attempts) < EXTRACTION_BACKOFF_MAX_MS) attempts++;
  return attempts;
})();

const never = () => {
  throw new Error('priorAttempts must not be read for this status');
};

describe('isPermanent', () => {
  it.each(['blocked', 'unsupported_type', 'too_large'] as const)('is permanent: %s', (error) => {
    expect(isPermanent(error)).toBe(true);
  });

  it.each(['bad_status', 'timeout', 'fetch_failed', undefined] as const)(
    'is transient: %s',
    (error) => {
      expect(isPermanent(error)).toBe(false);
    },
  );
});

describe('verdictForWall', () => {
  it('settles a page that says only its site’s name', async () => {
    await expect(verdictForWall('site-name-only', () => 0)).resolves.toBe('permanent');
  });

  // Often about the address asking, so another device may still get the page.
  it.each(['sign-in', 'bot-check', 'a-newer-reason'])(
    'puts %s on the 403 ladder',
    async (reason) => {
      await expect(verdictForWall(reason, () => 0)).resolves.toBe('failed');
      await expect(verdictForWall(reason, () => 20)).resolves.toBe('permanent');
    },
  );
});

describe('verdictForStatus', () => {
  it.each([408, 425, 429, 500, 503, 599])('retries %i', async (status) => {
    await expect(verdictForStatus(status, never)).resolves.toBe('failed');
  });

  // 499 is the boundary: the retry rung is `>= 500`, so nginx's client-closed code
  // settles like the 4xx it is. Nothing else here sits close enough to catch a slipped
  // comparison.
  it.each([400, 401, 404, 410, 451, 499])('settles %i permanently', async (status) => {
    await expect(verdictForStatus(status, never)).resolves.toBe('permanent');
  });

  // The synthetic codes a client that never got a response reports (bracemark-expo's fetchPage).
  it.each([0, 204, 415])('settles synthetic %i permanently', async (status) => {
    await expect(verdictForStatus(status, never)).resolves.toBe('permanent');
  });

  describe('403 — the bot-wall ladder', () => {
    it('retries while the ladder has room', async () => {
      await expect(verdictForStatus(403, () => 0)).resolves.toBe('failed');
      await expect(verdictForStatus(403, () => LADDER_TOP - 2)).resolves.toBe('failed');
    });

    it('gives up once the ladder has topped out', async () => {
      await expect(verdictForStatus(403, () => LADDER_TOP - 1)).resolves.toBe('permanent');
      await expect(verdictForStatus(403, () => 99)).resolves.toBe('permanent');
    });

    it('awaits an async attempt count', async () => {
      await expect(verdictForStatus(403, () => Promise.resolve(0))).resolves.toBe('failed');
    });
  });
});

describe('verdictForExtractError', () => {
  it('prefers the relayed status over the enum', async () => {
    await expect(verdictForExtractError('bad_status', 404, never)).resolves.toBe('permanent');
    await expect(verdictForExtractError('bad_status', 503, never)).resolves.toBe('failed');
  });

  it('runs the 403 ladder through the contract too', async () => {
    await expect(verdictForExtractError('bad_status', 403, () => 0)).resolves.toBe('failed');
    await expect(verdictForExtractError('bad_status', 403, () => 99)).resolves.toBe('permanent');
  });

  it('falls back to the enum when no status was relayed', async () => {
    await expect(verdictForExtractError('bad_status', undefined, never)).resolves.toBe('failed');
    await expect(verdictForExtractError('blocked', undefined, never)).resolves.toBe('permanent');
  });

  it('ignores a status on errors that never carry one', async () => {
    await expect(verdictForExtractError('too_large', 200, never)).resolves.toBe('permanent');
    await expect(verdictForExtractError('timeout', 200, never)).resolves.toBe('failed');
  });
});

describe('readModeVerdictOf', () => {
  const none = () => 0;
  const DOC = { version: 1, capturedAt: 1, blocks: [] };

  it('is done when the copy came back', async () => {
    await expect(readModeVerdictOf({ ok: true, readMode: DOC }, none)).resolves.toEqual({
      status: 'done',
    });
  });

  it.each(['not-an-article', 'not-html', 'robots-disallowed'])(
    'settles %s — an answer about the page — as permanent, keeping the reason',
    async (reason) => {
      await expect(readModeVerdictOf({ ok: true, readModeReason: reason }, none)).resolves.toEqual({
        status: 'permanent',
        reason,
      });
    },
  );

  it('keeps an unreadable robots.txt, an unknown reason, or none at all transient', async () => {
    await expect(
      readModeVerdictOf({ ok: true, readModeReason: 'robots-unavailable' }, none),
    ).resolves.toEqual({ status: 'failed', reason: 'robots-unavailable' });
    await expect(readModeVerdictOf({ ok: true, readModeReason: 'later' }, none)).resolves.toEqual({
      status: 'failed',
      reason: 'later',
    });
    await expect(readModeVerdictOf({ ok: true }, none)).resolves.toEqual({ status: 'failed' });
  });

  it('reaches the page fetch’s own verdict when the fetch failed', async () => {
    await expect(
      readModeVerdictOf({ ok: false, error: 'bad_status', status: 410 }, none),
    ).resolves.toEqual({ status: 'permanent' });
    await expect(readModeVerdictOf({ ok: false, error: 'timeout' }, none)).resolves.toEqual({
      status: 'failed',
    });
  });
});

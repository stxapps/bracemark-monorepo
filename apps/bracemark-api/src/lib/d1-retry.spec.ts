import { describe, expect, it, vi } from 'vitest';

import { D1_TRIES, isTransientD1Error, retryTransientD1 } from './d1-retry';

// A write D1 dropped (docs/server-storage.md, _a write D1 dropped_): the message
// staging logged on create-account's session INSERT, 2026-12-07.
const DROPPED = new Error('D1_ERROR: Network connection lost.');
const noWait = () => Promise.resolve();

describe('retryTransientD1', () => {
  it('retries a dropped connection and returns the attempt that landed', async () => {
    const attempt = vi.fn().mockRejectedValueOnce(DROPPED).mockResolvedValueOnce('ok');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(retryTransientD1(attempt, noWait)).resolves.toBe('ok');
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it('gives up after its tries with the last error', async () => {
    const attempt = vi.fn().mockRejectedValue(DROPPED);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await expect(retryTransientD1(attempt, noWait)).rejects.toBe(DROPPED);
    expect(attempt).toHaveBeenCalledTimes(D1_TRIES);
  });

  // A constraint, a syntax error, anything D1 did not call transient: the same
  // write would fail the same way, or — a UNIQUE refusal — must not be repeated.
  it('does not retry an error D1 did not call transient', async () => {
    const refused = new Error('D1_ERROR: UNIQUE constraint failed: sessions.token_hash');
    const attempt = vi.fn().mockRejectedValue(refused);

    await expect(retryTransientD1(attempt, noWait)).rejects.toBe(refused);
    expect(attempt).toHaveBeenCalledTimes(1);
  });

  it('knows the messages D1 documents as transient', () => {
    expect(isTransientD1Error(DROPPED)).toBe(true);
    expect(isTransientD1Error(new Error('D1_ERROR: storage caused object to be reset'))).toBe(true);
    expect(isTransientD1Error(new Error('reset because its code was updated'))).toBe(true);
    expect(isTransientD1Error(new Error('D1_ERROR: no such table: sessions'))).toBe(false);
  });
});

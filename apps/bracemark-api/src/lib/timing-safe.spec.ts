import { describe, expect, it } from 'vitest';

import { timingSafeEqualHex } from './timing-safe';

describe('timingSafeEqualHex', () => {
  const key = '8e7819544a5f3a4b2f8917760b84f4b98b3ece1be024e20246ba8b1595c8fd5f';

  it('accepts an equal string', () => {
    expect(timingSafeEqualHex(key, `${key}`)).toBe(true);
  });

  it('refuses a difference in the first, a middle and the last character', () => {
    for (const i of [0, 31, key.length - 1]) {
      const other = key.slice(0, i) + (key[i] === '0' ? '1' : '0') + key.slice(i + 1);
      expect(timingSafeEqualHex(key, other)).toBe(false);
    }
  });

  it('refuses a different length, including a prefix', () => {
    expect(timingSafeEqualHex(key, key.slice(0, 32))).toBe(false);
    expect(timingSafeEqualHex(key, `${key}00`)).toBe(false);
    expect(timingSafeEqualHex('', key)).toBe(false);
  });
});

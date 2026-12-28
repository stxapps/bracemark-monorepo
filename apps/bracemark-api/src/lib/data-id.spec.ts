import { describe, expect, it } from 'vitest';

import { dataIdKey, dataIdOf, parseDataId } from './data-id';

describe('the data id', () => {
  // Tokens, receipts, object keys and DO names from before epochs all hold the bare user
  // id. If epoch 0 read as anything else, every existing library would be unreachable.
  it('is the bare user id at epoch 0', () => {
    expect(dataIdKey(dataIdOf('u1', 0))).toBe('u1');
    expect(parseDataId('u1')).toEqual({ userId: 'u1', epoch: 0 });
  });

  it('reads back what it writes', () => {
    for (const epoch of [1, 2, 10, 137]) {
      const id = dataIdOf('0b8f6a3e-1111-4222-8333-444455556666', epoch);
      expect(parseDataId(dataIdKey(id))).toEqual(id);
    }
  });

  // Two strings for one epoch would be two storages for one library.
  it.each(['', '~1', 'u1~', 'u1~0', 'u1~01', 'u1~-1', 'u1~1.5', 'u1~1~2', 'u1~x'])(
    'refuses %j, which it never writes',
    (key) => {
      expect(parseDataId(key)).toBeNull();
    },
  );
});

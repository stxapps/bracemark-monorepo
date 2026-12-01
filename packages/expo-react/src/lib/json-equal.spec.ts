import { jsonEqual } from './json-equal';

describe('jsonEqual', () => {
  it('compares primitives by value', () => {
    expect(jsonEqual(1, 1)).toBe(true);
    expect(jsonEqual('a', 'a')).toBe(true);
    expect(jsonEqual(null, null)).toBe(true);
    expect(jsonEqual(undefined, undefined)).toBe(true);
    expect(jsonEqual(Number.NaN, Number.NaN)).toBe(true);
    expect(jsonEqual(1, '1')).toBe(false);
    expect(jsonEqual(null, undefined)).toBe(false);
    expect(jsonEqual(0, null)).toBe(false);
  });

  it('compares fresh decodes of the same entities as equal', () => {
    const read = () => [
      { id: 'a', name: 'Work', rank: 'a0', parentId: null, path: 'lists/a.enc' },
      { id: 'b', name: 'Home', rank: 'a1', tags: ['x', 'y'], path: 'lists/b.enc' },
    ];
    expect(jsonEqual(read(), read())).toBe(true);
  });

  it('sees a changed field, a reorder, an added key and a length change', () => {
    const base = [{ id: 'a', name: 'Work' }, { id: 'b' }];
    expect(jsonEqual(base, [{ id: 'a', name: 'Play' }, { id: 'b' }])).toBe(false);
    expect(jsonEqual(base, [{ id: 'b' }, { id: 'a', name: 'Work' }])).toBe(false);
    expect(
      jsonEqual(base, [
        { id: 'a', name: 'Work' },
        { id: 'b', extra: 1 },
      ]),
    ).toBe(false);
    expect(jsonEqual(base, [{ id: 'a', name: 'Work' }])).toBe(false);
  });

  it('tells an absent key from one set to undefined', () => {
    expect(jsonEqual({ a: undefined }, { b: undefined })).toBe(false);
  });

  it('does not equate an array with an object', () => {
    expect(jsonEqual([], {})).toBe(false);
    expect(jsonEqual({}, [])).toBe(false);
  });

  it('falls back to identity for anything that is not plain JSON', () => {
    expect(jsonEqual(new Map(), new Map())).toBe(false);
    const map = new Map();
    expect(jsonEqual(map, map)).toBe(true);
  });
});

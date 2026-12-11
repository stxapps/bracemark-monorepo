import { createBoundedCache } from './bounded-cache';

// The memo under the file and host caches (bounded-cache.ts). Three properties, each of
// which fails silently: a build per HIT is the cost the cache exists to remove; an
// unbounded cache grows with the library and is never given back; and evicting by
// insertion would drop the rows a reader is scrolling back to.

test('builds once per key, however often it is asked', () => {
  const cache = createBoundedCache<string, { key: string }>(10);
  const build = jest.fn((key: string) => ({ key }));

  const first = cache.get('a', () => build('a'));
  expect(cache.get('a', () => build('a'))).toBe(first);
  expect(cache.get('a', () => build('a'))).toBe(first);
  expect(build).toHaveBeenCalledTimes(1);
});

test('holds no more than its bound', () => {
  const cache = createBoundedCache<number, number>(3);
  for (let i = 0; i < 10; i += 1) cache.get(i, () => i);
  expect(cache.size).toBe(3);
});

test('drops the key least recently asked for, not the oldest inserted', () => {
  const cache = createBoundedCache<string, string>(2);
  const build = jest.fn((key: string) => key);
  cache.get('a', () => build('a'));
  cache.get('b', () => build('b'));
  cache.get('a', () => build('a')); // `a` is now the most recent
  cache.get('c', () => build('c')); // so `b` goes

  build.mockClear();
  cache.get('a', () => build('a'));
  expect(build).not.toHaveBeenCalled();
  cache.get('b', () => build('b'));
  expect(build).toHaveBeenCalledWith('b');
});

// The wipes rely on this: after a sign-out nothing of the account stays in memory.
test('forgets everything when cleared', () => {
  const cache = createBoundedCache<string, string>(10);
  const build = jest.fn((key: string) => key);
  cache.get('a', () => build('a'));
  cache.clear();

  expect(cache.size).toBe(0);
  cache.get('a', () => build('a'));
  expect(build).toHaveBeenCalledTimes(2);
});

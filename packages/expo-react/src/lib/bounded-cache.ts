// A small least-recently-used memo: `get(key, build)` answers from the cache or
// builds, keeps and answers, and past `max` entries drops the one least recently
// asked for.
//
// For values that are pure functions of their key and cost a measurable amount
// to build on the JS thread while a list scrolls: expo-file-system `File`s, whose
// constructor joins the path through the URL polyfill (file-store.ts,
// favicon-store.ts), and the host of a link's url (cached-host.ts). Profiled on
// the iPhone simulator's first scroll through 1,000 links (2026-12-10,
// `--profile`), rebuilding those was about 0.5 s of an 11.5 s busy window: a
// keyed live cache re-reads every watched row's file on each write to its table,
// so the same few dozen were rebuilt over and over.
//
// Recency, not insertion order (shared's decode-cache.ts chose FIFO): a hit costs
// a Map delete and set, which is nothing beside the build it saves, and a reader
// scrolling back up a list that has outgrown `max` should find what it passed.
//
// ⚠ What these caches hold names the account's library — its file ids, the hosts
// it saved — so each owner clears its cache in the sign-out and delete-all wipes,
// beside the files or rows it mirrors (clear-data.ts, delete-all-data.ts).
// `max` bounds memory: a cached `File` is a small native object and a host a short
// string, so a few thousand of either is a few MB at most.
export interface BoundedCache<K, V> {
  get(key: K, build: () => V): V;
  clear(): void;
  readonly size: number;
}

export function createBoundedCache<K, V>(max: number): BoundedCache<K, V> {
  const entries = new Map<K, V>();
  return {
    get(key, build) {
      if (entries.has(key)) {
        const hit = entries.get(key) as V;
        entries.delete(key);
        entries.set(key, hit);
        return hit;
      }
      const value = build();
      entries.set(key, value);
      if (entries.size > max) entries.delete(entries.keys().next().value as K);
      return value;
    },
    clear() {
      entries.clear();
    },
    get size() {
      return entries.size;
    },
  };
}

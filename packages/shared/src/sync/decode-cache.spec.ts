import {
  clearDecodeCache,
  DECODE_CACHE_MAX,
  dropCachedEntity,
  dropCachedExtraction,
  dropCachedLink,
  dropCachedPath,
  getCachedEntity,
  getCachedExtraction,
  getCachedLink,
  setCachedEntity,
  setCachedExtraction,
  setCachedLink,
} from './decode-cache';
import type { ExtractionItem, LinkItem } from './items';

// The memo that turns O(loaded) zod work per reactive tick into O(changed). Every
// assertion here is about SERVING A STALE DECODE, which is the only way this
// module can fail and is invisible at the call site: the reader gets a
// well-formed LinkItem for the right path — just the previous version of it — so
// the list renders the old title with no error anywhere, until some later write
// happens to move a version.
//
// The cache is module-level singleton state (both platforms' read layers point at
// the one instance), so each test starts from a cleared cache.

const link = (title: string): LinkItem =>
  ({ path: 'links/a.enc', customTitle: title }) as unknown as LinkItem;

const extraction = (title: string): ExtractionItem =>
  ({ path: 'extractions/a.enc', title }) as unknown as ExtractionItem;

beforeEach(clearDecodeCache);

describe('the version pair', () => {
  it('serves a hit when both axes are unchanged', () => {
    setCachedLink('links/a.enc', 10, 20, link('first'));
    expect(getCachedLink('links/a.enc', 10, 20)?.customTitle).toBe('first');
  });

  it('misses when updatedAt moved', () => {
    // The server axis (R2 LastModified): a download, a conflict merge or a
    // migration rewrote the bytes without the local write edge being involved.
    setCachedLink('links/a.enc', 10, 20, link('first'));
    expect(getCachedLink('links/a.enc', 11, 20)).toBeUndefined();
  });

  it('misses when itemUpdatedAt moved', () => {
    // The local axis, and the one a single field would miss: the write edge
    // FREEZES `updatedAt` at the pre-edit base so sync can reconcile against it,
    // so a local edit before its first sync moves only this half. Keyed on
    // `updatedAt` alone, every local edit would serve the pre-edit decode for
    // the whole window until sync restamped it.
    setCachedLink('links/a.enc', 10, 20, link('first'));
    expect(getCachedLink('links/a.enc', 10, 21)).toBeUndefined();
  });

  it('keys on the path — one link never serves another link decode', () => {
    // Populated with more than one entry on purpose: with a single resident
    // link, a cache that ignored the path entirely would still answer correctly.
    setCachedLink('links/a.enc', 1, 1, link('a'));
    setCachedLink('links/b.enc', 1, 1, link('b'));
    expect(getCachedLink('links/a.enc', 1, 1)?.customTitle).toBe('a');
    expect(getCachedLink('links/b.enc', 1, 1)?.customTitle).toBe('b');
  });

  it('misses a path it has never seen, even with the same versions resident', () => {
    setCachedLink('links/a.enc', 1, 1, link('a'));
    expect(getCachedLink('links/never.enc', 1, 1)).toBeUndefined();
  });

  it('overwrites rather than accumulating per version', () => {
    setCachedLink('links/a.enc', 10, 20, link('first'));
    setCachedLink('links/a.enc', 10, 21, link('second'));
    expect(getCachedLink('links/a.enc', 10, 21)?.customTitle).toBe('second');
    // The superseded version is gone, not retained beside the new one.
    expect(getCachedLink('links/a.enc', 10, 20)).toBeUndefined();
  });
});

describe('dropCachedPath — the write edge invalidation', () => {
  it('closes the version pair blind spot: two writes within one millisecond', () => {
    // The case the whole hook exists for. `itemUpdatedAt` is `Date.now()`, so two
    // local writes to one path inside a millisecond leave BOTH axes identical and
    // the cache would keep serving the first write's decode. It is not exotic —
    // the extension's titleImage capture writes the title and then the terminal
    // facet state back to back, and a settings picker fires one write per
    // keystroke.
    setCachedLink('links/a.enc', 10, 20, link('first'));
    dropCachedPath('links/a.enc');
    expect(getCachedLink('links/a.enc', 10, 20)).toBeUndefined();
  });

  it('covers BOTH caches, because the write edge is generic over paths', () => {
    // One `writeBytesWith` serves every namespace, so the writer does not know
    // which of the two caches a path could be in and must not have to.
    setCachedLink('links/a.enc', 1, 1, link('l'));
    setCachedExtraction('extractions/a.enc', 1, 1, extraction('e'));
    dropCachedPath('links/a.enc');
    dropCachedPath('extractions/a.enc');
    expect(getCachedLink('links/a.enc', 1, 1)).toBeUndefined();
    expect(getCachedExtraction('extractions/a.enc', 1, 1)).toBeUndefined();
  });

  it('drops only the path it was given', () => {
    setCachedLink('links/a.enc', 1, 1, link('a'));
    setCachedLink('links/b.enc', 1, 1, link('b'));
    dropCachedPath('links/a.enc');
    expect(getCachedLink('links/b.enc', 1, 1)?.customTitle).toBe('b');
  });

  it('is free on a path that was never cached', () => {
    expect(() => dropCachedPath('links/ghost.enc')).not.toThrow();
  });
});

describe('the per-namespace drops', () => {
  it('drop a decode so a re-appearance is not masked', () => {
    // Called when a record's bytes go absent or unparseable: without it, a path
    // that comes back later could still be served the pre-disappearance decode.
    setCachedLink('links/a.enc', 1, 1, link('l'));
    setCachedExtraction('extractions/a.enc', 1, 1, extraction('e'));

    dropCachedLink('links/a.enc');
    expect(getCachedLink('links/a.enc', 1, 1)).toBeUndefined();
    // The two caches are independent — dropping one namespace leaves the other.
    expect(getCachedExtraction('extractions/a.enc', 1, 1)?.title).toBe('e');

    dropCachedExtraction('extractions/a.enc');
    expect(getCachedExtraction('extractions/a.enc', 1, 1)).toBeUndefined();
  });
});

describe('clearDecodeCache — the sign-out wipe', () => {
  it('leaves nothing decoded in EITHER cache', () => {
    // This runs beside the `items` wipe on sign-out. A decoded link surviving it
    // is one user's plaintext readable by the next user of the device — the
    // `items` wipe alone does not reach it, because this cache holds already-
    // decrypted objects in memory keyed only by path.
    setCachedLink('links/a.enc', 1, 1, link('l'));
    setCachedExtraction('extractions/a.enc', 1, 1, extraction('e'));

    clearDecodeCache();

    expect(getCachedLink('links/a.enc', 1, 1)).toBeUndefined();
    expect(getCachedExtraction('extractions/a.enc', 1, 1)).toBeUndefined();
  });

  // The small-entity cache holds decrypted settings and list names the same way.
  it('leaves no small entity decoded either', () => {
    setCachedEntity('settings/general.enc', 1, 1, { theme: 'dark' });
    clearDecodeCache();
    expect(getCachedEntity('settings/general.enc', 1, 1)).toBeUndefined();
  });

  it('leaves the cache usable for the next account', () => {
    setCachedLink('links/a.enc', 1, 1, link('first user'));
    clearDecodeCache();
    setCachedLink('links/a.enc', 1, 1, link('second user'));
    expect(getCachedLink('links/a.enc', 1, 1)?.customTitle).toBe('second user');
  });
});

describe('the bound — the one path that almost never runs', () => {
  // The only assertions here NOT about a stale decode. Eviction cannot serve a stale
  // hit; it can only cause a miss, and a miss costs one re-decode. What it prevents is
  // the cache growing without limit for the life of the tab, so the failure mode is
  // memory, not one user's plaintext. The loops run the REAL DECODE_CACHE_MAX (~15ms
  // for the pair) rather than a test-sized cache built through an exported factory:
  // what ships is a module-level singleton, and that is the thing worth pinning.

  it('does not evict at exactly DECODE_CACHE_MAX, so the resident set is not thrashed', () => {
    // The boundary is load-bearing in this direction too. The bound sits above the
    // largest plausible working set precisely so a fully-scrolled library keeps every
    // on-screen entry; evicting one entry early would re-decode it on the very next
    // reactive tick, which is the thrash the sizing exists to avoid.
    for (let i = 0; i < DECODE_CACHE_MAX; i++) {
      setCachedLink(`links/${i}.enc`, 1, 1, link(`t${i}`));
    }
    expect(getCachedLink('links/0.enc', 1, 1)?.customTitle).toBe('t0');
  });

  it('evicts the oldest-inserted, and only it, once past DECODE_CACHE_MAX', () => {
    for (let i = 0; i <= DECODE_CACHE_MAX; i++) {
      setCachedLink(`links/${i}.enc`, 1, 1, link(`t${i}`));
    }
    expect(getCachedLink('links/0.enc', 1, 1)).toBeUndefined();
    // Only the oldest goes: the entry behind it and the write that triggered the
    // eviction are both still resident. Insertion order, not recency — a re-`set` does
    // not move a key's position, so a hot entry can be evicted before a cold one. That
    // is the trade the sizing pays for: a HIT stays one bare Map lookup, with no
    // delete+set on the all-hits hot path.
    expect(getCachedLink('links/1.enc', 1, 1)?.customTitle).toBe('t1');
    const newest = getCachedLink(`links/${DECODE_CACHE_MAX}.enc`, 1, 1);
    expect(newest?.customTitle).toBe(`t${DECODE_CACHE_MAX}`);
  });
});

// Lists, tags, pins and the settings blobs (expo-react queries.ts, `cachedEntity`): on
// expo every `items` write re-reads them once per mounted hook, so a re-parse per
// read was most of what a preview image landing still cost a first scroll.
describe('the small-entity cache', () => {
  it('serves a hit on the same version pair, the same object', () => {
    const list = { id: 'a', name: 'Work' };
    setCachedEntity('lists/a.enc', 1, 0, list);
    expect(getCachedEntity('lists/a.enc', 1, 0)).toBe(list);
  });

  it('misses when either axis moved', () => {
    setCachedEntity('lists/a.enc', 1, 0, { id: 'a' });
    expect(getCachedEntity('lists/a.enc', 2, 0)).toBeUndefined();
    expect(getCachedEntity('lists/a.enc', 1, 5)).toBeUndefined();
  });

  // A local settings write keeps `updatedAt` (frozen at the base), and its in-blob
  // `updatedAt` (the `itemUpdatedAt` axis) moves only if the clock did. Two writes in
  // the same millisecond move neither axis: only the write edge's drop catches the
  // second, as it does a link's.
  it('is dropped by the write edge, so a local edit is never served stale', () => {
    setCachedEntity('settings/general.enc', 1, 0, { theme: 'light' });
    dropCachedPath('settings/general.enc');
    expect(getCachedEntity('settings/general.enc', 1, 0)).toBeUndefined();
  });

  it('drops one entry on its own', () => {
    setCachedEntity('tags/a.enc', 1, 0, { id: 'a' });
    setCachedEntity('tags/b.enc', 1, 0, { id: 'b' });
    dropCachedEntity('tags/a.enc');
    expect(getCachedEntity('tags/a.enc', 1, 0)).toBeUndefined();
    expect(getCachedEntity('tags/b.enc', 1, 0)).toEqual({ id: 'b' });
  });
});

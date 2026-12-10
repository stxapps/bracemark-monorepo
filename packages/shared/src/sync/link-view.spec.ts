import type { Extraction } from './entities';
import type { LinkItem } from './items';
import { emptyQuery } from './link-query';
import {
  LINK_VIEW_FIELDS,
  type LinksResult,
  linksSignature,
  type LinkView,
  type LinkViewFields,
  previewsMoved,
  toLinkItem,
  toLinkView,
  withoutLockedRows,
} from './link-view';

// The joined fields, from the list under test — a new one joins every table here.
const VIEW_FIELD_KEYS = Object.keys(LINK_VIEW_FIELDS) as (keyof LinkViewFields)[];

const row = (id: string, updatedAt = 1, view: LinkViewFields = {}): LinkView => ({
  ...({
    path: `links/${id}.enc`,
    url: `https://example.com/${id}`,
    listId: 'my-list',
    tagIds: [],
    createdAt: 1,
    updatedAt,
  } satisfies LinkItem),
  ...view,
});

const page = (links: LinkView[], extra: Partial<LinksResult> = {}): LinksResult => ({
  links,
  pinnedCount: 0,
  total: links.length,
  hasMore: false,
  query: emptyQuery(),
  limit: 50,
  ...extra,
});

// A changed value for one joined field, whatever its type.
const changed = (field: keyof LinkViewFields): LinkViewFields => ({ [field]: `new-${field}` });

describe('linksSignature', () => {
  // Blind to the joined fields, or a preview landing reads as a row change: it
  // lights the refresh pill instead of promoting while engaged, and a reader
  // scrolled down sees bare urls until they press it.
  it.each(VIEW_FIELD_KEYS)('does not move when only %s changes', (field) => {
    const held = page([row('a'), row('b')]);
    const next = page([row('a', 1, changed(field)), row('b')]);
    expect(linksSignature(next)).toBe(linksSignature(held));
  });

  // Each of these is a real row change and must stage behind the pill while
  // engaged — an equal signature would let it repaint under the reader.
  it.each([
    ['a link edited', page([row('a', 2), row('b')])],
    ['the order', page([row('b'), row('a')])],
    ['a link added', page([row('a'), row('b'), row('c')])],
    ['the pinned count', page([row('a'), row('b')], { pinnedCount: 1 })],
    ['the total', page([row('a'), row('b')], { total: 9 })],
    ['an unknown total', page([row('a'), row('b')], { total: undefined })],
    ['hasMore', page([row('a'), row('b')], { hasMore: true })],
  ])('moves on %s', (_, next) => {
    expect(linksSignature(next)).not.toBe(linksSignature(page([row('a'), row('b')])));
  });
});

describe('previewsMoved', () => {
  it.each(VIEW_FIELD_KEYS)('is true when %s lands on a row', (field) => {
    const held = page([row('a'), row('b')]);
    expect(previewsMoved(held, page([row('a'), row('b', 1, changed(field))]))).toBe(true);
  });

  // Web's Dexie read builds new row objects on every re-run. Going by identity,
  // every unrelated write would repaint the list while the reader is scrolled.
  it('is false for fresh row objects with equal fields', () => {
    const view = { title: 'Title', imageId: 'img' };
    const held = page([row('a', 1, view), row('b')]);
    expect(previewsMoved(held, page([row('a', 1, { ...view }), row('b')]))).toBe(false);
  });

  // Expo's read shares unchanged rows (expo-react queries.ts, `viewOf`).
  it('is false for the same row objects', () => {
    const links = [row('a', 1, { title: 'Title' }), row('b')];
    expect(previewsMoved(page(links), page([...links]))).toBe(false);
  });
});

describe('toLinkView / toLinkItem', () => {
  // An extraction carrying every field the join reads.
  const extraction: Extraction = {
    id: 'a',
    title: 'Extracted',
    imageId: 'extracted-img',
    readModeId: 'read',
    pageCopyId: 'copy',
    screenshotId: 'shot',
    facets: {},
    createdAt: 1,
    updatedAt: 1,
  };

  it("lets the user's override win, and falls back to the extraction without one", () => {
    const plain = row('a');
    expect(toLinkView(plain, extraction)).toMatchObject({
      title: 'Extracted',
      imageId: 'extracted-img',
    });
    const custom = { ...plain, customTitle: 'Mine', customImageId: 'my-img' };
    expect(toLinkView(custom, extraction)).toMatchObject({ title: 'Mine', imageId: 'my-img' });
  });

  // The write edge's guarantee: a row snapshot goes back as exactly the stored
  // link. A joined key left behind rides the blob to every device unreported.
  it('strips every joined field, giving back the link the view was built from', () => {
    const link = row('a');
    const view = toLinkView(link, extraction);
    for (const field of VIEW_FIELD_KEYS) expect(view[field]).toBeDefined();
    expect(toLinkItem(view)).toEqual(link);
  });

  // `linkSchema` is loose so a newer client's field round-trips through this one;
  // a strip that picked the known fields instead would drop it on every edit.
  it("keeps a field it doesn't know", () => {
    const fromNewerClient = { ...row('a'), futureField: 'kept' } as LinkItem;
    expect(toLinkItem(toLinkView(fromNewerClient, extraction))).toEqual(fromNewerClient);
  });
});

describe('withoutLockedRows', () => {
  const inList = (id: string, listId: string): LinkView => ({ ...row(id), listId });

  it('returns the same page when nothing is locked or nothing is in a locked list', () => {
    const held = page([inList('a', 'one'), inList('b', 'two')], { pinnedCount: 1, total: 2 });
    expect(withoutLockedRows(held, new Set())).toBe(held);
    expect(withoutLockedRows(held, new Set(['three']))).toBe(held);
  });

  it('drops a locked list’s rows, pinned ones from the pinned count, and the exact total', () => {
    const held = page(
      [inList('p1', 'secret'), inList('p2', 'one'), inList('a', 'secret'), inList('b', 'one')],
      {
        pinnedCount: 2,
        total: 4,
      },
    );

    const shown = withoutLockedRows(held, new Set(['secret']));

    expect(shown.links.map((l) => l.path)).toEqual(['links/p2.enc', 'links/b.enc']);
    expect(shown.pinnedCount).toBe(1);
    expect(shown.total).toBeUndefined();
  });

  it('drops every row of every locked list, descendants included as the set names them', () => {
    const held = page([inList('a', 'parent'), inList('b', 'child'), inList('c', 'open')], {
      pinnedCount: 0,
    });

    const shown = withoutLockedRows(held, new Set(['parent', 'child']));

    expect(shown.links.map((l) => l.path)).toEqual(['links/c.enc']);
    expect(shown.pinnedCount).toBe(0);
  });
});

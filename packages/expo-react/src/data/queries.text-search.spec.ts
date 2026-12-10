// Specs for the title/text walk of `readLinks` (queries.ts, `walkWithExtractionSearch`),
// on real SQLite through the node:sqlite shim — web-react's queries.spec.ts asserts
// the same cases against Dexie.
//
// A basic search's `text` clause, and the advanced `title` one, need each link's
// extraction, so their walk joins as it goes. It used to gather every link and join
// every extraction before paging, as one block of the JS thread: 1.6–2.3 s at 10,000
// links on an AVD, whatever the query matched (docs/client-queries.md, _IndexedDB
// indexes do the heavy lifting_, **measured**). What must not move: the page is the
// browse view's order filtered, across chunks, and a match that only a title holds is
// found. What must hold now: it stops at the page, and a long walk hands the thread
// back between chunks.

import { sql } from 'drizzle-orm';

import {
  emptyQuery,
  EXTRACTIONS_PREFIX,
  type LinkQuery,
  LINKS_PREFIX,
  pathFromId,
  utf8,
} from '@stxapps/shared';

import { getDb } from './db';
import { putItemsTx } from './item-store';
import { toItemRecord } from './projection';
import { readLinks } from './queries';

jest.mock('expo-sqlite', () => require('../testing/node-sqlite'));
jest.mock('expo-file-system', () => require('../testing/memory-file-system'));
jest.mock('@stxapps/expo-crypto/lib/ids', () => ({ newId: () => globalThis.crypto.randomUUID() }));
jest.mock('@stxapps/expo-crypto', () => ({ newId: () => globalThis.crypto.randomUUID() }));
// The keys each `bulkGetItems` call asks for, counted inside the module: queries.ts
// holds its own binding to the function, so a spy set on the module afterwards
// would see nothing (and a spec bounding the reads would pass on any walk).
const mockKeysRead: number[] = [];
jest.mock('./item-store', () => {
  const actual = jest.requireActual('./item-store') as typeof import('./item-store');
  return {
    ...actual,
    bulkGetItems: (paths: string[]) => {
      mockKeysRead.push(paths.length);
      return actual.bulkGetItems(paths);
    },
  };
});

// `count` links, newest first by `updatedAt` so the order is the seed's, every url on
// example.com, and an extraction title for the ids `titles` names.
function seedLibrary(
  count: number,
  titles: Record<number, string> = {},
  lists: Record<number, string> = {},
): void {
  const records: ReturnType<typeof toItemRecord>[] = [];
  for (let i = 0; i < count; i++) {
    const id = `link-${String(i).padStart(4, '0')}`;
    const stamp = 1_000_000 - i;
    const link = {
      url: `https://example.com/${id}`,
      listId: lists[i] ?? 'my-list',
      tagIds: [],
      createdAt: stamp,
      updatedAt: stamp,
    };
    records.push(toItemRecord(pathFromId(id, LINKS_PREFIX), stamp, utf8(JSON.stringify(link))));
    if (titles[i] !== undefined) {
      const extraction = { id, facets: {}, title: titles[i], createdAt: 1, updatedAt: 1 };
      records.push(
        toItemRecord(pathFromId(id, EXTRACTIONS_PREFIX), 1, utf8(JSON.stringify(extraction))),
      );
    }
  }
  getDb().transaction((tx) => {
    putItemsTx(tx, records);
  });
}

// Seeding hundreds of rows, then reading them, can pass jest's default 5 s under a
// parallel test run.
const SEED_TIMEOUT_MS = 20_000;
jest.setTimeout(SEED_TIMEOUT_MS);

const textQuery = (words: string[]): LinkQuery => {
  const query = emptyQuery();
  query.text.all = words;
  return query;
};
const paths = (links: { path: string }[]) => links.map((link) => link.path);

beforeEach(() => {
  getDb().run(sql`DELETE FROM items`);
  mockKeysRead.length = 0;
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('pages a word every link holds in the browse order, across chunks', async () => {
  seedLibrary(450);

  const browse = await readLinks(emptyQuery(), 300);
  const search = await readLinks(textQuery(['example']), 300);

  expect(paths(search.links)).toEqual(paths(browse.links));
  expect(search.hasMore).toBe(true);
  expect(search.total).toBeUndefined();
});

it('finds a word that only a title holds, wherever it sorts', async () => {
  seedLibrary(450, { 3: 'A needle near the top', 430: 'Another NEEDLE, far down' });

  const search = await readLinks(textQuery(['needle']), 50);

  expect(paths(search.links)).toEqual([
    pathFromId('link-0003', LINKS_PREFIX),
    pathFromId('link-0430', LINKS_PREFIX),
  ]);
  expect(search.hasMore).toBe(false);
});

it('stops reading once the page is full', async () => {
  seedLibrary(600);

  const search = await readLinks(textQuery(['example']), 10);

  expect(search.links).toHaveLength(10);
  expect(search.hasMore).toBe(true);
  // One chunk's extractions, then the page's own join — not the 600 extractions
  // the old walk joined before it could page.
  const keysRead = mockKeysRead.reduce((sum, keys) => sum + keys, 0);
  expect(keysRead).toBeGreaterThan(0);
  expect(keysRead).toBeLessThan(500);
});

// The lock's enforcement edge: the links hook folds a locked list's coverage into
// `lists.none` (excludeLists), and the title/text walk must apply it like every other
// read path. Only the end-to-end lock specs caught its removal before.
it('never returns a link from a list the query excludes, for a text or a title clause', async () => {
  seedLibrary(
    450,
    { 3: 'A needle in a locked list', 430: 'Another needle, far down' },
    { 3: 'locked-list' },
  );
  const text = textQuery(['needle']);
  text.lists.none = ['locked-list'];
  const title = emptyQuery();
  title.title.all = ['needle'];
  title.lists.none = ['locked-list'];

  for (const query of [text, title]) {
    const search = await readLinks(query, 50);
    expect(paths(search.links)).toEqual([pathFromId('link-0430', LINKS_PREFIX)]);
  }
});

it('finds nothing in a library that holds the word nowhere', async () => {
  seedLibrary(450);

  const search = await readLinks(textQuery(['zqxjvk']), 50);

  expect(search.links).toEqual([]);
  expect(search.hasMore).toBe(false);
});

// The walk was one block: a timer due before it started could not run until it
// ended. With a slow clock — every chunk "takes" longer than the slice — it must
// hand the thread back, so the timer runs while the walk is still going.
it('hands the thread back between chunks of a long walk', async () => {
  seedLibrary(1000);
  let clock = 0;
  jest.spyOn(performance, 'now').mockImplementation(() => (clock += 10));
  const order: string[] = [];

  setTimeout(() => order.push('timer'), 0);
  await readLinks(textQuery(['zqxjvk']), 50).then(() => order.push('read'));

  expect(order).toEqual(['timer', 'read']);
});

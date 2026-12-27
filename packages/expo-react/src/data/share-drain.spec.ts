// The iOS drain against the REAL store and the REAL sync engine. The share extension
// uploads a share as soon as Save is tapped, so it can be edited on another device
// before this app opens and drains the same draft. Sync keeps a queued local write over
// whatever the server holds (docs/local-first-sync.md, _conflict policy_), so a drain
// that writes the draft again undoes that edit, and nothing reports it.
//
// share-store.spec.ts stubs the store and covers the drain's files. Only the native
// seams and the server are fakes here.
import { Platform } from 'react-native';
import { sql } from 'drizzle-orm';

import {
  ARCHIVE_ID,
  DEFAULT_LIST_ID,
  EXTRACTIONS_PREFIX,
  filesSignEndpoint,
  LINKS_PREFIX,
  LISTS_PREFIX,
  opsCommitEndpoint,
  opsListEndpoint,
  pathFromId,
  TAGS_PREFIX,
  utf8,
} from '@stxapps/shared';

import { runIncrementalSync, type SyncDeps } from '../sync/engine';
import { getBlob, putBlob } from '../sync/r2';
import { Directory as MemDirectory, resetFileSystem } from '../testing/memory-file-system';
import { getDb } from './db';
import { getItem } from './item-store';
import { listPendingOps } from './pending-store';
import { drainShareOutbox, type ShareDraft } from './share-store';
import { beginInitialSync, markFirstSyncDone } from './sync-store';

jest.mock('expo-sqlite', () => require('../testing/node-sqlite'));
jest.mock('expo-file-system', () => require('../testing/memory-file-system'));
jest.mock('expo-file-system/legacy', () => ({
  FileSystemUploadType: { BINARY_CONTENT: 'BINARY_CONTENT' },
  uploadAsync: jest.fn(),
}));
jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
// Blobs cross as plaintext: what they say is the point, not how they are sealed.
jest.mock('@stxapps/expo-crypto', () => ({
  encryptEntity: jest.fn(async (_key: Uint8Array, bytes: Uint8Array) => bytes),
  decryptEntity: jest.fn(async (_key: Uint8Array, bytes: Uint8Array) => bytes),
  newId: () => globalThis.crypto.randomUUID(),
}));
jest.mock('@stxapps/expo-crypto/lib/ids', () => ({
  newId: () => globalThis.crypto.randomUUID(),
}));
jest.mock('../sync/r2', () => ({
  ...jest.requireActual<typeof import('../sync/r2')>('../sync/r2'),
  getBlob: jest.fn(),
  putBlob: jest.fn(),
}));
jest.mock('./session-store', () => ({
  getSession: () => ({ username: 'alice', encryptionKey: new Uint8Array(32) }),
}));
jest.mock('./app-group', () => ({
  appGroupDir: () => {
    const { Directory, Paths } =
      jest.requireMock<typeof import('../testing/memory-file-system')>('expo-file-system');
    return new Directory(Paths.document, 'group');
  },
}));

const USER = 'alice';
const LINK = pathFromId('l_shared', LINKS_PREFIX);
const EXTRACTION = pathFromId('l_shared', EXTRACTIONS_PREFIX);
const SHARED_AT = 1_700_000_000_000;

const draft: ShareDraft = {
  id: 'l_shared',
  owner: USER,
  url: 'https://example.com/page',
  title: 'From the share sheet',
  listId: DEFAULT_LIST_ID,
  tagIds: [],
  newTags: [],
  newLists: [],
  sharedAt: SHARED_AT,
};

// --- the server: the newest op per path, and the blob it points at ---------------

let clock: number;
let blobs: Map<string, string>;
let log: Map<string, { op: 'put' | 'delete'; path: string; updatedAt: number }>;

function serverPut(path: string, entity: object): void {
  blobs.set(path, JSON.stringify(entity));
  log.set(path, { op: 'put', path, updatedAt: ++clock });
}

function serverDelete(path: string): void {
  blobs.delete(path);
  log.set(path, { op: 'delete', path, updatedAt: ++clock });
}

const onServer = (path: string) => JSON.parse(blobs.get(path) ?? 'null');

const deps: SyncDeps = {
  username: USER,
  encryptionKey: new Uint8Array(32),
  api: {
    call: async (endpoint: unknown, input: Record<string, unknown>) => {
      if (endpoint === opsListEndpoint) {
        const all = [...log.values()].sort((a, b) => a.updatedAt - b.updatedAt);
        return {
          ops: all.filter((op) => op.updatedAt > (input.since as number)),
          oldestUpdatedAt: 1,
          newestUpdatedAt: clock,
          hasMore: false,
        };
      }
      if (endpoint === filesSignEndpoint) {
        return { urls: (input.paths as string[]).map((path) => ({ path, url: path })) };
      }
      if (endpoint === opsCommitEndpoint) {
        const ops = input.ops as { op: 'put' | 'delete'; path: string }[];
        const results = ops.map(({ op, path }) => {
          log.set(path, { op, path, updatedAt: ++clock });
          return { path, updatedAt: clock };
        });
        return { results, failed: [] };
      }
      throw new Error('unexpected endpoint');
    },
  } as unknown as SyncDeps['api'],
};

const sync = () => runIncrementalSync(deps);

// What the share extension's own upload left on the server (share-upload.ts).
const uploaded = {
  url: draft.url,
  listId: draft.listId,
  tagIds: draft.tagIds,
  createdAt: SHARED_AT,
  updatedAt: SHARED_AT,
};

const outbox = () => new MemDirectory('file:///document/group/share/outbox');

function seedOutbox(fields: Partial<ShareDraft> = {}): void {
  outbox().create({ intermediates: true, idempotent: true });
  const { File } =
    jest.requireMock<typeof import('../testing/memory-file-system')>('expo-file-system');
  new File(outbox(), `${draft.id}.json`).writeSync(JSON.stringify({ ...draft, ...fields }));
}

async function local(path: string) {
  const row = await getItem(path);
  return row?.data ? JSON.parse(new TextDecoder().decode(row.data)) : null;
}

const os = Platform.OS;
beforeAll(() => {
  Platform.OS = 'ios';
});
afterAll(() => {
  Platform.OS = os;
});

beforeEach(async () => {
  clock = 1000;
  blobs = new Map();
  log = new Map();
  jest.mocked(getBlob).mockImplementation(async (url) => utf8(blobs.get(url) ?? ''));
  jest.mocked(putBlob).mockImplementation(async (url, blob) => {
    blobs.set(url, new TextDecoder().decode(blob as Uint8Array));
    return 'receipt';
  });
  const tables = getDb().all<{ name: string }>(
    sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  );
  for (const { name } of tables) getDb().run(sql.raw(`DELETE FROM "${name}"`));
  resetFileSystem();
  await beginInitialSync(USER);
  await markFirstSyncDone(USER, clock, '');
});

it('keeps an edit another device made to a share it already has', async () => {
  serverPut(LINK, {
    ...uploaded,
    listId: ARCHIVE_ID,
    customTitle: 'Mine',
    updatedAt: SHARED_AT + 1,
  });
  serverPut(EXTRACTION, {
    id: draft.id,
    title: 'From the page',
    facets: {},
    createdAt: SHARED_AT,
    updatedAt: SHARED_AT + 1,
  });
  seedOutbox();

  await sync();
  expect(await drainShareOutbox()).toEqual([LINK]);
  await sync();

  for (const link of [onServer(LINK), await local(LINK)]) {
    expect(link).toMatchObject({ listId: ARCHIVE_ID, customTitle: 'Mine' });
  }
  expect(onServer(EXTRACTION).title).toBe('From the page');
  expect(outbox().list()).toEqual([]);
});

// The upload is best-effort: with nothing on the server, the draft is the only copy.
it('saves and pushes a share whose upload never landed', async () => {
  seedOutbox();

  await sync();
  expect(await drainShareOutbox()).toEqual([LINK]);
  await sync();

  expect(onServer(LINK)).toEqual(uploaded);
  expect(onServer(EXTRACTION).title).toBe('From the share sheet');
  expect(await listPendingOps(USER)).toEqual([]);
});

// A drain that died after the link and before the title is run again on the next launch.
it('still adds the title to a link that landed without one', async () => {
  serverPut(LINK, uploaded);
  seedOutbox();

  await sync();
  await drainShareOutbox();

  expect((await local(EXTRACTION)).title).toBe('From the share sheet');
});

// The sheet can offer a list another device has deleted since. The upload can't check,
// so it leaves the link in a list that is gone, and the drain is what moves it.
it('still moves an uploaded share out of a list that is gone', async () => {
  serverPut(LINK, { ...uploaded, listId: 'list-gone', customTitle: 'Mine' });
  seedOutbox({ listId: 'list-gone' });

  await sync();
  await drainShareOutbox();
  await sync();

  expect(onServer(LINK)).toMatchObject({ listId: DEFAULT_LIST_ID, customTitle: 'Mine' });
});

it('leaves a share alone in a list only the other device’s edit knows', async () => {
  serverPut(LINK, { ...uploaded, listId: 'list-not-here-yet' });
  seedOutbox();

  await sync();
  await drainShareOutbox();
  await sync();

  expect(onServer(LINK).listId).toBe('list-not-here-yet');
  expect(blobs.has(pathFromId('list-not-here-yet', LISTS_PREFIX))).toBe(false);
});

// What a share creates is uploaded with it, so another device can delete that too. A
// deleted tag's id stays on its links (it is skipped at read time), so writing the tag
// again would put it back on every one of them.
describe('a list or tag the share created', () => {
  const tag = { id: 't_new', name: 'typo', rank: 'a1' };
  const list = { id: 'list-new', name: 'Trips', rank: 'a1' };
  const TAG = pathFromId(tag.id, TAGS_PREFIX);
  const LIST = pathFromId(list.id, LISTS_PREFIX);
  const created = { listId: list.id, tagIds: [tag.id], newTags: [tag], newLists: [list] };

  it('is created with a share whose upload never landed', async () => {
    seedOutbox(created);

    await sync();
    await drainShareOutbox();
    await sync();

    expect(onServer(TAG)).toMatchObject(tag);
    expect(onServer(LIST)).toMatchObject(list);
    expect(onServer(LINK)).toMatchObject({ listId: list.id, tagIds: [tag.id] });
  });

  it('stays deleted when another device deleted it', async () => {
    serverPut(LINK, { ...uploaded, tagIds: [tag.id], updatedAt: SHARED_AT + 1 });
    serverDelete(TAG);
    serverDelete(LIST);
    seedOutbox(created);

    await sync();
    await drainShareOutbox();
    await sync();

    expect(onServer(TAG)).toBeNull();
    expect(onServer(LIST)).toBeNull();
    expect(onServer(LINK).listId).toBe(DEFAULT_LIST_ID);
  });

  // A list can't be deleted while it holds a link, so this is a list that was lost.
  it('is created again for a link that is still in the list', async () => {
    serverPut(LINK, { ...uploaded, listId: list.id });
    seedOutbox(created);

    await sync();
    await drainShareOutbox();
    await sync();

    expect(onServer(LIST)).toMatchObject(list);
    expect(onServer(LINK).listId).toBe(list.id);
  });
});

// The upload leaves the read-mode copy to the app, so by the drain another device may
// have taken its own, or taken one and deleted it.
describe('the read-mode copy of a share it already has', () => {
  const NAME = '0A1B2C3D-0000-4000-8000-000000000001.json';

  function seedCopy(): void {
    const { Directory, File } =
      jest.requireMock<typeof import('../testing/memory-file-system')>('expo-file-system');
    const dir = new Directory('file:///document/group/share/copies');
    dir.create({ intermediates: true, idempotent: true });
    const block = { id: 'b0', kind: 'paragraph', runs: [{ text: 'Words.' }] };
    const doc = { version: 1, capturedAt: 1, blocks: [block] };
    new File(dir, NAME).writeSync(JSON.stringify(doc));
    seedOutbox({ readModeFile: NAME });
  }

  const extraction = (fields: object, readMode?: object) => ({
    id: draft.id,
    title: 'From the page',
    ...fields,
    facets: readMode ? { readMode } : {},
    createdAt: SHARED_AT,
    updatedAt: SHARED_AT,
  });
  const done = { status: 'done', extractedAt: SHARED_AT, extractedBy: 'extension:fg', attempts: 0 };

  it('is stored when there is none', async () => {
    serverPut(LINK, uploaded);
    serverPut(EXTRACTION, extraction({}));
    seedCopy();

    await sync();
    await drainShareOutbox({ keepReadMode: true });

    expect((await local(EXTRACTION)).readModeId).toEqual(expect.any(String));
  });

  it.each([
    ['taken', { readModeId: 'f_theirs' }, done],
    ['deleted', {}, { ...done, removedAt: SHARED_AT + 1 }],
  ])('leaves one another device has %s', async (_what, fields, facet) => {
    serverPut(LINK, uploaded);
    serverPut(EXTRACTION, extraction(fields, facet));
    seedCopy();

    await sync();
    await drainShareOutbox({ keepReadMode: true });

    expect(await local(EXTRACTION)).toEqual(extraction(fields, facet));
    expect(outbox().list()).toEqual([]);
  });
});

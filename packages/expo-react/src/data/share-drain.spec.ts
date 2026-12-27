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

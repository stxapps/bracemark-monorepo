// bulkWriteEntities, set-at-a-time: one stamp read, one batched put and one
// batched enqueue per call, where it used to issue a select, a put and an
// enqueue per entity (docs/data-lifecycle.md, _readings — expo_). What must not
// move with it is the contract the per-entity loop kept: each path's pending op
// carries the server stamp its row held BEFORE the write, rows are full-replace,
// junction rows follow their row, and a path repeated within one call ends as
// the last of its entries. Real in-memory SQLite over the real DDL and the real
// drizzle driver, as in item-store.spec.ts — the batching IS the SQL, so a
// stubbed store would prove nothing.

import { sql } from 'drizzle-orm';
import { File } from 'expo-file-system';

import {
  FILES_PREFIX,
  LINKS_PREFIX,
  linkSchema,
  pathFromId,
  PINS_PREFIX,
  pinSchema,
  ranksBetween,
  utf8,
} from '@stxapps/shared';

import {
  listFileUris,
  readFileBytes,
  resetFileSystem,
  writeFileBytes,
} from '../testing/memory-file-system';
import { getDb, items, itemTagIds, rowsPerStatement, syncMeta } from './db';
import { dataFileFor } from './file-store';
import { getItem, putItemsTx } from './item-store';
import {
  bulkDeletePins,
  bulkWriteEntities,
  bulkWritePins,
  writeFile,
  writeLink,
  writePin,
} from './mutations';
import { listPendingOps } from './pending-store';
import { parseBlob, toItemRecord } from './projection';
import { readPins } from './queries';
import { seedNewAccount } from './sync-store';

jest.mock('expo-sqlite', () => require('../testing/node-sqlite'));
jest.mock('expo-file-system', () => require('../testing/memory-file-system'));
// file-store imports the expo-crypto barrel, whose native quick-crypto can't
// load here; nothing below encrypts. Ids stay unique per call (export-import.spec.ts).
jest.mock('@stxapps/expo-crypto', () => ({
  newId: () => globalThis.crypto.randomUUID(),
}));
jest.mock('@stxapps/expo-crypto/lib/ids', () => ({
  newId: () => globalThis.crypto.randomUUID(),
}));

const USER = 'alice';

const link = (n: number, tagIds: string[] = []) => ({
  url: `https://example.com/${n}`,
  listId: 'my-list',
  tagIds,
  createdAt: 1000 + n,
  updatedAt: 1000 + n,
});
const linkPath = (n: number) => pathFromId(`l_${String(n).padStart(4, '0')}`, LINKS_PREFIX);

beforeEach(async () => {
  const tables = getDb().all<{ name: string }>(
    sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  );
  for (const { name } of tables) getDb().run(sql.raw(`DELETE FROM "${name}"`));
  await seedNewAccount(USER);
});

it('refuses a late import batch after another account owns the store', async () => {
  getDb().delete(syncMeta).run();
  await seedNewAccount('bob');
  await expect(bulkWriteEntities(USER, [{ path: linkPath(1), data: link(1) }])).rejects.toThrow(
    /no longer signed in/,
  );
  expect(getDb().select().from(items).all()).toHaveLength(0);
  expect(await listPendingOps(USER)).toHaveLength(0);
});

it('writes more entities than one statement holds, each row and op intact', async () => {
  // Past several multi-row statements for both tables, and not a multiple of either.
  const count = rowsPerStatement(items) * 5 + 7;
  const entries = Array.from({ length: count }, (_, n) => ({ path: linkPath(n), data: link(n) }));

  await bulkWriteEntities(USER, entries);

  const rows = getDb().select().from(items).all();
  expect(rows).toHaveLength(count);
  const last = await getItem(linkPath(count - 1));
  expect(last?.itemUrl).toBe(`https://example.com/${count - 1}`);
  expect(last?.itemCreatedAt).toBe(1000 + count - 1);
  const ops = await listPendingOps(USER);
  expect(ops).toHaveLength(count);
  expect(new Set(ops.map((op) => op.writeId)).size).toBe(count);
  expect(ops.every((op) => op.op === 'put' && op.baseUpdatedAt === 0)).toBe(true);
});

it('queues each path against the server stamp its row held before the write', async () => {
  // Two paths already stored at distinct server stamps, one brand new.
  getDb().transaction((tx) =>
    putItemsTx(tx, [
      toItemRecord(linkPath(1), 5000, utf8(JSON.stringify(link(1)))),
      toItemRecord(linkPath(2), 7000, utf8(JSON.stringify(link(2)))),
    ]),
  );

  await bulkWriteEntities(USER, [
    { path: linkPath(1), data: { ...link(1), url: 'https://example.com/changed' } },
    { path: linkPath(2), data: link(2) },
    { path: linkPath(3), data: link(3) },
  ]);

  const bases = Object.fromEntries(
    (await listPendingOps(USER)).map((op) => [op.path, op.baseUpdatedAt]),
  );
  expect(bases).toEqual({ [linkPath(1)]: 5000, [linkPath(2)]: 7000, [linkPath(3)]: 0 });
  // The stored row keeps its server stamp (the engine restamps on commit) and
  // takes the new bytes whole.
  const changed = await getItem(linkPath(1));
  expect(changed?.updatedAt).toBe(5000);
  expect(changed?.itemUrl).toBe('https://example.com/changed');
});

it('replaces a row whole, junction rows included', async () => {
  await bulkWriteEntities(USER, [{ path: linkPath(1), data: link(1, ['t_a', 't_b']) }]);
  await bulkWriteEntities(USER, [{ path: linkPath(1), data: link(1, ['t_c']) }]);

  const tags = getDb().select().from(itemTagIds).all();
  expect(tags).toEqual([{ path: linkPath(1), tagId: 't_c' }]);
});

it('ends a path repeated within one call as its last entry, as one write at a time would', async () => {
  await bulkWriteEntities(USER, [
    { path: linkPath(1), data: link(1, ['t_a']) },
    { path: linkPath(2), data: link(2) },
    { path: linkPath(1), data: { ...link(1, ['t_a']), url: 'https://example.com/second' } },
  ]);

  const stored = await getItem(linkPath(1));
  expect(parseBlob(stored?.data ?? undefined, linkSchema)?.url).toBe('https://example.com/second');
  expect(getDb().select().from(itemTagIds).all()).toEqual([{ path: linkPath(1), tagId: 't_a' }]);
  expect(await listPendingOps(USER)).toHaveLength(2);
});

describe('writeLink', () => {
  const stored = async (n: number) => {
    const row = await getItem(linkPath(n));
    return [row?.itemCreatedAt, row?.itemUpdatedAt];
  };
  const fresh = (n: number) => ({ ...link(n), path: linkPath(n), createdAt: 0, updatedAt: 0 });

  // The columns the links list sorts by. A share landing late passes the time it was shared.
  it('dates a link by the time it is given, and by the clock otherwise', async () => {
    const sharedAt = 1_700_000_000_000;
    await writeLink(USER, { ...fresh(1), createdAt: sharedAt }, {}, sharedAt);
    expect(await stored(1)).toEqual([sharedAt, sharedAt]);

    const before = Date.now();
    await writeLink(USER, fresh(2), {});
    const [createdAt, updatedAt] = await stored(2);
    expect(createdAt).toBeGreaterThanOrEqual(before);
    expect(updatedAt).toBe(createdAt);
  });
});

// writeFile puts a PLAINTEXT blob on disk (file-store.ts), outside anything a
// transaction can roll back. Copied before the ownership check, it would land for
// an account that had already signed out — after clearData's wipe, with no row to
// find it by.
describe('writeFile', () => {
  const picked = 'file:///cache/picked.png';
  const bytes = new Uint8Array([1, 2, 3]);
  const path = pathFromId('f_1', FILES_PREFIX);

  beforeEach(() => {
    resetFileSystem();
    writeFileBytes(picked, bytes);
  });

  it('copies the file into the store, then flags the row and queues its upload', async () => {
    await writeFile(USER, 'f_1', new File(picked));

    expect(readFileBytes(dataFileFor(path).uri)).toEqual(bytes);
    expect((await getItem(path))?.hasDataFile).toBeTruthy();
    expect((await listPendingOps(USER)).map((op) => op.path)).toEqual([path]);
  });

  it('leaves no plaintext on disk once another account owns the store', async () => {
    getDb().delete(syncMeta).run();
    await seedNewAccount('bob');

    await expect(writeFile(USER, 'f_1', new File(picked))).rejects.toThrow(/no longer signed in/);

    expect(listFileUris()).toEqual([picked]);
    expect(getDb().select().from(items).all()).toHaveLength(0);
  });
});

// Pin reordering writes back the pin readPins handed it (usePinMutations,
// moveBeside), and readPins hands it back under its path's id — so a pin whose
// stored copy names another link has that copy set right by its next write.
it('stores the path id when a pin read through readPins is written back', async () => {
  const [rankA, rankB] = ranksBetween(null, null, 2);
  const path = pathFromId('lnk-a', PINS_PREFIX);
  await bulkWriteEntities(USER, [
    { path, data: { id: 'lnk-b', rank: rankA, createdAt: 1, updatedAt: 1 } },
  ]);

  const [pin] = await readPins();
  await writePin(USER, pin, { rank: rankB });

  const stored = parseBlob((await getItem(path))?.data ?? undefined, pinSchema);
  expect(stored).toMatchObject({ id: 'lnk-a', rank: rankB });
});

// A bulk-edit Pin / Unpin over a selection: every pin in one transaction, stamped
// and validated as writePin does it (web's mutations.spec has the same pair).
describe('bulkWritePins / bulkDeletePins', () => {
  const pin = (id: string, rank: string) => ({
    id,
    rank,
    createdAt: 0,
    updatedAt: 0,
    path: pathFromId(id, PINS_PREFIX),
  });

  it('writes every pin, stamped, with its pending op, in one transaction', async () => {
    const [r0, r1] = ranksBetween(null, null, 2);
    const transaction = jest.spyOn(getDb(), 'transaction');

    await bulkWritePins(USER, [pin('l_a', r0), pin('l_b', r1)]);

    expect(transaction).toHaveBeenCalledTimes(1);
    transaction.mockRestore();
    const pins = await readPins();
    expect(pins.map((p) => p.id).sort()).toEqual(['l_a', 'l_b']);
    expect(pins.every((p) => p.createdAt > 0 && p.updatedAt > 0)).toBe(true);
    expect((await listPendingOps(USER)).map((op) => op.path).sort()).toEqual([
      pathFromId('l_a', PINS_PREFIX),
      pathFromId('l_b', PINS_PREFIX),
    ]);
  });

  it('writes none of the batch when one pin is invalid', async () => {
    await expect(
      bulkWritePins(USER, [pin('l_a', 'a0'), { ...pin('l_b', 'a1'), rank: 1 as never }]),
    ).rejects.toThrow(/invalid pin l_b/);
    expect(await readPins()).toEqual([]);
    expect(await listPendingOps(USER)).toHaveLength(0);
  });

  it('deletes every pin and queues one delete each, in one transaction', async () => {
    const ranks = ranksBetween(null, null, 3);
    await bulkWritePins(USER, [pin('l_a', ranks[0]), pin('l_b', ranks[1]), pin('l_c', ranks[2])]);
    const transaction = jest.spyOn(getDb(), 'transaction');

    await bulkDeletePins(USER, ['l_a', 'l_c']);

    expect(transaction).toHaveBeenCalledTimes(1);
    transaction.mockRestore();
    expect((await readPins()).map((p) => p.id)).toEqual(['l_b']);
    const deletes = (await listPendingOps(USER)).filter((op) => op.op === 'delete');
    expect(deletes.map((op) => op.path).sort()).toEqual([
      pathFromId('l_a', PINS_PREFIX),
      pathFromId('l_c', PINS_PREFIX),
    ]);
  });
});

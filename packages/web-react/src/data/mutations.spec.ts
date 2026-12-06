// Local write-edge specs. The load-bearing property here is ATOMICITY: a write puts
// the record and enqueues its pending op in ONE transaction, so the local store and
// the durable queue can never disagree about whether an edit happened. Everything
// downstream leans on it — the sync engine treats a queued op as proof that bytes
// exist for it (engine.ts uploadOne), so a half-write would produce an op nothing
// can ever satisfy.
//
// The read-merge writers (writeExtraction, writeSettingsGeneral) get the rest of the
// attention: they validate INSIDE the transaction, which is only safe if a rejected
// entity takes its pending op down with it.
//
// The BULK writers (bulkWriteLinks, bulkDeleteEntities) owe the same property over N
// paths at once, plus one the single-path spelling gets for free: they re-read each
// current blob inside their own transaction, so a caller's stale row snapshot can't
// resurrect a field a sync overwrote. Every bulk action in both apps rides them, so a
// regression here is a whole selection's worth of edits, not one. The selection-shaped
// writers above them (bulkWritePins/bulkDeletePins, removeKeptCopies) owe the same,
// and are counted in transactions: one per write, whatever the selection's size.

import {
  ARCHIVE_ID,
  DEFAULT_LIST_ID,
  EXTRACTIONS_PREFIX,
  FILES_PREFIX,
  LINK_TITLE_MAX,
  LINKS_PREFIX,
  newFacet,
  pathFromId,
  PINS_PREFIX,
  SETTINGS_GENERAL_PATH,
  SETTINGS_LAYOUT_PATH,
  UnreadablePathError,
  utf8,
} from '@stxapps/shared';

import { db } from './db';
import {
  assertExtractionWritable,
  bulkDeleteEntities,
  bulkDeletePins,
  bulkWriteEntities,
  bulkWriteLinks,
  bulkWritePins,
  removeKeptCopies,
  removeKeptCopy,
  writeExtraction,
  writeFile,
  writeLink,
  writeSettingsLayout,
} from './mutations';
import { type LinkItem, readExtraction, readLinkById, readPins } from './queries';
import { forgetUnreadablePaths, recordUnreadablePaths, seedNewAccount } from './sync-store';

const USER = 'alice';
const LINK_ID = 'l_a';
const PATH = pathFromId(LINK_ID, EXTRACTIONS_PREFIX);

function pendingFor(path: string) {
  return db.pendingOps.get([USER, path]);
}

beforeEach(async () => {
  await db.items.clear();
  await db.pendingOps.clear();
  await db.syncMeta.clear();
  await seedNewAccount(USER);
});

it('refuses a late local write after another account owns the store', async () => {
  await db.syncMeta.clear();
  await seedNewAccount('bob');
  await expect(
    writeExtraction(USER, LINK_ID, { fields: { title: 'old account' } }),
  ).rejects.toThrow(/no longer signed in/);
  expect(await db.items.count()).toBe(0);
  expect(await db.pendingOps.count()).toBe(0);
});

describe('writeExtraction', () => {
  it('refuses a link whose extraction the device could not open, and writes once it heals', async () => {
    // "No extraction here" is not "never extracted" while the path is recorded: a write
    // built on this view would overwrite the server's copy and the kept copies it names.
    await recordUnreadablePaths(USER, [{ path: PATH, updatedAt: 1000 }]);

    await expect(writeExtraction(USER, LINK_ID, { fields: { title: 'x' } })).rejects.toThrow(
      UnreadablePathError,
    );
    expect(await db.items.get(PATH)).toBeUndefined();
    expect(await pendingFor(PATH)).toBeUndefined();
    // Another link is unaffected.
    await writeExtraction(USER, 'l_b', { fields: { title: 'fine' } });
    expect((await readExtraction('l_b'))?.title).toBe('fine');

    const meta = await db.syncMeta.get(USER);
    if (!meta) throw new Error('no sync meta');
    await forgetUnreadablePaths(meta, [PATH]);
    await writeExtraction(USER, LINK_ID, { fields: { title: 'healed' } });
    expect((await readExtraction(LINK_ID))?.title).toBe('healed');
  });

  it('writes the record and its pending op together', async () => {
    await writeExtraction(USER, LINK_ID, { fields: { title: 'Google' } });

    expect((await readExtraction(LINK_ID))?.title).toBe('Google');
    expect(await pendingFor(PATH)).toMatchObject({ op: 'put', baseUpdatedAt: 0 });
  });

  it('rolls the pending op back when the merged entity fails validation', async () => {
    // The first suspicion in the bug report this suite was written for: an extraction
    // rejected by its schema leaving a pending op behind. It cannot — the validation
    // throws inside the transaction, so neither store keeps anything. (The real cause
    // was downstream, in the engine; see engine.spec.ts.)
    await expect(
      writeExtraction(USER, LINK_ID, { fields: { title: 'x'.repeat(LINK_TITLE_MAX + 1) } }),
    ).rejects.toThrow(/invalid extraction/);

    expect(await db.items.get(PATH)).toBeUndefined();
    expect(await pendingFor(PATH)).toBeUndefined();
  });

  it('leaves a prior record untouched when a later write is rejected', async () => {
    await writeExtraction(USER, LINK_ID, { fields: { title: 'Google' } });

    await expect(
      writeExtraction(USER, LINK_ID, { fields: { title: 'x'.repeat(LINK_TITLE_MAX + 1) } }),
    ).rejects.toThrow(/invalid extraction/);

    expect((await readExtraction(LINK_ID))?.title).toBe('Google');
  });

  it('merges a facet onto an existing record without dropping its fields', async () => {
    // The extension's two-pass titleImage capture: the title lands fields-only, then
    // the terminal write adds the facet. Pass 2 must not erase pass 1.
    await writeExtraction(USER, LINK_ID, { fields: { title: 'Google' } });
    await writeExtraction(USER, LINK_ID, {
      facet: 'titleImage',
      state: newFacet('done', 'extension:fg'),
    });

    const extraction = await readExtraction(LINK_ID);
    expect(extraction?.title).toBe('Google');
    expect(extraction?.facets.titleImage?.status).toBe('done');
  });

  it('deletes the blob a re-capture replaced, and keeps the ones it did not', async () => {
    // A re-capture mints a new file id. Before this, the old blob stayed in `files/`
    // with nothing referencing it: the sweep and the destroy paths find blobs through
    // the extraction's CURRENT refs, so it counted against the quota for good.
    const bytes = new Uint8Array([1, 2, 3]);
    await writeFile(USER, 'shot-1', bytes);
    await writeFile(USER, 'read-1', bytes);
    await writeExtraction(USER, LINK_ID, {
      fields: { screenshotId: 'shot-1', readModeId: 'read-1' },
    });

    await writeFile(USER, 'shot-2', bytes);
    await writeExtraction(USER, LINK_ID, { fields: { screenshotId: 'shot-2' } });

    const shot1 = pathFromId('shot-1', FILES_PREFIX);
    expect(await db.items.get(shot1)).toBeUndefined();
    expect(await pendingFor(shot1)).toMatchObject({ op: 'delete' });
    expect(await db.items.get(pathFromId('shot-2', FILES_PREFIX))).toBeDefined();
    // A field the patch didn't touch keeps its blob.
    expect(await db.items.get(pathFromId('read-1', FILES_PREFIX))).toBeDefined();
  });

  it('deletes nothing when a write re-states the same ref', async () => {
    const bytes = new Uint8Array([1]);
    await writeFile(USER, 'img-1', bytes);
    await writeExtraction(USER, LINK_ID, { fields: { imageId: 'img-1' } });
    await writeExtraction(USER, LINK_ID, {
      fields: { imageId: 'img-1' },
      facet: 'titleImage',
      state: newFacet('done', 'extension:fg'),
    });

    expect(await db.items.get(pathFromId('img-1', FILES_PREFIX))).toBeDefined();
  });

  it('counts retries across writes, ignoring the caller-supplied placeholder', async () => {
    // `attempts` is the WRITER's to own — only the read-merge sees the prior value —
    // so repeated failures have to escalate even though newFacet always passes 0.
    for (let i = 0; i < 3; i++) {
      await writeExtraction(USER, LINK_ID, {
        facet: 'titleImage',
        state: newFacet('failed', 'extension:fg'),
      });
    }
    expect((await readExtraction(LINK_ID))?.facets.titleImage?.attempts).toBe(3);

    // A success settles it back to zero.
    await writeExtraction(USER, LINK_ID, {
      facet: 'titleImage',
      state: newFacet('done', 'extension:fg'),
    });
    expect((await readExtraction(LINK_ID))?.facets.titleImage?.attempts).toBe(0);
  });

  it('is read back fresh when two writes land in the same millisecond', async () => {
    // The read layer memoizes decodes keyed by (updatedAt, itemUpdatedAt). A local
    // write freezes the first at its sync base and stamps the second with Date.now(),
    // so two writes to one path inside a millisecond are INDISTINGUISHABLE to that
    // key and the first one's decode would be served for the second's bytes. Not
    // exotic: this is the extension's titleImage capture on a page with no preview
    // image — the title write and the terminal facet write, back to back with only a
    // transaction between them (docs/link-extraction.md).
    //
    // `Date.now` alone, not jest's fake timers: those also replace setImmediate /
    // queueMicrotask, which fake-indexeddb schedules its request callbacks on, so the
    // whole suite deadlocks. Freezing the clock is the point anyway — the bug is a
    // same-millisecond coincidence, and racing the real clock made this flaky (~1 run
    // in 30) instead of failing honestly.
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      await writeExtraction(USER, LINK_ID, { fields: { title: 'Google' } });
      expect((await readExtraction(LINK_ID))?.title).toBe('Google'); // populate the memo
      await writeExtraction(USER, LINK_ID, {
        facet: 'titleImage',
        state: newFacet('done', 'extension:fg'),
      });

      expect((await readExtraction(LINK_ID))?.facets.titleImage?.status).toBe('done');
    } finally {
      now.mockRestore();
    }
  });

  it('keeps one queue row per path across repeated edits', async () => {
    await writeExtraction(USER, LINK_ID, { fields: { title: 'first' } });
    await writeExtraction(USER, LINK_ID, { fields: { title: 'second' } });

    expect(await db.pendingOps.where('username').equals(USER).count()).toBe(1);
  });

  it('projects each facet status for the index', async () => {
    await writeExtraction(USER, LINK_ID, {
      facet: 'titleImage',
      state: newFacet('done', 'extension:fg'),
    });
    await writeExtraction(USER, LINK_ID, {
      facet: 'screenshot',
      state: newFacet('permanent', 'extension:fg'),
    });

    // The projection is written in the same put as the bytes it describes, so the
    // multiEntry index can never drift from the blob.
    expect((await db.items.get(PATH))?.itemFacetStatuses?.sort()).toEqual([
      'done:titleImage',
      'permanent:screenshot',
    ]);
  });
});

// --- the bulk writers --------------------------------------------------------

const LIST_A = DEFAULT_LIST_ID;

function linkPath(id: string): string {
  return pathFromId(id, LINKS_PREFIX);
}

// A stored link, written through the ordinary single-path writer so the batch is
// always compared against what the app actually has on disk.
async function seedLink(id: string, url: string, listId = LIST_A): Promise<LinkItem> {
  const link: LinkItem = {
    url,
    tagIds: [],
    listId,
    createdAt: 0,
    updatedAt: 0,
    path: linkPath(id),
  };
  await writeLink(USER, link, {});
  const stored = await readLinkById(id);
  if (!stored) throw new Error(`seedLink: ${id} was not written`);
  return stored;
}

describe('bulkWriteLinks', () => {
  it('writes every link and its pending op in one go', async () => {
    const a = await seedLink('l_b1', 'https://a.example');
    const b = await seedLink('l_b2', 'https://b.example');
    await db.pendingOps.clear(); // ignore the seeds' own ops

    await bulkWriteLinks(USER, [
      { link: a, patch: { listId: ARCHIVE_ID } },
      { link: b, patch: { listId: ARCHIVE_ID } },
    ]);

    expect((await readLinkById('l_b1'))?.listId).toBe(ARCHIVE_ID);
    expect((await readLinkById('l_b2'))?.listId).toBe(ARCHIVE_ID);
    expect(await pendingFor(linkPath('l_b1'))).toMatchObject({ op: 'put', baseUpdatedAt: 0 });
    expect(await pendingFor(linkPath('l_b2'))).toMatchObject({ op: 'put', baseUpdatedAt: 0 });
  });

  it('takes a per-link patch, not one patch for the batch', async () => {
    // What the retag dialog needs: "add these, remove those" resolves against each
    // link's own tagIds, so the two links below get different bytes from one call.
    const a = await seedLink('l_b3', 'https://a.example');
    const b = await seedLink('l_b4', 'https://b.example');

    await bulkWriteLinks(USER, [
      { link: a, patch: { tagIds: ['t_1'] } },
      { link: b, patch: { tagIds: ['t_1', 't_2'] } },
    ]);

    expect((await readLinkById('l_b3'))?.tagIds).toEqual(['t_1']);
    expect((await readLinkById('l_b4'))?.tagIds).toEqual(['t_1', 't_2']);
  });

  it("merges onto the CURRENT blob, not the caller's snapshot", async () => {
    // The staleness rule `update` spells out as a re-read before the write: a row
    // snapshot can be older than the store (a sync landed while the selection sat
    // in bulk-edit mode), and merging onto it would silently revert the field the
    // sync brought. Here the note arrives after the snapshot was taken.
    const stale = await seedLink('l_b5', 'https://a.example');
    await writeLink(USER, stale, { note: 'from another device' });

    await bulkWriteLinks(USER, [{ link: stale, patch: { listId: ARCHIVE_ID } }]);

    const link = await readLinkById('l_b5');
    expect(link?.listId).toBe(ARCHIVE_ID);
    expect(link?.note).toBe('from another device');
  });

  it('keeps createdAt and advances updatedAt, exactly like writeLink', async () => {
    const seeded = await seedLink('l_b6', 'https://a.example');

    await bulkWriteLinks(USER, [{ link: seeded, patch: { listId: ARCHIVE_ID } }]);

    const link = await readLinkById('l_b6');
    expect(link?.createdAt).toBe(seeded.createdAt);
    expect(link?.updatedAt).toBeGreaterThanOrEqual(seeded.updatedAt);
  });

  it('rolls the WHOLE batch back when one link fails validation', async () => {
    // The batch is one transaction, so a rejected link can't leave the others
    // half-written — nor an op for bytes that were never stored (the engine treats a
    // queued op as proof they exist).
    const a = await seedLink('l_b7', 'https://a.example');
    const b = await seedLink('l_b8', 'https://b.example');
    await db.pendingOps.clear();

    await expect(
      bulkWriteLinks(USER, [
        { link: a, patch: { listId: ARCHIVE_ID } },
        { link: b, patch: { customTitle: 'x'.repeat(LINK_TITLE_MAX + 1) } },
      ]),
    ).rejects.toThrow(/invalid link/);

    expect((await readLinkById('l_b7'))?.listId).toBe(LIST_A);
    expect(await pendingFor(linkPath('l_b7'))).toBeUndefined();
    expect(await pendingFor(linkPath('l_b8'))).toBeUndefined();
  });

  it('is a no-op for an empty batch', async () => {
    await bulkWriteLinks(USER, []);
    expect(await db.pendingOps.where('username').equals(USER).count()).toBe(0);
  });

  it("never lets a row snapshot's joined display fields into the blob", async () => {
    // The recreate path: the link was deleted on another device and that delete
    // synced, but the user still holds its row (a bulk selection, a staged
    // snapshot) and edits it — so the write falls back to the caller's object,
    // which is a `LinkView`. `linkSchema` is a `looseObject`, the projector
    // indexes none of these names and `toLinkView` overwrites all of them on read, so
    // nothing downstream would ever report them; they would just ride the blob to
    // every device. Stripped at the write edge instead (shared `toLinkItem`).
    const view = {
      url: 'https://a.example',
      tagIds: [],
      listId: LIST_A,
      createdAt: 1,
      updatedAt: 1,
      path: linkPath('l_b13'),
      title: 'from the extraction join',
      imageId: 'f_1',
      pageCopyId: 'f_2',
      screenshotId: 'f_3',
    };

    await bulkWriteLinks(USER, [{ link: view, patch: { listId: ARCHIVE_ID } }]);

    const stored = await readLinkById('l_b13');
    expect(stored?.listId).toBe(ARCHIVE_ID);
    expect(stored).not.toHaveProperty('title');
    expect(stored).not.toHaveProperty('imageId');
    expect(stored).not.toHaveProperty('pageCopyId');
    expect(stored).not.toHaveProperty('screenshotId');
  });

  it('preserves an unknown field a newer client wrote', async () => {
    // The other half of the rule above: `looseObject` keeps what it doesn't know,
    // and a batched edit must not be the thing that drops it.
    const path = linkPath('l_b14');
    const seeded = await seedLink('l_b14', 'https://a.example');
    const record = await db.items.get(path);
    if (!record?.data) throw new Error('seedLink: no bytes');
    const blob = { ...JSON.parse(new TextDecoder().decode(record.data)), futureField: 'keep me' };
    await db.items.put({ ...record, data: new TextEncoder().encode(JSON.stringify(blob)) });

    await bulkWriteLinks(USER, [{ link: seeded, patch: { listId: ARCHIVE_ID } }]);

    const stored = await readLinkById('l_b14');
    expect((stored as unknown as { futureField?: string }).futureField).toBe('keep me');
  });
});

describe('bulkDeleteEntities', () => {
  it('drops every path and queues one delete per path', async () => {
    await seedLink('l_b9', 'https://a.example');
    await seedLink('l_b10', 'https://b.example');

    await bulkDeleteEntities(USER, [linkPath('l_b9'), linkPath('l_b10')]);

    expect(await readLinkById('l_b9')).toBeUndefined();
    expect(await readLinkById('l_b10')).toBeUndefined();
    expect(await pendingFor(linkPath('l_b9'))).toMatchObject({ op: 'delete' });
    expect(await pendingFor(linkPath('l_b10'))).toMatchObject({ op: 'delete' });
  });

  it('queues the stored server stamp as the reconcile base', async () => {
    await seedLink('l_b11', 'https://a.example');
    // What a synced record looks like: the engine restamped `updatedAt` with R2's
    // time on commit. That value is the base the next reconcile diffs against.
    await db.items.update(linkPath('l_b11'), { updatedAt: 1_700_000_000_000 });

    await bulkDeleteEntities(USER, [linkPath('l_b11')]);

    expect(await pendingFor(linkPath('l_b11'))).toMatchObject({
      op: 'delete',
      baseUpdatedAt: 1_700_000_000_000,
    });
  });

  it('tombstones a path with no local record', async () => {
    // destroyMany sweeps a link's pin and extraction whether or not it ever had
    // either — locally a no-op, upstream a harmless tombstone.
    const absent = pathFromId('l_b12', EXTRACTIONS_PREFIX);

    await bulkDeleteEntities(USER, [absent]);

    expect(await pendingFor(absent)).toMatchObject({ op: 'delete', baseUpdatedAt: 0 });
  });

  it('is a no-op for an empty batch', async () => {
    await bulkDeleteEntities(USER, []);
    expect(await db.pendingOps.where('username').equals(USER).count()).toBe(0);
  });
});

describe('removeKeptCopy', () => {
  // A removed copy is GONE from storage, and MARKED rather than forgotten: an absent
  // facet reads as "not taken yet", which a bulk job would take again.
  const bytes = new Uint8Array([1, 2, 3]);

  it('drops the ref, deletes the blob, and marks the facet removed — still done', async () => {
    await writeFile(USER, 'read-1', bytes);
    await writeFile(USER, 'shot-1', bytes);
    await writeExtraction(USER, LINK_ID, {
      fields: { readModeId: 'read-1', screenshotId: 'shot-1' },
      facet: 'readMode',
      state: newFacet('done', 'extension:fg'),
    });

    await expect(removeKeptCopy(USER, LINK_ID, 'readMode')).resolves.toBe(true);

    const extraction = await readExtraction(LINK_ID);
    expect(extraction?.readModeId).toBeUndefined();
    expect(extraction?.facets.readMode).toMatchObject({
      status: 'done',
      extractedBy: 'extension:fg',
      removedAt: expect.any(Number),
    });
    const read1 = pathFromId('read-1', FILES_PREFIX);
    expect(await db.items.get(read1)).toBeUndefined();
    expect(await pendingFor(read1)).toMatchObject({ op: 'delete' });
    // The other copy is untouched.
    expect(extraction?.screenshotId).toBe('shot-1');
    expect(await db.items.get(pathFromId('shot-1', FILES_PREFIX))).toBeDefined();
  });

  it('removes a read-mode copy’s image pack with its text', async () => {
    // Two blobs, one copy. A pack left behind would count against the quota with no
    // document naming it, until the orphan sweep found it a month later.
    await writeFile(USER, 'read-1', bytes);
    await writeFile(USER, 'pack-1', bytes);
    await writeExtraction(USER, LINK_ID, {
      fields: { readModeId: 'read-1', readModeImagesId: 'pack-1' },
      facet: 'readMode',
      state: newFacet('done', 'extension:fg'),
    });

    await expect(removeKeptCopy(USER, LINK_ID, 'readMode')).resolves.toBe(true);

    const extraction = await readExtraction(LINK_ID);
    expect(extraction?.readModeId).toBeUndefined();
    expect(extraction?.readModeImagesId).toBeUndefined();
    for (const id of ['read-1', 'pack-1']) {
      const path = pathFromId(id, FILES_PREFIX);
      expect(await db.items.get(path)).toBeUndefined();
      expect(await pendingFor(path)).toMatchObject({ op: 'delete' });
    }
  });

  it('a re-capture without images reclaims the earlier copy’s pack', async () => {
    await writeFile(USER, 'read-1', bytes);
    await writeFile(USER, 'pack-1', bytes);
    await writeExtraction(USER, LINK_ID, {
      fields: { readModeId: 'read-1', readModeImagesId: 'pack-1' },
    });
    await writeFile(USER, 'read-2', bytes);

    // What storeReadModeCopy writes when the new copy kept no image: the field
    // present and undefined, so the old ref is CLEARED rather than left standing.
    await writeExtraction(USER, LINK_ID, {
      fields: { readModeId: 'read-2', readModeImagesId: undefined },
    });

    expect((await readExtraction(LINK_ID))?.readModeImagesId).toBeUndefined();
    expect(await db.items.get(pathFromId('pack-1', FILES_PREFIX))).toBeUndefined();
    expect(await db.items.get(pathFromId('read-2', FILES_PREFIX))).toBeDefined();
  });

  it('writes nothing when there is no such copy — and never creates an extraction', async () => {
    await expect(removeKeptCopy(USER, LINK_ID, 'screenshot')).resolves.toBe(false);
    expect(await db.items.get(PATH)).toBeUndefined();
    expect(await pendingFor(PATH)).toBeUndefined();

    await writeExtraction(USER, LINK_ID, { fields: { title: 'Google' } });
    await db.pendingOps.clear();
    await expect(removeKeptCopy(USER, LINK_ID, 'screenshot')).resolves.toBe(false);
    expect(await pendingFor(PATH)).toBeUndefined();
  });
});

describe('removeKeptCopies', () => {
  // removeKeptCopy over a selection: the same per-link outcome, in one transaction for
  // the extractions and one for the blobs — not one per copy and per blob.
  const bytes = new Uint8Array([1, 2, 3]);
  const A = 'l_a';
  const B = 'l_b';

  async function seedCopies() {
    for (const id of ['read-a', 'pack-a', 'shot-a', 'shot-b']) await writeFile(USER, id, bytes);
    await writeExtraction(USER, A, {
      fields: { readModeId: 'read-a', readModeImagesId: 'pack-a', screenshotId: 'shot-a' },
      facet: 'readMode',
      state: newFacet('done', 'extension:fg'),
    });
    await writeExtraction(USER, B, {
      fields: { screenshotId: 'shot-b' },
      facet: 'screenshot',
      state: newFacet('done', 'extension:fg'),
    });
    // A link with an extraction and no copy, and one with no extraction at all.
    await writeExtraction(USER, 'l_title', { fields: { title: 'Google' } });
    await db.pendingOps.clear();
  }

  it('removes every copy of every link, marked, in two transactions', async () => {
    await seedCopies();
    const transaction = jest.spyOn(db, 'transaction');

    await expect(
      removeKeptCopies(USER, [A, B, 'l_title', 'l_none'], ['readMode', 'screenshot']),
    ).resolves.toBe(3);

    expect(transaction).toHaveBeenCalledTimes(2);
    transaction.mockRestore();
    const a = await readExtraction(A);
    expect(a?.readModeId).toBeUndefined();
    expect(a?.readModeImagesId).toBeUndefined();
    expect(a?.screenshotId).toBeUndefined();
    expect(a?.facets.readMode).toMatchObject({ status: 'done', removedAt: expect.any(Number) });
    expect(a?.facets.screenshot).toMatchObject({ status: 'done', removedAt: expect.any(Number) });
    expect((await readExtraction(B))?.screenshotId).toBeUndefined();
    for (const id of ['read-a', 'pack-a', 'shot-a', 'shot-b']) {
      const path = pathFromId(id, FILES_PREFIX);
      expect(await db.items.get(path)).toBeUndefined();
      expect(await pendingFor(path)).toMatchObject({ op: 'delete' });
    }
    // The two links without a copy: nothing written, nothing created.
    expect(await pendingFor(pathFromId('l_title', EXTRACTIONS_PREFIX))).toBeUndefined();
    expect(await db.items.get(pathFromId('l_none', EXTRACTIONS_PREFIX))).toBeUndefined();
  });

  it('takes only the copies it is asked for', async () => {
    await seedCopies();

    await expect(removeKeptCopies(USER, [A, B], ['screenshot'])).resolves.toBe(2);

    const a = await readExtraction(A);
    expect(a?.readModeId).toBe('read-a');
    expect(a?.screenshotId).toBeUndefined();
    expect(await db.items.get(pathFromId('read-a', FILES_PREFIX))).toBeDefined();
  });

  it('counts a link named twice once, and writes nothing for an empty selection', async () => {
    await seedCopies();
    await expect(removeKeptCopies(USER, [], ['readMode', 'screenshot'])).resolves.toBe(0);
    expect(await db.pendingOps.count()).toBe(0);

    await expect(removeKeptCopies(USER, [B, B], ['screenshot'])).resolves.toBe(1);
  });

  it('refuses the whole batch when a link with a copy is recorded unreadable', async () => {
    // As every write edge does (bulkWriteLinks): the server holds a copy this device
    // could not open, and a write built on the older local one would overwrite it.
    await seedCopies();
    await recordUnreadablePaths(USER, [{ path: pathFromId(B, EXTRACTIONS_PREFIX), updatedAt: 1 }]);

    await expect(removeKeptCopies(USER, [A, B], ['readMode', 'screenshot'])).rejects.toThrow(
      UnreadablePathError,
    );

    expect((await readExtraction(A))?.screenshotId).toBe('shot-a');
    expect(await db.items.get(pathFromId('shot-a', FILES_PREFIX))).toBeDefined();
    expect(await db.pendingOps.count()).toBe(0);
  });

  it('is not refused by a recorded path it would not write', async () => {
    await seedCopies();
    await recordUnreadablePaths(USER, [
      { path: pathFromId('l_none', EXTRACTIONS_PREFIX), updatedAt: 1 },
    ]);

    await expect(removeKeptCopies(USER, [B, 'l_none'], ['screenshot'])).resolves.toBe(1);
  });
});

describe('bulkWritePins / bulkDeletePins', () => {
  const pin = (id: string, rank: string) => ({
    id,
    rank,
    createdAt: 0,
    updatedAt: 0,
    path: pathFromId(id, PINS_PREFIX),
  });

  it('writes every pin, stamped, with its pending op, in one transaction', async () => {
    const transaction = jest.spyOn(db, 'transaction');

    await bulkWritePins(USER, [pin('l_a', 'a0'), pin('l_b', 'a1')]);

    expect(transaction).toHaveBeenCalledTimes(1);
    transaction.mockRestore();
    const pins = await readPins();
    expect(pins.map((p) => [p.id, p.rank])).toEqual(
      expect.arrayContaining([
        ['l_a', 'a0'],
        ['l_b', 'a1'],
      ]),
    );
    expect(pins.every((p) => p.createdAt > 0 && p.updatedAt > 0)).toBe(true);
    expect(await pendingFor(pathFromId('l_b', PINS_PREFIX))).toMatchObject({ op: 'put' });
  });

  it('writes none of the batch when one pin is invalid', async () => {
    await expect(
      bulkWritePins(USER, [pin('l_a', 'a0'), { ...pin('l_b', 'a1'), rank: 1 as never }]),
    ).rejects.toThrow(/invalid pin l_b/);
    expect(await readPins()).toEqual([]);
    expect(await db.pendingOps.count()).toBe(0);
  });

  it('deletes every pin and queues one delete each, in one transaction', async () => {
    await bulkWritePins(USER, [pin('l_a', 'a0'), pin('l_b', 'a1'), pin('l_c', 'a2')]);
    const transaction = jest.spyOn(db, 'transaction');

    await bulkDeletePins(USER, ['l_a', 'l_c']);

    expect(transaction).toHaveBeenCalledTimes(1);
    transaction.mockRestore();
    expect((await readPins()).map((p) => p.id)).toEqual(['l_b']);
    expect(await pendingFor(pathFromId('l_c', PINS_PREFIX))).toMatchObject({ op: 'delete' });
  });
});

// THE WRITE EDGE AND THE UNREADABLE RECORD. A path the pull skipped is one this device could
// not open and the server holds: any put built on this device's view of it (a missing row
// reads as never written, an older row as current) would overwrite the server's copy. The
// refusal lives in the write's own transaction, so it covers every writer, not only the
// extraction drain. A delete is the user's word and is not refused.
describe('the write edge and the unreadable record', () => {
  const LINK_PATH = pathFromId('l_rec', LINKS_PREFIX);
  const record = (path: string) => recordUnreadablePaths(USER, [{ path, updatedAt: 1000 }]);

  it('refuses a link write to a recorded path, and writes nothing', async () => {
    // An older local copy the pull kept; editing it would write over the newer one.
    const link = await seedLink('l_rec', 'https://example.com/a');
    await db.pendingOps.clear();
    const before = (await db.items.get(LINK_PATH))?.updatedAt;
    await record(LINK_PATH);

    await expect(writeLink(USER, link, { listId: ARCHIVE_ID })).rejects.toThrow(
      UnreadablePathError,
    );
    await expect(bulkWriteLinks(USER, [{ link, patch: { listId: ARCHIVE_ID } }])).rejects.toThrow(
      UnreadablePathError,
    );

    expect((await readLinkById('l_rec'))?.listId).not.toBe(ARCHIVE_ID);
    expect((await db.items.get(LINK_PATH))?.updatedAt).toBe(before);
    expect(await pendingFor(LINK_PATH)).toBeUndefined();
  });

  it('refuses removing a kept copy from a recorded extraction', async () => {
    // An older local copy is current as far as this device knows; editing it would write
    // over the newer copy the server holds.
    await writeExtraction(USER, LINK_ID, {
      fields: { screenshotId: 'shot-1' },
      facet: 'screenshot',
      state: newFacet('done', 'server'),
    });
    await db.pendingOps.clear();
    await record(PATH);

    await expect(removeKeptCopy(USER, LINK_ID, 'screenshot')).rejects.toThrow(UnreadablePathError);

    expect((await readExtraction(LINK_ID))?.screenshotId).toBe('shot-1');
    expect(await pendingFor(PATH)).toBeUndefined();
  });

  it('lets a bulk restore skip a recorded path, and refuses one that may not skip', async () => {
    const other = pathFromId('l_other', LINKS_PREFIX);
    await record(LINK_PATH);

    const written = await bulkWriteEntities(
      USER,
      [
        { path: LINK_PATH, data: { url: 'https://example.com/a' } },
        { path: other, data: { url: 'https://example.com/b' } },
      ],
      { skipExisting: true },
    );

    expect(written).toEqual([other]);
    expect(await db.items.get(LINK_PATH)).toBeUndefined();
    await expect(
      bulkWriteEntities(USER, [{ path: LINK_PATH, data: { url: 'https://example.com/a' } }]),
    ).rejects.toThrow(UnreadablePathError);
  });

  it('does not refuse a delete of a recorded path', async () => {
    await record(LINK_PATH);

    await bulkDeleteEntities(USER, [LINK_PATH]);

    expect(await pendingFor(LINK_PATH)).toMatchObject({ op: 'delete' });
  });

  it('answers the question before any work is done', async () => {
    await expect(assertExtractionWritable(USER, LINK_ID)).resolves.toBeUndefined();
    await record(PATH);

    await expect(assertExtractionWritable(USER, LINK_ID)).rejects.toThrow(UnreadablePathError);
    await expect(assertExtractionWritable(USER, 'l_b')).resolves.toBeUndefined();
  });
});

// The layout pack's writer. Two silent failures: a merge rebuilt from the coerced view
// deletes the options, fields and layouts a newer client wrote; and a layout or sort
// written only to `layout.enc` while clients from before the move are still in use never
// reaches them (they read `general.enc` only) — docs/link-layouts.md, _the move_.
describe('writeSettingsLayout', () => {
  const blob = async (path: string) => {
    const record = await db.items.get(path);
    return record?.data ? JSON.parse(new TextDecoder().decode(record.data)) : undefined;
  };

  it('merges options one level deep, keeping what it does not name', async () => {
    await writeSettingsLayout(USER, { options: { card: { titleLines: 3 } } });
    await db.items.update(SETTINGS_LAYOUT_PATH, {
      data: utf8(
        JSON.stringify({
          ...(await blob(SETTINGS_LAYOUT_PATH)),
          card: { titleLines: 3, density: 'tight', fields: { rating: true } },
          timeline: { zoom: 2 },
        }),
      ),
    });

    await writeSettingsLayout(USER, { options: { card: { fields: { image: false } } } });

    expect(await blob(SETTINGS_LAYOUT_PATH)).toMatchObject({
      card: { titleLines: 3, density: 'tight', fields: { rating: true, image: false } },
      timeline: { zoom: 2 },
    });
    expect(await pendingFor(SETTINGS_LAYOUT_PATH)).toBeDefined();
  });

  it('copies the layout and the sort into general.enc too, and only those', async () => {
    await writeSettingsLayout(USER, { linksLayout: 'card', sortOn: 'createdAt' });

    expect(await blob(SETTINGS_GENERAL_PATH)).toMatchObject({
      linksLayout: 'card',
      sortOn: 'createdAt',
    });
    expect(await pendingFor(SETTINGS_GENERAL_PATH)).toBeDefined();
  });

  it('leaves general.enc alone for an options-only write', async () => {
    await writeSettingsLayout(USER, { options: { list: { tagLines: 2 } } });

    expect(await db.items.get(SETTINGS_GENERAL_PATH)).toBeUndefined();
  });
});

import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { describe, expect, it, vi } from 'vitest';

import type { Bindings } from '../lib/env';
import { opLogsRepo } from './repositories/op-logs';
import { callUserData, userDataStub } from './user-data';

// The Durable Object is the other thing a Node runner can't test: its schema is
// migrated IN CODE on construction, its op log keysets off a real (updated_at,
// path) cursor, and the quota map is real SQLite. Here the DO is a real
// SQLite-backed instance, so these assertions actually prove the migration ran,
// the cursor semantics hold, and the quota map tracks. RPC methods are awaited
// across the stub.
//
// commitOps is now a pure batched write against the DO's own SQLite — the R2 HEAD
// (put existence check + R2's LastModified/size, and dropping puts with no object)
// lives in services/sync.ts, which passes only the survivors in. So these tests
// hand commitOps explicit (updatedAt, size) entries and assert they round-trip;
// the R2-first handshake is covered end-to-end in routes/sync.spec.ts.
describe('UserDataDO op log', () => {
  it('commits ops and reads them back over the (updatedAt, path) cursor', async () => {
    const stub = userDataStub(env, 'user-a');

    const { results } = await stub.commitOps([
      { op: 'put', path: 'links/a.enc', updatedAt: 1000, size: 3 },
      { op: 'put', path: 'links/b.enc', updatedAt: 2000, size: 5 },
      { op: 'delete', path: 'links/a.enc', updatedAt: 3000, size: 0 },
    ]);

    // commitOps returns each recorded updatedAt (input order) the client advances
    // its cursor to.
    expect(results.map((r) => r.updatedAt)).toEqual([1000, 2000, 3000]);

    // A full pull from the start (null cursor) returns every op, ordered by
    // (updatedAt, path).
    const { ops, oldestUpdatedAt, newestUpdatedAt, hasMore } = await stub.listOps(null, null, 500);
    expect(hasMore).toBe(false);
    expect(ops.map((o) => o.path).sort()).toEqual(['links/a.enc', 'links/a.enc', 'links/b.enc']);
    expect(oldestUpdatedAt).toBe(1000);
    expect(newestUpdatedAt).toBe(3000);

    // The quota map tracks live objects only: a.enc was deleted, so just b.enc's
    // 5 bytes remain.
    const usage = await stub.usage();
    expect(usage.fileCount).toBe(1);
    expect(usage.totalBytes).toBe(5);
  });

  it('pages with the keyset cursor and reports hasMore', async () => {
    const stub = userDataStub(env, 'user-page');
    let ts = 1000;
    for (const id of ['a', 'b', 'c']) {
      await stub.commitOps([{ op: 'put', path: `links/${id}.enc`, updatedAt: ts, size: 1 }]);
      ts += 1000;
    }

    // limit 2 over 3 ops ⇒ first page is full and hasMore is true.
    const first = await stub.listOps(null, null, 2);
    expect(first.ops).toHaveLength(2);
    expect(first.hasMore).toBe(true);

    // Resume from the last op's (updatedAt, path) ⇒ the remaining op, no more.
    const last = first.ops[first.ops.length - 1];
    const second = await stub.listOps(last.updatedAt, last.path, 2);
    expect(second.ops).toHaveLength(1);
    expect(second.hasMore).toBe(false);
  });

  // The clamp: a put's timestamp is minted at PUT time (R2's LastModified) but only
  // becomes visible at commit time, so a slow committer can arrive carrying a stamp
  // older than ops already in the log — behind cursors other clients have already
  // advanced past, where a keyset pull would never see it. commitOps must lift such
  // an entry above everything recorded, and return the lifted stamp (it is what the
  // committing client stores on the record, so client and log never disagree).
  it('clamps a commit that arrives with a stamp behind the log', async () => {
    const stub = userDataStub(env, 'user-clamp');
    await stub.commitOps([{ op: 'put', path: 'links/fast.enc', updatedAt: 5000, size: 1 }]);

    // The slow committer: its blob was PUT at t=1000, but its commit lands after
    // fast.enc's. Recorded — and returned — as newest + 1, never 1000.
    const { results } = await stub.commitOps([
      { op: 'put', path: 'links/slow.enc', updatedAt: 1000, size: 1 },
    ]);
    expect(results).toEqual([{ path: 'links/slow.enc', updatedAt: 5001 }]);

    // A cursor at the pre-commit newest now finds the late op instead of skipping it.
    const pulled = await stub.listOps(5000, 'links/fast.enc', 500);
    expect(pulled.ops).toEqual([{ op: 'put', path: 'links/slow.enc', updatedAt: 5001 }]);

    // An in-order commit is untouched — the clamp only engages on the race.
    const inOrder = await stub.commitOps([
      { op: 'put', path: 'links/next.enc', updatedAt: 9000, size: 1 },
    ]);
    expect(inOrder.results[0].updatedAt).toBe(9000);
  });

  // What a LISTING-built cursor rests on. A client about to list R2 (a first sync,
  // a fallback) reads `newestUpdatedAt` first and ends on it as its cursor, with no
  // path. That is only a true claim if nothing committed afterwards can sit at or
  // below that stamp — including a commit that arrives carrying EXACTLY it, which
  // is why the clamp's floor is newest + 1 and not newest. Loosen it to `>=` and a
  // same-millisecond commit ties with a cursor already handed out; whether a pull
  // then returns it depends on a path comparison nobody chose.
  it('stamps everything committed after a pull strictly above that pull’s newest bound', async () => {
    const stub = userDataStub(env, 'user-watermark');
    await stub.commitOps([{ op: 'put', path: 'links/before.enc', updatedAt: 5000, size: 1 }]);
    const { newestUpdatedAt: watermark } = await stub.listOps(0, null, 1);
    expect(watermark).toBe(5000);

    // Three later commits. The first is the one that matters — stamped exactly on
    // the watermark, with nothing between it and the read — then one PUT long
    // before the watermark, then an ordinary one.
    await stub.commitOps([{ op: 'put', path: 'links/tied.enc', updatedAt: 5000, size: 1 }]);
    await stub.commitOps([{ op: 'put', path: 'links/slow.enc', updatedAt: 1000, size: 1 }]);
    await stub.commitOps([{ op: 'delete', path: 'links/before.enc', updatedAt: 9000, size: 0 }]);

    // The pull that cursor makes: `since` the watermark, no `sincePath`.
    const { ops } = await stub.listOps(watermark, null, 500);
    const later = ops.filter((o) => o.updatedAt > (watermark ?? 0));
    expect(later.map((o) => [o.op, o.path])).toEqual([
      ['put', 'links/tied.enc'],
      ['put', 'links/slow.enc'],
      ['delete', 'links/before.enc'],
    ]);
    // And the only thing AT the watermark is what was already there when it was
    // read — the replay a pathless cursor accepts, and the client absorbs.
    expect(ops.filter((o) => o.updatedAt === watermark)).toEqual([
      { op: 'put', path: 'links/before.enc', updatedAt: 5000 },
    ]);
  });

  it('reports null bounds for a never-written log', async () => {
    const empty = await userDataStub(env, 'user-empty').listOps(null, null, 500);
    expect(empty).toEqual({
      ops: [],
      oldestUpdatedAt: null,
      newestUpdatedAt: null,
      hasMore: false,
    });
  });

  // usage() is what the put gate reads (lib/quota.ts), and it must track the
  // durable size map rather than the op log: a delete frees its recorded bytes
  // even though the op that deleted it is still in the log.
  it('reports usage off the size map, freeing deleted paths', async () => {
    const stub = userDataStub(env, 'user-usage');
    await stub.commitOps([
      { op: 'put', path: 'links/kept.enc', updatedAt: 1000, size: 300 },
      { op: 'put', path: 'links/gone.enc', updatedAt: 2000, size: 700 },
    ]);
    expect(await stub.usage()).toEqual({ fileCount: 2, totalBytes: 1000 });

    await stub.commitOps([{ op: 'delete', path: 'links/gone.enc', updatedAt: 3000, size: 0 }]);
    expect(await stub.usage()).toEqual({ fileCount: 1, totalBytes: 300 });
  });

  it('counts a re-put once, at its newest size', async () => {
    // The map is keyed by path (UPSERT), so an in-place update replaces the
    // recorded size instead of adding a second entry. This is what keeps the
    // byte total honest without the gate needing to know it was an update.
    const stub = userDataStub(env, 'user-reput');
    await stub.commitOps([{ op: 'put', path: 'links/a.enc', updatedAt: 1000, size: 100 }]);
    await stub.commitOps([{ op: 'put', path: 'links/a.enc', updatedAt: 2000, size: 250 }]);
    expect(await stub.usage()).toEqual({ fileCount: 1, totalBytes: 250 });
  });

  it('reports zero usage for a never-written user', async () => {
    expect(await userDataStub(env, 'user-no-usage').usage()).toEqual({
      fileCount: 0,
      totalBytes: 0,
    });
  });

  it('isolates each user log in its own DO instance', async () => {
    // Distinct userIds map to distinct DO instances (idFromName), so logs don't
    // bleed across users — the per-user isolation the DO model buys us.
    await userDataStub(env, 'user-b').commitOps([
      { op: 'put', path: 'links/only.enc', updatedAt: 1000, size: 1 },
    ]);

    const otherUser = await userDataStub(env, 'user-c').listOps(null, null, 500);
    expect(otherUser.ops).toHaveLength(0);
  });
});

// THE FENCE (user-data.ts commitOps): an upload receipt proves its object landed,
// not that it is still there, so a receipted put is recorded only if the log
// shows nothing since its token was signed that could have removed it — a delete
// of its path, or a wipe. Recording one the log cannot vouch for is an op for a
// missing object, which every puller 404s on and nothing reports.
describe('UserDataDO receipt fence', () => {
  const put = (path: string, fence?: { generation: number; position: number }) => ({
    op: 'put' as const,
    path,
    updatedAt: 1000,
    size: 10,
    ...(fence ? { fence } : {}),
  });

  it('hands out the log as it stands, moving on with each append and each wipe', async () => {
    const stub = userDataStub(env, 'fence-gate');
    const first = await stub.putGate();
    expect(first).toEqual({
      usage: { fileCount: 0, totalBytes: 0 },
      fence: { generation: 0, position: 0 },
    });

    await stub.commitOps([put('links/a.enc')]);
    const appended = await stub.putGate();
    expect(appended.usage).toEqual({ fileCount: 1, totalBytes: 10 });
    expect(appended.fence.generation).toBe(0);
    expect(appended.fence.position).toBeGreaterThan(0);

    await stub.wipeAll();
    expect((await stub.putGate()).fence).toEqual({ generation: 1, position: 0 });
  });

  it('records a receipted put when nothing since its fence touched its path', async () => {
    const stub = userDataStub(env, 'fence-clear');
    await stub.commitOps([put('links/other.enc')]);
    const { fence } = await stub.putGate();
    // A delete of ANOTHER path after the fence, and one of this path before it.
    await stub.commitOps([{ op: 'delete', path: 'links/other.enc', updatedAt: 2000, size: 0 }]);

    const { results, stale } = await stub.commitOps([put('links/a.enc', fence)]);

    expect(stale).toEqual([]);
    expect(results.map((r) => r.path)).toEqual(['links/a.enc']);
  });

  it('records a re-put of a path whose delete came before the fence', async () => {
    const stub = userDataStub(env, 'fence-before');
    await stub.commitOps([put('pins/l_a.enc')]);
    await stub.commitOps([{ op: 'delete', path: 'pins/l_a.enc', updatedAt: 2000, size: 0 }]);
    const { fence } = await stub.putGate();

    const { stale } = await stub.commitOps([put('pins/l_a.enc', fence)]);

    expect(stale).toEqual([]);
  });

  it('writes none of a batch when a delete of one of its paths came after the fence', async () => {
    const stub = userDataStub(env, 'fence-deleted');
    await stub.commitOps([put('links/a.enc')]);
    const { fence } = await stub.putGate();
    await stub.commitOps([{ op: 'delete', path: 'links/a.enc', updatedAt: 2000, size: 0 }]);
    const before = await stub.listOps(null, null, 500);

    const { results, stale } = await stub.commitOps([
      put('links/b.enc', fence),
      put('links/a.enc', fence),
      put('links/c.enc'),
    ]);

    expect(stale).toEqual(['links/a.enc']);
    expect(results).toEqual([]);
    // All or nothing: the clear receipted put and the unreceipted one wait too.
    expect(await stub.listOps(null, null, 500)).toEqual(before);
    expect(await stub.usage()).toEqual({ fileCount: 0, totalBytes: 0 });
  });

  it('turns down every receipt from before a wipe', async () => {
    const stub = userDataStub(env, 'fence-wiped');
    const { fence } = await stub.putGate();
    await stub.wipeAll();

    const { results, stale } = await stub.commitOps([put('links/a.enc', fence)]);

    expect(stale).toEqual(['links/a.enc']);
    expect(results).toEqual([]);
  });

  // The range the fence reads is bounded by the receipt's TTL, not by the batch,
  // so another device's bulk delete can fill it with thousands of deletes of
  // paths this commit never names. Handing that range back to the isolate — to
  // be thrown away there, in the DO's single thread — is the cost the query's
  // path filter exists to avoid; nothing else would notice it was gone.
  it('hands back one row per fenced path, never the range it reads', async () => {
    const stub = userDataStub(env, 'fence-bulk');
    await stub.commitOps([put('links/a.enc'), put('links/b.enc')]);
    const { fence } = await stub.putGate();
    for (let batch = 0; batch < 3; batch++) {
      await stub.commitOps(
        Array.from({ length: 500 }, (_, i) => ({
          op: 'delete' as const,
          path: `links/bulk-${batch}-${i}.enc`,
          updatedAt: 2000,
          size: 0,
        })),
      );
    }
    // Two deletes of a fenced path, and a put — not a delete — of another.
    await stub.commitOps([{ op: 'delete', path: 'links/a.enc', updatedAt: 3000, size: 0 }]);
    await stub.commitOps([put('links/a.enc')]);
    await stub.commitOps([{ op: 'delete', path: 'links/a.enc', updatedAt: 4000, size: 0 }]);
    const newest = (await stub.putGate()).fence.position;
    await stub.commitOps([put('links/b.enc')]);

    const lastDelete = await runInDurableObject(stub, (_, state) =>
      opLogsRepo(state.storage.sql).lastDeletesAfter(fence.position, [
        'links/a.enc',
        'links/b.enc',
        'links/never.enc',
      ]),
    );

    expect([...lastDelete]).toEqual([['links/a.enc', newest]]);
  });
});

// The api's one retry of a DO call (callUserData): once, on a fresh stub, when the
// runtime marks the failure `.retryable` — and never `.overloaded`, which a retry
// would only add to.
describe('callUserData', () => {
  function namespace(failures: unknown[]) {
    let stubs = 0;
    const fakeEnv = {
      USER_DATA: {
        idFromName: (name: string) => name,
        get: () => {
          stubs += 1;
          return {
            listOps: async () => {
              const failure = failures.shift();
              if (failure) throw failure;
              return 'listed';
            },
          };
        },
      },
    } as unknown as Bindings;
    return { fakeEnv, stubs: () => stubs };
  }
  const marked = (flags: { retryable?: boolean; overloaded?: boolean }) =>
    Object.assign(new Error('Durable Object reset'), flags);
  const list = (fakeEnv: Bindings) =>
    callUserData(fakeEnv, 'user-retry', (stub) => stub.listOps(null, null, 1));

  it('asks a fresh stub once more after a retryable failure', async () => {
    const { fakeEnv, stubs } = namespace([marked({ retryable: true })]);

    await expect(list(fakeEnv)).resolves.toBe('listed');
    expect(stubs()).toBe(2);
  });

  it('never retries an overloaded object, retryable or not', async () => {
    const overloaded = marked({ retryable: true, overloaded: true });
    const { fakeEnv, stubs } = namespace([overloaded]);

    await expect(list(fakeEnv)).rejects.toBe(overloaded);
    expect(stubs()).toBe(1);
  });

  it('never retries a failure the runtime did not mark', async () => {
    const thrown = new Error('constraint failed');
    const { fakeEnv } = namespace([thrown]);

    await expect(list(fakeEnv)).rejects.toBe(thrown);
  });

  it('asks only once more', async () => {
    const second = marked({ retryable: true });
    const { fakeEnv, stubs } = namespace([marked({ retryable: true }), second]);

    await expect(list(fakeEnv)).rejects.toBe(second);
    expect(stubs()).toBe(2);
  });
});

// The month's transfer count (repositories/transfer-budget.ts). Nothing on screen
// or in a response shows it, and every way it can be wrong is silent: a wipe that
// resets it lets an import-and-wipe loop reset its own count, a deletion that
// leaves it keeps data after the user asked for none, and a row the alarm never
// drops breaks /privacy's "until shortly after the period they count ends".
describe('UserDataDO transfer count', () => {
  // The month running now and the next one, from the real clock — never fixed
  // dates. A count sets the DO's alarm for just past its month, and the runtime
  // fires an alarm already past at once, so a month that has ended by the time the
  // suite runs loses its row before the test reads it. Fixed at 2026-11-09 and
  // 2026-12-02, three cases went red on 2026-12-01 with nothing changed. The
  // alarm case below dates its ended month on purpose.
  const now = new Date();
  const THIS_MONTH = now.getTime();
  const NEXT_MONTH = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 2);

  async function row(stub: ReturnType<typeof userDataStub>) {
    return runInDurableObject(stub, (_instance, state) =>
      state.storage.sql
        .exec<{ period: number; puts: number; commits: number }>(
          'SELECT period, puts, commits FROM transfer_budget',
        )
        .toArray(),
    );
  }

  it('adds a sign batch’s paths to the month’s puts', async () => {
    const stub = userDataStub(env, 'transfer-puts');

    const first = await stub.putGate(1000, THIS_MONTH);
    const second = await stub.putGate(250, THIS_MONTH);

    expect(first.puts).toMatchObject({ before: 0, after: 1000 });
    expect(second.puts).toMatchObject({ before: 1000, after: 1250 });
    // A get-only or empty call (no paths) counts nothing.
    expect((await stub.putGate()).puts).toBeUndefined();
  });

  it('counts committed puts, not deletes, and nothing for a stale batch', async () => {
    const stub = userDataStub(env, 'transfer-commits');

    const { commits } = await stub.commitOps(
      [
        { op: 'put', path: 'links/a.enc', updatedAt: 1000, size: 3 },
        { op: 'put', path: 'links/b.enc', updatedAt: 1001, size: 3 },
        { op: 'delete', path: 'links/c.enc', updatedAt: 1002, size: 0 },
      ],
      THIS_MONTH,
    );
    expect(commits).toMatchObject({ before: 0, after: 2 });

    // A receipt from another generation of the log: stale, so nothing is written
    // and nothing is counted.
    const stale = await stub.commitOps(
      [
        {
          op: 'put',
          path: 'links/d.enc',
          updatedAt: 2000,
          size: 3,
          fence: { generation: 99, position: 0 },
        },
      ],
      THIS_MONTH,
    );
    expect(stale.stale).toEqual(['links/d.enc']);
    expect(stale.commits).toBeUndefined();
    expect((await row(stub))[0]).toMatchObject({ puts: 0, commits: 2 });
  });

  it('starts a new month at zero, counting the call that crosses into it', async () => {
    const stub = userDataStub(env, 'transfer-rollover');
    await stub.putGate(5000, THIS_MONTH);

    const nextMonth = await stub.putGate(10, NEXT_MONTH);

    expect(nextMonth.puts).toMatchObject({ before: 0, after: 10 });
    expect(await row(stub)).toEqual([
      expect.objectContaining({ puts: 10, commits: 0, period: nextMonth.puts?.period }),
    ]);
  });

  it('takes back a refused batch, within its month only', async () => {
    const stub = userDataStub(env, 'transfer-refund');
    const { puts } = await stub.putGate(400, THIS_MONTH);
    const thisMonth = puts?.period ?? -1;

    await stub.refundPuts(400, thisMonth);
    expect((await row(stub))[0]?.puts).toBe(0);

    await stub.putGate(30, NEXT_MONTH);
    await stub.refundPuts(30, thisMonth); // this month's refund, in the next
    expect((await row(stub))[0]?.puts).toBe(30);
  });

  // The count rides in calls whose real work is something else, and commitOps has
  // already written its ops by the time it counts. A count that throws must cost
  // the count, never the call: here the table is gone, the worst the counter can
  // meet, and the commit and the gate still answer.
  it('never fails the commit or the sign it rides in', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const stub = userDataStub(env, 'transfer-broken');
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec('DROP TABLE transfer_budget');
    });

    const committed = await stub.commitOps(
      [{ op: 'put', path: 'links/a.enc', updatedAt: 1000, size: 3 }],
      THIS_MONTH,
    );
    expect(committed.results).toEqual([{ path: 'links/a.enc', updatedAt: 1000 }]);
    expect(committed.commits).toBeUndefined();

    const gate = await stub.putGate(5, THIS_MONTH);
    expect(gate.usage).toMatchObject({ totalBytes: 3 });
    expect(gate.puts).toBeUndefined();
    expect(error).toHaveBeenCalled();
  });

  // The first seam. If this fails, "import, wipe, repeat" resets its own count.
  it('survives delete-all-data', async () => {
    const stub = userDataStub(env, 'transfer-wipe');
    await stub.putGate(700, THIS_MONTH);

    await stub.wipeAll();

    expect((await stub.putGate(1, THIS_MONTH)).puts).toMatchObject({ before: 700, after: 701 });
  });

  // The second seam: deleting the account is the one thing that clears it.
  it('is cleared by account deletion', async () => {
    const stub = userDataStub(env, 'transfer-delete');
    await stub.putGate(700, THIS_MONTH);

    await stub.clearTransferBudget();

    expect(await row(stub)).toEqual([]);
  });

  it('is dropped by the alarm once its month is over, and not before', async () => {
    const ended = userDataStub(env, 'transfer-alarm-ended');
    await ended.putGate(10, Date.UTC(2020, 0, 5));
    // That month's alarm is in the past, so the runtime fires it on its own, and
    // runDurableObjectAlarm finds nothing left to run. That includes the gap where
    // the runtime has taken the alarm but not yet delivered it, so a single read
    // can land before the drop (1 run in 4 of the full suite, vitest-plugin 1.10 /
    // workerd 2026-12-03). Wait for the drop instead of reading once.
    await runDurableObjectAlarm(ended);
    await vi.waitFor(async () => expect(await row(ended)).toEqual([]));

    const running = userDataStub(env, 'transfer-alarm-running');
    await running.putGate(10);
    await runDurableObjectAlarm(running);
    expect(await row(running)).toHaveLength(1);
  });
});

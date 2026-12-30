import { type ApiClient, ApiError } from '../api/client';
import { BlobUnreadableError } from '../crypto/blob-unreadable-error';
import { BlobVersionError } from '../crypto/blob-version-error';
import { BlobRequestError } from '../sync/blob-transfer';
import { SET_OUTAGE_FAILURES, SyncIncompleteError } from '../sync/retry';
import {
  DATA_MOVE_ERROR,
  DATA_MOVE_PAGE,
  dataMoveCommitEndpoint,
  type DataMoveFile,
  dataMoveNextEndpoint,
  dataMoveOpenEndpoint,
  type DataMovePathState,
  dataMovePrepareEndpoint,
  dataMoveSettleEndpoint,
  dataMoveSignEndpoint,
  dataMoveStatusEndpoint,
} from './data-move';
import {
  batches,
  DataMoveSealError,
  DataMoveSizeError,
  resealBlob,
  runDataMove,
} from './data-move-run';

// The server's side of the contract, small enough to read: one state per file. The real
// one is specced in the api; what is asked here is what the mover does with its answers.
function fakeServer(sizes: Record<string, number>, { pages = 1 } = {}) {
  const files = new Map(
    Object.entries(sizes).map(([path, size]) => [
      path,
      { size, state: 'todo' as DataMovePathState },
    ]),
  );
  const fileAt = (path: string) => {
    const file = files.get(path);
    if (!file) throw new Error(`the fake server has no ${path}`);
    return file;
  };
  const server = {
    files,
    fileAt,
    open: false,
    waits: [] as number[],
    calls: [] as { path: string; body: Record<string, unknown> }[],
    // Set to make the next call to an endpoint fail after it did its work.
    dropAnswerOf: undefined as string | undefined,
  };
  const count = (state: DataMovePathState) =>
    [...files.values()].filter((f) => f.state === state).length;
  const inState = (state: DataMovePathState) =>
    [...files].filter(([, f]) => f.state === state).map(([path, { size }]) => ({ path, size }));

  const answer = (path: string, body: Record<string, unknown>): unknown => {
    if (path === dataMoveStatusEndpoint.path) {
      if (server.open) return { state: 'open', dataEpoch: 1 };
      return {
        state: 'moving',
        dataEpoch: 1,
        listed: true,
        total: files.size,
        totalBytes: 0,
        left: count('todo'),
        leftBytes: 0,
        unreadable: count('unreadable'),
        newer: count('newer'),
        progress: null,
      };
    }
    if (path === dataMoveOpenEndpoint.path) {
      if (server.open) return { result: 'open' };
      if (count('todo') > 0) return { result: 'unfinished' };
      const lost = count('unreadable') + count('newer');
      if (lost !== body['acceptUnreadable'])
        return { result: 'unreadable', count: lost, newer: count('newer') };
      const retryAfterSeconds = server.waits.shift();
      if (retryAfterSeconds) return { result: 'wait', retryAfterSeconds };
      server.open = true;
      return { result: 'open' };
    }
    if (server.open) throw new ApiError(409, JSON.stringify({ error: DATA_MOVE_ERROR.over }));
    if (path === dataMovePrepareEndpoint.path) return { complete: --pages <= 0 };
    if (path === dataMoveNextEndpoint.path) {
      const all = body['unreadable']
        ? [...inState('unreadable'), ...inState('newer')]
        : inState('todo');
      const after = (body['after'] as string | undefined) ?? '';
      const rest = all.filter((f) => f.path > after);
      const page = body['unreadable'] ? rest : [...rest, ...all.filter((f) => f.path <= after)];
      return { files: page.slice(0, DATA_MOVE_PAGE) };
    }
    if (path === dataMoveSignEndpoint.path) {
      const asked = (body['paths'] as string[]).map((p) => ({ path: p, ...fileAt(p) }));
      const wanted = (s: DataMovePathState) =>
        s === 'todo' || ((s === 'unreadable' || s === 'newer') && body['retry'] === true);
      return {
        files: asked
          .filter((f) => wanted(f.state))
          .map(({ path: p, size }) => ({ path: p, size, get: { url: 'g' }, put: { url: 'p' } })),
        settled: asked
          .filter((f) => !wanted(f.state))
          .map(({ path: p, state }) => ({ path: p, state })),
      };
    }
    if (path === dataMoveCommitEndpoint.path) {
      const done = (body['files'] as { path: string }[]).map((f) => f.path);
      for (const p of done) fileAt(p).state = 'done';
      return { done, failed: [] };
    }
    if (path === dataMoveSettleEndpoint.path) {
      const states = (body['files'] as { path: string; outcome: string }[]).map((f) => {
        const file = fileAt(f.path);
        if (f.outcome === 'unreadable' || f.outcome === 'newer') file.state = f.outcome;
        else if (file.size === 0) file.state = 'gone';
        return { path: f.path, state: file.state };
      });
      return { states };
    }
    throw new Error(`unexpected ${path}`);
  };

  const api = {
    call: async (endpoint: { path: string }, body: Record<string, unknown>) => {
      server.calls.push({ path: endpoint.path, body });
      const result = answer(endpoint.path, body);
      if (server.dropAnswerOf === endpoint.path) {
        server.dropAnswerOf = undefined;
        // What a lost answer looks like once the client's own retries are spent.
        throw new ApiError(400, 'dropped');
      }
      return result;
    },
  } as unknown as ApiClient;
  return { api, server, count };
}

const library = (n: number, size = 100) =>
  Object.fromEntries(
    Array.from({ length: n }, (_, i) => [`links/${String(i).padStart(5, '0')}.enc`, size]),
  );

const copyOk = () =>
  jest.fn<Promise<string | undefined>, [DataMoveFile]>().mockResolvedValue('receipt');
const sleep = async () => undefined;

describe('runDataMove', () => {
  it('copies every file once, across pages, and opens the new copy', async () => {
    const { api, server, count } = fakeServer(library(DATA_MOVE_PAGE * 2 + 3), { pages: 3 });
    const copy = copyOk();
    const progress: number[] = [];

    const result = await runDataMove({
      api,
      copy,
      sleep,
      onProgress: (p) => progress.push(p.done),
    });

    expect(result).toEqual({ result: 'open' });
    expect(count('done')).toBe(DATA_MOVE_PAGE * 2 + 3);
    expect(copy).toHaveBeenCalledTimes(DATA_MOVE_PAGE * 2 + 3);
    expect(server.calls.filter((c) => c.path === dataMovePrepareEndpoint.path)).toHaveLength(3);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.at(-1)).toBe(DATA_MOVE_PAGE * 2 + 3);
  });

  it('goes on from what the server says is left', async () => {
    const { api, server } = fakeServer(library(5));
    for (const path of [...server.files.keys()].slice(0, 3)) server.fileAt(path).state = 'done';
    const copy = copyOk();

    await runDataMove({ api, copy, sleep });

    expect(copy).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['prepare', dataMovePrepareEndpoint.path],
    ['sign', dataMoveSignEndpoint.path],
    ['commit', dataMoveCommitEndpoint.path],
    ['open', dataMoveOpenEndpoint.path],
  ])('finishes on the next run when the answer of %s was lost', async (_name, path) => {
    const { api, server, count } = fakeServer(library(4));
    server.dropAnswerOf = path;
    const deps = { api, copy: copyOk(), sleep };

    await expect(runDataMove(deps)).rejects.toThrow('status 400');
    await expect(runDataMove(deps)).resolves.toEqual({ result: 'open' });
    expect(count('done')).toBe(4);
  });

  it('reads "already open" as finished, wherever it meets it', async () => {
    const { api, server } = fakeServer(library(3));
    const copy = jest.fn(async () => {
      server.open = true; // another device got there first
      return 'receipt';
    });
    await expect(runDataMove({ api, copy, sleep })).resolves.toEqual({ result: 'open' });
  });

  it('waits out another device’s last uploads, then opens', async () => {
    const { api, server } = fakeServer(library(1));
    server.waits = [40, 5];
    const slept: number[] = [];

    await runDataMove({
      api,
      copy: copyOk(),
      sleep: async (ms) => {
        slept.push(ms);
      },
    });

    expect(slept).toEqual([40_000, 5_000]);
  });

  // The caller holds a lock for as long as the run lasts, so one that sleeps on would keep
  // the next run on this device waiting for minutes.
  it('stops at once when told to during that wait', async () => {
    const { api, server } = fakeServer(library(1));
    server.waits.push(300);
    const controller = new AbortController();
    const forever = () => {
      queueMicrotask(() => controller.abort());
      return new Promise<void>(() => undefined);
    };
    const run = runDataMove({ api, copy: copyOk(), sleep: forever, signal: controller.signal });
    const late = new Promise((resolve) => setTimeout(() => resolve('still asleep'), 200));

    await expect(Promise.race([run.catch(() => 'stopped'), late])).resolves.toBe('stopped');
    expect(server.open).toBe(false);
  });

  describe('a file that does not copy', () => {
    const paths = Object.keys(library(3));
    const failing = (error: (path: string) => unknown, times = Infinity) => {
      let failed = 0;
      return jest.fn(async ({ path }: DataMoveFile) => {
        if (path === paths[1] && failed < times) {
          failed += 1;
          throw error(path);
        }
        return 'receipt';
      });
    };

    it('is read twice before it is called unreadable, and then waits for a person', async () => {
      const { api, count } = fakeServer(library(3));
      const copy = failing((path) => new BlobUnreadableError(path));

      const result = await runDataMove({ api, copy, sleep });

      expect(result).toEqual({ result: 'unreadable', count: 1, newer: 0 });
      expect(copy).toHaveBeenCalledTimes(4);
      expect(count('done')).toBe(2);
      await expect(
        runDataMove({ api, copy: copyOk(), sleep, acceptUnreadable: 1 }),
      ).resolves.toEqual({ result: 'open' });
    });

    it('is copied when the second read opens', async () => {
      const { api, count } = fakeServer(library(3));
      const copy = failing((path) => new BlobUnreadableError(path), 1);

      await expect(runDataMove({ api, copy, sleep })).resolves.toEqual({ result: 'open' });
      expect(count('done')).toBe(3);
    });

    it('can be tried again, and is tried once per run', async () => {
      const { api, server, count } = fakeServer(library(3));
      server.fileAt(paths[1]).state = 'unreadable';
      const never = failing((path) => new BlobUnreadableError(path));

      const again = { api, sleep, retryUnreadable: true };
      await expect(runDataMove({ ...again, copy: never })).resolves.toEqual({
        result: 'unreadable',
        count: 1,
        newer: 0,
      });
      expect(never.mock.calls.filter(([f]) => f.path === paths[1])).toHaveLength(2);

      await expect(runDataMove({ ...again, copy: copyOk() })).resolves.toEqual({ result: 'open' });
      expect(count('done')).toBe(3);
    });

    // One file in a format this version doesn't know used to end every run, on every device,
    // with syncing off for good.
    describe('because a newer version wrote it', () => {
      const newer = () => failing((path) => new BlobVersionError(path.length));

      it('is left for a person, with everything else copied', async () => {
        const { api, count } = fakeServer(library(3));

        await expect(runDataMove({ api, copy: newer(), sleep })).resolves.toEqual({
          result: 'unreadable',
          count: 1,
          newer: 1,
        });
        expect(count('done')).toBe(2);
        await expect(
          runDataMove({ api, copy: newer(), sleep, acceptUnreadable: 1 }),
        ).resolves.toEqual({ result: 'open' });
      });

      it('is copied by the next run of a version that knows it, without being asked', async () => {
        const { api, count } = fakeServer(library(3));
        await runDataMove({ api, copy: newer(), sleep });

        await expect(runDataMove({ api, copy: copyOk(), sleep })).resolves.toEqual({
          result: 'open',
        });
        expect(count('done')).toBe(3);
      });

      it('is not read again once a person has agreed to lose it', async () => {
        const { api } = fakeServer(library(3));
        await runDataMove({ api, copy: newer(), sleep });
        const copy = copyOk();

        await runDataMove({ api, copy, sleep, acceptUnreadable: 1 });
        expect(copy).not.toHaveBeenCalled();
      });

      // Beside a file that fails for now, it must not pass for progress in pass after pass.
      it('does not keep a run going that is getting nowhere', async () => {
        const { api } = fakeServer(library(3));
        const copy = jest.fn(async ({ path }: DataMoveFile) => {
          if (path === paths[0]) throw new BlobVersionError(9);
          if (path === paths[1]) throw new BlobRequestError('PUT', 503);
          return 'receipt';
        });

        await expect(runDataMove({ api, copy, sleep })).rejects.toThrow('R2 PUT failed (503)');
        expect(copy.mock.calls.filter(([f]) => f.path === paths[0])).toHaveLength(1);
      });
    });

    it.each([
      ['is gone', () => new BlobRequestError('GET', 404)],
      ['was refused for its size', () => new BlobRequestError('PUT', 400)],
      ['came out another size', (path: string) => new DataMoveSizeError(path)],
    ])('is checked by the server when it %s', async (_name, error) => {
      const { api, server } = fakeServer({ ...library(3), [paths[1]]: 0 });

      await expect(runDataMove({ api, copy: failing(error), sleep })).resolves.toEqual({
        result: 'open',
      });
      expect(server.fileAt(paths[1]).state).toBe('gone');
    });

    // The server looked, and the file is as it was listed. Once can be a file caught as it
    // changed; again and again is a fault, and each pass downloads the file again.
    it('ends the run when the server keeps finding nothing wrong with it', async () => {
      const { api, count } = fakeServer(library(3));
      const refused = failing(() => new BlobRequestError('PUT', 400), 10);

      await expect(runDataMove({ api, copy: refused, sleep })).rejects.toBeInstanceOf(
        SyncIncompleteError,
      );
      expect(refused.mock.calls.filter(([f]) => f.path === paths[1])).toHaveLength(2);
      expect(count('done')).toBe(2);
    });

    it('gets a fresh URL in another pass when it failed for now', async () => {
      const { api, count } = fakeServer(library(3));
      const copy = failing(() => new BlobRequestError('PUT', 403), 1);

      await expect(runDataMove({ api, copy, sleep })).resolves.toEqual({ result: 'open' });
      expect(count('done')).toBe(3);
    });

    it('ends the run when another pass changes nothing', async () => {
      const { api, count } = fakeServer(library(3));
      const copy = failing(() => new BlobRequestError('PUT', 503));

      await expect(runDataMove({ api, copy, sleep })).rejects.toThrow('R2 PUT failed (503)');
      expect(count('done')).toBe(2);
      expect(count('unreadable')).toBe(0);
    });
  });

  // Not the library's fault, so it may not be written down as "unreadable".
  it('stops at a seal that does not open, and keeps what had landed', async () => {
    const error = new DataMoveSealError('x');
    const { api, count } = fakeServer(library(60));
    let calls = 0;
    const copy = jest.fn(async () => {
      calls += 1;
      if (calls === 50) throw error;
      return 'receipt';
    });

    await expect(runDataMove({ api, copy, sleep })).rejects.toBe(error);

    expect(count('unreadable')).toBe(0);
    expect(count('done')).toBeGreaterThan(40);
  });

  it('stops feeding an outage', async () => {
    const { api } = fakeServer(library(400));
    const copy = jest.fn(async () => {
      throw new TypeError('fetch failed');
    });

    await expect(runDataMove({ api, copy, sleep })).rejects.toThrow('fetch failed');
    expect(copy.mock.calls.length).toBeLessThan(SET_OUTAGE_FAILURES + 50);
  });

  it('stops when told to, and commits what was under way', async () => {
    const { api, count } = fakeServer(library(200));
    const controller = new AbortController();
    let calls = 0;
    const copy = jest.fn(async () => {
      calls += 1;
      if (calls === 100) controller.abort();
      return 'receipt';
    });

    await expect(runDataMove({ api, copy, sleep, signal: controller.signal })).rejects.toThrow();

    expect(count('done')).toBe(copy.mock.calls.length);
    expect(count('done')).toBeLessThan(200);
  });
});

describe('batches', () => {
  it('are capped by weight, so their URLs last, and a huge file goes alone', () => {
    const mb = 1024 * 1024;
    const files = [10 * mb, 10 * mb, 10 * mb, 90 * mb, 1].map((size, i) => ({
      path: `${i}`,
      size,
    }));
    expect(batches(files)).toEqual([['0', '1'], ['2'], ['3'], ['4']]);
  });
});

describe('resealBlob', () => {
  const crypt = {
    openOld: async (blob: Uint8Array) => blob.slice(1),
    sealNew: async (data: Uint8Array) => new Uint8Array([9, ...data]),
    openNew: async (blob: Uint8Array) => blob.slice(1),
  };
  const file = { path: 'links/a.enc', size: 3 };
  const sealed = new Uint8Array([1, 7, 8]);

  it('answers the same content under the new key', async () => {
    await expect(resealBlob(file, sealed, crypt)).resolves.toEqual(new Uint8Array([9, 7, 8]));
  });

  // The old key failing says something about the file. The new one failing says something
  // about this device, and calling that "unreadable" would offer to throw the file away.
  it('tells a file it cannot open from a copy it cannot check', async () => {
    const unreadable = async () => {
      throw new BlobUnreadableError(file.path);
    };
    await expect(
      resealBlob(file, sealed, { ...crypt, openOld: unreadable }),
    ).rejects.toBeInstanceOf(BlobUnreadableError);
    await expect(
      resealBlob(file, sealed, { ...crypt, openNew: unreadable }),
    ).rejects.toBeInstanceOf(DataMoveSealError);
    const damaged = async () => new Uint8Array([7, 0]);
    await expect(resealBlob(file, sealed, { ...crypt, openNew: damaged })).rejects.toBeInstanceOf(
      DataMoveSealError,
    );
  });

  it('refuses a copy of another size before it is uploaded', async () => {
    await expect(resealBlob({ ...file, size: 4 }, sealed, crypt)).rejects.toBeInstanceOf(
      DataMoveSizeError,
    );
  });
});

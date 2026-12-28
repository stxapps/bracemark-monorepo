/** @jest-environment jsdom */
// Who starts the copy, who only watches, and how each learns that it is over. The copy
// itself is @stxapps/shared's to test (data/data-move-run.spec.ts).

import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';

import {
  type ApiClient,
  ApiError,
  BlobVersionError,
  type DataMoveMoving,
  type DataMoveResult,
} from '@stxapps/shared';

import { DATA_MOVE_POLL_MS, type DataMoveDevice, useDataMoveRunner } from './use-data-move-runner';

const MOVING: DataMoveMoving = {
  state: 'moving',
  dataEpoch: 1,
  listed: true,
  total: 10,
  totalBytes: 250,
  left: 4,
  leftBytes: 100,
  unreadable: 0,
  progress: null,
  previousDataKey: { wrappedKey: 'aa', iv: 'bb' },
};

// A device with a session record, and a server that is moving until told otherwise.
function setUp({
  holdsKey = true,
  started = false,
  moving = true,
  answer = async (): Promise<unknown> => MOVING,
} = {}) {
  const record = { generation: 'gen-1', holdsKey, started };
  const server = { status: jest.fn(answer) };
  const runs: { resolve: (r: DataMoveResult) => void; reject: (e: Error) => void }[] = [];
  const device = {
    username: 'alice' as string | null,
    moving,
    session: () => ({ ...record }),
    api: () => ({ call: () => server.status() }) as unknown as ApiClient,
    choose: jest.fn(async () => void (record.started = true)),
    unlock: jest.fn(async () => void Object.assign(record, { holdsKey: true, started: true })),
    run: jest.fn(
      (_options: Parameters<DataMoveDevice['run']>[0]) =>
        new Promise<DataMoveResult>((resolve, reject) => runs.push({ resolve, reject })),
    ),
    forget: jest.fn(async () => void (record.holdsKey = false)),
    resync: jest.fn(),
  };
  const hook = renderHook((props: DataMoveDevice) => useDataMoveRunner(props), {
    initialProps: device,
  });
  return {
    device,
    server,
    hook,
    now: () => hook.result.current,
    lastRun: () => runs[runs.length - 1],
    // The provider's next render, after a cycle has gone through or been refused.
    show: (patch: Partial<DataMoveDevice>) => hook.rerender(Object.assign(device, patch)),
  };
}
const flush = () => act(async () => void (await jest.advanceTimersByTimeAsync(0)));

beforeEach(() => {
  jest.useFakeTimers();
  focusManager.setFocused(true);
  onlineManager.setOnline(true);
});
afterEach(() => {
  focusManager.setFocused(undefined);
  jest.useRealTimers();
});

it('does nothing, and asks nothing, with no key change under way', async () => {
  const { device, server, now } = setUp({ holdsKey: false, moving: false });
  await flush();
  expect(server.status).not.toHaveBeenCalled();
  expect(device.run).not.toHaveBeenCalled();
  expect(now()).toMatchObject({ moving: false, run: 'off' });
});

describe('who starts it', () => {
  it('goes on by itself on a device that was chosen', async () => {
    const { device, now } = setUp({ started: true });
    await flush();
    expect(device.run).toHaveBeenCalledTimes(1);
    expect(now().run).toBe('running');
  });

  // It may be on mobile data, and the first device may be working on it right now.
  it('waits for a press on any other, even one that could start at once', async () => {
    const { device, now } = setUp();
    await flush();
    expect(device.run).not.toHaveBeenCalled();
    expect(now()).toMatchObject({ moving: true, run: 'off', needsPassword: false });

    act(() => now().continueHere());
    expect(now().run).toBe('running');
    expect(device.choose).toHaveBeenCalledWith('gen-1');
  });

  it('opens the old key with the password first, where it isn’t on the device', async () => {
    const { device, now } = setUp({ holdsKey: false });
    await flush();
    expect(now().needsPassword).toBe(true);

    await act(() => now().unlock('new password'));
    expect(device.unlock).toHaveBeenCalledWith('new password', MOVING.previousDataKey);
    expect(now()).toMatchObject({ run: 'running', needsPassword: false });
  });

  it('leaves the form up when the password is wrong', async () => {
    const { device, now } = setUp({ holdsKey: false });
    await flush();
    device.unlock.mockRejectedValueOnce(new Error('wrong'));
    await act(() => expect(now().unlock('typo')).rejects.toThrow('wrong'));
    expect(device.run).not.toHaveBeenCalled();
    expect(now().needsPassword).toBe(true);
  });
});

describe('how it ends', () => {
  it('drops the old key and syncs again when this device finishes', async () => {
    const { device, now, lastRun } = setUp({ started: true });
    await flush();
    await act(async () => lastRun().resolve({ result: 'open' }));

    expect(device.forget).toHaveBeenCalledWith('gen-1');
    expect(device.resync).toHaveBeenCalledTimes(1);
    // Gone from the screen at once, not when the next cycle has been through.
    expect(now()).toMatchObject({ moving: false, run: 'off' });
  });

  it('learns it from the next question when another device finishes', async () => {
    const { device, server, now } = setUp();
    await flush();
    server.status.mockResolvedValue({ state: 'open', dataEpoch: 1 });
    await act(async () => void (await jest.advanceTimersByTimeAsync(DATA_MOVE_POLL_MS)));

    expect(device.forget).toHaveBeenCalled();
    expect(device.resync).toHaveBeenCalledTimes(1);
    expect(now().moving).toBe(false);
  });

  // Finished elsewhere while this one was closed: its first sync goes straight through, so
  // nothing here is refused, and the key would otherwise stay for good.
  it('drops a key left over from a copy that ended while it was closed', async () => {
    const { device } = setUp({
      moving: false,
      answer: async () => ({ state: 'open', dataEpoch: 1 }),
    });
    await flush();
    expect(device.forget).toHaveBeenCalledWith('gen-1');
    expect(device.resync).not.toHaveBeenCalled();
  });

  it('keeps the key when the server can’t say', async () => {
    const { device, now } = setUp({
      started: true,
      answer: () => Promise.reject(new TypeError('offline')),
    });
    await flush();
    expect(device.forget).not.toHaveBeenCalled();
    expect(now()).toMatchObject({ moving: true, status: null });
  });
});

describe('when a run fails', () => {
  it('goes on by itself after a failure that may clear', async () => {
    const { device, now, lastRun } = setUp({ started: true });
    await flush();
    await act(async () => lastRun().reject(new ApiError(503, '')));
    expect(now().run).toBe('waiting');

    await act(async () => void (await jest.advanceTimersByTimeAsync(5 * 60_000)));
    expect(device.run.mock.calls.length).toBeGreaterThan(1);
    expect(now().run).toBe('running');
  });

  it('goes on as soon as the network is back', async () => {
    const { device, lastRun } = setUp({ started: true });
    await flush();
    await act(async () => lastRun().reject(new TypeError('Failed to fetch')));
    act(() => onlineManager.setOnline(false));
    await act(async () => onlineManager.setOnline(true));
    await flush();
    expect(device.run).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['this version is too old for a file', new BlobVersionError(9), 'update'],
    ['a retry can’t help', new Error('bug'), 'failed'],
  ])('waits for a person when %s', async (_, error, run) => {
    const { now, lastRun } = setUp({ started: true });
    await flush();
    await act(async () => lastRun().reject(error));
    expect(now().run).toBe(run);

    await act(async () => void (await jest.advanceTimersByTimeAsync(DATA_MOVE_POLL_MS)));
    expect(now().run).toBe(run);
  });

  // `started` would otherwise start it again at every poll, over the question on screen.
  it('doesn’t start again while a person is deciding about unreadable files', async () => {
    const { device, now, lastRun } = setUp({ started: true });
    await flush();
    await act(async () => lastRun().resolve({ result: 'unreadable', count: 2 }));
    expect(now()).toMatchObject({ run: 'unreadable', unreadable: 2 });

    await act(async () => void (await jest.advanceTimersByTimeAsync(DATA_MOVE_POLL_MS)));
    expect(now().run).toBe('unreadable');
    expect(device.run).toHaveBeenCalledTimes(1);

    act(() => now().openWithoutUnreadable());
    expect(device.run.mock.calls.at(-1)?.[0]).toMatchObject({ acceptUnreadable: 2 });
  });
});

it('stops when the account goes away', async () => {
  const { device, show } = setUp({ started: true });
  await flush();
  const { signal } = device.run.mock.calls[0][0];
  show({ username: null, moving: false });
  expect(signal?.aborted).toBe(true);
});

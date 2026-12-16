import { act, renderHook } from '@testing-library/react-native';

import type { ImportQuotaAnswer, ImportQuotaResolver } from '@stxapps/shared';

import { useImportAllData } from './use-import-all-data';

const mockApi = {};
const mockRequestSync = jest.fn();
const mockImport = jest.fn();
jest.mock('@stxapps/react', () => ({ useApiClient: () => mockApi }));
jest.mock('../contexts/auth-provider', () => ({ useAuth: () => ({ username: 'alice' }) }));
jest.mock('../contexts/sync-provider', () => ({
  useSync: () => ({ requestSync: mockRequestSync }),
}));
jest.mock('../data/session-store', () => ({ getSession: () => ({ encryptionKey: {} }) }));
jest.mock('./use-entitlements', () => ({
  useEntitlements: () => ({ entitlements: { maxLinks: 200 } }),
}));
jest.mock('../data/import-all-data', () => ({
  importAllData: (options: unknown) => mockImport(options),
}));
const mockDeletePickedCopy = jest.fn();
jest.mock('../data/cache-files', () => ({
  deletePickedCopy: (uri: string) => mockDeletePickedCopy(uri),
}));

const file = { uri: 'file:///bookmarks.txt', name: 'bookmarks.txt' };
const prompt = { newCount: 300, existingCount: 0, maxLinks: 200, room: 200 };
let answer: ImportQuotaAnswer | undefined;
let ask: () => Promise<void>;
let settled: boolean;

beforeEach(() => {
  answer = undefined;
  settled = false;
  mockRequestSync.mockClear();
  mockImport.mockClear();
  mockDeletePickedCopy.mockClear();
  mockImport.mockImplementation(
    async ({ onQuotaPrompt }: { onQuotaPrompt: ImportQuotaResolver }) => {
      ask = async () => {
        answer = await onQuotaPrompt(prompt);
      };
      await ask();
      settled = true;
      if (answer === 'cancel') throw new Error('cancelled');
      return { linkCount: 200 };
    },
  );
});

// The picker COPIES the chosen file into the cache dir, and that copy is the user's
// bookmarks in plaintext. The run reads it whole, so once the run settles — either way —
// nothing needs it again, and nothing else would ever remove it short of a sign-out.
it.each(['import-what-fits', 'cancel'] as const)(
  'removes the picked copy once the run settles (%s)',
  async (quotaAnswer) => {
    const { result } = await renderHook(() => useImportAllData());
    await act(() => result.current.run(file));
    // Still running: the orchestrator may not have read it yet.
    expect(mockDeletePickedCopy).not.toHaveBeenCalled();

    await act(async () => result.current.answerQuota(quotaAnswer));
    await act(async () => undefined);

    expect(settled).toBe(true);
    expect(mockDeletePickedCopy).toHaveBeenCalledWith(file.uri);
  },
);

it('settles an unanswered quota prompt when its screen unmounts', async () => {
  const { result, unmount } = await renderHook(() => useImportAllData());
  await act(() => result.current.run(file));
  expect(result.current.state.phase).toBe('quota');
  await unmount();
  await act(async () => undefined);
  expect(answer).toBe('cancel');
  expect(settled).toBe(true);
  expect(mockRequestSync).not.toHaveBeenCalled();
});

it('cancels a prompt that arrives after the screen has already unmounted', async () => {
  let continueParse!: () => void;
  const parsing = new Promise<void>((resolve) => {
    continueParse = resolve;
  });
  mockImport.mockImplementation(
    async ({ onQuotaPrompt }: { onQuotaPrompt: ImportQuotaResolver }) => {
      await parsing;
      answer = await onQuotaPrompt(prompt);
      settled = true;
      throw new Error('cancelled');
    },
  );
  const { result, unmount } = await renderHook(() => useImportAllData());
  await act(() => result.current.run(file));
  await unmount();
  await act(async () => continueParse());
  expect(answer).toBe('cancel');
  expect(settled).toBe(true);
});

it('still resumes an accepted import and requests its sync', async () => {
  const { result } = await renderHook(() => useImportAllData());
  await act(() => result.current.run(file));
  await act(async () => result.current.answerQuota('import-what-fits'));
  expect(answer).toBe('import-what-fits');
  expect(result.current.state.phase).toBe('done');
  expect(mockRequestSync).toHaveBeenCalledTimes(1);
});

// The run is the app's, not the view's: leaving Settings → Data doesn't stop the
// orchestrator, so a view mounted meanwhile must see it rather than offer a
// second run that would dedupe against a half-written library.
describe('a run that outlives its view', () => {
  let finish: () => void;

  beforeEach(() => {
    const writing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mockImport.mockImplementation(
      async ({ onProgress }: { onProgress: (progress: object) => void }) => {
        onProgress({ step: 'items', done: 200, total: 1000 });
        await writing;
        return { linkCount: 1000 };
      },
    );
  });

  it('shows the next view its progress and refuses to start a second', async () => {
    const first = await renderHook(() => useImportAllData());
    await act(() => first.result.current.run(file));
    await first.unmount();

    const second = await renderHook(() => useImportAllData());
    expect(second.result.current.state).toEqual({
      phase: 'running',
      step: 'items',
      done: 200,
      total: 1000,
    });
    await act(() => second.result.current.run(file));
    expect(mockImport).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    expect(second.result.current.state.phase).toBe('done');
    expect(mockRequestSync).toHaveBeenCalledTimes(1);
  });

  it('keeps the receipt of a run that finished with no view for the next one', async () => {
    const first = await renderHook(() => useImportAllData());
    await act(() => first.result.current.run(file));
    await first.unmount();
    await act(async () => finish());

    const second = await renderHook(() => useImportAllData());
    expect(second.result.current.state).toEqual({
      phase: 'done',
      outcome: { linkCount: 1000 },
    });
    await second.unmount();
    // Leaving takes effect a microtask later (the hook's cleanup says why), and a
    // real navigation back is never that quick.
    await act(async () => undefined);

    // Seen once; the view after that starts over.
    const third = await renderHook(() => useImportAllData());
    expect(third.result.current.state.phase).toBe('idle');
  });

  it('starts the next view idle once the watched run has settled', async () => {
    const first = await renderHook(() => useImportAllData());
    await act(() => first.result.current.run(file));
    await act(async () => finish());
    expect(first.result.current.state.phase).toBe('done');
    await first.unmount();
    // Leaving takes effect a microtask later (the hook's cleanup says why), and a
    // real navigation back is never that quick.
    await act(async () => undefined);

    const second = await renderHook(() => useImportAllData());
    expect(second.result.current.state.phase).toBe('idle');
    // `writing` is already resolved, so this run settles at once — inside act, so its
    // `done` lands in the test rather than after it.
    await act(async () => second.result.current.run(file));
    expect(mockImport).toHaveBeenCalledTimes(2);
  });
});

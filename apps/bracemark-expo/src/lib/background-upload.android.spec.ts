// The task's life: there only while edits wait, and waiting longer after each failure. What
// one run sends is expo-react's (sync/background-push.spec.ts).

import {
  cancelBackgroundUpload,
  defineBackgroundUpload,
  LAST_TRY_MINUTES,
  scheduleBackgroundUpload,
  settleBackgroundUpload,
} from './background-upload.android';

const TASK = 'bracemark-background-upload';

// expo-background-task as this file sees it: at most one registration, kept if asked twice.
let mockInterval: number | null = null;
let mockRunTask: () => Promise<unknown>;
let mockWaiting = true;
const mockPush = jest.fn();

jest.mock('expo-background-task', () => ({
  BackgroundTaskResult: { Success: 1 },
  registerTaskAsync: async (_name: string, options: { minimumInterval: number }) => {
    mockInterval ??= options.minimumInterval;
  },
  unregisterTaskAsync: async () => {
    mockInterval = null;
  },
}));
jest.mock('expo-task-manager', () => ({
  defineTask: (name: string, run: () => Promise<unknown>) => {
    if (name === 'bracemark-background-upload') mockRunTask = run;
  },
  isTaskRegisteredAsync: async () => mockInterval !== null,
  getTaskOptionsAsync: async () => ({ minimumInterval: mockInterval }),
}));
jest.mock('./api-client', () => ({ backgroundApiClient: 'quiet-client' }));
jest.mock('@stxapps/expo-react', () => ({
  hasEditsToPush: () => Promise.resolve(mockWaiting),
  pushInBackground: (api: unknown) => mockPush(api),
}));

beforeEach(() => {
  mockInterval = null;
  mockWaiting = true;
  mockPush.mockReset().mockResolvedValue('done');
  defineBackgroundUpload();
});

it('is registered while edits wait, and not otherwise', async () => {
  mockWaiting = false;
  await scheduleBackgroundUpload();
  expect(mockInterval).toBeNull();
  mockWaiting = true;
  await scheduleBackgroundUpload();
  expect(mockInterval).toBe(15);
  // A push that left something behind keeps it; one that sent everything drops it.
  await settleBackgroundUpload();
  expect(mockInterval).toBe(15);
  mockWaiting = false;
  await settleBackgroundUpload();
  expect(mockInterval).toBeNull();
});

// A full account, say: its edits stay queued, and no other try is worth a wake-up.
it('does not come back when it gave up with edits still waiting', async () => {
  await scheduleBackgroundUpload();
  await mockRunTask();
  await settleBackgroundUpload();
  expect(mockInterval).toBeNull();
});

it('pushes with the client that reports no verdicts, and is gone once done', async () => {
  await scheduleBackgroundUpload();
  await mockRunTask();
  expect(mockPush).toHaveBeenCalledWith('quiet-client');
  expect(mockInterval).toBeNull();
});

it('waits twice as long after each failure, up to a day', async () => {
  mockPush.mockResolvedValue('retry');
  await scheduleBackgroundUpload();
  await mockRunTask();
  expect(mockInterval).toBe(30);
  // Leaving the app again doesn't start the clock over.
  await scheduleBackgroundUpload();
  expect(mockInterval).toBe(30);
  for (let i = 0; i < 10; i++) await mockRunTask();
  expect(mockInterval).toBe(LAST_TRY_MINUTES);
});

it('stays gone when the app was opened during a run that failed', async () => {
  await scheduleBackgroundUpload();
  mockPush.mockImplementation(async () => {
    await cancelBackgroundUpload();
    return 'retry';
  });
  await mockRunTask();
  expect(mockInterval).toBeNull();
});

it(`defines ${TASK} from index.js, before anything mounts`, () => {
  const { readFileSync } = jest.requireActual<typeof import('node:fs')>('node:fs');
  const { join } = jest.requireActual<typeof import('node:path')>('node:path');
  expect(readFileSync(join(__dirname, '../../index.js'), 'utf8')).toMatch(
    /^defineBackgroundUpload\(\);$/m,
  );
});

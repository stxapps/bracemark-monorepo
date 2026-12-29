import { Platform } from 'react-native';

import { keepSharePushAlive } from './share-push';

const mockBegin = jest.fn();
const mockEnd = jest.fn();
const mockSchedule = jest.fn(() => Promise.resolve());
const mockSettle = jest.fn(() => Promise.resolve());
jest.mock('expo-modules-core', () => ({
  ...jest.requireActual('expo-modules-core'),
  requireOptionalNativeModule: (name: string) =>
    name === 'BracemarkShareUpload'
      ? { begin: (id: number) => mockBegin(id), end: (id: number) => mockEnd(id) }
      : null,
}));
jest.mock('../../lib/background-upload', () => ({
  scheduleBackgroundUpload: () => mockSchedule(),
  settleBackgroundUpload: () => mockSettle(),
}));

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => jest.clearAllMocks());

it('holds the share extension from the start of the upload to its end', async () => {
  let finish!: () => void;
  keepSharePushAlive(new Promise<void>((resolve) => (finish = resolve)));
  expect(mockBegin).toHaveBeenCalledTimes(1);
  await settle();
  expect(mockEnd).not.toHaveBeenCalled();
  finish();
  await settle();
  expect(mockEnd.mock.calls).toEqual(mockBegin.mock.calls);
  expect(mockSchedule).not.toHaveBeenCalled();
});

it('on Android registers the background upload, and settles it once the push ends', async () => {
  const platform = Platform as { OS: string };
  const before = platform.OS;
  platform.OS = 'android';
  try {
    keepSharePushAlive(Promise.resolve());
    expect(mockSchedule).toHaveBeenCalledTimes(1);
    expect(mockSettle).not.toHaveBeenCalled();
    await settle();
    expect(mockSettle).toHaveBeenCalledTimes(1);
    expect(mockBegin).not.toHaveBeenCalled();
  } finally {
    platform.OS = before;
  }
});

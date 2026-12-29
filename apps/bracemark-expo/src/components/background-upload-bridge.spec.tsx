import { AppState, type AppStateStatus } from 'react-native';
import { act, render } from '@testing-library/react-native';

import { BackgroundUploadBridge } from './background-upload-bridge';

const mockSchedule = jest.fn();
const mockSettle = jest.fn();
const mockCancel = jest.fn();
jest.mock('../lib/background-upload', () => ({
  scheduleBackgroundUpload: () => mockSchedule(),
  settleBackgroundUpload: () => mockSettle(),
  cancelBackgroundUpload: () => mockCancel(),
}));
let mockLastSyncAt: number | null = null;
jest.mock('@stxapps/expo-react', () => ({ useSync: () => ({ lastSyncAt: mockLastSyncAt }) }));

const app = AppState as { currentState: AppStateStatus };
let change: (state: AppStateStatus) => void;

beforeEach(() => {
  mockLastSyncAt = null;
  app.currentState = 'active';
  jest.spyOn(AppState, 'addEventListener').mockImplementation((_type, listener) => {
    change = (state) => {
      app.currentState = state;
      (listener as (state: AppStateStatus) => void)(state);
    };
    return { remove: jest.fn() } as never;
  });
  mockSchedule.mockClear();
  mockSettle.mockClear();
  mockCancel.mockClear();
});
afterEach(() => jest.restoreAllMocks());

it('checks the queue on the way out, and drops the task on the way in', async () => {
  await render(<BackgroundUploadBridge />);
  expect(mockCancel).toHaveBeenCalledTimes(1); // opened
  await act(async () => change('background'));
  expect(mockSchedule).toHaveBeenCalledTimes(1);
  await act(async () => change('active'));
  expect(mockCancel).toHaveBeenCalledTimes(2);
});

// Only ever to drop it: registering here would bring back a task that had given up.
it('settles when a sync ends behind a closed app, and not in an open one', async () => {
  const { rerender } = await render(<BackgroundUploadBridge />);
  mockLastSyncAt = 1;
  await rerender(<BackgroundUploadBridge />);
  expect(mockSettle).not.toHaveBeenCalled();

  await act(async () => change('background'));
  mockSchedule.mockClear();
  mockLastSyncAt = 2;
  await rerender(<BackgroundUploadBridge />);
  expect(mockSettle).toHaveBeenCalledTimes(1);
  expect(mockSchedule).not.toHaveBeenCalled();
});

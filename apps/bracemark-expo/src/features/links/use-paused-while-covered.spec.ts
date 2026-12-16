// The links section's live reads pause while another screen covers it
// (use-paused-while-covered.ts). Two ways this goes wrong, both silent: a pause
// that never lifts leaves the links screen showing stale rows after Settings
// closes, with nothing to say why; and a pause taken on BLUR instead of on the
// disappear would also stop the rows behind an iOS pageSheet (`resume`), which
// stay on screen.

import { act, renderHook } from '@testing-library/react-native';

import { usePausedWhileCovered } from './use-paused-while-covered';

type Listener = (event: { data: { closing: boolean } }) => void;
const mockListeners = new Map<string, Set<Listener>>();

jest.mock('expo-router', () => ({
  useNavigation: () => ({
    addListener: (type: string, callback: Listener) => {
      const listeners = mockListeners.get(type) ?? new Set<Listener>();
      mockListeners.set(type, listeners);
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
  }),
}));

async function emit(type: string, closing = false): Promise<void> {
  await act(() => {
    for (const listener of mockListeners.get(type) ?? []) listener({ data: { closing } });
  });
}

beforeEach(() => mockListeners.clear());

it('is not paused while the links screen is showing', async () => {
  const { result } = await renderHook(() => usePausedWhileCovered());

  expect(result.current).toBe(false);
});

it('pauses once the screen has disappeared under a pushed one', async () => {
  const { result } = await renderHook(() => usePausedWhileCovered());

  await emit('transitionStart', true);
  expect(result.current).toBe(false); // still sliding out: on screen

  await emit('transitionEnd', true);
  expect(result.current).toBe(true);
});

it('resumes as soon as the screen starts to reappear', async () => {
  const { result } = await renderHook(() => usePausedWhileCovered());
  await emit('transitionEnd', true);

  await emit('transitionStart', false);

  expect(result.current).toBe(false);
});

it('pauses again when a back-swipe is cancelled', async () => {
  const { result } = await renderHook(() => usePausedWhileCovered());
  await emit('transitionEnd', true);
  await emit('transitionStart', false);

  await emit('transitionEnd', true);

  expect(result.current).toBe(true);
});

it('resumes on focus even with no appear event before it', async () => {
  const { result } = await renderHook(() => usePausedWhileCovered());
  await emit('transitionEnd', true);

  await emit('focus');

  expect(result.current).toBe(false);
});

it('stops listening on unmount', async () => {
  const { unmount } = await renderHook(() => usePausedWhileCovered());

  await unmount();

  expect([...mockListeners.values()].every((set) => set.size === 0)).toBe(true);
});

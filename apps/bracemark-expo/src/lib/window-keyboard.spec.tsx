// The numbers are the iPad (A16) simulator's, iOS 27.2, on its side in Windowed
// Apps (docs/soft-keyboard.md, _a window that ends above the screen_).
import { Dimensions, Keyboard } from 'react-native';
import { act, renderHook } from '@testing-library/react-native';

import { coverProgress, keyboardCover, useKeyboardTop } from './window-keyboard';

const KEYBOARD = 422;
const WINDOW = 665;
const TOP = 366;

describe('keyboardCover', () => {
  it('is the covered part of a window that ends above the keyboard’s bottom', () => {
    expect(keyboardCover(KEYBOARD, WINDOW, TOP)).toBe(299);
  });

  it('is the library’s height where no top is known', () => {
    expect(keyboardCover(KEYBOARD, 820, null)).toBe(KEYBOARD);
    expect(keyboardCover(0, WINDOW, null)).toBe(0);
  });

  it('is nothing for a window the keyboard does not reach, or a keyboard that is down', () => {
    expect(keyboardCover(KEYBOARD, 300, TOP)).toBe(0);
    expect(keyboardCover(0, WINDOW, TOP)).toBe(0);
  });

  it('agrees with a library that reports the covered part itself (#1841)', () => {
    expect(keyboardCover(299, WINDOW, TOP)).toBe(299);
  });
});

describe('coverProgress', () => {
  it('leaves the progress alone where the keyboard is covered by its whole height', () => {
    expect(coverProgress(0.4, KEYBOARD, KEYBOARD)).toBe(0.4);
  });

  it('puts the lift on the keyboard’s edge for every frame', () => {
    for (const position of [0, 100, 299]) {
      const lift = coverProgress(position / KEYBOARD, KEYBOARD, 299) * 299;
      expect(lift).toBeCloseTo(position);
    }
  });

  it('ends at 1, whichever of the two heights is the larger', () => {
    expect(coverProgress(1, KEYBOARD, 299)).toBe(1);
    expect(coverProgress(1, KEYBOARD, 451)).toBe(1);
  });

  it('is 0 while the keyboard is short of a window it never reaches', () => {
    expect(coverProgress(0.5, KEYBOARD, 0)).toBe(0);
  });
});

type Listener = (event: { endCoordinates: { screenY: number; height: number } }) => void;
let listeners: Record<string, Listener>;

const showWindow = (height: number) =>
  act(() =>
    Dimensions.set({
      window: { width: height === 820 ? 1180 : 375, height, scale: 2, fontScale: 1 },
      screen: { width: 1180, height: 820, scale: 2, fontScale: 1 },
    }),
  );

beforeEach(() => {
  listeners = {};
  jest.spyOn(Keyboard, 'metrics').mockReturnValue(undefined);
  jest.spyOn(Keyboard, 'addListener').mockImplementation((name, listener) => {
    listeners[name] = listener as Listener;
    return { remove: () => delete listeners[name] } as never;
  });
});
afterEach(() => jest.restoreAllMocks());

describe('useKeyboardTop', () => {
  it('reads the top edge in a window, and ignores a keyboard with no height', async () => {
    await showWindow(WINDOW);
    const { result } = await renderHook(() => useKeyboardTop());
    listeners.keyboardWillShow({ endCoordinates: { screenY: TOP, height: KEYBOARD } });
    expect(result.current.get()).toBe(TOP);
    listeners.keyboardDidShow({ endCoordinates: { screenY: 788, height: 0 } });
    expect(result.current.get()).toBe(TOP);
  });

  it('starts from a keyboard that is already up', async () => {
    await showWindow(WINDOW);
    jest.mocked(Keyboard.metrics).mockReturnValue({
      screenX: -105,
      screenY: TOP,
      width: 1180,
      height: KEYBOARD,
    });
    const { result } = await renderHook(() => useKeyboardTop());
    expect(result.current.get()).toBe(TOP);
  });

  it('stays out of a window the size of the screen', async () => {
    await showWindow(820);
    const { result } = await renderHook(() => useKeyboardTop());
    expect(listeners).toEqual({});
    expect(result.current.get()).toBeNull();
  });
});

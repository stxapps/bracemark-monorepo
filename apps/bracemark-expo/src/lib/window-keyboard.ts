// How much of the app's WINDOW the keyboard covers, which on an iPad is not how
// tall the keyboard is (docs/soft-keyboard.md, _a window that ends above the
// screen_).
//
// In Windowed Apps and Stage Manager a window can end above the screen's bottom
// edge, where the keyboard's frame ends. keyboard-controller 1.22.7 reports the
// frame's HEIGHT on iOS, so whatever lifts by it also lifts by the part of the
// keyboard that hangs below the window: on the iPad (A16) on its side, a 665pt
// window under a 422pt keyboard is covered by 299, and the "Move to" dialog
// stopped 123pt too high, squeezed to one row.
//
// React Native's own events carry the missing half. RCTKeyboardObserver converts
// the frame to the key window's coordinates, so `screenY` is, despite the name,
// the keyboard's top edge IN THE WINDOW.
//
// ⚠ Upstream fixed it at the source on 2026-12-19 (keyboard-controller #1841),
// unreleased as of 1.25.1. With that fix the two numbers agree and everything
// here is a no-op, so an upgrade past it breaks nothing and lets this file go.

import { useEffect } from 'react';
import { Dimensions, Keyboard, Platform, useWindowDimensions } from 'react-native';
import { type SharedValue, useSharedValue } from 'react-native-reanimated';

/**
 * The keyboard's top edge in the window, or null where the keyboard's height is
 * already the answer: off iOS, before a keyboard has shown, and in a window the
 * size of the screen. That last one keeps every phone and every full-screen iPad
 * on the library's own number, through a rotation included.
 */
export function useKeyboardTop(): SharedValue<number | null> {
  const window = useWindowDimensions();
  const screen = Dimensions.get('screen');
  const windowed =
    Platform.OS === 'ios' && (window.width < screen.width || window.height < screen.height);
  const top = useSharedValue<number | null>(null);

  useEffect(() => {
    if (!windowed) {
      top.set(null);
      return;
    }
    // A zero-height frame is a keyboard that is not there (the library's preload
    // at launch reports one), and says nothing about where the next one will be.
    const read = (frame: { screenY: number; height: number } | null | undefined) => {
      if (frame && frame.height > 0) top.set(frame.screenY);
    };
    // Mounted under a keyboard that is already up.
    read(Keyboard.metrics());
    // Not the hide, nor `keyboardWillChangeFrame`, which a hide posts too: the
    // lift has to scale down from where it was. Both `Will` and `Did`, because
    // iPadOS 26 posts only `Did` for a window the keyboard does not reach
    // (upstream's finding).
    const subscriptions = (['keyboardWillShow', 'keyboardDidShow'] as const).map((name) =>
      Keyboard.addListener(name, (event) => read(event.endCoordinates)),
    );
    return () => subscriptions.forEach((subscription) => subscription.remove());
  }, [windowed, top]);

  return top;
}

/**
 * How much of the window's bottom the keyboard covers. `keyboardHeight` is the
 * library's; `top` is `useKeyboardTop`'s. Taken from the live window height, so
 * it follows a window resized by its bottom edge with the keyboard up.
 */
export function keyboardCover(
  keyboardHeight: number,
  windowHeight: number,
  top: number | null,
): number {
  'worklet';
  if (top === null || keyboardHeight <= 0) return keyboardHeight;
  return Math.max(windowHeight - top, 0);
}

/**
 * The library's `progress` as a fraction of the covered part. Its per-frame
 * positions are already measured in the window while `progress` divides them by
 * the keyboard's full height, so in a window it climbs to 299 / 422 and jumps to
 * 1 at the end. Rescaled, the lift tracks the keyboard's edge all the way.
 */
export function coverProgress(progress: number, keyboardHeight: number, cover: number): number {
  'worklet';
  if (cover === keyboardHeight || progress >= 1) return progress;
  if (cover <= 0) return 0;
  return Math.min((progress * keyboardHeight) / cover, 1);
}

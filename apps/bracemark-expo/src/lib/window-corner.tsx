// The safe area as iOS 26 adapts it to the iPadOS window controls, which sit
// over the app's top-left corner in a window and which plain
// `useSafeAreaInsets()` does not see (docs/ipad-window.md).
//
// react-native-safe-area-context reads it itself from 5.11 (Expo SDK 58):
// `useSafeAreaInsets({ cornerAdaptation: 'horizontal' })`, on the same UIKit
// call — `UIView.edgeInsets(for: .safeArea(cornerAdaptation:))` — that a local
// native module (`bracemark-window`) read until SDK 58. The provider it comes
// from is the one expo-router's navigation container mounts at the root. Off
// iOS 26, and off iOS, the adapted insets are the plain ones, so nothing moves.

import { Dimensions, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

export type EdgeInsets = { top: number; left: number; bottom: number; right: number };

export type WindowCornerReport = {
  /** Plain `safeAreaInsets`, which the screen's `SafeAreaView` already pays. */
  safeArea: EdgeInsets;
  /** iOS 26+: the safe area grown sideways where a corner holds the controls. */
  horizontal?: EdgeInsets;
  /** iOS 26+: grown downwards instead. Measured (the spec's reports), never read. */
  vertical?: EdgeInsets;
  window: { width: number; height: number };
  screen: { width: number; height: number };
};

/**
 * The air a bar's first element leaves past the window controls when it is a bare
 * mark or text: subtract it from `contentOffset`. Started where the corner ends,
 * the sidebars' lockup and the reader's title sat about 4pt from the controls,
 * where the topbars' menu glyph, inside a button, has 14. With this they all
 * start together (docs/ipad-window.md).
 */
export const CORNER_GAP = 10;

/**
 * The leading padding for a bar whose left edge is the window's: `base` as it
 * is, or more where the window controls need the corner.
 *
 * `contentOffset` is where the bar's first element starts relative to the
 * padding edge — `-4` for a `-ml-1` button, `+4` for a `pl-1` title — so that
 * the element itself, not the padding edge, starts where the corner ends. Lower
 * it further to leave a gap there (`CORNER_GAP`).
 *
 * Measured from the plain safe area, which the screen's `SafeAreaView` already
 * pays. Full screen, the corner region is only the display's rounding (7.5 on
 * the iPad (A16)), under every bar's own padding, so nothing moves; in a
 * window with the controls it is 66 (docs/ipad-window.md, _measured_).
 *
 * ⚠ ONLY WHILE THE WINDOW IS SMALLER THAN THE SCREEN. After a switch from
 * Windowed Apps back to Full Screen Apps, iOS 26.5 went on reporting the 66
 * with no controls drawn, through app relaunches, until the device restarted,
 * and every corner bar sat 50pt to the right for nothing. Every window that
 * showed the controls was smaller than the screen, and every screen-sized one,
 * Windowed Apps and a maximised Stage Manager window included, showed none.
 * The window and screen are the key window's and UIScreen's bounds, as the
 * module read them (`useWindowDimensions`, `Dimensions.get('screen')`).
 */
export function useCornerPadding(base: number, contentOffset = 0): number {
  const safeArea = useSafeAreaInsets();
  const horizontal = useSafeAreaInsets({ cornerAdaptation: 'horizontal' });
  const window = useWindowDimensions();
  const screen = Dimensions.get('screen');
  return cornerPadding({ safeArea, horizontal, window, screen }, base, contentOffset);
}

/** `useCornerPadding`'s arithmetic, apart from React for the spec. */
export function cornerPadding(
  report: WindowCornerReport | null,
  base: number,
  contentOffset = 0,
): number {
  const windowed =
    report != null &&
    (report.window.width < report.screen.width || report.window.height < report.screen.height);
  const extra = windowed && report.horizontal ? report.horizontal.left - report.safeArea.left : 0;
  return Math.max(base, extra - contentOffset);
}

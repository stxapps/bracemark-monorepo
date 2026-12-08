// The JS half of `BracemarkWindow` (modules/bracemark-window, whose Swift header
// carries the mechanism): the safe area as iOS 26 adapts it to the iPadOS
// window controls, which sit over the app's top-left corner in a window and
// which plain `useSafeAreaInsets()` does not see (docs/ipad-window.md).
//
// One sizeless native view at the root reports, the provider holds the latest
// report, and a surface in the corner reads it. The shape mirrors
// react-native-safe-area-context 5.11's `useSafeAreaInsets({ cornerAdaptation })`
// so that when the app reaches Expo SDK 58 (which pins 5.11) this file and the
// module can go.

import { createContext, type ReactNode, useContext, useState } from 'react';
import { Platform, StyleSheet, type ViewProps } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';

export type EdgeInsets = { top: number; left: number; bottom: number; right: number };

export type WindowCornerReport = {
  /** Plain `safeAreaInsets`, what react-native-safe-area-context 5.6 reads. */
  safeArea: EdgeInsets;
  /** iOS 26+: the safe area grown sideways where a corner holds the controls. */
  horizontal?: EdgeInsets;
  /** iOS 26+: the safe area grown downwards where a corner holds the controls. */
  vertical?: EdgeInsets;
  window: { width: number; height: number };
  screen: { width: number; height: number };
};

type NativeProps = ViewProps & {
  onCornerInsetsChange: (event: { nativeEvent: WindowCornerReport }) => void;
};

// OPTIONAL, as in placeholder-ellipsis.ts: the module is iOS-only, a dev build
// installed before it existed has none, and jest has none. Without it nothing
// moves, which is the behaviour before this file.
const NativeWindowCorner =
  Platform.OS === 'ios' && requireOptionalNativeModule('BracemarkWindow')
    ? requireNativeViewManager<NativeProps>('BracemarkWindow')
    : null;

const WindowCornerContext = createContext<WindowCornerReport | null>(null);

/** Mount once, at the root, so the native view fills the window. */
export function WindowCornerProvider({ children }: { children: ReactNode }) {
  const [report, setReport] = useState<WindowCornerReport | null>(null);

  return (
    <WindowCornerContext.Provider value={report}>
      {NativeWindowCorner && (
        <NativeWindowCorner
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
          onCornerInsetsChange={({ nativeEvent }) => setReport(nativeEvent)}
        />
      )}
      {children}
    </WindowCornerContext.Provider>
  );
}

/** The latest report, or null off iOS, before the first layout, or without the module. */
export function useWindowCorner(): WindowCornerReport | null {
  return useContext(WindowCornerContext);
}

/**
 * The leading padding for a bar whose left edge is the window's: `base` as it
 * is, or more where the window controls need the corner.
 *
 * `contentOffset` is where the bar's first element starts relative to the
 * padding edge — `-4` for a `-ml-1` button, `+4` for a `pl-1` title — so that
 * the element itself, not the padding edge, starts where the corner ends.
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
 */
export function useCornerPadding(base: number, contentOffset = 0): number {
  return cornerPadding(useWindowCorner(), base, contentOffset);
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

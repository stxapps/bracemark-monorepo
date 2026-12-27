import { CORNER_GAP, cornerPadding, type WindowCornerReport } from './window-corner';

// The reports below are the probe's own, from the iPad (A16) simulator on
// iOS 26.5 (docs/ipad-window.md, _measured_).
const edges = (top: number, left: number, bottom: number, right: number) => ({
  top,
  left,
  bottom,
  right,
});

const FULL_SCREEN: WindowCornerReport = {
  safeArea: edges(32, 0, 25, 0),
  horizontal: edges(32, 7.5, 25, 7.5),
  vertical: edges(32, 0, 25, 0),
  window: { width: 820, height: 1180 },
  screen: { width: 820, height: 1180 },
};

const SMALL_WINDOW: WindowCornerReport = {
  safeArea: edges(10, 0, 10, 0),
  horizontal: edges(10, 66, 10, 9.5),
  vertical: edges(53, 0, 10, 0),
  window: { width: 375, height: 486 },
  screen: { width: 820, height: 1180 },
};

// Full Screen Apps again after Windowed Apps: no controls drawn, the region
// still reporting them until the device restarted.
const STALE_FULL_SCREEN: WindowCornerReport = {
  ...FULL_SCREEN,
  horizontal: edges(32, 66, 25, 7.5),
  vertical: edges(53, 0, 25, 0),
};

describe('cornerPadding', () => {
  it('leaves every bar where it was when there is no report (Android, jest, an older build)', () => {
    expect(cornerPadding(null, 12, -4)).toBe(12);
    expect(cornerPadding(null, 16)).toBe(16);
  });

  it('leaves every bar where it was full screen, where the corner is only the display rounding', () => {
    expect(cornerPadding(FULL_SCREEN, 12, -4)).toBe(12);
    expect(cornerPadding(FULL_SCREEN, 16)).toBe(16);
    expect(cornerPadding(FULL_SCREEN, 12, 4)).toBe(12);
  });

  it("starts the bar's first element where the window controls end", () => {
    // A `-ml-1` button: padding 70, so the button's box starts at 66.
    expect(cornerPadding(SMALL_WINDOW, 12, -4)).toBe(70);
    // Padding with no offset.
    expect(cornerPadding(SMALL_WINDOW, 16)).toBe(66);
    // A `pl-1` title: padding 62, so the text starts at 66.
    expect(cornerPadding(SMALL_WINDOW, 12, 4)).toBe(62);
  });

  it('gives a bare mark or title air past the window controls, and only in a window', () => {
    expect(cornerPadding(SMALL_WINDOW, 16, -CORNER_GAP)).toBe(76);
    // The reader's `pl-1` title: padding 72, so the text starts at 76 too.
    expect(cornerPadding(SMALL_WINDOW, 12, 4 - CORNER_GAP)).toBe(72);
    expect(cornerPadding(FULL_SCREEN, 12, 4 - CORNER_GAP)).toBe(12);
    expect(cornerPadding(FULL_SCREEN, 16, -CORNER_GAP)).toBe(16);
    expect(cornerPadding(STALE_FULL_SCREEN, 16, -CORNER_GAP)).toBe(16);
  });

  it('ignores a stale corner on a screen-sized window', () => {
    expect(cornerPadding(STALE_FULL_SCREEN, 12, -4)).toBe(12);
    expect(cornerPadding(STALE_FULL_SCREEN, 16)).toBe(16);
  });

  it('counts only what the plain safe area does not already pay', () => {
    const notched = {
      ...SMALL_WINDOW,
      safeArea: edges(10, 40, 10, 0),
      horizontal: edges(10, 66, 10, 9.5),
    };
    expect(cornerPadding(notched, 16)).toBe(26);
  });
});

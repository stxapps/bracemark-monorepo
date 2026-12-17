import { Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

// `scrollsToTop` for the scrollers that sit under a top bar: iOS's tap-the-status-
// bar scroll-to-top, ON only where the status bar sits ABOVE our top bars.
//
// On an iPad the region iOS treats as the status bar reaches far below the status
// bar itself, over the upper half of every top bar we draw. Measured on the iPad
// Pro 11" (M5) simulator, iPadOS 26, upright: a tap at y ≤ 62 scrolled the links
// list to the top, at y ≥ 65 it did not, while the status bar is 24 tall and the
// top bars' buttons span y 41–77. So the upper half of the search button, the ⋯,
// the rail's hide button or the reader's ✕ is ALSO a status-bar tap — our
// Pressables are not UIControls, so iOS doesn't see the touch as taken. It acts
// about 350 ms later, which is how closing the reader or the capture screen
// brought the user back to the TOP of the links list: by then the reader was gone
// and the list under it was the scroller in front. Gating on focus could not catch
// that (the list is focused again before iOS acts).
//
// ⚠ On an iPhone Duo it is worse, and `Platform.isPad` is false there. Its outer
// screen, and its inner screen held sideways, put the status bar in a strip down
// the right edge. The window's top inset is then 0, our top bars start at y 0,
// and the region still runs across the top: on the inner screen sideways a tap
// anywhere in the 56pt links top bar, and at y 55 just under it, sent the list
// to the top (Duo simulator, iOS 27.2, 2026-12-17). The ⋯ and the search button
// both did it.
//
// So the switch is the window's top inset, read live: the status bar clears our
// top bars only when it is ABOVE them and tall. Every iPhone's top inset is 44 or
// more upright with the status bar showing (47–62 from the iPhone 12 on), and so
// is the Duo's inner screen upright. An iPad's is 24. Where the status bar is
// hidden, an iPhone on its side, the inset is 0 and there is no gesture to keep.
// Android has no such gesture, and the prop does nothing there.
const STATUS_BAR_ABOVE_MIN = 44;

export function useScrollsToTop(): boolean {
  const { top } = useSafeAreaInsets();
  return Platform.OS === 'ios' && !Platform.isPad && top >= STATUS_BAR_ABOVE_MIN;
}

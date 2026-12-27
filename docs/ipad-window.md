## iPad windows

What bracemark-expo does in iPadOS 26's windowed multitasking, and how it keeps
its top-left corner clear of **the system's window controls**, which iPadOS
draws over the app's content there.

**Status: fixed and measured on the simulator, 2026-12-08; not yet on an iPad.**
Every bar that starts at the window's left edge moves its first element to
where the controls end. The rules for layout at any window size are in
[safe-area.md](./safe-area.md), _wide windows on native_. The simulator setting
the e2e runs need is in [app-drivers.md](./app-drivers.md), _the iPad simulator_.

### what a window looks like to the app

iPadOS 26 has three modes, under _Settings → Multitasking & Gestures_: Full
Screen Apps, Windowed Apps and Stage Manager. Every new iPad simulator starts in
**Windowed Apps** (read on a never-booted iPad simulator, iOS 26.5). A real
iPad's mode, new or upgraded, has not been checked.

**The controls show when the window is smaller than the screen, and only
then.** In Windowed Apps a window the size of the screen (820 × 1180 upright on
the iPad (A16), or 1180 × 820 on its side) showed no controls and reported none.
Every smaller window showed them: 375 × 486 upright, 585 × 820 and 825.5 × 820
on its side, and the same 375 × 486 in Stage Manager. A maximised Stage Manager
window showed none either (seen by hand on the simulator, 2026-12-08; its
insets were not logged). The doc's first
measurement, 2026-10-31, found a 632 × 384 window on a landscape screen after a
turn. On 2026-12-08 a turn kept the window screen-sized. Which size iPadOS picks
after a turn, and whether it remembers one per orientation, is still not known.

**Resizing already worked.** A window under 768 wide gets the narrow layout,
with the drawer and the sheet, and one of 768 or more docks the rails, as
[safe-area.md](./safe-area.md) says it should.

### the problem

⚠ **In a window, the controls sat on top of the corner's controls.** They
covered the links topbar's drawer button and the "M" of the list name, the
drawer's lockup, and the docked rail's lockup. A press on the button only worked
through a sliver at its lower edge. Nothing reports this: no lint, type or test
failure, and the e2e runs refuse this mode (_test coverage_, below).

### the fix

**Keep supporting windows, and move the app's content out of the way.** Opting
out is not possible: `UIRequiresFullScreen` is deprecated, and Apple's TN3192
says the key is ignored, offering
`UIRequiresFullScreenIgnoredStartingWithVersion` only as a temporary step during
migration. It would also give up Split View, against the no-orientation-lock
decision in [expo-build.md](./expo-build.md).

**Content moves sideways, not down.** System navigation bars and toolbars make
room by themselves, and in other apps on the simulator they move their leading
items right, beside the controls, keeping the bar's height. Bracemark's bars are
custom, so they do it themselves, the same way. Pushing the bar down instead
would cost about 44pt of a window that can be under 500 tall.

**The number comes from iOS 26's layout regions.**
`UIView.edgeInsets(for: .safeArea(cornerAdaptation: .horizontal))` is the safe
area with its leading edge moved past whatever holds the corner: the display's
rounding full screen, the controls in a window. Plain `safeAreaInsets` does not
move for the controls. That is all react-native-safe-area-context 5.6 read, so
`useSafeAreaInsets()` reported a left inset of 0 under them. From 5.11 (Expo
SDK 58) it reads the adapted region too, as
`useSafeAreaInsets({ cornerAdaptation: 'horizontal' })`.

The pieces:

- **react-native-safe-area-context's provider**, the one expo-router's
  navigation container mounts at the root. Its native view reads the plain,
  `.horizontal` and `.vertical` insets in `layoutSubviews` and hands JS all
  three. No notification for the controls exists; apps on Apple's forums read
  the region in `layoutSubviews` too. Until SDK 58 a local module,
  `modules/bracemark-window` (one sizeless native view mounted at the root),
  read the same three; it went with the 5.11 bump, and so did its
  `excludedExpoModules` entry.
- **`src/lib/window-corner.tsx`**:
  `useCornerPadding(base, contentOffset)`, the leading padding for a bar at the
  window's left edge. It is the larger of the bar's own padding and the corner,
  measured past the plain safe area that the screen's `SafeAreaView` already
  pays. `contentOffset` moves the bar's first element, not its padding edge, to
  the corner: `-4` for a `-ml-1` button, `+4` for a `pl-1` title. A bare
  mark or title subtracts `CORNER_GAP` (10) as well (_the gap past the
  controls_, below).
  `window-corner.spec.ts` holds the measured reports below.
- **The bars that use it**: the links topbar unless the rail is docked
  (`features/links/topbar.tsx`), the settings topbar on a narrow window
  (`features/settings/topbar.tsx`), both sidebars' lockup rows, docked or in the
  drawer (`features/links/sidebar.tsx`, `features/settings/sidebar.tsx`), and
  `ReaderTopbar` (`features/reader/topbar.tsx`), the reader's and the capture
  screen's. Nothing else starts in the corner. The landing and auth screens are
  centred columns, dialogs are centred, the sheets rise from the bottom, and the
  screenshot viewer's close is top-right.

⚠ **Only while the window is smaller than the screen.** After a switch from
Windowed Apps back to Full Screen Apps, iOS 26.5 went on reporting the
controls' 66 with none drawn. It did so through an app relaunch, and stopped
only when the device restarted. Read raw, that moved every corner bar 50pt
right in full screen. The 2025 forum report that the region did not reset after
leaving a window was on a beta, and it still holds on 26.5. So `useCornerPadding`
uses the corner only when the window is smaller than the screen, the rule every
measurement so far follows, Stage Manager's maximised window included. The cost
is a screen-sized window that does show controls, if one exists. None has been
seen.

**On Expo SDK 58 the module went (2026-12-15).** react-native-safe-area-context
added `useSafeAreaInsets({ cornerAdaptation: 'horizontal' })` in **5.11.0**
(2026-10-27), on the same UIKit call, and SDK 58 pins `~5.11.1`.
`useCornerPadding` now reads the corner from that hook and the window and screen
from `useWindowDimensions()` and `Dimensions.get('screen')` (the key window's and
UIScreen's bounds, as the module read them), and keeps the window-size guard
above, which nothing has re-measured. `window-corner.spec.ts` still holds the
measured reports. ⚠ `WINDOW-CONTROLS-IOS-001` has to pass on the SDK 58 build
before a release, since only it shows that the library reports the same numbers
the module did.

### measured

The iPad (A16) simulator, iOS 26.5, a Debug build, 2026-12-08. Insets are
`top/left/bottom/right` in points, relative to the window.

| state                                  | window       | plain safe area | `.horizontal`          | `.vertical`         |
| -------------------------------------- | ------------ | --------------- | ---------------------- | ------------------- |
| Full Screen Apps, upright or landscape | screen-sized | 32 / 0 / 25 / 0 | 32 / 7.5 / 25 / 7.5    | 32 / 0 / 25 / 0     |
| Windowed Apps, screen-sized            | screen-sized | 32 / 0 / 20 / 0 | 32 / 7.5 / 20 / 7.5    | 32 / 0 / 20 / 0     |
| Windowed Apps, upright                 | 375 × 486    | 10 / 0 / 10 / 0 | 10 / **66** / 10 / 9.5 | **53** / 0 / 10 / 0 |
| Windowed Apps, on its side             | 585 × 820    | 32 / 0 / 20 / 0 | 32 / **66** / 20 / 9.5 | **75** / 0 / 20 / 0 |
| Windowed Apps, on its side, wide       | 825.5 × 820  | 32 / 0 / 20 / 0 | 32 / **66** / 20 / 9.5 | **75** / 0 / 20 / 0 |
| Stage Manager                          | 375 × 486    | 10 / 0 / 10 / 0 | 10 / **66** / 10 / 9.5 | **53** / 0 / 10 / 0 |
| Full Screen Apps after Windowed Apps   | screen-sized | 32 / 0 / 25 / 0 | 32 / **66** / 25 / 7.5 | **53** / 0 / 25 / 0 |
| the same, after a device restart       | screen-sized | 32 / 0 / 25 / 0 | 32 / 7.5 / 25 / 7.5    | 32 / 0 / 25 / 0     |

- **The layout region answers in this app**, with no scene delegate and a React
  Native root view. Forum posts from 2025 said no API gave the controls' frame;
  this one does.
- **The controls are drawn at x 21–62, y 21–43** in the window (SpringBoard's
  `window-controls:com.bracemark.app` node), so 66 leaves 4pt.
- ⚠ **Their touch area reaches further than 66.** Pressing along the drawer
  button's centre line (window y 38), every press at x 66–70 expanded the controls,
  and every press from x 72 opened the drawer. The button's box starts at 66, so
  the system takes its first 5pt. Its glyph (x 74–94) is wholly the app's.
  Apple's own bars start at the region's edge as well, so the 4pt was left as it
  is. If presses on the button's edge turn out to matter on a device, add the
  gap in `contentOffset`, not in the module.
- **Full screen, nothing moved**: the corner bars' rows in a full-screen
  screenshot after the change matched one from before it, 0 pixels differing,
  in the state that reports the stale 66 as well.

### on SDK 58 and iPadOS 27 (2026-12-16)

With the module gone and the corner read from react-native-safe-area-context
5.11, `WINDOW-CONTROLS-IOS-001` was run in part on the iPad (A16) simulator,
iOS 27.2, from an Xcode 27 Debug build, in Windowed Apps:

- **Narrow, upright** (dragged to about 375 × 486): the links topbar's drawer
  button and the list name start right of the controls, about 14 pt clear.
  Pressing the drawer glyph opened the drawer — the press landed, the
  controls did not expand — and its lockup sits right of the controls, about
  3 pt clear: the adapted inset with no margin of its own, as designed, and
  tight.
- **Not reached**: a window 768 or wider with the rails docked, Stage
  Manager, and the switch back to Full Screen Apps. After a turn Maestro's
  taps and drags stopped landing, and later stopped altogether. The window
  manager, not the app (_driving a window_, below, already warns that boxes
  and coordinates go wrong in a window).

So the SDK 58 corner is right where it was checked, and the rest of the case is
still by hand before a release: on an iPad, or on this simulator with the
pointer.

### the gap past the controls (2026-12-27)

Starting an element where the corner ends is enough for a button, whose own
padding keeps its glyph clear, and too tight for a bare mark or text. In a
window on its side (iPad (A16) simulator, iOS 27.2) the topbars' menu glyph stood
14pt from the controls, both sidebars' lockup 3.5pt, which the owner saw as
crowded, and the reader's and the capture screen's title about 4pt. `CORNER_GAP`
moves the last three 10pt further, so they all start where the menu glyph does.
Checked for the lockup in the drawer and docked, and for the title in a wide
window; full screen, none of them moved.

### the keyboard in a window

⚠ The keyboard covers less of a window than its own height when the window ends
above the screen's bottom edge, and keyboard-controller reports the height. The
dialogs and sheets correct for it: [soft-keyboard.md](./soft-keyboard.md), _a
window that ends above the screen_.

### open questions

1. **A real iPad.** Everything above is the simulator. Run `WINDOW-CONTROLS-IOS-001`
   on one, and read its Multitasking mode out of the box.
2. **An external display.** Does a window filling it show the controls? If it
   does, the window-size guard hides them from the fix. (Stage Manager's
   maximised window on the iPad's own screen shows none.)
3. **What fires on a mode change?** Resize and rotation reach the view (the
   reports above came that way). A switch between modes, with the app in the
   background, was only read after the app came back.
4. **Android.** Freeform windows on a tablet were not looked at for this.

### scene lifecycle

Not this bug, but it sits next to it. Apple's migration guide says apps built
with the iOS 27 SDK must adopt the scene-based lifecycle or they fail to launch.
From SDK 58 the prebuild generates a `SceneDelegate.swift` and a
`UIApplicationSceneManifest`, and the window is made there rather than in
`didFinishLaunchingWithOptions`; a Release built with Xcode 27.2 launched on
iOS 27.2 (2026-12-16). The Xcode 27 release and its April deadline are in
[dependency-upgrades.md](./dependency-upgrades.md), _what's still open_.
`ios/` is generated, so any change to the scene delegate goes through a config
plugin ([expo-build.md](./expo-build.md)).

The scene is also what makes `preferredWindowingControlStyle` available. That
style only changes how the controls are drawn (`.minimal` makes them smaller,
`.unified` draws them inside the scene's content), so the content would still
have to move. It is not needed for the fix.

### test coverage

- **A unit spec**, `src/lib/window-corner.spec.ts`: the padding for no report,
  full screen, a window, the stale full-screen report, and a plain left inset.
- **A manual check before a release**, `WINDOW-CONTROLS-IOS-001` in
  `e2e/mobile/RELEASE.md`, _iPad windows_: a narrow and a wide window, Stage
  Manager, and back to full screen with a restart.
- **No e2e case.** The wide iOS runs refuse any iPad not in Full Screen Apps
  (`iosFullScreenApps`, `runner/device.ts`), because a window breaks
  `WINDOW-ROTATE-IOS-001`, and that refusal is right for them. A windowed case
  would need its own mode switch and a resize by a drag on the grip, both of
  which worked by hand (_driving a window_, below). Maestro's boxes for the app's
  own nodes are wrong in a window, though, so it would have to assert on pixels.

### driving a window

Notes for whoever repeats these measurements:

- Set the mode by tapping Settings with Maestro. On `com.apple.Preferences`, the
  sidebar row is `com.apple.settings.multitaskingAndGestures`, and the modes are
  `…multitaskingAndGestures.fullScreenApps`, `.windowedApps` and `.stageManager`.
  `simctl openurl` with `prefs:root=MULTITASKING` fails (error 115).
- Read the mode back from `com.apple.springboard`'s `SBMedusaMultitaskingEnabled`
  and `SBChamoisWindowingEnabled`, with `xcrun simctl spawn <udid> defaults read`
  ([app-drivers.md](./app-drivers.md)).
- **Resize by dragging the grip**: a Maestro `swipe` from the window's
  bottom-right corner, with a `duration` of 2500ms. From `812,1172` to `520,760`
  upright, on a screen-sized window, gave 375 × 486.
- **Find the window in SpringBoard's tree**, in screen points:
  `card:com.bracemark.app:sceneID:com.bracemark.app-default` is the window,
  `window-controls:com.bracemark.app` the controls and `resize-grabber` the grip.
  Add the card's origin to a window coordinate to get a `tapOn: point:`.
  `maestro hierarchy` sometimes returns that tree and sometimes the app's.
  Which one comes back was not controlled.
- ⚠ **Maestro's boxes for the app's own nodes are wrong in a window.** It
  reported `[435,548][820,1180]` for a 632 × 384 window on a landscape screen,
  an offset box clipped to the upright screen. Do not measure app nodes there, and
  do not `tapOn` an `id`. Judge a press by a pixel instead: the drawer's grey
  scrim (127) in the list's empty area, or the expanded controls' green button.
- `tapOn: point:` takes the screen's coordinates in its current orientation.
  On iOS 26.5, screenshots from `simctl io` stayed upright whichever way the
  device was turned.
- **On its side it can be driven (Maestro 2.14.0, iOS 27.2, 2026-12-27)**, with
  no Accessibility grant: `setOrientation: LANDSCAPE_LEFT`, then `tapOn: point:`
  in the turned screen's points. Every tap landed, unlike the 2026-12-16 run
  above. Switched to Windowed Apps upright and then turned, the app got a
  375 × 665 window at (105, 32). `simctl io` screenshots came out turned as well,
  2360 × 1640; Maestro's own `takeScreenshot` stayed upright.
- **Leave the simulator in Full Screen Apps and upright afterwards**, or the
  next wide run is refused, and **restart it** to clear the stale corner (_the
  fix_, above).
- `expo run:ios` builds and installs, then fails at the end on an `osascript` to
  System Events when this terminal has no Automation grant. The app is installed
  by then: start Metro and open it with `ios:open`.

### sources

- [TN3192: migrating from the deprecated `UIRequiresFullScreen` key](https://developer.apple.com/tutorials/data/documentation/technotes/tn3192-migrating-your-app-from-the-deprecated-uirequiresfullscreen-key.md)
- [`UIRequiresFullScreen` deprecation](https://developer.apple.com/forums/thread/793406), Apple forums
- [avoiding the iPadOS 26 window controls](https://developer.apple.com/forums/thread/789303), Apple forums
- [the frame or insets of the window controls](https://developer.apple.com/forums/thread/790994), Apple forums: reading the corner-adapted guide in `layoutSubviews`, and the beta report that it did not reset after a window went full screen
- [window control placement notification](https://developer.apple.com/forums/thread/789178), Apple forums: an Apple engineer points to WWDC25's "Make your UIKit app more flexible"
- [adopting the new window controls in iPadOS 26](https://juniperphoton.substack.com/p/adopting-the-new-window-controls): the layout regions and the windowing control styles
- [transitioning to the UIKit scene-based life cycle](https://developer.apple.com/documentation/uikit/transitioning-to-the-uikit-scene-based-life-cycle.md)
- `UIViewLayoutRegion.h`, `UIView.h` (_LayoutRegions_), `UISceneWindowingControlStyle.h`, in the iOS 26.5 SDK
- react-native-safe-area-context 5.11.1, `ios/RNCSafeAreaUtils.m` (`RNCSafeAreaInsetsWithCornerAdaptation`); each Expo SDK's pin from its `bundledNativeModules.json`

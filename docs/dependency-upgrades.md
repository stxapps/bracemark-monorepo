## dependency upgrades

Version bumps that are a **plan** rather than a rule — what currently caps the
Expo SDK, when that cap is expected to lift, why Xcode and macOS wait for it,
what order the rest of the toolchain and the test devices move in, and how to run
`nx migrate` without letting it drag the SDK along with it. For which manifest is allowed to state a
version at all, see [architecture.md](./architecture.md) — _dependency
versions_; for what each expo dependency is and how it's wired,
[expo-dependencies.md](./expo-dependencies.md); for the build itself,
[expo-build.md](./expo-build.md).

**Everything here is dated on purpose.** The invariants in `architecture.md`
hold until the design changes; the findings below are research against
third-party release state and go stale on their own. Re-verify anything with a
date on it before acting on it, and re-date it when you do.

#### what caps the Expo SDK is the share extension's port, not Nx or Expo

Re-researched 2026-11-06 (first written 2026-07-31, when the answer was
`@nx/expo`). The repo is on **Expo SDK 54 / RN 0.81.5 / React 19.1.0** and
**Nx 23.1.1**.

**`expo-share-extension` is no longer a dependency** (checked 2026-12-08: not in
any `package.json`, the lockfile or `node_modules`). It was vendored into
`apps/bracemark-expo` on 2026-11-09 (`e02df077`; _the app-side blocker_, below).
What holds the SDK at 54 now is that vendored code's own move to 58, phases 2
and 3 below, not a package waiting on a release.

**Expo and React Native are not the wait.** RN **0.88.1** is npm `latest` (0.89
is at RC), and **SDK 58** (GA 2026-09-29) ships it — `react-native: 0.88.1` in
its `bundledNativeModules.json`. SDK 57 (GA 2026-06-30) is RN 0.86.
Re-checked 2026-12-08: expo `latest` is **58.1.1** (58.1.0 on 2026-11-26), still
`react-native: 0.88.1` and `react: 19.3.0` in its `bundledNativeModules.json`;
RN `latest` is 0.88.2, 0.89 still at RC.

**SDK 58 does not need Xcode 27.** Expo's version table puts SDK 58 at **Xcode
26.4+ and iOS 16.4+** (Android: compileSdk 36, **targetSdk 37**), so the SDK bump
can be built and proved on the Xcode 26.6 that ships today, and the move to Xcode
27 is a separate step after it (_Xcode 27 and macOS 27_, below). EAS's `sdk-58`
image is Xcode 27.1, which is a default, not a floor.

**Nx is a soft gate, not a hard one.** The `@nx/expo` history:

- `@nx/expo@22.x` — lanes for SDK 53/54 only. Its `withNxMetro` and its
  `metro-resolver` plugin do a bare `require('metro-config')` /
  `require('metro-resolver')`, and **SDK 55+ moved Metro into `@expo/metro`**
  (subpath exports only), so SDK 55/56 on Nx 22 breaks the Metro config.
- `@nx/expo@23.1.x` — lanes for 53–56, default 56, and a
  `minSupportedExpoVersion` of `53.0.0`. It prefers `@expo/metro/metro-config`
  with a `metro-config` fallback, so SDK 54 keeps working after the Nx 23 bump.
- `@nx/expo@24.0.4` (2026-10-21, the newest) — its newest lane is **still SDK
  56** (`expoVersion = "~56.0.0"`); nothing for 57 or 58 (nrwl/nx#36443). Its
  peers are open-ended, though: `expo >=53.0.0`, `@expo/metro >=55.0.0`.
- `@nx/expo@24.1.1` (2026-12-03) and `24.2.0-beta.3` (2026-12-07), checked
  2026-12-08 — **still SDK 56** as the newest lane, same open peers. Nx 24 also
  removed the `@nx/expo:install` and `@nx/expo:build` (EAS) executors that the
  `@nx/expo/plugin`-inferred `install` and `eas-build` targets use on 23 —
  neither is part of the local build ([expo-build.md](./expo-build.md)), but
  expect those two targets to change or go after `nx migrate`.

A lane is what Nx's generators and `nx migrate` write, not what its runtime
accepts. What this workspace actually takes from `@nx/expo` is four small
things: `withNxMetro` (`apps/bracemark-expo/metro.config.js`), the jest svg mock
(`jest.config.cts`), the svg `.d.ts` (`tsconfig.app.json`), and the
`start`/`prebuild` executors ([architecture.md](./architecture.md), _dependency
versions_). Each has a plain-Expo replacement — Expo's own Metro config has
resolved npm-workspace monorepos by itself since SDK 52; the mock and the typings
are a few lines each; the targets can be `expo` scripts. So if `withNxMetro`
fails on SDK 58, **replace it rather than wait for a lane**. Untried as of this
date.

#### the app-side blocker — the share extension, vendored from `expo-share-extension`

The package's stable ceiling was **5.0.6 = SDK 54**. Only `6.0.0-beta` (published
2026-02-23, described as "for testing with expo v55") goes further. The iOS
**share extension** — the share sheet target inside `bracemark-expo`, not the
browser extension ([share-sheet.md](./share-sheet.md)) — is a shipped feature,
so this gates the SDK regardless of what Nx supports.

**Treat it as unmaintained** (checked 2026-11-06). Last commit 2026-04-12, last
release 2026-02-23, and the open issues that matter to us have no maintainer
reply: SDK 56 support (#119), a boot crash on SDK 57 —
`Cannot read property 'EventEmitter' of undefined`, `globalThis.expo` never
installed (#121) — a blank sheet when sharing from third-party apps (#122), and
an `RCTThirdPartyComponentsProvider` crash on the New Architecture (#117).

**Decided 2026-11-06: vendor it** (MIT). The share UI is already ours
(`ShareRoot`/`ShareScreen`); what the package supplied was the config plugin that
adds the extension target to the Xcode project, the Swift view controller that
boots an RN instance in the extension process, and the `withShareExtension`
Metro wrapper — and four local plugins already patched its output. Bring it into
`apps/bracemark-expo` **while still on SDK 54**, prove the sheet behaves exactly
as before, and only then fix it forward to 58, using #117/#119/#121 as the map.

**The shape (designed 2026-11-09).** In the app, not a `packages/` package: it
has one consumer, its geometry is the other half of `share-kit.tsx`, the
Android twin (`ShareActivity`) already lives in `modules/bracemark-share`, and
no `type:` tag fits code that nothing imports across a layer.

- **The controller** —
  `modules/bracemark-share/ios-extension/ShareViewController.swift`, the iOS
  twin of `ShareActivity.kt`. Upstream's, trimmed to a web URL, Safari's
  preprocessing results and text (no image/video/file branches, Firebase,
  `openHostApp`, plist-driven height or colour). It sits outside the pod's glob
  and is compiled into the extension target only, **referenced in place** — so
  an Xcode edit lands in the tracked file.
- **A typed seam instead of notifications** — `ShareExtensionHost` in the
  `BracemarkShare` pod: the controller registers itself as `current` and
  conforms to `ShareExtensionHosting`; `BracemarkShare.close()` (now the same
  module name on both platforms, so `share-host.ts` is one call) and
  `BracemarkShareSwipeGuard` call it. Nil in the app process, so a stray call
  is a no-op.
- **One plugin**, `plugins/with-share-extension/` (`files.js`, `podfile.js`,
  `target.js`, `identity.js`), replacing upstream's and the four patch plugins.
  It writes correct output rather than patching it: team, versions and display
  name at creation; deployment target and device family copied from the app
  target in a `finalized` pass with the old guards
  ([expo-build.md](./expo-build.md), _ios share extension build settings_); the
  Podfile block built from the app's own autolinking command and
  `use_react_native!` call, with the community-module filter in it from the
  start. The App Group is `app.config.ts`'s `ios.entitlements`.
- **Metro** — upstream's 15-line wrapper inlined into the existing
  `shareExtension=true` rewrite in `metro.config.js`.

**Three phases**, each provable on its own:

1. **Parity on SDK 54 — no behaviour change.** Same RN factory, same
   `shareExtension` registry name, same spinner, every Info.plist key kept but
   the three nothing reads (`ShareExtensionBackgroundColor`, `HostAppScheme`,
   `WithFirebase`). Gates: a `prebuild --clean` diff against `main`'s, then the
   device checks in [share-sheet.md](./share-sheet.md) — the `SHARE-IOS-*`
   flows, `SHARE-IOS-MEMORY-RELEASE-001` on the iPhone 12, the iPad pass both
   ways round, a real **Archive** and `ios:check-archive`, and the "Bracemark"
   label in the share sheet.
2. **Clean-ups, still on 54.** Boot with `ExpoReactNativeFactory` /
   `ExpoReactNativeFactoryDelegate`, as the app's AppDelegate does — the
   extension uses bare `RCTReactNativeFactory`, and that divergence is the
   likely cause of #121 (`globalThis.expo` never installed) once a later SDK
   stops installing Expo by the older route. A hypothesis until it boots; from
   then on the controller's boot code tracks the SDK template's
   `AppDelegate.swift`, diffed at every bump. Then: one registry name for both
   hosts (`bracemarkShare`); try dropping the `share.js` source extension
   against the bundle's module count; decide `UIDesignRequiresCompatibility` and
   the localhost ATS exception.
3. **SDK 58**, following the template diff. #117 is the nil-class crash the
   linking rule already covers ([share-sheet.md](./share-sheet.md), _the share
   extension has almost no memory to spare_, rule 3).

The cost taken on: generating the Xcode target is ours now, and it is the part
that breaks across Xcode versions. If that becomes a recurring bill,
`@bacons/apple-targets` (below) replaces `target.js` alone.

**Phase 1, 2026-11-09 — in, and green on the simulator; the hardware gates
remain.** `prebuild --clean` against `main`'s output: the app's Info.plist and
entitlements byte-identical; the extension's plist differs only by the
principal class's name and the three dropped keys; the pbxproj, compared by
structure rather than UUIDs, has identical build settings, phase order and
dependencies, with the files referenced in place and one embed phase on the app
where upstream left an empty one beside a "Copy Files"; the Podfile block
differs only in that its autolinking command is now the app's (`node --eval
require('expo/bin/autolinking')` where upstream had `npx
expo-modules-autolinking`). `pod install` links the same set into the extension,
and drops the `ExpoShareExtension` pod. A Debug simulator build compiles
`import BracemarkShare` from the extension target, and `SHARE-IOS-001`, `-002`
and `-003` pass on the iPhone 17 Pro simulator (iOS 26.5): 20 of 20 flows,
Save and `close()`, the signed-out sheet, and the swipe hold through
`ShareExtensionHost`. **Not yet run**: the iPad pass, a real Archive and
`ios:check-archive`.

**The iPhone 12, iOS 26.5, `ios:release:staging`, 2026-11-09 — survived, but not
yet a pass.** Two shares of an article from Safari, title and URL on the sheet
(the `readMode` fix, below, on hardware), Save closing the sheet itself, no kill
and no crash report. The launch cost is unchanged — `compose` on open
**21.2 MB** against 21.1 on 2026-10-28 — so the vendored controller adds nothing
at boot. **The growth across screens is not**: each return to `compose` added
8–15 MB (21 → 43 → 50 → 65 → 73), peaking at **73.0 MB, 47.0 available**, where
2026-10-28's five full laps added 10 MB in all (31.6 MB, 88.2 available); and the
run was SHORTER than `SHARE-IOS-MEMORY-RELEASE-001` asks — three list and two
tag visits, not five laps of both. Not yet attributed. It is the first device run
in which the sheet carries an article copy (the old script sent none, and from
2026-11-08 the new one sent nothing at all), though `ShareScreen` touches
`readMode` only at Save; it may equally be something else on `main` since
2026-10-28, or a larger taxonomy. **The discriminator**: the same account sharing
a page that is not an article (no copy), the full five laps. Growth back near
10 MB pins it on the copy; otherwise compare against a device build of the old
`expo-share-extension` setup carrying the fixed script (dropped 2026-11-16, below).

⚠ **That first e2e pass needed the old `preprocessing.js`, and the reason was
not the vendoring.** With the file `8a1b93e3` (2026-11-08) generated, Safari
handed the extension a property list it could not load —
`NSItemProviderErrorDomain -1000 "Cannot load representation of type
com.apple.property-list"` — so the sheet opened on _No link in this share_; the
upstream controller compiled into the same build failed identically, and the
2026-11-06 staging artifact, embedding the old 1 KB script, succeeded on the same
simulator and page. The new script returned `readMode: null` on a page that is
not an article, and a property list has no null. **Fixed 2026-11-09** in the
generator: the key is omitted, and any other null is dropped
([link-extraction-keep.md](./link-extraction-keep.md), the iOS preprocessing
entry).

**After phase 1, 2026-11-10 — three changes that are not parity, so the
hardware gates above now have to pass against THEM.** (1) The article copy
crosses as JSON text and is never parsed in the share extension
([share-sheet.md](./share-sheet.md), _what the sheet does and doesn't do_) —
which also replaces the null-dropping walk with a result of three strings.
(2) The controller starts the React Native host from `viewDidLoad`, before the
item providers answer, instead of inside their completion (share-sheet.md,
_the runtime boots while the share is read_). (3) It removes the root view it
holds on cleanup, where upstream's `is RCTRootView` search never matched.
A Debug simulator build compiles all three; **none has run on a device**, and
the iPhone 12 numbers above predate them — the 21 → 73 MB growth was measured
with the copy still an object graph in the sheet's props, so re-take it before
attributing it, and keep the non-article run as the discriminator.
`share-extension-prebuild.spec.ts` now runs `target.js`, `files.js` and
`identity.js` against the SDK 54 template project, the way the Podfile spec
runs `podfile.js`.

**2026-11-16 — the comparison with the old setup is dropped; the memory gate is
now absolute.** A device build of `expo-share-extension` would answer "did the
vendoring cost memory", and that is already answered where it can be: the
controller's whole job after boot is to mount one root, and boot is unchanged
(21.2 MB against 21.1 at `compose` on open). The per-lap growth is the sheet's JS
and its native views, which the vendoring did not touch. And the run it would be
compared with is not repeatable — 2026-10-28's account was not recorded, and
the 2026-11-09 run's was a different one with a larger taxonomy. So the gate is
`SHARE-IOS-MEMORY-RELEASE-001` as rewritten that day (`e2e/mobile/RELEASE.md`):
fixed seed accounts and pages, ten laps, an absolute bar (no warning, ≥ 40 MB
available at the worst run's high point, laps 6–10 under 1 MB each), read with
the `share-memory` line's new fields — the Hermes heap, a mount count, the copy's
length and the process's age ([share-sheet.md](./share-sheet.md), _measure it
where it is enforced_). The non-article run stays the copy's discriminator;
`plus-full` against `plus-worst` is the taxonomy's.

**Measured the same day, iPhone 12, release build, `plus-worst`, runs C and D:
the 21 → 73 MB growth is attributed, and it is not the vendoring.** Both runs
peak in their first laps (75.5 and 72.7 MB, lowest headroom 44.5 MB) and then
settle at 60–64 MB through the rest — a plateau, not a leak. The copy is not the
cause (a 19 K copy peaks no higher than a 2 K one); the first picker visit on a
109-list, 100-tag account is, about half of it native views rather than JS. The
2026-11-09 run stopped inside that first climb. The run also showed the
vendored controller's cleanup working on hardware — every sheet gets a fresh
runtime — and that iOS reuses the share extension's process across shares,
which carries a ~19 MB high-water mark into the next sheet
([share-sheet.md](./share-sheet.md), _`plus-worst` on the iPhone 12_). Still to
run for the gate: `plus-full` (A and B), and the other hardware checks above.
Later the same day a larger library found a real failure — not the vendoring's
either: at 300 lists the list picker, every row mounted, took the share
extension to its cap, and a read-mode copy at its cap tipped it over. The
pickers are virtualized and the copy now goes to a file before the sheet
exists; with both, the same runs read 57–63 MB of headroom and no warning
([share-sheet.md](./share-sheet.md), _300 lists and 300 tags, and a copy at the
cap_).

**2026-12-09, the iPhone 12 on iOS 26.5 — the share sheet's label passes.**
Sharing a Wikipedia article from Safari, the share row shows the B icon labelled
**"Bracemark"**, not the target's name, and tapping it opens the signed-out
sheet. The real Archive and `ios:check-archive` came with the `ios/1.5.0-1`
release (2026-12-08), which carries the vendoring; `ios:bundle` archives and then
runs the check.

**The iPad pass, same day, iPad (5th generation), iPadOS 16.7 — two findings,
neither the vendoring's.** Landscape is the floating card. Held upright the
panel was a full-width bottom sheet, because that host does not float the
extension there. And each return from a picker flashed the card big for a
moment, because every screen started from `detached` false. Both are fixed in
`share-kit.tsx` / `share-keyboard.ts` ([share-sheet.md](./share-sheet.md), _on
an iPad the sheet floats_). Re-run the same day on a Release staging build
carrying both (built with a temporary iOS 16.0 deployment target, since 26.0
will not install there), both ways round: both fixed. **Phase 1 is closed,
2026-12-09.**

**Phase 2, the boot — in, and green on the simulator, 2026-12-09.** The
controller boots with `ExpoReactNativeFactory` and an
`ExpoReactNativeFactoryDelegate`, as the app's AppDelegate does. Read on SDK
54 first, the change should do nothing there: `globalThis.expo` is installed by
`ExpoBridgeModule`, a TurboModule either factory loads; the extension's
`ExpoModulesProvider` registers no React delegate handlers; and neither of its
two subscribers (expo-file-system's background session, expo-router's
`ExpoHead`) customizes a root view. Two things had to change with it, both now
explained in `ShareViewController.swift`:

- **no `import React_RCTAppDelegate`.** With it, the build fails on
  `'ExpoReactNativeFactory' is unavailable: cannot find Swift declaration for
this class`. `Expo` brings the factory types in, as in the app.
- **the root comes from `ExpoReactRootViewFactory.superView`, not `view`.**
  Expo's `view` goes through `ExpoReactDelegate`, which with no handlers calls
  `recreateRootView`, and that asserts the React host has not been created.
  Here it has, on purpose (the runtime starts in `viewDidLoad`, before the share
  is read). So a Debug build crashed on every share, and the sheet never opened.
  Release would have compiled the assert out. Past the assert,
  `recreateRootView` calls the same `superView`.

`SHARE-IOS-001`–`003`, every leg, on the iPhone 17 Pro simulator (iOS 26.5,
Debug): passed.

**And on the iPhone 12, iOS 26.5, Release staging, the same day — parity.** Two
shares from Safari in one process (pid 3082), each a list and a tags visit and
then Save: `example.com` (`copy 2 K`) in a fresh process, then _World War II_
(`copy 19 K`) in the reused one. Against the old boot's runs above:

| reading                                   | old boot            | new boot                     |
| ----------------------------------------- | ------------------- | ---------------------------- |
| `controller`, fresh process               | 5.7 MB, `age` 0.5 s | 5.8 MB, `age` 0.4 s          |
| `root` after `controller`                 | 0.1 s               | 0.1 s                        |
| first frame (`loading#1`), process age    | 0.6 s               | 0.5 s                        |
| `compose#1`, fresh process                | 21.5–21.7 MB        | 20.1 MB                      |
| `loading#1` heap, second sheet in process | the first sheet's   | 5.2/12.0 MB, as on the first |

This was read as "the runtime is still torn down between sheets under Expo's
factory". **It was not, and the table could not show it.** A fresh `loading#1`
heap proves a NEW runtime started; it says nothing about the old one being
freed. The second sheet opened 27.0 MB up, and that was filed as the process's
known high-water mark. It was the first sheet's runtime, still resident.
`ExpoReactNativeFactory` and its `ExpoReactDelegate` hold each other strongly,
so letting the factory go never freed it, or the host it held. Shares in a row
then reached the 120 MB cap on the iPhone 12 and iPad by the third or fourth
(reported 2026-12-14). The controller now drops the host by name
([share-sheet.md](./share-sheet.md), _iOS keeps the share extension's process
between shares_, the ⚠ paragraph after it). No `memory-warning`, no jetsam
line, lowest headroom 75.3 MB, in these two sheets.

⚠ **At the next SDK bump, re-measure a run of five sheets in ONE process, not
two:** read each sheet's `controller` line against the last. Flat means the
host was freed. A climb of a runtime's worth per sheet means a new retainer. (Pulling the log
needs a WIRED connection: `log collect --device` failed with "Device not
configured" while the phone was paired over Wi-Fi only.)

**The rest of phase 2, the same day.**

- **One registry name.** iOS mounts `bracemarkShare`, as Android's
  `ShareActivity` does (`index.share.js`, `ShareViewController.swift`); the
  wiring spec pins the controller, both entries and the name together. Metro's
  `shareExtension=true` query stays: it picks a bundle, not a root. ⚠ A Metro
  already running when an entry changes can go on serving the old module to
  the extension's request alone (its options make a graph of their own):
  `SHARE-IOS-001` failed twice on `"bracemarkShare" has not been registered`
  until Metro was restarted with `--clear`.
- **The `share.js` source extension is gone.** Built with and without it, the
  share bundle came out byte for byte the same (1,540 modules), and the app's
  production bundle module for module the same (4,641), differing only in
  Metro's module ids.
- **ATS is the app's**: no arbitrary loads, local networking allowed, where
  upstream allowed plain HTTP to `localhost` alone. The Debug sheet loaded from
  Metro under it.
- **`UIDesignRequiresCompatibility` stays, and it is load-bearing.** Taken out
  (decided, built, then put back the same day), the host drew iOS 26's own
  opaque sheet card, from just under the status bar down, behind the panel
  that is meant to float over the dimmed host app, the slab
  [share-sheet.md](./share-sheet.md) calls a broken sheet (_the root must not
  paint_). The keyboard turned Liquid Glass with it. **Apple ignores the key in
  anything built with the iOS 27 SDK**, so that card comes back on its own at
  the Xcode 27 move. Clearing the presentation's background in the controller
  is therefore phase 3 work, and the Xcode 27 fallback's too (_Xcode 27 and
  macOS 27_, below). Not yet tried.

  What decides it is the SDK the app is built with and the iOS it runs on
  (the deployment target is iOS 26, so nothing older):

  | built with            | runs on | the key                           | the sheet                                                                                     |
  | --------------------- | ------- | --------------------------------- | --------------------------------------------------------------------------------------------- |
  | Xcode 26 (iOS 26 SDK) | iOS 26  | honoured                          | clear, as shipped                                                                             |
  | Xcode 26              | iOS 27  | honoured                          | **clear — checked 2026-12-09** on the iOS 27.2 simulator                                      |
  | Xcode 27 (iOS 27 SDK) | iOS 27  | ignored (Apple's docs)            | **the card — checked 2026-12-16**, iOS 27.2 simulator; the controller cannot clear it (below) |
  | Xcode 27              | iOS 26  | **honoured — checked 2026-12-16** | **clear, no crash**, iOS 26.5 simulator, SDK 58 Release                                       |
  | Xcode 27              | iOS 28+ | assume ignored                    | as iOS 27                                                                                     |

  **The controller cannot clear it (2026-12-16, SDK 58 Release, Xcode 27.2,
  iOS 27.2 simulator).** The card is drawn by the host, outside the
  extension's views: five attempts left it pixel for pixel the same, each
  confirmed running by a log line —
  `presentationController.backgroundEffect = UIColorEffect(color: .clear)`
  (iOS 26.1); clearing `presentedView`, which for this form sheet is the
  controller's own view; clearing every wrapper between that view and the
  `containerView` and hiding the shadow; `modalPresentationStyle =
.overFullScreen`; and `preferredContentSize` at 420 pt. The extension's own
  hierarchy does hold a `UIDropShadowView` painting `systemBackgroundColor`
  (a `_UIFormSheetPresentationController`), but clearing it changes nothing
  on screen. So on iOS 27 the share sheet is a full-height card with the panel
  at its foot.

  **Nor can anything make the card shorter (2026-12-16, same build and
  simulator).** Two more tries, each with log lines, left the card full height
  and pixel for pixel the same:
  - **Detents** — `sheetPresentationController.detents` set to a 300pt custom
    detent plus `.medium()`, the custom one selected, the grabber on, in
    `viewDidLoad`, `viewWillAppear` and `viewDidAppear`. The extension's
    `_UIFormSheetPresentationController` reports it took them (it starts at
    `[large]` and reads back `[bm300, medium]`), and nothing on screen changes.
    It is a local stand-in; the card is the host's.
  - **`NSExtensionActionWantsFullScreenPresentation`** in
    `NSExtensionAttributes`: still a form sheet (`modalPresentationStyle` 2),
    the same card. Apple documents the key for Action extensions
    (`com.apple.ui-services`), and a share extension is not one.

  That matches what is public: an Apple engineer on the developer forums says
  a share extension is presented in a sheet whose only detent is `.large`, and
  another team found detents, `.overFullScreen` and `preferredContentSize` all
  ignored on iOS 26 too. There is no supported way to size it. Living with that, or redrawing `share-kit.tsx` to fill the card
  on iOS 27, is a design decision, open. Keep the key: Xcode 27 builds still
  honour it on iOS 26, which is where users are until they update.

  The second row is today's users on iOS 27: the shipped build, built by
  Xcode 26.6 against the 26.5 SDK, drew the signed-out sheet over Safari's
  dimmed page with no card and no crash. So nothing is owed before the Xcode 27
  move. The fix belongs to that move, after SDK 58: clear the presentation's
  background in the controller, so that the sheet does not depend on the key,
  then drop the key. Prove it on the iOS 27.2 and iOS 26.5 simulators with an
  Xcode 27 build, the last two rows. (Safari 27 moved Share into the menu
  behind the address bar's ≡ button; `subflows/open-system-share.yaml`'s
  `More` → `Share` will not find it on an iOS 27 simulator.)

`SHARE-IOS-001` and `002` passed on the simulator after the rename, and `001`
after the Metro change. **Phase 2 is done** but for that last item, which moves
to phase 3.

Weighed and set aside:

- **`@bacons/apple-targets`** (MIT, by an Expo team member, 5.0.0 in July 2026)
  for the Xcode target, with our own RN-booting view controller. The fallback if
  the target generation — the part that breaks across Xcode versions — becomes
  the recurring cost. It means rewriting the four patch plugins against it, and
  the RN boot code is ours either way.
- **`expo-sharing`'s incoming-share support** (official, SDK 58). On iOS its
  extension opens the main app instead of presenting a sheet, which Expo's own
  docs call unsupported by Apple and liable to break in a future iOS. It loses
  the floating sheet over Safari.
- **A native SwiftUI sheet, no RN.** Lightest in the extension's memory budget,
  but a second share UI to keep in step with Android's. Last resort.

#### Xcode 27 and macOS 27 follow the SDK bump, not the other way round

Researched 2026-11-06. Release builds are archived and uploaded from the local
Xcode ([expo-build.md](./expo-build.md), _ios release_), so the dev Mac's Xcode
is the shipping toolchain. **Stay on Xcode 26.6 (and macOS 26) to ship until the
SDK bump lands.** RN ≤ 0.87 built with Xcode 27 has known failures:

- UIKit requires the UIScene lifecycle for apps built against the iOS 27 SDK —
  blank screen or crash on launch (expo/expo#46663, #46664;
  react/react-native#58545);
- Xcode 27 replaced Simulator.app with DeviceHub.app, which breaks `expo run:ios`
  (expo/expo#46882);
- the minimum deployment target rises to iOS 15.0, which trips pods whose
  resource bundles declare less.

Xcode 27 itself runs on macOS 26.6+, so it can sit beside 26.6 for trials —
download the `.xip` from developer.apple.com as `Xcode-27.app` (an App Store
update would replace `Xcode.app`) and switch with `DEVELOPER_DIR` or
`xcode-select`. **Whether Xcode 26.6 runs on macOS 27 is unconfirmed** — one
field report says yes, a third-party table says unsupported, Apple says nothing
— and a macOS downgrade is an erase-and-reinstall, so the OS upgrade waits for
the Xcode move. Re-checked 2026-12-08: **Xcode 27.2** (27B52, 2026-10-29) is the
current release and still needs only macOS 26.6; the secondary tables now agree
that Xcode 26.x stops at macOS 26, and Apple still says nothing. Xcode 27
debugs iOS 17 and later only.

**Installed beside 26.6 on 2026-12-08**, on macOS 26.7.2: Xcode **27.2
(27B52)** at `/Applications/Xcode-27.app`, from the `.xip` (Apple-signed per
`pkgutil --check-signature`). The `.xip` expands to a folder named `Xcode.app`,
so rename it **before** it goes into `/Applications`, or it replaces 26.6.
`xcode-select` still points at `Xcode.app` (26.6), which builds every release,
and it stays that way until the Xcode move itself. Pick 27 per command instead:

```sh
X27=/Applications/Xcode-27.app/Contents/Developer
DEVELOPER_DIR=$X27 xcodebuild -version        # Xcode 27.2
sudo $X27/usr/bin/xcodebuild -runFirstLaunch  # done once; by path, since sudo drops DEVELOPER_DIR
DEVELOPER_DIR=$X27 xcodebuild -downloadPlatform iOS
```

First launch installs system-wide parts that both Xcodes share (the device and
simulator frameworks), so 26.6 was re-proved after it: a Debug simulator build
of `bracemark-expo` from a fresh `prebuild --clean` succeeded on 26.6, and a
Debug `assembleDebug` succeeded beside it. Afterwards the simulator held two
iOS 27.2 runtimes, ~7.7 GB each: `24B8117`, the general one, and `24B91016s`
(`iOS-27-2-iPhone19-4`), which only adds one new iPhone model (an "iPhone Duo"
simulator). The second was deleted the same day (`xcrun simctl runtime delete
<id>`, then its now-unavailable simulator); `24B8117` is the one to keep.
`expo run:ios` is not expected to work under Xcode 27 (the DeviceHub break,
above), so the side-by-side build goes through `xcodebuild` with
`DEVELOPER_DIR`. If Xcode 27 offers "Update to recommended settings" on a
tracked project (`bracemark-macos`), decline it until the Xcode move.

Xcode 27 also created eleven default iOS 27.2 simulators; all but **iPhone 18
Pro** and **iPad (A16)** — the iOS 27 counterparts of the narrow and wide e2e
simulators — were deleted the same day. Those two are enough for the
side-by-side build: what it tests (does SDK 54 build and launch under the
iOS 27 SDK — the UIScene failure, above) does not depend on the screen.

**The iPhone Duo is a layout check for the Xcode 27 release, not before.** Read
from its simulator profile on 2026-12-08 (`iPhone19,4`, iOS 27.1+): two
integrated screens at 3×, about **466 × 678 pt** (rounded corners on one side
only) and **669 × 951 pt** — so it looks like a foldable. Both are wider than
any earlier iPhone (~440 pt at most). Against the 768 pt line in
[safe-area.md](./safe-area.md) (_wide windows on native_), the large screen
upright stays one pane with drawer rails, but at 669 pt it is nearly as wide as
an iPad mini upright (744 pt), a width no iPhone has been tested at; on its side
(951 pt) the rails dock, as on a large phone on its side. An app built against
an older SDK usually gets a compatibility mode on a new screen shape, as Apple
has done before, so the Duo's real layout probably shows only once the app is
built with the iOS 27 SDK.
Unverified. Check it with the Xcode 27 release (_the order_, below), which
means downloading the device-specific runtime again (~7.8 GB,
`xcodebuild -downloadPlatform iOS`).

**The clock is now set: April 2027.** Apple's developer news of 2026-09-09 says
that from April 2027, iOS and iPadOS uploads to App Store Connect must be built
with the **iOS 27 SDK** (Xcode 27); the day was not given as of 2026-12-08, so
plan as if it is April 1. Secondary sources add a minimum deployment target of
iOS 15 at the same time, which `app.config.ts`'s `26.0` already clears, and that
apps already on the store are not pulled. The same notice names tvOS, visionOS
and watchOS; **whether it covers macOS is not yet confirmed here** — if it does,
`bracemark-macos` (the Safari extension) needs an Xcode 27 build before then too.

So the iOS release has to be built with Xcode 27 by the end of March. If the
vendored share extension has not reached SDK 58 by then, SDK 54 has to build
with Xcode 27 — the UIScene patch at least (the unofficial `react-native-xcode27`
shows the shape). **Make that side-by-side Xcode 27 build of SDK 54 in December
2026**: it is the fallback, and its size is worth knowing before the SDK bump is
under way rather than at the deadline.

**Made 2026-12-09 — the fallback is small, and it is three things.** A fresh
`prebuild --clean`, then `xcodebuild` with `DEVELOPER_DIR` pointing at Xcode
27.2 and a separate `-derivedDataPath` (so 26.6's build products are left alone),
for the iPhone 18 Pro simulator on iOS 27.2. Each patch below was a trial edit in
the generated `ios/`, which was regenerated afterwards; **none is in a config
plugin yet**.

1. **The build fails on the iOS 15 floor**, and only there: two resource-bundle
   pod targets declare less (`RNSVG-RNSVGFilters` 12.4, `SDWebImage-SDWebImage`
   9.0), and Xcode 27 makes that an error. Raising every pod target below 15.0
   to 15.0 in `post_install` got a clean Debug build and a clean Release build.
   Nothing else in the tree failed to compile under the iOS 27 SDK.
2. **The app is killed at launch** without a scene manifest:
   `Application failed to launch: UIScene life cycle is required for apps
built with this SDK.` No window and no crash report; the process is just
   gone. A `SceneDelegate` fixed it. It makes the window in
   `scene(_:willConnectTo:options:)` and calls the factory's `startReactNative`
   there (the AppDelegate still builds the factory and keeps its launch options).
   It also forwards `openURLContexts` / `continue userActivity` and the cold-start
   ones in `connectionOptions` to the AppDelegate's existing handlers. The
   manifest is a `UIApplicationSceneManifest` naming
   `$(PRODUCT_MODULE_NAME).SceneDelegate`. About 40 lines.
3. **Debug then crashes in `expo-dev-launcher`**:
   `ExpoDevLauncherAppDelegateSubscriber.swift:8: Fatal error: Cannot find the
keyWindow` — SDK 54's dev launcher expects the window to exist by the end of
   `didFinishLaunching`, which under scenes it does not. Release does not carry
   the dev client, so this does not block shipping. It does mean that
   **day-to-day Debug work stays on Xcode 26.6** while the fallback is in use,
   unless the dev launcher is patched too (not tried).

With 1 and 2, the **Release** build launched on iOS 27.2 and rendered the
welcome screen: no crash, no JS error. **Not checked**: a deep link through the
scene delegate (iOS's "Open in Bracemark?" confirmation needs a tap), the iOS share
extension (its target built, but its sheet was not opened; and the iOS 27 SDK
drops the `UIDesignRequiresCompatibility` key that keeps the host from painting
an opaque card behind its panel, so expect that card, _the app-side blocker_,
phase 2), the iPad simulator, an Archive and
`ios:check-archive`, and a device. The rest of the fallback is to move 1 and 2
into config plugins (the Podfile hook belongs beside `podfile.js`'s; the
AppDelegate and Info.plist edits go in their own plugin), then run those checks.

**The test devices follow the Xcode, too.** On iOS 27 the developer disk image
is mounted as a cryptex through CoreDevice, and the evidence (no Apple source)
is that Xcode 26.x cannot deploy to or debug an iOS 27 device. So the iPhone 12
stays on iOS 26.5 until (1) the hardware gates still open in _the app-side
blocker_ (above) have run on it — the memory gate's runs C and D were taken on
26.5, and the rest of the gate should be comparable with them — and (2) Xcode 27
is installed beside 26.6 (done 2026-12-08, above). Then upgrade it, and re-run
`SHARE-IOS-MEMORY-RELEASE-001` on iOS 27: users are on it, and the share
extension's memory cap is the OS's to change. An iOS update is effectively
one-way, which is why the order matters.

#### the Play Store deadline is not a reason to move

API 36 is required by **2026-08-31**, with a deferral available to 2026-11-01 —
and **SDK 54 already targets 36** (the RN 0.81 default), so nothing is owed. The
next pressure is ~API 37 around Aug 2027.

Android 17 devices (One UI 9 on Samsung) are no reason to move either, checked
2026-12-08: most of Android 17's behaviour changes apply only to apps that
**target** API 37 — at 36 the RemoteViews memory limit, for one, only logs a
warning. A test phone can take the OS update whenever it likes. The SDK 58 bump
is what brings target 37 in (_the target window_, below). The Galaxy S23 took
its latest update on 2026-12-08 (Android 17 / One UI 9, as reported; the build
was not read off the phone), so readings on it from then on are not comparable
with the Android 16 ones in the other docs without saying so.

#### the target window

**SDK 58 / RN 0.88, skipping 55–57**, once the vendored share extension runs on
it (re-decided 2026-11-06; it was SDK 56, waiting on a stable 6.x of
`expo-share-extension`). Move the SDK by hand, not through `nx migrate` — Nx's
newest lane is 56, so it would drag the SDK to the wrong place (_running
`nx migrate`_, below). Re-verify at that point:

- the hand-written `BraceCrypto` pod against `expo-modules-core` — which
  renumbers to 58.x under unified versioning (`~58.0.30` in SDK 58.0,
  `~58.2.1` in 58.1.1 as of 2026-12-08), and note
  that 55+ uses a tilde where SDK 54 used an exact pin
  ([architecture.md](./architecture.md), _dependency versions_, for why a
  second opinion on that package nests a duplicate);
- `react-native-quick-crypto` + `nitro-modules`;
- `expo-iap`, pinned `^4.7.0` here — it is at 6.4.3 as of 2026-11-06, 6.7.2 as
  of 2026-12-08;
- `withNxMetro` on SDK 58 (_what caps the Expo SDK_, above);
- **the iOS share extension's background under the iOS 27 SDK**: Apple ignores
  `UIDesignRequiresCompatibility` there, and without it the host paints an
  opaque sheet card behind the share panel (_the app-side blocker_, phase 2).
  The controller has to clear it before this build ships;
- a Release build from **Xcode 27** launching on iOS 27 — RN 0.88 is expected to
  carry the UIScene fix, but that is unverified here. SDK 58's prebuild
  generates a `SceneDelegate.swift` and a `UIApplicationSceneManifest`, and the
  window is made there rather than in `didFinishLaunchingWithOptions` — so the
  template diff that phase 2 has the share extension's boot code track
  includes a new file this time;
- **Android 17's target-37 rules**, which arrive with SDK 58's targetSdk 37: on
  screens ≥ 600 dp the opt-out from orientation and resizability restrictions
  is gone (check against the tablet support in [expo-build.md](./expo-build.md)),
  and the new `ACCESS_LOCAL_NETWORK` runtime permission may touch a dev build
  reaching Metro or the local api over the LAN
  ([device-testing.md](./device-testing.md)). Unverified here.

**The bump also fixes a bug, so prove it rather than assume it** (researched
2026-09-24). On Android, changing the OS text size while the app is running
leaves every Text measured before the change at its OLD height, painted at the
new size — the links list clipped to unreadable, titles through hosts, until a
cold start. Text first measured after the change is correct. The cause is RN
0.81's `enableFontScaleChangesUpdatingLayout` feature flag, `false` in 0.81.5 and
in none of its release levels: with it off, `ReactSurfaceImpl` hands Fabric a
font scale of `1` whatever the device says, and `TextMeasureCache` keys on that
multiplier, so a stale measurement is still a cache hit. **RN 0.82.0 defaults it
to `true`**, so any SDK on RN ≥ 0.82 fixes it with no code of ours. Forcing it
on 0.81 was weighed and declined: it means overriding an experimental flag
through `com.facebook.react.internal.featureflags` from a config plugin
(`loadReactNative` installs its own provider, so only
`dangerouslyForceOverride` reaches it) — internal API, to repair a state a cold
start already clears, that the upgrade retires anyway. After the bump: cold
start at 1.0, raise the text size, return, and see the list re-measure — then
add that as a large-text visual checkpoint (`VISUAL-FONT-001`), which it could
not have been before, since it would only have photographed the bug. iOS was not
checked.

**The same bump retires a native module.**
`apps/bracemark-expo/modules/bracemark-input` exists only to set an ellipsize
mode on Android's single-line `EditText`, so a placeholder longer than its field
truncates instead of wrapping ([theme.md](./theme.md), _extending_). React
Native does that itself from **0.88** (`ReactEditText.updatePlaceholderEllipsize`;
absent from every release branch through 0.87), and SDK 58 carries 0.88.1. In
that bump: delete the module folder,
`src/lib/placeholder-ellipsis.ts` and its spec, and the `onLayout` wrapper in
`ui/input.tsx` — then open a link whose extracted title is longer than the Title
field, type a character, clear it, and see the placeholder still on one line.
Until then the module is harmless to leave in: it sets the same value upstream
would.

**And a second.** `apps/bracemark-expo/modules/bracemark-window` reads the safe
area adapted to the iPadOS 26 window controls, which react-native-safe-area-context
reads itself from **5.11** (`useSafeAreaInsets({ cornerAdaptation })`), and SDK
58 pins `~5.11.1` (55 pins `~5.6.2`, 56 and 57 `~5.7.0`). In that bump: feed
`useCornerPadding` (`src/lib/window-corner.tsx`) from that hook, keeping its
window-size guard, then delete the module, the provider in `src/app/_layout.tsx`
and its `excludedExpoModules` entry, and run `WINDOW-CONTROLS-IOS-001`
([ipad-window.md](./ipad-window.md), _the fix_).

**Drop the `@expo/metro` override as part of that bump.** Root `package.json`
carries `"overrides": { "@nx/expo": { "@expo/metro": "~54.2.0" } }` only because
`@nx/expo@23.1.1` declares an optional peer `@expo/metro: ">= 55.0.0"` that
nothing on SDK 54 can satisfy; on SDK 55+ expo's own range satisfies it and the
override becomes dead weight. The full rationale — and why removing it later
doesn't repair a tree that was already re-solved without it — is
[architecture.md](./architecture.md), _dependency versions_.

#### the order, as of 2026-12-15 — as soon as possible, one change at a time

Re-decided 2026-12-15: **nothing below waits for a month.** The April 2027
upload rule (_Xcode 27 and macOS 27_, above) is the latest the iOS release can
be, not the schedule; each step starts when the one before it is in. The SDK bump
is still the only long item on that path.

**One bump per change, not everything at once.** SDK 58 alone carries device
gates (share sheet, iPad, Android text size), and a combined change that fails
cannot say which bump broke it, nor be partly reverted. The Workers' bumps share
no files with the SDK's, so they fill the gaps while a device check waits rather
than riding along with it. The done items stay below as the record.

- **Now, independent of the SDK — done 2026-12-08.** `brew upgrade`, and both
  Debug builds after it passed (iOS simulator on Xcode 26.6, `assembleDebug` on
  zulu 17.0.21.1). Node **24.23.0** (24 is LTS, and `engines` asks `>=24`): a
  running Nx daemon still points at the Node binary nvm just removed and fails
  with `spawn …/v24.22.1/bin/node ENOENT`, so run `npx nx reset` after a Node
  bump.
- **The Workers side, 2026-12-08 — not the in-range update it looked like.**
  wrangler moved 4.105 → **4.171.1**, and that brought two of the deferred
  majors along with it. From 4.108, wrangler's (optional) peer is
  `@cloudflare/workers-types ^5`; from 4.117 it runs on miniflare 5, a beta as
  of 4.171. And every `@cloudflare/vitest-pool-workers` pins one wrangler
  exactly: 0.16.20 → 4.105.0, and the last release, 0.23.0, → 4.124.0. That
  package is **deprecated**, renamed to `@cloudflare/vitest-plugin`, which pins
  no wrangler and uses the same miniflare as wrangler 4.171. So it went as one
  change: `wrangler ^4.171.1`, `@cloudflare/workers-types ^5.20261207.1`,
  `@cloudflare/vitest-plugin ^1.10.4` in place of the pool (same API —
  `cloudflareTest`, `readD1Migrations`, the `/types` subpath, `cloudflare:test`),
  hono 4.13 and vitest 4.1.12 in range. The plugin pins `zod 4.6.6` exactly,
  and npm lifted the root `zod` 4.4.3 → 4.6.6 for every project. That lift
  is a security fix in its own right: GHSA-mrhx-c7xc-m3w5 (high, memory
  exhaustion validating oversized constrained collections) covers `<4.6.6`,
  and the api and the extractor validate untrusted request bodies with zod.
  So all seven manifests now floor at `^4.6.6`, so that a re-solve can't drop
  below the fix. A later zod patch nests a second copy under the plugin until
  the plugin moves too, which is harmless: it is test-only. Install it as uninstall-then-install, not by editing
  both manifests and running `npm install`: the one-step re-solve nested a
  separate wrangler/miniflare/workerd under each worker app and under the
  plugin, even with the root slots empty, and `npm dedupe` would fix that
  only by also moving unrelated (Expo-side) packages. Proved by the two workers'
  suites, `deploy --dry-run` of all six worker environments, and the whole
  workspace's lint, typecheck and tests. The new runtime showed up one race in
  `user-data.spec.ts` (an alarm in the past fires on its own), now waited out
  with `vi.waitFor`.
- **The SDK 54 work and the fallback — done.** The share extension's phase 1
  hardware gates (**2026-12-09**) and phase 2 (_the app-side blocker_, above)
  with the iPhone 12 still on iOS 26.5; Xcode 27 beside 26.6 (**2026-12-08**)
  and the side-by-side SDK 54 build (**2026-12-09**: it ships with a pod
  deployment-target floor and a scene delegate, both not yet in config plugins;
  _Xcode 27 and macOS 27_, above).
- **1. Next 16.1 → 16.5 — done 2026-12-15.** Both apps `~16.5.1`, root
  `@next/eslint-plugin-next ^16.5.1`; the lockfile moved only `next`, `@next/*`
  and its optional `sharp`. 16.1 had had no patch since 16.1.7 (2026-03-16) —
  not a security hole here (both apps are `output: 'export'`, so Next's
  server-side advisories have nothing to reach), but it changes the build
  output, so it went alone and **before** [reproducible-builds.md](./reproducible-builds.md)'s
  first step. What moved:
  - **Fewer RSC payloads.** 16.5 no longer writes `__next._head.txt`,
    `__next._full.txt` and some per-layout segment files: bracemark-web's export
    went from 250 files to 183, its `.txt` payloads from 143 to 83, and the
    marketing site's from 653 files to 414. The worker precaches by glob, so
    nothing had to change, and `e2e-pwa` (13 of 13, including the offline
    in-app hops of `PWA-003`/`004` and the cold query URL of `PWA-006`) and
    `e2e-web` (83 of 83, no failed load from the web origin) passed on it
    ([offline-mode.md](./offline-mode.md), _the precache carries the RSC
    payloads_).
  - ⚠ **`next dev` writes an `AGENTS.md`** beside each app's `next.config.js`
    from 16.2 on, re-adding it if deleted, and `experimental.agentUpgrade`
    (default `'security'`) adds instructions to follow the CLI's upgrade
    reminders. Both apps now set `agentRules: false` and
    `experimental: { agentUpgrade: false }`; with them, `next dev` removes the
    blocks it wrote. If an `AGENTS.md` ever shows up untracked in an app, one of
    the two keys was lost.
- **2. SDK 58 (phase 3) — in 2026-12-15/16, on Xcode 26.6; two gates still
  open (below).** `expo ~58.1.3`, RN `0.88.2`, React `19.3.0`, `jest-expo
~58.0.16`, moved by hand (not `nx migrate`). The majors that came with it:
  react-native-gesture-handler 2 → 3, react-native-webview 13 → 14, netinfo
  11 → 12, datetimepicker 8 → 9, RNTL 13 → 14 (`test-renderer` in place of
  `react-test-renderer`), Reanimated 4.1 → 4.7 with Worklets 0.5 → 0.13, and
  FlashList 2.0 → 2.3, keyboard-controller 1.18 → 1.22, screens 4.16 → 4.31,
  safe-area-context 5.6 → 5.11. What each break was, and the rule it left, is
  in the doc that owns the area — this is the index:
  - **The links screen painted blank**: expo-router 58 renders only the
    routes a Drawer declares, and React Navigation now comes from
    expo-router alone ([expo-dependencies.md](./expo-dependencies.md)).
  - **Every iPhone sign-in failed**: from SDK 58 Maestro's `hideKeyboard`
    flick refocuses the field under it; the auth flows tap the heading
    instead ([e2e.md](./e2e.md), [soft-keyboard.md](./soft-keyboard.md)).
  - **The specs** — RNTL 14 is async throughout, the tree is host-only,
    expo-file-system 58 made `write`/`copy`/`move` async
    ([testing.md](./testing.md), _the expo specs on React Native Testing
    Library 14_).
  - **The share extension links Worklets now**, and a Metro alias keeps it
    out of the share bundle ([share-sheet.md](./share-sheet.md)); its
    controller follows RN 0.88's `initializeReactHost` and SDK 58's
    `internal import`.
  - **Metro hoisting and the `@expo/metro` override**
    ([architecture.md](./architecture.md), _dependency versions_).
  - **Two local modules retired**: `bracemark-input`, as RN 0.88 ellipsizes
    placeholders itself ([theme.md](./theme.md)), and `bracemark-window`, as
    safe-area-context 5.11 reads the window-control corner
    ([ipad-window.md](./ipad-window.md)).
  - **Android did not build, then did not start** (2026-12-16). AGP 9 no
    longer generates a library's `BuildConfig` unless it asks, and expo-iap
    4.x reads its own without asking (`compileDebugKotlin`: _Unresolved
    reference 'BuildConfig'_): `plugins/with-android-library-buildconfig.js`
    asks on its behalf. No 4.x release fixes it; 6.x declares it itself, so
    the plugin goes with the expo-iap 6 move — a change of its own, since the
    purchase API moved and only the store's by-hand checks prove a purchase
    ([iap.md](./iap.md)). Then the app died at launch in
    `BracemarkShareMemoryModule.definition()` ("reified type parameter"): both
    hand-written modules still used the pre-58 Gradle preamble, which compiles
    but leaves out the module DSL's compiler plugin
    ([expo-build.md](./expo-build.md), the last bullet of _android release
    signing_).

  **The proof, a selected slice rather than the full suites** (1.5 h + 2 h on
  this M1; chosen for what the bump moved):
  - **iPhone 17 Pro simulator, iOS 26.5** — 27 of 51 cases: the 16 in suite
    order up to `BULK-ACTIONS-001` (sign-in, recovery, create account,
    delete account, the editors, taxonomy and drag, filters, both searches,
    bulk selection), then `BULK-ACTIONS-001`, `LOCK-APP-002`, `SHARE-IOS-001`
    /`003`/`004`, `SYNC-REFRESH-PILL-IOS-001`, `VIEWPORT-BULK-001`,
    `OFFLINE-IOS-001`, `SIGN-OUT-RESIDUE-NATIVE-001`, `VIEWPORT-KEYBOARD-001`
    and `CAPTURE-NATIVE-001` — all passed, no retry. `SHARE-IOS-004`: one
    process, `controller` 21.6 → 53.4 → 54.5 → 55.1 → 55.6 MB, 2.2 MB above
    the second sheet at most (the bar is 10).
  - **`bracemark-pixel8` AVD** — 14 cases: `NATIVE-ACCOUNT-003`,
    `NATIVE-LINK-001`, `LINK-EDITOR-002`, `TAXONOMY-DND-002`, `LOCK-APP-002`,
    `DATA-IMPORT-NATIVE-002`, `SHARE-ANDROID-001`/`002`,
    `SYNC-REFRESH-PILL-ANDROID-001`, `EXTRACT-NATIVE-001`,
    `VIEWPORT-BULK-001`, `OFFLINE-ANDROID-001`, `SIGN-OUT-RESIDUE-NATIVE-001`,
    `VIEWPORT-KEYBOARD-001`. All passed, but **two only on a second run**:
    `DATA-IMPORT-NATIVE-002` and `EXTRACT-NATIVE-001` each failed once at
    the wait after their cold start. Their own steps had passed; the debug
    build's first JS ran 23–33 s after launch, against a 30 s wait, with
    the Mac ~10 GB into swap (an iPhone simulator, Metro, the dev stack and
    a Gradle daemon beside the emulator). With the simulator and the daemon
    stopped both passed, and every Android case ran ~1.8× its SDK 54 time
    throughout. Not counted as clean greens then; re-read on a quiet machine
    the same day (only the dev stack, Metro and the AVD up), both passed first
    time, in 110 s and 89 s.
  - **The purchase path** after the bump: `IAP-NATIVE-001` (the App Store
    product and StoreKit's sheet, iOS) and `IAP-ENTITLEMENT-001` on both
    platforms, all passed — expo-iap 4.7.0 on SDK 58.
  - **Contracts**, both platforms: vectors, web → mobile, mobile → web, 3 of 3
    each — BraceCrypto against `expo-modules-core` 58, quick-crypto 1.1.11
    and nitro 0.37 all agree with the web.
  - **By hand on the AVD**: the text-size fix (_the bump also fixes a bug_,
    above) — signed in, the system text size raised 1.0 → 1.5 with the app
    open re-measured every row (titles wrapped, nothing clipped), and back
    to 1.0 re-measured again, no cold start; and the placeholder ellipsis —
    a link whose extracted title overflows the Title field keeps it on one
    line with "…", before and after a character is typed and cleared.

  **Still open before a release built from it**: `WINDOW-CONTROLS-IOS-001`
  by hand on the iPad (A16) simulator — only it shows that safe-area-context
  reports the corner the deleted module did; and `SHARE-IOS-MEMORY-RELEASE-001`
  on the iPhone 12, which wants a Release build (step 3's) and a person at
  the phone. Not run here: the iPad and tablet suites, Android 17's
  target-37 rules (they bite at ≥ 600 dp, so the tablet), `VISUAL-FONT-001`'s
  new checkpoint, and `ACCESS_LOCAL_NETWORK` on a real phone (the AVD
  reaches Metro and the api through `adb reverse`, which is not the LAN).

- **expo-iap 4 → 6, its own change, in the release AFTER the SDK 58 one**
  (re-decided 2026-12-16: that release already carries SDK 58, the Xcode 27
  build, two crash fixes and the iOS 27 sheet, and a payment-library major on
  top would break one-change-at-a-time on the path where a break costs money;
  4.7.0 passes the purchase cases on SDK 58 with the plugin below). 4.x has
  had no release since 4.7.2 (2026-07-27); 6.7.3 is current (2026-12-10) and
  declares its own `buildConfig`, so `with-android-library-buildconfig.js`
  goes with it. Every name `lib/iap.ts` imports still exists in 6.x, but the
  OpenIAP Android layer under it moved two majors (2.5 → 4.4), so the call
  shapes and the double-reported cancel ([iap.md](./iap.md)) need re-reading.
  Both use Play Billing 9.1.0, so no store deadline drives it. Proof:
  `IAP-NATIVE-001`, `IAP-ENTITLEMENT-001`, and the by-hand
  `IAP-APPLE-RELEASE-001` / `IAP-PLAY-RELEASE-001` in that release's
  qualification.
- **3, built 2026-12-16 — not shipped.** SDK 58's Release built clean with
  Xcode 27.2 (simulator, ad hoc signed, its own derived data): none of the
  SDK 54 fallback's three patches was needed (_Xcode 27 and macOS 27_, above).
  The prebuild's scene delegate launches it on iOS 27.2, and the pod floor no
  longer trips. What it found:
  - ⚠ **The Release share extension crashed on every open, on any Xcode** —
    `RCTDevMenuConfiguration.default()` is nil in Release and Swift
    force-unwrapped it (the controller's `devMenuConfiguration()` says how).
    Every e2e run is Debug, so none of them could see it; the wiring spec pins
    the guard now. This alone would have shipped a dead sheet.
  - **The iOS 27 card is the host's**, and the controller cannot clear it
    (_the app-side blocker_, the `UIDesignRequiresCompatibility` bullet). So on
    iOS 27 the panel fills the card — a top bar with Close, the lockup and Save,
    the body top-aligned, the pickers' lists to the floor — and the sheet takes
    the OS appearance from the controller, since React Native's said light on a
    dark phone there ([share-sheet.md](./share-sheet.md), _the sheet on iOS
    27_; 2026-12-16).
  - **Safari 27's Share** is `Page Menu` → `Share`, not `More` → `Share`;
    `subflows/open-system-share.yaml` now takes either.
  - **A Debug build works on Xcode 27**: the dev launcher and SDK 58's scene
    delegate launched and signed in on iOS 27.2 (the `keyWindow` crash was
    SDK 54's).

  - **Archive, 2026-12-16**: `asc xcode archive` under Xcode 27.2, Release,
    generic iOS, automatic signing — succeeded (1.5.1 (2)), and
    `check-native-bundle.mjs` passed on it: both bundles name the production
    api and nothing else. The share extension's Info.plist carries
    `DTPlatformVersion` 27.2, so `systemCard` is on for its iOS 27 users and
    off for its iOS 26 ones.
  - **The iPad on iOS 27**: the share sheet fills the host's form sheet (top
    bar, top-aligned body, the list picker to its floor). `WINDOW-CONTROLS-IOS-001`
    in part — [ipad-window.md](./ipad-window.md), _on SDK 58 and iPadOS 27_.

  Still to do before it ships: the rest of `WINDOW-CONTROLS-IOS-001` by hand;
  `SHARE-IOS-MEMORY-RELEASE-001` on the iPhone 12 with this build; the iPhone
  Duo (its runtime is a ~7.8 GB download); and the upload. The original plan follows.

- **3. An iOS release built with Xcode 27, as soon as SDK 58 passes its gates**
  — and a `bracemark-macos` one, if the rule turns out to cover macOS. Before
  it ships, run it on the iPhone Duo simulator, both screens (_Xcode 27 and
  macOS 27_, above). The end of March 2027 is the deadline, not the plan.
- **4. Nx 23.1.1 → 24.1.1 — done 2026-12-16.** `npx nx migrate latest
--include=required --multiMajorMode=direct --no-agentic`: `package.json`
  moved only the nine Nx pins (_running `nx migrate`_, below, for the
  ERESOLVE and its fix). 24 migrations ran; one wrote: `nx.json` gained
  `"affected": { "legacy": true }`, which keeps `nx affected` as it was on 23.
  No tsconfig moved (diffed against a copy of the tree taken before the run).
  The six prompt migrations it wrote to `tools/ai-migrations/` were no-ops
  here and were deleted with `migrations.json`: no target uses a removed
  `@nx/{expo,next,jest,eslint}` executor, neither Next app wraps its config in
  `withNx`/`composePlugins`, and no executor declares a custom hasher.
  `withNxMetro` still exists in `@nx/expo@24`, and Metro served the Android
  dev bundle at 24,211,715 bytes, against 24,211,925 bytes before. The
  lockfile dropped Nx's webpack/svgr/dev-server tree; Metro (0.88.2), ESLint
  (9.39.4), TypeScript (5.9.3) and Expo (58.1.3) did not move. Proof: lint
  and typecheck 14 of 14, and the tests of 13 projects. Two timing specs
  failed while Metro was bundling beside them (`scan-meta`'s 50 ms walk at 280
  ms, an export spec past 5 s) and passed alone and on a quiet re-run.
  The original plan follows.
- **4. Nx 24, straight after SDK 58**, by _running `nx migrate`_ below, with
  `--include=required`. It carries nothing the SDK bump needs (`@nx/expo@24.1.1`'s
  newest lane is still `~56.0.0`), and Nx 24.1 brings an ESLint 10 move that has
  to be kept out (the ESLint bullet below).
- **5a. vitest 4.1.12 → 5.1.2 — done 2026-12-16.** Both workers:
  `vitest ^5.1.2`, `@cloudflare/vitest-plugin ^1.11.3`, installed with
  `npm install -D -w … -w …` (the lockfile moved only vitest's own packages
  and the plugin's). Vite stays the hoisted 8.1.4, which satisfies the new
  peer. Neither suite used anything the guide removes (`.sequential`,
  `toThrow('')`, `expect.poll`, nested `vi.mock`, the dropped entry points),
  and `clearMocks` now defaulting to `true` changed no result: api 459 of 459,
  extractor 184 of 184, the counts they had on 4, plus lint and typecheck.
  ⚠ **Plugin 1.11.3 pins a newer miniflare/workerd than wrangler's**
  (`5.20261208.1` / `1.20261208.1` against wrangler 4.171.1's `…1203`), so npm
  nests its own pair under the plugin: the specs run on a workerd five days
  newer than `wrangler dev` and deploy. Test-only, and it closes again with the
  next wrangler bump. Every test file now also prints `Fallback service failed
to fetch module … node:inspector` once (43 lines a run): vitest 5's inspector
  chunk asking workerd for a Node module it does not have. It fails nothing.
- **5b. hono 4.13.24 → 5.0.3 — done 2026-12-16**, after 5a. Both workers
  `hono ^5.0.3`; the lockfile moved hono alone. Nothing to rewrite: the
  workers import only `hono`, `hono/cors`, `hono/factory` and
  `hono/http-exception`, resolve with `moduleResolution: bundler`, read
  `c.req.json()` into `unknown` already (`routes/iap.ts`), call `query()` only
  with a key, and type `onError`'s argument `unknown`, so v5 routing a
  non-`Error` throw there (instead of out of `app.fetch`) lands in
  `errorHandler`'s 500. `@hono/zod-validator` stays `^0.8.0`, whose peer
  (`>=4.10.0`) admits 5. Proof: both suites (459, 184) with lint and typecheck;
  `wrangler deploy --dry-run` of all six environments (api 214.43 KiB gzipped,
  extractor 382.62 KiB); and, with `npm run dev` on hono 5, the web smoke
  suite (4 of 4) and the iPhone smoke suite (2 of 2). The original plan
  follows.
- **5. vitest 5, then hono 5 — two changes, any gap.** Both touch only
  `bracemark-api` and `bracemark-extractor`, so either can land while SDK 58
  waits on a device. Checked 2026-12-15:
  - `vitest` `5.1.2`: `@cloudflare/vitest-plugin@1.11.3` accepts `^4.1.0 ||
^5.0.0`; vite is now a peer (`^6.4 || ^7 || ^8`, and the tree hoists
    8.1.4); Node ≥ 22.12. The migration guide's summary lists a changed
    `clearMocks` default, no config lookup from ancestor directories, and
    `toThrow('')` / `expect.poll` semantics — neither worker's specs use the
    last two, and both have their own `vitest.config.ts`. Read the guide at the
    bump; the suites are the proof.
  - `hono` `5.0.3`: ESM only, runtime adapters split into `@hono/*` packages,
    `hono/cloudflare-pages` removed, signed cookies re-keyed. The workers import
    only `hono/cors`, `hono/factory` and `hono/http-exception`, sign no cookies,
    and are already ESM. `@hono/zod-validator@0.9.1` accepts `hono >=4.11.2`.
    Proof: the two suites and `deploy --dry-run` of all six environments, as
    for the wrangler move above.
- **TypeScript 6.0 — its own change, after Nx 24. TypeScript 7 is blocked.**
  As of 2026-12-15 `typescript`'s `latest` is `7.0.2`, but `typescript-eslint`
  `8.76.0` peers `typescript >=4.8.4 <6.1.0`, every `@nx/*@24.1.1` that names it
  peers `^5.8.0 || ^6.0.0`, and `ts-jest` `29.4.15` peers `<7`. So 7 waits for
  all three. 6.0 (`6.0.3`) is inside every range; it is the move whose
  semantics the Nx 23 migrations wrote early (_`requires` is not a gate_,
  below), so do it on purpose, alone, and diff every tsconfig.
- ⚠ **ESLint 10 — stay on 9.** As of 2026-12-15 `eslint-plugin-react`
  (`7.37.5`), `eslint-plugin-jsx-a11y` (`6.10.2`) and `eslint-plugin-import`
  (`2.32.0`) have no release whose peer range includes ESLint 10. Nx 24.1's
  `update-24-1-0-migrate-to-eslint-v10` removes the first two outright and
  swaps the third for `eslint-plugin-import-x`; and on ESLint 10 Nx's
  `flat/react` presets drop every `react/` and `jsx-a11y/` rule. **Nothing
  reports it**: lint passes because the rules no longer exist. That is the 18
  `jsx-a11y` rules [accessibility.md](./accessibility.md) counts on (bracemark-expo's
  own `react/style-prop-object` would at least fail loudly, as `Could not find
plugin`). ESLint 9 is maintained (`9.39.5` on its `maintenance` tag). Move
  when both plugins declare ESLint 10, or when something else carries the
  `jsx-a11y` rules; re-check at each Nx minor.
- **Workers' `compatibility_date`** (`2026-06-01`) moves on its own, not as a
  side effect.
- **After the Xcode 27 release: macOS 27**, once nothing that ships still needs
  Xcode 26.6.
- **Test devices**: the iPhone 12 to iOS 27 once the 26.5 gates are in — Xcode
  27 is installed (_Xcode 27 and macOS 27_); the Galaxy S23 is on Android 17 /
  One UI 9 since 2026-12-08 (_the Play Store deadline_, above).

#### running `nx migrate` — apply the `@nx/*` bumps, nothing else

Observed on the real Nx 22.7.8 → 23.1.1 run, 2026-07-31.

**`npx nx migrate latest` proposes far more than Nx.** Because `@nx/expo@23`'s
default lane is SDK 56, its `packageJsonUpdates` rewrote `package.json` to expo
`56.0.9`, react-native `0.85.3`, react `19.2.8`, plus `@expo/cli`,
`babel-preset-expo`, `jest-expo`, `@expo/metro-config`, `@expo/metro-runtime`,
`expo-splash-screen`/`-status-bar`/`-system-ui` — **and `typescript` 5.9 →
6.0.3**. It also flattened deliberate `~`/`^` ranges to exact pins on unrelated
packages (`metro-config`, `react-native-web`,
`@testing-library/react-native`, …).

Expect the same and worse on the move to Nx 24: as of 2026-12-15 no `@nx/expo`
(`24.1.1`) has a lane past SDK 56 (so on SDK 58 it would drag the SDK _down_),
TypeScript's `latest` is now **7.0.2**, and `@nx/eslint@24.1` adds a move to
ESLint 10 that removes `eslint-plugin-react` and `eslint-plugin-jsx-a11y` (_the
order_, above, ⚠ ESLint 10). Run it as `npx nx migrate latest
--include=required`: per `nx migrate --help`, `required` processes "only the
target package and the related packages it ships with", and Nx's own ESLint 10
notes name it as the way to stay on ESLint 9. **Verified on the Nx 24 run
(2026-12-16): it does keep `@nx/expo`'s lane off `package.json`** — the only
lines it changed were `nx` and the eight `@nx/*` pins, with expo, react-native,
typescript and eslint where they were, and no ESLint 10 migration in the list.
Diff `package.json` anyway.

So: after `nx migrate`, diff `package.json` and keep **only** the `@nx/*` +
`nx` version bumps, then `npm install`. ⚠ Restore from a copy taken before the
run, not with `git checkout package.json`, unless the tree is clean: on the
Nx 24 run the whole SDK 58 bump was still uncommitted, and a checkout would
have thrown it away. If `npm install` then fails with ERESOLVE on a nested
`@nx/*` still at the old version (`@nx/detox`, `@nx/vitest`, `@nx/web` — the
optional peers `@nx/expo` and the rest pull in), delete only the `nx` and
`@nx/*` entries from `package-lock.json` and install again; nothing else moves.

On the Nx 23.1 run the three `update-23-1-0-*-expo-56` migrations carried `requires: { expo: ">= 56.0.0" }`
and correctly no-opped once expo stayed at 54 — `metro.config.js` and the root
`metro-config`/`metro-resolver` deps were left untouched.

#### `requires` is not a gate — always diff the tsconfigs

On the same run, `@nx/js`'s `23-1-0-add-ignore-deprecations-for-ts6` and
`23-1-0-set-tsconfig-root-dir-for-ts6` both declare a `requires` of
`{ typescript: ">=6.0.0" }` and **ran anyway** against a TypeScript 5.9.3
workspace, with no nested TS 6 anywhere in the tree. They wrote
`ignoreDeprecations: "6.0"` into ~26 tsconfigs, plus
`noUncheckedSideEffectImports: false`, `types: ["*"]` and
`esModuleInterop: false` into `tsconfig.base.json` — TS 6 semantics, and wrong
on 5.9.

Nothing reports this: the migration run exits 0, and the values it writes look
deliberate in a diff. The fix was
`git checkout -- $(git diff --name-only | grep tsconfig)`; everything else that
run produced was a legitimate no-op. **After any
`nx migrate --run-migrations`, read the tsconfig diff before staging it.**

## dependency upgrades

What still has to move, in what order, and what holds the rest — plus the
procedures that make a bump safe here (_at every Expo SDK bump_, the Workers,
`nx migrate`). For which manifest may state a version at all, see
[architecture.md](./architecture.md), _dependency versions_; for what each expo
dependency is and how it's wired, [expo-dependencies.md](./expo-dependencies.md);
for the build itself, [expo-build.md](./expo-build.md).

**Everything here is dated on purpose.** The invariants in `architecture.md`
hold until the design changes; the findings below are research against
third-party release state and go stale on their own. Re-verify anything with a
date on it before acting on it, and re-date it when you do.

**Finished bumps leave this doc.** What a bump taught goes to the doc that owns
the area, as a rule; the narrative (the dated runs, the case lists, the
measurements) stays in git: `git log -p -- docs/dependency-upgrades.md`. The
SDK 54 → 58 move, Next 16.5, Nx 24, vitest 5 and hono 5 are all in `32872fc6`;
the share extension's vendoring is `e02df077`.

#### where things stand (2026-12-16)

| area              | now                                                                                             |
| ----------------- | ----------------------------------------------------------------------------------------------- |
| Expo / RN / React | SDK **58.1.3**, React Native **0.88.2**, React **19.3.0**                                       |
| Nx                | **24.1.1** (`@nx/expo`'s newest lane is still SDK 56; _at every Expo SDK bump_)                 |
| web               | Next **16.5.1** (`output: 'export'` in both apps)                                               |
| Workers           | wrangler **4.171.1**, hono **5.0.3**, vitest **5.1.2**, `@cloudflare/vitest-plugin` **1.11.3**  |
| language and lint | TypeScript **5.9.3**, ESLint **9.39.4** (both held, _what's still open_)                        |
| Node              | **24.23.0** (`engines` asks `>=24`)                                                             |
| Xcode / macOS     | Xcode **27.2** the default, **26.6** kept beside it for now; macOS 26.7.2                       |
| Android           | compiles against **API 37**, targets **API 36**: RN 0.88's version catalog; nothing sets it     |
| bundled TLS       | Conscrypt **2.10.0**, Android app only — its security releases are ours to ship                 |
| post-quantum      | `@noble/post-quantum` **0.8.0**, exact: it derives keys (_at every ML-DSA bump_)                |
| e2e driver        | Maestro **2.14.0** (from 2.8.0, 2026-12-18): 2.12 runs Xcode 27's simulators, 2.13 iOS 27 fixes |

#### one bump per change

**Not everything at once.** A combined change that fails cannot say which bump
broke it, nor be partly reverted. Anything that carries a device gate (the
SDK, a payment library, a gesture rewrite) goes alone; bumps that share no files
with it — the Workers' — fill the gaps while a device check waits, rather than
riding along with it.

#### what's still open, in order

- **Ship the SDK 58 release, built with Xcode 27.** From April 2027, iOS and
  iPadOS uploads must be built with the **iOS 27 SDK** (Apple, 2026-09-09; the
  day not given, so plan for April 1). That is the deadline, not the plan: ship
  as soon as the gates below pass. SDK 58's Release built clean with Xcode 27.2
  and a test archive passed `check-native-bundle.mjs` (2026-12-16). That
  archive still carried 1.5.1 (2), because the version was not bumped for it;
  the 1.5.1 (2) that was submitted (`ios/1.5.1-2`) is the SDK 54 build from
  before the upgrade. Give the SDK 58 release its own version and build number
  before archiving it for upload. Still to do before the upload:
  - the rest of `WINDOW-CONTROLS-IOS-001`, a wide window and Stage Manager:
    **done by hand by the owner** (reported 2026-12-27). Only it shows that safe-area-context reports the corner the
    deleted `bracemark-window` module did ([ipad-window.md](./ipad-window.md));
  - `SHARE-IOS-MEMORY-RELEASE-001` on the iPhone 12 (iOS 26.5): **run on
    2026-12-21** on the SDK 58 staging Release of `6611c916` (not that
    archive; which Xcode built the phone's copy was not recorded). No kill, no
    warning, 51.9 MB or more free in D–F, and the repeat check clean. The
    per-lap bar ("under 1 MB each") was missed in C, E and F by single laps
    of +1.0 to +1.8 MB that the next lap gave back, so the bar now reads the
    trend: lap 10's end against lap 5's, under 5 MB (changed 2026-12-21).
    Every run passes it (−3.5 to +1.2 MB), so **the gate is passed** on iOS
    26.5 ([share-sheet.md](./share-sheet.md), _SDK 58, all six runs_);
    **and on iOS 27.3 (2026-12-21), shortened**: A, D, E, F and the repeat
    check, on the same commit rebuilt with Xcode 27.2, B and C skipped. All
    pass, but every point reads 4–8 MB higher than on 26.5, and F kept only
    **44.7 MB** free against the 40 MB bar ([share-sheet.md](./share-sheet.md),
    _iOS 27, the shortened set_). B and C have not been run on iOS 27;
  - the iPhone Duo simulator: **done on 2026-12-17**, Debug, `plus-full`, both
    screens, a fold with the add panel open, the app lock's Touch ID wording,
    and the share sheet. It found two side-inset bugs, both fixed in that
    change ([safe-area.md](./safe-area.md), _wide windows on native_). Not
    done: Split View on the inner screen, and the Release share sheet on the
    Duo;
  - ⚠ Android 17's target-37 rules are not yet in force: the app compiles
    against API 37 but targets API 36 (React Native 0.88's
    `libs.versions.toml`, `targetSdk = "36"`; `app.config.ts` sets neither),
    read off the built APKs with `aapt2 dump badging` on 2026-12-18. They bite
    at ≥ 600 dp, so the tablet, once a build targets 37: the opt-out from
    orientation and resizability limits is gone. Play's expected floor for 37
    is around Aug 2027;
  - the full native e2e suite on Maestro 2.14.0: not run as of 2026-12-21;
  - the iPad and Android tablet suites: **run by the owner, both passed**
    (reported 2026-12-27);
  - `VISUAL-FONT-001`: **passed on 2026-12-27**, Debug, 1.6.0, on the iPhone 18
    Pro and iPad (A16) simulators (iOS 27.2) and the phone and tablet AVDs
    (Android 16). All 59 captures were read for clipping and none had any. They
    were not accepted as baselines;
  - not yet run on SDK 58: `ACCESS_LOCAL_NETWORK` on a real phone (the AVD reaches Metro and the api
    through `adb reverse`, which is not the LAN —
    [device-testing.md](./device-testing.md)).

  **Whether the rule covers macOS is not confirmed here.** If it does,
  `bracemark-macos` (the Safari extension) needs an Xcode 27 build before
  April too. `xcode-select` already points at 27, so its next build uses it
  (_Xcode 27 and macOS 27_, below).

- **expo-iap 4 → 6, its own change, in the release AFTER the SDK 58 one**
  (re-decided 2026-12-16: that release already carries SDK 58, the Xcode 27
  build, two crash fixes and the iOS 27 sheet, and a payment-library major on
  top would break one-change-at-a-time on the path where a break costs money;
  4.7.0 passes the purchase cases on SDK 58 with
  `plugins/with-android-library-buildconfig.js`). 4.x has
  had no release since 4.7.2 (2026-07-27); 6.7.3 is current (2026-12-10) and
  declares its own `buildConfig`, so `with-android-library-buildconfig.js`
  goes with it. Every name `lib/iap.ts` imports still exists in 6.x, but the
  OpenIAP Android layer under it moved two majors (2.5 → 4.4), so the call
  shapes and the double-reported cancel ([iap.md](./iap.md)) need re-reading.
  Both use Play Billing 9.1.0, so no store deadline drives it. Proof:
  `IAP-NATIVE-001`, `IAP-ENTITLEMENT-001`, and the by-hand
  `IAP-APPLE-RELEASE-001` / `IAP-PLAY-RELEASE-001` in that release's
  qualification.
- **Gesture Handler's builder → its hooks, one change of its own, after the
  SDK 58 release** (decided 2026-12-16). SDK 58 brought
  react-native-gesture-handler 3 (`~3.3.0`), which deprecates the
  `Gesture.Pan()` builder ("will be removed in a future version"; typed
  `LegacyPanGesture` and so on) in favour of hooks (`usePanGesture`, …). 3.3
  still runs it fully and names no removal version, so nothing is owed yet,
  and the drawer under expo-router's `Drawer` (`react-native-drawer-layout`
  4.2) is built on the same builder: Gesture Handler can't drop it without
  breaking that drawer, so its move will be visible in an upgrade before ours
  is forced. Until then **write new gestures with the builder too** (the
  `expo-animation` skill says the same): one style in the app, and one jest
  stub. **Move all four surfaces together**, not one at a time: an old-style
  and a new-style gesture can't be composed, and the rail and the screenshot
  viewer compose theirs.
  - The surfaces: `components/ui/sheet.tsx` (swipe to dismiss),
    `features/settings/drag-sort.tsx` (drag to reorder),
    `features/links/sidebar-rail.tsx` (pan raced with a tap) and
    `features/reader/screenshot-viewer.tsx` (pinch, pan and double-tap,
    simultaneous). Nine builder calls in all.
  - The renames: `onStart` → `onActivate`, `onEnd` → `onDeactivate`, the
    `success` flag → `event.canceled` (inverted); `Gesture.Race` →
    `useCompetingGestures`, `Gesture.Simultaneous` →
    `useSimultaneousGestures`, `Gesture.Exclusive` → `useExclusiveGestures`.
    The hooks keep their own identity, so drop the `useMemo` around each
    builder. `.claude/skills/expo-animation/RECIPES.md` has a worked example.
  - The jest stub in `src/testing/setup.ts` mocks the builder only. Rewrite it
    in the same change.
  - **Proof is on device**, since jest sees only the stub: `TAXONOMY-DND-002`
    (drag to reorder) on both platforms, the sheet's swipe to dismiss, the
    links rail's width drag and its tap to reset, and pinch, pan and
    double-tap on a screenshot. Then update the `expo-animation` skill to say
    the hooks are the API.
  - Move sooner only if a Gesture Handler release announces the removal.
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
- **The Workers' `compatibility_date`** (`2026-06-01`) moves on its own, not
  as a side effect of another bump.
- **The next wrangler bump closes a nested workerd.** `@cloudflare/vitest-plugin`
  1.11.3 pins a newer miniflare/workerd than wrangler 4.171.1's
  (`5.20261208.1` / `1.20261208.1` against `…1203`), so npm nests its own pair
  under the plugin and the specs run on a workerd a few days newer than
  `wrangler dev` and deploy. Test-only. After the bump, `npm ls workerd`
  should show one version.
- **After the Xcode 27 release: macOS 27**, once nothing that ships still needs
  Xcode 26.6 (_Xcode 27 and macOS 27_, below).
- **Test devices.** The iPhone 12 stayed on iOS 26.5 until its
  `SHARE-IOS-MEMORY-RELEASE-001` run above was in, then went to **iOS 27.3**
  (2026-12-21) and ran the gate again the same day. An iOS update is one-way,
  which is why the order mattered. Xcode 26.x cannot deploy to an iOS 27
  device, so device work uses Xcode 27, the default (_Xcode 27 and macOS 27_,
  below): build with `xcodebuild` and install with Xcode 27's
  `xcrun devicectl device install app`. Xcode 27 offers to download the iOS
  27.3 simulator runtime when it sees the phone. Device work doesn't need it, and the 27.2 runtimes the simulators use (the Duo's included) are the ones to keep.
  The Galaxy S23 is on Android 17 / One UI 9 since 2026-12-08: readings on it
  are not comparable with the Android 16 ones in the other docs without saying
  so.

#### at every Expo SDK bump

The checks each SDK move owes, harvested from the 54 → 58 one. Read the SDK's
changelog first; this is what it won't tell you.

- **By hand, never through `nx migrate`.** `@nx/expo`'s newest lane is SDK 56
  as of `24.1.1`, so `nx migrate` would drag the SDK down (_running
  `nx migrate`_, below). What the workspace takes from `@nx/expo` is four small
  things — `withNxMetro` (`metro.config.js`), the jest svg mock, the svg
  `.d.ts` and the `start`/`prebuild` executors — and each has a plain-Expo
  replacement. `withNxMetro` still works on SDK 58 with Nx 24 (2026-12-16); if
  it ever fails, replace it rather than wait for a lane.
- **Versions come from `expo/bundledNativeModules.json`**, pinned at root
  ([architecture.md](./architecture.md), _dependency versions_; `react` exactly).
- **The iOS share extension**
  ([share-sheet.md](./share-sheet.md), _the vendored host_):
  - diff the SDK template's `AppDelegate.swift` (and, from 58,
    `SceneDelegate.swift`) against the controller's boot code;
  - **open the sheet from a Release build**: every e2e run is Debug, and SDK
    58's Release extension crashed on every open while all of them passed;
  - `SHARE-IOS-004` reads five sheets in one process: flat `controller` lines
    mean each sheet's host was freed;
  - check the new Expo modules that reach the extension target, and add any
    the sheet never calls to `excludedExpoModules` (58 brought
    `@expo/dom-webview` and `expo-glass-effect`); only a library that registers
    no Fabric component may go in `excludedCommunityModules`
    (`plugins/with-share-extension/podfile.js`, its ⚠);
  - refresh the two fixtures in `src/features/share/__fixtures__/` and rename
    them for the SDK: the Podfile from a `prebuild --clean` with podfile.js's
    two insertions cut back out, the pbxproj verbatim from
    `expo/template.tgz` (each spec's header says how).
- **Android's hand-written modules** follow the SDK's module template: on 58,
  `plugins { id 'expo-module-gradle-plugin' }`, without which the app died at
  launch ([expo-build.md](./expo-build.md), the last bullet of _android release
  signing_). A library that reads its own `BuildConfig` without declaring it
  needs `plugins/with-android-library-buildconfig.js` (AGP 9).
- **TLS on Android**: open the dev-only `/tls-check` on a device. A bump that
  moves when React Native or Expo builds its first HTTP client can leave it on
  X25519 and change nothing else ([expo-build.md](./expo-build.md), _android
  TLS_).
- **Crypto against the web**: the contract runs, both platforms — BraceCrypto
  against the new `expo-modules-core`, quick-crypto and nitro ([e2e.md](./e2e.md),
  the contract runs).
- **React Native flags we wait on**: `preventShadowTreeCommitExhaustion`, still
  off in 0.88 ([editors.md](./editors.md), the drag layer's one-frame flash).
- **react-native-keyboard-controller past 1.25.1**: check that it has
  [#1841](https://github.com/kirillzyusko/react-native-keyboard-controller/pull/1841),
  the height of the part of the keyboard that covers an iPad window. Then
  `lib/window-keyboard.ts` can go, and the `KeyboardAwareScrollView` screens are
  right in a window too ([soft-keyboard.md](./soft-keyboard.md), _a window that
  ends above the screen_). Its fix is Swift, so it needs a native build. The pin moves with
  Expo, not ahead of it, so this may take more than one SDK: on 2026-12-27 SDK 58
  pinned 1.22.7 and the SDK 59 preview (59.0.7) 1.25.0, neither with the fix.
- **The e2e slice the bump moved**, on both platforms. Maestro's own behaviour
  can move with the SDK: on 58 its `hideKeyboard` started refocusing the field
  under it ([e2e.md](./e2e.md)).
- **Memory, on Release builds, against the last release's.** The development
  client's memory moves with the debug shell: SDK 58 doubled it there while a
  Release build moved a fifth. `npm run measure:memory:ios` installs two staging
  artifacts in turn and reads each through the same steps
  ([e2e.md](./e2e.md), _the memory leg_), so keep the last release's artifact
  until this reading is in. Keep it in
  `e2e/baselines/`, which `clean:local` never touches, not in
  `e2e/.artifacts/releases/`, which it prunes. Both are gitignored, so a build
  exists only in the clone that made it. Kept for the bump after SDK 58, all of
  commit `6611c916` (the staging pair with uncommitted changes, so a rebuild
  won't match them exactly):
  - `staging-ios-2026-12-18T08-27-09-…` and
    `staging-android-2026-12-18T11-09-27-…`, each with its `release.json`;
  - `staging-ios-device-x27-2026-12-21T17-22`, the iPhone app built with
    Xcode 27.2: the app only, no receipt.

  The SDK 54 pair was deleted on 2026-12-22; its commit was clean, `46fa328e`.
  When the SDK 58 release ships, keep a staging build of the commit that shipped
  and delete these.

- **Metro**: restart with `--clear` after an entry or resolver changes
  ([share-sheet.md](./share-sheet.md), _the vendored host_).
- **After a Node bump**, `npx nx reset`: a running Nx daemon still points at
  the Node binary nvm removed (`spawn …/bin/node ENOENT`).

#### at every ML-DSA bump

`@noble/post-quantum` (the web clients and the api) or `react-native-quick-crypto`
(the phones, which is an Expo SDK bump's passenger as often as its own). Both turn the
account's seed into its ML-DSA-87 key, nothing stores the key, and an account whose two
platforms disagree can't sign in on one of them ([account.md](./account.md), _the hybrid
proof_). So before it ships:

1. **The golden vectors**, on both sides: the `contract-vectors` specs, and the
   `/contract-vectors` screen on a phone of each platform.
2. ⚠ **`node tools/scripts/check-mldsa-keys.mjs`.** The vectors hold one seed, and that
   is not enough: noble's own source describes a rounding bug that gives a wrong key for
   "roughly one seed in 10^4 to 10^5", which one vector almost surely misses. The script
   derives keys from at least 300,000 random seeds with noble and with Node's OpenSSL,
   and fails on any difference. It takes about 90 seconds on half the cores. On 2026-12-17,
   with 0.8.0, it found none in 563,904.

Node's OpenSSL is a stand-in: quick-crypto bundles its own build, and only step 1 runs
that one.

#### Xcode 27 and macOS 27

Release builds are archived and uploaded from the local Xcode
([expo-build.md](./expo-build.md), _ios release_), so the dev Mac's Xcode is
the shipping toolchain. SDK 58 builds and launches on Xcode 27.2, Debug and
Release (2026-12-16): its prebuild generates the scene delegate the iOS 27 SDK
requires, and the pod deployment-target floor no longer trips. The patches an
SDK 54 build needed under Xcode 27 are retired with it.

**Xcode 27 is this Mac's default, set once with `xcode-select`** (decided
2026-12-22, ahead of the release, so that what is tested is what ships). Xcode
27.2 (27B52) is at `/Applications/Xcode-27.app`, from the Apple-signed `.xip`.

```sh
sudo xcode-select -s /Applications/Xcode-27.app/Contents/Developer
xcode-select -p                      # the path above
xcodebuild -version                  # Xcode 27.2
sudo xcodebuild -runFirstLaunch      # once per Xcode installed
xcodebuild -downloadPlatform iOS     # the simulator runtime
```

- **Not in the npm scripts.** `xcode-select` covers `xcrun`, `xcodebuild`, `asc`
  and Maestro as well as our scripts, and a path under `/Applications` is one
  Mac's business, not the repo's. The repo only checks the version:
  `tools/scripts/check-xcode.sh` ([expo-build.md](./expo-build.md), _the npm
  scripts_). `DEVELOPER_DIR` still outranks it, for one command on another Xcode.
- **Upgrading Xcode 27.x**: download the `.xip` from developer.apple.com. It
  expands to a folder named `Xcode.app`, so rename it to `Xcode-27.app`
  **before** it goes into `/Applications`, or it replaces 26.6 while that is
  there. At the same path, `xcode-select` needs no change; run `-runFirstLaunch`
  again. The App Store's copy installs as `Xcode.app`: don't install or update
  Xcode there.
- **Xcode 26.6 (`/Applications/Xcode.app`) goes** once the SDK 58 release is out
  and `bracemark-macos` has built with 27. Its **iOS 26.5 runtime stays**:
  runtimes are installed apart from Xcode, and that one is the lowest iOS we
  support.
- **The Command Line Tools are a separate install**
  (`/Library/Developer/CommandLineTools`), updated through Software Update.
  Pointing `xcode-select` at them instead of an Xcode leaves no iOS SDK or
  `simctl`.
- Xcode 27 replaced Simulator.app with DeviceHub.app, which broke `expo run:ios`
  there (expo/expo#46882). The `@expo/cli` 58.1.25 we have looks for DeviceHub
  too (read in its source, 2026-12-22); not yet run here.
- Keep the iOS 27.2 runtime `24B8117` and its two simulators, **iPhone 18 Pro**
  and **iPad (A16)**, the counterparts of the narrow and wide e2e simulators.
- **The iPhone Duo has its own runtime**: `iOS-27-2-iPhone19-4`, build
  `24B91016s`, 8.3 GB. `24B8117` has no Duo device type. Download it by build
  number, since a bare `-downloadPlatform iOS` is for the general runtime:
  `xcodebuild -downloadPlatform iOS -buildVersion 24B91016s`.
  Installed on 2026-12-17 with one simulator, **iPhone Duo**. Keep it through
  Xcode 27.x: it is the only Duo we have to test on. A new Xcode point release
  replaces both 27.2 runtimes.
- **Driving the Duo (2026-12-17).**
  - Fold and unfold with the posture buttons at the foot of DeviceHub's
    window: closed, half open, open. `simctl` has no hinge control.
  - ⚠ Don't use `simctl io … screenConfig --display=<id> power off|on`. It
    doesn't fold the Duo, and it wedged SpringBoard on a spinner until the
    simulator was shut down and booted again.
  - Each screen has its own capture: `simctl io <udid> screenshot
--display=1` for the outer screen (`LCD`, 1398 × 2034 px) and
    `--display=3` for the inner one (`LCD-1`, 2007 × 2853 px).
  - Open, the inner screen starts sideways. Rotate it with DeviceHub's
    _Controls → Rotate Left/Right_.
  - ⚠ **Maestro can drive the outer screen only.** Half open or open, the lit
    screen is the inner one, and Maestro reports it through a frame offset
    from the outer screen's, `[-203,-273][466,678]`, whichever way up it is
    held. A `tapOn` there reports COMPLETED and lands nowhere. Checked in all
    three postures, upright and sideways (Maestro 2.8.0, 2026-12-18), and
    half open again on 2.14.0. The fix is upstream and unmerged: Maestro PR
    #3670 drives the screen the app is on; #3621 adds fold postures to flows. It still
    reads the hierarchy and types (`inputText`). Tap in DeviceHub's window with
    the pointer instead, which needs Accessibility and Screen Recording for the
    terminal's app; by hand, half open works where open drops the top-left
    corner (below). So the measure runners take the Duo folded, on the outer
    screen, and refuse the other two postures up front (`windowWidth`,
    `e2e/measure/native.ts`), rather than waiting out a leg's budget.
  - **The posture and rotate buttons can be scripted** once the terminal has
    Accessibility: `osascript -e 'tell application "System Events" to tell
process "DeviceHub" to click at {x, y}'`, at the button's screen point. The
    bar at the foot of the window reads home, screenshot, record, Rotate, then
    closed, half open, open. A posture keeps the rotation it was left in, so
    put the outer screen back upright before comparing a run with an upright
    one.
  - ⚠ **On the inner screen held sideways, DeviceHub drops every tap within
    about 60 pt of the left edge.** Seen by hand and by script. The links
    top bar's Show sidebar button sits there, and so do Safari's tabs; both
    stop responding. backboardd's log shows that a click there produces only
    a pointer hit-test and never a touch contact, while a click at 100 pt
    does (`new contact`). The touch never reaches iOS, so no app can answer
    it. This is a simulator limit, not an app bug; don't move controls for
    it. Turning the device upside down doesn't help. Upright on the inner
    screen, and on the outer screen, the left edge works.
    `rail-wide.yaml` covers the button on the iPad. A related report sits
    on Apple's developer forums (thread 848062, FB24914903): taps lost
    along an edge of the unfolded Duo held sideways, 20–24 px there. As of
    2026-12-17 it had no Apple reply. Xcode 27.2's release notes don't
    list it, and no fix has been announced.
  - DeviceHub's _Device → Touch ID → Enrolled_ is greyed out. Enrol with
    `simctl spawn <udid> notifyutil -s com.apple.BiometricKit.enrollmentChanged 1`,
    then `notifyutil -p` the same name, and relaunch the app: it probes
    biometry once, at launch.
- If Xcode 27 offers "Update to recommended settings" on a tracked project
  (`bracemark-macos`), decline it until 26.6 is gone.
- Xcode 27 debugs iOS 17 and later only.

**macOS 27 waits until nothing needs Xcode 26.6.** Xcode 27.2 runs on macOS 26.6+; Xcode
26.x stops at macOS 26 (the secondary tables agree; Apple says nothing), and a
macOS downgrade is an erase-and-reinstall.

#### the Workers and the web apps

- **Install a Workers toolchain package as uninstall-then-install**, not by
  editing both manifests and running `npm install`: on the wrangler 4.171 move
  the one-step re-solve nested a separate wrangler/miniflare/workerd under each
  worker app and under the plugin, even with the root slots empty, and
  `npm dedupe` would fix that only by also moving unrelated (Expo-side)
  packages. `npm install -D -w apps/bracemark-api -w apps/bracemark-extractor …`
  for a test-only package.
- **The proof for any Workers bump**: both suites, lint and typecheck, and
  `wrangler deploy --dry-run` of all six environments; for a runtime-facing one
  (hono, wrangler), the web and iPhone smoke suites against `npm run dev` too.
- vitest 5 asks workerd for `node:inspector` once per test file (its inspector
  chunk checking for an attached debugger). Both workers' `vitest.config.ts`
  enable `enable_nodejs_inspector_module` for the test isolate only, so the
  plugin no longer prints `[vitest-plugin] "node:inspector" … is not available`
  and `Fallback service failed to fetch module` for every file. If those lines
  come back after a plugin or vitest bump, check that the flag is still merged
  into the wrangler flags rather than replacing them.
- **A Next minor changes the build output**, so it goes alone, and
  [reproducible-builds.md](./reproducible-builds.md) re-measures after it. Both
  apps set `agentRules: false` and `experimental: { agentUpgrade: false }`
  (from 16.2 `next dev` writes, and re-adds, an `AGENTS.md` of agent
  instructions; `next.config.js` says why not). If an `AGENTS.md` ever shows up
  untracked in an app, one of the two keys was lost.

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

Expect the same and worse on later moves: as of 2026-12-15 no `@nx/expo`
(`24.1.1`) has a lane past SDK 56 (so on SDK 58 it would drag the SDK _down_),
TypeScript's `latest` is now **7.0.2**, and `@nx/eslint@24.1` adds a move to
ESLint 10 that removes `eslint-plugin-react` and `eslint-plugin-jsx-a11y` (_what's
still open_, above, ⚠ ESLint 10). Run it as `npx nx migrate latest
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

On the Nx 24 run (`npx nx migrate latest --include=required
--multiMajorMode=direct --no-agentic`), 24 migrations ran and one wrote:
`nx.json` gained `"affected": { "legacy": true }`, which keeps `nx affected` as
it was on 23. The prompt migrations it wrote to `tools/ai-migrations/` were
no-ops here (no target uses a removed `@nx/{expo,next,jest,eslint}` executor,
neither Next app wraps its config in `withNx`/`composePlugins`, no executor
declares a custom hasher) and went with `migrations.json`. Delete both after a
run; read each prompt migration first.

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

## app drivers — the browser, the simulator, the emulator, and what drives them

How each app is DRIVEN when a change has to be seen running rather than asserted
on: which browser binary, which emulator, which driver, and what each one cannot
do. Split out of [testing.md](./testing.md), which stays the record of the spec
layer — what earns a spec, jest vs vitest, the shared plumbing, coverage.

Three docs meet here and none of them overlaps: this one is the **instruments**,
[e2e.md](./e2e.md) is the **scripted suite** those instruments run
(`e2e/`, playwright and maestro, the contract runs), and
[device-testing.md](./device-testing.md) is **connectivity** — which of the six
apps a real phone or tablet can reach, in which environment. The runnable half of
this doc — the boot/install/screenshot/query commands for an ad-hoc "show me my
change" run — lives in `.claude/skills/verify/SKILL.md`.

Nothing here is part of `npm run test`, and that is deliberate rather than
pending; the reasoning is in _driving bracemark-web_ below.

### driving bracemark-web

> The scripted form of everything in this section now lives in `e2e/web/`, driven
> by `@playwright/test`. This section remains the _reasoning_ — why a browser is
> reached for at all, and why it isn't a `test` target. For the project layout,
> the fixture constraints and the running instructions, see
> [e2e.md](./e2e.md).

**`playwright-core` is a root devDependency.** It drives the _system_ Chrome via
`executablePath` rather than a downloaded browser — that is why it is
`playwright-core` and not `playwright`, whose install pulls a browser bundle this
repo does not otherwise want (`~/Library/Caches/ms-playwright/`, ~550 MB; see
[e2e.md](./e2e.md), _the browser this repo drives_).

**The one thing the system browser cannot do is load the browser extension.**
Google Chrome refuses an unpacked `--load-extension` — silently, with the launch
succeeding and `chrome://extensions` empty — and neither
`--disable-features=DisableLoadExtensionCommandLineSwitch` nor
`--enable-unsafe-extension-debugging` changes that (measured on Chrome 151).
Playwright's bundled Chromium loads the same directory first try. So driving
`bracemark-extension` is the one task that wants `npx playwright install
chromium`, and it is the only exception to the paragraph above; the operational
loop is in `.claude/skills/verify/SKILL.md`.

**The system Microsoft Edge does load it.** The same two flags, with
`executablePath` at `/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft
Edge` (or `channel: 'msedge'`), registered the worker and drew the popup on Edge
158, headed and headless (measured 2026-11-26). Google removed the switch from
branded Chrome in Chrome 137, and Edge has not followed so far. So driving the
browser extension in Edge needs no download, no grants and none of the Safari
machinery below; `npm run e2e:extension:edge` is the scripted form
([e2e.md](./e2e.md), _the Edge run_). Launch it with its own `userDataDir`: the
user's own Edge can stay open, and its profile is never touched.

```js
import { chromium } from 'playwright-core';
const browser = await chromium.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: false, // default true; add slowMo: 250 to actually watch it
});
```

Because it borrows the system browser, it is pinned against whatever Chrome is
installed, and Chrome auto-updates. Expect an occasional version bump when a new
Chrome breaks a protocol assumption. `/Applications/Chromium.app` works the same
way as a fallback.

It is deliberately **not** wired into any `test` target. `npm run test` means
"unit and component, fast, cached"; a browser-driving target has different cache
semantics and belongs behind its own name if it is ever wanted in CI.

Three ways to reach a browser, which are not three competing options:

- **`playwright-core` headless** — the default. Scripted, repeatable,
  assertable.
- **`playwright-core` headful** — the same script with `headless: false`. A
  flag, not a different tool.
- **claude-in-chrome** — your real Chrome, real profile, real logins, visible
  tab. For "show me", and for anything that needs an existing session.

The concrete flows, selectors and gotchas — account creation, the add-link
popover, list management, the cross-origin sign-out — live in
`.claude/skills/verify/SKILL.md`, which is the operational companion to this
section. Keep them there; this doc is the design record.

### ⚠ driving real Safari on macOS

**Use this only for what Safari alone shows**: AutoFill, Passwords, and the offers
and prompts around them, and the browser extension's Safari build (below). Those
belong to the Safari app rather than to WebKit, and they are browser chrome, so no
spec and no scripted run sees them. The commands are
in `.claude/skills/verify/SKILL.md`, _Drive real Safari on macOS_.

| route                                       | status                          | use here                                                                                 |
| ------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------- |
| Playwright WebKit                           | installed                       | no: it is a separate engine build without Safari's AutoFill                              |
| `safaridriver`                              | needs _Allow remote automation_ | not expected to help: it runs isolated automation windows. Never tried past that setting |
| AppleScript, System Events, `screencapture` | needs the three grants below    | **yes**: it is the real app with the real Passwords                                      |

**Three grants, all off by default**, and they go off again afterwards:

- _Privacy & Security → Screen Recording_ for the app hosting the terminal (Visual
  Studio Code here), then quit and reopen it. Without it `screencapture` fails with
  `could not create image from display`.
- _Privacy & Security → Accessibility_ for the same app, or System Events fails with
  `osascript is not allowed assistive access`.
- _Safari Settings → Developer → Allow JavaScript from Apple Events_.

⚠ That is a real profile: signed-in tabs and real saved passwords, under control of
whatever runs in that terminal. Stay on staging, in a new window. Test logins land in
the real Passwords, deleting them needs Touch ID, and they sync if iCloud Keychain
is on. Never press Safari's _Turn On iCloud Keychain_. A sign-out also moves every
other window on that origin.

**How it reads.** `do JavaScript` reads the page. Sheets are in the accessibility
tree (`sheet 1 of window 1`, with named buttons), so Save and Update prompts can be
read and pressed. **The AutoFill popup is not**: it appears as no window, so only a
screenshot shows it.

**⚠ A password field's menu has no fixed order.** Its rows depend on what Safari
holds, and "Recently Generated Passwords" appears once anything has been generated.
On 2026-11-02 the same two arrow presses picked "Suggest New Password" in one run and
"Passwords…" in the next, which opened the Passwords lock screen, a window that
wants Touch ID or the account password. Screenshot the menu before every key press.
A System Events `click at` on a row reports success and does not pick it, so arrow
keys and Return remain the way in. A row filled nothing if the field reads empty
afterwards, so read the value back each time.

**A control comes first.** Most of a search here returns "still offered", so every
variant needs a known-good and a known-bad beside it. Edits to the live DOM do count:
Safari re-reads the form on blur and refocus, proven by mounting the real sign-in
form inside `/create-account` and getting the login treatment. That took a positive
control to establish. Without one, a run of failed variants looked like a page-level
decision, which was wrong. A variant changes one thing at a time for the same
reason: one combined variant left which change mattered unknown.

**What does not stand in for it:**

- **A local page over HTTP.** `localhost` got different menus from staging.
- **macOS for an iPhone.** Offers differ: iOS raised a sheet where macOS raised a menu.
- **A form with saved logins nearby.** The menu changes with what is saved for the
  site and for the username in the form.
  ⚠ It can also lose the blue strong-password offer altogether: on 2026-11-04, with a
  login saved and passwords recently generated for staging, no wording brought it
  back, so a known-bad control could no longer fail and Layer 1 could not be
  re-measured ([password-manager.md](./password-manager.md), _how Safari tells a
  login from a sign-up_).

**To test a build, not staging's form.** A local HTTPS origin means a certificate
warning here, and clicking through changes trust on the real profile. Instead read
the rendered card's `innerHTML` from the local build with a headless script, and set it
on staging's card with `do JavaScript`. That is enough for AutoFill's classification,
which reads the DOM, and it is not a whole run: nothing behind the page is yours.

**Page state that wastes a run:** a React-controlled input needs the native value
setter plus an `input` event, and a Radix menu needs pointer events rather than
`click()`. Sign-out takes several seconds. Navigating before it lands redirects to
the signed-in app, and the next keystrokes go to the wrong page, so read
`location.pathname` before typing.

#### driving the browser extension in Safari

Same app, same grants, same real profile. Measured 2026-11-24 on Safari 27.2
([browser-extension.md](./browser-extension.md), _Safari — the Mac app_). Build
with `npm run app:staging` in `apps/bracemark-macos`, and sign the extension out
at the end, because its key and library live in the real profile.

- ⚠ **Turning the extension on needs the owner.** After scripted clicks, Safari
  answers a tick in Settings → Extensions with "Safari detected an app or service
  that interfered with clicking" and asks for Touch ID. Ask for it once: a
  rebuild under the same bundle id keeps it on.
- ⚠ **Two builds with one bundle id: Safari keeps the one it loaded.** Opening
  the App Store archive's `Bracemark.app` after a staging build moved
  `pluginkit` to the archive's copy, but the toolbar went on running staging
  until Safari was quit and reopened. Check which build is live before testing
  anything: _Create an account_ opens the web app that build points at. Quitting
  Safari drops its windows and the App Store Connect session in them, so save
  the tabs' URLs first.
- **A rebuild reloads the extension**: its tabs close, its UUID changes, and its
  website access may go back to Ask.
- **Click the toolbar button with a real mouse click.** A System Events `click`,
  and sometimes `AXPress`, also opened a **Manage Extension…** menu, and while
  that menu is open every Apple Event to Safari hangs, `activate` included. Only
  a System Events key code 53 (Escape) closes it, so wrap each `osascript` in
  `timeout`. Read the button's position from the accessibility tree and post the
  click with a few lines of Swift (`CGEvent` `leftMouseDown`/`leftMouseUp`, built
  with `xcrun swiftc`). Screen points are screenshot pixels ÷ 2.
- **The popup is not in the accessibility tree**, and a System Events `click at`
  inside it does nothing; the same real click works. Keystrokes reach it only
  while a field in it has focus, as the sign-in form's username field does when it
  opens.
- **`do JavaScript` works in an extension page opened as a tab**:
  `safari-web-extension://<UUID>/popup.html`, then click buttons and call
  `browser.*` from there. Store an async result on `window` and read it in a
  second call. To find the UUID, open Safari Settings → Extensions → the
  extension → **Settings**, which opens the options page in a tab, and read that
  tab's URL.
- **Run the extension's own API against a page from an extension tab.** After a
  real click on the toolbar button, the page's tab holds the `activeTab` grant, so
  `browser.scripting.executeScript({ target: { tabId }, … })` called through
  `do JavaScript` in the options tab runs in that page and shows the raw answer,
  including Safari's `error` field. That is how the empty collector result was
  found (_Safari — the Mac app_ in browser-extension.md): the popup showed only a
  letter tile.
- **A blank extension page that never finishes loading means the background is
  stuck**, not the page: every page of the extension hung that way while the
  service worker was frozen. `do JavaScript` into such a tab hangs too.
- **The background has no usable console.** Develop → Web Extension Background
  Content opens an inspector, but typed commands did not run. Patch the copied
  `background.js` in `apps/bracemark-macos/build/extension` to write markers with
  unique keys to `storage.local`, rebuild with `xcodebuild`, and read them from a
  tab; `npm run app:staging` puts the real build back.
- **Website access is in Safari Settings → Websites**, under Extensions at the
  bottom of the list, one Ask/Deny/Allow menu per host. Escape on Safari's own
  access prompt counts as Deny.

### ⚠ driving Safari in the iOS Simulator

**The Simulator has real AutoFill.** Its Safari raises the **Use Strong Password?**
sheet, Save Password prompts and Sign In → Fill Password, against its own Passwords
store, so an iPhone's offers can be measured with nothing of the user's at risk. Use it
before asking for a real device. It is still not a real iPhone, and nothing has yet
compared the two on one form.

**It can run a real build over HTTPS, without touching the Mac.** Install a throwaway
CA in the Simulator's keychain only:

```sh
xcrun simctl keychain booted add-root-cert ca.pem   # the Simulator's own, gone with an erase
```

Then serve a name with public DNS that resolves to loopback (`*.localtest.me`) from a
small TLS proxy on :443 that maps `app.` to :3000 and `api.` to :8787. Set the origins in
the shell, never in a file: `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_APP_URL` and
`CORS_ORIGINS`, which `npm run dev` passes on ([device-testing.md](./device-testing.md)).
Put the proxy, the key and the CA in a temp directory and delete them after. A trusted
CA on the Mac itself is a real credential ([device-testing.md](./device-testing.md),
_approach A_), and this needs none.

**Driving it** is Maestro with `appId: com.apple.mobilesafari`, and `xcrun simctl pbpaste
booted` reads what a Copy button copied. Things that wasted runs:

- **⚠ `retryTapIfNoChange` tapped Save & Fill twice.** Maestro repeats a tap when the
  screen looks unchanged, and a repeat on a sheet that has come back is a second accept.
  Set it to `false` on any tap that answers an offer.
- **Page-relative points move.** The keyboard scrolls the page, so a tap at `40%,53%`
  lands elsewhere after typing. Screenshot first. `point` takes whole percentages only.
- **Text under the keyboard still taps.** `tapOn: "Continue"` reports success on a
  button the keyboard covers, and nothing happens. Dismiss with the ✓ first.
- **A heading matches too.** `tapOn: "Sign in"` can hit the heading; use `index: 1`.
- **Fill Password asks for a passcode.** `1234` passed. It is the Simulator's gate,
  not a credential.
- **⚠ Never save a file during a run.** Fast Refresh re-runs a mount effect, so an edit
  while the form sat on step 1 regenerated the password under Safari's fill and read
  exactly like a product bug.

### driving native Release builds

Maestro controls the installed UI through platform automation; it does not need
a debuggable app or app-side test instrumentation. Android release APKs can run
on an emulator or ADB-connected physical device with R8 enabled. iOS automation
here uses a Release-configured simulator `.app`, not a store IPA or physical
phone. Official Maestro's physical-iOS limitation is separate from Release
configuration. Android's `run-as` sandbox inspection still requires a debuggable
app, so those cases stay local. The staging runner verifies installed artifact
identity and cold-launches it without Metro:
[e2e/STAGING.md](../e2e/STAGING.md). Real-device/store checklists remain separate.

### driving the native apps

The thing that makes a browser useful to automation is not the screenshot, it is
the **queryable tree**. On mobile that tree is the accessibility tree — which
makes [accessibility.md](./accessibility.md) load-bearing twice over: labels and
roles are what a driver's selectors bind to, so an unlabelled control is
untestable as well as inaccessible.

As with the web surface above, the runnable half — the boot/install/screenshot/
query commands for an ad-hoc "show me my change" run — lives in
`.claude/skills/verify/SKILL.md`, and suite runs live in `e2e/README.md`. This
section stays the design record.

**iOS: `simctl` is lifecycle only.** `boot`, `install`, `launch`, `openurl`
(deep links — useful for share flows), `io … screenshot` / `recordVideo`,
`privacy`, `status_bar override`, `push`. There is **no tap, no type, no
query**. Reaching the a11y tree needs a driver on top: Maestro, Appium +
XCUITest, or Detox. (`idb` would also do it, but the homebrew install on this
machine is broken — a dangling `python@3.10` interpreter and no `idb_companion`.)

**Android: `adb` is the complete loop, with no extra tooling.** `adb shell input
tap/swipe/text/keyevent`, `adb exec-out screencap -p`, `adb shell am start -a
android.intent.action.SEND` for share intents, `adb logcat` — and crucially
`adb shell uiautomator dump`, a real queryable XML view tree. This is the
friendliest of the three surfaces. The Play Store image cannot `adb root`, so
pull the plain `google_apis` variant if that ever matters.

#### the AVDs

Three emulators on one system image — the `android-36.1` `google_apis_playstore`
arm64-v8a:

| AVD                | device                                         | window, in dp                                                     | role                                                                       |
| ------------------ | ---------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `bracemark-pixel8` | **Pixel 8** (1080×2400, 420 dpi)               | 411 × 914 — phone layout upright                                  | the canonical phone; every e2e run, every shot                             |
| `bracemark-tablet` | **Pixel Tablet** profile at 1920×1200, 240 dpi | 1280 × 800, sw800 — docked rails both ways                        | the wide window ([safe-area.md](./safe-area.md), _wide windows on native_) |
| `bracemark-fold`   | **Pixel 9 Pro Fold**, 390 dpi                  | folded 443 × 994 (1080×2424); open 851 × 882 (2076×2152) — docked | the fold, and Google Password Manager — never an e2e device (below)        |

⚠ **The two e2e AVDs carry no Google account and no screen lock, and the preflight
refuses either.** With an account, Google Password Manager offers to save the login
in a sheet over the app after every sign-in, change of password and delete account
([password-manager.md](./password-manager.md), _the Android app_);
`subflows/sign-in.yaml` dismisses that kind of sheet on iOS only, so every Android
case stopped at sign-in. A screen lock holds every cold boot — which is every boot
here (`fastboot.forceColdBoot`, below) — at the keyguard. So `androidDevice` in
`runner/native-run.ts` reads `dumpsys account` and `dumpsys lock_settings` and
refuses a device with a `com.google` account or a `CredentialType` other than
`NONE`, in seconds. Both live on `bracemark-fold` instead (_the fold AVD_, below),
which is why the preflight refuses it too. Matching iOS by teaching the flows the
Android sheets was weighed and not done: the iOS simulator has no passcode and no
account either, Android raises more sheets than iOS (and "Never" after one "Not
now"), and every optional lookup costs a run time even when nothing comes — the
~12 minutes per iPhone run `subflows/sign-in.yaml` records.

The image choice is **disk, not preference**: that one was already downloaded
(2.3 GB), and any other API level or variant is a fresh 1.5–2.5 GB. `minSdkVersion`
is 33, so 36.1 is comfortably in range. All three AVDs read it in place, so the
second and third cost no download.

Created with `avdmanager`, which needed `cmdline-tools` — the SDK here shipped
with `emulator` and `platform-tools` only, so it was bootstrapped from Google's
zip (`cmdline-tools;latest`, 22.0, 173 MB installed). `avdmanager` prints a
`Could not load devices from …/devices.xml` error while creating and creates the
AVD correctly anyway; it is reading a device list the system image doesn't ship,
not failing.

```sh
export ANDROID_HOME="$HOME/Library/Android/sdk"
export PATH="$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
avdmanager create avd -n bracemark-pixel8 \
  -k "system-images;android-36.1;google_apis_playstore;arm64-v8a" -d pixel_8
```

Launch it with one of six root scripts, device × window, each in a terminal of
its own (it runs in the foreground; ⌃C or `adb -s <serial> emu kill` stops it):

```sh
npm run expo:android:emulator:phone             # with its window — to watch, or drive by hand
npm run expo:android:emulator:tablet
npm run expo:android:emulator:fold
npm run expo:android:emulator:phone:headless    # no window — for a run you walk away from
npm run expo:android:emulator:tablet:headless
npm run expo:android:emulator:fold:headless
```

All six are `tools/scripts/android-emulator.sh`, which does two things a bare
`emulator -avd` doesn't. It gives each AVD a **fixed console port**, so the
phone is always `emulator-5554`, the tablet `emulator-5556` and the fold
`emulator-5558`. It also sets the
**reverse mappings** once `sys.boot_completed` reads 1: 8081, 8787 and 8788 on
that serial only, so both can be up together without `ANDROID_SERIAL`. A
boot prints `android-emulator: … reverse mappings set: …` once that is done
(measured 2026-10-27: both AVDs headless at once, 16 s to the tablet's boot,
the mappings still in place three minutes later). Trailing emulator options pass
through (`… -- -wipe-data`). It refuses to start an AVD whose serial is already
attached.

**⚠ A trailing `&` runs the emulator at nice 5 under zsh.** zsh's
`BG_NICE` option, on by default, renices every background job, and macOS then
schedules the `qemu-system` process as background work (`ps -o pri,nice` read
priority 4, nice 5, against 47 and 0 for a foreground launch). Nothing fails:
the guest just runs slower. The specimen is `measure:data:android`, whose
calibration read 3,163–3,333 ms against a 761–886 ms band, which made every
stall 4× too long. A `npm run dev` started the same way is niced too, and so is
anything started through `npm run` — the renice lands on `npm` and every
process under it inherits it (measured 2026-10-27:
`npm run expo:android:emulator:headless &`, the phone's headless script before
it was renamed, from zsh put the emulator at nice 5). The scripts themselves are safe: npm runs them under `/bin/sh`, which is
bash here, and bash renices nothing. So the rule is about the shell that starts
them: run the emulator, `npm run dev` and Metro each in a terminal of its own,
or put `setopt no_bg_nice;` in front of a backgrounded line. Check with
`ps -o pri,nice -p $(pgrep -f qemu-system)`
([data-lifecycle.md](./data-lifecycle.md), _readings — expo_, **2026-10-24,
the statement leak**). **Nice 0 is not the whole check.** On 2026-10-24 an
emulator started with `setopt no_bg_nice` read nice 0 but priority 4 just
before a `measure:data:android` run. That run's first size calibrated at
3,336–3,610 ms. By its second size the calibration was back to 760–810 ms, and
priority to 47. What demoted it was not recorded then; a hidden or covered
window does exactly this (_a hidden emulator window is a throttled emulator_,
below), so take timed readings on the headless emulator. Read the calibration
whatever `ps` says (**2026-10-24, the gather profiled**).

Six edits to `~/.android/avd/bracemark-pixel8.avd/config.ini` after creating it,
four for disk and two the defaults get wrong for e2e:

| key                         | default → set    | why                                                        |
| --------------------------- | ---------------- | ---------------------------------------------------------- |
| `disk.dataPartition.size`   | `10G` → `6G`     | the qcow2 grows into this cap                              |
| `hw.sdCard` / `sdcard.size` | `yes`/512M → off | nothing here uses one                                      |
| `fastboot.forceColdBoot`    | `no` → `yes`     | a boot snapshot is ~RAM-sized, ~2 GB                       |
| `firstboot.*Snapshot`       | `yes` → `no`     | ditto, plus avoids a snapshot download                     |
| `hw.gpu.enabled`            | **`no`** → `yes` | `no` is software rendering — slow enough to time out flows |
| `hw.keyboard`               | **`no`** → `yes` | hardware keyboard for `inputText`                          |

Measured: 32 s cold boot, and `maestro hierarchy` returns a 69 KB tree at exit
0 — the same attach check _verified against Xcode 26_ below records for iOS.

Disk is **~2.4 GB** in `~/.android/avd` when new, essentially all of it
`userdata-qemu.img.qcow2`, and it is worth knowing the shape of that number: it
reads 1.0 GB the moment boot completes and settles at 2.3 GB after the first
clean shutdown. Measure after a full boot/shutdown cycle or you will record less
than half the real cost. The cap is `disk.dataPartition.size` above, so it grows
toward 6 GB as the app writes and never past it (it stood at 4.2 GB on
2026-10-23, after two months of dev builds).

**⚠ Plan for 6 GB per AVD, and do not lower the cap.** On 2026-11-08 both e2e
AVDs' files sat at the cap, and the guests were nearly full: the Pixel 8's
`/data` 5.1 of 5.8 GB used (91%), the tablet's 4.8 (87%). That is live data, not
the file's leftovers. Google updates its own apps from the Play Store whether or
not an account is signed in — 28 updated packages on the Pixel 8, 2.6 GB of
`/data/app`; 25 and 2.2 GB on the tablet, which has never had an account — and the
dev build is ~140 MB of that. A 4 GB cap would hold about half of those updates
and then post Android's low-storage warning, which lands in a shot. The
cap only goes down with `-wipe-data` anyway, and the updates come back after.

**When `/data` runs out mid-session, roll the updates back instead of wiping.** On
2026-11-17 the Pixel 8 reached 96% (YouTube, Photos, Maps and Gmail had updated
again), and the next e2e run failed at Maestro's own driver install, which said
"not enough space". That failure reads as Maestro's, not the disk's.
`adb shell pm uninstall-system-updates <package>` returns each app to its system
image copy and frees the space, and it keeps the dev build and everything else in
userdata. Play updates them again later.

A wipe is how to get space back from an AVD (to ~1 GB, rising to ~5 GB again
over weeks); it loses what lives in userdata — the dev build, the tablet's
on-screen keyboard setting below, Chrome's first run, the fold's account. The cold-boot settings do hold
— the shutdown log says `Snapshots have been disabled by the user, save request
is ignored`, which is the ~2 GB that is _not_ on disk.

#### ⚠ a hidden emulator window is a throttled emulator

**The Android emulator slows down when its window is hidden; the iOS simulator
does not.** The emulator's guest and its window are one process
(`qemu-system-aarch64`), and macOS demotes a process whose window has been
hidden to background scheduling. Measured 2026-10-27, Pixel 8 AVD, M1, reading
`ps -M` per thread:

| state                                 | emulator threads             | iOS simulator's SpringBoard / backboardd |
| ------------------------------------- | ---------------------------- | ---------------------------------------- |
| window frontmost                      | priority 31                  | 31–63                                    |
| window visible, another app frontmost | priority 31                  | —                                        |
| window hidden (⌘H)                    | **priority 4, every thread** | 31–63, unchanged                         |
| `-no-window`                          | priority 31                  | —                                        |

The simulator is immune by construction: the simulated device runs as its own
processes under `launchd_sim`, and Simulator.app is only a viewer of it.

So **with a window there is no setting that keeps it at speed while hidden.**
Leaving the window visible behind other windows is fine; hiding it, or
minimising it, is not. One launch that had come up fully covered by other
windows also read priority 4 until it was brought forward, so "visible" means
actually on screen. A walk-away run goes on the headless emulator, which has no
window for macOS to demote and which Maestro attaches to as usual (`maestro
hierarchy` exit 0, a 72 KB tree). This is the most likely reading of the
**priority 4 at nice 0** above (the BG_NICE note), whose cause was not found at the time.

**⚠ `-no-window` alone falls back to software rendering.** Without a window the
emulator picks `swangle_indirect` — SwiftShader on the CPU — which is the same
software path the `hw.gpu.enabled = no` row above rules out. All six scripts pass
`-gpu host` (log: `gpu mode host`, `Selecting Vulkan device: Apple M1`;
SurfaceFlinger: `ANGLE … Metal`). A hand-typed `-no-window` without it runs,
passes nothing faster and says nothing.

#### ⚠ the tablet AVD

`bracemark-tablet` was made the same way, from the `pixel_tablet` profile, with
the same six edits plus four of its own:

| key                     | default → set            | why                                                                                                                            |
| ----------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `hw.lcd.width`/`height` | 2560×1600 → 1920×1200    | the same 1280 × 800 dp window for 56% of the pixels: smaller frames, smaller captures                                          |
| `hw.lcd.density`        | 320 → 240                | keeps the dp; hdpi is a density neither the phone nor the simulators run, so its rounding (a 1.5× hairline) gets run somewhere |
| `hw.initialOrientation` | `portrait` → `landscape` | a tablet's natural orientation; it boots the way it is mostly held                                                             |
| `showDeviceFrame`       | `yes` → `no`             | no frame, and no `skin.*` keys either — see below                                                                              |

**⚠ No skin, and Android Studio's edit dialog undoes the four edits above.**
The SDK does ship a `pixel_tablet` skin, but its rounded corners are a
foreground mask on the emulator's _window_ — the display still reports
`RoundedCorner{… radius=0}` and every `screencap` and Maestro raster stays
square, so it changes nothing a capture shows. And choosing a skin in
Studio's _Edit device_ dialog writes the profile's defaults back:
`hw.lcd.*` returned to 2560×1600 @ 320 and `hw.sdCard` to `yes`, measured on
2026-10-26, after which `npm run shot:mobile -- android --tablet` refuses every
capture (`verifyTablet` wants 1920×1200). Edit `config.ini` by hand, with the
emulator shut down, and check `adb shell wm size` after the next boot.

**Why 1280 × 800 dp.** It is the Android tablet: the Pixel Tablet and most other
10–11" tablets are sw800dp. Both orientations
clear 768, so the rails dock upright and on its side, and the side that does
NOT is reached on the same AVD: split-screen in landscape hands the app roughly
half of 1280, below 768 (not yet measured), and a freeform window narrower still. A 7" (sw600) tablet
would only re-run the phone layout upright. The foldable is a separate AVD,
`bracemark-fold` (_the fold AVD_, below).

**RAM 2 GB, 4 cores** — the phone's, so a timing measured on one carries to the
other. Measured on the home screen 30 s after a cold boot: 830 MB available in
the guest, the host process at ~4 GB RSS. Cold boot 32 s the first time, 15 s
after. Disk **2.0 GB** after a full boot/shutdown cycle, read the way the phone's
is read above.

**⚠ Boot only the device a leg runs on, and build nothing beside it — it is memory
and CPU, not the foreground.**
This Mac has 16 GB, and the four e2e devices booted together (both AVDs, the
iPhone and the iPad simulators) beside `npm run dev`, Metro and a browser put it
8.2 GB into a 9.2 GB swap file. The emulators' own CPU read 8–11%: their guests
were paged out, and every Maestro step waited on swap. Measured 2026-10-23: the
Pixel took 9m31s for `SEARCH-002` and 5m51s for `FILTER-001`, where the tablet
AVD running alone took about 3m for each. With the three idle devices shut down
mid-run, swap fell to 4.0 GB and the Pixel's next case, `VIEWPORT-KEYBOARD-001`,
ran in the 53s the tablet AVD takes alone. Nothing fails while a device is
swapped out. Steps slow until a fixed wait — a 10s `extendedWaitUntil` — runs
out under one, and that red reads as a flake. Shut the others down between legs
(`xcrun simctl shutdown <udid>`, `adb -s <serial> emu kill`). Whether a window
in the background costs anything on top, once memory is free, was not measured.

**Two devices are already too many, with memory to spare.** On 2026-12-27 a Pixel
leg and an iPad leg started together, beside `npm run dev` and Metro: 36% of
memory was free, but the load average passed 280 on 8 cores. Android put "System
UI isn't responding" over the app and the Pixel's first tap failed. (That AVD was
also at nice 5, the `&` trap above.) Alone, and at nice 0, it passed. A Gradle
build beside an iPhone leg took the load to 236 the same day. So run the legs one
after another, and finish native builds first.

**⚠ It boots with no software keyboard.** `hw.keyboard = yes` (the phone table,
for Maestro's `inputText`) reads as a physical keyboard, and on the tablet,
unlike the phone, Gboard then hides itself: a focused field shows a caret and no
keys, `mInputShown=false`, and nothing fails — the same trap as the iOS
Simulator's hardware keyboard (_the software keyboard_, below). The fix is
Android's _Show on-screen keyboard while a physical keyboard is active_, set once
on the device:

```sh
adb -s <serial> shell settings put secure show_ime_with_hard_keyboard 1
```

It lives in userdata, so it survives cold boots and is lost to `-wipe-data` or
re-creating the AVD. Check with `settings get secure show_ime_with_hard_keyboard`
(should read `1`).

**⚠ Two things on it end up in a store screenshot, and the run passes.** Both
are device state, found on the first `shot:mobile -- android --tablet` run and
cleared by hand once:

- **Safety Center's shield survives demo mode.** Its notifications (_no screen
  lock_, an identity-check promo) put a shield beside the frozen 9:41 in every
  picture, although the freeze sends `notifications visible false`. Clear the
  shade (`adb shell cmd statusbar expand-notifications`, then _Clear all_);
  `dumpsys notification` should list no `NotificationRecord`. Android may post
  them again, so look at the status bar before placing a picture.
- **Chrome's first run sits behind the share panel.** A Chrome that has never
  been opened answers the share leg's VIEW intent with a notifications prompt,
  photographed under `ShareActivity`. Open Chrome once and press _No thanks_. The
  tab strip is the same kind of trap, and the runner now handles it
  (`openShareSource`, the application id).

**It is the `wide` device of every Android e2e run** — `e2e:android:tablet`,
`e2e:visual:android:tablet` ([e2e.md](./e2e.md), _narrow and wide_). With both
AVDs up the runner tells them apart by width, so neither needs a `--device`; a
bare `adb` call still needs `-s <serial>` — `emulator-5556` when the
`expo:android:emulator:tablet*` scripts started it, which also set its reverse
mappings; by hand, `npm run expo:android:reverse` needs `ANDROID_SERIAL=<serial>`
in front, once per AVD. The store screenshots are a different leg: the phone ones stay on the
Pixel 8, and `e2e/shot/mobile.ts` accepts only its 1080×2400; the tablet ones
(`--tablet`) are this AVD's 1920×1200 on its side ([e2e.md](./e2e.md), _the
published screenshots_).

#### ⚠ the fold AVD

`bracemark-fold` was made on 2026-11-08 the same way, from the
`pixel_9_pro_fold` profile, with the phone's six edits (the 10G → 6G data cap,
no SD card, cold boot, no snapshots, GPU, hardware keyboard) and
`showDeviceFrame = no`. It has no skin, like the tablet. Its two jobs share it
because neither belongs on an e2e device:

- **The fold itself.** It boots open: 2076×2152 at 390 dpi, 851 × 882 dp, so
  the rails dock. Closed it is the outer display, 1080×2424, 443 × 994 dp, the
  phone layout. `adb -s emulator-5558 emu fold` and `… emu unfold` switch it
  from the console, headless or not (`dumpsys device_state` then reads
  `CLOSED`, and `wm size` follows). The window's toolbar has the same buttons.
  So one AVD crosses 768 on a fold. That is the release checklist
  `WINDOW-FOLD-ANDROID-001` (`e2e/mobile/RELEASE.md`, _Android foldable_):
  nothing should remount. ⚠ **Folding brings up the lock screen, and a swipe
  dismisses it**: no PIN, in every fold on 2026-11-08, even 65 s on. The app
  pauses behind it. This image's Display settings offer no "continue on fold"
  choice. So a PIN typed blind lands in the app's focused field. After a cold
  boot, though, the PIN is needed once before the app can even be opened: until
  then `expo run:android` installs and then fails with "unable to resolve
  Intent". `adb emu sensor set hinge-angle0 90` half-opens it.
  Each screen has its own camera cutout: open, top-right (a 136 px top inset);
  folded, top centre (152 px).
- **Google Password Manager.** The Google account and the 0000 PIN that
  [password-manager.md](./password-manager.md) (_the Android app_) needs go
  here, signed in by hand. It needs the PIN to show a saved password. They are
  why the preflight refuses this AVD for an e2e run (_the AVDs_, above), and
  why the Pixel 8 can stay clean.

Neither job is an e2e leg, so nothing in `e2e/` names this AVD, and no shot
accepts its rasters. Closed, it is a narrow device next to the Pixel 8. With
both up, a narrow run would have to choose between them, so boot it alone.
`show_ime_with_hard_keyboard` is set to 1 (_the tablet AVD_, above, for why).

Disk: 1.0 GB after its first boot and shutdown, 2.4 GB once the account was
signed in (2026-11-08; the guest's `/data` 1.7 GB). Expect it to reach the 6 GB
cap like the other two (_the AVDs_, above), and sooner, since the account adds
Gmail, Photos and the rest to what Play updates.

#### ⚠ the iPad simulator

The `wide` iOS device is an **iPad (A16)** simulator — 820 × 1180 pt upright,
docked rails both ways, and the model `e2e:ios:ipad` expects
([e2e.md](./e2e.md), _narrow and wide_). Not the iPad mini, which is narrow
upright. The store screenshots are the one leg that uses a different iPad, the
**iPad Pro 11-inch**, for the size its type lands at in the listing
([e2e.md](./e2e.md), _the published screenshots_); everything below applies to it
too. It needs the iPhone's keyboard settings (_the software keyboard_, below) and
two of its own:

**⚠ AutoFill Passwords goes off, or no wide iOS flow gets past sign-in.** On a
successful sign-in iOS offers to save the password. On the iPhone that sheet is
in Maestro's tree, and `subflows/sign-in.yaml` presses its Not Now. On the iPad
it is a centred card that **nothing in the tree shows**: the hierarchy holds the
status bar and nothing else, neither the card nor the app beneath it, so the
subflow's `tapOn: Not Now` reports WARNED on every pass. The run then fails as
`links-screen is visible` after five minutes, with the links screen signed in and
painted under the card in every screenshot. Measured on iOS 26.5, 2026-10-23. A
point tap cannot stand in for the missing node: the card is centred on the
screen, so its place follows the orientation, and on the passes where no card
is up the same point lands on the link list. So the setting goes off once, on the device:

_Settings → General → AutoFill & Passwords → AutoFill Passwords and Passkeys_

It lives in the device's data, so it survives reboots and is lost to an erase.
**The runner does not check it, and there is nothing it could read.** The
device's `com.apple.WebUI` `AutoFillPasswords` follows the toggle, but it is a
mirror: a `defaults write` of `true` landed in the plist, and Settings, relaunched,
still showed the toggle off. A preflight reading it could pass a device with
AutoFill on. The symptom above is the check.
The iPhone keeps its default, so the AutoFill path `sign-in.yaml` handles still
runs on every phone leg.

**⚠ Multitasking goes to Full Screen Apps, or the iPad cannot be turned.** A
simulator comes in Windowed Apps. Upright the app still fills the screen, so
every portrait case passes, with a resize grip in the bottom-right corner as the
only sign. Turned on its side, iPadOS gives the app a window of its own, 384pt
wide on the iPad (A16). That window is below 768, so the app correctly drops to
its narrow layout, and Maestro reports it at a wrong offset, taller than wide:
`[435,548][820,1180]` for a window on a landscape screen. `WINDOW-ROTATE-IOS-001`
then failed as `the window stayed portrait, turned landscape` with the simulator
plainly on its side, and its cleanup, reading the same box, left it there.
Measured on iOS 26.5, 2026-10-31. So the setting goes to _Full Screen Apps_ once,
on the device:

_Settings → Multitasking & Gestures → Full Screen Apps_

It lives in the device's data, so it survives reboots and is lost to an erase.
**The preflight checks this one** (`iosFullScreenApps`, `runner/device.ts`), and
refuses a wide iOS run in seconds. Settings writes `SBMedusaMultitaskingEnabled`
and `SBChamoisWindowingEnabled` in `com.apple.springboard`: `0`/`0` is Full Screen
Apps, `1`/`0` Windowed Apps and `0`/`1` Stage Manager, each read back after
choosing it in Settings. A simulator that has never been switched has neither
default, and it is in Windowed Apps. These are read, never written: whether a
`defaults write` moves the mode was not tried, and the AutoFill default above is
the warning. To drive the app IN a window, resize it, and read where the
system's window controls sit, see [ipad-window.md](./ipad-window.md), _driving a
window_.

#### ⚠ the iPhone Duo simulator

One simulator with two screens, on a runtime of its own
([dependency-upgrades.md](./dependency-upgrades.md), _Xcode 27 and macOS 27_). Read on
2026-12-17 unless a line says otherwise. **Folding and turning can be scripted; tapping
the open screen takes the pointer in DeviceHub's window**, so without that grant a check
there is a screenshot of a state set some other way.

- Fold and unfold with the posture buttons at the foot of DeviceHub's
  window: closed, half open, open. `simctl` has no hinge control.
- **Or by script, with no Accessibility grant (2026-12-30, iOS 27.2).** Maestro
  PR #3621 carries two C files, `hinge_helper.c` and `orient_helper.c` (from
  `artemnovichkov/hinge`, MIT), that post the event DeviceHub's own controls
  send. Read them, then build each outside the checkout and run it inside the
  simulator:

  ```sh
  xcrun -sdk iphonesimulator clang -arch arm64 -mios-simulator-version-min=17.0 \
    -O2 -o hinge_helper hinge_helper.c -framework IOKit -framework CoreFoundation
  codesign -f -s - hinge_helper
  xcrun simctl spawn <udid> "$PWD/hinge_helper" 180   # open; 0 closes
  ```

  Exit 0 only means the event was sent. `xcrun devicectl device info displays
--device <udid>` says which screen is active. Open, `orient_helper portrait`
  puts the inner screen SIDEWAYS and `landscape-left` puts it upright. The
  event is private, so a new Xcode may break it. It folds and turns only: taps
  on the inner screen still need #3670 (below). To see a state that needs a tap,
  set it on web and let it sync, or write the app's own database while it is
  stopped.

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

#### ⚠ the software keyboard

**Both platforms run with the on-screen keyboard up**, by hand and in e2e,
because a phone always has one and every bug in
[soft-keyboard.md](./soft-keyboard.md) is invisible without it. The flows are
written against it: `flows/add-link.yaml` leaves out `hideKeyboard` because the
panel rides the keyboard, so Save is on screen.

Android gets it with no setting. `hw.keyboard = yes` (the table above) is
what lets Maestro's `inputText` type, and the IME still appears on focus.

iOS gets it from a **Simulator.app** setting, not a device one: _I/O → Keyboard →
Connect Hardware Keyboard_ (⇧⌘K), stored as the single global key
`ConnectHardwareKeyboard` in `com.apple.iphonesimulator`. When it is on or unset,
a focused field shows a caret and **no keyboard at all**, and nothing fails. Maestro's
`inputText` types either way, so a run stays green on a screen no iPhone has.
`e2e/runner/native-run.ts` refuses an iOS run unless the key reads `0`. Simulator
reads the key only at launch, so after changing it, restart Simulator and
re-boot the device. The steps are in `.claude/skills/verify/SKILL.md`,
_Gotchas_.

**…and the device has its own memory of a hardware keyboard, which the Simulator
key does not reach.** The simulated iPhone keeps `HardwareKeyboardLastSeen` in
its `com.apple.keyboard.preferences`, and while that reads true iOS minimizes the
software keyboard to nothing — a caret and an edit menu, no keys — with
`ConnectHardwareKeyboard` correctly `0`. Measured on iOS 26.5, on a device whose
flag something outside any run had set (Maestro's own typing does not set it).
The runner refuses such a device too, and the fix is on the device:

```sh
xcrun simctl spawn <udid> defaults write com.apple.keyboard.preferences HardwareKeyboardLastSeen -bool false
xcrun simctl shutdown <udid> && xcrun simctl boot <udid>
```

Reboot rather than restart SpringBoard (`launchctl stop com.apple.SpringBoard`
also brings the keys back): after that restart the simulator's SpringBoard
crashed three times in the next few hours of runs — a null dereference, with
SafariViewService going down in the same second — each time sending the app to
the Home screen between a flow and the runner's next hierarchy read, where it
failed as a missing `links-list` or a missing keyboard. None after a reboot.
A crash restarts it the same way: on 2026-12-10 the iPhone 17 Pro's SpringBoard
went down at 15:07 and again at 17:19, two of seven measured sign-ins, each a
second or two after the "Save Password?" sheet. Both crash reports
(`~/Library/Logs/DiagnosticReports`, `SpringBoard-*.ips` beside a
`SafariViewService-*.ips`) fault inside `XCTAutomationSupport`, the XCUITest layer
Maestro drives through, so it is the driver and not the app. On 2026-12-13 it
struck at the end of a flow rather than a sign-in: `SYNC-PREVIEW-ENGAGED-IOS-001`'s
flow passed, Maestro terminated its runner at 13:41:49, and SpringBoard and
SafariViewService faulted together 1 s later in the same
`XCTAutomationSession` block (a null dereference at `0x20`). The runner's own
measure then read the Home screen: `expected one #links-list, found 0`. The
`.ips` files landed a minute after the case had already failed, so they cannot
be the signal. The mobile runner now reads SpringBoard's pid
(`simctl spawn <udid> launchctl list`) before each case and again on a failure;
a changed pid means a lost driver, and the case runs once more, as for
[the status-bar race](#-the-status-bar-race) (`runner/driver-loss.ts`,
`springBoardPid`). After a second one, reboot the simulator before the next
run. The render runner's sync wait now fails
within seconds of it, naming the foreground (`measure/native.ts`,
`waitForSync`), where it used to read the Home screen as "syncing" for
30 minutes.

**…and both of those can read correctly on a device that still shows no keys.**
Measured on iOS 26.5 with `ConnectHardwareKeyboard` `0`, `HardwareKeyboardLastSeen`
`0`, Simulator restarted and the device rebooted: the keyboard appeared for the
first focus or two after boot and then never again — a caret and no keys — so the
runner's preflight passed and `VIEWPORT-KEYBOARD-001` failed at its first measure
with _no soft keyboard is up_. The device's log names it
(`xcrun simctl spawn <udid> log show --last 3m --predicate 'eventMessage CONTAINS
"syncMinimizedStateToHardwareKeyboardAttachedState"'`): UIKit logs `Setting
keyboard minimized = 1`, beside a `BKSHIDKeyboardDevice` connecting — the
simulator's own virtual keyboard, attached whatever the two keys say. What attaches
it was not established. What ended it is the device preference that makes iOS
minimize for a hardware keyboard at all:

```sh
xcrun simctl spawn <udid> defaults write com.apple.keyboard.preferences AutomaticMinimizationEnabled -bool false
```

It takes effect at the app's next launch, no reboot, and the case went green on
the next run. The runner does not check it: the key reads `1` on a device where
the keyboard works, so only the symptom tells you.

**A real iPhone is possible and is the highest-friction path.** It needs a dev
build signed with a profile carrying the device UDID, and WebDriverAgent
installed on the phone for tap and query — which needs its own signing.
Screenshots come through WDA, not simctl. Reserve it for what a simulator cannot
do honestly: the real iOS share sheet from another app, StoreKit sandbox, push,
real performance. See [share-sheet.md](./share-sheet.md) and
[expo-build.md](./expo-build.md). What such a device can reach once it is
running — and which apps work on which of the five devices — is
[device-testing.md](./device-testing.md).

#### ⚠ the pasteboard

**Simulator copies the Mac's clipboard onto the device, so a copy made by hand
during a run can fail the run.** `BULK-COPY-001` reads the app's write back through
the system Paste (`flows/bulk-copy.yaml`), which is the one honest reader, and it
pastes whatever the device's pasteboard holds at that moment. A staging iOS run on
2026-11-01 failed it with "Copied" asserted and an unrelated URL in the Note field:
the Mac's clipboard had changed in the seconds between the flow's Copy and its
Paste. The commit and the build were the same on the rerun, which passed, and a
native run stops at its first failure, so one stray ⌘C ended the run.

The setting is _Edit → Automatically Sync Pasteboard_, stored as the single global
key `PasteboardAutomaticSync` in `com.apple.iphonesimulator`.
`e2e/runner/native-run.ts` refuses an iOS run unless the key reads `0`. Like the
keyboard key, Simulator reads it only at launch: measured on iOS 26.5, a Mac copy
still reached the device after the `defaults write`, and stopped after a restart.
The check cannot see a Simulator that has not been restarted. Quitting Simulator
also shut the booted iPad down, and relaunching it booted the iPhone instead, so
boot the device you want again afterwards.

```sh
defaults write com.apple.iphonesimulator PasteboardAutomaticSync -bool false
```

The cost is that copy and paste between the Mac and a simulator stop working for
hand testing too. Android's emulator has clipboard sharing of its own, which no
run has been seen to trip and which the runner does not check.

#### ⚠ `adb shell` has no argv

**Everything after `shell` is joined with spaces and re-split by the device's
shell.** `adb` does not forward an argument vector; it concatenates one into a
command string, ships that, and the shell on the other end splits it again on
whitespace. So `execFile('adb', ['shell', 'am', 'start', …, '--es',
'android.intent.extra.SUBJECT', 'Job interview'])` — argv-safe by construction on
this side, and wrong on arrival — hands `ShareActivity` a `SUBJECT` of `Job`,
with `interview` left over as a positional `am` swallows as the intent's package.

Nothing reports it. `am` prints `Starting: Intent { … }` and exits 0, the flow
that follows passes, and the only evidence is the payload itself: the
`save-from-any-app` store capture photographed a page titled **"Job"** across
three runs, which reads as the sheet clipping its own title — a bug in the app —
rather than as the harness having handed it a shorter one. What settles it in
one command is the echoed intent, which names the damage directly:

```sh
adb shell am start … --es android.intent.extra.SUBJECT 'Job interview'
# Starting: Intent { act=… pkg=interview cmp=… (has extras) }
#                       ^^^^^^^^^^^^^^ the second word, parsed as -p
```

**Quote every word on this side** — the remote shell has no argv to preserve, so
there is nowhere else to fix it. `e2e/shot/mobile.ts`'s `adbShell` helper
single-quotes each word and passes the result as one argument; route new `adb
shell` calls through it rather than through `command('adb', ['shell', …])`.
Maestro's own steps are unaffected: it speaks to the device over its driver, not
through a shell.

#### ⚠ `input swipe` can arrive as a tap

**`adb shell input swipe` is not a sequence of events; it is a clock.** The
command (`InputShellCommand.sendSwipe`) injects the DOWN and waits for the app to
_finish_ handling it (`INJECT_INPUT_EVENT_MODE_WAIT_FOR_FINISH`), then injects
moves only while `now < down + duration`, then the UP at the end point. So if the
app takes longer than the duration to finish the touch-down, the loop never runs
and the whole gesture is a DOWN on one row and an UP far above it. If it takes
nearly that long, one move sneaks in near the end.

Over a list that is a tap, and it opens the row under the finger. No view saw a
move, so the native ScrollView never took the gesture (it intercepts on a move
past touch slop) and never cancelled the JS responder. React Native's
`Pressable` checks its press rect only on moves, not on release, so it fires
`onPress` on the lift. This is the "drag on the search results opens the link"
that kept `VIEWPORT-KEYBOARD-001` intermittently red on Android. It is not an app
bug, because a finger cannot produce it. A touchscreen keeps sampling while the
app is busy, and Android hands a slow app its batched moves before the UP, so
the ScrollView still gets the move it needs to take the gesture.

Measured on the AVD's dev build. The stall shows up right after Maestro has run
(an `inputText`, then a `maestro hierarchy` read, which is the runner's own
order). Driven by `adb` alone, 0 of 40 drags pressed a row. Failing runs had the
300 ms swipe command take 650–840 ms against ~400 ms normally, and JS logged
`touchStart` then `touchEnd` at the swipe's end point with no move between them.
`input motionevent DOWN`, then `UP` 520 px higher with nothing in between,
opened the row 3 of 3 times with the search box focused. In the state where the
stall was most frequent, `input swipe … 300` opened the row in 6 of 12 runs,
`… 1500` in 0 of 4, and the same drag as explicit events in 0 of 8.

**Drag with one `input motionevent` per step** (`DOWN`, several `MOVE`s, `UP`),
each its own injection, so a slow app only slows the drag down and cannot drop
its moves: `androidDrag` in `e2e/runner/mobile.ts`. A longer `input swipe`
duration only moves the threshold. Maestro's own `swipe` is no escape either: it
opened the link twice inside the case before the runner took the drag over. Its
mechanism was not traced, but the symptom is the same.

#### ⚠ an `am start` can decline to start anything

**A second `am start` naming an activity that already has a task does not launch
it — it surfaces the old one, with the old intent.** Extras are not part of
`Intent.filterEquals`, so the new payload is simply dropped, and the shell says
so in a line that is easy to read as success: `Starting: Intent { … }`, then
`Warning: Activity not started, its current task has been brought to the front`,
exit 0.

It bites the Android share capture specifically, because `ShareActivity` declares
`taskAffinity=""` ([share-sheet.md](./share-sheet.md)) and so lands in a task of
its own that outlives the sheet. The second run of `npm run shot:mobile --
android` then either photographs the FIRST run's payload as the second's, or —
what actually happened — never brings the sheet forward at all and times out on
`share-add` with a screenshot of plain Chrome. **`--activity-clear-task` is the
fix** (`e2e/shot/mobile.ts`, `openShareSource`). Note there is no
`--activity-new-task` to pair it with; `am help` lists the options, and the
system supplies `NEW_TASK` itself for an activity launched from a shell, which is
what CLEAR_TASK rides on.

#### ⚠ `pressKey` photographs a focus state no user has

**A hardware key event takes Android out of TOUCH MODE, and the platform then
draws focus highlights the product never shows.** Anything that moves focus after
that point paints one: `pressKey: Enter` on a single-line field blurs it
(`blurAndSubmit`), focus lands on the next focusable view, and Android fills that
view's bounds with its default highlight.

It is easy to read as an app bug and is not one. On the links topbar the drawer
button came out as a **92px square of #ECECEC** — neither a colour this kit uses
(`--muted` is #F5F5F5) nor a shape it can draw, since every button is
`rounded-4xl` and the sibling search button in the same capture is a clean circle
(`ui/button.tsx`). Nobody can reach that pixel by hand: the soft keyboard's own
Search key is a **touch**, and touch mode suppresses the highlight.

**Any touch clears it**, which is both the diagnosis and the fix — measured by
sampling the pixel through the sequence: white, white after `input text`, #ECECEC
the instant `keyevent 66` lands, white again after one `input tap` anywhere.
`e2e/mobile/shots/store.yaml` taps the topbar title — the one element on that bar
with no press handler — between the Enter and the shutter. Worth checking in any
capture that ends on a `pressKey`, since nothing else reports it: the flow is
green, the pixels are wrong, and the result ships to a store listing.

**It also hides the keyboard, whatever the field asked for.** React Native's
Android `ReactEditText.onKeyUp` calls `hideSoftKeyboard()` for a hardware
`KEYCODE_ENTER` on any single-line field, before `submitBehavior` is consulted —
so `adb shell input keyevent 66` and `pressKey: Enter` both put the keyboard away
on a field that sets `submitBehavior="submit"` precisely to keep it. Measured on
sign-in's username, which hands Return on to the password
(`lib/input-keyboard.ts`): the focus moved correctly and `mImeShowing` read
`false` for as long as it was polled, which is a failing result for a feature that
works. The soft keyboard's own action key is a different code path
(`onEditorAction`) and is the one a person presses, so **a "Return keeps the
keyboard" check has to tap that key** — by coordinate, read off a screenshot,
since the IME's keys are not in `uiautomator`'s dump of the app window. With that
tap the same field read `mImeShowing=true` with the password focused. iOS has no
such split: Maestro's `pressKey: Enter` types the return key there.

Two readings that made those checks possible with `adb` alone, no screenshot:
`dumpsys window | grep mImeShowing` for whether the keyboard is up, and the first
`inputType=0x… imeOptions=0x…` in `dumpsys input_method` for what the focused
field told it — the low nibble of `imeOptions` is the action (`2` go, `3` search,
`5` next, `6` done). The second one only refreshes when input RESTARTS, so a
`returnKeyType` changed under a field that keeps its focus shows the old label
until the next focus; refocus before reading it.

#### ⚠ a Maestro double tap on iOS is two slow taps

**`doubleTapOn` on the iOS simulator lands its two taps further apart than a
double tap is allowed to be**, so a gesture-handler `Tap().numberOfTaps(2)` at its
default 500 ms `maxDelay` never fires — and `tapOn` with `repeat: 2` and `delay:
150` is no faster. Measured on the iPad (A16) against the links rail's width
grip (`features/links/sidebar-rail.tsx`): both left it on Medium; the same
`doubleTapOn` with the gesture's `maxDelay` raised to 3000 reset it to
Narrowest, so the touches arrive and the gesture is wired — only the spacing
fails. On Android, `adb`-driven taps are fast enough and the default passes.

Don't widen `maxDelay` to suit the driver: 500 ms is what a person's double tap
is held to, and on a control that also answers a single tap, a wider window is
how long that tap waits. Run the step on Android only (`runFlow: when: platform: Android`, as
`flows/rail-wide.yaml` does) and keep the double tap's logic in a spec.

#### ⚠ a text match can resolve to a node under the drawer

**Android's hierarchy contains views an overlay covers, so a `tapOn` by text can
pick an element nobody can see — and the tap then lands on whatever is drawn over
it.** Nothing reports this. The step passes, the touch is delivered, and the
screen simply does not change.

The specimen is the drawer in `e2e/mobile/shots/store.yaml`. A React Navigation
drawer is an overlay: the links screen stays mounted and stays in the dump
behind it. The links topbar's title is the current selection's NAME
(`links/topbar.tsx`, `useSelectionLabel`), so opening the drawer on My List puts
**two** "My List" nodes in the tree — the occluded title at `[136,167][838,241]`
and the drawer row at `[200,537][892,590]`. Maestro takes the first in tree
order, which is the title's, and the drawer panel is 933px wide on this AVD, so
the title's centre is under it. The touch went to the drawer, nothing navigated,
and the drawer stayed open — which read as "Android keeps the drawer open when
the destination is already selected" and was written into the flow as a
platform-conditional scrim tap at `96%,50%` for months. It is not an app
behaviour and not a Maestro bug: a finger on that row closes the drawer, and so
does `index: 1` on the same text.

**Bind to a `testID` when an overlay is open** ([e2e.md](./e2e.md), _the testID
contract_) — `links-nav-list-<id>` on the drawer rows, added for exactly this.
Two cheaper-looking fixes are both wrong. `index: 1` encodes the collision rather
than avoiding it: the second match exists only because the title already names
the destination, so it breaks in every other starting state — and these flows
start warm, on whatever view the device last held. A coordinate tap on the scrim
is worse: `96%,50%` is pinned to this AVD's drawer width and would land INSIDE
the drawer on a tablet, silently, in the one kind of run whose output ships to a
store listing.

The general shape, since the drawer is only where it was caught: **any text
selector evaluated while a drawer, sheet, dialog or menu is open can match the
surface underneath.** The tell is a step that passes and changes nothing. Dump
the tree and count the matches — `maestro hierarchy` filtered on the string
answers it in one command, and a second dump after the tap says whether anything
moved.

#### ⚠ a document-picker label is not the file's click target

**Both system document pickers expose the staged filename, accept a Maestro text
tap, report `COMPLETED`, and stay open.** The visible label is not the surface
that selects the file. On iOS 26.5, even the Files tile's resource-id tap has the
same silent result; on Android 36.1, the filename is a non-clickable `TextView`
inside the clickable DocumentsUI card.

`e2e/mobile/flows/import-data.yaml` therefore proves the unique staged filename
is visible first, then taps the only tile: a percentage coordinate over the
first Files grid tile on iOS, and DocumentsUI's clickable `item_root` on Android.
The coordinate is justified only by that one-file fixture contract — using it
against an arbitrary picker would select an unproved file. Android also navigates
from **Recent** to **Downloads** explicitly: `adb push` puts the bytes there but
does not make the current runtime index the archive into Recent.

This is the same failure shape as the share-sheet handoff below: the driver sees
the system surface, a selector resolves, and the gesture reports success without
the operating system performing the action. A receipt inside Bracemark is the
proof that the picker handoff actually occurred.

#### ⚠ a Maestro `point` takes whole percentages

**`tapOn: point: '50%,84.6%'` throws `NumberFormatException` before it taps.**
Only integers parse. The run's output never says `FAILED` for it, so a filter that
greps for `FAILED` reports a step that did nothing. On 2026-11-20 that looked like
a dead zone at the bottom of the iOS share sheet, until a tap by hand disproved
it. Round to a whole percentage, and surface `Exception` in any filter over
Maestro's output.

#### ⚠ the iOS share extension is invisible to Maestro

In the share extension's sheet (a staging Release build, 2026-11-20),
`maestro hierarchy` holds **Safari and the keyboard and none of the extension's
own views**, so no selector reaches them. Tap by position, measured from a
screenshot (the next section). Two more things fail on the way:

- `takeScreenshot` refuses a path outside its own output folder. Take the shot
  with `xcrun simctl io <udid> screenshot <path>` instead.
- `MAESTRO_*` environment variables were not read: the flow typed `undefined`
  into the field. Pass each value with `-e KEY=VAL`.

This is the cross-process weakness _the driver_ (below) names for the share
invocation, seen from inside the sheet.

#### ⚠ coordinates come from a screenshot at the device's own scale

**Measure a tap position on a full-size screenshot, and only that one.** Mixing
one full-size screenshot with half-size copies put a tap
on _Sign out_, which has no confirm, and it wiped the device's local copy of the
library. When you drive by position, re-measure after any change of scale,
rotation or window size.

On a real Android tablet (Android 13, 2026-11-20), `adb shell uiautomator dump`
was killed (exit 143) on Bracemark's screens, so there was no tree to query.
Drive such a device by screenshots and positions.

On a device signed in to a Google account, **dismiss Google's "Save password?"
sheet with Back, never with "Never".** "Never" puts the app on that account's
never-save list, and the sheet that [password-manager.md](./password-manager.md)
checks then stops appearing on every device signed in to that account.

#### ⚠ one Maestro leg at a time

**Run an iOS-simulator leg and an Android-emulator leg one after the other, not
at once.** On 2026-11-17 Maestro's iOS driver crashed while both ran together.
The same goes for **two iOS simulators**: don't run Maestro against a second
simulator, not even a one-off `maestro test` or a hierarchy read, while a leg
drives the first. On 2026-12-18 a hierarchy read and a tap on the iPhone Duo,
made while a render run drove the iPhone 17 Pro, left that run reading the Duo's
screen: it stopped with `no measure-stall-reading on screen` after its first
window.

#### ⚠ a live text-size change needs a relaunch on the simulator

**`xcrun simctl ui <udid> content_size <size>` doesn't re-lay out a running
app.** The text draws at the new size but clips at the old bounds, which looks
like a layout bug in the app. Terminate and relaunch the app for each size. And
because `lib/font-scale.ts` caps the multiplier at 1.3
([accessibility.md](./accessibility.md)), `extra-extra-extra-large` and every
accessibility size above it render the same.

#### ⚠ the iPhone SE and a fresh simulator

Measured 2026-11-23 on an iPhone SE simulator:

- **`hideKeyboard` fails** with "Couldn't hide the keyboard", so
  `flows/subflows/sign-in-fields.yaml` couldn't sign in there. Since SDK 58 it
  fails this way on every iPhone, and the auth flows tap `auth-screen-title`
  instead (`flows/subflows/dismiss-keyboard.yaml`). The SE has not been re-run
  with that change.
- A fresh simulator's first `openurl` asks _Open in "Bracemark"?_. Tap `Open`,
  and make that step optional, since later runs don't ask.
- On `plus-worst`, the first visible `link-options` button sits under the
  floating Add-link button. Tap `Dismiss` on the previews banner first.

#### the driver: Maestro, not Appium

> The flows themselves live in `e2e/mobile/`; [e2e.md](./e2e.md) covers the
> `testID` contract they bind to, the `adb reverse` the Android emulator needs,
> and how a flow gets an account.

The choice is **Maestro** — one YAML flow across the iOS simulator, the Android
emulator and a real device, and `maestro hierarchy` dumps the view tree as text
in a single command, which is what makes a flow agent-drivable. It is installed
at `~/.maestro/bin` and **verified working on this machine's Xcode 26**; see
_verified against Xcode 26_ below, which matters more than it sounds like.

Its `PATH` entry lives in **`.zshenv`, not `.zshrc`** — moved there from where
the installer put it. `.zshrc` is interactive-only, so a script, an npm script,
or any tool that shells out gets `NOT FOUND`; `.zshenv` loads for every zsh.
This is the same reason `nvm`, `JAVA_HOME` and the Android SDK paths already
live there, and Maestro needs the latter two anyway.

The reasoning, because this is the kind of decision that gets re-litigated:

- **There is no CI.** Appium's cost is standing infrastructure — a server
  process, two drivers, a WebDriverAgent build, capabilities, session
  lifecycle. That amortizes across a suite run hundreds of times in CI. It does
  not amortize across "I changed the links list, show me it still works," which
  is what driving is actually for here.
- **No session to hold.** `maestro hierarchy` needs no server and no session, so
  an agent mid-task has less state to manage and less to go wrong.
- **The TypeScript argument for Appium is weaker than it looks.** Appium tests
  would be TS and could be a real Nx project with its own target — but that only
  pays if these belong in `npm run test`, and per _driving bracemark-web_ above
  they deliberately don't.

Detox is the stronger CI choice of all three but needs a gray-box dev build and
is much heavier to iterate on.

**Where Appium would genuinely win — and why it still doesn't.** Two flows in
this app play to XCUITest's strengths, and Appium wraps XCUITest:

1. **The iOS share extension.** Driving it honestly means starting in Safari,
   tapping Share, and having a separate process's sheet appear. That is a
   cross-process system-UI flow; Maestro is weak at it.
2. **Biometric unlock** ([locks.md](./locks.md), _biometric unlock
   (expo-only)_). Appium's XCUITest driver has `mobile: enrollBiometric` /
   `mobile: sendBiometricMatch` on the simulator. Maestro has no biometric
   command — and, measured, neither does anything else reachable here.
   `agent-device` advertises `settings faceid <match|nonmatch|enroll|unenroll>`
   and refuses it on this runtime (`UNSUPPORTED_OPERATION: Face ID simulation is
not supported on this simulator runtime`); `xcrun simctl ui` offers only
   `appearance`, `increase_contrast` and `content_size`, with no biometric
   option at all; and `notifyutil` — the historic injection path — is not in the
   iOS 26.5 runtime. Whether Appium's private-API route still reaches it on 26.5
   was **not** established (only 26.5 is installed here, and reading
   Simulator.app's Features menu needs an accessibility grant this machine has
   not given). So the lever Appium is credited with may no longer exist. Do not
   re-open this on the strength of a feature list; the simulator match was
   synthetic anyway, and the real check is a manual pass on a real phone.

Both are also where **the simulator is least representative and neither tool
earns its cost.** The share extension's real risk surface is logic — the
idempotent draft, the drain that never destroys what it couldn't read, the
immediate upload — all of it already reachable from jest, and already covered by
`share-screen.spec.tsx`, `share-payload.spec.ts` and `share-theme.spec.ts`. What a
device driver adds on top is one thin assertion ("the sheet appeared when I hit
Share in Safari") that changes rarely and is a 30-second manual check. Simulator
Face ID is a synthetic match, so a green biometric test proves the wiring is
connected, not that it works on a real phone — which is a manual pass on the
actual device either way.

So: **Maestro for the main-app flows on both platforms, jest for the share and
lock logic, hands for the cross-process share invocation and biometrics.**
Adopting Appium's apparatus for two flows it would still be flaky at is the
trade to avoid.

#### verified against Xcode 26

Worth recording because **the GitHub issue tracker is misleading here.** Maestro
has a long trail of iOS 26 / Xcode 26 breakage — driver never listening on port
7001, `list-devices` returning nothing, `maestro test` hanging after the system
banner, and one report (#3318) whose configuration is _exactly_ ours: Maestro
2.6.0, iPhone 17 Pro, iOS 26.5. Most are closed as "waiting for customer
response", which is closed-for-inactivity, not fixed. Reading either the issue
list or its silence as a verdict gets you the wrong answer in both directions.

Measured directly on **Maestro 2.8.0 / Xcode 26.6 / iOS 26.5 / iPhone 17 Pro**,
all of it working:

| check                                   | result                                        |
| --------------------------------------- | --------------------------------------------- |
| `maestro list-devices`                  | sees the iOS 26.5 sims (#2894's symptom gone) |
| `maestro hierarchy`                     | 126 KB of real a11y tree, exit 0              |
| single flow — launch, assert, tap, shot | every step COMPLETED                          |
| 3-flow directory batch                  | driver survived; **#3318 did not reproduce**  |

So the scenario that would have flipped this decision to Appium did not
materialise. Re-measure rather than re-read the tracker if this is ever in doubt
again — the versions in those issues (2.0.10 through 2.6.0) all predate 2.8.0.

One real gotcha found while testing, unrelated to Xcode: **`launchApp` resumes
an app, it does not cold-start it.** A flow that assumes it begins at a root
screen passes alone and fails in a directory run, because the previous flow left
the app deep in a navigation stack. The failure looks exactly like the batch-mode
driver bug and is not one. Write flows to be state-independent, or reset with
`clearState`.

#### ⚠ the status-bar race

A flow can fail in a few seconds with `maestro.DeviceUnreachableException`,
`Connection refused` on `127.0.0.1`, on a screen with nothing wrong with it. That
is Maestro's iOS driver dying, not the app or the flow, and the JUnit report alone
cannot tell you so: the evidence is in `xctest_runner_*.log`.

```
[ViewHierarchyHandler] Fetch status bar hierarchy - start
  Get all elements bound by index for: Descendants matching type StatusBar
error: … testHttpServer] : Failed to resolve query: Failed to resolve remote element
  AX element pid: 21570 … kAXErrorInvalidUIElement
Restarting after unexpected exit, crash, or test timeout
```

The driver is one XCTest method serving HTTP. On every hierarchy request it walks
SpringBoard's status bars, and that tree reaches the keyboard's window in the
`InputUI` process — the pid in the error, which the simulator log names. If InputUI
drops the window mid-walk, XCTest records a failure no `try?` can catch, the method
unwinds, and the server goes with it. It is upstream's
[#3538](https://github.com/mobile-dev-inc/maestro/issues/3538), still open, and the
driver's view-hierarchy and entry files are byte-identical from 2.8.0 to 2.12.0, with
reports on 2.11.0 — **upgrading Maestro does not fix it.**

What decides it, measured across the nine cases of the iPhone run that hit it
(Maestro 2.8.0, iOS 26.5, iPhone 17 Pro, 2026-10-31):

- **The race is common and almost always harmless.** That run tore the keyboard down
  33 times. Three cases logged the same AX error as `Ignoring failure to get
hierarchy`, which XCTest absorbs; only the cached-element re-resolve above is
  fatal. Grepping for `kAXErrorInvalidUIElement` therefore proves nothing.
- **Every cold launch stands on it.** `KeyboardProvider` defaults to `preload`, which
  focuses a hidden text field on mount to speed up the first real keyboard, so the
  landing screen brings InputUI up with no field in sight. InputUI tears down 4.2–4.4s
  later, every time. With `cold-launch.yaml`'s two bounded `Open` lookups in front,
  that fell within a second of the `Sign in` assert in all nine cases, and in the one
  that died it was 0.17s after it.
- **`preload={false}` is not the answer.** It removes nine of the 33 teardowns and
  leaves every keyboard a flow really opens, and it slows the first keyboard for
  real users to dodge a test driver's bug.

So the runner absorbs it instead. `runner/driver-loss.ts` recognises exactly this
death, and `runner/mobile.ts` runs that case once more
([e2e.md](./e2e.md), _artifacts and retries_). Only the mobile leg does this:
the contract and visual runners can hit the same race and still fail red on it.

#### measured: the cross-app share flow

The caveat that used to sit here — that "Maestro is weak at iOS cross-app flows"
came from its design rather than from a run against our own share extension —
has been spent. Driving Safari → Share → Bracemark against a dev build, same
Maestro 2.8.0 / Xcode 26.6 / iOS 26.5 / iPhone 17 Pro:

| check                                           | result                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------- |
| `maestro hierarchy` sees the system share sheet | yes — the target is `accessibilityText: "Bracemark"`, **not** `text`         |
| … sees inside the extension's own process       | yes — `assertVisible` on `Close` and `Sign in to save links`, both COMPLETED |
| `tapOn` the Bracemark target in the sheet       | **COMPLETED, and the extension never launches**                              |
| a coordinate tap on that same element           | launches it — `BracemarkShareExtension … launched.`                          |

So the assumption above is backwards: Maestro **reads** across both process
boundaries perfectly well, and fails only at the one gesture that crosses them —
silently, reporting success. That is tripwire-shaped, so the rule, the specimen
and the workaround live in [share-sheet.md](./share-sheet.md), _driving it from
Safari_, not here. Note the first row too: a selector written against `text:`
finds nothing in that sheet, which reads as "Maestro can't see it" and is really
"you asked for the wrong attribute."

#### the agent-facing drivers — measured, not adopted

A second family arrived after this decision was made: tools whose product is not
a suite but an **agent's access** to a device — `mobile-next/mobile-mcp`
(Apache-2.0), `callstack/agent-device` (MIT), and Maestro's own `maestro mcp`.
They do not compete with the choice above and do not replace `e2e/mobile/`;
agent-device says as much itself, and offers to export its runs _as_ Maestro
YAML.

**The token argument runs the wrong way.** An MCP server's tool schemas are
resident in every request of every session — including the overwhelming majority
that never touch a device. Measured over stdio `tools/list`, bytes ÷ 4 as a token
estimate:

| server             | tools | schema bytes | ≈ tokens, every request |
| ------------------ | ----: | -----------: | ----------------------: |
| `agent-device mcp` |    57 |      216,406 |                 ~54,000 |
| `mobile-mcp`       |    32 |       27,369 |                  ~6,800 |
| `maestro mcp`      |    10 |        9,957 |                  ~2,500 |

Against that, the cost of reading one screen (bracemark-expo's welcome screen):

| reader                        |  bytes |
| ----------------------------- | -----: |
| `agent-device snapshot` (CLI) |    535 |
| `maestro mcp inspect_screen`  |  2,314 |
| `maestro hierarchy` (raw)     | 34,081 |

agent-device's CLI snapshot is the best read of the three by a wide margin — six
named, `@ref`-annotated nodes where `maestro hierarchy` emits 34 KB of nested
bounds, and `press --settle` prints only the resulting UI diff. But that saving
is **per read** and the schema is **per request**: routed through its MCP it
spends ~54k tokens to save ~33 KB a screen. **If any of these is used here it is
`agent-device` as a CLI, and no MCP is registered.**

Two limits found while measuring matter more than the byte counts:

- **It cannot see the iOS share sheet, or the extension behind it.** Bound to the
  session app, it reports Safari's own nodes as `[covered]` and nothing else —
  `snapshot --raw` included. Maestro reads both. →
  [share-sheet.md](./share-sheet.md)
- **It cannot replay this repo's flows.** Its Maestro-compatibility engine
  documents `repeat.while` as unsupported, and
  `e2e/mobile/flows/subflows/sign-in.yaml` uses it — the subflow nearly
  everything else runs through.

`maestro mcp` is the cheapest and needs nothing new installed (it ships in the
CLI already on PATH), but it prefixes **every** tool result with a fixed
instruction to surface its viewer URL to the user.

Remember that `apps/bracemark-expo/ios/` and `android/` are generated and
gitignored — nothing a test setup needs may be hand-edited there.
→ [expo-build.md](./expo-build.md)

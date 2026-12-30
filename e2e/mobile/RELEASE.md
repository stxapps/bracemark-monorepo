# Native release qualification

Automated staging checks now run through the separate staging targets; see
[STAGING.md](../STAGING.md). Optimized Release builds can be driven by Maestro;
the manual cases here remain for the platform/store boundaries that the admitted
automated suite does not prove. A staging subset pass does not complete this
checklist.

These checks cover hardware that the simulator, the emulator and Maestro cannot
represent honestly. Record the device model, OS version, app build, build commit,
and pass/fail result outside the repository with the rest of the release
evidence. Never put account credentials or lock passwords in that record.

Every other lock boundary — the gate on a cold start, a wrong password, the
covering lock, manual relock, auto-relock after the grace window — is automated
(`LOCK-APP-002`, `LOCK-LIST-001`, `LOCK-AUTORELOCK-001`). What is left here is
the biometric fast-path, which `expo-local-authentication` hands to the OS: a
simulator's enrolled-biometry toggle proves the app calls the prompt, not what a
real sensor, a real enrolment change or the platform's lockout does to it
(docs/locks.md, _biometric unlock_).

Use an account on Plus (setting a lock is the `locks` lever) and a build installed
on the device as described in docs/device-testing.md and docs/expo-build.md.

## Which devices, and when

The automated suites are split by width (docs/e2e.md, _narrow and wide_). The OS
version is a third axis, and they leave it to whichever simulator is booted. No
script names an OS version, and none should: the simulators and their runtimes
change every year, and the scripts stay as they are. Boot the one you want and pass
`--device <udid>` (`xcrun simctl list devices booted`).

**Every release**, on the newest iOS that the store build's Xcode supports:

- `e2e:ios:iphone` (the full suite), `e2e:ios:ipad`, `e2e:contract:ios`, and
  `e2e:ios:iphone:staging -- --suite smoke` on the Release build;
- `e2e:android:phone`, `e2e:android:tablet`, `e2e:contract:android`, and
  `e2e:android:phone:staging -- --suite smoke`;
- `e2e:web` and `e2e:extension`;
- `API-PREVIOUS-RELEASE-001`, below.

**Also on the lowest iOS the app supports** (`ios.deploymentTarget` in
`apps/bracemark-expo/app.config.ts`, on the newest simulator runtime of that
major): `e2e:ios:iphone` and `e2e:ios:ipad` again, when the release:

- moves the Expo SDK, React Native, or the Xcode that builds it;
- is the first built after a new iOS major came out;
- changes something the OS draws or measures for the app: the share sheet, the
  keyboard, safe areas, the system pickers, an iPad's window controls.

The data path is the same on every iOS version. What differs between them is the
system's own UI and the sizes it reports to the app. A release with none of the
changes above would only repeat the newest-iOS run on the older version.

**A new kind of device** (the iPhone Duo, a foldable) is checked by hand, when it
first appears and when a release changes the layout at the window's edges
(docs/safe-area.md). It does not get a suite run. Maestro drives only the Duo's
outer screen, which is a narrow phone the iPhone run already covers.

## The last release against this api

`API-PREVIOUS-RELEASE-001` `release` `online` `ios` `android`

The api is deployed before the store releases the app that needs it, and the
last release stays on most phones for weeks after. So the api has to keep
answering the build that is in the stores. The api's specs test it against
today's clients, and the e2e suites run today's clients. This check is the only
one that runs an old client against the new api. The hybrid proof is why it
exists: the builds released before it sign the v1 proof only (docs/account.md,
_the hybrid proof_).

1. Deploy the api to staging (docs/hosting.md).
2. Find the staging Release artifact of the build in the stores. Its receipt
   under `e2e/.artifacts/releases/` names its commit; match that to the store
   build's tag (docs/hosting.md, _a store release_). Keep that artifact until
   this check has passed.
3. ⚠ **Run it with the e2e of that build's commit, not this checkout's.** The
   flows change with the app: today's taps a test id the old build may not have,
   and then fails on the sign-in screen with the api never asked. On 2026-12-21,
   `auth-screen-title` (added in the SDK 58 upgrade) failed the 1.5.1 build that
   way. So make a worktree at the build's commit and run from there:

   ```sh
   git worktree add --detach /tmp/bm-release <commit>
   cd /tmp/bm-release && npm ci
   ```

4. Install the artifact on the phone simulator (or the AVD), then, from the
   worktree, run, naming its receipt by absolute path:

   ```sh
   npm run e2e:ios:iphone:staging -- --suite smoke --release-receipt <path>/release.json
   npm run e2e:contract:ios:staging -- --release-receipt <path>/release.json
   ```

   Then the same on Android with the Android artifact.

5. Remove the worktree (`git worktree remove /tmp/bm-release`). The old build
   can stay on the device: the next local run's preflight refuses it and prints
   the line that installs a development build (docs/e2e.md, _running it_).

**Pass:** both runs green. The runner creates each account through the deployed
web app, so **what it proves depends on which web app staging serves**. With the
web app from before the hybrid proof, each account has an Ed25519 key only, and
the run checks that existing accounts keep working with the old app. With the
new web app, today's client creates each account with both keys, and the run
checks that the old app can still sign in to such an account with v1. That is a
user who has the new web app and an old phone app. Once the api is deployed,
run it before the web app's deploy and again after it.

## iPhone biometric unlock

`LOCK-BIOMETRIC-RELEASE-001` `release` `online` `ios`

On a real iPhone with Face ID or Touch ID enrolled:

1. Settings → Misc: set an app lock. Confirm the "Unlock with Face ID" (or Touch
   ID) switch appears only now, turn it on, and confirm the OS asks once.
2. Settings → Lists: lock a list, then choose "Enable Face ID" from its row menu.
3. **Success.** Force-quit and relaunch. The app gate prompts on its own, once;
   authenticate and confirm the links screen opens. Browse the locked list and
   confirm its pane prompts and opens it the same way.
4. **Cancel falls back to the password.** Relaunch, cancel the prompt, and
   confirm the password field is focused-ready, no second prompt loops, and the
   real password unlocks. A wrong password is still refused.
5. **The device passcode is not a fallback.** Fail biometry until the OS offers
   the passcode; confirm Bracemark does not accept it (`disableDeviceFallback`).
6. **Auto-relock is a glance.** Unlock, background the app for more than a
   minute, return, and confirm the prompt re-appears and one glance opens it.
7. **Disable never unlocks.** Turn the switch off and relaunch: the gate asks for
   the password, with no biometric button.
8. **Enrolment changes.** Remove all enrolled faces/fingers in iOS Settings (or
   turn biometry off for Bracemark), relaunch, and confirm the gate shows no
   biometric button and the password still unlocks. Re-enrol and confirm
   re-enabling works.

## Android biometric unlock

`LOCK-BIOMETRIC-RELEASE-002` `release` `online` `android`

On a real Android device with a fingerprint or face unlock enrolled, repeat steps
1–8 above with the platform's labels. Additionally confirm that the prompt is the
system BiometricPrompt sheet and that dismissing it with the back gesture behaves
as a cancel (step 4), not as a navigation out of the gate.

## The app switcher

`LOCK-SWITCHER-RELEASE-001` `release` `online` `ios` `android`

The card the OS keeps for the app switcher is drawn by the system, outside the app and
outside Maestro's tree (docs/locks.md, _the app switcher_). On a real iPhone, a real
iPad and a real Android phone, with a lock set and a list of links open:

1. **Go home**, then open the switcher. The card shows no links: the launch screen on
   iOS, a plain colour on Android.
2. **iOS: swipe up and hold** from inside the app. The live card is covered as well. On
   Android it shows the links until you leave Recents, which is the known limit.
3. **Lock the device** with the links open, unlock it, and swipe straight up to the
   switcher. The card shows no links, not even faintly.
4. **Dark theme**, pinned in Settings → Appearance with the device in light: the card is
   dark.
5. **Face ID** on a locked list, and the purchase sheet on iOS: the cover behind each
   goes when it closes, and the app answers.
6. **Android:** a screenshot taken inside the app still works.
7. **Remove every lock.** The card shows the app again.

## Native export share surfaces

`DATA-EXPORT-NATIVE-RELEASE-001` `release` `online` `ios` `android`

Run this once on a supported iPhone and once on a supported Android device with a
disposable account containing the Phase 5 small archive's link and image:

1. Settings → Data → Export all data: keep **Bracemark backup** selected and tap
   Export all data.
2. Confirm the operating system share surface opens over Bracemark and offers a
   Files/download destination. Save the file and verify its name matches
   `Bracemark backup YYYY-MM-DD.zip`.
3. Return to Bracemark and verify the receipt says `Exported 1 link and 1 file.`
   Tap **Save file…** and confirm the share surface can be presented again.
4. Select **HTML bookmarks**, export it, save it, and verify the filename matches
   `Bracemark bookmarks YYYY-MM-DD.html` and the receipt says `Exported 1 link.`
5. Confirm both files exist and are non-empty. Their contents are verified at the
   unit/native-contract layer; this check owns file creation and OS hand-off.

## iOS share extension memory

`SHARE-IOS-MEMORY-RELEASE-001` `release` `online` `ios`

iOS kills an app extension at a per-process memory cap, and the kill looks like
nothing: no error, no crash report, the sheet simply gone. The simulator enforces
no cap, so `SHARE-IOS-001`/`003` pass there whatever the footprint is, and a
dev build is not the build that ships — it carries roughly 100 MiB a release
build does not (docs/share-sheet.md, _almost no memory to spare_). Only a release
build on hardware answers this.

**Fixed inputs**, so one release's numbers compare with the next's. A run whose
account or page differs from these is a different measurement, not a regression:

- **Device**: the lowest-memory iPhone available — the iPhone 12 (120 MB cap) as
  of 2026-11. Note the model and iOS version.
- **Build**: a release build (TestFlight, or `ios:release` / `ios:release:staging`
  from `apps/bracemark-expo`), signed in.
- **Accounts**: the seed catalog's `plus-full` (24 lists, 40 tags),
  `plus-worst` (109 lists down a 100-deep chain, 100 tags) and `plus-large`
  (300 lists, 300 tags) — docs/e2e.md, _seeded dev accounts_. On staging, an account restored from the same seed
  archive (`npm run seed:fixtures`).
- **Pages**, from Safari: a page with next to no read-mode copy
  (`https://example.com` — `copy 2 K`) and a long article
  (`https://en.wikipedia.org/wiki/World_War_II` — `copy 19 K` on 2026-11-16;
  Safari's capture of the mobile page does not reach the hundreds of K the page
  holds) — and a page whose copy sits AT the cap: `npm run
measure:capped-page` builds it, checks it with the app's own capture, and
  serves it on this Mac's LAN address (~2.85M JSON characters, of 3M allowed).
  Record each run's copy size with its numbers — the `copy-file` line.

So six runs — A `plus-full` × non-article, B `plus-full` × article,
C `plus-worst` × non-article, D `plus-worst` × article, E `plus-large` ×
non-article, F `plus-large` × the capped page — each:

1. With the phone attached to the Mac, in Safari, share the page to Bracemark.
   The compose screen appears.
2. Open the list picker, scroll it to the bottom, type three characters to filter
   it, clear them, and go back. Do the same in the tags picker, selecting four
   tags.
3. Repeat step 2 until it has run **ten** times without closing the sheet. Ten,
   not one or five: the question is whether the footprint STOPS growing, and the
   last five laps are what answer it.
4. Save. Confirm "Saved to …" and that the sheet closes itself.
5. Within the next 15 minutes, on the Mac, from `apps/bracemark-expo`:
   `npm run share:memory -- ios` (it asks for sudo: `log collect` needs root to
   read a device, so run it in a terminal). ⚠ The phone must be attached **by
   USB cable**: one paired over Wi-Fi only fails with "Device not configured
   (6)". Charging is not enough: if Xcode's device list still shows a globe beside
   the phone with the cable in, unplug it and plug it in again. Later than 15 minutes, pass the window: `npm run share:memory -- ios
60`. It prints every `share-memory` line of the window with its
   pid, every memory warning, and the kernel's jetsam line if there was one.
   Keep the output with the release evidence, and the runs' key numbers in
   docs/share-sheet.md's tables.

Then, once, with `plus-worst` — **five sheets in a row, closed three ways**.
Share the article each time and close it with, in order: **Save**, the sheet's
**Close** (✕ in its header), a **swipe down** from the header on the compose
screen (it lands on the system share sheet; tap outside it), **Save**, **Close**.
The three ways tear the sheet down through different code
(`ShareViewController.swift`: Save and Close through `close()`, the swipe
through `viewDidDisappear`), and each must give its sheet's runtime back. Read
the window with `npm run share:memory -- ios`:

- **One pid** for all five, which says iOS kept the process (`controller`'s
  `age` says so too). A new process per sheet cannot show a leak, so if the pid
  changes, run the five again.
- **A `cleanup` line after each of the first four sheets**, before the next
  sheet's `controller` line. A sheet without one is a close path that never
  tore down.
- **`controller` does not climb.** The first sheet may open low in a fresh
  process, and the second pays the process's high-water mark. From the second
  on, no sheet opens more than **10 MB** above it. A runtime left resident is a
  step of tens of MB per sheet — on 2026-12-14 a regression did exactly that
  and the iPhone 12 and the iPad lost the sheet on the third or fourth share in
  a row (docs/share-sheet.md, the ⚠ paragraph on "do not stack").

`SHARE-IOS-004` runs the same five sheets on the simulator in every full iOS
run and asserts the same three things (`e2e/runner/share-memory.ts`). The
simulator has no cap, so it reads the growth but not what a phone would do
with it. This step is the phone's half: the numbers that meet the cap.

**iOS keeps the process between shares**, and it keeps its footprint high-water
mark with it: on 2026-11-16 all eight sheets of a session ran in one process,
and `compose#1` opened at 21.5 MB fresh and ~40 MB once long sheets had run in it
(docs/share-sheet.md, _`plus-worst` on the iPhone 12_). So the runs are not
independent: note each run's `controller` line (its `age` says whether the
process was fresh), and run E then F last, so the bar below is met by a reused
process — the worse and the more common case.

**Pass**, all of:

- the sheet never left on its own, and there is no `memorystatus` line naming
  `BracemarkShareExtension` and no `memory-warning` line;
- in runs D, E and F, `available` never falls below **40 MB** (a third of the
  iPhone 12's cap). E and F are the two that failed before the pickers were
  virtualized and the copy moved to a file: 2.4 MB left in E, and F killed twice
  (docs/share-sheet.md, _300 lists and 300 tags, and a copy at the cap_);
- in every run, laps 6–10 together add **under 5 MB** to the footprint at the
  end of a lap, 1 MB a lap on average: lap 10's end minus lap 5's. `compose`
  mounts twice a lap (back from each picker), so lap _k_ ends at
  `compose#(2k+1)`: compare `#21` with `#11`. Growth that levels off is the
  allocator's high-water mark; growth that keeps climbing is a leak, whatever
  the headroom. **A trend, not single laps** (changed 2026-12-21): the rule was
  "under 1 MB each", and in a process iOS keeps between shares one lap's end
  swings ±1.5 MB against the next. C, E and F missed the old rule on single
  laps whose rise the next lap gave back, at −0.9, −1.2 and +1.2 MB over the
  five (docs/share-sheet.md, _SDK 58, all six runs_). Still read the five lap
  ends in order: five rises in a row under the total are the start of a climb,
  so run five more laps before calling it a pass.

**Reading the runs**: B − A is what the article copy costs, C − A and E − C what
the taxonomy's size costs, F − E what a copy at the cap costs. In each line, `js` is the Hermes heap (live+garbage /
reserved): a footprint that grows with `js` is the sheet's JS holding memory; one
that grows while `js` stays flat is native — Fabric's views, text layout
(docs/share-sheet.md, _the share extension has almost no memory to spare_).

`SHARE-ANDROID-MEMORY-001` `release` `online` `android`

Android has no cap for the sheet — `ShareActivity` rides the app's process — so
this is a watch on the app's own limits rather than a pass/fail against a number
(docs/share-sheet.md, _Android's numbers_). On the `bracemark-pixel8` AVD or a real
phone, release build, `plus-worst` and `plus-large`, with the app's process warm (open the app
first) and once cold (`adb shell am force-stop com.bracemark.app` first): run the
same laps as above through an `ACTION_SEND` (a browser's Share, or the e2e
runner's `am start` in `e2e/runner/share.ts`), Save, then `npm run share:memory
-- android`. Raise logcat's buffer first (`adb logcat -G 16M`): a debug shell
logs enough that the default ring drops the first laps before the dump. **Pass**:
the sheet survives, `java` stays under half its ceiling, and `pss` at the end of
each lap shows no trend across laps 6–10 — on a debug shell it swings by tens of
MB lap to lap as the collectors run, so a trend, not a single delta, is the
reading.

## Store purchases

`IAP-NATIVE-001` fetches the App Store product on the iOS simulator and opens and
cancels StoreKit's sheet; `IAP-ENTITLEMENT-001` proves each client opens its
plan gates from a `manual` grant. Neither buys anything. Buying, restoring and
replaying need a store sandbox account and, on Android, a build Play installed —
neither of which a simulator, an emulator without a Google account, or Maestro
can stand in for (docs/e2e.md, _subscriptions_). Use a disposable account, the
build pointed at an api whose store secrets and notification URLs are set
(docs/iap.md, _config per env_), and record the store account's role (sandbox
tester, license tester), never its address or password.

### App Store sandbox purchase

`IAP-APPLE-RELEASE-001` `release` `online` `ios`

On a real iPhone running an App Store-compatible build (TestFlight or a
distribution-signed build), signed into a Sandbox Apple Account under Settings →
Developer:

1. Settings → Subscription: the Plus card shows the storefront's price, not
   `$48/year`, and **Upgrade to Plus** is enabled.
2. Upgrade, and confirm the sheet offers the free trial. Subscribe. The section
   says **You're on Plus now — thank you.** with no polling pause, and the plan
   box reads Plus with **free trial**.
3. The api bound it: the `purchases` row is `appstore`, on this account's
   `user_id`, with the trial end as `expires_at`
   (`npm run replay:appstore -- --dry-run` lists the sandbox notifications for
   it).
4. **Replay after a failed verify.** With a second disposable account, stop the
   api (or cut the device's network) after confirming the sheet and before the
   app hears back. The section says **Your purchase went through, but we could
   not record it. Tap Restore purchases to try again.** and stays Free — never
   "try again" alone, which would be a second purchase. Restore the api,
   force-quit and relaunch, open Subscription and press **Refresh**: Plus, with
   no second purchase — the unfinished transaction replayed through verify.
5. **Manage subscription** opens the App Store's subscription settings for
   Bracemark. Cancel there; **Refresh** reads "Free trial ends on <date> — you
   won't be charged."

### Play license-tester purchase

`IAP-PLAY-RELEASE-001` `release` `online` `android`

On a real Android device signed into a license-tester Google account, with the
build installed from the internal test track (a sideloaded build is not the
build Play bills):

1. Settings → Subscription: the Plus card shows Play's price, not `$48/year`,
   and **Upgrade to Plus** is enabled. Open the sheet and back out of it: the
   card returns enabled with **no error** under it (`IAP-NATIVE-001`'s claim,
   which the emulator cannot reach).
2. Upgrade again and confirm Play selected the free-trial offer. Buy with the
   "always approves" test instrument. The plan box reads Plus with **free
   trial**.
3. The `purchases` row is `playstore`, on this account. Play Console → Order
   management shows the order **acknowledged** within minutes — the api's
   server-side acknowledge, not only the app's `finishTransaction`.
4. Let the compressed test trial convert (minutes for a license tester): after
   **Refresh**, the box reads "Renews on <date>", with no **free trial** tag —
   the offer stays on Play's line item for good, so the label must follow the
   line's phase and not the offer (docs/iap.md, _the trial_).
5. **Manage subscription** opens Play's subscription screen for Bracemark.
   Cancel there: after **Refresh** the box reads "Ends on <date> — it won't
   renew." Press **Resubscribe** on the same Play screen before the period
   ends: after **Refresh** it reads "Renews on <date>" again, on the same
   `purchases` row.

The rest need a second purchase, so let the first lapse (a test subscription
renews every 30 minutes, six times at most; cancelling it ends it at the next
boundary). **A tester who has taken the trial is offered none again.** Play
Billing Lab → Subscription settings → _Test free trial or introductory offer_
makes the same account eligible once more; the setting lapses after two hours,
so tick it right before the purchase that needs it.

6. **A returning buyer gets no trial.** With that setting OFF, upgrade again:
   Play's sheet offers no trial and the box reads "Renews on <date>" at once,
   never **free trial**.
7. **Cancel inside the trial.** With the setting ON, upgrade, then cancel from
   Play's screen within the compressed trial (3 minutes). After **Refresh** the
   box reads "Free trial ends on <date> — you won't be charged." Once the trial
   has lapsed, **Refresh** reads Free. Play reports this cancel as a state of
   its own and leaves the line in its trial phase even after it expires, so
   both readings are the check (docs/iap.md, _the trial_).
8. **A declined payment.** Upgrade and choose "always declines" in the sheet.
   Under the card: **The Play Store could not complete this purchase. Check
   your payment method there and try again.** No library text ("Billing API
   version is not supported…"), and no `purchases` row.
9. **A chargeback.** Upgrade with "approves then charges back". Minutes after
   the first charge Play ends the purchase early: the row is `canceled` with
   `expires_at` pulled BACK from the period the charge bought, and **Refresh**
   reads Free.

### Restore purchases

`IAP-RESTORE-001` `release` `online` `ios` `android`

Run on each platform after its purchase check above, while that store account
still holds the subscription:

1. Delete the app, reinstall, sign in to the SAME Bracemark account. It reads
   Plus already (the server holds the purchase); **Restore purchases** reports
   `Restored — you're on Plus.` and nothing changes.
2. Sign out and sign in to a DIFFERENT, free disposable Bracemark account on the
   same device and store account. **Restore purchases** must not move the
   subscription: the section shows the server's refusal (`purchase_bound`) and
   the plan stays Free. On the server the row's `user_id` is still the first
   account's.
3. Sign in to a store account that never bought: **Restore purchases** says
   `No purchases to restore on this store account.`

## Store review prompt

`REVIEW-PROMPT-RELEASE-001` `release` `online` `ios` `android`

Development builds never ask (`__DEV__`), so no Maestro run can reach this, and the
OS decides whether a sheet appears at all — which is what this checks. The rules
are `apps/bracemark-expo/src/lib/review-prompt.ts`; the platform behaviour is
docs/expo-dependencies.md, _expo-store-review_. Start each platform from a fresh
install so the device has never been asked.

1. **iOS.** From `apps/bracemark-expo`, build Release on the simulator —
   `npx expo run:ios --configuration Release` — and sign in to a disposable
   account. Save nine links from the add panel: no sheet. Save a tenth: the
   rating sheet rises about a second and a half after the panel closes, over the
   list rather than over the panel. Dismiss it.
2. **The window holds.** Save ten more: no sheet.
3. **An import never asks.** Delete the app, reinstall, sign in, and import a
   small HTML bookmarks file with no saves first: the receipt shows and no sheet
   follows. Then save nine links: still no sheet, because imported links are not
   saves. The tenth raises it.
4. **Share-sheet saves count, but don't ask.** Reinstall and sign in. Share nine
   links from Safari through the share sheet: no sheet, in Safari or on
   returning to the app. Save one from the add panel: the sheet rises.
5. **Never after a failure.** A save refused as a duplicate doesn't count toward
   the ten.
6. **The store page retires it.** Reinstall and sign in. In Settings → About,
   press **Rate Bracemark**: the App Store opens on Bracemark's review composer.
   Come back. Save ten links: no sheet.
7. **Leaving holds the ask, it doesn't spend it.** Reinstall and sign in. Save
   nine links, then a tenth, and go to the Home screen as soon as the panel
   closes — inside the second and a half. Come back: no sheet. Save one more and
   stay: the sheet rises.
8. **Sign-out starts it over.** Carry on from step 6 or 7, sign out, and sign in
   again. Save ten links: the sheet rises — the bookkeeping is wiped with the
   rest of the device store, and only the OS's own cap outlasts it.
9. **Android.** Upload the release build to Play's internal app sharing (or an
   internal testing track), install it from that link on a device signed in to
   a Google account that has not reviewed Bracemark, and repeat steps 1, 4 and 6.
   Play shows its in-app review card; a sideloaded build calls the same code and
   shows nothing, which is expected.

## Uploads after the app is left

`BACKGROUND-UPLOAD-RELEASE-001` `release` `online` `ios` `android`

What `BACKGROUND-UPLOAD-ANDROID-001` can't show: a process that Android starts for the
upload alone, which a development build has no bundle for, and iOS's extra seconds, which
the simulator doesn't enforce (docs/local-first-sync.md, _a push that outlives the
screen_). Use a release build on each phone, and a web profile on the same account to look
from. Don't reopen the app until the step says so.

1. **Android, killed.** Turn on airplane mode, save a link, go to the Home screen, and swipe
   the app away in Recents. Turn airplane mode off. The link reaches the web without the app
   being opened: often in seconds, usually no more than 45 minutes after the app was left.
2. **Android, shared with the app closed.** Swipe the app away, turn on airplane mode, share a
   page from Chrome and save it, then turn airplane mode off. Same result.
3. **iPhone, slow network.** Turn on a slow Network Link Conditioner profile (Settings →
   Developer). Save a link and go to the Home screen at once. It reaches the web within about
   30 seconds.
4. **iPhone, the share extension.** On the same profile, share a page from Safari, press Save,
   and let the sheet close. It reaches the web within about 30 seconds. Then share twice in a
   row, the second as soon as the first sheet has closed: the second sheet opens and saves,
   and both links are in the app when it is next opened.

## Android foldable

`WINDOW-FOLD-ANDROID-001` `release` `online` `android`

`WINDOW-RESIZE-ANDROID-001` already proves, on the tablet AVD, that the window
crossing 768 is a re-layout and not a remount: it shrinks the display with
`wm size`. A real fold is more than that. It switches to a different screen, with
its own camera cutout and insets. It brings up the lock screen. And open, it
hands the app a near-square window that no other device here has. That is what
this checks.

It is manual on an emulator, not an e2e leg. The fold AVD carries the Google
account and the PIN that Google Password Manager needs, so the e2e preflight
refuses it. Folding is also both of the runner's two widths at once
(docs/app-drivers.md, _the AVDs_, _the fold AVD_).

**Setup.** Start `npm run expo:android:emulator:fold`, with its window, so the
toolbar's fold buttons are there. Boot no other Android device, so
`npm run expo:android` installs the dev build on this one. Sign in as `plus-full`
(`npm run seed:accounts`; docs/e2e.md, _seeded dev accounts_), so there are
1,000 links to scroll. Google Password Manager offers to save the login: press
**Back**, not "Not now", because a "Not now" makes the next sheet offer "Never"
(docs/password-manager.md, _the Android app_).

Fold and unfold with the toolbar, or with `adb -s emulator-5558 emu fold` /
`emu unfold`. ⚠ **Folding brings up the lock screen, and a swipe dismisses it.**
The app pauses behind it, as it does for any lock screen. On 2026-11-08 every
fold showed it, and none needed the PIN, even after 65 s; unfolding showed
nothing. Swipe it away within 60 s, so the app lock's grace window does not
come into it (except in step 6). **Never type the PIN without looking.** When
the lock screen is already gone, the digits and the Enter land in the app's
focused field, and the Enter can close or submit what you are checking.

**After a cold boot, unlock with the PIN before installing.** Until the first
unlock after boot, Android cannot open the app. `npm run expo:android` then
installs the build and fails to open it ("unable to resolve Intent"), and Metro
exits with it. Unlock, run `npm run expo:start`, and open the app with
`npm run android:open -w @stxapps/bracemark-expo`.

1. **Open, upright** (2076×2152 at 390 dpi, 851 × 882 dp; a portrait window, so
   the links rail starts at 240). The links and settings rails dock. In the
   ~611 dp links pane, rows show the title, host, tags and date. Drag the rail's
   grip to its widest step, 320: the 40% limit stops it there
   (docs/safe-area.md, _wide windows on native_). That leaves about 531 dp,
   below the 576 a row needs for its date column (`link-row.tsx`). The date
   column goes, the title takes the room, and nothing clips. Drag back to 240:
   the date column comes back.
2. **Open, on its side** (882 × 851, landscape, rail 280 by default). The same
   checks. The rails stay docked.
3. **The cutouts.** The open screen's camera hole is in its top-right corner.
   Android reports it as a 136 px (56 dp) top inset, upright and on its side.
   The topbar's trailing controls sit clear of it both ways. Folded, the outer
   screen's hole is top centre (152 px).
4. **Dialogs, open.** The add panel, the link editor and Advanced Search are
   centred `max-w-lg` dialogs, and the add panel's backdrop covers the docked
   rail (as `LAYOUT-WIDE-001` checks on the tablet).
5. **Fold, swipe the lock screen away, check; unfold, check.** Do this once from each of these
   states, with the keyboard up where there is a field:
   - the add panel with a half-typed URL;
   - the link editor with a title changed and not saved;
   - the links list scrolled several hundred rows down;
   - Advanced Search with a query typed;
   - Settings, one level in.

   **Pass:** the same screen with the same text after each change. The panel and
   the editor turn from dialogs into bottom sheets and back. The list stays
   near where it was. **Fail:** the app restarts (the landing screen, or the
   links screen at the top), or a field comes back empty. That means the activity
   was recreated (docs/expo-build.md, _devices_, `smallestScreenSize`).

   ⚠ **Known failure, open upstream: folded, the app can keep the wide layout.**
   The rail stays docked on the 443 dp outer screen, the list is squeezed to a
   letter or two per title, and there is no menu button. Nothing was remounted
   and no text is lost, and it does not clear by waiting, scrolling or leaving
   the app; the next unfold does. On 2026-11-08 (React Native 0.81.5, Android 16) it happened on 3 of about 16 folds and none of the unfolds. Android had
   the new size: `DeviceInfo`'s window read 1080×2424 px. But JS's `Dimensions`
   still held the open screen's 851.7 × 882.9 dp, because React Native never
   sent its dimensions-changed event. `useWideWindow` (`lib/window-class.ts`) and
   Uniwind's `md:` both read that value, so a JS-side listener cannot fix it.
   Upstream: [react/react-native#52952](https://github.com/react/react-native/issues/52952)
   is open, and it is the one to watch. Its stale bot flagged it on 2026-08-18
   for closing, so check it is still open. A reproducer project is in
   [the thread](https://github.com/react/react-native/issues/52952#issuecomment-3146415102).
   That comment calls Android 16 unaffected, but here, on 16, it is intermittent.
   The fix proposed in
   [#53467](https://github.com/react/react-native/pull/53467) (`ReactRootView`
   listening to `WindowInfoTracker`) was closed unmerged as a draft. The thread
   suggests `useSafeAreaFrame` (react-native-safe-area-context) as a stopgap.
   Here it could only correct the JS branches: Uniwind's `md:` still reads
   `Dimensions`, so a fix has to make React Native send the event. Spot it with
   `uiautomator dump`: `links-screen`'s left edge is still at 585 px on a
   1080 px screen. Fold and unfold a few times per state, since one clean fold
   proves nothing. Record a sighting as this known failure, not as a new one,
   until upstream ships a fix or the app adds a native one.

6. **The app lock across a fold.** Set an app lock (Settings → Misc). Fold, and
   swipe the lock screen away within 60 s: the app is still open. Unfold, fold
   again, wait more than 60 s, then swipe it away: Bracemark's own lock gate is
   up, and its password opens it (docs/locks.md, the 60 s grace window). Remove
   the lock afterwards.
7. **The share panel.** Open a page in Chrome, share it to Bracemark, and fold
   and unfold with the panel up. It keeps the URL, and saving works
   (docs/share-sheet.md: the share activity declares `smallestScreenSize` too).
8. **The keyboard, open.** In the add panel and the link editor, switch Gboard
   to its split layout and then to floating. The sticky footers' buttons stay
   above the keys, or at least reachable. Record what happens: whether the
   footers' lift holds for a keyboard that is not docked to the bottom is open
   (docs/soft-keyboard.md).
9. **Half-open.** Bend the screen to about 90°, upright and on its side:
   `adb -s emulator-5558 emu sensor set hinge-angle0 90` (`dumpsys device_state`
   reads `HALF_OPENED`; `180` lays it flat again). To turn it, set
   `accelerometer_rotation` to 0 first, or `user_rotation` is ignored. The app does not read
   the hinge, on purpose (docs/expo-build.md, _devices_). Check only that the
   list and the dialogs still read with the screen bent.

Record the build, the AVD's Android and Gboard versions, and a pass or fail for
each step. Note the rail width at step 1 if a row clipped.

## iPad windows

`WINDOW-CONTROLS-IOS-001` `release` `online` `ios`

In an iPad window, iPadOS draws its close, minimize and tile controls over the
app's top-left corner, and every bar that starts there moves its first element
to where they end (docs/ipad-window.md). Nothing automated runs in a window: the
wide iOS runs refuse any iPad not in Full Screen Apps, because a window breaks
`WINDOW-ROTATE-IOS-001`. So this is by hand, on the iPad (A16) simulator or an
iPad.

**Setup.** _Settings → Multitasking & Gestures → Windowed Apps._ Open Bracemark,
signed in, and drag the resize grip in the window's bottom-right corner until the
window is well short of the screen. Upright, about 375 × 486 is narrow, with the
drawers; on its side, widen it past 768 for the docked rails.

1. **Narrow, upright.** The links topbar's drawer button and the list name sit
   right of the controls, with clear space between. Press the drawer button's
   glyph: the drawer opens, and its Bracemark lockup sits right of the controls,
   as far from them as the glyph was.
   Settings (the ⋯ menu): its topbar and its drawer, the same. A link's ⋯ →
   Read: the reader's title sits right of the controls, at the same distance.
2. **Wide, on its side.** The docked rail's lockup sits right of the controls.
   Hide the rail: the topbar's Show button does too, and opens the rail.
3. **Stage Manager**, a small window: step 1 again. Then maximise it: no
   controls, and every bar back where it is full screen.
4. **The keyboard**, on its side, in a narrow window that ends above the screen's
   bottom edge. A link's ⋯ → Move to, and press its search: the dialog rests just
   above the keys, with several lists showing. ⋯ → Edit, and press Title, then
   Note: Cancel and Save rest on the keys (docs/soft-keyboard.md, _a window that
   ends above the screen_).
5. **Full Screen Apps, and back.** Every one of those bars is where it was
   before this check, with no space at the left, both ways round. Then
   **restart the device** and check again. iOS 26.5 went on reporting the
   controls after the switch back until a restart; the app ignores that for a
   window the size of the screen, and this step is what would show that it
   stopped.

**Pass:** nothing under the controls, and every press lands. **Fail:** a glyph,
the lockup or a title under the controls, or a press on a glyph that expands the
controls instead, or a gap between a dialog or sheet and the keys.

Leave the device in Full Screen Apps, upright, or the next wide run is refused.

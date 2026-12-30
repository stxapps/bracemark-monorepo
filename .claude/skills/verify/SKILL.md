---
name: verify
description: How to build, launch, and drive this repo's apps to verify a change end-to-end — bracemark-web via headless Chromium, bracemark-extension as an unpacked build, bracemark-expo on the iOS simulator or Android emulator. Also which Chrome to drive for which app, and real Safari on macOS or in the iOS Simulator for AutoFill and Passwords. Use when the change has to be SEEN running; when a test, typecheck, or a read of the code can settle the question, do that instead.
---

# Verifying changes in this repo

## Pick the cheapest instrument that can answer the question

Driving an app is the most expensive way to learn anything in this repo — not
because of this file, but because of what the loop spends: a screenshot costs
roughly a page of prose, a hierarchy dump several pages, and every tool call
round-trips the whole transcript. Ordered by cost, use the first one that
actually settles the question:

1. **Read the code** — for "is this wired up", "does this branch run".
2. **`npx nx test <project>` / `npx nx typecheck <project>`** — for logic,
   reducers, query builders, anything with an expected value.
3. **A DOM/text assertion in a headless script** (`textContent`,
   `getAttribute`, `count()`) — for "did the right thing render". Costs
   ~nothing next to an image.
4. **A screenshot** — only when the question is genuinely visual: spacing,
   contrast, overflow, safe-area, "does this look right".
5. **A native device** — only when the change is native, or visual on a
   surface web can't show (see the expo section's own gate).

**Then keep the loop tight:**

- **Assert in the script; print a verdict, not the state.** Have the script
  compute the answer and print `PASS`/`FAIL` plus the one number that decided
  it. Reading a tree or an image to judge it by eye costs orders of magnitude
  more than the script printing `scrollWidth 412 > 390 FAIL`. The pixel-read
  recipe in the expo Gotchas is the model: one integer, not a picture.
- **One script per run, not a tool call per step.** Launch, act, assert and
  print in a single node script — each extra round-trip re-sends everything.
- **Reuse what's already up.** `npm run dev` in the background and one browser
  launch serve every check in a session; restarting them buys nothing.
- **Crop, don't shrink.** `locator.screenshot()` or `screenshot({ clip })` is
  the big saving. Lowering `deviceScaleFactor` is not — a full-page shot gets
  downsampled to a fixed budget anyway, so you pay full price and then read the
  detail you wanted at half resolution.
- **Never dump a whole hierarchy into the transcript** — grep it for the node
  you're asking about (both dump commands below show the spelling).

## Launch

- `npm run dev` (background) starts bracemark-web on :3000, bracemark-api (wrangler,
  local D1/R2 emulation) on :8787, and bracemark-extractor. Wait for
  `curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/` → 200 (~15s).
- Local state lives under `apps/bracemark-api/.wrangler/`; creating a throwaway
  account per run is cheap and avoids depending on existing state.
- **Check what is already up before launching anything.** A dev server, a
  simulator or an emulator may already be running — started by the user, by
  another session, or by another agent — and reusing one is free where starting
  a second is not. Take one over or kill it whenever you need to; nothing here
  is precious. The only thing to establish first is WHOSE it is (Gotchas, _a
  port can belong to another clone_).
- **Inside one clone, a second `dev` is a no-op that reports success.** With a
  `nx run-many -t dev` already holding the task, a scoped `npx nx dev` on the
  same project prints `Waiting for … in another nx process` and then
  `Successfully ran target dev` — having served nothing. So there is no "restart
  just the web leg": stop the `run-many` and re-run `npm run dev`.

## Drive bracemark-web (GUI surface)

- **`playwright-core` is a root devDependency** — no per-session install, no scratch
  dir needed. It ships no browser, so drive the system Chrome via `executablePath`:

  ```js
  import { chromium } from 'playwright-core';
  const browser = await chromium.launch({
    executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  });
  ```

  Headless is the default, and `deviceScaleFactor: 2` on the context makes
  screenshots legible at this repo's type sizes. Pass `headless: false` (plus
  `slowMo: 250`) to watch a run live. `/Applications/Chromium.app/Contents/MacOS/Chromium`
  works the same way if Chrome is gone.

- **WHICH CHROME: system Chrome for everything except the browser extension.**
  System Chrome **will not load an unpacked extension** — measured on Chrome 151
  with the correct arg pair, and it stays unloaded with
  `--disable-features=DisableLoadExtensionCommandLineSwitch` and with
  `--enable-unsafe-extension-debugging` too. It doesn't error: the launch
  succeeds, `chrome://extensions` lists nothing, and no service worker ever
  appears, so it reads as a manifest problem. Playwright's own Chromium loads the
  same directory first try. So: system Chrome for bracemark-web and
  bracemark-site, Playwright's bundled Chromium **only** for
  bracemark-extension — see its section below, which carries the install caveat.

- **Narrow layouts: set the context viewport, don't size the window.**
  `newPage({ viewport: { width: 390, height: 844 } })` lays out at a true 390 —
  verified here: `innerWidth` 390, `documentElement.clientWidth` 390,
  `(max-width:400px)` matches. Chrome's own `--headless --window-size=390,H`
  does **not**: the layout viewport floors at **500px**, so the page lays out at
  500 and the PNG is merely cropped to 390. That reads exactly like a
  horizontal-overflow bug that isn't there. If you ever need that CLI path,
  measure through an iframe instead (iframes have no minimum) — compare
  `iframe.contentDocument.documentElement.scrollWidth` against the iframe width,
  and find the offending element with `el.getBoundingClientRect().right > width`.

- **To capture a state that resolves too fast to screenshot**, stretch it with
  CDP rather than racing it. A local-first read (Dexie → decrypt → render)
  resolves in tens of ms, so a skeleton can't be caught by screenshotting in a
  tight loop — every frame lands after it.

  ```js
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 20 });
  await page.goto(url); // the transient state now spans several frames
  // …screenshot burst…
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  ```

  Network throttling does nothing here — the work is CPU-bound and local, not
  fetched — and adding an artificial delay to the app to see it means shipping
  (or forgetting to remove) test-only code. Remount the component by navigating
  between views rather than reloading, so the one-time app-shell gates
  (`InitialSyncGate`'s "Decrypting your links…") don't cover the frames you want.

- Why this and not a browser test target, when to reach for claude-in-chrome
  instead, and how the native apps get driven: `docs/app-drivers.md`.

- Flows that worked headless: create account at `/create-account`
  (Username/Password labels, button /create/i — Argon2 makes this take a few
  seconds; wait for URL /links/), add links via the topbar `Add` popover
  (label `URL`, button `Save`), manage lists at `/settings/lists` (create field
  label `New list name`, Enter commits; rows are inputs — match
  `input[aria-label="List name"][value="<name>"]`, per-row kebab label
  `List actions`), sidebar rows are buttons named by list name.
- `playwright-core` has no Testing Library helpers (`getByDisplayValue` doesn't
  exist) — use attribute selectors for the uncontrolled inputs.
- Layouts render a link's title, falling back to the URL with a leading
  `https://` stripped (host + path, via `displayUrl`) when there's no title;
  the host also shows on a secondary line/column. So untitled links ARE
  distinguishable by path — asserting on distinct paths (or distinct hosts)
  both work.

## Drive bracemark-extension (popup + options)

**Try the tab first.** `chrome-extension://<id>/popup.html` in an ordinary page,
with `newPage({ viewport: { width: 360, height: 700 }, deviceScaleFactor: 2 })`,
lays out and paints exactly as the real popup does and is screenshot-able.
Everything below the first two bullets is only for questions about the popup
**window** — its width, its scrollbars — which a tab cannot answer.

- **Build first; there is no dev-server path.** `npx nx build
@stxapps/bracemark-extension` → `apps/bracemark-extension/.output/chrome-mv3`,
  ~2 s and gitignored. Load it with **both** args — `--load-extension` alone
  silently loads nothing, even on Chromium:

  ```js
  import { chromium } from 'playwright'; // NOT playwright-core: needs the bundled browser
  const ext = path.resolve('apps/bracemark-extension/.output/chrome-mv3');
  const ctx = await chromium.launchPersistentContext(dir, {
    headless: false, // headed: see the scrollbar note below
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  const sw = ctx.serviceWorkers()[0]; // poll for it; it is the background worker
  const id = new URL(sw.url()).host; // the extension id
  ```

  **The bundled browser is not installed by default** — `npx playwright install
chromium` (~550 MB into `~/Library/Caches/ms-playwright/`) if it is absent.
  That is the one sanctioned reason to run that command here; see
  `docs/e2e.md`, _the browser this repo drives_, for why it is otherwise avoided.

  **Or use the system Microsoft Edge, which needs no download.** It still honours
  both args (Edge 158): add `executablePath: '/Applications/Microsoft
Edge.app/Contents/MacOS/Microsoft Edge'` to the options above, with
  `playwright-core`. Use a fresh `dir`, never the user's Edge profile.

- **Signed-out screens need no setup.** A fresh `userDataDir` opens on `SignIn`.
- **The popup window is NOT an attachable page.** `chrome.action.openPopup()`
  from the service worker opens it, but it never appears in `ctx.pages()` and no
  `page` event fires, so you cannot `evaluate` or screenshot it directly. Nor can
  the OS: `screencapture` fails with `could not create image from display` (no
  screen-recording permission for the terminal). Measure it from **inside**:
  append `<script src="./probe.js">` to `.output/chrome-mv3/popup.html`, have it
  `chrome.storage.local.set({...})` after a delay, and read that back with
  `sw.evaluate(() => chrome.storage.local.get(…))`. **A rebuild deletes the probe
  and rewrites the html** — re-inject after every `nx build`, or the read silently
  returns nothing.
- **Popup width is content-driven, height caps at 600.** Measured: a 360px shell
  gives a 360px popup; once the document passes 600px Chrome grows the popup to
  **375** and paints the scrollbar outside the shell. So a fixed-width popup frame
  never moves — which is why it opts out of the scrollbar gutter
  (`entrypoints/popup/Shell.tsx`, `docs/safe-area.md`).
- **Scrollbar bugs are invisible to the DOM — pixel-scan a screenshot, headed.**
  The gutter bug that motivated all of this measured _perfectly_: `innerWidth`
  360, shell 360, inputs 16→344, `p-4` resolving to 16px — while everything past
  x=345 was never painted. `getBoundingClientRect` cannot see a paint clip. Shoot
  a narrow `clip` of the edge in question, then decode it in a throwaway headless
  page (`img` → `canvas` → `getImageData`) and print the last non-white x as a
  number. Headless renders zero-width scrollbars, so the _subject_ browser must be
  `headless: false` (`docs/safe-area.md`, _checking any of this_); the browser
  doing the decoding can be headless.

## Gotchas

- **Nx TUI is disabled on purpose** (`"tui": { "enabled": false }` in `nx.json`) —
  keep `--output-style=stream` output; don't re-enable. The TUI's pseudo-terminal
  stops wrangler's local proxy from ever becoming reachable under
  `nx run-many -t dev`: `localhost:8787` is dead while next on `:3000` is fine, so
  it reads as an api problem. Standalone `nx run @stxapps/bracemark-api:dev` works,
  because that task gets a plain terminal. Confirmed both ways — `NX_TUI=false`
  makes the dev servers reachable, and wrangler's own
  `--show-interactive-dev-session=false` does NOT fix it. The setting is global
  because a raw `nx run-many -t dev` would otherwise still break, and `nx.json` is
  plain JSON that can't hold a comment saying so. Unrelated but adjacent:
  `wrangler.jsonc` pins `dev.port: 8787`, so a port conflict fails loudly instead
  of silently drifting to 8788.
- **⚠ A port can belong to another clone, and nothing on screen says so.** There
  is more than one checkout of this repo on this machine
  (`bracemark-monorepo-alice`, `-bob`), plus whatever another session or another
  agent left running. All of them want the same five ports, and every way that
  goes wrong is silent and reads as a broken change. **:3000** held by the other
  clone's `next dev` means you drive ITS tree, and your edit is simply absent.
  **:8787** means you also read its `apps/bracemark-api/.wrangler/`, so a
  throwaway account arrives holding another checkout's links. **:8081** is the
  worst, because the device hides it: `ios:open`/`android:open` hardcode
  `url=http://localhost:8081/`, so the dev build on the shared simulator loads
  whichever Metro won that port — the same symptom as the stale-bundle gotcha in
  the expo section below, on which `watchman watch-del` + `expo start --clear`
  has no effect at all.

  Resolve it by the LISTENER'S CWD, the only thing that names a working
  directory:

  ```sh
  for p in 3000 3001 8081 8787 8788; do
    for pid in $(lsof -nP -iTCP:$p -sTCP:LISTEN -t); do
      printf '%s\t%s\t%s\n' "$p" "$(ps -o comm= -p $pid)" \
        "$(lsof -a -p $pid -d cwd -Fn | sed -n 's/^n//p')"
    done
  done
  ```

  Then reuse it, or kill it and launch your own — a dev server is cheap and
  none of this is precious. **Do not filter lsof's output with grep.** Its NAME
  column is `*:8787 (LISTEN)`, with a space before the paren, so a pattern like
  `:8787(` matches nothing and reports an IDLE MACHINE while a full stack is up
  — which is the one answer that makes you start a duplicate, or kill the wrong
  process while cleaning up after yourself. Pass the port to `-iTCP:` and let
  lsof do the matching.

  **The third option, when the other stack has to stay up** — an A/B of two
  builds side by side — is this clone's web leg alone, beside it:

  ```sh
  npx nx dev @stxapps/bracemark-web -- --port 3001
  ```

  nx appends the flag, so the task runs `next dev --port 3000 --port 3001` and
  the last one wins. It works because bracemark-api's `development`
  `CORS_ORIGINS` already lists `localhost:3001` (the marketing site's port), so
  this app calls the OTHER clone's api on :8787 unchanged — and a second origin
  means its own IndexedDB and session, which is what lets the two sit in adjacent
  tabs. The limits are all silent except the last:
  - **Client-only changes** (`apps/bracemark-web`, `packages/web-*`). The api is
    still the other clone's code and its `.wrangler/` state, so both clones must
    agree on everything the api serves — compare
    `git -C ../<other clone> rev-parse HEAD` — and a change under
    `apps/bracemark-api` needs this clone's own stack.
  - **No server extraction.** bracemark-extractor's `development` `CORS_ORIGINS`
    is `localhost:3000` only, so every call to :8788 from this origin is refused
    by the browser and reads as extraction being broken.
  - **:3001 is taken**, so no `npm run dev:site` and no `npm run e2e:pwa`
    meanwhile — and sign-out, which leaves for `NEXT_PUBLIC_SITE_URL`, lands back
    on this app instead of a site.
  - **Not for `npm run e2e:web`.** `E2E_WEB_URL=http://localhost:3001` moves the
    web origin, but the runner still resolves :8787 to its listener's cwd and
    refuses an api from another checkout. That refusal is the design, not an
    obstacle: drive this one by hand or with a headless script.

  **Devices are the same hazard with different economics.** The simulator and
  the emulator are machine-global, and `com.bracemark.app` is ONE app id, so the
  clone that last ran `expo:ios`/`expo:android` owns the installed binary.
  Killing an emulator costs a ~32s reboot; clobbering an install costs the
  multi-minute native build the expo section gates on. Kill a device freely,
  reinstall deliberately.

- **`Error evaluating Node.js code` from a Next dev server: clear the turbopack
  cache before you touch `node_modules`.** `.next/dev/cache/turbopack` (hundreds
  of MB, per Next app) caches the **result of evaluating `postcss.config.js` in
  Node**, including the _failure_, and its invalidation keys are source files
  (`globals.css`, `postcss.config.js`) — **not** `node_modules`. So a package
  that was missing when the config was first evaluated stays missing to the cache
  after you install it: `next dev` replays the old error forever, across
  restarts. Seen as `http://localhost:3000/` → HTTP 500 with
  `Error: Cannot find module 'enhanced-resolve'`, require stack
  `@tailwindcss/node/dist/index.js` ← `@tailwindcss/postcss` ← a
  `.next/dev/build/chunks/*` file. Tell it apart from a real dependency problem:
  with a stale cache `ls node_modules/<pkg>`,
  `npm ls <pkg>`, `npm install --dry-run` ("up to date") and
  `node -e "require('<the requiring file>')"` **all pass** while the server still
  500s; the 500 also arrives instantly, with no compile pause, and names a chunk
  hash `.next/dev/build/postcss.js` no longer references. Fix is
  `rm -rf apps/<app>/.next/dev/cache/turbopack` — that directory alone, no need
  to nuke `.next`, and `nx reset` does not touch it. Both `bracemark-web` and
  `bracemark-site` are Next 16 + Turbopack, but only `bracemark-web` still keeps
  this cache: `bracemark-site` turns it off
  (`experimental.turbopackFileSystemCacheForDev: false`) for a second, quieter
  failure of the same directory — a dev stylesheet **one edit behind
  `globals.css`**, with no error, after the stylesheet and a component both
  changed while the server was stopped. Its `next.config.js` has the mechanism
  and the measurement. The same recipe did not reproduce on `bracemark-web` in
  three tries, so its cache was left on; if a rule that is in `globals.css` is
  not on the page there, clear the directory before debugging the rule.

  **On `bracemark-web` it has since shown a third face: a route that exists
  answering 404.** On 2026-11-09 a freshly started `npm run dev` served
  `/settings`, `/links` and `/create-account` at 200, and every
  `/settings/<section>` — the `[section]` dynamic route, `lists` and `account`
  alike, all valid ids in `sections.tsx` — at **404** "Page not found", in tens
  of milliseconds, with nothing in the dev log but `GET /settings/lists 404`. It
  surfaced as an e2e failure that names neither: the native runner's account
  setup timing out on `getByLabel('New list name')` (`e2e/web/fixtures/taxonomy.ts`)
  before any device step. Stopping the stack, removing
  `apps/bracemark-web/.next/dev/cache/turbopack` (399 MB) and restarting brought
  both sections back at 200. The cache and the restart were not separated — a
  plain restart was not tried first — so treat a 404 on a route whose page and
  id plainly exist as this, and clear the directory before reading the router.

- **A hydration error on `localhost:3001` is your browser, not the site.** Under
  `npm run dev:site`, visiting the marketing site can log "Hydration failed…" with
  `+ <main className="flex-1">` / `- <div className="px-safe">`. It is not an app
  or Next bug: `curl localhost:3001/` returns exactly what `layout.tsx` +
  `page.tsx` should emit, and an extension-free headless load has zero console
  errors with shell children `["HEADER","MAIN","FOOTER"]`. React prints `+` for a
  client fiber with no matching DOM node and `-` for leftover server DOM, so
  `<main>` was already gone at hydration time with its child in its place — the
  DOM was mutated before React ran, which the app cannot cause. Re-confirm in an
  Incognito or guest window and ignore it in dev. The Bracemark **browser
  extension** is ruled out: its dev manifest declares no `content_scripts`.
- Sign-out now leaves the app for the marketing site's landing page
  (`NEXT_PUBLIC_SITE_URL`, so `localhost:3001` in dev) — a cross-origin
  `location.replace`, not a route change, so don't wait for a bracemark-web URL
  after it and expect the site dev server to be up. Sign-in is `/sign-in`. After
  sign-in, give the initial sync ~2s before asserting on content.
- Creating an account headless: fill `#username`, replace `#signup-new-password`
  with a known password (the field starts on generated words), then "Create
  account" — one step, which creates the account and signs in (Argon2 makes it take
  a few seconds). The welcome follows: "Skip for now" (no recovery code), "Skip" (no
  check), "Start using Bracemark". `e2e/web/fixtures/account.ts` is the scripted copy.

## Drive real Safari on macOS

Only for AutoFill, Passwords and their offers; the reasoning, the grants and the
risks are in `docs/app-drivers.md`, _driving real Safari on macOS_. It is the user's
real profile, so stay on staging (`https://app.dryrunbase.com`) in a new window, and
check the grants first. Keep helper files in a temp directory, and delete them last.

```sh
screencapture -x /tmp/s.png                                                # Screen Recording
osascript -e 'tell application "System Events" to tell process "Safari" to count windows'   # Accessibility
osascript -e 'tell application "Safari" to do JavaScript "1+1" in front document'           # Apple Events
```

```sh
# A new window, so nothing of the user's moves.
osascript -e 'tell application "Safari"' -e 'activate' \
  -e 'make new document with properties {URL:"https://app.dryrunbase.com/create-account"}' \
  -e 'set bounds of front window to {60, 60, 1160, 860}' -e 'end tell'

js()   { osascript -e 'on run argv' -e 'tell application "Safari" to do JavaScript (item 1 of argv) in front document' -e 'end run' "$1"; }
# ⚠ System Events types into WHATEVER IS FRONTMOST. The terminal's own app is, after
# any tool call, so an unguarded keystroke lands in the editor, and a Return sends it.
front() { osascript -e 'tell application "Safari" to activate' >/dev/null; sleep 0.6
  [ "$(osascript -e 'tell application "System Events" to get name of first process whose frontmost is true')" = Safari ]; }
key()  { front || { echo 'Safari is not frontmost: not typing'; return 1; }
  osascript -e 'on run argv' -e 'tell application "System Events" to keystroke (item 1 of argv)' -e 'end run' "$1"; }
code() { front || { echo 'Safari is not frontmost: not typing'; return 1; }
  osascript -e "tell application \"System Events\" to key code $1"; }   # 36 return, 53 esc, 125 down, 51 delete
sheet() { osascript -e 'tell application "System Events" to tell process "Safari" to get name of buttons of sheet 1 of window 1' 2>/dev/null; }
press() { osascript -e "tell application \"System Events\" to tell process \"Safari\" to click button \"$1\" of sheet 1 of window 1"; }
```

- **Submit with a real Return, and type the passwords.** A scripted `click()` on the
  submit button drew no save or update offer where a Return on the same form did, so a
  silence after one says nothing. A password typed by `key` is what a person's is.
- **Screenshots:** the display is 3840×2160 at 2×, so a screen point is a pixel ÷ 2.
  The window opened above spans pixels 120–2320 by 120–1720.
  Crop before reading, for example `sips -c 860 900 --cropOffset 380 800 s.png --out c.png`
  (height, width; then y, x), and `montage` several variants into one picture.
- **See the popup:** blur then focus the field and wait a second. It is in no
  accessibility window, so only a screenshot shows it.
- **Pick a menu row:** screenshot first, since the rows move. Press 125 per row, then
  36, and read the field's value back. If `Passwords…` was picked, the Passwords lock
  screen opens: type nothing, and run `osascript -e 'tell application "Passwords" to quit'`.
- **Set a React field without keystrokes:**
  `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,v); e.dispatchEvent(new Event('input',{bubbles:true}))`
- **Open the links page's ⋯ menu:** dispatch `pointerdown`, `mousedown`, `pointerup`,
  `mouseup` and `click` on the `More options` button, then `.click()` the `Sign out`
  menu item, and wait for `location.pathname` to leave `/links` before navigating.
- **Test a build rather than staging's form:** read the card's `innerHTML` from the
  local build headless, then set it on staging's `[data-slot=card-content]` with `js`.
  That answers AutoFill's classification only.
- **Finish:** close the window, delete the temp files, and tell the user which `e2e_`
  logins and staging accounts remain and to turn the grants off.

## Drive Safari in the iOS Simulator

The Simulator's Safari has real AutoFill, with its own Passwords store, so try it
before asking for a real iPhone. Staging works as it is. For a local build over HTTPS,
the recipe and every trap are in `docs/app-drivers.md`, _driving Safari in the iOS
Simulator_. Read those first, because a repeated tap or a saved file reads as a bug.

```sh
xcrun simctl openurl booted https://app.dryrunbase.com/create-account
xcrun simctl pbpaste booted                 # what the page's Copy button copied
```

```yaml
appId: com.apple.mobilesafari
---
- tapOn:
    text: 'Save & Fill'
    retryTapIfNoChange: false # a retry on a repeat sheet is a second accept
```

## Drive bracemark-expo (native surface)

**Check whether you need this first.** Unlike the web surface — where
`npm run dev` is 15 s and driving is nearly free — every path here starts with a
**multi-minute native build that holds the foreground running Metro**, plus a
~32 s cold emulator boot. Most changes are answered cheaper by jest
(`npx nx test @stxapps/bracemark-expo`) or by the web surface above. Reach for a
device when the change is native, visual, or layout/safe-area shaped, i.e. when
you need to _look_ at it.

For **suite** runs (`npm run e2e:ios:iphone` / `e2e:android:phone`, `e2e:contract:ios` /
`e2e:contract:android`) stop here and read `e2e/README.md` — this section is the
ad-hoc "show me my change" loop.

- **The prerequisite is an installed dev build**, and nothing installs it for
  you: `npm run expo:android` or `npm run expo:ios` (from the root; both hold the
  foreground, so background them or use a second terminal). App id is
  `com.bracemark.app`. Both native dirs are prebuilt already — only re-run
  `npm run prebuild` after an `app.config.ts`/plugin/native-dep change.
- **⚠ Check that what is installed IS a dev build before reading anything off it.**
  The release legs (`e2e:ios:*`/`e2e:android:*` release runs, `android:release`) install
  a release build under the same `com.bracemark.app`, and it stays there. It launches,
  signs in and saves like the real thing — but it runs the JS bundled into it on the day
  it was built, against the api it was built for (staging, often), and it cannot make a
  plain-HTTP request. Every change you are verifying is simply absent, and what you see
  reads as a bug in it. One check per platform:

  ```sh
  adb shell dumpsys package com.bracemark.app | grep -E 'flags=\[|lastUpdateTime'
  # a dev build has DEBUGGABLE in flags=[ … ]; no DEBUGGABLE = a release build
  ```

  On either platform the decisive tell is Metro's own log: after `ios:open` /
  `android:open` it prints `iOS Bundled …` / `Android Bundled …`. No such line means
  the app did not ask this Metro for anything. A release build's receipt, with the api
  it was built for, is in `e2e/.artifacts/releases/<tier>-<platform>-<time>/release.json`.
  Replacing one with a dev build needs `adb uninstall com.bracemark.app` first (the
  signatures differ) — which also drops that install's data, so it is a deliberate step:
  say so, and the user re-runs the release leg when they need it back.

- **Android additionally needs `npm run expo:android:reverse`** once per emulator boot,
  unless an `expo:android:emulator:*` script booted it (those set the mappings
  themselves once boot completes), before anything hits the api — it is `adb reverse` for 8081 (Metro), 8787 (api)
  and 8788 (extractor). It is deliberately NOT chained onto `expo:android` (that
  script never returns), it is idempotent and instant, and it survives reinstalls
  but not a device reboot. Re-run it whenever unsure.
- **Launch with `npm run ios:open -w @stxapps/bracemark-expo` (or `android:open`),
  not the app icon**
  (both platforms — same code path, not an Android quirk). The dev build only
  opens straight into the app while expo-dev-client's own prefs survive; anything
  that clears app data (a Maestro `clearState`, so any `npm run e2e:ios:iphone` /
  `e2e:android:phone`, or a remembered-bundle entry older than 3 days) leaves it
  showing the dev-launcher
  home screen — "enter the dev server URL" — and then the dev-menu sheet on top
  of the loaded bundle, both of which have to be dismissed by hand before the app
  can be driven. Those two scripts are the dev-client deep link with the bundle
  URL and `disableOnboarding=1` in it, so neither screen appears. Maestro flows
  get the same treatment via `e2e/mobile/flows/subflows/cold-launch.yaml` →
  `docs/e2e.md`.

### Android is the cheap path — `adb` alone is a complete loop

No driver, no session, nothing to install. `adb`/`emulator` are on PATH via
`.zshenv`, with `ANDROID_HOME=~/Library/Android/sdk`.

```sh
npm run expo:android:emulator:phone:headless   # run_in_background, never a trailing & (zsh renices it); or :tablet
adb wait-for-device                          # ~32 s cold; both up → adb -s emulator-5554 (phone) / -5556 (tablet)
adb exec-out screencap -p > shot.png         # capture
adb shell uiautomator dump                   # bounds only — see Gotchas, not state
adb shell cat /sdcard/window_dump.xml \
  | tr '>' '>\n' | grep -i '<testID or text>' # ONE node — never cat the whole tree
adb shell input tap <x> <y>                  # drive: also text / keyevent / swipe
```

### iOS: `simctl` is lifecycle only — `maestro` is the only way to query

`simctl` has **no tap, no type, no query**. It boots, installs, launches, opens
deep links (useful for share flows), and screenshots; anything that reads the
screen needs Maestro on top (`~/.maestro/bin`, on PATH via `.zshenv`, verified
working on this machine's Xcode 26).

```sh
xcrun simctl boot 'iPhone 17 Pro'            # `simctl list devices available`
xcrun simctl io booted screenshot shot.png
xcrun simctl openurl booted '<deep link>'
maestro hierarchy | grep -i '<testID>'       # the a11y tree, no session — grep it,
                                             # the whole tree is a screenful of JSON
```

**The iPhone Duo folds and turns by script, but Maestro can't tap its open screen**, so
get the app into the state first (folded, where Maestro works, or synced from web),
then unfold and screenshot. The two helpers are built from source per session, and auto
mode may stop you running them: ask the user. Where they come from, the build command
and the traps: `docs/app-drivers.md`, _the iPhone Duo simulator_.

```sh
xcrun simctl spawn <udid> "$PWD/hinge_helper" 180            # open; 0 closes
xcrun simctl spawn <udid> "$PWD/orient_helper" portrait      # open: SIDEWAYS; landscape-left = upright
xcrun devicectl device info displays --device <udid>         # which screen is active
xcrun simctl io <udid> screenshot --display=3 shot.png       # 3 = inner, 1 = outer
```

### Gotchas

- **`uiautomator dump` is reliable for bounds, NOT for state.** With the
  navigation drawer or a dropdown menu open it repeatedly returns the links
  screen underneath, so a tap that DID work reads as a no-op — the dump reflects
  one window's a11y tree, and RN's overlay surfaces don't land in it the way a
  screenshot shows them. Two hitSlop tests looked like failures on that evidence
  and passed when re-checked. Assert on pixels instead: `adb exec-out screencap
-p`, then either `magick compare -metric AE before.png after.png null:` for
  "did anything change", or read an exact token colour with `magick shot.png
-crop WxH+X+Y +repage -colorspace gray -format '%[fx:round(minima*255)]'
info:` (on light, foreground is 10, muted-foreground 111, muted 245).
- **Metro can serve a bundle that predates your edits** — it starts cleanly,
  answers `:8081/status` with 200, and there is no error at the point of use.
  The tell is in Metro's own log, not the app: `Watchman error: query failed:
synchronization failed: syncToNow: timed out waiting for cookie file to be
observed by watcher within 60000 milliseconds`, usually alongside `Recrawled
this watch 1 time, most recently because: MustScanSubDirs`. With the watch
  wedged Metro never learns the files changed, so its cache stays authoritative —
  and `expo start --clear` alone does NOT fix it, because the rebuilt cache is
  populated from the same broken watch. Fix:

  ```sh
  ROOT=$(git rev-parse --show-toplevel)
  watchman watch-del "$ROOT" ; watchman watch-project "$ROOT"
  cd apps/bracemark-expo && npx expo start --clear
  ```

  Confirm the new bundle is live by asserting on a pixel your change moved
  (above) before trusting any behavioural result — a stale bundle makes a correct
  change look broken.

  **The other way that bundle is wrong is not stale, it is someone else's.** A
  Metro belonging to another clone of this repo, holding :8081, serves ITS
  bundle to this device — and the watchman recovery above cannot touch it.
  Resolve the listener's cwd first (Gotchas, _a port can belong to another
  clone_).

- **The simulator must show the software keyboard — check before trusting a
  keyboard-shaped result.** It is set up that way here and the iOS e2e runner
  refuses to start otherwise, but ⇧⌘K flips it in one keystroke. With
  Simulator's _Connect Hardware Keyboard_ on (Apple's default when the key is
  unset), a focused field shows a caret and NO keyboard — so any
  keyboard-shaped change (avoidance, dismissal, a sheet that sizes itself around
  the keys) photographs as if the keyboard did not exist.
  `defaults read com.apple.iphonesimulator ConnectHardwareKeyboard` must print
  `0`. If it does not, turn it off, and note that this restarts Simulator:

  ```sh
  defaults write com.apple.iphonesimulator ConnectHardwareKeyboard -bool false
  osascript -e 'quit app "Simulator"'; open -a Simulator
  ```

  Quitting Simulator SHUTS DOWN the booted device and boots its own default
  (an iPhone 17, not the 17 Pro these notes and `docs/app-drivers.md` measure
  against) — re-boot the right one and re-check `simctl list devices booted`
  before reading a single pixel. Maestro's `inputText` works either way, so a
  flow never notices on its own. The key is read only at launch, so a
  `defaults read` of `0` still lies until Simulator restarts
  (`docs/app-drivers.md`, _the software keyboard_). With the key correctly `0`
  and still no keys, the DEVICE remembers a hardware keyboard:
  `xcrun simctl spawn <udid> defaults read com.apple.keyboard.preferences
HardwareKeyboardLastSeen` prints `1`. Write it `false` the same way and
  reboot the device (`xcrun simctl shutdown <udid> && xcrun simctl boot
<udid>`) — not a SpringBoard restart, after which SpringBoard kept crashing.
  Both keys correct and STILL no keys after the first focus or two: write
  `AutomaticMinimizationEnabled -bool false` into the same device domain and
  relaunch the app (`docs/app-drivers.md`, _the software keyboard_).

- **An empty `maestro hierarchy` is not always a bug.** Editing a file while an
  overlay or a modal is on screen can leave the accessibility tree holding the
  app root and the status bar only, on a screen that renders perfectly —
  relaunch the app before reading anything into it. (It is also what a real
  a11y-modality bug looks like, which is why relaunching first is the way to
  tell them apart → `docs/soft-keyboard.md`, _the add panel_.)
- **Nothing native reaching the api? Read `apps/bracemark-expo/.env.local`
  before anything else.** It is gitignored, loaded in every mode and outranks
  both committed env files, and the `EXPO_PUBLIC_*` pairs at its foot — physical
  iPhone, staging, production — are meant to stay COMMENTED outside the session
  that needed one. Uncommented, the iPhone pair takes the simulator and the
  emulator off loopback as well, onto the Mac's LAN name, where
  `adb reverse` no longer applies (it maps `localhost`, and the bundle has
  stopped saying localhost — so re-running `expo:android:reverse` changes
  nothing). The app still launches and Metro is still fine, because both address
  :8081 and these vars don't touch it; only api traffic fails, which reads as the
  api being down. The tell: sign-in says "Could not sign in. Please try again.",
  host `curl` to :8787 is 200, and the api log has nothing from the device — in
  an e2e run, the runner's `create-account` and then no `password-door`. It is
  also intermittent rather than broken — it works on a network whose mDNS
  cooperates — so "it worked yesterday" is not evidence against it. (A staging
  or production pair fails more quietly still: the api answers, just not the
  local one, so the seeded dev account "does not exist".)

  **Don't edit that file to get a run through — it is the user's device setup.**
  A variable in Metro's own environment outranks every `.env*` file, so pin the
  pair there and leave the file as it is:

  ```sh
  EXPO_PUBLIC_API_URL=http://localhost:8787 EXPO_PUBLIC_SITE_URL=http://localhost:3001 \
    npm run expo:start -- --clear
  ```

  Commenting the pair back out is the user's call, and needs the same restart —
  a reload replays the old value. The suite runs name all of this for you: the
  `e2e-mobile` / `e2e-contract` preflight reads the api origin out of the bundle
  Metro serves and refuses a wrong one, printing that command. A hand-driven
  session has no such guard. → `docs/device-testing.md`

- **Never start Metro with `CI=1` for a hand-driven session.** In CI mode Metro
  does not watch files: it serves the bundle it built first and every later edit
  is absent from it, with `/status` still answering and no error anywhere. A
  whole comparison of code variants read identically that way — each "variant"
  was the first bundle again. `CI=1 npm run expo:android` is tempting because it
  silences prompts; run the build without it, or kill that Metro once the app is
  installed and start `npm run expo:start`. The tell is one line in Metro's own
  log: `Metro is running in CI mode, reloads are disabled`.
- **`hideKeyboard` taps a blank area on iOS**, so on a surface with a
  tap-to-close backdrop it closes the surface. If a flow loses its buttons right
  after that step, this is why.
- **Boot ONE device at a time, and shut it down when you're done.** Two
  reasons. First, `e2e/runner/lib.ts` passes Maestro no `--device`, so with both
  a simulator and an emulator up it picks non-deterministically or hangs on an
  interactive picker. Second, this Mac has 16 GB: every extra device pushes the
  ones in use into swap, which nothing reports — steps just slow until a fixed
  wait runs out and reads as a flake (`docs/app-drivers.md`, _the tablet AVD_,
  "Boot only the device a leg runs on"). So check what is already booted
  (`xcrun simctl list devices booted`, `adb devices`) and shut that down before
  booting the other platform. Verify on iOS and Android in turn, never side by
  side. At the end of the task, shut down whatever you booted
  (`xcrun simctl shutdown <udid>`, `adb -s <serial> emu kill`), unless the
  user is still using it. "Reuse what's already up" applies within a task, not
  after it.
- **`launchApp` resumes an app, it does not cold-start it.** A flow that assumes
  it begins at a root screen passes alone and fails in a directory run, because
  the previous flow left the app deep in a navigation stack. Reset with
  `clearState`. The failure looks like a driver bug and is not one.
- **The iOS share-sheet tap lies.** `tapOn` the Bracemark entry in the system
  share sheet returns COMPLETED **without launching the share extension** —
  reproduced twice; the extension's `log stream` shows no `launched.` line and
  the sheet just dismisses to Safari. Tap it by coordinate instead (read the
  icon centre off `xcrun simctl io booted screenshot`), then assert on something
  only the extension draws (`Close`, "Sign in to save links"). Also: its label
  lives in `accessibilityText`, not `text`, so a `text:` selector finds nothing
  and looks like the driver being blind. → `docs/share-sheet.md`, _driving it
  from Safari_.
- **Selectors are `testID`s, and they are an interface** — renaming one fails a
  flow as a bare timeout that names nothing. The list is in `docs/e2e.md`, _the
  testID contract_. Selectors otherwise bind to the a11y tree, so an unlabelled
  control is untestable as well as inaccessible (`docs/accessibility.md`).
- **Write screenshots to the scratchpad, not the repo** — nothing gitignores a
  stray `shot.png` at the root.
- `apps/bracemark-expo/ios/` and `android/` are generated and gitignored — never
  hand-edit them to make a run work. → `docs/expo-build.md`
- Why Maestro and not Appium/Detox, what a real device buys, and the AVD's
  config: `docs/app-drivers.md`, _driving the native apps_.

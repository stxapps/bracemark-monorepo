import UIKit
import UniformTypeIdentifiers
// ⚠ NOT `import React_RCTAppDelegate`, which upstream had: `Expo` brings the
// factory types in, as in the app's AppDelegate.swift, and importing that clang
// module directly as well fails the build on Expo's factory —
// "'ExpoReactNativeFactory' is unavailable: cannot find Swift declaration for
// this class" — because Swift then meets the class through Expo-Swift.h's
// Objective-C interface instead of Expo's Swift module.
//
// `internal import` for the two this target's generated ExpoModulesProvider
// also imports: from SDK 58 it writes them `internal`, and a plain `import`
// of the same module beside it is an error ("ambiguous implicit access level
// for import of 'Expo'; it is imported as 'internal' elsewhere"). The SDK
// template's AppDelegate.swift writes `internal import Expo` too.
internal import Expo
import React
import ReactAppDependencyProvider
internal import BracemarkShare

// THE iOS SHARE EXTENSION'S VIEW CONTROLLER — the iOS twin of
// android/…/ShareActivity.kt (docs/share-sheet.md, _the shape_).
//
// It is the extension's NSExtensionPrincipalClass. It boots a React Native
// instance in the extension's own process, reads what the host shared WHILE
// that boots, and mounts the root registered as `bracemarkShare`
// (index.share.js) with the share as its initial props — the name Android's
// ShareActivity mounts too. (Upstream's was `shareExtension`; the Metro query
// below keeps that word, but it picks a bundle, not a root.)
//
// ⚠ THIS FILE IS COMPILED INTO THE EXTENSION TARGET ONLY. It sits outside the
// BracemarkShare pod's glob on purpose, and plugins/with-share-extension adds it
// to the target by reference — in place, not copied into `ios/`. So an edit made
// in Xcode lands HERE, in the tracked file, and survives `prebuild --clean`.
//
// Vendored from expo-share-extension 5.0.6 (MIT, © Max Ast; the licence is
// plugins/with-share-extension/LICENSE-expo-share-extension), whose controller
// this started as, and trimmed to what this app shares: one web URL (with
// Safari's preprocessing results) or text. Its image, video and file branches,
// Firebase, `openHostApp` and the Info.plist-driven height and background are
// gone. What it used to need four config plugins to patch is ordinary code here:
// the root view fills its superview (`configureRootView`), and the swipe hold
// and `close()` arrive through `ShareExtensionHost` (the BracemarkShare pod)
// rather than notifications.
//
// ⚠ IT BOOTS THE WAY THE APP DOES: `ExpoReactNativeFactory` and an
// `ExpoReactNativeFactoryDelegate`, as in the SDK template's AppDelegate.swift
// (ios/Bracemark/AppDelegate.swift after a prebuild). Upstream used React
// Native's bare `RCTReactNativeFactory`. On SDK 54 the two boot identically here
// — `globalThis.expo` is installed by ExpoBridgeModule, a TurboModule either
// factory loads, and this target's ExpoModulesProvider registers no React
// delegate handlers and no subscriber that customizes a root view. But that
// sameness is SDK 54's and not a promise: the boot crash upstream reported on
// SDK 57 (`globalThis.expo` never installed, expo-share-extension#121) is what
// a bare factory looks like once Expo installs itself through its own. So this
// boot code TRACKS THE TEMPLATE: diff it against the generated AppDelegate.swift
// at every SDK bump and carry over what applies to an extension (no window, no
// `bindReactNativeFactory`, no app-delegate callbacks).
// docs/share-sheet.md, _the vendored host_.

class ShareReactNativeDelegate: ExpoReactNativeFactoryDelegate {
  override func sourceURL(for bridge: RCTBridge) -> URL? {
    self.bundleURL()
  }

  override func bundleURL() -> URL? {
#if DEBUG
    // Tagged `shareExtension=true` so metro.config.js can serve index.share.js
    // instead of the app's entry — as a production bundle, because the dev one
    // does not fit this process's memory (docs/share-sheet.md, _the share
    // extension has almost no memory to spare_, rule 2).
    let settings = RCTBundleURLProvider.sharedSettings()
    settings.enableDev = true
    settings.enableMinification = false
    if let bundleURL = settings.jsBundleURL(forBundleRoot: ".expo/.virtual-metro-entry") {
      if var components = URLComponents(url: bundleURL, resolvingAgainstBaseURL: false) {
        components.queryItems = (components.queryItems ?? []) + [URLQueryItem(name: "shareExtension", value: "true")]
        return components.url ?? bundleURL
      }
      return bundleURL
    }
    fatalError("Could not create bundle URL")
#else
    // Embedded by the target's "Bundle React Native code and images" phase,
    // from index.share.js.
    guard let bundleURL = Bundle.main.url(forResource: "main", withExtension: "jsbundle") else {
      fatalError("Could not load bundle URL")
    }
    return bundleURL
#endif
  }
}

class ShareViewController: UIViewController, ShareExtensionHosting {
  private let loadingIndicator = UIActivityIndicatorView(style: .large)
  private var reactNativeFactory: RCTReactNativeFactory?
  private var reactNativeFactoryDelegate: RCTReactNativeFactoryDelegate?
  // The React Native root, held so cleanup can remove THIS view. Upstream looked
  // for it among the subviews with `is RCTRootView`, which never matches: under
  // the new architecture the factory returns an RCTSurfaceHostingProxyRootView,
  // and that is not an RCTRootView — so the root was never removed at all.
  private var rootView: UIView?
  private var isCleanedUp = false
  private var isClosing = false

  deinit {
    cleanupAfterClose()
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    // The memory log's first line for this sheet (docs/share-sheet.md, _the share
    // extension has almost no memory to spare_): what the process costs before
    // React Native starts, and — by its age — how long it took to get here, or
    // that iOS kept this process from an earlier share.
    BracemarkShareMemoryModule.logMark("controller")
    // An earlier sheet's runtime may still be uploading. Two don't fit under the memory cap.
    ShareUploadHold.releaseAll()
    setupLoadingIndicator()
    isCleanedUp = false
    ShareExtensionHost.current = self

    self.view.contentScaleFactor = UIScreen.main.scale

    // In this order: the runtime starts first, and the share is read while it
    // boots (`startReactNative`).
    startReactNative()
    loadReactNativeContent()
  }

  // A memory warning is the last thing before a jetsam kill, which itself leaves
  // no line of ours. Logged under the same filter as the per-screen marks, so a
  // warning reads in place among them rather than as UIKit's bare `Received
  // memory warning.` under the process name.
  override func didReceiveMemoryWarning() {
    super.didReceiveMemoryWarning()
    BracemarkShareMemoryModule.logMark("memory-warning")
  }

  // ⚠ TEARDOWN NEVER RUNS AT THE MOMENT OF CLOSING. Removing the root view takes
  // the sheet off screen in one frame, and the host's own dismissal starts only
  // a few hundred ms after `completeRequest`. Upstream tore down in `close()`,
  // right after the request, and from `viewWillDisappear` once
  // `isBeingDismissed`, so on an iPhone the sheet blinked out, the system share
  // sheet showed through for ~0.3 s, and only then did the host's card slide
  // away (iPhone 18 Pro simulator, iOS 26, recorded frame by frame,
  // 2026-12-14). Both calls are gone.
  //
  // What remains is iOS's, not ours: once the request completes, the host stops
  // drawing the extension and slides an EMPTY full-height card down in its
  // place — iOS 26's share-extension card, which a clear root otherwise keeps
  // out of sight (_the root must not paint_, docs/share-sheet.md). Apple's own
  // Reminders extension closes exactly the same way on the same simulator. No
  // teardown order changes it.
  //
  // So teardown happens AFTER the dismissal, from whichever comes first:
  //   - the swipe: `viewDidDisappear`;
  //   - `close()`: `deinit`, once the host lets the controller go (~0.36 s
  //     after the request on the simulator; `viewDidDisappear` never arrived
  //     on that path), or the fallback in `close()`.
  // Cleanup is idempotent, so the second of any two is a no-op. And it must
  // happen at all: it is what frees this sheet's runtime (_cleanupAfterClose_).
  //
  // ⚠ THE SWIPE MUST END THE REQUEST TOO. The host dismisses the sheet, but the
  // extension's request stays open until the extension completes or cancels
  // it, and while it is open iOS keeps this controller — its view, its sheet
  // presentation, its extension context and their layers — for the life of
  // the process. Only the runtime went (`cleanupAfterClose`). On the iPhone 17
  // Pro simulator, 30 sheets in one process closed Save, Close, swipe in turn:
  // every swipe left ~2.2 MB resident and a live ShareViewController, ten of
  // them by the end, against ~0.3 MB for a Save or a Close (2026-12-14,
  // SHARE-IOS-004 with `--share-sheets 30`, read with `heap`). It cancels, not
  // completes: the user backed out, and the host already shows its own share
  // sheet again.
  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    if !isClosing {
      isClosing = true
      extensionContext?.cancelRequest(
        withError: NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
      )
    }
    cleanupAfterClose()
  }

  // MARK: ShareExtensionHosting

  // Only asks the host to finish (above). NOT from `completeRequest`'s
  // completion handler: it runs ~20 ms after the request, before the host has
  // started its dismissal, so teardown there blanked the sheet again. The
  // fallback is a fixed delay past the dismissal (~0.3 s on the simulator), for
  // a host that keeps the controller alive; with `weak self` it does nothing
  // once `deinit` has run.
  //
  // ⚠ ONCE PER SHEET. Because teardown now waits, the runtime outlives the
  // request by ~0.4–1.5 s, and JS can ask again in that window: the saved
  // screen's auto-dismiss timer (share-screen.tsx, SAVED_DISMISS_MS) firing
  // just after its button was tapped, or a double tap on Close. When close()
  // tore down in line, the first call took the runtime with it and a second
  // could not happen. A second `completeRequest` on a finished context is not
  // something to hand the host.
  func close() {
    if isClosing { return }
    isClosing = true
    self.extensionContext?.completeRequest(returningItems: [], completionHandler: nil)
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.teardownFallbackDelay) { [weak self] in
      self?.cleanupAfterClose()
    }
  }

  private static let teardownFallbackDelay: TimeInterval = 1.5

  // The list and tag pickers hold the host sheet's swipe-to-dismiss off while
  // they are up (docs/share-sheet.md, _the pickers hold the system's swipe
  // off_), through BracemarkShareSwipeGuard.
  func setSwipeHeld(_ held: Bool) {
    isModalInPresentation = held
  }

  // MARK: React Native

  // ⚠ THE RUNTIME STARTS HERE, FROM viewDidLoad — BEFORE THE SHARE IS READ, not
  // after it. `initializeReactHost` creates the RCTHost and starts it: Hermes
  // comes up and index.share.js loads and runs, with no view yet. Upstream
  // created the factory inside `getShareData`'s completion, so all of that sat
  // behind the item providers — and for a share from Safari the provider that
  // carries the preprocessing results answers only once Safari has run
  // share-extension/preprocessing.js in the page, Readability included. The two
  // waits are independent, so they overlap now; the sheet's first frame is the
  // longer of them rather than their sum. `view(withModuleName:)` below finds
  // the host already there and only starts the surface on it.
  //
  // Nothing fails if this is moved back into the completion — the sheet opens
  // later, and only a device shows by how much.
  private func startReactNative() {
    let delegate = ShareReactNativeDelegate()
    delegate.dependencyProvider = RCTAppDependencyProvider()
    let factory = ExpoReactNativeFactory(delegate: delegate)
    reactNativeFactoryDelegate = delegate
    reactNativeFactory = factory
    // React Native 0.88 dropped the launch-options-only overload. The two
    // defaults are what that overload passed, and what RN's own short forms
    // still pass (RCTRootViewFactory.mm): the bundle URL stays the delegate's.
    factory.rootViewFactory.initializeReactHost(
      launchOptions: nil,
      bundleConfiguration: RCTBundleConfiguration.default(),
      devMenuConfiguration: Self.devMenuConfiguration()
    )
  }

  // ⚠ NEVER PASS `RCTDevMenuConfiguration.default()` STRAIGHT THROUGH. In a
  // Release build React Native's `defaultConfiguration` returns nil
  // (RCTDevMenu.mm, the `#else` branch with no dev menu), and its header gives
  // the method no nullability, so Swift reads it as `RCTDevMenuConfiguration!` and
  // force-unwraps it into `initializeReactHost`'s nonnull parameter. The Release
  // share extension died there on every open — "Unexpectedly found nil while
  // implicitly unwrapping an Optional value" in `startReactNative()` (Xcode 27
  // Release build, iOS 27.2 simulator, 2026-12-16; the Release code is the same
  // under Xcode 26). Debug returns a real configuration, so every e2e run, all of
  // them Debug, passed. Release React Native reads the configuration only under
  // `RCT_DEV_MENU` (RCTInstance.mm), so an empty one there is never read.
  private static func devMenuConfiguration() -> RCTDevMenuConfiguration {
    let configured: RCTDevMenuConfiguration? = RCTDevMenuConfiguration.default()
    return configured ?? RCTDevMenuConfiguration()
  }

  private func loadReactNativeContent() {
    getShareData { [weak self] sharedData in
      // Dismissed while the providers were still loading: cleanup has already
      // let the factory go, and there is nothing left to mount a root on.
      guard let self = self, !self.isCleanedUp, let factory = self.reactNativeFactory else {
        return
      }

      var initialProps = sharedData ?? [:]
      // The container's size and scale, for JS that wants them
      // (features/share/share-payload.ts reads only the share itself).
      initialProps["initialViewWidth"] = self.view.bounds.width
      initialProps["initialViewHeight"] = self.view.bounds.height
      initialProps["pixelRatio"] = UIScreen.main.scale
      initialProps["fontScale"] = UIFont.preferredFont(forTextStyle: .body).pointSize / 17.0
      // The OS appearance, from the view that is on screen. React Native's
      // Appearance module reads it from `RCTKeyWindow()` — nil in an extension —
      // and falls back to `UITraitCollection.currentTraitCollection` at its
      // init, which in the iOS 27 extension said light on a phone in dark: the
      // sheet stayed light while the app beside it was dark (iPhone 18 Pro
      // simulator, iOS 27.2; iOS 26.5 followed the phone). The sheet uses this
      // when the app's theme is `system` (share-theme.ts).
      let style = (self.view.window?.traitCollection ?? self.traitCollection).userInterfaceStyle
      initialProps["systemColorScheme"] = style == .dark ? "dark" : "light"

      // ⚠ `superView`, NOT `view(withModuleName:)`. Expo's root view factory
      // routes `view` through its ExpoReactDelegate, which with no handlers —
      // and this target registers none — calls the factory's
      // `recreateRootView`, and that ASSERTS the host has not been created yet.
      // Here it has, on purpose (`startReactNative`, above), so a Debug build
      // crashed there and the sheet never opened (SHARE-IOS-001's second leg on
      // the iPhone 17 Pro simulator, 2026-12-09); Release compiles the assert
      // out. Past the assert, `recreateRootView` only calls this same
      // `superView`, React Native's own root on the running host.
      let rootView: UIView
      if let expoFactory = factory.rootViewFactory as? ExpoReactRootViewFactory {
        rootView = expoFactory.superView(
          withModuleName: "bracemarkShare",
          initialProperties: initialProps,
          launchOptions: nil,
          bundleConfiguration: RCTBundleConfiguration.default(),
          devMenuConfiguration: Self.devMenuConfiguration()
        )
      } else {
        rootView = factory.rootViewFactory.view(
          withModuleName: "bracemarkShare",
          initialProperties: initialProps
        )
      }
      self.configureRootView(rootView)
      self.view.addSubview(rootView)
      self.rootView = rootView
      // The item providers have answered here; the runtime may still be booting.
      // So `age` on this line, against `controller`'s, is the share's wait, and
      // the first JS line after it (`loading#1`) is when the sheet first drew.
      BracemarkShareMemoryModule.logMark("root")

      self.loadingIndicator.stopAnimating()
      self.loadingIndicator.removeFromSuperview()
    }
  }

  // ⚠ The root FILLS ITS SUPERVIEW — `view.bounds`, not `UIScreen.main.bounds`.
  // `frame` is in the superview's coordinates, and the share presentation puts
  // this controller's view 72pt down the screen on an iPhone (and floats it as a
  // form sheet on an iPad), so a screen-sized rect hung the sheet's bottom —
  // Save included — off the display. The autoresizing mask then keeps it
  // filling on rotation. (docs/share-sheet.md, _"Full-screen" is a SIZE_.)
  //
  // And it is CLEAR: the sheet's four screens are not one height, and
  // share-kit.tsx draws its own rounded panel inside this full-size root, over
  // the host app under the system's dimming. An opaque root showed as a slab of
  // dead white above the shorter screens.
  private func configureRootView(_ rootView: UIView) {
    rootView.backgroundColor = .clear
    rootView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    rootView.frame = view.bounds
  }

  private func setupLoadingIndicator() {
    view.addSubview(loadingIndicator)
    loadingIndicator.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      loadingIndicator.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      loadingIndicator.centerYAnchor.constraint(equalTo: view.centerYAnchor),
    ])
    loadingIndicator.startAnimating()
  }

  private func cleanupAfterClose() {
    if isCleanedUp { return }
    isCleanedUp = true

    if ShareExtensionHost.current === self {
      ShareExtensionHost.current = nil
    }

    // The root first: RCTSurfaceHostingView stops its surface as it goes, and
    // that wants the host the surface runs on still alive.
    rootView?.removeFromSuperview()
    rootView = nil

    // ⚠ THEN THE HOST, BY NAME — letting the factory go does NOT do it.
    // `ExpoReactNativeFactory` and its `ExpoReactDelegate` hold each other
    // strongly (the factory's lazy `reactDelegate`, created in its init, and
    // the delegate's `let reactNativeFactory`), so the factory never
    // deallocates, and it holds `rootViewFactory` → `reactHost`: the whole
    // Hermes runtime, the bundle and Fabric. In the app that costs nothing, the
    // factory living as long as the process. Here iOS keeps the process between
    // shares, and every sheet's runtime stayed resident: ~70 MB a sheet on the
    // simulator, Saved or Closed alike, so on a phone the third or fourth share
    // in a row met the 120 MB cap (docs/share-sheet.md, _the share extension
    // has almost no memory to spare_). It arrived with the move from the bare
    // RCTReactNativeFactory, which had no such cycle. Dropping the host's last
    // reference runs RCTHost's dealloc, which invalidates the instance; what
    // stays behind in the cycle is the factory's empty shell. Set through KVC
    // because RCTHost is not visible to Swift here — the same reason Expo's own
    // `recreateRootView` reads this key that way.
    //
    // Not while the share is still uploading: the upload runs on this host
    // (ShareUploadHold). Nothing here may capture `self` — this runs from `deinit`.
    let factory = reactNativeFactory
    let delegate = reactNativeFactoryDelegate
    reactNativeFactory = nil
    reactNativeFactoryDelegate = nil
    ShareUploadHold.whenIdle {
      withExtendedLifetime(delegate) {
        factory?.rootViewFactory.setValue(nil, forKey: "reactHost")
      }
      BracemarkShareMemoryModule.logMark("cleanup")
    }
  }

  // MARK: The share

  // What the host shared, as the initial props features/share/share-payload.ts
  // reads: `url` for a web URL attachment, `preprocessingResults` for Safari's
  // run of share-extension/preprocessing.js, `text` for a text attachment that
  // carries no URL. The Info.plist's activation rule admits nothing else.
  //
  // A FILE url is skipped: the activation rule asks for web URLs, and the sheet
  // has nothing to do with a file. (Upstream copied such files into the App
  // Group container under `files`/`images`, which the sheet never read.)
  private func getShareData(completion: @escaping ([String: Any]?) -> Void) {
    guard let extensionItems = extensionContext?.inputItems as? [NSExtensionItem] else {
      completion(nil)
      return
    }

    var sharedItems: [String: Any] = [:]
    let group = DispatchGroup()

    for item in extensionItems {
      for provider in item.attachments ?? [] {
        let hasURL = provider.hasItemConformingToTypeIdentifier(UTType.url.identifier)

        if hasURL {
          group.enter()
          provider.loadItem(forTypeIdentifier: UTType.url.identifier, options: nil) { urlItem, _ in
            DispatchQueue.main.async {
              if let sharedURL = urlItem as? URL, !sharedURL.isFileURL {
                sharedItems["url"] = sharedURL.absoluteString
              }
              group.leave()
            }
          }
        }

        // Not else-if: Safari hands over the URL AND a property list carrying
        // the preprocessing results.
        if provider.hasItemConformingToTypeIdentifier(UTType.propertyList.identifier) {
          group.enter()
          provider.loadItem(forTypeIdentifier: UTType.propertyList.identifier, options: nil) { item, _ in
            // Off the main queue, where the provider answered: the read-mode copy
            // goes to a file here, before it can become a prop (below).
            var results: NSDictionary?
            if let itemDict = item as? NSDictionary,
               let raw = itemDict[NSExtensionJavaScriptPreprocessingResultsKey] as? NSDictionary {
              results = Self.movingReadModeToFile(raw)
            }
            DispatchQueue.main.async {
              if let results = results {
                sharedItems["preprocessingResults"] = results
              }
              group.leave()
            }
          }
        }

        if !hasURL && provider.hasItemConformingToTypeIdentifier(UTType.text.identifier) {
          group.enter()
          provider.loadItem(forTypeIdentifier: UTType.text.identifier, options: nil) { textItem, _ in
            DispatchQueue.main.async {
              if let text = textItem as? String {
                sharedItems["text"] = text
              }
              group.leave()
            }
          }
        }
      }
    }

    group.notify(queue: .main) {
      completion(sharedItems.isEmpty ? nil : sharedItems)
    }
  }

  // ⚠ SAFARI'S READ-MODE COPY NEVER BECOMES A PROP. preprocessing.js hands back
  // the page's copy as JSON text under `readMode` — up to 3,000,000 characters
  // from an honest page (__bracemarkReaderDocJson's cap, which runs in the page) — and as a prop it would sit in this
  // process three times over (this dictionary, the surface's folly::dynamic, the
  // JS heap) for the life of a sheet that never reads it. At the cap that was
  // 10–20 MB before anything was tapped, and with a large library in the list
  // picker it got the share extension killed (docs/share-sheet.md, _300 lists and
  // 300 tags, and a copy at the cap_). So the text goes to a file in the App
  // Group container — `share/copies/<uuid>.json`, under the `share/` tree the
  // sign-out wipe deletes whole — and the root gets the file's NAME as
  // `readModeFile`. The draft carries the name; the main app's drain reads the
  // file, stores the copy, and deletes it (share-store.ts).
  //
  // A copy that can't be written is DROPPED, not passed inline: the copy is
  // optional, the memory is not. Nothing fails if this is undone — the copy
  // simply rides the props again, and only a phone at the cap shows it.
  //
  // A copy past the cap is dropped too. The 3,000,000 above is enforced by
  // preprocessing.js, which runs in the shared page, so a hostile page can hand
  // back a longer string; this is the first place that is ours. The main app's
  // drain holds the file to the same cap again before it parses it
  // (share-store.ts, `readCopyFile`). READER_CAPTURE_MAX_PAYLOAD_CHARS in
  // @stxapps/shared reader-doc-core.ts; UTF-16 units, as JavaScript counts.
  private static let readModeMaxChars = 3_000_000

  private static func movingReadModeToFile(_ results: NSDictionary) -> NSDictionary {
    guard let text = results["readMode"] as? String else { return results }
    let moved = results.mutableCopy() as! NSMutableDictionary
    moved.removeObject(forKey: "readMode")
    guard text.utf16.count <= readModeMaxChars else { return moved }
    autoreleasepool {
      guard let groupId = Bundle.main.object(forInfoDictionaryKey: "AppGroupIdentifier") as? String,
            let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupId)
      else { return }
      let dir = container.appendingPathComponent("share/copies", isDirectory: true)
      let name = "\(UUID().uuidString).json"
      do {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try text.write(to: dir.appendingPathComponent(name), atomically: true, encoding: .utf8)
        moved["readModeFile"] = name
        BracemarkShareMemoryModule.logMark("copy-file", stats: ["copyChars": Double(text.utf16.count)])
      } catch {
        // Dropped; see above.
      }
    }
    return moved
  }
}

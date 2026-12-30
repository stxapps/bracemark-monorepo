import ExpoModulesCore
import UIKit

// THE APP SWITCHER'S PICTURE, COVERED. iOS keeps the app's last frame for its card in
// the switcher. While a lock is set, the launch screen goes over every window before that
// picture is taken (docs/locks.md, _the app switcher_).
//
// Both notifications are needed. `willDeactivate` is the only one early enough for the
// live card, while the person is still swiping up. `didEnterBackground` is the one Apple
// promises comes before the picture.
//
// ⚠ THE COVER GOES UP AND COMES DOWN WITH NO ANIMATION. Locking the phone sends a false
// `didActivate` a moment before the last `willDeactivate`. A cover fading out
// for it is half gone when the picture is taken, and the titles can be read through it.
//
// Everything runs on the main queue. The notifications are posted there, and the observers
// must stay synchronous: a hop to another turn of the queue can miss the picture.
public final class BracemarkCoverModule: Module {
  private var observers: [NSObjectProtocol] = []
  private var covers: [UIView] = []

  public func definition() -> ModuleDefinition {
    Name("BracemarkCover")

    // `background` is Android's: here the launch screen brings its own colours.
    Function("setCover") { (enabled: Bool, _: Int?) in
      DispatchQueue.main.async {
        if enabled { self.enable() } else { self.disable() }
      }
    }

    OnDestroy {
      DispatchQueue.main.async { self.disable() }
    }
  }

  private func enable() {
    guard observers.isEmpty else { return }
    observe(UIScene.willDeactivateNotification) { [weak self] in self?.cover($0) }
    observe(UIScene.didEnterBackgroundNotification) { [weak self] in self?.cover($0) }
    observe(UIScene.didActivateNotification) { [weak self] _ in self?.uncover() }
    // The app may have left before JS got here.
    for case let scene as UIWindowScene in UIApplication.shared.connectedScenes
    where scene.activationState == .background {
      cover(scene)
    }
  }

  private func disable() {
    observers.forEach(NotificationCenter.default.removeObserver)
    observers = []
    uncover()
  }

  // `queue: nil` runs the block inside the post, which is what makes it synchronous.
  private func observe(_ name: Notification.Name, _ body: @escaping (UIWindowScene) -> Void) {
    observers.append(
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { note in
        if let scene = note.object as? UIWindowScene { body(scene) }
      })
  }

  // Every window, not only the key one: an overlay can have a window above it. Safe to
  // call twice, and the second call covers a window that has appeared since.
  private func cover(_ scene: UIWindowScene) {
    for window in scene.windows {
      if let up = covers.first(where: { $0.superview === window }) {
        window.bringSubviewToFront(up)
        continue
      }
      let view = Self.makeCover()
      view.frame = window.bounds
      view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      window.addSubview(view)
      window.layoutIfNeeded()
      covers.append(view)
    }
  }

  private func uncover() {
    covers.forEach { $0.removeFromSuperview() }
    covers = []
  }

  // The launch screen itself: the mark on the app's background, in both themes. A theme
  // pinned in Settings reaches it too, since React Native sets that on the window. The
  // file is looked for first because UIStoryboard throws when it is missing.
  private static func makeCover() -> UIView {
    if let name = Bundle.main.object(forInfoDictionaryKey: "UILaunchStoryboardName") as? String,
      Bundle.main.path(forResource: name, ofType: "storyboardc") != nil,
      let view = UIStoryboard(name: name, bundle: .main).instantiateInitialViewController()?.view {
      return view
    }
    let view = UIView()
    view.backgroundColor = .systemBackground
    return view
  }
}

import ExpoModulesCore
import UIKit

// THE SAFE AREA THE iPadOS 26 WINDOW CONTROLS LEAVE (docs/ipad-window.md).
//
// In a window, iPadOS draws its close/minimize/tile controls over the app's
// top-left corner. Plain `safeAreaInsets` (all react-native-safe-area-context
// 5.6 reads) does not move for them. iOS 26's layout regions do:
// `edgeInsets(for: .safeArea(cornerAdaptation:))` is the safe area grown on
// one axis where a corner holds something — `.horizontal` widens the leading
// inset (the bar keeps its height, its content moves right; what UIKit's own
// navigation bars do), `.vertical` lowers the top one.
//
// A view, not a module function, because the values belong to a view: they
// are relative to its frame, and UIKit tells a view when they change
// (`safeAreaInsetsDidChange`, `layoutSubviews`) where a module would have to
// poll. Mounted once, filling the root, so the insets are the window's.
public final class BracemarkWindowModule: Module {
  public func definition() -> ModuleDefinition {
    // The name is part of the JS contract (src/lib/window-corner.tsx).
    Name("BracemarkWindow")

    View(BracemarkWindowCornerView.self) {
      Events("onCornerInsetsChange")
    }
  }
}

final class BracemarkWindowCornerView: ExpoView {
  let onCornerInsetsChange = EventDispatcher()
  private var lastPayload: NSDictionary?

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    isUserInteractionEnabled = false
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    report()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    report()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    report()
  }

  private func report() {
    guard let window, bounds.width > 0, bounds.height > 0 else { return }

    var payload: [String: Any] = [
      "safeArea": Self.insets(safeAreaInsets),
      "window": ["width": window.bounds.width, "height": window.bounds.height],
      "screen": ["width": window.screen.bounds.width, "height": window.screen.bounds.height],
    ]
    if #available(iOS 26.0, *) {
      payload["horizontal"] = Self.insets(edgeInsets(for: .safeArea(cornerAdaptation: .horizontal)))
      payload["vertical"] = Self.insets(edgeInsets(for: .safeArea(cornerAdaptation: .vertical)))
    }

    // Layout runs often; JS hears only a change.
    let next = NSDictionary(dictionary: payload)
    if let lastPayload, lastPayload.isEqual(next) { return }
    lastPayload = next
    onCornerInsetsChange(payload)
  }

  private static func insets(_ i: UIEdgeInsets) -> [String: CGFloat] {
    ["top": i.top, "left": i.left, "bottom": i.bottom, "right": i.right]
  }
}

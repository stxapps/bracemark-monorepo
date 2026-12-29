import ExpoModulesCore
import UIKit

// EXTRA RUNNING TIME FOR A PUSH. iOS suspends an app about five seconds after it leaves
// the screen; a background task asks for more, about 30 s in all and never promised. The
// JS half (src/lib/background-time.ts) says when: around a sync that has edits to send.
// docs/local-first-sync.md, _a push that outlives the screen_.
//
// Begun when the push STARTS, not when the app leaves: Apple's instruction, and the only
// order that is never too late.
//
// ⚠ EVERY TASK MUST BE ENDED, also when iOS runs out of patience: an app that lets one
// expire without ending it is killed. So the expiration handler ends it here, natively,
// without asking JS.
//
// Everything runs on the main queue, in the order JS asked, so `end` never overtakes
// `begin`. The ids are JS's; a reload starts them over, and `OnDestroy` has ended the old
// ones by then.
public final class BracemarkBackgroundTimeModule: Module {
  private var tasks: [Int: UIBackgroundTaskIdentifier] = [:]

  public func definition() -> ModuleDefinition {
    Name("BracemarkBackgroundTime")

    Function("begin") { (id: Int) in
      DispatchQueue.main.async {
        self.tasks[id] = UIApplication.shared.beginBackgroundTask(withName: "bracemark-push") {
          self.end(id)
        }
      }
    }

    Function("end") { (id: Int) in
      DispatchQueue.main.async { self.end(id) }
    }

    OnDestroy {
      DispatchQueue.main.async {
        for id in Array(self.tasks.keys) { self.end(id) }
      }
    }
  }

  private func end(_ id: Int) {
    guard let task = tasks.removeValue(forKey: id), task != .invalid else { return }
    UIApplication.shared.endBackgroundTask(task)
  }
}

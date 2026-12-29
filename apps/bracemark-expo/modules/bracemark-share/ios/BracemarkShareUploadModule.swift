import ExpoModulesCore
import Foundation

// The JS half's handle on `ShareUploadHold` (features/share/share-push.ts): an upload has
// started, an upload has ended. The key carries this module instance's own id, because the
// JS ids start over with every sheet and the hold outlives one.
public final class BracemarkShareUploadModule: Module {
  private let sheet = UUID().uuidString

  public func definition() -> ModuleDefinition {
    Name("BracemarkShareUpload")

    Function("begin") { (id: Int) in
      let key = "\(self.sheet)-\(id)"
      DispatchQueue.main.async { ShareUploadHold.begin(key) }
    }

    Function("end") { (id: Int) in
      let key = "\(self.sheet)-\(id)"
      DispatchQueue.main.async { ShareUploadHold.end(key) }
    }
  }
}

import Foundation

// KEEPS A SHARE'S UPLOAD ALIVE PAST THE SHEET. Two things end it otherwise, and this holds
// off both (docs/share-sheet.md, _the upload outlives the sheet_):
//
//   - iOS suspends the process once the request completes. `performExpiringActivity` is what
//     an app extension has in place of `beginBackgroundTask`: the process keeps running
//     while its block does, up to about 30 s, and the block is called again with `true`
//     when that is over.
//   - WE free the React Native runtime ~0.4 s after the sheet closes (ShareViewController,
//     `cleanupAfterClose`), and the upload is JavaScript. So the controller hands the
//     freeing here, and it waits for the upload.
//
// ⚠ ONE WAITING RUNTIME AT MOST, AND NEVER BESIDE A LIVE SHEET. A runtime is ~70 MB against
// a 120 MB cap. The next sheet calls `releaseAll` before it starts its own, which cuts the
// upload off; that costs freshness only, since the outbox file is the record.
//
// Main thread only, but for the semaphores.
public enum ShareUploadHold {
  private static var uploads: [String: DispatchSemaphore] = [:]
  private static var waiting: (() -> Void)?

  static func begin(_ key: String) {
    let ended = DispatchSemaphore(value: 0)
    uploads[key] = ended
    ProcessInfo.processInfo.performExpiringActivity(withReason: "bracemark-share-upload") {
      expired in
      if expired {
        // Out of time, or none was given. The first call's block has to return at once,
        // before main gets a turn.
        ended.signal()
        DispatchQueue.main.async { end(key) }
      } else {
        ended.wait()
      }
    }
  }

  static func end(_ key: String) {
    guard let ended = uploads.removeValue(forKey: key) else { return }
    // The runtime first: the process may be suspended as soon as the block returns.
    if uploads.isEmpty { release() }
    ended.signal()
  }

  /// Run `free` now, or when the last upload has ended.
  public static func whenIdle(_ free: @escaping () -> Void) {
    release()
    if uploads.isEmpty {
      free()
    } else {
      waiting = free
    }
  }

  /// A new sheet is opening: free what an earlier one left, uploading or not.
  public static func releaseAll() {
    release()
    let ending = uploads.values
    uploads = [:]
    for ended in ending { ended.signal() }
  }

  private static func release() {
    let free = waiting
    waiting = nil
    free?()
  }
}

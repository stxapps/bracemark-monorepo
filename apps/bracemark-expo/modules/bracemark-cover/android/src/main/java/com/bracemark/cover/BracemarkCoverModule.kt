package com.bracemark.cover

import android.app.Activity
import android.app.ActivityManager.TaskDescription
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

// The app's card in Recents, blanked while a lock is set (docs/locks.md, _the app
// switcher_). Not FLAG_SECURE, which would also refuse the person's own screenshots.
//
// Android draws the blank card in the task's background colour. It reads that from the
// theme when the activity is created, and MainActivity handles a theme change without being
// recreated, so a dark app would get a light card. Hence the colour from JS.
class BracemarkCoverModule : Module() {
  private var enabled = false
  private var background: Int? = null

  override fun definition() = ModuleDefinition {
    Name("BracemarkCover")

    Function("setCover") { enabled: Boolean, background: Int? ->
      this@BracemarkCoverModule.enabled = enabled
      this@BracemarkCoverModule.background = background
      apply()
    }

    // A new activity starts with the screenshot on, and JS has no reason to call again.
    OnActivityEntersForeground { apply() }
  }

  private fun apply() {
    val activity = appContext.currentActivity ?: return
    if (!isMain(activity)) return
    val enabled = enabled
    val background = background
    activity.runOnUiThread {
      activity.setRecentsScreenshotEnabled(!enabled)
      if (enabled && background != null) {
        // The bars' strips are drawn in colours of their own.
        activity.setTaskDescription(
          TaskDescription.Builder()
            .setBackgroundColor(background)
            .setStatusBarColor(background)
            .setNavigationBarColor(background)
            .build()
        )
      }
    }
  }

  // ⚠ Never the share activity. It opens in the task of the app that shared, so the flag
  // would blank THAT app's card.
  private fun isMain(activity: Activity) =
    activity.packageManager.getLaunchIntentForPackage(activity.packageName)?.component ==
      activity.componentName
}

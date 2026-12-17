package com.bracemark.tls

import android.app.Application
import android.content.Context
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package

// Autolinking finds this file by its name (*Package.kt) and its import of
// expo.modules.core.interfaces.Package; MainApplication.onCreate then calls
// onCreate below through ApplicationLifecycleDispatcher.onApplicationCreate.
// That runs after loadReactNative, which only sets React Native up: its React
// host is lazy and no HTTP client exists yet. The /tls-check screen is what
// proves the order still holds after an Expo or React Native bump.
class BracemarkTlsPackage : Package {
  override fun createApplicationLifecycleListeners(
    context: Context
  ): List<ApplicationLifecycleListener> = listOf(
    object : ApplicationLifecycleListener {
      override fun onCreate(application: Application) {
        PostQuantumTls.install()
      }
    }
  )
}

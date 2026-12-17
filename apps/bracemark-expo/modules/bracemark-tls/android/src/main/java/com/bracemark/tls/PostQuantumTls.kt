package com.bracemark.tls

import android.util.Log
import java.security.Security
import org.conscrypt.Conscrypt

// Installs the bundled Conscrypt as security provider 1, once per process.
//
// Why: Android's own Conscrypt (a Mainline module) offers only X25519 to apps on
// every version we support — measured on Android 13 and 16 (docs/cryptography.md,
// the client-side row). conscrypt-android 2.7.0+ offers X25519MLKEM768 first.
// OkHttp (React Native's fetch and WebSocket, expo/fetch, expo-image) builds its
// SSLContext with SSLContext.getInstance("TLS"), which takes the FIRST provider
// that has one, so putting ours first covers every client in the process with no
// per-client wiring. It has to happen before any client is built: OkHttp fixes
// its socket factory when a client is constructed. BracemarkTlsPackage runs this
// from Application.onCreate, before React Native creates one.
//
// provideTrustManager(false): certificate checks stay with the platform. In an
// app process the first provider is AndroidNSSP, which applies the Network
// Security Config; with Conscrypt in front of it offering a TrustManagerFactory,
// Conscrypt's own trust manager would answer instead. Without one, the default
// TrustManagerFactory still resolves to AndroidNSSP's RootTrustManager.
//
// A failure leaves TLS on the system provider — classical, but working — and is
// logged and reported, never thrown: a TLS library that fails to load must not
// stop the app from opening a library that lives on the device.
object PostQuantumTls {
  private const val TAG = "BracemarkTls"

  @Volatile
  var installed: Boolean = false
    private set

  @Volatile
  var error: String? = null
    private set

  @Synchronized
  fun install() {
    if (installed) return
    try {
      val provider = Conscrypt.newProviderBuilder().provideTrustManager(false).build()
      // -1 means a provider of that name is already registered; then it is not
      // first, and the report says so rather than pretending.
      if (Security.insertProviderAt(provider, 1) == -1) {
        error = "a provider named ${provider.name} was already registered"
        Log.w(TAG, error!!)
        return
      }
      installed = true
    } catch (t: Throwable) {
      error = t.toString()
      Log.e(TAG, "bundled Conscrypt not installed; TLS stays on the system provider", t)
    }
  }
}

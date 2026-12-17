package com.bracemark.tls

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.Security
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import org.conscrypt.Conscrypt

// What PostQuantumTls left in place, for the dev-only /tls-check screen. The
// screen measures the key exchange itself (it reads the server's own report);
// this says why it came out that way. Read-only: nothing here changes a provider.
class BracemarkTlsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("BracemarkTls")

    Function("report") {
      val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
      tmf.init(null as java.security.KeyStore?)
      val version = Conscrypt.version()
      mapOf(
        "installed" to PostQuantumTls.installed,
        "error" to PostQuantumTls.error,
        "conscryptVersion" to version?.let { "${it.major()}.${it.minor()}.${it.patch()}" },
        "providers" to Security.getProviders().take(3).map { it.name },
        "tlsContextProvider" to SSLContext.getInstance("TLS").provider.name,
        "trustManagerFactoryProvider" to tmf.provider.name,
        "trustManager" to tmf.trustManagers.firstOrNull()?.javaClass?.name
      )
    }
  }
}

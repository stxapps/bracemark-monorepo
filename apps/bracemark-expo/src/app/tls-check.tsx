import { useEffect, useState } from 'react';
import { Platform, ScrollView, Text, View } from 'react-native';
import { fetch as expoFetch } from 'expo/fetch';
import { requireOptionalNativeModule } from 'expo-modules-core';
import { Redirect } from 'expo-router';

// `/tls-check` — a DEV-ONLY screen that reports which key exchange the app's
// own network stacks negotiate, on the real device, and fails unless every one
// of them is the hybrid post-quantum X25519MLKEM768.
//
// Why a screen: what a TLS client offers is decided by native code this repo
// doesn't own (URLSession on iOS; on Android the Conscrypt that
// modules/bracemark-tls bundles and installs at process start), so nothing off
// the device can assert it, and a silent fallback to X25519 changes nothing a
// user or a test would otherwise see (docs/cryptography.md, the client-side
// row). It is the acceptance check after any Expo, React Native or Conscrypt
// bump, and for a new network path.
//
// It asks the SERVER: Cloudflare's /cdn-cgi/trace names the group it
// negotiated (`kex=`), so the answer is about the wire, not about what the
// client meant to offer. Both fetches are checked because they build separate
// OkHttp clients on Android. The production api host, whatever the app's own
// EXPO_PUBLIC_API_URL: a local api has no trace page.
//
// Like /contract-vectors it sits outside both auth guards, redirects to `/` in
// production, and renders exactly one terminal marker.
//
// ⚠ Behind __DEV__, so a release bundle doesn't hold the address: the redirect below
// stops the screen, not the string, and the staging release build refuses any bundle
// that names the production api (e2e/runner/release-artifact.ts, assertStagingBundle).
const TRACE_URL = __DEV__ ? 'https://api.bracemark.com/cdn-cgi/trace' : '';
const HYBRID = 'X25519MLKEM768';

export default function TlsCheck() {
  if (!__DEV__) return <Redirect href="/" />;
  return <TlsCheckRunner />;
}

// BracemarkTlsModule.kt `report()`. Android only — on iOS there is no module to
// look up, and nothing to report: URLSession offers the hybrid by itself.
interface TlsReport {
  installed: boolean;
  error: string | null;
  conscryptVersion: string | null;
  providers: string[];
  tlsContextProvider: string;
  trustManagerFactoryProvider: string;
  trustManager: string | null;
}

const bracemarkTls =
  Platform.OS === 'android'
    ? requireOptionalNativeModule<{ report(): TlsReport }>('BracemarkTls')
    : null;

interface Check {
  name: string;
  status: 'running' | 'pass' | 'fail';
  detail?: string;
}

type TraceFetch = (
  url: string,
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

async function negotiatedGroup(fetchTrace: TraceFetch): Promise<string> {
  const res = await fetchTrace(TRACE_URL);
  if (!res.ok) throw new Error(`trace answered ${res.status}`);
  const kex = /^kex=(.*)$/m.exec(await res.text())?.[1];
  if (!kex) throw new Error('no kex= in the trace');
  if (kex !== HYBRID) throw new Error(`negotiated ${kex}, expected ${HYBRID}`);
  return kex;
}

// Each check returns what it saw, or throws — so one that forgets to compare
// can't report a pass.
const CASES: { name: string; run: () => Promise<string> }[] = [
  ...(Platform.OS === 'android'
    ? [
        {
          name: 'provider',
          run: async () => {
            if (!bracemarkTls) throw new Error('BracemarkTls is not linked');
            const r = bracemarkTls.report();
            if (!r.installed) throw new Error(r.error ?? 'not installed');
            if (r.tlsContextProvider !== 'Conscrypt') {
              throw new Error(`TLS contexts come from ${r.tlsContextProvider}`);
            }
            // The platform's own trust decisions, Network Security Config
            // included, must survive the swap (PostQuantumTls.kt).
            if (r.trustManagerFactoryProvider !== 'AndroidNSSP') {
              throw new Error(`trust managers come from ${r.trustManagerFactoryProvider}`);
            }
            return `Conscrypt ${r.conscryptVersion ?? '?'}, trust: ${r.trustManager ?? '?'}`;
          },
        },
      ]
    : []),
  { name: 'fetch', run: () => negotiatedGroup((url) => fetch(url)) },
  { name: 'expo-fetch', run: () => negotiatedGroup((url) => expoFetch(url)) },
];

function TlsCheckRunner() {
  const [checks, setChecks] = useState<Check[]>(() =>
    CASES.map(({ name }) => ({ name, status: 'running' })),
  );
  const [done, setDone] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      for (const { name, run } of CASES) {
        let result: Check;
        try {
          result = { name, status: 'pass', detail: await run() };
        } catch (error) {
          result = {
            name,
            status: 'fail',
            detail: error instanceof Error ? error.message : String(error),
          };
        }
        if (cancelled) return;
        setChecks((prev) => prev.map((check) => (check.name === name ? result : check)));
      }
      if (!cancelled) setDone(true);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const failed = checks.filter((check) => check.status === 'fail');

  return (
    <ScrollView className="flex-1 bg-background p-4">
      <Text className="text-lg font-bold text-foreground">TLS key exchange</Text>
      {checks.map((check) => (
        <View key={check.name} className="py-1">
          <Text testID={`tls-${check.name}`} className="text-foreground">
            {`${check.name}: ${check.status.toUpperCase()}${check.detail ? ` — ${check.detail}` : ''}`}
          </Text>
        </View>
      ))}
      {done && failed.length === 0 ? (
        <Text testID="tls-check-pass" className="pt-4 text-foreground">
          ALL TLS CHECKS PASS
        </Text>
      ) : null}
      {done && failed.length > 0 ? (
        <Text testID="tls-check-fail" className="pt-4 text-foreground">
          {`FAILED: ${failed.map((check) => check.name).join(', ')}`}
        </Text>
      ) : null}
    </ScrollView>
  );
}

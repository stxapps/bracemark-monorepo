import {
  type AuthApiClient,
  type BoundSession,
  createApiClient,
  sessionVerdictFromResponse,
} from '@stxapps/shared';

import { getSession, notifySessionVerdict } from '../data/session-store';

// The expo binding of the typed API client to bracemark-api — the `platform:expo`
// sibling of web-react's `createAuthApiClient`. Same shape and same auth-fetch
// contract; the only differences are that it reads the expo session-store (raw
// bytes in secure-store, not IndexedDB) and runs on React Native's global
// `fetch`/`Headers` instead of the browser's. The base URL genuinely can't live
// here — the app resolves it from its own bundler-inlined env var
// (`EXPO_PUBLIC_API_URL`, Metro-inlined at build time, the RN analogue of Next's
// `NEXT_PUBLIC_API_URL` / wxt's `WXT_PUBLIC_API_URL`), which the layering rules
// keep out of packages. So the app passes the resolved `baseUrl` in; everything
// else — the auth-aware fetch and the client wiring — lives here once.
//
// Two modes. The client itself sends whoever is signed in at the moment each
// request leaves — right for one-off calls. `withSession(record)` is the same
// client pinned to one record's token, for a run of requests made with that
// record's key (docs/sessions.md, _one record per run_). Two callers: the iOS
// share extension's upload (share-store.ts, uploadQueuedDraft), where a second
// share saved in the same process can load another account's session between
// the first upload's requests; and a sync cycle (contexts/sync-provider.tsx),
// which can outlive a sign-out and the next account's sign-in. Read per request,
// the rest of either run would go out under the second account's token for blobs
// sealed under the first's key.
//
// ⚠ A request that never got an answer rejects with a TypeError, whatever the runtime threw
// (`sendOrTypeError`). That is what a browser's fetch does, and what every "was it the
// network?" test in shared and react reads: whether a sync is retried, whether a password
// or key change is unconfirmed. Expo installs its own fetch as the global one since SDK 58,
// and it rejects with a plain Error, so for a while each of those took a phone that had
// lost its connection for a refusal, and no sync was retried when it came back.
//
// `reportVerdicts: false` is for work with nobody watching (sync/background-push.ts): a
// `session_revoked` heard there must not wipe the device, so it is not passed on. The next
// request the open app makes hears it again.
export function createAuthApiClient({
  baseUrl,
  reportVerdicts = true,
}: {
  baseUrl: string;
  reportVerdicts?: boolean;
}): AuthApiClient {
  const client = createApiClient({ baseUrl, fetch: authFetch(getSession, reportVerdicts) });
  return {
    call: client.call,
    withSession: (session) =>
      createApiClient({ baseUrl, fetch: authFetch(() => session, reportVerdicts) }),
  };
}

// Attach the bearer token (when there's a session) so protected endpoints
// authenticate. `readSession` is getSession for the ordinary client — the
// in-memory session, read synchronously per request (the auth provider hydrates
// it from secure-store on load), so there's no per-request keychain hit — and a
// fixed record for a bound one. Public endpoints (username check, create-account,
// sign-in) simply ignore the header.
//
// Also reports the server's verdict on the token it sent — and ONLY a verdict
// (docs/sessions.md, _only our own code counts_): our session CODES decide,
// never a bare status, so a proxy's HTML 401 or a codeless 401 is just a failed
// request; only for a request it AUTHENTICATED; and tagged with the GENERATION
// captured when the request left, so a slow answer for a replaced token can't
// touch its replacement. No clock: the session is sent as it is.
//
// The iOS share extension builds this same client, and a verdict fired there
// reaches no listener — it runs no AuthProvider, and never acts on a 401.
function authFetch(readSession: () => BoundSession | null, reportVerdicts: boolean): typeof fetch {
  return async (input, init) => {
    const session = readSession();
    if (!session) return sendOrTypeError(input, init);

    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${session.token}`);
    const res = await sendOrTypeError(input, { ...init, headers });
    if (res.status === 401 && reportVerdicts) {
      // A clone, so the caller still gets to read the body it's owed.
      const body = await res
        .clone()
        .text()
        .catch(() => '');
      const verdict = sessionVerdictFromResponse(res.status, body);
      if (verdict) notifySessionVerdict({ verdict, generation: session.generation });
    }
    return res;
  };
}

// A cancelled request keeps its own error: the caller did that, not the network.
const sendOrTypeError: typeof fetch = async (input, init) => {
  try {
    return await fetch(input, init);
  } catch (err) {
    if (err instanceof TypeError || init?.signal?.aborted) throw err;
    throw new TypeError(err instanceof Error ? err.message : String(err), { cause: err });
  }
};

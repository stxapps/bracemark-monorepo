// What answers the request for a WEB WORKER's own script — `new Worker(url)`, today
// Argon2id's (web-crypto `argon2-worker-client.ts`) — from the service worker
// (docs/offline-mode.md, _a web worker's script_).
//
// A worker's `location` is its RESPONSE's URL, not the one it was constructed
// with, and Turbopack's worker bootstrap reads its chunk list from that location's
// fragment (`#params=…`). A cached response carries the URL it was stored with, and
// the precache's have no fragment, so a precached script started with nothing
// to load and threw "Missing worker bootstrap config": every key derivation failed
// on any page the service worker controlled. Chrome and WebKit do this; Firefox
// keeps the fragment.
//
// A response built here has no URL of its own, and the browser then uses the
// request's, fragment and query included. The headers are copied with it, because
// a worker takes its CSP from its own response.
export function isWorkerScript(request: Pick<Request, 'destination'>): boolean {
  return request.destination === 'worker' || request.destination === 'sharedworker';
}

export async function answerWorkerScript(
  precached: () => Promise<Response | undefined>,
  network: () => Promise<Response>,
): Promise<Response> {
  const held = await precached().catch(() => undefined);
  // A network response already keeps the request's fragment.
  if (!held) return network();
  return new Response(held.body, {
    status: held.status,
    statusText: held.statusText,
    headers: held.headers,
  });
}

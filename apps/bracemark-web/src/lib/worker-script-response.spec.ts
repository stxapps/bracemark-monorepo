/**
 * @jest-environment node
 */
// What answers a web worker's script (docs/offline-mode.md, _a web worker's
// script_). What the browser then makes of the response's URL is PWA-014's; this
// pins the response it is handed.

import { answerWorkerScript, isWorkerScript } from './worker-script-response';

// A response as Cache Storage returns it: carrying the URL it was cached under.
function cached(body: string, headers: Record<string, string> = {}): Response {
  const response = new Response(body, { status: 200, headers });
  Object.defineProperty(response, 'url', { value: 'https://app.test/worker.js' });
  return response;
}

it('hands over the precached script without its cached URL, so the browser uses the request’s', async () => {
  const network = jest.fn();
  const held = cached('the script', {
    'content-type': 'text/javascript',
    'content-security-policy': "default-src 'self'",
  });
  expect(held.url).not.toBe('');

  const answer = await answerWorkerScript(() => Promise.resolve(held), network);

  expect(answer.url).toBe('');
  expect(answer.status).toBe(200);
  expect(answer.headers.get('content-type')).toBe('text/javascript');
  expect(answer.headers.get('content-security-policy')).toBe("default-src 'self'");
  expect(await answer.text()).toBe('the script');
  expect(network).not.toHaveBeenCalled();
});

it.each([
  ['is not precached', () => Promise.resolve(undefined)],
  ['cannot be read', () => Promise.reject(new Error('Cache Storage failed'))],
])('goes to the network, untouched, when the script %s', async (_, precached) => {
  const fetched = new Response('from the network');

  expect(await answerWorkerScript(precached, () => Promise.resolve(fetched))).toBe(fetched);
});

it('takes a worker’s own script and nothing else', () => {
  expect(isWorkerScript({ destination: 'worker' })).toBe(true);
  expect(isWorkerScript({ destination: 'sharedworker' })).toBe(true);
  // What that script then loads (`importScripts`), and a page's own chunks.
  expect(isWorkerScript({ destination: 'script' })).toBe(false);
  expect(isWorkerScript({ destination: '' })).toBe(false);
});

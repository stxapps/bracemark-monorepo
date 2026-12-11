import { hostFromText } from '@stxapps/shared';

import { cachedHostFromText, clearCachedHosts } from './cached-host';

// The row's host, parsed once per url (cached-host.ts). It must answer exactly what
// hostFromText answers — the cache is a speed-up, never a second definition — including
// for text that is not a url, which hostFromText hands back unchanged.
test.each([
  'https://www.example.com/a/b?c=d',
  'https://sub.example.co.uk:8443/x',
  'not a url at all',
  '',
])('answers what hostFromText answers for %j, asked twice', (text) => {
  expect(cachedHostFromText(text)).toBe(hostFromText(text));
  expect(cachedHostFromText(text)).toBe(hostFromText(text));
});

// The wipes call this; after it nothing of the account's sites stays in memory, and the
// next answer is computed afresh (and is still right).
test('clears, and answers correctly afterwards', () => {
  cachedHostFromText('https://example.com/');
  clearCachedHosts();
  expect(cachedHostFromText('https://example.com/')).toBe(hostFromText('https://example.com/'));
});

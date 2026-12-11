import { hostFromText } from '@stxapps/shared';

import { createBoundedCache } from './bounded-cache';

// `hostFromText` for a list row: the same answer, parsed once per url.
//
// A row renders its host on every render (the chip beside the favicon, the host
// line), and parsing a url goes through the URL polyfill on the JS thread: 94 ms
// of the iPhone simulator's profiled first scroll through 1,000 links
// (2026-12-10), the same urls over and over as rows re-render.
//
// Here and not in @stxapps/shared on purpose: shared's url module is also imported
// by Workers, and a module-level cache there would keep the urls a request carried
// in the isolate's memory after the request, which bracemark-extractor promises
// not to do (docs/link-extraction-server.md, _never log the URL_). The cache names
// the account's saved sites, so the sign-out and delete-all wipes clear it
// (clearCachedHosts, beside clearDecodeCache).
const HOST_CACHE_MAX = 5_000;
const hosts = createBoundedCache<string, string>(HOST_CACHE_MAX);

export function cachedHostFromText(text: string): string {
  return hosts.get(text, () => hostFromText(text));
}

export function clearCachedHosts(): void {
  hosts.clear();
}

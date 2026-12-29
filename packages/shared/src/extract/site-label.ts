// What an address alone says about whose site it is. In a file that imports nothing, because
// both title rules read it (page-title.ts, page-wall.ts) and the second is read by
// sync/extraction.ts, which the first imports: kept in either, it closes an import cycle,
// which only Metro reports.

const alphanumeric = (text: string): string => text.toLowerCase().replace(/[^a-z0-9]/g, '');

// Second-level labels that belong to the public suffix (`bbc.co.uk`, `nhk.or.jp`). Not a
// suffix list: a miss only means a site's name stays on its title.
const SUFFIX_LABELS = new Set(['ac', 'co', 'com', 'edu', 'go', 'gov', 'ne', 'net', 'or', 'org']);

// The label a site is known by: `reddit` for `old.reddit.com`, `bbc` for `www.bbc.co.uk`.
export function siteLabel(url: URL): string {
  const labels = url.hostname.toLowerCase().split('.');
  if (labels.length < 2) return '';
  labels.pop();
  if (labels.length > 1 && SUFFIX_LABELS.has(labels[labels.length - 1])) labels.pop();
  return alphanumeric(labels[labels.length - 1]);
}

// The site's own front page, where its name is the right title.
export function isFrontPage(url: URL): boolean {
  return url.pathname === '/' && url.search === '' && !/^#!?\//.test(url.hash);
}

// Whether text is no more than the site's name, by the host alone. A letter outside ASCII
// says more than a host can, so "Reddit 日本" is not "reddit".
export function isSiteLabel(text: string, url: URL): boolean {
  const label = siteLabel(url);
  if (label === '' || alphanumeric(text) !== label) return false;
  return [...text].every((char) => char.charCodeAt(0) < 128);
}

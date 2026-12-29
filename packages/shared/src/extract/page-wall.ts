import { isFrontPage, isSiteLabel } from './site-label';

// A page that answered 200 and is NOT the page the link names: a sign-in form, a bot
// check, or the empty shell a site sends a client it won't serve. X answers every post
// with a page titled "X", Reddit with "Reddit" (measured 2026-12-29), so a status code
// says nothing and every link to either site was stored under the same title.
// docs/link-extraction.md, _a page that is a wall_.
//
// Two readers, one rule. The WRITERS ask it before they store a title (select.ts), and
// the DISPLAY asks it of titles already stored (sync/link-view.ts), so a link saved by an
// older version shows its address instead, with nothing rewritten.

// Why a fetched page's title and image were refused. A free string on the wire and on the
// facet, like READ_MODE_REASONS: `wallVerdict` (retry.ts) narrows it.
export const PAGE_WALL_REASONS = {
  // The title is only the site's name, on a page that isn't its front page.
  siteName: 'site-name-only',
  // Redirected to a sign-in page.
  signIn: 'sign-in',
  // A bot check. Often per address, and passing.
  botCheck: 'bot-check',
} as const;
export type PageWallReason = (typeof PAGE_WALL_REASONS)[keyof typeof PAGE_WALL_REASONS];

const squash = (text: string): string => text.trim().replace(/\s+/g, ' ').toLowerCase();

// Titles only a bot check has, on any site.
const BOT_CHECK_TITLES = new Set(['just a moment...', 'attention required! | cloudflare']);

// Titles a site gives every page it won't show, where the host alone doesn't say so.
// Kept SHORT on purpose: the general rules below catch a new site, and this holds only
// what they can't. Add one with a page that was seen to send it.
const SITE_WALL_TITLES: { hosts: readonly string[]; titles: ReadonlySet<string> }[] = [
  { hosts: ['x.com', 'twitter.com'], titles: new Set(['x', 'twitter', 'x / ?']) },
  { hosts: ['reddit.com', 'redd.it'], titles: new Set(['reddit', 'welcome to reddit']) },
];

// Longer than any host's label (63) or listed title.
const STORED_WALL_TITLE_MAX = 64;

const isHostOrUnder = (host: string, parent: string): boolean =>
  host === parent || host.endsWith(`.${parent}`);

// Whether `title` is a wall's rather than the page's. `hasImage` is what keeps the
// host-name rule off a real page: an app whose every page is titled with its own name
// but which publishes a preview image has described itself, and a wall doesn't.
export function wallOfTitle(
  title: string,
  url: URL,
  hasImage: boolean,
): PageWallReason | undefined {
  const text = squash(title);
  if (BOT_CHECK_TITLES.has(text)) return PAGE_WALL_REASONS.botCheck;
  if (isFrontPage(url)) return undefined;
  const host = url.hostname.toLowerCase();
  const known = SITE_WALL_TITLES.some(
    ({ hosts, titles }) => titles.has(text) && hosts.some((parent) => isHostOrUnder(host, parent)),
  );
  if (known || (!hasImage && isSiteLabel(title, url))) return PAGE_WALL_REASONS.siteName;
  return undefined;
}

// `wallOfTitle` over a title already STORED, for the read edges: they ask it of every row
// and every search candidate, so the address is parsed only when the title could be a
// wall's at all — short, and either listed or spelled in the address.
export function isStoredWallTitle(title: string, address: string, hasImage: boolean): boolean {
  if (title.length > STORED_WALL_TITLE_MAX) return false;
  const text = squash(title);
  const listed =
    BOT_CHECK_TITLES.has(text) || SITE_WALL_TITLES.some(({ titles }) => titles.has(text));
  if (!listed) {
    if (hasImage) return false;
    const letters = text.replace(/[^a-z0-9]/g, '');
    if (letters === '' || !address.toLowerCase().replace(/-/g, '').includes(letters)) return false;
  }
  try {
    return wallOfTitle(title, new URL(address), hasImage) !== undefined;
  } catch {
    return false; // not an address: nothing to show in the title's place
  }
}

const SIGN_IN_SEGMENTS = new Set(['authwall', 'log-in', 'login', 'sign-in', 'sign_in', 'signin']);

const hasSignInSegment = (url: URL): boolean =>
  url.pathname
    .toLowerCase()
    .split('/')
    .some((segment) => SIGN_IN_SEGMENTS.has(segment));

// Whether a fetch for one address was sent to a sign-in page. A link that IS to a sign-in
// page was asked for, and is the page.
export function redirectedToSignIn(requested: URL, final: URL): boolean {
  return hasSignInSegment(final) && !hasSignInSegment(requested);
}

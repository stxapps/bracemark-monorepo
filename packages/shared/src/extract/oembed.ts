import { decodeHtmlEntities } from '../html/entities';
import { cleanTitle } from '../sync/extraction';

// The posts whose site won't show them to a fetcher but answers about them at its own
// public embed endpoint (oEmbed, https://oembed.com): X and Reddit. Their pages are a
// wall (page-wall.ts), so for these addresses the endpoint is asked INSTEAD of the page.
// docs/link-extraction.md, _posts that answer by oEmbed_.
//
// Same site, not a third party: each endpoint is the link's own publisher, who would have
// seen the page request. That is the rule for adding one — a service that unfurls other
// people's links is what _the stance_ rules out. What is sent is the post's id and
// nothing else of the saved address (no share token, no tracking parameter).
//
// Pure: WHERE to ask and what the answer MEANS. Each client does its own fetch, as for a
// page. Neither endpoint gives an image.

export interface OEmbedRequest {
  provider: 'x' | 'reddit';
  // What to GET. JSON.
  endpoint: string;
}

// An answer is a few KB; a reader stops here, and the post's text at MAX_POST_CHARS.
export const MAX_OEMBED_BYTES = 64 * 1024;
const MAX_POST_CHARS = 4096;

const X_HOSTS = /^(?:(?:www|m|mobile)\.)?(?:x|twitter)\.com$/;
// `/{user}/status/{id}`, `/i/status/{id}`, `/i/web/status/{id}`, and a photo's or a
// video's address under one.
const X_POST = /^\/(?:i\/web|[^/]+)\/status(?:es)?\/(\d{1,20})(?:\/|$)/;

const REDDIT_HOSTS = /^(?:[a-z0-9-]+\.)?reddit\.com$/;
// `/r/{sub}/comments/{id}/…`, `/user/{name}/comments/{id}/…`, and the bare
// `/comments/{id}` a redd.it address lands on, or `/gallery/{id}`. A comment's address
// names its post too.
const REDDIT_POST = /^(?:\/(?:r|u|user)\/[^/]+)?\/(?:comments|gallery)\/([a-z0-9]{1,12})(?:\/|$)/i;
const REDDIT_SHORT = /^\/([a-z0-9]{1,12})\/?$/i;

// The endpoint for a post's address, or undefined for every other page. An address that
// only REDIRECTS to a post (Reddit's `/r/{sub}/s/{code}` share links, a t.co) isn't one
// yet: the caller fetches it as a page and asks again with where it landed.
export function oembedRequestFor(url: URL): OEmbedRequest | undefined {
  const host = url.hostname.toLowerCase();

  if (X_HOSTS.test(host)) {
    const id = X_POST.exec(url.pathname)?.[1];
    if (id === undefined) return undefined;
    const post = encodeURIComponent(`https://x.com/i/status/${id}`);
    return {
      provider: 'x',
      endpoint: `https://publish.x.com/oembed?omit_script=1&dnt=1&url=${post}`,
    };
  }

  const id = REDDIT_HOSTS.test(host)
    ? REDDIT_POST.exec(url.pathname)?.[1]
    : host === 'redd.it'
      ? REDDIT_SHORT.exec(url.pathname)?.[1]
      : undefined;
  if (id === undefined) return undefined;
  // `/comments/{id}` alone is refused ("invalid URL value"), and the endpoint finds the
  // post by its id whichever subreddit the address names, so `all` serves for every one.
  const post = encodeURIComponent(`https://www.reddit.com/r/all/comments/${id}/`);
  return { provider: 'reddit', endpoint: `https://www.reddit.com/oembed?url=${post}` };
}

const stringOf = (value: unknown): string => (typeof value === 'string' ? value : '');

// The post's words out of X's embed markup: the first `<p>`, its tags dropped, and the
// links it ends with (the t.co of an attached picture or a quoted post) with them.
function xPostText(html: string): string {
  const open = html.indexOf('<p');
  const start = open === -1 ? -1 : html.indexOf('>', open);
  const end = start === -1 ? -1 : html.indexOf('</p>', start);
  if (end === -1) return '';
  const text = decodeHtmlEntities(
    html.slice(start + 1, Math.min(end, start + 1 + MAX_POST_CHARS)).replace(/<[^>]*>/g, ' '),
  );
  const words = text.split(/\s+/).filter(Boolean);
  while (/^(?:https?:\/\/t\.co\/|pic\.(?:twitter|x)\.com\/)/i.test(words.at(-1) ?? '')) words.pop();
  return words.join(' ');
}

// The title an answer gives, or undefined when it holds none. X's is spelled as X titles
// the open page (`jack on X: "just setting up my twttr"`), so a copy the browser extension
// takes from the live tab reads the same.
export function titleFromOEmbed(
  provider: OEmbedRequest['provider'],
  body: string,
): string | undefined {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (typeof answer !== 'object' || answer === null) return undefined;
  const { title, author_name: authorName, html } = answer as Record<string, unknown>;

  if (provider === 'reddit') return cleanTitle(stringOf(title));

  const author = stringOf(authorName).trim();
  const text = xPostText(stringOf(html));
  if (author === '') return cleanTitle(text);
  return cleanTitle(text === '' ? `${author} on X` : `${author} on X: "${text}"`);
}

import { cleanTitle } from '../sync/extraction';
import type { CollectedMeta } from './select';
import { isFrontPage, isSiteLabel, siteLabel } from './site-label';

// WHICH of a page's titles is the page's own, with the site's name taken off it —
// the title half of select.ts, in a file of its own because it is a port.
//
// Ported from Defuddle 0.19.13 (https://github.com/kepano/defuddle), `metadata.js`:
// getBestTitle, getSiteName, cleanTitle, isPlaceholderValue. MIT License, Copyright (c)
// 2025 Steph Ango (@kepano). Permission is hereby granted, free of charge, to any person
// obtaining a copy of this software and associated documentation files (the "Software"),
// to deal in the Software without restriction, including without limitation the rights to
// use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the
// Software, and to permit persons to whom the Software is furnished to do so, subject to
// the following conditions: The above copyright notice and this permission notice shall be
// included in all copies or substantial portions of the Software. THE SOFTWARE IS PROVIDED
// "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO
// THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY
// CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
// ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
// THE SOFTWARE.
//
// What differs from the original, and why (docs/link-extraction.md, _the title a page
// gives_):
//   - HEAD TAGS ONLY. No JSON-LD and no `<h1>`: the phone's scanner stops at `</head>`,
//     so a client that read them would title the same page differently.
//   - A NAME IS CUT ONLY WHEN SOMETHING SAYS IT IS THE SITE'S — `og:site_name`,
//     `application-name`, or the host. The original also cuts any short last segment,
//     which turns "Intro to AI | Part 2" into "Intro to AI".
//   - A NAME AT THE FRONT goes only when it is the whole name: "GitHub Copilot · Your AI
//     pair programmer" on github.com is about Copilot. Before a dash, only the host's own.
//   - A BRACE IS NOT A TEMPLATE. The original refuses any title with one in it, which left
//     "What does {} mean in JavaScript?" with no title at all.
//   - A FRONT PAGE IS LEFT ALONE. There the site's name is the title.
//   - A separator needs a space on each side ("Wi-Fi" on a site named Fi).

// The segments of a title: `|`, `·`, `/` and the dashes, spaced. One space each side,
// never `\s+`: candidates are cleaned first, and a run of spaces in a hostile page would
// make the loose spelling quadratic.
const SEPARATOR = / [|\-–—/·] /g;

const SITE_NAME_MAX_WORDS = 6;
// A breadcrumb between the title and the site's name ("CORS - HTTP | MDN").
const BREADCRUMB_MAX_WORDS = 3;

const countWords = (text: string): number => text.split(/\s+/).filter(Boolean).length;
const normalize = (text: string): string => text.trim().toLowerCase();

// A title that OPENS with a template nobody rendered: `{{ post.title }}`, `{title}`,
// `${title}`, `{% … %}`, `#post.title`.
const UNRENDERED =
  /^(?:\{{2,3}\s*[^\s{}][^{}]*\}\}|\$?\{\s*[\w$.]+\s*\}|\{%[^{}]*%\}|#[a-zA-Z_$][\w$]*(?:\.[\w$]+)+$)/;
// Explicit ranges, not "no `\p{L}` in it": chip-fit.ts's rule about Hermes. It also keeps a
// title that is only an emoji.
const PUNCTUATION_ONLY =
  /^[\s!-/:-@[-`{-~\u00A1-\u00BF\u2000-\u206F\u3000-\u3004\u3008-\u3020\u3030\uFF01-\uFF0F]*$/;

const isUnfilled = (text: string): boolean => UNRENDERED.test(text) || PUNCTUATION_ONLY.test(text);

// Cleaned (whitespace collapsed, capped) BEFORE anything below reads it: a `<title>` can be
// as long as the page.
const usable = (text: string | undefined): string | undefined => {
  const cleaned = cleanTitle(text);
  return cleaned !== undefined && !isUnfilled(cleaned) ? cleaned : undefined;
};

function siteNameOf(collected: CollectedMeta): string {
  const name = usable(collected.siteName) ?? usable(collected.applicationName) ?? '';
  // Some pages put their whole title in og:site_name.
  return countWords(name) > SITE_NAME_MAX_WORDS ? '' : normalize(name);
}

// Whether a title's segment is the site's name: the declared one, whole words of it
// ("MDN" of "MDN Web Docs"), or the host's own ("BBC News" on bbc.com).
function namesSite(segment: string, siteName: string, url: URL): 'exact' | 'part' | undefined {
  const text = normalize(segment);
  if (text === '') return undefined;
  if (text === siteName || isSiteLabel(segment, url)) return 'exact';
  if (siteName !== '' && ` ${siteName} `.includes(` ${text} `)) return 'part';
  const label = siteLabel(url);
  if (label !== '' && countWords(text) <= BREADCRUMB_MAX_WORDS && text.split(' ')[0] === label) {
    return 'exact';
  }
  return undefined;
}

// Take the site's name off either end of a title. Returns the title as it was when
// neither end names the site, or when nothing readable would be left.
function withoutSiteName(title: string, siteName: string, url: URL): string {
  const cuts = [...title.matchAll(SEPARATOR)].map((match) => ({
    from: match.index,
    to: match.index + match[0].length,
  }));
  if (cuts.length === 0) return title;

  const last = cuts[cuts.length - 1];
  const suffix = namesSite(title.slice(last.to), siteName, url);
  if (suffix) {
    let end = last.from;
    // An abbreviated name is how a site with sections writes its titles, so the short
    // segments before it are its breadcrumbs.
    if (suffix === 'part') {
      for (let i = cuts.length - 2; i >= 0; i--) {
        if (countWords(title.slice(cuts[i].to, end)) > BREADCRUMB_MAX_WORDS) break;
        end = cuts[i].from;
      }
    }
    return usable(title.slice(0, end)) ?? title;
  }

  // A dash after a name can be a section naming itself ("BBC News - Breaking news, …"), so
  // there only the host's own name goes ("GitHub - owner/repo: …").
  const first = title.slice(0, cuts[0].from);
  const dashed = '-–—'.includes(title[cuts[0].from + 1]);
  if (isSiteLabel(first, url) || (!dashed && normalize(first) === siteName)) {
    return usable(title.slice(cuts[0].to)) ?? title;
  }
  return title;
}

// The page's title, cleaned: the first candidate that says more than whose site it is,
// without the site's name.
export function selectTitle(collected: CollectedMeta, url: URL): string | undefined {
  const candidates = [
    collected.ogTitle,
    collected.twitterTitle,
    collected.metaTitle,
    collected.docTitle,
  ]
    .map(usable)
    .filter((candidate): candidate is string => candidate !== undefined);
  if (candidates.length === 0 || isFrontPage(url)) return candidates[0];

  const siteName = siteNameOf(collected);
  const author = normalize(usable(collected.author) ?? '');
  const isIdentity = (candidate: string): boolean => {
    const text = normalize(candidate);
    return text === siteName || (author !== '' && text === author) || isSiteLabel(candidate, url);
  };
  const best = candidates.find((candidate) => !isIdentity(candidate));
  return best === undefined ? candidates[0] : withoutSiteName(best, siteName, url);
}

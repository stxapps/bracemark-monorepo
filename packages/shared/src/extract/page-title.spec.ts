import { selectTitle } from './page-title';
import type { CollectedMeta } from './select';
import { isFrontPage, siteLabel } from './site-label';

// Most rows are pages as they were served on 2026-12-29.
const title = (collected: CollectedMeta, address: string) =>
  selectTitle(collected, new URL(address));

describe('siteLabel', () => {
  it.each([
    ['https://old.reddit.com/r/a', 'reddit'],
    ['https://www.bbc.co.uk/news', 'bbc'],
    ['https://css-tricks.com/a', 'csstricks'],
    ['https://x.com/a', 'x'],
    ['http://localhost:3000/a', ''],
  ])('reads %s as %s', (address, label) => {
    expect(siteLabel(new URL(address))).toBe(label);
  });
});

describe('isFrontPage', () => {
  it.each([
    ['https://x.com/', true],
    ['https://x.com', true],
    ['https://x.com/#top', true],
    ['https://x.com/jack', false],
    ['https://example.com/?p=12', false],
    ['https://app.example.com/#/notes/1', false],
  ])('%s → %s', (address, front) => {
    expect(isFrontPage(new URL(address))).toBe(front);
  });
});

describe('selectTitle — which candidate', () => {
  const PAGE = 'https://www.example.com/articles/one';

  it('takes them in order: og, twitter, meta, document', () => {
    const all = { ogTitle: 'O', twitterTitle: 'T', metaTitle: 'M', docTitle: 'D' };
    expect(title(all, PAGE)).toBe('O');
    expect(title({ ...all, ogTitle: undefined }, PAGE)).toBe('T');
    expect(title({ metaTitle: 'M', docTitle: 'D' }, PAGE)).toBe('M');
  });

  it.each([
    ['the host’s name', { ogTitle: 'Example' }],
    ['the declared site name', { ogTitle: 'The Daily', siteName: 'The Daily' }],
    ['the author', { ogTitle: 'Ann Lee', author: 'ann lee' }],
    ['an unrendered template', { ogTitle: '{{ post.title }}' }],
    ['a template path', { ogTitle: '#post.title' }],
    ['punctuation', { ogTitle: ' - ' }],
  ])('passes over %s for one that says more', (_name, collected) => {
    expect(title({ ...collected, docTitle: 'How bread rises' }, PAGE)).toBe('How bread rises');
  });

  it('keeps the first when every one is the site’s name', () => {
    expect(title({ ogTitle: 'Example', docTitle: 'example' }, PAGE)).toBe('Example');
  });

  it.each(['{title} | Example', '${title}', '{{{ post.title }}}', '{% block title %}'])(
    'passes over the template %s',
    (ogTitle) => {
      expect(title({ ogTitle, docTitle: 'How bread rises' }, PAGE)).toBe('How bread rises');
    },
  );

  // Both of a page's titles say the same, so refusing one for its braces refused them all.
  it.each([
    'What does {} mean in JavaScript?',
    'Destructuring { a, b } explained',
    '{} vs new Object()',
    'How to escape {{ value }} in Vue',
    '🎉',
    '読む',
  ])('keeps %s', (text) => {
    expect(title({ ogTitle: text, docTitle: text }, PAGE)).toBe(text);
  });

  it('leaves a hashtag alone', () => {
    expect(title({ docTitle: '#TidyTuesday week 12' }, PAGE)).toBe('#TidyTuesday week 12');
  });
});

describe('selectTitle — the site’s name', () => {
  it.each<[string, CollectedMeta, string, string]>([
    [
      'https://css-tricks.com/snippets/css/a-guide-to-flexbox/',
      { ogTitle: 'A Complete Guide to CSS Flexbox | CSS-Tricks', siteName: 'CSS-Tricks' },
      'A Complete Guide to CSS Flexbox',
      'a declared name after |',
    ],
    [
      'https://ja.wikipedia.org/wiki/x',
      { docTitle: '日本 - Wikipedia' },
      '日本',
      'the host’s name after a dash, on a CJK title',
    ],
    [
      'https://example.com/a',
      { docTitle: 'مرحبا بالعالم | Example' },
      'مرحبا بالعالم',
      'the host’s name on an RTL title',
    ],
    [
      'https://developer.mozilla.org/en-US/docs/Web/HTTP/Guides/CORS',
      {
        docTitle: 'Cross-Origin Resource Sharing (CORS) - HTTP | MDN',
        siteName: 'MDN Web Docs',
      },
      'Cross-Origin Resource Sharing (CORS)',
      'an abbreviated name, and the breadcrumb before it',
    ],
    [
      'https://github.com/react/react',
      { docTitle: 'GitHub - react/react: The library for web and native user interfaces.' },
      'react/react: The library for web and native user interfaces.',
      'the host’s own name before a dash',
    ],
    ['https://x.com/jack/status/20', { docTitle: 'jack on X: "hi" / X' }, 'jack on X: "hi"', 'X'],
  ])('%s', (address, collected, expected) => {
    expect(title(collected, address)).toBe(expected);
  });

  // The rule the port left behind: a short last segment is not a site's name by itself.
  it.each([
    ['a part', 'Intro to AI for beginners | Part 2'],
    ['a dash inside a title', 'The long way round - a memoir'],
    ['a hyphen with no spaces', 'Getting started with Wi-Fi'],
    ['a name nothing declares', 'How bread rises | Kitchen Notes'],
  ])('keeps %s', (_name, text) => {
    expect(title({ docTitle: text }, 'https://example.com/a')).toBe(text);
  });

  it('keeps a section’s name before a dash', () => {
    const text = 'BBC News - Breaking news, video and the latest top stories';
    expect(title({ ogTitle: text, siteName: 'BBC News' }, 'https://www.bbc.com/news')).toBe(text);
  });

  // The page is about the product, whose name starts with the site's.
  it.each([
    ['GitHub Copilot · Your AI pair programmer', 'https://github.com/features/copilot'],
    ['Apple Vision Pro | Overview', 'https://www.apple.com/apple-vision-pro/'],
  ])('keeps a product’s name at the front: %s', (text, address) => {
    expect(title({ docTitle: text }, address)).toBe(text);
  });

  it('keeps a front segment that is only part of the declared name', () => {
    const page = { docTitle: 'Python | Tutorial', siteName: 'Python Docs' };
    expect(title(page, 'https://docs.example.org/a')).toBe('Python | Tutorial');
    expect(
      title({ ...page, docTitle: 'Python Docs | Tutorial' }, 'https://docs.example.org/a'),
    ).toBe('Tutorial');
  });

  it('ignores a whole title put in og:site_name', () => {
    const text = 'One two three four five six seven | Example two';
    expect(title({ docTitle: text, siteName: text }, 'https://other.org/a')).toBe(text);
  });

  it('leaves a front page its name', () => {
    expect(title({ docTitle: 'WIRED - The Latest in Technology' }, 'https://www.wired.com/')).toBe(
      'WIRED - The Latest in Technology',
    );
  });

  it('never leaves nothing readable', () => {
    expect(title({ docTitle: '… | Example' }, 'https://example.com/a')).toBe('… | Example');
  });

  // Titles come from pages nobody vetted, read on the phone's JS thread.
  it('stays fast on a title made of separators and spaces', () => {
    const hostile = `${' '.repeat(200_000)}${' | a'.repeat(50_000)}`;
    const started = performance.now();
    title({ docTitle: hostile, siteName: 'a b c' }, 'https://example.com/a');
    expect(performance.now() - started).toBeLessThan(250);
  });
});

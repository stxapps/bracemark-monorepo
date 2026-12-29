import { isStoredWallTitle, redirectedToSignIn, wallOfTitle } from './page-wall';

const wall = (title: string, address: string, hasImage = false) =>
  wallOfTitle(title, new URL(address), hasImage);

describe('wallOfTitle', () => {
  it.each([
    ['X', 'https://x.com/jack/status/20'],
    ['X', 'https://twitter.com/jack/status/20'],
    ['Reddit', 'https://www.reddit.com/r/IAmA/comments/z1c9z/x/'],
    ['Welcome to Reddit', 'https://old.reddit.com/r/IAmA/'],
    // A site nobody listed, by its own name.
    ['Example', 'https://www.example.com/articles/one'],
  ])('%s on %s says only whose site it is', (title, address) => {
    expect(wall(title, address)).toBe('site-name-only');
  });

  it('knows a bot check on any site, its front page included', () => {
    expect(wall('Just a moment...', 'https://www.quora.com/a')).toBe('bot-check');
    expect(wall('Attention Required! | Cloudflare', 'https://medium.com/')).toBe('bot-check');
  });

  it.each([
    ['the site’s front page', 'X', 'https://x.com/', false],
    ['a page with its own preview image', 'Example', 'https://example.com/app', true],
    ['a title that says more', 'Reddit is down', 'https://www.reddit.com/r/a/', false],
    ['the same word elsewhere', 'X', 'https://en.wikipedia.org/wiki/X', false],
    ['a name with more than ASCII in it', 'Example 日本', 'https://example.com/a', false],
  ])('leaves %s alone', (_name, title, address, hasImage) => {
    expect(wall(title, address, hasImage)).toBeUndefined();
  });
});

describe('isStoredWallTitle', () => {
  it('agrees with wallOfTitle on what older versions stored', () => {
    expect(isStoredWallTitle('X', 'https://x.com/a/status/1', false)).toBe(true);
    expect(isStoredWallTitle('X', 'https://twitter.com/a/status/1', false)).toBe(true);
    expect(isStoredWallTitle('CSS-Tricks', 'https://css-tricks.com/a', false)).toBe(true);
    expect(isStoredWallTitle('X', 'https://x.com/', false)).toBe(false);
    expect(isStoredWallTitle('A real title', 'https://x.com/a/status/1', false)).toBe(false);
  });

  it('says no for an address that is not one', () => {
    expect(isStoredWallTitle('nas', 'nas', false)).toBe(false);
  });
});

describe('redirectedToSignIn', () => {
  const sent = (from: string, to: string) => redirectedToSignIn(new URL(from), new URL(to));

  it('sees a fetch sent to a sign-in page', () => {
    expect(sent('https://old.reddit.com/r/a/', 'https://old.reddit.com/login/?dest=x')).toBe(true);
    expect(sent('https://a.example/doc', 'https://accounts.google.com/v3/signin/identifier')).toBe(
      true,
    );
  });

  it('leaves a link TO a sign-in page, and a word inside a slug', () => {
    expect(sent('https://a.example/login', 'https://a.example/login/')).toBe(false);
    expect(sent('https://a.example/p/1', 'https://a.example/p/how-login-works')).toBe(false);
  });
});

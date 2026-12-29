import { oembedRequestFor, titleFromOEmbed } from './oembed';

const endpoint = (address: string) => oembedRequestFor(new URL(address))?.endpoint;

const X_20 =
  'https://publish.x.com/oembed?omit_script=1&dnt=1&url=https%3A%2F%2Fx.com%2Fi%2Fstatus%2F20';
const REDDIT_Z1 =
  'https://www.reddit.com/oembed?url=https%3A%2F%2Fwww.reddit.com%2Fr%2Fall%2Fcomments%2Fz1c9z%2F';

describe('oembedRequestFor', () => {
  // The whole address asked for, so nothing else of the saved one — a share token, who
  // shared it — can ride along.
  it.each([
    'https://x.com/jack/status/20',
    'https://x.com/jack/status/20?s=46&t=sharetoken',
    'https://twitter.com/jack/status/20/photo/1',
    'https://mobile.twitter.com/jack/status/20',
    'https://x.com/i/web/status/20',
  ])('asks X about the post in %s', (address) => {
    expect(endpoint(address)).toBe(X_20);
  });

  it.each([
    'https://www.reddit.com/r/IAmA/comments/z1c9z/i_am_barack_obama/?utm_source=share',
    'https://old.reddit.com/r/IAmA/comments/z1c9z/',
    'https://www.reddit.com/r/IAmA/comments/z1c9z/comment/c60o1rm/',
    'https://www.reddit.com/user/PresidentObama/comments/z1c9z/x/',
    'https://www.reddit.com/comments/z1c9z',
    'https://www.reddit.com/gallery/z1c9z',
    'https://redd.it/z1c9z',
  ])('asks Reddit about the post in %s', (address) => {
    expect(endpoint(address)).toBe(REDDIT_Z1);
  });

  it.each([
    'https://x.com/jack',
    'https://x.com/',
    'https://www.reddit.com/r/programming/',
    // Only a redirect says which post this is.
    'https://www.reddit.com/r/IAmA/s/AbCdEf1234',
    'https://notx.com/jack/status/20',
    'https://x.com.evil.example/jack/status/20',
    'https://evilreddit.com/r/a/comments/z1c9z/',
    'https://i.redd.it/z1c9z.jpg',
  ])('asks nobody about %s', (address) => {
    expect(endpoint(address)).toBeUndefined();
  });
});

describe('titleFromOEmbed', () => {
  const xAnswer = (paragraph: string, author = 'jack') =>
    JSON.stringify({
      author_name: author,
      html: `<blockquote class="twitter-tweet"><p lang="en" dir="ltr">${paragraph}</p>&mdash; jack (@jack) <a href="https://x.com/jack/status/20">March 21, 2006</a></blockquote>`,
    });

  it('titles an X post as X titles its open page', () => {
    expect(titleFromOEmbed('x', xAnswer('just setting up my twttr'))).toBe(
      'jack on X: "just setting up my twttr"',
    );
  });

  it('drops markup and the links a post ends with, and decodes the rest', () => {
    const paragraph =
      'Fish &amp; chips<br><br>see <a href="https://t.co/a">https://t.co/a</a> now ' +
      '<a href="https://t.co/b">https://t.co/b</a> <a href="https://t.co/c">pic.twitter.com/c</a>';
    expect(titleFromOEmbed('x', xAnswer(paragraph))).toBe(
      'jack on X: "Fish & chips see https://t.co/a now"',
    );
  });

  it('names the author of a post with no words', () => {
    const picture = '<a href="https://t.co/c">pic.twitter.com/c</a>';
    expect(titleFromOEmbed('x', xAnswer(picture))).toBe('jack on X');
  });

  it('takes Reddit’s title as it is', () => {
    expect(titleFromOEmbed('reddit', JSON.stringify({ title: ' I am  Barack Obama -- AMA' }))).toBe(
      'I am Barack Obama -- AMA',
    );
  });

  it.each([
    ['not JSON', '<!doctype html>'],
    ['JSON that is no answer', 'null'],
    ['a title of another type', '{"title":7}'],
  ])('has none in %s', (_name, body) => {
    expect(titleFromOEmbed('reddit', body)).toBeUndefined();
    expect(titleFromOEmbed('x', body)).toBeUndefined();
  });
});

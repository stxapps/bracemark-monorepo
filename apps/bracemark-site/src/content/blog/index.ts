// The published blog manifest. Its fields are shared by the index, article
// pages, metadata, sitemap, and RSS feed. Drafts go in `draft/`: blog.spec.ts
// checks that every MDX file directly in this folder has a published manifest
// entry, and nothing reads the subfolder — the article page loads only manifest
// slugs (lib/mdx/load.ts). Publishing is moving the file up a level and adding
// its entry here. The repo is public, so a committed draft is readable on GitHub.

export type BlogPost = {
  slug: string;
  title: string;
  description: string;
  publishedAt: string;
  updatedAt?: string;
};

export const BLOG_POSTS: BlogPost[] = [
  {
    slug: 'introducing-bracemark',
    title: 'Introducing Bracemark',
    description:
      'Bracemark’s first release lets you save links across devices. We explain how encrypted sync works and what it costs.',
    publishedAt: '2026-10-13T00:00:00Z',
  },
  {
    slug: 'source-security-review-2026-10',
    title: 'Source security review, October 2026',
    description:
      'Our AI-assisted source review recorded low-severity findings and open questions. We explain the method, what launch changed, and what still needs evidence.',
    publishedAt: '2026-10-26T00:00:00Z',
    updatedAt: '2026-11-20T00:00:00Z',
  },
  {
    slug: 'importing-your-links',
    title: 'Bringing your links to Bracemark',
    description:
      'How we handle bookmark formats, test real exports, and measure long imports so you can try Bracemark with the links you already have.',
    publishedAt: '2026-10-27T00:00:00Z',
  },
  {
    slug: 'saving-from-the-share-sheet',
    title: 'Saving a link without leaving what you’re reading',
    description:
      'How we built the iOS and Android share sheet: a smaller startup path, shared sign-in, searchable lists and tags, and room for the keyboard.',
    publishedAt: '2026-10-28T00:00:00Z',
  },
  {
    slug: 'if-our-servers-go-away',
    title: 'What happens to your links if our servers go away',
    description:
      'In the web and mobile apps, a signed-in device can still open, search, edit, and export the links it has synced if our servers stop. Here’s where that ends.',
    publishedAt: '2026-11-03T00:00:00Z',
  },
  {
    slug: 'connection-allowlists',
    title: 'Why we aren’t using Chrome’s Connection Allowlists',
    description:
      'Chrome’s new header lets the browser refuse a page’s off-list connections. We tested it, and it also blocks a click on a saved link.',
    publishedAt: '2026-11-05T00:00:00Z',
  },
  {
    slug: 'password-managers',
    title: 'Getting your password manager to save the right password',
    description:
      'We can’t reset your password, so the copy your password manager keeps has to be right. We measured what Chrome, Safari, iOS, and Android do with our forms.',
    publishedAt: '2026-11-06T00:00:00Z',
  },
  {
    slug: 'source-security-review-2026-11',
    title: 'Source security review, November 2026',
    description:
      'Our second AI-assisted source review: what a device may delete when a file is missing, what we fixed and rechecked, what we left, and what no one has reviewed.',
    publishedAt: '2026-11-20T00:00:00Z',
    updatedAt: '2026-12-11T00:00:00Z',
  },
  {
    slug: 'large-libraries',
    title: 'Hundreds of lists, on a phone',
    description:
      'With 300 lists and 300 tags, our iOS share sheet ran out of memory. We explain what used it, what we changed, and how we measured it.',
    publishedAt: '2026-11-18T00:00:00Z',
  },
  {
    slug: 'android-foldables',
    title: 'Folding and unfolding Bracemark on Android',
    description:
      'A foldable hands Bracemark a phone screen and a near-square one. We tested what folding keeps, what it changes, and the bug we found.',
    publishedAt: '2026-11-19T00:00:00Z',
  },
  {
    slug: 'link-preview-privacy',
    title: 'Who sees a link when Bracemark fetches its preview',
    description:
      'Server previews in our web app are paid and opt-in, and they send link addresses to our service. We compare who gets an address on each path.',
    publishedAt: '2026-12-01T00:00:00Z',
  },
  {
    slug: 'what-our-measurements-missed',
    title: 'What our measurements missed',
    description:
      'Our tests measured a synced library. On an Android phone, scrolling after a first sign-in stalled. We explain why, and the gaps we found next, search above all.',
    publishedAt: '2026-12-03T00:00:00Z',
  },
  {
    slug: 'tablets-and-ipad',
    title: 'Bracemark on iPad and Android tablets',
    description:
      'On a tablet, Bracemark’s sidebar stays open beside your links. We explain why it switches at one width, how the sidebar resizes, and what isn’t done yet.',
    publishedAt: '2026-12-04T00:00:00Z',
  },
  {
    slug: 'cryptography-news-december-2026',
    title: 'What this week’s cryptography news means for your links',
    description:
      'This week’s advisories are about public-key cryptography. Your links are encrypted with AES-256. Our sign-in signature is the part we’re changing.',
    publishedAt: '2026-12-05T00:00:00Z',
  },
  {
    slug: 'keeping-a-copy-of-a-page',
    title: 'Keeping a copy of the page behind a link',
    description:
      'Bracemark can keep a page’s article or a screenshot of what you saw. We explain what reads the page on each device, why a copy isn’t HTML, and what it costs.',
    publishedAt: '2026-12-09T00:00:00Z',
  },
  {
    slug: 'choosing-how-your-links-look',
    title: 'Choosing how your links look',
    description:
      'Cards and lists now have options, and the web app adds a table. We explain why a card size isn’t a column count, how the choices sync, and what isn’t done.',
    publishedAt: '2026-12-10T00:00:00Z',
    updatedAt: '2026-12-30T00:00:00Z',
  },
  {
    slug: 'source-security-review-2026-12',
    title: 'Source security review, December 2026',
    description:
      'Our third AI-assisted source review: what a page you save could do to its own preview, what we fixed twice, and what changed in signing out and search.',
    publishedAt: '2026-12-11T00:00:00Z',
  },
  {
    slug: 'sharing-links-in-a-row',
    title: 'Sharing link after link on iPhone',
    description:
      'A change we made kept the iOS share sheet’s memory after it closed, so a third or fourth share in a row could close by itself. Here’s the fix and the new test.',
    publishedAt: '2026-12-15T00:00:00Z',
  },
];

export function findBlogPost(slug: string): BlogPost | undefined {
  return BLOG_POSTS.find((post) => post.slug === slug);
}

export function publishedBlogPosts(): BlogPost[] {
  return [...BLOG_POSTS].sort(
    (left, right) => Date.parse(right.publishedAt) - Date.parse(left.publishedAt),
  );
}

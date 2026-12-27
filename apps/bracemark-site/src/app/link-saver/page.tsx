import type { Metadata, ResolvingMetadata } from 'next';
import Link from 'next/link';

import {
  APP_STORE_URL,
  CHROME_WEB_STORE_URL,
  EDGE_ADDONS_URL,
  entitlementsOf,
  FIREFOX_ADDONS_URL,
  PLAN_LABELS,
  PLAN_USD_PER_YEAR,
  PLAY_STORE_URL,
} from '@stxapps/shared';
import { Button } from '@stxapps/web-ui/components/ui/button';
import { cn } from '@stxapps/web-ui/lib/utils';

import { Band } from '../../components/band';
import { ArrowGlyph } from '../../components/glyphs';
import { LibraryFigure } from '../../components/library-figure';
import { Figure } from '../../components/mdx-components';
import { pageMetadata } from '../../lib/metadata';
import { CREATE_ACCOUNT_URL } from '../../lib/site';

// The product, for someone who typed “link saver” into a search engine and has
// never heard of us. The landing page argues why a library should be unreadable;
// this page answers the plainer question first (can I save a link here and open it
// over there?) and gets to the encryption second.
//
// ONE page, not the first of a set. A page per phrase (“url saver”, “save links
// online”) with the same content is what search engines call doorway pages, and
// each would compete with this one. A new phrase goes into this page’s own words
// or nowhere.
//
// The landing page’s copy rule holds here: only what ships, and every number is
// read from `@stxapps/shared`. “Bookmark manager” stays the category and “link”
// the object (docs/brand-assets.md, _the two nouns_); “link saver” is the
// reader’s word for the category, used where they would look for it.

const FREE_LINKS = entitlementsOf('free').maxLinks;

export function generateMetadata(_: unknown, parent: ResolvingMetadata): Promise<Metadata> {
  return pageMetadata(parent, {
    title: 'Online link saver with end-to-end encryption',
    description: `Save links online from your browser or phone, and open them on your other devices. Each link is encrypted before it syncs. Free for your first ${FREE_LINKS} links.`,
    path: '/link-saver',
  });
}

const LINK = cn(
  'rounded-sm text-signal underline decoration-signal-line underline-offset-2 hover:decoration-signal focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none',
);

function StoreLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <a className={LINK} href={href} target="_blank" rel="noreferrer">
      {children}
    </a>
  );
}

const FINDING: [string, React.ReactNode][] = [
  [
    'Lists, tags, and pins',
    'File a link in a list, give it tags, and pin the few you use most to the top.',
  ],
  [
    'Search',
    'Type part of a title or an address. Search covers every link you’ve saved, and it runs on your device.',
  ],
  ['Notes', 'Write down why you saved it. Your note is encrypted along with the link.'],
  [
    'Offline',
    'Browse and search your links with no connection. Opening the live page still needs one.',
  ],
  [
    'Import',
    <>
      Bring a bookmarks file from your browser, an export from another app, or a plain list of URLs.
      The{' '}
      <Link className={LINK} href="/docs/import">
        import guide
      </Link>{' '}
      lists what works.
    </>,
  ],
  [
    'Export',
    'Take your links out as HTML, CSV, plain text, or a complete backup, whenever you like.',
  ],
];

// The costs, on the page and not a click away (docs/brand-assets.md, _the voice_).
// Sharing goes first because it is the one a “link saver” search most often means
// that we are not: a public page of links to show other people.
const COSTS: [string, React.ReactNode][] = [
  [
    'No shared or public lists',
    'You can’t publish a list or invite someone to one. If you want a page of links to show other people, this isn’t the right link saver.',
  ],
  [
    'No password reset',
    'We hold no key to your library, so we cannot let you back in. A recovery code is your second way in. The app offers you one when you create your account, and keeping it safe is on you.',
  ],
  [
    'A saved link can still break',
    `It points to a live page, and pages move. With ${PLAN_LABELS.plus}, you can also keep a read-mode copy of an article, to read after the page changes or disappears.`,
  ],
  [
    'What we can read',
    <>
      For each link, our servers hold a path, a size, a timestamp, and bytes we have no key to open.
      We can read the account around it, such as your username, your sessions, and your plan. If you
      turn on server previews, our link-extraction service is given the address of each page it
      fetches.{' '}
      <Link className={LINK} href="/docs/how-encryption-and-search-work">
        How encryption works
      </Link>{' '}
      has the details.
    </>,
  ],
];

function CreateAccountButton() {
  return (
    <Button asChild size="lg">
      <a href={CREATE_ACCOUNT_URL}>
        Create your account
        <ArrowGlyph data-icon="inline-end" className={cn('size-4')} />
      </a>
    </Button>
  );
}

const WAY_TITLE = cn('font-display text-xl font-semibold tracking-tight');
const WAY_BODY = cn('mt-3 max-w-2xl text-body text-muted-foreground');

export default function Page() {
  return (
    <>
      {/* `px-safe` and the numeric gutter on two elements, as on every
          full-width section here (docs/safe-area.md). */}
      <section className={cn('px-safe')}>
        <div className={cn('mx-auto max-w-6xl px-4 pt-16 pb-20 md:px-6 md:pt-24 lg:px-8')}>
          <p className={cn('eyebrow')}>Link saver</p>
          <h1
            className={cn(
              'mt-5 max-w-4xl font-display text-[2.5rem] leading-[1.02] font-semibold tracking-tight text-balance sm:text-6xl',
            )}
          >
            An online link saver for your browser and your phone
          </h1>
          <p className={cn('mt-6 max-w-2xl text-lg leading-8 text-muted-foreground')}>
            Save a link on one device, and it syncs to the others you’re signed in on. Bracemark is
            a bookmark manager that encrypts each link on your device before it syncs, with a key
            your password unlocks. That key never reaches us.
          </p>
          <div className={cn('mt-9 flex flex-wrap items-center gap-3')}>
            <CreateAccountButton />
            <Button asChild size="lg" variant="ghost">
              <Link href="/pricing">See pricing</Link>
            </Button>
          </div>
          <p className={cn('mt-5 max-w-xl text-sm leading-6 text-muted-foreground')}>
            Free for your first {FREE_LINKS} links, with no card and no email address. The web app
            runs in your browser, so there’s nothing to install.
          </p>
          <LibraryFigure eager className={cn('mt-14')} />
        </div>
      </section>

      <Band
        label="Saving"
        title="Three ways to save a link"
        lede="Use whichever is closest to the link. They all save to the same account."
      >
        <ul className={cn('grid gap-x-10 gap-y-12 md:grid-cols-2')}>
          {/* The web app’s missing titles are said here and not left to be found:
              a pasted link is the first thing a visitor from a search will try. */}
          <li className={cn('border-t border-border pt-6 md:col-span-2')}>
            <h3 className={WAY_TITLE}>Paste it into the web app</h3>
            <p className={WAY_BODY}>
              Click Add link, paste the address, and click Save. A link you paste shows its address
              until you type a title. Browsers won’t let a web page fetch another site, so the
              page’s own title and image come from the mobile app, with its Link previews set to All
              links, or from opt-in server previews on {PLAN_LABELS.plus}.
            </p>
          </li>
          <li className={cn('border-t border-border pt-6')}>
            <h3 className={WAY_TITLE}>Save the tab you’re reading</h3>
            <p className={WAY_BODY}>
              Click the browser extension’s icon, then Save. It tries to take the title and preview
              image from the page you already have open. Get it for{' '}
              <StoreLink href={CHROME_WEB_STORE_URL}>Chrome</StoreLink>,{' '}
              <StoreLink href={EDGE_ADDONS_URL}>Edge</StoreLink>,{' '}
              <StoreLink href={FIREFOX_ADDONS_URL}>Firefox</StoreLink>, or{' '}
              <StoreLink href={APP_STORE_URL}>Safari on Mac</StoreLink>.
            </p>
            <Figure name="extension-save" />
          </li>
          <li className={cn('border-t border-border pt-6')}>
            <h3 className={WAY_TITLE}>Share it from another app</h3>
            <p className={WAY_BODY}>
              On a phone or tablet, tap Share and choose Bracemark. The link is saved straight away,
              and the app looks for its title and image the next time you open it. Get it for{' '}
              <StoreLink href={APP_STORE_URL}>iPhone and iPad</StoreLink> or{' '}
              <StoreLink href={PLAY_STORE_URL}>Android</StoreLink>.
            </p>
            <Figure name="share-screen" />
          </li>
        </ul>
      </Band>

      <Band
        label="Finding"
        title="Find a link again when you need it"
        lede={`Everything here is on the ${PLAN_LABELS.free} plan.`}
      >
        <ul className={cn('grid gap-x-10 gap-y-8 sm:grid-cols-2 lg:grid-cols-3')}>
          {FINDING.map(([name, body]) => (
            <li key={name} className={cn('border-t border-border pt-5')}>
              <h3 className={cn('text-base font-semibold')}>{name}</h3>
              <p className={cn('mt-2 text-body text-muted-foreground')}>{body}</p>
            </li>
          ))}
        </ul>
      </Band>

      <Band
        label="The trade"
        title="What it costs to build it this way"
        lede="We hold no key that opens your links, and that rules out some things other link savers do. These are the ones to know before you start."
      >
        <dl className={cn('divide-y divide-border border-y border-border')}>
          {COSTS.map(([term, detail]) => (
            <div key={term} className={cn('grid gap-x-10 gap-y-2 py-7 md:grid-cols-12')}>
              <dt className={cn('font-display text-lg font-semibold tracking-tight md:col-span-4')}>
                {term}
              </dt>
              <dd className={cn('max-w-2xl text-body text-muted-foreground md:col-span-8')}>
                {detail}
              </dd>
            </div>
          ))}
        </dl>
      </Band>

      <Band
        label="Start"
        title="Save your first link"
        lede={`Your first ${FREE_LINKS} links are free, for as long as you like. ${PLAN_LABELS.plus} is $${PLAN_USD_PER_YEAR.plus} a year for unlimited links.`}
      >
        <CreateAccountButton />
        <p className={cn('mt-6 max-w-2xl text-body text-muted-foreground')}>
          Want to look around first? Read{' '}
          <Link className={LINK} href="/docs/save-links">
            how to save links
          </Link>
          , the{' '}
          <Link className={LINK} href="/faq">
            FAQ
          </Link>
          , or{' '}
          <Link className={LINK} href="/about">
            who makes Bracemark
          </Link>
          .
        </p>
      </Band>
    </>
  );
}

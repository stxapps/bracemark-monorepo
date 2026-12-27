import { PLAN_LABELS } from '@stxapps/shared';
import { cn } from '@stxapps/web-ui/lib/utils';

// Shown on the landing page and on /link-saver, both inside a `max-w-6xl` band,
// which is the box `sizes` below describes. "This page" in the notes is the
// landing page, where the figure was first drawn.
//
// --- the one picture of the product ---------------------------------------
// There was no screenshot on any page of this site. The only depiction of a
// saved link was the hero panel, whose preview slot draws an identity tile
// rather than a cover — so the section headed "A private library is still a
// library" was proving a visual product with six lines of text, and a visitor
// who came to see what a library looks like filled the gap with the one visual
// we had given them.
//
// Not next/image: `images.unoptimized` is on for the static export, so the
// component would add a wrapper and a dependency and emit the same <img>.
// Explicit `width`/`height` reserve the box so the band below it doesn't jump.
//
// THE FRAME'S RATIO IS THE CAPTURE'S, exactly — `aspect-[25/19]` here and
// 1000x760 on the `library-list` scene in `e2e/shot/scenes.ts`, which is why
// `object-cover` has nothing to crop. That is a change from the card grid's
// 16:10, and it is the layout swap's real cost: the list is a TALL object where
// the grid was a wide one, and at 16:10 this capture held five rows, which reads
// as a to-do list rather than as a library. The two numbers have to move
// together — e2e/shot/web.ts counts its height off the row geometry
// (56 + 6*107 + 62) and this ratio follows it. A mismatch does not fail anything;
// it just silently starts cropping the bottom row somewhere ugly.
//
// Not `next-image-export-optimizer` either, which is the usual answer to that
// first sentence and was declined deliberately — the trade is argued in
// `tools/scripts/make-image-variants.sh`, which is what we do instead: generate
// `<stem>-<width>.webp` once per asset, by hand, and commit the files. Three of
// them and a `srcSet` is less machinery than a custom loader, a build step that
// writes into `public/`, and two more runtime dependencies, for a site with a
// handful of fixed pictures on it (this one, and the docs figures in
// content/figures.ts).
//
// HOW THIS ONE WAS MADE, and how to remake it: `e2e/shot/` — a Plus account
// seeded with twenty-six real, checked URLs and nothing else, which then turns on
// server extraction and lets the PRODUCT fetch every title and every cover before
// the frame is taken (`npm run shot:account`, then `npm run shot:web`; docs/e2e.md,
// _the published screenshots_).
// Nothing in the image is authored, which is the point: this band's argument is
// what the library looks like, and a hand-built mock of it is the same mistake as
// the hero's hand-typed ciphertext, one screen further down.
//
// WHICH LAYOUT IT PHOTOGRAPHS, and why it changed. The first version of this
// figure was the CARD grid, and both halves of the argument for the list are
// worth keeping. It is the DEFAULT (`_panes/main.tsx` falls back to
// `ListLayout`), so the grid was advertising a mode a visitor has to go and turn
// on. And twelve full-bleed covers were the loudest thing on a page that is
// achromatic except for one petrol accent — a stack of other companies' brand
// colours, in the one band that is supposed to be about OUR product — so the
// picture fought the page instead of sitting in it. The list draws the same
// covers at 64x40, which is enough to say "these are real pages" without the
// photographs taking the band over, and spends the rest of the frame on type and
// hairlines, which is the page's own material. `Card and list layouts` in
// LIBRARY below still names both, so the half not pictured is not hidden.
//
// The raw capture is 3000x2280; the three variants below come from
//
//   tools/scripts/make-image-variants.sh e2e/.artifacts/shot/library-list.png \
//     apps/bracemark-site/public/screenshots/library-list
const SCREENSHOT = {
  // What a browser loads if it ignores `srcSet`. The middle variant, not the
  // largest: an old browser without `srcSet` is not a browser to hand a 2200px
  // file to.
  src: '/screenshots/library-list-1600.webp',
  // The variant path without its `-<width>.webp` suffix, and the widths that
  // exist on disk. Both come from make-image-variants.sh, which names the width
  // in the file so a file and its `w` descriptor cannot drift apart.
  stem: '/screenshots/library-list',
  widths: [1100, 1600, 2200],
  // Width descriptors are only half the instruction. Without `sizes` the
  // browser assumes the image fills the viewport and over-fetches on every
  // phone; with it, the choice folds in layout width as well as pixel ratio,
  // which is the whole reason these are `w` descriptors and not `@1x`/`@2x`.
  // The values trace the figure's real box: the band's inner div is
  // `max-w-6xl` (1152px) inside `lg:px-8`, so 1088px is the cap, and below that
  // it is the viewport less that band's own gutter (`md:px-6` → 3rem total,
  // `px-4` → 2rem). Approximate is fine — the browser rounds up to the next
  // variant — which is why the `px-safe` insets are not modelled here.
  sizes: '(min-width: 1024px) 1088px, (min-width: 768px) calc(100vw - 3rem), calc(100vw - 2rem)',
  // A screen reader gets the same account of the product a sighted visitor does,
  // which means it has to describe THIS image rather than the band's argument:
  // one row per link, what each row carries, and the rail — the tags included,
  // since they are half of what the sidebar shows and the thing the band's own
  // list calls out.
  //
  // It has to be RE-READ whenever the picture is re-taken, and the layout swap is
  // the proof: this said "a grid of saved links, each with its preview image"
  // for as long as the file underneath it was a list, so AT was given a different
  // product from the one on screen. Nothing catches that — no lint rule, no type
  // error, no test — because the string and the bytes are checked by different
  // people at different times. docs/accessibility.md. The repo's README shows the
  // same file with a copy of this string, so re-read that one too.
  //
  // The nest is named for the same reason, and it is the re-read working: the
  // capture that added `Health` and `Shopping` also put one list UNDER another in
  // the rail (`Weekends > Lisbon`, e2e/shot/library.ts), and nested lists are
  // the first thing the Plus footnote under this band names. A sighted visitor can
  // see the indent; a clause is what hands the same fact to AT. Drop it the moment
  // the tree goes flat again.
  alt:
    'The list layout in Bracemark: saved links one per row, each with a small preview image, ' +
    'its title, its site, and its tags, beside a sidebar of lists — one nested under another — ' +
    'and tags.',
  // The caption has to cover the picture ABOVE it, and an earlier one did not: it
  // said previews come from the device that saved the link, full stop, over
  // covers that were fetched by our server. Both halves are true of the product
  // and only one was true of the photograph — and this is a page that asks to be
  // checked, so a caption naming the path the image did NOT take is the kind of
  // small false note that costs more than the fact it hides. The Plus footnote
  // under the grid below already carries the same split.
  //
  // It once read "The list layout, the default", to say the one thing the picture
  // cannot say about itself (`main.tsx` resolves `LAYOUTS[linksLayout] ?? ListLayout`).
  // Measured, that clause cost more than it bought: at the `max-w-2xl` cap it put
  // the sentence 14px over one line, so it wrapped with `on Plus.` alone under a
  // 100%-full first line. There is no phrasing that keeps the word and fits — "The
  // default list layout" lands at 648px + a 32px `Plus.`, worse. Any future edit
  // here is subject to the same budget: 672px at `text-sm`, which this sentence
  // fills to 634px. Adding a clause re-opens the widow the wrapper below guards.
  //
  // "Your own devices", not "the device that saved the link": the save-scoped
  // phrasing was the shorter fact and not the true one — a phone whose Link
  // previews setting covers all links fetches pages for links it never saved
  // (docs/link-extraction.md, _expo drains in the foreground_). It is also two
  // characters shorter than the line it replaces, so the width budget above is
  // untouched.
  caption:
    'The list layout. Previews come from your own devices — or from ' +
    `our server, on ${PLAN_LABELS.plus}.`,
};

// Undefined rather than an empty string while `widths` is empty, so the
// placeholder ships a plain <img> instead of an `srcSet=""` the browser has to
// parse and discard.
const SCREENSHOT_SRCSET =
  SCREENSHOT.widths.map((w) => `${SCREENSHOT.stem}-${w}.webp ${w}w`).join(', ') || undefined;

/** The library, photographed: the picture, its alt text, and its caption. */
export function LibraryFigure({
  eager = false,
  className,
}: {
  eager?: boolean;
  className?: string;
}) {
  return (
    <figure className={cn(className)}>
      <div className={cn('overflow-hidden rounded-2xl border border-border bg-card shadow-sm')}>
        {/* Lazy by default: on the landing page this sits several screens down
            and is not the LCP element, so the bytes are better spent after
            first paint. /link-saver shows it right under its opening and passes
            `eager`. `width`/`height` stay as the ratio hint beside
            `aspect-25/19` and describe the shape, not any one variant. */}
        <img
          src={SCREENSHOT.src}
          srcSet={SCREENSHOT_SRCSET}
          sizes={SCREENSHOT_SRCSET ? SCREENSHOT.sizes : undefined}
          alt={SCREENSHOT.alt}
          width={1000}
          height={760}
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
          className={cn('block aspect-25/19 w-full object-cover object-top')}
        />
      </div>
      {/* Not `.eyebrow`, despite being the small mono-ish line under a
          figure. An eyebrow is uppercase at 0.18em tracking because it is a
          two-word LABEL naming a band; a full sentence set that way is hard
          to read and shouts. This matches the band's other secondary line —
          the Plus footnote below the grid — which is what it is.

          `text-balance` and NOT on that footnote, which is the one thing
          here the two do not share. It is INERT at the desktop cap and kept
          for the narrow widths, so read it as a below-`sm` guard: the caption
          was shortened to fit `max-w-2xl` (672px) at `text-sm` on one line —
          634px, with 38px to spare — and balancing does nothing to a single
          line. Below that the same sentence orphans `Plus.` twice over, which
          is what this holds off. Measured, unbalanced: a 32px `Plus.` from
          ~690px down to ~650px of viewport and a 53px `on Plus.` to ~630px
          (tablet portrait, half-screen desktop), then again as a 32px third
          line at or under 365px — which is 360dp, the standard Android
          viewport. Balanced those read 308 + 322, and 201/201/225 on the
          phone. A widow that short reads as a rendering fault rather than as
          a line break, and it lands directly under the picture the band is
          arguing from. The footnote wraps with a full clause on its second
          line already and would gain nothing. It is the same instrument the
          band titles and the `dt` terms use, and it degrades to plain
          wrapping where it is unsupported.

          Scoped by the LINE COUNT, not by taste: browsers cap balancing at a
          handful of lines (Chrome stops at six), so this holds at every width
          the caption is read. Re-measure it if the sentence changes — a
          longer one wraps on the desktop cap too, where balance stops being
          free and starts setting two half-empty lines under a wide figure. */}
      <figcaption
        className={cn('mt-4 max-w-2xl text-sm leading-6 text-balance text-muted-foreground')}
      >
        {SCREENSHOT.caption}
      </figcaption>
    </figure>
  );
}

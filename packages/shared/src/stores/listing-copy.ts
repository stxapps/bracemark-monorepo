// The words every public listing says about Bracemark, and the character budget
// each store gives them. Sibling of listings.ts, which holds the URLs those
// listings live at — same argument for being here, one level up: the copy has to
// agree with itself across five consoles and three repos-worth of surfaces, and
// nothing enforces that agreement except keeping it in one file.
//
// The BRAND lines, COMPANY and SOURCE are NOT here — they are in ../brand/brand.ts.
// They are read by Settings → About, the marketing site and the app chrome, and a
// store listing is only one of their consumers; they sat in this file (under a
// folder named `stores/`) for longer than that was true.
//
// This module has TWO kinds of export and they are used completely differently:
//
//   - IMPORTED BY CODE. `BROWSER_EXTENSION_LISTING` is read at build time by the
//     browser extension's wxt.config.ts, which writes it into manifest.json. If it
//     drifts, it drifts silently and ships.
//   - PASTED BY A HUMAN, once per submission, into App Store Connect and the Play
//     Console. Nothing imports them. They live here anyway because they are the
//     same product argument as the strings above, and the failure mode is real:
//     the browser extension manifest carried Brace.to v1's "technology that
//     empowers you to truly own your account and data" through the entire rename
//     because no one had a reason to open that file.
//
// THE COPY RULE, inherited from apps/bracemark-site/src/app/page.tsx: only promise
// what ships. Page copies and AI are planned, not shipped, so neither appears here.
// Read mode and screenshots SHIP — on desktop: the browser extension takes both, the
// web app reads them and keeps read mode through the link-extraction service, and the
// mobile apps read them and keep read mode (from a Safari share on iOS, and from a
// link's capture screen) but take no screenshot yet (docs/link-extraction-keep.md).
// They are a Plus feature (`keptCopies`). The two long descriptions and one
// screenshot caption name READ MODE, each with its scope — "with Plus", and the
// screenshot only in BROWSER_EXTENSION_FULL_DESCRIPTION, the one listing whose
// product takes one. The mobile listings must not promise a screenshot the app
// cannot take, which is why FULL_DESCRIPTION's line is read mode alone. The short
// fields still name neither: there is no room to state the scope in them.
//
// ITS SIBLING, AND THE ONE THAT BIT: no claim about the server may read as
// EXHAUSTIVE unless it is. "Our servers hold a path, a size, and bytes we have no
// key for" was true of the LIBRARY and false as a sentence about the servers,
// which is how it was written — the same host holds a username, a public key,
// sessions and a subscription row in the clear (apps/bracemark-api/wrangler.jsonc),
// and `bracemark-extractor` is handed a plaintext URL by construction when the
// opt-in setting is on. Both strings below now scope the claim ("of your library")
// and name what is readable, which is the phrasing /privacy and the landing page
// already use. The failure mode is worth restating because it is invisible here in
// a way it is nowhere else: this copy is pasted into a console, so a store
// description cannot be corrected without shipping a build through review.
//
// NO NUMBERS, deliberately — no free-plan cap, no price, no trial length. The site
// reads those from `iap/plans` so they cannot go stale, but a store description
// can only be changed by shipping a build through review, so an interpolated
// number would be correct in the repo and wrong on the storefront for as long as
// review takes. The App Store's promotional text is the field for numbers: Apple
// lets it change WITHOUT a review, which is exactly why it is separate from the
// description.

import { BRAND, SOURCE } from '../brand/brand';
import { PLAN_LABELS } from '../iap/plans';

// --- what the stores allow ---------------------------------------------------
// Every limit below is a SILENT constraint until submission day, when a 31-character
// subtitle is rejected by a console months after someone wrote it. listing-copy.spec.ts
// asserts every string in this file against its budget, so the failure lands in
// `npx nx test @stxapps/shared` instead.
//
// Re-verify in the consoles at submission — Apple in particular moves these.
//
// `indexed` records whether a field feeds the store's SEARCH, because it decides
// where the keywords go and the two stores disagree completely:
//   - Apple indexes name + subtitle + the keyword field, and NOT the description.
//   - Google indexes title + short description + full description, and has no
//     keyword field at all.
// That is why FULL_DESCRIPTION carries its search terms in ordinary prose (Google
// reads it) while APP_STORE.keywords exists as a bare comma list (Apple reads it,
// no human ever does).
export const STORE_LIMITS = {
  appStore: { name: 30, subtitle: 30, keywords: 100, promotionalText: 170, description: 4000 },
  /** A subscription's localization, and its group's. Neither is indexed. */
  appStoreSubscription: { groupDisplayName: 30, displayName: 30, description: 45 },
  /** A subscription's listing. Play has no group; `benefits` is a count, the rest characters. */
  playSubscription: { name: 55, description: 80, benefit: 40, benefits: 4 },
  play: { title: 30, shortDescription: 80, fullDescription: 4000 },
  /**
   * One manifest serves every browser, so each budget is the smallest of them. The
   * description's is Safari's: App Store Connect refuses an upload whose Safari web
   * extension says more than 112 characters (error 90849, met on the first Mac upload,
   * 2026-11-27). Chrome's 132 was the floor before it.
   */
  browserExtension: { name: 45, description: 112 },
  /** The dashboard's Store listing tab. Title and summary come from the manifest. */
  chromeWebStore: { description: 16000 },
  firefoxAddons: { summary: 250 },
  /**
   * Partner Center's Store listings page. Name and short description come from the
   * manifest, as on the Web Store. Description is a paste, and it has a FLOOR as
   * well as a ceiling. Search terms: at most seven, each at most thirty
   * characters, and twenty-one words across all of them. Checked 2026-11-25.
   */
  edgeAddons: {
    descriptionMin: 250,
    description: 10000,
    searchTerms: 7,
    searchTerm: 30,
    searchTermWords: 21,
  },
  /**
   * ⚠ THE ONE LIMIT NO CONSOLE ENFORCES. A screenshot caption is drawn INTO the
   * picture, so nothing rejects a long one — it just sets smaller, wraps to three
   * lines, and eats the room the product was going to have. 40 is where a line
   * still holds at the size a store carousel renders it, and the canvas that draws
   * these asserts on the space it has left rather than trusting this number.
   */
  screenshotCaption: { caption: 40 },
} as const;

// --- the App Store -----------------------------------------------------------
//
// `name` is the LISTING name in App Store Connect. It is NOT the same string as
// `name` in apps/bracemark-expo/app.config.ts, which is the home-screen label and
// should stay the bare word "Bracemark" — a home screen has no room for a
// descriptor and no search to be found by. Wiring the two together looks like
// tidying and would put "Bracemark: Bookmark Manager" under the icon on every
// device. Same trap on the Play side with `android.package`'s app label.
//
// Shipping the bare word "Bracemark" as the listing name instead would be the
// bigger mistake: it spends 21 of 30 indexed characters on a brand nobody is
// searching for yet.
export const APP_STORE = {
  name: 'Bracemark: Bookmark Manager',

  /**
   * The name carries the category phrase whole, "bookmark manager", so this field
   * doesn't repeat it: it says the mechanism, which is what tells this listing
   * apart from every other one named for the category. It is the brand line, and
   * the first screenshot's caption (SCREENSHOT_CAPTIONS.onlyYou) is the same
   * string. If the name ever drops the category phrase, this field has to carry it.
   * The macOS listing shows both: the two platforms share one record.
   */
  subtitle: BRAND.subtitle,

  /**
   * Apple's keyword field — invisible to users, pure search index. Comma-separated
   * with NO spaces (a space is an indexed character), singular forms only, and
   * never a word already in `name` or `subtitle`: Apple indexes those separately,
   * so "bookmark", "manager", "link", "encrypted" and "device" here would be
   * wasted budget. "private" is here because the name no longer says it. "saver"
   * sits beside "save" because Apple doesn't match one to the other, and "link
   * saver" is a search of its own.
   *
   * "tag" and "list" name what ships, in the app's own words. "folder" is the word
   * someone coming from browser bookmarks types for a list. It is barred as a
   * synonym in prose (docs/brand-assets.md, _terminology_), but this field is not
   * prose, for the reason that page gives for keeping `zero,knowledge` here: a
   * search term matches a query and makes no claim. 99 of 100 bytes; adding a
   * term now means dropping one.
   *
   * No competitor names. "pocket", "raindrop" and "pinboard" are the obvious
   * additions and all three are trademarks — Apple rejects the build for it
   * (guideline 2.3.7) rather than just dropping the term.
   */
  keywords:
    'private,zero,knowledge,e2ee,secure,vault,later,save,saver,url,tab,offline,sync,read,tag,list,folder',

  /**
   * The one field Apple lets us change without a review, which makes it the only
   * safe home for anything time-bound — a price, a trial length, a launch note.
   * Shown above the description, and not indexed.
   */
  promotionalText:
    'Pick a username, save the password we generate for you, and save your first link a minute later. No email address, because the account has nowhere to put one.',
} as const;

// --- App Store subscriptions -------------------------------------------------
//
// Pasted into App Store Connect → Monetization → Subscriptions: the group's
// localization and each product's. The display name is what the purchase sheet
// and iOS Settings → Subscriptions call the thing being paid for; the description
// shows under it in the listing's In-App Purchases row. Only products on sale are
// here (AVAILABLE_PAID_PLANS) — Pro gets its line the day it gets its product.
//
// The description is the upgrade card squeezed into 45 characters, so it follows
// PLAN_CARD_COPY.plus rather than inventing a pitch: the INCREMENT over Free, only
// what ships, and no number — the trial and the price are the store's own fields,
// rendered by the sheet beside this line, and a typed one would drift. The three
// kept are the ones a stranger can check on the first day: the cap goes, lists
// nest, the app locks. Previews and the search editor did not fit, and "Server
// link previews" would also be untrue on the device reading it (web app only).
// Changing it resubmits the product for review, same as the description above.
export const APP_STORE_SUBSCRIPTION = {
  groupDisplayName: BRAND.name,
  plus: {
    displayName: `${BRAND.name} ${PLAN_LABELS.plus}`,
    description: 'Unlimited links, nested lists, and app lock',
  },
} as const;

// --- Play subscriptions ------------------------------------------------------
//
// Pasted into Play Console → Monetize with Play → Subscriptions, on the
// subscription itself (not its base plan or offer). Play has no subscription
// group, so there is no group line. Same rules as the App Store entry above:
// only what ships, no number (Play renders the price and the trial beside it),
// and the display name is the same string.
//
// The benefits are PLAN_CARD_COPY.plus's features, verbatim — the spec holds
// them to that — minus "Server link previews in the web app", dropped for the
// App Store's reason: it is untrue on the device reading it. Four is Play's cap
// and what is left fits it exactly.
//
// The description does the one job the benefits can't: it names the plan below.
// The card's list is an INCREMENT (see PLAN_CARD_COPY), and the settings sections
// prepend 'Everything in Free' for exactly that reason; four bullets alone would
// read to an Android buyer as the whole of what they are paying for.
export const PLAY_SUBSCRIPTION = {
  plus: {
    name: APP_STORE_SUBSCRIPTION.plus.displayName,
    description: `Everything in ${PLAN_LABELS.free}, plus unlimited links, nested lists, and app lock`,
    benefits: [
      'Unlimited saved links',
      'Nested lists',
      'App lock & hidden lists',
      'Search editor — fields, lists, and tags',
    ],
  },
} as const;

// --- Google Play -------------------------------------------------------------
export const PLAY = {
  /**
   * Its own string, not APP_STORE.name. Google indexes both descriptions and they
   * already say "bookmark manager", so the title is free to say something else.
   * Apple indexes neither, which is why the phrase has to be in the name there.
   */
  title: 'Bracemark: Private Bookmarks',

  /** Indexed, and the only copy most visitors read. */
  shortDescription: 'A bookmark manager that encrypts links on your device before they ever sync.',

  /**
   * Store settings → Manage tags. Picked from Google's fixed list, not typed — so
   * these must match the picker's wording exactly — and capped at five. Not
   * indexed as text, but they decide where the app is browsed AND the peer group
   * the Console benchmarks our ratings and vitals against, so a wrong tag is worse
   * than an empty slot. That is why only three of the five are used.
   *
   * The list has no bookmark, read-later or save tag (checked at submission). The
   * near miss is "Password manager": it matches "encrypted" and "vault", and it is
   * a product claim we do not make and a peer group we would be ranked against.
   */
  tags: ['Productivity', 'Privacy & security', 'Tools'],
} as const;

// --- the long description, for both stores -----------------------------------
//
// ONE description, not two. Apple does not index it and Google does, so the
// temptation is a keyword-tuned Play variant — but two long descriptions is two
// things to keep true, and the accuracy of this text is load-bearing for a product
// whose entire claim is that it does not lie about what the server holds. Written
// to carry its search terms in ordinary prose instead.
//
// DO NOT name other mobile platforms here. "on iPhone, iPad and Android" is the
// natural line to add and Apple rejects it (guideline 2.3.10, metadata referencing
// other mobile platforms). Browsers are fine — "Chrome, Edge, Firefox, and Safari on
// Mac" below is not a mobile platform reference.
//
// "Browser extension", never bare "extension" (docs/architecture.md — _naming_):
// bracemark-expo ships an iOS share extension, which is a different thing. The
// distinction matters more here than anywhere, because a store listing is read by
// people who have no idea either exists.
//
// THE CLOSING TWO LINES ARE NOT DECORATION. App Review 3.1.2 wants a Terms of Use
// link in the listing's metadata for any app selling an auto-renewable
// subscription, and with no custom EULA set in App Store Connect the description
// is the only field that carries it. Nothing here catches their removal — no
// spec, no console check — and the failure is a rejection on submission day. They
// stay in the shared text because Play sells the same subscription and they are
// as true there.
export const FULL_DESCRIPTION = `Bracemark is a bookmark manager that cannot read your bookmarks.

Save anything worth coming back to — articles, docs, threads, products, videos — and read it later on any device.

Every link you save is encrypted on your device before it syncs: the address, the title, the tags, the list you filed it in. Your key is unlocked by your password, on your device, and never leaves it. Of your library, our servers hold a path, a size, a timestamp, and bytes we have no key to open; the account around it — your username, your public key, your sessions, and your plan — is what we can read.

That is not a privacy policy. It is the architecture. We cannot look, so we cannot be asked to.

SAVING A LINK
• Share into Bracemark from any app — a browser, a podcast player, a social app
• Save the tab you’re reading with the browser extension on Chrome, Edge, Firefox, and Safari on Mac
• Paste a URL into the web app
• Import a browser bookmarks export, a CSV, or a plain list of URLs

FINDING IT AGAIN
• Lists and tags, so a link is where you would look for it
• Pins for the handful you are working from right now
• Search across titles, addresses, and hosts, instantly, on your device
• Card or list layouts, and which details each link shows — the same on every device, or set per device
• Previews with titles and images, from the browser extension, the mobile app, or server previews, an opt-in
• The whole library lives on the device, so it opens and searches offline
• With ${PLAN_LABELS.plus}, keep a read-mode copy of a page — its text, and its images if you choose — to read after the page changes or disappears

YOURS TO LEAVE WITH
• Full export in open formats, on every plan, forever
• No ads, no trackers, and no analytics in the app — the only outside code it loads runs the checkout
• No email address required — just a username

WHAT IT COSTS TO BUILD IT THIS WAY
We hold no key, so there is no password reset. A recovery code is your second door, and saving it is genuinely on you. Search runs on your device rather than ours. There are no shared or public lists.

Bracemark is paid for by subscriptions. There is no advertising, no data to sell, and no investor waiting for us to change that.

Terms of Service: https://bracemark.com/terms
Privacy Policy: https://bracemark.com/privacy`;

// --- the browser extension ---------------------------------------------------
//
// These two are IMPORTED, not pasted: wxt.config.ts writes them into manifest.json,
// and both stores read the listing's title and summary straight out of the manifest.
// Editing the listing therefore means editing this file and shipping a build.
//
// Sold on the gesture rather than the architecture. Someone browsing the Web Store
// has already decided they want to save tabs; what they are choosing between is how
// many clicks it takes.
//
// Which is why the number has to be the real one. This said "in one click" and the
// extension has never had a one-click path: the toolbar action opens the popup and
// `entrypoints/popup/Editor.tsx` requires an explicit Save, with no `commands`,
// `contextMenus` or `action.onClicked` shortcut past it. Nothing here could catch
// that — the budget spec measures length, not truth, and this file cannot see
// bracemark-extension — and it is the single easiest claim we make to falsify,
// since the reader disproves it on their own toolbar the minute after installing.
// Two is still a good number to be sold on. Walk the popup before changing it back.
//
// The name is its own string, not APP_STORE.name: each store's search is its own,
// and a name tuned for Apple's would otherwise ship to three browser stores in the
// next build's manifest without anyone choosing it.
export const BROWSER_EXTENSION_LISTING = {
  name: 'Bracemark: Private Bookmarks',
  description:
    'Save the tab you’re reading in two clicks. Bracemark encrypts every link in your browser before it syncs.',
} as const;

// The browser extension's long description. It is PASTED into the Chrome Web Store
// dashboard's Store listing tab, and as it is into Edge Partner Center's Store
// listings → Description (EDGE_ADDONS, below). Not FULL_DESCRIPTION, and that is not the "two
// long descriptions" the note above it refuses: that note is about tuning one
// product's text per store, and this is a different product. FULL_DESCRIPTION
// sells the mobile app, and most of it is untrue on this listing — sharing in
// from any app is the share sheet, and search, pins, layouts and import live in
// the web app and the mobile app, not in a popup that saves the current tab.
// "Only promise what ships" means what ships IN THIS ITEM.
//
// So it describes the popup (`entrypoints/popup/`) and points at the web app for
// the rest. Walk it again when the popup gains or loses a feature — the same
// instruction as the "two clicks" note above, for the same reason: the reader
// checks it on their own toolbar a minute after installing.
//
// The permission line is a claim about `wxt.config.ts`: `activeTab`, and no host
// permission but the api's. Adding a `<all_urls>`-style host permission makes it
// false AND puts Chrome's warning, quoted here, on the install dialog. Edge is
// built on Chromium and uses the same warning text, so the line is true there too.
// Re-check that on Edge's install dialog if the line ever changes.
export const BROWSER_EXTENSION_FULL_DESCRIPTION = `Bracemark is a bookmark manager that cannot read your bookmarks. This browser extension saves the tab you’re reading into it.

Click the Bracemark button, choose a list, add tags or a note if you like, and click Save. The link is encrypted in your browser before it syncs: the address, the title, the tags, the note, the list you filed it in. Your key is unlocked by your password, on your device, and never leaves it. Of your library, our servers hold a path, a size, a timestamp, and bytes we have no key to open; the account around it — your username, your public key, your sessions, and your plan — is what we can read.

WHAT THE BROWSER EXTENSION DOES
• Saves the tab you’re on in two clicks
• Files it into your lists and tags, the same ones you use everywhere else in Bracemark
• Picks up the page’s title and image from the tab itself
• Shows when it last synced, and what is still waiting to
• With ${PLAN_LABELS.plus}, keeps a copy of the page as you save it — its article in read mode, and a screenshot of what’s on screen if you ask for one

WHAT IT ASKS FOR
• Access to a tab only when you click the button on it — never “Read and change all your data on all websites”
• No ads, no trackers, no analytics code

WHERE YOUR LINKS GO
Everything you save turns up in the Bracemark web app, on any device you sign in on — where you search, pin, import, and export it. You read the copies you keep there too. Export is in open formats, on every plan.

YOU’LL NEED AN ACCOUNT
Sign in with your Bracemark username and password. No account yet? The browser extension opens the web app to create one, and no email address is needed.

WHAT IT COSTS TO BUILD IT THIS WAY
We hold no key, so there is no password reset. A recovery code is your second way in, and saving it is on you.

Bracemark is paid for by subscriptions. There is no advertising, no data to sell, and no investor waiting for us to change that.`;

// --- the Mac App Store -------------------------------------------------------
//
// The macOS platform of the App Store record APP_STORE describes: apps/bracemark-macos,
// which carries the browser extension's Safari build. Name and subtitle are the
// record's, shared with iOS, so only the per-platform fields are here. Pasted into
// App Store Connect → the macOS version → its en-US localization.
//
// Not BROWSER_EXTENSION_FULL_DESCRIPTION, for two reasons that are claims about the
// Mac app. It quotes CHROME's install warning, which Safari never shows; Safari
// instead asks once to let the browser extension reach the api host
// (docs/browser-extension.md, _asking for the api host_). And it sells a Plus
// feature and the subscriptions, while the Mac app sells nothing and may not point
// at a purchase anywhere else (docs/browser-extension.md, _no purchase calls to
// action in Safari_) — the listing keeps the same silence as the app. What the copy
// promises is what a FREE account gets in Safari, because that is what a reviewer
// and a stranger installing it will see. The closing links are FULL_DESCRIPTION's,
// for the same 3.1.2 reason: the record sells subscriptions, even though this
// platform does not, and they point at terms rather than at a purchase.
export const MAC_APP_STORE = {
  /**
   * The search terms a Mac shopper types for this: "safari" and "extension" lead,
   * and the rest is APP_STORE.keywords' list less what no longer fits. Same rules —
   * no spaces, no word from the shared name or subtitle, no competitor. "extension"
   * is a search term here, not prose, which is why the bare-word rule lets it pass.
   * "later" is not here because "read" isn't: it is only half of a search.
   */
  keywords:
    'safari,extension,toolbar,private,zero,knowledge,e2ee,secure,vault,save,saver,url,tab,sync,tag,list',

  promotionalText:
    'Click the Bracemark button in Safari to save the tab you’re reading. It is encrypted on your Mac before it syncs, with a key your password unlocks.',

  description: `Bracemark is a bookmark manager that cannot read your bookmarks. This Mac app adds the Bracemark browser extension to Safari, and the browser extension saves the tab you’re reading into it.

Open the app once and turn Bracemark on in Safari’s settings. Then click the Bracemark button in Safari’s toolbar, choose a list, add tags or a note if you like, and click Save. The link is encrypted in Safari before it syncs: the address, the title, the tags, the note, the list you filed it in. Your key is unlocked by your password, on your Mac, and never leaves it. Of your library, our servers hold a path, a size, a timestamp, and bytes we have no key to open; the account around it — your username, your public key, your sessions, and your plan — is what we can read.

WHAT THE BROWSER EXTENSION DOES
• Saves the tab you’re on in two clicks
• Files it into your lists and tags, the same ones you use everywhere else in Bracemark
• Picks up the page’s title and image from the tab itself
• Shows when it last synced, and what is still waiting to

WHAT IT ASKS FOR
• Access to a tab only when you click the button on it, never to every website you visit
• Permission to connect to Bracemark’s server, which Safari asks you for once
• No ads, no trackers, no analytics code

WHERE YOUR LINKS GO
Everything you save turns up in the Bracemark web app, on any device you sign in on — where you search, pin, import, and export it. Export is in open formats.

YOU’LL NEED AN ACCOUNT
Sign in with your Bracemark username and password. No account yet? The browser extension opens the web app to create one, and no email address is needed.

WHAT IT COSTS TO BUILD IT THIS WAY
We hold no key, so there is no password reset. A recovery code is your second way in, and saving it is on you.

Terms of Service: https://bracemark.com/terms
Privacy Policy: https://bracemark.com/privacy`,
} as const;

// --- the store screenshots ---------------------------------------------------
//
// One line per published screenshot, drawn INTO the picture by the compositor.
// They are here, and not beside the pictures, for the reason the whole file
// exists: a caption is a user-facing claim, and a claim typed next to the art
// would be the one piece of public copy in the product that nothing reviews —
// no budget spec, no bare-"extension" rule, no banned-claim list. Everything in
// this module gets all three by being in it.
//
// WHAT IS NOT HERE, deliberately: WHICH caption goes on WHICH screen, and in what
// order they appear in a listing. That is the listing strategy, it changes without
// the copy changing, and it belongs with the compositor's catalog rather than in
// the public repo. What this file owns is the sentences themselves.
//
// The keys are slugs rather than positions for the same reason — `chrome-2` would
// bake an order into the public half, and re-ordering a carousel would then be a
// two-repo change that also invalidates a stamp.
//
// Each names what the SURFACE under it does, in the mechanical voice
// (docs/brand-assets.md, _the voice_) — a fact about the machine, not a mood.
// "Private by design" and friends are the failure mode: a claim about intent,
// spent over a picture that could have carried a claim about the software.
export const SCREENSHOT_CAPTIONS = {
  /** The filled mobile links screen: the product's core encryption mechanism. */
  onlyYou: BRAND.subtitle,
  /** The mobile share sheet over the app that supplied the link. */
  saveFromAnyApp: 'Save from any app',
  /** The mobile links screen with a committed basic search and the keyboard away. */
  searchOnDevice: 'Search titles and addresses on-device',
  /** The mobile links drawer with both its Lists and Tags sections expanded. */
  listsAndTags: 'Put links in lists and add tags',
  /** The popup open on a page, list and tags chosen, Save unpressed. */
  saveTab: 'Save the tab you’re reading',
  /**
   * The receipt: the page still on screen, its corner turned down, its list
   * named. NOT "…with tags" — that line was written for the editor beside it,
   * and this screen shows the list only.
   */
  intoAList: 'Filed into the list you chose',
  /**
   * The sync panel. "before it syncs", never "before it leaves your browser" —
   * `bracemark-extractor` is handed a plaintext URL by construction when the
   * opt-in is on, and the spec beside this file bars the other spelling by name.
   */
  encrypted: 'Encrypted here, before it syncs',
  /**
   * bracemark-web's links page — where the tab you just saved turns up.
   *
   * NOT "Your library, on every device", which is what this said first.
   * `docs/brand-assets.md`, _the two nouns_: the collection gets no noun, and
   * "library" is serviceable as a mass noun in PROSE ("bring the library you
   * already have") and barred as a LABEL, on the same ground as "vault". A
   * caption is a label — it names the thing in the picture — so the container
   * word had to go. What replaces it is the object noun the whole app already
   * uses, which is also what the picture shows: rows of links.
   */
  everyLink: 'Every link, on every device',
  /**
   * bracemark-web beside the mobile app, both on the same list. The picture IS
   * the sync and shows the devices, so the line says the half of it a picture
   * cannot: what happened first, and to what. It is FULL_DESCRIPTION's own
   * sentence at caption length.
   *
   * NOT "Encrypted, then synced to every device", which is what this said
   * first. It has no object, and a caption is also read alone — as one frame,
   * or as its own sentence in a text alternative — where a reader supplies the
   * widest one. That is "your data is encrypted" with even the noun gone
   * (docs/brand-assets.md, _terminology_: name the object). "then synced" was
   * also the only spelling of the order that is not "before it syncs".
   *
   * And not "Every link, encrypted, on every device": that reads as links HELD
   * encrypted on each device, and the boundary is the upload — encrypt before
   * PUT, decrypt after GET (docs/local-first-sync.md, _layer 2_).
   */
  encryptedBeforeSync: 'Every link is encrypted before it syncs',
  /**
   * The same pair with a search committed on both. `searchOnDevice` says WHAT is
   * searched; this says the consequence that makes it this product's — a server
   * that cannot read your links cannot search them either, so the search runs
   * where the plaintext is. FULL_DESCRIPTION states the same fact as a cost
   * ("Search runs on your device rather than ours"); here it is the feature.
   */
  searchNotOurs: 'Search runs on your device, not ours',
  /**
   * A read-mode copy, opened: bracemark-web's reader in the browser extension's
   * set, the mobile app's reader in the mobile sets. The button's own words
   * (docs/brand-assets.md, _terminology_: "a read-mode copy", the hyphen before
   * the noun), so the caption and the control a reader then looks for agree.
   *
   * NOT "…to read offline": "offline copies" is on the same row's barred list —
   * an availability nothing guarantees. And no "with Plus" — forty characters
   * have no room for the scope, so the long descriptions carry it, and this line
   * names only what every Plus account's copy is. It says nothing about a
   * screenshot, so it is true over the mobile reader too.
   */
  readModeCopy: 'Keep a read-mode copy of the page',
} as const;

// --- the PWA install dialog --------------------------------------------------
//
// ⚠ Chrome's richer install UI needs a description ALONGSIDE the screenshots. With
// no `description` in the manifest it falls back to the plain install prompt and
// the screenshots are never shown — a silent failure of exactly the shape this
// file exists for, since the pictures are committed, correct, and simply never
// rendered.
//
// It is the same job as Play's short description — the one line a person reads
// while deciding to install — so it is the same string rather than a second one to
// keep true. It gets its own name because bracemark-web's manifest reading a
// constant called `PLAY.shortDescription` would be a lie about which surface it
// serves, and because the day the two need to diverge, this is the seam.
//
// COPIED, not imported, and that is the one difference from
// BROWSER_EXTENSION_LISTING above: `apps/bracemark-web/src/app/manifest.json` is a
// static file Next serves verbatim, so the string is duplicated there. What closes
// the gap is `npm run check:assets`, which fails when the manifest and this
// constant disagree — the same treatment the cards' `.alt.txt` sidecars get, for
// the same reason (a claim in a file nobody opens).
export const PWA_INSTALL_DESCRIPTION = PLAY.shortDescription;

/**
 * Firefox Add-ons takes a longer summary than the Chrome Web Store, and AMO lets
 * it be set on the listing rather than in the manifest — so this is a paste field,
 * and the manifest keeps the shorter string above for both browsers.
 *
 * "Save a tab", where the manifest says "the tab you’re reading": the budget is
 * 250 and the inventory at the end is not the place to find the characters. It
 * read "a path, a size, and bytes" — two of the three readable fields — and the
 * timestamp it was missing costs thirteen. Every other clause here is a mechanism
 * or the number of clicks; "you’re reading" was the one that was neither.
 */
export const FIREFOX_ADDONS_SUMMARY = `${BRAND.tagline}. Save a tab in two clicks, encrypted in your browser with a key your password unlocks before it syncs. Of your library we hold a path, a size, a timestamp, and bytes we have no key to open.`;

// --- the browser extension on Microsoft Edge Add-ons -------------------------
//
// Edge takes the Chrome package unchanged (docs/browser-extension.md, _releasing
// to the stores_). Partner Center reads the listing's name and short description
// from its manifest, so those are BROWSER_EXTENSION_LISTING, as on the Web Store.
// Its Description field is BROWSER_EXTENSION_FULL_DESCRIPTION, pasted as it is,
// because this is the same product on the same engine. It is NOT re-exported here
// as `EDGE_ADDONS.description`. One string means one place to keep true, and the
// spec counts the strings that carry the holdings sentence. A copy would be
// counted as a fourth.
//
// What is left is what only Edge asks for. The privacy answers are a separate
// export because the Web Store asks the same questions.
export const EDGE_ADDONS = {
  /**
   * Store listings → Search terms. No user ever sees these. They are phrases a
   * person types, each one a query, so the word budget goes on whole searches
   * rather than on lone words. `zero-knowledge` is here for the reason
   * APP_STORE.keywords keeps it, and docs/brand-assets.md exempts both: a search
   * term matches a query and makes no claim. In prose it stays barred. No
   * competitor marks, for the reason given at APP_STORE.keywords.
   */
  searchTerms: [
    'bookmark manager',
    'encrypted bookmarks',
    'read later',
    'save tabs',
    'reading list',
    'end-to-end encrypted',
    'zero-knowledge',
  ],

  /**
   * The Submit page's Notes for certification, read only by the reviewer. Partner
   * Center wants them with EVERY submission and starts the box empty each time.
   * Don't copy the source below, which has placeholders in it:
   * docs/browser-extension.md, _releasing to the stores_, has the command that
   * copies the finished text. It says how to get an account, because the browser extension does
   * nothing without one. It also says which features need a paid plan, so a
   * reviewer on the free plan doesn't report them as broken. No version number:
   * the same notes go with every submission.
   */
  certificationNotes: `No test account is needed. Creating one takes about a minute at https://app.bracemark.com: choose a username and a password. No email address is asked for. Then click the Bracemark button in the toolbar, sign in, and save any tab. The saved link turns up in the web app. Keeping a read-mode copy or a screenshot of a page needs ${PLAN_LABELS.plus}. Everything else works on the ${PLAN_LABELS.free} plan. This is the same package the Chrome Web Store serves at this version. The source code is public: ${SOURCE.url}`,
} as const;

// The browser extension's privacy answers. They are PASTED into two places that
// ask the same questions: the Chrome Web Store's Privacy practices tab and Edge
// Partner Center's Privacy page.
//
// `permissions` names every permission in `wxt.config.ts`'s Chrome manifest,
// keyed by name, plus the host grant. That file is in an app, and this package
// cannot import an app (docs/architecture.md), so no test can check the two
// lists against each other. Read both lists when a permission is added or
// removed. A justification for a permission the manifest no longer asks for is
// a false claim made to the reviewer. A permission missing here is a field the
// console won't let you leave empty.
//
// Two answers are checkboxes rather than text, so they are recorded here instead:
//   - Remote code: NO. The Argon2id WASM that hash-wasm compiles is bundled in
//     the package. 'wasm-unsafe-eval' lets the browser compile it; nothing is
//     fetched to run.
//   - Data usage: authentication information, web history and website content.
//     These are the three Firefox's `data_collection_permissions` declares, for
//     the reasons wxt.config.ts gives beside it. Nothing else is checked, and
//     the certifications at the bottom (no selling, no unrelated use, no
//     creditworthiness) are all true.
export const BROWSER_EXTENSION_PRIVACY = {
  singlePurpose: `Saves the page you’re on into your Bracemark bookmarks: its address, title and image, filed into the lists and tags you choose. With ${PLAN_LABELS.plus}, it also keeps a read-mode copy or a screenshot of the page. All of it is encrypted in your browser before it syncs.`,
  permissions: {
    activeTab:
      'Reads the address and title of the tab you’re on, and takes a screenshot of it when you ask for one. It works only after you click the Bracemark button on that tab.',
    scripting: `Runs a script in the tab you clicked the button on, to read the page’s title and image. With ${PLAN_LABELS.plus}, it also makes a read-mode copy of the page. It reaches only the tab activeTab has opened to it, and no script stays in any page.`,
    storage:
      'Holds the sync status the popup shows: when it last synced, and what is still waiting to sync. The popup can then read it without waking the background worker.',
    alarms:
      'Wakes the background worker on a timer to sync your saved links, to fetch their titles and images, and to finish a sync the browser stopped partway. A Manifest V3 background worker cannot keep running on its own.',
    hostPermissions:
      'Lets the browser extension reach Bracemark’s own server, api.bracemark.com, to sign in and to sync your encrypted links. It is the only site the browser extension is granted. Any other page needs your click on it.',
  },
} as const;

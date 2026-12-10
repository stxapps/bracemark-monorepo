import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import {
  type Extraction,
  EXTRACTIONS_PREFIX,
  idFromPath,
  type Link,
  LINKS_PREFIX,
  MY_LIST_ID,
  PINS_PREFIX,
  SETTINGS_GENERAL_PATH,
  type SettingsGeneral,
  type Tag,
  TAGS_PREFIX,
} from '@stxapps/shared';

import { buildBackupArchive } from '../seed/archive';
import { seedUser } from '../seed/catalog';
import { buildLargeLibrary } from '../seed/large';
import { buildLibrary, pad, type SeedLibrary } from '../seed/library';
import { previewPng } from '../seed/png';
import { buildWorstLibrary } from '../seed/worst';
import { type OptionPreset, presetLayoutItem } from './layout-presets';

// The two inputs the data-path measurement feeds the app, at a size the caller
// picks. Paid plans have no link cap (`maxLinks: null`, shared iap/plans.ts), so
// no size is "the worst case" — the run takes a list of them and reports each.

// A browser-style bookmarks export: nested <H3> folders, ADD_DATE, TAGS on most
// links and a <DD> note on some — the constructs the Netscape scanner and the
// interop projection (find-or-create lists and tags) actually work through.
// Written by hand rather than through the product serializer, like
// web/fixtures/data-lifecycle.ts's: it is an input specimen, and another
// producer's file is what a user imports.
//
// Every address is `.invalid`, so nothing an import triggers can reach a real
// host (web/fixtures/data.ts, `unresolvableUrl`).
export async function writeBookmarksHtml(path: string, count: number): Promise<void> {
  const TOP = 12;
  const SUB = 3;
  const TAGS = Array.from({ length: 40 }, (_, i) => `tag-${String(i).padStart(2, '0')}`);
  const now = Math.floor(Date.now() / 1000);

  // Bucket b holds the links for folder (top, sub), sub −1 being the top
  // folder's own links; link i goes to bucket i % buckets, so every folder fills.
  const buckets = TOP * (SUB + 1);
  const rows: string[][] = Array.from({ length: buckets }, () => []);
  for (let i = 0; i < count; i++) {
    const tags = i % 5 < 3 ? ` TAGS="${TAGS[i % TAGS.length]},${TAGS[(i * 7) % TAGS.length]}"` : '';
    const link = `<DT><A HREF="https://site-${i % 200}.invalid/page/${i}" ADD_DATE="${now - i * 600}"${tags}>Measured bookmark ${i}</A>`;
    rows[i % buckets].push(i % 5 === 2 ? `${link}\n<DD>A note about bookmark ${i}.` : link);
  }

  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];
  for (let top = 0; top < TOP; top++) {
    lines.push(`<DT><H3 ADD_DATE="${now}">Folder ${top}</H3>`, '<DL><p>');
    for (let sub = 0; sub < SUB; sub++) {
      lines.push(`<DT><H3 ADD_DATE="${now}">Folder ${top}.${sub}</H3>`, '<DL><p>');
      lines.push(...rows[top * (SUB + 1) + sub + 1]);
      lines.push('</DL><p>');
    }
    lines.push(...rows[top * (SUB + 1)]);
    lines.push('</DL><p>');
  }
  lines.push('</DL><p>', '');

  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines.join('\n'), 'utf8');
}

// A Bracemark backup shaped like a real Plus library: seed/library.ts's
// generator at the `plus-full` shape (nested lists, tags, pins, Archive and
// Trash, an extraction per link), scaled to `count` links.
//
// WITHOUT the preview images by default. They are files the restore writes one
// at a time and the sync then uploads — bandwidth and IndexedDB, not main-thread
// work, and at 10,000 links they would turn the data-path run into a half-hour
// wait for local R2. Every extraction's `imageId` goes with them, so no link
// references a file the archive does not carry. The sync measurement
// (measure/sync.ts) asks for them (`images: true`): there the upload IS the
// subject, and `seed_plus_full` — the import whose push this measures — has them.
//
// `scatterIds` gives the links ids spread over the key space the way the app's
// own are (web-crypto `newId`, a random UUID), where the seed numbers them
// `seed-link-0000` upward in date order. R2 lists keys in order, and the
// commit's existence check walks that listing (bracemark-api r2/user-files.ts
// statMany), so with sequential ids the newest N links — what a bulk edit
// selects — are one run of adjacent keys, a page answers all of them, and the
// reading shows a cost no real library has. The sync measurement asks for it;
// data-web.ts, which reads an import's local cost, keeps the seed's own ids.
export async function writeBackupLibrary(
  path: string,
  count: number,
  options: {
    images?: boolean;
    scatterIds?: boolean;
    data?: LibraryData;
    preset?: OptionPreset;
  } = {},
): Promise<void> {
  const data = options.data ?? 'seed';
  const pages = data === 'live' ? await liveExtractionPages() : undefined;
  const seeded = buildMeasuredLibrary(count, data, options.preset, pages);
  const library = options.scatterIds ? { ...seeded, items: scatterLinkIds(seeded.items) } : seeded;
  await mkdir(dirname(path), { recursive: true });
  if (options.images) {
    await writeFile(path, buildBackupArchive(library));
    return;
  }

  const items = library.items.map((item) => {
    if (!item.path.startsWith(EXTRACTIONS_PREFIX)) return item;
    const extraction: Extraction = { ...(item.data as Extraction) };
    delete extraction.imageId;
    return { path: item.path, data: extraction };
  });
  await writeFile(
    path,
    buildBackupArchive({ items, files: [], counts: { ...library.counts, files: 0 } }),
  );
}

// The render leg's `late-previews` input (measure/render-*.ts): ONE `plus-full`-shaped
// library, images and all, split into two archives restored in turn. `linksPath`
// holds everything but the previews — links, lists, tags, pins, settings — so a
// device that pulls it shows every row bare (host and path for a title, no image).
// `previewsPath` holds the previews alone: every extraction record and every image
// file. Restored later into the same account, it is a batch of previews landing
// on rows the device already has, which is what a first sign-in sees when another
// client or the server extracts after the links synced. A restore is merge-by-path,
// so the second archive adds the extractions and touches no link.
export async function writeSplitBackups(
  linksPath: string,
  previewsPath: string,
  count: number,
  options: { data?: LibraryData; preset?: OptionPreset } = {},
): Promise<void> {
  if (options.data === 'live') {
    throw new Error('late-previews splits the previews off; --data live has none to split');
  }
  const library = buildMeasuredLibrary(count, options.data ?? 'seed', options.preset);
  const isPreview = (path: string) => path.startsWith(EXTRACTIONS_PREFIX);
  await mkdir(dirname(linksPath), { recursive: true });
  await mkdir(dirname(previewsPath), { recursive: true });
  await writeFile(
    linksPath,
    buildBackupArchive({
      items: library.items.filter((item) => !isPreview(item.path)),
      files: [],
      counts: { ...library.counts, extractions: 0, files: 0 },
    }),
  );
  await writeFile(
    previewsPath,
    buildBackupArchive({
      items: library.items.filter((item) => isPreview(item.path)),
      files: library.files,
      counts: {
        links: 0,
        lists: 0,
        tags: 0,
        pins: 0,
        extractions: library.counts.extractions,
        files: library.files.length,
      },
    }),
  );
}

// A Bracemark backup of the `plus-worst` library (seed/worst.ts), images and
// all: 109 lists down a 100-deep chain and 100 tags, the names at their bounds.
// Its size is fixed — the literals ARE the library — so it takes no count. The
// render leg's tree legs restore it (`--library worst`, measure/render-*.ts):
// the sidebars and the settings tables mount a row per list and tag, and
// `plus-full`'s 24 and 40 is not where anyone feels that.
export async function writeWorstBackup(path: string, preset?: OptionPreset): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    buildBackupArchive(withPreset(buildWorstLibrary({ now: Date.now() }), preset)),
  );
}

// A Bracemark backup of the `plus-large` library (seed/large.ts): 300 lists and
// 300 tags, the most a library is by count rather than by shape. Fixed, like
// `plus-worst`. The render leg's tree legs restore it (`--library large`) — at
// this size the iOS share sheet's list picker, every row mounted, took the share
// extension to its memory cap (docs/share-sheet.md), and the in-app pickers and
// the sidebar mount the same rows.
export async function writeLargeBackup(path: string, preset?: OptionPreset): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(
    path,
    buildBackupArchive(withPreset(buildLargeLibrary({ now: Date.now() }), preset)),
  );
}

// Every `seed-link-<n>` — a link's path, its extraction's and its pin's, and the
// ids inside them — renamed to `seed-link-<8 hex>`, by a bijection on n so no
// two links collide. The hex is a 32-bit integer hash (multiply by an odd
// constant, xor-shift, twice: each step is invertible mod 2^32), so neighbouring
// numbers land far apart in key order. Rewritten through JSON because the id
// recurs in paths and fields alike, and nothing else in a seeded item has that
// shape.
function scatterLinkIds<T>(items: T[]): T[] {
  const json = JSON.stringify(items).replace(/seed-link-(\d+)/g, (_, digits: string) => {
    let x = Math.imul(Number(digits), 0x9e3779b1) >>> 0;
    x = (x ^ (x >>> 16)) >>> 0;
    x = Math.imul(x, 0x85ebca6b) >>> 0;
    x = (x ^ (x >>> 13)) >>> 0;
    return `seed-link-${x.toString(16).padStart(8, '0')}`;
  });
  return JSON.parse(json) as T[];
}

// --- the render leg's library: `--data` and `--options` ------------------------------

// Which links the render leg restores (docs/e2e.md, _the render leg_, **the varied
// library**). `seed` is `plus-full` as the seed builds it, which every render reading
// before 2026-12-06 used; `varied` is the same library made to look like a real one
// where a row's HEIGHT and an image's MEMORY are concerned. `live` and `hosts` are
// the varied or seeded library with an enrichment left to fetch while it is read:
// previews extracted from our own site, or a favicon per host across a few hundred
// hosts. The data and sync legs keep `seed`: what they price is records, not rows.
export const LIBRARY_DATA = ['varied', 'seed', 'live', 'hosts'] as const;
export type LibraryData = (typeof LIBRARY_DATA)[number];

export function parseLibraryData(raw: string): LibraryData {
  if (!(LIBRARY_DATA as readonly string[]).includes(raw)) {
    throw new Error(`--data takes ${LIBRARY_DATA.join(', ')}, not ${raw}`);
  }
  return raw as LibraryData;
}

// `plus-full` at COUNT links — as seeded, varied, or pointed at PAGES to extract
// live — with PRESET's `layout.enc` beside it.
export function buildMeasuredLibrary(
  count: number,
  data: LibraryData,
  preset: OptionPreset = 'default',
  pages?: string[],
): SeedLibrary {
  const now = Date.now();
  const seeded = buildLibrary({ ...seedUser('plus-full'), links: count }, { now });
  const shaped =
    data === 'varied'
      ? varyLibrary(seeded)
      : data === 'live'
        ? liveLibrary(seeded, pages ?? [], now)
        : data === 'hosts'
          ? hostsLibrary(varyLibrary(seeded), now)
          : seeded;
  return withPreset(shaped, preset, now);
}

// `--data hosts`: the varied library spread over a few hundred hosts, so a first
// scroll fills the FAVICON queue (docs/e2e.md, _the render leg_, **many hosts**).
// The seed's 18 hosts are a handful of fetches a session, where a real library's
// tail of one-off sites is a new host on most rows — and favicons are the one
// enrichment that never syncs (docs/link-extraction-favicons.md), so every device
// buys every host's on its own first sight of it. Each fetch ends in a favicons-
// table write, and each write re-runs the reads of the rows showing that host.
//
// Two kinds of host, because no run may reach a site we do not own, and an
// extractor's SSRF guard refuses a local one:
//
//   - The POPULAR hosts are OWNED_HOSTS, origins of ours that serve a real
//     `/favicon.ico` (multi-size ICO, 11–32 KB). Their icons are fetched, sniffed,
//     stored `ok` and swapped in for the monogram on every row of that host — the
//     decode and the image mount the tail never causes — and each fetch takes up to
//     a second, so a slot stays held the way a slow site holds it.
//   - The TAIL is `.invalid`: every fetch fails fast and records `none`. It is what
//     makes the queue long.
//
// An owned host is kept off every row the device shows BEFORE the window opens —
// the first screens of Show All, the pinned block above them, and My List, where
// the app lands — or its icon would be cached by then and the window would never
// see one land. And off a link whose extraction failed: the `all` drain retries
// those, and a page of ours would answer it.
//
// Previews and extractions stay, so the only fetching left is favicons (and the
// seed's few failed extractions retrying, on `.invalid`, which fail as fast). The
// account allows both clients' favicon paths: `serverExtraction` (web's guess rides
// the extractor's proxy) and `deviceExtractionMode: 'all'` (expo's un-gestured
// guess). `example` stays in every url — in the tail's host, in an owned link's
// path — so the search leg's `every` query still matches every one.
function hostsLibrary(library: SeedLibrary, now: number): SeedLibrary {
  const pinned = new Set(
    library.items
      .filter((item) => item.path.startsWith(PINS_PREFIX))
      .map((item) => idFromPath(item.path, PINS_PREFIX)),
  );
  const extracted = new Set(
    library.items
      .filter((item) => item.path.startsWith(EXTRACTIONS_PREFIX) && (item.data as Extraction).title)
      .map((item) => (item.data as Extraction).id),
  );
  let settingsFound = false;
  const items = library.items.map((item) => {
    if (item.path === SETTINGS_GENERAL_PATH) {
      settingsFound = true;
      const settings: SettingsGeneral = {
        ...(item.data as SettingsGeneral),
        deviceExtractionMode: 'all',
        serverExtraction: true,
        updatedAt: now,
      };
      return { path: item.path, data: settings };
    }
    if (!item.path.startsWith(LINKS_PREFIX)) return item;
    const id = idFromPath(item.path, LINKS_PREFIX);
    const i = seedIndex(id);
    if (i === undefined) return item;
    const link = item.data as Link;
    const ownable =
      i >= FIRST_SCREENS &&
      !pinned.has(id) &&
      link.listId !== MY_LIST_ID &&
      !link.tagIds.includes(PASSED_TAG_ID) &&
      extracted.has(id);
    const host = spreadHost(i, ownable);
    const url = OWNED_HOSTS.includes(host)
      ? link.url.replace(/^https:\/\/[^/]+/, `https://${host}/example`)
      : link.url.replace(/^https:\/\/[^/]+/, `https://${host}`);
    return { path: item.path, data: { ...link, url } };
  });
  if (!settingsFound) throw new Error('--data hosts: the seed library carries no general settings');
  return { ...library, items };
}

// Origins of ours that answer `/favicon.ico` with the icon itself (checked
// 2026-12-08). Not the `www.` hosts, which redirect to the apex: a redirect is the
// fetcher's call to follow, and the two clients' fetchers need not agree. Not
// brace.to or justnote.cc either, which serve one today and are being retired.
const OWNED_HOSTS: readonly string[] = [
  'bracemark.com',
  'app.bracemark.com',
  'status.bracemark.com',
  'stxapps.com',
];

// Links newer than this are on the screens a device shows before a window opens
// (Show All's first screens, at any width), so they never get an owned host.
const FIRST_SCREENS = 80;

// The view native reaches Show All THROUGH (render-mobile.ts `FIRST_ROWS`, flows/
// render-show-all.yaml taps this tag first, so the change to Show All resets the
// list). Its first screen mounts, and on 2026-12-10 its rows fetched all three
// owned icons the iPhone window then met, about 6 s before the window opened:
// 16 of the tag's 45 links were on an owned host, and the window read 0 icons.
// Web passes through My List, which is already kept clear.
const PASSED_TAG_ID = 'seed-tag-00';

// Link I's host. Four links in ten land on a popular host (the handful of sites a
// library returns to): an owned one where OWNABLE, else one of POPULAR_INVALID; the
// rest on a tail where a host holds the links saved around the same time, up to
// three — a site read in one sitting. About 330 hosts for 1,000 links, and a
// screenful of Show All is mostly hosts not seen yet.
const POPULAR_INVALID = 16;
function spreadHost(i: number, ownable: boolean): string {
  if (mix(i ^ 0x68e31da4) % 10 < 4) {
    return ownable
      ? OWNED_HOSTS[mix(i) % OWNED_HOSTS.length]
      : `popular-${pad(mix(i) % POPULAR_INVALID, 2)}.example.invalid`;
  }
  return `site-${pad(Math.floor(i / 3), 4)}.example.invalid`;
}

// `--data live`: previews EXTRACTED while the list is browsed, rather than pulled
// (docs/e2e.md, _the render leg_, **live extraction**). Every link points at a
// page of the production marketing site's docs and blog — an origin we own,
// which e2e already reads for the read-mode cases (fixtures.json,
// `bracemark-article-page`), and the only kind an extractor's SSRF guard lets a
// run reach, since a local page is refused. Each carries a unique `?e2e=m<i>`
// query, which the site ignores, as the online extraction cases' do. No link has
// an extraction, so every row arrives bare, and the account allows both fetching
// paths: `deviceExtractionMode: 'all'` (expo back-fills displayed rows) and
// `serverExtraction` (web's in-page drain, worked by the local extractor). The
// drains take only DISPLAYED rows, so a run fetches the pages its windows show —
// a few hundred requests to our own CDN, never the library's thousand.
function liveLibrary(library: SeedLibrary, pages: string[], now: number): SeedLibrary {
  if (pages.length === 0) throw new Error('--data live needs the live page list');
  const items = library.items.flatMap((item) => {
    if (item.path.startsWith(EXTRACTIONS_PREFIX)) return [];
    if (item.path === SETTINGS_GENERAL_PATH) {
      const settings: SettingsGeneral = {
        deviceExtractionMode: 'all',
        serverExtraction: true,
        createdAt: now,
        updatedAt: now,
      };
      return [{ path: item.path, data: settings }];
    }
    if (!item.path.startsWith(LINKS_PREFIX)) return [item];
    const i = seedIndex(idFromPath(item.path, LINKS_PREFIX)) ?? 0;
    const link: Link = { ...(item.data as Link), url: `${pages[i % pages.length]}?e2e=m${i}` };
    return [{ path: item.path, data: link }];
  });
  return { ...library, items, files: [], counts: { ...library.counts, extractions: 0, files: 0 } };
}

// The docs and blog pages the marketing site lists in its sitemap now — read at
// run time, so a page a deploy adds or removes follows without an edit here.
export async function liveExtractionPages(): Promise<string[]> {
  const response = await fetch('https://bracemark.com/sitemap.xml', {
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`bracemark.com/sitemap.xml answered ${response.status}`);
  const pages = [
    ...new Set(
      (await response.text()).match(/https:\/\/bracemark\.com\/(?:docs|blog)\/[a-z0-9-]+/g) ?? [],
    ),
  ];
  if (pages.length < 10) {
    throw new Error(`bracemark.com/sitemap.xml lists ${pages.length} docs/blog pages — too few`);
  }
  return pages;
}

function withPreset(
  library: SeedLibrary,
  preset: OptionPreset = 'default',
  now = Date.now(),
): SeedLibrary {
  const item = presetLayoutItem(preset, now);
  return item ? { ...library, items: [...library.items, item] } : library;
}

// Why `seed` under-reads the three things a row can vary by:
//
//   - TITLES. Eight short templates, 25–50 characters: at list width and at a
//     medium card's nearly every one is a single line, so title lines 1, 2 and 3
//     render the same rows and no row's height ever varies.
//   - TAGS. Zero to three, so tag lines 2 and 3 are almost never reached.
//   - IMAGES. A 64×64 PNG on one link in three. A real preview is up to 1024 px
//     (`PREVIEW_MAX_DIMENSION`, shared image/preview.ts), and what an app holds for
//     a decoded image is its pixels: 16 KB against about 2.2 MB, so a memory
//     reading on the seed's images said nothing about a phone's limit.
//
// So `varied` keeps every id, url, list, pin, date and count the seed makes, and
// with them the search leg's arithmetic (render-web.ts, SEARCH_QUERIES: the added
// words hold no topic, so `postgres` is still one link in 24), and changes only:
//
//   - each title (the extraction's, and the user override built from it) to a
//     length drawn from TITLE_LENGTHS: 30% as seeded, 32% about two list lines on
//     a phone, 28% long enough to hit a cap of 3 anywhere, 10% CJK / Hangul /
//     Arabic with emoji, whose advances differ from Latin's;
//   - one link in seven to five to eight tags;
//   - every link whose extraction is done (~87%) to a preview image, mostly
//     1024×536 (the 1.91:1 most previews are), every tenth 1024×1024, every
//     seventh 600×315.
//
// The images are flat two-tone PNGs from the seed's own encoder (seed/png.ts), so
// they compress to a few KB in the archive and through the sync but decode to the
// full pixel count. That makes the MEMORY real; it does not make the decode CPU a
// JPEG's — a photo's decode would still read heavier.
function varyLibrary(library: SeedLibrary): SeedLibrary {
  const tagIds = library.items
    .filter((item) => item.path.startsWith(TAGS_PREFIX))
    .map((item) => (item.data as Tag).id);
  const files: SeedLibrary['files'] = [];
  const items = library.items.map((item) => {
    if (item.path.startsWith(LINKS_PREFIX)) {
      const link = { ...(item.data as Link) };
      const i = seedIndex(idFromPath(item.path, LINKS_PREFIX));
      if (i === undefined) return item;
      if (link.customTitle) {
        link.customTitle = `${varyTitle(link.customTitle.replace(/ \(my copy\)$/, ''), i)} (my copy)`;
      }
      link.tagIds = varyTags(link.tagIds, tagIds, i);
      return { path: item.path, data: link };
    }
    if (item.path.startsWith(EXTRACTIONS_PREFIX)) {
      const extraction = { ...(item.data as Extraction) };
      const i = seedIndex(extraction.id);
      // No title is a failed or permanent extraction: it keeps no image either.
      if (i === undefined || !extraction.title) return item;
      extraction.title = varyTitle(extraction.title, i);
      extraction.imageId = `seed-image-${pad(i, 4)}`;
      files.push({ id: extraction.imageId, bytes: largePreview(i) });
      return { path: item.path, data: extraction };
    }
    return item;
  });
  return { ...library, items, files, counts: { ...library.counts, files: files.length } };
}

// `seed-link-0042` → 42.
function seedIndex(id: string): number | undefined {
  const match = /^seed-link-(\d+)$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

// A 32-bit integer mix, so the buckets below don't line up with the seed's own
// `i % n` rotations (topic, host, shape) and each length meets every shape.
function mix(n: number): number {
  let x = Math.imul(n ^ 0x2545f491, 0x9e3779b1) >>> 0;
  x = (x ^ (x >>> 15)) >>> 0;
  x = Math.imul(x, 0x85ebca6b) >>> 0;
  return (x ^ (x >>> 13)) >>> 0;
}

// Clauses a long title is built from. Ordinary words, and NONE of the seed's
// topics or the search leg's sentinels: an added `postgres` would change what the
// search leg's `topic` query walks.
const CLAUSES = [
  'what we learned after running it for three years',
  'a long read with diagrams and a few honest caveats',
  'from the first prototype to the version we still ship',
  'including the parts that went wrong and how we noticed',
  'with benchmarks, a reading list and a short glossary',
  'the questions people asked most after the talk',
  'a practical walkthrough for teams that are short on time',
  'why the obvious approach failed and what replaced it',
  'notes from the migration, week by week, in order',
  'and the one setting nobody remembers to change',
  'an annotated checklist you can copy into your own docs',
  'with a postscript on cost, latency and on-call load',
];

// Titles whose characters are not Latin advances — the tag fit's `advanceUnits`
// case, and a line breaker's.
const WIDE = [
  '読む価値のある長い記事、図と注釈つき 📚',
  '운영에 대한 긴 글과 메모, 그리고 체크리스트 🧭',
  'مقالة طويلة عن التشغيل والملاحظات والدروس المستفادة',
  '深入浅出：从原型到生产的完整笔记 ✨🚀',
];

// The length a link's title is given: cumulative percent → how much to add.
function varyTitle(title: string, i: number): string {
  const bucket = mix(i) % 100;
  const clause = (k: number) => CLAUSES[(i * 7 + k * 5) % CLAUSES.length];
  if (bucket < 30) return title;
  if (bucket < 62) return `${title}: ${clause(0)}`;
  if (bucket < 90) return `${title}: ${clause(0)}, ${clause(1)} — ${clause(2)}`;
  return `${title} — ${WIDE[i % WIDE.length]}`;
}

// One link in seven gets five to eight tags; the rest keep the seed's.
function varyTags(seeded: string[], tagIds: string[], i: number): string[] {
  if (tagIds.length === 0 || mix(i ^ 0x5bd1e995) % 7 !== 0) return seeded;
  const count = Math.min(5 + (i % 4), tagIds.length);
  const picked = new Set(seeded);
  for (let k = 0; picked.size < count; k++) picked.add(tagIds[(i * 11 + k * 7) % tagIds.length]);
  return [...picked];
}

// The preview image for link I. Memoized by hue and shape: there are only 24 × 3
// of them, and encoding a 1024-px image a thousand times would cost the run tens
// of seconds for bytes no reading tells apart.
const previews = new Map<string, Uint8Array>();
function largePreview(i: number): Uint8Array {
  const shape =
    i % 10 === 0
      ? { width: 1024, height: 1024 }
      : i % 7 === 0
        ? { width: 600, height: 315 }
        : { width: 1024, height: 536 };
  const key = `${i % 24}:${shape.width}x${shape.height}`;
  let bytes = previews.get(key);
  if (!bytes) {
    bytes = previewPng(i % 24, shape);
    previews.set(key, bytes);
  }
  return bytes;
}

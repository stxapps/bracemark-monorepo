import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { type Extraction, EXTRACTIONS_PREFIX } from '@stxapps/shared';

import { buildBackupArchive } from '../seed/archive';
import { seedUser } from '../seed/catalog';
import { buildLargeLibrary } from '../seed/large';
import { buildLibrary } from '../seed/library';
import { buildWorstLibrary } from '../seed/worst';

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
  options: { images?: boolean; scatterIds?: boolean } = {},
): Promise<void> {
  const seeded = buildLibrary({ ...seedUser('plus-full'), links: count }, { now: Date.now() });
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
): Promise<void> {
  const library = buildLibrary({ ...seedUser('plus-full'), links: count }, { now: Date.now() });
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
export async function writeWorstBackup(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, buildBackupArchive(buildWorstLibrary({ now: Date.now() })));
}

// A Bracemark backup of the `plus-large` library (seed/large.ts): 300 lists and
// 300 tags, the most a library is by count rather than by shape. Fixed, like
// `plus-worst`. The render leg's tree legs restore it (`--library large`) — at
// this size the iOS share sheet's list picker, every row mounted, took the share
// extension to its memory cap (docs/share-sheet.md), and the in-app pickers and
// the sidebar mount the same rows.
export async function writeLargeBackup(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, buildBackupArchive(buildLargeLibrary({ now: Date.now() })));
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

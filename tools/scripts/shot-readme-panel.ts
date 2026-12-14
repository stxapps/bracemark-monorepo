// The repository README's one drawing: the landing page's signature panel
// (`HeroPanel`, apps/bracemark-site/src/components/hero-panel.tsx), photographed
// from the running marketing site.
//
//   npm run dev:site                              # the marketing site on :3001
//   npx tsx tools/scripts/shot-readme-panel.ts    # writes the PNG below
//   then re-stamp it in assets.stamp.json         # npm run check:assets says how
//
// WHY A PICTURE AND NOT MERMAID. The README drew this as a Mermaid diagram first,
// and GitHub showed an empty frame. Mermaid renders in the reader's browser, on
// github.com only; anywhere that reads the raw file (a mirror, a link preview, an
// AI reading the repo) sees a code block. It was also a hand-typed copy of
// `SIGNATURE` that nothing checked. A photograph of the real component carries
// the strings the component carries, and the stamp makes a `SIGNATURE` edit fail
// `check:assets` until it is re-taken (docs/brand-visuals.md, _the generated
// pictures_).
//
// LIGHT ONLY, because the marketing site is light-only (docs/theme.md): there is
// no dark accent ramp to photograph. The page around the card is made
// transparent, so the card's own rounded white ground sits on GitHub's dark
// theme as a card rather than as a white rectangle.

import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium } from 'playwright';

import { SIGNATURE } from '@stxapps/shared';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.join(REPO_ROOT, '.github/readme/signature-panel.png');
const BASE = process.argv[2] ?? 'http://localhost:3001';

// The panel has no width of its own (each caller caps it). 448 is the landing
// page's `max-w-md`, the width it was designed at; the README shows it at that
// size, so 2x is enough for a retina screen.
const WIDTH = 448;
const MARGIN = 16; // room for `shadow-sm` and the rounded corners

async function main(): Promise<void> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({
      viewport: { width: 1280, height: 1000 },
      deviceScaleFactor: 2,
      colorScheme: 'light',
    });
    await page.goto(`${BASE}/`, { waitUntil: 'networkidle' });
    await page.evaluate(() => document.fonts.ready);

    const panel = page
      .locator('div.rounded-2xl', { has: page.getByText(SIGNATURE.deviceLabel, { exact: true }) })
      .first();
    await panel.waitFor();

    // Isolate the card: fix its width, and clear every background behind it so the
    // capture's corners are transparent.
    await panel.evaluate((el, width) => {
      (el as HTMLElement).style.width = `${width}px`;
      for (let node = el.parentElement; node; node = node.parentElement) {
        node.style.background = 'transparent';
        node.style.maxWidth = 'none';
      }
    }, WIDTH);

    const box = await panel.boundingBox();
    if (!box) throw new Error('the signature panel has no box');

    await mkdir(path.dirname(OUT), { recursive: true });
    await page.screenshot({
      path: OUT,
      omitBackground: true,
      clip: {
        x: box.x - MARGIN,
        y: box.y - MARGIN,
        width: box.width + MARGIN * 2,
        height: box.height + MARGIN * 2,
      },
    });
    console.log(`wrote ${path.relative(REPO_ROOT, OUT)}`);
  } finally {
    await browser.close();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});

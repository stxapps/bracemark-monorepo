//@ts-check
const { createHash } = require('node:crypto');

// ONE IDENTIFIER PER BUILD (docs/offline-mode.md, _which build is this page_).
// The update pill needs to know whether the page on screen and the service worker
// that just took over are the same build, and nothing else in a static export
// says: `package.json`'s version does not move per deploy, and Next's own build
// id is not exposed to app code. So each `next build` stamps itself with the
// moment it started, and that one string goes to the two places that are
// compared — every document's `<html data-build>` (app/layout.tsx) and
// `/build.json` (app/build.json/route.ts), which the worker precaches.
//
// Set on `process.env` as well as returned in `env`: static generation renders in
// worker processes that load this file again, and each must see the id the main
// process chose rather than mint its own. `??=` is what makes the first one win.
const buildId = (process.env.BUILD_ID ??= new Date().toISOString());

// NEXT'S OWN BUILD ID FOLLOWS OURS (docs/reproducible-builds.md). Left to itself,
// Next mints a random id per `next build` and writes it into every HTML file,
// every RSC payload, the `_next/static/<id>/` folder name and so `sw.js` — the
// only bytes that differed between two builds of one commit. Derived from
// `BUILD_ID` instead, a rebuild given the live `/build.json` id reproduces the
// deploy byte for byte. Hashed rather than used as is: it becomes a folder name
// and a URL path, and the ISO timestamp's `:` is not portable in either (no
// Windows checkout can hold it). Same length and alphabet as Next's own id.
// Deterministic, so every static-generation worker derives the same value from
// the `BUILD_ID` the `??=` above handed it. The update pill never reads this id,
// so its behaviour does not change.
const nextBuildId = createHash('sha256').update(buildId).digest('base64url').slice(0, 21);

/**
 * @type {import('next').NextConfig}
 **/
const nextConfig = {
  output: 'export',
  images: {
    unoptimized: true,
  },
  devIndicators: false,
  env: { BUILD_ID: buildId },
  generateBuildId: () => nextBuildId,
  // OFF: from 16.2 `next dev` writes (and re-adds, if deleted) an AGENTS.md
  // beside this file — a block telling coding agents to read Next's bundled
  // docs, and with `agentUpgrade` (default 'security') a second one telling
  // them to follow the upgrade reminders the CLI prints. This repo's agent
  // instructions live in the root CLAUDE.md and docs/; an untracked file that
  // a dev server keeps recreating is a second, unreviewed set of them, and
  // upgrades are planned in docs/dependency-upgrades.md, not prompted by the
  // CLI. Both apps set the same two keys.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

module.exports = nextConfig;

# Bracemark

**The bookmark manager that can't read your bookmarks.**

Save links into lists and tags, and find them again on any device. It runs on the
web, iOS, and Android, with a browser extension for Chrome, Edge, Firefox, and
Safari on Mac.

**[Try it in your browser](https://app.bracemark.com)** — just a username, no email
address · [bracemark.com](https://bracemark.com) ·
[App Store](https://apps.apple.com/app/id6814343506) ·
[Google Play](https://play.google.com/store/apps/details?id=com.bracemark.app) ·
[Chrome](https://chromewebstore.google.com/detail/bracemark/geddbkhciieeichmhpflpkaamjglgbjo) ·
[Edge](https://microsoftedge.microsoft.com/addons/detail/bracemark-private-bookma/dliccgpfjdemnnijefffljcpjfakifdm) ·
[Firefox](https://addons.mozilla.org/en-US/firefox/addon/bracemark/)

<!-- Same file and same alt text as the landing page's library band
     (apps/bracemark-site/src/app/page.tsx, SCREENSHOT). Re-read the alt text here
     whenever that picture is re-taken. -->

<img src="apps/bracemark-site/public/screenshots/library-list-1600.webp" width="800" alt="The list layout in Bracemark: saved links one per row, each with a small preview image, its title, its site, and its tags, beside a sidebar of lists — one nested under another — and tags.">

Your password unlocks a key on your own device. Every link, list, tag, and setting
becomes its own encrypted file before it is uploaded, so what the server holds of
your library is a path, a size, a timestamp, and some bytes it has no key to open. The account around
it is in the clear — a username, a public key, sessions, a subscription row if you
pay — and none of it reads a link. There is no "we promise not to look" in that
sentence, because there is no looking available to promise against.

<!-- The stored record below is SIGNATURE in packages/shared/src/brand/brand.ts,
     typed by hand. Mermaid can't import it, so update it here when that changes,
     and keep the record whole: path, size, timestamp and bytes, never the bytes
     alone (docs/brand-assets.md, the signature panel). -->

```mermaid
flowchart LR
  subgraph device["On your device"]
    pw["Your password"] -->|Argon2id| kek["A key derived<br/>from your password"]
    kek -->|unlocks| key["The key your library<br/>is encrypted with"]
    item["A link: its address, title,<br/>tags, note, and list"] --> enc["AES-256-GCM"]
    key --> enc
  end
  subgraph server["What our servers store"]
    blob["links/01JD7QK2X8N4WYB3F0.enc<br/>2.1 KB · last changed 2 minutes ago<br/>k7QpV0sZ4mL8xR1cGf9tYb2N…"]
    account["Beside it, readable: your username,<br/>public key, sessions, and plan"]
  end
  enc --> blob
```

That has a cost, and we'd rather you hear it here: there is no password reset,
search runs on your device rather than ours, and there are no shared lists.

This repository is all of it: the web app, the marketing site, the iOS and Android
app, the browser extension, the sync API and the link extractor.

- **Security reports** — security@bracemark.com ([SECURITY.md](SECURITY.md))
- **Our link fetcher** — abuse@bracemark.com ([what it is, how to block it](https://bracemark.com/extractor))

## Why read this repo

If you build software rather than shop for a bookmark manager: this is one
end-to-end encrypted, local-first product, whole and running — a web app, an iOS
and Android app, a browser extension, and two Cloudflare Workers, sharing one core.

- **The crypto, on every platform.** Your password goes through Argon2id to derive
  a key, and that key unlocks the one your library is encrypted with. AES-256-GCM
  seals every file, and Ed25519 signs you in, in the same formats on the web, iOS,
  and Android. [`cryptography.md`](docs/cryptography.md) lists every
  primitive and what breaking it would cost.
- **Sync that cannot read what it syncs.** The library lives on the device (IndexedDB
  on the web, SQLite on mobile), each item travels as its own encrypted file in R2,
  and search never leaves the device. [`local-first-sync.md`](docs/local-first-sync.md)
  has the data path and what the server still learns.
- **The reasons, not just the code.** [`docs/`](docs/architecture.md) is a design
  record: each file says why its area works the way it does, and calls out the
  rules that would break silently — no lint error, no failing test.
- **Our own reviews, dated.** [`security-reviews/`](security-reviews/README.md)
  holds AI-assisted reviews of this source, each pinned to a commit and never
  revised. None is an external professional audit.

## What being public here does and doesn't prove

It lets you read exactly what we do — where the key comes from, where encryption
happens, and what the server is ever given.

It does **not** let you prove that the JavaScript your browser just ran was built
from this source. That needs reproducible builds, and we don't publish them yet.
Every claim we make about this repo on the marketing site is written to the first
statement, never the second.

## Layout

```
apps/
  bracemark-web        the app at app.bracemark.com (Next.js, static export)
  bracemark-site       the marketing site at the apex (Next.js)
  bracemark-expo       iOS + Android, including the iOS share extension
  bracemark-extension  the browser extension for Chrome, Edge, Firefox and Safari (WXT)
  bracemark-macos      the Xcode project that ships the Safari extension on Mac
  bracemark-api        sync + accounts + subscriptions (Cloudflare Workers)
  bracemark-extractor  fetches titles and preview images (Cloudflare Workers)
packages/
  shared               platform-agnostic core — types, API contracts, brand lines
  web-crypto           expo-crypto        key derivation and file encryption
  react                web-react          expo-react        hooks and stores
  web-ui                                  the web component library
docs/                  the design record — read the relevant file before changing
                       code in its area
```

Packages layer `shared → crypto → react → ui → app` across a platform axis
(`agnostic` / `web` / `worker` / `expo`), and packages never import an app. Both
axes are declared as Nx tags and enforced by `@nx/enforce-module-boundaries`, so an
illegal import fails `npm run lint` rather than failing silently.
[`docs/architecture.md`](docs/architecture.md) has the reasoning and the per-project
tags.

## Running it

Node >= 24, npm (not pnpm or yarn — the lockfile is `package-lock.json`).

```sh
npm install
npm run dev        # bracemark-web + bracemark-api + bracemark-extractor
npm run dev:site   # the marketing site
npm run dev:ext    # the browser extension
```

Tasks run through Nx. Scope one to a project with its full name — the Nx project
names carry the scope, so it's `@stxapps/bracemark-web`, not the folder name:

```sh
npx nx typecheck @stxapps/bracemark-web
npx nx test @stxapps/shared
npx nx affected -t lint     # only what your change touched
```

Whole-workspace equivalents: `npm run lint`, `npm run typecheck`, `npm run test`,
`npm run build`. Run `npm run fix` (ESLint `--fix` + Prettier) before checking, so
the reports only contain what needs real attention.

Environment variables are per app and per mode — see
[`docs/env-files.md`](docs/env-files.md).

## Docs

`docs/` is the design record rather than generated reference: each file explains
why an area works the way it does, and is updated in the same change as the code.
Start with [`architecture.md`](docs/architecture.md), then the file for the area
you're in — [`local-first-sync.md`](docs/local-first-sync.md) for the data path,
[`account.md`](docs/account.md) for key derivation,
[`api-contracts.md`](docs/api-contracts.md) for the endpoints.

Dated reports of our own source security reviews sit apart from the design
record, in [`security-reviews/`](security-reviews/README.md): each describes the
source as it stood on its date and isn't revised afterwards.

## Contributing

Issues and small, focused pull requests are welcome. For anything larger, open an
issue first — a lot of what looks like a missing feature here is a deliberate
consequence of the encryption (no server-side search, no password reset, no shared
lists), and the reasoning lives in `docs/`.

Please don't report security problems in a public issue; see
[SECURITY.md](SECURITY.md).

## Licence

[AGPL-3.0](LICENSE). If you run a modified version as a network service, the
licence requires you to publish your modifications.

The licence covers the code. If you fork it and run it for other people, we'd ask
that you give it your own name and icon — not because the licence requires it, but
so that nobody ends up trusting your build with their library because they thought
it was ours. That confusion is the only thing we'd mind.

© STX Apps Co., Ltd.

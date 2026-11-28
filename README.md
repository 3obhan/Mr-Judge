# Mr Judge — AI Dispute Arbiter

Copyright (c) 2026 Sobhan Ganji. All rights reserved

Mr Judge analysis a dispute between two people and give a neutral assessment. the app is offered in several languages.

## PWA (installable app)

The site is a Progressive Web App: it can be installed from the browser (Chrome / Edge / Safari → Add to Home Screen) and works with an offline page.

- `public/manifest.webmanifest` — name, icons, theme colour, `display: standalone`
- `public/sw.js` — service worker: navigation is network-first with an offline fallback (`public/offline.html`), static assets are stale-while-revalidate, `/api/*` is never cached so AI analysis is always fresh
- `public/icons/` — 192 / 384 / 512 px icons, a maskable 512 px icon for Android, and a 180 px Apple touch icon (made from `public/logo.svg`)
- `index.html` links the manifest and registers the service worker. `scripts/postbuild.mjs` copies `index.html` to every language page, so the PWA tags reach `/en/`, `/fa/`, … automatically.

When you change `sw.js`, bump `CACHE_NAME` (`mr-judge-v1` → `v2`, …) so old caches are cleared.

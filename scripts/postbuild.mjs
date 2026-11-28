/**
 * Runs after `vite build` (see package.json "build"). Gives every language its own real page so search engines and
 * link previews see the right language:
 *   dist/en/index.html, dist/de/index.html, ... with <html lang dir>, a translated <title> and description,
 * and, if a site address is known, canonical + hreflang links, sitemap.xml and robots.txt. The address comes from
 * SITE_URL, else VITE_SITE_URL, else Vercel's VERCEL_PROJECT_PRODUCTION_URL (which is just a host, so https:// is added).
 * The root dist/index.html stays as the entry that sends visitors to their language.
 * The Persian page (dist/fa/index.html) also gets Enamad's trust seal right after the app root,
 * so Enamad's checker finds it in the static HTML (see src/lib/enamad.js).
 * Also writes _redirects and _routes.json for Cloudflare Pages (other hosts ignore them).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = process.env.DIST_DIR || path.join(root, 'dist');
const site = String(
  process.env.SITE_URL ||
  process.env.VITE_SITE_URL ||
  (process.env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}` : '')
).replace(/\/$/, '');
const { LANGUAGES } = await import(new URL('../src/locales/index.js', import.meta.url));
const { enamadHtml } = await import(new URL('../src/lib/enamad.js', import.meta.url));

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const source = fs.readFileSync(path.join(dist, 'index.html'), 'utf8');
if (!/<html[^>]*>/.test(source) || !/<title>[\s\S]*?<\/title>/.test(source)) throw new Error('dist/index.html has no <html> or <title>');

const alternates = site
  ? LANGUAGES.map((l) => `<link rel="alternate" hreflang="${l.code}" href="${site}/${l.code}/" />`).join('\n    ')
    + `\n    <link rel="alternate" hreflang="x-default" href="${site}/en/" />`
  : '';

for (const l of LANGUAGES) {
  const title = `${l.dict['logo.name']} – ${l.dict['home.tagline']}`;
  const description = l.dict['home.tagline'];
  const head = [
    `<meta name="description" content="${esc(description)}" />`,
    `<meta property="og:title" content="${esc(title)}" />`,
    `<meta property="og:description" content="${esc(description)}" />`,
    site ? `<link rel="canonical" href="${site}/${l.code}/" />` : '',
    alternates,
  ].filter(Boolean).join('\n    ');
  let html = source
    .replace(/<html[^>]*>/, `<html lang="${l.code}" dir="${l.dir}">`)
    .replace(/<title>[\s\S]*?<\/title>/, `<title>${esc(title)}</title>\n    ${head}`);
  // Persian page only: Enamad's trust seal, right after the app root.
  // <EnamadSeal> shows/hides this static seal when the language changes.
  if (l.code === 'fa') {
    html = html.replace(
      '<div id="root"></div>',
      `<div id="root"></div>\n    <div id="enamad-static" style="display:flex;justify-content:center;padding-top:1.5rem;padding-bottom:7rem;"><div style="transform:scale(0.6);transform-origin:center top;">${enamadHtml()}</div></div>`
    );
  }
  fs.mkdirSync(path.join(dist, l.code), { recursive: true });
  fs.writeFileSync(path.join(dist, l.code, 'index.html'), html);
}

// Plain links to every language in the root page, for crawlers and visitors without JavaScript
const links = LANGUAGES.map((l) => `<a href="/${l.code}/">${esc(l.name)}</a>`).join(' · ');
fs.writeFileSync(path.join(dist, 'index.html'), source.replace('<div id="root"></div>', `<div id="root"></div>\n    <noscript><p style="text-align:center;font-family:sans-serif;padding:2rem">${links}</p></noscript>`));

if (site) {
  const urls = LANGUAGES.map((l) => `  <url>\n    <loc>${site}/${l.code}/</loc>\n${
    LANGUAGES.map((o) => `    <xhtml:link rel="alternate" hreflang="${o.code}" href="${site}/${o.code}/" />`).join('\n')}\n  </url>`).join('\n');
  fs.writeFileSync(path.join(dist, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">\n${urls}\n</urlset>\n`);
  fs.writeFileSync(path.join(dist, 'robots.txt'), `User-agent: *\nAllow: /\nSitemap: ${site}/sitemap.xml\n`);
}
// Cloudflare Pages: language pages answer under their own address, and only /api/* runs the Function (the rest is free static files)
fs.writeFileSync(path.join(dist, '_redirects'), `${LANGUAGES.map((l) => `/${l.code}/* /${l.code}/index.html 200`).join('\n')}\n`);
fs.writeFileSync(path.join(dist, '_routes.json'), `${JSON.stringify({ version: 1, include: ['/api/*'], exclude: [] }, null, 2)}\n`);

console.log(`postbuild: ${LANGUAGES.length} language pages${site ? ', sitemap.xml, robots.txt' : ' (set VITE_SITE_URL for canonical/hreflang/sitemap)'}`);

#!/usr/bin/env node
/**
 * Make the static clone work at ANY base path: the github.io preview
 * (/FFC-EX-e2inc.org/) as well as the domain root after cutover.
 *
 * Why: the cloned WordPress pages carry root-absolute URLs (`/_ffc-assets/...`
 * in srcset, Divi's `url(/wp-content/...)` icon fonts, the footer strip's
 * `/cookie-policy/` links, Divi's escaped `"\/wp-content\/..."` settings). At
 * the domain root they resolve; on the github.io preview they point at
 * freeforcharity.github.io/<path> and 404, so photos, icons and links break in
 * the side-by-side review even though the cutover would be fine.
 *
 * What (runs after `next build` and ffc-wrap-policy-pages.mjs, over out/):
 *  1. every cloned .html page: root-absolute URLs -> page-relative;
 *  2. every cloned .css file: root-absolute url() -> relative to the file;
 *  3. Google font files are served from the copy (public/fonts.gstatic.com),
 *     not hotlinked from fonts.gstatic.com;
 *  4. repairs the users/me shim the clone step mangled into a syntax error
 *     (`new URL(p%2cwindow.location.html)`);
 *  5. out/404.html: the template's 404 (template header/footer, FFC's GTM
 *     container, "Awaiting information" placeholders) is rebuilt inside the
 *     site's own design, with a <base> so it renders at any depth; the
 *     duplicate /404/ and /_not-found/ pages (served as 200) are removed;
 *  6. policy pages and the 404 no longer highlight Home in the menu.
 *
 *   node scripts/ffc-relative-paths.mjs [outDir]       (default: out)
 */
import { readdirSync, readFileSync, statSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { join, relative, resolve, sep, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { wrapPolicyPage, isNextBuilt, POLICY_ROUTES } from './ffc-wrap-policy-pages.mjs'

/**
 * The wrapped pages reuse the home page's menu, so Home stays highlighted as
 * the current page. Drop the "current" classes from the menu <li> tags only
 * (the CSS rules that style them are left alone).
 */
export function unhighlightHome(html) {
  return String(html)
    .replace(/<li\b[^>]*>/gi, (tag) =>
      tag.replace(
        / (current-menu-item|current_page_item|current-menu-ancestor|current-menu-parent)\b/g,
        ''
      )
    )
    .replace(/(<a\b[^>]*?) aria-current="page"/gi, '$1')
}

const BASE = (process.env.NEXT_PUBLIC_BASE_PATH || '').replace(/\/$/, '')

function walk(dir, acc = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) {
      if (name === '_next') continue
      walk(p, acc)
    } else acc.push(p)
  }
  return acc
}

/** `/x` -> `<up>x`; leaves `//host`, schemes, `#`, relative and basePath URLs. */
function rel(url, up) {
  if (!url.startsWith('/') || url.startsWith('//')) return url
  if (BASE && (url === BASE || url.startsWith(BASE + '/'))) return url
  return up + url.slice(1)
}

const ATTR =
  /(\s(?:src|href|poster|action|data-src|data-bg|data-href|data-lazy-src|data-url)=)(["'])(\/[^"']*)\2/gi
const SRCSET = /(\s(?:srcset|data-srcset|data-lazy-srcset)=)(["'])([^"']*)\2/gi
const CSS_URL = /(url\(\s*)("|'|&quot;|&#0?39;|&#x27;)?(\/(?!\/))/gi
const CSS_UP = /(url\(\s*)("|'|&quot;|&#0?39;|&#x27;)?((?:\.\.\/)+)/gi

/** httrack sometimes climbs past the site root (`../x` on the home page): clamp to `depth`. */
function clamp(url, depth) {
  const m = /^((?:\.\.\/)+)/.exec(url)
  if (!m || m[1].length / 3 <= depth) return url
  return (depth ? '../'.repeat(depth) : './') + url.slice(m[1].length)
}
const ANY_ATTR = /(\s(?:src|href|poster|data-src|data-href|data-lazy-src)=)(["'])(\.\.\/[^"']*)\2/gi

export function relativizeHtml(html, depth) {
  const up = depth ? '../'.repeat(depth) : './'
  const upEsc = up.replace(/\//g, '\\/')
  return String(html)
    .replace(ANY_ATTR, (m, a, q, v) => `${a}${q}${clamp(v, depth)}${q}`)
    .replace(ATTR, (m, a, q, v) => `${a}${q}${rel(v, up)}${q}`)
    .replace(
      SRCSET,
      (m, a, q, v) =>
        `${a}${q}${v
          .split(',')
          .map((c) => c.replace(/^(\s*)(\S+)/, (x, sp, u) => sp + clamp(rel(u, up), depth)))
          .join(',')}${q}`
    )
    .replace(CSS_URL, (m, a, q = '') => `${a}${q}${up}`)
    .replace(CSS_UP, (m, a, q = '', ups) => `${a}${q}${clamp(ups, depth)}`)
    .replace(/https:\/\/fonts\.gstatic\.com\/s\//g, `${up}fonts.gstatic.com/s/`)
    .replace(/(["'])\\\/(wp-content|wp-includes|_ffc-assets)\\\//g, `$1${upEsc}$2\\/`)
    .replace(/new URL\(p%2cwindow\.location\.[a-z/.]+?\)/g, 'new URL(p,window.location.href)')
}

export function relativizeCss(css, depth) {
  const up = depth ? '../'.repeat(depth) : './'
  return String(css)
    .replace(CSS_URL, (m, a, q = '') => `${a}${q}${up}`)
    .replace(CSS_UP, (m, a, q = '', ups) => `${a}${q}${clamp(ups, depth)}`)
    .replace(/https:\/\/fonts\.gstatic\.com\/s\//g, `${up}fonts.gstatic.com/s/`)
}

/** Rebuild the Next-built 404 inside the clone's home page. */
export function rebuild404(outDir) {
  const p = join(outDir, '404.html')
  const shellPath = join(outDir, 'index.html')
  if (!existsSync(p) || !existsSync(shellPath)) return false
  const page = readFileSync(p, 'utf8')
  if (!isNextBuilt(page)) return false
  let out = wrapPolicyPage(readFileSync(shellPath, 'utf8'), page, null, 0)
  if (!out) return false
  // 404.html is served at whatever path was requested, so pin relative URLs
  // to the site root: the github.io repo folder, or / on the real domain.
  // NEXT_PUBLIC_BASE_PATH is the same value the build used (empty on the domain).
  const base = `<base href="${BASE}/">`
  out = out.replace(/<head([^>]*)>/i, (m) => m + base)
  out = out.replace(/<meta\b[^>]*name=["']robots["'][^>]*>/gi, '')
  out = out.replace(/<\/title>/i, '</title><meta name="robots" content="noindex">')
  writeFileSync(p, unhighlightHome(out))
  // Next also exports the same template page as /404/ and /_not-found/, which
  // Pages would serve with HTTP 200. Real 404s use 404.html, so drop them.
  for (const dir of ['404', '_not-found']) {
    rmSync(join(outDir, dir), { recursive: true, force: true })
  }
  return true
}

export function run(outDir) {
  const files = walk(outDir)
  let html = 0
  let css = 0
  for (const f of files) {
    const depth = relative(outDir, dirname(f)).split(sep).filter(Boolean).length
    if (f.endsWith('.html')) {
      if (f === join(outDir, '404.html')) continue
      const src = readFileSync(f, 'utf8')
      const route = relative(outDir, dirname(f)).split(sep).join('/')
      let out = relativizeHtml(src, depth)
      if (POLICY_ROUTES.includes(route)) out = unhighlightHome(out)
      if (out !== src) {
        writeFileSync(f, out)
        html++
      }
    } else if (f.endsWith('.css')) {
      const src = readFileSync(f, 'utf8')
      const out = relativizeCss(src, depth)
      if (out !== src) {
        writeFileSync(f, out)
        css++
      }
    }
  }
  // 404 last: its shell is the already-relativized home page (depth 0), and
  // the <base> makes those paths resolve from the site root.
  const r404 = rebuild404(outDir)
  return { html, css, r404 }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = run(resolve(process.argv[2] || 'out'))
  console.log(
    `[ffc-relative-paths] ${r.html} pages, ${r.css} stylesheets made path-relative; 404 rebuilt: ${r.r404}`
  )
}

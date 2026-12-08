// Checks every page in the sitemap against the rules Bing Webmaster Tools and Google flag, reading
// the built pages in dist/. CI runs it after building the site (`pnpm build:site && pnpm
// seo-check`), so a pull request can't add a page with, say, a title search results cut off. It
// doesn't run in Workers Builds, so it never blocks a deploy. Warnings print but don't fail.
//
// Errors: a <title> over 60 characters (Google cuts titles off there; Bing flags them a little
// later) or shared with another page; a meta description missing or outside 25 to 160 characters;
// not exactly one <h1>; no <html lang>; a canonical that isn't the page's own URL; a noindex page
// in the sitemap; an <img> with no alt attribute.
// Warnings: HTML over 125 KB (Bing reads no further); a large image (64px or wider) with empty alt
// text, which Bing reports as missing.
import { existsSync, readFileSync } from "node:fs";

const DIST = new URL("../dist/", import.meta.url);
const SITE = process.env.SITE_URL ?? "https://relay.kinhin.dev";
const TITLE_MAX = 60;
const DESCRIPTION = [25, 160];
const HTML_MAX_KB = 125;

const ENTITIES = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };

const decode = (text) =>
  text.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (entity, code) => {
    if (code[0] !== "#") return ENTITIES[code] ?? entity;

    return String.fromCodePoint(
      code[1] === "x" ? Number.parseInt(code.slice(2), 16) : Number(code.slice(1)),
    );
  });

const attr = (tag, name) => tag.match(new RegExp(`\\s${name}="([^"]*)"`, "i"))?.[1];

/** The built file for a page path: /docs/x is dist/docs/x/index.html. */
function fileFor(path) {
  const dir = path === "/" ? "" : `${path.slice(1)}/`;
  const nested = new URL(`${dir}index.html`, DIST);

  return existsSync(nested) ? nested : new URL(`${path.slice(1)}.html`, DIST);
}

const sitemap = readFileSync(new URL("sitemap-0.xml", DIST), "utf8");
const urls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
const errors = [];
const warnings = [];
const titles = new Map();

for (const url of urls) {
  const path = new URL(url).pathname;
  const file = fileFor(path);

  if (!existsSync(file)) {
    errors.push(`${path}: in the sitemap, but no page was built`);
    continue;
  }

  const html = readFileSync(file, "utf8");
  const error = (message) => errors.push(`${path}: ${message}`);
  const warn = (message) => warnings.push(`${path}: ${message}`);

  const title = decode(html.match(/<title>([^<]*)<\/title>/)?.[1] ?? "").trim();

  if (!title) error("no <title>");
  else if (title.length > TITLE_MAX) {
    error(`<title> is ${title.length} characters, over ${TITLE_MAX}: "${title}"`);
  }

  titles.set(title, [...(titles.get(title) ?? []), path]);

  const metas = html.match(/<meta\s[^>]*>/gi) ?? [];
  const description = metas.find((tag) => attr(tag, "name") === "description");
  const text = decode(description ? (attr(description, "content") ?? "") : "").trim();

  if (!text) error("no meta description");
  else if (text.length < DESCRIPTION[0] || text.length > DESCRIPTION[1]) {
    error(`meta description is ${text.length} characters, outside ${DESCRIPTION.join(" to ")}`);
  }

  const robots = metas.find((tag) => attr(tag, "name") === "robots");

  if (robots && /noindex/i.test(attr(robots, "content") ?? ""))
    error("noindex, but in the sitemap");

  const h1s = html.match(/<h1[\s>]/gi)?.length ?? 0;

  if (h1s !== 1) error(`${h1s} <h1> elements, not 1`);

  if (!/<html[^>]*\slang="[^"]+"/i.test(html)) error("no lang on <html>");

  const canonical = (html.match(/<link\s[^>]*>/gi) ?? []).find(
    (tag) => attr(tag, "rel") === "canonical",
  );

  const href = canonical && attr(canonical, "href");

  if (href !== `${SITE}${path === "/" ? "" : path}` && href !== `${SITE}${path}`) {
    error(`canonical is ${href ?? "missing"}, not the page's own URL`);
  }

  for (const img of html.match(/<img\s[^>]*>/gi) ?? []) {
    const alt = attr(img, "alt");
    const src = attr(img, "src") ?? "(no src)";

    if (alt === undefined) error(`<img> with no alt attribute: ${src}`);
    else if (!alt.trim() && Number(attr(img, "width") ?? 0) >= 64) {
      warn(`large <img> with empty alt text: ${src}`);
    }
  }

  const kb = Buffer.byteLength(html) / 1024;

  if (kb > HTML_MAX_KB) warn(`HTML is ${Math.round(kb)} KB, over ${HTML_MAX_KB} KB`);
}

for (const [title, paths] of titles) {
  if (title && paths.length > 1) errors.push(`${paths.join(", ")}: share the <title> "${title}"`);
}

for (const line of warnings) console.warn(`[seo] warning ${line}`);

if (errors.length) {
  for (const line of errors) console.error(`[seo] ${line}`);
  console.error(
    `[seo] ${errors.length} problem(s) in ${urls.length} pages (scripts/seo-check.mjs)`,
  );
  process.exit(1);
}

console.log(`[seo] ${urls.length} pages pass`);

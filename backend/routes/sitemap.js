// backend/routes/sitemap.js
//
// GET /api/public/sitemap.xml
// Generates the sitemap from the database so every book and theme page is
// listed and the file never goes stale. nginx serves it at /sitemap.xml.
const express = require("express");
const router = express.Router();

const {
  MIN_AUTHOR_BOOKS,
  MIN_SUBGENRE_BOOKS,
  isJunkAuthorName,
  isPublisherNameSql,
  TITLE_SQL,
} = require("../utils/seoRules");

const SITE = (process.env.PUBLIC_SITE_URL || "https://christopherspages.com").replace(/\/+$/, "");
const CACHE_MS = 24 * 60 * 60 * 1000; // rebuild at most once per day (spares the database)

// Public pages that exist independently of the database.
const STATIC_PATHS = [
  "/",
  "/collection",
  "/titles",
  "/authors",
  "/top-authors",
  "/bookthemes",
  "/news",
  "/coaching",
  "/reading-diary",
  "/info/how-it-works",
  "/info/sourcing",
  "/info/faq",
  // imprint / privacy are noindex, so they are not listed
];

let cache = { xml: null, at: 0 };

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function isoDate(d) {
  if (!d) return null;
  const dt = d instanceof Date ? d : new Date(d);
  return Number.isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
}

function urlEntry(path, lastmod) {
  const loc = `<loc>${esc(SITE + path)}</loc>`;
  const mod = lastmod ? `<lastmod>${lastmod}</lastmod>` : "";
  return `  <url>${loc}${mod}</url>`;
}

async function buildSitemap(pool) {
  const entries = STATIC_PATHS.map((p) => urlEntry(p));

  const themes = await pool.query(`
    SELECT abbr
    FROM public.themes
    WHERE is_active = true AND abbr IS NOT NULL AND trim(abbr) <> ''
    ORDER BY sort_order, abbr
  `);
  for (const r of themes.rows) {
    entries.push(urlEntry(`/bookthemes/${encodeURIComponent(r.abbr.trim())}`));
  }

  // Author pages: the SPA links them as /author/<name_display>.
  // Only authors worth indexing (utils/seoRules.js, same rule as the noindex
  // in routes/seo.js): enough books, a real name, not a publisher.
  const authors = await pool.query(
    `
    SELECT trim(a.name_display) AS name, MAX(b.registered_at) AS lastmod
    FROM public.authors a
    JOIN public.books b ON b.author_id = a.id
    WHERE a.name_display IS NOT NULL AND trim(a.name_display) <> ''
      AND ${TITLE_SQL} IS NOT NULL
    GROUP BY lower(trim(a.name_display)), trim(a.name_display)
    HAVING COUNT(DISTINCT b.id) >= $1
       AND NOT bool_or(${isPublisherNameSql("a.name_display")})
    ORDER BY trim(a.name_display)
    `,
    [MIN_AUTHOR_BOOKS]
  );
  for (const r of authors.rows) {
    if (isJunkAuthorName(r.name)) continue;
    entries.push(urlEntry(`/author/${encodeURIComponent(r.name)}`, isoDate(r.lastmod)));
  }

  const subGenres = await pool.query(
    `
    SELECT sg.id::text AS id
    FROM public.sub_genres sg
    JOIN public.books b ON b.sub_genre_id = sg.id AND ${TITLE_SQL} IS NOT NULL
    GROUP BY sg.id
    HAVING COUNT(*) >= $1
    ORDER BY sg.id
    `,
    [MIN_SUBGENRE_BOOKS]
  );
  for (const r of subGenres.rows) {
    entries.push(urlEntry(`/sub-genre/${encodeURIComponent(r.id)}`));
  }

  const books = await pool.query(`
    SELECT
      b.id::text AS id,
      GREATEST(b.reading_status_updated_at, b.registered_at) AS lastmod
    FROM public.books b
    -- Only books with a personal comment: pages without one are just title,
    -- author and ISBN (thin content) and would cost crawl budget and DB time.
    WHERE NULLIF(TRIM(b.comment), '') IS NOT NULL
    ORDER BY b.registered_at DESC NULLS LAST, b.id
    LIMIT 40000
  `);
  for (const r of books.rows) {
    entries.push(urlEntry(`/book/${encodeURIComponent(r.id)}`, isoDate(r.lastmod)));
  }

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ...entries,
    "</urlset>",
    "",
  ].join("\n");
}

router.get("/", async (req, res) => {
  try {
    const now = Date.now();
    if (!cache.xml || now - cache.at > CACHE_MS) {
      const pool = req.app.get("pgPool");
      if (!pool) throw new Error("pgPool missing on app");
      cache = { xml: await buildSitemap(pool), at: now };
    }
    res.set("Content-Type", "application/xml; charset=utf-8");
    res.set("Cache-Control", "public, max-age=3600");
    return res.send(cache.xml);
  } catch (e) {
    console.error("GET sitemap.xml error:", e);
    return res.status(500).type("text/plain").send("sitemap_unavailable");
  }
});

module.exports = router;
module.exports._internal = { buildSitemap, esc, STATIC_PATHS };

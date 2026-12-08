// backend/utils/seoRules.js
//
// Which author and sub-genre pages are worth indexing. Used by both the page
// head (routes/seo.js: noindex) and the sitemap (routes/sitemap.js), so the
// two always agree. Thin pages (one or two books, junk names) stay reachable
// for visitors but are kept out of search engines: many near-empty pages make
// a site look low-quality as a whole.

const MIN_AUTHOR_BOOKS = Math.max(1, Number(process.env.SEO_MIN_AUTHOR_BOOKS) || 3);
const MIN_SUBGENRE_BOOKS = Math.max(1, Number(process.env.SEO_MIN_SUBGENRE_BOOKS) || 3);

/** Names like "?", "-", "123" are data errors, not authors. */
function isJunkAuthorName(name) {
  const n = String(name || "").trim();
  return n.length < 2 || !/\p{L}/u.test(n);
}

/** SQL: true when the given author-name expression is also a publisher's name. */
function isPublisherNameSql(nameExpr) {
  return `EXISTS (SELECT 1 FROM public.publishers p WHERE lower(trim(p.name)) = lower(trim(${nameExpr})))`;
}

const TITLE_SQL = "COALESCE(NULLIF(b.title_display,''), NULLIF(b.title_keyword,''))";

module.exports = { MIN_AUTHOR_BOOKS, MIN_SUBGENRE_BOOKS, isJunkAuthorName, isPublisherNameSql, TITLE_SQL };

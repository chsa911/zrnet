// backend/utils/publicSnapshot.js
//
// Public site WITHOUT database access for visitors.
//
// Every answer the public site needs (book, author, theme, keyword pages,
// lists, stats, SEO head/body, sitemap ...) is generated in advance by the
// server itself and stored here as a fixed set of responses ("snapshot").
// Visitors are only ever served from this snapshot:
//   - a request that is in the snapshot gets the stored answer,
//   - anything else gets 404 { error: "not_available" }.
// A visitor request therefore never reaches the database, whatever URL,
// search term or parameter it carries.
//
// Who still reaches the live API:
//   - requests with the admin cookie (admin pages, and the snapshot builder),
//   - guest comments  POST /api/public/books/:id/comments
//   - newsletter      POST /api/public/newsletter/subscribe
//
// The snapshot is (re)built
//   - on server start if no snapshot file exists yet,
//   - every night at 04:30 Europe/Berlin,
//   - on demand: POST /api/admin/public-snapshot/rebuild (button on the admin dashboard),
//   - for a single book a few seconds after an admin change to that book,
//   - for the fixed pages only (home, info, lists ...) and the sitemap:
//     POST /api/admin/public-snapshot/refresh-pages, run by every deploy.
//     Takes seconds instead of the ~2 hours of a full rebuild.
// It is kept on disk (UPLOAD_ROOT/public-snapshot/snapshot.ndjson) so a
// restart or deploy serves the last snapshot immediately.

const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const readline = require("readline");
const cron = require("node-cron");

const { isAdminRequest } = require("../middleware/adminAuth");

/* ---------------- settings ---------------- */

const LOCALES = ["en", "de", "fr", "es", "pt-BR"];
const CONCURRENCY = Number(process.env.SNAPSHOT_CONCURRENCY || 6);
const MAX_ENTRIES = Number(process.env.SNAPSHOT_MAX_ENTRIES || 400000);
const COLLECTION_PAGE_SIZE = 48; // frontend CollectionPage PAGE_SIZE
const ANALYTICS_LIMITS = [10, 20, 50]; // frontend AnalyticsPage <select>
const FIXED_YEAR = 2026; // frontend Home / Analytics / Stats use year 2026

// SPA paths whose SEO head/body is generated (plus every link found in them)
const SEO_SEED_PATHS = [
  "/", "/titles", "/collection", "/authors", "/top-authors", "/author-stats",
  "/bookthemes", "/news", "/coaching", "/reading-diary", "/analytics",
  "/stats/stock", "/stats/finished", "/stats/top", "/stats/abandoned",
  "/info/how-it-works", "/info/sourcing", "/info/faq", "/info/impressum", "/info/datenschutz",
];
const SEO_FOLLOW_RE = /^\/(book|author|autor|sub-genre|tag|bookthemes|info|stats)(\/|$)/;

// paths answered from the snapshot for visitors
function isPublicDataPath(p) {
  return p === "/api/themes" || p.startsWith("/api/themes/") || p.startsWith("/api/public/");
}

// visitor writes that stay allowed (decided by the site owner)
function isAllowedVisitorWrite(req) {
  if (req.method !== "POST") return false;
  return (
    /^\/api\/public\/books\/[0-9a-f-]{36}\/comments\/?$/i.test(req.path) ||
    /^\/api\/public\/newsletter\/subscribe\/?$/.test(req.path)
  );
}

/* ---------------- storage ---------------- */

const UPLOAD_ROOT = process.env.UPLOAD_ROOT || path.resolve(__dirname, "../../uploads");
const SNAP_DIR = path.join(UPLOAD_ROOT, "public-snapshot");
const SNAP_FILE = path.join(SNAP_DIR, "snapshot.ndjson");

let store = new Map(); // key -> { status, type, gz: Buffer }
let meta = { builtAt: null, entries: 0, secs: null, failed: 0 };
let state = { running: false, startedAt: null, done: 0, phase: "", lastError: null };

/* ---------------- canonical keys ---------------- */

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function cleanSeoPath(raw) {
  let p = String(raw || "/").split("#")[0].split("?")[0] || "/";
  if (!p.startsWith("/")) p = `/${p}`;
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p || "/";
}

/**
 * Same request -> same key, however the query is ordered or encoded.
 * "_" (cache buster) is ignored. SEO requests are keyed by the page path.
 */
function canonicalKey(urlOrPath, originalUriHeader) {
  const u = new URL(urlOrPath, "http://x");
  let p = safeDecode(u.pathname);
  if (p.length > 1) p = p.replace(/\/+$/, "");

  const seo = /^\/api\/public\/seo\/(head|body)$/.exec(p);
  if (seo) {
    const page = cleanSeoPath(safeDecode(u.searchParams.get("path") || originalUriHeader || "/"));
    return `${p}?path=${encodeURIComponent(page)}`;
  }

  const entries = [...u.searchParams.entries()]
    .filter(([k]) => k !== "_")
    .sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : 1) : a[0] < b[0] ? -1 : 1));
  const qs = new URLSearchParams(entries).toString();
  return qs ? `${p}?${qs}` : p;
}

/* ---------------- serving ---------------- */

function sendEntry(req, res, e) {
  res.status(e.status);
  res.set("Content-Type", e.type || "application/json; charset=utf-8");
  res.set("Cache-Control", "no-cache");
  res.set("X-Public-Snapshot", meta.builtAt || "1");
  res.set("Vary", "Accept-Encoding");
  if (req.method === "HEAD") return res.end();
  // SEO head/body is pasted into index.html by nginx SSI: always send it uncompressed
  const isSeo = req.path.startsWith("/api/public/seo/");
  if (!isSeo && /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""))) {
    res.set("Content-Encoding", "gzip");
    return res.end(e.gz);
  }
  return res.end(zlib.gunzipSync(e.gz));
}

/** Express middleware: visitors get the snapshot only, never the live API. */
function middleware(req, res, next) {
  if (!isPublicDataPath(req.path)) return next();
  if (isAdminRequest(req)) return next();
  if (isAllowedVisitorWrite(req)) return next();
  if (req.method !== "GET" && req.method !== "HEAD") {
    return res.status(404).json({ error: "not_available" });
  }
  const e = store.get(canonicalKey(req.originalUrl, req.get("x-original-uri")));
  if (!e) return res.status(404).json({ error: "not_available" });
  return sendEntry(req, res, e);
}

/* ---------------- building ---------------- */

function adminCookie() {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) throw new Error("ADMIN_PASSWORD not set");
  return `admin_auth=${encodeURIComponent(pw)}`;
}

function qs(obj) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null) continue;
    sp.set(k, String(v));
  }
  return sp.toString();
}

async function runPool(items, worker) {
  let i = 0;
  let failed = 0;
  const next = async () => {
    while (i < items.length) {
      const item = items[i++];
      try {
        await worker(item);
      } catch {
        failed++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, next));
  return failed;
}

function makeFetcher(port, target) {
  const base = `http://127.0.0.1:${port}`;
  const cookie = adminCookie();
  const seen = new Set();

  /** GET as admin, store a 2xx answer in `target`, return parsed JSON (or text). */
  return async function grab(url) {
    const key = canonicalKey(url);
    if (seen.has(key)) return null;
    seen.add(key);
    if (target.size >= MAX_ENTRIES) throw new Error("snapshot_too_large");

    const res = await fetch(base + url, {
      headers: { cookie, accept: "application/json, text/html, */*", "x-snapshot-build": "1" },
    });
    const buf = Buffer.from(await res.arrayBuffer());
    state.done++;
    if (res.status < 200 || res.status >= 300) return null;

    const type = res.headers.get("content-type") || "application/json; charset=utf-8";
    target.set(key, { status: res.status, type, gz: zlib.gzipSync(buf) });
    if (/json/i.test(type)) {
      try {
        return JSON.parse(buf.toString("utf8"));
      } catch {
        return null;
      }
    }
    return buf.toString("utf8");
  };
}

function itemsOf(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.books)) return data.books;
  return [];
}

async function bookListUrl(grab, params) {
  return grab(`/api/public/books?${qs({ meta: 1, offset: 0, ...params })}`);
}

/** SEO head/body URL, path encoded the way nginx forwards it (X-Original-URI). */
function seoUrl(part, pagePath) {
  return `/api/public/seo/${part}?path=${encodeURIComponent(encodeURI(pagePath))}`;
}

/** All URLs one book needs (book page in every language, comments, SEO). */
function bookUrls(id) {
  const e = encodeURIComponent(id);
  return [
    ...LOCALES.map((l) => `/api/public/books/${e}?${qs({ lang: l })}`),
    `/api/public/books/${e}/comments?limit=200`,
    seoUrl("head", `/book/${id}`),
    seoUrl("body", `/book/${id}`),
  ];
}

async function buildAll({ pool, port }) {
  const target = new Map();
  const grab = makeFetcher(port, target);
  const currentYear = new Date().getFullYear();
  const years = [...new Set([FIXED_YEAR, currentYear])];

  const authorNames = new Set();
  const authorIds = new Set();
  const noteAuthors = (data) => {
    for (const it of itemsOf(data)) {
      const name = it?.author ?? it?.authorNameDisplay ?? it?.author_name_display;
      if (typeof name === "string" && name.trim()) authorNames.add(name.trim());
      const aid = it?.author_id ?? it?.authorId;
      if (aid) authorIds.add(String(aid));
    }
  };

  // fresh data: forget what the live API has cached in memory
  try {
    require("./publicCache").dropOlderThan(0);
    require("../routes/seo").dropOlderThan(0);
  } catch { /* ignore */ }

  // 1) fixed pages
  state.phase = "pages";
  const fixed = [
    ...["", ...LOCALES].map((l) => `/api/public/home-highlights?${qs({ lang: l })}`),
    ...LOCALES.map((l) => `/api/public/books/home-titles?${qs({ lang: l })}`),
    ...years.map((y) => `/api/public/books/stats?${qs({ year: y })}`),
    "/api/public/books/stock-authors?limit=200",
    "/api/public/books/stock-authors?limit=80",
    "/api/public/books/most-read-authors?limit=200",
    "/api/public/books/most-read-authors?limit=50",
    "/api/public/books/reading-diary?weeks=12",
    "/api/public/authors/reading-stats",
    "/api/public/authors/overview",
    "/api/themes",
    "/api/themes/summary",
    "/api/public/sitemap.xml",
  ];
  const fixedData = {};
  await runPool(fixed, async (u) => {
    fixedData[u] = await grab(u);
    noteAuthors(fixedData[u]);
  });

  // 2) collection lists (all pages) and analytics pages
  state.phase = "lists";
  const paged = [];
  for (const bucket of ["all", "stock", "finished", "abandoned", "top"]) {
    paged.push({ params: { bucket }, limit: COLLECTION_PAGE_SIZE });
  }
  for (const bucket of ["finished", "abandoned", "top"]) {
    for (const limit of ANALYTICS_LIMITS) paged.push({ params: { bucket, year: FIXED_YEAR }, limit });
  }
  await runPool(paged, async ({ params, limit }) => {
    let offset = 0;
    for (;;) {
      const data = await bookListUrl(grab, { ...params, limit, offset });
      noteAuthors(data);
      const total = Number(data?.total || 0);
      offset += limit;
      if (!data || offset >= total) break;
    }
  });

  // 3) stats pages per year
  const stats = [];
  for (const y of years) {
    for (const bucket of ["finished", "abandoned", "top"]) stats.push({ bucket, year: y, limit: 2000 });
    for (const row of itemsOf(fixedData["/api/public/books/stock-authors?limit=200"])) {
      if (row?.author) stats.push({ bucket: "stock", author: row.author, year: y, limit: 500 });
    }
  }
  await runPool(stats, async (p) => noteAuthors(await bookListUrl(grab, p)));

  // 4) keywords and sub-genres
  state.phase = "keywords";
  const keywords = itemsOf(await grab("/api/public/keywords"));
  await runPool(keywords.filter((k) => k?.slug), async (k) => {
    noteAuthors(await grab(`/api/public/keywords/${encodeURIComponent(k.slug)}/books`));
  });
  const subGenres = itemsOf(await grab("/api/public/sub-genres"));
  await runPool(subGenres.filter((s) => s?.id), async (s) => {
    noteAuthors(
      await grab(`/api/public/sub-genres/${encodeURIComponent(s.id)}/books?${qs({ page: 1, limit: 96, sort: "registered_at", dir: "desc" })}`)
    );
  });

  // 5) every book (same set as the old nightly cache job)
  state.phase = "books";
  const { rows: bookRows } = await pool.query(`
    SELECT b.id::text AS id
    FROM public.books b
    WHERE COALESCE(NULLIF(b.title_display, ''), NULLIF(b.title_keyword, '')) IS NOT NULL
    ORDER BY b.registered_at DESC NULLS LAST
  `);
  const bookIds = bookRows.map((r) => r.id);
  let failed = await runPool(bookIds.flatMap(bookUrls), async (u) => {
    const d = await grab(u);
    if (d && typeof d === "object" && !Array.isArray(d)) {
      if (d.authorId || d.author_id) authorIds.add(String(d.authorId || d.author_id));
    }
  });

  // 6) authors: by id, by name and by abbreviation
  state.phase = "authors";
  const { rows: authorRows } = await pool.query(`
    SELECT DISTINCT a.id::text AS id, NULLIF(TRIM(a.name_display), '') AS name, NULLIF(TRIM(a.abbr), '') AS abbr
    FROM public.authors a
    WHERE EXISTS (SELECT 1 FROM public.books b WHERE b.author_id = a.id)
       OR EXISTS (SELECT 1 FROM public.book_authors ba WHERE ba.author_id = a.id)
  `);
  const authorKeys = new Set(authorNames);
  for (const r of authorRows) {
    authorIds.add(r.id);
    if (r.name) authorKeys.add(r.name);
    if (r.abbr) authorKeys.add(r.abbr);
  }
  await runPool([...authorIds], async (id) => {
    const a = await grab(`/api/public/authors/${encodeURIComponent(id)}`);
    const key = a?.abbreviation || a?.name_display;
    if (key) authorKeys.add(String(key).trim());
  });
  failed += await runPool([...authorKeys], async (key) => {
    await bookListUrl(grab, { author: key, limit: 2000 }); // AuthorPage
    await bookListUrl(grab, { author: key, bucket: "all", limit: 2000 }); // AuthorProfilePage
  });

  // 7) SEO head/body: seed pages + every internal link found in them
  state.phase = "seo";
  const seoQueue = new Set(SEO_SEED_PATHS);
  try {
    const { rows: themes } = await pool.query(
      `SELECT trim(abbr) AS abbr FROM public.themes WHERE is_active = true AND trim(coalesce(abbr, '')) <> ''`
    );
    for (const t of themes) seoQueue.add(`/bookthemes/${t.abbr}`);
  } catch { /* themes table optional */ }
  for (const k of keywords) if (k?.slug) seoQueue.add(`/tag/${k.slug}`);
  for (const s of subGenres) if (s?.id) seoQueue.add(`/sub-genre/${s.id}`);
  for (const id of authorIds) seoQueue.add(`/author/${id}`);
  for (const id of bookIds) {
    // book SEO pages were fetched in step 5; collect their links
    const e = target.get(canonicalKey(seoUrl("body", `/book/${id}`)));
    if (e) for (const h of linksOf(zlib.gunzipSync(e.gz).toString("utf8"))) seoQueue.add(h);
  }
  const doneSeo = new Set(bookIds.map((id) => `/book/${id}`));
  while (seoQueue.size) {
    const batch = [...seoQueue].filter((p) => !doneSeo.has(p));
    seoQueue.clear();
    if (!batch.length) break;
    for (const p of batch) doneSeo.add(p);
    await runPool(batch, async (p) => {
      await grab(seoUrl("head", p));
      const body = await grab(seoUrl("body", p));
      if (typeof body === "string") for (const h of linksOf(body)) if (!doneSeo.has(h)) seoQueue.add(h);
    });
  }

  return { target, failed, books: bookIds.length, authors: authorKeys.size };
}

function linksOf(html) {
  const out = [];
  const re = /href="([^"#?]+)/g;
  let m;
  while ((m = re.exec(String(html || "")))) {
    const p = cleanSeoPath(safeDecode(m[1].replace(/&amp;/g, "&")));
    if (SEO_FOLLOW_RE.test(p)) out.push(p);
  }
  return out;
}

/* ---------------- persistence ---------------- */

async function saveToDisk(map, info) {
  fs.mkdirSync(SNAP_DIR, { recursive: true });
  const tmp = `${SNAP_FILE}.tmp`;
  const out = fs.createWriteStream(tmp);
  const write = (line) =>
    new Promise((resolve, reject) => {
      if (out.write(line)) return resolve();
      out.once("drain", resolve);
      out.once("error", reject);
    });
  await write(JSON.stringify({ meta: info }) + "\n");
  for (const [k, e] of map) {
    await write(JSON.stringify({ k, s: e.status, t: e.type, b: e.gz.toString("base64") }) + "\n");
  }
  await new Promise((resolve, reject) => out.end((err) => (err ? reject(err) : resolve())));
  fs.renameSync(tmp, SNAP_FILE);
}

async function loadFromDisk() {
  if (!fs.existsSync(SNAP_FILE)) return false;
  const map = new Map();
  let info = null;
  const rl = readline.createInterface({ input: fs.createReadStream(SNAP_FILE), crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    const o = JSON.parse(line);
    if (o.meta) info = o.meta;
    else map.set(o.k, { status: o.s, type: o.t, gz: Buffer.from(o.b, "base64") });
  }
  store = map;
  meta = { ...meta, ...(info || {}), entries: map.size };
  return true;
}

let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveToDisk(store, meta).catch((e) => console.error("[publicSnapshot] save failed:", e?.message || e));
  }, 30 * 1000);
  if (typeof saveTimer.unref === "function") saveTimer.unref();
}

/* ---------------- public API ---------------- */

let ctx = null; // { pool, port }

async function rebuild() {
  if (!ctx) throw new Error("publicSnapshot not started");
  if (state.running) return { alreadyRunning: true, ...status() };
  state = { running: true, startedAt: new Date().toISOString(), done: 0, phase: "start", lastError: null };
  const t0 = Date.now();
  try {
    const { target, failed, books, authors } = await buildAll(ctx);
    const secs = Math.round((Date.now() - t0) / 1000);
    store = target; // swap in one go: visitors never see a half-built snapshot
    meta = { builtAt: new Date().toISOString(), entries: target.size, secs, failed, books, authors };
    await saveToDisk(store, meta);
    console.log(`[publicSnapshot] built ${target.size} entries (${books} books, ${authors} author keys) in ${secs}s, failed ${failed}`);
    state.running = false;
    state.phase = "";
    return status();
  } catch (e) {
    state.lastError = String(e?.message || e);
    console.error("[publicSnapshot] build failed:", state.lastError);
    throw e;
  } finally {
    state.running = false;
    state.phase = "";
  }
}

/** Re-generate one book's entries (after an admin change to that book). */
const pendingBooks = new Set();
let bookTimer = null;
function scheduleBookRefresh(bookId) {
  if (!ctx || !bookId) return;
  pendingBooks.add(String(bookId).toLowerCase());
  clearTimeout(bookTimer);
  bookTimer = setTimeout(async () => {
    const ids = [...pendingBooks];
    pendingBooks.clear();
    if (state.running) return; // the full build picks the change up anyway
    const fresh = new Map();
    const grab = makeFetcher(ctx.port, fresh);
    await runPool(ids.flatMap(bookUrls), (u) => grab(u)).catch(() => {});
    if (!fresh.size) return;
    for (const [k, e] of fresh) store.set(k, e);
    meta.entries = store.size;
    scheduleSave();
  }, 10 * 1000);
  if (typeof bookTimer.unref === "function") bookTimer.unref();
}

/**
 * Re-generate only the SEO head/body of the fixed pages (SEO_SEED_PATHS:
 * home, info pages, FAQ, lists ...) and the sitemap. Text changes to those
 * pages go live in seconds; everything else (books, authors, themes, and
 * pages that only use the default texts) follows with the nightly rebuild.
 */
async function refreshPages() {
  if (!ctx) throw new Error("publicSnapshot not started");
  if (state.running) return { alreadyRunning: true, ...status() };
  // the live SEO route caches pages in memory: forget them so the new texts are used
  try {
    require("../routes/seo").dropOlderThan(0);
  } catch { /* ignore */ }
  const t0 = Date.now();
  const fresh = new Map();
  const grab = makeFetcher(ctx.port, fresh);
  const urls = [
    ...SEO_SEED_PATHS.flatMap((p) => [seoUrl("head", p), seoUrl("body", p)]),
    "/api/public/sitemap.xml",
  ];
  const failed = await runPool(urls, (u) => grab(u));
  for (const [k, e] of fresh) store.set(k, e);
  meta.entries = store.size;
  if (fresh.size) scheduleSave();
  return { refreshed: fresh.size, of: urls.length, failed, secs: Math.round((Date.now() - t0) / 1000) };
}

function status() {
  return { ...meta, building: { ...state } };
}

async function start({ pool, port }) {
  ctx = { pool, port };
  try {
    if (await loadFromDisk()) console.log(`[publicSnapshot] loaded ${store.size} entries from disk (built ${meta.builtAt})`);
  } catch (e) {
    console.error("[publicSnapshot] could not read snapshot file:", e?.message || e);
  }
  if (!store.size) {
    const t = setTimeout(() => rebuild().catch(() => {}), 15 * 1000);
    if (typeof t.unref === "function") t.unref();
  }
  const plan = process.env.SNAPSHOT_CRON || "30 4 * * *";
  if (plan !== "off") cron.schedule(plan, () => rebuild().catch(() => {}), { timezone: "Europe/Berlin" });
  console.log("🔒 publicSnapshot: visitors are served from the snapshot only (rebuild: " + plan + ", Europe/Berlin)");
}

module.exports = { middleware, start, rebuild, refreshPages, status, scheduleBookRefresh, canonicalKey, _internal: { linksOf, isPublicDataPath } };

// backend/app.js
const express = require("express");
const cors = require("cors");
const morgan = require("morgan");
const path = require("path");
const fs = require("fs");
const cookieParser = require("cookie-parser");
const multer = require("multer");
const sharp = require("sharp");

const { resolveCoverUrl, resolveLocaleCover } = require("./utils/covers");
const { adminAuthRequired, isAdminRequest, mobileSyncTokenOk } = require("./middleware/adminAuth");

const app = express();

// Helpful when running behind Cloudflare / reverse proxies
app.set("trust proxy", 1);

const UPLOAD_ROOT =
  process.env.UPLOAD_ROOT || path.resolve(__dirname, "../uploads");

const COVERS_DIR = path.join(UPLOAD_ROOT, "covers");
const COVERS_RAW_DIR = path.join(COVERS_DIR, "raw");
const COVERS_NORMALIZED_DIR = path.join(COVERS_DIR, "normalized");

fs.mkdirSync(COVERS_DIR, { recursive: true });
fs.mkdirSync(COVERS_RAW_DIR, { recursive: true });
fs.mkdirSync(COVERS_NORMALIZED_DIR, { recursive: true });

/* ---------- middleware (before routes) ---------- */
// the snapshot builder makes thousands of requests at night: keep them out of the log
app.use(morgan("dev", { skip: (req) => req.headers["x-snapshot-build"] === "1" }));

/* ---------- public page cache: drop entries after admin changes ---------- */
// Public book pages are served from memory (utils/publicCache.js, routes/seo.js)
// so crawlers don't keep the Neon database awake. When a write request that
// names a book id succeeds, that book's cached pages are dropped and rebuilt on
// the next visit. Changes without a book id in the URL (e.g. bulk genre edits,
// phone sync) show up after the nightly refresh (jobs/warmPublicCache.js).
{
  const publicCache = require("./utils/publicCache");
  const seoPages = require("./routes/seo");
  const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

  app.use((req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return next();
    if (!req.path.startsWith("/api/")) return next();
    // routers rewrite req.url while they run, so remember the full path now
    const fullPath = req.path;
    res.on("finish", () => {
      if (res.statusCode >= 400) return;
      for (const id of fullPath.match(UUID_RE) || []) {
        publicCache.invalidateBook(id);
        seoPages.invalidateBook(id);
        // refresh this book in the visitor snapshot (lists follow with the next full rebuild)
        if (!fullPath.startsWith("/api/public/")) {
          const snap = require("./utils/publicSnapshot");
          snap.scheduleBookRefresh(id);
          snap.markDirty(id); // lists / author pages follow with the nightly update
        }
      }
      // approve / reject only carries the comment id, not the book id
      if (fullPath.startsWith("/api/admin/comments")) publicCache.invalidatePrefix("comments:");
      // Schlagwort-Seiten (/api/public/keywords): Buch gespeichert -> Listen neu aufbauen
      if (fullPath.startsWith("/api/books")) publicCache.invalidatePrefix("keywords:");
    });
    return next();
  });
}
app.use(express.json());
app.use(cookieParser());
app.use(express.urlencoded({ extended: true }));

/**
 * CORS with credentials:
 * - Reads allowed origins from CORS_ORIGIN (comma-separated)
 * - Allows localhost / 127.0.0.1 dev origins
 * - Allows common LAN IP dev origins
 * - Allows Cloudflare quick tunnel URLs (*.trycloudflare.com)
 * IMPORTANT: when credentials:true, we must NOT send "*" for origin
 */
function makeCorsOptions() {
  const envList = (
    process.env.CORS_ORIGIN ||
    "http://localhost:5173,http://localhost:5174,http://localhost:5175,http://127.0.0.1:5173"
  )
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  return {
    origin(origin, cb) {
      if (!origin) return cb(null, true); // curl, server-to-server, tests

      const o = String(origin).toLowerCase();

      const isExactEnv = envList.includes(o);
      const isLocalhost = /^http:\/\/(localhost|127\.0\.0\.1):\d{2,5}$/.test(o);
      const isLan192 = /^http:\/\/192\.168\.\d{1,3}\.\d{1,3}:\d{2,5}$/.test(o);
      const isLan10 = /^http:\/\/10\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{2,5}$/.test(o);
      const isLan172 =
        /^http:\/\/172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}:\d{2,5}$/.test(o);
      const isTryCloudflare =
        /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(o);

      if (
        isExactEnv ||
        isLocalhost ||
        isLan192 ||
        isLan10 ||
        isLan172 ||
        isTryCloudflare
      ) {
        return cb(null, true);
      }

      return cb(new Error(`Not allowed by CORS: ${origin}`));
    },
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Authorization",
      "X-Requested-With",
      "Accept",
    ],
  };
}

const corsOptions = makeCorsOptions();
app.use(cors(corsOptions));
app.options("*", cors(corsOptions));

/**
 * Admin lock: the site is public again except the admin area.
 * Require the admin_auth cookie only for management/write API routes:
 *  - /api/admin/*    -> that router manages its own public login/logout
 *    endpoints and applies adminAuthRequired to everything else itself.
 *  - /api/books, /api/bmarks, /api/enrich, /api/barcodes, /api/mobile,
 *    /api/mobile-sync -> used only by admin forms/dashboards
 *    (BookForm, BooksTable, BarcodeDashboardPage, SyncIssuePage, ...),
 *    never by the public site.
 * Everything else is public, including:
 *  - /health, /api/health -> unauthenticated health checks.
 *  - /api/public/*, /api/themes -> read-only endpoints used by the
 *    public site (books/authors/newsletter/sub-genres/themes pages).
 *  - non-API paths (the SPA shell, JS/CSS bundles, static assets).
 */
const ADMIN_ONLY_API_PREFIXES = [
  "/api/admin",
  "/api/books",
  "/api/bmarks",
  "/api/enrich",
  "/api/barcodes",
  "/api/mobile-sync",
  "/api/mobile",
];

app.use((req, res, next) => {
  const isAdminOnly = ADMIN_ONLY_API_PREFIXES.some(
    (prefix) => req.path === prefix || req.path.startsWith(prefix + "/")
  );
  if (!isAdminOnly) return next();
  if (req.path.startsWith("/api/admin")) return next(); // admin router self-manages auth
  // Phone app: only POST .../sync, only with the mobile bearer token.
  if (
    req.method === "POST" &&
    (req.path === "/api/mobile/sync" || req.path === "/api/mobile-sync/sync") &&
    mobileSyncTokenOk(req)
  ) {
    return next();
  }
  return adminAuthRequired(req, res, next);
});

/**
 * Visitors never reach the database.
 * Every public read (/api/public/*, /api/themes) is answered from a snapshot
 * that the server generates itself (utils/publicSnapshot.js); anything that is
 * not in the snapshot -- search terms, other parameters, unknown ids -- gets
 * 404. Only admin requests (cookie) go to the live API. Visitor writes that
 * stay allowed: guest comments and newsletter sign-up.
 */
const publicSnapshot = require("./utils/publicSnapshot");
app.use(publicSnapshot.middleware);

// Admin: rebuild the snapshot now / show its state
app.post("/api/admin/public-snapshot/rebuild", adminAuthRequired, (req, res) => {
  const st = publicSnapshot.status();
  if (st.building?.running) return res.status(202).json(st);
  publicSnapshot.rebuild().catch(() => {});
  return res.status(202).json(publicSnapshot.status());
});
// Admin: incremental update now (only what changed since the last run)
app.post("/api/admin/public-snapshot/update", adminAuthRequired, (req, res) => {
  const st = publicSnapshot.status();
  if (st.building?.running) return res.status(409).json(st);
  publicSnapshot.update().catch(() => {});
  return res.status(202).json(publicSnapshot.status());
});

// Admin: refresh only the fixed pages (home, info ...) and the sitemap -- seconds, not hours
app.post("/api/admin/public-snapshot/refresh-pages", adminAuthRequired, async (req, res) => {
  try {
    return res.json(await publicSnapshot.refreshPages());
  } catch (e) {
    return res.status(500).json({ error: String(e?.message || e) });
  }
});
app.get("/api/admin/public-snapshot", adminAuthRequired, (req, res) => {
  res.json(publicSnapshot.status());
});

/* ---------- cover upload ---------- */
/**
 * Upload behavior:
 * - User may upload any image filename.
 * - Backend stores the original image in uploads/covers/raw/<book_id>.<original-ext>
 * - Backend creates/overwrites normalized JPG in uploads/covers/normalized/<book_id>.jpg
 * - Normalized image keeps full image visible using fit: "contain" on an 800x1200 white canvas.
 */
const coverUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 15 * 1024 * 1024,
  },
});

app.post("/api/books/:bookId/cover", coverUpload.single("cover"), async (req, res) => {
  try {
    const bookId = String(req.params.bookId || "").trim();

    if (!bookId) {
      return res.status(400).json({ error: "book_id_missing" });
    }

    if (!req.file) {
      return res.status(400).json({ error: "cover_file_missing" });
    }

    if (!String(req.file.mimetype || "").startsWith("image/")) {
      return res.status(400).json({ error: "file_is_not_image" });
    }

    const originalExt =
      path.extname(req.file.originalname || "").toLowerCase() || ".jpg";

    const rawPath        = path.join(COVERS_RAW_DIR,        `${bookId}${originalExt}`);
    const normalizedPath = path.join(COVERS_NORMALIZED_DIR, `${bookId}.jpg`);
    const homePath       = path.join(COVERS_NORMALIZED_DIR, `${bookId}-home.jpg`);

    const replaced = fs.existsSync(normalizedPath);

    await fs.promises.writeFile(rawPath, req.file.buffer);

    // Full version: 800×1200, white background, high quality
    await sharp(req.file.buffer)
      .rotate()
      .resize(800, 1200, { fit: "contain", background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 90, progressive: true })
      .toFile(normalizedPath);

    // Home version: 400×600, same aspect ratio, smaller file
    await sharp(req.file.buffer)
      .rotate()
      .resize(400, 600, { fit: "contain", background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 80, progressive: true })
      .toFile(homePath);

    const pool = req.app.get("pgPool");
    if (pool) {
      await pool.query(
        `UPDATE public.books SET updated_at = NOW() WHERE id = $1`,
        [bookId]
      );
    }

    res.json({
      ok: true,
      replaced,
      book_id: bookId,
      raw:        `/uploads/covers/raw/${bookId}${originalExt}`,
      normalized: `/uploads/covers/normalized/${bookId}.jpg`,
      home:       `/uploads/covers/normalized/${bookId}-home.jpg`,
    });
  } catch (err) {
    console.error("POST /api/books/:bookId/cover error", err);
    res.status(500).json({ error: "cover_upload_failed" });
  }
});

/* ---------- copy a cover to another book ---------- */
/**
 * POST /api/books/:bookId/cover/copy  { target: "<bookcode or book uuid>" }
 * Copies the cover of :bookId (normalized/ or old root covers/) to the target
 * book, e.g. when a book turns out to be the same as one registered earlier.
 * The source keeps its cover; an existing cover of the target is replaced.
 */
app.post("/api/books/:bookId/cover/copy", async (req, res) => {
  try {
    const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const sourceId = String(req.params.bookId || "").trim();
    const target = String(req.body?.target || "").trim();
    if (!UUID_RE.test(sourceId)) return res.status(400).json({ error: "bad_source_id" });
    if (!target) return res.status(400).json({ error: "target_missing" });

    const pool = req.app.get("pgPool");
    if (!pool) return res.status(500).json({ error: "pgPool missing" });

    // Resolve target: book uuid, or barcode/bookcode (case-insensitive)
    let targetId = null;
    let targetBarcode = null;
    if (UUID_RE.test(target)) {
      const r = await pool.query(
        `SELECT b.id::text AS id, bb.barcode
           FROM public.books b
           LEFT JOIN public.book_barcodes bb ON bb.book_id = b.id
          WHERE b.id = $1::uuid`,
        [target]
      );
      if (r.rows[0]) { targetId = r.rows[0].id; targetBarcode = r.rows[0].barcode; }
    } else {
      const r = await pool.query(
        `SELECT book_id::text AS id, barcode
           FROM public.book_barcodes
          WHERE lower(barcode) = lower($1)
          LIMIT 1`,
        [target]
      );
      if (r.rows[0]) { targetId = r.rows[0].id; targetBarcode = r.rows[0].barcode; }
    }
    if (!targetId) return res.status(404).json({ error: "target_not_found", message: `Kein Buch mit „${target}“ gefunden` });
    if (targetId.toLowerCase() === sourceId.toLowerCase()) {
      return res.status(400).json({ error: "same_book", message: "Quelle und Ziel sind dasselbe Buch" });
    }

    // Find source cover files (new format first, then old root format)
    const candidates = [
      { dir: COVERS_NORMALIZED_DIR },
      { dir: COVERS_DIR },
    ];
    let srcDir = null;
    for (const c of candidates) {
      if (fs.existsSync(path.join(c.dir, `${sourceId}.jpg`))) { srcDir = c.dir; break; }
    }
    if (!srcDir) return res.status(404).json({ error: "source_cover_missing", message: "Dieses Buch hat kein Cover" });

    const srcFull = path.join(srcDir, `${sourceId}.jpg`);
    const srcHome = path.join(srcDir, `${sourceId}-home.jpg`);
    const dstFull = path.join(COVERS_NORMALIZED_DIR, `${targetId}.jpg`);
    const dstHome = path.join(COVERS_NORMALIZED_DIR, `${targetId}-home.jpg`);
    const replaced = fs.existsSync(dstFull);

    await fs.promises.copyFile(srcFull, dstFull);
    if (fs.existsSync(srcHome)) {
      await fs.promises.copyFile(srcHome, dstHome);
    } else {
      await sharp(srcFull)
        .resize(400, 600, { fit: "contain", background: { r: 255, g: 255, b: 255 } })
        .jpeg({ quality: 80, progressive: true })
        .toFile(dstHome);
    }

    // Also copy the original upload, if one exists
    try {
      const raws = (await fs.promises.readdir(COVERS_RAW_DIR)).filter((f) => f.startsWith(`${sourceId}.`));
      for (const f of raws) {
        await fs.promises.copyFile(path.join(COVERS_RAW_DIR, f), path.join(COVERS_RAW_DIR, `${targetId}${path.extname(f)}`));
      }
    } catch { /* raw copy is optional */ }

    await pool.query(`UPDATE public.books SET updated_at = NOW() WHERE id = $1::uuid`, [targetId]);

    res.json({
      ok: true,
      replaced,
      source_id: sourceId,
      target_id: targetId,
      target_barcode: targetBarcode,
      normalized: `/uploads/covers/normalized/${targetId}.jpg`,
      home: `/uploads/covers/normalized/${targetId}-home.jpg`,
    });
  } catch (err) {
    console.error("POST /api/books/:bookId/cover/copy error", err);
    res.status(500).json({ error: "cover_copy_failed", detail: String(err?.message || err) });
  }
});

/* ---------- public endpoints (must be after CORS) ---------- */
const { normalizeTitleLocale, titleTranslationsReady, titleTranslationJoin, titlePurchaseUrlReady, ttPurchaseUrlExpr } = require("./utils/titleLocale");
app.get("/api/public/home-highlights", async (req, res) => {
  try {
    const pool = req.app.get("pgPool");
    if (!pool) return res.status(500).json({ error: "pgPool_missing" });
    const lang = normalizeTitleLocale(req.query.lang);
    const ttReady = await titleTranslationsReady(pool);
    const buyReady = ttReady && (await titlePurchaseUrlReady(pool));

    const selectHighlights = `
      SELECT
        b.home_featured_slot AS slot,
        b.id::text AS id,
        a.name_display AS author_name_display,
        COALESCE(
          NULLIF(tt.title, ''),
          NULLIF(b.title_display, ''),
          NULLIF(b.title_keyword, '')
        ) AS title_display,
        COALESCE(NULLIF(b.title_display, ''), NULLIF(b.title_keyword, '')) AS title_original,
        tt.title_kind,
        -- per-language purchase link (edition in the UI language), else the general one
        COALESCE(${ttPurchaseUrlExpr(ttReady, buyReady)}, b.purchase_url) AS buy
      FROM public.books b
      LEFT JOIN public.authors a ON a.id = b.author_id
      ${titleTranslationJoin(ttReady, "$1")}
    `;
    const { rows } = await pool.query(
      `${selectHighlights} WHERE b.home_featured_slot IN ('finished','received')`,
      [lang]
    );
    // newest top discoveries: the home page shows the first one that has a cover,
    // so the card changes by itself whenever a book is marked as top
    const { rows: topRows } = await pool.query(
      `${selectHighlights}
       WHERE b.top_book = true AND b.top_book_set_at IS NOT NULL
       ORDER BY b.top_book_set_at DESC, b.id
       LIMIT 30`,
      [lang]
    );

    const empty = {
      id: "",
      authorNameDisplay: "",
      titleDisplay: "",
      cover_home: "",
      cover_full: "",
      cover: "",
      buy: "",
    };

    const out = {
      finished: { ...empty },
      received: { ...empty },
      top: { ...empty },
      updatedAt: new Date().toISOString(),
    };

    const mapRow = (r) => {
      const coverUrl = resolveCoverUrl(r.id, lang);
      const localeCover = lang ? resolveLocaleCover(r.id, lang) : null;
      return {
        id: r.id,
        authorNameDisplay: r.author_name_display || null,
        titleDisplay: r.title_display || null,
        titleOriginal: r.title_original || null,
        titleKind: r.title_kind || null,
        cover_home: localeCover?.home || coverUrl,
        cover_full: coverUrl,
        cover: coverUrl,
        coverLocale: localeCover ? lang : null,
        buy: r.buy,
      };
    };

    for (const r of rows) {
      if (r.slot === "finished") out.finished = mapRow(r);
      if (r.slot === "received") out.received = mapRow(r);
    }
    for (const r of topRows) {
      if (r.id === out.received.id) continue; // not the same book on both cards
      const mapped = mapRow(r);
      if (!mapped.cover_home || !mapped.titleDisplay) continue;
      out.top = mapped;
      break;
    }

    res.setHeader("Cache-Control", "no-store");
    res.json(out);
  } catch (err) {
    console.error("GET /api/public/home-highlights error", err);
    res.status(500).json({ error: "internal_error" });
  }
});

/* ---------- health ---------- */
// health: the DB check only for admins; visitors get a plain "ok" without a query
app.get("/health", async (req, res, next) => {
  try {
    const pool = req.app.get("pgPool");
    if (pool && isAdminRequest(req)) await pool.query("select 1");
    res.send("ok");
  } catch (e) {
    next(e);
  }
});

// so it works behind reverse proxies that forward /api/*
app.get("/api/health", async (req, res, next) => {
  try {
    const pool = req.app.get("pgPool");
    if (pool && isAdminRequest(req)) await pool.query("select 1");
    res.json({ ok: true });
  } catch (e) {
    next(e);
  }
});

app.use("/api/themes", require("./routes/themes"));
app.use("/api/public/sub-genres", require("./routes/publicSubGenres")); 
app.use("/api/public/places", require("./routes/publicPlaces"));
app.use("/api/public/keywords", require("./routes/keywords").publicRouter);
// optional: make /api and /api/ not look broken
app.get(["/api", "/api/"], (req, res) => {
  res.json({
    ok: true,
    endpoints: [
      "/api/health",
      "/api/admin",
      "/api/books",
      "/api/bmarks",
      "/api/barcodes",
      "/api/public/books",
      "/api/public/authors",
      "/api/public/newsletter",
      "/api/public/home-highlights",
      "/api/mobile",
    ],
  });
});

/* ---------- routes ---------- */
// Englischer Titel automatisch (DeepL) nach Upload/Registrierung/Bearbeiten – im Hintergrund,
// siehe services/titleTranslate.js. Muss vor den Buch-Routen stehen.
app.use(
  ["/api/books", "/api/admin/books", "/api/mobile", "/api/mobile-sync"],
  require("./services/titleTranslate").afterWriteMiddleware,
  // Online-Gebrauchtpreis (eBay.de) im Hintergrund – ohne EBAY_CLIENT_ID passiert nichts
  require("./services/usedPrice").afterWriteMiddleware
);
app.use("/api/admin", require("./routes/admin"));
app.use("/api/enrich", require("./routes/enrich"));
app.use("/api/public/sitemap.xml", require("./routes/sitemap"));
app.use("/api/public/seo", require("./routes/seo"));
app.use("/api/public/books", require("./routes/publicBooks"));
app.use("/api/public/authors", require("./routes/publicAuthors"));
app.use("/api/public/newsletter", require("./routes/publicNewsletter"));
app.use("/api/barcodes", require("./routes/api/barcodes/previewBarcode"));
app.use("/api/books", require("./routes/keywords").adminRouter); // PUT /api/books/:id/keywords
app.use("/api/books", require("./routes/books"));
app.use("/api/bmarks", require("./routes/bmarks"));
app.use("/api/mobile", require("./routes/mobileSync"));
app.use("/api/mobile-sync", require("./routes/mobileSync"));

/* ---------- uploaded media ---------- */
app.use("/uploads/covers", express.static(COVERS_DIR));

/* ---------- static frontend ---------- */
const frontendDist = path.resolve(__dirname, "../frontend/dist");
const legacyPublicDir = path.resolve(__dirname, "public");
const staticDir = fs.existsSync(path.join(frontendDist, "index.html"))
  ? frontendDist
  : legacyPublicDir;

app.use(express.static(staticDir));

app.get("/", (req, res) => {
  res.sendFile(path.join(staticDir, "index.html"));
});

// SPA fallback for client-side routes (e.g. /admin/register, /admin/needs-review)
// Only serve index.html for browser navigations (Accept: text/html) and non-API/non-media paths.
app.get(/^\/(?!api\/|media\/|uploads\/).*/, (req, res, next) => {
  if (req.method !== "GET") return next();
  const accept = String(req.headers.accept || "");
  if (!accept.includes("text/html")) return next();
  return res.sendFile(path.join(staticDir, "index.html"));
});

/* ---------- error handler ---------- */
app.use((err, req, res, _next) => {
  console.error("UNCAUGHT ERROR:", err.message || err);
  res.status(err.status || 500).json({ error: err.message || "Server error" });
});

module.exports = app;

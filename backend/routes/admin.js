      // backend/routes/admin.js
      const express = require("express");
      // Use async fs to avoid blocking Node's event loop during uploads.
      const fs = require("fs/promises");
      const path = require("path");
      const multer = require("multer");
      const router = express.Router();
      const {
        adminAuthRequired,
        adminLogin,
        adminLogout,
      } = require("../middleware/adminAuth");
      const { registerBook, registerExistingBook } = require("../controllers/booksPgController");
      const { isbnVariants } = require("../services/isbnSources");

      const upload = multer({ storage: multer.memoryStorage() });
      const sharp = require("sharp");

      function cmToMm(v) {
        const n = Number(String(v).replace(",", "."));
        if (!Number.isFinite(n)) return null;
        return Math.round(n * 10);
      }

      function posToBand(pos) {
        if (pos === "l") return "special";
        if (pos === "d") return "low";
        return "high";
      }

      function clampInt(v, { min = 1, max = 200, def = 50 } = {}) {
        const n = Number(v);
        if (!Number.isFinite(n)) return def;
        return Math.max(min, Math.min(max, Math.trunc(n)));
      }

      function clampOffset(v, { min = 0, max = 1000000, def = 0 } = {}) {
        const n = Number(v);
        if (!Number.isFinite(n)) return def;
        return Math.max(min, Math.min(max, Math.trunc(n)));
      }

      /**
       * Pick size rule by width/height.
       * IMPORTANT: do NOT restrict to eq_heights here; eq_heights is used only to decide pos/band.
       */
      async function pickSizeRule(pool, widthMm, heightMm) {
        const r = await pool.query(
          `
            SELECT id, name, min_height, eq_heights
            FROM public.size_rules
            WHERE $1 BETWEEN min_width AND max_width
              AND $2 >= min_height
            ORDER BY (max_width - min_width) ASC, min_width ASC
            LIMIT 1
            `,
          [widthMm, heightMm]
        );
        return r.rows[0] || null;
      }

      /**
       * Decide pos from height and rule:
       *  - l if height is exactly in eq_heights (default 205/210/215)
       *  - d if height <= min_height
       *  - o otherwise
       */
      function computePos(rule, heightMm) {
        const eq =
          Array.isArray(rule.eq_heights) && rule.eq_heights.length
            ? rule.eq_heights
            : [205, 210, 215];

        if (eq.includes(heightMm)) return "l";
        if (heightMm <= Number(rule.min_height)) return "d";
        return "o";
      }

      /**
       * Pick lowest-ranked AVAILABLE barcode from inventory for (sizegroup, band).
       * sizegroup is assumed to equal size_rules.id.
       */
      async function pickBarcode(pool, sizegroup, band) {
        const r = await pool.query(
          `
            SELECT bi.barcode, bi.rank_in_inventory
            FROM public.barcode_inventory bi
            LEFT JOIN public.barcode_assignments ba
              ON lower(ba.barcode) = lower(bi.barcode)
            AND ba.freed_at IS NULL
            WHERE bi.status = 'AVAILABLE'
              AND bi.rank_in_inventory IS NOT NULL
              AND bi.sizegroup = $1
              AND bi.band = $2
              AND ba.barcode IS NULL
            ORDER BY bi.rank_in_inventory
            LIMIT 1
            `,
          [sizegroup, band]
        );
        return r.rows[0] || null;
      }

      /* -------------------- auth endpoints (public) -------------------- */
      router.post("/login", adminLogin);
      router.post("/logout", adminLogout);

      /* -------------------- protected endpoints -------------------- */
      router.use(adminAuthRequired);

      // simple auth check for frontend guards
      router.get("/me", (_req, res) => {
        res.json({ ok: true });
      });
      /* -------------------- authors overview -------------------- */
    /* -------------------- authors overview -------------------- */

      // GET /api/a dmin/authors/overview
      // GET /api/admin/authors/overview
      // SQL-Ausdruck: Namen vergleichbar machen (klein, ä->ae, ß->ss, Akzente weg, nur a-z)
      const normSql = (expr) => `regexp_replace(translate(replace(replace(replace(replace(lower(coalesce(${expr}, '')),
        'ä','ae'),'ö','oe'),'ü','ue'),'ß','ss'),
        'áàâãåéèêëíìîïóòôõøúùûýÿçñčšžćłńśźżőű', 'aaaaaeeeeiiiiooooouuuyycncszclnszzou'), '[^a-z]', '', 'g')`;

      router.get("/authors/overview", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        try {
          const r = await pool.query(`
  WITH k AS (
    SELECT a.id, a.created_at,
           ${normSql("a.name_display")} AS nd,
           ${normSql("a.first_name")} AS fn,
           ${normSql("regexp_replace(coalesce(a.last_name, ''), '^(von|van|de|der|den|du|la|le|di|da|zu|vom|v\\.)\\s+', '', 'i')")} AS ln
    FROM public.authors a
  ),
  -- Schreibvarianten: ein ÄLTERER Autor hat nach Normalisierung denselben Namen
  -- (Groß/klein, Umlaute, ß/ss, Akzente, Bindestriche, "von" usw. egal)
  variant AS (
    SELECT DISTINCT ON (n.id) n.id, o.id AS variant_of_id
    FROM k n
    JOIN k o ON o.id <> n.id AND o.created_at < n.created_at
     AND (
       (n.nd <> '' AND o.nd = n.nd)
       OR (n.fn <> '' AND n.ln <> '' AND o.fn = n.fn AND o.ln = n.ln)
     )
    ORDER BY n.id, o.created_at
  )
  SELECT
    a.id::text AS id,
    NULLIF(btrim(a.last_name), '') AS last_name,
    NULLIF(btrim(a.first_name), '') AS first_name,
    NULLIF(btrim(a.name_display), '') AS name_display,
    NULLIF(btrim(a.name_display), '') AS author,
    NULLIF(btrim(a.namenszusatz), '') AS namenszusatz,
    a.created_at,
    -- erstes Buch, das wirklich da ist (Wunschliste zählt nicht)
    MIN(b.added_at) FILTER (WHERE b.reading_status <> 'wishlist') AS first_book_at,
    v.variant_of_id::text AS variant_of_id,
    NULLIF(btrim(vo.name_display), '') AS variant_of_name,

    COUNT(b.id) FILTER (WHERE b.reading_status = 'finished')::int AS completed,

    COUNT(b.id) FILTER (
      WHERE b.reading_status = 'abandoned'
    )::int AS not_a_match,

    COUNT(b.id) FILTER (
      WHERE COALESCE(b.reading_status, 'in_stock')
      IN ('in_progress', 'in_stock')
    )::int AS on_hand,
    COUNT(b.id)::int AS total,

    COUNT(b.id) FILTER (WHERE b.top_book = true)::int AS top_books
  FROM public.authors a

  LEFT JOIN public.books b
    ON b.author_id = a.id
  LEFT JOIN variant v ON v.id = a.id
  LEFT JOIN public.authors vo ON vo.id = v.variant_of_id

  WHERE a.name_display IS NOT NULL
    AND btrim(a.name_display) <> ''
    AND regexp_replace(
      a.name_display,
      '[^A-Za-zÄÖÜäöüß0-9]+',
      '',
      'g'
    ) <> ''

  GROUP BY
    a.id,
    a.last_name,
    a.first_name,
    a.name_display,
    a.namenszusatz,
    a.created_at,
    v.variant_of_id,
    vo.name_display

  ORDER BY
    LOWER(NULLIF(btrim(a.last_name), '')) ASC NULLS LAST,
    LOWER(COALESCE(NULLIF(btrim(a.first_name), ''), '')) ASC,
    LOWER(NULLIF(btrim(a.name_display), '')) ASC,
    a.id ASC
`);
          return res.json({ items: r.rows || [] });
        } catch (e) {
          console.error("GET /api/admin/authors/overview failed", e);
          return res.status(500).json({
            error: "authors_overview_failed",
            detail: String(e?.message || e),
          });
        }
      });

      // GET /api/admin/authors/lookup?q=arch&limit=20
      // Strict author lookup for abbreviation assignment.
      // It matches ONLY authors whose last_name starts with the typed value.
      // It returns name_display so the UI can show the complete author name.
      router.get("/authors/lookup", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        const qRaw = String(req.query.q || "").trim();
        const limit = clampInt(req.query.limit, { min: 1, max: 75, def: 30 });

        if (qRaw.length < 1) return res.json({ items: [] });

        try {
          const { rows } = await pool.query(
            `
            SELECT
              a.id::text AS id,
              a.name,
              a.full_name,
              a.name_display,
              a.first_name,
              a.last_name,
              a.abbr,
              coalesce(a.published_titles, 0)::int AS published_titles
            FROM public.authors a
            WHERE NULLIF(btrim(a.last_name), '') IS NOT NULL
              AND lower(btrim(a.last_name)) LIKE lower($1::text) || '%'
            ORDER BY
              lower(btrim(a.last_name)),
              lower(coalesce(a.name_display, a.full_name, a.name, '')),
              a.id
            LIMIT $2::int
            `,
            [qRaw, limit]
          );

          return res.json({ items: rows });
        } catch (e) {
          console.error("GET /api/admin/authors/lookup failed", e);
          return res.status(500).json({
            error: "authors_lookup_failed",
            detail: String(e?.message || e),
          });
        }
      });

      /* -------------------- cover upload -------------------- */

      // POST /api/admin/books/:id/cover
      //   multipart fields: original (photo exactly as taken, stored unchanged in covers/raw/)
      //                     cover    (optional smaller copy made in the browser)
      //   Old clients that send only "cover" keep working (that file becomes the raw copy).
      //   Response contains sha256 of the stored bytes so the client can verify them.
      const coverUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 30 * 1024 * 1024 } });
      router.post(
        "/books/:id/cover",
        coverUpload.fields([{ name: "cover", maxCount: 1 }, { name: "original", maxCount: 1 }]),
        async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        const id = String(req.params.id || "").trim();
        if (!id) return res.status(400).json({ error: "missing_id" });
        if (
          !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
            id
          )
        ) {
          return res.status(400).json({ error: "invalid_id" });
        }
        const coverF = req.files?.cover?.[0] || null;
        const origF = req.files?.original?.[0] || null;
        const rawF = origF || coverF;
        if (!rawF) return res.status(400).json({ error: "missing_file" });

        const byteLen = rawF.buffer?.length ?? 0;
        if (byteLen < 1024) {
          return res.status(400).json({ error: "empty_file", bytes: byteLen });
        }

        const crypto = require("crypto");
        const sha = (buf) => (buf ? crypto.createHash("sha256").update(buf).digest("hex") : null);

        try {
          const uploadRoot =
            process.env.UPLOAD_ROOT || path.resolve(__dirname, "../../uploads");
          const coversDir    = path.join(uploadRoot, "covers");
          const normalizedDir = path.join(uploadRoot, "covers", "normalized");
          const rawDir       = path.join(uploadRoot, "covers", "raw");
          await fs.mkdir(normalizedDir, { recursive: true });
          await fs.mkdir(rawDir,        { recursive: true });

          // Decode: prefer the untouched original; fall back to the browser copy.
          let source = null;
          for (const f of [origF, coverF]) {
            if (!f) continue;
            try {
              await sharp(f.buffer).metadata();
              source = f;
              break;
            } catch {}
          }
          if (!source) {
            return res.status(422).json({
              error: "cover_unreadable",
              message: "Das Foto konnte nicht gelesen werden. Bitte neu aufnehmen.",
            });
          }

          // Reject flat single-colour images (black/grey frames, failed conversions).
          const st = await sharp(source.buffer).rotate().resize(64, 64, { fit: "fill" }).stats();
          const avgStdev = st.channels.slice(0, 3).reduce((a, c) => a + c.stdev, 0) / 3;
          if (avgStdev < 4) {
            return res.status(422).json({
              error: "cover_blank",
              message: "Das Foto ist leer bzw. einfarbig. Bitte neu aufnehmen.",
            });
          }

          const ext = (path.extname(rawF.originalname || "").toLowerCase() || ".jpg").replace(/[^.a-z0-9]/g, "");
          const rawPath        = path.join(rawDir,        `${id}${ext}`);
          const normalizedPath = path.join(normalizedDir, `${id}.jpg`);
          const homePath       = path.join(normalizedDir, `${id}-home.jpg`);
          // Keep legacy root file for backward-compatibility (always a JPEG)
          const legacyPath     = path.join(coversDir,    `${id}.jpg`);

          // Remove raw files of this book with another extension, so exactly one original exists.
          try {
            for (const f of await fs.readdir(rawDir)) {
              if (f.startsWith(`${id}.`) && f !== `${id}${ext}`) await fs.unlink(path.join(rawDir, f));
            }
          } catch {}

          await fs.writeFile(rawPath, rawF.buffer);

          await sharp(source.buffer)
            .rotate()
            .resize(800, 1200, { fit: "contain", background: { r: 255, g: 255, b: 255 } })
            .jpeg({ quality: 90, progressive: true })
            .toFile(normalizedPath);

          await sharp(source.buffer)
            .rotate()
            .resize(400, 600, { fit: "contain", background: { r: 255, g: 255, b: 255 } })
            .jpeg({ quality: 80, progressive: true })
            .toFile(homePath);

          // Write legacy root file so old code still works
          const legacyBuf = await sharp(source.buffer).rotate().jpeg({ quality: 90 }).toBuffer();
          await fs.writeFile(legacyPath, legacyBuf);

          // Verify what is on disk is exactly what was received.
          const rawOnDisk = await fs.readFile(rawPath);
          const shaOriginal = sha(rawOnDisk);
          if (shaOriginal !== sha(rawF.buffer)) {
            return res.status(500).json({ error: "cover_write_mismatch" });
          }

          // Mark cover presence on the book row (and verify the book exists).
          // jsonb_set does not create missing parents, so create raw.capture first.
          const info = {
            coverUploadedAt: new Date().toISOString(),
            coverBytes: rawOnDisk.length,
            coverSha256: shaOriginal,
            coverOriginalName: rawF.originalname || null,
            coverSource: origF ? "original" : "cover",
          };
          const upd = await pool.query(
            `
              UPDATE public.books
              SET raw = jsonb_set(
                coalesce(raw,'{}'::jsonb),
                '{capture}',
                coalesce(raw->'capture','{}'::jsonb) || $2::jsonb,
                true
              )
              WHERE id = $1::uuid
              RETURNING (raw->'capture'->>'coverUploadedAt') AS coveruploadedat
              `,
            [id, JSON.stringify(info)]
          );

          if (!upd.rowCount) {
            for (const f of [rawPath, normalizedPath, homePath, legacyPath]) {
              try { await fs.unlink(f); } catch {}
            }
            return res.status(404).json({ error: "book_not_found_for_cover", id });
          }

          // Photo Studio im Live: frisches Foto sofort automatisch zuschneiden (im Hintergrund),
          // die Live-Ansicht zeigt es, sobald der Vorschlag fertig ist.
          if (liveState.mode === "studio") studioPropose(id, true);

          const v = Date.now();
          return res.json({
            ok: true,
            id,
            bytes: rawOnDisk.length,
            sha256: { original: shaOriginal, cover: sha(coverF?.buffer) },
            raw:        `/uploads/covers/raw/${id}${ext}`,
            cover:      `/uploads/covers/${id}.jpg?v=${v}`,
            normalized: `/uploads/covers/normalized/${id}.jpg?v=${v}`,
            home:       `/uploads/covers/normalized/${id}-home.jpg?v=${v}`,
            coverUploadedAt: upd.rows?.[0]?.coveruploadedat || null,
          });
        } catch (e) {
          console.error("cover upload failed", e);
          return res.status(500).json({
            error: "cover_upload_failed",
            detail: String(e?.message || e),
          });
        }
      });

      /* -------------------- cover files (all variants of one book) -------------------- */

      // GET /api/admin/books/:id/cover-files
      // Lists every image file on disk that belongs to this book:
      //   covers/raw/{id}.*            -> original upload, untouched
      //   covers/{id}.jpg              -> legacy root copy
      //   covers/normalized/{id}.jpg   -> normalized cover (what the site shows)
      //   covers/normalized/{id}-home.jpg -> home thumbnail
      //   … plus any other {id}-*.ext leftovers (old timestamped / -raw files)
      router.get("/books/:id/cover-files", async (req, res) => {
        const id = String(req.params.id || "").trim().toLowerCase();
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id)) {
          return res.status(400).json({ error: "invalid_id" });
        }

        const uploadRoot = process.env.UPLOAD_ROOT || path.resolve(__dirname, "../../uploads");
        const coversDir = path.join(uploadRoot, "covers");
        const IMG_RE = /\.(jpe?g|png|webp|avif|heic|heif|gif|tiff?)$/i;
        const folders = [
          { sub: "raw", urlBase: "/uploads/covers/raw" },
          { sub: "", urlBase: "/uploads/covers" },
          { sub: "normalized", urlBase: "/uploads/covers/normalized" },
        ];

        function describe(sub, name) {
          const base = name.toLowerCase().replace(IMG_RE, "");
          if (sub === "raw") return { kind: "raw", label: "Original (raw)" };
          if (sub === "normalized" && base === id) return { kind: "normalized", label: "Normalisiert (aktiv)" };
          if (sub === "normalized" && base === `${id}-home`) return { kind: "home", label: "Home-Thumbnail" };
          if (sub === "" && base === id) return { kind: "legacy", label: "Legacy (Root)" };
          if (base.endsWith("-raw")) return { kind: "raw", label: "Original (raw, alt)" };
          if (base.endsWith("-home")) return { kind: "home", label: "Home-Thumbnail (alt)" };
          return { kind: "other", label: name };
        }

        const order = { normalized: 0, raw: 1, legacy: 2, home: 3, other: 4 };
        const files = [];
        try {
          for (const { sub, urlBase } of folders) {
            const dir = sub ? path.join(coversDir, sub) : coversDir;
            let names = [];
            try {
              names = await fs.readdir(dir);
            } catch {
              continue; // folder does not exist
            }
            for (const name of names) {
              if (!name.toLowerCase().startsWith(id) || !IMG_RE.test(name)) continue;
              const full = path.join(dir, name);
              let st;
              try {
                st = await fs.stat(full);
              } catch {
                continue;
              }
              if (!st.isFile()) continue;
              let width = null;
              let height = null;
              try {
                const meta = await sharp(full).metadata(); // header read only
                width = meta.width ?? null;
                height = meta.height ?? null;
                if (meta.orientation && meta.orientation >= 5) [width, height] = [height, width];
              } catch {}
              files.push({
                ...describe(sub, name),
                name,
                folder: sub || "covers",
                url: `${urlBase}/${encodeURIComponent(name)}?v=${Math.round(st.mtimeMs)}`,
                bytes: st.size,
                modified_at: st.mtime.toISOString(),
                width,
                height,
              });
            }
          }
          files.sort((a, b) => (order[a.kind] ?? 9) - (order[b.kind] ?? 9) || a.name.localeCompare(b.name));
          res.json({ id, files });
        } catch (e) {
          console.error("GET /api/admin/books/:id/cover-files error", e);
          res.status(500).json({ error: "cover_files_failed", detail: String(e?.message || e) });
        }
      });

      /* -------------------- draft lookup (photo/manual placeholders) -------------------- */

      // GET /api/admin/drafts/find?isbn=...&code=...&title_display=...&author_lastname=...&publisher_name_display=...
      router.get("/drafts/find", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        // Das Formular schickt isbn13/isbn10 – früher wurde nur "isbn" gelesen, die ISBN
        // war für die Suche also wirkungslos. Alle Schreibweisen (13/10/roh) zählen.
        const isbnList = isbnVariants(req.query.isbn, req.query.isbn13, req.query.isbn10);
        const isbn = isbnList.length ? isbnList[0] : "";
        const codeRaw = String(req.query.pages || req.query.code || "").trim();
        const titleDisplay = String(req.query.title_display || "").trim();
        const subtitleDisplay = String(req.query.subtitle_display || "").trim();
        const titleKeyword = String(req.query.title_keyword || "").trim();
        const authorLast = String(req.query.author_lastname || "").trim();
        const authorFirst = String(req.query.author_firstname || "").trim();
        const authorDisplay = String(req.query.name_display || req.query.author_name_display || "").trim();
        const publisherDisplay = String(req.query.publisher_name_display || "").trim();
        const publisherAbbr = String(req.query.publisher_abbr || "").trim();

        let code = null;
        if (codeRaw) {
          if (!/^[0-9]+$/.test(codeRaw)) {
            return res.status(400).json({ error: "invalid_code" });
          }
          const n = Number(codeRaw);
          if (!Number.isFinite(n) || n <= 0) {
            return res.status(400).json({ error: "invalid_code" });
          }
          code = Math.trunc(n);
        }

        if (!isbn && code == null && !titleDisplay && !subtitleDisplay && !titleKeyword && !authorLast && !authorFirst && !authorDisplay && !publisherDisplay && !publisherAbbr) {
          return res.status(400).json({ error: "missing_search_params" });
        }

        try {
          const params = [];
          const matches = [];

          // Genauigkeit für die Sortierung: gleiche ISBN > gleiche Seitenzahl > ±5 Seiten
          let isbnMatchSql = "false";
          let pageDiffSql = "NULL::int";
          if (isbnList.length) {
            params.push(isbnList);
            const p = `$${params.length}::text[]`;
            isbnMatchSql = `(
              regexp_replace(upper(coalesce(b.isbn13, '')), '[^0-9X]', '', 'g') = ANY(${p})
              OR regexp_replace(upper(coalesce(b.isbn10, '')), '[^0-9X]', '', 'g') = ANY(${p})
              OR regexp_replace(upper(coalesce(b.isbn13_raw, '')), '[^0-9X]', '', 'g') = ANY(${p})
            )`;
            matches.push(isbnMatchSql);
          }
          if (code != null) {
            params.push(code - 5, code + 5);
            matches.push(`b.pages BETWEEN $${params.length - 1} AND $${params.length}`);
            params.push(code);
            pageDiffSql = `abs(b.pages - $${params.length}::int)`;
          }

          // title_and_author=1: one combined condition (title AND author),
          // instead of OR-ing them, so "same book" matches are precise.
          const titleAndAuthor = ["1", "true"].includes(String(req.query.title_and_author || "").toLowerCase());
          let titleAuthorSql = null;
          const authorAny = authorDisplay || authorLast;
          if (titleAndAuthor && (titleDisplay || titleKeyword) && authorAny) {
            params.push(`%${titleDisplay || titleKeyword}%`);
            const pt = `$${params.length}`;
            params.push(`%${authorAny}%`);
            const pa = `$${params.length}`;
            titleAuthorSql = `(
              (b.title_display ILIKE ${pt} OR b.title_keyword ILIKE ${pt}
               OR concat_ws(' ', b.title_display, b.subtitle_display) ILIKE ${pt})
              AND (a.last_name ILIKE ${pa} OR a.name_display ILIKE ${pa}
               OR concat_ws(' ', a.first_name, a.last_name) ILIKE ${pa})
            )`;
            matches.push(titleAuthorSql);
          }

          for (const value of (titleAndAuthor ? [] : [titleDisplay, subtitleDisplay, titleKeyword])) {
            if (!value) continue;
            params.push(`%${value}%`);
            const p = `$${params.length}`;
            matches.push(`(
              b.title_display ILIKE ${p}
              OR b.subtitle_display ILIKE ${p}
              OR b.title_keyword ILIKE ${p}
              OR concat_ws(' ', b.title_display, b.subtitle_display) ILIKE ${p}
            )`);
          }

          if (!titleAndAuthor && authorLast) {
            params.push(`%${authorLast}%`);
            const p = `$${params.length}`;
            matches.push(`(
              a.last_name ILIKE ${p}
              OR a.name_display ILIKE ${p}
              OR concat_ws(' ', a.first_name, a.last_name) ILIKE ${p}
            )`);
          }
          if (!titleAndAuthor && authorFirst) {
            params.push(`%${authorFirst}%`);
            const p = `$${params.length}`;
            matches.push(`(
              a.first_name ILIKE ${p}
              OR concat_ws(' ', a.first_name, a.last_name) ILIKE ${p}
            )`);
          }
          if (!titleAndAuthor && authorDisplay) {
            params.push(`%${authorDisplay}%`);
            const p = `$${params.length}`;
            matches.push(`(
              a.name_display ILIKE ${p}
              OR concat_ws(' ', a.first_name, a.last_name) ILIKE ${p}
            )`);
          }

          if (publisherDisplay) {
            params.push(`%${publisherDisplay}%`);
            const p = `$${params.length}`;
            matches.push(`(
              p.name_display ILIKE ${p}
              OR p.name ILIKE ${p}
            )`);
          }
          if (publisherAbbr) {
            params.push(`%${publisherAbbr}%`);
            const p = `$${params.length}`;
            matches.push(`p.abbr ILIKE ${p}`);
          }

          const q = `
            SELECT
              b.id::text AS id,
              b.added_at,
              b.registered_at,
              to_jsonb(b) ->> 'wishlisted_at' AS wishlisted_at,
              b.reading_status,
              b.pages,
              b.width,
              b.height,
              b.isbn13,
              b.isbn10,
              b.isbn13_raw,
              b.title_display,
              b.subtitle_display,
              b.title_keyword,
              b.purchase_url,
              b.comment,
              b.original_language,
              b.language,
              b.page_num_pos,
              b.last_word,
              to_jsonb(b) ->> 'last_word_p75' AS last_word_p75,
              a.id::text AS author_id,
              a.first_name AS author_first_name,
              a.last_name AS author_last_name,
              a.name_display AS author_name_display,
              
              NULL::text AS barcode,
              a.author_nationality,
              a.place_of_birth,
              a.male_female,
              a.published_titles,
              a.number_of_millionsellers,
              p.id::text AS publisher_id,
              p.name AS publisher_name,
              p.name_display AS publisher_name_display,
              p.abbr AS publisher_abbr,
              ${isbnMatchSql} AS isbn_match,
              ${pageDiffSql} AS page_diff
            FROM public.books b
            LEFT JOIN public.authors a ON a.id = b.author_id
            LEFT JOIN public.publishers p ON p.id = b.publisher_id
          -- Lagereinträge UND Wunschlisten-Einträge: kommt ein gewünschtes Buch an,
          -- wird der Wunsch übernommen statt ein zweites Buch anzulegen.
          WHERE NOT EXISTS (
              SELECT 1 FROM public.barcode_assignments ba
              WHERE ba.book_id = b.id AND ba.freed_at IS NULL
            )
            -- A book can never be both reading_status='in_stock' and hold an
            -- open barcode itself (enforced by
            -- trg_prevent_open_assignment_unless_in_progress), so the check
            -- above never actually excludes anything on its own.
            --
            -- NOTE: this used to also exclude an in_stock draft once a
            -- "barcoded sibling" existed with the same ISBN/title, to stop
            -- stale already-handled drafts from resurfacing. That silently
            -- hid genuine matches too (e.g. registering a second physical
            -- copy of a book you already own one finished copy of), so a
            -- correct in_stock/pages match went missing from this list with
            -- no way to tell why. Per decision: this list must always show
            -- every in_stock book within the pages window, without
            -- exception -- any deduping/resurfacing decision belongs to the
            -- human reviewing the results, not a silent filter here.
            AND (
              (b.reading_status IN ('in_stock', 'wishlist') AND (${matches.join(" OR ")}))
              -- gelesene / abgebrochene / verlorene Bücher nur bei sicherem Treffer
              -- (gleiche ISBN oder Titel + Autor): im Formular als Vorlage für einen
              -- neuen Eintrag; sie selbst werden nie verändert
              OR (b.reading_status IN ('finished', 'abandoned', 'lost')
                  AND (${[isbnList.length ? isbnMatchSql : null, titleAuthorSql].filter(Boolean).join(" OR ") || "false"}))
            )
            -- genaueste Treffer zuerst, damit ein älterer Lagereintrag mit gleicher
            -- ISBN/Seitenzahl nicht hinter neueren "ähnlichen" Büchern verschwindet
            ORDER BY isbn_match DESC,
                     (b.reading_status IN ('finished', 'abandoned', 'lost')) ASC, -- Vorlagen nach Lager/Wunschliste
                     page_diff ASC NULLS LAST,
                     b.registered_at DESC NULLS LAST, b.added_at DESC NULLS LAST
            LIMIT 30
          `;

          const r = await pool.query(q, params);
          const items = (r.rows || []).map((row) => ({
            ...row,
            match_reason: row.isbn_match ? "isbn" : row.page_diff === 0 ? "pages_exact" : "pages",
            width_cm: row.width != null ? row.width / 10 : null,
            height_cm: row.height != null ? row.height / 10 : null,
            coverUrl: `/uploads/covers/normalized/${row.id}.jpg`,
          }));
          return res.json({ items });
        } catch (e) {
          console.error("draft find failed", e);
          return res.status(500).json({
            error: "draft_find_failed",
            detail: String(e?.message || e),
          });
        }
      });

      /* -------------------- finalize draft (assign barcode + update) -------------------- */

      // POST /api/admin/books/:id/register
      router.post("/books/:id/register", registerExistingBook);

      /* -------------------- comments moderation -------------------- */

      // GET /api/admin/comments?status=pending|approved|rejected|spam&bookId=<uuid>&page=1&limit=50
      router.get("/comments", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        const statusRaw = String(req.query?.status || "")
          .trim()
          .toLowerCase();
        const status =
          statusRaw && ["pending", "approved", "rejected", "spam"].includes(statusRaw)
            ? statusRaw
            : null;

        const bookId =
          String(req.query?.bookId || req.query?.book_id || "").trim() || null;

        const page = clampInt(req.query?.page, { min: 1, max: 100000, def: 1 });
        const limit = clampInt(req.query?.limit, { min: 1, max: 200, def: 50 });
        const offset = (page - 1) * limit;

        try {
          const countRes = await pool.query(
            `
              SELECT count(*)::int AS total
              FROM public.book_comments c
              WHERE ($1::text IS NULL OR c.status = $1)
                AND ($2::uuid IS NULL OR c.book_id = $2::uuid)
              `,
            [status, bookId]
          );
          const totalItems = countRes.rows?.[0]?.total ?? 0;
          const pages = Math.max(1, Math.ceil(totalItems / limit));

          const listRes = await pool.query(
            `
              SELECT
                c.id::text AS id,
                c.book_id::text AS book_id,
                c.parent_id::text AS parent_id,
                c.author_name,
                c.body,
                c.status,
                c.created_at,
                c.approved_at,
                c.rejected_at,
                COALESCE(NULLIF(b.title_display,''), NULLIF(b.title_keyword,'')) AS book_title,
                a.name_display AS book_author
              FROM public.book_comments c
              LEFT JOIN public.books b ON b.id = c.book_id
              LEFT JOIN public.authors a ON a.id = b.author_id
              WHERE ($1::text IS NULL OR c.status = $1)
                AND ($2::uuid IS NULL OR c.book_id = $2::uuid)
              ORDER BY c.created_at DESC
              LIMIT $3 OFFSET $4
              `,
            [status, bookId, limit, offset]
          );

          return res.json({
            items: listRes.rows || [],
            page,
            limit,
            totalItems,
            pages,
          });
        } catch (e) {
          console.error("GET /api/admin/comments failed:", e);
          return res.status(500).json({
            error: "comments_list_failed",
            detail: String(e?.message || e),
          });
        }
      });

      // POST /api/admin/comments/:id/approve
      router.post("/comments/:id/approve", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        const id = String(req.params.id || "").trim();
        if (!id) return res.status(400).json({ error: "missing_id" });

        try {
          const r = await pool.query(
            `
              UPDATE public.book_comments
              SET status='approved', approved_at=now(), rejected_at=NULL
              WHERE id = $1::uuid
              RETURNING id::text AS id, status, approved_at
              `,
            [id]
          );
          if (!r.rows?.[0]) return res.status(404).json({ error: "not_found" });
          return res.json({ ok: true, ...r.rows[0] });
        } catch (e) {
          return res
            .status(500)
            .json({ error: "approve_failed", detail: String(e?.message || e) });
        }
      });

      // POST /api/admin/comments/:id/reject
      router.post("/comments/:id/reject", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        const id = String(req.params.id || "").trim();
        if (!id) return res.status(400).json({ error: "missing_id" });

        try {
          const r = await pool.query(
            `
              UPDATE public.book_comments
              SET status='rejected', rejected_at=now()
              WHERE id = $1::uuid
              RETURNING id::text AS id, status, rejected_at
              `,
            [id]
          );
          if (!r.rows?.[0]) return res.status(404).json({ error: "not_found" });
          return res.json({ ok: true, ...r.rows[0] });
        } catch (e) {
          return res
            .status(500)
            .json({ error: "reject_failed", detail: String(e?.message || e) });
        }
      });

      /* -------------------- activities today -------------------- */

      // GET /api/admin/activity/today  – Tageszahlen (Europe/Berlin)
      //   uploaded:   heute am iPhone fotografiert und hochgeladen (raw.capture.coverUploadedAt
      //               heute, keine Wishlist) – auch wenn danach registriert (zählt dann zusätzlich
      //               unter registered). Bücher, die nur registriert werden, zählen NICHT.
      //   wishlist:   heute auf die Wishlist gesetzt (added_at heute, reading_status = wishlist)
      //   enriched:   heute Daten hinzugefügt, z. B. neue Physical ID (enriched_at heute,
      //               gesetzt per Trigger, siehe V20261013_02__books_enriched_at.sql)
      //   registered: heute registriert mit Barcode (registered_at heute + Barcode-Zuordnung)
      //   abandoned:  heute als abgebrochen markiert (reading_status_updated_at heute)
      router.get("/activity/today", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });
        const TODAY = `(now() AT TIME ZONE 'Europe/Berlin')::date`;
        // Upload = heute am iPhone fotografiert und hochgeladen. Cover-Fotos kommen nur
        // über das iPhone-Formular; POST /books/:id/cover setzt raw.capture.coverUploadedAt.
        const UPLOAD_SQL = `
          SELECT count(*)::int AS n FROM public.books b
          WHERE b.raw->'capture'->>'coverUploadedAt' IS NOT NULL
            AND ((b.raw->'capture'->>'coverUploadedAt')::timestamptz AT TIME ZONE 'Europe/Berlin')::date = ${TODAY}
            AND b.reading_status::text IS DISTINCT FROM 'wishlist'`;
        const countToday = (col, extra = "") => `
          SELECT count(*)::int AS n FROM public.books b
          WHERE b.${col} >= now() - interval '2 days'
            AND (b.${col} AT TIME ZONE 'Europe/Berlin')::date = ${TODAY} ${extra}`;
        // jede Zahl einzeln: fehlt z. B. die Spalte enriched_at (Migration
        // V20261013_02 noch nicht eingespielt), kommen die anderen trotzdem
        const one = async (key, sql) => {
          try {
            const { rows } = await pool.query(sql);
            return [key, rows[0]?.n ?? 0];
          } catch (e) {
            console.error(`activity/today ${key}:`, e?.message || e);
            return [key, null];
          }
        };
        const result = Object.fromEntries(
          await Promise.all([
            // zählt auch, wenn das Buch danach noch registriert wurde
            one("uploaded", UPLOAD_SQL),
            // Wishlist = eigene Kategorie (kein physisches Exemplar, zählt nicht als Upload)
            // Zeitpunkt = wishlisted_at (V20261129_02); added_at gilt nur für physische Bücher
            one("wishlist", countToday("wishlisted_at", "AND b.reading_status::text = 'wishlist'")),
            one("enriched", countToday("enriched_at")),
            one("registered", countToday("registered_at",
              "AND EXISTS (SELECT 1 FROM public.barcode_assignments ba WHERE ba.book_id = b.id)")),
            one("abandoned", countToday("reading_status_updated_at", "AND b.reading_status::text = 'abandoned'")),
          ])
        );
        if (Object.values(result).every((v) => v === null)) {
          return res.status(500).json({ error: "activity_today_failed" });
        }
        return res.json(result);
      });

      /* -------------------- live view (TikTok-LIVE) -------------------- */

      // Live-Warteschlange für TikTok-LIVE:
      //   /live          (Live-Ansicht, in LIVE Studio als Fensterquelle)
      //   /live/control  (Steuerseite am Handy/zweiten Tab, wird nicht gestreamt)
      //
      // Warteschlange = Bücher mit Cover-Upload (raw.capture.coverUploadedAt) ab einem
      // Startdatum, die noch im Lager sind (reading_status = in_stock) und keinen offenen
      // Barcode haben – ältester Upload zuerst. Wird ein Buch registriert (Barcode -> in_progress)
      // oder als "Müll" auf abandoned gesetzt, fällt es heraus und das nächste erscheint.
      //
      // Was im Live aufgedeckt ist (Jahr, Geschichte aus dem Kommentar), liegt nur im Speicher
      // des Servers: /live/state fragt die Datenbank nicht ab (Neon darf schlafen) und ist
      // nach einem Neustart einfach "verdeckt". Pro Buch: neues Buch = wieder verdeckt.
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      // Live zeigt immer das aktive Cover (normalized/, bei alten Büchern covers/<id>.jpg),
      // nie das Rohfoto (raw/).
      // Cache-Schlüssel = Änderungszeit der Datei, damit ein neu zugeschnittenes Cover sofort erscheint
      const liveCover = (id, v) => {
        const u = require("../utils/covers").resolveCoverUrl(id) || `/uploads/covers/normalized/${id}.jpg`;
        let mt = 0;
        try {
          const UP_ROOT = process.env.UPLOAD_ROOT || require("path").resolve(__dirname, "../../uploads");
          mt = Math.round(require("fs").statSync(require("path").join(UP_ROOT, u.replace(/^\/uploads\//, "").split("?")[0])).mtimeMs);
        } catch {}
        const key = mt || v;
        return key ? `${u}${u.includes("?") ? "&" : "?"}v=${key}` : u;
      };
      const liveState = {
        since: null, // "YYYY-MM-DD" (Europe/Berlin); null = alle fürs Live vorbereiteten Bücher
        yearBookId: null, // Jahr dieses Buchs ist aufgedeckt
        storyBookId: null, // Geschichte dieses Buchs ist eingeblendet
        storyText: "",
        skipped: [], // "Später": nur Reihenfolge, kein Status – ans Ende der Warteschlange
        roulette: null, // Roulette: { bookId, kind: "price"|"year", segs, target, dur, jitter, at }
        celebrate: null, // Feuerwerk: { name, at }
        reading: null, // Probelesen: { bookId, minutes, at }
        result: null, // Entscheidung: { kind: "keep"|"stay"|"trash", bookId, title, author, cover, barcode, at }
        // Tryout: "new" = Warteschlange der fürs Live vorbereiteten Bücher (in_stock),
        //         "stock" = Bestand (in_progress, Cover schon ab): Buch wird per Barcode geladen,
        //         die Zuschauer sehen erst nur das Seitenbündel, dann wird das Cover aufgedeckt.
        //         "studio" = Photo Studio: das neueste Handy-Upload seit studioSince erscheint
        //         sofort zugeschnitten, Seitenzahl wird per Knopf aufgedeckt.
        // Nach Neustart/Deploy direkt im Photo Studio; Uploads ab Serverstart zählen
        mode: "studio",
        stockBookId: null,
        stockRevealed: false,
        studioSince: Date.now(), // ms; Uploads ab hier zählen im Photo Studio
        studioPagesBookId: null, // Seitenzahl dieses Buchs ist aufgedeckt
        prophecy: null, // "Will I read it?" – Zuschauer sagen voraus: { bookId, dur, at }
        ai: null, // KI-Prognose: { bookId, revealed, at, data } – data geht erst nach dem Aufdecken raus
        coverFix: null, // Cover-Werkstatt im Live: { bookId, phase: "working"|"done", before, after, at }
        at: 0,
      };
      const publicState = () => ({
        since: liveState.since,
        yearBookId: liveState.yearBookId,
        storyBookId: liveState.storyBookId,
        storyText: liveState.storyText,
        skipped: liveState.skipped.length,
        roulette: liveState.roulette,
        celebrate: liveState.celebrate,
        reading: liveState.reading,
        result: liveState.result,
        mode: liveState.mode,
        stockBookId: liveState.stockBookId,
        stockRevealed: liveState.stockRevealed,
        studioSince: liveState.studioSince,
        studioPagesBookId: liveState.studioPagesBookId,
        prophecy: liveState.prophecy,
        // KI-Prognose: verdeckt nur "liegt bereit", Zahl und Gründe erst nach dem Aufdecken
        ai: liveState.ai
          ? {
              bookId: liveState.ai.bookId,
              ready: !!liveState.ai.data,
              revealed: !!liveState.ai.revealed,
              at: liveState.ai.at,
              data: liveState.ai.revealed ? liveState.ai.data : null,
            }
          : null,
        coverFix: liveState.coverFix,
        at: liveState.at,
      });

      // Photo Studio: Zuschnitt-Vorschlag im Hintergrund erzeugen (höchstens einmal gleichzeitig je Buch)
      const studioBusy = new Set();
      function studioPropose(id, force = false) {
        if (studioBusy.has(id)) return;
        studioBusy.add(id);
        const cc = require("../services/coverCrop");
        cc.propose(id, { force })
          // Photo Studio: der Vorschlag gilt sofort als übernommen ("✔ Passt" muss niemand drücken);
          // "✎ Korrigieren" bleibt jederzeit möglich und überschreibt ihn.
          .then(async (st) => {
            if (!st || st.state !== "proposed" || !validQuad(st.quad)) return;
            await cc.accept(id, st.quad, st.rot || 0);
          })
          .catch((e) => console.error("[studio] auto-crop failed", id, e?.message || e))
          .finally(() => {
            studioBusy.delete(id);
            liveState.at = Date.now();
          });
      }

      router.get("/live/state", (_req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.json(publicState());
      });

      // POST /api/admin/live/reveal  { bookId, what: "year"|"story", show: true|false }
      router.post("/live/reveal", async (req, res) => {
        const what = String(req.body?.what || "");
        const show = req.body?.show === true;
        const bookId = String(req.body?.bookId || "").trim().toLowerCase();
        if (!["year", "story"].includes(what)) return res.status(400).json({ error: "invalid_what" });
        if (show && !UUID_RE.test(bookId)) return res.status(400).json({ error: "invalid_id" });

        if (what === "year") {
          liveState.yearBookId = show ? bookId : null;
        } else if (!show) {
          liveState.storyBookId = null;
          liveState.storyText = "";
        } else {
          const pool = req.app.get("pgPool");
          if (!pool) return res.status(500).json({ error: "pgPool missing" });
          try {
            const { rows } = await pool.query(`SELECT comment FROM public.books WHERE id = $1::uuid`, [bookId]);
            if (!rows.length) return res.status(404).json({ error: "book_not_found" });
            const text = String(rows[0].comment || "").trim();
            if (!text) {
              return res.status(422).json({ error: "no_story", message: "Zu diesem Buch gibt es keinen Kommentar." });
            }
            // Live auf Englisch: Kommentar (deutsch notiert) übersetzt einblenden, sonst Original
            const en = await require("../services/titleTranslate").toEnglish(text);
            liveState.storyBookId = bookId;
            liveState.storyText = en?.text || text;
          } catch (e) {
            console.error("POST /api/admin/live/reveal error", e);
            return res.status(500).json({ error: "live_reveal_failed" });
          }
        }
        liveState.at = Date.now();
        return res.json(publicState());
      });

      // POST /api/admin/live/roulette  { bookId, kind: "price"|"year", segs: [...], target, dur }  – Scheibe drehen
      //      /api/admin/live/roulette  { stop: true }                                  – Scheibe ausblenden
      // Die Live-Ansicht dreht die Scheibe dur Sekunden und hält auf segs[target] (dem echten Preis).
      router.post("/live/roulette", (req, res) => {
        if (req.body?.stop === true) {
          liveState.roulette = null;
          liveState.at = Date.now();
          return res.json(publicState());
        }
        const bookId = String(req.body?.bookId || "").trim().toLowerCase();
        const segs = Array.isArray(req.body?.segs)
          ? req.body.segs.map((x) => String(x ?? "").trim().slice(0, 12)).filter(Boolean)
          : [];
        const target = Number(req.body?.target);
        const dur = Math.min(30, Math.max(5, Number(req.body?.dur) || 15));
        if (!UUID_RE.test(bookId)) return res.status(400).json({ error: "invalid_id" });
        if (segs.length < 4 || segs.length > 16) return res.status(400).json({ error: "segs_4_to_16" });
        if (!Number.isInteger(target) || target < 0 || target >= segs.length) {
          return res.status(400).json({ error: "invalid_target" });
        }
        const at = Date.now();
        // price = Flohmarkt-Kaufpreis ("Paid"), new = Neupreis, used = Online gebraucht (eBay), year = gedruckt
        const kind = ["price", "new", "used", "year"].includes(req.body?.kind) ? req.body.kind : "price";
        // Vergleich nach dem Stopp: fertige Anzeigetexte von der Steuerseite (nur was bekannt ist)
        const cmp = req.body?.compare && typeof req.body.compare === "object" ? req.body.compare : null;
        const clip = (x, n = 28) => (x == null || String(x).trim() === "" ? null : String(x).trim().slice(0, n));
        const compare = cmp
          ? {
              new: clip(cmp.new),
              newEuro: clip(cmp.newEuro),
              used: clip(cmp.used),
              usedCount: Number.isInteger(Number(cmp.usedCount)) ? Math.max(0, Math.min(999, Number(cmp.usedCount))) : null,
              paid: clip(cmp.paid),
              saved: Number.isFinite(Number(cmp.saved)) ? Math.max(0, Math.min(100, Math.round(Number(cmp.saved)))) : null,
            }
          : null;
        liveState.roulette = { bookId, kind, segs, target, dur, jitter: Math.random() - 0.5, at, compare };
        liveState.at = at;
        return res.json(publicState());
      });

      // POST /api/admin/live/celebrate  { name? }  – Feuerwerk in der Live-Ansicht ("Richtig geraten!")
      router.post("/live/celebrate", (req, res) => {
        const name = String(req.body?.name ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
        liveState.celebrate = { name, at: Date.now() };
        liveState.at = liveState.celebrate.at;
        return res.json(publicState());
      });

      // POST /api/admin/live/read  { bookId, minutes }  – Probelesen starten (Uhr im Live)
      //                           { stop: true }       – Probelesen beenden
      // POST /api/admin/live/prophecy  { bookId, dur }  – "Will I read it?" Zuschauer tippen Lesen/Müll
      //      /api/admin/live/prophecy  { stop: true }
      // Bleibt stehen, bis die Entscheidung (Behalten/Müll) fällt oder gestoppt wird.
      router.post("/live/prophecy", async (req, res) => {
        if (req.body?.stop === true) {
          liveState.prophecy = null;
        } else {
          const bookId = String(req.body?.bookId || "").trim().toLowerCase();
          if (!UUID_RE.test(bookId)) return res.status(400).json({ error: "invalid_id" });
          const dur = Math.min(60, Math.max(5, Number(req.body?.dur) || 20));
          liveState.prophecy = { bookId, dur, at: Date.now() };
          liveState.roulette = null;
          // Mit der Abstimmung legt sich auch die KI fest – verdeckt, auch für die Steuerung
          if (liveState.ai?.bookId !== bookId) await prepareAi(req, bookId);
        }
        liveState.at = Date.now();
        return res.json(publicState());
      });

      async function prepareAi(req, bookId) {
        const pool = req.app.get("pgPool");
        liveState.ai = { bookId, revealed: false, at: Date.now(), data: null };
        if (!pool) return;
        try {
          const data = await require("../services/readPredict").getOrFreeze(pool, bookId);
          if (liveState.ai?.bookId === bookId) liveState.ai.data = data || null;
        } catch (e) {
          console.error("[live] ai prediction failed", bookId, e?.message || e);
        }
      }

      // POST /api/admin/live/ai  { bookId }  – KI-Prognose verdeckt festlegen (eingefroren je Buch)
      //      /api/admin/live/ai  { reveal: true } – aufdecken (erst dann sehen Steuerung und Zuschauer sie)
      //      /api/admin/live/ai  { stop: true }   – ausblenden
      router.post("/live/ai", async (req, res) => {
        const b = req.body || {};
        if (b.stop === true) {
          liveState.ai = null;
        } else if (b.reveal === true) {
          if (!liveState.ai?.data) return res.status(409).json({ error: "ai_not_ready", message: "Keine KI-Prognose bereit." });
          liveState.ai.revealed = true;
          liveState.ai.at = Date.now();
        } else {
          const bookId = String(b.bookId || "").trim().toLowerCase();
          if (!UUID_RE.test(bookId)) return res.status(400).json({ error: "invalid_id" });
          await prepareAi(req, bookId);
          if (!liveState.ai?.data) {
            liveState.at = Date.now();
            return res.status(500).json({ error: "ai_failed", message: "KI-Prognose konnte nicht berechnet werden." });
          }
        }
        liveState.at = Date.now();
        return res.json(publicState());
      });

      router.post("/live/read", (req, res) => {
        const b = req.body || {};
        if (b.stop) {
          liveState.reading = null;
        } else {
          const bookId = String(b.bookId || "").trim();
          if (!UUID_RE.test(bookId)) return res.status(400).json({ error: "invalid_book_id" });
          const minutes = Math.min(30, Math.max(0, Math.round(Number(b.minutes) || 0))); // 0 = ohne Uhr
          liveState.reading = { bookId, minutes, at: Date.now() };
        }
        liveState.at = Date.now();
        return res.json(publicState());
      });

      // POST /api/admin/live/result  { bookId, kind: "keep"|"trash" }
      //   Nach der Entscheidung zeigt die Live-Ansicht ein paar Sekunden "Behalten ✔ + Barcode"
      //   bzw. "Aussortiert ✗". Das Buch ist dann schon aus der Warteschlange (in_progress bzw.
      //   abandoned), deshalb wird hier ein Schnappschuss (Titel, Cover, Barcode) gespeichert.
      //   Der Barcode kommt aus der Datenbank, nicht vom Handy.
      router.post("/live/result", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });
        const bookId = String(req.body?.bookId || "").trim();
        const kind = ["keep", "stay", "trash"].includes(req.body?.kind) ? req.body.kind : null;
        if (!UUID_RE.test(bookId) || !kind) return res.status(400).json({ error: "invalid_input" });
        try {
          const { rows } = await pool.query(
            `
            SELECT b.id::text AS id, b.reading_status::text AS status,
              COALESCE(NULLIF(b.title_display, ''), NULLIF(b.title_keyword, '')) AS title,
              (SELECT a.name_display FROM public.authors a WHERE a.id = b.author_id) AS author,
              (SELECT tt.title FROM public.book_title_translations tt WHERE tt.book_id = b.id AND tt.locale = 'en') AS title_en,
              (b.raw->'capture'->>'coverUploadedAt') AS uploaded_at,
              (SELECT ba.barcode FROM public.barcode_assignments ba
                WHERE ba.book_id = b.id AND ba.freed_at IS NULL
                ORDER BY ba.assigned_at DESC NULLS LAST LIMIT 1) AS barcode
            FROM public.books b WHERE b.id = $1::uuid
            `,
            [bookId]
          );
          const r = rows[0];
          if (!r) return res.status(404).json({ error: "not_found" });
          const expected = kind === "trash" ? "abandoned" : "in_progress";
          if (r.status !== expected) {
            return res.status(409).json({ error: "status_mismatch", message: `Buch ist "${r.status}", erwartet "${expected}".` });
          }
          const v = r.uploaded_at ? Date.parse(r.uploaded_at) || 0 : 0;
          liveState.result = {
            kind,
            bookId,
            title: r.title || null,
            titleEn: r.title_en || null,
            author: r.author || null,
            cover: liveCover(r.id, v),
            barcode: kind === "keep" ? r.barcode || null : null,
            at: Date.now(),
          };
          if (liveState.reading?.bookId === bookId) liveState.reading = null;
          // Prophezeiung bleibt als Auflösung in der Ergebnis-Einblendung sichtbar
          if (liveState.prophecy?.bookId === bookId) {
            liveState.result.prophecy = true;
            liveState.prophecy = null;
          }
          // Bestand: nach dem Urteil wartet die Ansicht auf das nächste Bündel
          if (liveState.stockBookId === bookId) {
            liveState.stockBookId = null;
            liveState.stockRevealed = false;
          }
          liveState.at = liveState.result.at;
          return res.json(publicState());
        } catch (e) {
          console.error("POST /api/admin/live/result error", e);
          return res.status(500).json({ error: "live_result_failed" });
        }
      });

      // ---------- Cover-Werkstatt (services/coverCrop.js) ----------
      // Rohfoto -> automatischer Vorschlag -> Bestätigung/Korrektur -> aktives Cover.
      const coverCrop = require("../services/coverCrop");
      const { resolveCoverUrl } = require("../utils/covers");
      const validQuad = (q) =>
        Array.isArray(q) &&
        q.length === 4 &&
        q.every((p) => Array.isArray(p) && p.length === 2 && p.every((n) => Number.isFinite(n) && n >= -0.05 && n <= 1.05));

      // GET /api/admin/covers/crop/:id  – Stand + Vorschlag (wird beim ersten Aufruf erzeugt, ~1–2 s)
      router.get("/covers/crop/:id", async (req, res) => {
        const id = String(req.params.id || "");
        if (!UUID_RE.test(id)) return res.status(400).json({ error: "invalid_book_id" });
        try {
          let info = coverCrop.info(id);
          if (!info.raw) return res.status(404).json({ error: "no_photo", message: "Kein Cover-Foto vorhanden." });
          if (!info.state) {
            await coverCrop.propose(id);
            info = coverCrop.info(id);
          }
          return res.json({ ...info, active: resolveCoverUrl(id) || null });
        } catch (e) {
          console.error("GET /api/admin/covers/crop error", e);
          return res.status(500).json({ error: "crop_failed", message: String(e?.message || e) });
        }
      });

      // POST /api/admin/covers/crop/:id/propose  – automatisch neu erkennen
      router.post("/covers/crop/:id/propose", async (req, res) => {
        const id = String(req.params.id || "");
        if (!UUID_RE.test(id)) return res.status(400).json({ error: "invalid_book_id" });
        try {
          const r = await coverCrop.propose(id, { force: true });
          if (!r) return res.status(404).json({ error: "no_photo" });
          return res.json({ ...coverCrop.info(id), active: resolveCoverUrl(id) || null });
        } catch (e) {
          console.error("POST /api/admin/covers/crop/propose error", e);
          return res.status(500).json({ error: "crop_failed", message: String(e?.message || e) });
        }
      });

      // POST /api/admin/covers/crop/:id/accept  { quad?, rot? }
      //   Ohne quad: der gespeicherte Vorschlag ("✔ Passt"). Wird das aktive Cover (Website + Live).
      //   Läuft das Buch gerade im Live, zeigt die Live-Ansicht Vorher -> Nachher.
      router.post("/covers/crop/:id/accept", async (req, res) => {
        const id = String(req.params.id || "");
        if (!UUID_RE.test(id)) return res.status(400).json({ error: "invalid_book_id" });
        try {
          const st = coverCrop.info(id);
          const quad = req.body?.quad ?? st.quad;
          if (!validQuad(quad)) return res.status(400).json({ error: "invalid_quad" });
          const rot = Math.round(Number(req.body?.rot ?? st.rot ?? 0)) || 0;
          const before = liveState.coverFix?.bookId === id && liveState.coverFix.before ? liveState.coverFix.before : st.raw;
          const r = await coverCrop.accept(id, quad, rot);
          const pool = req.app.get("pgPool");
          if (pool) await pool.query(`UPDATE public.books SET updated_at = now() WHERE id = $1::uuid`, [id]).catch(() => {});
          // Vorher -> Nachher nur, wenn die Korrektur im Live angekündigt wurde (/live/coverfix);
          // vor dem Aufdecken wird still korrigiert, damit das Cover nichts verrät.
          if (liveState.coverFix?.bookId === id) {
            liveState.coverFix = { bookId: id, phase: "done", before, after: r.cover, at: Date.now() };
            liveState.at = Date.now();
          }
          return res.json({ ...coverCrop.info(id), active: r.cover });
        } catch (e) {
          console.error("POST /api/admin/covers/crop/accept error", e);
          return res.status(500).json({ error: "crop_failed", message: String(e?.message || e) });
        }
      });

      // POST /api/admin/live/coverfix  { bookId } | { stop: true }  – Live: "Restoring the cover …"
      router.post("/live/coverfix", (req, res) => {
        if (req.body?.stop) {
          liveState.coverFix = null;
        } else {
          const bookId = String(req.body?.bookId || "");
          if (!UUID_RE.test(bookId)) return res.status(400).json({ error: "invalid_book_id" });
          liveState.coverFix = { bookId, phase: "working", before: coverCrop.info(bookId).raw, after: null, at: Date.now() };
        }
        liveState.at = Date.now();
        return res.json(publicState());
      });

      // GET /api/admin/covers/review?scope=in_progress|in_stock|all&open=1&limit=48&offset=0
      //   Prüfgalerie: Bücher mit Foto, Vorschlag und Stand (ungeprüfte zuerst).
      router.get("/covers/review", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });
        const scope = ["in_progress", "in_stock", "all"].includes(req.query.scope) ? req.query.scope : "in_progress";
        const open = req.query.open !== "0";
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 48));
        const offset = Math.max(0, Number(req.query.offset) || 0);
        try {
          const { rows } = await pool.query(
            `
            SELECT b.id::text AS id, b.reading_status::text AS status,
              COALESCE(NULLIF(b.title_display, ''), NULLIF(b.title_keyword, '')) AS title,
              (SELECT a.name_display FROM public.authors a WHERE a.id = b.author_id) AS author
            FROM public.books b
            WHERE ($1 = 'all' AND b.reading_status::text IN ('in_progress', 'in_stock')) OR b.reading_status::text = $1
            ORDER BY b.updated_at DESC NULLS LAST
            `,
            [scope]
          );
          const all = rows
            .map((r) => ({ ...r, ...coverCrop.info(r.id), active: resolveCoverUrl(r.id) || null }))
            .filter((r) => r.raw);
          const list = open ? all.filter((r) => r.state !== "accepted") : all;
          // Ungeprüft mit niedriger Sicherheit zuerst, dann ohne Vorschlag, dann der Rest
          list.sort((a, b) => (a.conf ?? 2) - (b.conf ?? 2));
          return res.json({
            total: all.length,
            accepted: all.filter((r) => r.state === "accepted").length,
            open: all.filter((r) => r.state !== "accepted").length,
            items: list.slice(offset, offset + limit),
          });
        } catch (e) {
          console.error("GET /api/admin/covers/review error", e);
          return res.status(500).json({ error: "review_failed" });
        }
      });

      // POST /api/admin/live/studio/pages  { bookId, show }  – Photo Studio: Seitenzahl aufdecken
      router.post("/live/studio/pages", (req, res) => {
        const show = req.body?.show !== false;
        const bookId = String(req.body?.bookId || "").trim().toLowerCase();
        if (show && !UUID_RE.test(bookId)) return res.status(400).json({ error: "invalid_id" });
        liveState.studioPagesBookId = show ? bookId : null;
        liveState.at = Date.now();
        return res.json(publicState());
      });

      // POST /api/admin/live/studio/restart  – Photo Studio: wieder auf das nächste Upload warten
      router.post("/live/studio/restart", (_req, res) => {
        liveState.mode = "studio";
        liveState.studioSince = Date.now();
        liveState.studioPagesBookId = null;
        liveState.prophecy = null;
        liveState.ai = null;
        liveState.result = null;
        liveState.coverFix = null;
        liveState.at = Date.now();
        return res.json(publicState());
      });

      // POST /api/admin/live/mode  { mode: "new"|"stock"|"studio" }  – Tryout mit neuen Büchern oder Bestand
      router.post("/live/mode", (req, res) => {
        const mode = ["stock", "studio"].includes(req.body?.mode) ? req.body.mode : "new";
        if (mode !== liveState.mode) {
          liveState.mode = mode;
          liveState.studioSince = mode === "studio" ? Date.now() : null;
          liveState.studioPagesBookId = null;
          liveState.coverFix = null;
          liveState.stockBookId = null;
          liveState.stockRevealed = false;
          liveState.reading = null;
          liveState.roulette = null;
        }
        liveState.at = Date.now();
        return res.json(publicState());
      });

      // POST /api/admin/live/stock/load  { barcode }  – Bestand: Seitenbündel per Barcode laden.
      //   Nur Bücher in_progress mit diesem (nicht freigegebenen) Barcode. Das Cover bleibt
      //   verdeckt, bis /live/stock/reveal kommt.
      router.post("/live/stock/load", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });
        const code = String(req.body?.barcode ?? "").replace(/\s+/g, "").trim();
        if (!code || code.length > 32) return res.status(400).json({ error: "invalid_barcode" });
        try {
          const { rows } = await pool.query(
            `
            SELECT b.id::text AS id, b.reading_status::text AS status,
              COALESCE(NULLIF(b.title_display, ''), NULLIF(b.title_keyword, '')) AS title
            FROM public.barcode_assignments ba
            JOIN public.books b ON b.id = ba.book_id
            WHERE lower(ba.barcode) = lower($1) AND ba.freed_at IS NULL
            ORDER BY ba.assigned_at DESC NULLS LAST
            LIMIT 1
            `,
            [code]
          );
          const r = rows[0];
          if (!r) return res.status(404).json({ error: "not_found", message: `Kein Buch mit Barcode "${code}" gefunden.` });
          if (r.status !== "in_progress") {
            return res.status(409).json({ error: "not_in_progress", message: `"${r.title}" ist "${r.status}", nicht in_progress.` });
          }
          liveState.mode = "stock";
          liveState.stockBookId = r.id;
          liveState.stockRevealed = false;
          liveState.coverFix = null;
          liveState.reading = null;
          liveState.roulette = null;
          liveState.yearBookId = null;
          liveState.storyBookId = null;
          liveState.storyText = "";
          liveState.at = Date.now();
          return res.json({ ...publicState(), loaded: { id: r.id, title: r.title } });
        } catch (e) {
          console.error("POST /api/admin/live/stock/load error", e);
          return res.status(500).json({ error: "live_stock_load_failed" });
        }
      });

      // POST /api/admin/live/stock/reveal  { show: true|false }  – Cover + Buchkarte aufdecken
      router.post("/live/stock/reveal", (req, res) => {
        if (!liveState.stockBookId) return res.status(409).json({ error: "no_book_loaded" });
        liveState.stockRevealed = req.body?.show !== false;
        liveState.at = Date.now();
        return res.json(publicState());
      });

      // POST /api/admin/live/later  { bookId }  – Buch ans Ende der Warteschlange ("Später")
      //      /api/admin/live/later  { reset: true } – alle wieder in Upload-Reihenfolge
      // Ändert keine Buchdaten; liegt nur im Server-Speicher (Neustart = Upload-Reihenfolge).
      router.post("/live/later", (req, res) => {
        if (req.body?.reset === true) {
          liveState.skipped = [];
        } else {
          const bookId = String(req.body?.bookId || "").trim().toLowerCase();
          if (!UUID_RE.test(bookId)) return res.status(400).json({ error: "invalid_id" });
          liveState.skipped = liveState.skipped.filter((x) => x !== bookId).concat(bookId);
        }
        liveState.at = Date.now();
        return res.json(publicState());
      });

      // POST /api/admin/live/queue  { since: "YYYY-MM-DD" | null }
      router.post("/live/queue", (req, res) => {
        const since = req.body?.since == null || req.body.since === "" ? null : String(req.body.since);
        if (since !== null && !/^\d{4}-\d{2}-\d{2}$/.test(since)) {
          return res.status(400).json({ error: "invalid_since" });
        }
        liveState.since = since;
        liveState.at = Date.now();
        return res.json(publicState());
      });

      // WHERE-Teil der Warteschlange (gemeinsam für /live/current und /live/box)
      function liveQueueSql() {
        const UP = `(b.raw->'capture'->>'coverUploadedAt')`;
        // Nur fürs Live vorbereitete Bücher (Register-Menü, live_ready_at). Ohne Startdatum
        // kommen alle vorbereiteten Bücher dran, egal wie alt der Upload ist.
        const sinceCond = liveState.since
          ? `AND (${UP})::timestamptz >= ($1::date::timestamp AT TIME ZONE 'Europe/Berlin')`
          : "";
        const params = liveState.since ? [liveState.since] : [];
        params.push(liveState.skipped);
        const skipIdx = params.length;
        return {
          UP,
          params,
          // übersprungene Bücher ("Später") ans Ende, sonst ältester Upload zuerst
          ORDER: `(b.id::text = ANY($${skipIdx}::text[])) ASC, (${UP})::timestamptz ASC, b.id`,
          QUEUE: `
          FROM public.books b
          WHERE ${UP} IS NOT NULL
            ${sinceCond}
            AND (to_jsonb(b)->>'live_ready_at') IS NOT NULL
            AND b.reading_status::text = 'in_stock'
            AND NOT EXISTS (
              SELECT 1 FROM public.barcode_assignments ba
              WHERE ba.book_id = b.id AND ba.freed_at IS NULL
            )`,
        };
      }

      // GET /api/admin/live/box – alle Bücher der Warteschlange in Live-Reihenfolge
      // (zum Packen der Kiste: Nr. 1 kommt zuerst dran). Höchstens 200.
      //   ?full=1 liefert zusätzlich ISBN, Verlag, Jahre und Kommentar (Export für die Recherche).
      router.get("/live/box", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });
        const { UP, QUEUE, ORDER, params } = liveQueueSql();
        try {
          const { rows } = await pool.query(
            `
            SELECT b.id::text AS id,
              COALESCE(NULLIF(b.title_display, ''), NULLIF(b.title_keyword, '')) AS title,
              (SELECT a.name_display FROM public.authors a WHERE a.id = b.author_id) AS author,
              (SELECT COALESCE(NULLIF(p.name_display, ''), p.name) FROM public.publishers p WHERE p.id = b.publisher_id) AS publisher,
              NULLIF(b.subtitle_display, '') AS subtitle,
              b.isbn13, b.isbn10,
              b.pages,
              to_jsonb(b)->>'year_first_published' AS year_first_published,
              to_jsonb(b)->>'edition_year' AS edition_year,
              to_jsonb(b)->>'purchase_price' AS purchase_price,
              b.comment,
              ${UP} AS uploaded_at
            ${QUEUE}
            ORDER BY ${ORDER}
            LIMIT 200
            `,
            params
          );
          res.setHeader("Cache-Control", "no-store");
          return res.json({
            since: liveState.since,
            items: rows.map((r, i) => ({
              nr: i + 1,
              id: r.id,
              later: liveState.skipped.includes(r.id),
              title: r.title || null,
              author: r.author || null,
              pages: r.pages ?? null,
              ...(req.query.full === "1"
                ? {
                    subtitle: r.subtitle || null,
                    publisher: r.publisher || null,
                    isbn13: r.isbn13 || null,
                    isbn10: r.isbn10 || null,
                    year_first_published: r.year_first_published ? Number(r.year_first_published) : null,
                    edition_year: r.edition_year ? Number(r.edition_year) : null,
                    purchase_price: r.purchase_price != null ? Number(r.purchase_price) : null,
                    comment: r.comment || null,
                  }
                : {}),
              uploadedAt: r.uploaded_at,
              cover: `/uploads/covers/normalized/${r.id}-home.jpg?v=${Date.parse(r.uploaded_at) || 0}`,
            })),
          });
        } catch (e) {
          console.error("GET /api/admin/live/box error", e);
          return res.status(500).json({ error: "live_box_failed" });
        }
      });

      // GET /api/admin/live/current  – erstes Buch der Warteschlange + Anzahl
      //   ?control=1 liefert zusätzlich den Kommentar (nur für die Steuerseite)
      router.get("/live/current", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });
        const { UP, QUEUE, ORDER, params } = liveQueueSql();
        const stock = liveState.mode === "stock";
        const studio = liveState.mode === "studio";
        const control = req.query.control === "1";
        try {
          const { rows } = await pool.query(
            `
            SELECT
              b.id::text AS id,
              NULLIF(b.original_title, '') AS original_title,
              NULLIF(to_jsonb(b)->>'language', '') AS language,
              NULLIF(to_jsonb(b)->>'original_language', '') AS original_language,
              (SELECT tt.title FROM public.book_title_translations tt WHERE tt.book_id = b.id AND tt.locale = 'en') AS title_en,
              (SELECT tt.title_kind FROM public.book_title_translations tt WHERE tt.book_id = b.id AND tt.locale = 'en') AS title_en_kind,
              NULLIF(a.author_nationality, '') AS author_nationality,
              a.birth_date::text AS author_birth,
              a.death_date::text AS author_death,
              (SELECT NULLIF(btrim(g.genre_display), '') FROM public.genres g WHERE g.id = b.genre_id) AS genre,
              (SELECT ba.barcode FROM public.barcode_assignments ba
                WHERE ba.book_id = b.id AND ba.freed_at IS NULL
                ORDER BY ba.assigned_at DESC NULLS LAST LIMIT 1) AS barcode,
              COALESCE(NULLIF(b.title_display, ''), NULLIF(b.title_keyword, '')) AS title,
              NULLIF(b.subtitle_display, '') AS subtitle,
              a.name_display AS author,
              COALESCE(NULLIF(p.name_display, ''), NULLIF(p.name, '')) AS publisher,
              b.pages,
              to_jsonb(b)->>'year_first_published' AS year,
              to_jsonb(b)->>'edition_year' AS edition_year,
              to_jsonb(b)->>'purchase_price' AS purchase_price,
              to_jsonb(b)->>'purchase_price_unknown' AS purchase_price_unknown,
              to_jsonb(b)->>'new_price' AS new_price,
              to_jsonb(b)->>'new_price_currency' AS new_price_currency,
              to_jsonb(b)->>'new_price_source' AS new_price_source,
              to_jsonb(b)->>'used_price_median' AS used_price_median,
              to_jsonb(b)->>'used_price_count' AS used_price_count,
              b.comment,
              ${UP} AS uploaded_at
            FROM public.books b
            LEFT JOIN public.authors a ON a.id = b.author_id
            LEFT JOIN public.publishers p ON p.id = b.publisher_id
            WHERE ${
              stock
                ? "b.id = $1::uuid"
                : studio
                ? `b.id = (SELECT b2.id FROM public.books b2
                     WHERE (b2.raw->'capture'->>'coverUploadedAt') IS NOT NULL
                       AND (b2.raw->'capture'->>'coverUploadedAt')::timestamptz >= to_timestamp($1::double precision / 1000)
                     ORDER BY (b2.raw->'capture'->>'coverUploadedAt')::timestamptz DESC LIMIT 1)`
                : `b.id = (SELECT b.id ${QUEUE} ORDER BY ${ORDER} LIMIT 1)`
            }
            `,
            stock
              ? [liveState.stockBookId || "00000000-0000-0000-0000-000000000000"]
              : studio
              ? [liveState.studioSince || Date.now()]
              : params
          );
          // count braucht den Später-Parameter nicht, Postgres verlangt aber alle $n
          const { rows: cnt } = stock
            ? await pool.query(`SELECT count(*)::int AS n FROM public.books b WHERE b.reading_status::text = 'in_progress'`)
            : await pool.query(`SELECT count(*)::int AS n ${QUEUE} AND (cardinality($${params.length}::text[]) >= 0)`, params);
          const r = rows[0];
          // Live auf Englisch: fehlenden englischen Titel und Untertitel sofort übersetzen (DeepL,
          // zwischengespeichert). Ohne DEEPL_API_KEY bleibt es beim Original.
          if (r && !(stock && !liveState.stockRevealed && !control)) {
            const tt = require("../services/titleTranslate");
            const lang = String(r.original_language || r.language || "").toLowerCase();
            if (r.title && !r.title_en && lang !== "en") {
              const t = await tt.titleForLive(pool, r.id, r.title);
              if (t) {
                r.title_en = t.title;
                r.title_en_kind = t.kind;
              }
            }
            if (r.subtitle && lang !== "en") {
              const st = await tt.toEnglish(r.subtitle);
              r.subtitle_en = st?.text || null;
            }
          }
          // Photo Studio: frisches Upload, Cover zugeschnitten (Vorschlag, nach "✔ Passt" das aktive)
          if (studio) {
            res.setHeader("Cache-Control", "no-store");
            if (!r) return res.json({ book: null, remaining: 0, mode: "studio" });
            const coverCrop = require("../services/coverCrop");
            const ci = coverCrop.info(r.id);
            if (!ci.state && ci.raw) studioPropose(r.id);
            const pagesOpen = control || liveState.studioPagesBookId === r.id;
            return res.json({
              book: {
                id: r.id,
                title: r.title || null,
                subtitle: r.subtitle || null,
                subtitleEn: r.subtitle_en || null,
                author: r.author || null,
                publisher: r.publisher || null,
                titleEn: r.title_en || null,
                titleEnKind: r.title_en_kind || null,
                language: r.language || null,
                originalLanguage: r.original_language || null,
                genre: r.genre || null,
                pages: pagesOpen ? r.pages ?? null : null,
                pagesKnown: r.pages != null,
                cropState: ci.state || (ci.raw ? "working" : "no_photo"),
                // nur für die Steuerseite (Moderationskarte), nie für die Live-Ansicht
                ...(control
                  ? {
                      editionYear: r.edition_year || null,
                      year: r.year || null,
                      authorNationality: r.author_nationality || null,
                      purchasePrice: r.purchase_price != null ? Number(r.purchase_price) : null,
                      newPrice: r.new_price != null ? Number(r.new_price) : null,
                      newPriceCurrency: r.new_price_currency || null,
                      comment: r.comment || "",
                    }
                  : {}),
                cover:
                  ci.state === "accepted"
                    ? liveCover(r.id, Date.parse(ci.at || 0) || 0)
                    : ci.proposal || null,
                uploadedAt: r.uploaded_at,
              },
              remaining: 0,
              mode: "studio",
            });
          }
          // Bestand, noch verdeckt: die Live-Ansicht bekommt nur die Id (für Roulette/Probelesen),
          // nichts, was das Buch verrät. Die Steuerseite sieht alles.
          if (r && stock && !liveState.stockRevealed && !control) {
            res.setHeader("Cache-Control", "no-store");
            return res.json({ book: { id: r.id, hidden: true }, remaining: cnt[0]?.n ?? 0, mode: "stock" });
          }
          const v = r?.uploaded_at ? Date.parse(r.uploaded_at) || 0 : 0;
          res.setHeader("Cache-Control", "no-store");
          return res.json({
            book: r
              ? {
                  id: r.id,
                  title: r.title || null,
                  subtitle: r.subtitle || null,
                  subtitleEn: r.subtitle_en || null,
                  author: r.author || null,
                  publisher: r.publisher || null,
                  pages: r.pages ?? null,
                  year: r.year || null,
                  editionYear: r.edition_year || null,
                  originalTitle: r.original_title || null,
                  language: r.language || null,
                  originalLanguage: r.original_language || null,
                  titleEn: r.title_en || null,
                  titleEnKind: r.title_en_kind || null,
                  authorNationality: r.author_nationality || null,
                  authorBirth: r.author_birth || null,
                  authorDeath: r.author_death || null,
                  genre: r.genre || null,
                  barcode: stock ? r.barcode || null : null,
                  // Kommentar und Kaufpreis nur für die Steuerseite, nie für die Live-Ansicht
                  ...(req.query.control === "1"
                    ? {
                        comment: r.comment || "",
                        purchasePrice: r.purchase_price != null ? Number(r.purchase_price) : null,
                        purchasePriceUnknown: r.purchase_price_unknown === "true",
                        newPrice: r.new_price != null ? Number(r.new_price) : null,
                        newPriceCurrency: r.new_price_currency || null,
                        newPriceSource: r.new_price_source || null,
                        usedPrice: r.used_price_median != null ? Number(r.used_price_median) : null,
                        usedCount: r.used_price_count != null ? Number(r.used_price_count) : null,
                      }
                    : {}),
                  uploadedAt: r.uploaded_at,
                  cover: liveCover(r.id, v),
                }
              : null,
            remaining: cnt[0]?.n ?? 0,
            since: liveState.since,
            mode: liveState.mode,
          });
        } catch (e) {
          console.error("GET /api/admin/live/current error", e);
          return res.status(500).json({ error: "live_current_failed" });
        }
      });

      /* -------------------- stock history (Bestandsverlauf) -------------------- */

      // GET /api/admin/stock/history?bucket=day|week|month
      //
      // Bestand = Bücher, die physisch da sind: in_stock + in_progress.
      //   Zugang: added_at (alles außer wishlist)
      //   Abgang: Wechsel auf finished/abandoned (reading_status_updated_at);
      //           fehlt der Zeitpunkt, zählt registered_at bzw. added_at, und ein
      //           Abgang liegt nie vor dem Zugang. Dadurch endet die Kurve heute
      //           exakt bei count(in_stock + in_progress).
      // Pro Bucket: Summe der Zu-/Abgänge und Bestand am Ende des Buckets.
      router.get("/stock/history", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        const bucket = ["day", "week", "month"].includes(String(req.query.bucket))
          ? String(req.query.bucket)
          : "day";

        try {
          const { rows } = await pool.query(
            `
              WITH ev AS (
                SELECT (b.added_at AT TIME ZONE 'Europe/Berlin')::date AS d, 1 AS zu, 0 AS ab
                FROM public.books b
                WHERE b.reading_status::text IS DISTINCT FROM 'wishlist'
                  AND b.added_at IS NOT NULL
                UNION ALL
                SELECT (GREATEST(COALESCE(b.reading_status_updated_at, b.registered_at, b.added_at), b.added_at)
                        AT TIME ZONE 'Europe/Berlin')::date, 0, 1
                FROM public.books b
                WHERE b.reading_status::text IN ('finished', 'abandoned')
                  AND b.added_at IS NOT NULL
              ),
              daily AS (
                SELECT d, sum(zu)::int AS zu, sum(ab)::int AS ab FROM ev GROUP BY d
              ),
              bounds AS (
                SELECT min(d) AS lo,
                       GREATEST(max(d), (now() AT TIME ZONE 'Europe/Berlin')::date) AS hi
                FROM daily
              ),
              days AS (
                SELECT gs::date AS d
                FROM bounds, generate_series(bounds.lo, bounds.hi, interval '1 day') gs
              ),
              series AS (
                SELECT days.d,
                       COALESCE(daily.zu, 0) AS zu,
                       COALESCE(daily.ab, 0) AS ab,
                       sum(COALESCE(daily.zu, 0) - COALESCE(daily.ab, 0)) OVER (ORDER BY days.d) AS bestand
                FROM days LEFT JOIN daily USING (d)
              )
              SELECT to_char(date_trunc($1::text, d::timestamp), 'YYYY-MM-DD') AS period,
                     sum(zu)::int AS zugang,
                     sum(ab)::int AS abgang,
                     ((array_agg(bestand ORDER BY d DESC))[1])::int AS bestand
              FROM series
              GROUP BY 1
              ORDER BY 1
            `,
            [bucket]
          );

          const now = await pool.query(
            `
              SELECT
                count(*) FILTER (WHERE reading_status::text = 'in_stock')::int    AS in_stock,
                count(*) FILTER (WHERE reading_status::text = 'in_progress')::int AS in_progress
              FROM public.books
            `
          );

          return res.json({ bucket, points: rows, current: now.rows[0] || {} });
        } catch (e) {
          console.error("stock/history:", e?.message || e);
          return res.status(500).json({ error: "stock_history_failed" });
        }
      });

      /* -------------------- wishlist (Wunschliste) -------------------- */

      // GET /api/admin/wishlist
      //   items:   alle Bücher mit reading_status = 'wishlist'
      //            seit = wishlisted_at (V20261129_02), vorher added_at
      //            vorhanden = es gibt schon ein physisches Exemplar mit gleicher ISBN
      //                        (Status dieses Exemplars, sonst null)
      //   arrived: von der Wunschliste angekommen (wishlisted_at gesetzt,
      //            Status nicht mehr wishlist), letzte 365 Tage
      //   summary: Anzahl gesamt / diesen Monat dazu / diesen Monat angekommen
      router.get("/wishlist", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        // to_jsonb(b)->>'wishlisted_at': funktioniert auch, bevor die Spalte existiert
        const SEIT = `COALESCE((to_jsonb(b)->>'wishlisted_at')::timestamptz, b.added_at)`;
        const ISBN = `NULLIF(regexp_replace(upper(COALESCE(b.isbn13, b.isbn13_raw, '')), '[^0-9X]', '', 'g'), '')`;

        try {
          const items = await pool.query(`
            SELECT b.id, b.title_display, b.subtitle_display,
                   a.name_display AS author,
                   p.name_display AS publisher,
                   b.isbn13, b.pages, b.purchase_url, b.comment,
                   ${SEIT} AS seit,
                   (SELECT o.reading_status
                      FROM public.books o
                     WHERE o.id <> b.id
                       AND o.reading_status::text <> 'wishlist'
                       AND ${ISBN} IS NOT NULL
                       AND NULLIF(regexp_replace(upper(COALESCE(o.isbn13, o.isbn13_raw, '')), '[^0-9X]', '', 'g'), '') = ${ISBN}
                     ORDER BY o.added_at DESC NULLS LAST
                     LIMIT 1) AS vorhanden
            FROM public.books b
            LEFT JOIN public.authors a ON a.id = b.author_id
            LEFT JOIN public.publishers p ON p.id = b.publisher_id
            WHERE b.reading_status::text = 'wishlist'
            ORDER BY seit DESC NULLS LAST
          `);

          const arrived = await pool.query(`
            SELECT b.id, b.title_display, a.name_display AS author, b.reading_status,
                   (to_jsonb(b)->>'wishlisted_at')::timestamptz AS seit,
                   b.added_at AS angekommen
            FROM public.books b
            LEFT JOIN public.authors a ON a.id = b.author_id
            WHERE b.reading_status::text <> 'wishlist'
              AND to_jsonb(b)->>'wishlisted_at' IS NOT NULL
              AND b.added_at >= now() - interval '365 days'
            ORDER BY b.added_at DESC
          `);

          const monthStart = new Date();
          monthStart.setDate(1);
          monthStart.setHours(0, 0, 0, 0);
          const inMonth = (d) => d && new Date(d) >= monthStart;

          return res.json({
            items: items.rows,
            arrived: arrived.rows,
            summary: {
              total: items.rowCount,
              added_month: items.rows.filter((r) => inMonth(r.seit)).length,
              arrived_month: arrived.rows.filter((r) => inMonth(r.angekommen)).length,
              already_owned: items.rows.filter((r) => r.vorhanden).length,
            },
          });
        } catch (e) {
          console.error("wishlist:", e?.message || e);
          return res.status(500).json({ error: "wishlist_failed", detail: String(e?.message || e) });
        }
      });

      /* -------------------- genre share (Fiction / Non-Fiction) -------------------- */

      // GET /api/admin/stats/genre-share
      // Zählungen je Genre × reading_status × Barcode (ja/nein). Gefiltert und zur
      // Tortengrafik zusammengefasst wird im Frontend (AdminGenreSharePage).
      // has_barcode = dem Buch war jemals ein Barcode zugeordnet
      // (barcode_assignments, auch freigegebene, oder book_barcodes).
      router.get("/stats/genre-share", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        try {
          const r = await pool.query(`
            SELECT
              g.id::text                      AS genre_id,
              NULLIF(btrim(g.genre_display), '') AS genre_name,
              NULLIF(btrim(g.abbr), '')       AS genre_abbr,
              b.reading_status::text          AS status,
              (
                EXISTS (SELECT 1 FROM public.barcode_assignments ba WHERE ba.book_id = b.id)
                OR EXISTS (SELECT 1 FROM public.book_barcodes bb WHERE bb.book_id = b.id)
              )                               AS has_barcode,
              count(*)::int                   AS n
            FROM public.books b
            LEFT JOIN public.genres g ON g.id = b.genre_id
            WHERE b.reading_status::text IN ('in_stock', 'in_progress', 'finished', 'abandoned')
            GROUP BY 1, 2, 3, 4, 5
            ORDER BY 1, 4, 5
          `);
          return res.json({ rows: r.rows || [] });
        } catch (e) {
          console.error("GET /api/admin/stats/genre-share failed", e);
          return res.status(500).json({ error: "genre_share_failed", detail: String(e?.message || e) });
        }
      });

      /* -------------------- Dashboard: häufigste Breiten -------------------- */

      // GET /api/admin/stats/widths
      // Zählungen je Breite (mm) × reading_status × Barcode (ja/nein).
      // Gefiltert, sortiert und gezeichnet wird im Frontend (AdminWidthsPage).
      // rules = Namen aller size_rules, deren Breitenbereich diese Breite abdeckt.
      router.get("/stats/widths", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        try {
          const r = await pool.query(`
            WITH counts AS (
              SELECT
                b.width::int                    AS width,
                b.reading_status::text          AS status,
                (
                  EXISTS (SELECT 1 FROM public.barcode_assignments ba WHERE ba.book_id = b.id)
                  OR EXISTS (SELECT 1 FROM public.book_barcodes bb WHERE bb.book_id = b.id)
                )                               AS has_barcode,
                count(*)::int                   AS n
              FROM public.books b
              WHERE b.reading_status::text IN ('in_stock', 'in_progress', 'finished', 'abandoned')
              GROUP BY 1, 2, 3
            )
            SELECT
              c.*,
              (
                SELECT string_agg(DISTINCT sr.name::text, ', ')
                FROM public.size_rules sr
                WHERE c.width BETWEEN sr.min_width AND sr.max_width
              ) AS rules
            FROM counts c
            ORDER BY c.width NULLS LAST, c.status, c.has_barcode
          `);
          // Alle Größenregeln, damit das Frontend auch Breiten ohne Bücher
          // (Lücken in der Spanne) ihrer Regel zuordnen kann.
          const sr = await pool.query(`
            SELECT name::text AS name, min_width::int AS min_width, max_width::int AS max_width
            FROM public.size_rules
            WHERE min_width IS NOT NULL AND max_width IS NOT NULL
            ORDER BY min_width, max_width, name
          `);
          return res.json({ rows: r.rows || [], sizeRules: sr.rows || [] });
        } catch (e) {
          console.error("GET /api/admin/stats/widths failed", e);
          return res.status(500).json({ error: "widths_failed", detail: String(e?.message || e) });
        }
      });

      /* -------------------- Dashboard: Buchbestand-Übersicht -------------------- */

      // GET /api/admin/stats/overview
      // Kennzahlen für AdminDashboardPage:
      //   status:  Anzahl je reading_status (in_stock, in_progress, finished, abandoned, lost, wishlist)
      //   periods: Zugänge / gelesen / abgebrochen in diesem Monat und Jahr (Europe/Berlin)
      //   genres:  Anzahl je Genre × reading_status (ohne wishlist)
      // Jede Abfrage einzeln: schlägt eine fehl, kommen die anderen trotzdem.
      router.get("/stats/overview", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        const one = async (key, sql) => {
          try {
            const { rows } = await pool.query(sql);
            return [key, rows];
          } catch (e) {
            console.error(`stats/overview ${key}:`, e?.message || e);
            return [key, null];
          }
        };

        const NOW_B = `(now() AT TIME ZONE 'Europe/Berlin')`;
        const inPeriod = (col, unit) =>
          `date_trunc('${unit}', ${col} AT TIME ZONE 'Europe/Berlin') = date_trunc('${unit}', ${NOW_B})`;

        const result = Object.fromEntries(
          await Promise.all([
            one("status", `
              SELECT COALESCE(reading_status::text, 'unknown') AS status, count(*)::int AS n
              FROM public.books
              GROUP BY 1
            `),
            one("periods", `
              SELECT
                count(*) FILTER (WHERE reading_status::text IS DISTINCT FROM 'wishlist'
                                   AND ${inPeriod("added_at", "month")})::int AS added_month,
                count(*) FILTER (WHERE reading_status::text IS DISTINCT FROM 'wishlist'
                                   AND ${inPeriod("added_at", "year")})::int  AS added_year,
                count(*) FILTER (WHERE reading_status::text = 'finished'
                                   AND ${inPeriod("reading_status_updated_at", "month")})::int AS finished_month,
                count(*) FILTER (WHERE reading_status::text = 'finished'
                                   AND ${inPeriod("reading_status_updated_at", "year")})::int  AS finished_year,
                count(*) FILTER (WHERE reading_status::text = 'abandoned'
                                   AND ${inPeriod("reading_status_updated_at", "month")})::int AS abandoned_month,
                count(*) FILTER (WHERE reading_status::text = 'abandoned'
                                   AND ${inPeriod("reading_status_updated_at", "year")})::int  AS abandoned_year
              FROM public.books
            `),
            one("genres", `
              SELECT
                NULLIF(btrim(g.genre_display), '') AS genre,
                b.reading_status::text     AS status,
                count(*)::int              AS n
              FROM public.books b
              LEFT JOIN public.genres g ON g.id = b.genre_id
              WHERE b.reading_status::text IN ('in_stock', 'in_progress', 'finished', 'abandoned', 'lost')
              GROUP BY 1, 2
            `),
          ])
        );

        if (Object.values(result).every((v) => v === null)) {
          return res.status(500).json({ error: "stats_overview_failed" });
        }

        const status = {};
        for (const r of result.status || []) status[r.status] = r.n;

        return res.json({
          status: result.status ? status : null,
          periods: result.periods ? result.periods[0] || {} : null,
          genres: result.genres,
          generated_at: new Date().toISOString(),
        });
      });

      /* -------------------- barcode dashboard -------------------- */

      // GET /api/admin/barcodes/summary
      router.get("/barcodes/summary", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        try {
          const inv = await pool.query(
            `
              SELECT
                count(*)::int AS total,
                sum(CASE WHEN status::text = 'AVAILABLE' THEN 1 ELSE 0 END)::int AS available,
                sum(CASE WHEN status::text = 'ASSIGNED'  THEN 1 ELSE 0 END)::int AS assigned,
                sum(CASE WHEN status::text NOT IN ('AVAILABLE','ASSIGNED') THEN 1 ELSE 0 END)::int AS other
              FROM public.barcode_inventory
              `
          );

          const open = await pool.query(
            `
              SELECT count(*)::int AS open_assigned
              FROM public.barcode_assignments
              WHERE freed_at IS NULL
              `
          );

          const mismatch = await pool.query(
            `
              WITH open_ba AS (
                SELECT DISTINCT lower(barcode) AS bc
                FROM public.barcode_assignments
                WHERE freed_at IS NULL
              )
              SELECT
                sum(CASE WHEN bi.status::text = 'ASSIGNED' AND ob.bc IS NULL THEN 1 ELSE 0 END)::int AS assigned_without_open,
                sum(CASE WHEN bi.status::text <> 'ASSIGNED' AND ob.bc IS NOT NULL THEN 1 ELSE 0 END)::int AS open_without_assigned
              FROM public.barcode_inventory bi
              LEFT JOIN open_ba ob ON ob.bc = lower(bi.barcode)
              `
          );

          return res.json({
            ...inv.rows[0],
            open_assigned: open.rows[0]?.open_assigned ?? 0,
            mismatch: mismatch.rows[0] || {
              assigned_without_open: 0,
              open_without_assigned: 0,
            },
          });
        } catch (e) {
          return res.status(500).json({
            error: "barcode_summary_failed",
            detail: String(e?.message || e),
          });
        }
      });


      // GET /api/admin/barcodes/width-classes
      // Breitenklassen + Positionsreihenfolge aus utils/barcodeRules.js
      // (Single Source of Truth). Das Dashboard zeichnet daraus die cm-Linie.
      router.get("/barcodes/width-classes", (_req, res) => {
        const { WIDTH_CLASSES, POSITION_ORDER } = require("../utils/barcodeRules");
        const classes = WIDTH_CLASSES.map((c) => {
          const positions = [...POSITION_ORDER[c.positionGroup]];
          return { ...c, positions, prefixes: positions.map((p) => `${p}${c.color}`) };
        });
        return res.json({ classes });
      });

      // GET /api/admin/barcodes/occupancy
      router.get("/barcodes/occupancy", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        try {
          const r = await pool.query(
            `
              WITH normalized AS (
                SELECT
                  bi.barcode,
                  bi.status::text AS status,
                  bi.sizegroup,
                  bi.band,
                  lower(regexp_replace(bi.barcode, '[0-9]+$', '')) AS prefix,
                  NULLIF(substring(bi.barcode FROM '([0-9]+)$'), '')::int AS position
                FROM public.barcode_inventory bi
              ), grouped AS (
                SELECT
                  prefix,
                  sizegroup,
                  band,
                  count(*)::int AS total,
                  sum(CASE WHEN status = 'ASSIGNED' THEN 1 ELSE 0 END)::int AS taken,
                  sum(CASE WHEN status = 'AVAILABLE' THEN 1 ELSE 0 END)::int AS free,
                  sum(CASE WHEN status NOT IN ('AVAILABLE','ASSIGNED') THEN 1 ELSE 0 END)::int AS other,
                  min(position)::int AS first_position,
                  max(position)::int AS last_position,
                  min(position) FILTER (WHERE status = 'AVAILABLE')::int AS next_free_position,
                  (array_agg(barcode ORDER BY position NULLS LAST, barcode) FILTER (WHERE status = 'AVAILABLE'))[1] AS next_free_barcode,
                  (array_agg(barcode ORDER BY position NULLS LAST, barcode))[1] AS first_barcode,
                  (array_agg(barcode ORDER BY position DESC NULLS LAST, barcode DESC))[1] AS last_barcode
                FROM normalized
                WHERE prefix IS NOT NULL AND prefix <> ''
                GROUP BY prefix, sizegroup, band
              )
              SELECT
                prefix,
                sizegroup,
                band,
                total,
                taken,
                free,
                other,
                first_position,
                last_position,
                first_barcode,
                last_barcode,
                next_free_position,
                next_free_barcode,
                round((taken::numeric / NULLIF(total, 0)) * 100, 1)::float AS occupancy_percent,
                CASE
                  WHEN free = 0 THEN 'FULL'
                  WHEN (taken::numeric / NULLIF(total, 0)) >= 0.95 THEN 'ALMOST_FULL'
                  WHEN (taken::numeric / NULLIF(total, 0)) >= 0.85 THEN 'HIGH'
                  ELSE 'OK'
                END AS occupancy_status
              FROM grouped
              ORDER BY (taken::numeric / NULLIF(total, 0)) DESC NULLS LAST, free ASC, prefix ASC, sizegroup ASC NULLS LAST, band ASC NULLS LAST
            `
          );

          return res.json({ items: r.rows || [] });
        } catch (e) {
          console.error("barcode_occupancy_failed:", e);
          return res.status(500).json({
            error: "barcode_occupancy_failed",
            detail: String(e?.message || e),
          });
        }
      });

      // GET /api/admin/barcodes
      router.get("/barcodes", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        const statusRaw = String(req.query?.status || "").trim();
        const status = statusRaw ? statusRaw.toUpperCase() : null;

        const qRaw = String(req.query?.q || "").trim();
        const q = qRaw ? qRaw : null;

        const page = clampInt(req.query?.page, { min: 1, max: 100000, def: 1 });
        const limit = clampInt(req.query?.limit, { min: 1, max: 500, def: 50 });
        const offset = (page - 1) * limit;

        try {
          const countRes = await pool.query(
            `
              SELECT count(*)::int AS total
              FROM public.barcode_inventory bi
              WHERE ($1::text IS NULL OR bi.status::text = $1)
                AND ($2::text IS NULL OR bi.barcode ILIKE '%' || $2 || '%')
              `,
            [status, q]
          );
          const totalItems = countRes.rows[0]?.total ?? 0;
          const pages = Math.max(1, Math.ceil(totalItems / limit));

          const listRes = await pool.query(
            `
              SELECT
                bi.barcode,
                bi.status::text AS status,
                bi.sizegroup,
                bi.band,
                bi.rank_in_inventory,
                regexp_replace(bi.barcode, '[0-9]+$', '') AS prefix,
                bi.updated_at,
                ba.book_id,
                ba.assigned_at,
                COALESCE(b.title_display, b.title_keyword, b.title_en) AS book_title,
                COALESCE(a.name_display, a.last_name) AS book_author,
                b.reading_status AS book_reading_status
              FROM public.barcode_inventory bi
              LEFT JOIN LATERAL (
                SELECT book_id, assigned_at
                FROM public.barcode_assignments
                WHERE freed_at IS NULL
                  AND lower(barcode) = lower(bi.barcode)
                ORDER BY assigned_at DESC
                LIMIT 1
              ) ba ON true
              LEFT JOIN public.books b ON b.id = ba.book_id
              LEFT JOIN public.authors a ON a.id = b.author_id
              WHERE ($1::text IS NULL OR bi.status::text = $1)
                AND ($2::text IS NULL OR bi.barcode ILIKE '%' || $2 || '%')
              ORDER BY bi.barcode ASC
              LIMIT $3 OFFSET $4
              `,
            [status, q, limit, offset]
          );

          return res.json({
            items: listRes.rows || [],
            page,
            limit,
            totalItems,
            pages,
          });
        } catch (e) {
          console.error("barcode_list_failed:", e);
          return res.status(500).json({
            error: "barcode_list_failed",
            detail: String(e?.message || e),
          });
        }
      });

      router.post("/register", async (req, res) => {
        const body = req.body || {};
        req.body = {
          assign_barcode: body.assign_barcode,
          barcode: body.barcode,
          width_cm: body.width_cm,
          height_cm: body.height_cm,
          author_id: body.author_id,
          author_lastname: body.author_lastname,
          author_firstname: body.author_firstname,
          name_display: body.name_display,
          author_abbr: body.author_abbr,
          author_nationality: body.author_nationality,
          place_of_birth: body.place_of_birth,
          male_female: body.male_female,
          published_titles: body.published_titles,
          number_of_millionsellers: body.number_of_millionsellers,
          publisher_id: body.publisher_id,
          publisher_name_display: body.publisher_name_display,
          publisher_abbr: body.publisher_abbr,
          title_display: body.title_display,
          subtitle_display: body.subtitle_display,
          title_keyword: body.title_keyword,
          title_keyword_position: body.title_keyword_position,
          title_keyword2: body.title_keyword2,
          title_keyword2_position: body.title_keyword2_position,
          title_keyword3: body.title_keyword3,
          title_keyword3_position: body.title_keyword3_position,
          pages: body.pages,
          purchase_url: body.purchase_url,
          isbn13: body.isbn13,
          isbn10: body.isbn10,
          isbn13_raw: body.isbn13_raw,
          original_language: body.original_language,
          comment: body.comment,
          top_book: body.top_book,
          reading_status: body.reading_status,
          requestId: body.requestId,
          request_id: body.request_id,
        };
        return registerBook(req, res);
      });

      /* -------------------- needs_review (mobile app) -------------------- */

      router.get("/needs-review", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        const page = clampInt(req.query.page, { min: 1, max: 100000, def: 1 });
        const limit = clampInt(req.query.limit, { min: 1, max: 200, def: 50 });
        const offset = (page - 1) * limit;

        const issueStatus = String(req.query.issue_status || "open")
          .trim()
          .toLowerCase();
        const q = String(req.query.q || "").trim();

        try {
          const where = [];
          const params = [];
          let i = 1;

          where.push("r.status = 'needs_review'");

          if (issueStatus && issueStatus !== "all") {
            where.push(`COALESCE(LOWER(i.status), 'open') = $${i}`);
            params.push(issueStatus);
            i += 1;
          }

          if (q) {
            where.push(
              `(
                  r.barcode ILIKE $${i}
                  OR i.reason ILIKE $${i}
                  OR i.client_change_id ILIKE $${i}
                )`
            );
            params.push(`%${q}%`);
            i += 1;
          }

          const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

          const countRes = await pool.query(
            `
              SELECT count(*)::int AS total
              FROM mobile_sync.receipts r
              LEFT JOIN mobile_sync.issues i ON i.id = r.issue_id
              ${whereSql}
              `,
            params
          );

          const itemsRes = await pool.query(
            `
              SELECT
                r.id AS receipt_id,
                r.client_change_id,
                r.received_at,
                r.barcode,
                r.pages,
                r.reading_status,
                r.reading_status_updated_at,
                r.top_book,
                r.topbook_set_at,
                r.issue_id,
                r.payload AS receipt_payload,

                i.status AS issue_status,
                i.reason,
                i.candidate_book_ids,
                i.details,
                i.note,
                i.created_at AS issue_created_at,
                i.payload AS issue_payload
              FROM mobile_sync.receipts r
              LEFT JOIN mobile_sync.issues i ON i.id = r.issue_id
              ${whereSql}
              ORDER BY r.received_at DESC
              LIMIT $${i} OFFSET $${i + 1}
              `,
            [...params, limit, offset]
          );

          return res.json({
            items: itemsRes.rows,
            total: countRes.rows[0]?.total ?? 0,
            page,
            limit,
          });
        } catch (e) {
          const msg = String(e?.message || e);
          if (
            /mobile_sync\./i.test(msg) &&
            /(does not exist|undefined table|relation)/i.test(msg)
          ) {
            return res.json({ items: [], total: 0, page, limit });
          }
          return res
            .status(500)
            .json({ error: "needs_review_failed", detail: msg });
        }
      });

      /**
       * Resolve / discard a mobile_sync issue.
       *
       * POST /api/admin/needs-review/:issueId/resolve
       * Body: { status?: "resolved"|"discarded", note?: string }
       */
      router.post("/needs-review/:issueId/resolve", async (req, res) => {
        const pool = req.app.get("pgPool");
        if (!pool) return res.status(500).json({ error: "pgPool missing" });

        const issueId = String(req.params.issueId || "").trim();
        if (!issueId) return res.status(400).json({ error: "issue_id_required" });

        const statusRaw = String(req.body?.status || "resolved")
          .trim()
          .toLowerCase();
        const status = statusRaw === "discarded" ? "discarded" : "resolved";
        const note = req.body?.note ? String(req.body.note) : null;

        try {
          const r = await pool.query(
            `
              UPDATE mobile_sync.issues
              SET
                status = $2,
                note = COALESCE($3, note),
                resolved_at = now(),
                resolved_by = 'admin'
              WHERE id = $1::uuid
              RETURNING id, status, resolved_at, note
              `,
            [issueId, status, note]
          );

          if (r.rowCount !== 1) {
            return res.status(404).json({ error: "issue_not_found" });
          }

          return res.json({ ok: true, issue: r.rows[0] });
        } catch (e) {
          return res.status(500).json({
            error: "issue_update_failed",
            detail: String(e?.message || e),
          });
        }
      });
      // POST /api/admin/authors
router.post("/authors", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool missing" });

  const allowed = [
    "first_name",
    "last_name",
    "name_display",
    "author_nationality",
    "place_of_birth",
    "male_female",
    "published_titles",
    "number_of_millionsellers",
  ];

  const keys = [];
  const values = [];

  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(req.body || {}, key)) {
      const v = req.body[key] === "" ? null : req.body[key];
      keys.push(key);
      values.push(v);
    }
  }

  if (!keys.length) return res.status(400).json({ error: "nothing_to_insert" });

  const cols = keys.join(", ");
  const placeholders = keys.map((_, i) => `$${i + 1}`).join(", ");

  try {
    const r = await pool.query(
      `INSERT INTO public.authors (${cols}) VALUES (${placeholders}) RETURNING *`,
      values
    );
    return res.status(201).json({ author: r.rows[0] });
  } catch (e) {
    console.error("POST /api/admin/authors failed", e);
    return res.status(500).json({ error: "author_create_failed", detail: String(e?.message || e) });
  }
});
    // GET /api/admin/authors/:authorId
    router.get("/authors/:authorId", async (req, res) => {
      const pool = req.app.get("pgPool");
      if (!pool) return res.status(500).json({ error: "pgPool missing" });

      try {
        const r = await pool.query(
          `
          SELECT *
          FROM public.authors
          WHERE id = $1::uuid
          LIMIT 1
          `,
          [req.params.authorId]
        );

        if (!r.rows[0]) return res.status(404).json({ error: "author_not_found" });

        res.json({ author: r.rows[0] });
      } catch (e) {
        res.status(500).json({ error: "author_load_failed", detail: String(e?.message || e) });
      }
    });

    // PATCH /api/admin/authors/:authorId
    router.patch("/authors/:authorId", async (req, res) => {
      const pool = req.app.get("pgPool");
      if (!pool) return res.status(500).json({ error: "pgPool missing" });

      const allowed = [
        "first_name",
        "last_name",
        "name_display",
        "author_nationality",
        "place_of_birth",
        "male_female",
        "published_titles",
        "number_of_millionsellers"
      ];

      const sets = [];
      const values = [];

      for (const key of allowed) {
        if (Object.prototype.hasOwnProperty.call(req.body || {}, key)) {
          values.push(req.body[key] === "" ? null : req.body[key]);
          sets.push(`${key} = $${values.length}`);
        }
      }

      if (!sets.length) return res.status(400).json({ error: "nothing_to_update" });

      values.push(req.params.authorId);

      try {
        const r = await pool.query(
          `
          UPDATE public.authors
          SET ${sets.join(", ")}
          WHERE id = $${values.length}::uuid
          RETURNING *
          `,
          values
        );

        if (!r.rows[0]) return res.status(404).json({ error: "author_not_found" });

        res.json({ author: r.rows[0] });
      } catch (e) {
        res.status(500).json({ error: "author_update_failed", detail: String(e?.message || e) });
      }
    });
   // Replace ONLY this route in backend/routes/admin.js:
// GET /api/admin/authors/:authorId/titles

router.get("/authors/:authorId/titles", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool missing" });

  const { authorId } = req.params;
  const status = String(req.query.status || "").trim();
  const topBookOnly = String(req.query.top_book || req.query.topBook || "").trim() === "1";

  try {
    const params = [authorId];

    let sql = `
      SELECT
        b.id::text AS id,
        b.title_display,
        b.reading_status,
        b.reading_status_updated_at,
        b.registered_at,
        b.added_at,
        COALESCE(b.top_book, false) AS top_book
      FROM public.books b
      WHERE b.author_id = $1::uuid
    `;

    if (status) {
      const statuses = status
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      if (statuses.length) {
        params.push(statuses);
        sql += ` AND b.reading_status = ANY($${params.length}::text[])`;
      }
    }

    if (topBookOnly) {
      sql += ` AND COALESCE(b.top_book, false) = true`;
    }

    sql += `
      ORDER BY
        COALESCE(b.reading_status_updated_at, b.registered_at, b.added_at) DESC NULLS LAST,
        LOWER(COALESCE(b.title_display, '')) ASC
    `;

    const { rows } = await pool.query(sql, params);

    res.json({
      items: rows.map((row) => ({
        ...row,
        reading_history: [
          {
            status: row.reading_status,
            date:
              row.reading_status_updated_at ||
              row.registered_at ||
              row.added_at,
          },
        ],
      })),
    });
  } catch (e) {
    console.error("GET /api/admin/authors/:authorId/titles failed", e);
    res.status(500).json({
      error: "failed_to_load_author_titles",
      detail: String(e?.message || e),
    });
  }
});

    /* -------------------- abbreviation assignment -------------------- */

    function normalizeAbbrDotted(value) {
      const raw = String(value || "").trim().toLowerCase();
      const cleaned = raw.replace(/\s+/g, "");
      if (!cleaned) return "";
      return cleaned.endsWith(".") ? cleaned : `${cleaned}.`;
    }

    function normalizeAbbrBare(value) {
      return String(value || "")
        .trim()
        .toLowerCase()
        .replace(/\s+/g, "")
        .replace(/\.+$/g, "");
    }

   async function findAuthorAssignment(pool, abbrInput) {
  const dotted = normalizeAbbrDotted(abbrInput);
  if (!dotted) return null;

  const r = await pool.query(
    `
    SELECT
      $1::text AS abbr_norm,
      a.name AS full_name,
      a.id::text AS current_author_id,
      a.name AS current_author_name,
      a.name_display AS current_name_display,
      a.full_name AS current_author_full_name,
      a.first_name AS current_first_name,
      a.last_name AS current_last_name,
      a.abbr AS current_abbr
    FROM public.authors a
    WHERE lower(a.abbr) = lower($1)
    ORDER BY lower(coalesce(a.name_display, a.full_name, a.name, ''))
    LIMIT 1
    `,
    [dotted]
  );

  return r.rows[0] || null;
} 
    async function getAuthorForAbbreviation(pool, authorId) {
      const r = await pool.query(
        `
        SELECT
          id::text AS id,
          name,
          full_name,
          name_display,
          first_name,
          last_name,
          abbr
        FROM public.authors
        WHERE id = $1::uuid
        LIMIT 1
        `,
        [authorId]
      );
      return r.rows[0] || null;
    }

    function abbreviationItemFromAuthor(abbrNorm, author) {
      if (!author) return null;
      return {
        abbr_norm: abbrNorm,
        full_name: author.name || author.name_display || author.full_name,
        current_author_id: author.id,
        current_author_name: author.name,
        current_full_name: author.name || author.name_display || author.full_name,
        current_name_display: author.name_display || author.full_name || author.name,
        current_author_full_name: author.full_name,
        current_first_name: author.first_name,
        current_last_name: author.last_name,
        current_abbr: abbrNorm || author.abbr,
      };
    }

    // GET /api/admin/abbreviations?level=1&limit=2000&q=a
    router.get("/abbreviations", async (req, res) => {
      const pool = req.app.get("pgPool");
      if (!pool) return res.status(500).json({ error: "pgPool missing" });

      const level = clampInt(req.query.level, { min: 1, max: 10, def: 1 });
      const limit = clampInt(req.query.limit, { min: 1, max: 5000, def: 2000 });
      const q = String(req.query.q || "").trim().toLowerCase();

      try {
        const params = [level, limit];
        let qFilter = "";
        if (q) {
          params.push(`%${q}%`);
          qFilter = `
            AND (
              x.abbr_norm ILIKE $3
              OR x.full_name ILIKE $3
            )
          `;
        }

        const r = await pool.query(
          `
          WITH all_rows AS (
            SELECT abbr_norm, full_name, 'author_aliases'::text AS source
            FROM public.author_aliases
            UNION ALL
            SELECT abbr_norm, full_name, 'abbrev_map'::text AS source
            FROM public.abbrev_map
            WHERE full_name IS NOT NULL
          ), dedup AS (
            SELECT DISTINCT ON (regexp_replace(abbr_norm, '\\.+$', ''))
              CASE
                WHEN abbr_norm LIKE '%.%' THEN abbr_norm
                ELSE abbr_norm || '.'
              END AS abbr_norm,
              full_name,
              source
            FROM all_rows
            WHERE abbr_norm IS NOT NULL
              AND btrim(abbr_norm) <> ''
            ORDER BY regexp_replace(abbr_norm, '\\.+$', ''),
              CASE WHEN source = 'author_aliases' THEN 0 ELSE 1 END
          )
          SELECT
            x.abbr_norm,
            x.full_name AS current_full_name,
            x.full_name,
            x.source
          FROM dedup x
          WHERE char_length(regexp_replace(x.abbr_norm, '[^[:alnum:]]+', '', 'g')) = $1::int
          ${qFilter}
          ORDER BY lower(x.abbr_norm)
          LIMIT $2::int
          `,
          params
        );

        return res.json({ items: r.rows || [] });
      } catch (e) {
        console.error("GET /api/admin/abbreviations failed", e);
        return res.status(500).json({
          error: "abbreviations_list_failed",
          detail: String(e?.message || e),
        });
      }
    });

    // GET /api/admin/abbreviations/:abbrNorm
    router.get("/abbreviations/:abbrNorm", async (req, res) => {
      const pool = req.app.get("pgPool");
      if (!pool) return res.status(500).json({ error: "pgPool missing" });

      try {
        const item = await findAuthorAssignment(pool, req.params.abbrNorm);
        return res.json({ item });
      } catch (e) {
        console.error("GET /api/admin/abbreviations/:abbrNorm failed", e);
        return res.status(500).json({
          error: "abbreviation_lookup_failed",
          detail: String(e?.message || e),
        });
      }
    });

    // PATCH /api/admin/abbreviations/:abbrNorm
    router.patch("/abbreviations/:abbrNorm", async (req, res) => {
      const pool = req.app.get("pgPool");
      if (!pool) return res.status(500).json({ error: "pgPool missing" });

      const abbrNorm = normalizeAbbrDotted(req.params.abbrNorm);
      const bare = normalizeAbbrBare(req.params.abbrNorm);
      const authorId = String(req.body?.authorId || req.body?.author_id || "").trim();

      let author = null;
      let fullName = String(
        req.body?.full_name ||
          req.body?.fullName ||
          req.body?.name_display ||
          req.body?.authorName ||
          ""
      ).trim();

      try {
        if (authorId) {
          author = await getAuthorForAbbreviation(pool, authorId);
          if (!author) return res.status(404).json({ error: "author_not_found" });
          // Store the canonical machine name when available, because old rows use values like "archer".
          fullName = author.name || author.name_display || author.full_name || fullName;
        }

        if (!abbrNorm || !fullName) {
          return res.status(400).json({ error: "missing_abbr_or_author" });
        }
      } catch (e) {
        return res.status(500).json({ error: "author_lookup_failed", detail: String(e?.message || e) });
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        // Keep public.authors.abbr in sync with author_aliases/abbrev_map.
        // This moves the abbreviation from the old owner to the selected author atomically.
        if (authorId) {
          await client.query(
            `
            UPDATE public.authors
            SET abbr = NULL
            WHERE lower(abbr) = lower($1)
              AND id <> $2::uuid
            `,
            [abbrNorm, authorId]
          );

          await client.query(
            `
            UPDATE public.authors
            SET abbr = $1
            WHERE id = $2::uuid
            `,
            [abbrNorm, authorId]
          );

          author.abbr = abbrNorm;
        }

        await client.query(
          `
          INSERT INTO public.author_aliases (abbr_norm, full_name)
          VALUES ($1, $2)
          ON CONFLICT (abbr_norm)
          DO UPDATE SET full_name = excluded.full_name
          `,
          [abbrNorm, fullName]
        );

        await client.query(
          `
          INSERT INTO public.abbrev_map (abbr_norm, full_name, "type", abbr_raw, "full")
          VALUES ($1, $2, 'author', $1, $2)
          ON CONFLICT (abbr_norm)
          DO UPDATE SET
            full_name = excluded.full_name,
            "type" = excluded."type",
            abbr_raw = excluded.abbr_raw,
            "full" = excluded."full"
          `,
          [abbrNorm, fullName]
        );

        if (bare && bare !== abbrNorm) {
          await client.query(
            `DELETE FROM public.author_aliases WHERE abbr_norm = $1`,
            [bare]
          );
          await client.query(
            `DELETE FROM public.abbrev_map WHERE abbr_norm = $1`,
            [bare]
          );
        }

        await client.query("COMMIT");
        const item = author
          ? abbreviationItemFromAuthor(abbrNorm, author)
          : await findAuthorAssignment(pool, abbrNorm);
        return res.json({ ok: true, item });
      } catch (e) {
        await client.query("ROLLBACK").catch(() => {});
        console.error("PATCH /api/admin/abbreviations/:abbrNorm failed", e);
        return res.status(500).json({
          error: "abbreviation_update_failed",
          detail: String(e?.message || e),
        });
      } finally {
        client.release();
      }
    });
/* -------------------- free author assignment -------------------- */

// GET /api/admin/author-assignment/books?q=wanderhure
router.get("/author-assignment/books", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool missing" });

  const q = String(req.query.q || "").trim();
  if (q.length < 2) return res.json({ items: [] });

  try {
    const result = await pool.query(
      `
        SELECT

    MIN(b.id::text) AS id,

    b.title_display,

    COUNT(*)::int AS book_count,

    a.id::text AS current_author_id,

    a.name_display AS current_author

  FROM public.books b

  LEFT JOIN public.authors a ON a.id = b.author_id

  WHERE b.title_display ILIKE $1

  GROUP BY b.title_display, a.id, a.name_display

  ORDER BY b.title_display

  LIMIT 30
      `,
      [`%${q}%`]
    );

    res.json({ items: result.rows });
  } catch (e) {
    res.status(500).json({
      error: "book_assignment_search_failed",
      detail: String(e?.message || e),
    });
  }
});

// GET /api/admin/author-assignment/authors?q=archer
router.get("/author-assignment/authors", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool missing" });

  const q = String(req.query.q || "").trim();
  if (q.length < 1) return res.json({ items: [] });

  try {
    const result = await pool.query(
      `
      SELECT
        id::text AS id,
        name_display,
        first_name,
        last_name,
        abbr
      FROM public.authors
      WHERE
        name_display ILIKE $1
        OR last_name ILIKE $1
        OR abbr ILIKE $1
      ORDER BY name_display
      LIMIT 30
      `,
      [`%${q}%`]
    );

    res.json({ items: result.rows });
  } catch (e) {
    res.status(500).json({
      error: "author_assignment_search_failed",
      detail: String(e?.message || e),
    });
  }
});

// POST /api/admin/author-assignment/assign
router.post("/author-assignment/assign", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool missing" });

  const titleDisplay = String(req.body?.title_display || "").trim();
  const authorId = String(req.body?.author_id || "").trim();

  if (!titleDisplay || !authorId) {
    return res.status(400).json({ error: "missing_title_or_author" });
  }

  try {
    const result = await pool.query(
      `
      UPDATE public.books b
      SET
        author_id = $1::uuid,
        authors_number = 1
      FROM public.authors a
      WHERE b.title_display = $2
        AND a.id = $1::uuid
      RETURNING
        b.id::text AS book_id,
        b.title_display,
        a.id::text AS author_id,
        a.name_display AS author_name_display
      `,
      [authorId, titleDisplay]
    );

    if (!result.rows[0]) {
      return res.status(404).json({ error: "title_or_author_not_found" });
    }

    res.json({
      ok: true,
      updated: result.rowCount,
      item: result.rows[0],
    });
  } catch (e) {
    res.status(500).json({
      error: "author_assignment_failed",
      detail: String(e?.message || e),
    });
  }
});
// GET /api/admin/highlights/received-candidates
router.get("/highlights/received-candidates", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) {
    return res.status(500).json({ error: "pgPool missing" });
  }

  try {
    const { rows } = await pool.query(`
      SELECT
        id::text AS id,
        title_display,
        title_keyword,
        pages,
        added_at,
        raw->'capture'->>'receivedCandidate' AS received_candidate
      FROM public.books
      WHERE raw->'capture'->>'receivedCandidate' = 'true'
      ORDER BY added_at DESC NULLS LAST
      LIMIT 100
    `);

    res.json({ items: rows });
  } catch (err) {
    console.error(
      "GET /api/admin/highlights/received-candidates error",
      err
    );

    res.status(500).json({
      error: "internal_error",
      detail: String(err?.message || err),
    });
  }
});

router.post("/books/:id/make-highlight", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) {
    return res.status(500).json({ error: "pgPool missing" });
  }

  const id = String(req.params.id || "").trim();

  try {
    // close current received highlight
    await pool.query(`
      UPDATE public.highlights
      SET presented_till = now()
      WHERE presented_as = 'received'
        AND presented_till IS NULL
    `);

    // create new received highlight
    await pool.query(
      `
      INSERT INTO public.highlights (
        presented_as,
        book_id,
        presented_at,
        source
      )
      VALUES (
        'received',
        $1::uuid,
        now(),
        'manual'
      )
      `,
      [id]
    );
// 1 close old received highlight

// 2 insert new received highlight

// 3 clear previous homepage received slot
await pool.query(`
  UPDATE public.books
  SET home_featured_slot = NULL
  WHERE home_featured_slot = 'received'
`);

// 4 set this book as homepage received
await pool.query(
  `
  UPDATE public.books
  SET home_featured_slot = 'received',
      received_at = now()
  WHERE id = $1::uuid
  `,
  [id]
);

// 5 remove from candidate queue
    // remove from candidate queue
    await pool.query(
      `
      UPDATE public.books
      SET raw = jsonb_set(
        coalesce(raw, '{}'::jsonb),
        '{capture}',
        coalesce(raw->'capture', '{}'::jsonb)
          - 'receivedCandidate',
        true
      )
      WHERE id = $1::uuid
      `,
      [id]
    );

    res.json({ ok: true });
  } catch (err) {
    console.error("make-highlight failed", err);

    res.status(500).json({
      error: "make_highlight_failed",
      detail: String(err?.message || err),
    });
  }
});
// POST /api/admin/books/:id/assign-author
// Reassign a selected book/title to the chosen author.
router.post("/books/:id/assign-author", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool missing" });

  const bookId = String(req.params.id || "").trim();
  const authorId = String(req.body?.authorId || "").trim();

  if (!bookId || !authorId) {
    return res.status(400).json({ error: "missing_book_or_author" });
  }

  try {
    const upd = await pool.query(
      `
      UPDATE public.books
      SET author_id = $2::uuid,
          updated_at = now()
      WHERE id = $1::uuid
      RETURNING id::text, title_display, author_id::text
      `,
      [bookId, authorId]
    );

    if (!upd.rowCount) return res.status(404).json({ error: "book_not_found" });

    return res.json({ ok: true, item: upd.rows[0] });
  } catch (e) {
    console.error("POST /api/admin/books/:id/assign-author failed", e);
    return res.status(500).json({
      error: "assign_author_failed",
      detail: String(e?.message || e),
    });
  }
});
router.patch("/books/by-title/genre", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool missing" });

  const titleDisplay = String(req.body?.title_display || "").trim();
  const authorId = String(req.body?.author_id || "").trim() || null;
  const genreAbbr = req.body?.genre_abbr !== undefined ? String(req.body.genre_abbr || "").trim() || null : undefined;
  const subGenreAbbr = req.body?.sub_genre_abbr !== undefined ? String(req.body.sub_genre_abbr || "").trim() || null : undefined;

  if (!titleDisplay) return res.status(400).json({ error: "title_display required" });

  try {
    const sets = ["updated_at = now()"];
    const params = [titleDisplay];

    // WHERE clause: title_display + optional author_id
    let whereClause = `title_display = $1`;
    if (authorId) {
      params.push(authorId);
      whereClause += ` AND author_id = $${params.length}::uuid`;
    }

    if (genreAbbr !== undefined) {
      const genreRes = await pool.query(
        `SELECT id FROM public.genres WHERE lower(abbr) = lower($1) LIMIT 1`,
        [genreAbbr]
      );
      params.push(genreRes.rows[0]?.id ?? null);
      sets.push(`genre_id = $${params.length}`);
      // Subgenre zurücksetzen wenn Genre geändert
      sets.push(`sub_genre_id = NULL`);
    }

    if (subGenreAbbr !== undefined) {
      const sgRes = await pool.query(
        `SELECT id FROM public.sub_genres WHERE lower(abbr) = lower($1) LIMIT 1`,
        [subGenreAbbr]
      );
      params.push(sgRes.rows[0]?.id ?? null);
      sets.push(`sub_genre_id = $${params.length}`);
    }

    const r = await pool.query(
      `UPDATE public.books SET ${sets.join(", ")} WHERE ${whereClause} RETURNING id`,
      params
    );

    return res.json({ ok: true, updated: r.rowCount });
  } catch (e) {
    console.error("PATCH /api/admin/books/by-title/genre failed", e);
    return res.status(500).json({ error: "genre_bulk_update_failed", detail: String(e?.message || e) });
  }
});
// PATCH /api/admin/books/by-title/action
router.patch("/books/by-title/action", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool missing" });

  const titleDisplay = String(req.body?.title_display || "").trim();
  const authorId = String(req.body?.author_id || "").trim() || null;

  if (!titleDisplay) return res.status(400).json({ error: "title_display required" });

  const allowed = ["action_time_period_display", "action_continent", "action_country"];
  const sets = ["updated_at = now()"];
  const params = [titleDisplay];

  let whereClause = `title_display = $1`;
  if (authorId) {
    params.push(authorId);
    whereClause += ` AND author_id = $${params.length}::uuid`;
  }

  for (const field of allowed) {
    if (Object.prototype.hasOwnProperty.call(req.body, field)) {
      params.push(req.body[field] === "" ? null : req.body[field]);
      sets.push(`${field} = $${params.length}`);
    }
  }

  if (sets.length === 1) return res.status(400).json({ error: "no_fields" });

  try {
    const r = await pool.query(
      `UPDATE public.books SET ${sets.join(", ")} WHERE ${whereClause} RETURNING id`,
      params
    );
    return res.json({ ok: true, updated: r.rowCount });
  } catch (e) {
    console.error("PATCH /api/admin/books/by-title/action failed", e);
    return res.status(500).json({ error: "action_bulk_update_failed", detail: String(e?.message || e) });
  }
});
/* -------------------- title translations -------------------- */
const { TITLE_LOCALES, normalizeTitleLocale, titleTranslationsReady, titlePurchaseUrlReady } = require("../utils/titleLocale");
const { resolveLocaleCover, localeCoverPaths } = require("../utils/covers");

const NOT_READY = {
  error: "feature_not_ready",
  message: "Title translations are not active yet: the database update (Flyway V20261006_01/02) has not been applied.",
};

const TITLE_KINDS = ["original", "official", "free"];

function rowsToTranslationMap(list) {
  const out = {};
  for (const t of Array.isArray(list) ? list : []) {
    if (!t || !t.locale) continue;
    out[t.locale] = {
      title: t.title || "",
      kind: t.title_kind || "free",
      available: t.edition_available ?? null,
      note: t.note || "",
      purchase_url: t.purchase_url || "",
    };
  }
  return out;
}

// "de", "DE", " en " -> "de"/"en"; "" -> null; anything else -> undefined (invalid)
function normalizeLangCode(v) {
  if (v === null) return null;
  const s = String(v ?? "").trim().toLowerCase();
  if (!s) return null;
  return /^[a-z]{2}$/.test(s) ? s : undefined;
}

async function loadBookLanguageInfo(db, id, buyReady = false) {
  const { rows } = await db.query(
    `SELECT locale, title, title_kind, edition_available, note,
            ${buyReady ? "purchase_url" : "NULL::text AS purchase_url"}
       FROM public.book_title_translations WHERE book_id = $1::uuid`,
    [id]
  );
  const { rows: bk } = await db.query(
    `SELECT language, original_language, original_title FROM public.books WHERE id = $1::uuid`,
    [id]
  );
  return {
    edition_language: bk[0]?.language || "",
    original_language: bk[0]?.original_language || "",
    original_title: bk[0]?.original_title || "",
    translations: rowsToTranslationMap(rows),
  };
}

// GET /api/admin/title-translations
// Every book ever presented as a highlight, with its language facts and per-locale titles.
router.get("/title-translations", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool missing" });
  if (!(await titleTranslationsReady(pool))) return res.status(503).json(NOT_READY);
  const buyReady = await titlePurchaseUrlReady(pool);

  try {
    const { rows } = await pool.query(`
      WITH hl AS (
        SELECT book_id, MAX(presented_at) AS last_presented_at,
               ARRAY_AGG(DISTINCT presented_as) AS presented_as
        FROM public.highlights
        WHERE presented_as IN ('finished', 'received')
        GROUP BY book_id
      )
      SELECT
        b.id::text AS id,
        COALESCE(NULLIF(b.title_display, ''), NULLIF(b.title_keyword, '')) AS title,
        COALESCE(NULLIF(a.name_display, ''), concat_ws(' ', a.first_name, a.last_name)) AS author,
        b.language AS edition_language,
        b.original_language,
        b.original_title,
        hl.presented_as,
        hl.last_presented_at,
        COALESCE(
          (SELECT json_agg(json_build_object(
                    'locale', t.locale,
                    'title', t.title,
                    'title_kind', t.title_kind,
                    'edition_available', t.edition_available,
                    'note', t.note,
                    'purchase_url', ${buyReady ? "t.purchase_url" : "NULL::text"}))
             FROM public.book_title_translations t
            WHERE t.book_id = b.id),
          '[]'::json
        ) AS translations
      FROM hl
      JOIN public.books b ON b.id = hl.book_id
      LEFT JOIN public.authors a ON a.id = b.author_id
      ORDER BY hl.last_presented_at DESC NULLS LAST
    `);

    res.json({
      locales: TITLE_LOCALES,
      kinds: TITLE_KINDS,
      purchase_url_per_locale: buyReady,
      items: rows.map((r) => ({
        id: r.id,
        title: r.title,
        author: r.author,
        edition_language: r.edition_language || "",
        original_language: r.original_language || "",
        original_title: r.original_title || "",
        presented_as: r.presented_as,
        last_presented_at: r.last_presented_at,
        translations: rowsToTranslationMap(r.translations),
        covers: localeCoversOf(r.id),
      })),
    });
  } catch (err) {
    console.error("GET /api/admin/title-translations error", err);
    res.status(500).json({ error: "internal_error", detail: String(err?.message || err) });
  }
});

// PUT /api/admin/books/:id/title-translations
// Body: {
//   edition_language?: "de",      -> books.language           ("" clears)
//   original_language?: "en",     -> books.original_language  ("" clears)
//   original_title?: "…",         -> books.original_title     ("" clears)
//   translations: {
//     en: { title: "…", kind: "original"|"official"|"free", available?: false|null, note?: "…" }, …
//   }
// }
// kind original/official => edition_available = true. Empty title removes that locale.
router.put("/books/:id/title-translations", async (req, res) => {
  const pool = req.app.get("pgPool");
  if (!pool) return res.status(500).json({ error: "pgPool missing" });
  if (!(await titleTranslationsReady(pool))) return res.status(503).json(NOT_READY);
  const buyReady = await titlePurchaseUrlReady(pool);

  const id = String(req.params.id || "").trim();
  const body = req.body || {};
  const input = body.translations;
  if (!id) return res.status(400).json({ error: "missing_id" });
  if (!input || typeof input !== "object") {
    return res.status(400).json({ error: "translations_object_required" });
  }

  const bookUpdates = {};
  for (const [key, col] of [["edition_language", "language"], ["original_language", "original_language"]]) {
    if (body[key] === undefined) continue;
    const code = normalizeLangCode(body[key]);
    if (code === undefined) {
      return res.status(400).json({ error: "invalid_language_code", field: key, hint: "two letters, e.g. de, en, pt" });
    }
    bookUpdates[col] = code;
  }
  if (body.original_title !== undefined) {
    bookUpdates.original_title = String(body.original_title ?? "").trim().slice(0, 500) || null;
  }

  const rows = [];
  for (const [rawLocale, rawValue] of Object.entries(input)) {
    const locale = normalizeTitleLocale(rawLocale);
    if (!locale) continue;
    const v = rawValue && typeof rawValue === "object" ? rawValue : { title: rawValue };
    const title = String(v.title ?? "").trim().slice(0, 500) || null;
    const kind = TITLE_KINDS.includes(v.kind) ? v.kind : "free";
    const available = kind === "free" ? (v.available === false ? false : null) : true;
    const note = String(v.note ?? "").trim().slice(0, 300) || null;
    const purchaseUrl = String(v.purchase_url ?? "").trim().slice(0, 2000) || null;
    if (purchaseUrl && !/^https?:\/\//i.test(purchaseUrl)) {
      return res.status(400).json({ error: "invalid_purchase_url", locale, hint: "must start with http:// or https://" });
    }
    rows.push({ locale, title, kind, available, note, purchaseUrl });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const cols = Object.keys(bookUpdates);
    if (cols.length) {
      const sets = cols.map((c, i) => `${c} = $${i + 2}`).join(", ");
      await client.query(
        `UPDATE public.books SET ${sets} WHERE id = $1::uuid`,
        [id, ...cols.map((c) => bookUpdates[c])]
      );
    }

    for (const r of rows) {
      if (!r.title) {
        await client.query(
          `DELETE FROM public.book_title_translations WHERE book_id = $1::uuid AND locale = $2`,
          [id, r.locale]
        );
        continue;
      }
      if (buyReady) {
        await client.query(
          `
          INSERT INTO public.book_title_translations
            (book_id, locale, title, title_kind, edition_available, note, purchase_url, updated_at)
          VALUES ($1::uuid, $2, $3::text, $4::text, $5::boolean, $6::text, $7::text, now())
          ON CONFLICT (book_id, locale) DO UPDATE SET
            title = EXCLUDED.title,
            title_kind = EXCLUDED.title_kind,
            edition_available = EXCLUDED.edition_available,
            note = EXCLUDED.note,
            purchase_url = EXCLUDED.purchase_url,
            updated_at = now()
          `,
          [id, r.locale, r.title, r.kind, r.available, r.note, r.purchaseUrl]
        );
        continue;
      }
      await client.query(
        `
        INSERT INTO public.book_title_translations
          (book_id, locale, title, title_kind, edition_available, note, updated_at)
        VALUES ($1::uuid, $2, $3::text, $4::text, $5::boolean, $6::text, now())
        ON CONFLICT (book_id, locale) DO UPDATE SET
          title = EXCLUDED.title,
          title_kind = EXCLUDED.title_kind,
          edition_available = EXCLUDED.edition_available,
          note = EXCLUDED.note,
          updated_at = now()
        `,
        [id, r.locale, r.title, r.kind, r.available, r.note]
      );
    }

    const info = await loadBookLanguageInfo(client, id, buyReady);
    await client.query("COMMIT");
    res.json({ ok: true, id, ...info });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("PUT /api/admin/books/:id/title-translations error", err);
    res.status(500).json({ error: "save_failed", detail: String(err?.message || err) });
  } finally {
    client.release();
  }
});

/* -------------------- cover per language (edition in that language) -------------------- */

function localeCoversOf(id) {
  const out = {};
  for (const l of TITLE_LOCALES) {
    const c = resolveLocaleCover(id, l);
    if (c) out[l] = c.full;
  }
  return out;
}

// POST /api/admin/books/:id/locale-cover/:locale  (multipart field: cover)
// Stores covers/locale/{locale}/{id}.jpg (800x1200) and {id}-home.jpg (400x600).
// The site shows it for that UI language; otherwise the book's own cover.
router.post("/books/:id/locale-cover/:locale", upload.single("cover"), async (req, res) => {
  const id = String(req.params.id || "").trim().toLowerCase();
  const locale = normalizeTitleLocale(req.params.locale);
  const p = localeCoverPaths(id, locale);
  if (!p) return res.status(400).json({ error: "invalid_id_or_locale" });
  if (!req.file?.buffer || req.file.buffer.length < 1024) {
    return res.status(400).json({ error: "missing_or_empty_file" });
  }
  if (!String(req.file.mimetype || "").startsWith("image/")) {
    return res.status(400).json({ error: "file_is_not_image" });
  }

  const pool = req.app.get("pgPool");
  if (pool) {
    const { rowCount } = await pool.query(`SELECT 1 FROM public.books WHERE id = $1::uuid`, [id]);
    if (!rowCount) return res.status(404).json({ error: "book_not_found", id });
  }

  try {
    await fs.mkdir(p.dir, { recursive: true });
    await sharp(req.file.buffer)
      .rotate()
      .resize(800, 1200, { fit: "contain", background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 90, progressive: true })
      .toFile(p.full);
    await sharp(req.file.buffer)
      .rotate()
      .resize(400, 600, { fit: "contain", background: { r: 255, g: 255, b: 255 } })
      .jpeg({ quality: 80, progressive: true })
      .toFile(p.home);
    res.json({ ok: true, id, locale, covers: localeCoversOf(id) });
  } catch (err) {
    console.error("POST /api/admin/books/:id/locale-cover/:locale error", err);
    res.status(500).json({ error: "cover_upload_failed", detail: String(err?.message || err) });
  }
});

// DELETE /api/admin/books/:id/locale-cover/:locale -> back to the book's own cover
router.delete("/books/:id/locale-cover/:locale", async (req, res) => {
  const id = String(req.params.id || "").trim().toLowerCase();
  const locale = normalizeTitleLocale(req.params.locale);
  const p = localeCoverPaths(id, locale);
  if (!p) return res.status(400).json({ error: "invalid_id_or_locale" });
  for (const f of [p.full, p.home]) {
    try { await fs.unlink(f); } catch {}
  }
  res.json({ ok: true, id, locale, covers: localeCoversOf(id) });
});

/* ------------------------- offene Vorgänge ------------------------- */
// Rejected / unfinished registrations that still need attention.
// GET  /api/admin/save-failures           -> { count, items: [...] }
// POST /api/admin/save-failures/dismiss   { ids: [...], note } -> { closed }
{
  const { listOpenFailures, closeFailures } = require("../utils/saveFailures");

  router.get("/save-failures", async (req, res) => {
    try {
      const pool = req.app.get("pgPool");
      const items = await listOpenFailures(pool, { days: req.query.days });
      res.set("Cache-Control", "no-store");
      return res.json({ count: items.length, items, migrated: items.migrated !== false });
    } catch (e) {
      // table/columns not migrated yet -> no banner rather than an error page
      if (["42P01", "42703"].includes(String(e?.code))) return res.json({ count: 0, items: [], notMigrated: true });
      console.error("save-failures list error", e);
      return res.status(500).json({ error: "internal_error" });
    }
  });

  router.post("/save-failures/dismiss", async (req, res) => {
    try {
      const pool = req.app.get("pgPool");
      const ids = req.body?.ids;
      const note = String(req.body?.note || "").trim();
      if (!Array.isArray(ids) || !ids.length) return res.status(400).json({ error: "ids_required" });
      if (!note) return res.status(400).json({ error: "note_required", message: "Bitte kurz notieren, warum der Vorgang erledigt ist." });
      const closed = await closeFailures(pool, ids, { status: "dismissed", note });
      return res.json({ closed });
    } catch (e) {
      if (String(e?.code) === "42703") {
        return res.status(409).json({
          error: "not_migrated",
          message: "Verwerfen ist erst möglich, wenn die Datenbank-Migration V20261018_02 eingespielt ist.",
        });
      }
      console.error("save-failures dismiss error", e);
      return res.status(500).json({ error: "internal_error" });
    }
  });
}

module.exports = router;
  const fs = require("fs");
  const path = require("path");
  const { barcodeWildcardPattern } = require("../utils/barcodeWildcard");
  const { pickFreeBarcode, heldByActiveBookSql, releaseBookBarcodes } = require("../utils/barcodeHolders");
  const { resolveBarcodeRule, posToBand } = require("../utils/barcodeRules");
  const { closeFailures } = require("../utils/saveFailures");
  const { resolveCoverUrl } = require("../utils/covers");
  const { isbnVariants } = require("../services/isbnSources");
  const { findDraftsWithoutIsbnMatch, draftMismatch } = require("../utils/draftMatch");
  const { applyBookKeywords, loadBookKeywords, loadKeywordsForBooks } = require("../routes/keywords");
  // Add this near your other variable definitions
  // backend/controllers/booksPgController.js
  // Postgres implementation for /api/books endpoints.
function toNum(v) {
  const n = Number(String(v || "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

// Kaufpreis in Euro ("1,50", "1.5", "2 €") -> 1.5; leer/ungültig -> null
function normalizePrice(v) {
  if (v === undefined || v === null || String(v).trim() === "") return null;
  const n = Number(String(v).replace(/[€\s]/g, "").replace(",", "."));
  if (!Number.isFinite(n) || n < 0 || n >= 100000) return null;
  return Math.round(n * 100) / 100;
}

// Neupreis & "Kaufpreis unbekannt" (Migration V20261224_01) – gemeinsame Übernahme
// für Anlegen, Bearbeiten, Registrieren und Patch. Nur Spalten, die es gibt.
function normalizeCurrency(v) {
  const s = String(v ?? "").trim().toUpperCase();
  if (s === "EUR" || s === "€") return "EUR";
  if (s === "DM" || s === "DEM") return "DM";
  return null;
}
function normalizePriceSource(v) {
  const s = String(v ?? "").trim().toLowerCase();
  return ["book", "dnb", "research"].includes(s) ? s : null;
}
function applyPriceExtras(updates, body, cols, { onlySet = false } = {}) {
  if (!body) return updates;
  const put = (k, val) => {
    if (!cols.has(k)) return;
    if (onlySet && (val === null || val === undefined || val === false)) return;
    updates[k] = val;
  };
  if (body.purchase_price_unknown !== undefined) put("purchase_price_unknown", body.purchase_price_unknown === true || body.purchase_price_unknown === "true");
  if (body.new_price !== undefined) {
    const n = normalizePrice(body.new_price);
    put("new_price", n);
    if (n == null) { put("new_price_currency", null); put("new_price_source", null); }
  }
  if (body.new_price_currency !== undefined && (body.new_price === undefined || normalizePrice(body.new_price) != null)) {
    put("new_price_currency", normalizeCurrency(body.new_price_currency) || (normalizePrice(body.new_price) != null ? "EUR" : null));
  }
  if (body.new_price_source !== undefined && (body.new_price === undefined || normalizePrice(body.new_price) != null)) {
    put("new_price_source", normalizePriceSource(body.new_price_source));
  }
  // Ein eingetragener Kaufpreis hebt "unbekannt" auf
  if (body.purchase_price !== undefined && normalizePrice(body.purchase_price) != null && cols.has("purchase_price_unknown")) {
    updates.purchase_price_unknown = false;
  }
  return updates;
}

function cmToMm(v) {
  // empty input means "unknown", not 0 mm (0 violates books_*_mm_check)
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const n = Number(String(v).replace(",", "."));
  return Number.isFinite(n) ? Math.round(n * 10) : null;
}
function getPool(req) {
    const pool = req.app.get("pgPool");
    if (!pool) throw new Error("pgPool missing on app");
    return pool;
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const UPLOAD_ROOT =
  process.env.UPLOAD_ROOT ||
  path.resolve(__dirname, "../../uploads");

const COVERS_DIR = path.join(UPLOAD_ROOT, "covers");

// Endstatus: Buch ist weg (gelesen, abgebrochen, verloren) und hält nie einen Barcode.
const FINAL_STATUSES = new Set(["finished", "abandoned", "lost"]);
const COVERS_NORMALIZED_DIR = path.join(COVERS_DIR, "normalized");
const UUID_COVER_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jpg$/i;

function buildCoverMap() {
  // Returns Map<bookId, { full, home }> with correct serving URLs.
  // Priority: normalized/ (new system) > root/ (old system)
  const map = new Map();

  try {
    // Old-format root covers: covers/{id}.jpg → served at /uploads/covers/{id}.jpg
    if (fs.existsSync(COVERS_DIR)) {
      for (const file of fs.readdirSync(COVERS_DIR)) {
        const m = file.match(UUID_COVER_RE);
        if (!m) continue; // skip -home.jpg, -timestamp.jpg, etc.
        const id = m[1];
        const homeFile = `${id}-home.jpg`;
        map.set(id, {
          full: `/uploads/covers/${file}`,
          home: fs.existsSync(path.join(COVERS_DIR, homeFile))
            ? `/uploads/covers/${homeFile}`
            : null,
        });
      }
    }

    // New-format normalized covers: covers/normalized/{id}.jpg — takes priority
    if (fs.existsSync(COVERS_NORMALIZED_DIR)) {
      for (const file of fs.readdirSync(COVERS_NORMALIZED_DIR)) {
        const m = file.match(UUID_COVER_RE);
        if (!m) continue; // skip -home.jpg files
        const id = m[1];
        const homeFile = `${id}-home.jpg`;
        map.set(id, {
          full: `/uploads/covers/normalized/${file}`,
          home: fs.existsSync(path.join(COVERS_NORMALIZED_DIR, homeFile))
            ? `/uploads/covers/normalized/${homeFile}`
            : null,
        });
      }
    }
  } catch (err) {
    console.error("buildCoverMap failed", err);
  }

  return map;
} 
function makeTitleKeyword(title) {
  const value = String(title || "").trim();

  if (!value) return null;

  return value
    .toLowerCase()
    .replace(/^(der|die|das|ein|eine|the|a|an)\s+/i, "")
    .split(/\s+/)[0]
    ?.replace(/[^\p{L}\p{N}]+/gu, "") || null;
}
  function normalizeInt(v) {
    if (v === undefined || v === null || v === "") return null;
    const n = Number(v);
    if (!Number.isFinite(n)) return null;
    return Math.trunc(n);
  }
  // Anzahl Titel in einem Buch (Sammelband): ganze Zahl >= 1, Standard 1
  function normalizeNumberTitles(v) {
    const n = normalizeInt(v);
    return n !== null && n >= 1 ? n : 1;
  }
  // Weitere Titel (Titel 2, 3, …) als Liste; leere am Ende werden entfernt
  function normalizeExtraTitles(v) {
    if (v === undefined || v === null || v === "") return [];
    const arr = (Array.isArray(v) ? v : [v]).map((t) => String(t ?? "").trim());
    while (arr.length && !arr[arr.length - 1]) arr.pop();
    return arr;
  }
  // Position der Seitenzahl: ol om or (oben links/mitte/rechts), ml mr (mitte links/rechts),
  // ul um ur (unten links/mitte/rechts), 00 = keine Seitenzahl
  const PAGE_NUM_POSITIONS = ["ol", "om", "or", "ml", "mr", "ul", "um", "ur", "00"];
  function normalizePageNumPos(v) {
    if (v === undefined || v === null) return null;
    const s = String(v).trim().toLowerCase();
    return PAGE_NUM_POSITIONS.includes(s) ? s : null;
  }
  // Letztes Wort im Buch: ganzes Wort speichern (Satzzeichen/Anführungszeichen am Rand weg).
  // Die 2 Buchstaben für die Buch-Nummer bildet die DB selbst (books.last_word_code).
  function normalizeLastWord(v) {
    if (v === undefined || v === null) return null;
    const s = String(v)
      .trim()
      .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
      .slice(0, 100);
    return s || null;
  }
  // Letztes Wort auf Seite 75. Fehlt die Spalte noch (Migration V20261222_01), lieber
  // ablehnen als die Eingabe stillschweigend verlieren.
  function lastWordP75ForSave(cols, v) {
    const word = normalizeLastWord(v);
    if (word && !cols.has("last_word_p75")) {
      const err = new Error("missing column books.last_word_p75");
      err.code = "last_word_p75_unavailable";
      throw err;
    }
    return word;
  }
  // phys_code: BBB HHH SSSS PP KKK WW, z. B. 1252100950or024st (Leerzeichen erlaubt)
  const PHYS_CODE_RE = /^[0-9]{10}(ol|om|or|ml|mr|ul|um|ur|00)[0-9]{3}([a-z][a-z0]|00)$/;
  function normalizePhysCode(v) {
    const s = String(v ?? "").replace(/\s+/g, "").toLowerCase();
    return PHYS_CODE_RE.test(s) ? s : null;
  }
  function decodePhysCode(code) {
    const c = normalizePhysCode(code);
    if (!c) return null;
    return {
      width_mm: Number(c.slice(0, 3)),
      height_mm: Number(c.slice(3, 6)),
      pages: Number(c.slice(6, 10)),
      page_num_pos: c.slice(10, 12),
      chapters: Number(c.slice(12, 15)),
      last_word: c.slice(15, 17),
    };
  }
  function normalizeChapters(v) {
    const n = normalizeInt(v);
    return n !== null && n >= 0 ? n : null;
  }
  function normalizeStr(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === "" ? null : s;
}
function clampInt(v, fallback, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}
  // language of the physical copy: "de", "en", "pt-br" … (lowercase), empty -> null
  function normalizeCopyLanguage(v) {
    const t = String(v ?? "").trim().toLowerCase().replace("_", "-");
    if (!t) return null;
    if (!/^[a-z]{2}(-[a-z]{2})?$/.test(t)) {
      const err = new Error(`invalid language "${v}"`);
      err.status = 400;
      err.code = "invalid_language";
      throw err;
    }
    return t;
  }

  function normalizeBool(v) {
    if (v === true || v === false) return v;
    if (v === "true") return true;
    if (v === "false") return false;
    return null;
  }

  function hasOwn(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj || {}, key);
  }

  function normalizeHomeFeaturedSlot(v) {
    const s = normalizeStr(v);
    if (!s) return null;
    const x = s.toLowerCase();
    if (x === "finished" || x === "received") return x;
    if (x === "none" || x === "null" || x === "off" || x === "false") return null;
    return null;
  }

  async function setHomeFeaturedSlotTx(db, bookId, slot) {
    const normalized = normalizeHomeFeaturedSlot(slot);

    if (!normalized) {
      await db.query(
        `
        UPDATE public.highlights
        SET presented_till = now()
        WHERE book_id = $1::uuid
          AND presented_as IN ('finished', 'received')
          AND presented_till IS NULL
        `,
        [bookId]
      );

      await db.query(
        `
        UPDATE public.books
        SET home_featured_slot = NULL
        WHERE id = $1::uuid
        `,
        [bookId]
      );

      return;
    }

    await db.query(
      `
      UPDATE public.highlights
      SET presented_till = now()
      WHERE presented_till IS NULL
        AND presented_as = $1
        AND book_id <> $2::uuid
      `,
      [normalized, bookId]
    );

    await db.query(
      `
      UPDATE public.highlights
      SET presented_till = now()
      WHERE presented_till IS NULL
        AND book_id = $1::uuid
        AND presented_as IN ('finished', 'received')
        AND presented_as <> $2
      `,
      [bookId, normalized]
    );

    await db.query(
      `
      UPDATE public.books
      SET home_featured_slot = NULL
      WHERE home_featured_slot = $1
        AND id <> $2::uuid
      `,
      [normalized, bookId]
    );

    await db.query(
      `
      UPDATE public.books
      SET home_featured_slot = $1
      WHERE id = $2::uuid
      `,
      [normalized, bookId]
    );

    const active = await db.query(
      `
      SELECT 1
      FROM public.highlights
      WHERE book_id = $1::uuid
        AND presented_as = $2
        AND presented_till IS NULL
      LIMIT 1
      `,
      [bookId, normalized]
    );

    if (!active.rowCount) {
      await db.query(
        `
        INSERT INTO public.highlights (
          book_id,
          presented_as,
          source,
          presented_at,
          presented_till,
          created_at
        )
        VALUES (
          $1::uuid,
          $2,
          'manual',
          now(),
          NULL,
          now()
        )
        `,
        [bookId, normalized]
      );
    }
  }

  // ISBN: allow user input like "978-3-..." but store canonical digits/X only.
  // This prevents DB constraint failures (e.g. CHECK isbn13 ~ '^[0-9]{13}$').
  function stripIsbnLike(raw) {
    return String(raw || "")
      .trim()
      .toUpperCase()
      .replace(/[^0-9X]/g, "");
  }

  function normalizeIsbnForDb(isbn13In, isbn10In, rawIn) {
    const a = stripIsbnLike(isbn13In);
    const b = stripIsbnLike(isbn10In);
    const raw = stripIsbnLike(rawIn) || a || b || null;

    let isbn13 = null;
    let isbn10 = null;

    if (a.length === 13 && /^[0-9]{13}$/.test(a)) isbn13 = a;
    if (b.length === 10 && /^[0-9]{9}[0-9X]$/.test(b)) isbn10 = b;

    // User may paste ISBN-10 into the ISBN-13 field (or vice versa).
    if (!isbn10 && a.length === 10 && /^[0-9]{9}[0-9X]$/.test(a)) isbn10 = a;
    if (!isbn13 && b.length === 13 && /^[0-9]{13}$/.test(b)) isbn13 = b;

    const isbn13_raw = raw && !isbn13 && !isbn10 ? raw : null;
    return { isbn13, isbn10, isbn13_raw };
  }

  function computeAuthorDisplay(first, last) {
    const f = normalizeStr(first);
    const l = normalizeStr(last);
    if (f && l) return `${f} ${l}`;
    return l || f || null;
  }

  // Build a human-ish title string from up to 3 keyword+position pairs.
  function computeFullTitle({ kw, pos, kw1, pos1, kw2, pos2 }) {
    const parts = [];
    const push = (word, p, fallbackP) => {
      const w = normalizeStr(word);
      if (!w) return;
      const n = normalizeInt(p);
      parts.push({ p: Number.isFinite(n) ? n : fallbackP, w });
    };
    push(kw, pos, 1);
    push(kw1, pos1, 2);
    push(kw2, pos2, 3);
    parts.sort((a, b) => a.p - b.p);
    const title = parts.map((x) => x.w).join(" ").trim();
    return title || null;
  }

  function mapReadingStatus(v) {
    const s = normalizeStr(v);
    if (!s) return null;
    const x = s.toLowerCase();
    if (x === "open" || x === "inprogress" || x === "in-progress") return "in_progress";
    if (x === "in_progress" || x === "finished" || x === "abandoned" || x === "lost") return x;
    return s;
  }

  function rowToApi(row) {
    
    if (!row) return null;

    const widthCm = row.width != null ? row.width / 10 : null;
    const heightCm = row.height != null ? row.height / 10 : null;

    const authorFirst = row.author_first_name ?? null;
    const authorLast = row.author_last_name ?? null;
    const authorNameDisplay =
      normalizeStr(row.author_name_display) || computeAuthorDisplay(authorFirst, authorLast);

    const publisherName = normalizeStr(row.publisher_name) || null;
    const publisherNameDisplay = normalizeStr(row.publisher_name_display) || publisherName || null;
    const publisherAbbr = normalizeStr(row.publisher_abbr) || null;

    return {
      id: row.id,
      _id: row.id,
cover_available: false,
cover_url: null,
      barcode: row.barcode ?? null,

      author_id: row.author_id ?? null,
      author_lastname: authorLast,
      author_firstname: authorFirst,
      name_display: authorNameDisplay || null,
      author_name_display: authorNameDisplay || null,
   
      author_nationality: row.author_nationality ?? null,
      place_of_birth: row.place_of_birth ?? null,
      male_female: row.male_female ?? null,
      published_titles: row.published_titles ?? null,
      number_of_millionsellers: row.number_of_millionsellers ?? null,
      author_birth_date: row.author_birth_date ?? null,
      author_death_date: row.author_death_date ?? null,
      author_birth_date_precision: row.author_birth_date_precision ?? null,
      author_death_date_precision: row.author_death_date_precision ?? null,
genre_id: row.genre_id ?? null,
sub_genre_id: row.sub_genre_id ?? null,

genre_name: row.genre_name ?? null,
subgenre_name: row.subgenre_name ?? null,

genre_abbr: row.genre_abbr ?? row.genre ?? null,
subgenre_abbr: row.subgenre_abbr ?? row.sub_genre ?? null,
sub_genre_abbr: row.subgenre_abbr ?? row.sub_genre ?? null,

genre: row.genre_abbr ?? row.genre ?? null,
sub: row.subgenre_abbr ?? row.sub_genre ?? null,
      publisher_id: row.publisher_id ?? null,
      publisher_name: publisherName,
      publisher_name_display: publisherNameDisplay,
      publisher_abbr: publisherAbbr,

      title_display: row.title_display ?? null,
      subtitle_display: row.subtitle_display ?? null,
      number_titles: row.number_titles ?? 1,
      extra_titles: Array.isArray(row.extra_titles) ? row.extra_titles : [],
      title_keyword: row.title_keyword ?? null,
      title_keyword_position: row.title_keyword_position ?? null,
      title_keyword2: row.title_keyword2 ?? null,
      title_keyword2_position: row.title_keyword2_position ?? null,
      title_keyword3: row.title_keyword3 ?? null,
      title_keyword3_position: row.title_keyword3_position ?? null,

      pages: row.pages ?? null,
      page_num_pos: row.page_num_pos ?? null,
      chapters: row.chapters ?? null,
      last_word: row.last_word ?? null,
      last_word_code: row.last_word_code ?? null,
      last_word_p75: row.last_word_p75 ?? null,
      phys_code: row.phys_code ?? null,
      year_first_published: row.year_first_published ?? null,
      first_publish_year: row.year_first_published ?? null,
      edition_year: row.edition_year ?? null,
      purchase_price: row.purchase_price != null ? Number(row.purchase_price) : null,
      purchase_price_unknown: !!row.purchase_price_unknown,
      new_price: row.new_price != null ? Number(row.new_price) : null,
      new_price_currency: row.new_price_currency ?? null,
      new_price_source: row.new_price_source ?? null,
      used_price_median: row.used_price_median != null ? Number(row.used_price_median) : null,
      used_price_count: row.used_price_count ?? null,
      used_price_checked_at: row.used_price_checked_at ?? null,
      width_cm: widthCm,
      height_cm: heightCm,

      top_book: !!row.top_book,
      top_book_set_at: row.top_book_set_at ?? null,
      reading_status: row.reading_status ?? null,
      reading_status_updated_at: row.reading_status_updated_at ?? null,
      registered_at: row.registered_at ?? null,
      added_at: row.added_at ?? null,
      updated_at: row.updated_at ?? null,
      reviewed_at: row.reviewed_at ?? null,
      last_action_at:
        row.last_action_at ??
        row.updated_at ??
        row.reading_status_updated_at ??
        row.registered_at ??
        row.added_at ??
        null,

      home_featured_slot: row.home_featured_slot ?? null,
      homeFeaturedSlot: row.home_featured_slot ?? null,

      purchase_url: row.purchase_url ?? null,
      isbn13: row.isbn13 ?? null,
      isbn10: row.isbn10 ?? null,
      title_en: row.title_en ?? null,
      original_language: row.original_language ?? null,
      language: row.language ?? null,
     comment: row.comment ?? null,
action_time_period_display: row.action_time_period_display ?? null,
action_continent: row.action_continent ?? null,
action_country: row.action_country ?? null,
action_state: row.action_state ?? null,
action_city: row.action_city ?? null,
action_place_fictional: row.action_place_fictional ?? null,
action_time_year: row.action_time_year ?? null,
    };
  }

  const AUTHOR_SORT_EXPR = `COALESCE(
    NULLIF(a.name_display, ''),
    NULLIF(concat_ws(' ', a.first_name, a.last_name), '')
  )`;

  const PUBLISHER_SORT_EXPR = `COALESCE(
    NULLIF(p.name_display, ''),
    NULLIF(p.name, '')
  )`;

  const AUTHOR_RESOLVE_JOIN_SQL = `
    LEFT JOIN public.authors a ON a.id = b.author_id
  `;

  const PUBLISHER_RESOLVE_JOIN_SQL = `
    LEFT JOIN public.publishers p ON p.id = b.publisher_id
  `;

  const AUTHOR_RESOLVE_SELECT_SQL = `
    a.id::text AS author_id,
    a.name_display AS author_name_display,
    a.first_name AS author_first_name,
    a.last_name AS author_last_name,
    a.abbr AS author_abbr,
    a.author_nationality AS author_nationality,
    a.place_of_birth AS place_of_birth,
    a.male_female AS male_female,
    a.published_titles AS published_titles,
    a.number_of_millionsellers AS number_of_millionsellers,
    a.birth_date::text AS author_birth_date,
    a.death_date::text AS author_death_date,
    to_jsonb(a) ->> 'birth_date_precision' AS author_birth_date_precision,
    to_jsonb(a) ->> 'death_date_precision' AS author_death_date_precision
  `;

  const PUBLISHER_RESOLVE_SELECT_SQL = `
    p.id::text AS publisher_id,
    p.name AS publisher_name,
    p.name_display AS publisher_name_display,
    p.abbr AS publisher_abbr
  `;

  /* ------------------------- schema introspection cache ---------------------- */

  const _columnsCache = new Map(); // key: tableName => { ts, cols:Set<string> }

  async function getColumns(pool, tableName) {
    const key = String(tableName);
    const now = Date.now();
    const cached = _columnsCache.get(key);
    if (cached && now - cached.ts < 5 * 60 * 1000) return cached.cols;

    const { rows } = await pool.query(
      `
      SELECT column_name
      FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      `,
      [key]
    );

    const cols = new Set(rows.map((r) => r.column_name));
    _columnsCache.set(key, { ts: now, cols });
    return cols;
  }

  /* ----------------------------- reviewed_at -------------------------------- */

  // Merkt sich, wann ein Buch zuletzt zum Bearbeiten geöffnet wurde
  // (GET /books/:id -> ✎ in der Suche). Suchen/Listen setzen NICHTS.
  // Schreibt NUR reviewed_at (kein updated_at). "Letzte Aktion" berücksichtigt
  // reviewed_at trotzdem (mapSort), damit angeschaute Bücher oben stehen.
  function stampReviewed(pool, ids) {
    const list = [...new Set((ids || []).map((x) => String(x || "").trim()).filter((x) => UUID_RE.test(x)))];
    if (!list.length) return;
    getColumns(pool, "books")
      .then((cols) => {
        if (!cols.has("reviewed_at")) return null;
        return pool.query(
          `UPDATE public.books SET reviewed_at = now() WHERE id = ANY($1::uuid[])`,
          [list]
        );
      })
      .catch((err) => console.error("stampReviewed error", err.message || err));
  }

  function pickKnownColumns(colsSet, obj) {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      if (colsSet.has(k)) out[k] = v;
    }
    return out;
  }

  /* ------------------- author life dates (birth year / death date) ------------------ */

  const _colTypeCache = new Map(); // "table.col" => { ts, type }

  async function getColumnType(db, table, col) {
    const key = `${table}.${col}`;
    const now = Date.now();
    const cached = _colTypeCache.get(key);
    if (cached && now - cached.ts < 5 * 60 * 1000) return cached.type;
    const { rows } = await db.query(
      `SELECT data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
      [table, col]
    );
    const type = rows[0]?.data_type ? String(rows[0].data_type).toLowerCase() : null;
    _colTypeCache.set(key, { ts: now, type });
    return type;
  }

  // "1947" | "1999-05-03" | "3.5.1999" | "03.05.1999" -> { y, m, d } (m/d may be null)
  function parseLooseDate(v) {
    const t = String(v ?? "").trim();
    if (!t) return null;
    let m;
    if ((m = t.match(/^(\d{4})$/))) return { y: +m[1], m: null, d: null };
    if ((m = t.match(/^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?/))) return { y: +m[1], m: +m[2], d: m[3] ? +m[3] : null };
    if ((m = t.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/))) return { y: +m[3], m: +m[2], d: +m[1] };
    if ((m = t.match(/^(\d{1,2})\.(\d{4})$/))) return { y: +m[2], m: +m[1], d: null };
    const err = new Error(`invalid date "${v}"`);
    err.status = 400;
    err.code = "invalid_author_date";
    throw err;
  }

  function lifeDateForColumn(parsed, type) {
    if (!parsed) return null;
    const pad = (n) => String(n).padStart(2, "0");
    if (/int|numeric/.test(type || "")) return parsed.y;
    const iso = `${parsed.y}-${pad(parsed.m || 1)}-${pad(parsed.d || 1)}`;
    if (/date|timestamp/.test(type || "")) return iso;
    // text-like column: keep only the precision we actually know
    if (!parsed.m) return String(parsed.y);
    if (!parsed.d) return `${parsed.y}-${pad(parsed.m)}`;
    return iso;
  }

  // Writes authors.birth_date / authors.death_date for the author of the given book.
  // Only touches fields present in the request body ("" clears).
  async function applyAuthorLifeDates(db, bookId, src) {
    const b = src || {};
    // author_birth_date: genaues Datum oder nur Jahr; author_birth_year: alt, nur Jahr
    const birthRaw = b.author_birth_date !== undefined ? b.author_birth_date : b.author_birth_year;
    const hasBirth = birthRaw !== undefined;
    const hasDeath = b.author_death_date !== undefined;
    if (!bookId || (!hasBirth && !hasDeath)) return;

    const authorCols = await getColumns(db, "authors");
    const sets = [];
    const params = [bookId];
    const precisionOf = (p) => (!p ? null : !p.m ? "year" : !p.d ? "month" : "day");
    const addLifeDate = async (col, raw) => {
      if (!authorCols.has(col)) return;
      const parsed = parseLooseDate(raw);
      params.push(lifeDateForColumn(parsed, await getColumnType(db, "authors", col)));
      sets.push(`${col} = $${params.length}`);
      if (authorCols.has(`${col}_precision`)) {
        params.push(precisionOf(parsed));
        sets.push(`${col}_precision = $${params.length}::public.date_precision`);
      }
    };
    if (hasBirth) await addLifeDate("birth_date", birthRaw);
    if (hasDeath) await addLifeDate("death_date", b.author_death_date);
    if (!sets.length) return;
    await db.query(
      `UPDATE public.authors SET ${sets.join(", ")}
        WHERE id = (SELECT author_id FROM public.books WHERE id = $1::uuid)`,
      params
    );
  }

  /* ----------------------- Landschaften / Epochen am Buch ----------------------- */
  // body.landscape_ids / body.time_era_ids: vollständige Liste (ersetzt die bisherige).
  // Fehlt der Schlüssel im Body, bleibt die Zuordnung unverändert.
  // Region/Land füllen die DB-Trigger (V20261109_03) automatisch, wenn dort leer.
  const PLACE_TAGS = [
    { key: "landscape_ids", table: "book_landscapes", col: "landscape_id", ref: "landscapes" },
    { key: "time_era_ids", table: "book_time_eras", col: "time_era_id", ref: "time_eras" },
  ];

  function normalizeUuidList(v) {
    const arr = Array.isArray(v) ? v : v == null || v === "" ? [] : [v];
    const out = [];
    for (const x of arr) {
      const s = String(x ?? "").trim().toLowerCase();
      if (UUID_RE.test(s) && !out.includes(s)) out.push(s);
    }
    return out;
  }

  // body.keywords (Schlagwort-Namen) läuft mit über applyPlaceTags
  function hasPlaceTags(src) {
    return PLACE_TAGS.some((t) => hasOwn(src || {}, t.key)) || hasOwn(src || {}, "keywords");
  }

  async function placeTagTablesReady(db) {
    const { rows } = await db.query(
      `SELECT to_regclass('public.book_landscapes') IS NOT NULL AS book_landscapes,
              to_regclass('public.book_time_eras')  IS NOT NULL AS book_time_eras`
    );
    return rows[0] || {};
  }

  // Einträge sind entweder IDs oder freier Text. Freier Text darf einen Pfad
  // enthalten: "Anden › Cerro Torre" bzw. "Anden > Cerro Torre".
  // Fehlende Einträge werden angelegt; ein neuer Eintrag übernimmt Region/Land/
  // Bundesland des Buchs, damit er beim nächsten Buch selbst ausfüllen kann.
  function slugify(name) {
    const base = String(name || "")
      .toLowerCase()
      .replace(/ä/g, "ae").replace(/ö/g, "oe").replace(/ü/g, "ue").replace(/ß/g, "ss")
      .normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    return base || "eintrag";
  }

  async function uniqueSlug(db, table, name) {
    const base = slugify(name);
    const { rows } = await db.query(
      `SELECT slug FROM public.${table} WHERE slug = $1 OR slug LIKE $1 || '-%'`,
      [base]
    );
    const used = new Set(rows.map((r) => r.slug));
    if (!used.has(base)) return base;
    for (let i = 2; ; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`;
  }

  function splitPlacePath(text) {
    return String(text || "")
      .split(/\s*(?:›|>|»)\s*/)
      .map((x) => x.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .slice(0, 6);
  }

  async function resolvePlaceTagText(db, t, text, book) {
    const parts = splitPlacePath(text);
    let parentId = null;
    let parentKind = null;
    let id = null;
    for (let i = 0; i < parts.length; i++) {
      const name = parts[i];
      const isLeaf = i === parts.length - 1;
      const found = await db.query(
        `SELECT id, parent_id${t.ref === "landscapes" ? ", kind" : ", NULL::text AS kind"}
           FROM public.${t.ref}
          WHERE lower(name) = lower($1)
          ORDER BY (parent_id IS NOT DISTINCT FROM $2::uuid) DESC, sort_order
          LIMIT 1`,
        [name, parentId]
      );
      if (found.rowCount) {
        id = found.rows[0].id;
        // Oberbegriff nachtragen, wenn der Eintrag noch keinen hat (ohne Ring zu bauen)
        if (parentId && !found.rows[0].parent_id && parentId !== id) {
          await db.query(
            `UPDATE public.${t.ref} SET parent_id = $2::uuid, updated_at = now()
              WHERE id = $1::uuid AND parent_id IS NULL
                AND NOT EXISTS (
                  WITH RECURSIVE up AS (
                    SELECT id, parent_id FROM public.${t.ref} WHERE id = $2::uuid
                    UNION SELECT x.id, x.parent_id FROM public.${t.ref} x JOIN up ON x.id = up.parent_id
                  ) SELECT 1 FROM up WHERE id = $1::uuid)`,
            [id, parentId]
          );
        }
        parentKind = found.rows[0].kind;
      } else {
        const slug = await uniqueSlug(db, t.ref, name);
        const cont = book?.action_continent ?? null;
        const country = isLeaf ? normalizeStr(book?.action_country) : null;
        const state = isLeaf ? normalizeStr(book?.action_state) : null;
        if (t.ref === "landscapes") {
          const kind = parentKind === "gebirge" ? "gipfel" : "landschaft";
          const r = await db.query(
            `INSERT INTO public.landscapes (slug, name, kind, parent_id, continent, countries, default_country, default_state, notes)
             VALUES ($1, $2, $3, $4::uuid, $5::int2, CASE WHEN $6::text IS NULL THEN '{}'::text[] ELSE ARRAY[$6::text] END, $6, $7,
                     'angelegt beim Speichern eines Buchs')
             RETURNING id`,
            [slug, name, kind, parentId, cont, country, state]
          );
          id = r.rows[0].id;
          parentKind = kind;
        } else {
          const r = await db.query(
            `INSERT INTO public.time_eras (slug, name, parent_id, continents, countries, default_country, notes)
             VALUES ($1, $2, $3::uuid,
                     CASE WHEN $4::int2 IS NULL THEN '{}'::int2[] ELSE ARRAY[$4::int2] END,
                     CASE WHEN $5::text IS NULL THEN '{}'::text[] ELSE ARRAY[$5::text] END, $5,
                     'angelegt beim Speichern eines Buchs')
             RETURNING id`,
            [slug, name, parentId, cont, country]
          );
          id = r.rows[0].id;
        }
      }
      parentId = id;
    }
    return id;
  }

  async function applyPlaceTags(db, bookId, src) {
    const b = src || {};
    if (!bookId || !hasPlaceTags(b)) return;
    const ready = await placeTagTablesReady(db);
    let book = null;
    for (const t of PLACE_TAGS) {
      if (!hasOwn(b, t.key) || !ready[t.table]) continue;
      const raw = Array.isArray(b[t.key]) ? b[t.key] : b[t.key] == null || b[t.key] === "" ? [] : [b[t.key]];
      const ids = [];
      for (const item of raw) {
        const s = String(item ?? "").trim();
        if (!s) continue;
        let id = null;
        if (UUID_RE.test(s)) {
          id = s.toLowerCase();
        } else {
          if (!book) {
            book = (await db.query(
              `SELECT action_continent, action_country, action_state FROM public.books WHERE id = $1::uuid`,
              [bookId]
            )).rows[0] || {};
          }
          id = await resolvePlaceTagText(db, t, s, book);
        }
        if (id && !ids.includes(id)) ids.push(id);
      }
      await db.query(
        `DELETE FROM public.${t.table}
          WHERE book_id = $1::uuid AND NOT (${t.col} = ANY($2::uuid[]))`,
        [bookId, ids]
      );
      if (!ids.length) continue;
      // unbekannte IDs werden ignoriert statt den ganzen Speichervorgang abzubrechen
      await db.query(
        `INSERT INTO public.${t.table} (book_id, ${t.col}, sort_order, source)
         SELECT $1::uuid, x.id, x.ord, 'manual'
           FROM unnest($2::uuid[]) WITH ORDINALITY AS x(id, ord)
           JOIN public.${t.ref} r ON r.id = x.id
         ON CONFLICT (book_id, ${t.col}) DO UPDATE SET sort_order = EXCLUDED.sort_order`,
        [bookId, ids]
      );
    }
    if (hasOwn(b, "keywords")) await applyBookKeywords(db, bookId, b.keywords);
  }

  async function loadPlaceTags(db, bookId) {
    const out = { landscape_ids: [], time_era_ids: [] };
    try {
      const ready = await placeTagTablesReady(db);
      for (const t of PLACE_TAGS) {
        if (!ready[t.table]) continue;
        const { rows } = await db.query(
          `SELECT ${t.col} AS id FROM public.${t.table}
            WHERE book_id = $1::uuid
            ORDER BY sort_order NULLS LAST, created_at`,
          [bookId]
        );
        out[t.key] = rows.map((r) => r.id);
      }
    } catch (e) {
      console.error("loadPlaceTags failed", e);
    }
    return out;
  }

  /* ------------------------- author / publisher helpers ---------------------- */

  function normalizeKey(v) {
    const s = normalizeStr(v);
    if (!s) return null;
    return s.toLowerCase().replace(/\s+/g, " ").trim();
  }

  function splitNameDisplay(display) {
    const d = normalizeStr(display);
    if (!d) return { first: null, last: null };
    const parts = d.split(/\s+/).filter(Boolean);
    if (parts.length < 2) return { first: null, last: parts[0] || null };
    return { first: parts.slice(0, -1).join(" "), last: parts[parts.length - 1] };
  }

  // Vergleichsform eines Autorennamens: ohne Groß/Klein, Akzente, Satz- und Leerzeichen
  function authorNameKey(v) {
    return String(v ?? "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  }

  function normalizeUuid(v) {
    const s = String(v || "").trim();
    return UUID_RE.test(s) ? s : null;
  }

  function parseExistingBookIdFromPgDetail(detail) {
    const m = /existing_id=([0-9a-f-]{36})/i.exec(String(detail || ""));
    return m?.[1] || null;
  }

  function sendKnownPgError(res, err) {
    const code = String(err?.code || "");
    const msg = String(err?.message || "");
    const detail = String(err?.detail || "");
    const constraint = String(err?.constraint || "");
    const column = String(err?.column || "");

    // our own validation errors (e.g. normalizeCopyLanguage)
    if (code === "invalid_author_date") {
      return res.status(400).json({ error: "invalid_author_date", message: "Ungültiges Datum beim Autor (z. B. 1947 oder 03.05.1999)." });
    }
    if (code === "last_word_p75_unavailable") {
      return res.status(503).json({
        error: "last_word_p75_unavailable",
        message:
          "„Letztes Wort auf Seite 75“ kann noch nicht gespeichert werden: Die Datenbank-Migration V20261222_01 fehlt (nach dem Einspielen bis zu 5 Minuten warten).",
      });
    }
    if (code === "invalid_language") {
      return res.status(400).json({ error: "invalid_language", message: "Ungültige Sprache (z. B. de, en, fr)." });
    }

    // V20261118_01: a book in_progress must always hold a barcode; only
    // finished/abandoned/lost releases it.
    if (code === "23514" && /in_progress_requires_barcode/i.test(msg)) {
      return res.status(409).json({
        error: "in_progress_requires_barcode",
        message:
          "Ein Buch in Arbeit braucht einen Barcode. Der Barcode wird nur frei, wenn das Buch fertig, abgebrochen oder verloren ist.",
        detail: detail || null,
      });
    }

    if (code === "23505" && /near_duplicate_book_blocked/i.test(msg)) {
      return res.status(409).json({
        error: "near_duplicate_book_blocked",
        message:
          "Ein sehr ähnlicher Bucheintrag wurde gerade eben bereits angelegt. Bitte den vorhandenen Eintrag weiterverwenden.",
        existing_book_id: parseExistingBookIdFromPgDetail(detail),
        detail: detail || null,
      });
    }

    // phys_code (Breite-Höhe-Seiten-Position-Kapitel) must identify exactly one book.
    if (code === "23505" && /books_phys_code_unique/i.test(constraint + " " + msg)) {
      const m = detail.match(/=\(([^)]*)\)/);
      return res.status(409).json({
        error: "phys_code_taken",
        message:
          `Die Buch-Nummer ${m ? m[1] + " " : ""}gehört bereits zu einem anderen Buch. ` +
          "Bitte Maße, Seitenzahl, Position der Seitenzahl und Kapitel prüfen.",
        phys_code: m ? m[1] : null,
      });
    }

    // Generic unique-constraint violation (duplicate value on some column).
    if (code === "23505") {
      return res.status(409).json({
        error: "duplicate_value",
        message: constraint
          ? `Dieser Wert ist bereits vergeben (Regel: ${constraint}).`
          : "Dieser Eintrag existiert bereits (Duplikat).",
        constraint: constraint || null,
        detail: detail || null,
      });
    }

    // Foreign key violation - e.g. author_id/publisher_id/genre_id/sub_genre_id
    // points at a row that doesn't exist.
    if (code === "23503") {
      return res.status(400).json({
        error: "invalid_reference",
        message:
          "Ein verknüpfter Datensatz (z. B. Autor, Verlag oder Genre) wurde nicht gefunden.",
        constraint: constraint || null,
        detail: detail || null,
      });
    }

    // NOT NULL violation - a required DB column was left empty.
    if (code === "23502") {
      return res.status(400).json({
        error: "missing_required_field",
        message: column
          ? `Pflichtfeld fehlt: ${column}.`
          : "Ein Pflichtfeld fehlt.",
        column: column || null,
      });
    }

    if (code === "23514" && /final_status_is_terminal/i.test(msg)) {
      return res.status(409).json({
        error: "final_status_is_terminal",
        message:
          "Dieses Buch ist bereits finished/abandoned/lost. Der Status ist endgültig – zum erneuten Lesen bitte neu hochladen.",
      });
    }

    // CHECK constraint violation - e.g. width/height < 1, invalid format,
    // invalid reading_status, invalid language code, etc.
    if (code === "23514") {
      return res.status(400).json({
        error: "invalid_value",
        message: constraint
          ? `Eingabe verletzt eine Datenregel (${constraint}).`
          : "Eine Eingabe ist ungültig.",
        constraint: constraint || null,
      });
    }

    // Malformed input value (e.g. invalid UUID or number for a typed column).
    if (code === "22P02") {
      return res.status(400).json({
        error: "invalid_input_format",
        message: "Ein Feld hat ein ungültiges Format (z. B. ID oder Zahl).",
        detail: detail || null,
      });
    }

    return null;
  }

  async function upsertAuthor(
    db,
    {
      authorId,
      key,
      firstName,
      lastName,
      nameDisplay,
      abbreviation,
      publishedTitles,
      numberOfMillionSellers,
      maleFemale,
      authorNationality,
      nationalityDefault, // nur setzen, wenn der Autor noch keine Nationalität hat
      placeOfBirth,
    }
  ) {
    const authorUuid = normalizeUuid(authorId);
    const disp = normalizeStr(nameDisplay);
    const first = normalizeStr(firstName);
    const last = normalizeStr(lastName);
    const guessed = splitNameDisplay(disp);

    // Der angezeigte Name (vom Cover) hat Vorrang. Vor-/Nachname, die nicht dazu
    // passen (z. B. Rest aus dem ISBN-Lookup), werden verworfen – sonst würde unten
    // über den alten Namen der falsche Autor gefunden.
    const partFits = (part) => !part || !disp || authorNameKey(disp).includes(authorNameKey(part));
    const partsFit = partFits(first) && partFits(last);
    const effFirst = (partsFit ? first : null) ?? guessed.first;
    const effLast = (partsFit ? last : null) ?? guessed.last;
    const effDisplay = disp || computeAuthorDisplay(effFirst, effLast);
    const effAbbr = normalizeStr(abbreviation);

    const effPublished = normalizeInt(publishedTitles);
    const effMillions = normalizeInt(numberOfMillionSellers);
    const effMaleFemale = normalizeStr(maleFemale);
    const effNationality = normalizeStr(authorNationality);
    const effNationalityDefault = effNationality ? null : normalizeStr(nationalityDefault);
    const effPlaceOfBirth = normalizeStr(placeOfBirth);
   const k = normalizeKey(key || effDisplay || effLast);
    if (!authorUuid && !k) return null;

    const baseCols = `id, name, name_display, first_name, last_name,
                      published_titles, number_of_millionsellers, male_female, author_nationality, place_of_birth`;

    // Ergänzt nur LEERE Namensfelder. Eine Autoren-Zeile gehört zu allen Büchern des
    // Autors und wird beim Speichern eines einzelnen Buchs nie umbenannt; das geht
    // nur auf der Autorenseite im Admin-Bereich.
    const mergeAuthor = async (row) => {
      if (!row?.id) return null;
      const { rows } = await db.query(
        `
        UPDATE public.authors
        SET
          name_display = COALESCE(NULLIF(btrim(name_display), ''), $2),
          first_name = COALESCE(NULLIF(btrim(first_name), ''), CASE WHEN NULLIF(btrim(last_name), '') IS NULL THEN $3 END),
          last_name = COALESCE(NULLIF(btrim(last_name), ''), $4),
          published_titles = COALESCE($5, published_titles),
number_of_millionsellers = COALESCE($6, number_of_millionsellers),
male_female = COALESCE($7, male_female),
author_nationality = COALESCE($8, author_nationality, $10),
place_of_birth = COALESCE($9, place_of_birth)
        WHERE id = $1::uuid
        RETURNING ${baseCols}
        `,
        [
  row.id,
  effDisplay,
  effFirst,
  effLast,
  effPublished,
  effMillions,
  effMaleFemale,
  effNationality,
  effPlaceOfBirth,
  effNationalityDefault,
]
      );
      return rows[0] || null;
    };

    const fetchById = async (id) => {
      const { rows } = await db.query(
        `SELECT ${baseCols} FROM public.authors WHERE id = $1::uuid LIMIT 1`,
        [id]
      );
      return rows[0] || null;
    };

    if (authorUuid) {
      const row = await fetchById(authorUuid);
      // Anderer Name als bei diesem Autor -> das Buch hat einen anderen Autor:
      // unten nach Namen suchen bzw. neu anlegen, statt den Autor umzubenennen.
      const rowName = normalizeStr(row?.name_display) || computeAuthorDisplay(row?.first_name, row?.last_name);
      const renamed = !!disp && !!rowName && authorNameKey(disp) !== authorNameKey(rowName);
      if (row && !renamed) return mergeAuthor(row);
    }

    
    if (effDisplay || (effFirst && effLast) || k) {
      const byName = await db.query(
        `
        SELECT ${baseCols}
        FROM public.authors
        WHERE ($1::text IS NOT NULL AND lower(name_display) = lower($1))
          OR ($2::text IS NOT NULL AND $3::text IS NOT NULL AND lower(first_name) = lower($2) AND lower(last_name) = lower($3))
          OR ($4::text IS NOT NULL AND lower(name) = lower($4))
        ORDER BY
          CASE
            WHEN $1::text IS NOT NULL AND lower(name_display) = lower($1) THEN 1
            WHEN $2::text IS NOT NULL AND $3::text IS NOT NULL AND lower(first_name) = lower($2) AND lower(last_name) = lower($3) THEN 2
            WHEN $4::text IS NOT NULL AND lower(name) = lower($4) THEN 3
            ELSE 99
          END,
          name_display NULLS LAST,
          id
        LIMIT 1
        `,
        [effDisplay, effFirst, effLast, k]
      );
      if (byName.rows[0]) return mergeAuthor(byName.rows[0]);
    }

       // CORRECTED CODE:
    if (effLast) {
      const uniqueLast = await db.query(
        `
        SELECT ${baseCols}
        FROM public.authors
        WHERE lower(last_name) = lower($1)
          -- ENFORCE STRICT MATCHING:
          -- Only match if first_name matches (if provided) OR abbr matches (if provided)
          AND (
            ($2::text IS NOT NULL AND lower(first_name) = lower($2)) 
            OR 
            ($3::text IS NOT NULL AND lower(abbr) = lower($3))
          )
        ORDER BY name_display NULLS LAST, id
        LIMIT 2
        `,
        [effLast, effFirst, effAbbr] // Pass effFirst and effAbbr here
      );
      
      if (uniqueLast.rows.length === 1) return mergeAuthor(uniqueLast.rows[0]);
    }

    if (!k) return null;

    try {
      const { rows } = await db.query(
        `
        INSERT INTO public.authors (
          name, name_display, first_name, last_name,
          published_titles, number_of_millionsellers,
          male_female, author_nationality, place_of_birth
        )
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (name) DO UPDATE SET
          name_display = COALESCE(EXCLUDED.name_display, public.authors.name_display),
          first_name   = COALESCE(EXCLUDED.first_name, public.authors.first_name),
          last_name    = COALESCE(EXCLUDED.last_name, public.authors.last_name),
          published_titles = COALESCE(EXCLUDED.published_titles, public.authors.published_titles),
          number_of_millionsellers = COALESCE(EXCLUDED.number_of_millionsellers, public.authors.number_of_millionsellers),
          male_female = COALESCE(EXCLUDED.male_female, public.authors.male_female),
          author_nationality = COALESCE($10, public.authors.author_nationality, EXCLUDED.author_nationality),
          place_of_birth = COALESCE(EXCLUDED.place_of_birth, public.authors.place_of_birth)
        RETURNING ${baseCols}
        `,
        [
          k,
          effDisplay,
          effFirst,
          effLast,
          effPublished,
          effMillions,
          effMaleFemale,
          effNationality ?? effNationalityDefault,
          effPlaceOfBirth,
          effNationality,
        ]
      );
      return rows[0] || null;
    } catch (err) {
      if (String(err?.code) !== "23505") throw err;

     
      const byName = await db.query(
        `SELECT ${baseCols} FROM public.authors WHERE lower(name) = lower($1) LIMIT 1`,
        [k]
      );
      if (byName.rows[0]) return mergeAuthor(byName.rows[0]);

      throw err;
    }
  }

  function normalizePublisherAbbr(v) {
    const s = normalizeStr(v);
    return s ? s.replace(/\s+/g, " ").trim() : null;
  }

  async function upsertPublisher(db, { publisherId, key, nameDisplay, abbr }) {
    const publisherUuid = normalizeUuid(publisherId);
const rawDisp = normalizeStr(nameDisplay);
const explicitAbbr = normalizePublisherAbbr(abbr);

const displayLooksLikeAbbr =
  rawDisp && /^[A-Za-z0-9]{1,10}\.$/.test(rawDisp);

const disp = displayLooksLikeAbbr && !explicitAbbr ? null : rawDisp;
const ab = explicitAbbr || (displayLooksLikeAbbr ? normalizePublisherAbbr(rawDisp) : null);

const k = normalizeKey(key || disp || ab);

    if (!publisherUuid && !k) return null;

    const baseCols = `id, name, name_display, abbr`;

    // An abbreviation is only filled in when no OTHER publisher already owns
    // it (publishers_abbr_norm_uq). Otherwise the whole book registration
    // would fail just because of a cosmetic abbreviation (happened with
    // duplicate publisher entries).
    const ABBR_FREE_SQL = (idExpr, abbrExpr) => `
      NOT EXISTS (
        SELECT 1 FROM public.publishers p2
        WHERE p2.id IS DISTINCT FROM ${idExpr}
          AND p2.abbr IS NOT NULL
          AND regexp_replace(lower(p2.abbr), '[^a-z0-9]+', '', 'g')
            = regexp_replace(lower(${abbrExpr}), '[^a-z0-9]+', '', 'g')
      )`;

    const mergePublisher = async (row) => {
      if (!row?.id) return null;
      const { rows } = await db.query(
        `
        UPDATE public.publishers
        SET
          name_display = COALESCE($2, name_display),
          abbr = CASE
                   WHEN abbr IS NULL AND $3::text IS NOT NULL AND ${ABBR_FREE_SQL("$1::uuid", "$3::text")}
                   THEN $3
                   ELSE abbr
                 END
        WHERE id = $1::uuid
        RETURNING ${baseCols}
        `,
        [row.id, disp, ab]
      );
      return rows[0] || null;
    };

    if (publisherUuid) {
      const byId = await db.query(
        `SELECT ${baseCols} FROM public.publishers WHERE id = $1::uuid LIMIT 1`,
        [publisherUuid]
      );
      if (byId.rows[0]) return mergePublisher(byId.rows[0]);
    }

    if (ab) {
      const byAbbr = await db.query(
        `
        SELECT ${baseCols}
        FROM public.publishers
        WHERE lower(abbr) = lower($1)
          OR regexp_replace(lower(abbr), '[^a-z0-9]+', '', 'g') = regexp_replace(lower($1), '[^a-z0-9]+', '', 'g')
        LIMIT 1
        `,
        [ab]
      );
      if (byAbbr.rows[0]) return mergePublisher(byAbbr.rows[0]);

      const byAlias = await db.query(
        `
        SELECT p.${baseCols}
        FROM public.publisher_aliases pa
        JOIN public.publishers p ON lower(p.name_display) = lower(pa.full_name)
        WHERE pa.abbr_norm = regexp_replace(lower($1), '[^a-z0-9]+', '', 'g')
        LIMIT 1
        `,
        [ab]
      );
      if (byAlias.rows[0]) return mergePublisher(byAlias.rows[0]);
    }

    if (disp || k) {
      const byName = await db.query(
        `
        SELECT ${baseCols}
        FROM public.publishers
        WHERE ($1::text IS NOT NULL AND lower(name_display) = lower($1))
          OR ($2::text IS NOT NULL AND lower(name) = lower($2))
        ORDER BY
          CASE
            WHEN $1::text IS NOT NULL AND lower(name_display) = lower($1) THEN 1
            WHEN $2::text IS NOT NULL AND lower(name) = lower($2) THEN 2
            ELSE 99
          END,
          name_display NULLS LAST,
          name
        LIMIT 1
        `,
        [disp, k]
      );
      if (byName.rows[0]) return mergePublisher(byName.rows[0]);
    }

    if (!k) return null;

    const { rows } = await db.query(
      `
      INSERT INTO public.publishers (name, name_display, abbr)
      VALUES (
        $1, $2,
        CASE WHEN $3::text IS NOT NULL AND ${ABBR_FREE_SQL("NULL::uuid", "$3::text")} THEN $3 ELSE NULL END
      )
      ON CONFLICT (name) DO UPDATE SET
        name_display = COALESCE(EXCLUDED.name_display, public.publishers.name_display),
        abbr = COALESCE(public.publishers.abbr, EXCLUDED.abbr)
      RETURNING ${baseCols}
      `,
      [k, disp, ab]
    );

    return rows[0] || null;
  }
  /* ------------------------- barcode / size helpers -------------------------- */

  /**
   * Barcode-Regel für NEUE Bücher (utils/barcodeRules.js):
   * Farbe nur über die Breite, Position nur über die Positionsgruppe.
   * Die Höhe wird nicht mehr gebraucht (Parameter bleibt nur für die Aufrufer).
   * Mirrors backend/routes/api/barcodes/previewBarcode.js.
   */
  async function resolveRuleAndPos(_pool, widthCm, _heightCm) {
    return resolveBarcodeRule(widthCm);
  }

  /**
   * Pick the best AVAILABLE barcode for the rule: the prefixes are tried in
   * the order of the position group (e.g. db -> ob -> lb -> rb), within one
   * prefix the lowest rank_in_inventory wins.
   */
  async function pickBestBarcode(pool, rule) {
    const prefixes = (rule?.prefixes || []).filter(Boolean).map((x) => String(x).toLowerCase());
    if (!prefixes.length) return null;

    // Shared rule (utils/barcodeHolders.js): free only when NO in_progress
    // book carries the code any more (book_barcodes AND open ledger rows),
    // and no unresolved conflict observation. Identical to preview-barcode.
    return (await pickFreeBarcode(pool, prefixes)) ?? null;
  }

  async function assignBarcodeTx(
    pool,
    { bookId, barcode, expectedSizeRuleId, expectedPos, expectedPrefix, assignedAt }
  ) {
    const inv = await pool.query(
      `
      SELECT
        barcode,
        status,
        size_rule_id,
        sizegroup,
        band,
        lower(regexp_replace(barcode, '[0-9]+$', '')) AS prefix
      FROM public.barcode_inventory
      WHERE lower(barcode) = lower($1)
      FOR UPDATE
      `,
      [barcode]
    );

    const row = inv.rows[0];
    if (!row) throw new Error("barcode_not_found");

    if (expectedPos && row.band) {
  const expectedBand = posToBand(String(expectedPos).toLowerCase());
  if (String(row.band || "").toLowerCase() !== expectedBand) {
    throw new Error("barcode_wrong_position");
  }
}
    if (expectedPrefix) {
      if (String(row.prefix || "").toLowerCase() !== String(expectedPrefix).toLowerCase()) {
        throw new Error("barcode_wrong_prefix");
      }
    }

    // hard rule: a barcode may not be used by any OTHER book that is
    // currently reading_status = 'in_progress'. Only an in_progress book
    // may hold a barcode; finished/abandoned/wishlist links are stale
    // leftovers (legacy data, tolerated but must not block re-assignment
    // going forward) and must NOT block re-assignment.
    // Checks BOTH the live link and open ledger rows: with legacy
    // multi-copy codes only one copy can sit in book_barcodes, the others
    // are only visible as open barcode_assignments rows.
    const activeUse = await pool.query(
      `SELECT 1 WHERE ${heldByActiveBookSql("$1", { excludeBookExpr: "$2::uuid" })}`,
      [barcode, bookId]
    );

    if (activeUse.rowCount) {
      throw new Error("barcode_already_assigned_to_other_book");
    }

    // Same rule as pickBestBarcode's suggestion query, enforced again here
    // so a manually-typed barcode (not just an auto-suggested one) can't
    // slip past it: refuse to commit a barcode that has an unresolved
    // conflict observation against it.
    const conflict = await pool.query(
      `
      SELECT 1
      FROM public.barcode_conflict_observations
      WHERE lower(barcode) = lower($1)
        AND resolved = false
      LIMIT 1
      `,
      [barcode]
    );
    if (conflict.rowCount) {
      throw new Error("barcode_has_unresolved_conflict");
    }

    await pool.query(
      `
      UPDATE public.barcode_inventory
      SET status = 'ASSIGNED',
          updated_at = now(),
          size_rule_id = COALESCE(size_rule_id, $2)
      WHERE lower(barcode) = lower($1)
      `,
      [barcode, expectedSizeRuleId || null]
    );

    await pool.query(`DELETE FROM public.book_barcodes WHERE book_id = $1::uuid`, [bookId]);

    // book_barcodes.barcode is UNIQUE, so if a previous (now-freed) book still
    // holds a stale row for this exact barcode, the INSERT below would hit
    // ON CONFLICT DO NOTHING and silently fail to link the NEW book — leaving
    // it with no visible barcode anywhere search/list it by, while the old
    // book keeps showing up under this barcode with its own (wrong) data.
    // Clear any stale row for this barcode value first, regardless of which
    // book currently holds it.
    await pool.query(`DELETE FROM public.book_barcodes WHERE lower(barcode) = lower($1)`, [barcode]);

    const linkRes = await pool.query(
      `
      INSERT INTO public.book_barcodes (book_id, barcode)
      VALUES ($1::uuid, $2)
      ON CONFLICT DO NOTHING
      `,
      [bookId, barcode]
    );

    // ON CONFLICT DO NOTHING does not raise an error — if the row didn't
    // actually get inserted (rowCount 0), the save would otherwise commit
    // "successfully" with the book registered but no visible barcode link,
    // and nothing would ever tell the user. Fail loudly instead so this
    // surfaces as a real, displayed error.
    if (linkRes.rowCount !== 1) {
      throw new Error("book_barcode_link_failed");
    }

    await pool.query(
      `
      INSERT INTO public.barcode_assignments (barcode, book_id, assigned_at, freed_at)
      VALUES ($1, $2::uuid, $3, NULL)
      `,
      [barcode, bookId, assignedAt || new Date().toISOString()]
    );
  }

  async function fetchBookWithBarcode(pool, bookId) {
    const { rows } = await pool.query(
      `
      SELECT
        b.*, 
        bb.barcode,
        g.abbr AS genre_abbr,
sg.abbr AS subgenre_abbr,
g.genre_display AS genre_name,
sg.name AS subgenre_name,
${AUTHOR_RESOLVE_SELECT_SQL},
        ${PUBLISHER_RESOLVE_SELECT_SQL}
      FROM public.books b
      ${AUTHOR_RESOLVE_JOIN_SQL}
      ${PUBLISHER_RESOLVE_JOIN_SQL}
      LEFT JOIN public.genres g ON g.id = b.genre_id
LEFT JOIN public.sub_genres sg ON sg.id = b.sub_genre_id
      LEFT JOIN LATERAL (
        SELECT barcode FROM public.book_barcodes bb WHERE bb.book_id = b.id LIMIT 1
      ) bb ON true
      WHERE b.id = $1
      `,
      [bookId]
    );
    return rows[0] || null;
  }

  /* --------------------------------- list ----------------------------------- */

  function mapSort(sortByRaw) {
    const sortBy = String(sortByRaw || "").trim();
    const map = {
      registered_at: "b.registered_at",
      author_name_display: AUTHOR_SORT_EXPR,
      publisher_name_display: PUBLISHER_SORT_EXPR,
      genre_abbr: "g.abbr",
subgenre_abbr: "sg.abbr",
title_keyword: "b.title_keyword",
      reading_status_updated_at: "COALESCE(b.reading_status_updated_at, b.registered_at)",
      last_action_at: `GREATEST(
        COALESCE(b.updated_at, '-infinity'::timestamptz),
        COALESCE(b.reviewed_at, '-infinity'::timestamptz),
        COALESCE(b.reading_status_updated_at, '-infinity'::timestamptz),
        COALESCE(b.registered_at, '-infinity'::timestamptz),
        COALESCE(b.added_at, '-infinity'::timestamptz)
      )`,
      updated_at: "b.updated_at",
      reviewed_at: "b.reviewed_at",
      added_at: "b.added_at",
      pages: "b.pages",
    };
    return map[sortBy] || map.last_action_at;
  }

  async function listBooks(req, res) {
  try {
    const pool = getPool(req);

    const page = clampInt(req.query.page, 1, 1, 500000);
    const limit = clampInt(req.query.limit, 50, 1, 500);
    const offset = (page - 1) * limit;

    const order =
      String(req.query.order || req.query.sortDir || "desc").toLowerCase() === "asc"
        ? "ASC"
        : "DESC";

    const sortCol = mapSort(req.query.sortBy || req.query.sort);

    const where = [];
    const params = [];

    const q = normalizeStr(req.query.q);
    // Platzhalter-Suche für Barcodes: "ob0x" / "ob0*" = beginnt mit ob0,
    // "ob01?" = genau ein beliebiges Zeichen. Sucht dann NUR in Barcodes.
    const qBarcodePattern = q ? barcodeWildcardPattern(q) : null;
    if (qBarcodePattern) {
      params.push(qBarcodePattern);
      const p = `$${params.length}`;
      where.push(
        `(
          bb.barcode ILIKE ${p} OR
          EXISTS (
            SELECT 1
            FROM public.barcode_assignments ba_hist
            WHERE ba_hist.book_id = b.id
              AND ba_hist.barcode ILIKE ${p}
          ) OR
          EXISTS (
            SELECT 1
            FROM public.barcode_conflict_observations co
            WHERE co.book_id = b.id
              AND co.resolved = false
              AND co.barcode ILIKE ${p}
          )
        )`
      );
    } else if (q) {
      params.push(`%${q}%`);
      const p = `$${params.length}`;
      // phys_code (Breite-Höhe-Seiten-Position-Kapitel) only once the migration exists
      const listCols = await getColumns(pool, "books");
      let physCodeSearch = "";
      const qDigits = q.replace(/\s+/g, "");
      if (listCols.has("phys_code") && /^[0-9]{3,}([a-z0-9]{1,7})?$/i.test(qDigits)) {
        params.push(`%${qDigits.toLowerCase()}%`);
        physCodeSearch = `b.phys_code LIKE $${params.length} OR`;
      }

      where.push(
        `(
          b.title_display ILIKE ${p} OR
          ${AUTHOR_SORT_EXPR} ILIKE ${p} OR
          ${PUBLISHER_SORT_EXPR} ILIKE ${p} OR
          p.abbr ILIKE ${p} OR
          g.abbr ILIKE ${p} OR
          sg.abbr ILIKE ${p} OR
          b.title_keyword ILIKE ${p} OR
          b.title_keyword2 ILIKE ${p} OR
          b.title_keyword3 ILIKE ${p} OR
          b.isbn10 ILIKE ${p} OR
          b.isbn13 ILIKE ${p} OR
          ${physCodeSearch}
          bb.barcode ILIKE ${p} OR
          EXISTS (
            SELECT 1
            FROM public.barcode_assignments ba_hist
            WHERE ba_hist.book_id = b.id
              AND ba_hist.barcode ILIKE ${p}
          ) OR
          -- A barcode that was physically also spotted on this book (an
          -- unresolved conflict note) should still surface it in search,
          -- even though it isn't the "official" owner in book_barcodes.
          -- Otherwise the book someone is holding in their hands is
          -- invisible until the conflict gets resolved by hand.
          EXISTS (
            SELECT 1
            FROM public.barcode_conflict_observations co
            WHERE co.book_id = b.id
              AND co.resolved = false
              AND co.barcode ILIKE ${p}
          )
        )`
      );
    }

    const authorId = normalizeUuid(req.query.author_id ?? req.query.authorId);
    if (authorId) {
      params.push(authorId);
      where.push(`b.author_id = $${params.length}::uuid`);
    }

    const pagesEq = normalizeInt(req.query.pages ?? req.query.BSeiten);
    if (pagesEq !== null) {
      params.push(pagesEq);
      where.push(`b.pages = $${params.length}`);
    }

    // Merkmale des Exemplars – getrennt: Wort auf Seite 75 / letztes Wort im Buch.
    // Wörter: Anfang genügt ("hau" findet "Haus"), Groß-/Kleinschreibung egal.
    for (const col of ["last_word_p75", "last_word"]) {
      const word = normalizeLastWord(req.query[col]);
      if (!word) continue;
      if (!(await getColumns(pool, "books")).has(col)) {
        where.push("false"); // Migration fehlt noch -> kein Buch hat den Wert
        continue;
      }
      params.push(`${word.replace(/[\\%_]/g, "\\$&")}%`);
      where.push(`b.${col} ILIKE $${params.length}`);
    }
    const pageNumPosEq = normalizePageNumPos(req.query.page_num_pos);
    if (pageNumPosEq) {
      params.push(pageNumPosEq);
      where.push(`b.page_num_pos = $${params.length}`);
    }
    const languageEq = normalizeStr(req.query.language);
    if (languageEq) {
      params.push(languageEq.toLowerCase());
      where.push(`lower(b.language) = $${params.length}`);
    }

    const statusRaw = normalizeStr(req.query.status || req.query.reading_status);
    if (statusRaw) {
      const parts = String(statusRaw)
        .split(",")
        .map((s) => mapReadingStatus(String(s || "").trim()))
        .filter(Boolean);

      const uniq = Array.from(new Set(parts));

      if (uniq.length === 1) {
        params.push(uniq[0]);
        where.push(`b.reading_status = $${params.length}`);
      } else if (uniq.length > 1) {
        params.push(uniq);
        where.push(`b.reading_status = ANY($${params.length}::text[])`);
      }
    }

    const topOnly = normalizeBool(req.query.topOnly ?? req.query.top);
    if (topOnly === true) {
      where.push(`b.top_book = true`);
    }

    // Prüfliste: nur Bücher ohne vollständige Buch-Nummer (phys_code)
    if (normalizeBool(req.query.incomplete) === true) {
      where.push(`b.phys_code IS NULL`);
    }

    // nur Bücher, die aktuell einen Barcode haben (physisch vorhanden)
    if (normalizeBool(req.query.barcoded) === true) {
      where.push(`EXISTS (SELECT 1 FROM public.book_barcodes bbx WHERE bbx.book_id = b.id)`);
    }

    // registriert = registered_at gesetzt; nicht registriert = registered_at leer
    const registeredFilter = normalizeBool(req.query.registered);
    if (registeredFilter === true) where.push(`b.registered_at IS NOT NULL`);
    else if (registeredFilter === false) where.push(`b.registered_at IS NULL`);

    // nur Bücher, für die auf dem Server eine Cover-Datei liegt
    if (normalizeBool(req.query.hasCover ?? req.query.has_cover) === true) {
      params.push(Array.from(buildCoverMap().keys(), (k) => k.toLowerCase()));
      where.push(`lower(b.id::text) = ANY($${params.length}::text[])`);
    }

    const since = normalizeStr(req.query.since);
    if (since) {
      params.push(since);
      where.push(`b.registered_at >= $${params.length}::date`);
    }

    const theme = normalizeStr(req.query.theme);
    if (theme) {
      params.push(String(theme).toLowerCase().trim());
      const p = `$${params.length}`;
      where.push(
        `regexp_split_to_array(lower(coalesce(b.themes,'')), '\\s*,\\s*') @> ARRAY[${p}]`
      );
    }

    // Gleicher Titel = gleicher Autor + gleicher title_display (ohne Groß-/Kleinschreibung,
    // ohne Leerzeichen am Rand). Bücher ohne Titel zählen jeweils für sich.
    const TITLE_KEY_SQL = (alias) =>
      `COALESCE(NULLIF(lower(btrim(${alias}.title_display)), ''), ${alias}.id::text)`;

    const distinctRaw = String(req.query.distinct ?? req.query.distinctTitles ?? "").toLowerCase();
    const distinctTitles = distinctRaw === "1" || distinctRaw === "true";

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const fromJoinSql = `
      FROM public.books b
      ${AUTHOR_RESOLVE_JOIN_SQL}
      ${PUBLISHER_RESOLVE_JOIN_SQL}
      LEFT JOIN public.genres g ON g.id = b.genre_id
      LEFT JOIN public.sub_genres sg ON sg.id = b.sub_genre_id
      LEFT JOIN LATERAL (
        SELECT barcode
        FROM public.book_barcodes bb
        WHERE bb.book_id = b.id
        LIMIT 1
      ) bb ON true
    `;

    // "Nur verschiedene Titel": pro Titel genau ein Exemplar (das je nach
    // aktueller Sortierung erste) – Filter/Suche gelten wie gewohnt.
    const listWhereSql = distinctTitles
      ? `${whereSql ? `${whereSql} AND` : "WHERE"} b.id IN (
          SELECT DISTINCT ON (b.author_id, ${TITLE_KEY_SQL("b")}) b.id
          ${fromJoinSql}
          ${whereSql}
          ORDER BY b.author_id, ${TITLE_KEY_SQL("b")}, ${sortCol} ${order} NULLS LAST
        )`
      : whereSql;

    const countRes = await pool.query(
      `
      SELECT count(*)::int AS total
      ${fromJoinSql}
      ${listWhereSql}
      `,
      params
    );

    const total = countRes.rows[0]?.total ?? 0;

    const listRes = await pool.query(
      `
      SELECT
        b.*,
        bb.barcode,
       g.abbr AS genre_abbr,
sg.abbr AS subgenre_abbr,
g.genre_display AS genre_name,
sg.name AS subgenre_name,
${AUTHOR_RESOLVE_SELECT_SQL},
        ${PUBLISHER_RESOLVE_SELECT_SQL},
        COALESCE(tc.title_copies, 1)::int AS title_copies
      ${fromJoinSql}
      LEFT JOIN (
        SELECT author_id, ${TITLE_KEY_SQL("bt")} AS title_key, count(*)::int AS title_copies
        FROM public.books bt
        GROUP BY 1, 2
      ) tc ON tc.author_id IS NOT DISTINCT FROM b.author_id
          AND tc.title_key = ${TITLE_KEY_SQL("b")}
      ${listWhereSql}
      ORDER BY ${sortCol} ${order} NULLS LAST
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
      `,
      [...params, limit, offset]
    );

    const coverMap = buildCoverMap();
    const keywordMap = await loadKeywordsForBooks(pool, listRes.rows.map((r) => r.id));

const items = listRes.rows.map((row) => {
  const book = rowToApi(row);
  const cover = coverMap.get(String(book.id));

  return {
    ...book,
    keywords: keywordMap.get(String(book.id).toLowerCase()) || [],
    title_copies: Number(row.title_copies) || 1,
    cover_available: !!cover,
    cover_url:  cover?.full  || null,
    cover_home: cover?.home  || cover?.full || null,
  };
});
    const pages = Math.max(1, Math.ceil(total / limit) || 1);

    return res.json({ items, data: items, total, page, limit, pages });
  } catch (err) {
    console.error("listBooks error", err);
    return res.status(500).json({ error: "internal_error" });
  }
}
  /* ------------------------------ read one ---------------------------------- */

  // Return a full book record (all columns) plus UI-friendly alias fields.
  // Used by the edit form to prefill every field.
  async function getBook(req, res) {
    try {
      const pool = getPool(req);
      const id = String(req.params.id || "").trim();
      if (!UUID_RE.test(id)) return res.status(400).json({ error: "bad_id" });

      const { rows } = await pool.query(
        `
        SELECT
          b.*,
          g.abbr AS genre_abbr,
sg.abbr AS subgenre_abbr,
g.genre_display AS genre_name,
sg.name AS subgenre_name,
bb.barcode,
          ${AUTHOR_RESOLVE_SELECT_SQL},
          ${PUBLISHER_RESOLVE_SELECT_SQL}
        FROM public.books b
        ${AUTHOR_RESOLVE_JOIN_SQL}
        ${PUBLISHER_RESOLVE_JOIN_SQL}
        LEFT JOIN public.genres g ON g.id = b.genre_id
LEFT JOIN public.sub_genres sg ON sg.id = b.sub_genre_id
        LEFT JOIN LATERAL (
          SELECT barcode FROM public.book_barcodes bb WHERE bb.book_id = b.id LIMIT 1
        ) bb ON true
        WHERE b.id = $1::uuid
        LIMIT 1
        `,
        [id]
      );

      if (!rows.length) return res.status(404).json({ error: "not_found" });

      const row = rows[0];
      const book = rowToApi(row);
const coverMap = buildCoverMap();
const cover = coverMap.get(String(book.id));

const placeTags = await loadPlaceTags(pool, id);
const keywords = (await loadBookKeywords(pool, id)).map((k) => k.name);

stampReviewed(pool, [id]);

return res.json({
  ...row,
  ...book,
  ...placeTags,
  keywords,
  cover_available: !!cover,
  cover_url:  cover?.full  || null,
  cover_home: cover?.home  || cover?.full || null,
});
    } catch (err) {
      console.error("getBook error", err);
      return res.status(500).json({ error: "internal_error" });
    }
  }

  /* ------------------------------ autocomplete -------------------------------- */
  async function autocomplete(req, res) {
    try {
      const pool = getPool(req);

      const field = String(req.query.field || "").trim();
      const q = String(req.query.q || "").trim();
      if (!field || q.length < 1) return res.json([]);

      const max = clampInt(req.query.limit, 50, 1, 200);
      const like = `${q}%`;
      const contains = `%${q}%`;

      const columns = await getColumns(pool, "books");

    
      if (field === "author_lastname" || field === "name_display") {
        const { rows } = await pool.query(
          `
          WITH input AS (
            SELECT regexp_replace(lower($2::text), '[^a-z0-9]+', '', 'g') AS q_norm
          ),
          exact_abbr AS (
            SELECT
              a.id::text AS id,
              a.first_name,
              a.last_name,
              a.name_display,
              a.abbr,
              a.abbr AS author_abbr,
              a.author_nationality,
              a.place_of_birth,
              a.male_female,
              a.published_titles,
              a.number_of_millionsellers
            FROM public.authors a, input i
            WHERE i.q_norm <> ''
              AND regexp_replace(lower(coalesce(a.abbr, '')), '[^a-z0-9]+', '', 'g') = i.q_norm
            ORDER BY a.name_display NULLS LAST, a.id
            LIMIT $3
          ),
          fallback AS (
            SELECT
              a.id::text AS id,
              a.first_name,
              a.last_name,
              a.name_display,
              a.abbr,
              a.abbr AS author_abbr,
              a.author_nationality,
              a.place_of_birth,
              a.male_female,
              a.published_titles,
              a.number_of_millionsellers
            FROM public.authors a, input i
            WHERE NOT EXISTS (SELECT 1 FROM exact_abbr)
              AND (
                (i.q_norm <> '' AND regexp_replace(lower(coalesce(a.abbr, '')), '[^a-z0-9]+', '', 'g') LIKE i.q_norm || '%')
                OR a.last_name ILIKE $1
                OR a.name_display ILIKE $1
                OR concat_ws(' ', a.first_name, a.last_name) ILIKE $1
              )
            ORDER BY
              CASE
                WHEN i.q_norm <> ''
                  AND regexp_replace(lower(coalesce(a.abbr, '')), '[^a-z0-9]+', '', 'g') LIKE i.q_norm || '%' THEN 1
                WHEN lower(a.last_name) = lower($2) THEN 2
                WHEN lower(a.name_display) = lower($2) THEN 3
                ELSE 99
              END,
              a.name_display NULLS LAST,
              a.last_name NULLS LAST,
              a.first_name NULLS LAST,
              a.id
            LIMIT $3
          )
          SELECT * FROM exact_abbr
          UNION ALL
          SELECT * FROM fallback
          `,
          [like, q, max]
        );
        return res.json(rows);
      }
  if (field === "publisher_abbr") {
    const { rows } = await pool.query(
      `
      SELECT
        p.id::text AS id,
        p.name,
        p.name_display,
        a.abbr_raw AS abbr,
        a.abbr_raw AS publisher_abbr
      FROM public.publisher_aliases a
      JOIN public.publishers p
        ON p.name_display = a.full_name
      WHERE a.type = 'publisher'
        AND a.abbr_norm LIKE regexp_replace(lower($1::text), '[^a-z0-9]+', '', 'g') || '%'
      ORDER BY
        (a.abbr_norm = regexp_replace(lower($1::text), '[^a-z0-9]+', '', 'g')) DESC,
        length(a.abbr_norm),
        p.name_display NULLS LAST
      LIMIT $2
      `,
      [q, max]
    );
    return res.json(rows);
  }
      if (field === "publisher_name_display") {
        const { rows } = await pool.query(
          `
          SELECT
            p.id::text AS id,
            p.name,
            p.name_display,
            p.abbr
          FROM public.publishers p
          WHERE p.name_display ILIKE $1
            OR p.name ILIKE $1
            OR p.abbr ILIKE $1
          ORDER BY
            CASE
              WHEN lower(p.name_display) = lower($2) THEN 1
              WHEN lower(p.name) = lower($2) THEN 2
              WHEN lower(p.abbr) = lower($2) THEN 3
              ELSE 99
            END,
            p.name_display NULLS LAST,
            p.name,
            p.id
          LIMIT $3
          `,
          [contains, q, max]
        );
        return res.json(rows);
      }

      if (field === "title_display") {
        const { rows } = await pool.query(
          `
          SELECT
            b.id::text AS id,
            b.title_display,
            b.subtitle_display,
            b.pages,
            b.author_id::text AS author_id,
            a.name_display AS author_name_display,
            a.first_name AS author_first_name,
            a.last_name AS author_last_name,
            a.abbr AS author_abbr
          FROM public.books b
          LEFT JOIN public.authors a ON a.id = b.author_id
          WHERE b.title_display ILIKE $1
          ORDER BY
            CASE
              WHEN lower(b.title_display) = lower($2) THEN 1
              WHEN lower(b.title_display) LIKE lower($2) || '%' THEN 2
              ELSE 99
            END,
            b.title_display NULLS LAST,
            b.id
          LIMIT $3
          `,
          [contains, q, max]
        );
        return res.json(rows);
      }

      if (field === "title_keyword") {
        const selects = [];
        if (columns.has("title_keyword")) selects.push("SELECT title_keyword AS v FROM public.books");
        if (columns.has("title_keyword2")) selects.push("SELECT title_keyword2 AS v FROM public.books");
        if (columns.has("title_keyword3")) selects.push("SELECT title_keyword3 AS v FROM public.books");
        if (!selects.length) return res.json([]);

        const { rows } = await pool.query(
          `
          WITH vals AS (
            ${selects.join(" UNION ALL ")}
          )
          SELECT DISTINCT v
          FROM vals
          WHERE v ILIKE $1 AND v IS NOT NULL
          ORDER BY v
          LIMIT $2
          `,
          [like, max]
        );

        return res.json(rows.map((r) => r.v).filter(Boolean));
      }

      return res.json([]);
    } catch (err) {
      console.error("autocomplete error", err);
      return res.status(500).json({ error: "internal_error" });
    }
  }
  /* ------------------------- save-attempt audit log ------------------------- */
  // Logged via `pool` (its own committed statement), OUTSIDE the books/barcode
  // transaction below. If that transaction later rolls back (book never gets
  // created), this row survives and records what was typed in and when —
  // previously a failed save left zero trace anywhere in the DB. Both
  // helpers are no-ops (just console.error, never throw) if the
  // book_save_attempts table doesn't exist yet, so they can't break a save.
  // Form input kept with the attempt so a rejected registration can be
  // re-opened pre-filled from the "offene Vorgänge" list. Large/irrelevant
  // keys are dropped.
  function savePayloadOf(body) {
    if (!body || typeof body !== "object") return null;
    const out = {};
    for (const [k, v] of Object.entries(body)) {
      if (k === "followup_attempt_ids" || k === "raw") continue;
      if (typeof v === "string" && v.length > 2000) continue;
      out[k] = v;
    }
    try {
      return JSON.stringify(out);
    } catch {
      return null;
    }
  }

  async function logSaveAttempt(pool, data) {
    const params = [
      data.titleDisplay ?? null,
      data.authorInput ?? null,
      data.pages ?? null,
      data.requestedBarcode ?? null,
      data.widthCm ?? null,
      data.heightCm ?? null,
      data.requestId ?? null,
      data.bookId ?? null,
    ];
    try {
      const r = await pool.query(
        `
        INSERT INTO public.book_save_attempts
          (title_display, author_input, pages, requested_barcode, width_cm, height_cm, request_id, book_id, payload)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
        RETURNING id
        `,
        [...params, savePayloadOf(data.payload)]
      );
      return r.rows[0]?.id ?? null;
    } catch (e) {
      // payload column not migrated yet (V20261018_02) -> log without it
      if (String(e?.code) === "42703") {
        try {
          const r = await pool.query(
            `
            INSERT INTO public.book_save_attempts
              (title_display, author_input, pages, requested_barcode, width_cm, height_cm, request_id, book_id)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            RETURNING id
            `,
            params
          );
          return r.rows[0]?.id ?? null;
        } catch (e2) {
          console.error("logSaveAttempt failed (non-fatal)", e2.message || e2);
          return null;
        }
      }
      console.error("logSaveAttempt failed (non-fatal)", e.message || e);
      return null;
    }
  }

  // Registration from the "offene Vorgänge" list succeeded -> close those.
  async function closeFollowups(pool, body, bookId) {
    const ids = body?.followup_attempt_ids;
    if (!Array.isArray(ids) || !ids.length) return;
    try {
      await closeFailures(pool, ids, { status: "done", note: "erneut registriert", bookId });
    } catch (e) {
      console.error("closeFollowups failed (non-fatal)", e.message || e);
    }
  }

  async function resolveSaveAttempt(pool, attemptId, { status, bookId, errorMessage } = {}) {
    if (!attemptId) return;
    try {
      await pool.query(
        `
        UPDATE public.book_save_attempts
        SET status = $2,
            book_id = COALESCE($3, book_id),
            error_message = $4,
            resolved_at = now()
        WHERE id = $1
        `,
        [attemptId, status ?? "failed", bookId ?? null, errorMessage ?? null]
      );
    } catch (e) {
      console.error("resolveSaveAttempt failed (non-fatal)", e.message || e);
    }
  }

  /* ---------------------- post-commit persistence check ---------------------- */
  // After COMMIT we re-read the database and confirm the registration really
  // landed: the book row exists, is registered and the barcode is linked
  // (book_barcodes) with an open ledger row (barcode_assignments).
  // If anything is missing, the request must NOT report success — this is
  // the last line of defence against "registered but not persisted".
  async function verifyRegistrationPersisted(pool, bookId, barcode, { expectBarcode = true } = {}) {
    const problems = [];
    const { rows } = await pool.query(
      `
      SELECT
        b.id,
        b.registered_at,
        EXISTS (
          SELECT 1 FROM public.book_barcodes bb
          WHERE bb.book_id = b.id AND lower(bb.barcode) = lower($2)
        ) AS linked,
        EXISTS (
          SELECT 1 FROM public.barcode_assignments ba
          WHERE ba.book_id = b.id AND lower(ba.barcode) = lower($2) AND ba.freed_at IS NULL
        ) AS ledger_open
      FROM public.books b
      WHERE b.id = $1::uuid
      `,
      [bookId, barcode || ""]
    );
    const r = rows[0];
    if (!r) {
      problems.push("book_missing");
    } else if (expectBarcode) {
      if (!r.registered_at) problems.push("registered_at_missing");
      if (!r.linked) problems.push("barcode_not_linked");
      if (!r.ledger_open) problems.push("barcode_assignment_missing");
    }
    return { ok: problems.length === 0, problems };
  }

  function sendNotPersisted(res, problems, { bookId, barcode } = {}) {
    console.error("REGISTRATION NOT PERSISTED", { bookId, barcode, problems });
    return res.status(500).json({
      error: "registration_not_persisted",
      problems,
      book_id: bookId || null,
      barcode: barcode || null,
      message:
        "Fehler: Die Registrierung wurde NICHT vollständig gespeichert (" +
        problems.join(", ") +
        "). Bitte das Buch NICHT ins Regal stellen, sondern erneut speichern bzw. prüfen.",
    });
  }

  /* --------------------------------- create --------------------------------- */

  /* ------------------------- Wunschliste -> Buch ist da --------------------------
   * Lifecycle: wishlist (optional) -> in_stock (added_at) -> in_progress (registered_at,
   * Barcode) -> finished | abandoned | lost (reading_status_updated_at).
   * Kommt ein gewünschtes Buch an, soll der Wunschlisten-Eintrag übernommen werden
   * statt einen zweiten Datensatz anzulegen.
   */
  async function findWishlistMatches(pool, { isbnInfo, title, author, requestId }) {
    if (requestId) {
      const ex = await pool
        .query(`SELECT 1 FROM public.books WHERE request_id = $1 LIMIT 1`, [requestId])
        .catch(() => ({ rows: [] }));
      if (ex.rows.length) return []; // Wiederholung eines schon gespeicherten Uploads
    }
    const variants = isbnInfo ? isbnVariants(isbnInfo.isbn13, isbnInfo.isbn10, isbnInfo.isbn13_raw) : [];
    const t = normalizeStr(title);
    const a = normalizeStr(author);
    if (!variants.length && !(t && a)) return [];

    const { rows } = await pool.query(
      `
      SELECT b.id::text AS id, b.title_display, b.subtitle_display, b.pages,
             b.isbn13, b.isbn10, b.isbn13_raw, b.added_at,
             to_jsonb(b) ->> 'wishlisted_at' AS wishlisted_at,
             b.reading_status, a.name_display AS author_name_display,
             (cardinality($1::text[]) > 0 AND (
               regexp_replace(upper(coalesce(b.isbn13, '')), '[^0-9X]', '', 'g') = ANY($1::text[])
               OR regexp_replace(upper(coalesce(b.isbn10, '')), '[^0-9X]', '', 'g') = ANY($1::text[])
               OR regexp_replace(upper(coalesce(b.isbn13_raw, '')), '[^0-9X]', '', 'g') = ANY($1::text[])
             )) AS isbn_match
      FROM public.books b
      LEFT JOIN public.authors a ON a.id = b.author_id
      WHERE b.reading_status = 'wishlist'
        AND (
          (cardinality($1::text[]) > 0 AND (
            regexp_replace(upper(coalesce(b.isbn13, '')), '[^0-9X]', '', 'g') = ANY($1::text[])
            OR regexp_replace(upper(coalesce(b.isbn10, '')), '[^0-9X]', '', 'g') = ANY($1::text[])
            OR regexp_replace(upper(coalesce(b.isbn13_raw, '')), '[^0-9X]', '', 'g') = ANY($1::text[])
          ))
          OR (
            $2::text IS NOT NULL AND $3::text IS NOT NULL
            AND lower(btrim(b.title_display)) = lower(btrim($2::text))
            AND (lower(a.name_display) = lower($3::text)
                 OR lower(a.last_name) = lower($3::text)
                 OR lower(concat_ws(' ', a.first_name, a.last_name)) = lower($3::text))
          )
        )
      ORDER BY isbn_match DESC, b.added_at DESC
      LIMIT 10
      `,
      [variants, t && a ? t : null, t && a ? a : null]
    );
    return rows.map((r) => ({
      ...r,
      match_reason: r.isbn_match ? "isbn" : "title_author",
      coverUrl: resolveCoverUrl(r.id) || `/uploads/covers/normalized/${r.id}.jpg`,
    }));
  }

  // Wunschlisten-Eintrag übernehmen: das Buch ist jetzt da (ohne Barcode -> in_stock).
  // Läuft über updateBook; der DB-Trigger trg_books_wishlist_timestamps setzt
  // added_at = jetzt und behält wishlisted_at.
  async function takeOverWishlistBook(req, res, id) {
    const body = { ...(req.body || {}) };
    for (const k of [
      "assign_barcode", "assignBarcode", "draft_id", "draftId", "existing_book_id", "existingBookId",
      "requestId", "request_id", "force_new_entry", "forceNewEntry", "barcode", "followup_attempt_ids",
    ]) delete body[k];
    const requested = normalizeStr(body.reading_status);
    body.reading_status = requested === "wishlist" ? "wishlist" : "in_stock";
    req.body = body;
    req.params = { ...(req.params || {}), id };
    return updateBook(req, res);
  }

  // Alle Lagereinträge (ohne offenen Barcode) mit den Angaben, die das Buch erkennbar machen.
  async function loadStockDrafts(pool) {
    const { rows } = await pool.query(`
      SELECT b.id::text AS id, b.title_display, b.subtitle_display, b.pages,
             b.isbn13, b.isbn10, b.isbn13_raw, b.added_at, b.reading_status,
             b.author_id::text AS author_id, a.name_display AS author_name_display
      FROM public.books b
      LEFT JOIN public.authors a ON a.id = b.author_id
      WHERE b.reading_status = 'in_stock'
        AND NOT EXISTS (
          SELECT 1 FROM public.barcode_assignments ba
          WHERE ba.book_id = b.id AND ba.freed_at IS NULL
        )
      ORDER BY b.added_at DESC NULLS LAST
    `);
    return rows.map((r) => ({ ...r, author: r.author_name_display }));
  }

  function draftMatchInput(body, isbnInfo) {
    return {
      title: normalizeStr(body.title_display),
      author: normalizeStr(body.name_display ?? body.author_name_display ?? body.author_lastname),
      authorId: normalizeUuid(body.author_id),
      pages: normalizeInt(body.pages),
      isbns: isbnInfo ? isbnVariants(isbnInfo.isbn13, isbnInfo.isbn10, isbnInfo.isbn13_raw) : [],
    };
  }

  async function registerBook(req, res) {
    const body = req.body || {};

    const explicitExistingId = normalizeUuid(
      body.existing_book_id ?? body.existingBookId ?? body.draft_id ?? body.draftId
    );
    if (explicitExistingId) {
      req.params = { ...(req.params || {}), id: explicitExistingId };
      return registerExistingBook(req, res);
    }

    const assignBarcodeFlag = body.assign_barcode ?? body.assignBarcode;
    const assignBarcodeNow = !(
      assignBarcodeFlag === false ||
      assignBarcodeFlag === "false" ||
      assignBarcodeFlag === 0 ||
      assignBarcodeFlag === "0"
    );

    const forceNewEntry =
      body.force_new_entry === true ||
      body.force_new_entry === "true" ||
      body.forceNewEntry === true ||
      body.forceNewEntry === "true";

    const requestedBarcode = normalizeStr(body.barcode);
    const widthCm = toNum(body.width_cm);
    const heightCm = toNum(body.height_cm);

    const pool = getPool(req);

    const isbnInfo = normalizeIsbnForDb(
      body.isbn13,
      body.isbn10,
      body.isbn13_raw ?? body.isbn13Raw ?? body.isbn_raw ?? body.isbn
    );

    
    if (assignBarcodeNow) {
      // Barcode nur über die Breite; Höhe wird nicht mehr abgefragt
      if (!Number.isFinite(widthCm) || widthCm <= 0) {
        return res.status(400).json({ error: "width_required" });
      }

      const titleOk = !!normalizeStr(body.title_display);
      const authorOk = !!(
        normalizeUuid(body.author_id) ||
        normalizeStr(body.author_lastname) ||
        normalizeStr(body.name_display ?? body.author_name_display)
      );
      const publisherOk = !!(
        normalizeUuid(body.publisher_id) ||
        normalizeStr(body.publisher_name_display) ||
        normalizeStr(body.publisher_abbr)
      );
      const pagesVal = normalizeInt(body.pages);
      const missingFields = [];
      if (!titleOk) missingFields.push("title");
      if (!authorOk) missingFields.push("author");
      if (!publisherOk) missingFields.push("publisher");
      // pages is required, but 0 is a valid entry (book without page numbers)
      if (!Number.isFinite(pagesVal) || pagesVal < 0) missingFields.push("pages");
      // page_num_pos, last_word, last_word_p75 and chapters are optional (existing values stay)
      if (missingFields.length) {
        return res.status(400).json({ error: "missing_required_fields", fields: missingFields });
      }
    }

    const rule = assignBarcodeNow ? await resolveRuleAndPos(pool, widthCm, heightCm) : null;
    if (assignBarcodeNow && !rule) {
      return res.status(422).json({ error: "no_series_for_size" });
    }

    const requestId = normalizeStr(body.requestId ?? body.request_id);

    const wMm = cmToMm(widthCm);
    const hMm = cmToMm(heightCm);

    const VALID_STATUSES = ["in_stock", "in_progress", "finished", "abandoned", "lost", "wishlist"];
    const requestedStatus = normalizeStr(body.reading_status);
    const status = (requestedStatus && VALID_STATUSES.includes(requestedStatus))
      ? requestedStatus
      : (assignBarcodeNow ? "in_progress" : "in_stock");

    // in_progress heißt: das Buch hält einen Barcode. Ohne Barcode-Vergabe ist
    // in_progress ungültig (sonst entsteht ein in_progress-Buch ohne Barcode,
    // das wegen trg_prevent_in_progress_status_change nicht mehr nach in_stock kann).
    if (status === "in_progress" && !assignBarcodeNow) {
      return res.status(400).json({
        error: "in_progress_requires_barcode",
        message: "Status in_progress nur mit Barcode. Ohne Barcode wird das Buch als in_stock angelegt.",
      });
    }
    const nowIso = new Date().toISOString();
    const statusTs = FINAL_STATUSES.has(status) ? nowIso : null;

    // ---- Schutz vor Doppelanlage --------------------------------------------
    // Wird ein Buch neu registriert, obwohl ein Lagereintrag (in_stock) mit
    // derselben ISBN existiert, war das bisher fast immer derselbe Band, der
    // als zweiter Datensatz angelegt wurde. Dann nicht speichern, sondern die
    // Lagereinträge zurückgeben; das Formular bietet sie zur Übernahme an.
    // Mit force_new_entry=true (anderes Exemplar ohne Lagereintrag, z.B. aus der Zeit
    // vor den Cover-Fotos) wird trotzdem neu angelegt.
    if (assignBarcodeNow && !forceNewEntry) {
      const variants = isbnVariants(isbnInfo.isbn13, isbnInfo.isbn10, isbnInfo.isbn13_raw);
      // Ohne ISBN hat der Lagereintrag beim Hochladen nur die Seitenzahl -> danach suchen.
      // 0 = Buch ohne Seitenzahlen, das identifiziert nichts.
      const pagesForMatch = variants.length ? null : normalizeInt(body.pages);
      const matchByPages = Number.isFinite(pagesForMatch) && pagesForMatch > 0;
      if (variants.length || matchByPages) {
        let retryOfSaved = false;
        if (requestId) {
          const ex = await pool
            .query(`SELECT 1 FROM public.books WHERE request_id = $1 LIMIT 1`, [requestId])
            .catch(() => ({ rows: [] }));
          retryOfSaved = ex.rows.length > 0;
        }
        if (!retryOfSaved) {
          const matchSql = variants.length
            ? `(
                regexp_replace(upper(coalesce(b.isbn13, '')), '[^0-9X]', '', 'g') = ANY($1::text[])
                OR regexp_replace(upper(coalesce(b.isbn10, '')), '[^0-9X]', '', 'g') = ANY($1::text[])
                OR regexp_replace(upper(coalesce(b.isbn13_raw, '')), '[^0-9X]', '', 'g') = ANY($1::text[])
              )`
            : `b.pages = $1::int`;
          const { rows: stockMatches } = await pool.query(
            `
            SELECT b.id::text AS id, b.title_display, b.subtitle_display, b.pages,
                   b.isbn13, b.isbn10, b.isbn13_raw, b.added_at,
                   a.name_display AS author_name_display
            FROM public.books b
            LEFT JOIN public.authors a ON a.id = b.author_id
            WHERE b.reading_status = 'in_stock'
              AND ${matchSql}
              AND NOT EXISTS (
                SELECT 1 FROM public.barcode_assignments ba
                WHERE ba.book_id = b.id AND ba.freed_at IS NULL
              )
            ORDER BY b.added_at DESC NULLS LAST
            LIMIT 10
            `,
            [variants.length ? variants : pagesForMatch]
          );
          // Bei Seitenzahl-Treffern nur Lagereinträge mit Cover-Foto anbieten:
          // nur am Foto lässt sich erkennen, ob es wirklich dasselbe Buch ist.
          const candidates = stockMatches
            .map((r) => ({ ...r, coverUrl: resolveCoverUrl(r.id) }))
            .filter((r) => variants.length || r.coverUrl);
          if (candidates.length) {
            const n = candidates.length;
            const message = variants.length
              ? n === 1
                ? "Zu dieser ISBN gibt es bereits einen Lagereintrag (mit Cover-Foto). Bitte diesen übernehmen. „Neues Buch anlegen“ nur für ein anderes Exemplar ohne Lagereintrag, z. B. aus der Zeit vor den Cover-Fotos."
                : `Zu dieser ISBN gibt es ${n} Lagereinträge – jedes Exemplar hat sein eigenes Cover-Foto. Bitte anhand des Fotos den richtigen übernehmen. „Neues Buch anlegen“ nur für ein Exemplar ohne Lagereintrag.`
              : `Es gibt ${n === 1 ? "einen Lagereintrag" : `${n} Lagereinträge`} mit ${pagesForMatch} Seiten und Cover-Foto. Ist es dasselbe Buch, bitte anhand des Fotos übernehmen – dann bekommt es das Cover. Sonst „Neues Buch anlegen“.`;
            return res.status(409).json({
              error: variants.length ? "in_stock_isbn_match" : "in_stock_pages_match",
              message,
              candidates: candidates.map((r) => ({
                ...r,
                match_reason: variants.length ? "isbn" : "pages_exact",
                coverUrl: r.coverUrl || `/uploads/covers/normalized/${r.id}.jpg`,
              })),
            });
          }

          // Kein Treffer über die ISBN: beim Hochladen fehlt sie oft oder ist falsch gelesen.
          // Dann über Titel + Autor suchen, und bei Lagereinträgen, die nur Foto und
          // Seitenzahl haben, über die Seitenzahl.
          if (variants.length) {
            const more = findDraftsWithoutIsbnMatch(await loadStockDrafts(pool), draftMatchInput(body, isbnInfo))
              .map((m) => ({ ...m, coverUrl: resolveCoverUrl(m.draft.id) }))
              .filter((m) => m.reason === "title_author" || m.coverUrl)
              .slice(0, 10);
            if (more.length) {
              const n = more.length;
              return res.status(409).json({
                error: "in_stock_similar_match",
                message:
                  `Im Lager ${n === 1 ? "liegt ein Eintrag, der dieses Buch sein könnte" : `liegen ${n} Einträge, die dieses Buch sein könnten`}` +
                  " (ohne oder mit anderer ISBN). Bitte anhand des Fotos prüfen und übernehmen. Sonst „Neues Buch anlegen“.",
                candidates: more.map(({ draft, reason, coverUrl }) => ({
                  ...draft,
                  match_reason: reason,
                  coverUrl: coverUrl || `/uploads/covers/normalized/${draft.id}.jpg`,
                })),
              });
            }
          }
        }
      }
    }

    // ---- Wunschliste: kommt hier ein gewünschtes Buch an? -------------------
    // Gleiche ISBN (oder gleicher Titel + Autor) wie ein Wunschlisten-Eintrag ->
    // nicht doppelt anlegen, sondern den Eintrag zur Übernahme anbieten.
    // force_new_entry=true ("Neues Buch anlegen") überspringt die Prüfung.
    if (status !== "wishlist" && !forceNewEntry) {
      const wishMatches = await findWishlistMatches(pool, {
        isbnInfo,
        title: body.title_display,
        author: body.name_display ?? body.author_name_display ?? body.author_lastname,
        requestId,
      });
      if (wishMatches.length) {
        const n = wishMatches.length;
        const w = wishMatches[0];
        const since = w.wishlisted_at || w.added_at;
        const sinceTxt = since ? ` (gewünscht am ${new Date(since).toLocaleDateString("de-DE")})` : "";
        return res.status(409).json({
          error: "wishlist_match",
          message:
            n === 1
              ? `Dieses Buch steht auf deiner Wunschliste${sinceTxt}. Bitte übernehmen – dann wird aus dem Wunsch das vorhandene Buch. „Neues Buch anlegen“ nur, wenn es ein anderes Buch ist.`
              : `Zu diesem Buch gibt es ${n} Wunschlisten-Einträge. Bitte den richtigen übernehmen oder „Neues Buch anlegen“.`,
          candidates: wishMatches,
        });
      }
    }

    const attemptId = await logSaveAttempt(pool, {
      titleDisplay: normalizeStr(body.title_display),
      authorInput: normalizeStr(body.name_display ?? body.author_name_display ?? body.author_lastname),
      pages: normalizeInt(body.pages),
      requestedBarcode,
      widthCm,
      heightCm,
      requestId,
      payload: body,
    });

    try {
      const cols = await getColumns(pool, "books");

      if (requestId && cols.has("request_id")) {
        const exists = await pool.query(`SELECT id FROM public.books WHERE request_id = $1 LIMIT 1`, [requestId]);
        const existingId = exists.rows[0]?.id;
        if (existingId) {
          await resolveSaveAttempt(pool, attemptId, { status: "success", bookId: existingId });
          const existing = await fetchBookWithBarcode(pool, existingId);
          return res.status(200).json(rowToApi(existing));
        }
      }

      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        const authorIdRaw = normalizeUuid(body.author_id);
        const authorLastRaw = normalizeStr(body.author_lastname);
        const authorFirstRaw = normalizeStr(body.author_firstname);
        const authorDispRaw = normalizeStr(body.name_display ?? body.author_name_display);
        const authorAbbrRaw = normalizeStr(body.author_abbr);
        const authorPublishedTitlesRaw = normalizeInt(body.published_titles);
        const authorMillionsRaw = normalizeInt(body.number_of_millionsellers);
        const authorNationalityRaw = normalizeStr(body.author_nationality);
        const authorPlaceOfBirthRaw = normalizeStr(body.place_of_birth);
        const authorMaleFemaleRaw = normalizeStr(body.male_female);

        const publisherIdRaw = normalizeUuid(body.publisher_id);
        const publisherDispRaw = normalizeStr(body.publisher_name_display);
        const publisherAbbrRaw = normalizePublisherAbbr(body.publisher_abbr);
        const publisherKeyRaw = normalizeKey(publisherDispRaw || publisherAbbrRaw);

        const authorRow = await upsertAuthor(client, {
          authorId: authorIdRaw,
          key: authorDispRaw || authorLastRaw,
          firstName: authorFirstRaw,
          lastName: authorLastRaw,
          nameDisplay: authorDispRaw,
          abbreviation: authorAbbrRaw,
          publishedTitles: authorPublishedTitlesRaw,
          numberOfMillionSellers: authorMillionsRaw,
          maleFemale: authorMaleFemaleRaw,
          authorNationality: authorNationalityRaw,
          nationalityDefault: normalizeStr(req.body?.author_nationality_default),
          placeOfBirth: authorPlaceOfBirthRaw,
        });

        const publisherRow = await upsertPublisher(client, {
          publisherId: publisherIdRaw,
          key: publisherKeyRaw,
          nameDisplay: publisherDispRaw,
          abbr: publisherAbbrRaw,
        });

        const topBook = normalizeBool(body.top_book) ?? false;
        const homeFeaturedSlot = normalizeHomeFeaturedSlot(body.home_featured_slot ?? body.homeFeaturedSlot);

        const bookInsert = {
          author_id: authorRow?.id ?? null,
          publisher_id: publisherRow?.id ?? null,
          genre_id: normalizeInt(body.genre_id),
sub_genre_id: normalizeInt(body.sub_genre_id),   
          title_keyword:
  normalizeStr(body.title_keyword) ||
  makeTitleKeyword(body.title_display),
          title_keyword_position: normalizeInt(body.title_keyword_position),
          title_keyword2: normalizeStr(body.title_keyword2),
          title_keyword2_position: normalizeInt(body.title_keyword2_position),
          title_keyword3: normalizeStr(body.title_keyword3),
          title_keyword3_position: normalizeInt(body.title_keyword3_position),

          pages: normalizeInt(body.pages),
          page_num_pos: normalizePageNumPos(body.page_num_pos),
          chapters: normalizeChapters(body.chapters),
          last_word: normalizeLastWord(body.last_word),
          last_word_p75: lastWordP75ForSave(cols, body.last_word_p75),
          year_first_published: normalizeInt(body.year_first_published ?? body.first_publish_year),
          // "Ausgabe von" (Jahr dieser Ausgabe) – nur mitschicken, wenn gesetzt,
          // damit das Anlegen auch vor der Migration V20261218_01 funktioniert
          ...(cols.has("edition_year") && normalizeInt(body.edition_year) != null
            ? { edition_year: normalizeInt(body.edition_year) }
            : {}),
          // Kaufpreis (z. B. Flohmarkt) – nur wenn gesetzt und die Spalte existiert (Migration V20261220_01)
          ...(cols.has("purchase_price") && normalizePrice(body.purchase_price) != null
            ? { purchase_price: normalizePrice(body.purchase_price) }
            : {}),
          ...applyPriceExtras({}, body, cols, { onlySet: true }),
          action_continent: normalizeInt(body.action_continent),
          action_country: normalizeStr(body.action_country),
          action_state: normalizeStr(body.action_state),
          action_city: normalizeStr(body.action_city),
          action_place_fictional: normalizeStr(body.action_place_fictional),
          action_time_year: normalizeInt(body.action_time_year),
          // no size entered -> NULL (toNum("") is 0, and 0 mm violates books_*_mm_check)
          width: Number.isFinite(wMm) && wMm > 0 ? wMm : null,
          height: Number.isFinite(hMm) && hMm > 0 ? hMm : null,

          top_book: topBook,
          top_book_set_at: topBook ? nowIso : null,

          reading_status: status,
          reading_status_updated_at: statusTs,
          registered_at: assignBarcodeNow ? nowIso : null,

          home_featured_slot: undefined,

          title_display: normalizeStr(body.title_display),
          subtitle_display: normalizeStr(body.subtitle_display),
          number_titles: normalizeNumberTitles(body.number_titles),
          extra_titles: normalizeExtraTitles(body.extra_titles),
          title_en: normalizeStr(body.title_en),
          isbn13: isbnInfo.isbn13,
          isbn10: isbnInfo.isbn10,
          isbn13_raw: isbnInfo.isbn13_raw,
          purchase_url: normalizeStr(body.purchase_url),
          comment: normalizeStr(body.comment),
          original_language: normalizeStr(body.original_language),
          // language of the physical copy; new books (e.g. phone upload) default to German
          language: (normalizeStr(body.language) || "de").toLowerCase(),
          request_id: requestId,
        };

        const insertObj = pickKnownColumns(cols, bookInsert);
        const insertKeys = Object.keys(insertObj);

        let insertedRow;
        if (!insertKeys.length) {
          const r = await client.query(`INSERT INTO public.books DEFAULT VALUES RETURNING *`);
          insertedRow = r.rows[0];
        } else {
          const vals = insertKeys.map((k) => insertObj[k]);
          const placeholders = insertKeys.map((_, i) => `$${i + 1}`);
          const r = await client.query(
            `INSERT INTO public.books (${insertKeys.join(",")}) VALUES (${placeholders.join(",")}) RETURNING *`,
            vals
          );
          insertedRow = r.rows[0];
        }

        const bookId = insertedRow?.id;
        if (!bookId) throw new Error("book_insert_failed");

        await applyAuthorLifeDates(client, bookId, req.body);
        await applyPlaceTags(client, bookId, req.body);

        if (bookId && cols.has("home_featured_slot") && homeFeaturedSlot) {
          await setHomeFeaturedSlotTx(client, bookId, homeFeaturedSlot);
        }

        if (!assignBarcodeNow) {
          await client.query("COMMIT");
          const full = await fetchBookWithBarcode(pool, bookId);
          if (!full) {
            await resolveSaveAttempt(pool, attemptId, {
              status: "failed",
              errorMessage: "registration_not_persisted:book_missing",
            });
            return sendNotPersisted(res, ["book_missing"], { bookId });
          }
          await resolveSaveAttempt(pool, attemptId, { status: "success", bookId });
          await closeFollowups(pool, body, bookId);
          return res.status(201).json(rowToApi(full));
        }

        let barcode = requestedBarcode;
        if (!barcode) barcode = await pickBestBarcode(client, rule);
        if (!barcode) {
          await client.query("ROLLBACK");
          await resolveSaveAttempt(pool, attemptId, {
            status: "failed",
            errorMessage: "no_barcodes_available",
          });
          return res.status(409).json({ error: "no_barcodes_available" });
        }

        await assignBarcodeTx(client, {
          bookId,
          barcode,
          expectedSizeRuleId: rule ? rule.sizeRuleId : null,
          expectedPos: null, // Position ergibt sich aus dem Code selbst (Positionsgruppe)
          expectedPrefix: null,
          assignedAt: nowIso,
        });

        await client.query("COMMIT");

        const check = await verifyRegistrationPersisted(pool, bookId, barcode);
        if (!check.ok) {
          await resolveSaveAttempt(pool, attemptId, {
            status: "failed",
            bookId,
            errorMessage: "registration_not_persisted:" + check.problems.join(","),
          });
          return sendNotPersisted(res, check.problems, { bookId, barcode });
        }
        await resolveSaveAttempt(pool, attemptId, { status: "success", bookId });
        await closeFollowups(pool, body, bookId);

        const full = await fetchBookWithBarcode(pool, bookId);
        return res.status(201).json(rowToApi(full));
      } catch (err) {
        try {
          await client.query("ROLLBACK");
        } catch {}
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      // Two attempts with the same requestId raced (e.g. a retry fired while the
      // first request was still running). The unique index let exactly one of
      // them win – answer with that book instead of a duplicate error.
      if (
        requestId &&
        String(err?.code || "") === "23505" &&
        /books_request_id_unique/i.test(`${err?.constraint || ""} ${err?.message || ""}`)
      ) {
        try {
          const ex = await pool.query(`SELECT id FROM public.books WHERE request_id = $1 LIMIT 1`, [requestId]);
          const existingId = ex.rows[0]?.id;
          if (existingId) {
            await resolveSaveAttempt(pool, attemptId, { status: "success", bookId: existingId });
            const existing = await fetchBookWithBarcode(pool, existingId);
            return res.status(200).json(rowToApi(existing));
          }
        } catch (lookupErr) {
          console.error("request_id race lookup failed", lookupErr);
        }
      }

      await resolveSaveAttempt(pool, attemptId, {
        status: "failed",
        errorMessage: String(err?.message || err),
      });

      const knownPg = sendKnownPgError(res, err);
      if (knownPg) return knownPg;

      const msg = String(err?.message || err);
      if (msg === "book_barcode_link_failed") {
        return res.status(409).json({
          error: "book_barcode_link_failed",
          message: "Fehler beim Speichern: Barcode konnte nicht verknüpft werden (vermutlich noch einem anderen Buch zugeordnet). Bitte erneut versuchen oder einen anderen Barcode wählen.",
        });
      }
      if (msg === "barcode_has_unresolved_conflict") {
        return res.status(409).json({
          error: "barcode_has_unresolved_conflict",
          message: "Fehler beim Speichern: Dieser Barcode hat eine ungelöste Konflikt-Markierung (wurde auf einem anderen Buch beobachtet). Bitte zuerst klären oder einen anderen Barcode wählen.",
        });
      }
      const map = {
        barcode_not_found: [404, "barcode_not_found"],
        barcode_not_available: [409, "barcode_not_available"],
        barcode_already_assigned: [409, "barcode_already_assigned"],
        barcode_already_assigned_to_other_book: [409, "barcode_already_assigned_to_other_book"],
        barcode_wrong_position: [400, "barcode_wrong_position"],
        barcode_wrong_prefix: [400, "barcode_wrong_prefix"],
        barcode_has_unresolved_conflict: [409, "barcode_has_unresolved_conflict"],
      };
      if (map[msg]) {
        const [statusCode, code] = map[msg];
        return res.status(statusCode).json({ error: code });
      }

      console.error("registerBook error", err);
      return res.status(500).json({
        error: "internal_error",
        message: "Speichern ist fehlgeschlagen (Serverfehler). Bitte erneut versuchen.",
      });
    }
  }
  async function saveExistingBookWithoutBarcode(req, res, idOverride) {
    const pool = getPool(req);
    const id = String(idOverride || req.params?.id || "").trim();
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "invalid_id" });

    const body = req.body || {};
    const cols = await getColumns(pool, "books");

    const isbnProvided =
      body.isbn13 !== undefined ||
      body.isbn10 !== undefined ||
      body.isbn13_raw !== undefined ||
      body.isbn13Raw !== undefined ||
      body.isbn_raw !== undefined ||
      body.isbn !== undefined;

    const isbnInfo = isbnProvided
      ? normalizeIsbnForDb(
          body.isbn13,
          body.isbn10,
          body.isbn13_raw ?? body.isbn13Raw ?? body.isbn_raw ?? body.isbn
        )
      : null;

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const curRes = await client.query(
        `
        SELECT reading_status, reading_status_updated_at, top_book, author_id, publisher_id, registered_at
        FROM public.books
        WHERE id=$1::uuid
        FOR UPDATE
        `,
        [id]
      );
      if (!curRes.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "not_found" });
      }
      const cur = curRes.rows[0];

      const updates = {
        reading_status: "in_stock",
        reading_status_updated_at: null,
        registered_at: null,
      };
if (body.genre_id !== undefined && cols.has("genre_id")) {
  updates.genre_id = normalizeInt(body.genre_id);
}

if (body.sub_genre_id !== undefined && cols.has("sub_genre_id")) {
  updates.sub_genre_id = normalizeInt(body.sub_genre_id);
}
      const authorIdRaw = normalizeUuid(body.author_id);
      const effectiveAuthorId = authorIdRaw || cur.author_id || null;
      const authorLastRaw = normalizeStr(body.author_lastname);
      const authorFirstRaw = normalizeStr(body.author_firstname);
      const authorDispRaw = normalizeStr(body.name_display ?? body.author_name_display);
      const authorAbbrRaw = normalizeStr(body.author_abbr);
      const authorPublishedTitlesRaw = normalizeInt(body.published_titles);
      const authorMillionsRaw = normalizeInt(body.number_of_millionsellers);
      const authorNationalityRaw = normalizeStr(body.author_nationality);
      const authorPlaceOfBirthRaw = normalizeStr(body.place_of_birth);
      const authorMaleFemaleRaw = normalizeStr(body.male_female);

      if (
        body.author_id !== undefined ||
        body.author_lastname !== undefined ||
        body.author_firstname !== undefined ||
        body.name_display !== undefined ||
        body.author_name_display !== undefined ||
        body.author_abbr !== undefined ||
        body.published_titles !== undefined ||
        body.number_of_millionsellers !== undefined ||
        body.author_nationality !== undefined ||
        body.place_of_birth !== undefined ||
        body.male_female !== undefined
      ) {
        const authorRow = await upsertAuthor(client, {
          authorId: effectiveAuthorId,
          key: authorDispRaw || authorLastRaw,
          firstName: authorFirstRaw,
          lastName: authorLastRaw,
          nameDisplay: authorDispRaw,
          abbreviation: authorAbbrRaw,
          publishedTitles: authorPublishedTitlesRaw,
          numberOfMillionSellers: authorMillionsRaw,
          maleFemale: authorMaleFemaleRaw,
          authorNationality: authorNationalityRaw,
          nationalityDefault: normalizeStr(req.body?.author_nationality_default),
          placeOfBirth: authorPlaceOfBirthRaw,
        });
        if (cols.has("author_id")) updates.author_id = authorRow?.id ?? effectiveAuthorId ?? null;
      }

      const publisherIdRaw = normalizeUuid(body.publisher_id);
      const effectivePublisherId = publisherIdRaw || cur.publisher_id || null;
      const publisherDispRaw = normalizeStr(body.publisher_name_display);
      const publisherAbbrRaw = normalizePublisherAbbr(body.publisher_abbr);
      const publisherKeyRaw = normalizeKey(publisherDispRaw || publisherAbbrRaw);

      if (
        body.publisher_id !== undefined ||
        body.publisher_name_display !== undefined ||
        body.publisher_abbr !== undefined
      ) {
        const publisherRow = await upsertPublisher(client, {
          publisherId: effectivePublisherId,
          key: publisherKeyRaw,
          nameDisplay: publisherDispRaw,
          abbr: publisherAbbrRaw,
        });
        if (cols.has("publisher_id")) updates.publisher_id = publisherRow?.id ?? effectivePublisherId ?? null;
      }

      if (body.title_display !== undefined && cols.has("title_display")) {
        updates.title_display = normalizeStr(body.title_display);
      }
      if (body.subtitle_display !== undefined && cols.has("subtitle_display")) {
        updates.subtitle_display = normalizeStr(body.subtitle_display);
      }
      if (body.title_en !== undefined && cols.has("title_en")) {
        updates.title_en = normalizeStr(body.title_en);
      }
      if (body.purchase_url !== undefined && cols.has("purchase_url")) {
        updates.purchase_url = normalizeStr(body.purchase_url);
      }
      if (body.original_language !== undefined && cols.has("original_language")) {
        updates.original_language = normalizeStr(body.original_language);
      }
      if (body.language !== undefined && cols.has("language")) {
        updates.language = normalizeCopyLanguage(body.language);
      }
      if (isbnInfo && cols.has("isbn13")) updates.isbn13 = isbnInfo.isbn13;
      if (isbnInfo && cols.has("isbn10")) updates.isbn10 = isbnInfo.isbn10;
      if (isbnInfo && cols.has("isbn13_raw")) updates.isbn13_raw = isbnInfo.isbn13_raw;
      if (body.comment !== undefined && cols.has("comment")) {
        updates.comment = normalizeStr(body.comment);
      }
      if (body.kauflink !== undefined && cols.has("kauflink")) {
  updates.kauflink = normalizeStr(body.kauflink);
}
  if (body.title_keyword !== undefined) {
  // empty keyword -> derive it from the new title, or from the title already stored
  updates.title_keyword =
    normalizeStr(body.title_keyword) ||
    makeTitleKeyword(body.title_display !== undefined ? body.title_display : cur?.title_display);
} else if (body.title_display !== undefined) {
  updates.title_keyword = makeTitleKeyword(body.title_display);
}
      if (body.title_keyword_position !== undefined) {
        updates.title_keyword_position = normalizeInt(body.title_keyword_position);
      }
      if (body.number_titles !== undefined && cols.has("number_titles")) {
        updates.number_titles = normalizeNumberTitles(body.number_titles);
      }
      if (body.extra_titles !== undefined && cols.has("extra_titles")) {
        updates.extra_titles = normalizeExtraTitles(body.extra_titles);
      }
      if (body.title_keyword2 !== undefined) updates.title_keyword2 = normalizeStr(body.title_keyword2);
      if (body.title_keyword2_position !== undefined) {
        updates.title_keyword2_position = normalizeInt(body.title_keyword2_position);
      }
      if (body.title_keyword3 !== undefined) updates.title_keyword3 = normalizeStr(body.title_keyword3);
      if (body.title_keyword3_position !== undefined) {
        updates.title_keyword3_position = normalizeInt(body.title_keyword3_position);
      }

      if (body.pages !== undefined) updates.pages = normalizeInt(body.pages);
      if (body.page_num_pos !== undefined) updates.page_num_pos = normalizePageNumPos(body.page_num_pos);
      if (body.chapters !== undefined) updates.chapters = normalizeChapters(body.chapters);
      if (body.last_word !== undefined) updates.last_word = normalizeLastWord(body.last_word);
      if (body.last_word_p75 !== undefined) updates.last_word_p75 = lastWordP75ForSave(cols, body.last_word_p75);
      if ((body.year_first_published ?? body.first_publish_year) !== undefined) {
        updates.year_first_published = normalizeInt(body.year_first_published ?? body.first_publish_year);
      }
      if (body.edition_year !== undefined && cols.has("edition_year")) updates.edition_year = normalizeInt(body.edition_year);
      if (body.purchase_price !== undefined && cols.has("purchase_price")) updates.purchase_price = normalizePrice(body.purchase_price);
      applyPriceExtras(updates, body, cols);
      if (body.action_continent !== undefined) updates.action_continent = normalizeInt(body.action_continent);
      if (body.action_country !== undefined) updates.action_country = normalizeStr(body.action_country);
      if (body.action_state !== undefined) updates.action_state = normalizeStr(body.action_state);
      if (body.action_city !== undefined) updates.action_city = normalizeStr(body.action_city);
      if (body.action_place_fictional !== undefined) updates.action_place_fictional = normalizeStr(body.action_place_fictional);
      if (body.action_time_year !== undefined) updates.action_time_year = normalizeInt(body.action_time_year);

      if (body.width_cm !== undefined) {
        const w = toNum(body.width_cm);
        updates.width = Number.isFinite(w) ? cmToMm(w) : null;
      }
      if (body.height_cm !== undefined) {
        const h = toNum(body.height_cm);
        updates.height = Number.isFinite(h) ? cmToMm(h) : null;
      }

      if (body.top_book !== undefined) {
        const nextTop = normalizeBool(body.top_book);
        if (nextTop !== null && nextTop !== undefined) {
          updates.top_book = nextTop;
          if (cols.has("top_book_set_at")) {
            updates.top_book_set_at = nextTop ? new Date().toISOString() : null;
          }
        }
      }

      const hasHomeFeaturedSlot =
        hasOwn(body, "home_featured_slot") || hasOwn(body, "homeFeaturedSlot");
      const nextHomeFeaturedSlot = hasHomeFeaturedSlot
        ? normalizeHomeFeaturedSlot(body.home_featured_slot ?? body.homeFeaturedSlot)
        : undefined;

      if (cols.has("updated_at")) {
        updates.updated_at = new Date().toISOString();
      }

      const setObj = pickKnownColumns(cols, updates);
      const keys = Object.keys(setObj).filter((k) => setObj[k] !== undefined);
      if (keys.length) {
        const values = keys.map((k) => setObj[k]);
        const sets = keys.map((k, i) => `${k} = $${i + 1}`);
        await client.query(
          `UPDATE public.books SET ${sets.join(", ")} WHERE id = $${keys.length + 1}::uuid`,
          [...values, id]
        );
      }

      await applyAuthorLifeDates(client, id, req.body);
      await applyPlaceTags(client, id, req.body);

      if (hasHomeFeaturedSlot && cols.has("home_featured_slot")) {
        await setHomeFeaturedSlotTx(client, id, nextHomeFeaturedSlot);
      }

      await client.query("COMMIT");
      const full = await fetchBookWithBarcode(pool, id);
      return res.status(200).json(rowToApi(full));
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {}

      const knownPg = sendKnownPgError(res, err);
      if (knownPg) return knownPg;

      console.error("saveExistingBookWithoutBarcode error", err);
      return res.status(500).json({
        error: "internal_error",
        message: "Speichern ist fehlgeschlagen (Serverfehler). Bitte erneut versuchen.",
      });
    } finally {
      client.release();
    }
  }

  /* ---------------------------- register existing ---------------------------- */

  // Finalize an existing draft: assign/pick a barcode and persist metadata.
  // Admin route: POST /api/admin/books/:id/register
  async function registerExistingBook(req, res) {
    const pool = getPool(req);
    const id = String(req.params.id || "").trim();
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "invalid_id" });

    const body = req.body || {};

    // Wunschlisten-Eintrag übernehmen, ohne Barcode (Buch kommt ins Lager)
    {
      const f = body.assign_barcode ?? body.assignBarcode;
      const noBarcode = f === false || f === "false" || f === 0 || f === "0";
      if (noBarcode) {
        const st = await pool.query(`SELECT reading_status FROM public.books WHERE id = $1::uuid`, [id]);
        if (st.rows[0]?.reading_status === "wishlist") return takeOverWishlistBook(req, res, id);
      }
    }

    // "Nur vorbereiten (fürs Live)": dieselbe Datenübernahme wie bei der Registrierung
    // (Autor/Verlag anlegen, Schlagwörter, Orte …), aber OHNE Breite, OHNE Barcode und
    // OHNE Statuswechsel – das Buch bleibt in_stock und wartet in der Live-Kiste.
    // Breite + Barcode kommen erst im Live nach dem Entfernen des Covers.
    const prepareOnly = body.prepare_only === true || body.prepare_only === "true";

    const requestedBarcode = prepareOnly ? null : normalizeStr(body.barcode);
    const widthCm = prepareOnly ? NaN : toNum(body.width_cm);
    const heightCm = prepareOnly ? NaN : toNum(body.height_cm);

    // Barcode nur über die Breite; Höhe wird nicht mehr abgefragt
    if (!prepareOnly && (!Number.isFinite(widthCm) || widthCm <= 0)) {
      return res.status(400).json({ error: "width_required" });
    }

    const rule = prepareOnly ? null : await resolveRuleAndPos(pool, widthCm, heightCm);
    if (!prepareOnly && !rule) return res.status(422).json({ error: "no_series_for_size" });

    const nowIso = new Date().toISOString();
    const cols = await getColumns(pool, "books");

    const isbnProvided =
      body.isbn13 !== undefined ||
      body.isbn10 !== undefined ||
      body.isbn13_raw !== undefined ||
      body.isbn13Raw !== undefined ||
      body.isbn_raw !== undefined ||
      body.isbn !== undefined;

    const isbnInfo = isbnProvided
      ? normalizeIsbnForDb(
          body.isbn13,
          body.isbn10,
          body.isbn13_raw ?? body.isbn13Raw ?? body.isbn_raw ?? body.isbn
        )
      : null;

    // ---- Ist es wirklich dieser Lagereintrag? ---------------------------------
    // Früher ließ sich bei gleicher Seitenzahl der falsche Upload auswählen, das Buch
    // bekam dann ein fremdes Coverfoto. Bei Widerspruch (oder wenn nur das Foto
    // Auskunft gibt) erst nachfragen; confirm_draft=true = am Foto geprüft.
    const draftConfirmed = body.confirm_draft === true || body.confirm_draft === "true";
    if (!draftConfirmed) {
      const input = draftMatchInput(body, isbnInfo);
      input.typedIsbns = isbnVariants(normalizeStr(body.typed_isbn));
      if (input.title || input.isbns.length) {
        const stock = await loadStockDrafts(pool);
        const draft = stock.find((b) => b.id === id.toLowerCase());
        const mismatch = draft ? draftMismatch(draft, input, stock) : null;
        if (mismatch) {
          const forClient = (b, reason) => ({
            ...b,
            match_reason: reason,
            coverUrl: resolveCoverUrl(b.id) || `/uploads/covers/normalized/${b.id}.jpg`,
          });
          const messages = {
            other_draft_isbn: "Ein anderer Lagereintrag hat genau diese ISBN. Wahrscheinlich ist der falsche Eintrag ausgewählt.",
            title: "Der ausgewählte Lagereintrag hat einen anderen Titel.",
            author: "Der ausgewählte Lagereintrag hat einen anderen Autor.",
            isbn: "Der ausgewählte Lagereintrag hat eine andere ISBN.",
            photo_only: "Zu diesem Lagereintrag gibt es nur Foto und Seitenzahl. Bitte am Foto prüfen.",
          };
          return res.status(409).json({
            error: "draft_needs_confirmation",
            reason: mismatch.reason,
            message: messages[mismatch.reason],
            draft: forClient(draft, "selected"),
            better: mismatch.better ? forClient(mismatch.better, "isbn") : null,
          });
        }
      }
    }

    const attemptId = await logSaveAttempt(pool, {
      titleDisplay: normalizeStr(body.title_display),
      authorInput: normalizeStr(body.name_display ?? body.author_name_display ?? body.author_lastname),
      pages: normalizeInt(body.pages),
      requestedBarcode,
      widthCm,
      heightCm,
      bookId: id,
      payload: body,
    });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const curRes = await client.query(
        `
        SELECT *
        FROM public.books
        WHERE id = $1::uuid
        FOR UPDATE
        `,
        [id]
      );
      if (!curRes.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "not_found" });
      }

      // A finished/abandoned/lost reading attempt is final and never gets a
      // barcode again (see V20261107_02). Re-reading = new upload.
      if (FINAL_STATUSES.has(curRes.rows[0]?.reading_status)) {
        await client.query("ROLLBACK");
        await resolveSaveAttempt(pool, attemptId, {
          status: "failed",
          errorMessage: "final_status_is_terminal",
        });
        return res.status(409).json({
          error: "final_status_is_terminal",
          message: `Dieses Buch ist bereits "${curRes.rows[0].reading_status}" und kann nicht erneut registriert werden. Zum erneuten Lesen bitte neu hochladen.`,
        });
      }

      if (prepareOnly && curRes.rows[0]?.reading_status !== "in_stock") {
        await client.query("ROLLBACK");
        await resolveSaveAttempt(pool, attemptId, { status: "failed", errorMessage: "prepare_only_requires_in_stock" });
        return res.status(409).json({
          error: "prepare_only_requires_in_stock",
          message: `Vorbereiten geht nur für Bücher im Lager (in_stock). Dieses Buch ist "${curRes.rows[0]?.reading_status}".`,
        });
      }

      // Same required fields as registerBook: a book may only get a barcode
      // once it has title, author, publisher and pages (from the request or
      // already stored on the draft).
      {
        const cur = curRes.rows[0] || {};
        const titleOk = !!(normalizeStr(body.title_display) || normalizeStr(cur.title_display));
        const authorOk = !!(
          normalizeUuid(body.author_id) ||
          cur.author_id ||
          normalizeStr(body.author_lastname) ||
          normalizeStr(body.name_display ?? body.author_name_display)
        );
        const publisherOk = !!(
          normalizeUuid(body.publisher_id) ||
          cur.publisher_id ||
          normalizeStr(body.publisher_name_display) ||
          normalizeStr(body.publisher_abbr)
        );
        const pagesVal = normalizeInt(body.pages) ?? normalizeInt(cur.pages);
        const missingFields = [];
        if (!titleOk) missingFields.push("title");
        if (!authorOk) missingFields.push("author");
        if (!publisherOk) missingFields.push("publisher");
        // pages is required, but 0 is a valid entry (book without page numbers)
        if (!Number.isFinite(pagesVal) || pagesVal < 0) missingFields.push("pages");
        // page_num_pos, last_word, last_word_p75 and chapters are optional (existing values stay)
        if (missingFields.length) {
          await client.query("ROLLBACK");
          return res.status(400).json({ error: "missing_required_fields", fields: missingFields });
        }
      }

      const authorIdRaw = normalizeUuid(body.author_id);
      const effectiveAuthorId = authorIdRaw || curRes.rows[0]?.author_id || null;
      const authorLastRaw = normalizeStr(body.author_lastname);
      const authorFirstRaw = normalizeStr(body.author_firstname);
      const authorDispRaw = normalizeStr(body.name_display ?? body.author_name_display);
      const authorAbbrRaw = normalizeStr(body.author_abbr);
      const authorPublishedTitlesRaw = normalizeInt(body.published_titles);
      const authorMillionsRaw = normalizeInt(body.number_of_millionsellers);
      const authorNationalityRaw = normalizeStr(body.author_nationality);
      const authorPlaceOfBirthRaw = normalizeStr(body.place_of_birth);
      const authorMaleFemaleRaw = normalizeStr(body.male_female);

      const publisherIdRaw = normalizeUuid(body.publisher_id);
      const effectivePublisherId = publisherIdRaw || curRes.rows[0]?.publisher_id || null;
      const publisherDispRaw = normalizeStr(body.publisher_name_display);
      const publisherAbbrRaw = normalizePublisherAbbr(body.publisher_abbr);
      const publisherKeyRaw = normalizeKey(publisherDispRaw || publisherAbbrRaw);
const updates = prepareOnly
  ? // bleibt in_stock, registered_at bleibt leer (wird erst im Live gesetzt);
    // live_ready_at bringt das Buch in die Live-Kiste
    (cols.has("live_ready_at") ? { live_ready_at: nowIso } : {})
  : {
      reading_status: "in_progress",
      registered_at: nowIso,
      reading_status_updated_at: null,
    };

if (body.genre_id !== undefined && cols.has("genre_id")) {
  updates.genre_id = normalizeInt(body.genre_id);
}

if (body.sub_genre_id !== undefined && cols.has("sub_genre_id")) {
  updates.sub_genre_id = normalizeInt(body.sub_genre_id);
}

if (
  authorIdRaw ||
  authorLastRaw ||
  authorFirstRaw ||
  authorDispRaw ||
  authorAbbrRaw ||
  authorPublishedTitlesRaw !== null ||
  authorMillionsRaw !== null ||
  authorNationalityRaw ||
  authorPlaceOfBirthRaw ||
  authorMaleFemaleRaw
) {
  const authorRow = await upsertAuthor(client, {
    authorId: effectiveAuthorId,
    key: authorDispRaw || authorLastRaw,
    firstName: authorFirstRaw,
    lastName: authorLastRaw,
    nameDisplay: authorDispRaw,
    abbreviation: authorAbbrRaw,
    publishedTitles: authorPublishedTitlesRaw,
    numberOfMillionSellers: authorMillionsRaw,
    maleFemale: authorMaleFemaleRaw,
    authorNationality: authorNationalityRaw,
    nationalityDefault: normalizeStr(req.body?.author_nationality_default),
    placeOfBirth: authorPlaceOfBirthRaw,
  });

  if (cols.has("author_id")) {
    updates.author_id = authorRow?.id ?? effectiveAuthorId ?? null;
  }
}
      if (publisherIdRaw || publisherDispRaw || publisherAbbrRaw) {
        const publisherRow = await upsertPublisher(client, {
          publisherId: effectivePublisherId,
          key: publisherKeyRaw,
          nameDisplay: publisherDispRaw,
          abbr: publisherAbbrRaw,
        });
        if (cols.has("publisher_id")) updates.publisher_id = publisherRow?.id ?? effectivePublisherId ?? null;
      }

      if (body.title_display !== undefined && cols.has("title_display")) {
        updates.title_display = normalizeStr(body.title_display);
      }
      if (body.subtitle_display !== undefined && cols.has("subtitle_display")) {
        updates.subtitle_display = normalizeStr(body.subtitle_display);
      }
      if (body.title_en !== undefined && cols.has("title_en")) {
        updates.title_en = normalizeStr(body.title_en);
      }
      if (body.purchase_url !== undefined && cols.has("purchase_url")) {
        updates.purchase_url = normalizeStr(body.purchase_url);
      }
      if (body.original_language !== undefined && cols.has("original_language")) {
        updates.original_language = normalizeStr(body.original_language);
      }
      if (body.language !== undefined && cols.has("language")) {
        updates.language = normalizeCopyLanguage(body.language);
      }
      if (isbnInfo && cols.has("isbn13")) updates.isbn13 = isbnInfo.isbn13;
      if (isbnInfo && cols.has("isbn10")) updates.isbn10 = isbnInfo.isbn10;
      if (isbnInfo && cols.has("isbn13_raw")) updates.isbn13_raw = isbnInfo.isbn13_raw;
      if (body.comment !== undefined && cols.has("comment")) {
        updates.comment = normalizeStr(body.comment);
      }

     if (body.title_keyword !== undefined) {
  // empty keyword -> derive it from the new title, or from the title already stored
  updates.title_keyword =
    normalizeStr(body.title_keyword) ||
    makeTitleKeyword(body.title_display !== undefined ? body.title_display : curRes.rows[0]?.title_display);
} else if (body.title_display !== undefined) {
  updates.title_keyword = makeTitleKeyword(body.title_display);
}
      if (body.title_keyword_position !== undefined) {
        updates.title_keyword_position = normalizeInt(body.title_keyword_position);
      }
      if (body.number_titles !== undefined && cols.has("number_titles")) {
        updates.number_titles = normalizeNumberTitles(body.number_titles);
      }
      if (body.extra_titles !== undefined && cols.has("extra_titles")) {
        updates.extra_titles = normalizeExtraTitles(body.extra_titles);
      }
      if (body.title_keyword2 !== undefined) updates.title_keyword2 = normalizeStr(body.title_keyword2);
      if (body.title_keyword2_position !== undefined) {
        updates.title_keyword2_position = normalizeInt(body.title_keyword2_position);
      }
      if (body.title_keyword3 !== undefined) updates.title_keyword3 = normalizeStr(body.title_keyword3);
      if (body.title_keyword3_position !== undefined) {
        updates.title_keyword3_position = normalizeInt(body.title_keyword3_position);
      }

      if (body.pages !== undefined) updates.pages = normalizeInt(body.pages);
      if (body.page_num_pos !== undefined) updates.page_num_pos = normalizePageNumPos(body.page_num_pos);
      if (body.chapters !== undefined) updates.chapters = normalizeChapters(body.chapters);
      if (body.last_word !== undefined) updates.last_word = normalizeLastWord(body.last_word);
      if (body.last_word_p75 !== undefined) updates.last_word_p75 = lastWordP75ForSave(cols, body.last_word_p75);
      if ((body.year_first_published ?? body.first_publish_year) !== undefined) {
        updates.year_first_published = normalizeInt(body.year_first_published ?? body.first_publish_year);
      }
      if (body.edition_year !== undefined && cols.has("edition_year")) updates.edition_year = normalizeInt(body.edition_year);
      if (body.purchase_price !== undefined && cols.has("purchase_price")) updates.purchase_price = normalizePrice(body.purchase_price);
      applyPriceExtras(updates, body, cols);
      if (body.action_continent !== undefined) updates.action_continent = normalizeInt(body.action_continent);
      if (body.action_country !== undefined) updates.action_country = normalizeStr(body.action_country);
      if (body.action_state !== undefined) updates.action_state = normalizeStr(body.action_state);
      if (body.action_city !== undefined) updates.action_city = normalizeStr(body.action_city);
      if (body.action_place_fictional !== undefined) updates.action_place_fictional = normalizeStr(body.action_place_fictional);
      if (body.action_time_year !== undefined) updates.action_time_year = normalizeInt(body.action_time_year);

      if (!prepareOnly && body.width_cm !== undefined) {
        const w = toNum(body.width_cm);
        updates.width = Number.isFinite(w) ? cmToMm(w) : null;
      }
      if (!prepareOnly && body.height_cm !== undefined) {
        const h = toNum(body.height_cm);
        updates.height = Number.isFinite(h) ? cmToMm(h) : null;
      }

      {
        const effectiveTitle = updates.title_display !== undefined ? updates.title_display : curRes.rows[0].title_display;
        const effectivePages = updates.pages !== undefined ? updates.pages : curRes.rows[0].pages;
        const finalAuthorId = updates.author_id !== undefined ? updates.author_id : effectiveAuthorId;
        const finalPublisherId = updates.publisher_id !== undefined ? updates.publisher_id : effectivePublisherId;
        const missingFields = [];
        if (!normalizeStr(effectiveTitle)) missingFields.push("title");
        if (!finalAuthorId) missingFields.push("author");
        if (!finalPublisherId) missingFields.push("publisher");
        // pages is required, but 0 is a valid entry (book without page numbers)
        if (!Number.isFinite(effectivePages) || effectivePages < 0) missingFields.push("pages");
        if (missingFields.length) {
          await client.query("ROLLBACK");
          await resolveSaveAttempt(pool, attemptId, {
            status: "failed",
            errorMessage: "missing_required_fields:" + missingFields.join(","),
          });
          return res.status(400).json({ error: "missing_required_fields", fields: missingFields });
        }
      }

      if (body.top_book !== undefined) {
        const nextTop = normalizeBool(body.top_book);
        if (nextTop !== null && nextTop !== undefined) {
          updates.top_book = nextTop;
          if (cols.has("top_book_set_at")) {
            updates.top_book_set_at = nextTop ? nowIso : null;
          }
        }
      }

      const hasHomeFeaturedSlot =
        hasOwn(body, "home_featured_slot") || hasOwn(body, "homeFeaturedSlot");
      const nextHomeFeaturedSlot = hasHomeFeaturedSlot
        ? normalizeHomeFeaturedSlot(body.home_featured_slot ?? body.homeFeaturedSlot)
        : undefined;

      const setObj = pickKnownColumns(cols, updates);
      const keys = Object.keys(setObj).filter((k) => setObj[k] !== undefined);
      if (keys.length) {
        const values = keys.map((k) => setObj[k]);
        const sets = keys.map((k, i) => `${k} = $${i + 1}`);
        await client.query(
          `UPDATE public.books SET ${sets.join(", ")} WHERE id = $${keys.length + 1}::uuid`,
          [...values, id]
        );
      }

      await applyAuthorLifeDates(client, id, req.body);
      await applyPlaceTags(client, id, req.body);

      if (hasHomeFeaturedSlot && cols.has("home_featured_slot")) {
        await setHomeFeaturedSlotTx(client, id, nextHomeFeaturedSlot);
      }

      if (prepareOnly) {
        // Live-fähig erst mit Preis und "Ausgabe von" (Preis- und Jahres-Roulette); Titel, Autor,
        // Verlag, Seiten wurden oben schon geprüft. Gleiche Regel wie liveReadiness() im Formular.
        const after = (
          await client.query(`SELECT to_jsonb(b) AS j FROM public.books b WHERE b.id = $1::uuid`, [id])
        ).rows[0]?.j || {};
        const liveMissing = [];
        // Kaufpreis ODER Häkchen "Preis unbekannt" (dann entfällt im Live nur das Spiel "Paid")
        if (cols.has("purchase_price") && (after.purchase_price === null || after.purchase_price === undefined) && !after.purchase_price_unknown) liveMissing.push("price");
        const yr = (x) => Number.isInteger(Number(x)) && Number(x) >= 1000 && Number(x) <= 2100;
        if (cols.has("edition_year") && !yr(after.edition_year)) liveMissing.push("edition_year");
        if (liveMissing.length) {
          await client.query("ROLLBACK");
          await resolveSaveAttempt(pool, attemptId, { status: "failed", errorMessage: "not_live_ready:" + liveMissing.join(",") });
          return res.status(400).json({
            error: "not_live_ready",
            fields: liveMissing,
            message: `Noch nicht live-fähig, es fehlt: ${liveMissing.map((f) => (f === "price" ? "Preis (oder „Preis unbekannt“)" : "Ausgabe von")).join(", ")}.`,
          });
        }
        await client.query("COMMIT");
        await resolveSaveAttempt(pool, attemptId, { status: "success", bookId: id });
        const prepared = await fetchBookWithBarcode(pool, id);
        return res.json({ ...rowToApi(prepared), prepared_only: true });
      }

      let barcode = requestedBarcode;
      if (!barcode) barcode = await pickBestBarcode(client, rule);
      if (!barcode) {
        await client.query("ROLLBACK");
        await resolveSaveAttempt(pool, attemptId, {
          status: "failed",
          errorMessage: "no_barcodes_available",
        });
        return res.status(409).json({ error: "no_barcodes_available" });
      }

      await assignBarcodeTx(client, {
        bookId: id,
        barcode,
        expectedSizeRuleId: rule ? rule.sizeRuleId : null,
        expectedPos: null, // Position ergibt sich aus dem Code selbst (Positionsgruppe)
        expectedPrefix: null,
        assignedAt: nowIso,
      });

      await client.query("COMMIT");

      const check = await verifyRegistrationPersisted(pool, id, barcode);
      if (!check.ok) {
        await resolveSaveAttempt(pool, attemptId, {
          status: "failed",
          bookId: id,
          errorMessage: "registration_not_persisted:" + check.problems.join(","),
        });
        return sendNotPersisted(res, check.problems, { bookId: id, barcode });
      }
      await resolveSaveAttempt(pool, attemptId, { status: "success", bookId: id });
      await closeFollowups(pool, body, id);
      const full = await fetchBookWithBarcode(pool, id);
      return res.json(rowToApi(full));
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {}

      await resolveSaveAttempt(pool, attemptId, {
        status: "failed",
        errorMessage: String(err?.message || err),
      });

      const knownPg = sendKnownPgError(res, err);
      if (knownPg) return knownPg;

      const msg = String(err?.message || err);
      if (msg === "book_barcode_link_failed") {
        return res.status(409).json({
          error: "book_barcode_link_failed",
          message: "Fehler beim Speichern: Barcode konnte nicht verknüpft werden (vermutlich noch einem anderen Buch zugeordnet). Bitte erneut versuchen oder einen anderen Barcode wählen.",
        });
      }
      if (msg === "barcode_has_unresolved_conflict") {
        return res.status(409).json({
          error: "barcode_has_unresolved_conflict",
          message: "Fehler beim Speichern: Dieser Barcode hat eine ungelöste Konflikt-Markierung (wurde auf einem anderen Buch beobachtet). Bitte zuerst klären oder einen anderen Barcode wählen.",
        });
      }
      const map = {
        barcode_not_found: [404, "barcode_not_found"],
        barcode_not_available: [409, "barcode_not_available"],
        barcode_already_assigned: [409, "barcode_already_assigned"],
        barcode_already_assigned_to_other_book: [409, "barcode_already_assigned_to_other_book"],
        barcode_wrong_position: [400, "barcode_wrong_position"],
        barcode_wrong_prefix: [400, "barcode_wrong_prefix"],
        barcode_has_unresolved_conflict: [409, "barcode_has_unresolved_conflict"],
      };
      if (map[msg]) {
        const [statusCode, code] = map[msg];
        return res.status(statusCode).json({ error: code });
      }

      console.error("registerExistingBook error", err);
      return res.status(500).json({
        error: "internal_error",
        message: "Speichern ist fehlgeschlagen (Serverfehler). Bitte erneut versuchen.",
      });
    } finally {
      client.release();
    }
  }

  /* --------------------------------- update --------------------------------- */

  async function updateBook(req, res) {
    const pool = getPool(req);
    const id = String(req.params.id || "").trim();
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "invalid_id" });

    const patch = req.body || {};
    const cols = await getColumns(pool, "books");

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const curRes = await client.query(
        `
        SELECT reading_status, reading_status_updated_at, top_book, author_id, publisher_id,
               title_display, pages, width, height
        FROM public.books
        WHERE id=$1::uuid
        FOR UPDATE
        `,
        [id]
      );
      if (!curRes.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "not_found" });
      }
      const cur = curRes.rows[0];

      const updates = {};
      if (patch.genre_id !== undefined && cols.has("genre_id")) {
  updates.genre_id = normalizeInt(patch.genre_id);
}

if (patch.sub_genre_id !== undefined && cols.has("sub_genre_id")) {
  updates.sub_genre_id = normalizeInt(patch.sub_genre_id);
}
if (patch.genre_abbr !== undefined) {
  const genreAbbr = normalizeStr(patch.genre_abbr);

  if (!genreAbbr) {
    updates.genre_id = null;
    updates.sub_genre_id = null;
  } else {
    const genreRes = await client.query(
      `
      SELECT id
      FROM public.genres
      WHERE lower(abbr) = lower($1)
      LIMIT 1
      `,
      [genreAbbr]
    );

    if (!genreRes.rowCount) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "unknown_genre_abbr" });
    }

    updates.genre_id = genreRes.rows[0].id;
  }
}

if ((patch.sub_genre_abbr ?? patch.subgenre_abbr) !== undefined) {
  const subAbbr = normalizeStr(patch.sub_genre_abbr ?? patch.subgenre_abbr);
  if (!subAbbr) {
    updates.sub_genre_id = null;
  } else {
    const subRes = await client.query(
      `
      SELECT sg.id, sg.genre_id
      FROM public.sub_genres sg
      WHERE lower(sg.abbr) = lower($1)
        AND (
          $2::bigint IS NULL
          OR sg.genre_id = $2::bigint
        )
      LIMIT 1
      `,
      [subAbbr, updates.genre_id ?? null]
    );

    if (!subRes.rowCount) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "unknown_subgenre_abbr" });
    }

    updates.sub_genre_id = subRes.rows[0].id;

    if (updates.genre_id === undefined) {
      updates.genre_id = subRes.rows[0].genre_id;
    }
  }
}
      const isbnProvided =
        patch.isbn13 !== undefined ||
        patch.isbn10 !== undefined ||
        patch.isbn13_raw !== undefined ||
        patch.isbn13Raw !== undefined ||
        patch.isbn_raw !== undefined ||
        patch.isbn !== undefined;

      const isbnInfo = isbnProvided
        ? normalizeIsbnForDb(
            patch.isbn13,
            patch.isbn10,
            patch.isbn13_raw ?? patch.isbn13Raw ?? patch.isbn_raw ?? patch.isbn
          )
        : null;

      // reassign_author: a changed name means "this book has a different author"
      // -> find that author by name (or create it) instead of renaming the
      // current author row, which is shared with all of its other books.
      const reassignAuthor = patch.reassign_author === true;
      const authorIdRaw = normalizeUuid(patch.author_id);
      const effectiveAuthorId = authorIdRaw || (reassignAuthor ? null : cur.author_id) || null;
      const authorLastRaw = normalizeStr(patch.author_lastname);
      const authorFirstRaw = normalizeStr(patch.author_firstname);
      const authorDispRaw = normalizeStr(patch.name_display ?? patch.author_name_display);
      const authorAbbrRaw = normalizeStr(patch.author_abbr);
      const authorPublishedTitlesRaw = normalizeInt(patch.published_titles);
      const authorMillionsRaw = normalizeInt(patch.number_of_millionsellers);
      const authorNationalityRaw = normalizeStr(patch.author_nationality);
      const authorPlaceOfBirthRaw = normalizeStr(patch.place_of_birth);
      const authorMaleFemaleRaw = normalizeStr(patch.male_female);

      if (
        patch.author_id !== undefined ||
        patch.author_lastname !== undefined ||
        patch.author_firstname !== undefined ||
        patch.name_display !== undefined ||
        patch.author_name_display !== undefined ||
        patch.author_abbr !== undefined ||
        patch.published_titles !== undefined ||
        patch.number_of_millionsellers !== undefined ||
        patch.author_nationality !== undefined ||
        patch.place_of_birth !== undefined ||
        patch.male_female !== undefined
      ) {
        const authorRow = await upsertAuthor(client, {
          authorId: effectiveAuthorId,
          key: authorDispRaw || authorLastRaw,
          firstName: authorFirstRaw,
          lastName: authorLastRaw,
          nameDisplay: authorDispRaw,
          abbreviation: authorAbbrRaw,
          publishedTitles: authorPublishedTitlesRaw,
          numberOfMillionSellers: authorMillionsRaw,
          maleFemale: authorMaleFemaleRaw,
          authorNationality: authorNationalityRaw,
          nationalityDefault: normalizeStr(req.body?.author_nationality_default),
          placeOfBirth: authorPlaceOfBirthRaw,
        });
        if (cols.has("author_id")) updates.author_id = authorRow?.id ?? effectiveAuthorId ?? null;
      }

      // reassign_publisher: same as reassign_author, for the publisher row
      const reassignPublisher = patch.reassign_publisher === true;
      const publisherIdRaw = normalizeUuid(patch.publisher_id);
      const effectivePublisherId = publisherIdRaw || (reassignPublisher ? null : cur.publisher_id) || null;
      const publisherDispRaw = normalizeStr(patch.publisher_name_display);
      const publisherAbbrRaw = normalizePublisherAbbr(patch.publisher_abbr);
      const publisherKeyRaw = normalizeKey(publisherDispRaw || publisherAbbrRaw);

      if (
        patch.publisher_id !== undefined ||
        patch.publisher_name_display !== undefined ||
        patch.publisher_abbr !== undefined
      ) {
        const publisherRow = await upsertPublisher(client, {
          publisherId: effectivePublisherId,
          key: publisherKeyRaw,
          nameDisplay: publisherDispRaw,
          abbr: publisherAbbrRaw,
        });
        if (cols.has("publisher_id")) updates.publisher_id = publisherRow?.id ?? effectivePublisherId ?? null;
      }

      if (patch.title_display !== undefined && cols.has("title_display")) {
        updates.title_display = normalizeStr(patch.title_display);
      }
      if (patch.subtitle_display !== undefined && cols.has("subtitle_display")) {
        updates.subtitle_display = normalizeStr(patch.subtitle_display);
      }
      if (patch.title_en !== undefined && cols.has("title_en")) {
        updates.title_en = normalizeStr(patch.title_en);
      }
      if (patch.purchase_url !== undefined && cols.has("purchase_url")) {
        updates.purchase_url = normalizeStr(patch.purchase_url);
      }
      if (patch.kauflink !== undefined && cols.has("kauflink")) {
  updates.kauflink = normalizeStr(patch.kauflink);
}
      if (patch.original_language !== undefined && cols.has("original_language")) {
        updates.original_language = normalizeStr(patch.original_language);
      }
      if (patch.language !== undefined && cols.has("language")) {
        updates.language = normalizeCopyLanguage(patch.language);
      }
      // Nur die ISBN-Felder schreiben, die wirklich mitgeschickt wurden.
      // Das Formular schickt beim Bearbeiten nur GEÄNDERTE Felder: kommt z. B.
      // nur isbn10 (per Lookup ergänzt), darf die vorhandene isbn13 nicht mit
      // null überschrieben werden.
      if (isbnInfo) {
        const rawProvided =
          patch.isbn13_raw !== undefined || patch.isbn13Raw !== undefined ||
          patch.isbn_raw !== undefined || patch.isbn !== undefined;
        if (cols.has("isbn13") && (patch.isbn13 !== undefined || isbnInfo.isbn13)) {
          updates.isbn13 = isbnInfo.isbn13;
        }
        if (cols.has("isbn10") && (patch.isbn10 !== undefined || isbnInfo.isbn10)) {
          updates.isbn10 = isbnInfo.isbn10;
        }
        if (cols.has("isbn13_raw") && (rawProvided || isbnInfo.isbn13_raw || isbnInfo.isbn13 || isbnInfo.isbn10)) {
          updates.isbn13_raw = isbnInfo.isbn13_raw;
        }
      }
      if (patch.comment !== undefined && cols.has("comment")) {
        updates.comment = normalizeStr(patch.comment);
      }

     if (patch.title_keyword !== undefined) {
  // empty keyword -> derive it from the new title, or from the title already stored
  updates.title_keyword =
    normalizeStr(patch.title_keyword) ||
    makeTitleKeyword(patch.title_display !== undefined ? patch.title_display : cur?.title_display);
} else if (patch.title_display !== undefined) {
  updates.title_keyword = makeTitleKeyword(patch.title_display);
}
      if (patch.title_keyword_position !== undefined) {
        updates.title_keyword_position = normalizeInt(patch.title_keyword_position);
      }
      if (patch.number_titles !== undefined && cols.has("number_titles")) {
        updates.number_titles = normalizeNumberTitles(patch.number_titles);
      }
      if (patch.extra_titles !== undefined && cols.has("extra_titles")) {
        updates.extra_titles = normalizeExtraTitles(patch.extra_titles);
      }
      if (patch.title_keyword2 !== undefined) updates.title_keyword2 = normalizeStr(patch.title_keyword2);
      if (patch.title_keyword2_position !== undefined) {
        updates.title_keyword2_position = normalizeInt(patch.title_keyword2_position);
      }
      if (patch.title_keyword3 !== undefined) updates.title_keyword3 = normalizeStr(patch.title_keyword3);
      if (patch.title_keyword3_position !== undefined) {
        updates.title_keyword3_position = normalizeInt(patch.title_keyword3_position);
      }

      if (patch.pages !== undefined) updates.pages = normalizeInt(patch.pages);
      if (patch.page_num_pos !== undefined) updates.page_num_pos = normalizePageNumPos(patch.page_num_pos);
      if (patch.chapters !== undefined) updates.chapters = normalizeChapters(patch.chapters);
      if (patch.last_word !== undefined) updates.last_word = normalizeLastWord(patch.last_word);
      if (patch.last_word_p75 !== undefined) updates.last_word_p75 = lastWordP75ForSave(cols, patch.last_word_p75);
      if ((patch.year_first_published ?? patch.first_publish_year) !== undefined) {
        updates.year_first_published = normalizeInt(patch.year_first_published ?? patch.first_publish_year);
      }
      if (patch.edition_year !== undefined && cols.has("edition_year")) updates.edition_year = normalizeInt(patch.edition_year);
      if (patch.purchase_price !== undefined && cols.has("purchase_price")) updates.purchase_price = normalizePrice(patch.purchase_price);
      applyPriceExtras(updates, patch, cols);
      if (patch.action_continent !== undefined) updates.action_continent = normalizeInt(patch.action_continent);
      if (patch.action_country !== undefined) updates.action_country = normalizeStr(patch.action_country);
      if (patch.action_state !== undefined) updates.action_state = normalizeStr(patch.action_state);
      if (patch.action_city !== undefined) updates.action_city = normalizeStr(patch.action_city);
      if (patch.action_place_fictional !== undefined) updates.action_place_fictional = normalizeStr(patch.action_place_fictional);
      if (patch.action_time_year !== undefined) updates.action_time_year = normalizeInt(patch.action_time_year);

      if (patch.width_cm !== undefined) {
        const w = toNum(patch.width_cm);
        const nextWidth = Number.isFinite(w) ? cmToMm(w) : null;
        // Once a real width has been recorded, it must never be cleared back
        // to NULL again — even after a barcode is later freed (finished /
        // abandoned). Clearing was the root cause of books ending up
        // "finished" with no width/height and no barcode trail at all.
        if (nextWidth === null && cur.width != null) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: "width_cannot_be_cleared" });
        }
        updates.width = nextWidth;
      }
      if (patch.height_cm !== undefined) {
        const h = toNum(patch.height_cm);
        const nextHeight = Number.isFinite(h) ? cmToMm(h) : null;
        if (nextHeight === null && cur.height != null) {
          await client.query("ROLLBACK");
          return res.status(409).json({ error: "height_cannot_be_cleared" });
        }
        updates.height = nextHeight;
      }

      if (patch.top_book !== undefined) {
        const nextTop = normalizeBool(patch.top_book);
        if (nextTop !== null && nextTop !== undefined) {
          updates.top_book = nextTop;
          if (cols.has("top_book_set_at")) {
            if (nextTop && !cur.top_book) updates.top_book_set_at = new Date().toISOString();
            if (!nextTop) updates.top_book_set_at = null;
          }
        }
      }

      if (patch.reading_status !== undefined) {
        const nextStatus = mapReadingStatus(patch.reading_status);
        if (nextStatus) {
          const changed = String(cur.reading_status || "") !== String(nextStatus || "");

          // A book that is in_progress is holding an open barcode. The barcode
          // may only be released by finishing/abandoning/losing the book — there is no
          // "back to stock" path for in_progress books anymore. Reject any other
          // transition here with a clean error before it reaches the DB guard
          // trigger (trg_prevent_in_progress_status_change), which would
          // otherwise surface as a raw Postgres exception.
          // finished/abandoned/lost is final: the reading attempt is over, the
          // barcode is gone and the row stays only as a reading record.
          // Mirrors trg_prevent_status_change_from_final (V20261107_02).
          if (changed && FINAL_STATUSES.has(cur.reading_status)) {
            await client.query("ROLLBACK");
            return res.status(409).json({
              error: "final_status_is_terminal",
              message: `Dieses Buch ist bereits "${cur.reading_status}". Der Status ist endgültig – zum erneuten Lesen bitte neu hochladen.`,
            });
          }

          if (
            changed &&
            cur.reading_status === "in_progress" &&
            !FINAL_STATUSES.has(nextStatus)
          ) {
            await client.query("ROLLBACK");
            return res.status(409).json({ error: "in_progress_requires_finish_or_abandon" });
          }

          updates.reading_status = nextStatus;
          if (cols.has("reading_status_updated_at")) {
            if (changed && FINAL_STATUSES.has(nextStatus)) {
              updates.reading_status_updated_at = new Date().toISOString();
            } else if (changed && !FINAL_STATUSES.has(nextStatus)) {
              updates.reading_status_updated_at = null;
            }
          }
        }
      }

      // Edit (PATCH): no mandatory fields – any field may be left empty.

      const hasHomeFeaturedSlot =
        hasOwn(patch, "home_featured_slot") || hasOwn(patch, "homeFeaturedSlot");
      const nextHomeFeaturedSlot = hasHomeFeaturedSlot
        ? normalizeHomeFeaturedSlot(patch.home_featured_slot ?? patch.homeFeaturedSlot)
        : undefined;

      const nonUpdatedAtKeys = Object.keys(updates).filter(
        (k) =>
          updates[k] !== undefined &&
          ![
            "reading_status",
            "reading_status_updated_at",
            "registered_at",
            "added_at",
            "updated_at",
            "top_book_set_at",
          ].includes(k)
      );

      if (cols.has("updated_at") && (nonUpdatedAtKeys.length > 0 || hasHomeFeaturedSlot)) {
        updates.updated_at = new Date().toISOString();
      }

      const setObj = pickKnownColumns(cols, updates);
      const keys = Object.keys(setObj).filter((k) => setObj[k] !== undefined);
      if (!keys.length && !hasHomeFeaturedSlot && !hasPlaceTags(patch)) {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "no_fields" });
      }

      if (keys.length) {
        const values = keys.map((k) => setObj[k]);
        const sets = keys.map((k, i) => `${k} = $${i + 1}`);

        await client.query(
          `UPDATE public.books SET ${sets.join(", ")} WHERE id = $${keys.length + 1}::uuid`,
          [...values, id]
        );
      }

      await applyAuthorLifeDates(client, id, req.body);
      await applyPlaceTags(client, id, req.body);

      if (hasHomeFeaturedSlot && cols.has("home_featured_slot")) {
        await setHomeFeaturedSlotTx(client, id, nextHomeFeaturedSlot);
      }

      // Hard rule: a finished/abandoned/lost book NEVER keeps a barcode. Release on
      // every save that leaves the book finished/abandoned — not only on the
      // in_progress -> finished/abandoned transition — so stale links (e.g. a
      // book that went in_stock -> abandoned, or legacy data) get cleaned up
      // just by saving it again. releaseBookBarcodes is idempotent.
      // Only this book's rows are closed; the code goes back to AVAILABLE
      // only when no other in_progress book still carries it.
      const finalStatus = updates.reading_status ?? cur.reading_status;
      if (FINAL_STATUSES.has(finalStatus)) {
        await releaseBookBarcodes(client, id);
      }

      await client.query("COMMIT");

      const full = await fetchBookWithBarcode(pool, id);
      return res.json(rowToApi(full));
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch {}

      const knownPg = sendKnownPgError(res, err);
      if (knownPg) return knownPg;

      console.error("updateBook error", err);
      return res.status(500).json({
        error: "internal_error",
        message: "Speichern ist fehlgeschlagen (Serverfehler). Bitte erneut versuchen.",
      });
    } finally {
      client.release();
    }
  }
  /* --------------------------------- drop --------------------------------- */

    async function dropBook(req, res) {
    const pool = getPool(req);
    const id = String(req.params.id || "").trim();
    if (!UUID_RE.test(id)) return res.status(400).json({ error: "invalid_id" });

    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const exists = await client.query(
        `SELECT id, reading_status FROM public.books WHERE id = $1::uuid FOR UPDATE`,
        [id]
      );

      if (!exists.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "not_found" });
      }

      // Admin-area rule (app-level only — DBeaver/direct SQL stays the
      // deliberate escape hatch for cleaning up test entries): a book may
      // only be permanently deleted through the admin UI/API while it's
      // still a wishlist entry — i.e. before it's ever been on hand
      // (in_stock/in_progress) or finished/abandoned.
      if (exists.rows[0].reading_status !== "wishlist") {
        await client.query("ROLLBACK");
        return res.status(409).json({ error: "delete_requires_wishlist_status" });
      }

      await client.query(`DELETE FROM public.book_barcodes WHERE book_id = $1::uuid`, [id]);
      await client.query(`DELETE FROM public.books WHERE id = $1::uuid`, [id]);

      await client.query("COMMIT");
      return res.status(204).send();
    } catch (e) {
      try {
        await client.query("ROLLBACK");
      } catch {}

      console.error("dropBook error", e);
      return res.status(500).json({ error: "delete_failed", detail: String(e?.message || e) });
    } finally {
      client.release();
    }
  }

async function getBarcodeHistory(req, res) {
  try {
    const pool = getPool(req);
    const barcode = String(req.params.barcode || "").trim();

    if (!barcode) {
      return res.status(400).json({ error: "missing_barcode" });
    }

    const { rows } = await pool.query(
      `
      SELECT
        ba.barcode,
        ba.book_id::text AS book_id,
        ba.assigned_at,
        ba.freed_at,
        (ba.freed_at IS NULL) AS is_open,

        b.title_display,
        b.title_keyword,
        b.pages,
        b.reading_status,
        b.reading_status_updated_at,

        a.name_display AS author_name_display,
        a.last_name AS author_lastname,
        a.abbr AS author_abbr,

        -- whoever book_barcodes currently says holds this physical barcode
        -- right now (same value on every row; lets the UI flag a ledger
        -- entry whose book_id no longer matches the live link, i.e. a
        -- desynced/"lost" registration).
        cur.book_id::text AS current_link_book_id,
        curb.pages AS current_link_pages,
        curb.title_display AS current_link_title

      FROM public.barcode_assignments ba
      LEFT JOIN public.books b
        ON b.id = ba.book_id
      LEFT JOIN public.authors a
        ON a.id = b.author_id
      LEFT JOIN public.book_barcodes cur
        ON lower(cur.barcode) = lower(ba.barcode)
      LEFT JOIN public.books curb
        ON curb.id = cur.book_id

      WHERE lower(ba.barcode) = lower($1)

      ORDER BY
        ba.assigned_at DESC NULLS LAST,
        ba.freed_at DESC NULLS LAST
      `,
      [barcode]
    );

    const { rows: conflicts } = await pool.query(
      `
      SELECT
        co.id::text AS id,
        co.book_id::text AS book_id,
        co.barcode,
        co.observed_at,
        co.note,
        co.resolved,
        co.resolved_at,
        co.resolution_note,
        b.title_display,
        b.pages
      FROM public.barcode_conflict_observations co
      LEFT JOIN public.books b ON b.id = co.book_id
      WHERE lower(co.barcode) = lower($1)
      ORDER BY co.observed_at DESC
      `,
      [barcode]
    );

    return res.json({
      barcode,
      current_link_book_id: rows[0]?.current_link_book_id ?? null,
      items: rows,
      conflicts,
    });
  } catch (err) {
    console.error("getBarcodeHistory error", err);
    return res.status(500).json({ error: "internal_error" });
  }
}
// Admin escape hatch: record that a barcode was physically observed on an
// existing book even though it's already (or possibly) claimed elsewhere.
// Does NOT touch book_barcodes/barcode_assignments -- it's a flagged note,
// not a real link, so it can never create the duplicate-owner desync those
// tables are protected against. See sql/20260625_barcode_conflict_observations.sql.
async function recordBarcodeConflict(req, res) {
  try {
    const pool = getPool(req);
    const bookId = String(req.params.bookId || "").trim();
    const barcode = String(req.body?.barcode || "").trim();
    const note = req.body?.note ? String(req.body.note).trim() : null;

    if (!UUID_RE.test(bookId)) {
      return res.status(400).json({ error: "invalid_book_id" });
    }
    if (!barcode) {
      return res.status(400).json({ error: "missing_barcode" });
    }

    const bookRes = await pool.query(
      `SELECT id, title_display FROM public.books WHERE id = $1::uuid`,
      [bookId]
    );
    if (bookRes.rowCount === 0) {
      return res.status(404).json({ error: "book_not_found" });
    }

    // Informational only -- who currently, legitimately holds this barcode.
    const currentRes = await pool.query(
      `SELECT book_id::text AS book_id, b.title_display
       FROM public.book_barcodes bb
       LEFT JOIN public.books b ON b.id = bb.book_id
       WHERE lower(bb.barcode) = lower($1)`,
      [barcode]
    );

    const { rows } = await pool.query(
      `INSERT INTO public.barcode_conflict_observations (book_id, barcode, note)
       VALUES ($1::uuid, $2, $3)
       RETURNING id, book_id::text AS book_id, barcode, observed_at, note, resolved`,
      [bookId, barcode, note]
    );

    return res.status(201).json({
      observation: rows[0],
      current_holder: currentRes.rows[0] || null,
    });
  } catch (err) {
    console.error("recordBarcodeConflict error", err);
    return res.status(500).json({ error: "internal_error" });
  }
}

// Mark a previously recorded conflict as resolved (e.g. once you've sorted
// out by hand which book really owns the barcode).
async function resolveBarcodeConflict(req, res) {
  try {
    const pool = getPool(req);
    const id = String(req.params.id || "").trim();
    const resolutionNote = req.body?.resolution_note
      ? String(req.body.resolution_note).trim()
      : null;

    if (!UUID_RE.test(id)) {
      return res.status(400).json({ error: "invalid_id" });
    }

    const { rows } = await pool.query(
      `UPDATE public.barcode_conflict_observations
       SET resolved = true, resolved_at = now(), resolution_note = $2
       WHERE id = $1::uuid
       RETURNING id, book_id::text AS book_id, barcode, observed_at, resolved, resolved_at, resolution_note`,
      [id, resolutionNote]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: "observation_not_found" });
    }

    return res.json({ observation: rows[0] });
  } catch (err) {
    console.error("resolveBarcodeConflict error", err);
    return res.status(500).json({ error: "internal_error" });
  }
}

async function setHighlight(req, res) {
  const pool = getPool(req);

  const { book_id, presented_as } = req.body;

  if (!book_id) {
    return res.status(400).json({
      error: "book_id required",
    });
  }

  if (!["finished", "received"].includes(presented_as)) {
    return res.status(400).json({
      error: "invalid presented_as",
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await setHomeFeaturedSlotTx(
      client,
      book_id,
      presented_as
    );

    await client.query(
      `
      UPDATE public.books
      SET updated_at = now()
      WHERE id = $1::uuid
      `,
      [book_id]
    );

    await client.query("COMMIT");

    const full = await fetchBookWithBarcode(pool, book_id);

    return res.json(rowToApi(full));
  } catch (err) {
    await client.query("ROLLBACK");

    console.error("setHighlight error", err);

    return res.status(500).json({
      error: "Could not set highlight",
    });
  } finally {
    client.release();
  }
}

  /* ----------------------- phys_code lookup / control ----------------------- */
  // GET /api/books/phys-code/:code?exclude=<bookId>&tol=2
  // -> {
  //      code, decoded: {width_mm,height_mm,pages,page_num_pos,chapters},
  //      available: true,          // number may be used by several entries
  //      exact: book | null,       // first entry with exactly this number
  //      exact_all: [book],        // all entries with exactly this number
  //      similar: [ {book, diff} ] // same pages/position/chapters, size within ±tol mm
  //    }
  async function lookupPhysCode(req, res) {
    try {
      const pool = getPool(req);
      const cols = await getColumns(pool, "books");
      if (!cols.has("phys_code")) {
        return res.json({ available: true, exact: null, similar: [], unsupported: true });
      }

      const code = normalizePhysCode(req.params.code);
      if (!code) return res.status(400).json({ error: "invalid_phys_code" });
      const d = decodePhysCode(code);
      const exclude = normalizeUuid(req.query.exclude);
      const tol = clampInt(req.query.tol, 2, 0, 10);

      // decode from the stored number (not from width/height), so lost
      // single values never hide a book
      const { rows } = await pool.query(
        `
        SELECT b.id, b.phys_code,
               substr(b.phys_code, 1, 3)::int AS w,
               substr(b.phys_code, 4, 3)::int AS h
        FROM public.books b
        WHERE b.phys_code IS NOT NULL
          AND ($6::uuid IS NULL OR b.id <> $6::uuid)
          AND (
            b.phys_code = $1
            OR (
              substr(b.phys_code, 7, 11) = $2
              AND abs(substr(b.phys_code, 1, 3)::int - $3) <= $5
              AND abs(substr(b.phys_code, 4, 3)::int - $4) <= $5
            )
          )
        ORDER BY (b.phys_code = $1) DESC,
                 abs(substr(b.phys_code, 1, 3)::int - $3) + abs(substr(b.phys_code, 4, 3)::int - $4)
        LIMIT 20
        `,
        [code, code.slice(6), d.width_mm, d.height_mm, tol, exclude]
      );

      const toBrief = async (id) => {
        const api = rowToApi(await fetchBookWithBarcode(pool, id));
        return {
          id: api.id,
          title_display: api.title_display,
          author_name_display: api.author_name_display,
          publisher_name_display: api.publisher_name_display,
          barcode: api.barcode,
          reading_status: api.reading_status,
          phys_code: api.phys_code,
          width_cm: api.width_cm,
          height_cm: api.height_cm,
          pages: api.pages,
          page_num_pos: api.page_num_pos,
          chapters: api.chapters,
          last_word: api.last_word,
          last_word_code: api.last_word_code,
        };
      };

      // Die Nummer darf mehrfach vorkommen (gleiches Exemplar, mehrere
      // Einträge/Lesedurchgänge). exact = erster Treffer, exact_all = alle.
      const exactAll = [];
      const similar = [];
      for (const r of rows) {
        if (r.phys_code === code) {
          exactAll.push(await toBrief(r.id));
        } else {
          similar.push({
            book: await toBrief(r.id),
            diff: { width_mm: r.w - d.width_mm, height_mm: r.h - d.height_mm },
          });
        }
      }

      const exact = exactAll[0] || null;
      return res.json({
        code,
        decoded: d,
        available: true,
        exact,
        exact_all: exactAll,
        book: exact,
        similar,
      });
    } catch (err) {
      console.error("lookupPhysCode error", err);
      return res.status(500).json({ error: "lookup_failed" });
    }
  }

  module.exports = {
    listBooks,
    getBook,
    autocomplete,
    registerBook,
    registerExistingBook,
    updateBook,
    dropBook,
    getBarcodeHistory,
    setHighlight,
    recordBarcodeConflict,
    resolveBarcodeConflict,
    lookupPhysCode,
    // exposed for tests / health checks
    verifyRegistrationPersisted,
  };
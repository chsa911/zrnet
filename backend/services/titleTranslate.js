// backend/services/titleTranslate.js
//
// Englischer Titel für jedes Buch, automatisch (DeepL).
//
// Gespeichert in public.book_title_translations (locale 'en'):
//   - Buch auf Englisch (language/original_language 'en' oder DeepL erkennt EN):
//       title_kind 'original', edition_available true – der Titel selbst
//   - sonst: DeepL-Übersetzung, title_kind 'free' (sinngemäß, keine Ausgabe bekannt),
//       note 'auto:deepl|<Ausgangstitel>'
// Eine von Hand / per Recherche gepflegte Zeile (note beginnt nicht mit 'auto:') wird nie
// überschrieben. Eine automatische Zeile wird neu übersetzt, wenn sich der Titel geändert hat.
//
// Ausgelöst wird das nach erfolgreichen Schreibzugriffen auf Bücher (Upload, Registrierung,
// Bearbeiten – siehe afterWriteMiddleware in app.js), gebündelt und gedrosselt, damit die
// Upload-App nicht wartet. Bestehende Bücher: scripts/translate-missing-titles.js.
//
// Ohne DEEPL_API_KEY passiert nichts (englische Bücher bekommen trotzdem ihren Originaltitel).

const KEY = () => String(process.env.DEEPL_API_KEY || "").trim();
const API_URL = () =>
  process.env.DEEPL_API_URL ||
  (KEY().endsWith(":fx") ? "https://api-free.deepl.com/v2/translate" : "https://api.deepl.com/v2/translate");

const BATCH = 25; // Titel pro DeepL-Anfrage
const AUTO = "auto:deepl|";

async function deeplTranslate(texts) {
  const res = await fetch(API_URL(), {
    method: "POST",
    headers: { Authorization: `DeepL-Auth-Key ${KEY()}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: texts, target_lang: "EN-US" }),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`DeepL ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  return (data.translations || []).map((x) => ({ text: x.text, lang: String(x.detected_source_language || "").toUpperCase() }));
}

// Bücher, deren englischer Titel fehlt oder (automatisch) veraltet ist
async function findTodo(pool, limit) {
  const { rows } = await pool.query(
    `
    SELECT b.id::text AS id,
           btrim(COALESCE(NULLIF(b.title_display, ''), b.title_keyword)) AS title,
           lower(COALESCE(NULLIF(to_jsonb(b)->>'original_language', ''), NULLIF(to_jsonb(b)->>'language', ''), '')) AS lang,
           tt.note AS note
    FROM public.books b
    LEFT JOIN public.book_title_translations tt ON tt.book_id = b.id AND tt.locale = 'en'
    WHERE btrim(COALESCE(NULLIF(b.title_display, ''), b.title_keyword, '')) <> ''
      AND b.reading_status::text IS DISTINCT FROM 'wishlist'
      AND (
        tt.book_id IS NULL
        OR (tt.note LIKE 'auto:%' AND tt.note <> ($2 || btrim(COALESCE(NULLIF(b.title_display, ''), b.title_keyword))))
      )
    ORDER BY (b.reading_status::text = 'in_progress') DESC, b.updated_at DESC NULLS LAST
    LIMIT $1
    `,
    [limit, AUTO]
  );
  return rows;
}

async function save(pool, id, title, kind, note) {
  // Nie eine gepflegte (nicht automatische) Zeile überschreiben
  await pool.query(
    `
    INSERT INTO public.book_title_translations (book_id, locale, title, title_kind, edition_available, note, updated_at)
    VALUES ($1::uuid, 'en', $2, $3, $4, $5, now())
    ON CONFLICT (book_id, locale) DO UPDATE
      SET title = EXCLUDED.title, title_kind = EXCLUDED.title_kind,
          edition_available = EXCLUDED.edition_available, note = EXCLUDED.note, updated_at = now()
      WHERE public.book_title_translations.note LIKE 'auto:%'
    `,
    [id, title, kind, kind === "free" ? null : true, note]
  );
}

/** Übersetzt bis zu `limit` fehlende/veraltete Titel. Gibt { done, skipped, total } zurück. */
async function translateMissing(pool, limit = 20) {
  const todo = await findTodo(pool, limit);
  let done = 0;
  const toTranslate = [];
  for (const r of todo) {
    if (r.lang === "en") {
      await save(pool, r.id, r.title, "original", `${AUTO}${r.title}`);
      done++;
    } else {
      toTranslate.push(r);
    }
  }
  if (!KEY()) return { done, skipped: toTranslate.length, total: todo.length };
  for (let i = 0; i < toTranslate.length; i += BATCH) {
    const chunk = toTranslate.slice(i, i + BATCH);
    const out = await deeplTranslate(chunk.map((r) => r.title));
    for (let k = 0; k < chunk.length; k++) {
      const r = chunk[k];
      const t = out[k];
      if (!t?.text) continue;
      const english = t.lang === "EN";
      await save(pool, r.id, english ? r.title : t.text.trim(), english ? "original" : "free", `${AUTO}${r.title}`);
      done++;
    }
  }
  return { done, skipped: 0, total: todo.length };
}

// Nach erfolgreichen Schreibzugriffen im Hintergrund nachziehen (gedrosselt, nie blockierend)
let running = false;
let again = false;
let last = 0;
function schedule(pool) {
  if (!pool) return;
  if (running) {
    again = true;
    return;
  }
  const wait = Math.max(0, 3000 - (Date.now() - last));
  running = true;
  setTimeout(async () => {
    try {
      await translateMissing(pool, 10);
    } catch (e) {
      console.error("[titleTranslate]", e?.message || e);
    } finally {
      last = Date.now();
      running = false;
      if (again) {
        again = false;
        schedule(pool);
      }
    }
  }, wait + 1500); // kurz warten, bis Upload/Lookup den Titel gespeichert haben
}

function afterWriteMiddleware(req, res, next) {
  if (!["POST", "PATCH", "PUT"].includes(req.method)) return next();
  res.on("finish", () => {
    if (res.statusCode >= 200 && res.statusCode < 300) schedule(req.app.get("pgPool"));
  });
  return next();
}

// Live-Ansicht (Englisch): einzelne Texte sofort übersetzen – Titel, Untertitel, Geschichte.
// Ergebnis im Speicher zwischengespeichert, damit das Polling DeepL nicht wiederholt anfragt.
const cache = new Map(); // text -> { text, lang }
async function toEnglish(text, { timeoutMs = 4000 } = {}) {
  const src = String(text || "").trim();
  if (!src || !KEY()) return null;
  if (cache.has(src)) return cache.get(src);
  try {
    const res = await Promise.race([
      deeplTranslate([src]),
      new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), timeoutMs)),
    ]);
    const t = res?.[0];
    if (!t?.text) return null;
    const out = { text: t.text.trim(), lang: t.lang };
    if (cache.size > 1000) cache.delete(cache.keys().next().value);
    cache.set(src, out);
    return out;
  } catch (e) {
    console.error("[titleTranslate] live", e?.message || e);
    return null;
  }
}

/** Englischen Titel eines Buchs sofort holen und (automatisch markiert) speichern. */
async function titleForLive(pool, id, title) {
  const t = await toEnglish(title);
  if (!t) return null;
  const english = t.lang === "EN";
  const out = { title: english ? String(title).trim() : t.text, kind: english ? "original" : "free" };
  save(pool, id, out.title, out.kind, `${AUTO}${String(title).trim()}`).catch(() => {});
  return out;
}

module.exports = { translateMissing, afterWriteMiddleware, toEnglish, titleForLive };

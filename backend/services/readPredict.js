// KI-Prognose fürs Live: "Will I read it?" – Behalten (READ IT) oder Müll (TRASH IT)?
//
// Lernt nur aus den Entscheidungen seit 2026 (Behalten = in_progress/finished, Müll = abandoned),
// weil sich der Geschmack geändert hat: frühere Lieblingsautoren fliegen heute oft raus.
// Die alte Lesegeschichte (vor 2026) fließt nicht in die Zahl ein, nur in den Hinweis "Ex-favourite".
//
// Verfahren: Log-Odds um die Grundrate, je Merkmal (Autor, Genre, Roman/Sachbuch, Verlag, Sprache,
// Seitenzahl) eine geglättete Rate. Nachgerechnet an 3.085 Büchern (ohne das Buch selbst):
// 62 % richtig gegenüber 53 % beim Raten; bei sicheren Prognosen (>= 65 %) 78–87 %.
//
// Die Prognose wird beim ersten Aufruf eingefroren (books.raw.aiPrediction) und danach nie neu
// berechnet – so kann später niemand behaupten, die KI hätte nachträglich geschummelt.

const SINCE = "2026-01-01";
const CACHE_MS = 10 * 60_000;

// Merkmal, Gewicht, Glättung (Anzahl "Pseudo-Bücher" mit der Grundrate)
const FEATURES = [
  ["author", 1.0, 8],
  ["genre", 0.8, 20],
  ["fiction", 0.6, 30],
  ["publisher", 0.5, 20],
  ["language", 0.6, 20],
  ["pages", 0.4, 40],
];

let cache = null; // { at, base, n, tot: Map, pos: Map, hist: Map(authorId -> {fin, ab}) }

function pagesBucket(p) {
  const n = Number(p);
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 150) return "<150";
  if (n < 250) return "150-249";
  if (n < 400) return "250-399";
  if (n < 600) return "400-599";
  return "600+";
}

function featureValues(r) {
  return {
    author: r.author_id || null,
    genre: r.genre ? String(r.genre).trim().toLowerCase() : null,
    fiction: r.genre_id != null ? String(r.genre_id) : null,
    publisher: r.publisher_id || null,
    language: r.language ? String(r.language).toLowerCase() : null,
    pages: pagesBucket(r.pages),
  };
}

async function loadStats(pool) {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache;
  const { rows } = await pool.query(
    `SELECT b.id::text AS id, b.reading_status::text AS st, b.author_id::text AS author_id,
            b.publisher_id::text AS publisher_id, NULLIF(b.genre, '') AS genre, b.genre_id,
            b.language, b.pages
       FROM public.books b
      WHERE b.reading_status::text IN ('finished', 'in_progress', 'abandoned')
        AND COALESCE(b.registered_at, b.added_at) >= $1::timestamptz`,
    [SINCE]
  );
  const tot = new Map();
  const pos = new Map();
  const byId = new Map();
  let kept = 0;
  for (const r of rows) {
    const y = r.st === "abandoned" ? 0 : 1;
    kept += y;
    const fv = featureValues(r);
    byId.set(r.id, { y, fv });
    for (const [f] of FEATURES) {
      const v = fv[f];
      if (!v) continue;
      const k = `${f}:${v}`;
      tot.set(k, (tot.get(k) || 0) + 1);
      pos.set(k, (pos.get(k) || 0) + y);
    }
  }
  // Alte Lesegeschichte je Autor (nur für den Hinweis "Ex-favourite")
  const { rows: h } = await pool.query(
    `SELECT b.author_id::text AS author_id,
            count(*) FILTER (WHERE b.reading_status::text = 'finished')::int AS fin,
            count(*) FILTER (WHERE b.reading_status::text = 'abandoned')::int AS ab
       FROM public.books b
      WHERE b.author_id IS NOT NULL
        AND COALESCE(b.registered_at, b.added_at) < $1::timestamptz
      GROUP BY 1`,
    [SINCE]
  );
  const hist = new Map(h.map((r) => [r.author_id, { fin: r.fin, ab: r.ab }]));
  const n = rows.length;
  const base = n ? Math.min(0.9, Math.max(0.1, kept / n)) : 0.5;
  cache = { at: Date.now(), base, n, tot, pos, byId, hist };
  return cache;
}

const logit = (p) => Math.log(p / (1 - p));
const pct = (x) => `${Math.round(x * 100)} %`;

const LANG_NAMES = { de: "German", en: "English", fr: "French", es: "Spanish", it: "Italian" };

async function compute(pool, bookId) {
  const s = await loadStats(pool);
  const { rows } = await pool.query(
    `SELECT b.id::text AS id, b.author_id::text AS author_id, b.publisher_id::text AS publisher_id,
            NULLIF(b.genre, '') AS genre, b.genre_id, b.language, b.pages,
            (SELECT a.name_display FROM public.authors a WHERE a.id = b.author_id) AS author_name,
            (SELECT p.name_display FROM public.publishers p WHERE p.id = b.publisher_id) AS publisher_name,
            (SELECT g.genre_display FROM public.genres g WHERE g.id = b.genre_id) AS fiction_name
       FROM public.books b WHERE b.id = $1::uuid`,
    [bookId]
  );
  const b = rows[0];
  if (!b) return null;
  const fv = featureValues(b);
  const self = s.byId.get(b.id); // das Buch selbst zählt nicht mit
  let z = logit(s.base);
  const parts = [];
  for (const [f, w, m] of FEATURES) {
    const v = fv[f];
    if (!v) continue;
    const key = `${f}:${v}`;
    let n = s.tot.get(key) || 0;
    let k = s.pos.get(key) || 0;
    if (self && self.fv[f] === v) {
      n -= 1;
      k -= self.y;
    }
    if (n <= 0) continue;
    const rate = (k + m * s.base) / (n + m);
    const d = w * (logit(rate) - logit(s.base));
    z += d;
    parts.push({ f, n, k, d, rawRate: k / n });
  }
  const pKeep = Math.min(0.97, Math.max(0.03, 1 / (1 + Math.exp(-z))));
  const verdict = pKeep >= 0.5 ? "READ IT" : "TRASH IT";
  const sure = Math.abs(pKeep - 0.5);
  const confidence = sure > 0.15 ? "confident" : sure > 0.07 ? "leaning" : "coin flip";

  // Gründe auf Englisch, die wichtigsten zuerst; der Autor kommt immer dazu
  const reasons = [];
  const author = b.author_name || "this author";
  const a = parts.find((p) => p.f === "author");
  const h = b.author_id ? s.hist.get(b.author_id) : null;
  const histN = h ? h.fin + h.ab : 0;
  const exFav = h && h.fin >= 5 && h.fin / histN >= 0.7 && a && a.n >= 2 && a.rawRate <= 0.4;
  if (exFav) {
    reasons.push(`Ex-favourite! ${h.fin} ${author} books finished in the past …`);
    reasons.push(`… but ${a.n - a.k} of ${a.n} trashed since 2026`);
  } else if (a) {
    reasons.push(`Kept ${a.k} of ${a.n} books by ${author} since 2026`);
  } else if (h && h.fin >= 3) {
    reasons.push(`${h.fin} ${author} books finished in the past – none since 2026`);
  } else if (b.author_id) {
    reasons.push(`First ${author} book since 2026 – no track record`);
  }
  const label = {
    genre: () => (b.genre ? `${b.genre}` : "This genre"),
    fiction: () => b.fiction_name || "This kind of book",
    publisher: () => (b.publisher_name ? `${b.publisher_name} books` : "This publisher"),
    language: () => `${LANG_NAMES[fv.language] || String(fv.language).toUpperCase()} books`,
    pages: () => `${fv.pages} pages`,
  };
  const others = parts
    .filter((p) => p.f !== "author" && Math.abs(p.d) >= 0.05)
    .sort((x, y) => Math.abs(y.d) - Math.abs(x.d))
    .slice(0, exFav ? 1 : 2);
  for (const p of others) reasons.push(`${label[p.f]()}: ${pct(p.rawRate)} kept (${p.n} books)`);

  return {
    pKeep: Math.round(pKeep * 1000) / 1000,
    verdict,
    percent: Math.round((pKeep >= 0.5 ? pKeep : 1 - pKeep) * 100),
    confidence,
    reasons: reasons.slice(0, 3),
    learnedFrom: s.n,
    frozenAt: new Date().toISOString(),
    model: "v1",
  };
}

// Eingefrorene Prognose holen oder einmalig berechnen und speichern
async function getOrFreeze(pool, bookId) {
  const { rows } = await pool.query(
    `SELECT raw->'aiPrediction' AS p FROM public.books WHERE id = $1::uuid`,
    [bookId]
  );
  if (!rows[0]) return null;
  if (rows[0].p) return rows[0].p;
  const p = await compute(pool, bookId);
  if (!p) return null;
  await pool.query(
    `UPDATE public.books
        SET raw = jsonb_set(COALESCE(raw, '{}'::jsonb), '{aiPrediction}', $2::jsonb, true)
      WHERE id = $1::uuid AND NOT (COALESCE(raw, '{}'::jsonb) ? 'aiPrediction')`,
    [bookId, JSON.stringify(p)]
  );
  const { rows: again } = await pool.query(
    `SELECT raw->'aiPrediction' AS p FROM public.books WHERE id = $1::uuid`,
    [bookId]
  );
  return again[0]?.p || p;
}

module.exports = { compute, getOrFreeze, loadStats, _pagesBucket: pagesBucket };

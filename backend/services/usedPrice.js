// backend/services/usedPrice.js
//
// Online-Gebrauchtpreis je Buch: Median der gebrauchten Sofort-Kaufen-Angebote auf eBay.de,
// gesucht über die ISBN (eBay Browse API). Für den Dreier-Vergleich im Live:
//   New (Neupreis) · Online used (dieser Wert) · Paid (Flohmarkt)
//
// Wichtig: Das sind ANGEBOTSPREISE (ohne Versand), keine tatsächlich erzielten Verkaufspreise.
// Gespeichert in books.used_price_median / used_price_count / used_price_checked_at
// (Migration V20261224_01). Angezeigt wird der Wert erst ab MIN_OFFERS Angeboten.
//
// Ausgelöst nach erfolgreichen Schreibzugriffen auf Bücher (wie die Titel-Übersetzung),
// gedrosselt und im Hintergrund. Bestand: scripts/fetch-used-prices.js.
// Erneute Abfrage frühestens nach REFRESH_DAYS Tagen.
//
// Ohne EBAY_CLIENT_ID / EBAY_CLIENT_SECRET passiert nichts.

const CLIENT_ID = () => String(process.env.EBAY_CLIENT_ID || "").trim();
const CLIENT_SECRET = () => String(process.env.EBAY_CLIENT_SECRET || "").trim();
const API = () => process.env.EBAY_API_BASE || "https://api.ebay.com";
const MARKETPLACE = () => process.env.EBAY_MARKETPLACE || "EBAY_DE";

const MIN_OFFERS = 3;
const REFRESH_DAYS = 60;

let token = null;
let tokenUntil = 0;

async function getToken() {
  if (token && Date.now() < tokenUntil - 60_000) return token;
  const basic = Buffer.from(`${CLIENT_ID()}:${CLIENT_SECRET()}`).toString("base64");
  const res = await fetch(`${API()}/identity/v1/oauth2/token`, {
    method: "POST",
    headers: { Authorization: `Basic ${basic}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=client_credentials&scope=" + encodeURIComponent("https://api.ebay.com/oauth/api_scope"),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`eBay OAuth ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  token = data.access_token;
  tokenUntil = Date.now() + Number(data.expires_in || 7200) * 1000;
  return token;
}

function median(nums) {
  const a = nums.filter((n) => Number.isFinite(n) && n > 0).sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  const m = a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
  return Math.round(m * 100) / 100;
}

/** Gebrauchte Angebote zu einer ISBN auf eBay.de → { median, count } */
async function lookupUsed(isbn) {
  const q = String(isbn || "").replace(/[^0-9Xx]/g, "");
  if (!q) return { median: null, count: 0 };
  const params = new URLSearchParams({
    q,
    limit: "50",
    filter: "conditions:{USED},buyingOptions:{FIXED_PRICE},priceCurrency:EUR",
  });
  const res = await fetch(`${API()}/buy/browse/v1/item_summary/search?${params}`, {
    headers: {
      Authorization: `Bearer ${await getToken()}`,
      "X-EBAY-C-MARKETPLACE-ID": MARKETPLACE(),
      Accept: "application/json",
    },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 401) token = null;
  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`eBay Browse ${res.status}: ${t.slice(0, 200)}`);
  }
  const data = await res.json();
  const prices = (data.itemSummaries || [])
    .filter((it) => String(it?.price?.currency || "EUR") === "EUR")
    .map((it) => Number(it?.price?.value));
  return { median: median(prices), count: prices.filter((n) => Number.isFinite(n) && n > 0).length };
}

// Bücher mit ISBN, die noch nie oder vor über REFRESH_DAYS Tagen abgefragt wurden.
// Lesestapel und fürs Live vorbereitete Bücher zuerst.
async function findTodo(pool, limit) {
  const { rows } = await pool.query(
    `
    SELECT b.id::text AS id,
           COALESCE(NULLIF(to_jsonb(b)->>'isbn13', ''), NULLIF(to_jsonb(b)->>'isbn10', '')) AS isbn
    FROM public.books b
    WHERE COALESCE(NULLIF(to_jsonb(b)->>'isbn13', ''), NULLIF(to_jsonb(b)->>'isbn10', '')) IS NOT NULL
      AND b.reading_status::text IN ('in_stock', 'in_progress')
      AND (b.used_price_checked_at IS NULL OR b.used_price_checked_at < now() - ($2 || ' days')::interval)
    ORDER BY (b.reading_status::text = 'in_progress') DESC,
             (to_jsonb(b)->>'live_ready_at' IS NOT NULL) DESC,
             b.updated_at DESC NULLS LAST
    LIMIT $1
    `,
    [limit, String(REFRESH_DAYS)]
  );
  return rows;
}

/** Fragt bis zu `limit` Bücher ab. Gibt { done, found, total, enabled } zurück. */
async function fetchMissing(pool, limit = 20) {
  if (!CLIENT_ID() || !CLIENT_SECRET()) return { done: 0, found: 0, total: 0, enabled: false };
  const todo = await findTodo(pool, limit);
  let done = 0;
  let found = 0;
  for (const r of todo) {
    const { median: m, count } = await lookupUsed(r.isbn);
    await pool.query(
      `UPDATE public.books
          SET used_price_median = $2, used_price_count = $3, used_price_checked_at = now()
        WHERE id = $1::uuid`,
      [r.id, m, count]
    );
    done++;
    if (count >= MIN_OFFERS) found++;
    await new Promise((ok) => setTimeout(ok, 250)); // eBay nicht fluten
  }
  return { done, found, total: todo.length, enabled: true };
}

// Nach erfolgreichen Schreibzugriffen im Hintergrund nachziehen (gedrosselt, nie blockierend)
let running = false;
let again = false;
let last = 0;
function schedule(pool) {
  if (!pool || !CLIENT_ID() || !CLIENT_SECRET()) return;
  if (running) {
    again = true;
    return;
  }
  const wait = Math.max(0, 10000 - (Date.now() - last));
  running = true;
  setTimeout(async () => {
    try {
      await fetchMissing(pool, 5);
    } catch (e) {
      console.error("[usedPrice]", e?.message || e);
    } finally {
      last = Date.now();
      running = false;
      if (again) {
        again = false;
        schedule(pool);
      }
    }
  }, wait + 2000);
}

function afterWriteMiddleware(req, res, next) {
  if (!["POST", "PATCH", "PUT"].includes(req.method)) return next();
  res.on("finish", () => {
    if (res.statusCode >= 200 && res.statusCode < 300) schedule(req.app.get("pgPool"));
  });
  return next();
}

module.exports = { lookupUsed, fetchMissing, afterWriteMiddleware, median, MIN_OFFERS };

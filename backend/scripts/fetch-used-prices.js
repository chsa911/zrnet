// Einmalig bzw. bei Bedarf: Online-Gebrauchtpreise (eBay.de) für bestehende Bücher holen.
//   docker compose exec api node scripts/fetch-used-prices.js [maxBooks]
// Lesestapel und Live-Bücher zuerst. Bücher, die in den letzten 60 Tagen abgefragt wurden,
// werden übersprungen. Braucht EBAY_CLIENT_ID und EBAY_CLIENT_SECRET in der .env.
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env"), quiet: true });
const { Pool } = require("pg");
const { fetchMissing, MIN_OFFERS } = require("../services/usedPrice");

(async () => {
  const max = Math.max(1, Number(process.argv[2]) || 500);
  if (!process.env.EBAY_CLIENT_ID || !process.env.EBAY_CLIENT_SECRET) {
    console.error("EBAY_CLIENT_ID / EBAY_CLIENT_SECRET fehlen in der .env – nichts zu tun.");
    process.exitCode = 1;
    return;
  }
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL fehlt (.env)");
  const local = /@(localhost|127\.0\.0\.1)|host=\//.test(process.env.DATABASE_URL);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false } });
  let total = 0;
  let found = 0;
  try {
    while (total < max) {
      const r = await fetchMissing(pool, Math.min(25, max - total));
      total += r.done;
      found += r.found;
      console.log(`abgefragt: ${total} · mit mindestens ${MIN_OFFERS} Angeboten: ${found}`);
      if (r.done === 0) break;
    }
  } catch (e) {
    console.error("Fehler:", e?.message || e);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();

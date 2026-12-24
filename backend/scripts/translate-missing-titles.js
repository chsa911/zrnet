// Einmalig bzw. bei Bedarf: englische Titel für alle bestehenden Bücher erzeugen.
//   docker compose exec api node scripts/translate-missing-titles.js [maxBooks]
// Lesestapel (in_progress) zuerst. Gepflegte Übersetzungen bleiben unangetastet.
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env"), quiet: true });
const { Pool } = require("pg");
const { translateMissing } = require("../services/titleTranslate");

(async () => {
  const max = Math.max(1, Number(process.argv[2]) || 5000);
  if (!process.env.DEEPL_API_KEY) console.warn("Hinweis: DEEPL_API_KEY fehlt – nur englischsprachige Bücher werden eingetragen.");
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL fehlt (.env)");
  const local = /@(localhost|127\.0\.0\.1)|host=\//.test(process.env.DATABASE_URL);
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false } });
  let total = 0;
  try {
    while (total < max) {
      const r = await translateMissing(pool, Math.min(100, max - total));
      total += r.done;
      console.log(`übersetzt: ${r.done} (gesamt ${total})`);
      if (r.done === 0 || r.total === 0) break;
    }
  } catch (e) {
    console.error("Fehler:", e?.message || e);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
})();

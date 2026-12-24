// Vorschläge für den automatischen Cover-Zuschnitt erzeugen (aktive Cover bleiben unverändert).
//   docker compose exec api node scripts/autocrop-covers.js [in_progress|in_stock|all] [max]
// Danach in der Prüfgalerie (/admin/cover-review) bestätigen oder korrigieren.
const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env"), quiet: true });
const { Pool } = require("pg");
const coverCrop = require("../services/coverCrop");

(async () => {
  const scope = ["in_progress", "in_stock", "all"].includes(process.argv[2]) ? process.argv[2] : "in_progress";
  const max = Math.max(1, Number(process.argv[3]) || 100000);
  const local = /@(localhost|127\.0\.0\.1)|host=\//.test(process.env.DATABASE_URL || "");
  const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false } });
  try {
    const { rows } = await pool.query(
      `SELECT id::text AS id FROM public.books
       WHERE ($1 = 'all' AND reading_status::text IN ('in_progress','in_stock')) OR reading_status::text = $1
       ORDER BY updated_at DESC NULLS LAST`,
      [scope]
    );
    let n = 0, skip = 0, fail = 0;
    for (const r of rows) {
      if (n >= max) break;
      const st = coverCrop.info(r.id);
      if (!st.raw || st.state) { skip++; continue; }
      try {
        const p = await coverCrop.propose(r.id);
        n++;
        if (n % 10 === 0) console.log(`${n} Vorschläge … (zuletzt Sicherheit ${p?.conf})`);
      } catch (e) {
        fail++;
        console.warn(`Fehler bei ${r.id}: ${e?.message || e}`);
      }
    }
    console.log(`Fertig: ${n} neue Vorschläge, ${skip} übersprungen (kein Foto oder schon vorhanden), ${fail} Fehler.`);
  } finally {
    await pool.end();
  }
})();

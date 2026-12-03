// backend/jobs/enrichNewAuthors.js
//
// Gleicht neu angelegte Autoren automatisch mit Wikidata ab und trägt bei
// sicheren Treffern Wikidata-ID, Geburts-/Todesdatum, Geburtsort, Nationalität
// und Geschlecht ein – nur in leere Felder.
//
//   - täglich um 04:15 Europe/Berlin (kurz vor warmPublicCache, die Neon-DB ist
//     dann ohnehin wach)
//   - je Lauf höchstens MAX_PER_RUN Autoren, angelegt in den letzten 60 Tagen,
//     noch ohne wikidata_id, zuletzt vor mehr als 14 Tagen (oder nie) geprüft
//
// Sicher = über die ISBN eines Buchs (DNB nennt die GND-Nummer des Autors),
// Buchtitel bei Wikidata gefunden, oder einziger Mensch mit diesem Namen und
// Schriftsteller (siehe services/wikidataAuthors.js). Alles andere landet mit
// Vorschlag in public.author_wikidata_checks und wird nicht eingetragen.
//
// Abschalten: AUTHOR_WIKIDATA_JOB=off in .env

const cron = require("node-cron");
const wd = require("../services/wikidataAuthors");

const MAX_PER_RUN = Number(process.env.AUTHOR_WIKIDATA_MAX_PER_RUN || 40);
const RECHECK_DAYS = 14;
const LOOKBACK_DAYS = 60;
const CODES_TTL_MS = 7 * 24 * 60 * 60 * 1000;

let running = false;
let codeMap = null;
let codeMapAt = 0;

async function tableReady(pool) {
  const r = await pool.query(`SELECT to_regclass('public.author_wikidata_checks') IS NOT NULL AS ok`);
  return r.rows[0]?.ok === true;
}

async function saveCheck(pool, authorId, status, r) {
  await pool.query(
    `
    INSERT INTO public.author_wikidata_checks (author_id, checked_at, status, suggested_qid, candidates, note)
    VALUES ($1::uuid, now(), $2, $3, $4::text[], $5)
    ON CONFLICT (author_id) DO UPDATE SET
      checked_at = now(), status = EXCLUDED.status, suggested_qid = EXCLUDED.suggested_qid,
      candidates = EXCLUDED.candidates, note = EXCLUDED.note
    `,
    [authorId, status, r?.qid || null, (r?.candidates || []).slice(0, 10), r?.note || null]
  );
}

async function runOnce(pool) {
  if (running) return null;
  running = true;
  const t0 = Date.now();
  const tally = {};
  try {
    if (!(await tableReady(pool))) {
      console.warn("[enrichNewAuthors] Tabelle author_wikidata_checks fehlt (Migration V20261129_06) – übersprungen");
      return null;
    }

    const { rows } = await pool.query(
      `
      SELECT a.id::text AS id
      FROM public.authors a
      LEFT JOIN public.author_wikidata_checks c ON c.author_id = a.id
      WHERE a.wikidata_id IS NULL
        AND a.author_kind = 'person'
        AND a.created_at >= now() - ($1::int * interval '1 day')
        AND (c.author_id IS NULL
             OR (c.status <> 'uebernommen' AND c.checked_at < now() - ($2::int * interval '1 day')))
      ORDER BY a.created_at DESC
      LIMIT $3
      `,
      [LOOKBACK_DAYS, RECHECK_DAYS, MAX_PER_RUN]
    );
    if (!rows.length) return { checked: 0 };

    if (!codeMap || Date.now() - codeMapAt > CODES_TTL_MS) {
      codeMap = await wd.learnCountryCodes(pool);
      codeMapAt = Date.now();
    }
    const cols = await wd.authorColumns(pool);
    const authors = await wd.loadUnlinkedAuthors(pool, { ids: rows.map((r) => r.id) });

    for (const a of authors) {
      let r;
      try {
        r = await wd.matchAuthor(a, codeMap);
      } catch (e) {
        r = { status: "fehler", candidates: [], note: String(e?.message || e) };
      }
      let status = r.status;
      if (wd.SAFE_STATUSES.has(status)) {
        const qid = r.data?.wikidata_id;
        const gnd = r.data?.gnd_id;
        const owner =
          (qid && (await wd.qidOwners(pool, [qid])).get(qid)) ||
          (gnd && (await wd.gndOwners(pool, [gnd], cols)).get(gnd)) ||
          null;
        if (owner && owner.id !== a.id) {
          status = "dublette";
          r.note = `${qid ? "Wikidata-ID" : "GND-Nummer"} gehört schon zu „${owner.name_display}“ (${owner.id})`;
        } else {
          const { sql, params } = wd.buildUpdate(a.id, r.data, cols);
          const upd = await pool.query(sql, params);
          status = upd.rowCount ? "uebernommen" : "dublette";
        }
      }
      await saveCheck(pool, a.id, status, r);
      tally[status] = (tally[status] || 0) + 1;
    }

    const secs = Math.round((Date.now() - t0) / 1000);
    console.log(`[enrichNewAuthors] ${authors.length} Autoren geprüft in ${secs}s: ${JSON.stringify(tally)}`);
    return { checked: authors.length, tally, secs };
  } finally {
    running = false;
  }
}

function start({ pool }) {
  if (String(process.env.AUTHOR_WIKIDATA_JOB || "").toLowerCase() === "off") {
    console.log("🔕 enrichNewAuthors: abgeschaltet (AUTHOR_WIKIDATA_JOB=off)");
    return null;
  }
  const run = () =>
    runOnce(pool).catch((e) => console.error("[enrichNewAuthors] run failed:", e?.message || e));
  const task = cron.schedule("15 4 * * *", run, { timezone: "Europe/Berlin" });
  console.log("📚 enrichNewAuthors: daily 04:15 Europe/Berlin");
  return { task, runOnce: () => runOnce(pool) };
}

module.exports = { start, runOnce };

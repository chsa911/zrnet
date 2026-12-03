// backend/scripts/enrichAuthorsWikidata.js
//
// Autoren ohne Wikidata-Verknüpfung abgleichen und Lebensdaten, Geburtsort,
// Nationalität und Geschlecht nachtragen.
//
// Zuordnung, in dieser Reihenfolge:
//   1. über die ISBN eines Buchs: die Deutsche Nationalbibliothek nennt die
//      GND-Nummer des Autors, damit ist er eindeutig. Wikidata-Eintrag über die
//      GND-Nummer; gibt es keinen, kommen die Daten direkt aus der GND.
//   2. sonst über den Namen bei Wikidata (nur sichere Fälle, Rest -> Prüfliste)
//
// Ändert NICHTS direkt in der Datenbank. Erzeugt:
//   - ein Prüf-SQL (sichere Treffer)  -> in DBeaver ansehen und ausführen
//   - eine CSV-Prüfliste (unsichere Fälle mit Vorschlag)
//
// Aufruf (im Projektordner, liest DATABASE_URL aus .env):
//   node backend/scripts/enrichAuthorsWikidata.js                     Autoren seit 22.05.2026
//   node backend/scripts/enrichAuthorsWikidata.js --limit 30          Testlauf
//   node backend/scripts/enrichAuthorsWikidata.js --all               alle unverknüpften Autoren
//   node backend/scripts/enrichAuthorsWikidata.js --since 2026-10-01
//   Optionen: --out-sql datei.sql  --out-csv datei.csv  --relearn (Länder-Kürzel neu lernen)
//             --fresh (Cache ignorieren, alles neu abfragen)
//
// Prüfliste übernehmen:
//   In der CSV in Spalte "uebernehmen" eintragen:  ja  = Vorschlag übernehmen
//                                                  Q123456 = diesen Wikidata-Eintrag nehmen
//   (Excel: speichern als "CSV UTF-8"), dann:
//   node backend/scripts/enrichAuthorsWikidata.js --apply-csv autoren_wikidata_pruefen.csv
//   -> erzeugt autoren_wikidata_nachtrag_geprueft.sql
//
// Abgebrochene Läufe setzen dank Cache fort (backend/scripts/.cache/wikidata_authors.json).
// Im SQL wird nur ergänzt, was leer ist; vorhandene Werte bleiben unverändert.
// Es endet mit ROLLBACK (Probelauf). Für den echten Lauf ROLLBACK durch COMMIT ersetzen.

const path = require("path");
const fs = require("fs");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env"), quiet: true });
const { Pool } = require("pg");
const wd = require("../services/wikidataAuthors");

const args = process.argv.slice(2);
const arg = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? (args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : true) : def;
};

const ALL = arg("--all", false) === true;
const SINCE = ALL ? null : arg("--since", "2026-05-22");
const LIMIT = arg("--limit", null);
const APPLY_CSV = arg("--apply-csv", null);
const OUT_SQL = path.resolve(
  process.cwd(),
  arg("--out-sql", APPLY_CSV ? "autoren_wikidata_nachtrag_geprueft.sql" : "autoren_wikidata_nachtrag.sql")
);
const OUT_CSV = path.resolve(process.cwd(), arg("--out-csv", "autoren_wikidata_pruefen.csv"));
const CACHE_DIR = path.join(__dirname, ".cache");
const CACHE_FILE = path.join(CACHE_DIR, "wikidata_authors.json");
const CODES_FILE = path.join(CACHE_DIR, "wikidata_country_codes.json");
const CACHE_VERSION = 4; // Cache-Einträge älterer Skriptversionen werden neu abgefragt

const STATUS_DE = {
  ueber_isbn: "sicher (über ISBN: DNB-Autorennummer = Wikidata)",
  ueber_isbn_gnd: "sicher (über ISBN, nicht in Wikidata – Daten aus der GND)",
  ueber_buchtitel: "sicher (Buchtitel bei Wikidata gefunden)",
  eindeutig: "sicher (einziger Mensch mit diesem Namen, Schriftsteller)",
  einziger_mensch: "Vorschlag – einziger Mensch mit diesem Namen, aber nicht als Schriftsteller eingetragen",
  wahrscheinlich: "Vorschlag – einziger Schriftsteller, es gibt Namensvettern",
  mehrdeutig: "Vorschlag – mehrere Schriftsteller, der bekannteste",
  kein_schriftsteller: "mehrere Personen mit diesem Namen, keine als Schriftsteller eingetragen",
  kein_treffer: "nicht gefunden",
  dublette: "Wikidata-/GND-Eintrag gehört schon einem anderen Autor – vermutlich Dublette",
  doppelt_im_lauf: "gleicher Eintrag wie ein anderer Autor in diesem Lauf",
  fehler: "Abfrage fehlgeschlagen – Skript erneut starten",
};

const readJson = (f, def) => {
  try {
    return JSON.parse(fs.readFileSync(f, "utf8"));
  } catch {
    return def;
  }
};
const writeJson = (f, v) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(v, null, 1));
};
const sqlLit = (v) => (v == null ? "NULL" : `'${String(v).replace(/'/g, "''")}'`);
const csvCell = (v) => {
  const s = v == null ? "" : String(v);
  return /[";\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const nameOf = (a) => a.name_display || [a.first_name, a.last_name].filter(Boolean).join(" ") || a.id;

function parseCsv(text) {
  const t = text.replace(/^﻿/, "");
  const firstLine = t.split(/\r?\n/, 1)[0];
  const delim = (firstLine.match(/;/g) || []).length >= (firstLine.match(/,/g) || []).length ? ";" : ",";
  const rows = [];
  let row = [];
  let cell = "";
  let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  const head = rows.shift() || [];
  return rows
    .filter((r) => r.some((x) => x.trim()))
    .map((r) => Object.fromEntries(head.map((h, i) => [h.trim(), (r[i] || "").trim()])));
}

function makePool() {
  if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL fehlt (.env)");
  const local = /@(localhost|127\.0\.0\.1)|host=\//.test(process.env.DATABASE_URL);
  return new Pool({ connectionString: process.env.DATABASE_URL, ssl: local ? false : { rejectUnauthorized: false } });
}

async function loadCodeMap(pool) {
  let codeMap = arg("--relearn", false) ? null : readJson(CODES_FILE, null);
  if (!codeMap) {
    console.log("Lerne Länder-Kürzel aus den bereits verknüpften Autoren …");
    codeMap = await wd.learnCountryCodes(pool);
    writeJson(CODES_FILE, codeMap);
  }
  console.log(`${Object.keys(codeMap).length} Länder mit Kürzel bekannt.`);
  return codeMap;
}

// Dubletten-Prüfung für sichere Treffer: Eintrag schon vergeben oder in diesem Lauf mehrfach
async function markDuplicates(pool, cols, results, safeSet) {
  const safe = results.filter((r) => safeSet.has(r.status));
  const keyOf = (r) => r.data?.wikidata_id || `gnd:${r.data?.gnd_id}`;
  const qOwners = await wd.qidOwners(pool, safe.map((r) => r.data?.wikidata_id).filter(Boolean));
  const gOwners = await wd.gndOwners(pool, safe.map((r) => r.data?.gnd_id).filter(Boolean), cols);
  const seen = new Map();
  for (const r of safe) seen.set(keyOf(r), (seen.get(keyOf(r)) || 0) + 1);
  for (const r of safe) {
    const owner = qOwners.get(r.data?.wikidata_id) || gOwners.get(r.data?.gnd_id);
    if (owner && owner.id !== r.author.id) {
      r.status = "dublette";
      r.note = `gehört schon zu „${owner.name_display}“ (${owner.id})`;
    } else if (seen.get(keyOf(r)) > 1) {
      r.status = "doppelt_im_lauf";
    }
  }
}

function writeSql(file, accepted, total, cols, title) {
  const L = [
    `-- ${title} – erzeugt ${new Date().toLocaleString("de-DE")}`,
    `-- ${accepted.length} Autoren von ${total}.`,
    "-- Es werden nur LEERE Felder ergänzt (Wikidata-ID, GND-Nummer, Geburts-/Todesdatum mit",
    "-- Genauigkeit, Geburtsort, Nationalität, Geschlecht). Vorhandene Werte bleiben unverändert.",
    "-- Eine Zeile passt nicht? Die UPDATE-Zeile darunter einfach löschen.",
    "-- Endet mit ROLLBACK (Probelauf). Für den echten Lauf ROLLBACK durch COMMIT ersetzen.",
    "",
    "BEGIN;",
    "",
  ];
  for (const r of accepted) {
    const d = r.data;
    const info = [
      d.birth ? `*${d.birth.date}${d.birth.precision !== "day" ? ` (${d.birth.precision})` : ""}` : "",
      d.death ? `†${d.death.date}` : "",
      d.place_of_birth || "",
      d.author_nationality || "",
      d.male_female || "",
    ].filter(Boolean).join(" · ");
    const ref = [
      d.wikidata_id ? `${d.wikidata_id} https://www.wikidata.org/wiki/${d.wikidata_id}` : "",
      d.gnd_id ? `GND ${d.gnd_id} https://d-nb.info/gnd/${d.gnd_id}` : "",
    ].filter(Boolean).join(" · ");
    L.push(`-- ${nameOf(r.author)} -> ${ref} [${r.status}] ${info}${r.note ? ` | ${r.note}` : ""}`);
    const { sql, params } = wd.buildUpdate(r.author.id, d, cols);
    L.push(sql.replace(/\$(\d+)/g, (_, i) => sqlLit(params[Number(i) - 1])).replace(/\s+/g, " ") + ";");
    L.push("");
  }
  L.push(
    "SELECT count(*) FILTER (WHERE wikidata_id IS NOT NULL) AS mit_wikidata,",
    `       count(*) FILTER (WHERE ${cols.has("gnd_id") ? "gnd_id IS NOT NULL" : "false"}) AS mit_gnd`,
    "FROM public.authors;",
    "",
    "-- Probelauf: nichts wird gespeichert. Für den echten Lauf durch COMMIT; ersetzen.",
    "ROLLBACK;",
    ""
  );
  fs.writeFileSync(file, L.join("\n"));
}

async function runMatch(pool) {
  const cols = await wd.authorColumns(pool);
  if (!cols.has("gnd_id")) {
    console.log("Hinweis: Spalte authors.gnd_id fehlt (Migration V20261129_07) – GND-Nummern werden nicht gespeichert.");
  }
  const codeMap = await loadCodeMap(pool);

  const authors = await wd.loadUnlinkedAuthors(pool, { since: SINCE, limit: LIMIT });
  const withIsbn = authors.filter((a) => (a.isbns || []).length).length;
  console.log(
    `${authors.length} Autoren ohne Wikidata-Verknüpfung${SINCE ? ` (angelegt seit ${SINCE})` : ""}, ${withIsbn} davon mit ISBN.`
  );

  const cache = arg("--fresh", false) ? {} : readJson(CACHE_FILE, {});
  const results = [];
  let n = 0;
  for (const a of authors) {
    n++;
    let r = cache[a.id];
    // neu abfragen: noch nie geprüft, Fehler, oder unsicheres Ergebnis einer älteren Version.
    // Sichere Treffer ab Version 3 bleiben aus dem Cache (spart Zeit).
    const keep = r && r.status !== "fehler" && (r.v === CACHE_VERSION || (r.v >= 3 && wd.SAFE_STATUSES.has(r.status)));
    if (!keep) {
      try {
        r = await wd.matchAuthor(a, codeMap);
      } catch (e) {
        r = { status: "fehler", candidates: [], note: String(e?.message || e) };
      }
      r.v = CACHE_VERSION;
      cache[a.id] = r;
      if (n % 10 === 0) writeJson(CACHE_FILE, cache);
    }
    results.push({ author: a, ...r });
    process.stdout.write(`\r${n}/${authors.length}  ${nameOf(a).slice(0, 40).padEnd(40)}  ${r.status.padEnd(20)}`);
  }
  writeJson(CACHE_FILE, cache);
  process.stdout.write("\n");

  await markDuplicates(pool, cols, results, wd.SAFE_STATUSES);

  const accepted = results.filter((r) => wd.SAFE_STATUSES.has(r.status));
  writeSql(OUT_SQL, accepted, results.length, cols, "Wikidata/GND-Nachtrag für Autoren (sichere Treffer)");

  const review = results.filter((r) => !wd.SAFE_STATUSES.has(r.status));
  const csv = [
    ["uebernehmen", "autor", "ergebnis", "vorschlag", "wikidata_link", "buecher", "kandidaten", "hinweis", "autor_id"].join(";"),
    ...review.map((r) =>
      [
        "",
        nameOf(r.author),
        STATUS_DE[r.status] || r.status,
        r.qid || "",
        r.qid ? `https://www.wikidata.org/wiki/${r.qid}` : "",
        (r.author.titles || []).slice(0, 3).join(" | "),
        (r.candidates || []).join(" | "),
        r.note || "",
        r.author.id,
      ].map(csvCell).join(";")
    ),
  ];
  fs.writeFileSync(OUT_CSV, "﻿" + csv.join("\n"));

  const count = (s) => results.filter((r) => r.status === s).length;
  console.log("\nErgebnis:");
  for (const s of Object.keys(STATUS_DE)) if (count(s)) console.log(`  ${String(count(s)).padStart(4)}  ${STATUS_DE[s]}`);
  console.log(`\nPrüf-SQL:    ${OUT_SQL}  (${accepted.length} Autoren)`);
  console.log(`Prüfliste:   ${OUT_CSV}  (${review.length} Autoren)`);
  console.log(`             Spalte "uebernehmen": ja oder Q-Nummer, danach:`);
  console.log(`             node backend/scripts/enrichAuthorsWikidata.js --apply-csv ${path.basename(OUT_CSV)}`);
}

async function runApplyCsv(pool) {
  const cols = await wd.authorColumns(pool);
  const codeMap = await loadCodeMap(pool);
  const rows = parseCsv(fs.readFileSync(path.resolve(process.cwd(), APPLY_CSV), "utf8"));
  const picks = [];
  for (const r of rows) {
    const v = String(r.uebernehmen || "").trim();
    if (!v || !r.autor_id) continue;
    const m = /^(Q\d+)$/i.exec(v) || /wikidata\.org\/wiki\/(Q\d+)/i.exec(v);
    const qid = m ? m[1].toUpperCase() : /^(ja|j|x|yes|y|1)$/i.test(v) ? r.vorschlag : null;
    if (qid && /^Q\d+$/.test(qid)) picks.push({ authorId: r.autor_id, qid });
  }
  console.log(`${picks.length} Autoren in der Prüfliste zum Übernehmen markiert.`);
  if (!picks.length) return;

  const authors = await wd.loadUnlinkedAuthors(pool, { ids: picks.map((p) => p.authorId) });
  const byId = new Map(authors.map((a) => [a.id, a]));
  const details = await wd.fetchDetails(picks.map((p) => p.qid));
  const results = [];
  for (const p of picks) {
    const a = byId.get(p.authorId);
    if (!a) {
      console.log(`  übersprungen (schon verknüpft oder gelöscht): ${p.authorId}`);
      continue;
    }
    const d = details.get(p.qid);
    if (!d) {
      console.log(`  übersprungen (${p.qid} bei Wikidata nicht gefunden): ${nameOf(a)}`);
      continue;
    }
    results.push({ author: a, status: "geprueft", qid: p.qid, ...wd.dataFromDetail(d, codeMap) });
  }
  await markDuplicates(pool, cols, results, new Set(["geprueft"]));
  const accepted = results.filter((r) => r.status === "geprueft");
  for (const r of results.filter((x) => x.status !== "geprueft")) {
    console.log(`  NICHT übernommen (${STATUS_DE[r.status] || r.status}): ${nameOf(r.author)} ${r.note || ""}`);
  }
  writeSql(OUT_SQL, accepted, picks.length, cols, "Wikidata-Nachtrag für Autoren (aus der Prüfliste)");
  console.log(`\nPrüf-SQL:    ${OUT_SQL}  (${accepted.length} Autoren)`);
}

async function main() {
  const pool = makePool();
  try {
    if (APPLY_CSV) await runApplyCsv(pool);
    else await runMatch(pool);
  } finally {
    await pool.end();
  }
}

main().catch((e) => {
  console.error("\nFehler:", e?.message || e);
  process.exit(1);
});

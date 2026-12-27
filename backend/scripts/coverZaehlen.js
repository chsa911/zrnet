// backend/scripts/coverZaehlen.js
//
// Zählt, wie viele Bücher kein Cover-Foto haben, getrennt nach Lesestatus, und schätzt über eine
// Zufallsstichprobe, bei wie vielen davon Open Library zur ISBN ein Cover kennt.
// Nur lesend: ändert nichts an Datenbank und Dateien, lädt keine Bilder herunter.
//
// Open Library untersagt das massenhafte Abrufen. Darum nur eine Stichprobe (höchstens 500 ISBNs je
// Status), 50 ISBNs je Anfrage und nur die Auskunft, ob es ein Cover gibt.
//
// Start auf dem Server: siehe cover_zaehlen_starten.sh

const path = require("path");
const fs = require("fs/promises");
try { require("dotenv").config({ path: path.resolve(__dirname, "../../.env"), quiet: true }); } catch {}

const COVERS = path.join(process.env.UPLOAD_ROOT || path.resolve(__dirname, "../../uploads"), "covers");
const OL = process.env.OL_URL || "https://openlibrary.org/api/books";
const PAUSE_MS = Number(process.env.OL_PAUSE_MS || 2000);
const STICHPROBE = 500;
const STATUS = ["finished", "abandoned", "in_progress", "in_stock", "wishlist"];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UUID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(.*)\.(jpe?g|png|webp|avif|heic|heif)$/i;

// Ordner -> { anzeige: Bücher mit {id}.jpg, alle: Bücher mit irgendeiner Bilddatei }
async function lesen(sub) {
  const anzeige = new Set(), alle = new Set();
  let namen = [];
  try { namen = await fs.readdir(path.join(COVERS, sub)); }
  catch (e) { console.log(`Hinweis: Ordner covers/${sub} nicht lesbar (${e.code})`); }
  for (const n of namen) {
    const m = n.match(UUID);
    if (!m) continue;
    const id = m[1].toLowerCase();
    alle.add(id);
    if (!m[2] && m[3].toLowerCase() === "jpg") anzeige.add(id);
  }
  return { anzeige, alle };
}

function mischen(a) {
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

async function mitCover(isbns) {
  let ja = 0, gefragt = 0;
  for (let i = 0; i < isbns.length; i += 50) {
    const teil = isbns.slice(i, i + 50);
    const url = `${OL}?format=json&jscmd=viewapi&bibkeys=${teil.map((x) => `ISBN:${x}`).join(",")}`;
    await sleep(PAUSE_MS);
    const r = await fetch(url, { headers: { "User-Agent": "zrnet-cover-zaehlung/1.0 (https://christopherspages.com)" }, signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`Open Library antwortet mit HTTP ${r.status}`);
    const d = await r.json();
    ja += teil.filter((x) => d[`ISBN:${x}`]?.thumbnail_url).length;
    gefragt += teil.length;
  }
  return { ja, gefragt };
}

async function main() {
  const { Pool } = require("pg");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL fehlt");
  const lokal = /localhost|127\.0\.0\.1/.test(url);
  const pool = new Pool({ connectionString: url, ssl: lokal ? false : { rejectUnauthorized: false }, max: 1 });
  const { rows } = await pool.query("select id::text, reading_status st, coalesce(isbn13, isbn10) isbn from books");
  await pool.end();

  const [norm, wurzel, raw] = [await lesen("normalized"), await lesen(""), await lesen("raw")];
  if (!norm.anzeige.size && !wurzel.anzeige.size) throw new Error(`Keine Cover in ${COVERS} gefunden – falscher Ordner?`);
  const hat = (id) => norm.anzeige.has(id) || wurzel.anzeige.has(id);
  const rest = (id) => raw.alle.has(id) || norm.alle.has(id) || wurzel.alle.has(id);

  const fehlt = {};
  console.log("Status       | Bücher | mit Cover | ohne Cover | davon Originalfoto da | davon mit ISBN | ohne ISBN");
  for (const st of [...STATUS, ...new Set(rows.map((r) => r.st).filter((s) => !STATUS.includes(s)))]) {
    const b = rows.filter((r) => r.st === st);
    if (!b.length) continue;
    const ohne = b.filter((r) => !hat(r.id));
    const nichts = ohne.filter((r) => !rest(r.id));
    fehlt[st] = [...new Set(nichts.map((r) => r.isbn).filter(Boolean))];
    const mitIsbn = nichts.filter((r) => r.isbn).length;
    console.log([String(st).padEnd(12), b.length, b.length - ohne.length, ohne.length, ohne.length - nichts.length, mitIsbn, nichts.length - mitIsbn].join(" | "));
  }

  console.log("\nOpen Library (Zufallsstichprobe, nur Bücher ganz ohne Foto):");
  for (const st of ["finished", "abandoned"]) {
    const probe = mischen(fehlt[st] || []).slice(0, STICHPROBE);
    if (!probe.length) { console.log(`${st}: keine ISBNs zu prüfen`); continue; }
    try {
      const { ja, gefragt } = await mitCover(probe);
      console.log(`${st}: ${ja} von ${gefragt} geprüften ISBNs haben ein Cover (${Math.round((100 * ja) / gefragt)} %), insgesamt ${fehlt[st].length} verschiedene ISBNs`);
    } catch (e) { console.log(`${st}: nicht geprüft – ${e.message}`); }
  }
  console.log("Fertig.");
}

main().catch((e) => { console.log("Abbruch:", e.message); process.exit(1); });

// backend/scripts/dnbPruefung.js
//
// Prüft Bücher gegen die Deutsche Nationalbibliothek (DNB):
//   art = 'isbn'  : Gehört die ISBN der alten Importe (bis 28.12.2025) wirklich zu dem Buch?
//   art = 'isbn_neu' (nur mit --nur isbn_neu): richtige ISBN über Autor, Titel und Seitenzahl suchen,
//                   für die Bücher in isbn_entfernt_20261227
//   art = 'isbn_alle' (nur mit --nur isbn_alle): dasselbe für alle Bücher ohne ISBN, strenger verglichen
//   art = 'titel' : Wie heißt das Buch vollständig? (unvollständige Titel, Liste TITEL_IDS unten)
//
// Schreibt NUR in die eigene Tabelle dnb_pruefung. An books, authors usw. wird nichts geändert.
// Kann jederzeit abgebrochen und neu gestartet werden: Fertiges wird übersprungen.
//
// Start auf dem Server: siehe dnb_pruefung_starten.sh
// Optionen: --limit N (nur N Abfrage-Einheiten), --nur isbn|titel|isbn_neu|isbn_alle

const path = require("path");
try { require("dotenv").config({ path: path.resolve(__dirname, "../../.env"), quiet: true }); } catch {}
const { norm, splitTitle, authorsFromResponsibility, editionYear } = require("../services/isbnSources");

const args = process.argv.slice(2);
const opt = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
const LIMIT = Number(opt("--limit")) || Infinity;
const NUR = opt("--nur");
const PAUSE_MS = Number(process.env.DNB_PAUSE_MS || 1500);
const RETRY_MS = (process.env.DNB_RETRY_MS || "10000,30000,60000,120000").split(",").map(Number);
const BASE = process.env.DNB_URL || "https://services.dnb.de/sru/dnb";
const FLUSH = 150;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(0, 19).replace("T", " "), ...a);
let stop = false;
for (const s of ["SIGTERM", "SIGINT"]) process.on(s, () => { stop = true; });

/* ---------------- DNB ---------------- */
class QueryError extends Error {}
let letzte = 0;
async function abfrage(query, max, ab = 1) {
  const url = `${BASE}?version=1.1&operation=searchRetrieve&recordSchema=oai_dc&maximumRecords=${max}${ab > 1 ? `&startRecord=${ab}` : ""}&query=${encodeURIComponent(query)}`;
  for (let v = 0; ; v++) {
    await sleep(Math.max(0, letzte + PAUSE_MS - Date.now()));
    letzte = Date.now();
    try {
      const r = await fetch(url, { headers: { "User-Agent": "zrnet-dnb-pruefung/1.0" }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const xml = await r.text();
      const n = xml.match(/<numberOfRecords>(\d+)</);
      if (!n) {
        if (/diagnostic/i.test(xml)) throw new QueryError("DNB lehnt die Abfrage ab");
        throw new Error("unerwartete Antwort");
      }
      return { treffer: Number(n[1]), saetze: xml.split("<record>").slice(1).map(satz).filter(Boolean) };
    } catch (e) {
      if (e instanceof QueryError || v >= RETRY_MS.length || stop) throw e;
      log(`  ${e.message} – neuer Versuch in ${RETRY_MS[v] / 1000} s`);
      await sleep(RETRY_MS[v]);
    }
  }
}

const ent = (s) => s.replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();
const alle = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g"))].map((m) => ent(m[1]));

function satz(xml) {
  const roh = alle(xml, "dc:title")[0];
  if (!roh) return null;
  const t = splitTitle(roh);
  return {
    titel: t.title, untertitel: t.subtitle || null, roh,
    personen: alle(xml, "dc:creator").concat(alle(xml, "dc:contributor")),
    angabe: authorsFromResponsibility(t.responsibility),
    seiten: Number((alle(xml, "dc:format").join(" ").match(/(\d+)(?:,?\s*\[\d+\])?\s*S(?:eiten|\.)/) || [])[1]) || null,
    jahr: editionYear(alle(xml, "dc:date").join(" ")),
    verlag: alle(xml, "dc:publisher").find((p) => / : /.test(p)) || null,
    isbns: isbnsAus(xml),
    art: alle(xml, "dc:type").join("; ") || null,
  };
}

// alle ISBNs eines Satzes als ISBN-13, ohne Doppelte; ungültige fallen weg
function isbnsAus(xml) {
  const raus = new Set();
  for (const m of xml.matchAll(/<dc:identifier\s[^>]*tel:ISBN[^>]*>([^<]*)</g)) {
    const z = (m[1].trim().match(/^[0-9][0-9Xx-]{8,16}/) || [""])[0].replace(/-/g, "").toUpperCase();
    const i = /^97[89]\d{10}$/.test(z) ? z : /^\d{9}[\dX]$/.test(z) ? isbn13aus10(z) : null;
    if (i && isbn13aus10(i.slice(3, 12) + "0", i.slice(0, 3)) === i) raus.add(i);
  }
  return [...raus];
}
function isbn13aus10(i, vor = "978") {
  const c = vor + i.slice(0, 9);
  return c + ((10 - ([...c].reduce((s, z, n) => s + Number(z) * (n % 2 ? 3 : 1), 0) % 10)) % 10);
}

/* ---------------- Vergleich ---------------- */
const STOP = new Set("der die das den dem des ein eine einer eines einem einen und oder von vom zu zum zur im in am an auf aus mit ohne fuer bei nach ueber unter um als wie wenn nicht ist war sind es er sie ich du wir ihr mein meine dein sein seine ihre the a an of and to for on at by is roman thriller krimi kriminalroman band buch".split(" "));
const woerter = (s) => norm(String(s || "").replace(/['’`´]/g, "")).split(" ").filter(Boolean);

function autorPasst(autor, s) {
  const a = woerter(autor);
  if (!a.length) return null;
  const namen = s.personen.map((p) => p.replace(/\s*\[[^\]]*\]/g, ""));
  if (!namen.length && !s.angabe.length) return null;
  const alleW = new Set([...namen, ...s.angabe].flatMap(woerter));
  if (alleW.has(a[a.length - 1])) return true;
  return namen.some((n) => { const nach = woerter(n.split(",")[0]); return nach.length && nach.every((w) => a.includes(w)); });
}
function titelPasst(titel, s) {
  let w = woerter(titel).filter((x) => !STOP.has(x));
  if (!w.length) w = woerter(titel);
  if (!w.length) return null;
  const d = woerter(`${s.titel} ${s.untertitel || ""} ${s.roh}`);
  const eng = d.join("");
  return w.filter((x) => d.includes(x) || (x.length >= 5 && eng.includes(x))).length / w.length >= 0.5;
}
// Stehen die Stichwörter des alten Imports an der gemerkten Stelle im Titel?
function stichwortPasst(k, s) {
  if (!k.length) return null;
  const w = woerter(`${s.titel} ${s.untertitel || ""}`);
  return k.every(([wort, pos]) => {
    const x = woerter(wort).join("");
    return pos == null ? w.includes(x) : w[pos] === x;
  });
}

function urteilIsbn(b, r) {
  if (!r.saetze.length) return { ergebnis: "nicht_gefunden", stichwort: null };
  const punkte = (s) => (autorPasst(b.autor, s) ? 2 : 0) + (titelPasst(b.titel, s) ? 2 : 0) + (stichwortPasst(b.k, s) ? 1 : 0);
  const s = [...r.saetze].sort((x, y) => punkte(y) - punkte(x))[0];
  const a = autorPasst(b.autor, s), t = titelPasst(b.titel, s), stichwort = stichwortPasst(b.k, s);
  let ergebnis;
  if (t === null) ergebnis = a ? "nur_autor_passt" : "unklar";
  else if (a === null) ergebnis = t ? "passt" : "unklar";
  else ergebnis = a && t ? "passt" : a ? "nur_autor_passt" : t ? "nur_titel_passt" : "anderes_buch";
  return { ergebnis, stichwort };
}
function urteilTitel(b, r) {
  if (!r.saetze.length) return { ergebnis: "nicht_gefunden", stichwort: null };
  const gut = r.saetze.filter((s) => stichwortPasst(b.k, s) && autorPasst(b.autor, s) !== false);
  const titel = new Set(gut.map((s) => woerter(s.titel).join(" ")));
  if (!titel.size) return { ergebnis: "stelle_passt_nicht", stichwort: false };
  return { ergebnis: titel.size === 1 && r.treffer <= r.saetze.length ? "eindeutig" : "mehrere", stichwort: true };
}

function urteilIsbnNeu(b, r) {
  const ausgaben = r.saetze.filter((s) => autorPasst(b.autor, s) && titelPasst(b.titel, s) && !/online|hörbuch|tonträger/i.test(s.art || ""));
  if (!ausgaben.length) return { ergebnis: "nicht_gefunden", stichwort: null };
  if (!b.pages) return { ergebnis: "ohne_seitenzahl", stichwort: null };
  const gleich = ausgaben.filter((s) => s.seiten === b.pages);
  if (!gleich.length) return { ergebnis: "seiten_passen_nicht", stichwort: null };
  const isbns = new Set(gleich.flatMap((s) => s.isbns));
  // Eine Ausgabe mit gleicher Seitenzahl, aber ohne ISBN, könnte ebenso gemeint sein
  if (r.treffer > r.saetze.length || gleich.some((s) => !s.isbns.length)) return { ergebnis: isbns.size ? "mehrere_ausgaben" : "ausgabe_ohne_isbn", stichwort: null };
  return { ergebnis: isbns.size === 1 ? "eindeutig" : "mehrere_ausgaben", stichwort: null };
}

// Für alle Bücher ohne ISBN: jedes Titelwort muss vorkommen, nicht nur die Hälfte
function titelPasstGanz(titel, s) {
  let w = woerter(String(titel || "").split(/\s*:\s/)[0]).filter((x) => !STOP.has(x));
  if (!w.length) w = woerter(titel);
  const d = woerter(`${s.titel} ${s.untertitel || ""} ${s.titel ? "" : s.roh}`);
  const eng = d.join("");
  return w.length > 0 && w.every((x) => d.includes(x) || (x.length >= 5 && eng.includes(x)));
}
// Behält nur passende gedruckte Ausgaben; r.saetze wird durch diese gekürzte Liste ersetzt.
//   eindeutig          eine Ausgabe-ISBN mit genau dieser Seitenzahl
//   auch_ohne_isbn     wie eindeutig, daneben gibt es eine gleich lange Ausgabe ohne ISBN (z. B. Buchclub)
//   mehrere_ausgaben   mehrere ISBNs mit dieser Seitenzahl
//   ohne_seitenzahl    Buch hat keine Seitenzahl, Ausgaben sind gespeichert
function urteilIsbnAlle(b, r) {
  const ausgaben = r.saetze.filter((s) => autorPasst(b.autor, s) && titelPasstGanz(b.titel, s) && !/online|hörbuch|tonträger/i.test(s.art || ""));
  const dnb = ausgaben.map((s) => ({ titel: s.titel || s.roh.slice(0, 120), untertitel: s.untertitel, personen: s.personen.slice(0, 2), seiten: s.seiten, jahr: s.jahr, verlag: s.verlag, isbns: s.isbns }));
  const u = (ergebnis) => ({ ergebnis, stichwort: null, dnb });
  if (!ausgaben.length) return u("nicht_gefunden");
  if (!b.pages) return u("ohne_seitenzahl");
  const gleich = ausgaben.filter((s) => s.seiten === b.pages);
  if (!gleich.length) return u("seiten_passen_nicht");
  const isbns = new Set(gleich.flatMap((s) => s.isbns));
  if (!isbns.size) return u("ausgabe_ohne_isbn");
  if (isbns.size > 1 || r.treffer > r.saetze.length + r.leer) return u("mehrere_ausgaben");
  return u(gleich.some((s) => !s.isbns.length) ? "auch_ohne_isbn" : "eindeutig");
}

/* ---------------- Abfragen ---------------- */
function isbn10aus13(i) {
  if (!/^978\d{10}$/.test(i)) return null;
  const c = i.slice(3, 12);
  const p = (11 - ([...c].reduce((s, z, n) => s + Number(z) * (10 - n), 0) % 11)) % 11;
  return c + (p === 10 ? "X" : p);
}
async function sucheIsbn(isbn) {
  let q = `num=${isbn}`, r = await abfrage(q, 5);
  const kurz = isbn10aus13(isbn);
  if (!r.treffer && kurz) { q = `num=${kurz}`; r = await abfrage(q, 5); }
  return { q, ...r };
}
const suchwort = (w) => w.replace(/[^\p{L}\p{N}]/gu, "");
const teile = (s) => String(s || "").split(/[\s\-–/.,:;!?"()]+/).map(suchwort).filter((w) => w.length >= 3 && !/^(and|or|not|und|der|die|das)$/i.test(w));
async function sucheTitel(b) {
  const tit = [...new Set(teile(b.titel))].slice(0, 3).map((w) => `tit=${w}`);
  if (!tit.length) return { q: "", treffer: 0, saetze: [] };
  const a = teile(b.autor);
  const namen = a.length ? [...new Set([a[a.length - 1], a[0]])] : [null];
  let q, r;
  for (const n of namen) {
    q = (n ? [`per=${n}`, ...tit] : tit).join(" and ");
    r = await abfrage(q, 30);
    if (r.treffer) break;
  }
  return { q, ...r };
}

async function sucheIsbnNeu(b) {
  const haupt = String(b.titel || "").split(/\s*:\s/)[0];
  const w = [...new Set(teile(haupt).filter((x) => !STOP.has(norm(x))))];
  const lang = [...w].sort((x, y) => y.length - x.length);
  const a = teile(b.autor);
  const name = a[a.length - 1];
  if (!w.length || !name) return { q: "", treffer: 0, saetze: [] };
  let q, r;
  for (const tit of w.length > 1 ? [w.slice(0, 3), lang.slice(0, 1)] : [w]) {
    q = [`per=${name}`, ...tit.map((x) => `tit=${x}`)].join(" and ");
    r = await abfrage(q, 100);
    if (r.treffer) break;
  }
  return { q, ...r };
}

async function sucheIsbnAlle(b) {
  const haupt = String(b.titel || "").split(/\s*:\s/)[0];
  const w = [...new Set(teile(haupt).filter((x) => !STOP.has(norm(x))))];
  const lang = [...w].sort((x, y) => y.length - x.length);
  const a = teile(b.autor);
  if (!w.length || !a.length) return { q: "", treffer: 0, saetze: [], leer: 0 };
  const versuche = [[a[a.length - 1], w.slice(0, 3)]];
  if (w.length > 1) versuche.push([a[a.length - 1], lang.slice(0, 1)]);
  if (a.length > 1) versuche.push([a[0], w.slice(0, 3)]);
  let q, r;
  for (const [name, tit] of versuche) {
    q = [`per=${name}`, ...tit.map((x) => `tit=${x}`)].join(" and ");
    r = await abfrage(q, 100);
    if (r.treffer) break;
  }
  // Klassiker mit vielen Ausgaben: bis zu 300 Sätze lesen
  let geholt = 100;
  const saetze = [...r.saetze];
  while (geholt < r.treffer && geholt < 300) { saetze.push(...(await abfrage(q, 100, geholt + 1)).saetze); geholt += 100; }
  // leer = gelesene Sätze ohne verwertbaren Titel, damit sie nicht als ungelesen zählen
  return { q, treffer: r.treffer, saetze, leer: Math.min(geholt, r.treffer) - saetze.length };
}

/* ---------------- Ablauf ---------------- */
async function main() {
  const { Pool } = require("pg");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL fehlt");
  const lokal = /localhost|127\.0\.0\.1/.test(url);
  // Verbindung nur kurz offen halten, damit Neon zwischendurch schlafen kann
  const pool = new Pool({ connectionString: url, ssl: lokal ? false : { rejectUnauthorized: false }, max: 1, idleTimeoutMillis: 1000 });
  pool.on("error", (e) => log("Verbindung:", e.message));

  await pool.query(`create table if not exists dnb_pruefung (
    book_id uuid not null, art text not null, ergebnis text not null, stichwort_passt boolean,
    treffer integer, abfrage text, titel_damals text, autor_damals text, isbn text,
    dnb jsonb, geprueft_am timestamptz not null default now(), primary key (book_id, art))`);

  const felder = `b.id, b.title_display titel, coalesce(a.name_display, b.author_display) autor, coalesce(b.isbn13, b.isbn10) isbn, b.pages,
    b.title_keyword k1, b.title_keyword_position p1, b.title_keyword2 k2, b.title_keyword2_position p2, b.title_keyword3 k3, b.title_keyword3_position p3`;
  const offen = (art) => `not exists (select 1 from dnb_pruefung d where d.book_id = b.id and d.art = '${art}')`;
  const mitK = (b) => ({ ...b, k: [[b.k1, b.p1], [b.k2, b.p2], [b.k3, b.p3]].filter((x) => x[0]) });

  const arbeit = [];
  if (NUR === "isbn_neu") {
    const { rows } = await pool.query(`select ${felder} from isbn_entfernt_20261227 e join books b on b.id = e.book_id
      left join authors a on a.id = b.author_id where b.isbn13 is null and b.isbn10 is null and ${offen("isbn_neu")} order by b.id`);
    const g = new Map();
    for (const b of rows.map(mitK)) { const s = JSON.stringify([b.titel, b.autor]); g.set(s, [...(g.get(s) || []), b]); }
    for (const buecher of g.values()) arbeit.push({ art: "isbn_neu", buecher });
  }
  if (NUR === "isbn_alle") {
    const { rows } = await pool.query(`select ${felder} from books b left join authors a on a.id = b.author_id
      where b.isbn13 is null and b.isbn10 is null and btrim(coalesce(b.title_display, '')) <> ''
        and coalesce(a.name_display, b.author_display) is not null and ${offen("isbn_alle")} and ${offen("isbn_neu")}
      order by (coalesce(b.pages, 0) = 0), b.id`);
    const g = new Map();
    for (const b of rows.map(mitK)) { const s = norm(b.titel) + "|" + norm(b.autor); g.set(s, [...(g.get(s) || []), b]); }
    for (const buecher of g.values()) arbeit.push({ art: "isbn_alle", buecher });
  }
  if (!NUR || NUR === "titel") {
    const { rows } = await pool.query(`select ${felder} from books b left join authors a on a.id = b.author_id
      where b.id = any($1::uuid[]) and ${offen("titel")}
        and not exists (select 1 from titel_ergaenzung_20261227 t where t.book_id = b.id) order by b.id`, [TITEL_IDS]);
    const g = new Map();
    for (const b of rows.map(mitK)) {
      const s = JSON.stringify([b.titel, b.autor, b.k]);
      g.set(s, [...(g.get(s) || []), b]);
    }
    for (const buecher of g.values()) arbeit.push({ art: "titel", buecher });
  }
  if (!NUR || NUR === "isbn") {
    const { rows } = await pool.query(`select ${felder} from books b left join authors a on a.id = b.author_id
      where b.added_at::date <= '2025-12-28' and coalesce(b.isbn13, b.isbn10) is not null and ${offen("isbn")} order by b.id`);
    const g = new Map();
    for (const b of rows.map(mitK)) g.set(b.isbn, [...(g.get(b.isbn) || []), b]);
    for (const buecher of g.values()) arbeit.push({ art: "isbn", buecher });
  }
  const summe = Math.min(arbeit.length, LIMIT);
  log(`Zu prüfen: ${summe} Abfragen (${arbeit.filter((x) => x.art === "titel").length} Titel, ${arbeit.filter((x) => x.art !== "titel").length} ISBNs sind offen)`);

  let puffer = [], fehlerInFolge = 0, fehler = 0, n = 0;
  const zahl = {};
  const speichern = async () => {
    if (!puffer.length) return;
    await pool.query(`insert into dnb_pruefung (book_id, art, ergebnis, stichwort_passt, treffer, abfrage, titel_damals, autor_damals, isbn, dnb)
      select x.book_id, x.art, x.ergebnis, x.stichwort_passt, x.treffer, x.abfrage, x.titel_damals, x.autor_damals, x.isbn, x.dnb
      from jsonb_to_recordset($1::jsonb) as x(book_id uuid, art text, ergebnis text, stichwort_passt boolean, treffer integer,
        abfrage text, titel_damals text, autor_damals text, isbn text, dnb jsonb)
      on conflict (book_id, art) do nothing`, [JSON.stringify(puffer)]);
    puffer = [];
  };

  for (const w of arbeit.slice(0, summe)) {
    if (stop) break;
    const erstes = w.buecher[0];
    let r;
    try {
      r = w.art === "isbn" ? await sucheIsbn(erstes.isbn) : w.art === "isbn_neu" ? await sucheIsbnNeu(erstes) : w.art === "isbn_alle" ? await sucheIsbnAlle(erstes) : await sucheTitel(erstes);
      fehlerInFolge = 0;
    } catch (e) {
      if (stop) break;
      fehler++;
      log(`FEHLER bei ${w.art} ${w.art === "isbn" ? erstes.isbn : erstes.titel}: ${e.message}`);
      if (!(e instanceof QueryError) && ++fehlerInFolge >= 5) { log("DNB antwortet nicht – Abbruch. Später einfach neu starten."); break; }
      continue; // nicht gespeichert, wird beim nächsten Start erneut versucht
    }
    for (const b of w.buecher) {
      const u = w.art === "isbn" ? urteilIsbn(b, r) : w.art === "isbn_neu" ? urteilIsbnNeu(b, r) : w.art === "isbn_alle" ? urteilIsbnAlle(b, r) : urteilTitel(b, r);
      zahl[`${w.art}/${u.ergebnis}`] = (zahl[`${w.art}/${u.ergebnis}`] || 0) + 1;
      puffer.push({ book_id: b.id, art: w.art, ergebnis: u.ergebnis, stichwort_passt: u.stichwort, treffer: r.treffer, abfrage: r.q,
        titel_damals: b.titel, autor_damals: b.autor, isbn: b.isbn, dnb: u.dnb || r.saetze });
    }
    n++;
    if (puffer.length >= FLUSH) { await speichern(); log(`${n} von ${summe} ${JSON.stringify(zahl)}`); }
  }
  await speichern();
  log(`${stop ? "Abgebrochen" : "Fertig"}: ${n} von ${summe} abgefragt, Fehler: ${fehler} ${JSON.stringify(zahl)}`);
  await pool.end();
}

// Bücher mit unvollständigem Titel (Stand 27.12.2026)
const TITEL_IDS = `
0040c29d-2e50-4d52-a294-09b0bea8dd5e 005a96a8-7484-4cff-b095-db5f19f4649e 00b9b22f-a654-47c1-b798-1ec2ff0ab515
0135f640-87e0-442e-ac9c-a344d0847800 013a124d-10db-4ba3-8d30-3ffa6eaff5f3 01833a79-322b-42b1-b107-c773979a656e
0267aa7b-a5ac-4043-9dfe-661db340645b 037b1e73-5932-454e-8f11-7e32d7853938 03837273-48f4-46e0-be81-c39d711eeac5
03b16401-0b5d-4249-b269-e50b1cd05062 05521c48-9337-4d00-bd19-e8ff48803000 057f3505-347d-42ac-8b63-e83aa100e02e
05825d2d-3734-407e-b913-76eafe8ceba9 05e134c7-330f-4b92-ad6f-4d46a0d565af 077f6f21-4e98-4359-9f26-f8c29e8dbc37
07818152-7a46-4fab-8e89-34a4851bb25d 0793ac03-82be-4681-8ece-18e2eb04e62b 080731cc-d811-4713-a18f-71e38477b4de
08371e9f-0ad8-41a8-83fc-065f2892685a 083cb2b2-5bb0-46eb-a306-cc7c732abf1c 0842cbd1-f195-4d44-93a5-0d0647ecf3ac
08cc7d26-8ff0-4998-bb27-7fff6c3395cd 090fdf15-f47d-4733-bc21-1211ed96b5de 09573960-90a2-4568-bbe7-3e0e3c9c47c0
097d89d7-4118-4ba3-b714-7ec6244ad794 09a5f4c0-a47f-4508-9d2b-be9e5f0fe04e 09efb349-1661-4233-ba28-5069137ae051
0a029ff3-89f6-45ee-8968-241d17a87af5 0a5898cf-340d-4afe-8398-09f4e29657d7 0a618223-397c-4480-b760-114e2c92864e
0ab1deef-cdca-4c91-8ad9-79be4f5e2328 0acb17cf-821e-417d-8562-2ece81cc72b3 0b181baf-8ad8-49c3-b105-f7867b6b7807
0bb06d47-eeae-42ce-ad5b-abfb24a71934 0bb3a93d-5463-4497-bef3-221adbc0fcd0 0bb463ee-f8e4-4423-8a7a-21d4c5b51c9d
0ce57a1c-2e87-463b-9005-10e700264436 0d644492-90e3-4ba9-a65d-0a1dc84e9d4c 0d6e9db2-23ec-4b33-a6bb-4a56aa365c7a
0dcbc62a-853d-4c12-9ea2-fb40094ed593 0dd81ab4-b28e-4a27-88b3-68f1826cc7fc 0e2a8534-720f-4553-a2f0-7ff1cc4646f5
0e533d69-5f5f-4502-8987-c0a812f029cb 0ec07655-2699-49bb-b5d5-fd8eb500ca72 0ef7b29f-2089-4401-9503-7eb390371e17
0f476578-6c67-452d-9ee2-869c7dd52166 0f785bd4-24c6-4bb2-bb33-d3ce05246fdd 0fc1f58e-23e6-4822-bafa-7147f464bebc
0fc67be3-ba68-4227-b081-4422f25c848d 0fc88e6d-0923-4e29-b94c-65e411e1855d 102acb9c-1df4-4bfc-9be3-92bf429056e8
114cd6a3-1817-44b1-8e18-b838a5455720 1179cd06-6dda-4a91-b9a8-8864cf714650 125146d3-af4d-4047-aac1-ef4ded95935b
12522826-087a-4887-82b0-d5c3a4577c60 12e06e2c-3284-44ca-bdd0-3797ebd0f1d8 12f65d68-57a4-466d-b444-2fd54aa5ae30
13c4799f-e18f-4fcd-893d-14f99207815a 13fc5045-d0b8-4332-9e1a-c676aa1cd149 144c2d0f-cec7-4e96-900d-a032ed948680
1494851a-18fe-4f43-a423-17acdb5e2c1a 14a05a6e-3e2b-412f-b1e2-836099aba1eb 1503e732-0d0e-4669-bf26-cc120b387507
15067261-5eaf-4617-875a-68773df6b6ef 15a8456e-a1a3-4677-9599-1114e5b69a7a 15b9053d-93dd-4f36-9c3a-c85d377c1bb8
16f30b6f-d1de-442f-bb3d-d6af3f92cecd 17282ac4-1dff-429f-8e7f-5fcce6aadc3c 17c8fe94-f05b-45bd-aee6-36e6c1b7d1bb
1839a314-be17-4715-bdaa-2ec0131b7b5a 18f22deb-cfa8-49eb-b75a-aadf8c04caef 1a32083a-09ed-448a-a0b6-cad33fa9e28a
1a7170d0-5811-4e26-aa6c-a5cd1baa752b 1a78f3ed-88d5-4b6d-adf2-5fa208ba5287 1abe97ac-c8f3-4fc1-b828-2f33a1114bac
1ba4b4a4-6adc-4695-b688-ade7d7662a4e 1baebebc-9695-4822-ad37-e451f5f67107 1c107e18-dd5e-4069-b39c-86c8c5ac672a
1c13492c-f7c3-4761-9c34-b02b07c643e9 1c150967-1880-4427-bbe0-828069c6c069 1c494a81-6a18-47a6-8733-b702d37ed26c
1c5a207b-d075-4e7f-832c-04de02ce124f 1cf6d772-431e-4d87-9d3a-a50e03eab92e 1d389c01-3047-452c-9d3e-6e5ab4f17479
1db45670-54c3-4011-a06c-863981d93e35 1ecb29a1-0d23-4218-b10e-dcb1210baf61 1efea5d5-e994-4a88-b191-f97232e36ccc
203cf455-9da8-48d9-b388-3051b5a983c3 207b2161-6a1f-4419-b23d-265c9b00cb65 2202b000-c195-4404-a96f-a2a37db446eb
2257070d-c602-419f-98c0-ae86305d3b31 22e49284-c58c-4ff8-b5e5-e9f431d01d78 23541c9d-6aa1-444f-aa0f-64e75f9a2102
2378f978-dfc0-4185-94c0-01bd42bdd83a 240c1a27-508e-4f03-8bb2-d78c77eafc50 244ba60d-3163-45bf-b46c-6ce123b04bd7
25901284-a4ec-4de3-b8ee-0f38435917a1 25a5b332-9635-43fa-af78-0bdeb152102c 25dcfe1f-0626-4161-a785-c2ab70186209
25de2ed0-22de-4041-98db-2a502b0cd09c 26c65f75-5db1-4fd0-a166-77667714c17e 273c5c19-20e3-46eb-9f80-95dbae0998eb
278eb444-2ffc-48ee-95ba-84a7ab212236 279d0af0-d44b-4249-a48b-4319df9d59c9 27f5334c-a1f4-477c-a198-2c002343ffb1
299f7309-ca8b-4f39-b33e-d07c2acc3765 29a8469a-dd5f-4771-ad6a-7ba6e66080f6 2a969dfd-a4b3-4701-9174-51913c9a0ca8
2b65799f-22a4-4064-9ae6-091e62105c42 2be3735e-0e97-4e4b-b754-a6b2bfd08cd5 2bee1683-4b5d-4fb9-8b05-90dad8602551
2bf2bbc3-e6f7-4ca5-86cb-9f1751833f0f 2c52b3f3-f8ab-47ff-bbaf-1160ceb459d0 2da44639-3073-4bf7-9112-a42dc88fd07c
2da57256-10b7-4e34-9c54-4ac4d740ffeb 2dc04aee-e617-4818-930e-e2c7066ba57a 2edf506c-cdb7-4ef1-afa0-1d53aa5a3007
2ee021cd-c9c9-4b4c-9d43-d753c5048bb8 2fe67971-3c59-44b7-822e-cb42e6127838 304fb6cc-7df8-44be-b1f7-36f2fab924ad
30863bca-0b69-4226-9d22-f3268e98f571 30dc6fc7-badb-4956-a20f-7163c47cce5b 3118f3c3-74b4-4f4b-b1ca-68272de9ad0d
32c30708-32b3-4831-96d7-0f1d0d45d533 32d1ff87-754f-49d0-bd6f-916c42723634 32f0f1fd-4796-4f6f-9a48-27a53a116c97
34af9561-4b6b-4d98-b5c5-6d8f809a167e 36bd04ea-02d0-46ea-90c8-43a3b8e53b47 36f795e1-cb7f-4cf7-9e6b-2d07fbd3dfe6
3741edfd-22ac-48a6-a382-49c50eb2de8d 38229196-c15d-498d-b44d-cc3fe4d45f8f 386bb0eb-9e30-4d02-b70c-4e4b291227b6
38d13476-d0f5-48b4-bdf7-3e8c6ba6d3b9 3cf59e7b-1d60-48b7-86d4-4dd750097a1d 3cf99d6f-6021-462e-9c86-11323af30858
3d633395-9cfb-4b2e-bd31-f08d873cbc31 3eb44da2-beec-4919-99d8-61a5f5898fd2 3f06e52c-0196-4182-9a06-58d931b429fb
3ff77283-8fd4-40c9-819b-edc680566960 40a1e444-434e-49a1-824c-351c6df93f77 40b55e95-240e-4b5d-9198-4cc615725018
4124a09c-2758-484f-b5f2-40028ff814e5 41f4ca82-80bc-4ee1-977a-c396def59665 42995c8d-dbec-4d36-82eb-72e563ef0b4f
42bb30b5-65c1-45cd-9b0d-b758fd9cfed5 431ece04-bed0-43fd-96b4-7a7a90487f02 434a9db4-b41c-4c23-92a8-39e5c93ac7ee
43c0eac0-965a-4559-9823-a07d1607a765 44fbbc3b-36b3-45c1-aad4-e9cf8a4ac2cb 45a8fc08-7e87-45eb-9b02-9d4caa9a3369
46074387-00ff-4d9a-b6ce-ced2b7d2829b 460e7519-7e28-484d-b40a-e33a7f353a60 466482f2-c3f0-4534-be80-926543c37add
46ede907-f532-423d-92b3-3053678be17e 477f67b3-98aa-4aea-8b47-f420fb3e82c1 479a34b7-4c76-4009-8eb9-bde783142ae8
47ba3544-6028-4dfc-a295-5b54be945db1 4810589a-7a3a-4569-be94-051edad5c66d 487f3244-85a6-48d3-a55c-3d1f0a690539
491bbbd1-eab5-4fe5-9b53-161091ad94b4 4952b878-4eea-42e7-8290-c46a2fe15303 49d0ab45-d38a-4180-ac59-a807a68a0620
4a2b6d87-ec5e-44a0-b4e1-cc812700ec78 4a7cb0a1-0af9-441c-9ef5-8eabf98a25f6 4af3dce7-aad0-40bf-b066-65117d8c8ede
4ba56c4f-5c89-4786-bf3f-fe6ab4e52177 4bd0d3fa-631a-4963-b778-9d15a0b69656 4bd6d8b4-db30-455f-9bfb-8858cdf2c59a
4bde5c3a-c1a9-4b03-9195-2d127726a9e3 4befcc11-b846-4329-b2da-d4d714ad16be 4c349050-4383-4169-87df-26ebc584430b
4c6ac63c-7b3a-4041-99de-aebae8728b52 4c7a5427-b15a-4c7f-ac13-dd903a96a7a5 4c801804-bc0a-4f86-aae9-26322e0e1c11
4cb753bd-c9a2-418b-85db-97063f0f9ad2 4de9dd1a-9a57-45b7-8572-8c9d295f0e70 4e165c59-80c3-4ef0-9000-fd6e25cf857d
4e7bb0d6-95d0-466d-b52d-01910a54db80 4f13575f-aca4-4e24-9f87-838f8fc3975a 5024f554-2817-471c-b566-aff9d532af27
5083d5d3-4748-4c15-a28e-257a74fd4ab7 50b682b6-5326-4bf4-8550-a312319b08ae 517cf999-3fea-4d9c-a51d-69b3ce484308
5238992f-a144-462c-b60b-36bac42dc1bf 53597150-674b-4dfc-9453-4d7dfecf8da4 538550d6-820e-4f49-95d8-27b4ae967595
5389d454-568b-4b0e-bd91-c05e71e9ab72 53c2c383-a5f6-42e0-9544-0e2c411527bd 53e9c397-da25-47d5-9047-6dece6a3cc88
547c87f0-c34d-4b12-812d-4e486a381a3e 5494b668-91a1-410d-bee6-c1e3f3a868c4 555847d9-aeb6-409c-a69d-ba5a72cb6e3f
558cb02b-9b80-4eea-a820-5e19f2b9970c 559a646a-9db1-4789-a321-90bd9f1cec44 559f0337-2b9a-4152-a281-5d5de2503e78
55a3cdcc-3095-4bc1-9881-814d3d0f8178 56c4d66d-fbb3-427e-9495-88eb5fb73cc8 57619505-ed82-439a-8e28-0d5fa710435b
578f52e7-8d59-4ffc-8878-ddc5f72d8924 5798fc9a-53f1-4ca8-a311-bf447cf3c905 57bacb25-22e6-4fd8-8ccd-4d53904c0ced
591931e9-4a48-4fa2-a7ec-e9b13de5dcc8 59227b81-4f46-4096-a8c8-83b40e4d813a 5927af77-09e3-4af7-a390-ef55606a0d74
59785296-e538-4b64-a1d9-2221efbb61b1 597f78a8-696b-4c60-94a5-6dca82b5075f 5a0c9085-b31f-4ef0-8988-a2a12f861642
5b4306d3-40dc-4eda-b75a-a70e11556558 5c0978cc-8a45-47b9-a269-baf9c79d861d 5d66b4a2-e2bb-480a-9489-80675d00bb27
5d9e930f-e766-4637-ac09-f5563aae7d00 5e7c4fed-5838-47b0-9a4f-e1609db63190 5eab8d64-97a7-419a-87a4-8913ac0a2c9d
5eb4fdef-d105-4acf-aef8-b0d6a3829685 5ebf68c0-bfa9-41e8-a9c6-b55d1932f15b 5eef5fd6-7c31-4637-9c75-4b39ec5ab3f2
5f316e35-285d-47d8-9eb5-74a41ecefa69 5f76dace-40e6-4844-9d54-8df73f3032d7 6057dc6a-a9bf-4a63-a2ee-c841a47c2c20
6099de7a-9c9a-4a83-a3e2-98558baa1690 614c5e56-d9e1-4893-b6a3-3d5fba799273 61557ece-4f3e-49e6-b225-e1ed6f59968c
61a362d4-5369-4328-a8e1-b74781383755 62de93d8-a1ef-4fc9-a4cd-dc84e8cb276f 630400bc-8ed2-4a14-a72d-752cb18e28f8
633ccdaf-be82-4550-b15b-c1de8925b38a 639c37ae-632f-4bbb-bdf6-cbf25bdcdf1a 63e74c6e-881a-4955-acd1-3574a3028b90
644fba6e-c2e0-4f7d-b04f-d1727425bce3 648da5d1-05fb-4d3b-ad08-c572b4b2f929 64a00dfa-5184-43a2-88a7-49fba77abef7
661f1414-c6f6-4f66-acd3-efd5ba51245c 66df6e0d-c80f-4de8-bc16-127efac29105 66f97fcf-7c86-4174-a748-ff64676d7439
6704c8f8-0dae-4cda-b1ee-d935764e6a72 670dfc7d-1d40-485d-9277-8bb8d93d276f 6792b19b-dd5b-444c-ae15-97d4028bb6d5
681d0949-2b92-4ea9-a903-1d3d66c4d89d 6846e87f-f8cc-450f-b53a-ece80eb2f4fd 69c8e666-56e6-48d9-b316-a76ce3f30af3
6a7a43dd-a2b9-42e1-9a35-892d21a6b73b 6c63de33-f903-4221-bc14-34a7a9919f5c 6df59c6a-52f4-4b46-9c0d-02bf70124705
6e79056b-4693-4ab9-8065-19c1b318e4fe 6ecc5b0e-be0e-4c1f-850e-be863b3c7bde 6f32311e-1bf8-4caf-959a-a89315f28508
700c5406-2663-42f8-8f5d-1ed4691e2837 7015102b-10bf-4b8c-95a6-873f58de0004 7018d87a-afd1-462e-ab8e-4c4f34cfedb2
702ba28e-eb3a-4949-99d0-4aeedd711bd3 709fa06a-5d11-403a-b51b-395edca54ff3 714b9dc2-dc42-4fea-9d93-95d71ee236d1
718c500f-897c-4acb-a757-32b7a5479afa 7277965f-6384-44d3-9562-bb1f01e3d7e1 72b6a597-40d4-4227-bbd4-757ca8f994c2
7354b1cc-e407-47ec-9bd7-dc9a45428f00 73de0c1f-63ab-45e3-8d47-b8629e79a964 758b7e5c-19b4-43dd-8e1c-60c83eadb29c
767b7237-69ec-4878-a035-0389bba2459b 76be9c03-0655-4239-afa5-821a20ffd8ad 76df55ea-5c28-40e5-8939-b02e1f1cc1a4
77c54922-4911-49d3-aa5b-ce7d49e1495c 77d93580-de77-4ad4-96ab-57797e06abb7 79f4da82-f015-470f-88b3-df844663c423
7a51d60b-dd3b-43b6-9f30-190ce904ec1f 7ad820fd-ba1b-4977-bbe4-18292c5b1b5f 7b326d22-639e-40fb-bd14-1cf737353594
7baf68ff-a16f-4414-aec0-d61d30dabf39 7bdb9cbe-73f0-4d8d-9d1f-dadc4785359b 7c43483d-c706-4504-aaf6-dc6489c2fe1d
7c8456ed-ce52-4c3d-8c61-4ac9ce1ae5a9 7c8a5a41-eaa1-4ac5-ad38-86e2bc579c56 7cb56fe8-61bd-44b4-8873-bc0e20ccf2fb
7cffc7cd-b36b-4db1-8d93-0bb8c292be65 7d3a97aa-f22e-4bc6-93f3-3684ea51d0fd 7d9496f6-63a2-4fd0-8705-653d387c6986
7df07836-ee4c-4b41-9653-a5603eb34000 7fbacc6c-61f1-4de1-8a19-29e1dd07ba38 8076c5f9-a527-47de-8e26-167f5c33c3a6
80871925-d72e-4ee7-b2c6-34c567fbeb30 809e4719-8d8b-4d54-bea0-3e762292d7bd 82433631-3a67-4fb4-97f3-70d3cde07158
8351ebbe-6559-4926-a619-a9cd195cae25 841a1259-a2da-4165-998e-892a14ba563f 84685069-5fce-4bcd-bd1d-53ff91343af0
84907fe3-6972-4021-90e1-75e37fc6c47d 84cc629d-c4c6-4f39-afe6-a3ab285571f3 86377a62-727f-437a-8808-b85b60327440
86bf0faf-8a4b-4f44-9763-de570362a432 874a6eb9-2724-47dc-95b2-3dde3fcc0e67 87953d20-6fa1-4302-96ba-cd214e070046
879d9147-9284-4383-94e2-6bef9cbdd176 87c28dab-2ee8-4873-b780-1fcd81160440 880218aa-bccf-4432-9eec-032ba475795a
88544baa-540a-44ab-834e-5d7b731128db 88729ba9-6b55-47fb-a187-b1cc2fca9b9b 88e2a4b7-2acd-41f1-b654-0f1ee4ae4b76
88e343b9-aa07-4f95-b7e7-392354a2782e 88f30980-efdf-415f-a95e-0fc87f470608 891971bf-6918-42a2-8cab-a19e4945a3a3
895c42db-052c-4762-9be7-c4c7b8971d5f 8af7d0a1-0a23-4d4c-bfef-c776c1d9f208 8b000abb-023f-4f7e-89f7-dd8ab96284dd
8ba49518-09e8-4230-a2a3-b593c3473163 8c0c80b3-c8e2-4587-aa43-820ebce44539 8d3b8d8e-46a2-4f11-9153-5e84aa1441ad
8dfe6223-17bb-472e-b3c7-ad8d4ebc6a18 8e33df48-3ed2-428b-9e38-94926837dfdb 8f2e6607-979a-4b00-abdd-8d8147551c71
8f4ee16b-a734-4a23-8c76-10013d3c2076 900a1259-13f3-49f5-9f05-8239e30e2d7a 90ce1708-6bc1-4d8a-b5d2-86cdfa9e610b
90d44149-04d8-43a4-90a9-1ad20391651d 90d59110-3688-4f56-b450-41d986069ccd 90f0e613-6bda-42e0-bd4d-006609f5f683
92cffd23-30c1-41ec-ab1b-61176c244b66 94d7279a-8180-44ed-a2a6-c37e1c7664ff 94f386c0-2610-46da-a745-2423b4a5ed5e
94f78558-e959-4505-b5bb-8aa677d7fc47 94fff06c-0b0f-4dbf-8fc3-8cabe2356a5e 95c5d301-3420-44fc-8d91-c5f5c80c9296
9622e1fe-64cc-4be0-a058-50a4631d3e06 96c1d399-0ac0-4ec9-b990-a1445b77b6ac 978a8b97-28e7-467a-9e5e-556665e9d2b4
9896282f-bcac-4872-a8a8-b057b46e448a 997accff-4f96-4928-8aa8-2e223e78e3a1 99a8c4f1-616b-4608-ae94-85d15ff36382
99e6656a-12d9-4c58-9d7a-e18be48988b3 9a4234b9-3e5a-4025-a4f4-dd65afde6b5b 9abd2274-0cc0-4a1d-81f0-84f4dc6797fe
9b0a7a1e-ae77-4f2b-8688-0a0cdc5a4a75 9b50ccef-1d81-46af-9f1b-a1b38651607a 9bdbcc7a-5cf1-4be2-9592-45dae3806457
9d3134a4-ad1a-4c84-a92c-eb76b5e02b0c 9f3b510d-97a8-46a8-aa83-501741ce0ccd 9f647aa5-ba48-4be1-ba84-1a0bab94279a
9f78ab2c-0367-4639-a384-c4573e27c868 9f7acd4b-a3b7-4409-8e53-27276a2a8216 a04f6a74-0bc6-4f9c-ad34-91189ff86e70
a0732046-afca-4d3f-b3d6-a4922150ad6b a0ab4412-2a7e-4283-8aa7-be8e22e675ea a0ae6db9-4d86-4fca-9c5d-85eddf2588ff
a0d47d60-cc99-4936-994b-920737dae91d a175e6d7-82df-4474-9a9f-a9dfe9340a54 a17f71ae-558c-48b4-a211-a43d5cb6f491
a1bd8a95-873d-43ff-9245-73ca3e15e632 a4a4ff6c-83cc-4e75-be57-573069d5ba32 a4cdbf08-e699-4e22-b175-356b3add38ac
a5c4a9ed-8bde-4bdf-b469-dfc541d84b36 a6810d75-bbae-4423-8e20-3c6b97224c52 a730fa60-bd45-43c8-8bb6-3306787ed2ff
a7346578-7879-4812-ae31-f3e32a72de22 a8ee3761-a024-4079-902f-f8765961b5a0 a8f6950c-aa14-4fe9-b15a-58aa5cfd9a9d
a96b09d3-41f9-41fd-b359-bdb85fefda9c aa68f5f4-bf26-4345-a8c0-366f10a1eee6 aaf5ab5d-4df8-4796-b605-6739fcc168ba
ab0ff257-88a1-46e7-9459-5359572cd864 abbc9d81-7143-4206-b2a7-e0d4f7f4afa5 ac07cc1d-10e2-48f3-a60c-11115933eb40
ac712cc5-7aa3-4b77-a869-875d3d972548 ad4be6a3-c778-41d4-9747-f6b60281eeba ada09c59-937c-494f-87ff-860dea860b20
adcd0411-6027-4273-bdfa-07d53165b0da add21fd1-42d3-427d-9ba6-7089426b10b9 aec19395-15ba-4c8a-a119-300ef3953b1f
afc8c13b-4167-4057-ae43-21dc1dd6371c b00c79bf-a428-4f52-bfcc-e1599db90839 b15fee9f-1806-45b4-a376-ae35e7127e77
b18d68a3-ba61-489a-b3ee-ea9b6ab7a02c b2952c27-9666-4f0f-8031-abb9e097104e b3cd154a-4a7c-4c17-aacd-5bb835fa47b2
b430e319-776c-403f-92b5-7a1e0bedca4f b47159ad-32f1-442f-8b29-ab86546f65e1 b491fac0-8217-4a00-9fce-26d128cf8a0e
b50c772f-2d07-46cc-9dd0-0ebe2f10c910 b518ec4e-03a8-48aa-aa3f-574cac39db0a b5f6c2d8-30a8-4d5b-96be-2a77f0440b65
b6188b4d-2a40-4ead-a9e9-f14e2a1cfa42 b6a24fd2-6470-4c0d-ba35-a162ab1c2386 b7014b23-3c92-4735-b8c6-a2bab9782868
b8da94eb-fd7a-4666-bb55-ca0ca8d3382c b8e67999-53aa-4e4a-8e34-64f899b92544 b92627d0-4eba-46e7-b04c-a77b86320aab
b9f284db-e2a9-4014-8aa5-258b6fa9698b ba107d1a-c484-4a38-b98c-4432cf296919 ba3fecc5-7243-4bf7-a954-fa0acde3a377
bac676a6-0468-4cc4-9750-38fede419d11 bb8e6c90-1454-4dd8-bf9f-542f08e493c1 bbf96708-e49d-48a6-af18-c6b70cd2519c
bc60ff04-df07-49b3-a210-9aeec94e2583 bcdd2f0c-d697-4435-8111-24445fa29dab bd276978-ba9c-4cff-8e73-96d64a06ccf4
bd62c61a-5045-4fe4-9baa-bd815cb10eb9 bf57c59f-53e2-4b93-853d-264fba90ddbf bf960216-7558-4a97-a88a-701e33c16ecc
bfadac7f-f3d2-4f24-8adf-216f13e0f53c c015e0db-d523-4cc2-b7a1-eef3da1ce30e c098cef8-c56d-44fa-98c8-0d8a18804f40
c0a25327-bff9-4ab4-9fad-851b140a2202 c0adf5f0-4b3d-4af8-b8fd-2ef9bdd08db8 c0b4dc04-66fb-41f8-b06f-c979a927e4ff
c1199b02-8ce6-4b7f-901f-354a1d241042 c1814a96-83bb-46b1-bf83-565ab08db866 c188605c-519e-4baf-b52e-8e012ee9e1b2
c25209b2-0a02-46eb-9ac2-7d9bda363e3f c268c5f7-b9ab-49f0-abac-bc34bde7473b c3bfa736-29e8-4450-be22-bfe1990900f6
c3d0b11a-803e-426c-a3be-26778a43546c c402bc2d-181f-4cf4-9355-9372898829e4 c4b1508c-9f15-4b46-b855-e5050319eb92
c5146365-75b3-4f46-b5f8-fae33b48447c c6c3f1be-d653-4ac8-83c8-d8057adb18b6 c6cf76b8-4f9b-40d0-b454-ddcc6e2367cf
c7463316-3d96-4f9a-9821-fb75c69b566e c759ee39-e54b-4bfd-b3f8-72e2edbf3e08 c7960a18-d57a-4f03-8395-240a85254512
c8b849e5-3944-4625-ab18-ebe6aa31715e c954c49f-f83c-4c64-8f1c-046acdb09864 c9b5bf4e-5bfe-4d5f-a614-efa0f625cfb6
c9e2c61f-70e6-4a07-b95f-d5bd3ad57c86 ca1f2ab6-5e0d-42cf-9aed-689f6123970b cae0413a-9f77-4430-b459-5b54617f34cd
cb0f2aa0-7728-4f96-b4af-bd36bfdf3894 ccb40902-7ae8-438f-8bbb-5e985d98d6a7 ccf5ad98-124b-4fe1-b42b-c33e70fcc926
cd814eb4-4f25-4dc2-9345-9473c4fadb7f cdf824c5-49f5-4c83-84d2-27363dd14c02 ce36d583-b7ca-4d22-9939-a5790d8464e6
ce93e87d-2999-4df1-9805-535c71a8a41c cea8cb83-8e02-44ec-8e81-d68f4cb7c597 cefc2c57-f310-4712-aafd-b2c99aa96930
cf69acda-cca9-476a-89b1-fed9eb4655c8 cf6bbd9d-0463-4942-9203-b5f72ac1280d d041427c-3747-4dcb-ac10-df922b99718c
d0a7bcef-06b6-4235-8ff9-ceedd4c6ca3a d0aed265-7894-4009-bec3-262358258641 d0bb7ac1-96c8-428f-ab5a-726fe82129aa
d0f6572a-2eb3-4088-8830-453fc1fdc936 d1aec811-da6b-4876-a4aa-595e35626e91 d2418357-99c1-4fc6-bf57-7f28e5a5750b
d2e474f3-2d57-40de-8a03-616e49a23c1e d3ad1dd9-c9c4-414e-aaa7-a5276f2fe84f d44841e6-2408-4da5-98fa-4bb890e3d5ee
d47f5c63-62ab-4160-b098-45229ab1de8a d4cdb798-32c7-4f8a-96aa-83daeb5f9267 d5e8f95a-1d0b-480d-80b7-7ef325da7e4f
d5fad560-3340-4bc4-ab28-97ecc5893637 d76a741b-7a8e-4c94-abed-108ad0e62e85 d8387c32-1967-40c5-be33-f2c2427b2e70
d89343f8-c782-449e-af85-3c3af4640b00 d8c85b13-2f77-4560-a108-8dcc8e07e04e d90719eb-094a-4a57-8746-07ad153287be
d95bff71-0481-42a5-b13d-e50e5b3cce10 d95dc379-12f0-4f89-ba3f-0cf33cffd00c d9ea3b3d-7208-4f0c-a312-b8a2a01fcb13
da138c33-ad86-432e-a055-7978e0fe96a7 dac2138e-91e6-4426-aeb8-ca5139f4d57a db9132f3-4796-407e-8156-64b7370cbd47
dc37593e-58af-449d-be80-d4fec15f8725 dd1b4d0e-31be-4bcf-b6c1-660b75182328 dddf2a23-d1b0-41c2-9276-c68d81470cc6
de2e6f17-d37d-43f9-a9bb-06edfc52247b de2fb3ff-344c-4b53-9d1f-173ee08063b5 de74bec2-7b92-4d85-bd2b-99dab20fa3b5
dedb764d-fffc-44d6-a80d-f2b2b0c72b5b df1cc6b6-c9ab-4f73-a524-0311ecccc140 dfac8332-7a4f-4957-b991-6dde72a97d9f
e00eb823-6d15-4c34-954c-291da6c515ec e01638b7-3937-4a1a-b7b5-d46338127c28 e09f86ee-87c1-419e-b020-036bae3fcba8
e0bcc4fa-458b-4202-8def-49b28b24f4ad e0beabf8-0577-4a3c-85e1-7b4096a20560 e0c4b0ce-aaa3-4e5b-b54f-84ba4804f92c
e0cca4d0-dc11-4b89-8d7c-4c2d6072ae59 e1541270-7048-4286-9dbe-ba10079c98ab e2d8c8bd-22f3-4481-a9af-4556c5aede56
e2edc8cf-5d09-4c39-923b-5c98b5842a27 e32d7d5d-deaf-4b2f-806f-4604545667c1 e3332b46-3920-44f0-817e-2357f684e506
e37bd1ee-0841-4a2b-8643-a71f7d360af2 e3ea3cd0-bdaf-416b-b65e-555e145b67e9 e41dae98-b545-4fe0-baf4-4285d638a222
e4728ede-fee0-4a09-8453-30a7f2773b53 e49590b2-c249-42a9-9f28-60f874319f2b e5063766-f852-4ee5-8fa7-9d4bf4852669
e54a6789-e237-4c7d-aa63-ea2007c35da6 e55d626c-0a68-453b-9621-4dccb7aa4038 e5750037-8c48-4478-a1bc-68b0280ee943
e58c6086-d703-40e6-94a5-021f34f8f43b e61700a1-6438-49fb-876f-db85ba4d8074 e855840e-baf7-447b-8218-c0db5b1c8338
e8b77cdd-32ad-4937-8953-9a2db75a6adc e9026680-dda9-4471-8c83-8f5ae9e25622 e9dcc6bd-91eb-4007-9470-bfbfceedd70a
ea1cb4d9-03ca-4342-8a93-9019640ea3c7 ea35763a-721e-490c-b863-e1b941997009 ea779c83-f223-4159-8562-5d3ac66ef960
eb7329a9-687e-4403-b7f0-88117146ed6c eba8eb34-e6e9-4a03-bff5-90fa99d18fb5 ecbf7e7d-7bec-4289-9874-a8ef7e9351aa
eccdb552-7bb4-4cb7-97bc-e7e2b9ccae3e ecfc42bd-bccb-43bf-a796-42dd4d8af970 ed011108-5eb6-48be-b744-c50a80964fb3
ee30328f-4ba9-4b26-aba0-a276d89ec25c ee3eb1c6-a005-41d6-b226-20df6de2175f eeb79eda-76a4-4bff-8667-a0798b32ad6e
eebd8848-8b23-4dda-a99c-b12d62952b08 ef018643-b301-4daa-b53a-68c8b4d66685 ef77ccf6-1e3c-4ab6-9da6-014ca483700c
f0343b94-23ef-480a-ad42-313af06f1f57 f10a8c34-0178-44da-a4de-0ed32f49a731 f1b5b87c-1fae-49ec-abb7-3324eee9a0d5
f2dc6d07-2b8f-47f3-8cb9-0ac07ca33aa3 f3283ee2-4962-40f2-ba07-e3f61c787053 f3965ce6-bd94-4322-ae07-b667530dab7e
f396e95e-0268-432e-901e-ab3731dc11e4 f3e23ebe-5a90-4481-88f7-573eaaa4d5c7 f553bf8a-0549-4e0c-b6a0-56c1e5fa34f8
f5d162b5-b8dc-4302-bb13-07d15319c6aa f5de6f98-920c-4ce8-9de0-4a5dc4147b7a f6915067-d08e-4eab-bf3a-034f1fda5561
f697e072-e239-4fbc-9b1c-4e00576b88b8 f6dbbb74-6cb8-4acc-9d5a-b7528312c800 f8851717-ac25-4ab8-94db-028468bb2217
f8aa3036-fd49-40f6-9322-5bd7de8879b5 f95f4ca2-be0a-4c2f-9038-46bbc3a7bfd6 f960e908-0acd-460c-83ec-64fc1666af10
f99ce37e-d403-4f04-8160-aafaf915bea5 f9dd9ae9-b87e-44ce-b9c9-0ab99b5d8928 fb75c6ab-dea3-4c2e-ba92-ce08fa44b4c1
fba2b6e3-0a9a-4776-a7dd-44c70bb091e2 fd3c33ad-b39a-4d3f-a704-bb0957410533 fd951486-f714-48ab-97d0-38257f3707e9
`.trim().split(/\s+/);

if (require.main === module) main().catch((e) => { log("Abbruch:", e.message); process.exit(1); });
module.exports = { satz, autorPasst, titelPasst, stichwortPasst, urteilIsbn, urteilTitel, isbn10aus13, isbnsAus, urteilIsbnNeu, sucheIsbnNeu, urteilIsbnAlle, sucheIsbnAlle, titelPasstGanz, teile };

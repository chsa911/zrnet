// backend/services/wikidataAuthors.js
//
// Autoren mit Wikidata abgleichen: Kandidaten suchen, eindeutig zuordnen und
// Lebensdaten, Geburtsort, Nationalität und Geschlecht abrufen.
// Gemeinsam genutzt von scripts/enrichAuthorsWikidata.js (einmaliger Abgleich,
// erzeugt Prüf-SQL) und jobs/enrichNewAuthors.js (automatisch für neue Autoren).
//
// Zuordnung, in dieser Reihenfolge (nur dann gilt ein Treffer als sicher):
//   0. über die ISBN eines Buchs: die DNB nennt die GND-Nummer des Autors,
//      Wikidata führt sie als P227                 -> "ueber_isbn"
//      ist die Person nicht in Wikidata, kommen die Daten aus der GND
//      (lobid.org)                                 -> "ueber_isbn_gnd"
//   ohne ISBN-Treffer über den Namen:
//   1. Kandidat ist ein Mensch (P31 = Q5) und Name/Alias stimmt nach
//      Normalisierung mit dem Autornamen überein
//   2. genau ein Schriftsteller-Kandidat hat ein Werk mit dem Titel eines
//      Buchs aus der Sammlung                      -> "ueber_buchtitel"
//   3. es gibt genau einen Menschen mit diesem Namen, und er ist
//      Schriftsteller/Autor (Beruf oder Autor eines Werks) -> "eindeutig"
//   einziger Schriftsteller, aber weitere Namensvettern -> "wahrscheinlich"
//   (nur Vorschlag in der Prüfliste), alles andere -> Prüfliste
//
// Nationalität: Wikidata liefert Länder (P27). Die Übersetzung in die Kürzel der
// Datenbank (D, USA, GB, RCH …) wird aus den bereits verknüpften Autoren gelernt
// (learnCountryCodes), damit sie zum bestehenden Bestand passt.

const SPARQL_URL = "https://query.wikidata.org/sparql";
const API_URL = "https://www.wikidata.org/w/api.php";
const USER_AGENT =
  process.env.WIKIDATA_USER_AGENT || "zrnet-author-enrichment/1.0 (private book collection; contact via site owner)";
const TIMEOUT_MS = 30000;

// Berufe, die als "schreibt Bücher" zählen (zusätzlich zählt: ist Autor (P50) eines Werks)
const WRITER_OCCUPATIONS = [
  "Q36180", // Schriftsteller
  "Q6625963", // Romanautor
  "Q482980", // Autor
  "Q4853732", // Kinderbuchautor
  "Q49757", // Dichter
  "Q11774202", // Essayist
  "Q1930187", // Journalist
  "Q18844224", // Science-Fiction-Schriftsteller
  "Q15949613", // Kurzgeschichtenautor
  "Q214917", // Dramatiker
  "Q28389", // Drehbuchautor
  "Q201788", // Historiker
  "Q333634", // Übersetzer
  "Q11499147", // Reiseschriftsteller
  "Q1792450", // Kunsthistoriker
  "Q4964182", // Philosoph
  "Q3332711", // Krimiautor
  "Q10297252", // Thrillerautor
  "Q12144794", // Prosaist
  "Q8178443", // Librettist
  "Q1622272", // Hochschullehrer
  "Q1281618", // Bildhauer (Kunstbände)
  "Q15980158", // Sachbuchautor
];

const MALE = "Q6581097";
const FEMALE = "Q6581072";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function norm(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/ä/g, "ae")
    .replace(/ö/g, "oe")
    .replace(/ü/g, "ue")
    .replace(/ß/g, "ss")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

// Reste aus dem ISBN-Import und Titel aus Namen entfernen (nur für den Abgleich):
// "Nafisa Verfasser] Haji", "[Autorin: Ursula Kohaupt]", "Corinna Rückert (Hg.)", "Dr. Hans Müller"
function cleanName(s) {
  return String(s || "")
    .replace(/\[(?:autor(?:in)?|hrsg\.?|hg\.?)\s*:\s*/gi, "")
    .replace(/\b(?:Verfasser(?:in)?|Mitwirkende[rn]?|Herausgeber(?:in)?|Illustrator(?:in)?|Übersetzer(?:in)?)\]/gi, "")
    .replace(/\((?:hg|hrsg|ed|eds|ill|übers)\.?\)/gi, "")
    .replace(/\b(?:Prof\.|Dr\.(?:\s*(?:med|phil|rer\.\s*nat|h\.\s*c)\.)?|Dipl\.-[A-Za-zäöü]+\.?)\s*/g, "")
    .replace(/[\[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// alle sinnvollen Schreibweisen eines Autors (für Suche und Vergleich)
function authorNames(a) {
  const first = cleanName(a.first_name);
  const last = cleanName(a.last_name);
  const disp = cleanName(a.name_display);
  const out = new Set();
  if (disp) out.add(disp);
  if (first && last) {
    out.add(`${first} ${last}`);
    out.add(`${last} ${first}`); // z. B. chinesische Namen
  }
  return [...out];
}

let lastCall = 0;
async function politeFetch(url, opts = {}, { minGapMs = 250, retries = 3 } = {}) {
  for (let attempt = 0; ; attempt++) {
    const wait = lastCall + minGapMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    let res;
    try {
      res = await fetch(url, {
        ...opts,
        headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...(opts.headers || {}) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      if (attempt >= retries) throw e;
      await sleep(2000 * (attempt + 1));
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      if (attempt >= retries) throw new Error(`wikidata_http_${res.status}`);
      const ra = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : 3000 * (attempt + 1));
      continue;
    }
    if (!res.ok) throw new Error(`wikidata_http_${res.status}`);
    return res.json();
  }
}

async function sparql(query) {
  const body = new URLSearchParams({ query, format: "json" });
  const data = await politeFetch(
    SPARQL_URL,
    { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded" } },
    { minGapMs: 1000 }
  );
  return data?.results?.bindings || [];
}

const qidOf = (uri) => String(uri || "").split("/").pop();

// Kandidaten über die Wikidata-Suche (Labels + Aliase, deutsch/englisch)
async function searchCandidates(name, { limit = 10 } = {}) {
  const params = new URLSearchParams({
    action: "wbsearchentities",
    search: name,
    language: "de",
    uselang: "de",
    type: "item",
    limit: String(limit),
    format: "json",
    origin: "*",
  });
  const data = await politeFetch(`${API_URL}?${params}`);
  return (data?.search || []).map((s) => s.id).filter((q) => /^Q\d+$/.test(q));
}

// Details zu Kandidaten: Mensch? Schriftsteller? Namen, Lebensdaten, Ort, Länder, Geschlecht
async function fetchDetails(qids) {
  const out = new Map();
  const ids = [...new Set(qids)].filter((q) => /^Q\d+$/.test(q));
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const values = chunk.map((q) => `wd:${q}`).join(" ");
    const occ = WRITER_OCCUPATIONS.map((q) => `wd:${q}`).join(" ");
    const rows = await sparql(`
      SELECT ?item ?human ?writer ?sitelinks ?name ?birth ?birthPrec ?death ?deathPrec ?placeLabel ?country ?countryLabel ?gender WHERE {
        VALUES ?item { ${values} }
        OPTIONAL { ?item wikibase:sitelinks ?sitelinks }
        BIND(EXISTS { ?item wdt:P31 wd:Q5 } AS ?human)
        BIND((EXISTS { VALUES ?o { ${occ} } ?item wdt:P106 ?o } || EXISTS { ?w wdt:P50 ?item }) AS ?writer)
        OPTIONAL { { ?item rdfs:label ?name } UNION { ?item skos:altLabel ?name }
                   FILTER(LANG(?name) IN ("de", "en", "mul", "fr", "es", "it")) }
        OPTIONAL { ?item p:P569/psv:P569 [ wikibase:timeValue ?birth; wikibase:timePrecision ?birthPrec ] }
        OPTIONAL { ?item p:P570/psv:P570 [ wikibase:timeValue ?death; wikibase:timePrecision ?deathPrec ] }
        OPTIONAL { ?item wdt:P19 ?place . ?place rdfs:label ?placeLabel FILTER(LANG(?placeLabel) = "de") }
        OPTIONAL { ?item wdt:P27 ?country . OPTIONAL { ?country rdfs:label ?countryLabel FILTER(LANG(?countryLabel) = "de") } }
        OPTIONAL { ?item wdt:P21 ?gender }
      }`);
    for (const r of rows) {
      const q = qidOf(r.item?.value);
      if (!out.has(q)) {
        out.set(q, { qid: q, human: false, writer: false, sitelinks: 0, names: new Set(), birth: null, death: null,
          place: null, countries: new Map(), gender: null });
      }
      const d = out.get(q);
      if (r.human?.value === "true") d.human = true;
      if (r.writer?.value === "true") d.writer = true;
      if (r.sitelinks?.value) d.sitelinks = Math.max(d.sitelinks, Number(r.sitelinks.value) || 0);
      if (r.name?.value) d.names.add(r.name.value);
      if (r.birth?.value && !d.birth) d.birth = { value: r.birth.value, precision: Number(r.birthPrec?.value) };
      if (r.death?.value && !d.death) d.death = { value: r.death.value, precision: Number(r.deathPrec?.value) };
      if (r.placeLabel?.value && !d.place) d.place = r.placeLabel.value;
      if (r.country?.value) d.countries.set(qidOf(r.country.value), r.countryLabel?.value || qidOf(r.country.value));
      if (r.gender?.value) {
        const g = qidOf(r.gender.value);
        d.gender = g === MALE ? "male" : g === FEMALE ? "female" : d.gender;
      }
    }
  }
  return out;
}

// Werke eines Kandidaten (für die Unterscheidung über Buchtitel)
async function fetchWorkTitles(qids) {
  const out = new Map(qids.map((q) => [q, new Set()]));
  if (!qids.length) return out;
  const rows = await sparql(`
    SELECT ?a ?l WHERE {
      VALUES ?a { ${qids.map((q) => `wd:${q}`).join(" ")} }
      ?w wdt:P50 ?a . ?w rdfs:label ?l FILTER(LANG(?l) IN ("de", "en", "mul"))
    } LIMIT 20000`);
  for (const r of rows) out.get(qidOf(r.a?.value))?.add(norm(r.l?.value));
  return out;
}

// Wikidata-Zeit -> { date: "JJJJ-MM-TT", precision: year|month|day } (nur n. Chr., ab Jahr 1)
function toDate(t) {
  if (!t?.value || !(t.precision >= 9)) return null;
  const m = /^\+?(\d{1,4})-(\d{2})-(\d{2})T/.exec(t.value);
  if (!m || t.value.startsWith("-")) return null;
  const y = m[1].padStart(4, "0");
  if (Number(y) < 1) return null;
  if (t.precision === 9) return { date: `${y}-01-01`, precision: "year" };
  if (t.precision === 10) return { date: `${y}-${m[2]}-01`, precision: "month" };
  if (m[2] === "00" || m[3] === "00") return { date: `${y}-01-01`, precision: "year" };
  return { date: `${y}-${m[2]}-${m[3]}`, precision: "day" };
}

// Länder -> Kürzel der Datenbank (aus learnCountryCodes)
function nationalityCode(countries, codeMap) {
  const codes = [];
  const unknown = [];
  for (const [q, label] of countries) {
    if (codeMap[q]) codes.push(codeMap[q]);
    else unknown.push(label);
  }
  const uniq = [...new Set(codes)];
  return { code: uniq.length === 1 ? uniq[0] : null, all: uniq, unknown };
}


/* ------------------------------------------------------------------ */
/* Über die ISBN: DNB -> GND-Nummer des Autors -> Wikidata (P227)       */
/* ------------------------------------------------------------------ */
const DNB_SRU = "https://services.dnb.de/sru/dnb";
const LOBID = "https://lobid.org/gnd";

// GND-Ländercodes (geographicAreaCode) -> Kürzel der Datenbank
const GND_AREA_CODES = {
  "XA-DE": "D", "XA-DDDE": "D", "XA-AT": "A", "XA-CH": "CH", "XA-FR": "F", "XA-IT": "I", "XA-ES": "E",
  "XA-GB": "GB", "XA-IE": "IRL", "XA-NL": "NL", "XA-BE": "B", "XA-LU": "L", "XA-SE": "S", "XA-NO": "N",
  "XA-DK": "DK", "XA-FI": "FIN", "XA-IS": "IS", "XA-PL": "PL", "XA-CZ": "CZ", "XA-SK": "SK", "XA-HU": "H",
  "XA-RU": "RUS", "XA-PT": "P", "XA-GR": "GR", "XA-HR": "HR", "XA-SI": "SLO", "XA-RO": "RO", "XA-BG": "BG",
  "XA-UA": "UA", "XB-TR": "TR", "XB-IL": "IL", "XB-JP": "J", "XB-CN": "CN", "XB-IN": "IND", "XB-IR": "IR",
  "XD-US": "USA", "XD-CA": "CDN", "XD-MX": "MEX", "XD-BR": "BR", "XD-AR": "RA", "XD-CL": "RCH", "XD-PE": "PE",
  "XD-CO": "CO", "XE-AU": "AUS", "XE-NZ": "NZ", "XC-ZA": "ZA", "XC-NG": "NGR",
};

const decodeXml = (s) =>
  String(s || "")
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

// Personen (MARC 100/700) aus den DNB-Datensätzen zu einer ISBN: [{ name, gnd, role }]
async function dnbPersonsForIsbn(isbn) {
  const params = new URLSearchParams({
    version: "1.1", operation: "searchRetrieve", recordSchema: "MARC21-xml", maximumRecords: "5", query: `num=${isbn}`,
  });
  const res = await fetch(`${DNB_SRU}?${params}`, {
    headers: { "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`dnb_http_${res.status}`);
  const xml = await res.text();
  const out = [];
  const fieldRe = /<datafield[^>]*tag="(100|700)"[^>]*>([\s\S]*?)<\/datafield>/g;
  let m;
  while ((m = fieldRe.exec(xml))) {
    const sub = (code) =>
      [...m[2].matchAll(new RegExp(`<subfield code="${code}">([\\s\\S]*?)</subfield>`, "g"))].map((x) => decodeXml(x[1]));
    const gnd = sub("0").map((v) => (/\(DE-588\)([0-9X-]+)/.exec(v) || [])[1]).find(Boolean);
    const name = sub("a")[0];
    if (gnd && name) out.push({ name, gnd, role: sub("4").join(",") });
  }
  return out;
}

// passt der DNB-Name ("Nachname, Vorname") zum Autor?
function dnbNameMatches(dnbName, author) {
  const [lastRaw, firstRaw = ""] = String(dnbName).split(",").map((x) => x.trim());
  const last = norm(lastRaw);
  const first = norm(firstRaw);
  const aLast = norm(cleanName(author.last_name));
  const aFirst = norm(cleanName(author.first_name));
  const aDisp = norm(cleanName(author.name_display));
  if (!last) return false;
  if (aLast && (aLast === last || aLast.endsWith(last) || last.endsWith(aLast))) {
    return !aFirst || !first || aFirst[0] === first[0];
  }
  return Boolean(aDisp && aDisp.includes(last) && (!first || aDisp.includes(first.slice(0, 3))));
}

// GND-Nummer des Autors über die ISBNs seiner Bücher
async function gndForAuthor(author, { maxIsbns = 3 } = {}) {
  for (const isbn of (author.isbns || []).slice(0, maxIsbns)) {
    let persons;
    try {
      persons = await dnbPersonsForIsbn(isbn);
    } catch {
      continue;
    }
    const hits = [...new Set(persons.filter((p) => dnbNameMatches(p.name, author)).map((p) => p.gnd))];
    if (hits.length === 1) return { gnd: hits[0], isbn };
  }
  return null;
}

async function qidForGnd(gnd) {
  const rows = await sparql(`SELECT ?item WHERE { ?item wdt:P227 "${gnd.replace(/[^0-9X-]/g, "")}" }`);
  const qids = [...new Set(rows.map((r) => qidOf(r.item?.value)))];
  return qids.length === 1 ? qids[0] : null;
}

// GND-Personendaten über lobid.org (wenn Wikidata die Person nicht kennt)
function gndDate(v) {
  const s = String(Array.isArray(v) ? v[0] || "" : v || "").trim();
  let m;
  if ((m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) return { date: s, precision: "day" };
  if ((m = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(s))) return { date: `${m[3]}-${m[2]}-${m[1]}`, precision: "day" };
  if ((m = /^(\d{4})-(\d{2})$/.exec(s))) return { date: `${m[1]}-${m[2]}-01`, precision: "month" };
  if ((m = /^(\d{4})$/.exec(s))) return { date: `${m[1]}-01-01`, precision: "year" };
  return null;
}

async function lobidPerson(gnd) {
  const res = await fetch(`${LOBID}/${encodeURIComponent(gnd)}.json`, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const j = await res.json();
  const wdq = (j.sameAs || []).map((x) => (/wikidata\.org\/entity\/(Q\d+)/.exec(x?.id || "") || [])[1]).find(Boolean) || null;
  const g = String(j.gender?.[0]?.id || "");
  const areas = [...new Set((j.geographicAreaCode || [])
    .map((a) => (/#(X[A-Z]-[A-Z]+)/.exec(a?.id || "") || [])[1])
    .map((c) => (c && c.startsWith("XA-DE") ? "XA-DE" : c))
    .filter(Boolean))];
  const codes = [...new Set(areas.map((c) => GND_AREA_CODES[c]).filter(Boolean))];
  return {
    qid: wdq,
    name: j.preferredName || null,
    data: {
      gnd_id: gnd,
      birth: gndDate(j.dateOfBirth),
      death: gndDate(j.dateOfDeath),
      place_of_birth: j.placeOfBirth?.[0]?.label || null,
      author_nationality: codes.length === 1 ? codes[0] : null,
      male_female: g.endsWith("#male") ? "male" : g.endsWith("#female") ? "female" : null,
    },
    note: codes.length > 1 ? `GND nennt mehrere Länder: ${codes.join("/")}` : "",
  };
}

/**
 * Einen Autor zuordnen.
 * author: { id, first_name, last_name, name_display, titles: [Buchtitel] }
 * Ergebnis: { status, qid?, data?, candidates, note }
 *   status: ueber_buchtitel | eindeutig   -> sicher (werden übernommen)
 *           wahrscheinlich | einziger_mensch | mehrdeutig | kein_schriftsteller
 *                                        -> Vorschlag (qid) für die Prüfliste
 *           kein_treffer
 */
async function matchAuthor(author, codeMap) {
  // 1. über die ISBN: DNB kennt die GND-Nummer des Autors -> eindeutig
  if ((author.isbns || []).length) {
    const g = await gndForAuthor(author).catch(() => null);
    if (g) {
      const lob = await lobidPerson(g.gnd).catch(() => null);
      // Wikidata hat Vorrang; was dort fehlt, ergänzt die GND
      const withGndGaps = (r) => {
        r.data.gnd_id = g.gnd;
        const filled = [];
        for (const k of ["birth", "death", "place_of_birth", "author_nationality", "male_female"]) {
          if (!r.data[k] && lob?.data?.[k]) {
            r.data[k] = lob.data[k];
            filled.push({ birth: "Geburtsdatum", death: "Todesdatum", place_of_birth: "Geburtsort",
              author_nationality: "Nationalität", male_female: "Geschlecht" }[k]);
          }
        }
        if (filled.length) r.note = [r.note, `aus der GND ergänzt: ${filled.join(", ")}`].filter(Boolean).join("; ");
        return r;
      };
      const qid = (await qidForGnd(g.gnd).catch(() => null)) || lob?.qid || null;
      if (qid) {
        const det = (await fetchDetails([qid])).get(qid);
        if (det) {
          const r = withGndGaps(dataFromDetail(det, codeMap));
          return { status: "ueber_isbn", qid, candidates: [`${qid} (GND ${g.gnd}, ISBN ${g.isbn})`], ...r };
        }
      }
      if (lob) {
        if (lob.qid) lob.data.wikidata_id = lob.qid; // GND verweist auf Wikidata, Details dort nicht abrufbar
        return { status: "ueber_isbn_gnd", qid: lob.qid || null, gnd: g.gnd, candidates: [`GND ${g.gnd} ${lob.name || ""} (ISBN ${g.isbn})`],
          note: [lob.qid ? "Daten aus der GND (Wikidata-Eintrag laut GND)" : "nicht in Wikidata, Daten aus der GND", lob.note]
            .filter(Boolean).join("; "), data: lob.data };
      }
    }
  }

  // 2. über den Namen
  const names = authorNames(author);
  if (!names.length) return { status: "kein_treffer", candidates: [], note: "kein Name" };
  const wanted = new Set(names.map(norm));
  const byFame = (a, b) => (b.sitelinks || 0) - (a.sitelinks || 0);
  const yearOf = (t) => (/(-?\d{1,4})-\d{2}-\d{2}T/.exec(t?.value || "") || [])[1];

  const qids = new Set();
  const searchNames = new Set(names.slice(0, 2));
  for (const n of names.slice(0, 2)) {
    // "A.E. Johann" -> "A. E. Johann" und "AE Johann"
    const spaced = n.replace(/\b([A-ZÄÖÜ])\.(?=[A-ZÄÖÜ])/g, "$1. ");
    if (spaced !== n) searchNames.add(spaced);
  }
  for (const n of searchNames) for (const q of await searchCandidates(n)) qids.add(q);
  if (!qids.size) return { status: "kein_treffer", candidates: [], note: "Wikidata kennt den Namen nicht" };

  const details = await fetchDetails([...qids]);
  const persons = [...details.values()].filter((d) => d.human && [...d.names].some((n) => wanted.has(norm(n))));
  const writers = persons.filter((d) => d.writer);
  const describe = (d) =>
    `${d.qid} ${[...d.names].find((n) => wanted.has(norm(n))) || [...d.names][0] || ""}` +
    `${yearOf(d.birth) ? ` *${yearOf(d.birth).replace(/^\+/, "")}` : ""}` +
    `${d.writer ? "" : " (kein Schriftsteller)"}${d.sitelinks ? ` [${d.sitelinks} Wiki]` : ""}`;
  const candidates = persons.map(describe);

  // Werke der Schriftsteller-Kandidaten mit den Buchtiteln der Sammlung vergleichen
  const titles = (author.titles || []).map(norm).filter((t) => t.length >= 4);
  let titleHits = [];
  if (writers.length && titles.length) {
    const works = await fetchWorkTitles(writers.map((w) => w.qid));
    titleHits = writers.filter((w) => titles.some((t) => works.get(w.qid)?.has(t)));
  }

  let chosen = null;
  let status = null;
  if (titleHits.length === 1) {
    chosen = titleHits[0];
    status = "ueber_buchtitel"; // ein Werk mit dem Titel eines Buchs aus der Sammlung
  } else if (writers.length === 1 && persons.length === 1) {
    chosen = writers[0];
    status = "eindeutig"; // einziger Mensch mit diesem Namen, und er schreibt
  } else if (writers.length === 1) {
    chosen = writers[0];
    status = "wahrscheinlich"; // einziger Schriftsteller, aber weitere Namensvettern
  } else if (writers.length > 1) {
    const top = [...writers].sort(byFame)[0];
    return { status: "mehrdeutig", qid: top.qid, candidates,
      note: `${writers.length} Schriftsteller mit diesem Namen, kein Buchtitel passt – Vorschlag: der bekannteste` };
  } else if (persons.length === 1) {
    return { status: "einziger_mensch", qid: persons[0].qid, candidates,
      note: "einziger Mensch mit diesem Namen, bei Wikidata aber nicht als Schriftsteller eingetragen" };
  } else if (persons.length) {
    // kein Vorschlag: bei Namensvettern ohne Schriftsteller ist "der bekannteste" oft der falsche
    return { status: "kein_schriftsteller", qid: null, candidates,
      note: "mehrere Personen, keine als Schriftsteller eingetragen – bitte selbst wählen (Q-Nummer eintragen)" };
  } else {
    return { status: "kein_treffer", candidates: [], note: "kein Mensch mit genau diesem Namen" };
  }

  return { status, qid: chosen.qid, candidates, ...dataFromDetail(chosen, codeMap) };
}

/** Wikidata-Details -> { data, note } im Format der Tabelle authors */
function dataFromDetail(d, codeMap) {
  const nat = nationalityCode(d.countries, codeMap || {});
  return {
    note: [
      nat.all.length > 1 ? `mehrere Nationalitäten: ${nat.all.join("/")}` : "",
      nat.unknown.length ? `Land ohne Kürzel: ${nat.unknown.join(", ")}` : "",
    ].filter(Boolean).join("; "),
    data: {
      wikidata_id: d.qid,
      birth: toDate(d.birth),
      death: toDate(d.death),
      place_of_birth: d.place || null,
      author_nationality: nat.code,
      male_female: d.gender || null,
    },
  };
}

/**
 * Länder-QID -> Kürzel aus den bereits verknüpften Autoren lernen.
 * Zählt nur Autoren mit genau einer Staatsangehörigkeit; ein Kürzel gilt,
 * wenn es bei mindestens 2 Autoren und in >= 70 % der Fälle vorkommt.
 */
async function learnCountryCodes(pool) {
  const { rows } = await pool.query(`
    SELECT wikidata_id, author_nationality
    FROM public.authors
    WHERE wikidata_id IS NOT NULL AND nullif(btrim(author_nationality), '') IS NOT NULL`);
  const natOf = new Map(rows.map((r) => [r.wikidata_id, r.author_nationality.trim()]));
  const qids = [...natOf.keys()];
  const countriesOf = new Map();
  for (let i = 0; i < qids.length; i += 200) {
    const chunk = qids.slice(i, i + 200);
    const res = await sparql(`SELECT ?p ?c WHERE { VALUES ?p { ${chunk.map((q) => `wd:${q}`).join(" ")} } ?p wdt:P27 ?c }`);
    for (const r of res) {
      const p = qidOf(r.p.value);
      if (!countriesOf.has(p)) countriesOf.set(p, new Set());
      countriesOf.get(p).add(qidOf(r.c.value));
    }
  }
  const tally = {};
  for (const [p, cs] of countriesOf) {
    if (cs.size !== 1) continue;
    const c = [...cs][0];
    const code = natOf.get(p);
    tally[c] = tally[c] || {};
    tally[c][code] = (tally[c][code] || 0) + 1;
  }
  const map = {};
  for (const [c, codes] of Object.entries(tally)) {
    const total = Object.values(codes).reduce((s, n) => s + n, 0);
    const [best, n] = Object.entries(codes).sort((a, b) => b[1] - a[1])[0];
    if (n >= 2 && n / total >= 0.7) map[c] = best;
  }
  return map;
}

/** Autoren mit einer bestimmten GND-Nummer (Dubletten-Warnung) */
async function gndOwners(pool, gnds, cols) {
  if (!gnds.length || !cols?.has("gnd_id")) return new Map();
  const { rows } = await pool.query(
    `SELECT gnd_id, id::text AS id, name_display FROM public.authors WHERE gnd_id = ANY($1::text[])`, [gnds]);
  return new Map(rows.map((r) => [r.gnd_id, r]));
}

/** Autoren, deren Wikidata-ID schon vergeben ist (Dubletten-Warnung) */
async function qidOwners(pool, qids) {
  if (!qids.length) return new Map();
  const { rows } = await pool.query(
    `SELECT wikidata_id, id::text AS id, name_display FROM public.authors WHERE wikidata_id = ANY($1::text[])`,
    [qids]
  );
  return new Map(rows.map((r) => [r.wikidata_id, r]));
}

/** Autoren laden, die noch nicht verknüpft sind (mit ihren Buchtiteln) */
async function loadUnlinkedAuthors(pool, { since = null, limit = null, ids = null } = {}) {
  const params = [];
  const where = [`a.wikidata_id IS NULL`, `a.author_kind = 'person'`];
  if (since) {
    params.push(since);
    where.push(`a.created_at >= $${params.length}::timestamptz`);
  }
  if (ids?.length) {
    params.push(ids);
    where.push(`a.id = ANY($${params.length}::uuid[])`);
  }
  const { rows } = await pool.query(
    `
    SELECT a.id::text AS id, a.first_name, a.last_name, a.name_display, a.created_at,
           array_remove(array_agg(DISTINCT b.title_display), NULL) AS titles,
           array_remove(array_agg(DISTINCT nullif(regexp_replace(upper(coalesce(b.isbn13, b.isbn10, b.isbn13_raw, '')), '[^0-9X]', '', 'g'), '')), NULL) AS isbns
    FROM public.authors a
    LEFT JOIN public.books b ON b.author_id = a.id
    WHERE ${where.join(" AND ")}
    GROUP BY a.id
    ORDER BY count(b.id) DESC, a.created_at DESC
    ${limit ? `LIMIT ${Number(limit)}` : ""}`,
    params
  );
  return rows;
}

/**
 * UPDATE für einen Treffer: setzt nur leere Felder. Bezieht sich nur auf Spalten,
 * die es gibt (cols = Set der Spaltennamen von public.authors).
 * Rückgabe: { sql, params } für pool.query bzw. als Text fürs Prüf-SQL.
 */
function buildUpdate(authorId, data, cols) {
  const sets = [];
  const params = [authorId];
  const p = (v) => {
    params.push(v);
    return `$${params.length}`;
  };
  if (data.wikidata_id && cols.has("wikidata_id")) sets.push(`wikidata_id = coalesce(wikidata_id, ${p(data.wikidata_id)})`);
  if (data.gnd_id && cols.has("gnd_id")) sets.push(`gnd_id = coalesce(gnd_id, ${p(data.gnd_id)})`);
  for (const [col, d] of [["birth_date", data.birth], ["death_date", data.death]]) {
    if (!d || !cols.has(col)) continue;
    sets.push(`${col} = coalesce(${col}, ${p(d.date)}::date)`);
    if (cols.has(`${col}_precision`)) {
      sets.push(`${col}_precision = CASE WHEN ${col} IS NULL THEN ${p(d.precision)}::public.date_precision ELSE ${col}_precision END`);
    }
  }
  for (const col of ["place_of_birth", "author_nationality", "male_female"]) {
    if (data[col] && cols.has(col)) sets.push(`${col} = coalesce(nullif(btrim(${col}), ''), ${p(data[col])})`);
  }
  const where = [`id = $1::uuid`];
  if (data.wikidata_id) {
    where.push(`(wikidata_id IS NULL OR wikidata_id = ${p(data.wikidata_id)})`);
    where.push(`NOT EXISTS (SELECT 1 FROM public.authors o WHERE o.wikidata_id = ${p(data.wikidata_id)} AND o.id <> $1::uuid)`);
  }
  if (data.gnd_id && cols.has("gnd_id")) {
    where.push(`NOT EXISTS (SELECT 1 FROM public.authors o WHERE o.gnd_id = ${p(data.gnd_id)} AND o.id <> $1::uuid)`);
  }
  const sql = `UPDATE public.authors SET ${sets.join(", ")} WHERE ${where.join(" AND ")}`;
  return { sql, params };
}

async function authorColumns(pool) {
  const { rows } = await pool.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'authors'`
  );
  return new Set(rows.map((r) => r.column_name));
}

const SAFE_STATUSES = new Set(["ueber_isbn", "ueber_isbn_gnd", "ueber_buchtitel", "eindeutig"]);

module.exports = {
  SAFE_STATUSES,
  norm,
  cleanName,
  authorNames,
  toDate,
  nationalityCode,
  matchAuthor,
  dataFromDetail,
  fetchDetails,
  learnCountryCodes,
  qidOwners,
  gndOwners,
  loadUnlinkedAuthors,
  buildUpdate,
  authorColumns,
  // für Tests
  _internals: { searchCandidates, fetchDetails, fetchWorkTitles, sparql, dnbPersonsForIsbn, dnbNameMatches, gndForAuthor, qidForGnd, lobidPerson, gndDate },
};

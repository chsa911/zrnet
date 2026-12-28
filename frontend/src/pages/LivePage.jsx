// frontend/src/pages/LivePage.jsx
// Live-Ansicht für TikTok LIVE Studio: christopherspages.com/live
//
// Zeigt das erste Buch der Live-Warteschlange (ältester Cover-Upload, noch im Lager,
// ohne Barcode – siehe GET /api/admin/live/current) groß mit Cover, Titel, Autor, Verlag
// und Seiten, dazu "Noch N in der Kiste". Wird das Buch registriert (Barcode) oder auf der
// Steuerseite als Müll markiert, erscheint nach wenigen Sekunden automatisch das nächste.
//
// Jahr (Erstveröffentlichung + Ausgabe von) und "★ Wusstest du?" (Kommentar) bleiben
// verdeckt, bis sie auf /live/control aufgedeckt werden. Dieser Zustand kommt aus
// GET /api/admin/live/state (nur Server-Speicher, keine DB-Abfrage) und wird deshalb
// alle STATE_POLL_MS abgefragt.
//
// Polling bewusst ohne utils/politePoll: Beim Streamen bewegt niemand die Maus in
// diesem Fenster. Damit Neon trotzdem schlafen kann, wird nur bei sichtbarem Tab
// geladen und das Polling endet nach MAX_RUNTIME_MS automatisch (Seite neu laden = weiter).
//
// Das Buch selbst (mit Cover) liegt unter der Live-Kamera. Diese Ansicht zeigt deshalb:
//   - Ruhe: nur den Aufruf zum Mitraten ("Was hat es gekostet? Wann wurde es gedruckt?")
//   - Roulette: die Scheibe groß (Preis bzw. Druckjahr), danach ggf. "Erstmals erschienen"
//   - Probelesen: jetzt ist das Cover ab – Cover-Foto + Buchdaten + Uhr
// (siehe PriceRoulette.jsx).
//
// Feuerwerk: "🎆 Richtig geraten!" auf /live/control zeigt ein paar Sekunden Feuerwerk mit dem
// Namen des Gewinners (siehe LiveFireworks.jsx).
//
// Probelesen: auf /live/control gestartet, zeigt unten "📖 Probelesen" mit Uhr und
// "Behalten oder Müll? Stimmt ab!". Die Roulette-Scheibe verschwindet dabei.
//
// Entscheidung: Nach "Behalten" (Barcode vergeben) bzw. "Müll" zeigt die Ansicht 10 Sekunden
// das Ergebnis – "Behalten ✔" mit dem Barcode groß oder "Aussortiert ✗" – danach das nächste Buch.
//
// URL-Parameter (optional):
//   ?poll=8        Sekunden zwischen den Abfragen der Warteschlange (3–60, Standard 8)
//   ?theme=light   helles Design statt dunkel
//   ?bare=1        ohne Kopf- und Fußzeile (wenn LIVE Studio Titel/Logo schon selbst einblendet)
import React, { useEffect, useRef, useState } from "react";
import { apiUrl } from "../api/apiRoot";
import PriceRoulette from "../components/PriceRoulette";
import LiveFireworks from "../components/LiveFireworks";

const MAX_RUNTIME_MS = 4 * 60 * 60_000;
const RESULT_MS = 10_000;

// Sekundentakt nur, solange etwas läuft (Uhr beim Probelesen, Ergebnis-Anzeige)
function useTick(on) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!on) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

// Autorenzeile auf Englisch: "German author · 1842–1912" (Nationalität steht im System auf Deutsch)
const NATIONALITY_EN = {
  deutsch: "German", deutschland: "German", "österreichisch": "Austrian", "österreich": "Austrian",
  schweizerisch: "Swiss", schweiz: "Swiss", amerikanisch: "American", usa: "American", "us-amerikanisch": "American",
  britisch: "British", englisch: "English", "schottisch": "Scottish", irisch: "Irish", "französisch": "French",
  frankreich: "French", italienisch: "Italian", spanisch: "Spanish", russisch: "Russian", schwedisch: "Swedish",
  norwegisch: "Norwegian", "dänisch": "Danish", "niederländisch": "Dutch", kanadisch: "Canadian",
  australisch: "Australian", japanisch: "Japanese", polnisch: "Polish", tschechisch: "Czech",
  "türkisch": "Turkish", israelisch: "Israeli", brasilianisch: "Brazilian", kolumbianisch: "Colombian",
  argentinisch: "Argentinian", chilenisch: "Chilean", indisch: "Indian", chinesisch: "Chinese", "ungarisch": "Hungarian",
  finnisch: "Finnish", belgisch: "Belgian", portugiesisch: "Portuguese", griechisch: "Greek", marokkanisch: "Moroccan",
};
const yearOf = (d) => (d ? String(d).slice(0, 4).replace(/^0+/, "") : "");
function authorLine(b) {
  const nat = b.authorNationality ? NATIONALITY_EN[String(b.authorNationality).trim().toLowerCase()] || null : null;
  const by = yearOf(b.authorBirth);
  const dy = yearOf(b.authorDeath);
  const life = by && dy ? `${by}–${dy}` : by ? `born ${by}` : "";
  return [nat ? `${nat} author` : null, life || null].filter(Boolean).join(" · ");
}
// Sprach-Kennzeichen: "Original language: EN" bzw. "Translated from EN" (Ausgabe in anderer Sprache)
// Englischer Titel (offizielle Ausgabe, unsere Übersetzung oder englisches Original); sonst Original
function roulQuestion(kind) {
  return kind === "year"
    ? "When was this copy printed?"
    : kind === "new"
    ? "What did it cost new in the store?"
    : kind === "used"
    ? "What do people ask for it online, used?"
    : "What did it cost at the flea market?";
}

function englishTitle(b) {
  return b?.titleEn || b?.title || "";
}

function isEnglish(b) {
  return String(b?.originalLanguage || b?.language || "").toLowerCase() === "en";
}

function langBadge(b) {
  const code = (x) => String(x || "").trim().slice(0, 5).toUpperCase();
  const orig = code(b.originalLanguage || b.language);
  const copy = code(b.language);
  if (!orig) return null;
  return copy && copy !== orig ? `Translated from ${orig}` : `Original language: ${orig}`;
}
const TITLE_EN_KIND = { official: "English edition", free: "our translation", original: "original title" };

const mmss = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const STATE_POLL_MS = 2000;

function readParams() {
  const sp = new URLSearchParams(window.location.search);
  const poll = Math.min(60, Math.max(3, Number(sp.get("poll")) || 8));
  return { pollMs: poll * 1000, light: sp.get("theme") === "light", bare: sp.get("bare") === "1" };
}

export default function LivePage() {
  const [{ pollMs, light, bare }] = useState(readParams);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [stopped, setStopped] = useState(false);
  const [fresh, setFresh] = useState(false);
  const lastId = useRef(null);
  const reloadRef = useRef(() => {});
  const [live, setLive] = useState(null);

  useEffect(() => {
    const prevTitle = document.title;
    document.title = "Live – Flohmarkt-Roulette";
    return () => {
      document.title = prevTitle;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    let inflight = false;
    let freshTimer = null;
    const startedAt = Date.now();

    const load = async () => {
      if (inflight || document.visibilityState !== "visible") return;
      if (Date.now() - startedAt > MAX_RUNTIME_MS) {
        setStopped(true);
        return;
      }
      inflight = true;
      try {
        const r = await fetch(apiUrl("/admin/live/current"), {
          credentials: "include",
          cache: "no-store",
          headers: { Accept: "application/json" },
        });
        if (r.status === 401) throw new Error("Admin-Sitzung abgelaufen – bitte neu anmelden.");
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        if (!alive) return;
        const id = j?.book?.id || null;
        if (lastId.current && id && id !== lastId.current) {
          setFresh(true);
          clearTimeout(freshTimer);
          freshTimer = setTimeout(() => alive && setFresh(false), 6000);
        }
        lastId.current = id;
        setData(j);
        setError("");
      } catch (e) {
        if (alive) setError(e?.message || "Keine Verbindung");
      } finally {
        inflight = false;
      }
    };

    reloadRef.current = load;
    load();
    const timer = setInterval(load, pollMs);
    const onVis = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      alive = false;
      clearInterval(timer);
      clearTimeout(freshTimer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [pollMs]);

  // Aufgedeckt ja/nein: leichtgewichtiger Zustand ohne Datenbank, darum häufiger abfragen
  useEffect(() => {
    let alive = true;
    const startedAt = Date.now();
    const load = async () => {
      if (document.visibilityState !== "visible" || Date.now() - startedAt > MAX_RUNTIME_MS) return;
      try {
        const r = await fetch(apiUrl("/admin/live/state"), { credentials: "include", cache: "no-store" });
        if (r.ok && alive) setLive(await r.json());
      } catch {
        /* nächster Versuch */
      }
    };
    load();
    const timer = setInterval(load, STATE_POLL_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, []);

  const book = data?.book || null;
  const stock = (data?.mode || live?.mode) === "stock";
  const studio = (live?.mode || data?.mode) === "studio";
  // Photo Studio: bei jeder Änderung (neues Foto zugeschnitten, Seiten aufgedeckt, Modus) sofort neu laden
  const liveAt = live?.at || 0;
  const liveMode = live?.mode || null;
  useEffect(() => {
    if (liveMode === "studio" || data?.mode === "studio") reloadRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveAt, liveMode]);
  const hidden = !!book?.hidden; // Bestand, Cover noch nicht aufgedeckt
  const storyText = book && live?.storyBookId === book.id ? live.storyText : "";
  const reading = book && live?.reading?.bookId === book.id ? live.reading : null;
  // Ergebnis (Behalten/Müll): im Photo Studio bleibt es stehen, bis das nächste Buch beginnt;
  // in der Kiste/im Bestand kommt sofort das nächste Buch, dort RESULT_MS lang.
  const studioNow = (live?.mode || data?.mode) === "studio";
  const result =
    live?.result &&
    (studioNow ? !!book && live.result.bookId === book.id : Date.now() - live.result.at < RESULT_MS)
      ? live.result
      : null;
  // "Will I read it?" – Vorhersage der Zuschauer, bis die Entscheidung fällt
  const prophecy = book && live?.prophecy?.bookId === book.id && !result ? live.prophecy : null;
  // KI-Prognose: verdeckt nur "locked in", nach dem Aufdecken Zahl und Gründe
  const ai = book && live?.ai?.bookId === book.id ? live.ai : null;
  const aiShown = ai && ai.revealed && ai.data && !result ? ai.data : null;
  // Cover-Werkstatt im Live: "Restoring the cover …", danach 7 s Vorher -> Nachher
  const cf = live?.coverFix && book && live.coverFix.bookId === book.id ? live.coverFix : null;
  const now = useTick(!!reading || !!result || !!cf || !!prophecy);
  const fix = cf && (cf.phase === "working" || now - cf.at < 7000) ? cf : null;
  // Beim Probelesen tritt die Roulette-Scheibe zurück
  const roul =
    book && live?.roulette?.bookId === book.id && !(reading && reading.at > live.roulette.at) ? live.roulette : null;
  // Jahr sichtbar: auf der Steuerseite aufgedeckt, oder das Jahres-Roulette ist stehen geblieben
  const yearShown =
    !!(book && live?.yearBookId === book.id) ||
    !!(roul && roul.kind === "year" && Date.now() - roul.at >= roul.dur * 1000);
  // Seite neu geladen, Dreh aber längst vorbei: gleich das Ergebnis zeigen statt nochmal zu drehen
  const roulSkip = roul ? Date.now() - roul.at > (roul.dur + 5) * 1000 : false;
  // Feuerwerk nur kurz nach dem Auslösen zeigen (nicht nach einem Neuladen der Seite wiederholen)
  const fire = live?.celebrate && Date.now() - live.celebrate.at < 7000 ? live.celebrate : null;
  const printed = book ? book.editionYear || book.year || null : null;
  // Im Bestand ist das Buch nach dem Aufdecken kein Rätsel mehr: Jahre gleich zeigen
  const yearsOpen = yearShown || (stock && !hidden);
  const meta = book && !hidden
    ? [
        book.genre ? { k: "Genre", v: book.genre } : null,
        book.publisher ? { k: "Publisher", v: book.publisher } : null,
        book.pages ? { k: "Pages", v: book.pages } : null,
        // Geraten wird das Jahr dieses Exemplars ("Ausgabe von"); weicht die Ersterscheinung ab,
        // kommt sie nach dem Aufdecken als Pointe dazu.
        { k: "This copy printed", v: yearsOpen && printed ? printed : "? – guess!", guess: !(yearsOpen && printed) },
        yearsOpen && book.year && String(book.year) !== String(printed)
          ? { k: "First published", v: book.year, first: true }
          : null,
      ].filter(Boolean)
    : [];

  // Buchkarte (Probelesen, Bestand aufgedeckt): Cover-Foto + alles auf Englisch
  const card = book && !hidden ? (
    <section key={book.id} className="zr-live__book">
      <div className="zr-live__coverWrap">
        <img className="zr-live__cover" src={book.cover} alt="" />
      </div>
      <div className="zr-live__text">
        {book.author ? (
          <div className="zr-live__author">
            {book.author}
            {authorLine(book) ? <small>{authorLine(book)}</small> : null}
          </div>
        ) : null}
        {/* Live auf Englisch: englischer Titel groß, Originaltitel klein darunter */}
        <h1 className="zr-live__title">{englishTitle(book) || "Untitled"}</h1>
        {book.titleEn && book.titleEn !== book.title && book.title ? (
          <div className="zr-live__origTitle">
            Original title: “{book.title}”{book.titleEnKind ? <small>{TITLE_EN_KIND[book.titleEnKind] || ""}</small> : null}
          </div>
        ) : null}
        {langBadge(book) ? <div className="zr-live__lang">{langBadge(book)}</div> : null}
        {/* Live auf Englisch: Untertitel übersetzt; ohne Übersetzung nur bei englischen Büchern */}
        {book.subtitleEn || (book.subtitle && isEnglish(book)) ? (
          <div className="zr-live__subtitle">{book.subtitleEn || book.subtitle}</div>
        ) : null}
        <dl className="zr-live__meta">
          {meta.map((m) => (
            <div key={m.k} className={m.guess ? "is-guess" : m.first ? "is-first" : undefined}>
              <dt>{m.k}</dt>
              <dd>{m.v}</dd>
            </div>
          ))}
        </dl>
      </div>
    </section>
  ) : null;

  // Roulette-Bühne (Kiste, Bestand, Photo Studio): das Buch liegt unter der Kamera, hier die Scheibe
  const stage = roul && book ? (
        <section key={book.id} className="zr-live__stage">
          <div className="zr-live__ask">{roulQuestion(roul.kind)}</div>
          <div className="zr-live__wheel">
            <PriceRoulette
              key={roul.at}
              kind={roul.kind}
              segs={roul.segs}
              target={roul.target}
              dur={roul.dur}
              jitter={roul.jitter}
              spinKey={roul.at}
              skip={roulSkip}
              compare={roul.compare || null}
            />
          </div>
          {roul.kind === "year" && yearShown && book.year && String(book.year) !== String(printed) ? (
            <div className="zr-live__first">
              First published: <b>{book.year}</b>
            </div>
          ) : null}
        </section>
  ) : null;

  // Bestand: verdecktes Seitenbündel
  const mystery = (
    <section key={book?.id || "none"} className="zr-live__idle">
      <div className="zr-live__idleQ">{book ? "Mystery bundle" : "Grab a bundle"}</div>
      <div className="zr-live__idleHint">
        {book ? "Which book was this? Guess the title, genre or year in the chat!" : "Pages only – the cover lives on screen."}
      </div>
    </section>
  );

  return (
    <main className={`zr-live${light ? " is-light" : ""}${bare ? " is-bare" : ""}`}>
      <style>{CSS}</style>

      <header className="zr-live__top">
        <span className="zr-live__brand">
          Flohmarkt-<b>Roulette</b>
        </span>
        <span className="zr-live__count">
          {studio ? (
            <>📸 Photo Studio</>
          ) : stock ? (
            <>
              Reading pile: <b>{data?.remaining ?? "–"}</b>
            </>
          ) : (
            <>
              <b>{data?.remaining ?? "–"}</b> in the box
            </>
          )}
        </span>
      </header>

      {studio ? (
        // Photo Studio: frisch fotografiertes Cover, automatisch zugeschnitten; Seitenzahl raten,
        // danach Preis/Jahr verdeckt eingegeben -> Roulette
        !book ? (
          <section className="zr-live__idle">
            <div className="zr-live__idleQ">📸 Photo Studio</div>
            <div className="zr-live__idleHint">Next cover coming up – watch the camera!</div>
          </section>
        ) : (
          // Ist das Cover geprüft, braucht es keinen Platz mehr: das Rad dreht an seiner Stelle,
          // die Buchinfos bleiben rechts stehen.
          <section key={book.id} className={`zr-live__book${fresh ? " is-fresh" : ""}${roul ? " is-roul" : ""}`}>
            <div className="zr-live__coverWrap">
              {roul ? (
                <div className="zr-live__wheelSlot">
                  <PriceRoulette
                    key={roul.at}
                    kind={roul.kind}
                    segs={roul.segs}
                    target={roul.target}
                    dur={roul.dur}
                    jitter={roul.jitter}
                    spinKey={roul.at}
                    skip={roulSkip}
                    compare={roul.compare || null}
                  />
                </div>
              ) : book.cover ? (
                <img className="zr-live__cover" src={book.cover} alt="" />
              ) : (
                <div className="zr-live__develop">Developing the photo …</div>
              )}
            </div>
            <div className="zr-live__text">
              {book.author ? <div className="zr-live__author">{book.author}</div> : null}
              <h1 className="zr-live__title">{englishTitle(book) || "New arrival"}</h1>
              {book.titleEn && book.titleEn !== book.title && book.title ? (
                <div className="zr-live__origTitle">Original title: “{book.title}”</div>
              ) : null}
              {langBadge(book) ? <div className="zr-live__lang">{langBadge(book)}</div> : null}
              <dl className="zr-live__meta">
                {book.genre ? (
                  <div>
                    <dt>Genre</dt>
                    <dd>{book.genre}</dd>
                  </div>
                ) : null}
                {book.publisher ? (
                  <div>
                    <dt>Publisher</dt>
                    <dd>{book.publisher}</dd>
                  </div>
                ) : null}
                <div className={book.pages == null ? "is-guess" : undefined}>
                  <dt>Pages</dt>
                  <dd>{book.pages != null ? book.pages : "? – guess!"}</dd>
                </div>
              </dl>
              {roul ? (
                <div className="zr-live__studioAsk">{roulQuestion(roul.kind)}</div>
              ) : book.pages == null ? (
                <div className="zr-live__studioAsk">How many pages? Drop your guess in the chat!</div>
              ) : null}
              {roul && roul.kind === "year" && yearShown && book.year && String(book.year) !== String(printed) ? (
                <div className="zr-live__first">
                  First published: <b>{book.year}</b>
                </div>
              ) : null}
            </div>
          </section>
        )
      ) : !book ? (
        stock ? (
          mystery
        ) : (
          <section className="zr-live__empty">{data ? "The box is empty – thanks for watching!" : "Loading …"}</section>
        )
      ) : roul && !reading ? (
        stage
      ) : hidden ? (
        mystery
      ) : reading || stock ? (
        card
      ) : (
        // Ruhe (neue Bücher): Buch liegt unter der Kamera, hier nur der Aufruf zum Mitraten
        <section key={book.id} className={`zr-live__idle${fresh ? " is-fresh" : ""}`}>
          {fresh ? <span className="zr-live__new">Next book</span> : null}
          <div className="zr-live__idleQ">
            What did it cost?
            <br />
            When was it printed?
          </div>
          {yearShown && printed ? (
            <div className="zr-live__idleYear">
              Printed <b>{printed}</b>
              {book.year && String(book.year) !== String(printed) ? <span>First published {book.year}</span> : null}
            </div>
          ) : (
            <div className="zr-live__idleHint">The wheel spins in a moment – drop your guess in the chat!</div>
          )}
        </section>
      )}

      {reading ? (
        <aside key={reading.at} className="zr-live__reading">
          <span className="zr-live__readHead">📖 Tryout read</span>
          {reading.minutes ? (
            <span className={`zr-live__clock${reading.at + reading.minutes * 60_000 - now <= 30_000 ? " is-end" : ""}`}>
              {mmss(reading.at + reading.minutes * 60_000 - now)}
            </span>
          ) : null}
          <span className="zr-live__vote">Keep it or trash it? Vote now!</span>
        </aside>
      ) : null}

      {aiShown ? (
        <aside key={`ai-${ai.at}`} className="zr-live__reading zr-live__ai">
          <span className="zr-live__readHead">🤖 AI says</span>
          <span className={`zr-live__aiVerdict is-${aiShown.verdict === "READ IT" ? "read" : "trash"}`}>
            {aiShown.verdict === "READ IT" ? "📖" : "🗑️"} {aiShown.percent} % {aiShown.verdict}
          </span>
          <span className="zr-live__aiConf">
            {aiShown.confidence === "coin flip" ? "it's a coin flip!" : aiShown.confidence}
          </span>
          {(aiShown.reasons || []).length ? (
            <ul className="zr-live__aiWhy">
              {aiShown.reasons.map((r) => (
                <li key={r}>{r}</li>
              ))}
            </ul>
          ) : null}
        </aside>
      ) : prophecy ? (
        <aside key={prophecy.at} className="zr-live__reading zr-live__prophecy">
          <span className="zr-live__readHead">🔮 Will I read it?</span>
          {prophecy.at + prophecy.dur * 1000 > now ? (
            <span className={`zr-live__clock${prophecy.at + prophecy.dur * 1000 - now <= 5_000 ? " is-end" : ""}`}>
              {mmss(prophecy.at + prophecy.dur * 1000 - now)}
            </span>
          ) : (
            <span className="zr-live__clock">Closed</span>
          )}
          <span className="zr-live__vote">Predict in the chat: 📖 READ IT or 🗑️ TRASH IT</span>
          {ai && !ai.revealed ? <span className="zr-live__aiLock">🤖 The AI has locked in its prediction 🔒</span> : null}
        </aside>
      ) : null}

      {result && (studioNow || result.at + RESULT_MS > now) ? (
        <div key={result.at} className={`zr-live__result is-${result.kind}`}>
          <img src={result.cover} alt="" />
          <div className="zr-live__resText">
            <div className="zr-live__resHead">
              {result.kind === "keep" ? "Keep ✔" : result.kind === "stay" ? "Stays ✔" : "Trash ✗"}
            </div>
            {result.kind === "stay" ? <div className="zr-live__resTitle">Back on the reading pile</div> : null}
            {result.prophecy ? (
              <div className="zr-live__resProph">
                {result.kind === "trash" ? "🔮 Who predicted TRASH IT?" : "🔮 Who predicted READ IT?"}
              </div>
            ) : null}
            {ai && ai.data && result.bookId === ai.bookId && result.kind !== "stay" ? (
              <div className="zr-live__resAi">
                🤖 AI said {ai.data.verdict} ({ai.data.percent} %) –{" "}
                {(ai.data.verdict === "READ IT") === (result.kind === "keep") ? "right ✔" : "wrong ✘"}
              </div>
            ) : null}
            <div className="zr-live__resTitle">{result.titleEn || result.title || ""}</div>
            {result.kind === "keep" && result.barcode ? (
              <div className="zr-live__resCode">
                <small>Barcode</small>
                {result.barcode}
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {fix ? (
        <div key={`${fix.phase}-${fix.at}`} className={`zr-live__fix is-${fix.phase}`}>
          <div className="zr-live__fixHead">{fix.phase === "working" ? "Restoring the cover …" : "Cover restored ✔"}</div>
          <div className="zr-live__fixStage">
            {fix.before ? <img className="zr-live__fixBefore" src={fix.before} alt="" /> : null}
            {fix.phase === "done" && fix.after ? <img className="zr-live__fixAfter" src={fix.after} alt="" /> : null}
          </div>
          {fix.phase === "done" ? <div className="zr-live__fixCap">Before → After</div> : null}
        </div>
      ) : null}

      {fire ? <LiveFireworks key={fire.at} name={fire.name} fireKey={fire.at} /> : null}

      {storyText ? (
        <aside key={live.storyBookId} className="zr-live__story">
          <div className="zr-live__storyHead">★ Did you know?</div>
          <div className="zr-live__storyText">{storyText}</div>
        </aside>
      ) : null}

      <footer className="zr-live__foot">
        <span>Rip. Read. Remove.</span>
        <span>christopherspages.com</span>
      </footer>

      {error || stopped ? (
        <div className="zr-live__status">
          {stopped ? "Live view paused – reload the page to continue." : error}
        </div>
      ) : null}
    </main>
  );
}

const CSS = `
.zr-live {
  --bg: #17161b; --fg: #f5f2eb; --muted: #c8c4bc; --accent: #f46050; --card: #232229;
  position: fixed; inset: 0; overflow: hidden;
  display: flex; flex-direction: column;
  background: var(--bg); color: var(--fg);
  font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  padding: 3vmin 4vmin; box-sizing: border-box; gap: 2.5vmin;
}
.zr-live.is-bare .zr-live__top, .zr-live.is-bare .zr-live__foot { display: none; }
.zr-live.is-light { --bg: #f5f2eb; --fg: #17161b; --muted: #55525a; --card: #ffffff; }
.zr-live__top, .zr-live__foot {
  display: flex; justify-content: space-between; align-items: baseline; gap: 2vmin; flex: none;
}
.zr-live__brand { white-space: nowrap; font-size: 3.6vmin; font-weight: 800; letter-spacing: .02em; text-transform: uppercase; }
.zr-live__brand b { color: var(--accent); }
.zr-live__count { white-space: nowrap; font-size: 3.2vmin; color: var(--muted); }
.zr-live__count b { color: var(--fg); font-size: 4.4vmin; margin: 0 .25em; }
.zr-live__foot { font-size: 2.8vmin; color: var(--muted); }

.zr-live__book {
  flex: 1; min-height: 0; display: flex; gap: 4vmin; align-items: center;
  animation: zrLiveIn .7s ease-out both;
}
@media (orientation: portrait) {
  .zr-live__book { flex-direction: column; justify-content: center; text-align: center; }
  .zr-live__meta { justify-content: center; }
}
.zr-live__develop { width: 40vmin; aspect-ratio: 2 / 3; border-radius: 1.5vmin; display: flex; align-items: center; justify-content: center;
  text-align: center; padding: 3vmin; font-size: 3.4vmin; color: var(--muted); background: var(--card); animation: zrLiveDev 1.4s ease-in-out infinite alternate; }
@keyframes zrLiveDev { from { opacity: .45; } to { opacity: 1; } }
.zr-live__wheelSlot .zr-roul__box { width: min(58vmin, 520px); }
.zr-live__wheelSlot .zr-roul__status { font-size: 4.6vmin; }
.zr-live__wheelSlot .zr-roul__cmp b { font-size: 3.8vmin; }
.zr-live__wheelSlot .zr-roul__cmp > div { min-width: 13vmin; padding: 1vmin 1.4vmin; }
.zr-live__studioAsk { margin-top: 3vmin; font-size: 3.6vmin; color: var(--accent); font-weight: 800; }
.zr-live__coverWrap { position: relative; flex: 0 1 auto; min-height: 0; height: 88%; max-width: 50%; display: flex; align-items: center; justify-content: center; }
@media (orientation: portrait) { .zr-live__coverWrap { height: 58%; max-width: 100%; } }
.zr-live__cover {
  height: 100%; width: auto; max-width: 100%; object-fit: contain; border-radius: 1vmin;
  background: #fff; box-shadow: 0 2vmin 5vmin rgba(0,0,0,.45);
}
.zr-live__book.is-fresh .zr-live__cover { animation: zrLivePop 1.2s ease-out; }
.zr-live__new {
  position: absolute; top: -1.5vmin; left: 50%; transform: translateX(-50%); z-index: 1;
  background: var(--accent); color: #fff; font-weight: 800; font-size: 3vmin;
  padding: .8vmin 2.4vmin; border-radius: 99vmin; white-space: nowrap;
  animation: zrLiveBlink 1s ease-in-out 3;
}
.zr-live__text { flex: 1 1 0; min-width: 0; }
.zr-live__author { font-size: 4vmin; color: var(--muted); font-weight: 600; }
.zr-live__title { font-size: 7vmin; line-height: 1.05; margin: .6vmin 0; font-weight: 900; overflow-wrap: anywhere; }
.zr-live__subtitle { font-size: 3.4vmin; color: var(--muted); }
.zr-live__meta { display: flex; flex-wrap: wrap; gap: 1.6vmin; margin: 3vmin 0 0; padding: 0; }
.zr-live__meta > div { background: var(--card); border-radius: 1.4vmin; padding: 1.2vmin 2.2vmin; }
.zr-live__meta dt { font-size: 2.4vmin; color: var(--muted); text-transform: uppercase; letter-spacing: .06em; }
.zr-live__meta dd { margin: 0; font-size: 3.8vmin; font-weight: 800; }
.zr-live__meta .is-guess dd { color: var(--accent); }
.zr-live__meta .is-first { background: #e9b949; color: #17161b; animation: zrLiveUp .6s ease-out both; }
.zr-live__meta .is-first dt { color: #17161b; opacity: .75; }

.zr-live__stage { flex: 1; min-height: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2.5vmin; }
.zr-live__ask { font-size: 6vmin; font-weight: 900; text-align: center; line-height: 1.1; }
.zr-live__stage .zr-live__wheel { flex: 1 1 auto; min-height: 0; width: 100%; }
.zr-live__stage .zr-live__wheel .zr-roul__box { width: min(92vw, 62vh); }
@media (orientation: landscape) { .zr-live__stage .zr-live__wheel .zr-roul__box { width: min(72vh, 70vw); } }
.zr-live__first { background: #e9b949; color: #17161b; font-size: 4.4vmin; font-weight: 700; padding: 1.4vmin 3.4vmin; border-radius: 2vmin; animation: zrLiveUp .6s ease-out both; }
.zr-live__idle { position: relative; flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 5vmin; text-align: center; }
.zr-live__idle.is-fresh .zr-live__idleQ { animation: zrLivePop 1.2s ease-out; }
.zr-live__idle .zr-live__new { position: static; transform: none; }
.zr-live__idleQ { font-size: 8.4vmin; font-weight: 900; line-height: 1.15; }
.zr-live__idleHint { font-size: 4.2vmin; color: var(--accent); font-weight: 700; }
.zr-live__idleYear { font-size: 6vmin; background: var(--card); padding: 2.4vmin 5vmin; border-radius: 2.4vmin; }
.zr-live__idleYear b { font-size: 9vmin; color: #e9b949; }
.zr-live__idleYear span { display: block; font-size: 3.6vmin; color: var(--muted); margin-top: 1vmin; }
.zr-live__author small { display: block; font-size: .62em; font-weight: 500; color: var(--muted); margin-top: .4vmin; }
.zr-live__lang { display: inline-block; margin-top: 1vmin; font-size: 2.6vmin; font-weight: 800; letter-spacing: .08em; text-transform: uppercase; padding: .5vmin 1.6vmin; border-radius: 99vmin; border: .3vmin solid currentColor; color: var(--muted); }
.zr-live__origTitle { font-size: 3.2vmin; margin-top: .4vmin; color: var(--muted); }
.zr-live__origTitle small { display: inline-block; margin-left: 1.4vmin; font-size: .7em; color: #e9b949; text-transform: uppercase; letter-spacing: .06em; }
.zr-live__titleEn { font-size: 4.4vmin; font-style: italic; margin-top: .6vmin; color: #e9b949; }
.zr-live__titleEn small { display: inline-block; margin-left: 1.4vmin; font-size: .55em; font-style: normal; color: var(--muted); text-transform: uppercase; letter-spacing: .06em; }
.zr-live__empty { flex: 1; display: flex; align-items: center; justify-content: center; text-align: center; font-size: 5vmin; color: var(--muted); }
.zr-live__status {
  position: absolute; left: 50%; bottom: 8vmin; transform: translateX(-50%);
  background: #a7190e; color: #fff; padding: 1vmin 2.4vmin; border-radius: 1vmin; font-size: 2.6vmin;
}
/* Preis-Roulette: Buch kompakt oben (Querformat: links), Scheibe darunter (rechts) */
.zr-live__book.is-roul { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); gap: 2.5vmin 3vmin; align-items: center; text-align: left; }
.zr-live__book.is-roul .zr-live__coverWrap { height: 30vh; max-width: none; }
.zr-live__book.is-roul .zr-live__title { font-size: 6vmin; }
.zr-live__book.is-roul .zr-live__meta { justify-content: flex-start; margin-top: 2vmin; }
.zr-live__wheel { grid-column: 1 / -1; min-height: 0; height: 100%; display: flex; align-items: center; justify-content: center; }
.zr-live__wheel .zr-roul__box { width: min(74vmin, 48vh); }
@media (orientation: landscape) {
  .zr-live__book.is-roul { grid-template-columns: auto minmax(0, 1fr) auto; grid-template-rows: minmax(0, 1fr); }
  .zr-live__book.is-roul .zr-live__coverWrap { height: 62vh; }
  .zr-live__wheel { grid-column: 3; }
  .zr-live__wheel .zr-roul__box { width: min(70vh, 40vw); }
}
.zr-live__story {
  position: absolute; left: 4vmin; right: 4vmin; bottom: 9vmin; z-index: 2;
  background: var(--accent); color: #fff; border-radius: 2vmin;
  padding: 2.4vmin 3.2vmin; box-shadow: 0 2vmin 6vmin rgba(0,0,0,.5);
  max-height: 45%; overflow: hidden;
  animation: zrLiveStory .6s cubic-bezier(.2,1.3,.4,1) both;
}
.zr-live__storyHead { font-size: 3vmin; font-weight: 900; text-transform: uppercase; letter-spacing: .08em; opacity: .9; }
.zr-live__storyText { font-size: 4vmin; font-weight: 700; line-height: 1.25; margin-top: .8vmin; white-space: pre-line; }
@keyframes zrLiveStory { from { opacity: 0; transform: translateY(6vmin) scale(.96); } to { opacity: 1; transform: none; } }
@keyframes zrLiveIn { from { opacity: 0; transform: translateY(2vmin); } to { opacity: 1; transform: none; } }
@keyframes zrLivePop { 0% { transform: scale(.85) rotate(-3deg); } 60% { transform: scale(1.04) rotate(1deg); } 100% { transform: none; } }
@keyframes zrLiveBlink { 50% { opacity: .55; } }
.zr-live__reading {
  position: absolute; left: 4vmin; right: 4vmin; bottom: 9vmin; z-index: 4;
  display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 1.2vmin 3vmin;
  background: #2f6fd9; color: #fff; border-radius: 2.4vmin; padding: 2vmin 3vmin;
  box-shadow: 0 1.5vmin 4vmin rgba(0,0,0,.45); animation: zrLiveUp .5s ease-out both;
}
.zr-live__readHead { font-size: 4.4vmin; font-weight: 900; text-transform: uppercase; }
.zr-live__clock { font-size: 6.4vmin; font-weight: 900; font-variant-numeric: tabular-nums; background: rgba(0,0,0,.25); padding: .2vmin 2vmin; border-radius: 1.6vmin; }
.zr-live__clock.is-end { background: #e9b949; color: #17161b; animation: zrLivePulse 1s ease-in-out infinite; }
.zr-live__prophecy { background: #5b3fa8; }
.zr-live__ai { background: #1d6b5c; }
.zr-live__aiVerdict { font-size: 6vmin; font-weight: 900; background: rgba(0,0,0,.25); padding: .2vmin 2vmin; border-radius: 1.6vmin; }
.zr-live__aiConf { font-size: 3.4vmin; font-weight: 700; opacity: .9; }
.zr-live__aiWhy { flex-basis: 100%; margin: .6vmin 0 0; padding: 0 0 0 4vmin; font-size: 3.2vmin; font-weight: 600; line-height: 1.35; }
.zr-live__aiLock { flex-basis: 100%; text-align: center; font-size: 3vmin; font-weight: 700; opacity: .85; }
.zr-live__resAi { margin-top: 1vmin; font-size: 3.2vmin; font-weight: 800; color: #8fe3cf; }
.zr-live__resProph { margin-top: 1.4vmin; font-size: 3.6vmin; font-weight: 800; color: #e9b949; }
.zr-live__vote { flex-basis: 100%; text-align: center; font-size: 3.4vmin; font-weight: 700; }
.zr-live__result {
  position: absolute; inset: 0; z-index: 6; display: flex; align-items: center; justify-content: center; gap: 4vmin;
  padding: 6vmin; box-sizing: border-box; background: rgba(15,14,18,.92); animation: zrLiveFade .4s ease-out both;
}
@media (orientation: portrait) { .zr-live__result { flex-direction: column; } }
.zr-live__result img { max-height: 46vh; max-width: 70vw; border-radius: 1.4vmin; box-shadow: 0 2vmin 6vmin rgba(0,0,0,.6); }
.zr-live__result.is-trash img { filter: grayscale(1) brightness(.6); transform: rotate(-4deg); }
.zr-live__resText { text-align: center; }
.zr-live__resHead { font-size: 9vmin; font-weight: 900; text-transform: uppercase; line-height: 1; animation: zrFwPopR .7s cubic-bezier(.2,1.6,.4,1) both; }
.zr-live__result.is-keep .zr-live__resHead { color: #6fe09a; }
.zr-live__result.is-trash .zr-live__resHead { color: #f46050; }
.zr-live__resTitle { margin-top: 1.4vmin; font-size: 3.6vmin; color: #c8c4bc; }
.zr-live__resCode { margin-top: 3vmin; display: inline-block; background: #f5f2eb; color: #17161b; font-size: 8vmin; font-weight: 900; letter-spacing: .05em; padding: 1vmin 4vmin 1.6vmin; border-radius: 2vmin; }
.zr-live__resCode small { display: block; font-size: 2.4vmin; letter-spacing: .1em; text-transform: uppercase; color: #55525a; }
.zr-live__fix { position: absolute; inset: 0; z-index: 5; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 3vmin;
  background: rgba(15,14,18,.94); animation: zrLiveFade .4s ease-out both; }
.zr-live__fixHead { font-size: 6vmin; font-weight: 900; text-transform: uppercase; color: #e9b949; }
.zr-live__fix.is-working .zr-live__fixHead { animation: zrLivePulse 1.4s ease-in-out infinite; }
.zr-live__fixStage { position: relative; height: 62vh; aspect-ratio: 3 / 4; max-width: 86vw; }
.zr-live__fixStage img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; border-radius: 1.4vmin; }
.zr-live__fix.is-working .zr-live__fixBefore { filter: brightness(.75); }
.zr-live__fixAfter { background: #0f0e12; animation: zrLiveWipe 1.8s cubic-bezier(.6,0,.2,1) .4s both; }
.zr-live__fixCap { font-size: 3.6vmin; color: var(--muted); letter-spacing: .08em; text-transform: uppercase; }
@keyframes zrLiveWipe { from { clip-path: inset(0 100% 0 0); } to { clip-path: inset(0 0 0 0); } }
@keyframes zrLiveUp { from { transform: translateY(4vmin); opacity: 0; } }
@keyframes zrLiveFade { from { opacity: 0; } }
@keyframes zrLivePulse { 50% { transform: scale(1.08); } }
@keyframes zrFwPopR { from { transform: scale(.4); opacity: 0; } }
@media (prefers-reduced-motion: reduce) {
  .zr-live__book, .zr-live__cover, .zr-live__new, .zr-live__story, .zr-live__reading, .zr-live__result,
  .zr-live__resHead, .zr-live__clock, .zr-live__fixHead, .zr-live__fixAfter { animation: none !important; }
}
`;

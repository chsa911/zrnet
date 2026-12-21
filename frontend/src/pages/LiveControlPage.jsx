// frontend/src/pages/LiveControlPage.jsx
// Steuerseite fürs Live: christopherspages.com/live/control
//
// Für Handy oder zweiten Tab – wird NICHT gestreamt. Zeigt das aktuelle Buch der
// Live-Warteschlange (wie /live) mit allen Daten, die nur du sehen sollst (Jahr, Kommentar),
// und steuert die Live-Ansicht:
//   - Jahr aufdecken / verdecken
//   - "★ Wusstest du?" (Kommentar) einblenden / ausblenden
//   - Müll: Buch direkt auf abandoned setzen (Daten + Foto bleiben, kein Barcode)
//   - Probelesen: Uhr im Live starten (3/5/10 Min. oder ohne Uhr)
//   - Behalten: Cover ab, Breite messen, hier eintippen -> Barcode wird vergeben (dieselbe
//     Registrierung wie im Register-Menü, POST /api/admin/books/:id/register). Der Barcode
//     erscheint groß hier und im Live, damit du ihn aufs Buch schreiben kannst.
//   - Später (Notausgang, z. B. Buch nicht in der Kiste): nur ans Ende der Warteschlange,
//     Status bleibt in_stock; gilt bis "Reihenfolge zurücksetzen" oder Server-Neustart
//   - Preis-Roulette: Scheibe mit Preisen je nach Buchtyp drehen, hält auf dem Kaufpreis
//     (Preis aus /live/box oder hier für den Moment eingeben)
//   - Startdatum der Warteschlange (welche Uploads im Live drankommen)
//
// Daten: GET  /api/admin/live/current?control=1   (Buch + Kommentar + Anzahl)
//        GET  /api/admin/live/state               (aufgedeckt ja/nein, ohne DB)
//        POST /api/admin/live/reveal              { bookId, what: "year"|"story", show }
//        POST /api/admin/live/queue               { since: "YYYY-MM-DD" | null }
//        POST /api/admin/live/later               { bookId } | { reset: true }
//        POST /api/admin/live/roulette            { bookId, kind, segs, target, dur } | { stop: true }
//        POST /api/admin/live/celebrate           { name? }  – Feuerwerk "Richtig geraten!"
//        POST /api/admin/live/read                { bookId, minutes } | { stop: true }
//        POST /api/admin/live/result              { bookId, kind: "keep"|"trash" }
//        GET  /api/barcodes/preview-barcode       ?width=  (Vorschau, vergibt nichts)
//        POST /api/admin/books/:id/register       { width_cm }  (Behalten: Barcode vergeben)
//        PATCH /api/books/:id                     { reading_status: "abandoned" } (wie der Abandoned-Knopf)
import React, { useCallback, useEffect, useState } from "react";
import { apiUrl } from "../api/apiRoot";
import { registerExistingBook, updateBook } from "../api/books";
import { previewBarcode } from "../api/barcodes";

const POLL_MS = 5_000;
const MAX_RUNTIME_MS = 4 * 60 * 60_000;

async function api(path, { method = "GET", body } = {}) {
  const r = await fetch(apiUrl(path), {
    method,
    credentials: "include",
    cache: "no-store",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401) throw new Error("Admin-Sitzung abgelaufen – bitte neu anmelden.");
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.message || j?.error || `HTTP ${r.status}`);
  return j;
}

// Preis-Roulette: Felder je Buchtyp (in Euro). Der echte Preis ersetzt das nächstliegende
// Feld, falls er nicht dabei ist – die Scheibe hat also immer gleich viele Felder.
const ROULETTE_TYPES = {
  Taschenbuch: [0.1, 0.2, 0.3, 0.5, 0.8, 1, 1.5, 2],
  Hardcover: [0.5, 1, 1.5, 2, 3, 4, 5, 8],
  "Rarität": [1, 2, 3, 5, 8, 10, 15, 20],
};
const euro = (n) => (Number.isInteger(n) ? `${n} €` : `${n.toFixed(2).replace(".", ",")} €`);
const parseEuro = (s) => {
  const t = String(s ?? "").trim().replace(/[€\s]/g, "").replace(",", ".");
  const n = t ? Number(t) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};
const typeForPrice = (p) => (p == null || p <= 2 ? "Taschenbuch" : p <= 8 ? "Hardcover" : "Rarität");
function buildWheel(type, price) {
  const vals = ROULETTE_TYPES[type].slice();
  if (price != null && !vals.includes(price)) {
    let best = 0;
    vals.forEach((v, i) => {
      if (Math.abs(v - price) < Math.abs(vals[best] - price)) best = i;
    });
    vals[best] = price;
  }
  const sorted = [...new Set(vals)].sort((a, b) => a - b);
  return { segs: sorted.map(euro), target: price == null ? -1 : sorted.indexOf(price) };
}

// Jahres-Roulette: das echte Jahr plus Jahre davor/danach (nie in der Zukunft), aufsteigend
function buildYearWheel(year) {
  const y = Number(year);
  if (!Number.isInteger(y)) return { segs: [], target: -1 };
  const now = new Date().getFullYear();
  const offsets = [0, -9, 8, -18, 17, -30, 28, -45, -60, -75, -90];
  const years = [];
  for (const o of offsets) {
    const v = y + o;
    if (v <= now && v >= 1450 && !years.includes(v)) years.push(v);
    if (years.length === 8) break;
  }
  years.sort((a, b) => a - b);
  return { segs: years.map(String), target: years.indexOf(y) };
}

function berlinDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return d.toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" }); // YYYY-MM-DD
}

export default function LiveControlPage() {
  const [cur, setCur] = useState(null);
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [sinceInput, setSinceInput] = useState("");
  const [rPrice, setRPrice] = useState("");
  const [rType, setRType] = useState("Taschenbuch");
  const [rDur, setRDur] = useState(15);
  const [rKind, setRKind] = useState("price"); // price | year
  const [rYear, setRYear] = useState("");
  const [winner, setWinner] = useState("");
  const [readMin, setReadMin] = useState(5);
  const [width, setWidth] = useState("");
  const [preview, setPreview] = useState(null); // { candidate } | { err }
  const [confirmKeep, setConfirmKeep] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [c, s] = await Promise.all([api("/admin/live/current?control=1"), api("/admin/live/state")]);
      setCur(c);
      setSt(s);
      setMsg("");
    } catch (e) {
      setMsg(e?.message || "Keine Verbindung");
    }
  }, []);

  useEffect(() => {
    document.title = "Live-Steuerung";
    const startedAt = Date.now();
    refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && Date.now() - startedAt < MAX_RUNTIME_MS) refresh();
    }, POLL_MS);
    const onVis = () => document.visibilityState === "visible" && refresh();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [refresh]);

  const book = cur?.book || null;
  const yearShown = !!(book && st?.yearBookId === book.id);
  const storyShown = !!(book && st?.storyBookId === book.id);
  const comment = String(book?.comment || "").trim();

  // Bestätigung "Müll" zurücksetzen und Roulette-Preis übernehmen, sobald ein anderes Buch dran ist
  useEffect(() => {
    setConfirmTrash(false);
    setConfirmKeep(false);
    setWidth("");
    setPreview(null);
    const p = book?.purchasePrice ?? null;
    setRPrice(p == null ? "" : Number.isInteger(p) ? String(p) : p.toFixed(2).replace(".", ","));
    setRType(typeForPrice(p));
    // Jahres-Roulette rät das Jahr dieses Exemplars ("Ausgabe von"), sonst Ersterscheinung
    setRYear(String(book?.editionYear || book?.year || ""));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book?.id]);

  const rPriceN = parseEuro(rPrice);
  const wheel = rKind === "year" ? buildYearWheel(rYear) : buildWheel(rType, rPriceN);
  const rouletteOn = !!(book && st?.roulette && st.roulette.bookId === book.id);
  const spinRoulette = () =>
    run(async () =>
      setSt(
        await api("/admin/live/roulette", {
          method: "POST",
          body: { bookId: book.id, kind: rKind, segs: wheel.segs, target: wheel.target, dur: rDur },
        })
      )
    );
  const celebrate = () =>
    run(async () => {
      setSt(await api("/admin/live/celebrate", { method: "POST", body: { name: winner } }));
      setWinner("");
    });
  const stopRoulette = () => run(async () => setSt(await api("/admin/live/roulette", { method: "POST", body: { stop: true } })));

  async function run(fn) {
    setBusy(true);
    setMsg("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setMsg(e?.message || "Hat nicht geklappt");
    } finally {
      setBusy(false);
    }
  }

  const reveal = (what, show) =>
    run(async () => setSt(await api("/admin/live/reveal", { method: "POST", body: { bookId: book.id, what, show } })));

  const trash = () =>
    run(async () => {
      const id = book.id;
      await updateBook(id, { reading_status: "abandoned" });
      setConfirmTrash(false);
      // Ergebnis-Anzeige im Live – das Buch ist schon aussortiert, ein Fehler hier ist nicht schlimm
      try {
        setSt(await api("/admin/live/result", { method: "POST", body: { bookId: id, kind: "trash" } }));
      } catch {}
    });

  // Probelesen
  const readingOn = !!(book && st?.reading && st.reading.bookId === book.id);
  const startReading = () =>
    run(async () => setSt(await api("/admin/live/read", { method: "POST", body: { bookId: book.id, minutes: readMin } })));
  const stopReading = () => run(async () => setSt(await api("/admin/live/read", { method: "POST", body: { stop: true } })));

  // Behalten: Breite -> Barcode-Vorschau (vergibt noch nichts)
  const widthN = (() => {
    const n = Number(String(width).replace(",", "."));
    return Number.isFinite(n) && n > 0 && n < 30 ? n : null;
  })();
  useEffect(() => {
    setPreview(null);
    setConfirmKeep(false);
    if (widthN == null) return;
    let alive = true;
    const t = setTimeout(async () => {
      try {
        const p = await previewBarcode(widthN);
        if (alive) setPreview(p?.candidate ? { candidate: p.candidate } : { err: "Kein freier Barcode für diese Breite." });
      } catch (e) {
        if (alive) setPreview({ err: e?.message || "Vorschau fehlgeschlagen" });
      }
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [widthN]);
  const keep = () =>
    run(async () => {
      const id = book.id;
      await registerExistingBook(id, { width_cm: widthN });
      setConfirmKeep(false);
      setWidth("");
      setSt(await api("/admin/live/result", { method: "POST", body: { bookId: id, kind: "keep" } }));
    });
  // letztes Ergebnis (Barcode zum Aufschreiben) 15 Minuten lang oben anzeigen
  const lastKeep = st?.result?.kind === "keep" && Date.now() - st.result.at < 15 * 60_000 ? st.result : null;

  const later = () => run(async () => setSt(await api("/admin/live/later", { method: "POST", body: { bookId: book.id } })));
  const resetLater = () => run(async () => setSt(await api("/admin/live/later", { method: "POST", body: { reset: true } })));

  const setSince = (since) =>
    run(async () => setSt(await api("/admin/live/queue", { method: "POST", body: { since } })));

  return (
    <main className="zr-lc">
      <style>{CSS}</style>
      {lastKeep ? (
        <div className="zr-lc__code">
          Aufs Buch schreiben: <b>{lastKeep.barcode || "?"}</b>
          <small>{lastKeep.title}</small>
        </div>
      ) : null}
      <div className="zr-lc__head">
        <span>Live-Steuerung</span>
        <button type="button" className="zr-lc__ghost" onClick={refresh} disabled={busy}>
          ↻
        </button>
      </div>

      <div className="zr-lc__queue">
        Noch <b>{cur?.remaining ?? "–"}</b> vorbereitet in der Kiste
        {cur?.since ? <> · Uploads ab <b>{cur.since.split("-").reverse().join(".")}</b></> : null} ·{" "}
        <a href="/live/box" target="_blank" rel="noreferrer">Kiste ansehen ↗</a>
      </div>

      {book ? (
        <>
          <div className="zr-lc__book">
            <img src={book.cover} alt="" />
            <div>
              <div className="zr-lc__pages">{book.pages ?? "?"} Seiten</div>
              <div className="zr-lc__title">{book.title || "Ohne Titel"}</div>
              <div className="zr-lc__author">{book.author || "—"}</div>
              <div className="zr-lc__meta">
                {[
                  book.editionYear && `Gedruckt ${book.editionYear}`,
                  book.year && String(book.year) !== String(book.editionYear) && `Erstmals ${book.year}`,
                  book.publisher,
                ]
                  .filter(Boolean)
                  .join(" · ") || "Kein Jahr erfasst"}
              </div>
            </div>
          </div>

          <div className="zr-lc__row">
            <button
              type="button"
              className={`zr-lc__btn zr-lc__btn--year${yearShown ? " is-on" : ""}`}
              onClick={() => reveal("year", !yearShown)}
              disabled={busy || (!yearShown && !book.year && !book.editionYear)}
            >
              {yearShown ? "Jahr verdecken" : "Jahr aufdecken"}
            </button>
            <button
              type="button"
              className={`zr-lc__btn${storyShown ? " is-on" : ""}`}
              onClick={() => reveal("story", !storyShown)}
              disabled={busy || (!storyShown && !comment)}
            >
              {storyShown ? "Geschichte aus" : "★ Geschichte"}
            </button>
          </div>

          <div className={`zr-lc__preview${comment ? "" : " is-empty"}`}>
            {comment || "Kein Kommentar – nichts zum Einblenden."}
          </div>

          <div className="zr-lc__roul">
            <div className="zr-lc__roulHead">🎰 Roulette</div>
            <div className="zr-lc__tabs" role="tablist">
              {[
                ["price", "Preis"],
                ["year", "Jahr"],
              ].map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={rKind === k}
                  className={rKind === k ? "is-on" : undefined}
                  onClick={() => setRKind(k)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="zr-lc__row">
              {rKind === "year" ? (
                <label className="zr-lc__field">
                  Ausgabe von (gedruckt)
                  <input value={rYear} inputMode="numeric" maxLength={4} placeholder="1981" onChange={(e) => setRYear(e.target.value.replace(/\D/g, ""))} />
                </label>
              ) : (
                <>
                  <label className="zr-lc__field">
                    Preis €
                    <input value={rPrice} inputMode="decimal" placeholder="0,50" onChange={(e) => setRPrice(e.target.value)} />
                  </label>
                  <label className="zr-lc__field">
                    Buchtyp
                    <select value={rType} onChange={(e) => setRType(e.target.value)}>
                      {Object.keys(ROULETTE_TYPES).map((k) => (
                        <option key={k}>{k}</option>
                      ))}
                    </select>
                  </label>
                </>
              )}
              <label className="zr-lc__field">
                Ratezeit {rDur} s
                <input type="range" min="5" max="45" value={rDur} onChange={(e) => setRDur(+e.target.value)} />
              </label>
            </div>
            <div className="zr-lc__chips">
              {wheel.segs.map((s, i) => (
                <span key={s} className={i === wheel.target ? "is-target" : undefined}>
                  {s}
                </span>
              ))}
            </div>
            {rKind === "price" && book.purchasePrice == null && rPriceN == null ? (
              <div className="zr-lc__hint">Kein Preis erfasst – hier eingeben oder in der Kiste speichern.</div>
            ) : null}
            {rKind === "year" && wheel.target < 0 ? (
              <div className="zr-lc__hint">Kein Jahr erfasst – hier eingeben oder über „Bearbeiten“ ergänzen.</div>
            ) : null}
            {rKind === "year" ? (
              <div className="zr-lc__hint">Bleibt die Scheibe stehen, wird das Jahr in der Live-Ansicht aufgedeckt.</div>
            ) : null}
            <div className="zr-lc__row">
              <button type="button" className="zr-lc__btn zr-lc__btn--roul" onClick={spinRoulette} disabled={busy || wheel.target < 0}>
                {rouletteOn ? "Nochmal drehen" : "Drehen"}
              </button>
              {rouletteOn ? (
                <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={stopRoulette} disabled={busy}>
                  Scheibe ausblenden
                </button>
              ) : null}
            </div>
            <div className="zr-lc__row">
              <label className="zr-lc__field">
                Wer hatte recht? (optional)
                <input value={winner} maxLength={40} placeholder="z. B. Anna" onChange={(e) => setWinner(e.target.value)} />
              </label>
              <button type="button" className="zr-lc__btn zr-lc__btn--fire" onClick={celebrate} disabled={busy}>
                🎆 Richtig geraten!
              </button>
            </div>
          </div>

          <div className="zr-lc__read">
            <div className="zr-lc__label">📖 Probelesen</div>
            {readingOn ? (
              <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={stopReading} disabled={busy}>
                Probelesen beenden
              </button>
            ) : (
              <div className="zr-lc__row">
                <select value={readMin} onChange={(e) => setReadMin(Number(e.target.value))} aria-label="Dauer">
                  <option value={3}>3 Min.</option>
                  <option value={5}>5 Min.</option>
                  <option value={10}>10 Min.</option>
                  <option value={0}>ohne Uhr</option>
                </select>
                <button type="button" className="zr-lc__btn zr-lc__btn--read" onClick={startReading} disabled={busy}>
                  Starten
                </button>
              </div>
            )}
            <div className="zr-lc__hint">Tipp: Umfrage „Behalten oder Müll?“ im LIVE Studio dazu starten.</div>
          </div>

          <div className="zr-lc__decide">
            <div className="zr-lc__good">
              <b>✔ Behalten:</b> Cover ab, Seitenbündel messen ({book.pages ?? "?"} Seiten), Breite eintippen.
              <div className="zr-lc__row">
                <label className="zr-lc__field">
                  Breite cm
                  <input
                    value={width}
                    inputMode="decimal"
                    placeholder="z. B. 2,4"
                    maxLength={5}
                    onChange={(e) => setWidth(String(e.target.value || "").replace(/[^\d,.]/g, ""))}
                  />
                </label>
                <div className="zr-lc__prev">
                  {widthN == null ? "" : !preview ? "Prüfe …" : preview.err ? <span className="zr-lc__err">{preview.err}</span> : (
                    <>
                      Barcode wird <b>{preview.candidate}</b>
                    </>
                  )}
                </div>
              </div>
              {confirmKeep ? (
                <div className="zr-lc__row">
                  <button type="button" className="zr-lc__btn zr-lc__btn--keep" onClick={keep} disabled={busy || !preview?.candidate}>
                    Ja, Barcode vergeben
                  </button>
                  <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={() => setConfirmKeep(false)} disabled={busy}>
                    Abbrechen
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="zr-lc__btn zr-lc__btn--keep"
                  onClick={() => setConfirmKeep(true)}
                  disabled={busy || !preview?.candidate}
                >
                  ✔ Behalten → Barcode
                </button>
              )}
            </div>

            {confirmTrash ? (
              <div className="zr-lc__row">
                <button type="button" className="zr-lc__btn zr-lc__btn--trash" onClick={trash} disabled={busy}>
                  Ja, in den Müll
                </button>
                <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={() => setConfirmTrash(false)} disabled={busy}>
                  Abbrechen
                </button>
              </div>
            ) : (
              <button type="button" className="zr-lc__btn zr-lc__btn--trash" onClick={() => setConfirmTrash(true)} disabled={busy}>
                🗑 Schlecht → Müll
              </button>
            )}
            <div className="zr-lc__hint">Müll = abandoned, kein Barcode. Daten und Foto bleiben erhalten.</div>
            <button type="button" className="zr-lc__later" onClick={later} disabled={busy}>
              Notausgang: später (ans Ende der Kiste, Status bleibt)
            </button>
          </div>
        </>
      ) : (
        <div className="zr-lc__empty">Die Kiste ist leer – keine offenen Uploads im gewählten Zeitraum.</div>
      )}

      <details className="zr-lc__settings">
        <summary>Warteschlange: ab welchem Upload-Tag?</summary>
        <div className="zr-lc__row">
          <input
            type="date"
            value={sinceInput || st?.since || ""}
            max={berlinDate()}
            onChange={(e) => setSinceInput(e.target.value)}
          />
          <button type="button" className="zr-lc__ghost" disabled={busy || !sinceInput} onClick={() => setSince(sinceInput)}>
            Übernehmen
          </button>
          <button
            type="button"
            className="zr-lc__ghost"
            disabled={busy}
            onClick={() => {
              setSinceInput("");
              setSince(null);
            }}
          >
            Alle vorbereiteten
          </button>
        </div>
        {st?.skipped ? (
          <div className="zr-lc__row">
            <span>{st.skipped} auf „später“ gestellt</span>
            <button type="button" className="zr-lc__ghost" disabled={busy} onClick={resetLater}>
              Reihenfolge zurücksetzen
            </button>
          </div>
        ) : null}
      </details>

      {msg ? <div className="zr-lc__msg">{msg}</div> : null}
    </main>
  );
}

const CSS = `
.zr-lc { max-width: 560px; margin: 0 auto; padding: 16px; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #17161b; }
.zr-lc__head { display: flex; justify-content: space-between; align-items: center; font-weight: 900; font-size: 20px; margin-bottom: 6px; }
.zr-lc__ghost { border: 1px solid #ccc; background: #fff; border-radius: 10px; padding: 8px 12px; font: inherit; font-size: 15px; font-weight: 600; }
.zr-lc__queue { color: #555; font-size: 15px; margin-bottom: 14px; }
.zr-lc__book { display: flex; gap: 14px; align-items: center; margin-bottom: 14px; }
.zr-lc__book img { width: 96px; height: auto; border-radius: 6px; box-shadow: 0 2px 8px rgba(0,0,0,.2); background: #eee; }
.zr-lc__pages { display: inline-block; background: #17161b; color: #fff; font-weight: 900; font-size: 20px; border-radius: 8px; padding: 2px 10px; margin-bottom: 6px; }
.zr-lc__title { font-weight: 900; font-size: 22px; line-height: 1.15; }
.zr-lc__author { color: #555; font-size: 16px; }
.zr-lc__meta { color: #666; font-size: 14px; margin-top: 4px; }
.zr-lc__row { display: flex; gap: 10px; margin-top: 10px; flex-wrap: wrap; align-items: center; }
.zr-lc__row > .zr-lc__btn { flex: 1 1 0; }
.zr-lc__btn { min-height: 64px; border: 0; border-radius: 14px; background: #f46050; color: #fff; font: inherit; font-size: 20px; font-weight: 900; cursor: pointer; width: 100%; }
.zr-lc__btn--year { background: #2d6cdf; }
.zr-lc__btn.is-on { background: #17161b; }
.zr-lc__btn--trash { background: #a7190e; margin-top: 10px; }
.zr-lc__btn--plain { background: #ddd; color: #17161b; margin-top: 10px; }
.zr-lc__btn:disabled { opacity: .45; cursor: default; }
.zr-lc__preview { white-space: pre-line; background: #f5f2eb; border-radius: 12px; padding: 12px; font-size: 16px; line-height: 1.35; margin-top: 10px; }
.zr-lc__preview.is-empty { color: #888; font-style: italic; }
.zr-lc__decide { margin-top: 18px; border-top: 1px solid #eee; padding-top: 14px; }
.zr-lc__good { background: #f4fff0; border: 2px solid #3d7f2e; border-radius: 12px; padding: 12px; font-size: 15px; line-height: 1.4; }
.zr-lc__good a { display: inline-block; margin-top: 6px; font-weight: 800; color: #3d7f2e; }
.zr-lc__hint { text-align: center; margin-top: 6px; color: #777; font-size: 13px; }
.zr-lc__later { display: block; margin: 14px auto 0; background: none; border: 0; color: #777; text-decoration: underline; font: inherit; font-size: 14px; cursor: pointer; }
.zr-lc__roul { margin-top: 18px; border: 2px solid #e9b949; border-radius: 14px; padding: 12px; background: #fffaf0; }
.zr-lc__roulHead { font-weight: 900; font-size: 18px; }
.zr-lc__tabs { display: flex; gap: 6px; margin-top: 8px; }
.zr-lc__tabs button { flex: 1; min-height: 40px; border: 1px solid #ccc; background: #fff; border-radius: 10px; font: inherit; font-weight: 800; cursor: pointer; }
.zr-lc__tabs button.is-on { background: #17161b; color: #fff; border-color: #17161b; }
.zr-lc__field { display: grid; gap: 4px; font-size: 14px; font-weight: 700; flex: 1 1 120px; }
.zr-lc__field input, .zr-lc__field select { font: inherit; font-size: 16px; padding: 8px; border: 1px solid #ccc; border-radius: 10px; }
.zr-lc__chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.zr-lc__chips span { background: #232229; color: #fff; border-radius: 8px; padding: 4px 8px; font-weight: 700; font-size: 14px; }
.zr-lc__chips span.is-target { background: #e9b949; color: #17161b; }
.zr-lc__btn--roul { background: #d9412f; }
.zr-lc__btn--read { background: #2f6fd9; flex: 1 1 140px; }
.zr-lc__btn--keep { background: #1f8a4c; margin-top: 10px; width: 100%; }
.zr-lc__read { margin-top: 14px; padding: 12px; border: 2px solid #2f6fd9; border-radius: 12px; background: #f2f6ff; }
.zr-lc__read select { font: inherit; font-size: 17px; padding: 10px; border-radius: 10px; border: 1px solid #bbb; }
.zr-lc__label { font-weight: 800; margin-bottom: 8px; }
.zr-lc__prev { flex: 1 1 140px; align-self: end; padding-bottom: 10px; font-size: 17px; }
.zr-lc__prev b { font-size: 22px; letter-spacing: .03em; }
.zr-lc__err { color: #a7190e; font-size: 14px; }
.zr-lc__code { position: sticky; top: 0; z-index: 3; background: #1f8a4c; color: #fff; padding: 10px 14px; border-radius: 12px; margin-bottom: 10px; font-size: 16px; }
.zr-lc__code b { font-size: 30px; letter-spacing: .04em; margin-left: 6px; }
.zr-lc__code small { display: block; opacity: .85; }
.zr-lc__btn--fire { background: #e9b949; color: #17161b; flex: 1 1 160px; align-self: end; }
.zr-lc__empty { color: #666; padding: 30px 0; text-align: center; }
.zr-lc__settings { margin-top: 22px; color: #555; }
.zr-lc__settings summary { cursor: pointer; font-weight: 700; }
.zr-lc__settings input { font: inherit; padding: 8px; border: 1px solid #ccc; border-radius: 10px; }
.zr-lc__msg { margin-top: 14px; background: #a7190e; color: #fff; border-radius: 10px; padding: 10px 12px; }
`;

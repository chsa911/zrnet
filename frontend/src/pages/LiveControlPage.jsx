// frontend/src/pages/LiveControlPage.jsx
// Steuerseite fürs Live: christopherspages.com/live/control
//
// Für Handy oder zweiten Tab – wird NICHT gestreamt. Zeigt das aktuelle Buch der
// Live-Warteschlange (wie /live) mit allen Daten, die nur du sehen sollst (Jahr, Kommentar),
// und steuert die Live-Ansicht:
//   - Jahr aufdecken / verdecken
//   - "★ Wusstest du?" (Kommentar) einblenden / ausblenden
//   - Müll: Buch direkt auf abandoned setzen (Daten + Foto bleiben, kein Barcode)
//   - Gut: am PC wie gewohnt registrieren (Breite -> Barcode). Danach fällt das Buch aus
//     der Warteschlange und das nächste erscheint automatisch.
//   - Später (Notausgang, z. B. Buch nicht in der Kiste): nur ans Ende der Warteschlange,
//     Status bleibt in_stock; gilt bis "Reihenfolge zurücksetzen" oder Server-Neustart
//   - Startdatum der Warteschlange (welche Uploads im Live drankommen)
//
// Daten: GET  /api/admin/live/current?control=1   (Buch + Kommentar + Anzahl)
//        GET  /api/admin/live/state               (aufgedeckt ja/nein, ohne DB)
//        POST /api/admin/live/reveal              { bookId, what: "year"|"story", show }
//        POST /api/admin/live/queue               { since: "YYYY-MM-DD" | null }
//        POST /api/admin/live/later               { bookId } | { reset: true }
//        PATCH /api/books/:id                     { reading_status: "abandoned" } (wie der Abandoned-Knopf)
import React, { useCallback, useEffect, useState } from "react";
import { apiUrl } from "../api/apiRoot";
import { updateBook } from "../api/books";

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

  // Bestätigung "Müll" zurücksetzen, sobald ein anderes Buch dran ist
  useEffect(() => setConfirmTrash(false), [book?.id]);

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
      await updateBook(book.id, { reading_status: "abandoned" });
      setConfirmTrash(false);
    });

  const later = () => run(async () => setSt(await api("/admin/live/later", { method: "POST", body: { bookId: book.id } })));
  const resetLater = () => run(async () => setSt(await api("/admin/live/later", { method: "POST", body: { reset: true } })));

  const setSince = (since) =>
    run(async () => setSt(await api("/admin/live/queue", { method: "POST", body: { since } })));

  return (
    <main className="zr-lc">
      <style>{CSS}</style>
      <div className="zr-lc__head">
        <span>Live-Steuerung</span>
        <button type="button" className="zr-lc__ghost" onClick={refresh} disabled={busy}>
          ↻
        </button>
      </div>

      <div className="zr-lc__queue">
        Noch <b>{cur?.remaining ?? "–"}</b> in der Kiste · Uploads ab{" "}
        <b>{cur?.since ? cur.since.split("-").reverse().join(".") : "letzten 7 Tagen"}</b> ·{" "}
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
                  book.year && `Erschienen ${book.year}`,
                  book.editionYear && `Ausgabe ${book.editionYear}`,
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

          <div className="zr-lc__decide">
            <div className="zr-lc__good">
              <b>Gut?</b> Cover ab, am PC registrieren ({book.pages ?? "?"} Seiten), Breite messen → Barcode.
              Danach kommt das nächste Buch automatisch.
              <a href="/admin/register" target="_blank" rel="noreferrer">
                Registrierung öffnen ↗
              </a>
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
            Letzte 7 Tage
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
.zr-lc__empty { color: #666; padding: 30px 0; text-align: center; }
.zr-lc__settings { margin-top: 22px; color: #555; }
.zr-lc__settings summary { cursor: pointer; font-weight: 700; }
.zr-lc__settings input { font: inherit; padding: 8px; border: 1px solid #ccc; border-radius: 10px; }
.zr-lc__msg { margin-top: 14px; background: #a7190e; color: #fff; border-radius: 10px; padding: 10px 12px; }
`;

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
// URL-Parameter (optional):
//   ?poll=8        Sekunden zwischen den Abfragen der Warteschlange (3–60, Standard 8)
//   ?theme=light   helles Design statt dunkel
import React, { useEffect, useRef, useState } from "react";
import { apiUrl } from "../api/apiRoot";

const MAX_RUNTIME_MS = 4 * 60 * 60_000;
const STATE_POLL_MS = 2000;

function readParams() {
  const sp = new URLSearchParams(window.location.search);
  const poll = Math.min(60, Math.max(3, Number(sp.get("poll")) || 8));
  return { pollMs: poll * 1000, light: sp.get("theme") === "light" };
}

export default function LivePage() {
  const [{ pollMs, light }] = useState(readParams);
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [stopped, setStopped] = useState(false);
  const [fresh, setFresh] = useState(false);
  const lastId = useRef(null);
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
  const storyText = book && live?.storyBookId === book.id ? live.storyText : "";
  const yearShown = !!(book && live?.yearBookId === book.id);
  const meta = book
    ? [
        book.publisher ? { k: "Verlag", v: book.publisher } : null,
        book.pages ? { k: "Seiten", v: book.pages } : null,
        { k: "Erschienen", v: yearShown && book.year ? book.year : "? – ratet mit!", guess: !(yearShown && book.year) },
        yearShown && book.editionYear && String(book.editionYear) !== String(book.year)
          ? { k: "Ausgabe von", v: book.editionYear }
          : null,
      ].filter(Boolean)
    : [];

  return (
    <main className={`zr-live${light ? " is-light" : ""}`}>
      <style>{CSS}</style>

      <header className="zr-live__top">
        <span className="zr-live__brand">
          Flohmarkt-<b>Roulette</b>
        </span>
        <span className="zr-live__count">
          Noch <b>{data?.remaining ?? "–"}</b> in der Kiste
        </span>
      </header>

      {book ? (
        <section key={book.id} className={`zr-live__book${fresh ? " is-fresh" : ""}`}>
          <div className="zr-live__coverWrap">
            {fresh ? <span className="zr-live__new">Nächstes Buch</span> : null}
            <img className="zr-live__cover" src={book.cover} alt="" />
          </div>

          <div className="zr-live__text">
            {book.author ? <div className="zr-live__author">{book.author}</div> : null}
            <h1 className="zr-live__title">{book.title || "Ohne Titel"}</h1>
            {book.subtitle ? <div className="zr-live__subtitle">{book.subtitle}</div> : null}

            <dl className="zr-live__meta">
              {meta.map((m) => (
                <div key={m.k} className={m.guess ? "is-guess" : undefined}>
                  <dt>{m.k}</dt>
                  <dd>{m.v}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>
      ) : (
        <section className="zr-live__empty">
          {data ? "Die Kiste ist leer – danke fürs Zuschauen!" : "Lade …"}
        </section>
      )}

      {storyText ? (
        <aside key={live.storyBookId} className="zr-live__story">
          <div className="zr-live__storyHead">★ Wusstest du?</div>
          <div className="zr-live__storyText">{storyText}</div>
        </aside>
      ) : null}

      <footer className="zr-live__foot">
        <span>Rip. Read. Remove.</span>
        <span>christopherspages.com</span>
      </footer>

      {error || stopped ? (
        <div className="zr-live__status">
          {stopped ? "Live-Ansicht pausiert – Seite neu laden zum Weitermachen." : error}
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

.zr-live__empty { flex: 1; display: flex; align-items: center; justify-content: center; text-align: center; font-size: 5vmin; color: var(--muted); }
.zr-live__status {
  position: absolute; left: 50%; bottom: 8vmin; transform: translateX(-50%);
  background: #a7190e; color: #fff; padding: 1vmin 2.4vmin; border-radius: 1vmin; font-size: 2.6vmin;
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
@media (prefers-reduced-motion: reduce) {
  .zr-live__book, .zr-live__cover, .zr-live__new, .zr-live__story { animation: none !important; }
}
`;

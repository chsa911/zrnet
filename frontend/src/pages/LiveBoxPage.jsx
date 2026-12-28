// frontend/src/pages/LiveBoxPage.jsx
// Kisten-Übersicht fürs Live: christopherspages.com/live/box
//
// Zeigt alle vorbereiteten Bücher der Live-Warteschlange in der Reihenfolge, in der
// sie im Live drankommen (ältester Cover-Upload zuerst, siehe GET /api/admin/live/box).
// Danach packst du die Kiste: Nr. 1 oben. Im Live ist Nr. 1 immer das Buch, das gerade
// in der Live-Ansicht steht; registrierte oder weggeworfene Bücher verschwinden aus der
// Liste und alle rücken auf.
// TikTok-Vorbereitung: Pro Buch lassen sich hier Kaufpreis (für das Preis-Roulette) und
// Geschichte (Kommentar, "★ Wusstest du?") erfassen – ohne Upload- oder Registrier-Formular. Auf "später" gestellte Bücher stehen am Ende. Druckbar (Strg/Cmd+P).
import React, { useCallback, useEffect, useState } from "react";
import { apiUrl } from "../api/apiRoot";
import { updateBook } from "../api/books";
import LiveNavRow from "../components/LiveNavRow";

const POLL_MS = 30_000;

export default function LiveBoxPage() {
  const [data, setData] = useState(null);
  const [msg, setMsg] = useState("");

  const load = useCallback(async () => {
    try {
      const r = await fetch(apiUrl("/admin/live/box?full=1"), { credentials: "include", cache: "no-store" });
      if (r.status === 401) throw new Error("Admin-Sitzung abgelaufen – bitte neu anmelden.");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      setData(await r.json());
      setMsg("");
    } catch (e) {
      setMsg(e?.message || "Keine Verbindung");
    }
  }, []);

  useEffect(() => {
    document.title = "Live-Kiste";
    load();
    const timer = setInterval(() => document.visibilityState === "visible" && load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load]);

  // Export für die Recherche (z. B. mit Claude): alle Bücher der Kiste mit den Feldern,
  // die ergänzt werden sollen. Die ausgefüllte Datei kommt über /live/import zurück.
  async function exportForResearch() {
    try {
      const r = await fetch(apiUrl("/admin/live/box?full=1"), { credentials: "include", cache: "no-store" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const j = await r.json();
      const day = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" });
      const out = {
        format: "christopherspages-live-research/1",
        exported_at: new Date().toISOString(),
        instructions:
          "Bitte pro Buch recherchieren und nur diese Felder ausfüllen/korrigieren: " +
          "year_first_published (Jahr der Erstveröffentlichung des Werks), " +
          "edition_year (Jahr DIESER Ausgabe, z. B. laut Impressum/ISBN), " +
          "comment (2–3 Sätze für das Live: Besonderheiten, Erstausgabe, Autor, Hintergrund; mit Quelle). " +
          "id und alle anderen Felder unverändert lassen. Ergebnis als JSON im selben Format zurückgeben.",
        books: (j.items || []).map((it) => ({
          id: it.id,
          nr: it.nr,
          title: it.title,
          subtitle: it.subtitle,
          author: it.author,
          publisher: it.publisher,
          isbn13: it.isbn13,
          isbn10: it.isbn10,
          pages: it.pages,
          year_first_published: it.year_first_published,
          edition_year: it.edition_year,
          comment: it.comment,
        })),
      };
      const blob = new Blob([JSON.stringify(out, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `live-kiste-${day}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    } catch (e) {
      setMsg(e?.message || "Export fehlgeschlagen");
    }
  }

  const items = data?.items || [];
  const since = data?.since ? data.since.split("-").reverse().join(".") : null;

  return (
    <main className="zr-box">
      <style>{CSS}</style>
      <LiveNavRow />
      <header className="zr-box__head">
        <div>
          <h1>Live-Kiste</h1>
          <div className="zr-box__sub">
            {items.length} {items.length === 1 ? "Buch" : "Bücher"} fürs Live vorbereitet{since ? ` · Uploads ab ${since}` : ""} · Nr. 1 oben in die Kiste
          </div>
        </div>
        <div className="zr-box__actions">
          <a href="/live/control">Steuerseite</a>
          <button type="button" onClick={load}>↻</button>
          <button type="button" onClick={() => window.print()}>Drucken</button>
          <button type="button" onClick={exportForResearch} disabled={!items.length}>Für Recherche exportieren</button>
          <a href="/live/import">Recherche importieren</a>
        </div>
      </header>

      {msg ? <div className="zr-box__msg">{msg}</div> : null}

      {data && !items.length ? <div className="zr-box__empty">Keine vorbereiteten Bücher im gewählten Zeitraum.</div> : null}

      <ol className="zr-box__grid">
        {items.map((it) => (
          <li key={it.id} className={it.nr === 1 ? "is-next" : undefined}>
            <span className="zr-box__nr">{it.nr}</span>
            <img src={it.cover} alt="" loading="lazy" />
            <div className="zr-box__title">{it.title || "Ohne Titel"}</div>
            <div className="zr-box__meta">
              {it.author || "—"} · {it.pages ?? "?"} S.
            </div>
            {it.nr === 1 ? <div className="zr-box__now">Jetzt dran</div> : null}
            {it.later ? <div className="zr-box__later">später</div> : null}
            <LiveFields it={it} />
            <a
              className="zr-box__edit"
              href={`/admin/search-update?${it.pages ? `pages=${it.pages}` : `q=${encodeURIComponent(it.title || "")}`}`}
              target="_blank"
              rel="noreferrer"
            >
              Bearbeiten ↗
            </a>
          </li>
        ))}
      </ol>
    </main>
  );
}

// Live-Daten eines Buchs: Kaufpreis (Roulette) und Geschichte (Kommentar).
// Gespeichert über den normalen Bearbeiten-Weg (PATCH /api/books/:id).
const fmtPrice = (n) => (n == null ? "" : Number.isInteger(n) ? String(n) : Number(n).toFixed(2).replace(".", ","));
function LiveFields({ it }) {
  const [price, setPrice] = useState(fmtPrice(it.purchase_price));
  const [story, setStory] = useState(it.comment || "");
  const [saved, setSaved] = useState({ price: fmtPrice(it.purchase_price), story: it.comment || "" });
  const [state, setState] = useState(""); // "" | busy | ok | error text
  const dirty = price.trim() !== saved.price || story.trim() !== saved.story.trim();

  async function save() {
    const p = price.trim().replace(/[€\s]/g, "");
    const pn = p ? Number(p.replace(",", ".")) : null;
    if (p && (!Number.isFinite(pn) || pn < 0)) {
      setState("Preis ist keine gültige Zahl");
      return;
    }
    setState("busy");
    try {
      const payload = {};
      if (p !== saved.price) payload.purchase_price = pn;
      if (story.trim() !== saved.story.trim()) payload.comment = story.trim() || null;
      await updateBook(it.id, payload);
      setSaved({ price: p, story: story.trim() });
      setPrice(p);
      setState("ok");
    } catch (e) {
      setState(e?.message || "Nicht gespeichert");
    }
  }

  return (
    <details className="zr-box__live" open={!saved.price}>
      <summary>
        {saved.price ? `💶 ${saved.price} €` : "Preis fehlt"}
        {saved.story ? " · ★ Geschichte" : ""}
      </summary>
      <label>
        Preis €
        <input
          value={price}
          inputMode="decimal"
          maxLength={8}
          placeholder="0,50"
          onChange={(e) => {
            setPrice(e.target.value.replace(/[^\d,.]/g, ""));
            setState("");
          }}
        />
      </label>
      <label>
        Geschichte (★ Wusstest du?)
        <textarea
          rows={3}
          value={story}
          placeholder="z. B. Erstausgabe 1981 im Eigenverlag …"
          onChange={(e) => {
            setStory(e.target.value);
            setState("");
          }}
        />
      </label>
      <button type="button" onClick={save} disabled={!dirty || state === "busy"}>
        {state === "busy" ? "Speichere …" : "Speichern"}
      </button>
      {state === "ok" ? <span className="zr-box__ok">Gespeichert ✔</span> : null}
      {state && state !== "ok" && state !== "busy" ? <span className="zr-box__err">{state}</span> : null}
    </details>
  );
}

const CSS = `
.zr-box { padding: 20px; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #17161b; }
.zr-box__head { display: flex; justify-content: space-between; align-items: flex-end; gap: 16px; flex-wrap: wrap; margin-bottom: 18px; }
.zr-box__head h1 { margin: 0; font-size: 28px; }
.zr-box__sub { color: #555; }
.zr-box__actions { display: flex; gap: 8px; align-items: center; }
.zr-box__actions a, .zr-box__actions button { border: 1px solid #ccc; background: #fff; border-radius: 10px; padding: 8px 12px; font: inherit; font-weight: 600; color: inherit; text-decoration: none; cursor: pointer; }
.zr-box__grid { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 16px; }
.zr-box__grid li { position: relative; border: 1px solid #e3e0d8; border-radius: 12px; padding: 10px; background: #fff; break-inside: avoid; }
.zr-box__grid li.is-next { border: 3px solid #f46050; }
.zr-box__nr { position: absolute; top: -10px; left: -10px; min-width: 36px; height: 36px; border-radius: 18px; background: #17161b; color: #fff; font-weight: 900; font-size: 18px; display: flex; align-items: center; justify-content: center; padding: 0 6px; }
.zr-box__grid li.is-next .zr-box__nr { background: #f46050; }
.zr-box__grid img { width: 100%; aspect-ratio: 2 / 3; object-fit: contain; background: #f5f2eb; border-radius: 6px; }
.zr-box__title { font-weight: 800; margin-top: 8px; line-height: 1.2; }
.zr-box__meta { color: #666; font-size: 13px; margin-top: 2px; }
.zr-box__now { margin-top: 6px; color: #f46050; font-weight: 900; font-size: 13px; text-transform: uppercase; }
.zr-box__later { margin-top: 6px; color: #777; font-weight: 700; font-size: 13px; text-transform: uppercase; }
.zr-box__edit { display: inline-block; margin-top: 6px; font-size: 13px; font-weight: 700; color: #2d6cdf; }
@media print { .zr-box__edit { display: none; } }
.zr-box__live { margin-top: 8px; border-top: 1px dashed #e3e0d8; padding-top: 6px; font-size: 13px; }
.zr-box__live summary { cursor: pointer; font-weight: 700; color: #3d7f2e; }
.zr-box__live label { display: grid; gap: 2px; margin-top: 6px; font-weight: 600; }
.zr-box__live input, .zr-box__live textarea { width: 100%; font: inherit; font-size: 16px; border: 1px solid #ccc; border-radius: 8px; padding: 6px 8px; }
.zr-box__live button { margin-top: 6px; border: 0; border-radius: 8px; padding: 8px 12px; background: #17161b; color: #fff; font: inherit; font-weight: 700; cursor: pointer; }
.zr-box__live button:disabled { opacity: .4; cursor: default; }
.zr-box__ok { margin-left: 8px; color: #3d7f2e; font-weight: 700; }
.zr-box__err { display: block; margin-top: 4px; color: #a7190e; font-weight: 700; }
@media print { .zr-box__live { display: none; } }
.zr-box__empty { color: #666; padding: 40px 0; text-align: center; }
.zr-box__msg { background: #a7190e; color: #fff; border-radius: 10px; padding: 10px 12px; margin-bottom: 12px; }
@media print {
  .zr-box__actions { display: none; }
  .zr-box { padding: 0; }
  .zr-box__grid { grid-template-columns: repeat(5, 1fr); gap: 10px; }
}
`;

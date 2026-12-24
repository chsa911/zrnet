// frontend/src/pages/LiveImportPage.jsx
// Recherche-Ergebnisse übernehmen: christopherspages.com/live/import
//
// Gegenstück zu "Für Recherche exportieren" auf /live/box. Die ausgefüllte Datei
// (format "christopherspages-live-research/1") hochladen oder einfügen; pro Buch werden
// die Felder Erstveröffentlichung, Ausgabe von und Kommentar alt/neu gegenübergestellt.
// Übernommen wird nur, was angehakt ist:
//   - leeres Feld -> Vorschlag ist vorab angehakt
//   - vorhandener Wert würde überschrieben -> NICHT vorab angehakt (bewusst entscheiden)
// Der aktuelle Stand kommt frisch aus GET /api/admin/live/box?full=1 (nicht aus der Datei).
// Bewusst nicht GET /api/books/:id – das stempelt reviewed_at. Bücher, die nicht mehr in
// der Kiste sind (schon registriert/Müll), werden übersprungen.
// Gespeichert wird über den normalen Bearbeiten-Weg (PATCH /api/books/:id, wie im
// Admin-Formular) – Zeitstempel und Audit-Log wie bei jeder Änderung.
import React, { useState } from "react";
import { updateBook } from "../api/books";
import { apiUrl } from "../api/apiRoot";
import LiveNavRow from "../components/LiveNavRow";

const FIELDS = [
  { key: "year_first_published", label: "Erstveröffentlichung", type: "year" },
  { key: "edition_year", label: "Ausgabe von", type: "year" },
  { key: "comment", label: "Kommentar / Geschichte", type: "text" },
];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_YEAR = new Date().getFullYear() + 1;

const norm = (v) => (v === null || v === undefined ? "" : String(v).trim());

function validate(field, raw) {
  const v = norm(raw);
  if (!v) return { ok: true, value: "" };
  if (field.type === "year") {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1450 || n > MAX_YEAR) return { ok: false, error: `kein gültiges Jahr (${v})` };
    return { ok: true, value: String(n) };
  }
  if (v.length > 2000) return { ok: false, error: "Text zu lang (max. 2000 Zeichen)" };
  return { ok: true, value: v };
}

export default function LiveImportPage() {
  const [rows, setRows] = useState([]); // [{ id, title, author, fields: { key: { cur, next, error, checked } }, status }]
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [paste, setPaste] = useState("");

  async function load(text) {
    setMsg("");
    setRows([]);
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      setMsg("Die Datei ist kein gültiges JSON.");
      return;
    }
    const books = Array.isArray(json) ? json : json?.books;
    if (!Array.isArray(books) || !books.length) {
      setMsg("Keine Bücher gefunden (erwartet: { books: [...] }).");
      return;
    }
    setBusy(true);
    let current;
    try {
      const r = await fetch(apiUrl("/admin/live/box?full=1"), { credentials: "include", cache: "no-store" });
      if (r.status === 401) throw new Error("Admin-Sitzung abgelaufen – bitte neu anmelden.");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      current = new Map(((await r.json()).items || []).map((it) => [it.id, it]));
    } catch (e) {
      setMsg(e?.message || "Aktuelle Daten konnten nicht geladen werden.");
      setBusy(false);
      return;
    }
    const out = [];
    for (const b of books) {
      const id = norm(b?.id).toLowerCase();
      if (!UUID_RE.test(id)) {
        out.push({ id: id || "?", title: b?.title || "?", status: "Übersprungen: ungültige id", fields: {} });
        continue;
      }
      const cur = current.get(id);
      if (!cur) {
        out.push({ id, title: b?.title || "?", status: "Übersprungen: nicht mehr in der Kiste (Zeitraum, schon registriert oder Müll)", fields: {} });
        continue;
      }
      const fields = {};
      for (const f of FIELDS) {
        if (!(f.key in (b || {}))) continue;
        const curV = norm(cur?.[f.key]);
        const v = validate(f, b[f.key]);
        const nextV = v.ok ? v.value : norm(b[f.key]);
        if (v.ok && nextV === curV) continue; // nichts zu ändern
        if (v.ok && !nextV) continue; // Vorschlag leer -> vorhandenen Wert nie löschen
        fields[f.key] = { cur: curV, next: nextV, error: v.ok ? "" : v.error, checked: v.ok && !curV };
      }
      out.push({
        id,
        title: cur?.title || b?.title || "?",
        author: cur?.author || b?.author || "",
        pages: cur?.pages ?? b?.pages ?? null,
        fields,
        status: Object.keys(fields).length ? "" : "Keine Änderungen",
      });
    }
    setRows(out);
    setBusy(false);
  }

  function onFile(e) {
    const f = e.target.files?.[0];
    if (!f) return;
    f.text().then(load);
    e.target.value = "";
  }

  function toggle(id, key) {
    setRows((rs) =>
      rs.map((r) =>
        r.id !== id ? r : { ...r, fields: { ...r.fields, [key]: { ...r.fields[key], checked: !r.fields[key].checked } } }
      )
    );
  }

  const pending = rows.filter((r) => Object.values(r.fields || {}).some((f) => f.checked && !f.error) && !r.done);

  async function apply() {
    setBusy(true);
    setMsg("");
    for (const r of pending) {
      const payload = {};
      for (const [key, f] of Object.entries(r.fields)) {
        if (!f.checked || f.error) continue;
        payload[key] = FIELDS.find((x) => x.key === key).type === "year" ? Number(f.next) : f.next;
      }
      try {
        await updateBook(r.id, payload);
        setRows((rs) => rs.map((x) => (x.id === r.id ? { ...x, done: true, status: "Übernommen ✔" } : x)));
      } catch (e) {
        setRows((rs) => rs.map((x) => (x.id === r.id ? { ...x, status: `Fehler: ${e?.message || "nicht gespeichert"}` } : x)));
      }
    }
    setBusy(false);
  }

  const nChecked = pending.reduce(
    (n, r) => n + Object.values(r.fields).filter((f) => f.checked && !f.error).length,
    0
  );

  return (
    <main className="zr-imp">
      <style>{CSS}</style>
      <LiveNavRow />
      <header className="zr-imp__head">
        <h1>Recherche importieren</h1>
        <a href="/live/box">← Kiste</a>
      </header>
      <p className="zr-imp__intro">
        Ausgefüllte Datei aus „Für Recherche exportieren“ hochladen oder unten einfügen. Leere Felder werden
        vorgeschlagen und sind angehakt; vorhandene Werte werden nur überschrieben, wenn du sie selbst anhakst.
        Vorhandene Werte werden nie gelöscht.
      </p>

      <div className="zr-imp__load">
        <label className="zr-imp__file">
          Datei wählen
          <input type="file" accept="application/json,.json" onChange={onFile} disabled={busy} />
        </label>
        <details>
          <summary>… oder JSON einfügen</summary>
          <textarea rows={6} value={paste} onChange={(e) => setPaste(e.target.value)} />
          <button type="button" onClick={() => load(paste)} disabled={busy || !paste.trim()}>
            Prüfen
          </button>
        </details>
      </div>

      {msg ? <div className="zr-imp__msg">{msg}</div> : null}
      {busy && !rows.length ? <div className="zr-imp__info">Lade aktuelle Daten …</div> : null}

      {rows.map((r) => (
        <section key={r.id} className={`zr-imp__book${r.done ? " is-done" : ""}`}>
          <div className="zr-imp__title">
            <b>{r.title}</b> {r.author ? `· ${r.author}` : ""} {r.pages ? `· ${r.pages} S.` : ""}
            {r.status ? <span className="zr-imp__status">{r.status}</span> : null}
          </div>
          {Object.entries(r.fields || {}).map(([key, f]) => (
            <label key={key} className={`zr-imp__field${f.error ? " has-error" : ""}`}>
              <input
                type="checkbox"
                checked={f.checked}
                disabled={!!f.error || r.done || busy}
                onChange={() => toggle(r.id, key)}
              />
              <span className="zr-imp__label">{FIELDS.find((x) => x.key === key).label}</span>
              <span className="zr-imp__cur">{f.cur || "—"}</span>
              <span className="zr-imp__arrow">→</span>
              <span className="zr-imp__next">{f.error ? `⚠ ${f.error}` : f.next}</span>
              {f.cur && !f.error ? <span className="zr-imp__warn">überschreibt</span> : null}
            </label>
          ))}
        </section>
      ))}

      {rows.length ? (
        <div className="zr-imp__bar">
          <button type="button" onClick={apply} disabled={busy || !nChecked}>
            {busy ? "Speichere …" : `${nChecked} ${nChecked === 1 ? "Feld" : "Felder"} übernehmen`}
          </button>
        </div>
      ) : null}
    </main>
  );
}

const CSS = `
.zr-imp { max-width: 980px; margin: 0 auto; padding: 20px; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #17161b; }
.zr-imp__head { display: flex; justify-content: space-between; align-items: baseline; }
.zr-imp__head h1 { margin: 0; font-size: 26px; }
.zr-imp__head a { color: inherit; font-weight: 600; }
.zr-imp__intro { color: #555; max-width: 70ch; }
.zr-imp__load { display: flex; gap: 16px; align-items: flex-start; flex-wrap: wrap; margin: 12px 0 18px; }
.zr-imp__file { display: inline-block; background: #17161b; color: #fff; border-radius: 10px; padding: 10px 14px; font-weight: 700; cursor: pointer; }
.zr-imp__file input { display: none; }
.zr-imp__load textarea { display: block; width: min(600px, 90vw); margin: 8px 0; font: 13px/1.4 ui-monospace, monospace; }
.zr-imp__load button, .zr-imp__bar button { border: 0; border-radius: 10px; padding: 10px 16px; font: inherit; font-weight: 800; background: #f46050; color: #fff; cursor: pointer; }
.zr-imp__load button:disabled, .zr-imp__bar button:disabled { opacity: .45; cursor: default; }
.zr-imp__book { border: 1px solid #e3e0d8; border-radius: 12px; padding: 12px 14px; margin-bottom: 12px; background: #fff; }
.zr-imp__book.is-done { opacity: .6; }
.zr-imp__title { margin-bottom: 6px; }
.zr-imp__status { margin-left: 10px; font-size: 13px; color: #3d7f2e; font-weight: 700; }
.zr-imp__field { display: grid; grid-template-columns: 22px 170px minmax(60px, 1fr) 18px minmax(60px, 2fr) auto; gap: 8px; align-items: start; padding: 6px 0; border-top: 1px dashed #eee; font-size: 14px; }
.zr-imp__label { font-weight: 700; }
.zr-imp__cur { color: #888; white-space: pre-line; }
.zr-imp__next { white-space: pre-line; }
.zr-imp__warn { color: #a7190e; font-size: 12px; font-weight: 700; text-transform: uppercase; }
.zr-imp__field.has-error .zr-imp__next { color: #a7190e; }
.zr-imp__bar { position: sticky; bottom: 0; background: #fff; padding: 12px 0; border-top: 1px solid #eee; text-align: right; }
.zr-imp__msg { background: #a7190e; color: #fff; border-radius: 10px; padding: 10px 12px; margin-bottom: 12px; }
.zr-imp__info { color: #666; }
@media (max-width: 700px) {
  .zr-imp__field { grid-template-columns: 22px 1fr; }
  .zr-imp__cur, .zr-imp__arrow, .zr-imp__next, .zr-imp__warn { grid-column: 2; }
}
`;

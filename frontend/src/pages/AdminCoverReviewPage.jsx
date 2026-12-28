// frontend/src/pages/AdminCoverReviewPage.jsx
// Cover-Werkstatt / Prüfgalerie (/admin/cover-review)
//
// Für jedes Buch mit Foto: links das aktive Cover, rechts der automatische Zuschnitt.
//   ✔ Übernehmen   Vorschlag wird das aktive Cover (Website + Live)
//   ✎ Korrigieren  Ecken am Rohfoto ziehen, dann Speichern
//   ↺ Auto neu     neu erkennen
// Fehlt ein Vorschlag, wird er beim Anzeigen erzeugt (1–2 s pro Buch, eins nach dem anderen).
// Schneller für viele Bücher: auf dem Server  node scripts/autocrop-covers.js in_progress
//
// API: GET /api/admin/covers/review, GET/POST /api/admin/covers/crop/:id[/propose|/accept]
import React, { useCallback, useEffect, useRef, useState } from "react";
import { apiUrl } from "../api/apiRoot";
import CoverCropEditor from "../components/CoverCropEditor";
import LiveNavRow from "../components/LiveNavRow";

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

const SCOPES = [
  ["in_progress", "Lesestapel"],
  ["in_stock", "Lager"],
  ["all", "Beide"],
];

export default function AdminCoverReviewPage() {
  const [scope, setScope] = useState("in_progress");
  const [open, setOpen] = useState(true);
  const [data, setData] = useState(null);
  const [items, setItems] = useState([]);
  const [err, setErr] = useState("");
  const [busyId, setBusyId] = useState(null);
  const [edit, setEdit] = useState(null); // item im Editor
  const genRef = useRef(false);

  const load = useCallback(async () => {
    setErr("");
    try {
      const j = await api(`/admin/covers/review?scope=${scope}&open=${open ? 1 : 0}&limit=48`);
      setData(j);
      setItems(j.items || []);
    } catch (e) {
      setErr(e.message);
    }
  }, [scope, open]);

  useEffect(() => {
    load();
  }, [load]);

  // Fehlende Vorschläge nacheinander erzeugen
  useEffect(() => {
    if (genRef.current) return;
    const next = items.find((it) => !it.state);
    if (!next) return;
    genRef.current = true;
    (async () => {
      try {
        const j = await api(`/admin/covers/crop/${next.id}`);
        setItems((list) => list.map((it) => (it.id === next.id ? { ...it, ...j } : it)));
      } catch (e) {
        setItems((list) => list.map((it) => (it.id === next.id ? { ...it, state: "error", err: e.message } : it)));
      } finally {
        genRef.current = false;
      }
    })();
  }, [items]);

  const update = (id, j) => setItems((list) => list.map((it) => (it.id === id ? { ...it, ...j } : it)));

  const accept = async (it, quad, rot) => {
    setBusyId(it.id);
    try {
      const j = await api(`/admin/covers/crop/${it.id}/accept`, { method: "POST", body: quad ? { quad, rot } : {} });
      update(it.id, j);
      setEdit(null);
    } catch (e) {
      alert(e.message);
    } finally {
      setBusyId(null);
    }
  };
  const auto = async (it) => {
    setBusyId(it.id);
    try {
      const j = await api(`/admin/covers/crop/${it.id}/propose`, { method: "POST" });
      update(it.id, j);
      if (edit?.id === it.id) setEdit({ ...it, ...j });
    } catch (e) {
      alert(e.message);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <main className="zr-cr">
      <style>{CSS}</style>
      <LiveNavRow />
      <h1>Cover-Werkstatt</h1>
      <p className="zr-cr__sum">
        {data ? (
          <>
            {data.accepted} von {data.total} Covern geprüft · <b>{data.open}</b> offen
          </>
        ) : (
          "Lade …"
        )}
      </p>
      <div className="zr-cr__filters">
        {SCOPES.map(([k, l]) => (
          <button key={k} type="button" className={scope === k ? "is-on" : ""} onClick={() => setScope(k)}>
            {l}
          </button>
        ))}
        <label>
          <input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} /> nur offene
        </label>
        <button type="button" onClick={load}>
          Neu laden
        </button>
      </div>
      {err ? <p className="zr-cr__err">{err}</p> : null}

      {edit ? (
        <div className="zr-cr__modal" role="dialog" aria-label="Cover korrigieren">
          <div className="zr-cr__dlg">
            <h2>{edit.title || "Ohne Titel"}</h2>
            <CoverCropEditor
              src={edit.raw}
              quad={edit.quad}
              rot={edit.rot}
              busy={busyId === edit.id}
              onSave={(q, r) => accept(edit, q, r)}
              onCancel={() => setEdit(null)}
              onAuto={() => auto(edit)}
            />
          </div>
        </div>
      ) : null}

      <div className="zr-cr__grid">
        {items.map((it) => (
          <article key={it.id} className={`zr-cr__card${it.state === "accepted" ? " is-done" : ""}`}>
            <div className="zr-cr__imgs">
              <figure>
                {it.active ? <img src={it.active} alt="" loading="lazy" /> : <span>–</span>}
                <figcaption>aktiv</figcaption>
              </figure>
              <figure>
                {it.proposal ? <img src={it.proposal} alt="" loading="lazy" /> : <span>{it.state === "error" ? "Fehler" : "erkenne …"}</span>}
                <figcaption>
                  {it.state === "accepted" ? "übernommen ✔" : it.conf != null && it.conf < 0.8 ? "Vorschlag · ⚠ unsicher" : "Vorschlag"}
                </figcaption>
              </figure>
            </div>
            <div className="zr-cr__title">
              <b>{it.title || "Ohne Titel"}</b>
              {it.author ? <span> · {it.author}</span> : null}
            </div>
            <div className="zr-cr__btns">
              <button
                type="button"
                className="is-ok"
                disabled={busyId === it.id || !it.proposal || it.state === "accepted"}
                onClick={() => accept(it)}
              >
                ✔ Übernehmen
              </button>
              <button type="button" disabled={busyId === it.id || !it.raw} onClick={() => setEdit(it)}>
                ✎ Korrigieren
              </button>
              <button type="button" disabled={busyId === it.id || !it.raw} onClick={() => auto(it)} title="Neu erkennen">
                ↺
              </button>
            </div>
          </article>
        ))}
      </div>
      {data && items.length === 0 ? <p>Nichts offen – alle Cover geprüft.</p> : null}
    </main>
  );
}

const CSS = `
.zr-cr { max-width: 1200px; margin: 0 auto; padding: 16px; font: 15px/1.4 system-ui, sans-serif; color: #222; }
.zr-cr h1 { margin: 0 0 4px; }
.zr-cr__sum { margin: 0 0 12px; color: #555; }
.zr-cr__filters { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 16px; }
.zr-cr__filters button { font: inherit; padding: 7px 12px; border-radius: 8px; border: 1px solid #bbb; background: #fff; }
.zr-cr__filters button.is-on { background: #222; color: #fff; border-color: #222; }
.zr-cr__err { color: #a7190e; }
.zr-cr__grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); gap: 14px; }
.zr-cr__card { border: 1px solid #ddd; border-radius: 12px; padding: 10px; background: #fff; display: grid; gap: 8px; }
.zr-cr__card.is-done { opacity: .6; }
.zr-cr__imgs { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.zr-cr__imgs figure { margin: 0; text-align: center; }
.zr-cr__imgs img, .zr-cr__imgs span { width: 100%; aspect-ratio: 2 / 3; object-fit: contain; background: #f2f0ea; border-radius: 6px; display: grid; place-items: center; color: #888; }
.zr-cr__imgs figcaption { font-size: 12px; color: #666; margin-top: 3px; }
.zr-cr__title { font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.zr-cr__btns { display: flex; gap: 6px; }
.zr-cr__btns button { flex: 1 1 auto; font: inherit; font-weight: 700; padding: 8px 6px; white-space: nowrap; font-size: 14px; border-radius: 8px; border: 1px solid #bbb; background: #fff; }
.zr-cr__btns button.is-ok { background: #1f8a4c; color: #fff; border-color: #1f8a4c; }
.zr-cr__btns button:disabled { opacity: .45; }
.zr-cr__modal { position: fixed; inset: 0; z-index: 50; background: rgba(0,0,0,.6); display: grid; place-items: center; padding: 12px; }
.zr-cr__dlg { background: #fff; border-radius: 14px; padding: 14px; width: min(520px, 100%); max-height: 96vh; overflow: auto; }
.zr-cr__dlg h2 { margin: 0 0 10px; font-size: 18px; }
`;

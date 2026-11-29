// frontend/src/components/BarcodeWidthLine.jsx
//
// Teil des Barcode-Dashboards: zeigt auf einer cm-Linie, welche Barcode-Serien
// aktuell welchem Breitenbereich zugeordnet sind (neues System ab 23.11.2026).
// Klassen (backend/utils/barcodeRules.js via /admin/barcodes/width-classes) und
// Belegung (/admin/barcodes/occupancy) lädt die Seite und übergibt sie.

import React, { useMemo } from "react";
import "./BarcodeWidthLine.css";

// Anzeigefarben je Farbbuchstabe
export const COLOR_CSS = {
  i: "#8e44ad", // lila
  b: "#1e66d0", // blau
  s: "#111111", // schwarz
  g: "#1f9d55", // grün
  p: "#e84393", // pink
  n: "#f08c00", // orange
  k: "#27346e", // Kugelschreiber
  t: "#d62828", // rot
  u: "#8a8a8a", // grau
};

export const POS_NAME = { d: "unten", o: "oben", l: "links", r: "rechts" };

// Sichtbarer Ausschnitt der Linie in mm. Klassen außerhalb werden abgeschnitten.
const AXIS_MIN = 100;
const AXIS_MAX = 160;

function cm(mm) {
  return (mm / 10).toFixed(1).replace(".", ",");
}

function pct(mm) {
  const clamped = Math.min(AXIS_MAX, Math.max(AXIS_MIN, mm));
  return ((clamped - AXIS_MIN) / (AXIS_MAX - AXIS_MIN)) * 100;
}

export function rangeLabel(c) {
  if (c.minMm <= 0) return `bis ${cm(c.maxMm)} cm`;
  if (c.maxMm >= 1000) return `ab ${cm(c.minMm)} cm`;
  return `${cm(c.minMm)} – ${cm(c.maxMm)} cm`;
}

export default function BarcodeWidthLine({ classes = [], occupancy = [], error = "" }) {
  // Belegung je Präfix (occupancy ist nach prefix × sizegroup × band gruppiert)
  const byPrefix = useMemo(() => {
    const m = new Map();
    for (const r of occupancy) {
      const key = String(r.prefix || "").toLowerCase();
      if (!key) continue;
      const cur = m.get(key) || { total: 0, taken: 0, free: 0, other: 0, next: null };
      cur.total += Number(r.total) || 0;
      cur.taken += Number(r.taken) || 0;
      cur.free += Number(r.free) || 0;
      cur.other += Number(r.other) || 0;
      if (!cur.next && r.next_free_barcode) cur.next = r.next_free_barcode;
      m.set(key, cur);
    }
    return m;
  }, [occupancy]);

  const ticks = useMemo(() => {
    const out = [];
    for (let mm = AXIS_MIN; mm <= AXIS_MAX; mm += 5) out.push(mm);
    return out;
  }, []);

  const boundaries = useMemo(
    () => new Set(classes.map((c) => c.minMm).filter((mm) => mm > AXIS_MIN && mm < AXIS_MAX)),
    [classes]
  );

  if (error) return <div className="bwl-error">{error}</div>;
  if (!classes.length) return null;

  return (
    <section className="bwl" aria-label="Barcode-Serien nach Breite">
      <h2 className="bwl-title">Breitenbereiche → Barcode-Serien</h2>

      {/* Linie */}
      <div className="bwl-line-wrap">
        <div className="bwl-line">
          {classes.map((c) => {
            const left = pct(c.minMm);
            const right = pct(c.maxMm + 1);
            if (right <= left) return null;
            return (
              <div
                key={c.sizeClass}
                className="bwl-seg"
                style={{ left: `${left}%`, width: `${right - left}%`, background: COLOR_CSS[c.color] || "#ccc" }}
                title={`${c.colorName}: ${rangeLabel(c)}`}
              >
                {c.minMm < AXIS_MIN ? <span className="bwl-arrow bwl-arrow-l">◀</span> : null}
                <span className="bwl-seg-letter">{c.color}</span>
                {c.maxMm >= AXIS_MAX ? <span className="bwl-arrow bwl-arrow-r">▶</span> : null}
              </div>
            );
          })}
        </div>
        <div className="bwl-axis">
          {ticks.map((mm) => (
            <div
              key={mm}
              className={`bwl-tick${boundaries.has(mm) ? " bwl-tick-major" : ""}`}
              style={{ left: `${pct(mm)}%` }}
            >
              <span>{cm(mm)}</span>
            </div>
          ))}
        </div>
        <div className="bwl-unit">cm · Breite wird auf ganze mm gerundet (10,95 cm → 11,0 cm)</div>
      </div>

      {/* Serien je Klasse */}
      <div className="bwl-cards">
        {classes.map((c) => {
          const activeIdx = c.prefixes.findIndex((p) => (byPrefix.get(p)?.free || 0) > 0);
          return (
            <div key={c.sizeClass} className="bwl-card" style={{ borderTopColor: COLOR_CSS[c.color] || "#ccc" }}>
              <div className="bwl-card-head">
                <span className="bwl-dot" style={{ background: COLOR_CSS[c.color] || "#ccc" }} />
                <b>{c.colorName}</b>
                <span className="bwl-range">{rangeLabel(c)}</span>
              </div>
              <ul className="bwl-series">
                {c.prefixes.map((p, i) => {
                  const o = byPrefix.get(p);
                  const total = o?.total || 0;
                  const used = total ? Math.round((o.taken / total) * 100) : 0;
                  const state = !o || !total ? "missing" : o.free === 0 ? "full" : i === activeIdx ? "active" : "wait";
                  return (
                    <li key={p} className={`bwl-s bwl-s-${state}`}>
                      <span className="bwl-s-code">{p}</span>
                      <span className="bwl-s-pos">{POS_NAME[c.positions[i]] || ""}</span>
                      <span className="bwl-s-bar">
                        <span style={{ width: `${used}%`, background: COLOR_CSS[c.color] || "#888" }} />
                      </span>
                      <span className="bwl-s-num">
                        {!total ? "keine Codes" : o.free === 0 ? "voll" : `${o.free} frei`}
                      </span>
                      {state === "active" ? (
                        <span className="bwl-s-tag" title={o.next ? `nächster: ${o.next}` : undefined}>
                          aktuell{o.next ? ` · ${o.next}` : ""}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
              {activeIdx < 0 ? <div className="bwl-warn">Alle Serien dieser Breite sind voll!</div> : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Wofür wird ein Präfix (z. B. "db") im neuen System verwendet?
 * null = Serie wird für neue Bücher nicht mehr vergeben.
 */
export function usageOfPrefix(classes, prefix) {
  const p = String(prefix || "").toLowerCase();
  for (const c of classes || []) {
    const i = (c.prefixes || []).indexOf(p);
    if (i >= 0) return { cls: c, rank: i + 1, pos: c.positions[i] };
  }
  return null;
}

// frontend/src/components/CoverCropEditor.jsx
// Ecken-Korrektur für die Cover-Werkstatt: Rohfoto mit den vier erkannten Ecken als Griffe.
// Mit dem Finger (oder der Maus) ziehen, dann "Speichern". Ecken in Anteilen 0..1 des Fotos.
//
// Props:
//   src     URL des Rohfotos
//   quad    [[x,y] x4] (tl, tr, br, bl) – Vorschlag
//   rot     0..3 (90°-Schritte, wird nach dem Entzerren gedreht)
//   busy    Speichern läuft
//   onSave(quad, rot), onCancel(), onAuto() (optional: neu erkennen)
import React, { useEffect, useRef, useState } from "react";

const FULL = [
  [0, 0],
  [1, 0],
  [1, 1],
  [0, 1],
];
const clamp = (n) => Math.max(0, Math.min(1, n));

export default function CoverCropEditor({ src, quad, rot = 0, busy, onSave, onCancel, onAuto }) {
  const [q, setQ] = useState(quad || FULL);
  const [r, setR] = useState(rot || 0);
  const [drag, setDrag] = useState(-1);
  const boxRef = useRef(null);

  useEffect(() => {
    setQ(quad || FULL);
    setR(rot || 0);
  }, [quad, rot]);

  const posFromEvent = (e) => {
    const b = boxRef.current.getBoundingClientRect();
    return [clamp((e.clientX - b.left) / b.width), clamp((e.clientY - b.top) / b.height)];
  };
  const down = (i) => (e) => {
    e.preventDefault();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setDrag(i);
  };
  const move = (e) => {
    if (drag < 0) return;
    const p = posFromEvent(e);
    setQ((old) => old.map((c, i) => (i === drag ? p : c)));
  };
  const up = () => setDrag(-1);

  const pts = q.map(([x, y]) => `${x * 100},${y * 100}`).join(" ");

  return (
    <div className="zr-cce">
      <style>{CSS}</style>
      <div className="zr-cce__box" ref={boxRef} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
        <img src={src} alt="Rohfoto" draggable={false} />
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <mask id="zr-cce-m">
              <rect x="0" y="0" width="100" height="100" fill="white" />
              <polygon points={pts} fill="black" />
            </mask>
          </defs>
          <rect x="0" y="0" width="100" height="100" fill="rgba(0,0,0,.45)" mask="url(#zr-cce-m)" />
          <polygon points={pts} fill="none" stroke="#e9b949" strokeWidth="0.6" vectorEffect="non-scaling-stroke" />
        </svg>
        {q.map(([x, y], i) => (
          <button
            key={i}
            type="button"
            className={`zr-cce__h${drag === i ? " is-drag" : ""}`}
            style={{ left: `${x * 100}%`, top: `${y * 100}%` }}
            onPointerDown={down(i)}
            aria-label={["Ecke oben links", "Ecke oben rechts", "Ecke unten rechts", "Ecke unten links"][i]}
          />
        ))}
      </div>
      <div className="zr-cce__bar">
        <button type="button" onClick={() => setR((r + 1) % 4)} disabled={busy} title="Ergebnis um 90° drehen">
          ↻ 90°{r ? ` (${r * 90}°)` : ""}
        </button>
        <button type="button" onClick={() => setQ(FULL)} disabled={busy}>
          Ganzes Foto
        </button>
        {onAuto ? (
          <button type="button" onClick={onAuto} disabled={busy}>
            Auto neu
          </button>
        ) : null}
      </div>
      <div className="zr-cce__bar">
        <button type="button" className="is-main" onClick={() => onSave(q, r)} disabled={busy}>
          {busy ? "Speichere …" : "Speichern"}
        </button>
        <button type="button" onClick={onCancel} disabled={busy}>
          Abbrechen
        </button>
      </div>
    </div>
  );
}

const CSS = `
.zr-cce { display: grid; gap: 10px; }
.zr-cce__box { position: relative; touch-action: none; user-select: none; -webkit-user-select: none; line-height: 0; border-radius: 10px; overflow: hidden; background: #111; }
.zr-cce__box img { width: 100%; height: auto; display: block; pointer-events: none; }
.zr-cce__box svg { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }
.zr-cce__h { position: absolute; width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 50%; border: 3px solid #fff;
  background: rgba(233,185,73,.85); box-shadow: 0 2px 8px rgba(0,0,0,.5); padding: 0; cursor: grab; touch-action: none; }
.zr-cce__h.is-drag { transform: scale(1.25); cursor: grabbing; background: #e9b949; }
.zr-cce__bar { display: flex; gap: 8px; flex-wrap: wrap; }
.zr-cce__bar button { flex: 1 1 auto; font: inherit; font-size: 16px; font-weight: 700; padding: 11px 12px; border-radius: 10px;
  border: 1px solid #bbb; background: #fff; color: #222; }
.zr-cce__bar button.is-main { background: #1f8a4c; border-color: #1f8a4c; color: #fff; }
.zr-cce__bar button:disabled { opacity: .55; }
`;

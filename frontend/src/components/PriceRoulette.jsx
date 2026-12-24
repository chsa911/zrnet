// frontend/src/components/PriceRoulette.jsx
// Roulette für die Live-Ansicht (/live): eine Scheibe mit Buchpreisen oder Erscheinungsjahren,
// die sich `dur` Sekunden dreht und genau auf segs[target] (dem echten Wert) stehen bleibt.
// Gesteuert über /live/control (POST /api/admin/live/roulette). Jeder neue Start hat ein
// neues `spinKey` (Zeitstempel vom Server) und startet die Animation neu.
//
// Props:
//   kind     "price" (Standard) oder "year"
//   segs     ["0,10 €", "0,50 €", ...] bzw. ["1962", "1975", ...]  4–16 Felder
//   target   Index des echten Preises in segs
//   dur      Drehdauer = Ratezeit in Sekunden
//   jitter   -0.5..0.5: wo genau im Zielfeld der Zeiger landet (vom Server, damit es nicht immer die Mitte ist)
//   spinKey  ändert sich bei jedem neuen Dreh
//   skip     true = sofort das Ergebnis zeigen (z. B. Seite neu geladen, Dreh ist längst vorbei)
import React, { useEffect, useRef, useState } from "react";

// Kleines "Klick" pro Feld; nur wenn der Browser Ton erlaubt (sonst still)
function makeTicker() {
  let ctx = null;
  try {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
  } catch {
    return () => {};
  }
  return () => {
    if (ctx.state !== "running") return;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = "square";
    o.frequency.value = 1500;
    g.gain.value = 0.04;
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.04);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.05);
  };
}

export default function PriceRoulette({ kind = "price", segs, target, dur, jitter = 0, spinKey, skip = false }) {
  const n = segs.length;
  const step = 360 / n;
  const finalRot = (turns) => 360 * turns - target * step + jitter * step * 0.6;
  const [rot, setRot] = useState(() => (skip ? finalRot(0) : 0));
  const [phase, setPhase] = useState(skip ? "done" : "spin"); // spin | done
  const [left, setLeft] = useState(dur);
  const rotRef = useRef(rot);

  useEffect(() => {
    if (skip) {
      setRot(finalRot(0));
      setPhase("done");
      return undefined;
    }
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const tick = makeTicker();
    const start = rotRef.current % 360;
    const turns = Math.max(4, Math.round(dur / 2.2));
    const end = finalRot(turns) + (start > 0 ? 360 : 0);
    const t0 = performance.now();
    const ms = dur * 1000;
    let raf = 0;
    let lastSeg = null;
    setPhase("spin");

    const frame = (now) => {
      const p = Math.min(1, (now - t0) / ms);
      const e = reduce ? p : 1 - Math.pow(1 - p, 4);
      const r = start + (end - start) * e;
      rotRef.current = r;
      setRot(r);
      setLeft(Math.max(0, Math.ceil((ms - (now - t0)) / 1000)));
      const seg = Math.floor(((((-r % 360) + 360) % 360) + step / 2) / step) % n;
      if (seg !== lastSeg) {
        lastSeg = seg;
        tick();
      }
      if (p < 1) raf = requestAnimationFrame(frame);
      else setPhase("done");
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spinKey]);

  const R = 190;
  const font = Math.max(14, Math.min(30, 220 / n));
  const done = phase === "done";

  return (
    <div className="zr-roul">
      <style>{CSS}</style>
      <div className={`zr-roul__box${done ? "" : " is-spin"}`}>
        <div className="zr-roul__ptr" aria-hidden="true" />
        <svg viewBox="-200 -200 400 400" role="img" aria-label="Preis-Roulette">
          <circle r="199" fill="#7a5a1c" />
          <circle r="194" fill="#e9b949" />
          <g transform={`rotate(${rot})`}>
            {segs.map((label, i) => {
              const a0 = ((i * step - 90 - step / 2) * Math.PI) / 180;
              const a1 = (((i + 1) * step - 90 - step / 2) * Math.PI) / 180;
              const d = `M0 0 L${R * Math.cos(a0)} ${R * Math.sin(a0)} A${R} ${R} 0 ${step > 180 ? 1 : 0} 1 ${R * Math.cos(a1)} ${R * Math.sin(a1)} Z`;
              const fill = done && i === target ? "#e9b949" : i % 2 ? "#232229" : "#d9412f";
              return (
                <g key={i}>
                  <path d={d} fill={fill} stroke="#e9b949" strokeWidth="1.5" />
                  <text
                    x="0"
                    y={-R * 0.62}
                    transform={`rotate(${i * step})`}
                    textAnchor="middle"
                    dominantBaseline="middle"
                    fill="#f5f2eb"
                    fontWeight="800"
                    fontSize={font}
                    fontFamily="'Sofia Sans Condensed', system-ui, sans-serif"
                  >
                    {label}
                  </text>
                </g>
              );
            })}
          </g>
          <circle r="44" fill="#17161b" stroke="#e9b949" strokeWidth="4" />
          <text y="2" textAnchor="middle" dominantBaseline="middle" fill="#f46050" fontWeight="800" fontSize={kind === "year" ? 16 : 20}>
            {kind === "year" ? "Year ?" : "€ ?"}
          </text>
        </svg>
      </div>
      <div className={`zr-roul__status${done ? " is-hit" : ""}`} aria-live="polite">
        {done ? `${kind === "year" ? "Printed" : "Paid"}: ${segs[target]}` : "Drop your guess in the chat!"}
      </div>
      <div className="zr-roul__timer">{done ? "Who got it right?" : left > 3 ? `${left} seconds left to guess` : "Almost there …"}</div>
    </div>
  );
}

const CSS = `
.zr-roul { display: flex; flex-direction: column; align-items: center; gap: 1.6vmin; }
.zr-roul__box { position: relative; width: min(78vmin, 640px); aspect-ratio: 1; }
.zr-roul__box svg { width: 100%; height: 100%; display: block; filter: drop-shadow(0 2vmin 5vmin rgba(0,0,0,.55)); }
.zr-roul__ptr { position: absolute; left: 50%; top: -1vmin; transform: translateX(-50%); z-index: 2;
  border-left: 3vmin solid transparent; border-right: 3vmin solid transparent; border-top: 6vmin solid #e9b949;
  filter: drop-shadow(0 .4vmin .6vmin rgba(0,0,0,.5)); }
.zr-roul__box.is-spin .zr-roul__ptr { animation: zrRoulWob .12s ease-in-out infinite alternate; }
@keyframes zrRoulWob { to { transform: translateX(-50%) rotate(-7deg); } }
.zr-roul__status { font: 900 6vmin/1.1 'Sofia Sans Condensed', system-ui, sans-serif; text-transform: uppercase; color: #e9b949; text-align: center; }
.zr-roul__status.is-hit { color: #fff; background: #f46050; padding: 1vmin 3vmin; border-radius: 2vmin; animation: zrRoulPop .6s cubic-bezier(.2,1.6,.4,1); }
@keyframes zrRoulPop { from { transform: scale(.6); opacity: 0; } }
.zr-roul__timer { color: #c8c4bc; font-size: 3vmin; }
@media (prefers-reduced-motion: reduce) { .zr-roul__ptr, .zr-roul__status { animation: none !important; } }
`;

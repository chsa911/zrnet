// frontend/src/components/PriceRoulette.jsx
// Roulette für die Live-Ansicht (/live): eine Scheibe mit Buchpreisen oder Erscheinungsjahren,
// die sich `dur` Sekunden dreht und genau auf segs[target] (dem echten Wert) stehen bleibt.
// Gesteuert über /live/control (POST /api/admin/live/roulette). Jeder neue Start hat ein
// neues `spinKey` (Zeitstempel vom Server) und startet die Animation neu.
//
// Props:
//   kind     "price" (Flohmarkt, Standard), "new" (Neupreis), "used" (online gebraucht) oder "year"
//   compare  optional { new, newEuro, used, usedCount, paid, saved } – Dreier-Vergleich nach dem Stopp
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

const LABEL = { price: "Paid", new: "New", used: "Online used", year: "Printed" };
const HUB = { price: "€ ?", new: "New ?", used: "Used ?", year: "Year ?" };

// Drehverlauf: langsam anlaufen (Zahlen lesbar), schneller werden, eine Weile Schwung halten,
// dann gleichmäßig auslaufen bis zum völligen Stillstand. Liefert 0..1 (zurückgelegter Weg).
function makeSpinCurve({ start = 0.15, accel = 0.18, cruise = 0.45, steps = 600 } = {}) {
  const smooth = (x) => x * x * (3 - 2 * x);
  const speed = (t) =>
    t < accel
      ? start + (1 - start) * smooth(t / accel)
      : t < cruise
      ? 1
      : Math.pow(1 - (t - cruise) / (1 - cruise), 2);
  const cum = new Float64Array(steps + 1);
  for (let i = 1; i <= steps; i++) {
    const t0 = (i - 1) / steps;
    const t1 = i / steps;
    cum[i] = cum[i - 1] + ((speed(t0) + speed(t1)) / 2) * (t1 - t0);
  }
  const total = cum[steps];
  return (p) => {
    const x = Math.min(1, Math.max(0, p)) * steps;
    const i = Math.floor(x);
    if (i >= steps) return 1;
    return (cum[i] + (cum[i + 1] - cum[i]) * (x - i)) / total;
  };
}
const spinCurve = makeSpinCurve();

export default function PriceRoulette({ kind = "price", segs, target, dur, jitter = 0, spinKey, skip = false, compare = null }) {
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
    // Umdrehungen: genug Schwung, aber nicht so schnell, dass man nichts mehr erkennt
    const turns = Math.max(3, Math.round(dur / 3));
    const end = finalRot(turns) + (start > 0 ? 360 : 0);
    const t0 = performance.now();
    const ms = dur * 1000;
    let raf = 0;
    let lastSeg = null;
    setPhase("spin");

    const frame = (now) => {
      const p = Math.min(1, (now - t0) / ms);
      const e = reduce ? p : spinCurve(p);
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
          <text y="2" textAnchor="middle" dominantBaseline="middle" fill="#f46050" fontWeight="800" fontSize={kind === "price" ? 20 : 15}>
            {HUB[kind] || HUB.price}
          </text>
        </svg>
      </div>
      <div className={`zr-roul__status${done ? " is-hit" : ""}`} aria-live="polite">
        {done ? `${LABEL[kind] || LABEL.price}: ${segs[target]}` : "Drop your guess in the chat!"}
      </div>
      {done && kind !== "year" && compare && [compare.new, compare.used, compare.paid].filter(Boolean).length >= 2 ? (
        <div className="zr-roul__cmp">
          {compare.new ? (
            <div className={kind === "new" ? "is-on" : undefined}>
              <span>New</span>
              <b>{compare.new}</b>
              {compare.newEuro ? <small>{compare.newEuro}</small> : null}
            </div>
          ) : null}
          {compare.used ? (
            <div className={kind === "used" ? "is-on" : undefined}>
              <span>Online used</span>
              <b>{compare.used}</b>
              {compare.usedCount ? <small>{compare.usedCount} offers</small> : null}
            </div>
          ) : null}
          {compare.paid ? (
            <div className={kind === "price" ? "is-on" : undefined}>
              <span>Flea market</span>
              <b>{compare.paid}</b>
              {compare.saved != null && compare.saved > 0 ? <small>{compare.saved}% off new</small> : null}
            </div>
          ) : null}
        </div>
      ) : null}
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
.zr-roul__cmp { display: flex; gap: 2vmin; font-family: 'Sofia Sans Condensed', system-ui, sans-serif; animation: zrRoulPop .6s .3s both cubic-bezier(.2,1.6,.4,1); }
.zr-roul__cmp > div { display: flex; flex-direction: column; align-items: center; min-width: 18vmin; padding: 1.2vmin 2vmin;
  border-radius: 1.6vmin; background: rgba(255,255,255,.08); color: #f5f2eb; border: .3vmin solid transparent; }
.zr-roul__cmp > div.is-on { border-color: #e9b949; background: rgba(233,185,73,.16); }
.zr-roul__cmp span { font-size: 2.4vmin; text-transform: uppercase; letter-spacing: .08em; color: #c8c4bc; }
.zr-roul__cmp b { font: 900 5vmin/1.1 'Sofia Sans Condensed', system-ui, sans-serif; }
.zr-roul__cmp small { font-size: 2.2vmin; color: #e9b949; }
@media (prefers-reduced-motion: reduce) { .zr-roul__ptr, .zr-roul__status, .zr-roul__cmp { animation: none !important; } }
`;

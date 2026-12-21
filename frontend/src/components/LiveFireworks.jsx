// frontend/src/components/LiveFireworks.jsx
// Feuerwerk für die Live-Ansicht (/live): wird auf /live/control mit "🎆 Richtig geraten!"
// ausgelöst (POST /api/admin/live/celebrate). Zeigt ein paar Sekunden Raketen und Funken
// über der ganzen Ansicht und groß den Namen des Gewinners, z. B. "Anna hat's gewusst!".
// Jeder neue Start hat ein neues `fireKey` (Zeitstempel vom Server).
import React, { useEffect, useRef, useState } from "react";

const COLORS = ["#f46050", "#e9b949", "#ffffff", "#7fd1ff", "#b7f36b", "#ff8ad8"];
const RUN_MS = 6500;

export default function LiveFireworks({ name, fireKey }) {
  const canvasRef = useRef(null);
  const [on, setOn] = useState(true);

  useEffect(() => {
    setOn(true);
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
    const off = setTimeout(() => setOn(false), RUN_MS);
    if (reduce) return () => clearTimeout(off);

    const c = canvasRef.current;
    const ctx = c?.getContext("2d");
    if (!ctx) return () => clearTimeout(off);
    const fit = () => {
      c.width = c.clientWidth * (window.devicePixelRatio || 1);
      c.height = c.clientHeight * (window.devicePixelRatio || 1);
    };
    fit();
    const rockets = [];
    const sparks = [];
    const t0 = performance.now();
    let lastLaunch = 0;
    let raf = 0;

    const launch = () => {
      const w = c.width;
      const h = c.height;
      rockets.push({
        x: w * (0.15 + Math.random() * 0.7),
        y: h,
        vy: -(h * (0.018 + Math.random() * 0.006)),
        top: h * (0.15 + Math.random() * 0.3),
        color: COLORS[Math.floor(Math.random() * COLORS.length)],
      });
    };
    const burst = (r) => {
      const n = 70;
      const speed = c.width * 0.006;
      for (let i = 0; i < n; i++) {
        const a = (Math.PI * 2 * i) / n;
        const s = speed * (0.5 + Math.random() * 0.7);
        sparks.push({ x: r.x, y: r.y, vx: Math.cos(a) * s, vy: Math.sin(a) * s, life: 1, color: r.color });
      }
    };

    const frame = (now) => {
      const t = now - t0;
      ctx.globalCompositeOperation = "destination-out";
      ctx.fillStyle = "rgba(0,0,0,0.22)";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.globalCompositeOperation = "lighter";
      if (t < RUN_MS - 1800 && now - lastLaunch > 380) {
        launch();
        if (Math.random() < 0.5) launch();
        lastLaunch = now;
      }
      for (let i = rockets.length - 1; i >= 0; i--) {
        const r = rockets[i];
        r.y += r.vy;
        ctx.fillStyle = r.color;
        ctx.fillRect(r.x - 2, r.y - 6, 4, 12);
        if (r.y <= r.top) {
          burst(r);
          rockets.splice(i, 1);
        }
      }
      const g = c.height * 0.00018;
      for (let i = sparks.length - 1; i >= 0; i--) {
        const p = sparks[i];
        p.x += p.vx;
        p.y += p.vy;
        p.vy += g * 30;
        p.vx *= 0.985;
        p.vy *= 0.985;
        p.life -= 0.012;
        if (p.life <= 0) {
          sparks.splice(i, 1);
          continue;
        }
        ctx.globalAlpha = Math.max(0, p.life);
        ctx.fillStyle = p.color;
        ctx.beginPath();
        ctx.arc(p.x, p.y, 2.6 * (window.devicePixelRatio || 1), 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      if (t < RUN_MS) raf = requestAnimationFrame(frame);
      else ctx.clearRect(0, 0, c.width, c.height);
    };
    raf = requestAnimationFrame(frame);
    window.addEventListener("resize", fit);
    return () => {
      clearTimeout(off);
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", fit);
    };
  }, [fireKey]);

  if (!on) return null;
  return (
    <div className="zr-fw" aria-live="polite">
      <style>{CSS}</style>
      <canvas ref={canvasRef} />
      <div className="zr-fw__msg">
        <span>🎉</span>
        {name ? `${name} hat's gewusst!` : "Richtig geraten!"}
      </div>
    </div>
  );
}

const CSS = `
.zr-fw { position: absolute; inset: 0; z-index: 5; pointer-events: none; }
.zr-fw canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
.zr-fw__msg { position: absolute; left: 50%; top: 42%; transform: translate(-50%, -50%);
  background: #e9b949; color: #17161b; font: 900 6.4vmin/1.1 'Sofia Sans Condensed', system-ui, sans-serif;
  text-transform: uppercase; text-align: center; padding: 2vmin 4vmin; border-radius: 2.4vmin;
  box-shadow: 0 2vmin 6vmin rgba(0,0,0,.5); max-width: 90%; overflow-wrap: anywhere;
  animation: zrFwPop .7s cubic-bezier(.2,1.6,.4,1) both, zrFwOut .6s ease-in 5.9s both; }
.zr-fw__msg span { display: block; font-size: 10vmin; }
@keyframes zrFwPop { from { transform: translate(-50%, -50%) scale(.4); opacity: 0; } }
@keyframes zrFwOut { to { opacity: 0; transform: translate(-50%, -50%) scale(.9); } }
@media (prefers-reduced-motion: reduce) { .zr-fw__msg { animation: zrFwOut .6s ease-in 5.9s both; } }
`;

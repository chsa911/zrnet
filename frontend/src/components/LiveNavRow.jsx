// Knopfleiste für die Live-Arbeitsseiten (Kiste, Import, Cover-Werkstatt, Steuerung).
// Gegenstück zu AdminNavRow; Einträge aus liveMenu.js. Beim Drucken ausgeblendet.
import React from "react";
import { Link, useLocation } from "react-router-dom";
import { LIVE_MENU } from "./liveMenu";

export default function LiveNavRow({ compact = false, style }) {
  const { pathname } = useLocation();
  const items = LIVE_MENU.flatMap((g) => g.items).filter((it) => !it.soon);
  return (
    <nav className={`zr-livenav${compact ? " is-compact" : ""}`} style={style} aria-label="Live-Menü">
      <style>{CSS}</style>
      <span className="zr-livenav__title">🎬 Live</span>
      {items.map((it) =>
        it.external ? (
          <a key={it.to} href={it.to} target="_blank" rel="noreferrer" className="zr-livenav__btn">
            {it.icon} {compact ? it.label.split(" ")[0] : it.label} ↗
          </a>
        ) : (
          <Link
            key={it.to}
            to={it.to}
            className={`zr-livenav__btn${pathname === it.to ? " is-on" : ""}`}
            aria-current={pathname === it.to ? "page" : undefined}
          >
            {it.icon} {compact ? it.label.split(" ")[0] : it.label}
          </Link>
        )
      )}
    </nav>
  );
}

const CSS = `
.zr-livenav { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin: 0 0 14px; }
.zr-livenav__title { font-weight: 800; margin-right: 4px; }
.zr-livenav__btn { display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 999px;
  border: 1px solid rgba(0,0,0,0.15); text-decoration: none; color: inherit; background: #fff; font-weight: 700; font-size: 14px; }
.zr-livenav__btn.is-on { background: rgba(0,0,0,0.07); }
.zr-livenav.is-compact .zr-livenav__btn { padding: 6px 10px; font-size: 13px; }
@media print { .zr-livenav { display: none !important; } }
`;

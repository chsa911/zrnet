// frontend/src/pages/AdminWishlistPage.jsx
// Wunschliste: alle Bücher mit reading_status = 'wishlist' und die zuletzt
// von der Wunschliste angekommenen Bücher.
// Daten: GET /api/admin/wishlist
import React, { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import AdminNavRow from "../components/AdminNavRow";
import { API_BASE } from "../api/config";
import { coverHomeUrl } from "../utils/covers";

const ENV_BASE = (import.meta?.env?.VITE_API_BASE_URL || import.meta?.env?.VITE_API_BASE || "").trim();
const BASE = String(ENV_BASE || API_BASE || "/api").replace(/\/$/, "");
function buildUrl(path) {
  const p = path.startsWith("/") ? path : `/${path}`;
  if (BASE.endsWith("/api") && p.startsWith("/api/")) return `${BASE}${p.slice(4)}`;
  return `${BASE}${p}`;
}

const nf = new Intl.NumberFormat("de-DE");

const STATUS_LABEL = {
  in_stock: "im Lager",
  in_progress: "in Arbeit",
  finished: "gelesen",
  abandoned: "abgebrochen",
  lost: "verloren",
};

function fmtDate(v) {
  if (!v) return "—";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? "—" : d.toLocaleDateString("de-DE");
}

function daysSince(v) {
  if (!v) return null;
  const d = new Date(v);
  if (Number.isNaN(d.getTime())) return null;
  return Math.max(0, Math.floor((Date.now() - d.getTime()) / 86400000));
}

const S = {
  page: { maxWidth: 1200, margin: "0 auto", padding: "16px 12px 40px" },
  h1: { fontSize: 26, fontWeight: 800, margin: "4px 0 14px" },
  tiles: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 10, marginBottom: 16 },
  tile: { border: "1px solid rgba(0,0,0,0.12)", borderRadius: 12, padding: "12px 14px", background: "#fff" },
  tileNum: { fontSize: 28, fontWeight: 800, lineHeight: 1.1 },
  tileLbl: { fontSize: 13, color: "rgba(0,0,0,0.6)", marginTop: 4 },
  bar: { display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", marginBottom: 12 },
  input: { flex: "1 1 260px", padding: "8px 12px", borderRadius: 999, border: "1px solid rgba(0,0,0,0.2)", font: "inherit" },
  tab: (on) => ({
    padding: "7px 12px", borderRadius: 999, border: "1px solid rgba(0,0,0,0.15)", cursor: "pointer",
    background: on ? "#111" : "#fff", color: on ? "#fff" : "inherit", fontWeight: 700, font: "inherit",
  }),
  table: { width: "100%", borderCollapse: "collapse", background: "#fff" },
  th: { textAlign: "left", fontSize: 13, color: "rgba(0,0,0,0.6)", padding: "8px 8px", borderBottom: "2px solid rgba(0,0,0,0.12)", cursor: "pointer", whiteSpace: "nowrap", userSelect: "none" },
  td: { padding: "8px 8px", borderBottom: "1px solid rgba(0,0,0,0.08)", verticalAlign: "top", fontSize: 14 },
  cover: { width: 44, height: 64, objectFit: "cover", borderRadius: 4, background: "rgba(0,0,0,0.06)", display: "block" },
  sub: { fontSize: 12, color: "rgba(0,0,0,0.55)" },
  badge: { display: "inline-block", padding: "2px 8px", borderRadius: 999, background: "#FFF1D6", color: "#8A5A00", fontSize: 12, fontWeight: 700, whiteSpace: "nowrap" },
  msg: { padding: 16, color: "rgba(0,0,0,0.6)" },
  err: { padding: 16, color: "#B00020" },
};

function Cover({ book }) {
  const [ok, setOk] = useState(true);
  const src = coverHomeUrl(book);
  if (!ok || !src) return <div style={S.cover} />;
  return <img src={src} alt="" loading="lazy" style={S.cover} onError={() => setOk(false)} />;
}

const COLS = [
  { key: "seit", label: "Auf der Liste seit" },
  { key: "title_display", label: "Titel" },
  { key: "author", label: "Autor" },
  { key: "pages", label: "Seiten" },
  { key: "vorhanden", label: "Hinweis" },
];

export default function AdminWishlistPage() {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [q, setQ] = useState("");
  const [tab, setTab] = useState("list"); // list | owned | arrived
  const [sort, setSort] = useState({ key: "seit", dir: "desc" });

  function load() {
    setLoading(true);
    setErr("");
    fetch(buildUrl("/admin/wishlist"), { credentials: "include" })
      .then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(setData)
      .catch((e) => setErr(e?.message || "Wunschliste konnte nicht geladen werden"))
      .finally(() => setLoading(false));
  }

  useEffect(load, []);

  const items = data?.items || [];
  const arrived = data?.arrived || [];
  const summary = data?.summary || {};

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    let rows = tab === "owned" ? items.filter((r) => r.vorhanden) : items;
    if (needle) {
      rows = rows.filter((r) =>
        [r.title_display, r.subtitle_display, r.author, r.publisher, r.isbn13, r.comment]
          .filter(Boolean)
          .some((v) => String(v).toLowerCase().includes(needle))
      );
    }
    const { key, dir } = sort;
    const f = dir === "asc" ? 1 : -1;
    return rows.slice().sort((a, b) => {
      let av = a[key];
      let bv = b[key];
      if (key === "seit") { av = av ? new Date(av).getTime() : 0; bv = bv ? new Date(bv).getTime() : 0; }
      if (typeof av === "number" || typeof bv === "number") return ((av ?? -1) - (bv ?? -1)) * f;
      return String(av || "").localeCompare(String(bv || ""), "de", { sensitivity: "base" }) * f;
    });
  }, [items, q, tab, sort]);

  const arrivedFiltered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    if (!needle) return arrived;
    return arrived.filter((r) =>
      [r.title_display, r.author].filter(Boolean).some((v) => String(v).toLowerCase().includes(needle))
    );
  }, [arrived, q]);

  function toggleSort(key) {
    setSort((cur) => ({ key, dir: cur.key === key && cur.dir === "desc" ? "asc" : "desc" }));
  }
  const arrow = (key) => (sort.key !== key ? "↕" : sort.dir === "asc" ? "↑" : "↓");

  return (
    <section style={S.page} aria-busy={loading ? "true" : "false"}>
      <AdminNavRow />
      <h1 style={S.h1}>⭐ Wunschliste</h1>

      <div style={S.tiles}>
        <div style={S.tile}>
          <div style={S.tileNum}>{nf.format(summary.total ?? 0)}</div>
          <div style={S.tileLbl}>Bücher auf der Wunschliste</div>
        </div>
        <div style={S.tile}>
          <div style={S.tileNum}>{nf.format(summary.added_month ?? 0)}</div>
          <div style={S.tileLbl}>diesen Monat dazugekommen</div>
        </div>
        <div style={S.tile}>
          <div style={S.tileNum}>{nf.format(summary.arrived_month ?? 0)}</div>
          <div style={S.tileLbl}>diesen Monat angekommen</div>
        </div>
        <div style={S.tile}>
          <div style={{ ...S.tileNum, color: summary.already_owned ? "#8A5A00" : undefined }}>
            {nf.format(summary.already_owned ?? 0)}
          </div>
          <div style={S.tileLbl}>schon vorhanden (gleiche ISBN)</div>
        </div>
      </div>

      <div style={S.bar}>
        <button type="button" style={S.tab(tab === "list")} onClick={() => setTab("list")}>
          Wunschliste ({items.length})
        </button>
        <button type="button" style={S.tab(tab === "owned")} onClick={() => setTab("owned")}>
          Schon vorhanden ({summary.already_owned ?? 0})
        </button>
        <button type="button" style={S.tab(tab === "arrived")} onClick={() => setTab("arrived")}>
          Angekommen ({arrived.length})
        </button>
        <input
          style={S.input}
          type="search"
          placeholder="Suchen: Titel, Autor, Verlag, ISBN …"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <button type="button" style={S.tab(false)} onClick={load} disabled={loading}>
          ↻ Neu laden
        </button>
      </div>

      {err ? <div style={S.err}>{err}</div> : null}
      {loading && !data ? <div style={S.msg}>Lädt …</div> : null}

      {!err && data && tab !== "arrived" ? (
        filtered.length === 0 ? (
          <div style={S.msg}>{q ? "Keine Treffer." : "Keine Bücher."}</div>
        ) : (
          <table style={S.table}>
            <thead>
              <tr>
                <th style={{ ...S.th, cursor: "default" }} />
                {COLS.map((c) => (
                  <th key={c.key} style={S.th} onClick={() => toggleSort(c.key)}>
                    {c.label} <b>{arrow(c.key)}</b>
                  </th>
                ))}
                <th style={{ ...S.th, cursor: "default" }}>Kaufen</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => {
                const tage = daysSince(r.seit);
                return (
                  <tr key={r.id}>
                    <td style={S.td}><Cover book={r} /></td>
                    <td style={S.td}>
                      {fmtDate(r.seit)}
                      {tage !== null ? <div style={S.sub}>vor {nf.format(tage)} Tagen</div> : null}
                    </td>
                    <td style={S.td}>
                      <Link to={`/admin/search-update?q=${encodeURIComponent(r.title_display || "")}`}>
                        <b>{r.title_display || "—"}</b>
                      </Link>
                      {r.subtitle_display ? <div style={S.sub}>{r.subtitle_display}</div> : null}
                      <div style={S.sub}>
                        {[r.publisher, r.isbn13].filter(Boolean).join(" · ")}
                      </div>
                      {r.comment ? <div style={S.sub}>💬 {r.comment}</div> : null}
                    </td>
                    <td style={S.td}>{r.author || "—"}</td>
                    <td style={S.td}>{r.pages ? nf.format(r.pages) : "—"}</td>
                    <td style={S.td}>
                      {r.vorhanden ? (
                        <span style={S.badge} title="Ein physisches Exemplar mit gleicher ISBN existiert schon">
                          schon {STATUS_LABEL[r.vorhanden] || r.vorhanden}
                        </span>
                      ) : null}
                    </td>
                    <td style={S.td}>
                      {r.purchase_url ? (
                        <a href={r.purchase_url} target="_blank" rel="noopener noreferrer">Link ↗</a>
                      ) : (
                        <span style={S.sub}>—</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )
      ) : null}

      {!err && data && tab === "arrived" ? (
        arrivedFiltered.length === 0 ? (
          <div style={S.msg}>
            Noch keine angekommenen Bücher erfasst. (Gezählt wird ab Einführung von wishlisted_at.)
          </div>
        ) : (
          <table style={S.table}>
            <thead>
              <tr>
                <th style={{ ...S.th, cursor: "default" }} />
                <th style={{ ...S.th, cursor: "default" }}>Angekommen</th>
                <th style={{ ...S.th, cursor: "default" }}>Titel</th>
                <th style={{ ...S.th, cursor: "default" }}>Autor</th>
                <th style={{ ...S.th, cursor: "default" }}>Wartezeit</th>
                <th style={{ ...S.th, cursor: "default" }}>Status jetzt</th>
              </tr>
            </thead>
            <tbody>
              {arrivedFiltered.map((r) => {
                const warte =
                  r.seit && r.angekommen
                    ? Math.max(0, Math.round((new Date(r.angekommen) - new Date(r.seit)) / 86400000))
                    : null;
                return (
                  <tr key={r.id}>
                    <td style={S.td}><Cover book={r} /></td>
                    <td style={S.td}>{fmtDate(r.angekommen)}</td>
                    <td style={S.td}>
                      <Link to={`/admin/search-update?q=${encodeURIComponent(r.title_display || "")}`}>
                        <b>{r.title_display || "—"}</b>
                      </Link>
                    </td>
                    <td style={S.td}>{r.author || "—"}</td>
                    <td style={S.td}>{warte !== null ? `${nf.format(warte)} Tage` : "—"}</td>
                    <td style={S.td}>{STATUS_LABEL[r.reading_status] || r.reading_status}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )
      ) : null}
    </section>
  );
}

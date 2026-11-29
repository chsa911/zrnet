import React, { useEffect, useMemo, useState } from "react";
import RequireAdmin from "../components/RequireAdmin";
import { getBarcodeOccupancy, getBarcodeWidthClasses } from "../api/barcodes";
import BarcodeWidthLine, { COLOR_CSS, POS_NAME, rangeLabel, usageOfPrefix } from "../components/BarcodeWidthLine";
import "./AuthorsIndexPage.css";

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function sortValue(row, key, classes) {
  if (key === "bookcode") return String(row.prefix || "");
  if (key === "range") {
    const u = usageOfPrefix(classes, row.prefix);
    // verwendete Serien nach Breite + Rang, unbenutzte ans Ende
    return u ? u.cls.sizeClass * 10 + u.rank : 9999;
  }
  if (key === "percentage") return num(row.occupancy_percent);
  return "";
}

function Inner() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [sort, setSort] = useState({ key: "percentage", dir: "desc" });
  const [classes, setClasses] = useState([]);
  const [classErr, setClassErr] = useState("");

  async function refresh() {
    setLoading(true);
    setErr("");

    try {
      const d = await getBarcodeOccupancy();
      const items = Array.isArray(d?.items) ? d.items : Array.isArray(d) ? d : [];
      setRows(items);
    } catch (e) {
      setRows([]);
      setErr(e?.message || "Failed to load occupancy");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    refresh();
    getBarcodeWidthClasses()
      .then((d) => setClasses(Array.isArray(d?.classes) ? d.classes : []))
      .catch((e) => setClassErr(e?.message || "Breitenklassen konnten nicht geladen werden"));
  }, []);

  const sortedRows = useMemo(() => {
    return rows.slice().sort((a, b) => {
      const av = sortValue(a, sort.key, classes);
      const bv = sortValue(b, sort.key, classes);

      if (typeof av === "number" && typeof bv === "number") {
        return sort.dir === "asc" ? av - bv : bv - av;
      }

      const diff = String(av).localeCompare(String(bv), "de", { sensitivity: "base" });
      return sort.dir === "asc" ? diff : -diff;
    });
  }, [rows, sort, classes]);

  function toggleSort(key) {
    setSort((current) => ({
      key,
      dir: current.key === key && current.dir === "desc" ? "asc" : "desc",
    }));
  }

  function renderUsage(prefix) {
    if (!classes.length) return "…";
    const u = usageOfPrefix(classes, prefix);
    if (!u) return <span className="barcode-range-unused">nicht mehr verwendet</span>;
    return (
      <span className="barcode-range-used">
        <span className="barcode-range-dot" style={{ background: COLOR_CSS[u.cls.color] || "#ccc" }} />
        <span>
          <b>{u.cls.colorName}</b> · {rangeLabel(u.cls)}
          <br />
          <small>
            {POS_NAME[u.pos] || u.pos} · {u.rank}. Wahl
          </small>
        </span>
      </span>
    );
  }

  function arrow(key) {
    if (sort.key !== key) return "↕";
    return sort.dir === "asc" ? "↑" : "↓";
  }

  return (
    <section className="authors-brutal-page" aria-busy={loading ? "true" : "false"}>
      <BarcodeWidthLine classes={classes} occupancy={rows} error={classErr} />

      <div className="authors-grid barcode-grid simple-barcode-grid">
        <div className="authors-row authors-head simple-barcode-row">
          <button className="authors-cell authors-head-btn" onClick={() => toggleSort("bookcode")}>
            <span>BookCode</span> <b>{arrow("bookcode")}</b>
          </button>

          <button className="authors-cell authors-head-btn authors-number" onClick={() => toggleSort("percentage")}>
            <span>Percentage</span> <b>{arrow("percentage")}</b>
          </button>

          <button className="authors-cell authors-head-btn" onClick={() => toggleSort("range")}>
            <span>Breite</span> <b>{arrow("range")}</b>
          </button>
        </div>

        {err ? <div className="authors-message authors-error">{err}</div> : null}
        {loading ? <div className="authors-message">Loading…</div> : null}

        {!loading && !err && sortedRows.length === 0 ? (
          <div className="authors-message">No barcode data found.</div>
        ) : null}

        {!loading && !err
          ? sortedRows.map((row) => {
              const pct = num(row.occupancy_percent);

              return (
                <div className="authors-row simple-barcode-row" key={`${row.prefix || ""}-${row.sizegroup || ""}-${row.band || ""}`}>
                  <div className="authors-cell">{row.prefix || "—"}</div>
                  <div className="authors-cell authors-number">{pct.toFixed(0)}%</div>
                  <div className="authors-cell barcode-range-cell">{renderUsage(row.prefix)}</div>
                </div>
              );
            })
          : null}
      </div>
    </section>
  );
}

export default function BarcodeDashboardPage() {
  return (
    <RequireAdmin>
      <Inner />
    </RequireAdmin>
  );
}
// frontend/src/pages/LiveControlPage.jsx
// Steuerseite fürs Live: christopherspages.com/live/control
//
// Für Handy oder zweiten Tab – wird NICHT gestreamt. Zeigt das aktuelle Buch der
// Live-Warteschlange (wie /live) mit allen Daten, die nur du sehen sollst (Jahr, Kommentar),
// und steuert die Live-Ansicht:
//   - Jahr aufdecken / verdecken
//   - "★ Wusstest du?" (Kommentar) einblenden / ausblenden
//   - Müll: Buch direkt auf abandoned setzen (Daten + Foto bleiben, kein Barcode)
//   - Probelesen: Uhr im Live starten (3/5/10 Min. oder ohne Uhr)
//   - Behalten: Cover ab, Breite messen, hier eintippen -> Barcode wird vergeben (dieselbe
//     Registrierung wie im Register-Menü, POST /api/admin/books/:id/register). Der Barcode
//     erscheint groß hier und im Live, damit du ihn aufs Buch schreiben kannst.
//   - Später (Notausgang, z. B. Buch nicht in der Kiste): nur ans Ende der Warteschlange,
//     Status bleibt in_stock; gilt bis "Reihenfolge zurücksetzen" oder Server-Neustart
//   - Preis-Roulette: Scheibe mit Preisen je nach Buchtyp drehen, hält auf dem Kaufpreis
//     (Preis aus /live/box oder hier für den Moment eingeben)
//   - Startdatum der Warteschlange (welche Uploads im Live drankommen)
//
// Daten: GET  /api/admin/live/current?control=1   (Buch + Kommentar + Anzahl)
//        GET  /api/admin/live/state               (aufgedeckt ja/nein, ohne DB)
//        POST /api/admin/live/reveal              { bookId, what: "year"|"story", show }
//        POST /api/admin/live/queue               { since: "YYYY-MM-DD" | null }
//        POST /api/admin/live/later               { bookId } | { reset: true }
//        POST /api/admin/live/roulette            { bookId, kind, segs, target, dur } | { stop: true }
//        POST /api/admin/live/celebrate           { name? }  – Feuerwerk "Richtig geraten!"
//        POST /api/admin/live/read                { bookId, minutes } | { stop: true }
//        POST /api/admin/live/result              { bookId, kind: "keep"|"trash" }
//        GET  /api/barcodes/preview-barcode       ?width=  (Vorschau, vergibt nichts)
//        POST /api/admin/books/:id/register       { width_cm }  (Behalten: Barcode vergeben)
//        PATCH /api/books/:id                     { reading_status: "abandoned" } (wie der Abandoned-Knopf)
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiUrl } from "../api/apiRoot";
import { autocomplete, getBook, registerExistingBook, saveTitleTranslations, updateBook } from "../api/books";
import { previewBarcode } from "../api/barcodes";
import CoverCropEditor from "../components/CoverCropEditor";
import LiveNavRow from "../components/LiveNavRow";
import { priceValues, yearValues } from "../utils/rouletteWheels";
import { PAGE_NUM_POSITIONS, PAGE_NUM_POS_HELP } from "../utils/pageNumPos";

const POLL_MS = 5_000;
const MAX_RUNTIME_MS = 4 * 60 * 60_000;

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

// Preis-Roulette: Felder je Buchtyp (in Euro). Der echte Preis ersetzt das nächstliegende
// Feld, falls er nicht dabei ist – die Scheibe hat also immer gleich viele Felder.
const ROULETTE_TYPES = {
  Taschenbuch: [0.1, 0.2, 0.3, 0.5, 0.8, 1, 1.5, 2],
  Hardcover: [0.5, 1, 1.5, 2, 3, 4, 5, 8],
  "Rarität": [1, 2, 3, 5, 8, 10, 15, 20],
};
const euro = (n) => (Number.isInteger(n) ? `€${n}` : `€${n.toFixed(2)}`);
const dm = (n) => `DM ${n.toFixed(2)}`;
const DM_PER_EURO = 1.95583;
// Neupreis-Scheiben (Ladenpreise) – nach Höhe des echten Preises gewählt
const NEW_WHEELS = {
  EUR: [
    [4.99, 6.99, 7.99, 8.99, 9.99, 10.99, 12, 14.99],
    [9.99, 12, 14.99, 16.99, 19.99, 22, 24.99, 29.99],
    [16.99, 19.99, 22, 24.99, 28, 32, 38, 45],
  ],
  DM: [
    [5.8, 7.8, 9.8, 12.8, 14.8, 16.8, 19.8, 24.8],
    [14.8, 19.8, 24.8, 29.8, 34, 39.8, 44, 49.8],
    [29.8, 39.8, 44, 48, 58, 68, 78, 98],
  ],
};
const USED_WHEEL = [0.5, 1, 2, 3, 4, 5, 7, 10, 15];
const MIN_OFFERS = 3;
function newWheelFor(price, currency) {
  const sets = NEW_WHEELS[currency === "DM" ? "DM" : "EUR"];
  if (price == null) return sets[0];
  return sets.find((w) => price <= w[w.length - 1]) || sets[sets.length - 1];
}
function buildValueWheel(vals0, price, fmt) {
  const vals = vals0.slice();
  if (price != null && !vals.includes(price)) {
    let best = 0;
    vals.forEach((v, i) => {
      if (Math.abs(v - price) < Math.abs(vals[best] - price)) best = i;
    });
    vals[best] = price;
  }
  const sorted = [...new Set(vals)].sort((a, b) => a - b);
  return { segs: sorted.map(fmt), target: price == null ? -1 : sorted.indexOf(price) };
}
const parseEuro = (s) => {
  const t = String(s ?? "").trim().replace(/[€\s]/g, "").replace(",", ".");
  const n = t ? Number(t) : NaN;
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};
const typeForPrice = (p) => (p == null || p <= 2 ? "Taschenbuch" : p <= 8 ? "Hardcover" : "Rarität");
function buildWheel(type, price) {
  const vals = ROULETTE_TYPES[type].slice();
  if (price != null && !vals.includes(price)) {
    let best = 0;
    vals.forEach((v, i) => {
      if (Math.abs(v - price) < Math.abs(vals[best] - price)) best = i;
    });
    vals[best] = price;
  }
  const sorted = [...new Set(vals)].sort((a, b) => a - b);
  return { segs: sorted.map(euro), target: price == null ? -1 : sorted.indexOf(price) };
}

// Jahres-Roulette: das echte Jahr plus Jahre davor/danach (nie in der Zukunft), aufsteigend
function buildYearWheel(year) {
  const y = Number(year);
  if (!Number.isInteger(y)) return { segs: [], target: -1 };
  const now = new Date().getFullYear();
  const offsets = [0, -9, 8, -18, 17, -30, 28, -45, -60, -75, -90];
  const years = [];
  for (const o of offsets) {
    const v = y + o;
    if (v <= now && v >= 1450 && !years.includes(v)) years.push(v);
    if (years.length === 8) break;
  }
  years.sort((a, b) => a - b);
  return { segs: years.map(String), target: years.indexOf(y) };
}

// Felder mit plausiblen, zufällig gemischten Alternativen (utils/rouletteWheels.js)
function mixWheel(kind, value, currency) {
  if (kind === "year") {
    const r = yearValues(value);
    return { segs: r.values.map(String), target: r.target };
  }
  const grid = kind === "new" ? (currency === "DM" ? "newDM" : "newEUR") : "paid";
  const fmt = kind === "new" && currency === "DM" ? dm : euro;
  const r = priceValues(value, grid);
  return { segs: r.values.map(fmt), target: r.target };
}

function berlinDate(offsetDays = 0) {
  const d = new Date(Date.now() + offsetDays * 86_400_000);
  return d.toLocaleDateString("sv-SE", { timeZone: "Europe/Berlin" }); // YYYY-MM-DD
}

export default function LiveControlPage() {
  const [cur, setCur] = useState(null);
  const [st, setSt] = useState(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [confirmTrash, setConfirmTrash] = useState(false);
  const [sinceInput, setSinceInput] = useState("");
  const [rPrice, setRPrice] = useState("");
  const [rType, setRType] = useState("Taschenbuch");
  const [rDur, setRDur] = useState(15);
  const [rKind, setRKind] = useState("price"); // price (Paid) | new | used | year
  const [rYear, setRYear] = useState("");
  const [winner, setWinner] = useState("");
  const [readMin, setReadMin] = useState(5);
  const [width, setWidth] = useState("");
  const [preview, setPreview] = useState(null); // { candidate } | { err }
  const [confirmKeep, setConfirmKeep] = useState(false);

  const refresh = useCallback(async () => {
    try {
      const [c, s] = await Promise.all([api("/admin/live/current?control=1"), api("/admin/live/state")]);
      setCur(c);
      setSt(s);
      setMsg("");
    } catch (e) {
      setMsg(e?.message || "Keine Verbindung");
    }
  }, []);

  useEffect(() => {
    document.title = "Live-Steuerung";
    const startedAt = Date.now();
    refresh();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible" && Date.now() - startedAt < MAX_RUNTIME_MS) refresh();
    }, POLL_MS);
    const onVis = () => document.visibilityState === "visible" && refresh();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [refresh]);

  const book = cur?.book || null;
  const stock = (st?.mode || cur?.mode) === "stock";
  const studio = (st?.mode || cur?.mode) === "studio";
  const yearShown = !!(book && st?.yearBookId === book.id);
  const storyShown = !!(book && st?.storyBookId === book.id);
  const comment = String(book?.comment || "").trim();

  // Bestätigung "Müll" zurücksetzen und Roulette-Preis übernehmen, sobald ein anderes Buch dran ist
  useEffect(() => {
    setConfirmTrash(false);
    setConfirmKeep(false);
    setWidth("");
    setPreview(null);
    const p = book?.purchasePrice ?? null;
    setRPrice(p == null ? "" : Number.isInteger(p) ? String(p) : p.toFixed(2).replace(".", ","));
    setRType(typeForPrice(p));
    // Jahres-Roulette rät das Jahr dieses Exemplars ("Ausgabe von"), sonst Ersterscheinung
    setRYear(String(book?.editionYear || book?.year || ""));
    // Kaufpreis unbekannt -> "Paid" entfällt, das nächste Spiel mit echtem Wert vorwählen
    if (book) {
      setRKind(
        p != null || !book.purchasePriceUnknown
          ? "price"
          : book.newPrice != null
          ? "new"
          : book.usedPrice != null && (book.usedCount || 0) >= MIN_OFFERS
          ? "used"
          : "year"
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [book?.id]);

  const rPriceN = parseEuro(rPrice);
  const newCur = book?.newPriceCurrency === "DM" ? "DM" : "EUR";
  const newP = book?.newPrice ?? null;
  const usedOk = book?.usedPrice != null && (book?.usedCount || 0) >= MIN_OFFERS;
  const usedP = usedOk ? book.usedPrice : null;
  // Bei jedem Dreh (und auf Knopfdruck) neu gemischt; gleiche Werte bleiben stabil, solange nichts geändert wird
  const [mix, setMix] = useState(0);
  const wheelValue = rKind === "year" ? Number(rYear) : rKind === "new" ? newP : rKind === "used" ? usedP : rPriceN;
  const wheel = useMemo(
    () => (wheelValue == null || !Number.isFinite(wheelValue) ? { segs: [], target: -1 } : mixWheel(rKind, wheelValue, newCur)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rKind, wheelValue, newCur, mix, book?.id]
  );
  // Dreier-Vergleich für die Live-Ansicht nach dem Stopp (nur bekannte Werte)
  const paidKnown = rPriceN != null && !(book?.purchasePriceUnknown && !String(rPrice).trim());
  const newEuro = newP == null ? null : newCur === "DM" ? Math.round((newP / DM_PER_EURO) * 100) / 100 : newP;
  const compare = {
    new: newP == null ? null : newCur === "DM" ? dm(newP) : euro(newP),
    newEuro: newP != null && newCur === "DM" ? `≈ ${euro(newEuro)}` : null,
    used: usedP == null ? null : `~${euro(usedP)}`,
    usedCount: usedOk ? book.usedCount : null,
    paid: paidKnown ? euro(rPriceN) : null,
    saved: paidKnown && newEuro ? Math.max(0, Math.round((1 - rPriceN / newEuro) * 100)) : null,
  };
  const rouletteOn = !!(book && st?.roulette && st.roulette.bookId === book.id);
  const spinRoulette = () =>
    run(async () => {
      setSt(
        await api("/admin/live/roulette", {
          method: "POST",
          body: { bookId: book.id, kind: rKind, segs: wheel.segs, target: wheel.target, dur: rDur, compare },
        })
      );
      setMix((m) => m + 1); // nächster Dreh mit neuen Alternativen
    });
  const celebrate = () =>
    run(async () => {
      setSt(await api("/admin/live/celebrate", { method: "POST", body: { name: winner } }));
      setWinner("");
    });
  const stopRoulette = () => run(async () => setSt(await api("/admin/live/roulette", { method: "POST", body: { stop: true } })));

  async function run(fn) {
    setBusy(true);
    setMsg("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setMsg(e?.message || "Hat nicht geklappt");
    } finally {
      setBusy(false);
    }
  }

  const reveal = (what, show) =>
    run(async () => setSt(await api("/admin/live/reveal", { method: "POST", body: { bookId: book.id, what, show } })));

  // Beim Barcode und beim Müll: Formular mitspeichern und Cover-Vorschlag übernehmen – ohne extra Knopf
  async function autoSave(id) {
    if (studio && sd && studioId === id) await updateBook(id, studioPayload());
    if (crop && crop.state !== "accepted" && crop.quad && cropId === id) {
      try {
        await api(`/admin/covers/crop/${id}/accept`, { method: "POST", body: {} });
      } catch {}
    }
  }
  const trash = () =>
    run(async () => {
      const id = book.id;
      if (keepMissing.length) throw new Error(`Es fehlen noch: ${keepMissing.join(", ")}`);
      await autoSave(id);
      await updateBook(id, { reading_status: "abandoned" });
      setConfirmTrash(false);
      // Ergebnis-Anzeige im Live – das Buch ist schon aussortiert, ein Fehler hier ist nicht schlimm
      try {
        setSt(await api("/admin/live/result", { method: "POST", body: { bookId: id, kind: "trash" } }));
      } catch {}
    });

  // Probelesen
  const readingOn = !!(book && st?.reading && st.reading.bookId === book.id);
  const startReading = () =>
    run(async () => setSt(await api("/admin/live/read", { method: "POST", body: { bookId: book.id, minutes: readMin } })));
  const stopReading = () => run(async () => setSt(await api("/admin/live/read", { method: "POST", body: { stop: true } })));

  // Behalten: Breite -> Barcode-Vorschau (vergibt noch nichts)
  const widthN = (() => {
    const n = Number(String(width).replace(",", "."));
    return Number.isFinite(n) && n > 0 && n < 30 ? n : null;
  })();
  useEffect(() => {
    setPreview(null);
    setConfirmKeep(false);
    if (widthN == null) return;
    let alive = true;
    const t = setTimeout(async () => {
      try {
        const p = await previewBarcode(widthN);
        if (alive) setPreview(p?.candidate ? { candidate: p.candidate } : { err: "Kein freier Barcode für diese Breite." });
      } catch (e) {
        if (alive) setPreview({ err: e?.message || "Vorschau fehlgeschlagen" });
      }
    }, 250);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [widthN]);
  const keep = () =>
    run(async () => {
      const id = book.id;
      if (keepMissing.length) throw new Error(`Es fehlen noch: ${keepMissing.join(", ")}`);
      await autoSave(id);
      await registerExistingBook(id, { width_cm: widthN });
      setConfirmKeep(false);
      setWidth("");
      setSt(await api("/admin/live/result", { method: "POST", body: { bookId: id, kind: "keep" } }));
    });
  // letztes Ergebnis (Barcode zum Aufschreiben) 15 Minuten lang oben anzeigen
  const lastKeep = st?.result?.kind === "keep" && Date.now() - st.result.at < 15 * 60_000 ? st.result : null;

  // Nach dem Barcode: letztes Wort S. 75, letztes Wort im Buch, Position der Seitenzahl
  const finId = lastKeep?.bookId || null;
  const [fin, setFin] = useState(null);
  const [finMsg, setFinMsg] = useState("");
  useEffect(() => {
    setFin(null);
    setFinMsg("");
    if (!finId) return;
    let alive = true;
    getBook(finId)
      .then((b) => {
        if (!alive) return;
        setFin({
          last_word_p75: b?.last_word_p75 || "",
          last_word: b?.last_word || "",
          page_num_pos: String(b?.page_num_pos || "").toLowerCase() || "ur",
          saved: Boolean(b?.last_word && b?.page_num_pos),
        });
      })
      .catch((e) => alive && setFinMsg(e?.message || "Buch konnte nicht geladen werden"));
    return () => {
      alive = false;
    };
  }, [finId]);
  const saveFin = () =>
    run(async () => {
      setFinMsg("");
      const payload = {
        last_word_p75: String(fin.last_word_p75 || "").trim() || null,
        last_word: String(fin.last_word || "").trim() || null,
        page_num_pos: String(fin.page_num_pos || "").trim() || null,
      };
      await updateBook(finId, payload);
      setFin((f) => ({ ...f, saved: true }));
      setFinMsg("✔ Gespeichert");
    });
  // Englischen Titel (was die Zuschauer sehen) korrigieren – gespeichert als eigene Übersetzung,
  // die automatische DeepL-Übersetzung überschreibt sie danach nicht mehr.
  const [enEdit, setEnEdit] = useState(null); // { id, value } während der Bearbeitung
  const [enMsg, setEnMsg] = useState("");
  useEffect(() => {
    setEnEdit(null);
    setEnMsg("");
  }, [book?.id]);
  const saveEn = () =>
    run(async () => {
      const title = String(enEdit?.value || "").trim();
      if (!title) throw new Error("Englischer Titel ist leer.");
      await saveTitleTranslations(enEdit.id, { translations: { en: { title, kind: "free", note: "live" } } });
      setEnEdit(null);
      setEnMsg("✔ Englischer Titel gespeichert");
      await refresh();
    });
  const enBlock = book ? (
    <div className="zr-lc__en">
      <div className="zr-lc__label">🇬🇧 English title (sehen die Zuschauer)</div>
      {enEdit && enEdit.id === book.id ? (
        <>
          <input
            className="zr-lc__enInput"
            value={enEdit.value}
            autoFocus
            onChange={(e) => setEnEdit({ id: book.id, value: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") saveEn();
              if (e.key === "Escape") setEnEdit(null);
            }}
          />
          <div className="zr-lc__row">
            <button type="button" className="zr-lc__btn zr-lc__btn--keep" onClick={saveEn} disabled={busy}>
              Speichern
            </button>
            <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={() => setEnEdit(null)} disabled={busy}>
              Abbrechen
            </button>
          </div>
        </>
      ) : (
        <button
          type="button"
          className="zr-lc__enShow"
          title="Antippen zum Korrigieren"
          onClick={() => setEnEdit({ id: book.id, value: book.titleEn || book.title || "" })}
        >
          {book.titleEn || book.title || "—"} <span>✎</span>
        </button>
      )}
      {enMsg ? <div className="zr-lc__hint">{enMsg}</div> : null}
    </div>
  ) : null;

  const finBlock =
    finId && fin ? (
      <div className="zr-lc__fin">
        <div className="zr-lc__label">📖 Nach dem Barcode: {lastKeep.title}</div>
        <div className="zr-lc__row">
          <label className="zr-lc__field">
            Letztes Wort S. 75
            <input
              value={fin.last_word_p75}
              placeholder="leer, wenn keine S. 75"
              onChange={(e) => setFin((f) => ({ ...f, last_word_p75: e.target.value, saved: false }))}
            />
          </label>
          <label className="zr-lc__field">
            Letztes Wort im Buch
            <input
              value={fin.last_word}
              placeholder="00 = kein Text"
              onChange={(e) => setFin((f) => ({ ...f, last_word: e.target.value, saved: false }))}
            />
          </label>
          <label className="zr-lc__field" title={PAGE_NUM_POS_HELP}>
            Position Seitenzahl
            <select
              value={fin.page_num_pos}
              onChange={(e) => setFin((f) => ({ ...f, page_num_pos: e.target.value, saved: false }))}
            >
              <option value="">– wählen –</option>
              {PAGE_NUM_POSITIONS.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.value} – {p.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <button type="button" className="zr-lc__btn zr-lc__btn--keep" onClick={saveFin} disabled={busy}>
          {fin.saved ? "✔ Gespeichert – erneut speichern" : "Speichern"}
        </button>
        {finMsg ? <div className="zr-lc__hint">{finMsg}</div> : null}
      </div>
    ) : finMsg ? (
      <div className="zr-lc__err">{finMsg}</div>
    ) : null;

  const later = () => run(async () => setSt(await api("/admin/live/later", { method: "POST", body: { bookId: book.id } })));
  // Tryout-Modus: neue Bücher (Kiste) oder Bestand (Seitenbündel per Barcode)
  const [code, setCode] = useState("");
  const [loadMsg, setLoadMsg] = useState("");
  const setMode = (mode) => run(async () => setSt(await api("/admin/live/mode", { method: "POST", body: { mode } })));
  const loadStock = () =>
    run(async () => {
      setLoadMsg("");
      try {
        const r = await api("/admin/live/stock/load", { method: "POST", body: { barcode: code } });
        setSt(r);
        setCode("");
        setLoadMsg(r?.loaded?.title ? `Geladen: ${r.loaded.title} (noch verdeckt)` : "");
      } catch (e) {
        setLoadMsg(e?.message || "Nicht gefunden");
      }
    });
  // Cover-Check (Bestand): automatischer Zuschnitt, "✔ Passt" oder Ecken korrigieren.
  // Vor dem Aufdecken still; nach dem Aufdecken sehen die Zuschauer Vorher -> Nachher.
  const [crop, setCrop] = useState(null);
  const [cropErr, setCropErr] = useState("");
  const [cropEdit, setCropEdit] = useState(false);
  const [cropBusy, setCropBusy] = useState(false);
  const cropId = (stock || studio) && book?.id ? book.id : null;
  const cropState = studio ? book?.cropState || null : null;
  useEffect(() => {
    setCrop(null);
    setCropErr("");
    setCropEdit(false);
    if (!cropId) return;
    let alive = true;
    api(`/admin/covers/crop/${cropId}`)
      .then((j) => alive && setCrop(j))
      .catch((e) => alive && setCropErr(e.message));
    return () => {
      alive = false;
    };
    // Photo Studio: neu laden, sobald der automatische Zuschnitt fertig ist
  }, [cropId, cropState]);
  const cropAccept = async (quad, rot) => {
    setCropBusy(true);
    try {
      const j = await api(`/admin/covers/crop/${cropId}/accept`, { method: "POST", body: quad ? { quad, rot } : {} });
      setCrop(j);
      setCropEdit(false);
    } catch (e) {
      setCropErr(e.message);
    } finally {
      setCropBusy(false);
    }
  };
  const cropAuto = async () => {
    setCropBusy(true);
    try {
      setCrop(await api(`/admin/covers/crop/${cropId}/propose`, { method: "POST" }));
    } catch (e) {
      setCropErr(e.message);
    } finally {
      setCropBusy(false);
    }
  };
  const cropStartEdit = async () => {
    setCropEdit(true);
    // Live sichtbar (Bestand aufgedeckt oder Photo Studio): Zuschauer sehen Vorher -> Nachher
    if (st?.stockRevealed || studio) {
      try {
        setSt(await api("/admin/live/coverfix", { method: "POST", body: { bookId: cropId } }));
      } catch {}
    }
  };
  const cropCancel = async () => {
    setCropEdit(false);
    if (st?.coverFix?.bookId === cropId && st.coverFix.phase === "working") {
      try {
        setSt(await api("/admin/live/coverfix", { method: "POST", body: { stop: true } }));
      } catch {}
    }
  };
  const cropPanel = (
    <div className="zr-lc__crop">
              <div className="zr-lc__label">🖼 Cover-Check</div>
              {cropErr ? <div className="zr-lc__err">{cropErr}</div> : null}
              {!crop && !cropErr ? <div className="zr-lc__hint">Erkenne Cover … (1–2 s)</div> : null}
      {crop && !crop.raw ? <div className="zr-lc__hint">Noch kein Foto.</div> : null}
              {crop && cropEdit ? (
                <CoverCropEditor
                  src={crop.raw}
                  quad={crop.quad}
                  rot={crop.rot}
                  busy={cropBusy}
                  onSave={(q, r) => cropAccept(q, r)}
                  onCancel={cropCancel}
                  onAuto={cropAuto}
                />
              ) : crop ? (
                <div className="zr-lc__cropRow">
                  <img
                    src={crop.state === "accepted" ? crop.active : crop.proposal || crop.active}
                    alt=""
                    className="zr-lc__cropImg"
                  />
                  <div className="zr-lc__cropBtns">
                    {crop.state === "accepted" ? (
                      <div className="zr-lc__hint">✔ Cover geprüft</div>
                    ) : (
                      <button type="button" className="zr-lc__btn zr-lc__btn--keep" onClick={() => cropAccept()} disabled={cropBusy}>
                        ✔ Passt
                      </button>
                    )}
                    <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={cropStartEdit} disabled={cropBusy}>
                      ✎ Korrigieren
                    </button>
                    <div className="zr-lc__hint">
                      {st?.stockRevealed || studio ? "Korrektur läuft im Live als Vorher → Nachher." : "Vor dem Aufdecken: Zuschauer sehen nichts."}
                    </div>
                  </div>
                </div>
              ) : null}
            </div>
  );
  // "Will I read it?" – Zuschauer sagen voraus, bis die Entscheidung fällt
  const [pDur, setPDur] = useState(20);
  const prophecyOn = !!(book && st?.prophecy && st.prophecy.bookId === book.id);
  const startProphecy = () =>
    run(async () => setSt(await api("/admin/live/prophecy", { method: "POST", body: { bookId: book.id, dur: pDur } })));
  const stopProphecy = () => run(async () => setSt(await api("/admin/live/prophecy", { method: "POST", body: { stop: true } })));
  // KI-Prognose: verdeckt festlegen, dann aufdecken – vorher sieht auch die Steuerung nichts
  const aiOn = !!(book && st?.ai && st.ai.bookId === book.id);
  const aiData = aiOn ? st.ai.data : null;
  const prepareAi = () => run(async () => setSt(await api("/admin/live/ai", { method: "POST", body: { bookId: book.id } })));
  const revealAi = () => run(async () => setSt(await api("/admin/live/ai", { method: "POST", body: { reveal: true } })));
  const hideAi = () => run(async () => setSt(await api("/admin/live/ai", { method: "POST", body: { stop: true } })));
  const aiBlock = book ? (
    <div className="zr-lc__ai">
      <div className="zr-lc__label">🤖 KI-Prognose</div>
      {!aiOn ? (
        <>
          <div className="zr-lc__hint">Startet automatisch mit der Prophezeiung. Bleibt verdeckt – auch für dich.</div>
          <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={prepareAi} disabled={busy}>
            🤖 Verdeckt festlegen
          </button>
        </>
      ) : !st.ai.revealed ? (
        <>
          <div className="zr-lc__hint">
            {st.ai.ready ? "Prognose liegt bereit 🔒 – erst aufdecken, wenn der Chat getippt hat." : "Prognose wird berechnet …"}
          </div>
          <button type="button" className="zr-lc__btn zr-lc__btn--read" onClick={revealAi} disabled={busy || !st.ai.ready}>
            🤖 Aufdecken
          </button>
        </>
      ) : aiData ? (
        <>
          <div className="zr-lc__aiVerdict">
            {aiData.verdict === "READ IT" ? "📖" : "🗑️"} {aiData.percent} % {aiData.verdict} · {aiData.confidence}
          </div>
          <ul className="zr-lc__aiWhy">
            {(aiData.reasons || []).map((r) => (
              <li key={r}>{r}</li>
            ))}
          </ul>
          <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={hideAi} disabled={busy}>
            Ausblenden
          </button>
        </>
      ) : null}
    </div>
  ) : null;
  const prophecyBlock = book ? (
    <div className="zr-lc__mod">
      <div className="zr-lc__label">🔮 Prophezeiung: „Will I read it?“</div>
      <div className="zr-lc__hint">Zuschauer tippen READ IT oder TRASH IT. Bleibt stehen, bis du entscheidest.</div>
      <div className="zr-lc__tabs" role="group" aria-label="Tippzeit">
        {[10, 15, 20, 30].map((sec) => (
          <button key={sec} type="button" className={pDur === sec ? "is-on" : undefined} onClick={() => setPDur(sec)}>
            {sec} s
          </button>
        ))}
      </div>
      <div className="zr-lc__row">
        <button type="button" className="zr-lc__btn zr-lc__btn--read" onClick={startProphecy} disabled={busy}>
          {prophecyOn ? "🔮 Neu starten" : "🔮 Vorhersage starten"}
        </button>
        {prophecyOn ? (
          <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={stopProphecy} disabled={busy}>
            Ausblenden
          </button>
        ) : null}
      </div>
      {aiBlock}
    </div>
  ) : null;
  // Müll: abandoned (Kiste und Photo Studio)

  const studioId = studio && book?.id ? book.id : null;
  const [sd, setSd] = useState(null); // Formular: Daten + verdeckte Werte
  const [sdMsg, setSdMsg] = useState("");
  const [sDur, setSDur] = useState(15);
  // Barcode nur, wenn Titel, Autor und Seitenzahl da sind (Photo Studio: aus dem Formular)
  function missingForKeep() {
    if (!book) return [];
    const m = [];
    if (studio && sd && studioId === book.id) {
      if (!sd.title_display.trim()) m.push("Titel");
      if (!sd.author_display.trim()) m.push("Autor");
      const pg = Number(sd.pages);
      if (!(Number.isInteger(pg) && pg > 0)) m.push("Seitenzahl");
    } else {
      if (!String(book.title || "").trim()) m.push("Titel");
      if (!String(book.author || "").trim()) m.push("Autor");
      if (!(Number(book.pages) > 0)) m.push("Seitenzahl");
    }
    return m;
  }
  // Behalten: Cover ab -> Breite -> Barcode (Kiste und Photo Studio)
  const keepMissing = missingForKeep();
  const keepBlock = book ? (
            <div className="zr-lc__good">
              <b>✔ Behalten:</b> Cover ab, Seitenbündel messen ({book.pages ?? "?"} Seiten), Breite eintippen.
              <div className="zr-lc__row">
                <label className="zr-lc__field">
                  Breite cm
                  <input
                    value={width}
                    inputMode="decimal"
                    placeholder="z. B. 2,4"
                    maxLength={5}
                    onChange={(e) => setWidth(String(e.target.value || "").replace(/[^\d,.]/g, ""))}
                  />
                </label>
                <div className="zr-lc__prev">
                  {widthN == null ? "" : !preview ? "Prüfe …" : preview.err ? <span className="zr-lc__err">{preview.err}</span> : (
                    <>
                      Barcode wird <b>{preview.candidate}</b>
                    </>
                  )}
                </div>
              </div>
              {confirmKeep ? (
                <div className="zr-lc__row">
                  <button type="button" className="zr-lc__btn zr-lc__btn--keep" onClick={keep} disabled={busy || !preview?.candidate}>
                    Ja, Barcode vergeben
                  </button>
                  <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={() => setConfirmKeep(false)} disabled={busy}>
                    Abbrechen
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="zr-lc__btn zr-lc__btn--keep"
                  onClick={() => setConfirmKeep(true)}
                  disabled={busy || !preview?.candidate || keepMissing.length > 0}
                >
                  ✔ Behalten → Barcode
                </button>
              )}
              {keepMissing.length ? (
                <div className="zr-lc__err">
                  ⚠ Barcode erst, wenn alles da ist – es fehlen: <b>{keepMissing.join(", ")}</b>
                  {studio ? " (oben unter „✏️ Daten prüfen“ eintragen)" : ""}
                </div>
              ) : null}
            </div>
  ) : null;

  const trashBlock = book ? (
    confirmTrash ? (
      <div className="zr-lc__row">
        <button type="button" className="zr-lc__btn zr-lc__btn--trash" onClick={trash} disabled={busy || keepMissing.length > 0}>
          Ja, in den Müll
        </button>
        <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={() => setConfirmTrash(false)} disabled={busy}>
          Abbrechen
        </button>
      </div>
    ) : (
      <>
        <button
          type="button"
          className="zr-lc__btn zr-lc__btn--trash"
          onClick={() => setConfirmTrash(true)}
          disabled={busy || keepMissing.length > 0}
        >
          🗑 Schlecht → Müll (abandoned)
        </button>
        {keepMissing.length ? (
          <div className="zr-lc__err">⚠ Auch für den Müll erst alles eintragen – es fehlen: <b>{keepMissing.join(", ")}</b></div>
        ) : null}
      </>
    )
  ) : null;

  // Photo Studio, ein Buch von vorn bis hinten: Daten prüfen, Preise/Jahr verdeckt eingeben
  // und sofort raten lassen, am Ende Cover ab -> Breite -> Barcode.
  useEffect(() => {
    setSd(null);
    setSdMsg("");
    if (!studioId) return;
    let alive = true;
    getBook(studioId)
      .then((b) => {
        if (!alive) return;
        const money = (n) => (n == null ? "" : String(n).replace(".", ","));
        const authorShown = b.author_name_display || [b.author_firstname, b.author_lastname].filter(Boolean).join(" ");
        setSd({
          title_display: b.title_display || "",
          author_id: b.author_id || "",
          author_display: authorShown || "",
          author_firstname: b.author_firstname || "",
          author_lastname: b.author_lastname || "",
          publisher_id: b.publisher_id || "",
          publisher_name_display: b.publisher_name_display || "",
          orig: { author: authorShown || "", publisher: b.publisher_name_display || "" },
          pages: b.pages != null ? String(b.pages) : "",
          purchase_price: money(b.purchase_price),
          purchase_price_unknown: !!b.purchase_price_unknown,
          new_price: money(b.new_price),
          new_price_currency: b.new_price_currency || "EUR",
          // Druckjahr nur, wenn wirklich erfasst – nie aus der Ersterscheinung vorbelegen,
          // sonst würde beim Barcode/Müll die Ersterscheinung als Druckjahr gespeichert
          edition_year: b.edition_year ? String(b.edition_year) : "",
          year_first_published: b.year_first_published ? String(b.year_first_published) : "",
        });
      })
      .catch((e) => alive && setSdMsg(e?.message || "Buch nicht geladen"));
    return () => {
      alive = false;
    };
  }, [studioId]);
  const sdSet = (k, v) => setSd((x) => ({ ...x, [k]: v }));
  // Alles aus dem Formular, was ausgefüllt ist – wird beim Barcode automatisch mitgespeichert
  function studioPayload() {
    const out = { title_display: sd.title_display.trim() };
    // Autor/Verlag nur, wenn geändert – mit Id, wenn aus den Vorschlägen gewählt
    if (sd.author_display.trim() !== (sd.orig?.author || "").trim()) {
      Object.assign(out, {
        author_firstname: sd.author_firstname.trim(),
        author_lastname: sd.author_lastname.trim(),
        name_display: sd.author_display.trim(),
      });
      if (sd.author_id) out.author_id = sd.author_id;
    }
    if (sd.publisher_name_display.trim() !== (sd.orig?.publisher || "").trim()) {
      out.publisher_name_display = sd.publisher_name_display.trim();
      if (sd.publisher_id) out.publisher_id = sd.publisher_id;
    }
    if (sd.pages.trim()) out.pages = Number(sd.pages);
    if (sd.year_first_published.trim()) out.year_first_published = Number(sd.year_first_published);
    const paid = parseEuro(sd.purchase_price);
    if (paid != null) out.purchase_price = paid;
    const np = parseEuro(sd.new_price);
    if (np != null) Object.assign(out, { new_price: np, new_price_currency: sd.new_price_currency === "DM" ? "DM" : "EUR" });
    const yr = Number(sd.edition_year);
    if (Number.isInteger(yr) && yr >= 1450 && yr <= new Date().getFullYear()) out.edition_year = yr;
    return out;
  }
  const saveStudio = async (payload, okMsg) => {
    await updateBook(studioId, payload);
    setSdMsg(okMsg);
    await refresh();
  };
  const saveData = () =>
    run(async () => {
      await saveStudio(studioPayload(), "Daten gespeichert ✔");
      setSd((x) => ({ ...x, orig: { author: x.author_display, publisher: x.publisher_name_display } }));
    });
  // Vorschläge wie im Register-Formular: Kürzel ("g." -> John Grisham) oder Anfangsbuchstaben
  const [ac, setAc] = useState({ field: "", items: [] });
  const acSeq = useRef(0);
  const normAbbr = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const runAc = async (field, q) => {
    const t = String(q || "").trim();
    const seq = ++acSeq.current;
    if (!t) return setAc({ field: "", items: [] });
    try {
      const items = await autocomplete(field, t, { limit: 30 });
      if (seq !== acSeq.current) return;
      const list = field === "publisher_name_display"
        ? items.filter((it) => [it?.name_display, it?.name, it?.abbr].some((x) => String(x || "").toLowerCase().startsWith(t.toLowerCase())))
        : items;
      // genau ein Treffer über das Kürzel -> sofort eintragen
      const exact = list.filter((it) => normAbbr(it?.abbr) && normAbbr(it?.abbr) === normAbbr(t));
      if (exact.length === 1 && /[.\s]$|^\S+\.\S*$/.test(String(q))) {
        field === "publisher_name_display" ? pickPublisher(exact[0]) : pickAuthor(exact[0]);
        return setAc({ field: "", items: [] });
      }
      setAc({ field, items: list.slice(0, 12) });
    } catch {
      if (seq === acSeq.current) setAc({ field: "", items: [] });
    }
  };
  const authorLabel = (it) =>
    [String(it?.name_display || [it?.first_name, it?.last_name].filter(Boolean).join(" ") || "").trim(), String(it?.abbr || "").trim()]
      .filter(Boolean)
      .join(" · ");
  const publisherLabel = (it) => [String(it?.name_display || it?.name || "").trim(), String(it?.abbr || "").trim()].filter(Boolean).join(" · ");
  function pickAuthor(it) {
    const first = String(it?.first_name || "").trim();
    const last = String(it?.last_name || "").trim();
    const display = String(it?.name_display || "").trim() || [first, last].filter(Boolean).join(" ");
    setSd((x) => ({ ...x, author_id: String(it?.id || ""), author_display: display, author_firstname: first, author_lastname: last }));
  }
  function pickPublisher(it) {
    setSd((x) => ({ ...x, publisher_id: String(it?.id || ""), publisher_name_display: String(it?.name_display || it?.name || "").trim() }));
  }
  const typeAuthor = (val) => {
    // frei getippt: Vorname = alles bis zum letzten Wort, Nachname = letztes Wort
    const parts = String(val).trim().split(/\s+/).filter(Boolean);
    const last = parts.length ? parts[parts.length - 1] : "";
    const first = parts.slice(0, -1).join(" ");
    setSd((x) => ({ ...x, author_id: "", author_display: val, author_firstname: first, author_lastname: last }));
    runAc("author_lastname", val);
  };
  const typePublisher = (val) => {
    setSd((x) => ({ ...x, publisher_id: "", publisher_name_display: val }));
    runAc("publisher_name_display", val);
  };
  // Verdeckt eingeben -> speichern -> Rad dreht sofort (Ratezeit sDur)
  const spinStudio = (kind) =>
    run(async () => {
      const paid = parseEuro(sd.purchase_price);
      const np = parseEuro(sd.new_price);
      const npCur = sd.new_price_currency === "DM" ? "DM" : "EUR";
      const yr = Number(sd.edition_year);
      const payload = {};
      if (kind === "price") {
        if (paid == null) throw new Error("Kaufpreis eingeben (z. B. 0,50)");
        payload.purchase_price = paid;
      }
      if (kind === "new") {
        if (np == null) throw new Error("Neupreis eingeben (z. B. 9,99)");
        Object.assign(payload, { new_price: np, new_price_currency: npCur, new_price_source: "book" });
      }
      if (kind === "year") {
        if (!Number.isInteger(yr) || yr < 1450 || yr > new Date().getFullYear()) throw new Error("Jahr eingeben (z. B. 1987)");
        payload.edition_year = yr;
      }
      await updateBook(studioId, payload);
      const w = mixWheel(kind, kind === "year" ? yr : kind === "new" ? np : paid, npCur);
      const npEuro = np == null ? null : npCur === "DM" ? Math.round((np / DM_PER_EURO) * 100) / 100 : np;
      const cmp = {
        new: np == null ? null : npCur === "DM" ? dm(np) : euro(np),
        newEuro: np != null && npCur === "DM" ? `≈ ${euro(npEuro)}` : null,
        used: book?.usedPrice != null && (book?.usedCount || 0) >= MIN_OFFERS ? `~${euro(book.usedPrice)}` : null,
        usedCount: (book?.usedCount || 0) >= MIN_OFFERS ? book.usedCount : null,
        // Flohmarktpreis erst im Vergleich zeigen, wenn er schon geraten wurde oder gerade dran ist
        paid: paid != null && (kind === "price" || sd.paidDone) ? euro(paid) : null,
        saved: paid != null && npEuro && (kind === "price" || sd.paidDone) ? Math.max(0, Math.round((1 - paid / npEuro) * 100)) : null,
      };
      if (kind === "price") sdSet("paidDone", true);
      setSt(
        await api("/admin/live/roulette", {
          method: "POST",
          body: { bookId: studioId, kind, segs: w.segs, target: w.target, dur: sDur, compare: kind === "year" ? null : cmp },
        })
      );
      setSdMsg(`🎰 Rad dreht ${sDur} s – Zuschauer raten`);
      await refresh();
    });
  const studioRoulOn = !!(studioId && st?.roulette && st.roulette.bookId === studioId);

  // Das Live läuft auf Englisch: Aufhänger zum Vorlesen auf Englisch, Hinweise für dich in Klammern
  const LANG_EN = { de: "German", en: "English", fr: "French", es: "Spanish", it: "Italian", sv: "Swedish", nl: "Dutch", ru: "Russian", ja: "Japanese", da: "Danish", no: "Norwegian", pl: "Polish", pt: "Portuguese" };
  const moderation = (() => {
    if (!studio || !book) return [];
    const b = book;
    const t = [];
    if (!b.title) t.push("“This one just came from the flea market – let’s see what it is!” (ISBN-Lookup läuft am Handy)");
    t.push(
      b.pages != null
        ? `“How many pages? Thick or thin – drop your guess!” Hint: “more than ${Math.round(b.pages / 100) * 100 || 100}?” (es sind ${b.pages}, dann 🔢 aufdecken)`
        : "(Seitenzahl fehlt noch – beim Upload erfassen, dann raten lassen)"
    );
    if (b.author) t.push(`“Anyone know ${b.author}? Read anything by them?”${b.authorNationality ? ` (${b.authorNationality})` : ""}`);
    const ol = String(b.originalLanguage || "").toLowerCase();
    if (ol && ol !== "de" && ol !== "en") t.push(`“Translated from ${LANG_EN[ol] || ol.toUpperCase()} – who reads in the original?”`);
    if (b.titleEn && b.titleEn !== b.title) t.push(`“In English it would be called ‘${b.titleEn}’ – would you pick it up?”`);
    if (b.genre) t.push(`“${b.genre} – what’s your favorite kind of book?”`);
    if (b.editionYear || b.year) {
      const y = b.editionYear || b.year;
      t.push(`“How old is this copy?” (gedruckt ${y}${b.year && b.editionYear && String(b.year) !== String(b.editionYear) ? `, zuerst erschienen ${b.year}` : ""} – Jahres-Rad drehen)`);
    }
    if (b.newPrice != null) t.push(`“What did it cost new in the store?” (${b.newPriceCurrency === "DM" ? "DM" : "€"} ${b.newPrice.toFixed(2).replace(".", ",")} – Neupreis-Rad)`);
    t.push("“And what did I pay at the flea market?” (Kaufpreis-Rad)");
    t.push("“Rate the cover from 1 to 10 in the chat!”");
    t.push("“Would you read it – yes or no?” (dann Cover ab, Breite messen, Barcode)");
    if (String(b.comment || "").trim()) t.push(`(Deine Notiz: ${String(b.comment).trim().slice(0, 160)})`);
    return t;
  })();
  // Photo Studio
  const studioPages = (show) =>
    run(async () => setSt(await api("/admin/live/studio/pages", { method: "POST", body: { bookId: book.id, show } })));
  const studioNext = () => run(async () => setSt(await api("/admin/live/studio/restart", { method: "POST" })));
  const revealStock = (show) =>
    run(async () => setSt(await api("/admin/live/stock/reveal", { method: "POST", body: { show } })));
  const stay = () =>
    run(async () => setSt(await api("/admin/live/result", { method: "POST", body: { bookId: book.id, kind: "stay" } })));
  const resetLater = () => run(async () => setSt(await api("/admin/live/later", { method: "POST", body: { reset: true } })));

  const setSince = (since) =>
    run(async () => setSt(await api("/admin/live/queue", { method: "POST", body: { since } })));

  return (
    <main className="zr-lc">
      <style>{CSS}</style>
      {lastKeep ? (
        <div className="zr-lc__code">
          Aufs Buch schreiben: <b>{lastKeep.barcode || "?"}</b>
          <small>{lastKeep.title}</small>
        </div>
      ) : null}
      {book ? null : finBlock}
      <div className="zr-lc__head">
        <span>Live-Steuerung</span>
        <button type="button" className="zr-lc__ghost" onClick={refresh} disabled={busy}>
          ↻
        </button>
      </div>

      <div className="zr-lc__tabs zr-lc__mode">
        <button type="button" className={studio ? "is-on" : ""} onClick={() => setMode("studio")} disabled={busy}>
          📸 Photo Studio
        </button>
        <button type="button" className={!stock && !studio ? "is-on" : ""} onClick={() => setMode("new")} disabled={busy}>
          Neue Bücher (Kiste)
        </button>
        <button type="button" className={stock ? "is-on" : ""} onClick={() => setMode("stock")} disabled={busy}>
          Bestand (Barcode)
        </button>
      </div>

      {studio ? (
        <div className="zr-lc__stock">
          {!book ? (
            <div className="zr-lc__hint">
              Warte auf das nächste Foto … Cover mit dem Handy fotografieren und wie gewohnt hochladen – es erscheint
              hier und in der Live-Ansicht, automatisch zugeschnitten.
            </div>
          ) : (
            <>
              <div className="zr-lc__meta">
                <b>{book.title || "(noch ohne Titel)"}</b>
                {book.author ? ` · ${book.author}` : ""} · {book.pages ?? "?"} Seiten
              </div>
              {book.cropState === "working" ? <div className="zr-lc__hint">Schneide zu … (1–2 s)</div> : cropPanel}
              <div className="zr-lc__row">
                {st?.studioPagesBookId === book.id ? (
                  <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={() => studioPages(false)} disabled={busy}>
                    Seitenzahl verdecken
                  </button>
                ) : (
                  <button
                    type="button"
                    className="zr-lc__btn zr-lc__btn--fire"
                    onClick={() => studioPages(true)}
                    disabled={busy || book.pages == null}
                    title={book.pages == null ? "Seitenzahl erst beim Upload erfassen" : undefined}
                  >
                    🔢 Seitenzahl aufdecken
                  </button>
                )}
                <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={studioNext} disabled={busy}>
                  Nächstes Foto
                </button>
              </div>
              {enBlock}
              {sd ? (
                <details className="zr-lc__mod">
                  <summary className="zr-lc__label">✏️ Daten prüfen / ergänzen</summary>
                  <div className="zr-lc__grid">
                    <label className="zr-lc__field">
                      Titel
                      <input value={sd.title_display} onChange={(e) => sdSet("title_display", e.target.value)} />
                    </label>
                    <div className="zr-lc__field zr-lc__acWrap">
                      Autor {sd.author_id ? <span className="zr-lc__acOk">✔ bekannt</span> : sd.author_display.trim() ? <span className="zr-lc__acNew">neu</span> : null}
                      <input
                        value={sd.author_display}
                        placeholder="Name oder Kürzel, z. B. g."
                        onChange={(e) => typeAuthor(e.target.value)}
                        onBlur={() => setTimeout(() => setAc({ field: "", items: [] }), 150)}
                      />
                      {ac.field === "author_lastname" && ac.items.length ? (
                        <div className="zr-lc__ac">
                          {ac.items.map((it, i) => (
                            <button
                              key={it?.id || i}
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => {
                                pickAuthor(it);
                                setAc({ field: "", items: [] });
                              }}
                            >
                              {authorLabel(it)}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    <div className="zr-lc__field zr-lc__acWrap">
                      Verlag {sd.publisher_id ? <span className="zr-lc__acOk">✔ bekannt</span> : sd.publisher_name_display.trim() ? <span className="zr-lc__acNew">neu</span> : null}
                      <input
                        value={sd.publisher_name_display}
                        placeholder="Name oder Kürzel"
                        onChange={(e) => typePublisher(e.target.value)}
                        onBlur={() => setTimeout(() => setAc({ field: "", items: [] }), 150)}
                      />
                      {ac.field === "publisher_name_display" && ac.items.length ? (
                        <div className="zr-lc__ac">
                          {ac.items.map((it, i) => (
                            <button
                              key={it?.id || i}
                              type="button"
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => {
                                pickPublisher(it);
                                setAc({ field: "", items: [] });
                              }}
                            >
                              {publisherLabel(it)}
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                    <label className="zr-lc__field">
                      Seiten
                      <input value={sd.pages} inputMode="numeric" onChange={(e) => sdSet("pages", e.target.value.replace(/\D/g, ""))} />
                    </label>
                    <label className="zr-lc__field">
                      Ersterscheinung (erstes Erscheinen des Werks)
                      <input value={sd.year_first_published} inputMode="numeric" maxLength={4} onChange={(e) => sdSet("year_first_published", e.target.value.replace(/\D/g, ""))} />
                    </label>
                  </div>
                  <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={saveData} disabled={busy}>
                    Daten speichern
                  </button>
                </details>
              ) : null}

              {sd ? (
                <div className="zr-lc__mod">
                  <div className="zr-lc__label">🎰 Verdeckt eingeben & raten lassen</div>
                  <div className="zr-lc__hint">Die Zuschauer sehen die Werte nicht – nur das Rad.</div>
                  <div className="zr-lc__field">
                    Ratezeit – je nach Stimmung im Chat
                    <div className="zr-lc__tabs" role="group" aria-label="Ratezeit">
                    {[10, 15, 20, 30].map((sec) => (
                      <button key={sec} type="button" className={sDur === sec ? "is-on" : undefined} onClick={() => setSDur(sec)}>
                        {sec} s
                      </button>
                    ))}
                  </div>
                  </div>
                  <div className="zr-lc__row">
                    <label className="zr-lc__field">
                      Kaufpreis €
                      <input
                        value={sd.purchase_price}
                        inputMode="decimal"
                        placeholder="0,50"
                        onChange={(e) => sdSet("purchase_price", e.target.value.replace(/[^\d,.]/g, ""))}
                      />
                    </label>
                    <button type="button" className="zr-lc__btn zr-lc__btn--roul" onClick={() => spinStudio("price")} disabled={busy || !sd.purchase_price}>
                      Speichern & drehen
                    </button>
                  </div>
                  <div className="zr-lc__row">
                    <label className="zr-lc__field">
                      Neupreis
                      <span style={{ display: "flex", gap: 4 }}>
                        <input
                          value={sd.new_price}
                          inputMode="decimal"
                          placeholder="9,99"
                          style={{ minWidth: 0 }}
                          onChange={(e) => sdSet("new_price", e.target.value.replace(/[^\d,.]/g, ""))}
                        />
                        <select value={sd.new_price_currency} onChange={(e) => sdSet("new_price_currency", e.target.value)}>
                          <option value="EUR">€</option>
                          <option value="DM">DM</option>
                        </select>
                      </span>
                    </label>
                    <button type="button" className="zr-lc__btn zr-lc__btn--roul" onClick={() => spinStudio("new")} disabled={busy || !sd.new_price}>
                      Speichern & drehen
                    </button>
                  </div>
                  <div className="zr-lc__row">
                    <label className="zr-lc__field">
                      Jahr gedruckt (diese Ausgabe, Rückseite/Impressum)
                      <input
                        value={sd.edition_year}
                        inputMode="numeric"
                        maxLength={4}
                        placeholder={sd.year_first_published ? `Ersterscheinung war ${sd.year_first_published}` : "z. B. 1987"}
                        onChange={(e) => sdSet("edition_year", e.target.value.replace(/\D/g, ""))}
                      />
                    </label>
                    <button type="button" className="zr-lc__btn zr-lc__btn--roul" onClick={() => spinStudio("year")} disabled={busy || sd.edition_year.length !== 4}>
                      Speichern & drehen
                    </button>
                  </div>
                  {studioRoulOn ? (
                    <div className="zr-lc__row">
                      <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={stopRoulette} disabled={busy}>
                        Rad ausblenden
                      </button>
                    </div>
                  ) : null}
                  <div className="zr-lc__row">
                    <label className="zr-lc__field">
                      Wer hatte recht? (optional)
                      <input value={winner} maxLength={40} placeholder="z. B. Anna" onChange={(e) => setWinner(e.target.value)} />
                    </label>
                    <button type="button" className="zr-lc__btn zr-lc__btn--fire" onClick={celebrate} disabled={busy}>
                      🎆 Richtig geraten!
                    </button>
                  </div>
                  {sdMsg ? <div className="zr-lc__hint">{sdMsg}</div> : null}
                </div>
              ) : sdMsg ? (
                <div className="zr-lc__err">{sdMsg}</div>
              ) : null}

              {prophecyBlock}

              {keepBlock}
              {finBlock}
              {trashBlock}

              {moderation.length ? (
                <div className="zr-lc__mod">
                  <div className="zr-lc__label">🎙 Moderation (English)</div>
                  <ul>
                    {moderation.map((m) => (
                      <li key={m}>{m}</li>
                    ))}
                  </ul>
                </div>
              ) : null}
              <div className="zr-lc__hint">
                Ein neues Upload erscheint automatisch. Danach wie gewohnt im Register-Menü ergänzen („Speichern fürs Live“).
              </div>
            </>
          )}
        </div>
      ) : stock ? (
        <div className="zr-lc__stock">
          <div className="zr-lc__row">
            <label className="zr-lc__field">
              Barcode vom Seitenbündel
              <input
                value={code}
                placeholder="z. B. gk217"
                autoCapitalize="none"
                autoCorrect="off"
                maxLength={32}
                onChange={(e) => setCode(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && code.trim()) loadStock();
                }}
              />
            </label>
            <button type="button" className="zr-lc__btn zr-lc__btn--read" onClick={loadStock} disabled={busy || !code.trim()}>
              Laden
            </button>
          </div>
          {loadMsg ? <div className="zr-lc__hint">{loadMsg}</div> : null}
          {book ? cropPanel : null}
          {book ? (
            st?.stockRevealed ? (
              <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={() => revealStock(false)} disabled={busy}>
                Cover wieder verdecken
              </button>
            ) : (
              <button type="button" className="zr-lc__btn zr-lc__btn--fire" onClick={() => revealStock(true)} disabled={busy}>
                🔓 Cover aufdecken
              </button>
            )
          ) : null}
          <div className="zr-lc__hint">Lesestapel (in_progress): {cur?.remaining ?? "–"} Bücher</div>
        </div>
      ) : (
      <div className="zr-lc__queue">
        Noch <b>{cur?.remaining ?? "–"}</b> vorbereitet in der Kiste
        {cur?.since ? <> · Uploads ab <b>{cur.since.split("-").reverse().join(".")}</b></> : null} ·{" "}
        <a href="/live/box" target="_blank" rel="noreferrer">Kiste ansehen ↗</a>
      </div>
      )}

      {book && !studio ? (
        <>
          <div className="zr-lc__book">
            <img src={book.cover} alt="" />
            <div>
              <div className="zr-lc__pages">{book.pages ?? "?"} Seiten</div>
              <div className="zr-lc__title">{book.title || "Ohne Titel"}</div>
              <div className="zr-lc__author">{book.author || "—"}</div>
              {enBlock}
              {stock && book.barcode ? <div className="zr-lc__meta">Barcode {book.barcode}</div> : null}
              <div className="zr-lc__meta">
                {[
                  book.editionYear && `Gedruckt ${book.editionYear}`,
                  book.year && String(book.year) !== String(book.editionYear) && `Erstmals ${book.year}`,
                  book.publisher,
                ]
                  .filter(Boolean)
                  .join(" · ") || "Kein Jahr erfasst"}
              </div>
            </div>
          </div>

          <div className="zr-lc__row">
            <button
              type="button"
              className={`zr-lc__btn zr-lc__btn--year${yearShown ? " is-on" : ""}`}
              onClick={() => reveal("year", !yearShown)}
              disabled={busy || (!yearShown && !book.year && !book.editionYear)}
            >
              {yearShown ? "Jahr verdecken" : "Jahr aufdecken"}
            </button>
            <button
              type="button"
              className={`zr-lc__btn${storyShown ? " is-on" : ""}`}
              onClick={() => reveal("story", !storyShown)}
              disabled={busy || (!storyShown && !comment)}
            >
              {storyShown ? "Geschichte aus" : "★ Geschichte"}
            </button>
          </div>

          <div className={`zr-lc__preview${comment ? "" : " is-empty"}`}>
            {comment || "Kein Kommentar – nichts zum Einblenden."}
          </div>

          <div className="zr-lc__roul">
            <div className="zr-lc__roulHead">🎰 Roulette</div>
            <div className="zr-lc__tabs" role="tablist">
              {[
                ["price", "Kaufpreis"],
                ["new", "Neupreis"],
                ["used", "Online"],
                ["year", "Jahr"],
              ].map(([k, label]) => (
                <button
                  key={k}
                  type="button"
                  role="tab"
                  aria-selected={rKind === k}
                  className={rKind === k ? "is-on" : undefined}
                  onClick={() => setRKind(k)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="zr-lc__row">
              {rKind === "new" || rKind === "used" ? (
                <div className="zr-lc__field">
                  {rKind === "new"
                    ? newP != null
                      ? `Neupreis ${newCur === "DM" ? dm(newP) : euro(newP)}${book.newPriceSource === "dnb" ? " (DNB)" : book.newPriceSource === "research" ? " (recherchiert)" : ""}`
                      : "Kein Neupreis erfasst"
                    : usedOk
                    ? `Online gebraucht ~${euro(usedP)} (${book.usedCount} Angebote eBay.de)`
                    : book?.usedCount != null
                    ? `Zu wenige Online-Angebote (${book.usedCount})`
                    : "Noch kein Online-Preis abgefragt"}
                </div>
              ) : rKind === "year" ? (
                <label className="zr-lc__field">
                  Ausgabe von (gedruckt)
                  <input value={rYear} inputMode="numeric" maxLength={4} placeholder="1981" onChange={(e) => setRYear(e.target.value.replace(/\D/g, ""))} />
                </label>
              ) : (
                <>
                  <label className="zr-lc__field">
                    Preis €
                    <input value={rPrice} inputMode="decimal" placeholder="0,50" onChange={(e) => setRPrice(e.target.value)} />
                  </label>

                </>
              )}
              <div className="zr-lc__field">
                Ratezeit
                <div className="zr-lc__tabs" role="group" aria-label="Ratezeit">
                    {[10, 15, 20, 30].map((sec) => (
                      <button key={sec} type="button" className={rDur === sec ? "is-on" : undefined} onClick={() => setRDur(sec)}>
                        {sec} s
                      </button>
                    ))}
                  </div>
              </div>
              <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={() => setMix((m) => m + 1)} disabled={busy}>
                🎲 Neu mischen
              </button>
            </div>
            <div className="zr-lc__chips">
              {wheel.segs.map((s, i) => (
                <span key={s} className={i === wheel.target ? "is-target" : undefined}>
                  {s}
                </span>
              ))}
            </div>
            {rKind === "price" && book.purchasePrice == null && rPriceN == null ? (
              <div className="zr-lc__hint">
                {book.purchasePriceUnknown
                  ? "Kaufpreis unbekannt – dieses Spiel lieber auslassen (Neupreis, Online oder Jahr nehmen)."
                  : "Kein Preis erfasst – hier eingeben oder in der Kiste speichern."}
              </div>
            ) : null}
            {rKind !== "year" && (compare.new || compare.used || compare.paid) ? (
              <div className="zr-lc__hint">
                Nach dem Stopp eingeblendet:{" "}
                {[compare.new && `New ${compare.new}`, compare.used && `Online used ${compare.used}`, compare.paid && `Paid ${compare.paid}`]
                  .filter(Boolean)
                  .join(" · ")}
              </div>
            ) : null}
            {rKind === "year" && wheel.target < 0 ? (
              <div className="zr-lc__hint">Kein Jahr erfasst – hier eingeben oder über „Bearbeiten“ ergänzen.</div>
            ) : null}
            {rKind === "year" ? (
              <div className="zr-lc__hint">Bleibt die Scheibe stehen, wird das Jahr in der Live-Ansicht aufgedeckt.</div>
            ) : null}
            <div className="zr-lc__row">
              <button type="button" className="zr-lc__btn zr-lc__btn--roul" onClick={spinRoulette} disabled={busy || wheel.target < 0}>
                {rouletteOn ? "Nochmal drehen" : "Drehen"}
              </button>
              {rouletteOn ? (
                <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={stopRoulette} disabled={busy}>
                  Scheibe ausblenden
                </button>
              ) : null}
            </div>
            <div className="zr-lc__row">
              <label className="zr-lc__field">
                Wer hatte recht? (optional)
                <input value={winner} maxLength={40} placeholder="z. B. Anna" onChange={(e) => setWinner(e.target.value)} />
              </label>
              <button type="button" className="zr-lc__btn zr-lc__btn--fire" onClick={celebrate} disabled={busy}>
                🎆 Richtig geraten!
              </button>
            </div>
          </div>

          <div className="zr-lc__read">
            <div className="zr-lc__label">📖 Probelesen</div>
            {readingOn ? (
              <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={stopReading} disabled={busy}>
                Probelesen beenden
              </button>
            ) : (
              <div className="zr-lc__row">
                <select value={readMin} onChange={(e) => setReadMin(Number(e.target.value))} aria-label="Dauer">
                  <option value={3}>3 Min.</option>
                  <option value={5}>5 Min.</option>
                  <option value={10}>10 Min.</option>
                  <option value={0}>ohne Uhr</option>
                </select>
                <button type="button" className="zr-lc__btn zr-lc__btn--read" onClick={startReading} disabled={busy}>
                  Starten
                </button>
              </div>
            )}
            <div className="zr-lc__hint">Tipp: Umfrage „Behalten oder Müll?“ im LIVE Studio dazu starten.</div>
          </div>

          <div className="zr-lc__decide">
            {stock ? (
              <button type="button" className="zr-lc__btn zr-lc__btn--keep" onClick={stay} disabled={busy}>
                ✔ Bleibt im Lesestapel
              </button>
            ) : (
              <>
                {keepBlock}
                {finBlock}
              </>
            )}

            {confirmTrash ? (
              <div className="zr-lc__row">
                <button type="button" className="zr-lc__btn zr-lc__btn--trash" onClick={trash} disabled={busy || keepMissing.length > 0}>
                  Ja, in den Müll
                </button>
                <button type="button" className="zr-lc__btn zr-lc__btn--plain" onClick={() => setConfirmTrash(false)} disabled={busy}>
                  Abbrechen
                </button>
              </div>
            ) : (
              <button type="button" className="zr-lc__btn zr-lc__btn--trash" onClick={() => setConfirmTrash(true)} disabled={busy || keepMissing.length > 0}>
                🗑 Schlecht → Müll
              </button>
            )}
            <div className="zr-lc__hint">
              {stock
                ? "Müll = abandoned, der Barcode wird frei. Daten und Foto bleiben erhalten."
                : "Müll = abandoned, kein Barcode. Daten und Foto bleiben erhalten."}
            </div>
            {!stock ? (
              <button type="button" className="zr-lc__later" onClick={later} disabled={busy}>
                Notausgang: später (ans Ende der Kiste, Status bleibt)
              </button>
            ) : null}
          </div>
        </>
      ) : studio ? null : (
        <div className="zr-lc__empty">
          {stock
            ? "Kein Bündel geladen – Barcode oben eintippen. Im Live steht „Grab a bundle“."
            : "Die Kiste ist leer – keine vorbereiteten Bücher."}
        </div>
      )}

      <details className="zr-lc__settings" hidden={studio}>
        <summary>Warteschlange: ab welchem Upload-Tag?</summary>
        <div className="zr-lc__row">
          <input
            type="date"
            value={sinceInput || st?.since || ""}
            max={berlinDate()}
            onChange={(e) => setSinceInput(e.target.value)}
          />
          <button type="button" className="zr-lc__ghost" disabled={busy || !sinceInput} onClick={() => setSince(sinceInput)}>
            Übernehmen
          </button>
          <button
            type="button"
            className="zr-lc__ghost"
            disabled={busy}
            onClick={() => {
              setSinceInput("");
              setSince(null);
            }}
          >
            Alle vorbereiteten
          </button>
        </div>
        {st?.skipped ? (
          <div className="zr-lc__row">
            <span>{st.skipped} auf „später“ gestellt</span>
            <button type="button" className="zr-lc__ghost" disabled={busy} onClick={resetLater}>
              Reihenfolge zurücksetzen
            </button>
          </div>
        ) : null}
      </details>

      {msg ? <div className="zr-lc__msg">{msg}</div> : null}
      <LiveNavRow compact style={{ marginTop: 24, paddingTop: 12, borderTop: "1px solid #ddd" }} />
    </main>
  );
}

const CSS = `
.zr-lc { max-width: 560px; margin: 0 auto; padding: 16px; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #17161b; }
.zr-lc__head { display: flex; justify-content: space-between; align-items: center; font-weight: 900; font-size: 20px; margin-bottom: 6px; }
.zr-lc__ghost { border: 1px solid #ccc; background: #fff; border-radius: 10px; padding: 8px 12px; font: inherit; font-size: 15px; font-weight: 600; }
.zr-lc__queue { color: #555; font-size: 15px; margin-bottom: 14px; }
.zr-lc__book { display: flex; gap: 14px; align-items: center; margin-bottom: 14px; }
.zr-lc__book img { width: 96px; height: auto; border-radius: 6px; box-shadow: 0 2px 8px rgba(0,0,0,.2); background: #eee; }
.zr-lc__pages { display: inline-block; background: #17161b; color: #fff; font-weight: 900; font-size: 20px; border-radius: 8px; padding: 2px 10px; margin-bottom: 6px; }
.zr-lc__title { font-weight: 900; font-size: 22px; line-height: 1.15; }
.zr-lc__author { color: #555; font-size: 16px; }
.zr-lc__meta { color: #666; font-size: 14px; margin-top: 4px; }
.zr-lc__row { display: flex; gap: 10px; margin-top: 10px; flex-wrap: wrap; align-items: center; }
.zr-lc__row > .zr-lc__btn { flex: 1 1 0; }
.zr-lc__btn { min-height: 64px; border: 0; border-radius: 14px; background: #f46050; color: #fff; font: inherit; font-size: 20px; font-weight: 900; cursor: pointer; width: 100%; }
.zr-lc__btn--year { background: #2d6cdf; }
.zr-lc__btn.is-on { background: #17161b; }
.zr-lc__btn--trash { background: #a7190e; margin-top: 10px; }
.zr-lc__btn--plain { background: #ddd; color: #17161b; margin-top: 10px; }
.zr-lc__btn:disabled { opacity: .45; cursor: default; }
.zr-lc__preview { white-space: pre-line; background: #f5f2eb; border-radius: 12px; padding: 12px; font-size: 16px; line-height: 1.35; margin-top: 10px; }
.zr-lc__preview.is-empty { color: #888; font-style: italic; }
.zr-lc__decide { margin-top: 18px; border-top: 1px solid #eee; padding-top: 14px; }
.zr-lc__good { background: #f4fff0; border: 2px solid #3d7f2e; border-radius: 12px; padding: 12px; font-size: 15px; line-height: 1.4; }
.zr-lc__good a { display: inline-block; margin-top: 6px; font-weight: 800; color: #3d7f2e; }
.zr-lc__hint { text-align: center; margin-top: 6px; color: #777; font-size: 13px; }
.zr-lc__later { display: block; margin: 14px auto 0; background: none; border: 0; color: #777; text-decoration: underline; font: inherit; font-size: 14px; cursor: pointer; }
.zr-lc__roul { margin-top: 18px; border: 2px solid #e9b949; border-radius: 14px; padding: 12px; background: #fffaf0; }
.zr-lc__roulHead { font-weight: 900; font-size: 18px; }
.zr-lc__tabs { display: flex; gap: 6px; margin-top: 8px; }
.zr-lc__tabs button { flex: 1; min-height: 40px; border: 1px solid #ccc; background: #fff; border-radius: 10px; font: inherit; font-weight: 800; cursor: pointer; }
.zr-lc__tabs button.is-on { background: #17161b; color: #fff; border-color: #17161b; }
.zr-lc__field { display: grid; gap: 4px; font-size: 14px; font-weight: 700; flex: 1 1 120px; }
.zr-lc__field input, .zr-lc__field select { font: inherit; font-size: 16px; padding: 8px; border: 1px solid #ccc; border-radius: 10px; }
.zr-lc__chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.zr-lc__chips span { background: #232229; color: #fff; border-radius: 8px; padding: 4px 8px; font-weight: 700; font-size: 14px; }
.zr-lc__chips span.is-target { background: #e9b949; color: #17161b; }
.zr-lc__btn--roul { background: #d9412f; }
.zr-lc__mode { margin-bottom: 12px; }
.zr-lc__crop { border-top: 1px solid #c9d6f2; padding-top: 10px; display: grid; gap: 8px; }
.zr-lc__cropRow { display: flex; gap: 10px; align-items: flex-start; }
.zr-lc__cropImg { width: 42%; max-width: 180px; border-radius: 8px; box-shadow: 0 2px 8px rgba(0,0,0,.2); background: #fff; }
.zr-lc__cropBtns { flex: 1; display: grid; gap: 8px; }
.zr-lc__cropBtns .zr-lc__btn { margin-top: 0; }
.zr-lc__mod { background: #fff; border: 1px solid #d8dfee; border-radius: 10px; padding: 8px 10px; }
.zr-lc__mod ul { margin: 6px 0 0; padding-left: 18px; display: grid; gap: 5px; font-size: 14px; line-height: 1.35; }
.zr-lc__stock { padding: 12px; border: 2px solid #2f6fd9; border-radius: 12px; background: #f2f6ff; margin-bottom: 14px; display: grid; gap: 8px; }
.zr-lc__btn--read { background: #2f6fd9; flex: 1 1 140px; }
.zr-lc__btn--keep { background: #1f8a4c; margin-top: 10px; width: 100%; }
.zr-lc__read { margin-top: 14px; padding: 12px; border: 2px solid #2f6fd9; border-radius: 12px; background: #f2f6ff; }
.zr-lc__read select { font: inherit; font-size: 17px; padding: 10px; border-radius: 10px; border: 1px solid #bbb; }
.zr-lc__label { font-weight: 800; margin-bottom: 8px; }
.zr-lc__prev { flex: 1 1 140px; align-self: end; padding-bottom: 10px; font-size: 17px; }
.zr-lc__prev b { font-size: 22px; letter-spacing: .03em; }
.zr-lc__err { color: #a7190e; font-size: 14px; }
.zr-lc__code { position: sticky; top: 0; z-index: 3; background: #1f8a4c; color: #fff; padding: 10px 14px; border-radius: 12px; margin-bottom: 10px; font-size: 16px; }
.zr-lc__code b { font-size: 30px; letter-spacing: .04em; margin-left: 6px; }
.zr-lc__code small { display: block; opacity: .85; }
.zr-lc__ai { margin-top: 10px; padding-top: 10px; border-top: 1px dashed #bbb; }
.zr-lc__aiVerdict { font-size: 20px; font-weight: 800; margin: 4px 0; }
.zr-lc__aiWhy { margin: 4px 0 8px 18px; padding: 0; }
.zr-lc__acWrap { position: relative; }
.zr-lc__ac { position: absolute; z-index: 20; left: 0; right: 0; top: 100%; background: #fff; border: 1px solid #bbb; border-radius: 10px; box-shadow: 0 6px 18px rgba(0,0,0,.15); max-height: 280px; overflow: auto; }
.zr-lc__ac button { display: block; width: 100%; text-align: left; font: inherit; padding: 9px 12px; border: 0; border-bottom: 1px solid #eee; background: none; cursor: pointer; }
.zr-lc__ac button:hover { background: #f1f5ff; }
.zr-lc__acOk { color: #1f8a4c; font-weight: 700; font-size: 12px; margin-left: 6px; }
.zr-lc__acNew { color: #b06d00; font-weight: 700; font-size: 12px; margin-left: 6px; }
.zr-lc__fin { background: #eaf6ee; border: 2px solid #1f8a4c; border-radius: 12px; padding: 10px 12px; margin-bottom: 10px; }
.zr-lc__en { margin: 8px 0; }
.zr-lc__enShow { display: block; width: 100%; text-align: left; font: inherit; font-weight: 700; font-size: 17px; padding: 10px 12px; border-radius: 10px; border: 1px dashed #888; background: #fff; cursor: pointer; }
.zr-lc__enShow span { opacity: .6; font-weight: 400; margin-left: 6px; }
.zr-lc__enInput { width: 100%; box-sizing: border-box; font: inherit; font-size: 17px; padding: 10px 12px; border-radius: 10px; border: 2px solid #2b6cb0; margin-bottom: 6px; }
.zr-lc__fin select { font: inherit; padding: 8px; border-radius: 8px; border: 1px solid #bbb; }
.zr-lc__btn--fire { background: #e9b949; color: #17161b; flex: 1 1 160px; align-self: end; }
.zr-lc__empty { color: #666; padding: 30px 0; text-align: center; }
.zr-lc__settings { margin-top: 22px; color: #555; }
.zr-lc__settings summary { cursor: pointer; font-weight: 700; }
.zr-lc__settings input { font: inherit; padding: 8px; border: 1px solid #ccc; border-radius: 10px; }
.zr-lc__msg { margin-top: 14px; background: #a7190e; color: #fff; border-radius: 10px; padding: 10px 12px; }
`;

import React, { useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import BookForm from "../components/BookFormSwitcher";
import BookFormStagingPwa from "../components/BookFormStagingPwa";
import HomeLiveBlock from "../components/HomeLiveBlock";
import LastRegisteredPanel from "../components/LastRegisteredPanel";
import { notifyActivityChanged } from "../components/ActivitiesToday";
import { copyBookCover } from "../api/books";

// Felder, die zum alten Exemplar bzw. zur alten Lesung gehören und beim
// "Als neuen Eintrag registrieren" NICHT übernommen werden.
const TEMPLATE_DROP_KEYS = [
  "id", "_id", "barcode", "BMarkb", "BMark", "code",
  "reading_status", "reading_status_updated_at", "registered_at", "added_at", "wishlisted_at",
  "received_at", "top_book", "top_book_set_at", "topbook_set_at", "home_featured_slot",
  "highlight_status", "request_id", "client_job_id", "phys_code", "comment",
  "updated_at", "reviewed_at", "enriched_at", "created_at", "imported_at",
];

function templateToInitialBook(book) {
  const b = { ...(book || {}) };
  for (const k of TEMPLATE_DROP_KEYS) delete b[k];
  return b;
}

const STATUS_LABEL = {
  finished: "gelesen",
  abandoned: "abgebrochen",
  lost: "verloren",
  in_stock: "im Lager",
  in_progress: "in Arbeit",
  wishlist: "Wunschliste",
};

function isStandalonePwa() {
  return (
    window.matchMedia?.("(display-mode: standalone)")?.matches ||
    window.navigator.standalone === true
  );
}

// Touch screen + narrow viewport = phone. Desktop/laptop keeps the desktop form.
function isPhone() {
  return !!window.matchMedia?.("(pointer: coarse) and (max-width: 820px)")?.matches;
}

export default function RegisterPage(props) {
  const [lastRegisteredBook, setLastRegisteredBook] = useState(null);
  const [wishlist, setWishlist] = useState(false);
  const location = useLocation();
  const navigate = useNavigate();
  // Vorlage: vorhandenes Buch (z. B. gelesen), dessen Daten für einen NEUEN Eintrag
  // übernommen werden – kommt aus der Bücherliste (↻) oder aus der Trefferliste des Formulars.
  const [template, setTemplate] = useState(() => location.state?.template || null);
  const [templateNote, setTemplateNote] = useState("");
  // coming from "Offene Vorgänge" -> pre-filled form; on success the Vorgang
  // is closed by the server (followup_attempt_ids)
  const followup = location.state?.followup || null;

  // Phone form on phones (Safari or home-screen app), staging and prod.
  const usePwaForm = isStandalonePwa() || isPhone();

  function handleSuccess(result) {
    if (followup) navigate(location.pathname, { replace: true, state: null });
    if (template) {
      const sourceId = template.id || template._id;
      const newId = result?.saved?.id || result?.saved?._id;
      const title = template.title_display || "Buch";
      setTemplate(null);
      navigate(location.pathname, { replace: true, state: null });
      if (sourceId && newId) {
        copyBookCover(sourceId, newId)
          .then(() => setTemplateNote(`Neuer Eintrag aus „${title}“ angelegt – Cover übernommen ✔`))
          .catch((e) =>
            setTemplateNote(
              e?.code === "source_cover_missing"
                ? `Neuer Eintrag aus „${title}“ angelegt (die Vorlage hatte kein Cover).`
                : `Neuer Eintrag aus „${title}“ angelegt, aber das Cover konnte nicht kopiert werden: ${e?.message || e}`
            )
          );
      }
    }
    props.onSuccess?.(result);
    notifyActivityChanged();
    setLastRegisteredBook(result?.saved?.book || result?.saved || null);
    setWishlist(false);
  }

  // Wishlist entries have no barcode (you don't have the book yet) — override
  // both the reading status and barcode assignment for this submission only.
  const baseProps = followup
    ? {
        ...props,
        initialBook: followup.prefill,
        extraPayload: { followup_attempt_ids: followup.ids },
      }
    : template
      ? {
          ...props,
          initialBook: templateToInitialBook(template),
          // immer neuer Datensatz: Schutz gegen Doppelanlage (Lager/Wunschliste) überspringen
          extraPayload: { force_new_entry: true },
        }
      : props;
  const applyTemplate = (book) => {
    setTemplateNote("");
    setTemplate(book || null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const formKey = template ? `tpl-${template.id || template._id}` : followup ? "followup" : "new";
  // iPhone-Erfassung (PWA): Buch kommt ins Lager – ohne Barcode, Status in_stock.
  // Barcode und Maße werden später am Desktop vergeben.
  const formProps = wishlist
    ? { ...baseProps, createReadingStatus: "wishlist", assignBarcode: false }
    : usePwaForm
      ? { ...baseProps, createReadingStatus: "in_stock", assignBarcode: false }
      : baseProps;

  return (
    <>
      {followup ? (
        <div
          style={{
            border: "3px solid #b91c1c",
            background: "#fef2f2",
            padding: "10px 14px",
            marginBottom: 12,
            fontSize: 17,
          }}
        >
          <strong>Offener Vorgang: {followup.title}</strong>
          <div>Damals abgelehnt: {followup.reason}</div>
          <div>
            Formular ist mit den damaligen Angaben vorausgefüllt. Bitte prüfen (v. a. den Grund oben) und speichern –
            danach ist der Vorgang automatisch erledigt.
          </div>
        </div>
      ) : null}
      {template && !followup ? (
        <div
          style={{
            border: "3px solid #1565c0",
            background: "#eef4fd",
            padding: "10px 14px",
            marginBottom: 12,
            fontSize: 17,
            display: "flex",
            gap: 12,
            alignItems: "center",
            flexWrap: "wrap",
          }}
        >
          <div style={{ flex: 1, minWidth: 240 }}>
            <strong>
              Vorlage: {template.title_display || "ohne Titel"}
              {template.author_name_display || template.name_display ? ` – ${template.author_name_display || template.name_display}` : ""}
            </strong>
            <div>
              Alle Daten sind übernommen{template.reading_status ? ` (bisher: ${STATUS_LABEL[template.reading_status] || template.reading_status})` : ""}.
              Beim Speichern entsteht ein <strong>neuer Eintrag</strong>, das Cover wird mitkopiert. Das alte Buch bleibt unverändert.
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              setTemplate(null);
              navigate(location.pathname, { replace: true, state: null });
            }}
            style={{ padding: "8px 12px", border: "3px solid #1565c0", background: "#fff", fontWeight: 800, cursor: "pointer" }}
          >
            Vorlage verwerfen
          </button>
        </div>
      ) : null}
      {templateNote ? (
        <div style={{ border: "3px solid #2e7d32", background: "#f1f8f1", padding: "8px 14px", marginBottom: 12, fontWeight: 700 }}>
          {templateNote}
        </div>
      ) : null}
      <label style={{ display: "flex", gap: 10, alignItems: "center", marginBottom: 12 }}>
        <input
          type="checkbox"
          checked={wishlist}
          onChange={(e) => setWishlist(e.target.checked)}
        />
        <span>Wishlist (kein Barcode – Buch noch nicht im Bestand)</span>
      </label>

      {usePwaForm ? (
        <BookFormStagingPwa key={formKey} {...formProps} onSuccess={handleSuccess} />
      ) : (
        <BookForm key={formKey} {...formProps} onSuccess={handleSuccess} onUseTemplate={applyTemplate} />
      )}

      <LastRegisteredPanel
        book={lastRegisteredBook}
        onUpdated={setLastRegisteredBook}
      />

      <HomeLiveBlock />
    </>
  );
}
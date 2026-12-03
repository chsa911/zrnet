-- Protokoll des automatischen Wikidata-Abgleichs für neue Autoren
-- (backend/jobs/enrichNewAuthors.js).
--
-- Pro Autor eine Zeile mit dem letzten Ergebnis:
--   status = uebernommen          Daten wurden eingetragen (sicherer Treffer)
--            wahrscheinlich       Vorschlag, bitte prüfen (suggested_qid)
--            mehrdeutig | kein_schriftsteller | kein_treffer | dublette | fehler
--
-- Offene Fälle ansehen:
--   SELECT a.name_display, c.status, c.suggested_qid, c.candidates, c.note, c.checked_at
--   FROM author_wikidata_checks c JOIN authors a ON a.id = c.author_id
--   WHERE c.status <> 'uebernommen' ORDER BY c.checked_at DESC;
--
-- Mehrfach ausführbar.

BEGIN;

CREATE TABLE IF NOT EXISTS public.author_wikidata_checks (
  author_id     uuid PRIMARY KEY REFERENCES public.authors(id) ON DELETE CASCADE,
  checked_at    timestamptz NOT NULL DEFAULT now(),
  status        text NOT NULL,
  suggested_qid text NULL CHECK (suggested_qid IS NULL OR suggested_qid ~ '^Q[0-9]+$'),
  candidates    text[] NOT NULL DEFAULT '{}',
  note          text NULL
);

CREATE INDEX IF NOT EXISTS idx_author_wikidata_checks_open
  ON public.author_wikidata_checks (checked_at DESC) WHERE status <> 'uebernommen';

GRANT SELECT, INSERT, UPDATE ON public.author_wikidata_checks TO rxlog_app;

COMMIT;

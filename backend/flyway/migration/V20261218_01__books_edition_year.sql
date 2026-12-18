-- "Ausgabe von": Jahr der vorliegenden Ausgabe (laut Impressum bzw. ISBN-Lookup:
-- DNB dc:date, Google publishedDate, Open Library publish_date).
-- Bewusst getrennt von year_first_published (Erstveröffentlichung des Werks):
-- z. B. Karl May "Verschollen" – Erstveröffentlichung 19. Jh., Ausgabe 1980er.
-- Wird beim Upload (iPhone) und bei der Registrierung (Desktop) erfasst und in der
-- Live-Ansicht (/live) gezeigt.
--
-- Mehrfach ausführbar.

BEGIN;

ALTER TABLE public.books ADD COLUMN IF NOT EXISTS edition_year integer NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'books_edition_year_reasonable') THEN
    ALTER TABLE public.books ADD CONSTRAINT books_edition_year_reasonable
      CHECK (edition_year IS NULL OR (edition_year >= 1450 AND edition_year <= 3000));
  END IF;
END $$;

COMMENT ON COLUMN public.books.edition_year IS 'Ausgabe von: Jahr der vorliegenden Ausgabe (nicht Erstveröffentlichung)';

GRANT UPDATE (edition_year) ON public.books TO rxlog_app;

COMMIT;

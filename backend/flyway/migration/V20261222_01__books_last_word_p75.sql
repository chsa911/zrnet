-- books.last_word_p75: letztes Wort auf Seite 75 (ganzes Wort), zusätzlich zu
-- books.last_word (letztes Wort im ganzen Buch). Wird bei der Registrierung auf der
-- ersten Formularseite erfasst; NULL = nicht erfasst oder keine Seite 75.
-- Geht nicht in die Buch-Nummer (phys_code) ein.
--
-- VOR dem Deploy einspielen. Mehrfach ausführbar.

BEGIN;

ALTER TABLE public.books ADD COLUMN IF NOT EXISTS last_word_p75 text NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'books_last_word_p75_length') THEN
    ALTER TABLE public.books ADD CONSTRAINT books_last_word_p75_length
      CHECK (last_word_p75 IS NULL OR length(last_word_p75) BETWEEN 1 AND 100);
  END IF;
END $$;

COMMENT ON COLUMN public.books.last_word_p75 IS 'Letztes Wort auf Seite 75';

GRANT UPDATE (last_word_p75) ON public.books TO rxlog_app;

COMMIT;

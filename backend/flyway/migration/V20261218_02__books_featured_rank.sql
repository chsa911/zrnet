-- books.featured_rank: optionale Rangfolge der hervorgehobenen Bücher eines Autors
-- (1 = wichtigstes). Wird von GET /api/public/books/most-read-authors
-- (routes/publicBooks.js) und der Autoren-Statistik (routes/publicAuthors.js) zum
-- Sortieren gelesen; NULL = kein Rang (fällt auf top_book / Lesestatus zurück).
--
-- Die Spalte wurde im Code benutzt, aber nie per Migration angelegt
-- (Fehler 42703 "column b.featured_rank does not exist", Dez. 2026).
-- Am 18.12.2026 von Hand per DBeaver angelegt; diese Migration hält das fest.
--
-- Mehrfach ausführbar.

BEGIN;

ALTER TABLE public.books ADD COLUMN IF NOT EXISTS featured_rank integer NULL;

COMMENT ON COLUMN public.books.featured_rank IS 'Rang des Buchs unter den hervorgehobenen Büchern seines Autors (1 = zuerst), NULL = kein Rang';

COMMIT;

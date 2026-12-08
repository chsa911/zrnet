-- Autoren mit DNB-Klammerzusatz im Namen bereinigen
-- z.B. "John Terry. [Fotos: Charles Best"  ->  "John Terry"
--
-- Ursache: authorsFromResponsibility() (backend/services/isbnSources.js) hat die
-- Verfasserangabe "John Terry. [Fotos: Charles Best]" komplett als Namen übernommen.
-- Ist im Code behoben; dieses Skript repariert die schon angelegten Datensätze.
--
-- Ablauf: Teil 1 (nur lesend) ausführen und prüfen. Dann Teil 2 als Ganzes ausführen.
-- Gibt es den bereinigten Namen schon als Autor, wird zusammengeführt,
-- sonst wird der Datensatz umbenannt.

CREATE OR REPLACE FUNCTION pg_temp.klammer_weg(t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT nullif(regexp_replace(regexp_replace(coalesce(t, ''), '\s*\[.*$', ''), '[\s.;:,]+$', ''), '')
$$;

DROP TABLE IF EXISTS pg_temp.klammer_faelle;
CREATE TEMP TABLE klammer_faelle AS
SELECT a.id                                  AS bad_id,
       a.name_display                        AS vorher,
       pg_temp.klammer_weg(a.name_display)   AS nachher,
       (SELECT k.id FROM public.authors k
         WHERE k.id <> a.id
           AND k.name_display NOT LIKE '%[%'
           AND (lower(k.name_display) = lower(pg_temp.klammer_weg(a.name_display))
             OR lower(k.name)         = lower(pg_temp.klammer_weg(a.name_display)))
         ORDER BY (SELECT count(*) FROM public.books b WHERE b.author_id = k.id) DESC, k.created_at
         LIMIT 1)                            AS keep_id,
       (SELECT count(*) FROM public.books b WHERE b.author_id = a.id)        AS buecher,
       (SELECT count(*) FROM public.book_authors ba WHERE ba.author_id = a.id) AS book_authors
FROM public.authors a
WHERE (a.name_display LIKE '%[%' OR a.name LIKE '%[%' OR a.first_name LIKE '%[%' OR a.last_name LIKE '%[%')
  AND pg_temp.klammer_weg(a.name_display) IS NOT NULL;

/* ---------------------------------------------------------------- */
/* Teil 1: Vorschau (ändert nichts)                                  */
/* ---------------------------------------------------------------- */
SELECT f.vorher, f.nachher,
       CASE WHEN f.keep_id IS NULL THEN 'umbenennen' ELSE 'zusammenführen mit vorhandenem Autor' END AS aktion,
       k.name_display AS vorhandener_autor, f.buecher, f.book_authors, f.bad_id, f.keep_id
FROM klammer_faelle f
LEFT JOIN public.authors k ON k.id = f.keep_id
ORDER BY f.vorher;

/* ---------------------------------------------------------------- */
/* Teil 2: Bereinigen                                                */
/* ---------------------------------------------------------------- */
BEGIN;

-- Protokoll
INSERT INTO public.authors_namen_bereinigung_log (author_id, vorher, aktion)
SELECT a.id, to_jsonb(a),
       CASE WHEN f.keep_id IS NULL THEN 'klammerzusatz entfernt'
            ELSE 'zusammengeführt mit ' || f.keep_id END
FROM klammer_faelle f JOIN public.authors a ON a.id = f.bad_id;

-- a) Zusammenführen: Bücher umhängen, dann Dublette löschen
UPDATE public.books b
   SET author_id = f.keep_id
  FROM klammer_faelle f
 WHERE f.keep_id IS NOT NULL AND b.author_id = f.bad_id;

INSERT INTO public.book_authors (book_id, author_id, sort_order)
SELECT ba.book_id, f.keep_id, ba.sort_order
  FROM public.book_authors ba
  JOIN klammer_faelle f ON f.bad_id = ba.author_id AND f.keep_id IS NOT NULL
ON CONFLICT (book_id, author_id) DO NOTHING;

INSERT INTO public.authors_merge_log (drop_id, keep_id, drop_row, keep_row_before)
SELECT f.bad_id, f.keep_id, to_jsonb(d), to_jsonb(k)
  FROM klammer_faelle f
  JOIN public.authors d ON d.id = f.bad_id
  JOIN public.authors k ON k.id = f.keep_id;

DELETE FROM public.authors a       -- book_authors-Zeilen fallen per ON DELETE CASCADE weg
 USING klammer_faelle f
 WHERE f.keep_id IS NOT NULL AND a.id = f.bad_id;

-- b) Umbenennen, wenn es den Namen noch nicht gibt
UPDATE public.authors a
   SET name         = lower(f.nachher),
       name_display = f.nachher,
       first_name   = nullif(regexp_replace(f.nachher, '\s+\S+$', ''), f.nachher),
       last_name    = regexp_replace(f.nachher, '^.*\s', ''),
       needs_review = true
  FROM klammer_faelle f
 WHERE f.keep_id IS NULL AND a.id = f.bad_id;

-- Kontrolle: sollte leer sein
SELECT id, name_display FROM public.authors
 WHERE name_display LIKE '%[%' OR name LIKE '%[%' OR first_name LIKE '%[%' OR last_name LIKE '%[%';

COMMIT;

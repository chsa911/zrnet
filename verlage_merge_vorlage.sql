-- =====================================================================
-- Doppelte Verlage zusammenführen – wiederverwendbare Vorlage
-- Laut Schema verweist nur books.publisher_id auf publishers.
-- (Kontrolle: letzte Abfrage in verlage_duplikate_finden.sql)
--
-- ABLAUF:
--   1. verlage_duplikate_finden.sql laufen lassen, Treffer prüfen.
--   2. Echte Dubletten unten in merge_map eintragen (alt -> behalten).
--   3. Skript laufen lassen (endet mit ROLLBACK = Probelauf).
--   4. Passt alles: ROLLBACK durch COMMIT ersetzen.
--      psql "$(grep ^DATABASE_URL= .env | cut -d= -f2-)" -v ON_ERROR_STOP=1 -f verlage_merge_vorlage.sql
-- =====================================================================

BEGIN;

CREATE TEMP TABLE merge_map (drop_id uuid PRIMARY KEY, keep_id uuid NOT NULL) ON COMMIT DROP;

INSERT INTO merge_map (drop_id, keep_id) VALUES
  -- ('ALTE-ID'::uuid, 'BEHALTENE-ID'::uuid),  -- Name alt -> Name behalten
  ('00000000-0000-0000-0000-000000000000'::uuid, '00000000-0000-0000-0000-000000000001'::uuid)
;

-- ---- Sicherheitsprüfungen -------------------------------------------
DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n FROM merge_map m
   WHERE NOT EXISTS (SELECT 1 FROM publishers WHERE id = m.drop_id)
      OR NOT EXISTS (SELECT 1 FROM publishers WHERE id = m.keep_id);
  IF n > 0 THEN RAISE EXCEPTION '% IDs existieren nicht (mehr) – schon gelaufen oder Liste veraltet', n; END IF;

  SELECT count(*) INTO n FROM merge_map
   WHERE drop_id = keep_id OR keep_id IN (SELECT drop_id FROM merge_map);
  IF n > 0 THEN RAISE EXCEPTION '% Einträge sind gleichzeitig behalten und zu löschen', n; END IF;

  -- zwei verschiedene Kürzel: vermutlich zwei echte Verlage
  SELECT count(*) INTO n FROM merge_map m
    JOIN publishers d ON d.id = m.drop_id JOIN publishers k ON k.id = m.keep_id
   WHERE d.abbr IS NOT NULL AND k.abbr IS NOT NULL
     AND regexp_replace(lower(d.abbr), '[^a-z0-9]+', '', 'g') <> regexp_replace(lower(k.abbr), '[^a-z0-9]+', '', 'g');
  IF n > 0 THEN RAISE EXCEPTION '% Paare haben unterschiedliche Kürzel – bitte prüfen', n; END IF;
END $$;

-- ---- Sicherung -------------------------------------------------------
CREATE TABLE IF NOT EXISTS publishers_merge_log (
  drop_id uuid, keep_id uuid, drop_row jsonb, keep_row_before jsonb,
  merged_at timestamptz DEFAULT now()
);
INSERT INTO publishers_merge_log (drop_id, keep_id, drop_row, keep_row_before)
SELECT m.drop_id, m.keep_id, to_jsonb(d), to_jsonb(k)
FROM merge_map m JOIN publishers d ON d.id = m.drop_id JOIN publishers k ON k.id = m.keep_id;

CREATE TABLE IF NOT EXISTS books_publisher_merge_log (
  book_id uuid, old_publisher_id uuid, new_publisher_id uuid,
  merged_at timestamptz DEFAULT now()
);
INSERT INTO books_publisher_merge_log (book_id, old_publisher_id, new_publisher_id)
SELECT b.id, m.drop_id, m.keep_id FROM books b JOIN merge_map m ON m.drop_id = b.publisher_id;

-- ---- Leere Felder ergänzen (Kürzel ist eindeutig: erst beim alten freigeben)
CREATE TEMP TABLE abbr_move ON COMMIT DROP AS
SELECT m.keep_id,
       (array_agg(d.abbr)         FILTER (WHERE d.abbr IS NOT NULL))[1]         AS abbr,
       (array_agg(d.name_display) FILTER (WHERE d.name_display IS NOT NULL))[1] AS name_display
FROM merge_map m JOIN publishers d ON d.id = m.drop_id
GROUP BY m.keep_id;

UPDATE publishers SET abbr = NULL WHERE id IN (SELECT drop_id FROM merge_map) AND abbr IS NOT NULL;

UPDATE publishers k SET
  abbr         = coalesce(k.abbr, a.abbr),
  name_display = coalesce(k.name_display, a.name_display)
FROM abbr_move a WHERE k.id = a.keep_id;

-- ---- Bücher umhängen, alte Einträge löschen --------------------------
UPDATE books b SET publisher_id = m.keep_id
FROM merge_map m WHERE b.publisher_id = m.drop_id;

DELETE FROM publishers p USING merge_map m WHERE p.id = m.drop_id;

-- ---- Ergebnis ----------------------------------------------------------
SELECT coalesce(p.name_display, p.name) AS verlag, p.abbr, count(b.id) AS buecher_jetzt
FROM (SELECT DISTINCT keep_id FROM merge_map) k
JOIN publishers p ON p.id = k.keep_id
LEFT JOIN books b ON b.publisher_id = p.id
GROUP BY 1, 2 ORDER BY 3 DESC;

SELECT 'Verlage gelöscht' AS was, count(*) AS anzahl FROM merge_map
UNION ALL
SELECT 'Bücher umgehängt', count(*) FROM books_publisher_merge_log WHERE merged_at = now()
UNION ALL
SELECT 'verbleibende Verweise auf gelöschte IDs', count(*) FROM books b JOIN merge_map m ON m.drop_id = b.publisher_id
UNION ALL
SELECT 'Verlage gesamt jetzt', count(*) FROM publishers;

-- Probelauf: nichts wird gespeichert. Für den echten Lauf durch COMMIT; ersetzen.
ROLLBACK;

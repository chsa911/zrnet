-- =====================================================================
-- Doppelte Autoren zusammenführen – wiederverwendbare Vorlage
-- Passt zum aktuellen Schema (inkl. wikidata_id, pseudonym_of, author_kind).
--
-- ABLAUF:
--   1. autoren_duplikate_finden.sql laufen lassen, Treffer prüfen.
--   2. Die echten Dubletten unten in merge_map eintragen (alt -> behalten).
--      Behalten: in der Regel der Eintrag mit mehr Büchern / vollständigeren Daten.
--   3. Skript laufen lassen. Es endet mit ROLLBACK = Probelauf.
--   4. Wenn die Ausgabe passt: letzte Zeile ROLLBACK durch COMMIT ersetzen.
--
-- Was passiert pro Paar:
--   - leere Felder beim behaltenen Autor werden aus dem alten ergänzt
--     (inkl. der eindeutigen Felder abbr und wikidata_id)
--   - books.author_id, book_authors, bestseller_entries, author_genre_rules
--     und authors.pseudonym_of werden auf den behaltenen Autor umgehängt
--   - der alte Autor wird gelöscht
--   - Sicherung als JSON in authors_merge_log / authors_merge_links_log
--     (bleibt bei jedem Lauf erhalten, egal wie sich die Tabelle authors ändert)
--
-- Abbruch mit Fehlermeldung, wenn
--   - eine ID nicht (mehr) existiert (Liste veraltet / schon gelaufen)
--   - ein Eintrag gleichzeitig behalten und gelöscht werden soll
--   - einer der beiden ein Pseudonym des anderen ist (das ist KEINE Dublette)
--   - beide unterschiedliche Wikidata-IDs haben (= vermutlich zwei Personen)
-- =====================================================================

BEGIN;

CREATE TEMP TABLE merge_map (drop_id uuid PRIMARY KEY, keep_id uuid NOT NULL) ON COMMIT DROP;

INSERT INTO merge_map (drop_id, keep_id) VALUES
  -- ('ALTE-ID'::uuid, 'BEHALTENE-ID'::uuid),  -- Name alt -> Name behalten
  ('00000000-0000-0000-0000-000000000000'::uuid, '00000000-0000-0000-0000-000000000001'::uuid)
;

-- ---- Sicherheitsprüfungen -------------------------------------------
DO $$
DECLARE n int; info text;
BEGIN
  SELECT count(*) INTO n FROM merge_map m
   WHERE NOT EXISTS (SELECT 1 FROM authors WHERE id = m.drop_id)
      OR NOT EXISTS (SELECT 1 FROM authors WHERE id = m.keep_id);
  IF n > 0 THEN RAISE EXCEPTION '% IDs existieren nicht (mehr) – schon gelaufen oder Liste veraltet', n; END IF;

  SELECT count(*) INTO n FROM merge_map
   WHERE drop_id = keep_id OR keep_id IN (SELECT drop_id FROM merge_map);
  IF n > 0 THEN RAISE EXCEPTION '% Einträge sind gleichzeitig behalten und zu löschen', n; END IF;

  SELECT count(*), string_agg(coalesce(d.name_display, d.name) || ' / ' || coalesce(k.name_display, k.name), '; ')
    INTO n, info
  FROM merge_map m JOIN authors d ON d.id = m.drop_id JOIN authors k ON k.id = m.keep_id
  WHERE d.pseudonym_of = k.id OR k.pseudonym_of = d.id;
  IF n > 0 THEN RAISE EXCEPTION 'Pseudonym-Paare sind keine Dubletten: %', info; END IF;

  SELECT count(*), string_agg(coalesce(d.name_display, d.name) || ' ' || d.wikidata_id || ' / ' || k.wikidata_id, '; ')
    INTO n, info
  FROM merge_map m JOIN authors d ON d.id = m.drop_id JOIN authors k ON k.id = m.keep_id
  WHERE d.wikidata_id IS NOT NULL AND k.wikidata_id IS NOT NULL AND d.wikidata_id <> k.wikidata_id;
  IF n > 0 THEN RAISE EXCEPTION 'Unterschiedliche Wikidata-IDs (zwei Personen?): %', info; END IF;

  -- nur Hinweis, kein Abbruch
  FOR info IN
    SELECT coalesce(d.name_display, d.name) || ' (' || d.author_kind || ') -> '
        || coalesce(k.name_display, k.name) || ' (' || k.author_kind || ')'
    FROM merge_map m JOIN authors d ON d.id = m.drop_id JOIN authors k ON k.id = m.keep_id
    WHERE d.author_kind <> k.author_kind
  LOOP
    RAISE NOTICE 'Unterschiedliche Art: %', info;
  END LOOP;
END $$;

-- ---- Sicherung -------------------------------------------------------
CREATE TABLE IF NOT EXISTS authors_merge_log (
  drop_id uuid, keep_id uuid, drop_row jsonb, keep_row_before jsonb,
  merged_at timestamptz DEFAULT now()
);
INSERT INTO authors_merge_log (drop_id, keep_id, drop_row, keep_row_before)
SELECT m.drop_id, m.keep_id, to_jsonb(d), to_jsonb(k)
FROM merge_map m JOIN authors d ON d.id = m.drop_id JOIN authors k ON k.id = m.keep_id;

CREATE TABLE IF NOT EXISTS authors_merge_links_log (
  tabelle text, row_key text, old_author_id uuid, new_author_id uuid,
  merged_at timestamptz DEFAULT now()
);
INSERT INTO authors_merge_links_log (tabelle, row_key, old_author_id, new_author_id)
  SELECT 'books', b.id::text, m.drop_id, m.keep_id FROM books b JOIN merge_map m ON m.drop_id = b.author_id
  UNION ALL
  SELECT 'book_authors', x.book_id::text, m.drop_id, m.keep_id FROM book_authors x JOIN merge_map m ON m.drop_id = x.author_id
  UNION ALL
  SELECT 'bestseller_entries', e.id::text, m.drop_id, m.keep_id FROM bestseller_entries e JOIN merge_map m ON m.drop_id = e.author_id
  UNION ALL
  SELECT 'authors.pseudonym_of', a.id::text, m.drop_id, m.keep_id FROM authors a JOIN merge_map m ON m.drop_id = a.pseudonym_of;

-- ---- 1. Leere Felder beim behaltenen Autor ergänzen -------------------
-- Eindeutige Felder (abbr, wikidata_id): erst merken, beim alten freigeben, dann setzen
CREATE TEMP TABLE unique_move ON COMMIT DROP AS
SELECT m.keep_id,
       (array_agg(d.abbr        ORDER BY d.created_at) FILTER (WHERE d.abbr IS NOT NULL))[1]        AS abbr,
       (array_agg(d.wikidata_id ORDER BY d.created_at) FILTER (WHERE d.wikidata_id IS NOT NULL))[1] AS wikidata_id
FROM merge_map m JOIN authors d ON d.id = m.drop_id
GROUP BY m.keep_id;

UPDATE authors SET abbr = NULL, wikidata_id = NULL
WHERE id IN (SELECT drop_id FROM merge_map) AND (abbr IS NOT NULL OR wikidata_id IS NOT NULL);

UPDATE authors k SET
  birth_date               = coalesce(k.birth_date,               s.birth_date),
  death_date               = coalesce(k.death_date,               s.death_date),
  author_nationality       = coalesce(k.author_nationality,       s.author_nationality),
  male_female              = coalesce(k.male_female,              s.male_female),
  place_of_birth           = coalesce(k.place_of_birth,           s.place_of_birth),
  published_titles         = coalesce(k.published_titles,         s.published_titles),
  number_of_millionsellers = coalesce(k.number_of_millionsellers, s.number_of_millionsellers),
  full_name                = coalesce(k.full_name,                s.full_name),
  namenszusatz             = coalesce(k.namenszusatz,             s.namenszusatz),
  title                    = coalesce(k.title,                    s.title),
  name_particle            = coalesce(k.name_particle,            s.name_particle),
  pseudonym_of             = coalesce(k.pseudonym_of,             s.pseudonym_of),
  abbr                     = coalesce(k.abbr,                     u.abbr),
  wikidata_id              = coalesce(k.wikidata_id,              u.wikidata_id)
FROM (
  SELECT m.keep_id,
         (array_agg(d.birth_date)               FILTER (WHERE d.birth_date IS NOT NULL))[1]               birth_date,
         (array_agg(d.death_date)               FILTER (WHERE d.death_date IS NOT NULL))[1]               death_date,
         (array_agg(d.author_nationality)       FILTER (WHERE d.author_nationality IS NOT NULL))[1]       author_nationality,
         (array_agg(d.male_female)              FILTER (WHERE d.male_female IS NOT NULL))[1]              male_female,
         (array_agg(d.place_of_birth)           FILTER (WHERE d.place_of_birth IS NOT NULL))[1]           place_of_birth,
         (array_agg(d.published_titles)         FILTER (WHERE d.published_titles IS NOT NULL))[1]         published_titles,
         (array_agg(d.number_of_millionsellers) FILTER (WHERE d.number_of_millionsellers IS NOT NULL))[1] number_of_millionsellers,
         (array_agg(d.full_name)                FILTER (WHERE d.full_name IS NOT NULL))[1]                full_name,
         (array_agg(d.namenszusatz)             FILTER (WHERE d.namenszusatz IS NOT NULL))[1]             namenszusatz,
         (array_agg(d.title)                    FILTER (WHERE d.title IS NOT NULL))[1]                    title,
         (array_agg(d.name_particle)            FILTER (WHERE d.name_particle IS NOT NULL))[1]            name_particle,
         (array_agg(d.pseudonym_of)             FILTER (WHERE d.pseudonym_of IS NOT NULL))[1]             pseudonym_of
  FROM merge_map m JOIN authors d ON d.id = m.drop_id
  GROUP BY m.keep_id
) s
JOIN unique_move u ON u.keep_id = s.keep_id
WHERE k.id = s.keep_id;

-- ---- 2. Verknüpfungen umhängen --------------------------------------
UPDATE books b SET author_id = m.keep_id
FROM merge_map m WHERE b.author_id = m.drop_id;

INSERT INTO book_authors (book_id, author_id, sort_order)
SELECT x.book_id, m.keep_id, x.sort_order
FROM book_authors x JOIN merge_map m ON m.drop_id = x.author_id
ON CONFLICT (book_id, author_id) DO NOTHING;
DELETE FROM book_authors x USING merge_map m WHERE x.author_id = m.drop_id;

UPDATE bestseller_entries e SET author_id = m.keep_id
FROM merge_map m WHERE e.author_id = m.drop_id;

INSERT INTO author_genre_rules (author_id, genre_id, confidence, source, created_at)
SELECT DISTINCT ON (m.keep_id) m.keep_id, r.genre_id, r.confidence, r.source, r.created_at
FROM author_genre_rules r JOIN merge_map m ON m.drop_id = r.author_id
ORDER BY m.keep_id, r.confidence DESC NULLS LAST
ON CONFLICT (author_id) DO NOTHING;
-- (die alten Regeln verschwinden beim Löschen per CASCADE)

-- Pseudonym-Verweise auf den alten Eintrag -> behaltener Eintrag (nie auf sich selbst)
UPDATE authors a
SET pseudonym_of = CASE WHEN a.id = m.keep_id THEN NULL ELSE m.keep_id END
FROM merge_map m WHERE a.pseudonym_of = m.drop_id;

DELETE FROM author_lastname_equals_abbr_queue q USING merge_map m WHERE q.author_id = m.drop_id;

-- ---- 3. Alte Einträge löschen ---------------------------------------
DELETE FROM authors a USING merge_map m WHERE a.id = m.drop_id;

-- ---- Ergebnis ----------------------------------------------------------
SELECT 'Autoren gelöscht' AS was, count(*) AS anzahl FROM merge_map
UNION ALL
SELECT 'Verknüpfungen umgehängt: ' || tabelle, count(*)
  FROM authors_merge_links_log WHERE merged_at = now() GROUP BY tabelle
UNION ALL
SELECT 'verbleibende Verweise auf gelöschte IDs',
       (SELECT count(*) FROM books b JOIN merge_map m ON m.drop_id = b.author_id)
     + (SELECT count(*) FROM book_authors x JOIN merge_map m ON m.drop_id = x.author_id)
     + (SELECT count(*) FROM bestseller_entries e JOIN merge_map m ON m.drop_id = e.author_id)
     + (SELECT count(*) FROM authors a JOIN merge_map m ON m.drop_id = a.pseudonym_of)
UNION ALL
SELECT 'Autoren gesamt jetzt', count(*) FROM authors;

-- Probelauf: nichts wird gespeichert. Für den echten Lauf durch COMMIT; ersetzen.
ROLLBACK;

-- ---- Rückgängig machen (nach COMMIT), Beispiel ----------------------
-- Gelöschte Autoren wiederherstellen:
--   INSERT INTO authors SELECT (jsonb_populate_record(NULL::authors, drop_row)).*
--   FROM authors_merge_log WHERE merged_at = '<Zeitpunkt>';
-- Bücher zurückhängen:
--   UPDATE books b SET author_id = l.old_author_id FROM authors_merge_links_log l
--   WHERE l.tabelle = 'books' AND l.row_key = b.id::text AND l.merged_at = '<Zeitpunkt>';

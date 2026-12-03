-- =====================================================================
-- Doppelte Autoren zusammenführen – wiederverwendbare Vorlage
-- Funktioniert in DBeaver im Modus "Auto" und im manuellen Modus.
--
-- ABLAUF:
--   1. Unten bei "PAARE" die Dubletten eintragen (alt -> behalten), entweder
--      per ID oder per Name (Beispiele stehen dort).
--      Behalten: in der Regel der Eintrag mit mehr Büchern / vollständigeren Daten.
--   2. Ganze Datei mit Alt+X ausführen. Standard ist PROBELAUF: Vorschau-Tab +
--      Meldung "PROBELAUF – nichts gespeichert" (DBeaver zeigt sie als Fehler, das ist gewollt).
--   3. Passt alles: in der Zeile set_config('zrnet.merge_speichern', 'nein', …)
--      'nein' durch 'ja' ersetzen und noch einmal Alt+X.
--
-- Was pro Paar passiert:
--   - leere Felder beim behaltenen Autor werden aus dem alten ergänzt
--     (auch abbr, wikidata_id, gnd_id und Genauigkeit der Lebensdaten)
--   - books.author_id, book_authors, bestseller_entries, author_genre_rules und
--     authors.pseudonym_of werden auf den behaltenen Autor umgehängt,
--     die Namenskopien in den Büchern aufgefrischt
--   - der alte Autor wird gelöscht
--   - Sicherung als JSON in authors_merge_log / authors_merge_links_log
--
-- Abbruch (es wird nichts geändert), wenn
--   - eine ID nicht existiert, ein Eintrag gleichzeitig behalten und gelöscht werden soll,
--   - einer ein Pseudonym des anderen ist (KEINE Dublette),
--   - beide unterschiedliche Wikidata-IDs haben (= vermutlich zwei Personen).
-- =====================================================================

DROP TABLE IF EXISTS pg_temp.merge_map;
CREATE TEMP TABLE merge_map (drop_id uuid PRIMARY KEY, keep_id uuid NOT NULL);

-- ---- PAARE -----------------------------------------------------------
-- per Name (alt, behalten):
INSERT INTO merge_map (drop_id, keep_id)
SELECT d.id, k.id FROM authors d, authors k
WHERE (d.name_display, k.name_display) IN (
  ('Kristin Verfasser] Halbrook', 'Kristin Halbrook')
  -- , ('Alter Name', 'Behaltener Name')
);
-- per ID:
-- INSERT INTO merge_map (drop_id, keep_id) VALUES
--   ('ALTE-ID'::uuid, 'BEHALTENE-ID'::uuid);

-- ---- Vorschau ----------------------------------------------------------
SELECT d.name_display AS wird_geloescht, k.name_display AS bleibt,
       (SELECT count(*) FROM books b WHERE b.author_id = d.id) AS buecher_alt,
       (SELECT count(*) FROM books b WHERE b.author_id = k.id) AS buecher_behalten,
       d.wikidata_id AS wikidata_alt, k.wikidata_id AS wikidata_behalten,
       m.drop_id, m.keep_id
FROM merge_map m JOIN authors d ON d.id = m.drop_id JOIN authors k ON k.id = m.keep_id;

-- ---- Sicherungstabellen ----------------------------------------------
CREATE TABLE IF NOT EXISTS authors_merge_log (
  drop_id uuid, keep_id uuid, drop_row jsonb, keep_row_before jsonb, merged_at timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS authors_merge_links_log (
  tabelle text, row_key text, old_author_id uuid, new_author_id uuid, merged_at timestamptz DEFAULT now()
);

-- >>> SCHALTER: 'nein' = Probelauf (nichts wird gespeichert), 'ja' = wirklich zusammenführen
SELECT set_config('zrnet.merge_speichern', 'nein', false);

DO $merge$
DECLARE
  probelauf boolean := coalesce(current_setting('zrnet.merge_speichern', true), 'nein') <> 'ja';
  n int;
  n_paare int;
  n_buecher int;
  info text;
  col text;
BEGIN
  SELECT count(*) INTO n_paare FROM merge_map;
  IF n_paare = 0 THEN
    RAISE EXCEPTION 'Keine Paare gefunden – Namen/IDs bei PAARE prüfen (Schreibweise genau wie in name_display).';
  END IF;
  SELECT count(*) INTO n FROM merge_map m
   WHERE NOT EXISTS (SELECT 1 FROM authors WHERE id = m.drop_id) OR NOT EXISTS (SELECT 1 FROM authors WHERE id = m.keep_id);
  IF n > 0 THEN RAISE EXCEPTION '% IDs existieren nicht (mehr) – schon zusammengeführt?', n; END IF;
  SELECT count(*) INTO n FROM merge_map WHERE drop_id = keep_id OR keep_id IN (SELECT drop_id FROM merge_map);
  IF n > 0 THEN RAISE EXCEPTION '% Einträge sind gleichzeitig behalten und zu löschen', n; END IF;
  SELECT count(*), string_agg(d.name_display || ' / ' || k.name_display, '; ') INTO n, info
  FROM merge_map m JOIN authors d ON d.id = m.drop_id JOIN authors k ON k.id = m.keep_id
  WHERE d.pseudonym_of = k.id OR k.pseudonym_of = d.id;
  IF n > 0 THEN RAISE EXCEPTION 'Pseudonym-Paare sind keine Dubletten: %', info; END IF;
  SELECT count(*), string_agg(d.name_display || ' ' || d.wikidata_id || ' / ' || k.wikidata_id, '; ') INTO n, info
  FROM merge_map m JOIN authors d ON d.id = m.drop_id JOIN authors k ON k.id = m.keep_id
  WHERE d.wikidata_id IS NOT NULL AND k.wikidata_id IS NOT NULL AND d.wikidata_id <> k.wikidata_id;
  IF n > 0 THEN RAISE EXCEPTION 'Unterschiedliche Wikidata-IDs (zwei Personen?): %', info; END IF;
  INSERT INTO authors_merge_log (drop_id, keep_id, drop_row, keep_row_before)
  SELECT m.drop_id, m.keep_id, to_jsonb(d), to_jsonb(k)
  FROM merge_map m JOIN authors d ON d.id = m.drop_id JOIN authors k ON k.id = m.keep_id;
  INSERT INTO authors_merge_links_log (tabelle, row_key, old_author_id, new_author_id)
    SELECT 'books', b.id::text, m.drop_id, m.keep_id FROM books b JOIN merge_map m ON m.drop_id = b.author_id
    UNION ALL
    SELECT 'book_authors', x.book_id::text, m.drop_id, m.keep_id FROM book_authors x JOIN merge_map m ON m.drop_id = x.author_id
    UNION ALL
    SELECT 'bestseller_entries', e.id::text, m.drop_id, m.keep_id FROM bestseller_entries e JOIN merge_map m ON m.drop_id = e.author_id
    UNION ALL
    SELECT 'authors.pseudonym_of', a.id::text, m.drop_id, m.keep_id FROM authors a JOIN merge_map m ON m.drop_id = a.pseudonym_of;
  SELECT count(*) INTO n_buecher FROM books b JOIN merge_map m ON m.drop_id = b.author_id;
  FOREACH col IN ARRAY ARRAY['abbr', 'wikidata_id', 'gnd_id'] LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'authors' AND column_name = col) THEN
      EXECUTE format($q$
        CREATE TEMP TABLE IF NOT EXISTS mv_%1$s (keep_id uuid PRIMARY KEY, v text);
        TRUNCATE mv_%1$s;
        INSERT INTO mv_%1$s SELECT m.keep_id, (array_agg(d.%1$I ORDER BY d.created_at) FILTER (WHERE d.%1$I IS NOT NULL))[1]
          FROM merge_map m JOIN authors d ON d.id = m.drop_id GROUP BY m.keep_id;
        UPDATE authors SET %1$I = NULL WHERE id IN (SELECT drop_id FROM merge_map) AND %1$I IS NOT NULL;
        UPDATE authors k SET %1$I = coalesce(k.%1$I, mv.v) FROM mv_%1$s mv WHERE k.id = mv.keep_id;
      $q$, col);
    END IF;
  END LOOP;
  FOREACH col IN ARRAY ARRAY['birth_date', 'death_date'] LOOP
    IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'authors' AND column_name = col || '_precision') THEN
      EXECUTE format($q$
        UPDATE authors k SET %1$I = s.d, %2$I = s.p
        FROM (SELECT m.keep_id, (array_agg(d.%1$I) FILTER (WHERE d.%1$I IS NOT NULL))[1] AS d,
                     (array_agg(d.%2$I) FILTER (WHERE d.%1$I IS NOT NULL))[1] AS p
              FROM merge_map m JOIN authors d ON d.id = m.drop_id GROUP BY m.keep_id) s
        WHERE k.id = s.keep_id AND k.%1$I IS NULL AND s.d IS NOT NULL;
      $q$, col, col || '_precision');
    ELSE
      EXECUTE format($q$
        UPDATE authors k SET %1$I = s.d
        FROM (SELECT m.keep_id, (array_agg(d.%1$I) FILTER (WHERE d.%1$I IS NOT NULL))[1] AS d
              FROM merge_map m JOIN authors d ON d.id = m.drop_id GROUP BY m.keep_id) s
        WHERE k.id = s.keep_id AND k.%1$I IS NULL AND s.d IS NOT NULL;
      $q$, col);
    END IF;
  END LOOP;
  UPDATE authors k SET
    author_nationality       = coalesce(k.author_nationality,       s.author_nationality),
    male_female              = coalesce(k.male_female,              s.male_female),
    place_of_birth           = coalesce(k.place_of_birth,           s.place_of_birth),
    published_titles         = coalesce(k.published_titles,         s.published_titles),
    number_of_millionsellers = coalesce(k.number_of_millionsellers, s.number_of_millionsellers),
    full_name                = coalesce(k.full_name,                s.full_name),
    pseudonym_of             = coalesce(k.pseudonym_of,             s.pseudonym_of)
  FROM (
    SELECT m.keep_id,
      (array_agg(d.author_nationality)       FILTER (WHERE d.author_nationality IS NOT NULL))[1]       AS author_nationality,
      (array_agg(d.male_female)              FILTER (WHERE d.male_female IS NOT NULL))[1]              AS male_female,
      (array_agg(d.place_of_birth)           FILTER (WHERE d.place_of_birth IS NOT NULL))[1]           AS place_of_birth,
      (array_agg(d.published_titles)         FILTER (WHERE d.published_titles IS NOT NULL))[1]         AS published_titles,
      (array_agg(d.number_of_millionsellers) FILTER (WHERE d.number_of_millionsellers IS NOT NULL))[1] AS number_of_millionsellers,
      (array_agg(d.full_name)                FILTER (WHERE d.full_name IS NOT NULL))[1]                AS full_name,
      (array_agg(d.pseudonym_of)             FILTER (WHERE d.pseudonym_of IS NOT NULL))[1]             AS pseudonym_of
    FROM merge_map m JOIN authors d ON d.id = m.drop_id GROUP BY m.keep_id
  ) s
  WHERE k.id = s.keep_id;
  UPDATE books b SET author_id = m.keep_id FROM merge_map m WHERE b.author_id = m.drop_id;
  INSERT INTO book_authors (book_id, author_id, sort_order)
  SELECT x.book_id, m.keep_id, x.sort_order FROM book_authors x JOIN merge_map m ON m.drop_id = x.author_id
  ON CONFLICT (book_id, author_id) DO NOTHING;
  DELETE FROM book_authors x USING merge_map m WHERE x.author_id = m.drop_id;
  UPDATE bestseller_entries e SET author_id = m.keep_id FROM merge_map m WHERE e.author_id = m.drop_id;
  INSERT INTO author_genre_rules (author_id, genre_id, confidence, source, created_at)
  SELECT DISTINCT ON (m.keep_id) m.keep_id, r.genre_id, r.confidence, r.source, r.created_at
  FROM author_genre_rules r JOIN merge_map m ON m.drop_id = r.author_id
  ORDER BY m.keep_id, r.confidence DESC NULLS LAST
  ON CONFLICT (author_id) DO NOTHING;
  UPDATE authors a SET pseudonym_of = CASE WHEN a.id = m.keep_id THEN NULL ELSE m.keep_id END
  FROM merge_map m WHERE a.pseudonym_of = m.drop_id;
  IF to_regclass('public.author_lastname_equals_abbr_queue') IS NOT NULL THEN
    DELETE FROM author_lastname_equals_abbr_queue q USING merge_map m WHERE q.author_id = m.drop_id;
  END IF;
  DELETE FROM authors a USING merge_map m WHERE a.id = m.drop_id;
  UPDATE books b SET author_id = b.author_id WHERE b.author_id IN (SELECT keep_id FROM merge_map);
  IF probelauf THEN
    RAISE EXCEPTION E'PROBELAUF – nichts gespeichert.\n  % Autoren würden gelöscht (zusammengeführt)\n  % Bücher würden umgehängt\nFür den echten Lauf in der Zeile set_config(...) nein durch ja ersetzen.', n_paare, n_buecher;
  END IF;
  RAISE NOTICE E'GESPEICHERT.\n  % Autoren zusammengeführt\n  % Bücher umgehängt\nSicherung: authors_merge_log / authors_merge_links_log', n_paare, n_buecher;
END $merge$;

-- ---- Rückgängig machen (nach dem echten Lauf), Beispiel ----------------
-- INSERT INTO authors SELECT (jsonb_populate_record(NULL::authors, drop_row)).*
--   FROM authors_merge_log WHERE merged_at >= '<Zeitpunkt>';
-- UPDATE books b SET author_id = l.old_author_id FROM authors_merge_links_log l
--   WHERE l.tabelle = 'books' AND l.row_key = b.id::text AND l.merged_at >= '<Zeitpunkt>';

-- Doppelte Verlage finden (nur lesend, ändert nichts)
-- Gegenstück zu autoren_duplikate_finden.sql. Ausführen in DBeaver/psql.
-- Teil C (Tippfehler) braucht: CREATE EXTENSION IF NOT EXISTS fuzzystrmatch;

-- ---------------------------------------------------------------
-- Hilfsfunktionen
-- ---------------------------------------------------------------
-- klein, Umlaute -> ae/oe/ue, ß -> ss, Akzente weg, & -> und, nur a-z0-9
CREATE OR REPLACE FUNCTION pg_temp.norm_pub(t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(
           translate(
             replace(replace(replace(replace(replace(lower(coalesce(t,'')),
               'ä','ae'),'ö','oe'),'ü','ue'),'ß','ss'),'&','und'),
             'áàâãåéèêëíìîïóòôõøúùûýÿçñčšž',
             'aaaaaeeeeiiiiooooouuuyycncsz'),
           '[^a-z0-9]', '', 'g')
$$;

-- "Kern" des Namens: Rechtsform, "Verlag", Taschenbuch-Zusätze usw. weg
CREATE OR REPLACE FUNCTION pg_temp.core_pub(t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT pg_temp.norm_pub(
    regexp_replace(lower(coalesce(t,'')),
      '\m(verlag(sgruppe|shaus|sanstalt)?|verlage|publishing|publishers?|books?|buecher|bücher|'
      || 'taschenbuch(verlag)?|tb|tbv|edition|editions|gmbh|co|kg|ag|mbh|ohg|ltd|inc|'
      || 'und|&|der|die|das|the|im|bei)\M', '', 'g'))
$$;

CREATE TEMP TABLE p_norm AS
SELECT p.id, p.name, p.name_display, p.abbr,
       pg_temp.norm_pub(coalesce(p.name_display, p.name)) AS n,
       pg_temp.core_pub(coalesce(p.name_display, p.name)) AS core,
       pg_temp.norm_pub(p.abbr)                            AS ab,
       pg_temp.norm_pub(p.name)                            AS n_raw,
       (SELECT count(*) FROM books b WHERE b.publisher_id = p.id) AS buecher
FROM publishers p;

-- ---------------------------------------------------------------
-- Teil A: sichere Treffer
-- ---------------------------------------------------------------
WITH paare AS (
  -- 1) gleicher Name nach Normalisierung (Groß/klein, Umlaute, Satzzeichen)
  SELECT x.id id1, y.id id2, 'identisch' kategorie, 'hoch' sicherheit
  FROM p_norm x JOIN p_norm y ON x.id < y.id AND x.n <> '' AND x.n = y.n
  UNION ALL
  -- 2) gleicher Kern ("Goldmann" / "Goldmann Verlag" / "Goldmann TB")
  SELECT x.id, y.id, 'gleicher Kern (Verlag/TB/GmbH weggelassen)', 'hoch'
  FROM p_norm x JOIN p_norm y ON x.id < y.id
   AND length(x.core) >= 3 AND x.core = y.core AND x.n <> y.n
  UNION ALL
  -- 3) Name des einen ist das Kürzel des anderen ("g." vs. Goldmann mit abbr g.)
  SELECT x.id, y.id, 'Name = Kürzel des anderen', 'hoch'
  FROM p_norm x JOIN p_norm y ON x.id <> y.id
   AND y.ab <> '' AND x.n_raw = y.ab
  UNION ALL
  -- 4) Kern des einen ist Anfang des anderen ("Rowohlt" vs. "Rowohlt Polaris")
  SELECT x.id, y.id, 'Name beginnt mit anderem Namen', 'mittel'
  FROM p_norm x JOIN p_norm y ON x.id <> y.id
   AND length(x.core) >= 4 AND y.core LIKE x.core || '%' AND y.core <> x.core
)
SELECT p.sicherheit, p.kategorie,
       coalesce(x.name_display, x.name) verlag_1, x.abbr kuerzel_1, x.buecher buecher_1,
       coalesce(y.name_display, y.name) verlag_2, y.abbr kuerzel_2, y.buecher buecher_2,
       x.id id_1, y.id id_2
FROM (SELECT DISTINCT ON (least(id1,id2), greatest(id1,id2)) * FROM paare
      ORDER BY least(id1,id2), greatest(id1,id2), sicherheit) p
JOIN p_norm x ON x.id = p.id1
JOIN p_norm y ON y.id = p.id2
ORDER BY CASE p.sicherheit WHEN 'hoch' THEN 0 ELSE 1 END, p.kategorie, x.core;

-- ---------------------------------------------------------------
-- Teil B: Verlage ohne Bücher (oft Reste früherer Merges)
-- ---------------------------------------------------------------
SELECT coalesce(name_display, name) verlag, abbr, id
FROM p_norm WHERE buecher = 0
ORDER BY 1;

-- ---------------------------------------------------------------
-- Teil C: mögliche Tippfehler (braucht fuzzystrmatch) – manuell prüfen!
-- ---------------------------------------------------------------
SELECT coalesce(x.name_display, x.name) verlag_1, x.buecher buecher_1,
       coalesce(y.name_display, y.name) verlag_2, y.buecher buecher_2,
       levenshtein(x.core, y.core) abstand, x.id id_1, y.id id_2
FROM p_norm x JOIN p_norm y ON x.id < y.id
 AND x.core <> y.core
 AND least(length(x.core), length(y.core)) >= 5
 AND levenshtein(x.core, y.core) <= CASE WHEN least(length(x.core), length(y.core)) >= 9 THEN 2 ELSE 1 END
ORDER BY abstand, verlag_1;

-- ---------------------------------------------------------------
-- Kontrolle vor jedem Merge: welche Tabellen verweisen auf authors/publishers?
-- (Wenn hier etwas Neues auftaucht, muss das Merge-Skript es auch umhängen.)
-- ---------------------------------------------------------------
SELECT c.confrelid::regclass AS ziel, c.conrelid::regclass AS tabelle,
       a.attname AS spalte, c.confdeltype AS bei_loeschen  -- a=nichts, c=cascade, n=null, r=restrict
FROM pg_constraint c
JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
WHERE c.contype = 'f' AND c.confrelid IN ('authors'::regclass, 'publishers'::regclass)
ORDER BY 1, 2;

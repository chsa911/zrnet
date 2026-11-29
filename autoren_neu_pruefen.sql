-- Sind die "neuen" Autoren wirklich neu? (nur lesend, ändert nichts)
-- Prüft alle Autoren, die nach dem Altbestand-Import (21.05.2026) angelegt wurden.

CREATE OR REPLACE FUNCTION pg_temp.norm_name(t text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(
           translate(
             replace(replace(replace(replace(lower(coalesce(t,'')),
               'ä','ae'),'ö','oe'),'ü','ue'),'ß','ss'),
             'áàâãåéèêëíìîïóòôõøúùûýÿçñčšžćłńśźżőű',
             'aaaaaeeeeiiiiooooouuuyycncszclnszzou'),
           '[^a-z]', '', 'g')
$$;

CREATE TEMP TABLE a_chk AS
SELECT a.id, a.created_at, a.name_display, a.first_name, a.last_name, a.author_kind,
       pg_temp.norm_name(a.first_name) AS fn,
       pg_temp.norm_name(regexp_replace(a.last_name,
         '^(von|van|de|der|den|du|la|le|di|da|zu|vom|v\.)\s+', '', 'i')) AS ln,
       pg_temp.norm_name(a.name_display) AS nd,
       (SELECT count(*) FROM books b WHERE b.author_id = a.id)
     + (SELECT count(*) FROM book_authors ba WHERE ba.author_id = a.id
          AND NOT EXISTS (SELECT 1 FROM books b2 WHERE b2.id = ba.book_id AND b2.author_id = a.id)) AS buecher
FROM authors a;

CREATE TEMP TABLE neu_einordnung AS
SELECT n.*,
       CASE
         WHEN EXISTS (SELECT 1 FROM a_chk o WHERE o.created_at < n.created_at AND o.id <> n.id
                        AND ((o.nd <> '' AND o.nd = n.nd)
                          OR (o.fn <> '' AND o.fn = n.fn AND o.ln = n.ln)))
           THEN '1 Dublette eines älteren Autors (gleicher Name)'
         WHEN EXISTS (SELECT 1 FROM a_chk o WHERE o.created_at < n.created_at AND o.id <> n.id
                        AND o.ln <> '' AND o.ln = n.ln
                        AND (o.fn = '' OR n.fn = '' OR left(o.fn,1) = left(n.fn,1)))
           THEN '2 evtl. Dublette (gleicher Nachname, Vorname fehlt/Initiale passt)'
         WHEN n.buecher = 0
           THEN '3 ohne Bücher'
         WHEN n.author_kind <> 'person'
           THEN '4 keine Einzelperson (' || n.author_kind || ')'
         ELSE '5 wirklich neu'
       END AS einordnung,
       (SELECT coalesce(o.name_display, concat_ws(' ', o.first_name, o.last_name))
          FROM a_chk o WHERE o.created_at < n.created_at AND o.id <> n.id
           AND o.ln <> '' AND o.ln = n.ln
         ORDER BY (o.nd = n.nd) DESC, o.buecher DESC LIMIT 1) AS aehnlicher_alter_autor
FROM a_chk n
WHERE n.created_at >= '2026-05-22';

-- 1) Übersicht
SELECT einordnung, count(*) AS anzahl,
       round(100.0 * count(*) / sum(count(*)) OVER (), 1) AS prozent
FROM neu_einordnung GROUP BY 1 ORDER BY 1;

-- 2) Dasselbe pro Monat
SELECT to_char(created_at, 'YYYY-MM') AS monat, einordnung, count(*)
FROM neu_einordnung GROUP BY 1, 2 ORDER BY 1 DESC, 2;

-- 3) Details: alle Verdachtsfälle, neueste zuerst
SELECT created_at::date AS angelegt, einordnung,
       coalesce(name_display, concat_ws(' ', first_name, last_name)) AS autor,
       buecher, aehnlicher_alter_autor, id
FROM neu_einordnung
WHERE einordnung NOT LIKE '5%'
ORDER BY created_at DESC;

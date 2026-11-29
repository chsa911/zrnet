-- =====================================================================
-- VORSCHAU (nur lesend): mögliche Dubletten zwischen in_stock und in_progress
-- DBeaver: Cursor in eine Abfrage setzen, Strg+Enter.
--
-- Zeitpunkte:
--   in_stock    -> added_at
--   in_progress -> registered_at (Ersatz: added_at)
--
-- MASSENDATEN: Zeitstempel, die bei >= 5 Büchern exakt gleich sind
-- (z. B. 2025-12-27 19:54:37.518 Altbestand, 2026-11-11 14:00/14:16 Import).
-- Ein Massendatum ist nur eine OBERGRENZE – das echte Datum liegt davor.
--
-- Spalte "reihenfolge":
--   vorher   = in_stock sicher VOR der Registrierung   -> Dublette möglich
--              (Registrierung hat ein echtes Datum, Lagereintrag liegt davor)
--   nachher  = in_stock sicher NACH der Registrierung  -> keine Dublette
--              (Lagereintrag hat ein echtes Datum, Registrierung liegt davor)
--   unsicher = mindestens ein Massendatum verhindert die Aussage -> manuell
--
-- Abfrage 1: gleiche ISBN
-- Abfrage 2: gleiche Seitenzahl ohne ISBN-Treffer, + gleicher Autor oder Titelanfang
-- Abfrage 3: Kurzübersicht
-- =====================================================================


-- ---------------------------------------------------------------------
-- 1) Gleiche ISBN
-- ---------------------------------------------------------------------
WITH massen AS (
  SELECT ts FROM (
    SELECT registered_at AS ts FROM books WHERE registered_at IS NOT NULL
    UNION ALL SELECT added_at FROM books WHERE added_at IS NOT NULL
  ) x GROUP BY ts HAVING count(*) >= 5
),
norm AS (
  SELECT b.id, b.reading_status, b.title_display, b.pages, b.author_id,
         b.isbn13, b.added_at,
         coalesce(b.registered_at, b.added_at) AS reg_at,
         k.kern
  FROM books b
  CROSS JOIN LATERAL (
    SELECT DISTINCT
           CASE WHEN length(n.x) = 13 THEN left(n.x, 12)
                WHEN length(n.x) = 10 THEN '978' || left(n.x, 9) END AS kern
    FROM (VALUES (b.isbn13), (b.isbn10), (b.isbn13_raw)) v(raw)
    CROSS JOIN LATERAL (SELECT regexp_replace(upper(coalesce(v.raw, '')), '[^0-9X]', '', 'g') AS x) n
    WHERE length(n.x) IN (10, 13)
  ) k
  WHERE b.reading_status IN ('in_stock', 'in_progress')
),
paare AS (
  SELECT DISTINCT ON (s.id, p.id) s.*,
         p.id AS p_id, p.title_display AS p_titel, p.pages AS p_pages, p.isbn13 AS p_isbn13,
         p.author_id AS p_author_id, p.reg_at AS p_reg_at,
         (s.added_at IN (SELECT ts FROM massen)) AS s_massen,
         (p.reg_at   IN (SELECT ts FROM massen)) AS p_massen
  FROM norm s
  JOIN norm p ON p.kern = s.kern AND p.reading_status = 'in_progress' AND p.id <> s.id
  WHERE s.reading_status = 'in_stock'
  ORDER BY s.id, p.id
)
SELECT CASE WHEN q.added_at < q.p_reg_at AND NOT q.p_massen THEN 'vorher'
            WHEN q.p_reg_at < q.added_at AND NOT q.s_massen THEN 'nachher'
            ELSE 'unsicher' END                    AS reihenfolge,
       coalesce(q.isbn13, q.p_isbn13, q.kern)     AS isbn,
       q.title_display                             AS titel_in_stock,
       q.p_titel                                   AS titel_in_progress,
       a.name_display                              AS autor,
       q.pages                                     AS seiten_in_stock,
       q.p_pages                                   AS seiten_in_progress,
       CASE WHEN q.pages = q.p_pages THEN 'ja'
            WHEN q.pages IS NULL OR q.p_pages IS NULL THEN 'unbekannt'
            WHEN abs(q.pages - q.p_pages) <= 5 THEN 'fast (±5)'
            ELSE 'NEIN' END                        AS seiten_gleich,
       q.added_at                                  AS in_stock_angelegt,
       q.s_massen                                  AS in_stock_massendatum,
       q.p_reg_at                                  AS in_progress_registriert,
       q.p_massen                                  AS in_progress_massendatum,
       (SELECT bb.barcode FROM book_barcodes bb WHERE bb.book_id = q.p_id LIMIT 1) AS barcode_in_progress,
       q.id                                        AS id_in_stock,
       q.p_id                                      AS id_in_progress
FROM paare q
LEFT JOIN authors a ON a.id = coalesce(q.p_author_id, q.author_id)
ORDER BY 1, 8, q.title_display;


-- ---------------------------------------------------------------------
-- 2) Gleiche Seitenzahl ohne ISBN-Treffer
--    + gleicher Autor ODER Titel beginnt gleich (erste 12 Buchstaben)
-- ---------------------------------------------------------------------
WITH massen AS (
  SELECT ts FROM (
    SELECT registered_at AS ts FROM books WHERE registered_at IS NOT NULL
    UNION ALL SELECT added_at FROM books WHERE added_at IS NOT NULL
  ) x GROUP BY ts HAVING count(*) >= 5
),
isbnkern AS (
  SELECT b.id,
         CASE WHEN length(n.x) = 13 THEN left(n.x, 12)
              WHEN length(n.x) = 10 THEN '978' || left(n.x, 9) END AS kern
  FROM books b
  CROSS JOIN LATERAL (VALUES (b.isbn13), (b.isbn10), (b.isbn13_raw)) v(raw)
  CROSS JOIN LATERAL (SELECT regexp_replace(upper(coalesce(v.raw, '')), '[^0-9X]', '', 'g') AS x) n
  WHERE length(n.x) IN (10, 13)
),
t AS (
  SELECT b.*,
         coalesce(b.registered_at, b.added_at) AS reg_at,
         left(regexp_replace(lower(coalesce(b.title_display, '')), '[^a-zäöüß0-9]', '', 'g'), 12) AS titel_kurz
  FROM books b
  WHERE b.reading_status IN ('in_stock', 'in_progress')
    AND b.pages IS NOT NULL AND b.pages > 0
)
SELECT CASE WHEN s.added_at < p.reg_at AND p.reg_at NOT IN (SELECT ts FROM massen) THEN 'vorher'
            WHEN p.reg_at < s.added_at AND s.added_at NOT IN (SELECT ts FROM massen) THEN 'nachher'
            ELSE 'unsicher' END                    AS reihenfolge,
       s.pages                                     AS seiten,
       s.title_display                             AS titel_in_stock,
       p.title_display                             AS titel_in_progress,
       sa.name_display                             AS autor_in_stock,
       pa.name_display                             AS autor_in_progress,
       CASE WHEN s.author_id = p.author_id AND s.titel_kurz = p.titel_kurz THEN 'Autor + Titel'
            WHEN s.author_id = p.author_id THEN 'nur Autor'
            ELSE 'nur Titelanfang' END             AS warum,
       s.isbn13                                    AS isbn_in_stock,
       p.isbn13                                    AS isbn_in_progress,
       s.added_at                                  AS in_stock_angelegt,
       p.reg_at                                    AS in_progress_registriert,
       s.id                                        AS id_in_stock,
       p.id                                        AS id_in_progress
FROM t s
JOIN t p ON p.pages = s.pages
        AND p.reading_status = 'in_progress'
        AND p.id <> s.id
        AND (p.author_id = s.author_id
             OR (length(s.titel_kurz) >= 5 AND p.titel_kurz = s.titel_kurz))
LEFT JOIN authors sa ON sa.id = s.author_id
LEFT JOIN authors pa ON pa.id = p.author_id
WHERE s.reading_status = 'in_stock'
  AND NOT (p.reg_at < s.added_at AND s.added_at NOT IN (SELECT ts FROM massen))  -- sicher "nachher" weglassen
  AND NOT EXISTS (SELECT 1 FROM isbnkern ks JOIN isbnkern kp ON kp.kern = ks.kern
                  WHERE ks.id = s.id AND kp.id = p.id)
ORDER BY 1, (s.author_id = p.author_id AND s.titel_kurz = p.titel_kurz) DESC,
         s.pages, s.title_display;


-- ---------------------------------------------------------------------
-- 3) Kurzübersicht (gleiche ISBN)
-- ---------------------------------------------------------------------
WITH massen AS (
  SELECT ts FROM (
    SELECT registered_at AS ts FROM books WHERE registered_at IS NOT NULL
    UNION ALL SELECT added_at FROM books WHERE added_at IS NOT NULL
  ) x GROUP BY ts HAVING count(*) >= 5
),
k AS (
  SELECT b.id, b.reading_status, b.pages, b.added_at,
         coalesce(b.registered_at, b.added_at) AS reg_at,
         CASE WHEN length(n.x) = 13 THEN left(n.x, 12)
              WHEN length(n.x) = 10 THEN '978' || left(n.x, 9) END AS kern
  FROM books b
  CROSS JOIN LATERAL (VALUES (b.isbn13), (b.isbn10), (b.isbn13_raw)) v(raw)
  CROSS JOIN LATERAL (SELECT regexp_replace(upper(coalesce(v.raw, '')), '[^0-9X]', '', 'g') AS x) n
  WHERE length(n.x) IN (10, 13)
    AND b.reading_status IN ('in_stock', 'in_progress')
),
paare AS (
  SELECT DISTINCT s.id AS sid, p.id AS pid, s.pages AS sp, p.pages AS pp,
         CASE WHEN s.added_at < p.reg_at AND p.reg_at NOT IN (SELECT ts FROM massen) THEN 'vorher'
              WHEN p.reg_at < s.added_at AND s.added_at NOT IN (SELECT ts FROM massen) THEN 'nachher'
              ELSE 'unsicher' END AS r
  FROM k s JOIN k p ON p.kern = s.kern AND p.reading_status = 'in_progress' AND p.id <> s.id
  WHERE s.reading_status = 'in_stock'
)
SELECT 'Paare gleiche ISBN (alle)'                     AS was, count(*) AS anzahl FROM paare
UNION ALL SELECT 'sicher VORHER (Dublette möglich)',         count(*) FROM paare WHERE r = 'vorher'
UNION ALL SELECT '   … und gleiche Seitenzahl',              count(*) FROM paare WHERE r = 'vorher' AND sp = pp
UNION ALL SELECT '   … Seiten fast gleich (±5)',             count(*) FROM paare WHERE r = 'vorher' AND sp <> pp AND abs(sp - pp) <= 5
UNION ALL SELECT '   … Seitenzahl fehlt',                    count(*) FROM paare WHERE r = 'vorher' AND (sp IS NULL OR pp IS NULL)
UNION ALL SELECT '   … Seiten deutlich anders',              count(*) FROM paare WHERE r = 'vorher' AND abs(sp - pp) > 5
UNION ALL SELECT 'UNSICHER (Massendatum, manuell)',          count(*) FROM paare WHERE r = 'unsicher'
UNION ALL SELECT 'sicher NACHHER (keine Dublette)',          count(*) FROM paare WHERE r = 'nachher';

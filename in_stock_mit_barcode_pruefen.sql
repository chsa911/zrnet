-- =====================================================================
-- VORSCHAU (nur lesend): Bücher in_stock / wishlist, die einen Barcode halten.
-- Harte Regel: in_stock und wishlist haben NIE einen Barcode.
-- DBeaver: Strg+Enter (eine Abfrage).
--
-- "hält einen Barcode" heißt:
--   * offene Zeile in barcode_assignments (freed_at leer)   und/oder
--   * Link in book_barcodes
--
-- Spalte "auch_bei_in_progress" = derselbe Code hängt (zusätzlich) an einem
-- Buch in Arbeit. Dann ist der Code dort richtig und hier nur ein Rest.
-- Spalte "dublette_in_progress" = es gibt ein in_progress-Buch mit gleicher ISBN.
-- =====================================================================
WITH hold AS (
  SELECT ba.book_id, lower(ba.barcode) AS barcode, 'offene Zuordnung' AS art
  FROM barcode_assignments ba
  WHERE ba.freed_at IS NULL
  UNION
  SELECT bb.book_id, lower(bb.barcode), 'Link book_barcodes'
  FROM book_barcodes bb
),
x AS (
  SELECT b.id, b.reading_status, b.title_display, a.name_display AS autor, b.pages,
         b.isbn13, b.added_at, h.barcode,
         string_agg(DISTINCT h.art, ' + ') AS art
  FROM books b
  JOIN hold h ON h.book_id = b.id
  LEFT JOIN authors a ON a.id = b.author_id
  WHERE b.reading_status IN ('in_stock', 'wishlist')
  GROUP BY b.id, b.reading_status, b.title_display, a.name_display, b.pages, b.isbn13, b.added_at, h.barcode
)
SELECT x.reading_status, x.barcode, x.art,
       x.title_display, x.autor, x.pages, x.isbn13, x.added_at::date AS angelegt,
       (SELECT o.title_display || ' (' || o.id || ')'
          FROM hold h2 JOIN books o ON o.id = h2.book_id
         WHERE h2.barcode = x.barcode AND o.reading_status = 'in_progress'
         LIMIT 1)                                                   AS auch_bei_in_progress,
       (SELECT o.title_display || ' (' || o.id || ')'
          FROM books o
         WHERE o.reading_status = 'in_progress' AND o.id <> x.id
           AND x.isbn13 IS NOT NULL
           AND regexp_replace(o.isbn13, '[^0-9X]', '', 'g') = regexp_replace(x.isbn13, '[^0-9X]', '', 'g')
         LIMIT 1)                                                   AS dublette_in_progress,
       (SELECT bi.status FROM barcode_inventory bi WHERE lower(bi.barcode) = x.barcode LIMIT 1) AS inventar_status,
       x.id
FROM x
ORDER BY x.barcode, x.title_display;

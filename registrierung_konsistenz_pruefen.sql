-- =====================================================================
-- VORSCHAU (nur lesend): passen Barcode, registered_at und Status zusammen?
-- DBeaver: Strg+Enter.
--
-- Regeln:
--   * added_at ist immer gesetzt (NOT NULL seit V20260212_02)
--   * Barcode gibt es nur durch Registrierung
--       -> wer einen Barcode hält, hat registered_at
--   * in_progress  -> registered_at gesetzt
--   * in_stock / wishlist -> registered_at leer, kein Barcode
--   * registered_at liegt nicht vor added_at
--
-- "hält einen Barcode" = offene Zeile in barcode_assignments ODER Link in book_barcodes
-- Leeres Ergebnis = alles in Ordnung.
-- =====================================================================
WITH hold AS (
  SELECT book_id, string_agg(DISTINCT lower(barcode), ', ') AS codes
  FROM (
    SELECT ba.book_id, ba.barcode FROM barcode_assignments ba WHERE ba.freed_at IS NULL
    UNION ALL
    SELECT bb.book_id, bb.barcode FROM book_barcodes bb
  ) x
  GROUP BY book_id
),
f AS (
  SELECT b.id, b.reading_status, b.title_display, b.added_at, b.registered_at, h.codes,
         CASE
           WHEN h.codes IS NOT NULL AND b.registered_at IS NULL
             THEN '1 Barcode ohne Registrierung'
           WHEN h.codes IS NOT NULL AND b.reading_status IN ('in_stock', 'wishlist')
             THEN '2 Barcode bei in_stock/wishlist (trotz registered_at)'
           WHEN b.reading_status = 'in_progress' AND b.registered_at IS NULL
             THEN '3 in_progress ohne registered_at'
           WHEN b.reading_status IN ('in_stock', 'wishlist') AND b.registered_at IS NOT NULL
             THEN '4 in_stock/wishlist mit registered_at'
           WHEN b.registered_at < b.added_at - interval '1 minute'
             THEN '5 registered_at vor added_at'
         END AS problem
  FROM books b
  LEFT JOIN hold h ON h.book_id = b.id
)
SELECT problem, reading_status, title_display, codes AS barcode,
       added_at, registered_at, id
FROM f
WHERE problem IS NOT NULL
ORDER BY problem, added_at;

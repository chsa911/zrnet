-- =====================================================================
-- Barcodes von in_stock / wishlist Büchern entfernen
-- Harte Regel: in_stock und wishlist halten NIE einen Barcode.
--
-- Vorher ansehen: in_stock_mit_barcode_pruefen.sql
--
-- Was passiert (gleiche Logik wie V20261103_01 für finished/abandoned):
--   1) offene Zeilen in barcode_assignments werden geschlossen (freed_at = jetzt)
--      -> die Historie bleibt erhalten
--   2) Links in book_barcodes werden gelöscht
--      (vorher gesichert in book_barcodes_in_stock_backup_20261129)
--   3) barcode_inventory -> AVAILABLE, aber NUR wenn kein in_progress-Buch
--      den Code noch trägt (barcode_held_by_active_book)
-- Bücher in_progress werden nicht angefasst.
--
-- Probelauf:
--   psql "$DB" -v ON_ERROR_STOP=1 -f in_stock_mit_barcode_bereinigen.sql
-- Echt:
--   sed 's/^ROLLBACK;$/COMMIT;/' in_stock_mit_barcode_bereinigen.sql | psql "$DB" -v ON_ERROR_STOP=1
-- =====================================================================

BEGIN;

CREATE TEMP TABLE betroffen ON COMMIT DROP AS
SELECT DISTINCT b.id AS book_id, lower(x.barcode) AS barcode, b.title_display, b.reading_status
FROM books b
JOIN (
  SELECT ba.book_id, ba.barcode FROM barcode_assignments ba WHERE ba.freed_at IS NULL
  UNION ALL
  SELECT bb.book_id, bb.barcode FROM book_barcodes bb
) x ON x.book_id = b.id
WHERE b.reading_status IN ('in_stock', 'wishlist');

-- ---- Sicherung der Links --------------------------------------------------
CREATE TABLE IF NOT EXISTS book_barcodes_in_stock_backup_20261129 AS
  SELECT bb.*, NULL::text AS reading_status, now() AS entfernt_am FROM book_barcodes bb WITH NO DATA;
INSERT INTO book_barcodes_in_stock_backup_20261129
  SELECT bb.*, b.reading_status, now()
  FROM book_barcodes bb JOIN books b ON b.id = bb.book_id
  WHERE b.reading_status IN ('in_stock', 'wishlist');

-- ---- 1) offene Zuordnungen schließen --------------------------------------
UPDATE barcode_assignments ba
SET freed_at = now()
FROM books b
WHERE ba.book_id = b.id
  AND ba.freed_at IS NULL
  AND b.reading_status IN ('in_stock', 'wishlist');

-- ---- 2) Links löschen ------------------------------------------------------
DELETE FROM book_barcodes bb
USING books b
WHERE bb.book_id = b.id
  AND b.reading_status IN ('in_stock', 'wishlist');

-- ---- 3) Inventar freigeben, wenn kein Buch in Arbeit den Code trägt ------
UPDATE barcode_inventory bi
SET status = 'AVAILABLE', updated_at = now()
WHERE lower(bi.barcode) IN (SELECT barcode FROM betroffen)
  AND bi.status IS DISTINCT FROM 'AVAILABLE'
  AND NOT public.barcode_held_by_active_book(bi.barcode);

-- ---- Ergebnis --------------------------------------------------------------
SELECT 'Bücher in_stock/wishlist mit Barcode (vorher)' AS was, count(DISTINCT book_id) AS anzahl FROM betroffen
UNION ALL SELECT 'betroffene Codes', count(DISTINCT barcode) FROM betroffen
UNION ALL SELECT 'davon jetzt AVAILABLE', count(*) FROM barcode_inventory bi
          WHERE lower(bi.barcode) IN (SELECT barcode FROM betroffen) AND bi.status = 'AVAILABLE'
UNION ALL SELECT 'davon weiter bei Buch in Arbeit', count(DISTINCT barcode) FROM betroffen
          WHERE public.barcode_held_by_active_book(barcode)
UNION ALL SELECT 'noch übrig (muss 0 sein)', count(*) FROM books b
          WHERE b.reading_status IN ('in_stock', 'wishlist')
            AND (EXISTS (SELECT 1 FROM barcode_assignments ba WHERE ba.book_id = b.id AND ba.freed_at IS NULL)
              OR EXISTS (SELECT 1 FROM book_barcodes bb WHERE bb.book_id = b.id));

SELECT reading_status, barcode, title_display, book_id,
       public.barcode_held_by_active_book(barcode) AS code_weiter_bei_in_progress
FROM betroffen
ORDER BY barcode, title_display;

-- Probelauf: nichts wird gespeichert. Für den echten Lauf durch COMMIT; ersetzen.
ROLLBACK;

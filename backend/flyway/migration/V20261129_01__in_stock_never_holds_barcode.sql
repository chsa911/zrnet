-- Harte Regel: Ein Buch mit reading_status 'in_stock' oder 'wishlist' hat
-- NIE einen Barcode.
--
-- Lifecycle (V20261107_02): Upload -> in_stock -> Registrierung (Barcode)
-- -> in_progress -> finished | abandoned | lost.
-- Einen Barcode hat also ausschließlich ein Buch in_progress.
--
-- Bisher abgesichert:
--   * offene Zeile in barcode_assignments nur bei in_progress
--     (trg_prevent_open_assignment_unless_in_progress, V20260212_03)
--   * kein Link in book_barcodes bei finished / abandoned / lost
--     (trg_prevent_barcode_link_on_final_book, V20261103_01 / V20261107_01)
-- Lücke: ein Link in book_barcodes auf ein in_stock / wishlist Buch war
-- erlaubt. Diese Migration schließt sie.
--
-- Die App setzt bei der Registrierung zuerst reading_status = 'in_progress'
-- und verknüpft erst danach den Barcode (booksPgController assignBarcodeTx),
-- ist also nicht betroffen.
--
-- VORHER bestehende Fälle bereinigen: in_stock_mit_barcode_bereinigen.sql.
-- Die Migration bricht ab, solange noch welche da sind.
-- Mehrfach ausführbar.

BEGIN;

DO $$
DECLARE n int;
BEGIN
  SELECT count(*) INTO n
  FROM public.book_barcodes bb
  JOIN public.books b ON b.id = bb.book_id
  WHERE b.reading_status IN ('in_stock', 'wishlist');

  IF n > 0 THEN
    RAISE EXCEPTION 'Es gibt noch % Barcode-Links auf in_stock/wishlist Bücher. Erst in_stock_mit_barcode_bereinigen.sql ausführen.', n;
  END IF;
END $$;

-- Funktion 1:1 aus V20261107_01, nur um in_stock / wishlist erweitert.
CREATE OR REPLACE FUNCTION public.prevent_barcode_link_on_final_book()
RETURNS trigger
LANGUAGE plpgsql
AS $function$
DECLARE st text;
BEGIN
  SELECT reading_status INTO st FROM public.books WHERE id = NEW.book_id;
  IF st IN ('finished', 'abandoned', 'lost') THEN
    RAISE EXCEPTION
      'Barcode link forbidden: book % has reading_status=% (barcode=%). Finished/abandoned/lost books never hold a barcode.',
      NEW.book_id, st, NEW.barcode
      USING ERRCODE = '23514'; -- check_violation
  END IF;
  IF st IN ('in_stock', 'wishlist') THEN
    RAISE EXCEPTION
      'Barcode link forbidden: book % has reading_status=% (barcode=%). Only in_progress books hold a barcode; set in_progress first.',
      NEW.book_id, st, NEW.barcode
      USING ERRCODE = '23514'; -- check_violation
  END IF;
  RETURN NEW;
END;
$function$;

-- Trigger existiert schon (V20261103_01); sicherheitshalber neu anlegen.
DROP TRIGGER IF EXISTS trg_prevent_barcode_link_on_final_book ON public.book_barcodes;
CREATE TRIGGER trg_prevent_barcode_link_on_final_book
BEFORE INSERT OR UPDATE OF book_id, barcode
ON public.book_barcodes
FOR EACH ROW
EXECUTE FUNCTION public.prevent_barcode_link_on_final_book();

COMMIT;

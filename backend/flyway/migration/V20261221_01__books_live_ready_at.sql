-- books.live_ready_at: Zeitpunkt, zu dem ein hochgeladenes Buch im Register-Menü
-- "fürs Live" vorbereitet wurde (alle Live-Werte da: Titel, Autor, Verlag, Seiten,
-- Preis, Ausgabe von – aber noch ohne Breite und Barcode).
--
-- Kein eigener reading_status: das Buch bleibt in_stock. Die Live-Warteschlange
-- (/live, /live/box) zeigt nur in_stock-Bücher ohne Barcode MIT live_ready_at.
-- Im Live folgt dann in_progress (Breite -> Barcode) oder abandoned (Müll).
--
-- Mehrfach ausführbar.

BEGIN;

ALTER TABLE public.books ADD COLUMN IF NOT EXISTS live_ready_at timestamptz NULL;

COMMENT ON COLUMN public.books.live_ready_at IS 'Fürs Live vorbereitet am (Register-Menü, ohne Barcode); Buch bleibt in_stock bis zur Entscheidung im Live';

GRANT UPDATE (live_ready_at) ON public.books TO rxlog_app;

COMMIT;

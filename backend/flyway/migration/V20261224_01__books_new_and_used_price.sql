-- Preise fürs Live-Roulette:
--   purchase_price_unknown  Kaufpreis ist nicht mehr bekannt (ältere Bücher). Das Buch ist
--                           trotzdem live-fähig, im Live fällt nur das Spiel "Paid" weg.
--   new_price               Neupreis (Ladenpreis) in der Währung der Ausgabe
--   new_price_currency      'EUR' oder 'DM' (ältere Ausgaben)
--   new_price_source        'book' (vom Buch abgelesen), 'dnb' (Katalog der Deutschen
--                           Nationalbibliothek) oder 'research'
--   used_price_median       Median der gebrauchten Angebote auf eBay.de in Euro
--   used_price_count        Anzahl der Angebote, aus denen der Median stammt
--   used_price_checked_at   wann zuletzt abgefragt (auch wenn nichts gefunden wurde)
--
-- Mehrfach ausführbar.

BEGIN;

ALTER TABLE public.books ADD COLUMN IF NOT EXISTS purchase_price_unknown boolean NOT NULL DEFAULT false;
ALTER TABLE public.books ADD COLUMN IF NOT EXISTS new_price numeric(8,2) NULL;
ALTER TABLE public.books ADD COLUMN IF NOT EXISTS new_price_currency text NULL;
ALTER TABLE public.books ADD COLUMN IF NOT EXISTS new_price_source text NULL;
ALTER TABLE public.books ADD COLUMN IF NOT EXISTS used_price_median numeric(8,2) NULL;
ALTER TABLE public.books ADD COLUMN IF NOT EXISTS used_price_count integer NULL;
ALTER TABLE public.books ADD COLUMN IF NOT EXISTS used_price_checked_at timestamptz NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'books_new_price_nonneg') THEN
    ALTER TABLE public.books ADD CONSTRAINT books_new_price_nonneg
      CHECK (new_price IS NULL OR new_price >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'books_new_price_currency_chk') THEN
    ALTER TABLE public.books ADD CONSTRAINT books_new_price_currency_chk
      CHECK (new_price_currency IS NULL OR new_price_currency IN ('EUR', 'DM'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'books_new_price_source_chk') THEN
    ALTER TABLE public.books ADD CONSTRAINT books_new_price_source_chk
      CHECK (new_price_source IS NULL OR new_price_source IN ('book', 'dnb', 'research'));
  END IF;
END $$;

COMMENT ON COLUMN public.books.purchase_price_unknown IS 'Kaufpreis unbekannt: Buch trotzdem live-fähig, Spiel "Paid" entfällt';
COMMENT ON COLUMN public.books.new_price IS 'Neupreis (Ladenpreis) in new_price_currency';
COMMENT ON COLUMN public.books.new_price_currency IS 'EUR oder DM';
COMMENT ON COLUMN public.books.new_price_source IS 'book | dnb | research';
COMMENT ON COLUMN public.books.used_price_median IS 'Median gebrauchter Angebote auf eBay.de (EUR)';
COMMENT ON COLUMN public.books.used_price_count IS 'Anzahl Angebote für used_price_median';
COMMENT ON COLUMN public.books.used_price_checked_at IS 'Letzte eBay-Abfrage';

GRANT UPDATE (purchase_price_unknown, new_price, new_price_currency, new_price_source,
              used_price_median, used_price_count, used_price_checked_at)
  ON public.books TO rxlog_app;

COMMIT;

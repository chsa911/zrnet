-- books.purchase_price: was das Buch gekostet hat (z. B. Flohmarkt), in Euro.
-- Wird in der TikTok-Vorbereitung (/live/box) erfasst und vom Preis-Roulette in der
-- Live-Ansicht (/live, gesteuert über /live/control) als echter Preis benutzt.
-- Upload und Registrierung bleiben unverändert.
--
-- Mehrfach ausführbar.

BEGIN;

ALTER TABLE public.books ADD COLUMN IF NOT EXISTS purchase_price numeric(8,2) NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'books_purchase_price_nonneg') THEN
    ALTER TABLE public.books ADD CONSTRAINT books_purchase_price_nonneg
      CHECK (purchase_price IS NULL OR purchase_price >= 0);
  END IF;
END $$;

COMMENT ON COLUMN public.books.purchase_price IS 'Kaufpreis in Euro (z. B. Flohmarkt), für das Preis-Roulette im TikTok-Live';

GRANT UPDATE (purchase_price) ON public.books TO rxlog_app;

COMMIT;

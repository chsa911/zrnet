-- GND-Nummer des Autors (Gemeinsame Normdatei der Deutschen Nationalbibliothek).
-- Die DNB verknüpft jede ISBN mit der GND-Nummer des Autors; darüber werden Autoren
-- eindeutig zugeordnet (backend/services/wikidataAuthors.js), auch wenn sie nicht
-- in Wikidata stehen. Format: Ziffern, ggf. mit X oder Bindestrich (z. B. 118540238, 1043234567, 4013-5).
-- Eindeutig pro Autor: eine doppelte GND-Nummer zeigt eine Autoren-Dublette an.
--
-- Mehrfach ausführbar.

BEGIN;

ALTER TABLE public.authors ADD COLUMN IF NOT EXISTS gnd_id text NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'authors_gnd_id_format_chk') THEN
    ALTER TABLE public.authors ADD CONSTRAINT authors_gnd_id_format_chk
      CHECK (gnd_id IS NULL OR gnd_id ~ '^[0-9X-]+$');
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS authors_gnd_id_uq ON public.authors (gnd_id) WHERE gnd_id IS NOT NULL;

COMMENT ON COLUMN public.authors.gnd_id IS 'GND-Nummer (Deutsche Nationalbibliothek), eindeutig pro Autor';

COMMIT;

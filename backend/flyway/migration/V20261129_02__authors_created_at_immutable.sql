-- authors.created_at = Zeitpunkt, an dem der Autor NEU angelegt wurde.
-- Wird nur beim INSERT gesetzt. Das Erfassen eines Buchs mit einem bestehenden
-- Autor (Autocomplete, Namenstreffer, ON CONFLICT DO UPDATE) ändert ihn nicht.
-- Dieser Trigger stellt sicher, dass kein UPDATE (App, Skript, Merge) ihn
-- nachträglich überschreiben kann.

CREATE OR REPLACE FUNCTION public.authors_keep_created_at()
RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.created_at := OLD.created_at;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_authors_keep_created_at ON public.authors;
CREATE TRIGGER trg_authors_keep_created_at
BEFORE UPDATE OF created_at ON public.authors
FOR EACH ROW
WHEN (NEW.created_at IS DISTINCT FROM OLD.created_at)
EXECUTE FUNCTION public.authors_keep_created_at();

COMMENT ON COLUMN public.authors.created_at IS
  'Zeitpunkt der Neuanlage des Autors. Unveränderlich; Erfassen eines bestehenden Autors ändert ihn nicht. Altbestand vor dem 21.05.2026 trägt das Importdatum.';
COMMENT ON COLUMN public.authors.last_updated_at IS
  'Letzte inhaltliche Änderung am Autor-Datensatz.';

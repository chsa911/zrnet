-- =====================================================================
-- Doppelte Lagereinträge entfernen – Runde 2 (29.11.2026)
--
-- Ein Lagereintrag (in_stock) gilt als Dublette eines in_progress-Buchs, wenn:
--   * gleiche ISBN (ISBN-13 / ISBN-10 / isbn13_raw normalisiert), UND
--   * Lagereintrag SICHER VOR der Registrierung angelegt
--       (in_stock.added_at < coalesce(in_progress.registered_at, added_at),
--        und das Registrierungsdatum ist KEIN Massendatum), UND
--   * Seitenzahl gleich ODER höchstens 5 Seiten Abstand
--     ODER Seitenzahl fehlt auf einer Seite und Autor + Titelanfang gleich.
--
-- Massendatum = Zeitstempel, der bei >= 5 Büchern exakt gleich ist
-- (2025-12-27 19:54:37.518 Altbestand, 2026-11-11 Import). Er ist nur eine
-- Obergrenze, die Reihenfolge ist damit nicht sicher -> Paar wird gar nicht
-- erst Kandidat (in dubletten_in_stock_in_progress_finden.sql = "unsicher").
--
-- Übersprungen (bitte selbst prüfen), wenn
--   * ein Lagereintrag zu mehreren in_progress-Büchern passt oder umgekehrt
--     (mehrere Exemplare – Zuordnung nicht eindeutig)
--
-- Pro Paar:
--   - leere Felder des registrierten Buchs (ISBN-13/-10, Kauf-Link, Sprache)
--     werden aus dem Lagereintrag ergänzt (Seitenzahl wird NICHT angefasst)
--   - Lagereintrag wird gesichert in books_lager_dubletten_backup_20261129
--     (Spalte ersetzt_durch = id des registrierten Buchs) und dann gelöscht
--
-- REIHENFOLGE:
--   1. Probelauf (ROLLBACK, nichts wird gespeichert):
--        psql "$DB" -v ON_ERROR_STOP=1 -f buecher_lager_dubletten_entfernen_2.sql
--      -> letzte Ergebnisliste prüfen. Spalte cover_zeile enthält die
--         "take ..."-Zeilen für das Cover-Skript.
--   2. Cover auf dem Server übernehmen (wie bei dubletten_cover_uebernehmen.sh,
--      mit den take-Zeilen aus Schritt 1)
--   3. Echt:
--        sed 's/^ROLLBACK;$/COMMIT;/' buecher_lager_dubletten_entfernen_2.sql | psql "$DB" -v ON_ERROR_STOP=1
-- =====================================================================

BEGIN;

-- ---- ISBN-Kern je Buch ----------------------------------------------------
CREATE TEMP TABLE kern ON COMMIT DROP AS
SELECT DISTINCT b.id,
       CASE WHEN length(n.x) = 13 THEN left(n.x, 12)
            WHEN length(n.x) = 10 THEN '978' || left(n.x, 9) END AS kern
FROM books b
CROSS JOIN LATERAL (VALUES (b.isbn13), (b.isbn10), (b.isbn13_raw)) v(raw)
CROSS JOIN LATERAL (SELECT regexp_replace(upper(coalesce(v.raw, '')), '[^0-9X]', '', 'g') AS x) n
WHERE length(n.x) IN (10, 13)
  AND b.reading_status IN ('in_stock', 'in_progress');

-- ---- Massendaten --------------------------------------------------------------
CREATE TEMP TABLE massen ON COMMIT DROP AS
SELECT ts FROM (
  SELECT registered_at AS ts FROM books WHERE registered_at IS NOT NULL
  UNION ALL SELECT added_at FROM books WHERE added_at IS NOT NULL
) x GROUP BY ts HAVING count(*) >= 5;

-- ---- Kandidaten -------------------------------------------------------------
CREATE TEMP TABLE kandidat ON COMMIT DROP AS
WITH t AS (
  SELECT b.id, b.reading_status, b.pages, b.author_id, b.title_display, b.added_at,
         coalesce(b.registered_at, b.added_at) AS reg_at,
         left(regexp_replace(lower(coalesce(b.title_display, '')), '[^a-zäöüß0-9]', '', 'g'), 12) AS titel_kurz
  FROM books b
  WHERE b.reading_status IN ('in_stock', 'in_progress')
)
SELECT DISTINCT
       s.id AS stub_id, p.id AS book_id,
       s.title_display AS titel_in_stock, p.title_display AS titel_in_progress,
       s.pages AS seiten_in_stock, p.pages AS seiten_in_progress,
       CASE WHEN s.pages = p.pages THEN 'Seiten gleich'
            WHEN abs(s.pages - p.pages) <= 5 THEN 'Seiten ±5'
            ELSE 'Seiten fehlen, Autor+Titel gleich' END AS grund
FROM t s
JOIN kern ks ON ks.id = s.id
JOIN kern kp ON kp.kern = ks.kern
JOIN t p ON p.id = kp.id
WHERE s.reading_status = 'in_stock'
  AND p.reading_status = 'in_progress'
  AND s.added_at < p.reg_at
  AND p.reg_at NOT IN (SELECT ts FROM massen)
  AND (   abs(s.pages - p.pages) <= 5
       OR (    (s.pages IS NULL OR p.pages IS NULL)
           AND s.author_id = p.author_id
           AND length(s.titel_kurz) >= 5
           AND s.titel_kurz = p.titel_kurz));

-- ---- nur eindeutige Paare ---------------------------------------------------
-- (in_stock hat nie einen Barcode – geprüft am 29.11.2026, 0 Fälle)
CREATE TEMP TABLE ok ON COMMIT DROP AS
SELECT k.*
FROM kandidat k
WHERE (SELECT count(*) FROM kandidat x WHERE x.stub_id = k.stub_id) = 1
  AND (SELECT count(*) FROM kandidat x WHERE x.book_id = k.book_id) = 1;

-- ---- Sicherung --------------------------------------------------------------
CREATE TABLE IF NOT EXISTS books_lager_dubletten_backup_20261129 AS
  SELECT b.*, NULL::uuid AS ersetzt_durch, now() AS entfernt_am FROM books b WITH NO DATA;
INSERT INTO books_lager_dubletten_backup_20261129
  SELECT b.*, o.book_id, now()
  FROM books b JOIN ok o ON o.stub_id = b.id;

-- ---- leere Felder des registrierten Buchs ergänzen -------------------------
UPDATE books b SET
  isbn13            = coalesce(b.isbn13, s.isbn13),
  isbn10            = coalesce(b.isbn10, s.isbn10),
  purchase_url      = coalesce(b.purchase_url, s.purchase_url),
  original_language = coalesce(b.original_language, s.original_language)
FROM ok o JOIN books s ON s.id = o.stub_id
WHERE b.id = o.book_id
  AND (b.isbn13 IS NULL OR b.isbn10 IS NULL OR b.purchase_url IS NULL OR b.original_language IS NULL);

-- ---- Lagereinträge löschen --------------------------------------------------
DELETE FROM books b USING ok o WHERE b.id = o.stub_id;

-- ---- Ergebnis ---------------------------------------------------------------
SELECT 'Kandidaten'                              AS was, count(*) AS anzahl FROM kandidat
UNION ALL SELECT '  davon Seiten gleich',             count(*) FROM kandidat WHERE grund = 'Seiten gleich'
UNION ALL SELECT '  davon Seiten ±5',                 count(*) FROM kandidat WHERE grund = 'Seiten ±5'
UNION ALL SELECT '  davon Seiten fehlen, Autor+Titel', count(*) FROM kandidat WHERE grund LIKE 'Seiten fehlen%'
UNION ALL SELECT 'Lagereinträge entfernt',            count(*) FROM ok
UNION ALL SELECT 'übersprungen (mehrdeutig)', count(*) FROM kandidat WHERE stub_id NOT IN (SELECT stub_id FROM ok)
UNION ALL SELECT 'Bücher jetzt in_stock',             count(*) FROM books WHERE reading_status = 'in_stock';

-- Liste aller Kandidaten: was entfernt wird und was übersprungen wurde
SELECT CASE WHEN o.stub_id IS NOT NULL THEN 'entfernt' ELSE 'ÜBERSPRUNGEN' END AS status,
       k.grund, k.titel_in_stock, k.titel_in_progress,
       k.seiten_in_stock, k.seiten_in_progress,
       k.stub_id AS id_in_stock, k.book_id AS id_in_progress,
       CASE WHEN o.stub_id IS NOT NULL
            THEN 'take ' || k.stub_id || ' ' || k.book_id || ' "' || replace(coalesce(k.titel_in_progress, ''), '"', '') || '"'
       END AS cover_zeile
FROM kandidat k
LEFT JOIN ok o ON o.stub_id = k.stub_id AND o.book_id = k.book_id
ORDER BY (o.stub_id IS NULL), k.grund, k.titel_in_stock;

-- Probelauf: nichts wird gespeichert. Für den echten Lauf durch COMMIT; ersetzen.
ROLLBACK;

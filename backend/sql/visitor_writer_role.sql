-- backend/sql/visitor_writer_role.sql
--
-- Database role for visitor writes (guest comments, newsletter sign-up).
-- It may only ADD rows to these two tables: no reading, no changing, no
-- deleting. Everything else stays with the admin connection (DATABASE_URL).
-- The server uses this role via VISITOR_DATABASE_URL (see server.js).
--
-- Run ONCE in the Neon SQL Editor, logged in as the database owner
-- (neondb_owner), with database "rxlog" selected.
--
-- IMPORTANT: create this role with SQL, not in the Neon Console. Roles from
-- the Console get admin rights (neon_superuser); roles created with SQL get
-- only what is granted below.
--
-- Step 1: replace PASSWORT_HIER with a long random password (at least 12
-- characters, upper/lower case, digits, symbols), e.g. from
--   openssl rand -base64 24
-- and run this statement on its own. Don't save the password in this file.

CREATE ROLE visitor_writer LOGIN PASSWORD 'PASSWORT_HIER';

-- Step 2: run the rest.

-- start from nothing
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM visitor_writer;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM visitor_writer;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM visitor_writer;

GRANT CONNECT ON DATABASE rxlog TO visitor_writer;
GRANT USAGE ON SCHEMA public TO visitor_writer;

-- guest comments: add new ones only
GRANT INSERT ON public.book_comments TO visitor_writer;
-- "does this book exist?" check before storing a comment: only the id column
GRANT SELECT (id) ON public.books TO visitor_writer;

-- newsletter sign-up: add new ones only (no read access to the addresses;
-- duplicates are caught by the unique index and treated as success)
GRANT INSERT ON public.newsletter_subscriptions TO visitor_writer;

-- if a table numbers its rows with a sequence, allow drawing the next number
DO $$
DECLARE
  t text;
  s text;
BEGIN
  FOREACH t IN ARRAY ARRAY['public.book_comments', 'public.newsletter_subscriptions'] LOOP
    FOR s IN
      SELECT pg_get_serial_sequence(t, a.attname)
      FROM pg_attribute a
      WHERE a.attrelid = t::regclass AND a.attnum > 0 AND NOT a.attisdropped
    LOOP
      IF s IS NOT NULL THEN
        EXECUTE format('GRANT USAGE ON SEQUENCE %s TO visitor_writer', s);
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- Check (should list exactly the rights above):
-- SELECT table_name, privilege_type FROM information_schema.role_table_grants WHERE grantee = 'visitor_writer';
-- SELECT table_name, column_name, privilege_type FROM information_schema.column_privileges WHERE grantee = 'visitor_writer';

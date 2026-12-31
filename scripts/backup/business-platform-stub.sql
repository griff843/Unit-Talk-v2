-- The parts of Supabase that Unit Talk's schema refers to, so it restores on plain PostgreSQL.
-- Used only for the throwaway check. A real Supabase project already has all of it.
create role anon nologin;
create role authenticated nologin;
create role authenticator nologin;
create role service_role nologin bypassrls;
create role supabase_admin nologin;
create role supabase_auth_admin nologin;
create role supabase_storage_admin nologin;
create role dashboard_user nologin;
create schema extensions; create schema auth; create schema storage; create schema cron; create schema vault;
create extension pgcrypto schema extensions; create extension "uuid-ossp" schema extensions;
create extension pg_trgm schema extensions;
create publication supabase_realtime;
create function auth.uid() returns uuid language sql stable as 'select null::uuid';
create function auth.role() returns text language sql stable as 'select null::text';
create function auth.jwt() returns jsonb language sql stable as 'select null::jsonb';
grant usage on schema extensions, auth to anon, authenticated, service_role;

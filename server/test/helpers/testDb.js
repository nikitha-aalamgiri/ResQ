/**
 * A real PostgreSQL (PGlite) running inside the test process, dressed up like Supabase:
 * the same roles, an auth and a storage schema, and the automatic grants that some
 * Supabase projects add. Nothing here can reach the real project.
 *
 * It has ONE connection, so it runs one statement at a time. Real racing between
 * connections is tested by the live tests.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { pgcrypto } from '@electric-sql/pglite/contrib/pgcrypto';
import { uuid_ossp } from '@electric-sql/pglite/contrib/uuid_ossp';

const here = path.dirname(fileURLToPath(import.meta.url));
const SQL_DIR = path.resolve(here, '../../../supabase');
const OLD_SQL_DIR = path.resolve(here, '../fixtures/before-006');

export const readSql = (file) => fs.readFileSync(path.join(SQL_DIR, file), 'utf8').replace(/\r\n/g, '\n');
const readOldSql = (file) => fs.readFileSync(path.join(OLD_SQL_DIR, file), 'utf8').replace(/\r\n/g, '\n');
export const MIGRATION_006 = 'migrations/006_sos_source_of_truth.sql';
export const MIGRATION_007 = 'migrations/007_location_source.sql';

const SUPABASE_STUB = `
  CREATE ROLE anon NOLOGIN;
  CREATE ROLE authenticated NOLOGIN;
  CREATE ROLE service_role NOLOGIN BYPASSRLS;
  CREATE SCHEMA auth;
  CREATE TABLE auth.users (
    id uuid PRIMARY KEY, email text, phone text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb
  );
  CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
    AS $$ SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
  CREATE SCHEMA storage;
  CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean DEFAULT false);
  CREATE PUBLICATION supabase_realtime;
  GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
  -- The unfriendly case: the project opens every new object to everyone.
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
  ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
`;

export async function emptyDb() {
  const db = await PGlite.create({ extensions: { pgcrypto, uuid_ossp } });
  await db.exec(SUPABASE_STUB);
  return db;
}

/** What a new project gets today: schema, rls, 005 and (optionally) seed. */
export async function freshDb({ seed = true } = {}) {
  const db = await emptyDb();
  await db.exec(readSql('schema.sql'));
  await db.exec(readSql('rls.sql'));
  await db.exec(readSql('migrations/005_offline_foundation.sql'));
  if (seed) await db.exec(readSql('seed.sql'));
  return db;
}

/** The database as it was before migration 006, including the hand-made photo bucket. */
export async function databaseBefore006() {
  const db = await emptyDb();
  await db.exec(readOldSql('schema.sql'));
  await db.exec(readOldSql('rls.sql'));
  await db.exec(readSql('migrations/005_offline_foundation.sql'));
  await db.exec(readOldSql('seed.sql'));
  await db.exec(`INSERT INTO storage.buckets (id, name, public) VALUES ('sos-photos', 'sos-photos', true)`);
  return db;
}

/** Runs one query as a Supabase role, the way the Supabase API does. */
export async function asRole(db, role, sql, params = [], userId = '') {
  return db.transaction(async (tx) => {
    await tx.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [userId]);
    await tx.exec(`SET LOCAL ROLE ${role}`);
    return tx.query(sql, params);
  });
}

let nextPerson = 1;
/** Adds a person the way a sign-up does, then gives them their role. Returns the id. */
export async function addPerson(db, role = 'citizen', extra = {}) {
  const id = `aaaaaaaa-0000-4000-8000-${String(nextPerson++).padStart(12, '0')}`;
  await db.query('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [id, `${id}@example.com`]);
  await db.query(
    'UPDATE profiles SET role = $2::user_role, full_name = $3, phone = $4, agency_name = $5 WHERE id = $1',
    [id, role, extra.full_name ?? `Test ${role}`, extra.phone ?? null, extra.agency_name ?? null]
  );
  return id;
}

const CATALOG = {
  columns: `SELECT table_name, column_name, data_type, udt_name, is_nullable, column_default
            FROM information_schema.columns WHERE table_schema = 'public' ORDER BY 1, 2`,
  types: `SELECT t.typname, e.enumlabel, e.enumsortorder FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid ORDER BY 1, 3`,
  constraints: `SELECT conrelid::regclass::text AS tbl, conname, pg_get_constraintdef(oid) AS def
                FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype <> 'n' ORDER BY 1, 2`,
  indexes: `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY 1`,
  triggers: `SELECT tgrelid::regclass::text AS tbl, tgname, pg_get_triggerdef(oid) AS def
             FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1, 2`,
  policies: `SELECT tablename, policyname, cmd, roles::text, qual, with_check FROM pg_policies ORDER BY 1, 2`,
  functions: `SELECT p.oid::regprocedure::text AS fn, pg_get_functiondef(p.oid) AS def,
                (SELECT array_agg(a::text ORDER BY a::text) FROM unnest(p.proacl) a) AS acl
              FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.prolang <> (SELECT oid FROM pg_language WHERE lanname = 'c')
              ORDER BY 1`,
  tableGrants: `SELECT relname, relrowsecurity, (SELECT array_agg(a::text ORDER BY a::text) FROM unnest(relacl) a) AS acl
                FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'S') ORDER BY 1`,
};

/** The structure of the database: tables, types, rules, functions and who may use them. */
export async function structure(db) {
  const out = {};
  for (const [name, sql] of Object.entries(CATALOG)) out[name] = (await db.query(sql)).rows;
  return out;
}

/** The structure plus every row and the SOS counter. Two equal snapshots = nothing changed. */
export async function snapshot(db) {
  const out = await structure(db);
  const tables = await db.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`);
  out.rows = {};
  for (const { tablename } of tables.rows) {
    const { rows } = await db.query(`SELECT to_jsonb(t) AS row FROM public.${tablename} t ORDER BY to_jsonb(t)::text`);
    out.rows[tablename] = rows.map((r) => r.row);
  }
  out.buckets = (await db.query('SELECT * FROM storage.buckets ORDER BY id')).rows;
  out.counter = (await db.query('SELECT last_value::text, is_called FROM sos_id_seq')).rows;
  return out;
}

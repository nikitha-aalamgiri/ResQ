/**
 * Migration 007 on a real PostgreSQL (PGlite) in memory: on the database as it is today
 * (006 has run), on a fresh install, run twice, stopped halfway, and before 006.
 */
import './offline-env.js'; // must stay first: no live database in tests
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIGRATION_006, MIGRATION_007, readSql, freshDb, databaseBefore006, asRole, addPerson, structure, snapshot,
} from './helpers/testDb.js';

const migration = readSql(MIGRATION_007);

/** The live database today: 006 has run, 007 has not. */
async function databaseBefore007() {
  const db = await databaseBefore006();
  await db.exec(readSql(MIGRATION_006));
  return db;
}
async function upgradedDb() {
  const db = await databaseBefore007();
  await db.exec(migration);
  return db;
}
async function runAndFail(db, sql) {
  const error = await db.exec(sql).then(() => null, (err) => err);
  await db.exec('ROLLBACK');
  return error;
}

// Exactly the names that the server code from before 007 sends. The Supabase API passes
// arguments by name, so this is the call that must go on working.
const OLD_CALL = [
  'p_client_request_id', 'p_citizen_id', 'p_citizen_name', 'p_citizen_phone', 'p_priority', 'p_emergency_type', 'p_people_count',
  'p_anyone_injured', 'p_special_needs', 'p_latitude', 'p_longitude', 'p_address', 'p_landmark',
];
async function createSos(db, citizen, extra = {}, role = 'service_role') {
  const args = {
    p_client_request_id: crypto.randomUUID(), p_citizen_id: citizen, p_citizen_name: 'x', p_citizen_phone: '', p_priority: 'high',
    p_emergency_type: 'x', p_people_count: 1, p_anyone_injured: false, p_special_needs: null, p_latitude: 17, p_longitude: 78,
    p_address: 'x', p_landmark: null, ...extra,
  };
  const names = Object.keys(args);
  const { rows } = await asRole(
    db, role, `SELECT public.create_sos(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) AS r`, Object.values(args), citizen
  );
  return { names, ...rows[0].r };
}
const versions = async (db) =>
  (await db.query(`SELECT pronargs::int AS n FROM pg_proc WHERE proname = 'create_sos' AND pronamespace = 'public'::regnamespace`)).rows.map((r) => r.n);

describe('Migration 007 on the database as it is today', () => {
  it('marks every old SOS as unknown, and changes nothing else in any row', async () => {
    const db = await databaseBefore007();
    const old = await snapshot(db);
    await db.exec(migration);
    const now = await snapshot(db);
    assert.ok(now.rows.sos_requests.length === 5 && now.rows.sos_requests.every((row) => row.location_source === 'unknown'));
    now.rows.sos_requests = now.rows.sos_requests.map(({ location_source, ...row }) => row);
    const sorted = (rows) => rows.map((row) => JSON.stringify(row)).sort();
    for (const table of Object.keys(old.rows)) assert.deepEqual(sorted(now.rows[table]), sorted(old.rows[table]), table);
    assert.deepEqual([now.buckets, now.counter], [old.buckets, old.counter]);
  });

  it('leaves exactly one create_sos, so Supabase cannot confuse two', async () => {
    const db = await databaseBefore007();
    assert.deepEqual(await versions(db), [13]);
    await db.exec(migration);
    assert.deepEqual(await versions(db), [14]);
  });

  it('the call of the server code from before 007 still works, and gives "unknown"', async () => {
    const db = await upgradedDb();
    const { names, result, sos } = await createSos(db, await addPerson(db));
    assert.deepEqual(names, OLD_CALL);
    assert.deepEqual([result, sos.location_source], ['OK', 'unknown']);
  });

  it('the new call saves gps, pin and words, and refuses anything else', async () => {
    const db = await upgradedDb();
    const citizen = await addPerson(db);
    for (const source of ['gps', 'pin', 'words', 'unknown']) {
      assert.equal((await createSos(db, citizen, { p_location_source: source })).sos.location_source, source);
    }
    assert.equal((await createSos(db, citizen, { p_location_source: null })).sos.location_source, 'unknown');
    await assert.rejects(createSos(db, citizen, { p_location_source: 'guess' }), /location_source_check/);
  });

  it('ends with the same structure as a fresh install', async () => {
    assert.deepEqual(await structure(await upgradedDb()), await structure(await freshDb()));
  });

  it('only the server may call create_sos', async () => {
    for (const db of [await upgradedDb(), await freshDb()]) {
      const citizen = await addPerson(db);
      for (const role of ['anon', 'authenticated']) {
        await assert.rejects(createSos(db, citizen, {}, role), /permission denied for function/, role);
        await assert.rejects(createSos(db, citizen, { p_location_source: 'gps' }, role), /permission denied for function/, role);
      }
      const { rows } = await db.query(`SELECT prosecdef, proconfig::text AS config FROM pg_proc WHERE proname = 'create_sos'`);
      assert.equal(rows[0].prosecdef, false);
      assert.match(rows[0].config, /search_path=/);
    }
  });
});

describe('Migration 007 run at the wrong time', () => {
  it('run twice, or on a fresh install: changes nothing', async () => {
    for (const db of [await upgradedDb(), await freshDb(), await freshDb({ seed: false })]) {
      await createSos(db, await addPerson(db), { p_location_source: 'gps' });
      const once = await snapshot(db);
      await db.exec(migration);
      assert.deepEqual(await snapshot(db), once);
    }
  });

  it('before 006: stops and changes nothing', async () => {
    const db = await databaseBefore006();
    const untouched = await snapshot(db);
    assert.match((await runAndFail(db, migration)).message, /MIGRATION_007_STOPPED/);
    assert.deepEqual(await snapshot(db), untouched);
  });

  it('stopped at any step: nothing at all has changed, and it can be run again', async () => {
    for (const marker of ['-- ==== STEP 2', '-- ==== STEP 3', 'CREATE OR REPLACE FUNCTION', 'REVOKE ALL', 'COMMIT;']) {
      const db = await databaseBefore007();
      const untouched = await snapshot(db);
      const broken = migration.replace(marker, `SELECT 1 / 0;\n${marker}`);
      assert.notEqual(broken, migration);
      assert.match((await runAndFail(db, broken)).message, /division by zero/, marker);
      assert.deepEqual(await snapshot(db), untouched, marker);
      await db.exec(migration);
      assert.deepEqual(await versions(db), [14]);
    }
  });

  it('schema.sql run on a database that has 006 but not 007 upgrades it, with one create_sos', async () => {
    const db = await databaseBefore007();
    await db.exec(readSql('schema.sql'));
    await db.exec(readSql('rls.sql'));
    assert.deepEqual(await versions(db), [14]);
    assert.deepEqual(await structure(db), await structure(await freshDb()));
  });
});

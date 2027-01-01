/**
 * Runs the real SQL files on a real PostgreSQL (PGlite) in memory.
 * Covers migration 006 on yesterday's database, on a fresh install, run twice, and
 * stopped halfway, plus who may call the new functions.
 */
import './offline-env.js'; // must stay first: no live database in tests
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIGRATION_006, MIGRATION_007, readSql, freshDb, emptyDb, databaseBefore006, asRole, addPerson, structure, snapshot,
} from './helpers/testDb.js';

const migration = readSql(MIGRATION_006);
const STATUSES = ['WAITING', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'RESCUED', 'RESOLVED'];

const enumNames = async (db) =>
  (await db.query(`SELECT unnest(enum_range(NULL::sos_status))::text AS s`)).rows.map((r) => r.s);
const statuses = async (db) =>
  Object.fromEntries((await db.query('SELECT id, status::text FROM sos_requests ORDER BY id')).rows.map((r) => [r.id, r.status]));
const newSosId = async (db) => (await db.query(`SELECT generate_sos_id() AS id`)).rows[0].id;

/** What the SQL Editor does when a script fails: report the error, keep nothing. */
async function runAndFail(db, sql) {
  let error;
  try {
    await db.exec(sql);
  } catch (err) {
    error = err;
  }
  await db.exec('ROLLBACK');
  return error;
}

describe('Migration 006 on the database as it was before', () => {
  let db;
  let before006;
  before(async () => {
    db = await databaseBefore006();
    before006 = await snapshot(db);
    await db.exec(migration);
  });

  it('renames the statuses and keeps every row', async () => {
    assert.deepEqual(await enumNames(db), STATUSES);
    assert.deepEqual(await statuses(db), {
      FQ1024: 'WAITING', FQ1025: 'ACCEPTED', FQ1026: 'ON_THE_WAY', FQ1027: 'WAITING', FQ1028: 'RESOLVED',
    });
  });

  it('changes nothing else in the existing rows', async () => {
    const after = await snapshot(db);
    const strip = ({ status, client_request_id, anyone_injured, language, ...rest }) => rest;
    for (const [table, rows] of Object.entries(before006.rows)) {
      if (table === 'sos_status_log') continue;
      const byText = (list) => list.map((r) => JSON.stringify(strip(r))).sort();
      assert.deepEqual(byText(after.rows[table]), byText(rows), table);
    }
    assert.deepEqual(after.buckets, before006.buckets);
  });

  it('gives every SOS exactly one starting history row with the right status', async () => {
    const { rows } = await db.query('SELECT sos_id, status::text FROM sos_status_log');
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.sos_id, r.status])), await statuses(db));
    assert.equal(rows.length, 5);
  });

  it('starts new IDs after the highest existing one', async () => {
    assert.equal(await newSosId(db), 'FQ1029');
  });

  it('together with 007, ends with exactly the same structure as a fresh install', async () => {
    await db.exec(readSql(MIGRATION_007));
    assert.deepEqual(await structure(db), await structure(await freshDb()));
  });
});

describe('Migration 006 run at the wrong time', () => {
  it('run twice: the second run changes nothing', async () => {
    const db = await databaseBefore006();
    await db.exec(migration);
    const once = await snapshot(db);
    await db.exec(migration);
    assert.deepEqual(await snapshot(db), once);
  });

  it('run on a fresh install, or after 007: stops and changes nothing', async () => {
    // Otherwise the old create_sos would come back next to the new one
    const upgraded = await databaseBefore006();
    await upgraded.exec(migration);
    await upgraded.exec(readSql(MIGRATION_007));
    for (const db of [await freshDb(), await freshDb({ seed: false }), upgraded]) {
      const untouched = await snapshot(db);
      assert.match((await runAndFail(db, migration)).message, /MIGRATION_006_NOT_NEEDED/);
      assert.deepEqual(await snapshot(db), untouched);
    }
  });

  it('never moves the SOS counter backwards', async () => {
    const db = await databaseBefore006();
    await db.query(`SELECT setval('sos_id_seq', 5000)`);
    await db.exec(migration);
    assert.equal(await newSosId(db), 'FQ5001');
  });

  it('uses the highest number, not the last in alphabetical order, and ignores odd IDs', async () => {
    const db = await databaseBefore006();
    for (const id of ['FQ999', 'FQ10050', 'LIVE-TEST-1', 'FQ7-old']) {
      await db.query(`INSERT INTO sos_requests (id, citizen_name, citizen_phone, emergency_type, latitude, longitude, address)
                      VALUES ($1, 'x', '', 'x', 1, 1, 'x')`, [id]);
    }
    await db.exec(migration);
    assert.equal(await newSosId(db), 'FQ10051');
  });
});

describe('Migration 006 stopped halfway', () => {
  const steps = [...migration.matchAll(/^-- ==== STEP (\d+)/gm)].map((m) => m[1]);
  const points = [...steps.slice(1).map((n) => `before step ${n}`), 'at the very end'];

  it('has the steps this test expects', () => assert.equal(steps.length, 8));

  for (const [i, point] of points.entries()) {
    it(`fails ${point}: nothing at all has changed`, async () => {
      const marker = i < steps.length - 1 ? `-- ==== STEP ${steps[i + 1]}` : 'COMMIT;';
      const broken = migration.replace(marker, `SELECT 1 / 0;\n${marker}`);
      assert.notEqual(broken, migration);

      const db = await databaseBefore006();
      const untouched = await snapshot(db);
      const error = await runAndFail(db, broken);
      assert.match(error?.message ?? 'no error', /division by zero/);
      assert.deepEqual(await snapshot(db), untouched);

      // and the repaired file still works afterwards
      await db.exec(migration);
      assert.deepEqual(await enumNames(db), STATUSES);
    });
  }

  it('stops, and changes nothing, if a row is "cancelled"', async () => {
    const db = await databaseBefore006();
    await db.exec(`ALTER TABLE sos_requests DISABLE TRIGGER trg_guard_sos_status;
                   UPDATE sos_requests SET status = 'cancelled' WHERE id = 'FQ1027';
                   ALTER TABLE sos_requests ENABLE TRIGGER trg_guard_sos_status;`);
    const untouched = await snapshot(db);
    assert.match((await runAndFail(db, migration)).message, /MIGRATION_006_STOPPED.*FQ1027/);
    assert.deepEqual(await snapshot(db), untouched);
  });
});

describe('Setup files', () => {
  it('schema.sql refuses to run on a database that still needs 006', async () => {
    const db = await databaseBefore006();
    const untouched = await snapshot(db);
    assert.match((await runAndFail(db, readSql('schema.sql'))).message, /OLD_DATABASE/);
    assert.deepEqual(await snapshot(db), untouched);
  });

  it('all setup files can be run again without changing anything', async () => {
    const db = await freshDb();
    const { rows: _r, ...once } = await snapshot(db);
    for (const file of ['schema.sql', 'rls.sql', 'migrations/005_offline_foundation.sql', 'seed.sql']) {
      await db.exec(readSql(file));
    }
    const { rows, ...twice } = await snapshot(db);
    assert.deepEqual(twice, once);
    assert.equal(rows.sos_requests.length, 5);
    assert.equal(rows.sos_status_log.length, 5);
  });

  it('seeding again after a demo SOS moved on does not fail or undo it', async () => {
    const db = await freshDb();
    await db.exec(`UPDATE sos_requests SET status = 'ARRIVED' WHERE id = 'FQ1026'`);
    await db.exec(readSql('seed.sql'));
    assert.equal((await statuses(db)).FQ1026, 'ARRIVED');
  });
});

describe('Who may use the new functions', () => {
  const NEW_FUNCTIONS = ['create_sos', 'claim_sos', 'assign_sos', 'update_sos_status', 'generate_sos_id', 'guard_sos_status_transition'];
  const setups = {
    'after 006': async () => { const db = await databaseBefore006(); await db.exec(migration); return db; },
    'fresh install': () => freshDb(),
    'schema.sql alone, before rls.sql': async () => { const db = await emptyDb(); await db.exec(readSql('schema.sql')); return db; },
  };

  for (const [name, make] of Object.entries(setups)) {
    it(`${name}: only the server can call them, and search_path is fixed`, async () => {
      const db = await make();
      const { rows } = await db.query(
        `SELECT proname, prosecdef, proconfig::text AS config,
           has_function_privilege('anon', oid, 'EXECUTE') AS anon,
           has_function_privilege('authenticated', oid, 'EXECUTE') AS authenticated,
           has_function_privilege('service_role', oid, 'EXECUTE') AS server
         FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1)`,
        [NEW_FUNCTIONS]
      );
      assert.equal(rows.length, NEW_FUNCTIONS.length);
      for (const fn of rows) {
        assert.deepEqual(
          { anon: fn.anon, authenticated: fn.authenticated, server: fn.server, definer: fn.prosecdef },
          { anon: false, authenticated: false, server: true, definer: false },
          fn.proname
        );
        assert.match(fn.config ?? '', /search_path=/, fn.proname);
      }
    });
  }

  it('really refuses the calls, for a visitor, a citizen and an admin', async () => {
    const db = await freshDb();
    const citizen = await addPerson(db, 'citizen');
    const admin = await addPerson(db, 'admin');
    const calls = [
      [`SELECT create_sos(gen_random_uuid(), $1, 'x', '', 'high', 'x', 1, false, null, 1, 1, 'x', null)`],
      [`SELECT claim_sos('FQ1024', $1, '', '', null)`],
      [`SELECT assign_sos('FQ1024', $1, null, $1, '', '', null)`],
      [`SELECT update_sos_status('FQ1025', 'ON_THE_WAY', $1, true, '', null, null)`],
    ];
    const untouched = await snapshot(db);
    for (const [role, user] of [['anon', ''], ['authenticated', citizen], ['authenticated', admin]]) {
      for (const [sql] of calls) {
        await assert.rejects(asRole(db, role, sql, [citizen], user), /permission denied for function/, `${role}: ${sql}`);
      }
      await assert.rejects(asRole(db, role, `INSERT INTO sos_status_log (sos_id, status, message) VALUES ('FQ1024', 'WAITING', 'x')`, [], user), /permission denied/);
      await assert.rejects(asRole(db, role, `UPDATE sos_requests SET status = 'ACCEPTED'`, [], user), /permission denied/);
    }
    assert.deepEqual(await snapshot(db), untouched);
  });

  it('a fake table in another schema cannot trick them', async () => {
    const db = await freshDb();
    const responder = await addPerson(db, 'responder');
    await db.exec(`CREATE SCHEMA evil; CREATE TABLE evil.sos_requests (id text); CREATE TABLE evil.profiles (id uuid);
                   GRANT USAGE ON SCHEMA evil TO service_role; SET search_path = evil, public;`);
    const { rows } = await asRole(db, 'service_role', `SELECT public.claim_sos('FQ1024', $1, 'n', 'm', null) AS r`, [responder]);
    assert.equal(rows[0].r.result, 'OK');
    await db.exec('RESET search_path');
    assert.equal((await statuses(db)).FQ1024, 'ACCEPTED');
  });

  it('responders still see waiting and their own SOS, and nobody else\'s', async () => {
    const db = await freshDb();
    const vikram = '00000000-0000-0000-0000-000000000002';
    const { rows } = await asRole(db, 'authenticated', 'SELECT id FROM sos_requests ORDER BY id', [], vikram);
    assert.deepEqual(rows.map((r) => r.id), ['FQ1024', 'FQ1025', 'FQ1027']);
  });
});

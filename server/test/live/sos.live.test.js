/**
 * LIVE SOS test against the real Supabase project in server/.env. Needs migrations 006 and 007.
 * Run on purpose with `npm run test:live`. It is not part of `npm test`.
 *
 * It writes down the exact ID of everything BEFORE or as soon as it is created, in memory
 * and in a file in the temp folder, and deletes only those IDs. That also happens when a
 * test fails or when you press Ctrl+C. The SOS it makes say "LIVE TEST - IGNORE".
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';
import { startApi } from '../helpers/apiServer.js';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
dotenv.config({ path: path.join(serverDir, '.env'), quiet: true });
process.env.SMS_PROVIDER = 'mock'; // never send a real SMS from a test
process.env.SOS_LIMIT = '50'; // one test citizen sends more SOS than a person may
process.env.ENABLE_DEMO_AUTH = 'false';

const { SUPABASE_URL: url, SUPABASE_ANON_KEY: anonKey, SUPABASE_SERVICE_ROLE_KEY: serviceKey } = process.env;
if (!url || !anonKey || !serviceKey || /127\.0\.0\.1|localhost|your-project-id/.test(url)) {
  console.error('test:live needs a real SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY in server/.env');
  process.exit(1);
}

const noSession = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(url, serviceKey, noSession);
const visitor = () => createClient(url, anonKey, noSession);

const RESPONDERS = 50;
const BUCKET = 'sos-photos';
const NOBODY = '00000000-0000-4000-8000-000000000000';
const DEMO_ID = /^00000000-0000-0000-0000-00000000000[1-7]$/;
const runId = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const password = `Fake-${crypto.randomBytes(12).toString('base64url')}`;
const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

// ---------------------------------------------------------------------------
// The list of what THIS run made, and the cleanup
// ---------------------------------------------------------------------------
const made = { requestIds: [], sosIds: [], accounts: [] };
const listFile = path.join(os.tmpdir(), `resq-live-sos-${runId}.json`);
const remember = (kind, id) => {
  if (!made[kind].includes(id)) made[kind].push(id);
  fs.writeFileSync(listFile, JSON.stringify(made, null, 2)); // IDs only, no keys
};

let api;
let cleaning;

async function cleanUp() {
  const problems = [];
  const check = (what, { error }) => error && problems.push(`${what}: ${error.message}`);
  // Stop the server first, so that nothing is written while we delete
  await api?.stop();

  // An SOS can be saved although its answer got lost. Its request ID still finds it.
  if (made.requestIds.length) {
    const found = await admin.from('sos_requests').select('id').in('client_request_id', made.requestIds);
    check('find SOS', found);
    found.data?.forEach((row) => remember('sosIds', row.id));
  }

  for (const id of made.sosIds) {
    const files = await admin.storage.from(BUCKET).list(id); // this folder belongs to this SOS only
    check(`photos of ${id}`, files);
    const paths = (files.data || []).map((file) => `${id}/${file.name}`);
    if (paths.length) check(`photos of ${id}`, await admin.storage.from(BUCKET).remove(paths));
    check(`SMS log of ${id}`, await admin.from('sms_logs').delete().eq('sos_id', id));
    check(`SOS ${id}`, await admin.from('sos_requests').delete().eq('id', id)); // its history goes with it
  }

  for (const id of made.accounts) {
    if (DEMO_ID.test(id)) continue; // never a demo user
    check(`account ${id}`, await admin.auth.admin.deleteUser(id)); // the profile goes with it
  }

  // Look again: did it really go?
  if (made.sosIds.length) {
    const left = await admin.from('sos_requests').select('id').in('id', made.sosIds);
    check('check SOS', left);
    left.data?.forEach((row) => problems.push(`SOS ${row.id} is still there`));
  }
  if (made.accounts.length) {
    const left = await admin.from('profiles').select('id').in('id', made.accounts);
    check('check accounts', left);
    left.data?.forEach((row) => problems.push(`account ${row.id} is still there`));
  }

  if (problems.length === 0) fs.rmSync(listFile, { force: true });
  else console.error(`Not everything was deleted. The exact IDs are in ${listFile}`);
  console.log(`Cleanup: ${made.sosIds.length} SOS and ${made.accounts.length} accounts from this run, ${problems.length} problems.`);
  return problems;
}
const cleanUpOnce = () => (cleaning ??= cleanUp());

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => cleanUpOnce().finally(() => process.exit(1)));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
async function makeAccount(label, role = 'citizen') {
  const email = `resq-live-sos-${runId}-${label}@example.com`;
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true, // so no email goes to a fake address
    user_metadata: { full_name: `LIVE TEST ${label}` },
  });
  assert.ifError(error);
  remember('accounts', data.user.id);
  if (role !== 'citizen') {
    const changed = await admin.from('profiles').update({ role }).eq('id', data.user.id).select('role').single();
    assert.ifError(changed.error);
    assert.equal(changed.data.role, role);
  }
  return { id: data.user.id, email };
}

async function logIn(account) {
  const client = visitor();
  const { data, error } = await client.auth.signInWithPassword({ email: account.email, password });
  assert.ifError(error);
  return { ...account, client, token: data.session.access_token };
}

function sosBody(extra = {}) {
  const requestId = crypto.randomUUID();
  remember('requestIds', requestId); // before it is sent
  return {
    client_request_id: requestId,
    type: 'Trapped by Flood Water',
    people_count: 2,
    anyone_injured: false,
    latitude: 17.375,
    longitude: 78.4867,
    address: 'LIVE TEST - IGNORE',
    special_needs: 'LIVE TEST - IGNORE',
    ...extra,
  };
}

async function sendSOS(citizen, body = sosBody()) {
  const answer = await api.call('POST', '/api/sos', citizen.token, body);
  if (answer.body.sos?.id) remember('sosIds', answer.body.sos.id);
  return answer;
}

const historyOf = async (id) => {
  const { data, error } = await admin.from('sos_status_log').select('status, changed_by').eq('sos_id', id);
  assert.ifError(error);
  return data;
};
const setStatus = (id, who, status) => api.call('PATCH', `/api/sos/${id}/status`, who.token, { status });

// ---------------------------------------------------------------------------
describe('SOS against the live Supabase project', () => {
  let citizen;
  let first;
  let second;
  let responders;

  before(async () => {
    const ready = await admin.from('sos_requests').select('client_request_id, location_source').limit(1);
    assert.ifError(ready.error && new Error(`Run migrations 006 and 007 first. ${ready.error.message}`));

    api = await startApi(url);
    citizen = await logIn(await makeAccount('citizen'));
    first = await logIn(await makeAccount('responder-a', 'responder'));
    second = await logIn(await makeAccount('responder-b', 'responder'));

    responders = [];
    for (let i = 0; i < RESPONDERS; i += 10) {
      // Ten at a time, to be gentle with the login service
      const batch = Array.from({ length: Math.min(10, RESPONDERS - i) }, (_, n) => makeAccount(`race-${i + n}`, 'responder'));
      const results = await Promise.allSettled(batch); // wait for all, so every ID is written down
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw failed.reason;
      responders.push(...results.map((r) => r.value));
    }
  });

  after(async () => {
    assert.deepEqual(await cleanUpOnce(), [], 'delete these by hand in the Supabase dashboard');
  });

  it('50 responders claim one SOS at the same moment: 1 wins, 49 are refused', async () => {
    const { status, body } = await sendSOS(citizen);
    assert.equal(status, 201);
    const { id } = body.sos;

    const answers = await Promise.all(
      responders.map((r) =>
        admin.rpc('claim_sos', {
          p_sos_id: id,
          p_responder_id: r.id,
          p_notes: 'LIVE TEST',
          p_message: 'LIVE TEST claim',
          p_responder_info: {},
        })
      )
    );
    answers.forEach((a) => assert.ifError(a.error));
    const winners = responders.filter((_, i) => answers[i].data.result === 'OK');
    assert.equal(winners.length, 1);
    assert.equal(answers.length - winners.length, RESPONDERS - 1);

    const row = await admin.from('sos_requests').select('status, assigned_responder_id').eq('id', id).single();
    assert.ifError(row.error);
    assert.deepEqual(row.data, { status: 'ACCEPTED', assigned_responder_id: winners[0].id });
    const accepted = (await historyOf(id)).filter((log) => log.status === 'ACCEPTED');
    assert.deepEqual(accepted, [{ status: 'ACCEPTED', changed_by: winners[0].id }]);
  });

  it('two logged-in responders claim through the API: one 200, one 409', async () => {
    const { id } = (await sendSOS(citizen)).body.sos;
    const answers = await Promise.all([first, second].map((r) => api.call('PATCH', `/api/sos/${id}/take`, r.token, {})));
    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 409]);
  });

  it('a skipped stage is refused and nothing is saved', async () => {
    const { id } = (await sendSOS(citizen)).body.sos;
    assert.equal((await api.call('PATCH', `/api/sos/${id}/take`, first.token, {})).status, 200);
    const before = await historyOf(id);
    const skipped = await setStatus(id, first, 'ARRIVED');
    assert.ok(skipped.status >= 400 && skipped.status < 500, `got ${skipped.status}`);
    assert.deepEqual(await historyOf(id), before);

    // The database itself refuses it too, even for the server's own key
    const direct = await admin.from('sos_requests').update({ status: 'RESCUED' }).eq('id', id);
    assert.ok(direct.error, 'the guard trigger should have refused it');
  });

  it('the same request ID sent 5 times at once creates one row', async () => {
    const body = sosBody();
    const answers = await Promise.all(Array.from({ length: 5 }, () => sendSOS(citizen, body)));
    assert.equal(answers.filter((a) => a.status === 201).length, 1);
    assert.equal(answers.filter((a) => a.status === 200).length, 4);
    assert.equal(new Set(answers.map((a) => a.body.sos.id)).size, 1);
    const { data, error } = await admin.from('sos_requests').select('id').eq('client_request_id', body.client_request_id);
    assert.ifError(error);
    assert.equal(data.length, 1);
  });

  it('an SOS with only a typed address is saved without a place on the map', async () => {
    const { status, body } = await sendSOS(citizen, sosBody({ latitude: null, longitude: null }));
    assert.equal(status, 201);
    assert.deepEqual([body.sos.latitude, body.sos.longitude], [null, null]);
    const { data, error } = await admin.from('sos_requests').select('latitude, address, location_source').eq('id', body.sos.id).single();
    assert.ifError(error);
    assert.equal(String(data.latitude), 'NaN');
    assert.equal(data.address, 'LIVE TEST - IGNORE');
    assert.equal(data.location_source, 'words');
  });

  it('a photo is really stored', async () => {
    const { status, body } = await sendSOS(citizen, sosBody({ photo: TINY_PNG }));
    assert.equal(status, 201);
    assert.equal(body.photo_saved, true);
    assert.equal((await fetch(body.sos.photo_url)).status, 200);
  });

  it('an SOS and its history survive a server restart', async () => {
    const { id } = (await sendSOS(citizen)).body.sos;
    assert.equal((await api.call('PATCH', `/api/sos/${id}/take`, first.token, {})).status, 200);
    assert.equal((await setStatus(id, first, 'ON_THE_WAY')).status, 200);

    await api.stop();
    api = await startApi(url);

    const { status, body } = await api.call('GET', `/api/sos/${id}`, citizen.token);
    assert.equal(status, 200);
    assert.equal(body.data.status, 'ON_THE_WAY');
    assert.deepEqual(body.data.timeline.map((log) => log.status).sort(), ['ACCEPTED', 'ON_THE_WAY', 'WAITING']);
  });

  it('visitors and logged-in users cannot call the new functions', async () => {
    const calls = {
      create_sos: {
        p_client_request_id: NOBODY, p_citizen_id: NOBODY, p_citizen_name: '', p_citizen_phone: '',
        p_priority: 'low', p_emergency_type: '', p_people_count: 1, p_anyone_injured: false, p_special_needs: '',
        p_latitude: 0, p_longitude: 0, p_address: '', p_landmark: '',
      },
      claim_sos: { p_sos_id: 'NONE', p_responder_id: NOBODY, p_notes: '', p_message: '', p_responder_info: {} },
      assign_sos: {
        p_sos_id: 'NONE', p_responder_id: null, p_expected_responder_id: null, p_admin_id: NOBODY,
        p_notes: '', p_message: '', p_responder_info: {},
      },
      update_sos_status: {
        p_sos_id: 'NONE', p_next_status: 'ACCEPTED', p_changed_by: NOBODY, p_is_admin: true,
        p_message: '', p_photo_url: null, p_responder_info: {},
      },
    };
    for (const [who, client] of [['visitor', visitor()], ['citizen', citizen.client], ['responder', first.client]]) {
      for (const [name, args] of Object.entries(calls)) {
        const { error } = await client.rpc(name, args);
        assert.equal(error?.code, '42501', `${who} calling ${name}: ${error?.code} ${error?.message}`);
      }
    }
  });
});

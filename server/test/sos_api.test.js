/**
 * SOS from the outside: the real API server over HTTP, with a real PostgreSQL (PGlite)
 * behind it. Needs no keys and never leaves this machine.
 */
import './offline-env.js'; // must stay first: no live database in tests
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { freshDb, addPerson } from './helpers/testDb.js';
import { createFakeSupabase } from './helpers/fakeSupabase.js';
import { startApi } from './helpers/apiServer.js';

const PHOTO = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

// This file sends far more SOS than one person may. The limit has its own test (security.test.js).
const SETTINGS = { SOS_LIMIT: '1000' };

let db;
let fake;
let listener;
let api;
let citizen;
let otherCitizen;
let admin;
let r1;
let r2;
const responders = [];
const users = {};

const person = async (role, extra) => {
  const id = await addPerson(db, role, extra);
  users[`token-${id}`] = id;
  return { id, token: `token-${id}` };
};
const call = (...args) => api.call(...args);
const send = (who = citizen, extra = {}) =>
  call('POST', '/api/sos', who.token, {
    client_request_id: randomUUID(), type: 'trapped', latitude: 17.375, longitude: 78.4867, address: 'Test street', ...extra,
  });
const newSos = async (extra) => (await send(citizen, extra)).body.sos.id;
const row = async (id) => (await db.query('SELECT * FROM sos_requests WHERE id = $1', [id])).rows[0];
const history = async (id) =>
  (await db.query('SELECT status::text, message, changed_by, photo_url, responder_info FROM sos_status_log WHERE sos_id = $1 ORDER BY created_at', [id])).rows;
const count = async (table) => (await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
const setStatus = (id, who, status, extra = {}) => call('PATCH', `/api/sos/${id}/status`, who.token, { status, ...extra });
const assign = (id, responderId, expectedResponderId, extra = {}) =>
  call('PATCH', `/api/sos/${id}/assign`, admin.token, { responderId, expectedResponderId, ...extra });

before(async () => {
  db = await freshDb();
  citizen = await person('citizen', { full_name: 'Test Citizen' });
  otherCitizen = await person('citizen');
  admin = await person('admin');
  for (let i = 0; i < 50; i++) responders.push(await person('responder', { full_name: `Responder ${i}`, agency_name: 'Unit', phone: null }));
  [r1, r2] = responders;
  fake = createFakeSupabase(db, { users });
  listener = await fake.listen();
  api = await startApi(listener.url, SETTINGS);
});
after(async () => {
  await api?.stop();
  listener?.close();
});
beforeEach(() => {
  fake.state.databaseDown = false;
  fake.state.photosDown = false;
});

describe('Sending an SOS', () => {
  it('saves the SOS with its first history row, and the database makes the ID', async () => {
    const { status, body } = await send(citizen, { anyone_injured: true, people_count: 3 });
    assert.equal(status, 201);
    assert.match(body.sos.id, /^FQ\d+$/);
    assert.ok(Number(body.sos.id.slice(2)) > 1028, 'must be after the seeded IDs');
    const saved = await row(body.sos.id);
    assert.equal(saved.status, 'WAITING');
    assert.equal(saved.citizen_id, citizen.id);
    assert.equal(saved.anyone_injured, true);
    assert.equal(saved.people_count, 3);
    const log = await history(body.sos.id);
    assert.deepEqual(log.map((l) => [l.status, l.changed_by]), [['WAITING', citizen.id]]);
    assert.equal(body.sos.timeline.length, 1);
    assert.equal(body.photo_saved, null);
  });

  it('the same request ID sent again, also many times at once, makes one row', async () => {
    const client_request_id = randomUUID();
    const before = await count('sos_requests');
    const answers = await Promise.all(Array.from({ length: 10 }, () => send(citizen, { client_request_id })));
    const again = await send(citizen, { client_request_id });
    assert.equal(await count('sos_requests'), before + 1);
    assert.equal(new Set([...answers, again].map((a) => a.body.sos.id)).size, 1);
    assert.equal(answers.filter((a) => a.status === 201).length, 1);
    assert.equal(again.status, 200);
    assert.equal(again.body.repeated, true);
    assert.equal((await history(again.body.sos.id)).length, 1);
  });

  it("someone else's request ID never shows their SOS", async () => {
    const client_request_id = randomUUID();
    await send(citizen, { client_request_id });
    const { status, body } = await send(otherCitizen, { client_request_id });
    assert.equal(status, 409);
    assert.equal(body.code, 'REQUEST_ID_IN_USE');
    assert.equal(body.sos, undefined);
  });

  it('still accepts an SOS from an old app version without a request ID', async () => {
    assert.equal((await send(citizen, { client_request_id: undefined })).status, 201);
    assert.equal((await send(citizen, { client_request_id: 'nonsense' })).status, 201);
  });

  it('says so when the database does not save it, and saves nothing', async () => {
    const before = await count('sos_requests');
    fake.state.databaseDown = true;
    const { status, body } = await send();
    assert.equal(status, 503);
    assert.match(body.message, /NOT saved.*112/);
    assert.doesNotMatch(JSON.stringify(body), /secret internal detail/);
    assert.equal(await count('sos_requests'), before);
  });
});

describe('An SOS without a pin on the map', () => {
  const words = (extra = {}) => send(citizen, { latitude: null, longitude: null, address: null, landmark: 'Blue gate, near Amberpet tank', ...extra });

  it('is saved with the words only: no coordinates, no default place', async () => {
    const { status, body } = await words();
    assert.equal(status, 201);
    assert.equal(body.sos.latitude, null);
    assert.equal(body.sos.longitude, null);
    assert.equal(body.sos.address, 'Blue gate, near Amberpet tank');
    assert.equal(body.sos.landmark, null, 'the same words are not shown twice');
    assert.equal(body.risk_at_location, null);
    const saved = await row(body.sos.id);
    assert.ok(Number.isNaN(saved.latitude) && Number.isNaN(saved.longitude));
    // Also when the fields are not there at all
    assert.equal((await words({ latitude: undefined, longitude: undefined })).body.sos.latitude, null);
  });

  it('looks the same in the list, the own list and the details, and has no distance', async () => {
    const { id } = (await words()).body.sos;
    const listed = (await call('GET', '/api/sos', r1.token)).body.data.find((sos) => sos.id === id);
    assert.deepEqual([listed.latitude, listed.longitude, listed.distance_km], [null, null, null]);
    const mine = (await call('GET', '/api/sos/mine', citizen.token)).body.data.find((sos) => sos.id === id);
    assert.equal(mine.latitude, null);
    assert.equal((await call('GET', `/api/sos/${id}`, r1.token)).body.data.latitude, null);
  });

  it('can be rescued to the end, and no "nearest shelter" is guessed', async () => {
    const { id } = (await words()).body.sos;
    assert.equal((await call('PATCH', `/api/sos/${id}/take`, r1.token)).body.data.latitude, null);
    for (const status of ['ON_THE_WAY', 'ARRIVED', 'RESCUED', 'RESOLVED']) {
      const { status: code, body } = await setStatus(id, r1, status);
      assert.equal(code, 200);
      assert.equal(body.recommended_shelter, null);
    }
  });

  it('is not put lower in the list because the risk of the place is unknown', async () => {
    assert.equal((await words({ type: 'evacuation' })).body.sos.priority, 'high');
  });

  it('without a pin and without words it is refused, and nothing is saved', async () => {
    const before = await count('sos_requests');
    for (const extra of [{ landmark: null }, { landmark: '   ' }, { latitude: 17.4 }, { latitude: '', longitude: '' }, { latitude: 'NaN', longitude: 'NaN' }, { latitude: 91, longitude: 78 }]) {
      const { status, body } = await words(extra);
      assert.equal(status, 400, JSON.stringify(extra));
      assert.match(body.message, /location|latitude/);
    }
    assert.equal(await count('sos_requests'), before);
  });

  it('PostgreSQL reads and writes "no pin" in JSON the way the Supabase API sends it', async () => {
    const { rows } = await db.query(`SELECT to_json(t) AS out FROM json_to_record('{"p":"NaN"}') AS t(p double precision)`);
    assert.deepEqual(rows[0].out, { p: 'NaN' });
  });
});

describe('How the location was found', () => {
  const words = { latitude: null, longitude: null, address: null, landmark: 'Blue gate' };
  const saved = async (extra) => {
    const { status, body } = await send(citizen, extra);
    assert.equal(status, 201, JSON.stringify(extra));
    assert.equal((await row(body.sos.id)).location_source, body.sos.location_source);
    return body.sos.location_source;
  };

  it('is saved as GPS, pin or words', async () => {
    assert.equal(await saved({ location_source: 'gps' }), 'gps');
    assert.equal(await saved({ location_source: 'pin' }), 'pin');
    assert.equal(await saved({ ...words, location_source: 'words' }), 'words');
  });

  it('says "unknown" for an old app version, and never rejects an SOS over it', async () => {
    assert.equal(await saved({}), 'unknown');
    for (const location_source of ['satellite', 7, null, { a: 1 }]) assert.equal(await saved({ location_source }), 'unknown');
  });

  it('never claims something that cannot be true', async () => {
    assert.equal(await saved({ ...words, location_source: 'gps' }), 'words', 'GPS without a place');
    assert.equal(await saved({ location_source: 'words' }), 'unknown', 'words with a pin');
  });

  it('is shown to responders and admins, also for old SOS', async () => {
    const id = await newSos({ location_source: 'pin' });
    for (const who of [r1, admin]) {
      assert.equal((await call('GET', `/api/sos/${id}`, who.token)).body.data.location_source, 'pin');
      const list = (await call('GET', '/api/sos', who.token)).body.data;
      assert.equal(list.find((sos) => sos.id === id).location_source, 'pin');
      assert.equal(list.find((sos) => sos.id === 'FQ1024').location_source, 'unknown');
    }
  });
});

describe('No false comfort', () => {
  it('outside the mapped zones it says exactly that, never "safe", and never as the address', async () => {
    const { body } = await send(citizen, { latitude: 17.6, longitude: 78.9, address: null, landmark: null });
    assert.equal(body.risk_at_location.zone_name, 'Outside mapped flood zones');
    assert.equal(body.sos.address, 'Address not given');
    assert.equal((await row(body.sos.id)).address, 'Address not given');
    const risk = (await call('GET', '/api/risk?lat=17.6&lng=78.9')).body;
    assert.equal(risk.risk_level, 'unknown');
    assert.doesNotMatch(JSON.stringify(risk), /safe zone|sector is safe|normal/i);
  });

  it('the name of a flood zone is not saved as the address, but typed words are', async () => {
    assert.equal((await send(citizen, { address: null })).body.sos.address, 'Address not given');
    const { sos } = (await send(citizen, { address: null, landmark: 'Blue gate' })).body;
    assert.deepEqual([sos.address, sos.landmark], ['Blue gate', null]);
  });

  it('old rows and old phones with the wrong text show "Address not given"', async () => {
    const wrong = 'Safe Zone (Greater Hyderabad Elevated Sector)';
    assert.equal((await row(await newSos({ address: wrong }))).address, 'Address not given');
    const id = await newSos();
    await db.query('UPDATE sos_requests SET address = $2 WHERE id = $1', [id, wrong]);
    assert.equal((await call('GET', `/api/sos/${id}`, citizen.token)).body.data.address, 'Address not given');
  });

  it('has no distance when the responder gave no place, and a real one when they did', async () => {
    const id = await newSos();
    const distance = async (query) => (await call('GET', `/api/sos${query}`, r1.token)).body.data.find((sos) => sos.id === id).distance_km;
    assert.equal(await distance(''), null);
    assert.equal(await distance('?lat=&lng='), null);
    assert.equal(await distance('?lat=17.375&lng=78.4867'), 0);
  });
});

describe('Photos', () => {
  it('saves the photo link under a name nobody can guess', async () => {
    const { body } = await send(citizen, { photo: PHOTO });
    assert.equal(body.photo_saved, true);
    assert.match(body.sos.photo_url, new RegExp(`/sos-photos/${body.sos.id}/[0-9a-f-]{36}\\.jpg$`));
    assert.equal((await row(body.sos.id)).photo_url, body.sos.photo_url);
  });

  it('a failed upload keeps the SOS, reports it, and uses no other picture', async () => {
    fake.state.photosDown = true;
    const client_request_id = randomUUID();
    const { status, body } = await send(citizen, { photo: PHOTO, client_request_id });
    assert.equal(status, 201);
    assert.equal(body.photo_saved, false);
    assert.equal(body.sos.photo_url, null);
    // Sending it again when photos work adds the photo to the same SOS
    fake.state.photosDown = false;
    const again = await send(citizen, { photo: PHOTO, client_request_id });
    assert.equal(again.body.sos.id, body.sos.id);
    assert.equal(again.body.photo_saved, true);
  });

  it('refuses a file that is not a photo', async () => {
    const { body } = await send(citizen, { photo: 'data:text/html;base64,PGI+' });
    assert.equal(body.photo_saved, false);
    assert.equal(body.sos.photo_url, null);
  });

  it("a responder's photo goes in the history and never replaces the citizen's", async () => {
    const id = await newSos({ photo: PHOTO });
    const first = (await row(id)).photo_url;
    await call('PATCH', `/api/sos/${id}/take`, r1.token);
    const ok = await setStatus(id, r1, 'ON_THE_WAY', { photo: PHOTO });
    assert.equal(ok.body.photo_saved, true);
    assert.equal((await row(id)).photo_url, first);
    assert.ok((await history(id)).at(-1).photo_url);
    fake.state.photosDown = true;
    const bad = await setStatus(id, r1, 'ARRIVED', { photo: PHOTO });
    assert.equal(bad.status, 200);
    assert.equal(bad.body.photo_saved, false);
    assert.equal((await row(id)).status, 'ARRIVED');
  });

  it('uploads nothing for someone who is not assigned', async () => {
    const id = await newSos();
    const before = fake.state.photos.length;
    assert.equal((await setStatus(id, r1, 'ACCEPTED', { photo: PHOTO })).status, 403);
    assert.equal(fake.state.photos.length, before);
  });
});

describe('Claiming', () => {
  it('50 responders claim one SOS: 1 success, 49 conflicts, one history row', async () => {
    const id = await newSos();
    const answers = await Promise.all(responders.map((r) => call('PATCH', `/api/sos/${id}/take`, r.token)));
    assert.equal(answers.filter((a) => a.status === 200).length, 1);
    const lost = answers.filter((a) => a.status === 409);
    assert.equal(lost.length, 49);
    assert.ok(lost.every((a) => a.body.code === 'SOS_ALREADY_TAKEN'));
    const winner = responders[answers.findIndex((a) => a.status === 200)];
    assert.equal((await row(id)).assigned_responder_id, winner.id);
    assert.deepEqual((await history(id)).map((l) => l.status), ['WAITING', 'ACCEPTED']);
  });

  it('answers 404 for an unknown SOS and 403 for a citizen', async () => {
    assert.equal((await call('PATCH', '/api/sos/FQ1/take', r1.token)).status, 404);
    assert.equal((await call('PATCH', `/api/sos/${await newSos()}/take`, citizen.token)).status, 403);
  });

  it('invents no phone, vehicle or arrival time', async () => {
    const id = await newSos();
    const { body } = await call('PATCH', `/api/sos/${id}/take`, r1.token);
    assert.deepEqual(body.data.responder, { lead: 'Responder 0', unit: 'Unit', phone: null });
    assert.deepEqual((await history(id)).at(-1).responder_info, { lead: 'Responder 0', unit: 'Unit', phone: null });
  });

  it('a database failure is an error, not a claim', async () => {
    const id = await newSos();
    fake.state.databaseDown = true;
    assert.equal((await call('PATCH', `/api/sos/${id}/take`, r1.token)).status, 503);
    fake.state.databaseDown = false;
    assert.equal((await row(id)).status, 'WAITING');
  });
});

describe('Status changes', () => {
  it('walks through every stage in order and writes one history row for each', async () => {
    const id = await newSos();
    await call('PATCH', `/api/sos/${id}/take`, r1.token);
    for (const status of ['ON_THE_WAY', 'ARRIVED', 'RESCUED', 'RESOLVED']) {
      const { status: code, body } = await setStatus(id, r1, status);
      assert.equal(code, 200, status);
      assert.equal(body.data.status, status);
    }
    assert.deepEqual((await history(id)).map((l) => l.status), ['WAITING', 'ACCEPTED', 'ON_THE_WAY', 'ARRIVED', 'RESCUED', 'RESOLVED']);
    assert.ok((await row(id)).resolved_at);
    assert.equal((await setStatus(id, r1, 'RESOLVED')).status, 400);
  });

  it('refuses a skipped stage, a step back and an unknown name, and writes nothing', async () => {
    const id = await newSos();
    await call('PATCH', `/api/sos/${id}/take`, r1.token);
    for (const status of ['RESCUED', 'RESOLVED', 'WAITING', 'ACCEPTED', 'cancelled']) {
      assert.equal((await setStatus(id, r1, status)).status, 400, status);
    }
    assert.equal((await row(id)).status, 'ACCEPTED');
    assert.equal((await history(id)).length, 2);
  });

  it('two people pressing the same button at once move it one step only', async () => {
    const id = await newSos();
    await call('PATCH', `/api/sos/${id}/take`, r1.token);
    const answers = await Promise.all([1, 2, 3].map(() => setStatus(id, r1, 'ON_THE_WAY')));
    assert.deepEqual(answers.map((a) => a.status).sort(), [200, 400, 400]);
    assert.equal((await history(id)).length, 3);
  });

  it('keeps status and history together: if the history row fails, the status is not changed', async () => {
    const id = await newSos();
    await call('PATCH', `/api/sos/${id}/take`, r1.token);
    const before = await count('sos_requests');
    await db.exec(`ALTER TABLE sos_status_log ADD CONSTRAINT test_break CHECK (false) NOT VALID`);
    try {
      assert.equal((await setStatus(id, r1, 'ON_THE_WAY')).status, 503);
      assert.equal((await send()).status, 503);
      assert.equal((await assign(id, r2.id, r1.id)).status, 503);
    } finally {
      await db.exec(`ALTER TABLE sos_status_log DROP CONSTRAINT test_break`);
    }
    const now = await row(id);
    assert.equal(now.status, 'ACCEPTED');
    assert.equal(now.assigned_responder_id, r1.id);
    assert.equal(await count('sos_requests'), before);
  });

  it('a call for support goes in the history and leaves the status alone', async () => {
    const id = await newSos();
    await call('PATCH', `/api/sos/${id}/take`, r1.token);
    assert.equal((await setStatus(id, r1, 'NEED_SUPPORT', { note: 'two more boats' })).status, 200);
    assert.equal((await row(id)).status, 'ACCEPTED');
    const last = (await history(id)).at(-1);
    assert.equal(last.status, 'ACCEPTED');
    assert.match(last.message, /support: two more boats/);
  });

  it('an admin needs a reason, and it is kept in the history', async () => {
    const id = await newSos();
    assert.equal((await setStatus(id, admin, 'ACCEPTED')).status, 400);
    assert.equal((await setStatus(id, admin, 'ACCEPTED', { reason: 'radio down' })).body.code, 'NO_RESPONDER');
    await call('PATCH', `/api/sos/${id}/take`, r1.token);
    assert.equal((await setStatus(id, admin, 'ON_THE_WAY', { reason: 'radio down' })).status, 200);
    const last = (await history(id)).at(-1);
    assert.match(last.message, /radio down/);
    assert.equal(last.changed_by, admin.id);
  });
});

describe('Admin assignment', () => {
  it('assigned but not accepted: stays WAITING, nobody else can claim it, the assigned one can accept', async () => {
    const id = await newSos();
    assert.equal((await assign(id, r1.id, null)).status, 200);
    assert.equal((await row(id)).status, 'WAITING');
    assert.equal((await call('PATCH', `/api/sos/${id}/take`, r2.token)).status, 409);
    assert.equal((await setStatus(id, r2, 'ACCEPTED')).status, 403);
    assert.equal((await setStatus(id, r1, 'ACCEPTED')).status, 200);
    assert.equal((await row(id)).status, 'ACCEPTED');
  });

  it('the assigned responder can also accept with the claim button', async () => {
    const id = await newSos();
    await assign(id, r1.id, null);
    assert.equal((await call('PATCH', `/api/sos/${id}/take`, r1.token)).status, 200);
    assert.equal((await row(id)).status, 'ACCEPTED');
  });

  it('reassign and unassign, each with a history row, and then anyone can claim it', async () => {
    const id = await newSos();
    await assign(id, r1.id, null);
    assert.equal((await assign(id, r2.id, r1.id, { notes: 'closer' })).status, 200);
    assert.equal((await row(id)).assigned_responder_id, r2.id);
    assert.equal((await setStatus(id, r1, 'ACCEPTED')).status, 403);
    const removed = await assign(id, null, r2.id);
    assert.equal(removed.status, 200);
    assert.equal(removed.body.data.responder, null);
    const log = await history(id);
    assert.deepEqual(log.map((l) => l.status), ['WAITING', 'WAITING', 'WAITING', 'WAITING']);
    assert.match(log[1].message, /assigned this incident to Responder 0/);
    assert.match(log[2].message, /reassigned this incident to Responder 1.*closer/);
    assert.match(log[3].message, /removed/);
    assert.ok(log.slice(1).every((l) => l.changed_by === admin.id));
    assert.equal((await call('PATCH', `/api/sos/${id}/take`, r1.token)).status, 200);
  });

  it('does not overwrite a claim the admin has not seen yet', async () => {
    const id = await newSos();
    await call('PATCH', `/api/sos/${id}/take`, r1.token);
    const { status, body } = await assign(id, r2.id, null);
    assert.equal(status, 409);
    assert.equal(body.code, 'ASSIGNMENT_CHANGED');
    assert.equal((await row(id)).assigned_responder_id, r1.id);
  });

  it('an accepted rescue can be handed over but not left without a responder', async () => {
    const id = await newSos();
    await call('PATCH', `/api/sos/${id}/take`, r1.token);
    assert.equal((await assign(id, null, r1.id)).body.code, 'ALREADY_ACCEPTED');
    assert.equal((await assign(id, r2.id, r1.id)).status, 200);
    assert.equal((await row(id)).status, 'ACCEPTED');
    assert.equal((await setStatus(id, r2, 'ON_THE_WAY')).status, 200);
  });

  it('only real responders can be assigned, and only by an admin', async () => {
    const id = await newSos();
    for (const wrong of [citizen.id, randomUUID(), 'resp-001']) {
      assert.equal((await assign(id, wrong, null)).status, 400, wrong);
    }
    assert.equal((await call('PATCH', `/api/sos/${id}/assign`, admin.token, { responderId: r1.id })).status, 400);
    assert.equal((await call('PATCH', `/api/sos/${id}/assign`, r1.token, { responderId: r1.id, expectedResponderId: null })).status, 403);
    assert.equal((await history(id)).length, 1);
    const list = await call('GET', '/api/responders/accounts', admin.token);
    assert.equal(list.body.data.length, 53);
    assert.equal((await call('GET', '/api/responders/accounts', citizen.token)).status, 403);
  });

  it('bulk: reports exactly which ones were changed and which were not', async () => {
    const [free, taken] = [await newSos(), await newSos()];
    await call('PATCH', `/api/sos/${taken}/take`, r1.token);
    const assigned = await call('POST', '/api/sos/bulk', admin.token, { ids: [free, taken, 'FQ1'], action: 'assign', value: r2.id });
    assert.equal(assigned.body.success, false);
    assert.equal(assigned.body.updated_count, 1);
    assert.deepEqual(assigned.body.failed.map((f) => [f.id, f.code]), [[taken, 'ASSIGNMENT_CHANGED'], ['FQ1', 'SOS_NOT_FOUND']]);
    const priority = await call('POST', '/api/sos/bulk', admin.token, { ids: [free, 'FQ1'], action: 'priority', value: 'low' });
    assert.equal(priority.body.updated_count, 1);
    assert.equal((await row(free)).priority, 'low');
    assert.equal((await call('POST', '/api/sos/bulk', admin.token, { ids: [free], action: 'status', value: 'RESOLVED' })).status, 400);
  });
});

describe('Reading', () => {
  it('a citizen sees only their own SOS', async () => {
    await newSos();
    const mine = await call('GET', '/api/sos/mine', citizen.token);
    assert.ok(mine.body.data.length > 0);
    assert.ok(mine.body.data.every((sos) => sos.citizen_id === citizen.id));
  });

  it('lists, filters and searches, most urgent first', async () => {
    const all = (await call('GET', '/api/sos', admin.token)).body.data;
    assert.equal(all.length, await count('sos_requests'));
    const order = all.map((sos) => ['critical', 'high', 'medium', 'low'].indexOf(sos.priority));
    assert.deepEqual(order, [...order].sort((a, b) => a - b));
    const waiting = (await call('GET', '/api/sos?status=waiting', admin.token)).body.data;
    assert.ok(waiting.length > 0 && waiting.every((sos) => sos.status === 'WAITING'));
    assert.deepEqual((await call('GET', '/api/sos?q=yousufguda', admin.token)).body.data.map((sos) => sos.id), ['FQ1028']);
    assert.deepEqual((await call('GET', '/api/sos?status=open', admin.token)).body.data, []);
  });

  it('a failed read is an error, never an empty list', async () => {
    fake.state.databaseDown = true;
    for (const [route, who] of [['/api/sos/mine', citizen], ['/api/sos', r1], ['/api/sos/FQ1024', r1]]) {
      const { status, body } = await call('GET', route, who.token);
      assert.equal(status, 503, route);
      assert.equal(body.data, undefined);
    }
  });
});

describe('Restart', () => {
  it('everything is still there after the server restarts, and IDs carry on', async () => {
    const client_request_id = randomUUID();
    const id = (await send(citizen, { client_request_id })).body.sos.id;
    await call('PATCH', `/api/sos/${id}/take`, r1.token);
    await setStatus(id, r1, 'ON_THE_WAY');
    const before = (await call('GET', `/api/sos/${id}`, citizen.token)).body.data;

    await api.stop();
    api = await startApi(listener.url, SETTINGS);

    assert.deepEqual((await call('GET', `/api/sos/${id}`, citizen.token)).body.data, before);
    assert.equal(before.timeline.length, 3);
    assert.equal((await send(citizen, { client_request_id })).body.sos.id, id);
    assert.equal((await setStatus(id, r1, 'ARRIVED')).status, 200);
    assert.ok(Number((await newSos()).slice(2)) > Number(id.slice(2)));
  });
});

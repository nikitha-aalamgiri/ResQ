/**
 * Who may call what, the limits, the visitor's address, headers and error messages.
 * The real API server over HTTP, with PostgreSQL in memory. Needs no keys.
 */
import './offline-env.js'; // must stay first: no live database in tests
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { freshDb, addPerson } from './helpers/testDb.js';
import { createFakeSupabase } from './helpers/fakeSupabase.js';
import { startApi } from './helpers/apiServer.js';
import { notifySosEvent, resetRateLimits } from '../src/services/smsNotifications.js';

const DEMO_TOKENS = ['demo-token-citizen', 'demo-token-responder', 'demo-token-admin', 'demo-token-citizen-custom'];
const SOMEONE = '00000000-0000-4000-8000-000000000000';

let db;
let fake;
let listener;
let api;
const users = {};
const people = {};
const started = [];

const person = async (role, extra) => {
  const id = await addPerson(db, role, extra);
  users[`token-${id}`] = id;
  return { id, token: `token-${id}` };
};
/** A second server with other settings. Limits are counted per server, so tests do not mix. */
const server = async (settings) => {
  const extra = await startApi(listener.url, settings);
  started.push(extra);
  return extra;
};
const sosBody = (extra = {}) => ({
  client_request_id: randomUUID(), type: 'trapped', latitude: 17.375, longitude: 78.4867, address: 'Test street', ...extra,
});
const newSos = async (who, on = api) => (await on.call('POST', '/api/sos', who.token, sosBody())).body.sos.id;

before(async () => {
  db = await freshDb();
  fake = createFakeSupabase(db, { users });
  listener = await fake.listen();
  for (const [name, role] of [['citizen', 'citizen'], ['neighbour', 'citizen'], ['r1', 'responder'], ['r2', 'responder'], ['admin', 'admin']]) {
    people[name] = await person(role, { full_name: `Test ${name}` });
  }
  api = await server({ SOS_LIMIT: '100' });
});
after(async () => {
  await Promise.all(started.map((s) => s.stop()));
  listener?.close();
});

// ---------------------------------------------------------------------------
/** Every route and who may call it. A new route that is not added here fails the test. */
const ROUTES = {
  anyone: `GET /api/health, GET /api/mock/flood-zones, GET /api/mock/shelters, GET /api/mock/blocked-roads,
    GET /api/mock/overview, GET /api/shelters, GET /api/shelters/nearest, GET /api/risk, GET /api/alerts`,
  'logged in': `GET /api/me, PATCH /api/me/language, PATCH /api/me/profile, GET /api/offline/bundle, GET /api/route,
    POST /api/sos, GET /api/sos/mine, GET /api/sos/:id, GET /api/sos/:id/sms-logs, GET /api/notifications,
    PATCH /api/notifications/:id/read, POST /api/hazard-reports`,
  'responder or admin': `GET /api/responder/status, GET /api/sos, PATCH /api/sos/:id/take, PATCH /api/sos/:id/status,
    PATCH /api/shelters/:id/occupancy, PATCH /api/responder/availability, GET /api/support-requests,
    POST /api/support-requests, GET /api/responders, GET /api/resources, GET /api/hazard-reports,
    GET /api/messages, POST /api/messages`,
  admin: `GET /api/admin/system, PATCH /api/sos/:id/assign, POST /api/sos/bulk, PATCH /api/support-requests/:id,
    POST /api/alerts, POST /api/shelters, PUT /api/shelters/:id, DELETE /api/shelters/:id,
    GET /api/responders/accounts, POST /api/responders, PATCH /api/responders/:id, POST /api/resources,
    PATCH /api/resources/:id, GET /api/users, PATCH /api/users/:id/status, PATCH /api/hazard-reports/:id/verify,
    PATCH /api/hazard-reports/:id/reject, GET /api/analytics/overview, GET /api/incidents/export.csv`,
  'demo only': `GET /api/dev/sms-preview/:sosId, POST /api/demo/reset, POST /api/demo/advance-responder, POST /api/demo/flood-level`,
};
const list = (group) => ROUTES[group].split(',').map((r) => r.trim());
const knock = (route, who) => {
  const [method, path] = route.split(' ');
  return api.call(method, path.replace(/:\w+/, 'NONE'), who?.token, method === 'GET' ? undefined : {});
};

describe('Who may call each route', () => {
  it('the table lists every route in the code', () => {
    const code = fs.readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
    const inCode = [...code.matchAll(/^app\.(get|post|put|patch|delete)\('([^']+)'/gm)].map((m) => `${m[1].toUpperCase()} ${m[2]}`);
    assert.deepEqual(inCode.sort(), Object.keys(ROUTES).flatMap(list).sort());
  });

  it('without a login: only the public ones', async () => {
    for (const route of list('anyone')) assert.ok(![401, 403].includes((await knock(route)).status), route);
    for (const group of ['logged in', 'responder or admin', 'admin']) {
      for (const route of list(group)) assert.equal((await knock(route)).status, 401, route);
    }
  });

  it('a citizen is refused everything meant for responders and admins', async () => {
    for (const route of [...list('responder or admin'), ...list('admin')]) {
      assert.equal((await knock(route, people.citizen)).status, 403, route);
    }
  });

  it('a responder is refused everything meant for admins', async () => {
    for (const route of list('admin')) assert.equal((await knock(route, people.r1)).status, 403, route);
  });

  it('a role or user ID sent by the browser changes nothing', async () => {
    const asked = { role: 'admin', user_id: people.admin.id, citizen_id: people.neighbour.id, id: people.admin.id };
    const { sos } = (await api.call('POST', '/api/sos', people.citizen.token, sosBody(asked))).body;
    assert.equal(sos.citizen_id, people.citizen.id);
    await api.call('PATCH', '/api/me/profile', people.citizen.token, { ...asked, sms_enabled: true });
    assert.equal((await api.call('GET', '/api/me', people.citizen.token)).body.role, 'citizen');
    const headers = { 'X-User-Id': people.admin.id, 'X-Role': 'admin' };
    assert.equal((await api.call('GET', '/api/users?role=admin', people.citizen.token, undefined, headers)).status, 403);
  });

  it("a user cannot mark somebody else's notification as read", async () => {
    assert.equal((await api.call('PATCH', '/api/notifications/NOTIF-1/read', people.citizen.token, {})).status, 404);
  });
});

// ---------------------------------------------------------------------------
describe('Demo logins', () => {
  it('every demo token gets 401 when demo is off, on every kind of route', async () => {
    for (const token of DEMO_TOKENS) {
      for (const route of ['/api/me', '/api/sos/mine', '/api/sos', '/api/users', '/api/sos/FQ1024']) {
        assert.equal((await api.call('GET', route, token)).status, 401, `${token} ${route}`);
      }
      assert.equal((await api.call('POST', '/api/sos', token, sosBody())).status, 401);
    }
  });

  it('the demo tools do not exist when demo is off, not even for an admin', async () => {
    for (const route of list('demo only')) assert.equal((await knock(route, people.admin)).status, 404, route);
  });

  it('only the exact word "true" switches demo on', async () => {
    for (const ENABLE_DEMO_AUTH of ['', 'false', '1', 'TRUE', 'yes']) {
      const s = await server({ ENABLE_DEMO_AUTH });
      assert.equal((await s.call('GET', '/api/me', 'demo-token-admin')).status, 401, `"${ENABLE_DEMO_AUTH}"`);
    }
    const on = await server({ ENABLE_DEMO_AUTH: 'true' });
    assert.equal((await on.call('GET', '/api/me', 'demo-token-admin')).body.role, 'admin');
    assert.equal((await on.call('POST', '/api/demo/flood-level', 'demo-token-admin', { level: 'low' })).status, 200);
    // Words that every JavaScript object knows are not logins
    for (const token of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      assert.equal((await on.call('GET', '/api/me', token)).status, 401, token);
    }
  });
});

// ---------------------------------------------------------------------------
describe('Opening an SOS (L9)', () => {
  let id;
  before(async () => {
    id = await newSos(people.citizen);
  });
  const open = async (who, suffix = '') => (await api.call('GET', `/api/sos/${id}${suffix}`, who.token)).status;
  const listed = async (who) => (await api.call('GET', '/api/sos', who.token)).body.data.some((sos) => sos.id === id);

  it('a citizen cannot open another citizen\'s SOS by its ID, nor its SMS log', async () => {
    assert.equal(await open(people.citizen), 200);
    const { status, body } = await api.call('GET', `/api/sos/${id}`, people.neighbour.token);
    assert.equal(status, 404);
    assert.equal(body.data, undefined);
    assert.equal(await open(people.neighbour, '/sms-logs'), 404);
  });

  it('the answer does not tell whether the ID exists', async () => {
    const theirs = await api.call('GET', `/api/sos/${id}`, people.neighbour.token);
    const nothing = await api.call('GET', '/api/sos/FQ999999', people.neighbour.token);
    assert.equal(theirs.status, nothing.status);
    assert.equal(theirs.body.message.replace(id, 'X'), nothing.body.message.replace('FQ999999', 'X'));
  });

  it('a responder sees it while it waits, and after a claim only the one who has it', async () => {
    for (const r of [people.r1, people.r2]) {
      assert.equal(await open(r), 200);
      assert.equal(await listed(r), true);
    }
    assert.equal((await api.call('PATCH', `/api/sos/${id}/take`, people.r1.token, {})).status, 200);
    assert.deepEqual([await open(people.r1), await open(people.r1, '/sms-logs'), await listed(people.r1)], [200, 200, true]);
    assert.deepEqual([await open(people.r2), await open(people.r2, '/sms-logs'), await listed(people.r2)], [404, 404, false]);
    const all = (await api.call('GET', '/api/sos', people.r2.token)).body.data;
    assert.ok(all.every((sos) => sos.status === 'WAITING' || sos.assigned_responder_id === people.r2.id));
  });

  it('an admin opens and lists any', async () => {
    assert.deepEqual([await open(people.admin), await open(people.admin, '/sms-logs'), await listed(people.admin)], [200, 200, true]);
  });
});

// ---------------------------------------------------------------------------
describe('Shelter occupancy (L8)', () => {
  const occupancy = async (id) => (await api.call('GET', '/api/shelters')).body.data.find((s) => s.id === id)?.occupancy;
  const change = (who, id, body = { increment: 5 }) => api.call('PATCH', `/api/shelters/${id}/occupancy`, who?.token, body);

  it('changes only for a responder or an admin', async () => {
    const { id, occupancy: start } = (await api.call('GET', '/api/shelters')).body.data[0];
    assert.equal((await change(null, id)).status, 401);
    assert.equal((await change({ token: 'made-up' }, id)).status, 401);
    assert.equal((await change(people.citizen, id)).status, 403);
    assert.equal(await occupancy(id), start);
    assert.equal((await change(people.r1, id)).status, 200);
    assert.equal((await change(people.admin, id)).status, 200);
    assert.equal(await occupancy(id), start + 10);
  });

  it('a wrong shelter ID or a silly number changes no shelter at all', async () => {
    const before = (await api.call('GET', '/api/shelters')).body.data.map((s) => [s.id, s.occupancy]);
    assert.equal((await change(people.admin, 'no-such-shelter')).status, 404);
    for (const increment of [-5, 0, 1.5, 1e9, 'many']) assert.equal((await change(people.admin, before[0][0], { increment })).status, 400);
    assert.deepEqual((await api.call('GET', '/api/shelters')).body.data.map((s) => [s.id, s.occupancy]), before);
  });
});

// ---------------------------------------------------------------------------
describe('SOS limit', () => {
  it('5 new SOS in ten minutes, then 429. Retries and photos of the same SOS always pass', async () => {
    const s = await server({});
    const sender = await person('citizen');
    const send = (body, who = sender) => s.call('POST', '/api/sos', who.token, body);
    const bodies = Array.from({ length: 5 }, () => sosBody());
    for (const body of bodies) assert.equal((await send(body)).status, 201);

    const sixth = await send(sosBody());
    assert.equal(sixth.status, 429);
    assert.equal(sixth.body.code, 'SOS_LIMIT');
    assert.match(sixth.body.message, /not sent yet.*112/);
    assert.ok(Number(sixth.headers.get('retry-after')) > 0);

    for (const body of bodies) assert.equal((await send(body)).status, 200, 'a retry');
    assert.equal((await send({ ...bodies[4], photo: 'data:image/jpeg;base64,/9j/4AAQSkZJRg==' })).body.photo_saved, true);
    assert.equal((await send(sosBody(), people.neighbour)).status, 201, 'another person is not affected');
  });

  it('a refused form does not use up the limit', async () => {
    const s = await server({ SOS_LIMIT: '1' });
    const sender = await person('citizen');
    for (let i = 0; i < 3; i++) assert.equal((await s.call('POST', '/api/sos', sender.token, { type: '' })).status, 400);
    assert.equal((await s.call('POST', '/api/sos', sender.token, sosBody())).status, 201);
  });
});

describe('Other limits', () => {
  it('phone number changes are limited per person', async () => {
    const s = await server({});
    const sender = await person('citizen');
    const change = () => s.call('PATCH', '/api/me/profile', sender.token, { phone: '98765 43210' });
    for (let i = 0; i < 20; i++) assert.equal((await change()).status, 200);
    assert.equal((await change()).status, 429);
  });

  it('SMS: many accounts together cannot flood one phone number', async () => {
    fake.useInThisProcess();
    resetRateLimits();
    const results = [];
    for (let i = 0; i < 7; i++) {
      const sender = await person('citizen');
      const id = (await api.call('POST', '/api/sos', sender.token, sosBody({ phone: '98765 43210' }))).body.sos.id;
      results.push((await notifySosEvent({ sosId: id, eventType: 'SOS_CREATED' })).status);
    }
    assert.deepEqual(results, [...Array(6).fill('sent'), 'failed']);
  });
});

// ---------------------------------------------------------------------------
describe('The visitor\'s real address behind proxies', () => {
  const from = (s, chain, token = 'bad-token', route = '/api/me') =>
    s.call('GET', route, token, undefined, chain ? { 'X-Forwarded-For': chain } : {});

  it('behind Nginx (1): made-up addresses in front do not help', async () => {
    const s = await server({ TRUST_PROXY_HOPS: '1', LOGIN_FAILURE_LIMIT: '3' });
    for (let i = 0; i < 3; i++) assert.equal((await from(s, `10.9.8.${i}, 203.0.113.7`)).status, 401);
    assert.equal((await from(s, '10.9.8.99, 203.0.113.7')).status, 429);
    assert.equal((await from(s, '203.0.113.8')).status, 401, 'another visitor is not affected');
  });

  it('behind CloudFront and Nginx (2): the visitor counts, not the CloudFront address', async () => {
    const s = await server({ TRUST_PROXY_HOPS: '2', LOGIN_FAILURE_LIMIT: '3' });
    for (let i = 0; i < 3; i++) assert.equal((await from(s, `1.1.1.${i}, 203.0.113.7, 130.176.0.${i}`)).status, 401);
    assert.equal((await from(s, '1.1.1.9, 203.0.113.7, 130.176.0.9')).status, 429);
    assert.equal((await from(s, '203.0.113.8, 130.176.0.1')).status, 401);
  });

  it('with no proxy (0, or nonsense): the header is not believed at all', async () => {
    const s = await server({ TRUST_PROXY_HOPS: 'true', LOGIN_FAILURE_LIMIT: '3' });
    for (let i = 0; i < 3; i++) assert.equal((await from(s, `203.0.113.${i}`)).status, 401);
    assert.equal((await from(s, '203.0.113.200')).status, 429);
  });

  it('a blocked address can still send an SOS, and a login that worked goes on working', async () => {
    const s = await server({ TRUST_PROXY_HOPS: '1', LOGIN_FAILURE_LIMIT: '3' });
    const here = { 'X-Forwarded-For': '203.0.113.7' };
    assert.equal((await from(s, '203.0.113.7', people.citizen.token)).status, 200);
    for (let i = 0; i < 3; i++) await from(s, '203.0.113.7');
    assert.equal((await from(s, '203.0.113.7')).status, 429);
    assert.equal((await from(s, '203.0.113.7', people.citizen.token)).status, 200);
    assert.equal((await from(s, '203.0.113.7', people.neighbour.token)).status, 429);
    assert.equal((await s.call('POST', '/api/sos', people.neighbour.token, sosBody(), here)).status, 201);
  });
});

// ---------------------------------------------------------------------------
describe('A hazard report', () => {
  const report = async (place) => {
    const { status, body } = await api.call('POST', '/api/hazard-reports', people.citizen.token, { road_name: 'Test road', location: 'Near the tank', ...place });
    assert.equal(status, 201);
    return body.data;
  };
  const verify = async (id) => (await api.call('PATCH', `/api/hazard-reports/${id}/verify`, people.admin.token)).body;

  it('without GPS has no place on the map, and blocks no road', async () => {
    for (const place of [{}, { lat: null, lng: null }, { lat: 'x', lng: 78 }, { lat: 17.4 }, { lat: 200, lng: 78 }]) {
      const saved = await report(place);
      assert.deepEqual([saved.lat, saved.lng, saved.polyline], [null, null, null], JSON.stringify(place));
    }
    const { data, road_feature, message } = await verify((await report({})).id);
    assert.deepEqual([data.status, road_feature], ['verified', null]);
    assert.match(message, /no map pin/);
  });

  it('with GPS is placed there', async () => {
    const saved = await report({ lat: 17.4, lng: 78.5 });
    assert.deepEqual([saved.lat, saved.lng], [17.4, 78.5]);
    assert.equal((await verify(saved.id)).road_feature.geometry.coordinates.length, 3);
  });

  it('nobody gets the "nearest" shelter to an unknown place', async () => {
    assert.equal((await api.call('GET', '/api/shelters/nearest')).body.data, null);
    assert.ok((await api.call('GET', '/api/shelters/nearest?lat=17.4&lng=78.5')).body.data.id);
    assert.equal((await api.call('GET', '/api/shelters')).body.data[0].distance_km, null);
  });
});

// ---------------------------------------------------------------------------
describe('Headers and error messages', () => {
  it('sends the security headers, but nothing that needs HTTPS yet', async () => {
    const { headers } = await api.call('GET', '/api/health');
    assert.match(headers.get('content-security-policy'), /default-src 'none'/);
    assert.doesNotMatch(headers.get('content-security-policy'), /upgrade-insecure-requests/);
    assert.equal(headers.get('strict-transport-security'), null);
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    assert.equal(headers.get('x-powered-by'), null);
  });

  it('never shows internal details', async () => {
    const secret = /secret internal|stack|\bat .*\.js|node_modules|SyntaxError|JSON at|undefined|details/i;
    const answers = [
      await api.call('POST', '/api/sos', people.citizen.token, '{broken json'),
      await api.call('GET', '/api/risk?lat=x&lng=y'),
      await api.call('GET', '/api/route?from=x&to=y', people.citizen.token),
      await api.call('GET', '/api/nothing-here'),
      await api.call('GET', '/api/sos/%E0%A4%A', people.citizen.token),
      await api.call('POST', '/api/messages', people.r1.token, 'x'.repeat(16 * 1024 * 1024)),
    ];
    fake.state.databaseDown = true;
    answers.push(await api.call('GET', '/api/sos/FQ1024', people.admin.token));
    answers.push(await api.call('GET', '/api/incidents/export.csv', people.admin.token));
    answers.push(await api.call('GET', '/api/sos/FQ1024/sms-logs', people.admin.token));
    answers.push(await api.call('PATCH', '/api/me/profile', people.admin.token, { sms_enabled: true }));
    fake.state.databaseDown = false;
    assert.deepEqual(answers.map((a) => a.status), [400, 400, 400, 404, 400, 413, 503, 500, 500, 503]);
    for (const { body } of answers) assert.doesNotMatch(JSON.stringify(body), secret);
  });

  it('words typed by a citizen cannot become a formula in the exported file', async () => {
    await api.call('POST', '/api/sos', people.citizen.token, sosBody({ type: '=HYPERLINK("http://bad","x")' }));
    const { body } = await api.call('GET', '/api/incidents/export.csv', people.admin.token);
    assert.match(body, /"'=HYPERLINK\(""http:\/\/bad"",""x""\)"/);
  });
});

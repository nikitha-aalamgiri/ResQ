/**
 * Login and role tests against the real API server, with a FAKE Supabase.
 * Needs no keys and never leaves this machine.
 */
import './offline-env.js'; // must stay first: no live database in tests

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const person = (n, extra = {}) => ({
  id: `aaaaaaaa-0000-0000-0000-00000000000${n}`,
  email: `fake-${n}@example.com`,
  aud: 'authenticated',
  role: 'authenticated',
  user_metadata: {},
  ...extra,
});

// Token -> who Supabase says it belongs to
const USERS = {
  'citizen-token': person(1),
  'admin-token': person(2),
  'sneaky-token': person(3, { user_metadata: { role: 'admin' } }),
  'no-profile-token': person(4),
  'unreadable-profile-token': person(5),
};
// The profiles table: the only place a role may come from
const PROFILES = {
  [person(1).id]: { id: person(1).id, role: 'citizen', full_name: 'Fake Citizen', phone: null },
  [person(2).id]: { id: person(2).id, role: 'admin', full_name: 'Fake Admin', phone: null },
  [person(3).id]: { id: person(3).id, role: 'citizen', full_name: 'Fake Sneaky', phone: null },
};

const savedSos = [];

function fakeSupabase(req, res) {
  const url = new URL(req.url, 'http://fake');
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  let raw = '';
  req.on('data', (chunk) => (raw += chunk));
  req.on('end', () => {
    if (url.pathname === '/auth/v1/user') {
      const token = req.headers.authorization?.split(' ')[1];
      if (token === 'auth-down-token') return send(503, { msg: 'down' });
      return USERS[token] ? send(200, USERS[token]) : send(403, { code: 403, error_code: 'bad_jwt', msg: 'bad token' });
    }
    if (url.pathname === '/rest/v1/profiles') {
      const id = url.searchParams.get('id')?.replace('eq.', '');
      if (req.method === 'PATCH') return send(400, { code: 'PGRST204', message: 'fake write failure' });
      if (id === person(5).id) return send(400, { code: '42501', message: 'permission denied' });
      const row = PROFILES[id];
      const wantsObject = req.headers.accept?.includes('vnd.pgrst.object');
      return send(200, wantsObject ? row || null : row ? [row] : []);
    }
    if (url.pathname === '/rest/v1/sos_requests' && req.method === 'POST') savedSos.push(JSON.parse(raw));
    return send(req.method === 'GET' ? 200 : 201, []);
  });
}

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

let fake;
let api;
let baseUrl;

const call = async (route, token, options = {}) => {
  const response = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  return { status: response.status, body: await response.json() };
};

const sendSos = (token, extra = {}) =>
  call('/api/sos', token, {
    method: 'POST',
    body: JSON.stringify({ type: 'trapped', latitude: 17.375, longitude: 78.4867, ...extra }),
  });

describe('Login and roles', () => {
  before(async () => {
    // [::1] on purpose: the server treats "127.0.0.1" and "localhost" as "no database"
    fake = http.createServer(fakeSupabase);
    await new Promise((resolve) => fake.listen(0, '::1', resolve));
    const port = await freePort();
    baseUrl = `http://127.0.0.1:${port}`;

    // cwd is a temp folder so that server/.env is not read at all
    api = spawn(process.execPath, [path.join(serverDir, 'src/index.js')], {
      cwd: os.tmpdir(),
      stdio: 'ignore',
      env: {
        ...process.env,
        PORT: String(port),
        SUPABASE_URL: `http://[::1]:${fake.address().port}`,
      },
    });

    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(`${baseUrl}/api/health`)).ok) return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    throw new Error('API server did not start');
  });

  after(() => {
    api?.kill();
    fake?.close();
  });

  it('lets a real citizen through and reports the role "citizen"', async () => {
    const { status, body } = await call('/api/me', 'citizen-token');
    assert.equal(status, 200);
    assert.equal(body.role, 'citizen');
  });

  it('answers 401 to a wrong token and to no token', async () => {
    assert.equal((await call('/api/me', 'wrong-token')).status, 401);
    assert.equal((await call('/api/me')).status, 401);
  });

  it('answers 403 when a citizen opens an admin route', async () => {
    assert.equal((await call('/api/admin/system', 'citizen-token')).status, 403);
    assert.equal((await call('/api/admin/system', 'admin-token')).status, 200);
  });

  it('ignores a role that was typed in at sign-up', async () => {
    assert.equal((await call('/api/me', 'sneaky-token')).body.role, 'citizen');
    assert.equal((await call('/api/admin/system', 'sneaky-token')).status, 403);
  });

  it('never guesses a role when the profile is missing or unreadable', async () => {
    assert.equal((await call('/api/me', 'no-profile-token')).status, 403);
    assert.equal((await call('/api/me', 'unreadable-profile-token')).status, 503);
  });

  it('answers 503, not 401, when the token cannot be checked', async () => {
    assert.equal((await call('/api/me', 'auth-down-token')).status, 503);
  });

  it('does not report success when the profile could not be saved', async () => {
    const { status } = await call('/api/me/profile', 'citizen-token', {
      method: 'PATCH',
      body: JSON.stringify({ sms_enabled: false }),
    });
    assert.equal(status, 503);
  });

  it('protects the offline bundle and serves it with a token', async () => {
    assert.equal((await call('/api/offline/bundle')).status, 401);
    assert.equal((await call('/api/offline/bundle', 'citizen-token')).status, 200);
  });

  it('accepts an SOS without a phone number and invents none', async () => {
    const { status, body } = await sendSos('citizen-token');
    assert.equal(status, 201);
    assert.equal(body.sos.citizen_phone, '');
    assert.equal(savedSos.at(-1).citizen_phone, '');
  });

  it('uses the number typed on the SOS form, and never rejects an SOS over it', async () => {
    assert.equal((await sendSos('citizen-token', { phone: '98765 43210' })).body.sos.citizen_phone, '+91-9876543210');
    assert.equal((await sendSos('citizen-token', { phone: 'no idea' })).body.sos.citizen_phone, '');
    assert.equal((await sendSos('citizen-token', { phone: '1'.repeat(80) })).status, 201);
  });

  it('keeps the demo logins working', async () => {
    assert.equal((await call('/api/me', 'demo-token-admin')).body.role, 'admin');
  });
});

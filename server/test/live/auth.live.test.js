/**
 * LIVE login test against the real Supabase project in server/.env.
 * Run on purpose with `npm run test:live`. It is not part of `npm test`.
 *
 * It creates fake @example.com citizens and deletes ONLY those accounts at the end.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
dotenv.config({ path: path.join(serverDir, '.env'), quiet: true });

const { SUPABASE_URL: url, SUPABASE_ANON_KEY: anonKey, SUPABASE_SERVICE_ROLE_KEY: serviceKey } = process.env;
if (!url || !anonKey || !serviceKey || /127\.0\.0\.1|localhost|your-project-id/.test(url)) {
  console.error('test:live needs a real SUPABASE_URL, SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY in server/.env');
  process.exit(1);
}

const noSession = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(url, serviceKey, noSession);
const visitor = () => createClient(url, anonKey, noSession);

const runId = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
const password = `Fake-${crypto.randomBytes(12).toString('base64url')}`;
const strayRowId = `LIVE-TEST-${runId}`;
const DEMO_ID = /^00000000-0000-0000-0000-00000000000[1-7]$/;
const created = []; // ids of the accounts made by THIS run, and nothing else

let api;
let baseUrl;
let needsConfirmation;

async function makeCitizen(label, metadata = {}) {
  const email = `resq-live-test-${runId}-${label}@example.com`;
  const client = visitor();
  const data = { full_name: `Live Test ${label}`, ...metadata };

  if (needsConfirmation) {
    // Create it already confirmed, so no email is sent to a fake address
    const made = await admin.auth.admin.createUser({ email, password, email_confirm: true, user_metadata: data });
    assert.ifError(made.error);
    created.push(made.data.user.id);
  } else {
    // The same call the sign-up form makes
    const signedUp = await client.auth.signUp({ email, password, options: { data } });
    assert.ifError(signedUp.error);
    created.push(signedUp.data.user.id);
  }

  const login = await client.auth.signInWithPassword({ email, password });
  assert.ifError(login.error);
  return { id: login.data.user.id, email, token: login.data.session.access_token, client };
}

const call = async (route, token, options = {}) => {
  const response = await fetch(`${baseUrl}${route}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  return { status: response.status, body: await response.json() };
};

const demoProfileCount = async () => {
  const { data, error } = await admin.from('profiles').select('id');
  assert.ifError(error);
  return data.filter((row) => DEMO_ID.test(row.id)).length;
};

describe('Login against the live Supabase project', () => {
  let citizen;
  let demoBefore;

  before(async () => {
    const settings = await fetch(`${url}/auth/v1/settings`, { headers: { apikey: anonKey } });
    needsConfirmation = !(await settings.json()).mailer_autoconfirm;
    demoBefore = await demoProfileCount();

    const port = await new Promise((resolve) => {
      const probe = net.createServer().listen(0, () => {
        const { port: free } = probe.address();
        probe.close(() => resolve(free));
      });
    });
    baseUrl = `http://127.0.0.1:${port}`;
    api = spawn(process.execPath, ['src/index.js'], {
      cwd: serverDir,
      stdio: 'ignore',
      env: { ...process.env, PORT: String(port), SMS_PROVIDER: 'mock' },
    });
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await fetch(`${baseUrl}/api/health`).then((r) => r.ok, () => false);
      if (!up) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(up, 'API server did not start');

    citizen = await makeCitizen('citizen');
  });

  after(async () => {
    api?.kill();
    await admin.from('sos_requests').delete().eq('id', strayRowId);

    const failed = [];
    for (const id of created) {
      if (DEMO_ID.test(id)) continue; // never a demo user
      const { error } = await admin.auth.admin.deleteUser(id); // the profile row goes with it
      const left = await admin.from('profiles').select('id').eq('id', id);
      if (error || left.error || left.data.length > 0) failed.push(id);
    }
    console.log(`Deleted ${created.length - failed.length} of ${created.length} test accounts created by this run.`);
    assert.deepEqual(failed, [], 'delete these accounts by hand in the Supabase dashboard');
  });

  it('a real citizen signs up, logs in and /api/me shows "citizen"', async () => {
    const { status, body } = await call('/api/me', citizen.token);
    assert.equal(status, 200);
    assert.equal(body.role, 'citizen');
    assert.equal(body.email, citizen.email);
  });

  it('a wrong token gets 401', async () => {
    assert.equal((await call('/api/me', 'not-a-real-token')).status, 401);
    const tampered = `${citizen.token.slice(0, -6)}AAAAAA`;
    assert.equal((await call('/api/me', tampered)).status, 401);
  });

  it('a citizen opening an admin route gets 403', async () => {
    assert.equal((await call('/api/admin/system', citizen.token)).status, 403);
  });

  it('signing up as "admin" still gives a citizen', async () => {
    const sneaky = await makeCitizen('wants-admin', { role: 'admin' });
    assert.equal((await call('/api/me', sneaky.token)).body.role, 'citizen');
    assert.equal((await call('/api/admin/system', sneaky.token)).status, 403);
  });

  it('a second sign-up with the same email never gives a session', async () => {
    const { data } = await visitor().auth.signUp({ email: citizen.email, password: 'Fake-other-password-1' });
    assert.equal(data.session, null);
  });

  it('a citizen cannot change their own role', async () => {
    await citizen.client.from('profiles').update({ role: 'admin' }).eq('id', citizen.id);
    assert.equal((await call('/api/me', citizen.token)).body.role, 'citizen');
  });

  it('a visitor cannot insert an SOS directly into the database', async () => {
    const { error } = await visitor().from('sos_requests').insert({
      id: strayRowId,
      citizen_name: 'Live Test Visitor',
      citizen_phone: '',
      emergency_type: 'trapped',
      latitude: 17.375,
      longitude: 78.4867,
      address: 'Live test',
    });
    assert.ok(error, 'the insert should have been refused');
  });

  it('saves a profile change', async () => {
    const { status } = await call('/api/me/profile', citizen.token, {
      method: 'PATCH',
      body: JSON.stringify({ phone: '9000000000' }),
    });
    assert.equal(status, 200);
    const { data, error } = await admin.from('profiles').select('phone').eq('id', citizen.id).single();
    assert.ifError(error);
    assert.equal(data.phone, '+91-9000000000');
  });

  it('serves the offline bundle with the login token', async () => {
    assert.equal((await call('/api/offline/bundle')).status, 401);
    assert.equal((await call('/api/offline/bundle', citizen.token)).status, 200);
  });

  it('leaves the demo users alone', async () => {
    assert.equal(await demoProfileCount(), demoBefore);
  });
});

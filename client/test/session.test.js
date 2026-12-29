import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { checkSession, fetchMe, readVerifiedProfile, saveVerifiedProfile } from '../src/lib/session.js';

const citizen = { id: 'fake-user-1', email: 'fake-1@example.com', role: 'citizen' };

const items = new Map();
const storage = {
  getItem: (key) => items.get(key) ?? null,
  setItem: (key, value) => items.set(key, value),
  removeItem: (key) => items.delete(key),
};

const loggedIn = async () => ({ data: { session: { access_token: 'fake-token', user: { id: citizen.id } } }, error: null });
// What Supabase returns offline once the token has expired
const offlineExpired = async () => ({ data: { session: null }, error: { name: 'AuthRetryableFetchError' } });
const loggedOut = async () => ({ data: { session: null }, error: null });

const server = (status, body) => async () => ({ ok: status < 400, status, json: async () => body });
const noInternet = async () => {
  throw new TypeError('Failed to fetch');
};

const check = (getSession, fetchImpl) =>
  checkSession({
    getSession,
    storage,
    fetchProfile: (token) => fetchMe({ url: '/api/me', token, fetchImpl }),
  });

describe('Saved login and /api/me', () => {
  beforeEach(() => items.clear());

  it('saves the role the server confirmed', async () => {
    const result = await check(loggedIn, server(200, citizen));
    assert.equal(result.kind, 'confirmed');
    assert.equal(readVerifiedProfile(citizen.id, storage).role, 'citizen');
  });

  it('keeps the user signed in when there is no internet', async () => {
    saveVerifiedProfile(citizen, storage);
    for (const attempt of [check(loggedIn, noInternet), check(offlineExpired, noInternet)]) {
      const result = await attempt;
      assert.equal(result.kind, 'offline');
      assert.equal(result.profile.role, 'citizen');
    }
  });

  it('keeps the user signed in when the server is in trouble', async () => {
    saveVerifiedProfile(citizen, storage);
    assert.equal((await check(loggedIn, server(503, {}))).kind, 'offline');
  });

  it('logs out on a real 401 or 403 and forgets the role', async () => {
    for (const status of [401, 403]) {
      saveVerifiedProfile(citizen, storage);
      assert.equal((await check(loggedIn, server(status, {}))).kind, 'rejected');
      assert.equal(readVerifiedProfile(null, storage), null);
    }
  });

  it('forgets the role when there is no saved login', async () => {
    saveVerifiedProfile(citizen, storage);
    assert.equal((await check(loggedOut, noInternet)).kind, 'signed_out');
    assert.equal(readVerifiedProfile(null, storage), null);
  });

  it('does not show one user the role saved for another', async () => {
    saveVerifiedProfile({ ...citizen, id: 'someone-else', role: 'admin' }, storage);
    assert.equal((await check(loggedIn, noInternet)).kind, 'unconfirmed');
  });
});

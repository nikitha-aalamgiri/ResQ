import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO_ENABLED, DEMO_USERS, demoAccountFor, isSimulated, readDemoLogin, saveDemoLogin } from '../src/lib/demo.js';

const makePhone = (items = {}) => {
  const map = new Map(Object.entries(items));
  return {
    map,
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => map.set(key, value),
    removeItem: (key) => map.delete(key),
  };
};

describe('Demo switch', () => {
  it('is off when nobody set it', () => assert.equal(DEMO_ENABLED, false));

  it('off: an old demo login and the demo tools are removed from the phone', () => {
    const storage = makePhone({ resq_simulated_offline: 'true', resq_demo_simulation: 'true', my_own_setting: 'stays' });
    saveDemoLogin(DEMO_USERS.admin, storage);
    assert.equal(isSimulated('resq_simulated_offline', { storage }), false);
    assert.equal(readDemoLogin({ storage }), null);
    assert.deepEqual([...storage.map.keys()], ['my_own_setting']);
  });

  it('off: a demo email is an ordinary email that needs its password', () => {
    for (const { email } of Object.values(DEMO_USERS)) assert.equal(demoAccountFor(email), null);
  });

  it('on: the demo logins work, and a broken or unknown one is removed', () => {
    const on = { enabled: true };
    assert.equal(demoAccountFor(' Admin@ResQ.gov.in ', true).role, 'admin');
    assert.equal(demoAccountFor('someone@example.com', true), null);
    const storage = makePhone();
    saveDemoLogin(DEMO_USERS.citizen, storage);
    assert.equal(readDemoLogin({ storage, ...on }).profile.role, 'citizen');
    for (const [token, profile] of [['made-up', '{"role":"admin"}'], ['demo-token-admin', '{broken']]) {
      const bad = makePhone({ floodwatch_auth_token: token, floodwatch_auth_profile: profile });
      assert.equal(readDemoLogin({ storage: bad, ...on }), null);
      assert.equal(bad.map.size, 0);
    }
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { nginxFile, securityHeaders } from '../scripts/security-headers.js';

const env = { VITE_SUPABASE_URL: 'https://some-project.supabase.co', VITE_API_URL: '/api' };
const rules = (settings = env) =>
  Object.fromEntries(securityHeaders(settings)['Content-Security-Policy'].split('; ').map((r) => [r.split(' ')[0], r.split(' ').slice(1)]));

describe('Security headers for the pages', () => {
  it('lets in what the app needs', () => {
    const r = rules();
    for (const place of ['https://some-project.supabase.co', 'wss://some-project.supabase.co', "'self'"]) assert.ok(r['connect-src'].includes(place), place);
    for (const place of ['data:', 'blob:', 'https://tile.openstreetmap.org', 'https://some-project.supabase.co']) assert.ok(r['img-src'].includes(place), place);
    const permissions = securityHeaders(env)['Permissions-Policy'];
    assert.match(permissions, /geolocation=\(self\)/);
    assert.match(permissions, /camera=\(self\)/);
  });

  it('allows every map server the code uses, for pictures and for offline saving', () => {
    const map = fs.readFileSync(new URL('../src/lib/mapConfig.jsx', import.meta.url), 'utf8');
    const servers = [...map.matchAll(/url: '(https:\/\/[^/']+)/g)].map((m) => m[1].replace('{s}.', '*.'));
    assert.ok(servers.length > 0);
    for (const server of servers) {
      assert.ok(rules()['img-src'].includes(server), server);
      assert.ok(rules()['connect-src'].includes(server), server);
    }
  });

  it('still works on plain http: nothing here needs HTTPS', () => {
    assert.doesNotMatch(nginxFile(env), /upgrade-insecure-requests|Strict-Transport-Security/i);
  });

  it('runs no script from another place or from inside the page', () => assert.deepEqual(rules()['script-src'], ["'self'"]));

  it('takes the addresses from the build settings, and stops when they are wrong', () => {
    const other = rules({ VITE_SUPABASE_URL: 'http://127.0.0.1:54321', VITE_API_URL: 'http://localhost:5000/api', VITE_MAP_TILE_URL: 'https://{s}.tiles.example/{z}/{x}/{y}.png' });
    for (const place of ['ws://127.0.0.1:54321', 'http://localhost:5000', 'https://*.tiles.example']) assert.ok(other['connect-src'].includes(place), place);
    for (const bad of [undefined, 'not an address', "https://x.co'; script-src *"]) assert.throws(() => nginxFile({ VITE_SUPABASE_URL: bad }));
  });

  it('Nginx sends them with every kind of page file', () => {
    // An add_header inside a location switches off all the ones from outside it
    const conf = fs.readFileSync(new URL('../nginx.conf', import.meta.url), 'utf8');
    const locations = conf.split(/\n\s+location /).slice(1).filter((block) => !block.startsWith('/api/'));
    assert.equal(locations.length, 3);
    for (const block of locations) assert.match(block, /include \/etc\/nginx\/security-headers\.conf;/);
  });
});

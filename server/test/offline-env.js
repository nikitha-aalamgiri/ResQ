/**
 * Keeps `npm test` away from any real Supabase project.
 *
 * Import this FIRST in every offline test. dotenv never overwrites a variable that is
 * already set, so these placeholders win over whatever is in server/.env.
 * Port 9 is a blocked port: any database call fails at once without leaving the machine.
 */
process.env.SUPABASE_URL = 'http://127.0.0.1:9';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-only-not-a-real-key';
process.env.SUPABASE_ANON_KEY = 'test-only-not-a-real-key';
process.env.SMS_PROVIDER = 'mock';
process.env.ENABLE_DEMO_AUTH = 'false';
process.env.TRUST_PROXY_HOPS = '0';

// Answer those calls here with a plain error, so the library does not spend
// seconds retrying a database that is deliberately not there. A test that needs a
// database puts an in-memory one here (see helpers/fakeSupabase.js).
export const offlineDatabase = { fetch: null };
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (String(input?.url ?? input).startsWith(process.env.SUPABASE_URL)) {
    if (offlineDatabase.fetch) return offlineDatabase.fetch(input, init);
    return Promise.resolve(
      new Response(JSON.stringify({ message: 'No database in offline tests' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })
    );
  }
  return realFetch(input, init);
};

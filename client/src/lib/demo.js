/**
 * Demo logins and demo tools. OFF unless the app was built with VITE_ENABLE_DEMO_AUTH=true.
 * The server has its own switch (ENABLE_DEMO_AUTH) and refuses demo tokens when that is off,
 * so this one only decides what the screens show.
 */
export const DEMO_ENABLED = import.meta.env?.VITE_ENABLE_DEMO_AUTH === 'true';

const TOKEN_KEY = 'floodwatch_auth_token';
const PROFILE_KEY = 'floodwatch_auth_profile';
const TOOL_KEYS = ['resq_simulated_offline', 'resq_demo_simulation'];

// Pre-configured Demo Accounts matching seed.sql
export const DEMO_USERS = {
  citizen: {
    id: '00000000-0000-0000-0000-000000000005',
    email: 'arif.hyd@example.com',
    full_name: 'Mohammed Arif',
    phone: '+91-9849033331',
    role: 'citizen',
    agency_name: null,
    token: 'demo-token-citizen',
  },
  responder: {
    id: '00000000-0000-0000-0000-000000000002',
    email: 'vikram.ndrf@resq.gov.in',
    full_name: 'Inspector K. Vikram',
    phone: '+91-9849022221',
    role: 'responder',
    agency_name: '10th Battalion NDRF (Inflatable Boat Rescue)',
    token: 'demo-token-responder',
  },
  admin: {
    id: '00000000-0000-0000-0000-000000000001',
    email: 'admin@resq.gov.in',
    full_name: 'Suresh Reddy',
    phone: '+91-9849011111',
    role: 'admin',
    agency_name: 'Telangana State Disaster Management Authority (TSDMA)',
    token: 'demo-token-admin',
  },
};

const DEMO_TOKENS = [...Object.values(DEMO_USERS).map((d) => d.token), 'demo-token-citizen-custom'];

/** The demo account behind an email, or null. Always null when demo is off. */
export const demoAccountFor = (email, enabled = DEMO_ENABLED) =>
  (enabled && Object.values(DEMO_USERS).find((d) => d.email.toLowerCase() === email.trim().toLowerCase())) || null;

export function saveDemoLogin(profile, storage = localStorage) {
  storage.setItem(TOKEN_KEY, profile.token);
  storage.setItem(PROFILE_KEY, JSON.stringify(profile));
}

export function clearDemoLogin(storage = localStorage) {
  storage.removeItem(TOKEN_KEY);
  storage.removeItem(PROFILE_KEY);
}

/**
 * The saved demo login as { token, profile }, or null. Anything that is not a valid demo
 * login is removed from the phone, and when demo is off that means every one of them.
 */
export function readDemoLogin({ storage = localStorage, enabled = DEMO_ENABLED } = {}) {
  if (!enabled) TOOL_KEYS.forEach((key) => storage.removeItem(key));
  const token = storage.getItem(TOKEN_KEY);
  if (enabled && DEMO_TOKENS.includes(token)) {
    try {
      const profile = JSON.parse(storage.getItem(PROFILE_KEY));
      if (profile?.role) return { token, profile };
    } catch {
      // Broken entry: remove it below
    }
  }
  clearDemoLogin(storage);
  return null;
}

/** Demo tools that pretend something ("no internet", "a team is here"). Never on when demo is off. */
export const isSimulated = (key, { storage = localStorage, enabled = DEMO_ENABLED } = {}) =>
  enabled && storage.getItem(key) === 'true';

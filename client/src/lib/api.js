import { supabase } from './supabase';
import { readDemoLogin } from './demo';

export const API_BASE_URL = import.meta.env.VITE_API_URL || 'http://localhost:5000/api';

/** The live Supabase session token, or else the demo token (only when demo is on). */
export async function getAuthToken() {
  try {
    const { data: { session }, error } = await supabase.auth.getSession();
    if (error) console.warn('[api] No session token:', error.name);
    if (session?.access_token) return session.access_token;
  } catch (err) {
    console.warn('[api] No session token:', err.message);
  }
  return readDemoLogin()?.token ?? null;
}

/**
 * fetch() against the ResQ API with the login token attached. Returns the raw Response.
 */
export async function authFetch(endpoint, options = {}) {
  const url = endpoint.startsWith('http') ? endpoint : `${API_BASE_URL}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;
  const token = await getAuthToken();

  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });

  // AuthContext checks the login again, and logs out only if the server confirms the 401
  if (response.status === 401 && token) {
    window.dispatchEvent(new Event('resq:unauthorized'));
  }
  return response;
}

/**
 * Universal API Fetch Client
 * Automatically attaches Supabase session Bearer token or demo drill token.
 */
export async function apiFetch(endpoint, options = {}) {
  const response = await authFetch(endpoint, options);

  // Automatically parse JSON if possible
  const contentType = response.headers.get('content-type');
  let data = null;
  if (contentType && contentType.includes('application/json')) {
    data = await response.json();
  } else {
    data = await response.text();
  }

  if (!response.ok) {
    const error = new Error(data?.message || data?.error || `HTTP error ${response.status}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }

  return data;
}

export default apiFetch;

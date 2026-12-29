/**
 * Who is signed in, as confirmed by the ResQ server (GET /api/me).
 *
 * The last confirmed profile is kept on the device so the app still opens without
 * internet. It is for DISPLAY ONLY: the server checks the token and reads the role
 * from the database again on every protected request.
 */
const CACHE_KEY = 'resq_verified_profile';

export function saveVerifiedProfile(profile, storage = globalThis.localStorage) {
  storage.setItem(CACHE_KEY, JSON.stringify(profile));
}

export function clearVerifiedProfile(storage = globalThis.localStorage) {
  storage.removeItem(CACHE_KEY);
}

/** Pass a userId to get the profile only if it belongs to that user. */
export function readVerifiedProfile(userId = null, storage = globalThis.localStorage) {
  try {
    const profile = JSON.parse(storage.getItem(CACHE_KEY));
    if (!profile?.id || !profile.role) return null;
    return userId && profile.id !== userId ? null : profile;
  } catch {
    return null;
  }
}

/** True when Supabase could not be reached, as opposed to it saying "no". */
export function isNetworkError(error) {
  return error?.name === 'AuthRetryableFetchError' || globalThis.navigator?.onLine === false;
}

/**
 * Asks the server who this token belongs to.
 *   confirmed   - the server accepted the token
 *   rejected    - a real 401 or 403: the user must be logged out
 *   unreachable - no internet or server trouble: says nothing about the user
 */
export async function fetchMe({ url, token, fetchImpl = fetch, timeoutMs = 8000 }) {
  try {
    const response = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 401 || response.status === 403) {
      const body = await response.json().catch(() => null);
      return { kind: 'rejected', message: body?.message || 'Your login was not accepted. Please sign in again.' };
    }
    if (!response.ok) return { kind: 'unreachable' };
    const profile = await response.json();
    return profile?.id && profile.role ? { kind: 'confirmed', profile } : { kind: 'unreachable' };
  } catch {
    return { kind: 'unreachable' };
  }
}

/**
 * Decides what the app should show for the saved Supabase login.
 *   confirmed   - server says yes (profile is saved for offline use)
 *   offline     - cannot check now; keep showing the last confirmed profile
 *   unconfirmed - cannot check now and nothing was ever confirmed
 *   rejected    - server said 401/403
 *   signed_out  - there is no saved login
 */
export async function checkSession({ getSession, fetchProfile, storage = globalThis.localStorage }) {
  let data = null;
  let error = null;
  try {
    ({ data, error } = await getSession());
  } catch (err) {
    error = err;
  }
  const session = data?.session;

  if (!session) {
    // Offline with an expired token, Supabase cannot refresh it. That is not a logout.
    if (error && isNetworkError(error)) {
      const profile = readVerifiedProfile(null, storage);
      return profile ? { kind: 'offline', profile } : { kind: 'unconfirmed' };
    }
    clearVerifiedProfile(storage);
    return { kind: 'signed_out' };
  }

  const result = await fetchProfile(session.access_token);
  if (result.kind === 'confirmed') {
    saveVerifiedProfile(result.profile, storage);
    return result;
  }
  if (result.kind === 'rejected') {
    clearVerifiedProfile(storage);
    return result;
  }
  const profile = readVerifiedProfile(session.user?.id, storage);
  return profile ? { kind: 'offline', profile } : { kind: 'unconfirmed' };
}

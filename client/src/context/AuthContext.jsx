import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import { supabase } from '../lib/supabase';
import { clearUserSessionData } from '../offline/db';
import { API_BASE_URL, getAuthToken } from '../lib/api';
import {
  checkSession,
  fetchMe,
  readVerifiedProfile,
  saveVerifiedProfile,
  clearVerifiedProfile,
} from '../lib/session';
import { DEMO_USERS, clearDemoLogin, demoAccountFor, readDemoLogin, saveDemoLogin } from '../lib/demo';

const AuthContext = createContext(null);

const fetchProfile = (token) => fetchMe({ url: `${API_BASE_URL}/me`, token });

const supabaseStorageKeys = () => Object.keys(localStorage).filter((key) => /^sb-.+-auth-token$/.test(key));

/** Signs out of Supabase. The saved login is removed even when there is no internet. */
async function endSupabaseSession(options) {
  try {
    const { error } = await supabase.auth.signOut(options);
    if (error) throw error;
  } catch (err) {
    console.warn('[AuthContext] Sign-out did not reach the server:', err.name);
    supabaseStorageKeys().forEach((key) => localStorage.removeItem(key));
  }
}

function friendlyAuthError(error) {
  if (error.name === 'AuthRetryableFetchError') {
    return 'Cannot reach the login service. Check your internet connection and try again.';
  }
  if (error.code === 'email_not_confirmed') {
    return 'Your email is not confirmed yet. Open the link in the confirmation email, then sign in.';
  }
  return error.message;
}

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const [role, setRole] = useState(null);
  const [loading, setLoading] = useState(true);
  const [needsCheck, setNeedsCheck] = useState(false); // showing a profile the server has not confirmed now

  const userIdRef = useRef(null);
  const busyRef = useRef(false); // a sign-in or sign-up is running
  const changeRef = useRef(0); // bumped on every login change, to drop late answers

  const show = useCallback((next) => {
    userIdRef.current = next?.id ?? null;
    setUser(next ? { id: next.id, email: next.email } : null);
    setProfile(next);
    setRole(next?.role ?? null);
  }, []);

  /** Checks the saved Supabase login with the server. */
  const verify = useCallback(async () => {
    if (busyRef.current || readDemoLogin()) return;
    const change = changeRef.current;
    const result = await checkSession({
      getSession: () => supabase.auth.getSession(),
      fetchProfile,
    });
    if (change !== changeRef.current) return;

    setNeedsCheck(result.kind === 'offline' || result.kind === 'unconfirmed');
    if (result.kind === 'confirmed' || result.kind === 'offline') {
      show(result.profile);
    } else if (result.kind === 'rejected') {
      console.warn('[AuthContext] Login rejected:', result.message);
      show(null);
      await endSupabaseSession({ scope: 'local' });
    } else if (result.kind === 'signed_out') {
      show(null);
    }
  }, [show]);

  // Initialize session on mount
  useEffect(() => {
    const demo = readDemoLogin(); // also removes an old demo login when demo is off
    if (demo) {
      show(demo.profile);
      setLoading(false);
    } else {
      // Open straight away with the last confirmed profile, then check it
      const cached = readVerifiedProfile();
      if (cached && supabaseStorageKeys().length > 0) {
        show(cached);
        setLoading(false);
      }
      verify().finally(() => setLoading(false));
    }

    // Keep this callback quick: the work is deferred with setTimeout
    const { data: authListener } = supabase.auth.onAuthStateChange((event, session) => {
      if (busyRef.current || readDemoLogin()) return;
      if (event === 'SIGNED_OUT') {
        changeRef.current += 1;
        clearVerifiedProfile();
        setNeedsCheck(false);
        show(null);
      } else if (event === 'SIGNED_IN' && session?.user.id !== userIdRef.current) {
        setTimeout(verify, 0); // signed in from another tab
      }
    });

    return () => authListener?.subscription?.unsubscribe?.();
  }, [show, verify]);

  // Check again when the connection returns, or when an API call was answered with 401
  useEffect(() => {
    window.addEventListener('online', verify);
    window.addEventListener('resq:unauthorized', verify);
    // The server can come back without the browser ever having been "offline"
    const timer = needsCheck ? setInterval(verify, 30000) : null;
    return () => {
      window.removeEventListener('online', verify);
      window.removeEventListener('resq:unauthorized', verify);
      clearInterval(timer);
    };
  }, [verify, needsCheck]);

  const startDemo = (demo) => {
    changeRef.current += 1;
    saveDemoLogin(demo);
    clearVerifiedProfile();
    setNeedsCheck(false);
    show(demo);
    // One login at a time, otherwise API calls would carry the other account's token
    if (supabaseStorageKeys().length > 0) endSupabaseSession({ scope: 'local' });
  };

  /** Asks the server to confirm a brand new Supabase session. Throws if it will not. */
  const confirmNewSession = async (session, unreachableMessage) => {
    const result = await fetchProfile(session.access_token);
    if (result.kind !== 'confirmed') {
      await endSupabaseSession({ scope: 'local' });
      throw new Error(result.kind === 'rejected' ? result.message : unreachableMessage);
    }
    return result.profile;
  };

  const finishSignIn = (confirmed) => {
    changeRef.current += 1;
    clearDemoLogin();
    saveVerifiedProfile(confirmed);
    setNeedsCheck(false);
    show(confirmed);
    return { user: { id: confirmed.id, email: confirmed.email }, profile: confirmed, role: confirmed.role };
  };

  /**
   * Sign In with Email & Password
   * Supports live Supabase Auth and seed demo accounts.
   */
  const signIn = async (email, password, portalRole = null) => {
    setLoading(true);
    busyRef.current = true;
    try {
      const cleanEmail = email.trim().toLowerCase();
      const wrongPortal = (actual) =>
        new Error(`Access Denied: Your account role is '${actual}', which cannot log into the ${portalRole} portal.`);

      // Only when demo is on. Otherwise a demo email needs its real password like any other.
      const demo = demoAccountFor(cleanEmail);
      if (demo) {
        if (portalRole && demo.role !== portalRole) throw wrongPortal(demo.role);
        startDemo(demo);
        return { user: { id: demo.id, email: demo.email }, profile: demo, role: demo.role };
      }

      const { data, error } = await supabase.auth.signInWithPassword({ email: cleanEmail, password });
      if (error) throw new Error(friendlyAuthError(error));

      const confirmed = await confirmNewSession(
        data.session,
        'The ResQ server could not be reached to confirm your account. Please try again.'
      );
      if (portalRole && confirmed.role !== portalRole) {
        await endSupabaseSession({ scope: 'local' });
        throw wrongPortal(confirmed.role);
      }
      return finishSignIn(confirmed);
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  };

  /**
   * Citizen Registration (Citizens Only per Task 3)
   * Returns { needsConfirmation: true } when the email must be confirmed first.
   */
  const signUp = async (email, password, { full_name, phone = '' }) => {
    setLoading(true);
    busyRef.current = true;
    try {
      const cleanEmail = email.trim().toLowerCase();

      // Check if trying to register an existing demo account
      if (demoAccountFor(cleanEmail)) {
        throw new Error('An account with this email address already exists. Please log in.');
      }

      // No role is sent: the database makes every sign-up a citizen
      const { data, error } = await supabase.auth.signUp({
        email: cleanEmail,
        password,
        options: { data: { full_name, phone } },
      });
      if (error) throw new Error(friendlyAuthError(error));
      if (!data.session) return { needsConfirmation: true };

      const confirmed = await confirmNewSession(
        data.session,
        'Your account was created, but the ResQ server could not be reached. Please sign in again shortly.'
      );
      return finishSignIn(confirmed);
    } finally {
      busyRef.current = false;
      setLoading(false);
    }
  };

  /**
   * Sign Out
   */
  const signOut = async () => {
    setLoading(true);
    changeRef.current += 1;
    try {
      clearDemoLogin();
      clearVerifiedProfile();
      await clearUserSessionData().catch((err) => console.warn('[AuthContext] Offline data not cleared:', err.message));
      await endSupabaseSession();
    } finally {
      setNeedsCheck(false);
      show(null);
      setLoading(false);
    }
  };

  /**
   * Helper: Instant login as seed demo role
   */
  const loginAsDemo = (demoRole) => {
    const demo = demoAccountFor(DEMO_USERS[demoRole]?.email ?? '');
    if (demo) startDemo(demo);
  };

  /**
   * Helper: Update in-memory and stored profile data
   */
  const updateProfile = (newProfileData) => {
    setProfile((prev) => {
      const updated = { ...prev, ...newProfileData };
      const demo = readDemoLogin();
      if (demo) {
        saveDemoLogin({ ...updated, token: demo.token });
      } else {
        saveVerifiedProfile(updated);
      }
      return updated;
    });
  };

  /**
   * Helper: Refresh profile from server
   */
  const refreshProfile = async () => {
    const token = await getAuthToken();
    if (!token) return null;
    const result = await fetchProfile(token);
    if (result.kind !== 'confirmed') return null;
    updateProfile(result.profile);
    return result.profile;
  };

  const value = {
    user,
    profile,
    role,
    loading,
    signIn,
    signUp,
    signOut,
    loginAsDemo,
    updateProfile,
    refreshProfile,
    isAuthenticated: !!user && !!role,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export default AuthContext;

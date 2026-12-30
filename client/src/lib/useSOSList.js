import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from './api';
import { onSOSEvent } from './broadcast';

/**
 * The SOS list for responders and admins, read from the server again and again.
 * If a read fails, the last good list stays and loadError is set. An empty list is never made up.
 */
export function useSOSList(everyMs = 6000) {
  const [incidents, setIncidents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const mounted = useRef(true);

  const refresh = useCallback(async () => {
    try {
      const res = await apiFetch('/sos');
      if (!Array.isArray(res?.data)) throw new Error('The server gave no list');
      if (!mounted.current) return;
      setIncidents(res.data);
      setLoadError(null);
    } catch (err) {
      if (mounted.current) setLoadError(err.message);
    } finally {
      if (mounted.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    refresh();
    const unsubscribe = onSOSEvent(refresh);
    const timer = setInterval(refresh, everyMs);
    return () => {
      mounted.current = false;
      unsubscribe();
      clearInterval(timer);
    };
  }, [refresh, everyMs]);

  return { incidents, loading, loadError, refresh };
}

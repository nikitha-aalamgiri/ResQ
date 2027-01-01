import { useCallback, useEffect, useState } from 'react';
import { watchGps } from './location';

/**
 * Where is the person who uses this phone? "position" is [lat, lng] only when GPS really
 * knows it, and null in every other case. There is no default place.
 *
 * start: 'now' looks at once (the browser may ask for permission).
 *        'if-allowed' looks at once only when permission was given before.
 *        'on-tap' waits for locate().
 */
export function useMyLocation(start = 'if-allowed') {
  const [gps, setGps] = useState({ state: start === 'now' ? 'locating' : 'off', position: null, accuracy: null });
  const [attempt, setAttempt] = useState(start === 'now' ? 1 : 0);
  const [asked, setAsked] = useState(false);

  useEffect(() => {
    if (start !== 'if-allowed') return undefined;
    let current = true;
    navigator.permissions?.query({ name: 'geolocation' }).then(
      ({ state }) => current && state === 'granted' && setAttempt((n) => n || 1),
      () => {} // some browsers cannot tell: then the person taps the button
    );
    return () => {
      current = false;
    };
  }, [start]);

  useEffect(() => (attempt ? watchGps(setGps) : undefined), [attempt]);

  const locate = useCallback(() => {
    setAsked(true);
    setAttempt((n) => n + 1);
  }, []);

  return { gps, position: gps.state === 'good' ? gps.position : null, locating: gps.state === 'locating', asked, locate };
}

/** Moves the map to the person, but only after they asked for it. */
export function useFlyToMe(mapRef, { position, asked }) {
  useEffect(() => {
    if (asked && position) mapRef.current?.flyTo(position[0], position[1], 15);
  }, [mapRef, position, asked]);
}

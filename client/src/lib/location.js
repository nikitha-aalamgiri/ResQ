/**
 * Where is the person who needs help?
 *
 * One rule: the app never guesses. Every screen that says "your location" uses this file.
 * The place in an SOS is either a good GPS fix, a pin
 * the person placed, or words the person typed. If there is none of these, there is no
 * place, and the person is asked for one.
 */
export const GOOD_ACCURACY_M = 200; // worse than this can mean the wrong street
const BEST_ACCURACY_M = 30; // good enough to stop looking
const GIVE_UP_MS = 15_000; // after this the person is told, but the phone keeps looking
const MIN_WORDS = 3;

const NOTHING = { position: null, accuracy: null };

/**
 * Looks for the phone's place and calls onChange with { state, position, accuracy }.
 * state: locating | good | inaccurate | denied | failed.
 * The first good fix is reported at once. A better one may follow for a few seconds.
 * Returns a function that stops the search.
 */
export function watchGps(onChange, { geolocation = globalThis.navigator?.geolocation, giveUpMs = GIVE_UP_MS } = {}) {
  let best = null;
  let gaveUp = false;
  let stopped = false;
  let watchId;
  let timer;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    if (watchId !== undefined) geolocation.clearWatch(watchId);
  };
  const isGood = () => best !== null && best.accuracy <= GOOD_ACCURACY_M;

  if (!geolocation) {
    onChange({ state: 'failed', ...NOTHING });
    return stop;
  }

  onChange({ state: 'locating', ...NOTHING });
  timer = setTimeout(() => {
    gaveUp = true;
    if (isGood()) stop();
    else onChange(best ? { state: 'inaccurate', ...best } : { state: 'failed', ...NOTHING });
  }, giveUpMs);

  watchId = geolocation.watchPosition(
    ({ coords }) => {
      if (stopped || !Number.isFinite(coords.latitude) || !Number.isFinite(coords.longitude)) return;
      const accuracy = Number.isFinite(coords.accuracy) ? coords.accuracy : Infinity;
      if (best && accuracy >= best.accuracy) return;
      best = { position: [coords.latitude, coords.longitude], accuracy };
      onChange({ state: isGood() ? 'good' : gaveUp ? 'inaccurate' : 'locating', ...best });
      if (accuracy <= BEST_ACCURACY_M || (gaveUp && isGood())) stop();
    },
    (err) => {
      if (stopped) return;
      const denied = err.code === 1;
      if (denied) stop();
      if (!best) onChange({ state: denied ? 'denied' : 'failed', ...NOTHING });
      else if (denied && !isGood()) onChange({ state: 'inaccurate', ...best });
    },
    { enableHighAccuracy: true, maximumAge: 30_000 }
  );
  if (stopped) geolocation.clearWatch(watchId); // it answered before we had the ID
  return stop;
}

/**
 * The place that goes into the SOS, or null when the person must still be asked.
 * source: user (they placed the pin) | gps | words (no pin, only what they typed)
 */
export function chooseLocation({ gps, pin = null, words = '' }) {
  if (pin) return { source: 'user', position: pin };
  if (gps?.state === 'good') return { source: 'gps', position: gps.position };
  if (words.trim().length >= MIN_WORDS) return { source: 'words', position: null };
  return null;
}

/** What the server calls the source, saved with the SOS so rescuers know how sure the place is. */
const SAVED_AS = { gps: 'gps', user: 'pin', words: 'words' };

/** The place as the server expects it. No pin means null, never a default. */
export const locationFields = (chosen, words = '') => ({
  latitude: chosen?.position?.[0] ?? null,
  longitude: chosen?.position?.[1] ?? null,
  location_source: SAVED_AS[chosen?.source] ?? null,
  landmark: words.trim() || null,
});

/** The pin of a saved SOS as [lat, lng], or null when the person gave only words. */
export const pinOf = (sos) =>
  Number.isFinite(sos?.latitude) && Number.isFinite(sos?.longitude) ? [sos.latitude, sos.longitude] : null;

/** Kilometres in a straight line, or null when one of the two places is not known. */
export function distanceKm(from, to) {
  if (!from || !to || ![...from, ...to].every(Number.isFinite)) return null;
  const rad = (degrees) => (degrees * Math.PI) / 180;
  const a =
    Math.sin(rad(to[0] - from[0]) / 2) ** 2 +
    Math.cos(rad(from[0])) * Math.cos(rad(to[0])) * Math.sin(rad(to[1] - from[1]) / 2) ** 2;
  return Math.round(6371 * 2 * Math.asin(Math.sqrt(a)) * 10) / 10;
}

/**
 * Shelters with their distance from the person. Any distance already in them is thrown away:
 * it may have been measured from another place, or be an example.
 */
export const sheltersFrom = (position, shelters) =>
  shelters.map((shelter) => {
    const km = distanceKm(position, [Number(shelter.lat), Number(shelter.lng)]);
    // About 22 km/h through a flooded city, the same guess as on the server
    return { ...shelter, distance_km: km, drive_time_min: km === null ? null : Math.max(3, Math.round((km / 22) * 60)) };
  });

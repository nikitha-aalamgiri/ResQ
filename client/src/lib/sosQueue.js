/**
 * SOS requests that the server has NOT confirmed yet, kept on this phone.
 *
 * - Every SOS gets one ID on the phone. Sending it again with the same ID can never
 *   create a second SOS.
 * - An SOS leaves the queue only when the server answers with its SOS number.
 * - The words go first because they are small. The photo follows once the SOS is safe.
 */
const KEY = 'resq_offline_sos_queue';
const TEXT_TIMEOUT_MS = 30_000;
const PHOTO_TIMEOUT_MS = 120_000;
export const RETRY_EVERY_MS = 30_000;
export const QUEUE_CHANGED = 'resq:sos-queue';
export const SOS_SENT = 'resq:sos-sent';

// The server looked at the SOS and refused it. Sending the same thing again cannot help.
// 429 (too many) must never be in this list: that SOS has to be sent again later.
const REFUSED = [400, 409, 413, 422];

// The app before this version sent this place when it did not know where the person was
const OLD_DEFAULT_PIN = [17.375, 78.4867];
const withoutDefaultPin = (payload) =>
  payload.latitude === OLD_DEFAULT_PIN[0] && payload.longitude === OLD_DEFAULT_PIN[1]
    ? { ...payload, latitude: null, longitude: null, address: null }
    : payload;

// A browser can block storage completely. Then nothing can be kept, and the user is told so.
const noStorage = {
  getItem: () => null,
  setItem: () => {
    throw new Error('Storage is blocked on this phone');
  },
  removeItem: () => {},
};
const phoneStorage = () => {
  try {
    return globalThis.localStorage || noStorage;
  } catch {
    return noStorage;
  }
};
const announce = (name, detail) => globalThis.window?.dispatchEvent(new CustomEvent(name, { detail }));

/** crypto.randomUUID() exists only on https and localhost, so there is a second way. */
export function newRequestId() {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function write(items, storage) {
  if (items.length === 0) storage.removeItem(KEY);
  else storage.setItem(KEY, JSON.stringify(items));
  announce(QUEUE_CHANGED);
}

function readAll(storage) {
  let items;
  try {
    items = JSON.parse(storage.getItem(KEY) || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(items)) return [];
  if (items.every((item) => item.payload)) return items;

  // Saved by an older version of the app: no request ID and no owner
  const upgraded = items.map((item) => {
    if (item.payload) return item;
    const { _queueId, queuedAt, ...payload } = item;
    return { payload: { client_request_id: newRequestId(), ...withoutDefaultPin(payload) }, userId: null, queuedAt, photoLeftOut: false, refused: null };
  });
  try {
    write(upgraded, storage);
  } catch {
    // No room to save the new IDs. Do not send with IDs that would change every time.
    return [];
  }
  return upgraded;
}

const idOf = (item) => item.payload.client_request_id;

/** The unsent SOS of one account. Items without an owner belong to whoever is logged in. */
export const getUnsentSOS = (userId, storage = phoneStorage()) =>
  readAll(storage).filter((item) => !item.userId || item.userId === userId);

/** For the login page: is anything waiting, whoever it belongs to? */
export const hasUnsentSOS = (storage = phoneStorage()) => readAll(storage).length > 0;

export const removeUnsentSOS = (requestId, storage = phoneStorage()) =>
  write(readAll(storage).filter((item) => idOf(item) !== requestId), storage);

const update = (requestId, changes, storage) =>
  write(readAll(storage).map((item) => (idOf(item) === requestId ? { ...item, ...changes } : item)), storage);

/**
 * Keeps an SOS on the phone. If it does not fit, the photo is made smaller, and only
 * if that is not enough it is left out (photoLeftOut). Returns null if even the words
 * do not fit: then nothing was kept, and the caller must say so.
 */
export async function keepUnsentSOS({ payload, userId, refused = null }, { shrink, storage = phoneStorage() } = {}) {
  const tryToSave = (photo, photoLeftOut) => {
    const item = { payload: { ...payload, photo }, userId, queuedAt: new Date().toISOString(), photoLeftOut, refused };
    try {
      write([...readAll(storage).filter((other) => idOf(other) !== idOf(item)), item], storage);
      return item;
    } catch {
      return null; // no room
    }
  };

  const saved = tryToSave(payload.photo || null, false);
  if (saved || !payload.photo) return saved;

  for (const [size, quality] of [[960, 0.6], [640, 0.5]]) {
    const smaller = await shrink?.(payload.photo, size, quality).catch(() => null);
    const kept = smaller && tryToSave(smaller, false);
    if (kept) return kept;
  }
  return tryToSave(null, true);
}

const post = (send, body, ms) =>
  send('/sos', { method: 'POST', body: JSON.stringify(body), signal: AbortSignal.timeout?.(ms) });

/**
 * Sends one SOS. Throws unless the server confirms it with an SOS number.
 * "photo" is a promise: true = saved, false = not saved, null = there was none.
 */
export async function sendSOS({ photo, ...words }, send) {
  const answer = await post(send, words, TEXT_TIMEOUT_MS);
  if (!answer?.success || !answer.sos?.id) throw new Error('The server did not confirm this SOS');

  const photoSaved = photo
    ? post(send, { ...words, photo }, PHOTO_TIMEOUT_MS).then((again) => again?.photo_saved === true, () => false)
    : Promise.resolve(null);
  return { sos: answer.sos, photo: photoSaved };
}

export const isRefused = (err) => REFUSED.includes(err?.status);

/**
 * What the SOS button does. The answer is one of:
 * sent    - the server has it
 * refused - the server looked at it and said no (message tells why)
 * kept    - not sent yet, kept on this phone and tried again (limited: too many SOS in a
 *           short time, so it can take some minutes)
 * lost    - not sent, and this phone has no room to keep it
 */
export async function submitSOS({ payload, userId, send, shrink, storage = phoneStorage() }) {
  let sent;
  try {
    sent = await sendSOS(payload, send);
  } catch (err) {
    console.warn('[SOS] Not sent:', err.message);
    if (isRefused(err)) return { state: 'refused', message: err.message };
    const item = await keepUnsentSOS({ payload, userId }, { shrink, storage });
    return item ? { state: 'kept', item, limited: err.status === 429 } : { state: 'lost' };
  }
  removeUnsentSOS(payload.client_request_id, storage);
  announce(SOS_SENT, { requestId: payload.client_request_id, ...sent });
  return { state: 'sent', ...sent };
}

let running = null;

/**
 * Tries every unsent SOS of this account once. Two calls at the same time share one run.
 * Refused ones are skipped unless "includeRefused" is set (the person pressed the button).
 */
export function sendUnsentSOS({ userId, send, includeRefused = false, storage = phoneStorage() }) {
  running ??= (async () => {
    const sent = [];
    for (const item of getUnsentSOS(userId, storage)) {
      if (item.refused && !includeRefused) continue;
      try {
        const { sos, photo } = await sendSOS(item.payload, send);
        removeUnsentSOS(idOf(item), storage);
        const result = { requestId: idOf(item), sos, photo: item.photoLeftOut ? Promise.resolve(false) : photo };
        sent.push(result);
        announce(SOS_SENT, result);
      } catch (err) {
        console.warn('[SOS] Not sent yet:', err.message);
        if (isRefused(err)) {
          try {
            update(idOf(item), { refused: err.message }, storage);
          } catch {
            // It stays in the queue as it was, still marked as not sent
          }
        }
      }
    }
    return sent;
  })().finally(() => {
    running = null;
  });
  return running;
}

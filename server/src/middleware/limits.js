import { createHash, randomUUID } from 'node:crypto';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';

/**
 * Limits on repeated calls. The counts live in this process, so a restart clears them,
 * and two servers would count separately.
 *
 * Two rules:
 * - People are counted by their login, not by their address. A whole shelter, or
 *   thousands of phones of one mobile company, can share one address.
 * - Nothing that counts addresses may ever stop somebody from sending an SOS.
 */
const MINUTE = 60_000;
const WINDOW_MS = 10 * MINUTE;

/** A whole number from the settings, or the default when it is missing or nonsense. */
export const wholeNumber = (value, fallback) => (/^\d+$/.test(String(value ?? '').trim()) ? Number(value) : fallback);

/**
 * How many proxies stand between the visitor and this server. Each one adds the address
 * it saw to X-Forwarded-For, and a visitor can write anything in front of that. So we
 * believe only the last N entries: 0 = none, 1 = Nginx, 2 = Nginx behind CloudFront.
 */
export const proxyHops = () => wholeNumber(process.env.TRUST_PROXY_HOPS, 0);

const isSendingSOS = (req) => req.method === 'POST' && /^\/api\/sos\/?$/i.test(req.path);

const tooMany = (message) => (req, res) =>
  res.status(429).json({ error: 'Too Many Requests', code: 'RATE_LIMITED', message });

const limiter = (options) =>
  rateLimit({
    windowMs: WINDOW_MS,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    ...options,
    handler: tooMany(options.message || 'Too many requests. Please wait a few minutes and try again.'),
  });

const byUser = (req) => `user:${req.user.id}`;
const byAddress = (req) => `address:${ipKeyGenerator(req.ip || '')}`;

/** Every API call from one address. High, because many people can share an address. */
export const addressLimit = limiter({
  windowMs: MINUTE,
  limit: 3000,
  keyGenerator: byAddress,
  skip: isSendingSOS,
});

// ---------------------------------------------------------------------------
// Refused logins per address
// ---------------------------------------------------------------------------
/** Remembers when things happened, for ten minutes: key -> list of times. */
const recentEvents = () => {
  const times = new Map();
  const recent = (key) => (times.get(key) || []).filter((time) => Date.now() - time < WINDOW_MS);
  setInterval(() => {
    for (const key of times.keys()) if (recent(key).length === 0) times.delete(key);
  }, WINDOW_MS).unref();
  return {
    count: (key) => recent(key).length,
    add: (key) => times.set(key, [...recent(key), Date.now()]),
    mark: (key) => times.set(key, [Date.now()]),
  };
};
const refused = recentEvents();
const worked = recentEvents(); // logins that worked, so one bad visitor cannot lock out the rest

const fingerprint = (text) => createHash('sha256').update(text).digest('base64');

/** After too many refused tokens, an address may only use logins that worked before. */
const refusedLogins = (req, res, next) => {
  const token = req.headers.authorization;
  if (!token || isSendingSOS(req)) return next();
  const address = byAddress(req);
  const login = fingerprint(token);
  if (refused.count(address) >= wholeNumber(process.env.LOGIN_FAILURE_LIMIT, 100) && !worked.count(login)) {
    return tooMany('Too many failed logins from this network. Please wait a few minutes and try again.')(req, res);
  }
  res.on('finish', () => {
    if (res.statusCode === 401) refused.add(address);
    else if (req.user) worked.mark(login);
  });
  next();
};

/** Every call by one logged-in person. Only a broken or hostile program gets this far. */
const userLimit = limiter({ windowMs: MINUTE, limit: 300, keyGenerator: byUser });

/** Runs a login check between the two limits above. */
export const limitLogins = (checkLogin) => [refusedLogins, checkLogin, userLimit];

/** Phone number and SMS settings: each change can send later messages somewhere else. */
export const profileLimit = limiter({ limit: 20, keyGenerator: byUser });

/** Reports and messages are kept in memory, some with a photo. */
export const reportLimit = limiter({ limit: 10, keyGenerator: byUser });
export const messageLimit = limiter({ limit: 30, keyGenerator: byUser });

/** Each route is worked out by a free public server that we must not flood. */
export const routeLimit = limiter({ windowMs: MINUTE, limit: 30, keyGenerator: byUser });

// ---------------------------------------------------------------------------
// New SOS per person
// ---------------------------------------------------------------------------
const recentSos = new Map(); // user -> Map(request ID -> time)
const sosLimit = () => wholeNumber(process.env.SOS_LIMIT, 5);

const forgetOld = (requests, now) => {
  for (const [id, time] of requests) if (now - time >= WINDOW_MS) requests.delete(id);
};
setInterval(() => {
  for (const [user, requests] of recentSos) {
    forgetOld(requests, Date.now());
    if (requests.size === 0) recentSos.delete(user);
  }
}, WINDOW_MS).unref();

/**
 * May this person send this SOS now? Returns 0 for yes, or the seconds to wait.
 * The same SOS sent again (a retry, or the photo that follows) is never counted twice
 * and never stopped.
 */
export function secondsUntilNextSOS(userId, requestId, now = Date.now()) {
  const requests = recentSos.get(userId) || new Map();
  forgetOld(requests, now);
  if (requestId && requests.has(requestId)) return 0;
  if (requests.size >= sosLimit()) {
    const [oldest] = requests.values();
    return Math.ceil((oldest + WINDOW_MS - now) / 1000);
  }
  requests.set(requestId || randomUUID(), now);
  recentSos.set(userId, requests);
  return 0;
}

/**
 * Writes the security headers for the pages as a small Nginx file.
 * The Dockerfile runs it after the build, with the same VITE_* build settings, so no
 * address is written into the code:   node scripts/security-headers.js > security-headers.conf
 *
 * The Content-Security-Policy is a guest list: the browser loads nothing from a place
 * that is not on it. If the map, photos or logins stop working after a change, look here first.
 *
 * NOT here until the site has HTTPS (Phase 7): Strict-Transport-Security and
 * upgrade-insecure-requests. On plain http they would break the site.
 */
import { pathToFileURL } from 'node:url';

const TILES = ['https://tile.openstreetmap.org', 'https://server.arcgisonline.com']; // src/lib/mapConfig.jsx
const STOCK_PHOTOS = 'https://images.unsplash.com'; // pictures of the shelters

/** "https://a.example/x/{z}.png" -> "https://a.example". Empty for "/api" or nothing. */
function originOf(address, name) {
  if (!address || address.startsWith('/')) return '';
  let url;
  try {
    url = new URL(address.replace('{s}.', 'any-subdomain.'));
  } catch {
    throw new Error(`${name} is not a web address`);
  }
  if (!/^https?:$/.test(url.protocol) || !/^[a-z0-9.:[\]-]+$/i.test(url.host)) throw new Error(`${name} is not a web address`);
  return url.origin.replace('any-subdomain.', '*.');
}

export function contentSecurityPolicy(env) {
  const supabase = originOf(env.VITE_SUPABASE_URL, 'VITE_SUPABASE_URL');
  if (!supabase) throw new Error('VITE_SUPABASE_URL is missing');
  const liveUpdates = supabase.replace(/^http/, 'ws'); // https -> wss
  const api = originOf(env.VITE_API_URL, 'VITE_API_URL');
  const tiles = [...TILES, originOf(env.VITE_MAP_TILE_URL, 'VITE_MAP_TILE_URL')];

  const rules = {
    'default-src': ["'self'"],
    'script-src': ["'self'"],
    'style-src': ["'self'", "'unsafe-inline'"], // Leaflet and React set styles on elements
    'font-src': ["'self'", 'data:'],
    // data: and blob: are previews of a photo that was just taken
    'img-src': ["'self'", 'data:', 'blob:', supabase, STOCK_PHOTOS, ...tiles],
    'media-src': ["'self'", 'blob:'],
    // Tiles are here too, because the offline mode fetches and saves them
    'connect-src': ["'self'", supabase, liveUpdates, api, ...tiles],
    'worker-src': ["'self'"],
    'manifest-src': ["'self'"],
    'object-src': ["'none'"],
    'base-uri': ["'self'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  };
  return Object.entries(rules)
    .map(([name, places]) => `${name} ${[...new Set(places.filter(Boolean))].join(' ')}`)
    .join('; ');
}

export const securityHeaders = (env) => ({
  'Content-Security-Policy': contentSecurityPolicy(env),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  // OpenStreetMap refuses map tiles when it cannot see which site asks, so not "no-referrer"
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'geolocation=(self), camera=(self), microphone=(), payment=(), usb=()',
});

export const nginxFile = (env) =>
  Object.entries(securityHeaders(env))
    .map(([name, value]) => `add_header ${name} "${value}" always;\n`)
    .join('');

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.stdout.write(nginxFile(process.env));

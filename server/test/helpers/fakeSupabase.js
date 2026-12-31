/**
 * Stands in for the Supabase web address in tests, with the in-memory PostgreSQL from
 * testDb.js behind it. It understands only the few kinds of request our server makes,
 * and runs them as service_role, so missing permissions show up here too.
 */
import http from 'node:http';
import { offlineDatabase } from '../offline-env.js';
import { asRole } from './testDb.js';

const splitTopLevel = (text) => {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  return [...parts, current].filter(Boolean);
};

const name = (text) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(text)) throw new Error(`fake Supabase: unsupported name "${text}"`);
  return text;
};
const orderBy = (text) =>
  text.split(',').map((part) => {
    const [column, direction] = part.split('.');
    return `${name(column)} ${direction === 'desc' ? 'DESC' : 'ASC'}`;
  }).join(', ');

const apiError = (status, code, message) => ({ status, body: { code, message, details: null, hint: null } });

/** Like PostgreSQL, and unlike JSON.stringify, which would turn NaN into null. */
const toJson = (body) => JSON.stringify(body, (_key, value) => (Number.isNaN(value) ? 'NaN' : value));

export function createFakeSupabase(db, { users = {} } = {}) {
  /** Switches a test can flip to break things. */
  const state = { databaseDown: false, photosDown: false, photos: [], calls: [] };

  /** One related table inside a select, e.g. timeline:sos_status_log(id,status) */
  async function embed(table, item, params) {
    const [, alias, target, , hint, columns] = /^(?:(\w+):)?(\w+)(!(\w+))?\((.*)\)$/.exec(item);
    const { rows } = await db.query(
      `SELECT conname, conrelid = $1::regclass AS forward,
         (SELECT attname FROM pg_attribute WHERE attrelid = conrelid AND attnum = conkey[1]) AS col
       FROM pg_constraint
       WHERE contype = 'f' AND ((conrelid = $1::regclass AND confrelid = $2::regclass)
         OR (conrelid = $2::regclass AND confrelid = $1::regclass)) AND ($3::text IS NULL OR conname = $3)`,
      [name(table), name(target), hint ?? null]
    );
    if (rows.length !== 1) throw Object.assign(new Error(`ambiguous or missing relationship ${table} -> ${target}`), { code: 'PGRST201' });
    const [{ forward, col }] = rows;
    const as = name(alias || target);
    const list = columns.split(',').map((c) => (c === '*' ? c : name(c))).join(', ');
    if (forward) return `(SELECT to_jsonb(e) FROM (SELECT ${list} FROM ${target} WHERE id = t.${col}) e) AS ${as}`;
    const order = params.get(`${as}.order`);
    return `(SELECT coalesce(jsonb_agg(to_jsonb(e)), '[]') FROM (SELECT ${list} FROM ${target} WHERE ${col} = t.id ${order ? `ORDER BY ${orderBy(order)}` : ''}) e) AS ${as}`;
  }

  async function selectList(table, params) {
    const items = splitTopLevel(params.get('select') || '*');
    return (await Promise.all(items.map((item) => (item.includes('(') ? embed(table, item, params) : item === '*' ? 't.*' : `t.${name(item)}`)))).join(', ');
  }

  function where(params, values) {
    const conditions = [];
    for (const [key, raw] of params) {
      if (key === 'or') { // or=(status.eq.WAITING,assigned_responder_id.eq.some-id)
        const parts = raw.slice(1, -1).split(',').map((part) => {
          const [, column, value] = /^(\w+)\.eq\.(.*)$/.exec(part);
          return `t.${name(column)}::text = $${values.push(value)}`;
        });
        conditions.push(`(${parts.join(' OR ')})`);
        continue;
      }
      if (['select', 'order', 'offset', 'limit', 'columns'].includes(key) || key.includes('.')) continue;
      const [, op, value] = /^(eq|in)\.(.*)$/s.exec(raw) || [];
      if (op === 'eq') values.push(value);
      else if (op === 'in') values.push(value.slice(1, -1).split(',').map((v) => v.replace(/^"|"$/g, '')));
      else throw new Error(`fake Supabase: unsupported filter ${key}=${raw}`);
      conditions.push(op === 'eq' ? `t.${name(key)}::text = $${values.length}` : `t.${name(key)}::text = ANY($${values.length})`);
    }
    return conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  }

  async function rest(method, path, params, headers, body) {
    if (path.startsWith('rpc/')) {
      const fn = name(path.slice(4));
      const args = Object.entries(body);
      const { rows } = await asRole(
        db,
        'service_role',
        `SELECT public.${fn}(${args.map(([key], i) => `${name(key)} => $${i + 1}`).join(', ')}) AS r`,
        args.map(([, value]) => (value && typeof value === 'object' ? JSON.stringify(value) : value))
      );
      return { status: 200, body: rows[0].r };
    }

    const table = name(path);
    const values = [];
    let rows;
    if (method === 'GET') {
      const order = params.get('order');
      const page = `${params.has('limit') ? `LIMIT ${Number(params.get('limit'))}` : ''} OFFSET ${Number(params.get('offset') || 0)}`;
      const sql = `SELECT ${await selectList(table, params)} FROM ${table} t ${where(params, values)} ${order ? `ORDER BY ${orderBy(order)}` : ''} ${page}`;
      ({ rows } = await asRole(db, 'service_role', sql, values));
    } else if (method === 'PATCH') {
      const columns = Object.entries(body);
      const set = columns.map(([key, value]) => `${name(key)} = $${values.push(value)}`).join(', ');
      ({ rows } = await asRole(db, 'service_role', `UPDATE ${table} t SET ${set} ${where(params, values)} RETURNING ${await selectList(table, params)}`, values));
      if (!params.has('select')) return { status: 204, body: null };
    } else {
      throw new Error(`fake Supabase: unsupported ${method} ${path}`);
    }
    // Dates and jsonb travel as JSON
    if (!headers.accept?.includes('vnd.pgrst.object')) return { status: 200, body: rows };
    return rows.length === 1
      ? { status: 200, body: rows[0] }
      : { ...apiError(406, 'PGRST116', 'JSON object requested, multiple (or no) rows returned'), body: { code: 'PGRST116', details: `The result contains ${rows.length} rows`, message: 'Cannot coerce the result to a single JSON object', hint: null } };
  }

  async function answer(method, url, headers, rawBody) {
    const { pathname, searchParams } = new URL(url, 'http://fake');
    state.calls.push(`${method} ${pathname}`);

    if (pathname === '/auth/v1/user') {
      const token = headers.authorization?.split(' ')[1];
      const id = Object.hasOwn(users, token) ? users[token] : null;
      return id
        ? { status: 200, body: { id, email: `${id}@example.com`, aud: 'authenticated', role: 'authenticated', user_metadata: {} } }
        : { status: 403, body: { code: 403, error_code: 'bad_jwt', msg: 'bad token' } };
    }
    if (pathname.startsWith('/storage/v1/object/')) {
      if (state.photosDown) return { status: 400, body: { statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' } };
      const key = decodeURIComponent(pathname.slice('/storage/v1/object/'.length));
      state.photos.push(key);
      return { status: 200, body: { Key: key, Id: 'fake' } };
    }
    if (pathname.startsWith('/rest/v1/')) {
      // Reading a profile is part of the login check, so logins keep working
      const isLogin = method === 'GET' && pathname === '/rest/v1/profiles';
      if (state.databaseDown && !isLogin) return apiError(400, 'XX000', 'fake database failure: secret internal detail');
      try {
        return await rest(method, pathname.slice('/rest/v1/'.length), searchParams, headers, rawBody ? JSON.parse(rawBody) : {});
      } catch (err) {
        return apiError(err.code === '42501' ? 403 : 400, err.code || 'FAKE', err.message);
      }
    }
    return apiError(404, 'FAKE', `fake Supabase: nothing at ${pathname}`);
  }

  return {
    state,

    /** For tests that import the server's code directly. */
    useInThisProcess() {
      offlineDatabase.fetch = async (input, init = {}) => {
        const headers = Object.fromEntries(new Headers(init.headers));
        const text = typeof init.body === 'string' ? init.body : '';
        const { status, body } = await answer(init.method || 'GET', String(input?.url ?? input), headers, text);
        return new Response(body === null ? null : toJson(body), { status, headers: { 'Content-Type': 'application/json' } });
      };
    },

    /** For tests that start the real API server. Returns the address to give it. */
    async listen() {
      const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', async () => {
          const { status, body } = await answer(req.method, req.url, req.headers, Buffer.concat(chunks).toString('utf8'));
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(body === null ? undefined : toJson(body));
        });
      });
      // [::1] on purpose: the server treats "127.0.0.1" and "localhost" as "no database"
      await new Promise((resolve) => server.listen(0, '::1', resolve));
      return { url: `http://[::1]:${server.address().port}`, close: () => server.close() };
    },
  };
}

/** Starts the real API server as a separate process against a fake Supabase. */
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

const freePort = () =>
  new Promise((resolve) => {
    const probe = net.createServer().listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });

export async function startApi(supabaseUrl) {
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  // cwd is a temp folder so that server/.env is not read at all
  const child = spawn(process.execPath, [path.join(serverDir, 'src/index.js')], {
    cwd: os.tmpdir(),
    stdio: 'ignore',
    env: { ...process.env, PORT: String(port), SUPABASE_URL: supabaseUrl },
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));

  const call = async (method, route, token, body) => {
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: await response.json() };
  };
  const stop = () => {
    child.kill();
    return exited;
  };

  for (let i = 0; i < 100; i++) {
    const up = await fetch(`${baseUrl}/api/health`).then((r) => r.ok, () => false);
    if (up) return { call, stop };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await stop();
  throw new Error('API server did not start');
}

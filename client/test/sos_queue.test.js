import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  getUnsentSOS, hasUnsentSOS, keepUnsentSOS, newRequestId, removeUnsentSOS, sendSOS, sendUnsentSOS, submitSOS,
} from '../src/lib/sosQueue.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A phone with limited space, like the real localStorage. */
const makePhone = (space = 5_000_000) => {
  const items = new Map();
  return {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      if (value.length > space) throw new DOMException('full', 'QuotaExceededError');
      items.set(key, value);
    },
    removeItem: (key) => items.delete(key),
  };
};

/** A server that behaves like ours: one SOS for each request ID. */
const makeServer = () => {
  const saved = new Map();
  const received = [];
  const send = async (_route, options) => {
    const body = JSON.parse(options.body);
    received.push(body);
    const repeated = saved.has(body.client_request_id);
    if (!repeated) saved.set(body.client_request_id, { id: `FQ${2000 + saved.size}` });
    const sos = saved.get(body.client_request_id);
    if (body.photo) sos.photo = true;
    return { success: true, sos, repeated, photo_saved: body.photo ? true : null };
  };
  return { saved, received, send };
};
const noInternet = async () => {
  throw new TypeError('Failed to fetch');
};
const answers = (status, message) => async () => {
  throw Object.assign(new Error(message), { status });
};
const sos = (extra = {}) => ({ client_request_id: newRequestId(), type: 'trapped', latitude: 17.3, longitude: 78.4, ...extra });

describe('Too many SOS in a short time (429)', () => {
  it('the SOS is kept on the phone, and sent by itself once the limit is over', async () => {
    const storage = makePhone();
    const server = makeServer();
    let limited = true;
    const send = (route, options) => (limited ? answers(429, 'Too many')() : server.send(route, options));
    const payload = sos({ photo: 'data:image/jpeg;base64,AAAA' });

    const result = await submitSOS({ payload, userId: 'u1', send, storage });
    assert.deepEqual([result.state, result.limited], ['kept', true]);

    // The 30-second retry, still too early: it stays, and it is not marked as refused
    assert.deepEqual(await sendUnsentSOS({ userId: 'u1', send, storage }), []);
    const [waiting] = getUnsentSOS('u1', storage);
    assert.equal(waiting.payload.client_request_id, payload.client_request_id);
    assert.equal(waiting.refused, null);

    // A later retry, without the person doing anything
    limited = false;
    const [sent] = await sendUnsentSOS({ userId: 'u1', send, storage });
    assert.equal(sent.sos.id, 'FQ2000');
    assert.equal(await sent.photo, true);
    assert.equal(server.saved.size, 1);
    assert.equal(hasUnsentSOS(storage), false);
  });
});

describe('Unsent SOS on the phone', () => {
  let storage;
  beforeEach(() => {
    storage = makePhone();
  });

  it('makes valid IDs, also on phones without crypto.randomUUID', () => {
    assert.match(newRequestId(), UUID);
    Object.defineProperty(globalThis.crypto, 'randomUUID', { value: undefined, configurable: true });
    try {
      assert.match(newRequestId(), UUID);
      assert.notEqual(newRequestId(), newRequestId());
    } finally {
      delete globalThis.crypto.randomUUID; // the normal one is visible again
    }
    assert.equal(typeof globalThis.crypto.randomUUID, 'function');
  });

  it('no internet: kept as not sent, then sent once with the same ID', async () => {
    const payload = sos();
    assert.equal((await submitSOS({ payload, userId: 'u1', send: noInternet, storage })).state, 'kept');
    assert.equal(getUnsentSOS('u1', storage).length, 1);
    assert.equal((await sendUnsentSOS({ userId: 'u1', send: noInternet, storage })).length, 0);
    assert.equal(getUnsentSOS('u1', storage).length, 1, 'still not sent');

    const server = makeServer();
    const [sent] = await sendUnsentSOS({ userId: 'u1', send: server.send, storage });
    assert.equal(sent.sos.id, 'FQ2000');
    assert.equal(server.received[0].client_request_id, payload.client_request_id);
    assert.equal(hasUnsentSOS(storage), false);
  });

  it('a lost reply does not make a second SOS', async () => {
    const server = makeServer();
    const replyLost = async (...args) => {
      await server.send(...args);
      throw new TypeError('Failed to fetch');
    };
    assert.equal((await submitSOS({ payload: sos(), userId: 'u1', send: replyLost, storage })).state, 'kept');
    await sendUnsentSOS({ userId: 'u1', send: replyLost, storage });
    await sendUnsentSOS({ userId: 'u1', send: server.send, storage });
    assert.equal(server.saved.size, 1);
    assert.equal(hasUnsentSOS(storage), false);
  });

  it('pressing the button again keeps one entry, and success removes it', async () => {
    const payload = sos();
    await submitSOS({ payload, userId: 'u1', send: noInternet, storage });
    await submitSOS({ payload: { ...payload, people_count: 4 }, userId: 'u1', send: noInternet, storage });
    const items = getUnsentSOS('u1', storage);
    assert.equal(items.length, 1);
    assert.equal(items[0].payload.people_count, 4);
    assert.equal((await submitSOS({ payload, userId: 'u1', send: makeServer().send, storage })).state, 'sent');
    assert.equal(hasUnsentSOS(storage), false);
  });

  it('stays unsent on 401, 500, 503 and on an answer without an SOS number', async () => {
    const strange = async () => ({ success: true });
    for (const send of [answers(401, 'log in'), answers(500, 'x'), answers(503, 'x'), strange]) {
      storage = makePhone();
      assert.equal((await submitSOS({ payload: sos(), userId: 'u1', send, storage })).state, 'kept');
      await sendUnsentSOS({ userId: 'u1', send, storage });
      const [item] = getUnsentSOS('u1', storage);
      assert.equal(item.refused, null);
    }
  });

  it('a refused SOS is shown with the reason and not retried on the timer', async () => {
    assert.deepEqual(await submitSOS({ payload: sos(), userId: 'u1', send: answers(400, 'latitude is missing'), storage }), {
      state: 'refused', message: 'latitude is missing',
    });
    await keepUnsentSOS({ payload: sos(), userId: 'u1' }, { storage });
    await sendUnsentSOS({ userId: 'u1', send: answers(400, 'latitude is missing'), storage });
    assert.equal(getUnsentSOS('u1', storage)[0].refused, 'latitude is missing');
    const server = makeServer();
    await sendUnsentSOS({ userId: 'u1', send: server.send, storage });
    assert.equal(server.received.length, 0);
    await sendUnsentSOS({ userId: 'u1', send: server.send, includeRefused: true, storage });
    assert.equal(server.saved.size, 1);
  });

  it('is never sent from, or shown to, another account', async () => {
    await keepUnsentSOS({ payload: sos(), userId: 'u1' }, { storage });
    const server = makeServer();
    assert.equal(getUnsentSOS('u2', storage).length, 0);
    await sendUnsentSOS({ userId: 'u2', send: server.send, storage });
    assert.equal(server.received.length, 0);
    assert.equal(getUnsentSOS('u1', storage).length, 1);
    assert.equal(hasUnsentSOS(storage), true);
  });

  it('one failing SOS does not block the others, and a new one is not lost meanwhile', async () => {
    const [first, second, third] = [sos(), sos(), sos()];
    await keepUnsentSOS({ payload: first, userId: 'u1' }, { storage });
    await keepUnsentSOS({ payload: second, userId: 'u1' }, { storage });
    const server = makeServer();
    const send = async (route, options) => {
      if (options.body.includes(first.client_request_id)) {
        await keepUnsentSOS({ payload: third, userId: 'u1' }, { storage });
        return noInternet();
      }
      return server.send(route, options);
    };
    await sendUnsentSOS({ userId: 'u1', send, storage });
    assert.deepEqual(
      getUnsentSOS('u1', storage).map((i) => i.payload.client_request_id).sort(),
      [first, third].map((p) => p.client_request_id).sort()
    );
  });

  it('two triggers at the same moment send it once', async () => {
    await keepUnsentSOS({ payload: sos(), userId: 'u1' }, { storage });
    const server = makeServer();
    const args = { userId: 'u1', send: server.send, storage };
    await Promise.all([sendUnsentSOS(args), sendUnsentSOS(args)]);
    assert.equal(server.received.length, 1);
  });

  it('gives an SOS queued by the old app one fixed ID', async () => {
    storage.setItem('resq_offline_sos_queue', JSON.stringify([{ type: 'trapped', _queueId: 'offline-1', queuedAt: 'x' }]));
    const [item] = getUnsentSOS('u1', storage);
    assert.match(item.payload.client_request_id, UUID);
    assert.equal(getUnsentSOS('u1', storage)[0].payload.client_request_id, item.payload.client_request_id);
    removeUnsentSOS(item.payload.client_request_id, storage);
    assert.equal(hasUnsentSOS(storage), false);
  });
});

describe('Photos', () => {
  it('sends the words first and the photo after, for the same SOS', async () => {
    const server = makeServer();
    const { sos: made, photo } = await sendSOS(sos({ photo: 'PHOTO' }), server.send);
    assert.equal(server.received[0].photo, undefined);
    assert.equal(made.id, 'FQ2000');
    assert.equal(await photo, true);
    assert.equal(server.saved.size, 1);
  });

  it('a failed photo is reported, and the SOS still counts as sent', async () => {
    const server = makeServer();
    const send = async (route, options) => (options.body.includes('PHOTO') ? noInternet() : server.send(route, options));
    const result = await submitSOS({ payload: sos({ photo: 'PHOTO' }), userId: 'u1', send, storage: makePhone() });
    assert.equal(result.state, 'sent');
    assert.equal(await result.photo, false);
    assert.equal(await (await sendSOS(sos(), server.send)).photo, null);
  });

  it('no room: tries a smaller photo first, and leaves it out only if that does not fit', async () => {
    const storage = makePhone(2000);
    const sizes = [];
    const shrink = async (_photo, size) => {
      sizes.push(size);
      return 'x'.repeat(size === 640 ? 500 : 5000);
    };
    const kept = await keepUnsentSOS({ payload: sos({ photo: 'x'.repeat(9000) }), userId: 'u1' }, { shrink, storage });
    assert.deepEqual(sizes, [960, 640]);
    assert.equal(kept.photoLeftOut, false);
    assert.equal(kept.payload.photo.length, 500);

    const tooBig = async () => 'x'.repeat(5000);
    const without = await keepUnsentSOS({ payload: sos({ photo: 'x'.repeat(9000) }), userId: 'u1' }, { shrink: tooBig, storage });
    assert.equal(without.photoLeftOut, true);
    assert.equal(without.payload.photo, null);
    const [, last] = await sendUnsentSOS({ userId: 'u1', send: makeServer().send, storage });
    assert.equal(await last.photo, false, 'the person must hear that the photo is missing');
  });

  it('says so when even the words do not fit', async () => {
    const result = await submitSOS({ payload: sos({ photo: 'PHOTO' }), userId: 'u1', send: noInternet, storage: makePhone(50) });
    assert.equal(result.state, 'lost');
  });
});

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

import { chooseLocation, distanceKm, locationFields, pinOf, sheltersFrom, watchGps } from '../src/lib/location.js';
import { generateSmsLink } from '../src/lib/offlineStore.js';
import { getUnsentSOS } from '../src/lib/sosQueue.js';
import { translations } from '../src/i18n/translations.js';

const HERE = [17.4401, 78.3489];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A phone's GPS that the test controls. */
const makeGps = () => {
  const gps = { cleared: false };
  gps.geolocation = {
    watchPosition: (found, failed) => {
      gps.found = (accuracy, [latitude, longitude] = HERE) => found({ coords: { latitude, longitude, accuracy } });
      gps.failed = (code) => failed({ code });
      return 7;
    },
    clearWatch: (id) => {
      gps.cleared = id === 7;
    },
  };
  return gps;
};
const watch = (gps, giveUpMs = 10_000) => {
  const seen = [];
  const stop = watchGps((state) => seen.push(state), { geolocation: gps.geolocation, giveUpMs });
  return { seen, stop, last: () => seen.at(-1) };
};

describe('GPS', () => {
  it('a good fix counts at once, a better one replaces it, then the search stops', () => {
    const gps = makeGps();
    const { last } = watch(gps);
    assert.equal(last().state, 'locating');
    gps.found(120);
    assert.deepEqual(last(), { state: 'good', position: HERE, accuracy: 120 });
    gps.found(150, [1, 1]);
    assert.deepEqual(last().position, HERE, 'a worse fix must not replace a better one');
    gps.found(8, [17.44, 78.35]);
    assert.deepEqual(last(), { state: 'good', position: [17.44, 78.35], accuracy: 8 });
    assert.equal(gps.cleared, true);
  });

  it('refused: said at once, without a place', () => {
    const gps = makeGps();
    const { last } = watch(gps);
    gps.failed(1);
    assert.deepEqual(last(), { state: 'denied', position: null, accuracy: null });
  });

  it('no GPS, no answer, or an error: "failed", without a place', async () => {
    const none = [];
    watchGps((state) => none.push(state), { geolocation: null });
    assert.equal(none.at(-1).state, 'failed');

    const silent = watch(makeGps(), 10);
    await sleep(40);
    assert.deepEqual(silent.last(), { state: 'failed', position: null, accuracy: null });
    silent.stop();

    const gps = makeGps();
    const broken = watch(gps);
    gps.failed(2);
    assert.equal(broken.last().state, 'failed');
    gps.found(20);
    assert.equal(broken.last().state, 'good', 'a late fix still helps');
    broken.stop();
  });

  it('very inaccurate: never used as the place, until a good fix arrives', async () => {
    const gps = makeGps();
    const { last, stop } = watch(gps, 10);
    gps.found(3000);
    assert.equal(chooseLocation({ gps: last() }), null);
    await sleep(40);
    assert.equal(last().state, 'inaccurate');
    assert.equal(chooseLocation({ gps: last() }), null);
    gps.found(undefined);
    assert.equal(last().accuracy, 3000, 'unknown accuracy is not good accuracy');
    gps.found(50);
    assert.equal(chooseLocation({ gps: last() }).source, 'gps');
    stop();
  });
});

describe('The place in the SOS', () => {
  const good = { state: 'good', position: HERE, accuracy: 10 };
  const bad = ['locating', 'denied', 'failed', 'inaccurate'].map((state) => ({ state, position: null, accuracy: null }));

  it('without GPS, pin or words there is no place, so the person is asked', () => {
    for (const gps of bad) {
      assert.equal(chooseLocation({ gps }), null);
      assert.equal(chooseLocation({ gps, words: ' a ' }), null);
    }
  });

  it('only words: sent without coordinates, never with a default pin', () => {
    for (const gps of bad) {
      const chosen = chooseLocation({ gps, words: 'Near Amberpet water tank' });
      assert.equal(chosen.source, 'words');
      assert.deepEqual(locationFields(chosen, ' Near Amberpet water tank '), {
        latitude: null, longitude: null, location_source: 'words', landmark: 'Near Amberpet water tank',
      });
    }
  });

  it('the pin the person placed is used, also when GPS answers later', () => {
    const chosen = chooseLocation({ gps: good, pin: [17.5, 78.5], words: 'x' });
    assert.deepEqual(chosen, { source: 'user', position: [17.5, 78.5] });
    assert.equal(locationFields(chosen).location_source, 'pin', 'never sent as GPS');
  });

  it('good GPS needs nothing else from the person', () => {
    assert.deepEqual(locationFields(chooseLocation({ gps: good })), {
      latitude: HERE[0], longitude: HERE[1], location_source: 'gps', landmark: null,
    });
  });

  it('a saved SOS without a pin gives no pin', () => {
    assert.equal(pinOf({ latitude: null, longitude: null }), null);
    assert.equal(pinOf({}), null);
    assert.deepEqual(pinOf({ latitude: 17.1, longitude: 78.2 }), [17.1, 78.2]);
  });

  it('the SMS text has no invented place either', () => {
    const sms = (args) => decodeURIComponent(generateSmsLink({ type: 'x', count: 1, ...args }));
    assert.match(sms({}), /LOCATION NOT CONFIRMED/);
    assert.doesNotMatch(sms({ words: 'Red temple' }), /GPS|17\.|78\./);
    assert.match(sms({ words: 'Red temple' }), /Red temple.*NOT CONFIRMED/);
    assert.match(sms({ location: { source: 'gps', position: HERE } }), /GPS: 17\.44010,78\.34890/);
    assert.match(sms({ location: { source: 'user', position: HERE } }), /pin placed by hand: 17\.44010/);
  });

  it('an unsent SOS from the old app loses the old default pin, but keeps a real one', () => {
    let saved = JSON.stringify([
      { type: 'a', latitude: 17.375, longitude: 78.4867, address: 'Chaderghat Musi River Corridor', landmark: 'Blue gate', _queueId: '1' },
      { type: 'b', latitude: HERE[0], longitude: HERE[1], address: 'My street', _queueId: '2' },
    ]);
    const storage = { getItem: () => saved, setItem: (_k, v) => { saved = v; }, removeItem: () => {} };
    const [old, real] = getUnsentSOS('u1', storage).map((item) => item.payload);
    assert.deepEqual([old.latitude, old.longitude, old.address, old.landmark], [null, null, null, 'Blue gate']);
    assert.deepEqual([real.latitude, real.address], [HERE[0], 'My street']);
  });
});

describe('Distances', () => {
  const shelters = [{ id: 'a', lat: 17.4375, lng: 78.4385, distance_km: 4.2, drive_time_min: 14 }];

  it('without a known position there is no distance, not even an old saved one', () => {
    const [shelter] = sheltersFrom(null, shelters);
    assert.deepEqual([shelter.distance_km, shelter.drive_time_min], [null, null]);
    assert.equal(distanceKm(HERE, null), null);
    assert.equal(distanceKm(HERE, [NaN, 78]), null);
  });

  it('with a known position the distance is measured from there', () => {
    assert.equal(sheltersFrom([17.4375, 78.4385], shelters)[0].distance_km, 0);
    assert.equal(distanceKm([17, 78], [18, 78]), 111.2);
  });
});

describe('No default place', () => {
  it('no page has coordinates written into it as the position of the person', () => {
    const src = new URL('../src/', import.meta.url);
    const files = fs.readdirSync(src, { recursive: true }).filter((file) => /\.jsx?$/.test(file));
    const allowed = /mapConfig|mockData|offlineStore|syncService|AdminDemoPage/; // the city map, mock data and the demo drive
    for (const file of files.filter((name) => !allowed.test(name))) {
      const code = fs.readFileSync(new URL(file.replaceAll('\\', '/'), src), 'utf8');
      assert.doesNotMatch(code, /(userLocation|userCoords|responderCoords|responderLocation|fallback\w*)\b.{0,30}\[?1[67]\.\d/i, file);
      assert.doesNotMatch(code, /lat=17|fallback(Coords)? = \[/i, file);
    }
  });
});

/** The real component on the page, in the three languages of the app. */
describe('What the person reads', () => {
  let vite;
  let emptyDir;
  let show;

  before(async () => {
    emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'resq-test-'));
    vite = await createServer({
      root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
      configFile: false,
      envDir: emptyDir, // client/.env is not read: no real project in tests
      cacheDir: path.join(emptyDir, 'cache'),
      logLevel: 'error',
      server: { middlewareMode: true, hmr: false, ws: false, watch: null },
      optimizeDeps: { noDiscovery: true },
      appType: 'custom',
    });
    const { LocationStatus, LocationSource } = await vite.ssrLoadModule('/src/components/common/SOSLocation.jsx');
    const { MyLocationNote } = await vite.ssrLoadModule('/src/components/common/MyLocation.jsx');
    const { AuthProvider } = await vite.ssrLoadModule('/src/context/AuthContext.jsx');
    const { LangProvider } = await vite.ssrLoadModule('/src/context/LangContext.jsx');
    show = (lang, component, props) => {
      const items = { resq_lang: lang };
      globalThis.localStorage = { getItem: (key) => items[key] ?? null, setItem: () => {}, removeItem: () => {} };
      globalThis.window = { localStorage: globalThis.localStorage };
      try {
        const element = createElement({ LocationStatus, LocationSource, MyLocationNote }[component], props);
        return renderToStaticMarkup(createElement(AuthProvider, null, createElement(LangProvider, null, element)))
          .replaceAll('&#x27;', "'");
      } finally {
        delete globalThis.window;
        delete globalThis.localStorage;
      }
    };
  });
  after(async () => {
    await vite?.close();
    fs.rmSync(emptyDir, { recursive: true, force: true });
  });

  const SCRIPT = { en: /[a-z]/i, te: /[\u0C00-\u0C7F]/, hi: /[\u0900-\u097F]/ };
  for (const lang of ['en', 'te', 'hi']) {
    const words = translations[lang].sos;
    const has = (html, key, params = {}) => {
      const text = Object.entries(params).reduce((s, [k, v]) => s.replace(`{${k}}`, v), words[key]);
      assert.ok(html.includes(text), `${lang}: "${key}" is missing in ${html}`);
    };
    const gps = (state, accuracy = null) => ({ state, accuracy, position: accuracy ? HERE : null });

    it(`${lang}: refused, failed and inaccurate GPS say NOT CONFIRMED, ask for the place and show Call 112`, () => {
      for (const [state, accuracy, reason] of [
        ['denied', null, 'locationDenied'],
        ['failed', null, 'locationFailed'],
        ['inaccurate', 2500, 'locationInaccurate'],
      ]) {
        const html = show(lang, 'LocationStatus', { gps: gps(state, accuracy), chosen: null });
        has(html, 'locationNotConfirmed');
        has(html, reason, { metres: 2500 });
        has(html, 'locationAsk');
        has(html, 'call112');
        assert.match(html, /href="tel:112"/);
        assert.doesNotMatch(html, /17\.|78\./);
      }
    });

    it(`${lang}: only words typed is still NOT CONFIRMED; pressing send without a place says NOT SENT`, () => {
      const typed = show(lang, 'LocationStatus', { gps: gps('denied'), chosen: { source: 'words', position: null }, needed: true });
      has(typed, 'locationNotConfirmed');
      has(typed, 'locationWordsOnly');
      assert.ok(!typed.includes(words.locationNeeded));
      has(show(lang, 'LocationStatus', { gps: gps('locating'), chosen: null, needed: true }), 'locationNeeded');
    });

    it(`${lang}: a hand-placed pin is not called GPS; good GPS is one quiet line`, () => {
      const byHand = show(lang, 'LocationStatus', { gps: gps('denied'), chosen: { source: 'user', position: HERE } });
      has(byHand, 'locationByUser');
      has(byHand, 'call112');
      const byGps = show(lang, 'LocationStatus', { gps: gps('good', 12.4), chosen: { source: 'gps', position: HERE } });
      has(byGps, 'locationGps', { metres: 12 });
      assert.doesNotMatch(byGps, /role="alert"|<button|tel:112/);
    });

    it(`${lang}: rescuers see how the place was found; old SOS say "not known"`, () => {
      const source = (location_source, pin = { latitude: 17.1, longitude: 78.2 }) => show(lang, 'LocationSource', { sos: { ...pin, location_source } });
      has(source('gps'), 'locationSourceGps');
      has(source('pin'), 'locationSourcePin');
      has(source('unknown'), 'locationSourceUnknown');
      has(source(undefined), 'locationSourceUnknown');
      has(source('words', { latitude: null, longitude: null }), 'locationOnlyWords');
    });

    it(`${lang}: a page says that the location is not known, with the reason and without coordinates`, () => {
      const note = (state, accuracy) => show(lang, 'MyLocationNote', { me: { gps: gps(state, accuracy), locating: state === 'locating' }, note: 'NOTE' });
      for (const [state, reason] of [['off'], ['denied', 'locationDenied'], ['failed', 'locationFailed'], ['inaccurate', 'locationInaccurate']]) {
        const html = note(state, state === 'inaccurate' ? 900 : null);
        assert.ok(html.includes(translations[lang].location.notKnown), state);
        assert.ok(html.includes('NOTE'));
        if (reason) has(html, reason, { metres: 900 });
        assert.doesNotMatch(html.replace(/<svg.*?<\/svg>/g, ''), /17\.|78\./);
      }
      has(note('good', 12), 'locationGps', { metres: 12 });
    });

    it(`${lang}: the general location texts are translated`, () => {
      for (const [key, text] of Object.entries(translations[lang].location)) {
        assert.match(text, SCRIPT[lang], key);
        if (lang !== 'en') assert.notEqual(text, translations.en.location[key]);
      }
    });

    it(`${lang}: every location text is translated`, () => {
      const keys = Object.keys(translations.en.sos).filter((key) => key.startsWith('location'));
      assert.ok(keys.length >= 18);
      for (const key of keys) {
        assert.match(words[key], SCRIPT[lang], key);
        if (lang !== 'en') assert.notEqual(words[key], translations.en.sos[key]);
        const holes = (text) => (text.match(/\{\w+\}/g) || []).sort();
        assert.deepEqual(holes(words[key]), holes(translations.en.sos[key]), key);
      }
    });
  }
});

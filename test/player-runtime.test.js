/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createCacheReadiness } from '../public/player/player-runtime.js';

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('concurrent prefetch callers share one result instead of replacing cacheReady with undefined', async () => {
  const cache = createCacheReadiness();
  const token = cache.begin();
  const gate = deferred();
  let calls = 0;
  const prepare = () => { calls += 1; return gate.promise; };
  const first = cache.prepare(token, prepare);
  const second = cache.prepare(token, prepare);
  gate.resolve(true);
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(calls, 1);
  assert.equal(cache.ready, true);
});

test('a previous manifest prefetch cannot overwrite readiness for a newer manifest', async () => {
  const cache = createCacheReadiness();
  const oldToken = cache.begin();
  const gate = deferred();
  const oldResult = cache.prepare(oldToken, async (isCurrent) => {
    await gate.promise;
    return isCurrent();
  });
  const newToken = cache.begin();
  const newResult = cache.prepare(newToken, async () => false);
  gate.resolve(true);
  assert.equal(await oldResult, false);
  assert.equal(await newResult, false);
  assert.equal(cache.ready, false);
});

test('re-pair invalidation prevents old in-flight cache results from becoming ready', async () => {
  const cache = createCacheReadiness();
  const oldToken = cache.begin();
  const gate = deferred();
  const oldResult = cache.prepare(oldToken, async (isCurrent) => {
    await gate.promise;
    return isCurrent();
  });
  cache.invalidate();
  gate.resolve(true);
  assert.equal(await oldResult, false);
  assert.equal(cache.ready, false);
});

test('failed cache preparation remains not-ready; a later successful attempt can recover', async () => {
  const cache = createCacheReadiness();
  const first = cache.begin();
  assert.equal(await cache.prepare(first, async () => false), false);
  assert.equal(cache.ready, false);
  const second = cache.begin();
  assert.equal(await cache.prepare(second, async () => true), true);
  assert.equal(cache.ready, true);
});

function memoryStorage(entries = {}) {
  const values = new Map(Object.entries(entries));
  return {
    getItem(key) { return values.has(key) ? values.get(key) : null; },
    setItem(key, value) { values.set(key, String(value)); },
    removeItem(key) { values.delete(key); },
    snapshot() { return Object.fromEntries(values); },
  };
}

function stubElement() {
  const classes = new Set();
  const element = {
    hidden: false,
    textContent: '',
    value: '',
    disabled: false,
    dataset: {},
    style: { setProperty() {} },
    classList: {
      add(value) { classes.add(value); },
      remove(value) { classes.delete(value); },
      contains(value) { return classes.has(value); },
      toggle(value, force) {
        if (force === true) classes.add(value);
        else if (force === false) classes.delete(value);
        else if (classes.has(value)) classes.delete(value);
        else classes.add(value);
      },
    },
    addEventListener() {},
    removeEventListener() {},
    focus() {},
    select() {},
    click() {},
    setAttribute() {},
    removeAttribute() {},
    querySelector() { return element; },
    querySelectorAll() { return []; },
    closest() { return null; },
    appendChild() {},
    remove() {},
    insertAdjacentHTML() {},
  };
  return element;
}

function jsonResponse(value) {
  return { ok: true, status: 200, json: async () => value, text: async () => JSON.stringify(value) };
}

async function runPlayer({ storage, config, manifest = new Error('offline') }) {
  let source = fs.readFileSync(path.resolve(import.meta.dirname, '..', 'public', 'player', 'player.js'), 'utf8');
  source = source.replace(/^import .*;$/gm, '');
  const initMarker = '\ninit().catch(';
  const initIndex = source.lastIndexOf(initMarker);
  assert.notEqual(initIndex, -1, 'player.js init invocation was not found');
  source = `${source.slice(0, initIndex)}\nglobalThis.__playerReady = init();\n`;
  source = `
const buildRenderPlan = () => ({ layers: [] });
const wallScreenInput = () => null;
const createCacheReadiness = () => ({
  invalidate() {},
  begin() { return 1; },
  isCurrent() { return true; },
  prepare: async () => false,
});
${source}`;

  const documentElement = stubElement();
  const location = {
    search: '',
    href: 'http://127.0.0.1:43127/player/',
    origin: 'http://127.0.0.1:43127',
    protocol: 'http:',
    hostname: '127.0.0.1',
  };
  const document = {
    hidden: false,
    title: '',
    body: stubElement(),
    documentElement,
    querySelector: () => stubElement(),
    querySelectorAll: () => [],
    createElement: () => stubElement(),
    addEventListener() {},
  };
  const window = {
    location,
    screen: { width: 1920, height: 1080 },
    isSecureContext: false,
    addEventListener() {},
  };
  async function fetchStub(input) {
    const route = String(input);
    if (route === '/api/player/config') {
      if (config instanceof Error) throw config;
      return jsonResponse(config);
    }
    if (manifest instanceof Error) throw manifest;
    if (route === '/api/player/manifest') return jsonResponse({ manifest });
    throw new Error(`offline ${route}`);
  }
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    Date,
    Math,
    JSON,
    Number,
    String,
    Boolean,
    Object,
    Array,
    Map,
    Set,
    Promise,
    RegExp,
    Error,
    TypeError,
    Intl,
    document,
    window,
    location,
    navigator: { onLine: true, userAgent: 'test-player' },
    localStorage: storage,
    crypto: { randomUUID: () => '00000000-0000-4000-8000-000000000000' },
    fetch: fetchStub,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: () => 1,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'player.js' });
  await sandbox.__playerReady;
  return { state: window.__signagePlayer.getState(), storage: storage.snapshot() };
}

test('host-managed cached player keeps authentication and retry cadence when Player Host is unavailable', async () => {
  const cachedManifest = {
    version: 0,
    device: { id: 'device-1', name: '로비 화면' },
    defaultPlaylist: null,
    schedules: [],
    serverTime: new Date().toISOString(),
  };
  const storage = memoryStorage({
    'signage.player.deviceId': 'device-1',
    'signage.player.manifest.v1': JSON.stringify(cachedManifest),
    'signage.player.manifestOffsetMs': '0',
    'signage.player.manifestCachedAt': String(Date.now()),
  });

  const configured = await runPlayer({
    storage,
    config: { hostManaged: true, pollSeconds: 7, heartbeatSeconds: 9, sampleMode: false, sampleCode: null },
  });
  assert.equal(configured.state.hostManaged, true);
  assert.equal(configured.state.manifestVersion, 0);

  const cached = await runPlayer({ storage, config: new Error('Player Host unavailable') });
  assert.equal(cached.state.hostManaged, true);
  assert.equal(cached.state.deviceId, 'device-1');
  assert.equal(cached.state.manifestVersion, 0);
  assert.equal(cached.state.pollIntervalMs, 7_000);
  assert.equal(cached.state.heartbeatIntervalMs, 9_000);
});

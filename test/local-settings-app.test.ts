/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'node:http';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { adminSessionEpoch, initializeAdminPassword } from '../src/admin-password.js';
import { createSessionToken } from '../src/auth.js';
import { legacyRuntimePreferences, readRuntimePreferences, type RuntimePreferences } from '../src/runtime-preferences.js';
import { createLocalSettingsApp, createLocalSettingsServer } from '../src/local-settings-app.js';

test('local settings API confines requests, authenticates, applies and persists serialized runtime transitions', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'local-settings-api-'));
  const config = loadConfig({ rootDir: dir, dataDir: dir, dbPath: path.join(dir, 'db.sqlite'), uploadDir: path.join(dir, 'uploads'),
    seedSamples: false, adminPassword: 'Local-Admin-Password-123', sessionSecret: 'test-manager-session-secret-at-least-32', role: 'all', mode: 'standalone' });
  const db = openDatabase(config.dbPath);
  initializeAdminPassword(db, config);
  const legacy = legacyRuntimePreferences({ role: 'integrated', mode: 'standalone', autoStartRegistered: false });
  const preferencesFile = path.join(dir, 'runtime.json');
  const calls: Array<[RuntimePreferences, RuntimePreferences]> = [];
  let failTransition = false;
  let failBeforeEffects = false;
  let appliedState = legacy;
  const app = createLocalSettingsApp({ db, sessionSecret: config.sessionSecret, preferencesFile, legacyPreferences: legacy,
    adapter: { apply: async (from, to) => {
      calls.push([from, to]);
      if (failBeforeEffects) {
        const error = new Error('TLS identity is not configured');
        Object.assign(error, { stateMayDiffer: false });
        throw error;
      }
      appliedState = to;
      if (failTransition && !to.managerEnabled) throw new Error('fake transition failed after partial application');
    }, reconcile: async () => {
      appliedState = readRuntimePreferences(preferencesFile, legacy);
      return appliedState;
    } } });
  assert.throws(() => createLocalSettingsServer({
    db, sessionSecret: config.sessionSecret, preferencesFile, legacyPreferences: legacy,
    adapter: { apply: async () => undefined },
  }, { host: '0.0.0.0' }), /127\.0\.0\.1/);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}`;
  const confinedServer = createLocalSettingsServer({
    db, sessionSecret: config.sessionSecret, preferencesFile, legacyPreferences: legacy,
    adapter: { apply: async () => undefined },
  });
  await new Promise<void>((resolve, reject) => {
    confinedServer.once('listening', resolve);
    confinedServer.once('error', reject);
  });
  const confinedAddress = confinedServer.address();
  assert.ok(confinedAddress && typeof confinedAddress !== 'string');
  assert.equal(confinedAddress.address, '127.0.0.1');
  await new Promise<void>((resolve) => confinedServer.close(() => resolve()));
  const headers = { Origin: base, 'X-Gugak-Request': '1', 'Content-Type': 'application/json' };
  let cookie = '';
  async function request(method: string, body?: unknown, extra: Record<string, string> = {}) {
    return fetch(`${base}/api/local-settings${method === 'POST' && body && (body as { password?: string }).password ? '/login' : ''}`, {
      method, headers: { ...headers, ...(cookie ? { Cookie: cookie } : {}), ...extra },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  }
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true, service: 'gugak-local-settings' });
  assert.equal((await fetch(`${base}/api/local-settings`, { headers: { Origin: 'http://example.test' } })).status, 403);
  assert.equal((await fetch(`${base}/api/local-settings`, { headers: { ...headers, 'X-Forwarded-For': '127.0.0.1' } })).status, 403);
  assert.equal((await fetch(`${base}/api/local-settings`, { headers: { ...headers, Origin: 'http://evil.test' } })).status, 403);
  assert.equal((await fetch(`${base}/api/local-settings`, { headers: { Host: `127.0.0.1:${address.port}` } })).status, 401);
  assert.equal((await request('GET')).status, 401);
  const page = await fetch(base + '/local-settings/');
  assert.equal(page.status, 200);
  assert.match(await page.text(), /실행할 기능을 선택하세요/);
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.equal((await fetch(base + '/local-settings/verify-server.mjs')).status, 404);
  const managerToken = createSessionToken(config.sessionSecret, adminSessionEpoch(db));
  const copiedManagerSession = await fetch(base + '/api/local-settings', {
    headers: { Cookie: 'gugak_local_settings_session=' + managerToken },
  });
  assert.equal(copiedManagerSession.status, 401, 'a Manager session must not authorize local role settings');
  assert.equal((await fetch(`${base}/api/local-settings/login`, { method: 'POST', headers: { ...headers, Origin: undefined as never }, body: JSON.stringify({ password: 'bad' }) })).status, 403);
  const login = await request('POST', { password: 'Local-Admin-Password-123' });
  assert.equal(login.status, 200);
  cookie = login.headers.get('set-cookie')!.split(';')[0]!;
  assert.match(cookie, /^gugak_local_settings_session=/);
  assert.equal((await request('GET')).status, 200);
  const initial = (await (await request('GET')).json() as { preferences: RuntimePreferences }).preferences;

  const noCsrf = await fetch(`${base}/api/local-settings`, { method: 'PUT', headers: { Origin: base, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(initial) });
  assert.equal(noCsrf.status, 403);
  assert.equal((await request('PUT', { managerEnabled: 'false', playerEnabled: true, lanEnabled: false, autoStartEnabled: false })).status, 400);
  assert.equal((await request('PUT', { managerEnabled: false, playerEnabled: true, lanEnabled: false })).status, 400);

  failBeforeEffects = true;
  const noEffects = await request('PUT', { managerEnabled: true, playerEnabled: true, lanEnabled: true, autoStartEnabled: false });
  assert.equal(noEffects.status, 503);
  assert.deepEqual(await noEffects.json(), { error: '실행 설정을 적용하지 못했습니다.', persisted: false, stateMayDiffer: false });
  assert.equal((await (await request('GET')).json() as { stateMayDiffer: boolean }).stateMayDiffer, false,
    'a rejected precondition does not permanently lock settings');
  failBeforeEffects = false;

  const disabled = { managerEnabled: false, playerEnabled: true, lanEnabled: false, autoStartEnabled: true };
  assert.equal((await request('PUT', disabled)).status, 200);
  assert.equal(readRuntimePreferences(preferencesFile, legacy).managerEnabled, false);
  assert.equal(calls.at(-1)?.[1].managerEnabled, false);
  const enabled = { managerEnabled: true, playerEnabled: true, lanEnabled: false, autoStartEnabled: false };
  assert.equal((await request('PUT', enabled)).status, 200);
  assert.equal(readRuntimePreferences(preferencesFile, legacy).managerEnabled, true);
  assert.equal(calls.at(-1)?.[1].managerEnabled, true);
  failTransition = true;
  const failed = await request('PUT', disabled);
  assert.equal(failed.status, 503);
  assert.equal((await failed.json() as { stateMayDiffer: boolean }).stateMayDiffer, true);
  assert.equal(appliedState.managerEnabled, false, 'the failing adapter may have partially applied the change');
  assert.equal(readRuntimePreferences(preferencesFile, legacy).managerEnabled, true);
  assert.equal((await (await request('GET')).json() as { stateMayDiffer: boolean }).stateMayDiffer, true);
  assert.equal((await request('PUT', disabled)).status, 409);
  const reconciled = await fetch(`${base}/api/local-settings/reconcile`, { method: 'POST', headers: { ...headers, Cookie: cookie } });
  assert.equal(reconciled.status, 200);
  assert.equal((await reconciled.json() as { stateMayDiffer: boolean }).stateMayDiffer, false);
  assert.equal((await (await request('GET')).json() as { stateMayDiffer: boolean }).stateMayDiffer, false);
  assert.equal(fs.existsSync(preferencesFile + '.transition-pending'), false);

  fs.writeFileSync(preferencesFile + '.transition-pending', 'pending\n', 'utf8');
  const restarted = createLocalSettingsApp({ db, sessionSecret: config.sessionSecret, preferencesFile, legacyPreferences: legacy,
    adapter: { apply: async () => { throw new Error('must not apply while uncertain'); } } });
  const restartedServer = createServer(restarted);
  await new Promise<void>((resolve) => restartedServer.listen(0, '127.0.0.1', resolve));
  const restartedAddress = restartedServer.address(); assert.ok(restartedAddress && typeof restartedAddress !== 'string');
  try {
    const response = await fetch('http://127.0.0.1:' + restartedAddress.port + '/api/local-settings', { headers: { Cookie: cookie } });
    assert.equal((await response.json() as { stateMayDiffer: boolean }).stateMayDiffer, true);
    const cannotReconcile = await fetch('http://127.0.0.1:' + restartedAddress.port + '/api/local-settings/reconcile', {
      method: 'POST', headers: { Origin: `http://127.0.0.1:${restartedAddress.port}`, 'X-Gugak-Request': '1', Cookie: cookie },
    });
    assert.equal(cannotReconcile.status, 503);
  } finally { await new Promise<void>((resolve) => restartedServer.close(() => resolve())); }

  const blockedFile = path.join(dir, 'blocked'); fs.writeFileSync(blockedFile, 'not a directory');
  const failingPersistenceApp = createLocalSettingsApp({ db, sessionSecret: 'different-dedicated-local-secret-32', preferencesFile: path.join(blockedFile, 'prefs.json'), legacyPreferences: legacy,
    adapter: { apply: async () => undefined } });
  const failureServer = createServer(failingPersistenceApp); await new Promise<void>((resolve) => failureServer.listen(0, '127.0.0.1', resolve));
  const failAddress = failureServer.address(); assert.ok(failAddress && typeof failAddress !== 'string');
  try {
    const failBase = `http://127.0.0.1:${failAddress.port}`;
    const failLogin = await fetch(`${failBase}/api/local-settings/login`, { method: 'POST', headers: { Origin: failBase, 'X-Gugak-Request': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'Local-Admin-Password-123' }) });
    const failCookie = failLogin.headers.get('set-cookie')!.split(';')[0]!;
    const response = await fetch(`${failBase}/api/local-settings`, { method: 'PUT', headers: { Origin: failBase, 'X-Gugak-Request': '1', Cookie: failCookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...enabled, managerEnabled: false }) });
    assert.equal(response.status, 503);
    assert.equal((await response.json() as { persisted: boolean }).persisted, false);
  } finally { await new Promise<void>((resolve) => failureServer.close(() => resolve())); }
});

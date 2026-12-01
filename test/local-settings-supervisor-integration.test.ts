/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { initializeAdminPassword, verifyAdminPassword } from '../src/admin-password.js';
import { createLocalSettingsServer } from '../src/local-settings-app.js';
import { legacyRuntimePreferences, readRuntimePreferences, type RuntimePreferences } from '../src/runtime-preferences.js';
import { RuntimeSupervisor, type OwnedChild, type RuntimeChildRole } from '../src/runtime-supervisor.js';
import { RuntimeTransitionAdapter, type RuntimeTransitionCapabilities } from '../src/runtime-transition.js';

class FakeOwnedChild extends EventEmitter implements OwnedChild {
  stopped = false;
  async stop(): Promise<void> { this.stopped = true; }
}

test('authenticated local settings can switch Manager OFF then ON while Player and settings survive', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-supervisor-integration-'));
  const dbPath = path.join(directory, 'settings.sqlite');
  const preferencesFile = path.join(directory, 'runtime.json');
  const config = loadConfig({ rootDir: directory, dataDir: directory, dbPath,
    uploadDir: path.join(directory, 'uploads'), seedSamples: false,
    adminPassword: 'Integration-Admin-Password-7391',
    sessionSecret: 'integration-test-session-secret-at-least-32-chars',
    role: 'integrated', mode: 'standalone' });
  const db = openDatabase(dbPath);
  initializeAdminPassword(db, config);
  const initial: RuntimePreferences = {
    ...legacyRuntimePreferences({ role: 'integrated', mode: 'standalone', autoStartRegistered: false }),
  };
  const children: Record<RuntimeChildRole, FakeOwnedChild[]> = { manager: [], player: [] };
  let settingsRunning = false;
  let tlsVerifyCalls = 0;
  const supervisor = new RuntimeSupervisor({
    settings: {
      async start() { settingsRunning = true; },
      async probe() {
        if (!settingsRunning) throw new Error('settings listener is stopped');
        return 'settings-live';
      },
      async stop() { settingsRunning = false; },
    },
    spawn: {
      async start(role) {
        const child = new FakeOwnedChild();
        children[role].push(child);
        return child;
      },
    },
    health: { async check(_role, child) { return child instanceof FakeOwnedChild && !child.stopped; } },
    tls: { async verify(configuration) {
      tlsVerifyCalls += 1;
      return configuration.identity === 'test-manager-identity' && configuration.trust === 'test-site-ca';
    } },
  });

  const capabilities: RuntimeTransitionCapabilities = {
    startManager: (network) => supervisor.start('manager', network === 'integrated-lan'
      ? { network, tls: { identity: 'test-manager-identity', trust: 'test-site-ca' } }
      : { network }),
    stopManager: () => supervisor.stop('manager'),
    startPlayer: (network) => supervisor.start('player', { network }),
    stopPlayer: () => supervisor.stop('player'),
    setOwnedAutoStart: async () => undefined,
  };
  const transition = new RuntimeTransitionAdapter(capabilities);
  transition.reconcile(initial);
  // Seed the fake child OS adapters to the legacy preference snapshot before
  // the settings endpoint applies changes against that authoritative baseline.
  await Promise.all([supervisor.start('manager'), supervisor.start('player')]);
  const localSettings = createLocalSettingsServer({ db, sessionSecret: config.sessionSecret,
    preferencesFile, legacyPreferences: initial,
    adapter: { apply: async (from, to) => {
      await transition.apply(from, to, { tlsIdentityAvailable: false });
    } },
  });

  await new Promise<void>((resolve, reject) => {
    localSettings.once('listening', resolve);
    localSettings.once('error', reject);
  });
  const address = localSettings.address();
  assert.ok(address && typeof address !== 'string');
  assert.equal(address.address, '127.0.0.1');
  const base = `http://127.0.0.1:${address.port}`;
  let cookie = '';
  const headers = () => ({ Origin: base, 'X-Gugak-Request': '1', 'Content-Type': 'application/json',
    ...(cookie ? { Cookie: cookie } : {}) });
  const getSettings = () => fetch(`${base}/api/local-settings`, { headers: headers() });
  const updateSettings = (body: Omit<RuntimePreferences, 'version'>) => fetch(`${base}/api/local-settings`, {
    method: 'PUT', headers: headers(), body: JSON.stringify(body),
  });

  t.after(async () => {
    await supervisor.shutdown();
    await new Promise<void>((resolve) => localSettings.close(() => resolve()));
    db.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  await supervisor.startSettings();
  assert.equal(await supervisor.probeSettings(), 'settings-live');
  assert.equal((await getSettings()).status, 401, 'settings API requires its own login');
  const login = await fetch(`${base}/api/local-settings/login`, {
    method: 'POST', headers: { Origin: base, 'X-Gugak-Request': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'Integration-Admin-Password-7391' }),
  });
  assert.equal(login.status, 200);
  const setCookie = login.headers.get('set-cookie');
  assert.ok(setCookie, 'successful login returns a session cookie');
  cookie = setCookie.split(';')[0]!;
  assert.match(cookie, /^gugak_local_settings_session=/);
  assert.equal((await getSettings()).status, 200);

  const off = { managerEnabled: false, playerEnabled: true, lanEnabled: false, autoStartEnabled: false };
  const offResponse = await updateSettings(off);
  assert.equal(offResponse.status, 200, await offResponse.text());
  assert.equal((await supervisor.health('manager')).state, 'stopped');
  assert.equal((await supervisor.health('player')).healthy, true);
  assert.equal(await supervisor.probeSettings(), 'settings-live');
  assert.deepEqual(readRuntimePreferences(preferencesFile, initial), { version: 1, ...off });

  const on = { ...off, managerEnabled: true };
  const onResponse = await updateSettings(on);
  assert.equal(onResponse.status, 200, await onResponse.text());
  assert.equal((await supervisor.health('manager')).healthy, true);
  assert.equal((await supervisor.health('player')).healthy, true);
  assert.equal(await supervisor.probeSettings(), 'settings-live');
  assert.deepEqual(readRuntimePreferences(preferencesFile, initial), { version: 1, ...on });
  assert.equal(children.manager.length, 2, 'Manager child was stopped and restarted across OFF then ON');
  assert.equal(children.player.length, 3, 'Player Host reconnects after Manager OFF/ON using the same protected identity files');

  await assert.rejects(
    supervisor.start('manager', { network: 'integrated-lan' }),
    /TLS identity\/trust verifier and supplied configuration/,
  );
  assert.equal(tlsVerifyCalls, 0, 'missing identity/trust is rejected before calling the verifier');
  assert.equal((await supervisor.health('manager')).healthy, true, 'rejected LAN request leaves loopback Manager state intact');
  assert.equal(await supervisor.probeSettings(), 'settings-live');
  assert.equal(verifyAdminPassword(db, 'Integration-Admin-Password-7391'), true,
    'settings transitions preserve the database credential');
});

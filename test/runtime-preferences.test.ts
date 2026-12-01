/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { legacyRuntimePreferences, readRuntimePreferences, writeRuntimePreferences } from '../src/runtime-preferences.js';

test('existing installation roles map to independent preferences without changing LAN or startup defaults', () => {
  assert.deepEqual(legacyRuntimePreferences({ role: 'integrated', mode: 'standalone', autoStartRegistered: true }), {
    version: 1, managerEnabled: true, playerEnabled: true, lanEnabled: false, autoStartEnabled: true,
  });
  assert.deepEqual(legacyRuntimePreferences({ autoStartRegistered: true }), {
    version: 1, managerEnabled: true, playerEnabled: true, lanEnabled: false, autoStartEnabled: true,
  });
  assert.deepEqual(legacyRuntimePreferences({ role: 'manager', mode: 'lan', autoStartRegistered: false }), {
    version: 1, managerEnabled: true, playerEnabled: false, lanEnabled: true, autoStartEnabled: false,
  });
  assert.deepEqual(legacyRuntimePreferences({ role: 'player-host', mode: 'lan', autoStartRegistered: true }), {
    version: 1, managerEnabled: false, playerEnabled: true, lanEnabled: true, autoStartEnabled: true,
  });
  assert.deepEqual(legacyRuntimePreferences({ role: 'integrated', mode: 'standalone', autoStartRegistered: true, autoStartEnabled: false }), {
    version: 1, managerEnabled: true, playerEnabled: true, lanEnabled: false, autoStartEnabled: false,
  });
  assert.throws(() => legacyRuntimePreferences({ role: 'unknown', mode: 'lan', autoStartRegistered: true }));
  assert.throws(() => legacyRuntimePreferences({ role: 'manager', mode: 'central', autoStartRegistered: true }));
});

test('preferences survive restart and leave stored credentials and existing data untouched', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-runtime-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'control', 'runtime-preferences.json');
  const credential = path.join(dir, 'player-token.dpapi');
  const database = path.join(dir, 'signage.sqlite');
  fs.writeFileSync(credential, 'existing-encrypted-token');
  fs.writeFileSync(database, 'existing-database-bytes');
  const initial = legacyRuntimePreferences({ role: 'integrated', mode: 'standalone', autoStartRegistered: true });
  assert.deepEqual(readRuntimePreferences(file, initial), initial);
  const changed = { ...initial, managerEnabled: false, playerEnabled: false, lanEnabled: true, autoStartEnabled: false };
  writeRuntimePreferences(file, changed);
  assert.deepEqual(readRuntimePreferences(file, initial), changed);
  const reenabled = { ...changed, managerEnabled: true, playerEnabled: true };
  writeRuntimePreferences(file, reenabled);
  assert.deepEqual(readRuntimePreferences(file, initial), reenabled);
  assert.equal(fs.readFileSync(credential, 'utf8'), 'existing-encrypted-token');
  assert.equal(fs.readFileSync(database, 'utf8'), 'existing-database-bytes');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['runtime-preferences.json']);
});

test('invalid updates and malformed stored state fail closed without overwriting existing preferences', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-runtime-settings-invalid-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'prefs.json');
  const initial = legacyRuntimePreferences({ role: 'integrated', mode: 'standalone', autoStartRegistered: true });
  writeRuntimePreferences(file, initial);
  const before = fs.readFileSync(file);
  assert.throws(() => writeRuntimePreferences(file, { ...initial, managerEnabled: 'true' } as never));
  assert.deepEqual(fs.readFileSync(file), before);
  fs.writeFileSync(file, '{"version":1,"managerEnabled":true}');
  assert.throws(() => readRuntimePreferences(file, initial));
});

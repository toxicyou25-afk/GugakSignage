// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import https from 'node:https';
import test from 'node:test';
import { loadConfig } from '../dist/config.js';
import { openDatabase } from '../dist/db.js';
import { initializeAdminPassword, verifyAdminPassword } from '../dist/admin-password.js';
import { readScreenTargetAssignment, writeScreenTargetAssignment } from './ops/player-state.mjs';

function reservePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

async function waitFor(check, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const description = typeof label === 'function' ? label() : label;
  throw new Error(`${description} timed out${lastError ? `: ${lastError.message}` : ''}`);
}

function fetchHttpsHealth(url, caFile) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { ca: fs.readFileSync(caFile), servername: 'localhost', timeout: 2500 }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => {
        try { resolve({ status: response.statusCode, value: JSON.parse(body) }); } catch (error) { reject(error); }
      });
    });
    request.on('timeout', () => request.destroy(new Error('HTTPS health timeout')));
    request.on('error', reject);
  });
}

test('installed watchdog keeps authenticated local settings available while Manager turns OFF and ON', async (t) => {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  const installDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-runtime-watchdog-'));
  const dataDir = path.join(installDir, 'data');
  const managerPort = await reservePort();
  const playerPort = await reservePort();
  const settingsPort = await reservePort();
  const debugPort = await reservePort();
  const tlsDirectory = path.join(dataDir, 'tls');
  fs.mkdirSync(tlsDirectory, { recursive: true });
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  execFileSync(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    path.join(repoRoot, 'test', 'helpers', 'New-TestPki.ps1'), '-OutputDirectory', tlsDirectory], { windowsHide: true });
  const certificateFile = path.join(tlsDirectory, 'manager.pem');
  const privateKeyFile = path.join(tlsDirectory, 'manager-key.pem');
  const caFile = path.join(tlsDirectory, 'ca.pem');
  const managerBaseUrl = `https://localhost:${managerPort}`;
  fs.mkdirSync(path.join(installDir, 'ops'), { recursive: true });
  fs.mkdirSync(path.join(installDir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'control'), { recursive: true });
  const dbPath = path.join(dataDir, 'signage.sqlite');
  const adminPassword = 'Runtime-Settings-Admin-Password-8397';
  const seedConfig = loadConfig({ rootDir: installDir, dataDir, dbPath, uploadDir: path.join(dataDir, 'uploads'),
    adminPassword, sessionSecret: 'runtime-settings-session-secret-must-be-at-least-32-chars',
    role: 'all', mode: 'standalone', seedSamples: false });
  const seedDb = openDatabase(dbPath);
  initializeAdminPassword(seedDb, seedConfig);
  seedDb.prepare('INSERT INTO contents(id,name,kind,created_at) VALUES(?,?,?,?)')
    .run('retained-content', 'Preserved field-test image', 'image', new Date().toISOString());
  seedDb.close();
  writeScreenTargetAssignment(dataDir, {
    deviceId: 'retained-player',
    screenTargets: [{ displayId: 'display-retained', nativeMonitorId: 'MONITOR\\RETAINED-1' }],
  });
  const retainedPlayerToken = Buffer.from('encrypted-player-token-fixture');
  const retainedPlayerIdentity = Buffer.from('encrypted-player-identity-fixture');
  fs.writeFileSync(path.join(dataDir, 'control', 'player-token.dpapi'), retainedPlayerToken);
  fs.writeFileSync(path.join(dataDir, 'control', 'player-identity.dpapi'), retainedPlayerIdentity);
  fs.cpSync(path.join(repoRoot, 'installer', 'ops'), path.join(installDir, 'ops'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'dist'), path.join(installDir, 'dist'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'poc', 'packages', 'engine'), path.join(installDir, 'poc', 'packages', 'engine'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'public'), path.join(installDir, 'public'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'package.json'), path.join(installDir, 'package.json'));
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(installDir, 'node_modules'), 'junction');
  const autostartStateFile = path.join(installDir, 'autostart-state.txt');
  const autostartCallLog = path.join(installDir, 'autostart-calls.txt');
  fs.writeFileSync(autostartStateFile, 'true', 'utf8');
  fs.writeFileSync(path.join(installDir, 'ops', 'runtime-autostart.ps1'), [
    '[CmdletBinding()]',
    'param([ValidateSet("status","enable","disable")][string]$Action="status",[string]$InstallDir="")',
    `$statePath = '${autostartStateFile}'`,
    `$logPath = '${autostartCallLog}'`,
    'Add-Content -LiteralPath $logPath -Value $Action',
    '$enabled = [IO.File]::ReadAllText($statePath).Trim() -eq "true"',
    'if ($Action -eq "enable") { [IO.File]::WriteAllText($statePath,"true"); $enabled = $true }',
    'if ($Action -eq "disable") { [IO.File]::WriteAllText($statePath,"false"); $enabled = $false }',
    '$result = [ordered]@{ applied = $true; effectiveEnabled = $enabled; effectiveState = if ($enabled) { "Ready" } else { "Disabled" } }',
    '$result | ConvertTo-Json -Compress',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(installDir, 'dist', 'server.js'), `
    import fs from 'node:fs';
    import http from 'node:http';
    import https from 'node:https';
    const handler = (req, res) => {
      if (req.url === '/api/health') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ok:true,service:'gugak-signage'})); return; }
      res.writeHead(404); res.end();
    };
    const server = process.env.GUGAK_MODE === 'lan'
      ? https.createServer({cert:fs.readFileSync(process.env.GUGAK_TLS_CERT_FILE),key:fs.readFileSync(process.env.GUGAK_TLS_KEY_FILE)},handler)
      : http.createServer(handler);
    server.listen(Number(process.env.PORT), process.env.HOST || '0.0.0.0');
    process.on('SIGTERM', () => server.close(() => process.exit(0)));
  `, 'utf8');
  fs.writeFileSync(path.join(installDir, 'dist', 'player-host-main.js'), `
    import http from 'node:http';
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') { res.writeHead(200, {'content-type':'application/json'}); res.end(JSON.stringify({ok:true,service:'gugak-player-host'})); return; }
      res.writeHead(404); res.end();
    });
    server.listen(Number(process.env.GUGAK_PLAYER_HOST_PORT), '127.0.0.1');
    process.on('SIGTERM', () => server.close(() => process.exit(0)));
  `, 'utf8');
  const envFile = path.join(dataDir, '.env');
  fs.writeFileSync(envFile, [
    `DATA_DIR=${dataDir}`,
    `ADMIN_PASSWORD=${adminPassword}`,
    `SESSION_SECRET=runtime-settings-session-secret-must-be-at-least-32-chars`,
    `GUGAK_TLS_CERT_FILE=${certificateFile}`,
    `GUGAK_TLS_KEY_FILE=${privateKeyFile}`,
    `GUGAK_TLS_CA_FILE=${caFile}`,
    `GUGAK_MANAGER_BASE_URL=${managerBaseUrl}`,
    'SEED_SAMPLES=false',
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(installDir, 'install.json'), JSON.stringify({
    schemaVersion: 2,
    product: 'GugakSignage',
    ownershipMarker: 'GugakSignage installer',
    role: 'integrated',
    mode: 'standalone',
    tlsCertFile: certificateFile,
    tlsKeyFile: privateKeyFile,
    managerCaFile: caFile,
    managerBaseUrl,
    runtimeSettingsVersion: 1,
    installDir,
    dataDir,
    envFile,
    logDir: path.join(dataDir, 'logs'),
    port: managerPort,
    playerHostPort: playerPort,
    localSettingsPort: settingsPort,
    debugPort,
    nodePath: process.execPath,
    browserPath: process.execPath,
    profileDir: path.join(dataDir, 'profile'),
    taskName: 'GugakSignage-Watchdog-Test',
    autoStartRegistered: false,
    // This fixture exercises role transitions, not browser playback. The feature-stub
    // "browser" is Node itself, so opt the install out of Player browser auto-start;
    // the preference-derived decision is covered by installer/test-watchdog-role.mjs.
    playerAutoStart: false,
    playerUrl: `http://127.0.0.1:${playerPort}/player/`,
    adminAutoOpen: { enabled: false },
    watchdog: { healthIntervalMs: 100, browserCheckIntervalMs: 250 },
  }, null, 2), 'utf8');

  let child;
  let stderr = '';
  const stopWatchdog = async () => {
    if (!child || child.exitCode !== null) return;
    fs.writeFileSync(path.join(dataDir, 'control', 'stop.request'), 'test\n', 'utf8');
    await Promise.race([
      new Promise((resolve) => child.once('exit', resolve)),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
    if (child.exitCode === null) child.kill();
  };
  t.after(async () => {
    await stopWatchdog();
    fs.rmSync(installDir, { recursive: true, force: true });
  });

  child = spawn(process.execPath, [path.join(installDir, 'ops', 'watchdog.mjs')], {
    cwd: installDir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const base = `http://127.0.0.1:${settingsPort}`;
  await waitFor(async () => {
    const response = await fetch(`${base}/api/health`);
    return response.ok ? true : false;
  }, 10000, () => `local settings API (watchdog exit ${child.exitCode}; ${stderr.trim() || 'no stderr'})`);
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${managerPort}/api/health`);
    return response.ok ? true : false;
  }, 10000, () => {
    const logPath = path.join(dataDir, 'logs', 'watchdog.log');
    const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-4000) : 'no watchdog log';
    return `Manager health (watchdog exit ${child.exitCode}; ${stderr.trim() || 'no stderr'}; log=${log})`;
  });
  await waitFor(async () => {
    const response = await fetch(`http://127.0.0.1:${playerPort}/api/health`);
    return response.ok ? true : false;
  }, 10000, () => `Player Host health (watchdog exit ${child.exitCode}; ${stderr.trim() || 'no stderr'})`);

  const login = await fetch(`${base}/api/local-settings/login`, {
    method: 'POST', headers: { Origin: base, 'X-Gugak-Request': '1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: adminPassword }),
  });
  assert.equal(login.status, 200, await login.text());
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const headers = { Origin: base, 'X-Gugak-Request': '1', 'Content-Type': 'application/json', Cookie: cookie };
  const update = (body) => fetch(`${base}/api/local-settings`, { method: 'PUT', headers, body: JSON.stringify(body) });

  const off = await update({ managerEnabled: false, playerEnabled: true, lanEnabled: false, autoStartEnabled: false });
  assert.equal(off.status, 200, await off.text());
  assert.equal((await fetch(`http://127.0.0.1:${settingsPort}/api/health`)).status, 200, 'settings remains live with Manager off');
  await assert.rejects(fetch(`http://127.0.0.1:${managerPort}/api/health`, { signal: AbortSignal.timeout(500) }));
  assert.equal((await (await fetch(`http://127.0.0.1:${playerPort}/api/health`)).json()).service, 'gugak-player-host');

  const on = await update({ managerEnabled: true, playerEnabled: true, lanEnabled: false, autoStartEnabled: false });
  assert.equal(on.status, 200, await on.text());
  assert.equal((await (await fetch(`http://127.0.0.1:${managerPort}/api/health`)).json()).service, 'gugak-signage');
  assert.equal((await (await fetch(`${base}/api/local-settings`, { headers })).json()).preferences.managerEnabled, true);
  const lanOn = await update({ managerEnabled: true, playerEnabled: true, lanEnabled: true, autoStartEnabled: false });
  assert.equal(lanOn.status, 200, await lanOn.text());
  await waitFor(async () => {
    const health = await fetchHttpsHealth(`https://127.0.0.1:${managerPort}/api/health`, caFile);
    return health.status === 200 && health.value.service === 'gugak-signage';
  }, 10000, 'TLS Manager health after LAN enable');
  const lanOff = await update({ managerEnabled: true, playerEnabled: true, lanEnabled: false, autoStartEnabled: false });
  assert.equal(lanOff.status, 200, await lanOff.text());
  assert.equal((await (await fetch(`http://127.0.0.1:${managerPort}/api/health`)).json()).service, 'gugak-signage');
  await stopWatchdog();
  assert.equal(child.exitCode, 0, `watchdog did not shut down cleanly: ${stderr}`);

  const verifyDb = openDatabase(dbPath);
  assert.equal(verifyAdminPassword(verifyDb, adminPassword), true, 'Manager credentials survive runtime role changes');
  assert.equal(verifyDb.prepare('SELECT name FROM contents WHERE id=?').get('retained-content').name, 'Preserved field-test image');
  verifyDb.close();
  assert.deepEqual(readScreenTargetAssignment(dataDir), {
    deviceId: 'retained-player',
    screenTargets: [{ displayId: 'display-retained', nativeMonitorId: 'MONITOR\\RETAINED-1' }],
  });
  assert.deepEqual(fs.readFileSync(path.join(dataDir, 'control', 'player-token.dpapi')), retainedPlayerToken);
  assert.deepEqual(fs.readFileSync(path.join(dataDir, 'control', 'player-identity.dpapi')), retainedPlayerIdentity);
  assert.equal(fs.readFileSync(autostartStateFile, 'utf8'), 'false', 'saved autostart OFF corrects an externally re-enabled owned task at startup');
  assert.match(fs.readFileSync(autostartCallLog, 'utf8'), /status[\r\n]+disable/u);
});

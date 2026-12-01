// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { retirePreviousManagerProcess } from './ops/watchdog-runtime-manager.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');
const expectedIdentity = {
  nodePath: 'C:\\Program Files\\nodejs\\node.exe',
  serverPath: 'C:\\GugakSignage\\dist\\server.js',
};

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

function processIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test('retirement reports absent when the recorded Manager PID is not running', async () => {
  const result = await retirePreviousManagerProcess({
    previousPid: 4242,
    expected: expectedIdentity,
    isAlive: () => false,
    readProcessInfo: async () => { throw new Error('must not inspect a dead PID'); },
    stopProcess: async () => { throw new Error('must not stop a dead PID'); },
  });
  assert.deepEqual(result, { pid: 4242, outcome: 'absent' });
});

test('retirement stops a verified owned Manager and confirms termination', async () => {
  const stopped = [];
  let alive = true;
  const result = await retirePreviousManagerProcess({
    previousPid: 4242,
    expected: expectedIdentity,
    isAlive: () => alive,
    readProcessInfo: async () => ({
      executablePath: expectedIdentity.nodePath,
      commandLine: `"${expectedIdentity.nodePath}" "${expectedIdentity.serverPath}"`,
    }),
    stopProcess: async (child) => {
      stopped.push(child);
      alive = false;
    },
  });
  assert.deepEqual(result, { pid: 4242, outcome: 'terminated' });
  assert.deepEqual(stopped, [{
    pid: 4242,
    adopted: true,
    __managerIdentityExpectation: expectedIdentity,
  }]);
});

test('retirement accepts the running node binary when the recorded nodePath is stale', async () => {
  // A legacy install.json can record an old node path while the watchdog that
  // spawned the Manager is the one currently executing.
  const runningNodePath = 'C:\\Program Files\\nodejs\\node.exe';
  const stopped = [];
  const result = await retirePreviousManagerProcess({
    previousPid: 4242,
    expected: { nodePath: 'C:\\Old\\node.exe', nodePaths: ['C:\\Old\\node.exe', runningNodePath], serverPath: expectedIdentity.serverPath },
    isAlive: () => stopped.length === 0,
    readProcessInfo: async () => ({
      executablePath: runningNodePath,
      commandLine: `"${runningNodePath}" "${expectedIdentity.serverPath}"`,
    }),
    stopProcess: async (child) => { stopped.push(child); },
  });
  assert.equal(result.outcome, 'terminated');
  assert.deepEqual(stopped[0].__managerIdentityExpectation,
    { nodePath: runningNodePath, serverPath: expectedIdentity.serverPath });
});

test('retirement fails closed when no expected identity paths are supplied', async () => {
  await assert.rejects(retirePreviousManagerProcess({
    previousPid: 4242,
    expected: { serverPath: expectedIdentity.serverPath },
    isAlive: () => true,
    readProcessInfo: async () => ({}),
  }), (error) => {
    assert.equal(error.code, 'MANAGER_RETIREMENT_UNCERTAIN');
    return true;
  });
});

test('retirement fails closed when ownership cannot be verified', async () => {
  let attempts = 0;
  await assert.rejects(retirePreviousManagerProcess({
    previousPid: 4242,
    expected: expectedIdentity,
    isAlive: () => true,
    readProcessInfo: async () => { attempts += 1; throw new Error('Access denied'); },
    readRetryDelayMs: 1,
  }), (error) => {
    assert.equal(error.code, 'MANAGER_RETIREMENT_UNCERTAIN');
    assert.equal(error.pid, 4242);
    return true;
  });
  assert.equal(attempts, 2, 'a transient read failure is retried before failing closed');
});

test('retirement recovers from a transient process query failure', async () => {
  let reads = 0;
  let alive = true;
  const result = await retirePreviousManagerProcess({
    previousPid: 4242,
    expected: expectedIdentity,
    isAlive: () => alive,
    readProcessInfo: async () => {
      reads += 1;
      if (reads === 1) throw new Error('powershell query timed out');
      return {
        executablePath: expectedIdentity.nodePath,
        commandLine: `"${expectedIdentity.nodePath}" "${expectedIdentity.serverPath}"`,
      };
    },
    stopProcess: async () => { alive = false; },
    readRetryDelayMs: 1,
  });
  assert.equal(result.outcome, 'terminated');
  assert.equal(reads, 2);
});

test('retirement fails closed when the owned Manager cannot be stopped', async () => {
  await assert.rejects(retirePreviousManagerProcess({
    previousPid: 4242,
    expected: expectedIdentity,
    isAlive: () => true,
    readProcessInfo: async () => ({
      executablePath: expectedIdentity.nodePath,
      commandLine: `"${expectedIdentity.nodePath}" "${expectedIdentity.serverPath}"`,
    }),
    stopProcess: async () => { throw new Error('taskkill failed for PID 4242'); },
  }), (error) => {
    assert.equal(error.code, 'MANAGER_RETIREMENT_UNCERTAIN');
    return true;
  });
});

test('retirement fails closed when the owned Manager survives the stop', async () => {
  await assert.rejects(retirePreviousManagerProcess({
    previousPid: 4242,
    expected: expectedIdentity,
    isAlive: () => true,
    readProcessInfo: async () => ({
      executablePath: expectedIdentity.nodePath,
      commandLine: `"${expectedIdentity.nodePath}" "${expectedIdentity.serverPath}"`,
    }),
    stopProcess: async () => {},
    terminationTimeoutMs: 0,
    sleep: async () => {},
  }), (error) => {
    assert.equal(error.code, 'MANAGER_RETIREMENT_UNCERTAIN');
    return true;
  });
});

const HEALTHY_MANAGER_SOURCE = `import http from 'node:http';
const server = http.createServer((req, res) => {
  if (req.url === '/api/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, service: 'gugak-signage' })); return; }
  res.writeHead(404); res.end();
});
server.listen(Number(process.env.PORT), '127.0.0.1');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`;

async function createInstallFixture(t, { marker = false, previousManager = 'owned' } = {}) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-manager-retirement-'));
  const installDir = path.join(tempRoot, 'install');
  const dataDir = path.join(installDir, 'data');
  const managerPort = await reservePort();
  const playerPort = await reservePort();
  const settingsPort = await reservePort();
  fs.mkdirSync(path.join(installDir, 'ops'), { recursive: true });
  fs.mkdirSync(path.join(installDir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(installDir, 'poc', 'packages'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'control'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'installer', 'ops'), path.join(installDir, 'ops'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'dist'), path.join(installDir, 'dist'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'poc', 'packages', 'engine'), path.join(installDir, 'poc', 'packages', 'engine'), { recursive: true });
  fs.symlinkSync(path.join(repoRoot, 'node_modules'), path.join(installDir, 'node_modules'), 'junction');
  // The feature fixture is not a full install: never touch the host's real
  // scheduled task, and serve the two runtime children from small stubs.
  fs.writeFileSync(path.join(installDir, 'ops', 'runtime-autostart.ps1'), [
    '[CmdletBinding()]',
    'param([ValidateSet("status","enable","disable")][string]$Action="status",[string]$InstallDir="")',
    '$enabled = $Action -ne "disable"',
    '$result = [ordered]@{ applied = $true; effectiveEnabled = $enabled }',
    '$result | ConvertTo-Json -Compress',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(installDir, 'dist', 'server.js'), HEALTHY_MANAGER_SOURCE, 'utf8');
  fs.writeFileSync(path.join(installDir, 'dist', 'player-host-main.js'), `
    import http from 'node:http';
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, service: 'gugak-player-host' })); return; }
      res.writeHead(404); res.end();
    });
    server.listen(Number(process.env.GUGAK_PLAYER_HOST_PORT), '127.0.0.1');
    process.on('SIGTERM', () => server.close(() => process.exit(0)));
  `, 'utf8');
  const envFile = path.join(dataDir, '.env');
  fs.writeFileSync(envFile, [
    `DATA_DIR=${dataDir}`,
    'ADMIN_PASSWORD=Manager-Retirement-Admin-Password-8397',
    'SESSION_SECRET=manager-retirement-session-secret-must-be-at-least-32-chars',
    'SEED_SAMPLES=false',
    '',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(installDir, 'install.json'), JSON.stringify({
    schemaVersion: 2,
    product: 'GugakSignage',
    ownershipMarker: 'GugakSignage installer',
    role: 'integrated',
    mode: 'standalone',
    runtimeSettingsVersion: 1,
    installDir,
    dataDir,
    envFile,
    logDir: path.join(dataDir, 'logs'),
    port: managerPort,
    playerHostPort: playerPort,
    localSettingsPort: settingsPort,
    debugPort: 0,
    nodePath: process.execPath,
    browserPath: process.execPath,
    profileDir: path.join(dataDir, 'profile'),
    taskName: 'GugakSignage-Manager-Retirement-Test',
    autoStartRegistered: false,
    playerAutoStart: false,
    playerUrl: `http://127.0.0.1:${playerPort}/player/`,
    adminAutoOpen: { enabled: false },
    watchdog: { healthIntervalMs: 100, browserCheckIntervalMs: 250 },
  }, null, 2), 'utf8');
  const preferencesFile = path.join(dataDir, 'control', 'runtime-preferences.json');
  fs.writeFileSync(preferencesFile, JSON.stringify({
    version: 1, managerEnabled: false, playerEnabled: true, lanEnabled: false, autoStartEnabled: false,
  }) + '\n', 'utf8');
  if (marker) fs.writeFileSync(preferencesFile + '.transition-pending', 'pending\n', 'utf8');

  const children = [new Set()];
  const track = (child) => { children[0].add(child); return child; };
  let previousManagerPid = null;
  if (previousManager !== 'none') {
    // 'owned'     - the Manager this install actually spawns (must be retired).
    // 'ambiguous' - a node process that matches no owned Manager identity.
    const script = previousManager === 'owned'
      ? path.join(installDir, 'dist', 'server.js')
      : path.join(tempRoot, 'unrelated.js');
    if (previousManager !== 'owned') fs.writeFileSync(script, 'setInterval(() => {}, 1000);\n', 'utf8');
    const child = spawn(process.execPath, [script], {
      cwd: installDir,
      env: { ...process.env, PORT: String(managerPort), HOST: '127.0.0.1', DATA_DIR: dataDir, GUGAK_ROLE: 'all', GUGAK_MODE: 'standalone' },
      windowsHide: true,
      stdio: 'ignore',
    });
    track(child);
    previousManagerPid = child.pid;
    if (previousManager === 'owned') {
      await waitFor(async () => {
        const response = await fetch(`http://127.0.0.1:${managerPort}/api/health`);
        return response.ok;
      }, 10000, 'previous Manager health');
    } else {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    fs.writeFileSync(path.join(dataDir, 'logs', 'watchdog-state.json'), JSON.stringify({
      schemaVersion: 2,
      watchdogPid: 1,
      serverPid: previousManagerPid,
      serverState: 'running',
      serverStartedAt: new Date(Date.now() - 60000).toISOString(),
    }, null, 2), 'utf8');
  }

  let stderr = '';
  const watchdog = track(spawn(process.execPath, [path.join(installDir, 'ops', 'watchdog.mjs')], {
    cwd: installDir, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
  }));
  watchdog.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  t.after(async () => {
    if (watchdog.exitCode === null) {
      try { fs.writeFileSync(path.join(dataDir, 'control', 'stop.request'), 'test\n', 'utf8'); } catch {}
      await Promise.race([
        new Promise((resolve) => watchdog.once('exit', resolve)),
        new Promise((resolve) => setTimeout(resolve, 8000)),
      ]);
    }
    for (const child of children[0]) {
      try { child.kill(); } catch {}
    }
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const diagnostics = () => {
    const logPath = path.join(dataDir, 'logs', 'watchdog.log');
    const log = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').slice(-4000) : 'no watchdog log';
    return `watchdog exit ${watchdog.exitCode}; ${stderr.trim() || 'no stderr'}; log=${log}`;
  };
  await waitFor(async () => (await fetch(`http://127.0.0.1:${settingsPort}/api/health`)).ok, 40000, diagnostics);
  return {
    installDir, dataDir, managerPort, playerPort, settingsPort, preferencesFile,
    previousManagerPid, watchdog, diagnostics,
    watchdogLog: () => fs.readFileSync(path.join(dataDir, 'logs', 'watchdog.log'), 'utf8'),
    watchdogState: () => JSON.parse(fs.readFileSync(path.join(dataDir, 'logs', 'watchdog-state.json'), 'utf8')),
  };
}

test('fail-closed: an ambiguous node process blocks Player startup and keeps settings locked', async (t) => {
  const fixture = await createInstallFixture(t, { previousManager: 'ambiguous' });
  await waitFor(() => fixture.watchdogLog().includes('previously owned Manager could not be proven stopped'), 40000, fixture.diagnostics);
  assert.equal(processIsAlive(fixture.previousManagerPid), true,
    'an ambiguous process must never be terminated on a guess');
  assert.match(fixture.watchdogLog(), /Player startup is blocked until reconciliation succeeds/u);
  assert.equal(fs.existsSync(fixture.preferencesFile + '.transition-pending'), true,
    'the transition marker keeps local settings locked until reconciliation succeeds');
  await assert.rejects(fetch(`http://127.0.0.1:${fixture.playerPort}/api/health`, { signal: AbortSignal.timeout(500) }),
    'Player Host must not start beside a Manager that may still be running');
  await waitFor(() => fixture.watchdogState().managerRetirementUncertain === true, 10000,
    () => `retirement uncertainty must be persisted; ${fixture.diagnostics()}`);
  const state = fixture.watchdogState();
  assert.equal(state.managerRetirementUncertain, true);
  assert.equal(state.serverPid, null, 'the unverified process must never be adopted as the active Manager');
  assert.doesNotMatch(fixture.watchdogLog(), /existing server adopted/u);
});

test('startup never adopts or keeps a previous owned Manager when the saved preference disables it', async (t) => {
  const fixture = await createInstallFixture(t, { previousManager: 'owned' });
  assert.notEqual(fixture.previousManagerPid, null);
  await waitFor(() => !processIsAlive(fixture.previousManagerPid), 40000, () => `previous Manager must be retired; ${fixture.diagnostics()}`);
  await assert.rejects(fetch(`http://127.0.0.1:${fixture.managerPort}/api/health`, { signal: AbortSignal.timeout(500) }),
    'a disabled Manager must not keep answering health checks');
  assert.equal((await (await fetch(`http://127.0.0.1:${fixture.playerPort}/api/health`)).json()).service, 'gugak-player-host',
    'Player Host still starts in Player-only mode');
  await waitFor(() => fixture.watchdogState().previousManagerRetirement?.outcome === 'terminated', 10000,
    () => `retirement must be persisted; ${fixture.diagnostics()}`);
  const state = fixture.watchdogState();
  assert.equal(state.serverPid, null);
  assert.equal(state.serverState, 'stopped');
  assert.equal(state.managerRetirementUncertain, false);
  assert.equal(state.previousManagerRetirement.outcome, 'terminated');
  const log = fixture.watchdogLog();
  assert.match(log, /previously owned Manager stopped because the saved preference disables Manager/u);
  assert.doesNotMatch(log, /existing server adopted/u, 'a disabled Manager must never be adopted as active');
});

test('transition-marker reconciliation retires a previous owned Manager before starting Player', async (t) => {
  const fixture = await createInstallFixture(t, { marker: true, previousManager: 'owned' });
  await waitFor(() => !processIsAlive(fixture.previousManagerPid), 40000, () => `previous Manager must be retired during reconcile; ${fixture.diagnostics()}`);
  await assert.rejects(fetch(`http://127.0.0.1:${fixture.managerPort}/api/health`, { signal: AbortSignal.timeout(500) }));
  assert.equal((await (await fetch(`http://127.0.0.1:${fixture.playerPort}/api/health`)).json()).service, 'gugak-player-host');
  await waitFor(() => !fs.existsSync(fixture.preferencesFile + '.transition-pending'), 10000, 'transition marker settled');
  assert.equal(fs.existsSync(fixture.preferencesFile + '.transition-pending'), false, 'reconcile completed');
  const log = fixture.watchdogLog();
  assert.doesNotMatch(log, /existing server adopted/u);
  assert.match(log, /previously owned Manager stopped because the saved preference disables Manager/u);
});

test('retirement reports a non-node PID as replaced without terminating it', async () => {
  let stopped = false;
  const result = await retirePreviousManagerProcess({
    previousPid: 4242,
    expected: expectedIdentity,
    isAlive: () => true,
    readProcessInfo: async () => ({
      executablePath: 'C:\\Windows\\System32\\svchost.exe',
      commandLine: 'C:\\Windows\\System32\\svchost.exe -k netsvcs',
    }),
    stopProcess: async () => { stopped = true; },
  });
  assert.deepEqual(result, { pid: 4242, outcome: 'replaced' });
  assert.equal(stopped, false);
});

test('retirement reports an ambiguous node PID as uncertain instead of assuming it is dead', async () => {
  await assert.rejects(retirePreviousManagerProcess({
    previousPid: 4242,
    expected: expectedIdentity,
    isAlive: () => true,
    readProcessInfo: async () => ({
      executablePath: 'C:\\Program Files\\nodejs\\node.exe',
      commandLine: '"C:\\Program Files\\nodejs\\node.exe" "C:\\Other\\app.js"',
    }),
    stopProcess: async () => { throw new Error('must not stop an ambiguous process'); },
  }), (error) => {
    assert.equal(error.code, 'MANAGER_RETIREMENT_UNCERTAIN');
    assert.match(error.message, /ambiguous/u);
    return true;
  });
});

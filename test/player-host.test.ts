/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, request as httpRequest, type Server } from 'node:http';
import test from 'node:test';
import type { PlayerCredentialStore } from '../src/player-credentials.js';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { createPlayerHostApp } from '../src/player-host.js';

const token = 'a'.repeat(64);
const identityStore = { async getOrCreateHardwareId() { return 'stable-host-id'; } };

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function statusWithHeaders(url: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode ?? 0));
    });
    request.once('error', reject);
    request.end();
  });
}

function credentials(initial: string | null = null) {
  let value = initial;
  let retry: string | null = null;
  const store: PlayerCredentialStore = {
    async readToken() { return value; },
    async writeToken(next) { value = next; },
    async clear() { value = null; },
    async clearIfToken(expected) { if (value === expected) value = null; },
    async readRegistrationRetry() { return retry; },
    async writeRegistrationRetry(next) { retry = next; },
  };
  return { store, current: () => value, pending: () => retry };
}

test('registration keeps pending identity separate from active credentials until Manager commit', async (t) => {
  let managerAuthorization: string | null = null;
  let managerBody: Record<string, unknown> = {};
  let activeAtManagerRequest: string | null = null;
  let pendingAtManagerRequest: string | null = null;
  let manifestAuthorization: string | null = null;
  let releaseManager!: () => void;
  const managerGate = new Promise<void>((resolve) => { releaseManager = resolve; });
  let managerRequestSeen!: () => void;
  const managerRequest = new Promise<void>((resolve) => { managerRequestSeen = resolve; });
  const creds = credentials(token);
  const manager = createServer(async (req, res) => {
    if (req.url === '/api/player/manifest') {
      manifestAuthorization = req.headers.authorization ?? null;
      res.setHeader('content-type', 'application/json');
      res.end('{}');
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    managerAuthorization = req.headers.authorization ?? null;
    assert.equal(req.url, '/api/player/register');
    managerBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    activeAtManagerRequest = creds.current();
    pendingAtManagerRequest = creds.pending();
    managerRequestSeen();
    await managerGate;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ token: managerBody.playerToken, device: { id: 'device-1' } }));
  });
  const managerUrl = await listen(manager);
  const host = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore });
  const hostServer = host.listen(0, '127.0.0.1');
  t.after(async () => { releaseManager(); await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));

  const registration = fetch(`${hostUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'GUGAK1', hardwareId: 'hardware-123', screen: { width: 1920, height: 1080 } }),
  });
  await managerRequest;
  assert.match(String(managerBody.playerToken), /^[a-f0-9]{64}$/);
  const identity = createHash('sha256').update('GUGAK1').digest('hex');
  assert.equal(activeAtManagerRequest, token);
  assert.equal(pendingAtManagerRequest, `${identity}.${managerBody.playerToken}`);
  assert.equal(creds.current(), token);
  assert.equal((await fetch(`${hostUrl}/api/player/manifest`)).status, 200);
  assert.equal(manifestAuthorization, `Bearer ${token}`);
  releaseManager();
  const response = await registration;
  const body = await response.json() as Record<string, unknown>;
  assert.equal(response.status, 200);
  assert.equal(creds.current(), managerBody.playerToken);
  assert.equal(managerAuthorization, null);
  assert.equal(managerBody.hardwareId, 'stable-host-id');
  assert.notEqual(managerBody.hardwareId, 'hardware-123');
  assert.equal(JSON.stringify(body).includes(token), false);
  assert.deepEqual(body.device, { id: 'device-1' });
});

test('registration reuses a token for the same pairing code and rotates it for another device', async (t) => {
  const playerTokens: string[] = [];
  const tokenHashesByDevice = new Map<string, string>();
  let managerRequests = 0;
  const manager = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      managerRequests += 1;
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { playerToken: string };
      playerTokens.push(body.playerToken);
      if (managerRequests === 1) { res.destroy(); return; }
      res.setHeader('content-type', 'application/json');
      const deviceId = `device-${playerTokens.length}`;
      tokenHashesByDevice.set(deviceId, createHash('sha256').update(body.playerToken).digest('hex'));
      res.end(JSON.stringify({ token: body.playerToken, device: { id: deviceId } }));
    });
  });
  const managerUrl = await listen(manager);
  const creds = credentials(token);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const register = async (code: string) => fetch(`${hostUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }),
  });

  const lostResponseStatus = await register('DEVICE-A').then((response) => response.status, () => 0);
  assert.ok(lostResponseStatus === 0 || lostResponseStatus === 502);
  const retryToken = playerTokens[0];
  assert.match(retryToken ?? '', /^[a-f0-9]{64}$/);
  assert.equal((await register('DEVICE-A')).status, 200);
  assert.equal(playerTokens[1], retryToken);
  assert.equal((await register('DEVICE-A')).status, 200);
  assert.equal(playerTokens[2], retryToken);
  assert.equal((await register('DEVICE-B')).status, 200);
  assert.notEqual(playerTokens[3], retryToken);
  assert.notEqual(tokenHashesByDevice.get('device-2'), tokenHashesByDevice.get('device-4'));
  assert.equal(creds.current(), playerTokens[3]);
});

test('simultaneous registration requests for one pairing code share one Manager commit', async (t) => {
  let managerRequests = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const manager = createServer(async (req, res) => {
    managerRequests += 1;
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    await gate;
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { playerToken: string };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ token: body.playerToken, device: { id: 'device-shared' } }));
  });
  const managerUrl = await listen(manager);
  const creds = credentials();
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { release(); await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const register = (windowId: string) => fetch(`${hostUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'SAME-CODE', displayWindow: windowId }),
  });
  const first = register('left');
  while (managerRequests === 0) await new Promise((resolve) => setTimeout(resolve, 1));
  const second = register('right');
  await new Promise((resolve) => setTimeout(resolve, 20));
  release();
  const responses = await Promise.all([first, second]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  assert.equal(managerRequests, 1);
  assert.match(creds.current() ?? '', /^[a-f0-9]{64}$/);
  for (const response of responses) assert.equal(JSON.stringify(await response.json()).includes('playerToken'), false);
});

test('an upstream stream failure does not prevent a later healthy Player Host request', async (t) => {
  let truncate = true;
  const manager = createServer((_req, res) => {
    if (truncate) {
      res.writeHead(200, { 'content-length': '20', 'content-type': 'application/octet-stream' });
      res.write('partial');
      setImmediate(() => res.destroy());
      return;
    }
    res.end('healthy');
  });
  const managerUrl = await listen(manager);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: credentials(token).store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  await assert.rejects(fetch(`${hostUrl}/media/video.mp4`).then((response) => response.arrayBuffer()));
  truncate = false;
  const healthy = await fetch(`${hostUrl}/media/video.mp4`);
  assert.equal(healthy.status, 200);
  assert.equal(await healthy.text(), 'healthy');
});

test('reports the Host OS monitor snapshot to the authenticated Manager after registration', async (t) => {
  const calls: Array<{ path: string; authorization: string; monitors?: unknown }> = [];
  const manager = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      calls.push({
        path: req.url ?? '',
        authorization: req.headers.authorization ?? '',
        ...(body ? { monitors: JSON.parse(body).monitors } : {}),
      });
      res.setHeader('content-type', 'application/json');
      res.end(req.url === '/api/player/register'
        ? JSON.stringify({ token, device: { id: 'device-1' } })
        : JSON.stringify({ ok: true }));
    });
  });
  const managerUrl = await listen(manager);
  const creds = credentials();
  const monitors = [{
    stableId: 'DISPLAY-REMOTE-1', bindingId: 'MONITOR\\REMOTE-1', deviceName: '\\\\.\\DISPLAY1', friendlyName: 'Remote monitor',
    bounds: { x: 0, y: 0, width: 1920, height: 1080 }, resolution: { width: 1920, height: 1080 },
    orientation: 'landscape', primary: true, attached: true,
  }];
  const hostServer = createPlayerHostApp({
    managerUrl,
    credentialStore: creds.store,
    identityStore,
    monitorProvider: async () => ({ supported: true, detectedAt: '2026-11-27T00:00:00.000Z', monitors }),
  }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const response = await fetch(`${hostUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'GUGAK1', hardwareId: 'spoofed-browser-id' }),
  });
  assert.equal(response.status, 200);
  // Post-registration reporting no longer blocks the pairing response (issue #72),
  // so the Manager sees the monitor report shortly after the renderer is unpaired.
  const reportDeadline = Date.now() + 2_000;
  while (!calls.some((call) => call.path === '/api/player/native-monitors')) {
    assert.ok(Date.now() < reportDeadline, 'background monitor report did not reach the Manager');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.deepEqual(calls.map((call) => call.path), ['/api/player/register', '/api/player/native-monitors']);
  assert.deepEqual(calls[1]?.monitors, monitors);
  assert.equal(calls[1]?.authorization, `Bearer ${token}`);
});

test('registration responds and refreshes screen targets while native monitor reporting is stalled', { timeout: 5_000 }, async (t) => {
  let monitorCompleted = false;
  let releaseMonitors!: () => void;
  const monitorsReleased = new Promise<void>((resolve) => { releaseMonitors = resolve; });
  let acceptedPlayerToken: string | null = null;
  const manager = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      if (req.url === '/api/player/screen-targets') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ deviceId: 'device-1', screenTargets: [{ displayId: 'display-1', nativeMonitorId: 'MONITOR\\REMOTE-1' }] }));
        return;
      }
      if (req.url !== '/api/player/register') { res.destroy(); return; }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { playerToken?: string };
      acceptedPlayerToken = body.playerToken ?? null;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ token: body.playerToken, device: { id: 'device-1' } }));
    });
  });
  const managerUrl = await listen(manager);
  const creds = credentials(token);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-player-host-stalled-report-'));
  const assignmentPath = path.join(dataDir, 'control', 'screen-targets.json');
  const hostServer = createPlayerHostApp({
    managerUrl,
    credentialStore: creds.store,
    identityStore,
    assignmentPath,
    monitorProvider: async () => {
      await monitorsReleased;
      monitorCompleted = true;
      return { supported: true, detectedAt: '2026-12-01T00:00:00.000Z', monitors: [] };
    },
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    releaseMonitors();
    await new Promise((resolve) => setTimeout(resolve, 25));
    await close(hostServer);
    await close(manager);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  // A pairing response must not wait for native monitor discovery or Manager
  // reporting (issue #72: the renderer stayed on the pairing screen while the
  // Manager had already accepted the registration).
  const stalled = new Promise<never>((_, reject) => {
    setTimeout(() => reject(new Error('pairing response stalled behind post-registration chores')), 2_000).unref();
  });
  const registration = fetch(`${hostUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'GUGAK1', hardwareId: 'browser-hardware-id' }),
  });
  const response = await Promise.race([registration, stalled]);
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.deepEqual(body.device, { id: 'device-1' });
  assert.match(acceptedPlayerToken ?? '', /^[a-f0-9]{64}$/);
  assert.equal(creds.current(), acceptedPlayerToken);
  assert.equal(JSON.stringify(body).includes(String(acceptedPlayerToken)), false);
  // The stalled monitor report must not block the screen-target refresh: the
  // assignment snapshot still lands while monitor reporting is pending.
  const assignmentDeadline = Date.now() + 2_000;
  while (!fs.existsSync(assignmentPath)) {
    assert.ok(Date.now() < assignmentDeadline, 'screen-target refresh did not run while monitor reporting was stalled');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(monitorCompleted, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(assignmentPath, 'utf8')), {
    deviceId: 'device-1',
    screenTargets: [{ displayId: 'display-1', nativeMonitorId: 'MONITOR\\REMOTE-1' }],
  });
  releaseMonitors();
});

test('reports connected monitor changes to the Manager after successful Player heartbeats', { timeout: 5_000 }, async (t) => {
  let now = 1_000_000;
  const reports: unknown[][] = [];
  const managerPaths: string[] = [];
  let monitorProviderReads = 0;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-player-host-monitor-refresh-'));
  const assignmentPath = path.join(dataDir, 'control', 'screen-targets.json');
  let targetRefreshes = 0;
  let firstTargetRefreshResolve!: () => void;
  const firstTargetRefresh = new Promise<void>((resolve) => { firstTargetRefreshResolve = resolve; });
  const reportWaiters = new Map<number, () => void>();
  let monitors = [{
    stableId: 'DISPLAY-REMOTE-1', bindingId: 'MONITOR\\REMOTE-1', deviceName: '\\\\.\\DISPLAY1', friendlyName: 'Remote monitor 1',
    bounds: { x: 0, y: 0, width: 1920, height: 1080 }, resolution: { width: 1920, height: 1080 },
    orientation: 'landscape', primary: true, attached: true,
  }];
  const waitForReports = (count: number) => reports.length >= count
    ? Promise.resolve()
    : new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error(`monitor report ${count} timeout: ${JSON.stringify({ reports, managerPaths, monitorProviderReads, now })}`)), 1_000);
      reportWaiters.set(count, () => { clearTimeout(timeout); resolve(); });
    });
  const manager = createServer((req, res) => {
    managerPaths.push(req.url ?? '');
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      assert.equal(req.headers.authorization, `Bearer ${token}`);
      if (req.url === '/api/player/heartbeat') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/player/native-monitors') {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { monitors: unknown[] };
        reports.push(body.monitors);
        for (const [count, resolve] of reportWaiters) {
          if (reports.length >= count) { reportWaiters.delete(count); resolve(); }
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/player/screen-targets') {
        targetRefreshes += 1;
        if (targetRefreshes === 1) firstTargetRefreshResolve();
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ deviceId: 'device-1', screenTargets: [] }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
  });
  const managerUrl = await listen(manager);
  const hostServer = createPlayerHostApp({
    managerUrl,
    credentialStore: credentials(token).store,
    identityStore,
    assignmentPath,
    now: () => now,
    monitorProvider: async () => { monitorProviderReads += 1; return { supported: true, detectedAt: new Date(now).toISOString(), monitors }; },
  }).listen(0, '127.0.0.1');
  t.after(async () => {
    await close(hostServer);
    await close(manager);
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const heartbeat = () => fetch(`${hostUrl}/api/player/heartbeat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: 'playing' }),
  });

  const firstReport = waitForReports(1);
  const firstHeartbeat = await heartbeat();
  assert.equal(firstHeartbeat.status, 200);
  await firstReport;
  await firstTargetRefresh;
  assert.equal((reports[0]?.[0] as { bindingId: string }).bindingId, 'MONITOR\\REMOTE-1');
  // The monitor report and the screen-target refresh are independent follow-ups,
  // so the report's internal throttle timestamp is assigned when its Manager PUT
  // response is drained. Let that settle before advancing the frozen test clock,
  // or the throttle would be stamped with the bumped clock value.
  await new Promise((resolve) => setTimeout(resolve, 25));

  now += 15_001;
  monitors = [{
    ...monitors[0]!,
    stableId: 'DISPLAY-REMOTE-2', bindingId: 'MONITOR\\REMOTE-2', friendlyName: 'Remote monitor 2',
  }];
  const changedReport = waitForReports(2);
  const secondHeartbeat = await heartbeat();
  assert.equal(secondHeartbeat.status, 200);
  await changedReport;
  assert.equal((reports[1]?.[0] as { bindingId: string }).bindingId, 'MONITOR\\REMOTE-2');
});

test('two LAN Player Hosts report monitors and receive only their assigned published screen', { timeout: 10_000 }, async (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-intranet-e2e-'));
  const config = loadConfig({
    rootDir: path.resolve(import.meta.dirname, '..'),
    dataDir: temp,
    dbPath: path.join(temp, 'manager.sqlite'),
    uploadDir: path.join(temp, 'uploads'),
    seedSamples: false,
    adminPassword: 'intranet-admin-test-password',
    sessionSecret: 'intranet-admin-test-session-secret',
    heartbeatOnlineMs: 60_000,
    role: 'manager',
    mode: 'lan',
  });
  fs.mkdirSync(config.uploadDir, { recursive: true });
  const db = openDatabase(config.dbPath);
  const now = new Date().toISOString();
  const addPlaylist = (playlistId: string, contentId: string, label: string) => {
    db.prepare(`INSERT INTO contents(id,name,kind,mime,stored_name,external_url,file_size,width,height,checksum,created_at)
      VALUES(?, ?, 'image', 'image/png', ?, NULL, 128, 1920, 1080, NULL, ?)`).run(contentId, `${label} poster`, `${contentId}.png`, now);
    db.prepare('INSERT INTO playlists(id,name,description,created_at,updated_at) VALUES(?,?,NULL,?,?)')
      .run(playlistId, `${label} playlist`, now, now);
    db.prepare(`INSERT INTO playlist_items(id,playlist_id,content_id,position,duration_seconds,fit_mode,
        fit_mode_override,transition_ms,enabled) VALUES(?,?,?,1,10,'contain','contain',300,1)`)
      .run(`item-${contentId}`, playlistId, contentId);
  };
  addPlaylist('playlist-player-a', 'content-player-a', 'Player A');
  addPlaylist('playlist-player-b', 'content-player-b', 'Player B');

  const managerServer = createServer(createApp(db, config));
  const managerUrl = await listen(managerServer);
  const hosts: Array<{ server: Server; url: string; assignmentPath: string; upstreamOrigins: string[] }> = [];
  t.after(async () => {
    await Promise.all(hosts.map(({ server }) => close(server)));
    await close(managerServer);
    db.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  let cookie = '';
  const managerCall = async (route: string, options: { method?: string; body?: unknown } = {}) => {
    const method = options.method ?? 'GET';
    const headers: Record<string, string> = {};
    if (cookie) headers.Cookie = cookie;
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method.toUpperCase())) headers['X-Gugak-Request'] = '1';
    const body = options.body === undefined ? undefined : JSON.stringify(options.body);
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(new URL(route, managerUrl), { method, headers, body });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null, headers: response.headers };
  };

  const login = await managerCall('/api/auth/login', { method: 'POST', body: { password: 'intranet-admin-test-password' } });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  cookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
  assert.match(cookie, /^signage_session=/);

  const createDevice = async (name: string, playlistId: string) => {
    const response = await managerCall('/api/devices', {
      method: 'POST',
      body: { name, orientation: 'landscape', width: 1920, height: 1080, playlistId },
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    return response.body.device as { id: string; pairingCode: string };
  };
  const deviceA = await createDevice('Remote Player A', 'playlist-player-a');
  const deviceB = await createDevice('Remote Player B', 'playlist-player-b');

  const startRemotePlayer = async (suffix: 'A' | 'B', device: { id: string; pairingCode: string }) => {
    const stableId = `MONITOR\\INTRANET-${suffix}`;
    const monitor = {
      stableId,
      bindingId: stableId,
      deviceName: `\\\\.\\DISPLAY${suffix === 'A' ? '1' : '2'}`,
      friendlyName: `Remote monitor ${suffix}`,
      bounds: { x: suffix === 'A' ? 0 : 1920, y: 0, width: 1920, height: 1080 },
      resolution: { width: 1920, height: 1080 },
      orientation: 'landscape' as const,
      primary: suffix === 'A',
      attached: true,
    };
    const creds = credentials();
    const assignmentPath = path.join(temp, `player-${suffix}`, 'control', 'screen-targets.json');
    const upstreamOrigins: string[] = [];
    const upstreamPaths: string[] = [];
    const hostApp = createPlayerHostApp({
      managerUrl,
      credentialStore: creds.store,
      identityStore: { async getOrCreateHardwareId() { return `intranet-hardware-${suffix}-0001`; } },
      monitorProvider: async () => ({ supported: true, detectedAt: new Date().toISOString(), monitors: [monitor] }),
      assignmentPath,
      fetchImpl: async (input, init) => {
        const target = new URL(String(input));
        assert.equal(target.origin, managerUrl, 'a Player Host must contact only its configured local Manager');
        upstreamOrigins.push(target.origin);
        const response = await fetch(target, init);
        // Record the path only after the request completed so waiters observe
        // settled Manager-side effects (for example the screen-target touch)
        // rather than a request that is merely in flight.
        upstreamPaths.push(target.pathname);
        return response;
      },
    });
    const server = hostApp.listen(0, '127.0.0.1');
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const url = `http://127.0.0.1:${address.port}`;
    const registration = await fetch(`${url}/api/player/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: device.pairingCode }),
    });
    assert.equal(registration.status, 200, await registration.clone().text());
    const registered = await registration.json() as { device: { id: string } };
    assert.equal(registered.device.id, device.id);
    hosts.push({ server, url, assignmentPath, upstreamOrigins });
    return { server, url, assignmentPath, monitor, upstreamOrigins, upstreamPaths };
  };

  const playerA = await startRemotePlayer('A', deviceA);
  const playerB = await startRemotePlayer('B', deviceB);
  // Registration follow-up chores (monitor report, screen-target refresh) now run
  // independently after the pairing response (issue #72). Let both reach the
  // Manager before simulating LAN-registered players, or a late screen-target
  // refresh would flip last_host_local back on.
  for (const player of [playerA, playerB]) {
    const deadline = Date.now() + 2_000;
    while (!player.upstreamPaths.includes('/api/player/native-monitors') ||
           !player.upstreamPaths.includes('/api/player/screen-targets')) {
      assert.ok(Date.now() < deadline, 'background registration follow-ups did not reach the Manager');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  db.prepare('UPDATE devices SET last_host_local = 0 WHERE id IN (?, ?)').run(deviceA.id, deviceB.id);

  const siteResponse = await managerCall('/api/sites', {
    method: 'POST', body: { name: 'Offline LAN integration', timezone: 'Asia/Seoul' },
  });
  assert.equal(siteResponse.status, 201, JSON.stringify(siteResponse.body));
  const siteId = siteResponse.body.site.id as string;
  const groupId = siteResponse.body.group.id as string;
  const configuration = await managerCall(`/api/groups/${groupId}/configuration`, {
    method: 'PUT',
    body: {
      displayCount: 2,
      width: 1920,
      height: 1080,
      orientation: 'landscape',
      rotation: 0,
      layoutType: 'row',
      columns: 2,
      rows: 1,
      gap: 0.01,
      deviceId: deviceA.id,
      playlistId: 'playlist-player-a',
      playbackMode: 'individual',
      dwellMs: 10_000,
      fitMode: 'contain',
      resetEpoch: true,
    },
  });
  assert.equal(configuration.status, 200, JSON.stringify(configuration.body));
  const displays = db.prepare('SELECT id FROM displays WHERE group_id = ? ORDER BY start_index, created_at, rowid').all(groupId) as Array<{ id: string }>;
  assert.equal(displays.length, 2);

  for (const assignment of [
    { displayId: displays[0]!.id, deviceId: deviceA.id, nativeMonitorId: playerA.monitor.bindingId, playlistId: 'playlist-player-a' },
    { displayId: displays[1]!.id, deviceId: deviceB.id, nativeMonitorId: playerB.monitor.bindingId, playlistId: 'playlist-player-b' },
  ]) {
    const response = await managerCall(`/api/displays/${assignment.displayId}`, {
      method: 'PUT',
      body: { deviceId: assignment.deviceId, nativeMonitorId: assignment.nativeMonitorId, playlistId: assignment.playlistId },
    });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  }

  const inventory = await managerCall(`/api/sites/${siteId}/monitor-inventory`);
  assert.equal(inventory.status, 200, JSON.stringify(inventory.body));
  for (const [device, expectedMonitor] of [[deviceA, playerA.monitor], [deviceB, playerB.monitor]] as const) {
    const entry = inventory.body.devices.find((item: any) => item.deviceId === device.id);
    assert.equal(entry?.localHost, false);
    assert.equal(entry?.monitorReport.reported, true);
    assert.deepEqual(entry.monitorReport.monitors.map((item: any) => item.bindingId), [expectedMonitor.bindingId]);
    assert.equal(entry.assignedDisplayCount, 1);
  }

  const published = await managerCall(`/api/groups/${groupId}/publish`, { method: 'POST' });
  assert.equal(published.status, 200, JSON.stringify(published.body));
  for (const [player, device, expectedDisplay, expectedPlaylist, expectedContent] of [
    [playerA, deviceA, displays[0]!.id, 'playlist-player-a', 'content-player-a'],
    [playerB, deviceB, displays[1]!.id, 'playlist-player-b', 'content-player-b'],
  ] as const) {
    const response = await fetch(`${player.url}/api/player/manifest`);
    assert.equal(response.status, 200);
    const manifest = (await response.json() as { manifest: { device: { id: string }; wall: { screens: Array<{ displayId: string; playlist: { id: string; items: Array<{ content: { id: string } }> } }> } } }).manifest;
    assert.equal(manifest.device.id, device.id);
    assert.equal(manifest.wall.screens.length, 1);
    assert.equal(manifest.wall.screens[0]?.displayId, expectedDisplay);
    assert.equal(manifest.wall.screens[0]?.playlist.id, expectedPlaylist);
    assert.equal(manifest.wall.screens[0]?.playlist.items[0]?.content.id, expectedContent);
    assert.deepEqual(JSON.parse(fs.readFileSync(player.assignmentPath, 'utf8')), {
      deviceId: device.id,
      screenTargets: [{ displayId: expectedDisplay, nativeMonitorId: player.monitor.bindingId }],
    });
    assert.ok(player.upstreamOrigins.length > 0);
    assert.ok(player.upstreamOrigins.every((origin) => origin === managerUrl));
  }
});

test('fetches and atomically persists Manager screen targets without exposing them to the Player renderer', async (t) => {
  const targets = [{ displayId: 'display-remote-1', nativeMonitorId: 'MONITOR\\REMOTE-1' }];
  let managerAvailable = true;
  let assignedTargets: typeof targets | [] = targets;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-player-host-targets-'));
  const assignmentPath = path.join(dataDir, 'control', 'screen-targets.json');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const manager = createServer((req, res) => {
    if (!managerAvailable) { res.statusCode = 503; res.end('{"error":"offline"}'); return; }
    assert.equal(req.headers.authorization, `Bearer ${token}`);
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/player/manifest') res.end(JSON.stringify({ manifest: { device: { id: 'device-remote-1' }, wall: { displays: [] } } }));
    else if (req.url === '/api/player/screen-targets') res.end(JSON.stringify({ deviceId: 'device-remote-1', screenTargets: assignedTargets }));
    else { res.statusCode = 404; res.end('{}'); }
  });
  const managerUrl = await listen(manager);
  const hostServer = createPlayerHostApp({
    managerUrl,
    credentialStore: credentials(token).store,
    identityStore,
    assignmentPath,
  }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));

  const response = await fetch(`${hostUrl}/api/player/manifest`);
  assert.equal(response.status, 200);
  const body = await response.json() as Record<string, unknown>;
  assert.deepEqual(body.manifest, { device: { id: 'device-remote-1' }, wall: { displays: [] } });
  assert.equal('screenTargets' in body, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(assignmentPath, 'utf8')), {
    deviceId: 'device-remote-1', screenTargets: targets,
  });
  assert.deepEqual(fs.readdirSync(path.dirname(assignmentPath)), ['screen-targets.json']);
  assignedTargets = [];
  assert.equal((await fetch(`${hostUrl}/api/player/manifest`)).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(assignmentPath, 'utf8')), {
    deviceId: 'device-remote-1', screenTargets: [],
  });
  managerAvailable = false;
  assert.equal((await fetch(`${hostUrl}/api/player/manifest`)).status, 503);
  assert.deepEqual(JSON.parse(fs.readFileSync(assignmentPath, 'utf8')), {
    deviceId: 'device-remote-1', screenTargets: [],
  });
});

test('failed registration preserves the previously stored credential', async (t) => {
  const manager = createServer((_req, res) => { res.statusCode = 409; res.end('{"error":"conflict"}'); });
  const managerUrl = await listen(manager);
  const creds = credentials(token);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  assert.equal((await fetch(`${hostUrl}/api/player/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 409);
  assert.equal(creds.current(), token);
});

test('does not consume a Manager pairing code when the credential cannot be persisted', async (t) => {
  let managerRequests = 0;
  const manager = createServer((_req, res) => { managerRequests += 1; res.end(JSON.stringify({ token, device: { id: 'device-1' } })); });
  const managerUrl = await listen(manager);
  const brokenStore: PlayerCredentialStore = {
    async readToken() { return null; },
    async writeToken() { throw new Error('DPAPI encryption failed'); },
    async clear() {},
  };
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: brokenStore, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));

  const response = await fetch(`${hostUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'GUGAK1' }),
  });
  assert.equal(response.status, 503);
  assert.equal(managerRequests, 0);
});

test('authenticated player routes load the token from the credential store and clear it on Manager 401', async (t) => {
  const seen: string[] = [];
  const manager = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ''}`);
    res.statusCode = 401;
    res.end('unauthorized');
  });
  const managerUrl = await listen(manager);
  const creds = credentials(token);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));

  for (const path of ['/api/player/manifest', '/api/player/heartbeat', '/api/player/time']) {
    const response = await fetch(`${hostUrl}${path}`, { method: path.endsWith('heartbeat') ? 'POST' : 'GET' });
    assert.equal(response.status, 401);
  }
  assert.equal(creds.current(), null);
  assert.ok(seen.every((entry) => entry.endsWith(`Bearer ${token}`)));
});

test('a delayed 401 cannot clear a replacement credential after re-pair', async (t) => {
  let releaseManifest!: () => void;
  const waiting = new Promise<void>((resolve) => { releaseManifest = resolve; });
  const creds = credentials(token);
  const manager = createServer(async (req, res) => {
    if (req.url === '/api/player/manifest') { await waiting; res.statusCode = 401; res.end('unauthorized'); return; }
    if (req.url === '/api/player/register') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { playerToken: string };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ token: body.playerToken, device: { id: 'replacement' } }));
      return;
    }
    res.end('{}');
  });
  const managerUrl = await listen(manager);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { releaseManifest(); await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address(); assert.ok(address && typeof address !== 'string'); resolve(`http://127.0.0.1:${address.port}`);
  }));
  const stale401 = fetch(`${hostUrl}/api/player/manifest`);
  while (creds.current() !== token) await new Promise((resolve) => setTimeout(resolve, 1));
  const registration = await fetch(`${hostUrl}/api/player/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'REPAIR' }) });
  assert.equal(registration.status, 200);
  const replacement = creds.current();
  assert.notEqual(replacement, token);
  releaseManifest();
  assert.equal((await stale401).status, 401);
  assert.equal(creds.current(), replacement);
});

test('a lost registration response preserves active credentials and retries pending identity after Host restart', async (t) => {
  const previousToken = 'b'.repeat(64);
  const state: { token: string | null; retry: string | null } = { token: previousToken, retry: null };
  const store = {
    async readToken() { return state.token; },
    async writeToken(value: string) { state.token = value; },
    async clear() { state.token = null; state.retry = null; },
    async readRegistrationRetry() { return state.retry; },
    async writeRegistrationRetry(value: string | null) { state.retry = value; },
    async clearIfToken(expected: string) { if (state.token === expected) state.token = null; },
  };
  const managerTokens: string[] = [];
  const manager = createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { code: string; playerToken: string };
    managerTokens.push(body.playerToken);
    if (managerTokens.length === 1) { res.destroy(); return; }
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ token: body.playerToken, device: { id: 'paired' } }));
  });
  const managerUrl = await listen(manager);
  const startHost = () => createPlayerHostApp({ managerUrl, credentialStore: store, identityStore }).listen(0, '127.0.0.1');
  let hostServer = startHost();
  const hostUrlFor = async (server: Server) => new Promise<string>((resolve) => server.once('listening', () => {
    const address = server.address(); assert.ok(address && typeof address !== 'string'); resolve(`http://127.0.0.1:${address.port}`);
  }));
  let hostUrl = await hostUrlFor(hostServer);
  t.after(async () => { await close(hostServer); await close(manager); });
  const request = (url: string) => fetch(`${url}/api/player/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'ONE-TIME-CODE' }) });
  const lost = await request(hostUrl).then((response) => response.status, () => 0);
  assert.ok(lost === 0 || lost === 502);
  const consumedToken = managerTokens[0];
  assert.match(consumedToken ?? '', /^[a-f0-9]{64}$/);
  const identity = createHash('sha256').update('ONE-TIME-CODE').digest('hex');
  assert.equal(state.token, previousToken);
  assert.equal(state.retry, `${identity}.${consumedToken}`);
  assert.equal(JSON.stringify(state).includes('ONE-TIME-CODE'), false);
  await close(hostServer);
  hostServer = startHost();
  hostUrl = await hostUrlFor(hostServer);
  assert.equal((await request(hostUrl)).status, 200);
  assert.equal(managerTokens[1], consumedToken);
  assert.equal(state.token, consumedToken);
});

test('requests without a stored token fail closed while config is unauthenticated and host-managed', async (t) => {
  const manager = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ route: req.url }));
  });
  const managerUrl = await listen(manager);
  const creds = credentials();
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));

  assert.equal((await fetch(`${hostUrl}/api/player/manifest`)).status, 401);
  const configResponse = await fetch(`${hostUrl}/api/player/config`);
  assert.deepEqual(await configResponse.json(), {
    route: '/api/player/config',
    hostManaged: true,
    adminDevicesUrl: `${managerUrl}/admin/#/devices`,
    sampleMode: false,
    sampleCode: null,
  });
});

test('keeps Player configuration host-managed when Manager is offline', async (t) => {
  const managerUrl = 'https://manager.example.test';
  const hostServer = createPlayerHostApp({
    managerUrl,
    credentialStore: credentials(token).store,
    identityStore,
    fetchImpl: async () => { throw new Error('Manager offline'); },
  }).listen(0, '127.0.0.1');
  t.after(() => close(hostServer));
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const response = await fetch(`${hostUrl}/api/player/config`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    hostManaged: true,
    adminDevicesUrl: 'https://manager.example.test/admin/#/devices',
    sampleMode: false,
    sampleCode: null,
  });
});

test('credential-store read failures return a bounded error without forwarding the request', async (t) => {
  let managerRequests = 0;
  const manager = createServer((_req, res) => { managerRequests += 1; res.end('{}'); });
  const managerUrl = await listen(manager);
  const brokenStore: PlayerCredentialStore = {
    async readToken() { throw new Error('DPAPI decryption failed'); },
    async writeToken() {},
    async clear() {},
  };
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: brokenStore, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));

  const response = await fetch(`${hostUrl}/api/player/manifest`, { signal: AbortSignal.timeout(1000) });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: 'Player credential storage is unavailable' });
  assert.equal(managerRequests, 0);
});

test('preserves the legacy public time endpoint through the Host proxy', async (t) => {
  let managerPath = '';
  const manager = createServer((req, res) => {
    managerPath = req.url ?? '';
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-type', 'application/json');
    res.end('{"serverTimeMs":1234}');
  });
  const managerUrl = await listen(manager);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: credentials().store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const response = await fetch(`${hostUrl}/api/time`);
  assert.equal(managerPath, '/api/time');
  assert.deepEqual(await response.json(), { serverTimeMs: 1234 });
  assert.equal(response.headers.get('cache-control'), 'no-store');
});

test('disconnect clears only the local credential store', async (t) => {
  let managerRequests = 0;
  const manager = createServer((_req, res) => { managerRequests += 1; res.end('{}'); });
  const managerUrl = await listen(manager);
  const creds = credentials(token);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const response = await fetch(`${hostUrl}/api/player/disconnect`, { method: 'POST' });
  assert.equal(response.status, 204);
  assert.equal(creds.current(), null);
  assert.equal(managerRequests, 0);
});

test('rejects untrusted Host and Origin headers', async (t) => {
  const manager = createServer((_req, res) => res.end('{}'));
  const managerUrl = await listen(manager);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: credentials(token).store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const port = new URL(hostUrl).port;
  assert.equal(await statusWithHeaders(`${hostUrl}/api/player/config`, { host: `evil.test:${port}` }), 403);
  assert.equal(await statusWithHeaders(`${hostUrl}/api/player/config`, { origin: 'https://evil.test' }), 403);
});

test('rejects encoded media traversal and forwards valid range requests with authorization', async (t) => {
  const managerRequests: Array<{ url: string; authorization?: string; range?: string }> = [];
  const manager = createServer((req, res) => {
    managerRequests.push({ url: req.url ?? '', authorization: req.headers.authorization, range: req.headers.range });
    res.statusCode = 206;
    res.setHeader('content-type', 'video/mp4');
    res.setHeader('content-range', 'bytes 2-4/8');
    res.setHeader('accept-ranges', 'bytes');
    res.end(Buffer.from([2, 3, 4]));
  });
  const managerUrl = await listen(manager);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: credentials(token).store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  assert.notEqual((await fetch(`${hostUrl}/media/%2e%2e/private`)).status, 206);
  assert.notEqual((await fetch(`${hostUrl}/media/%252e%252e/private`)).status, 206);
  assert.notEqual((await fetch(`${hostUrl}/media/%252525252e%252525252e/private`)).status, 206);
  const response = await fetch(`${hostUrl}/media/image/a%20b.bin?version=4`, { headers: { range: 'bytes=2-4' } });
  assert.equal(response.status, 206);
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [2, 3, 4]);
  assert.deepEqual(managerRequests, [{ url: '/media/image/a%20b.bin?version=4', authorization: `Bearer ${token}`, range: 'bytes=2-4' }]);
  assert.equal(response.headers.get('content-range'), 'bytes 2-4/8');
  assert.equal(response.headers.get('accept-ranges'), 'bytes');
});

test('requires HTTPS for non-loopback Manager URLs', async () => {
  assert.throws(() => createPlayerHostApp({ managerUrl: 'http://manager.example.test', credentialStore: credentials().store, identityStore }));
  assert.doesNotThrow(() => createPlayerHostApp({ managerUrl: 'http://[::1]:3000', credentialStore: credentials().store, identityStore }));
});

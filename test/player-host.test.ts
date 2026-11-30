/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer, request as httpRequest, type Server } from 'node:http';
import test from 'node:test';
import type { PlayerCredentialStore } from '../src/player-credentials.js';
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

interface CredentialState {
  token: string | null;
  pending: Map<string, string>;
  failActiveWrites: number;
}

function credentialsFrom(state: CredentialState) {
  const store: PlayerCredentialStore = {
    async readToken() { return state.token; },
    async writeToken(next) {
      if (state.failActiveWrites > 0) {
        state.failActiveWrites -= 1;
        throw new Error('DPAPI encryption failed');
      }
      state.token = next;
    },
    async clear() { state.token = null; },
    async readPendingRegistration(code: string) { return state.pending.get(code) ?? null; },
    async writePendingRegistration(code: string, pendingToken: string) { state.pending.set(code, pendingToken); },
    async clearPendingRegistration(code: string) { state.pending.delete(code); },
  };
  return { store, current: () => state.token, pending: state.pending };
}

function credentials(initial: string | null = null) {
  return credentialsFrom({ token: initial, pending: new Map(), failActiveWrites: 0 });
}

test('registration keeps the candidate token pending until Manager accepts it and never returns it to the renderer', async (t) => {
  let managerAuthorization: string | null = null;
  let managerBody: Record<string, unknown> = {};
  let activeDuringManagerRequest: string | null = null;
  let pendingDuringManagerRequest: string | null = null;
  const creds = credentials();
  const manager = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      managerAuthorization = req.headers.authorization ?? null;
      assert.equal(req.url, '/api/player/register');
      managerBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      activeDuringManagerRequest = creds.current();
      pendingDuringManagerRequest = creds.pending.get('GUGAK1') ?? null;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ token: managerBody.playerToken, device: { id: 'device-1' } }));
    });
  });
  const managerUrl = await listen(manager);
  const host = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore });
  const hostServer = host.listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));

  const response = await fetch(`${hostUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'GUGAK1', hardwareId: 'hardware-123', screen: { width: 1920, height: 1080 } }),
  });
  const body = await response.json() as Record<string, unknown>;
  assert.equal(response.status, 200);
  assert.equal(creds.current(), managerBody.playerToken);
  assert.equal(activeDuringManagerRequest, null);
  assert.equal(pendingDuringManagerRequest, managerBody.playerToken);
  assert.equal(creds.pending.has('GUGAK1'), false);
  assert.match(String(managerBody.playerToken), /^[a-f0-9]{64}$/);
  assert.equal(managerAuthorization, null);
  assert.equal(managerBody.hardwareId, 'stable-host-id');
  assert.notEqual(managerBody.hardwareId, 'hardware-123');
  assert.equal(JSON.stringify(body).includes(token), false);
  assert.deepEqual(body.device, { id: 'device-1' });
});

test('simultaneous registration requests for one pairing code share one Manager commit', async (t) => {
  let managerRequests = 0;
  let managerBody: Record<string, unknown> = {};
  let releaseManager!: () => void;
  const managerGate = new Promise<void>((resolve) => { releaseManager = resolve; });
  let markManagerRequest!: () => void;
  const managerReceived = new Promise<void>((resolve) => { markManagerRequest = resolve; });
  const acceptedToken = 'b'.repeat(64);
  const creds = credentials();
  const manager = createServer((req, res) => {
    managerRequests += 1;
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', async () => {
      managerBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      markManagerRequest();
      await managerGate;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ token: acceptedToken, device: { id: 'device-1' } }));
    });
  });
  const managerUrl = await listen(manager);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { releaseManager(); await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const register = () => fetch(`${hostUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'GUGAK1' }),
  });

  const first = register();
  await managerReceived;
  const second = register();
  await new Promise((resolve) => setTimeout(resolve, 25));
  releaseManager();
  const responses = await Promise.all([first, second]);
  assert.deepEqual(responses.map((response) => response.status), [200, 200]);
  assert.equal(managerRequests, 1);
  assert.equal(creds.current(), acceptedToken);
  assert.match(String(managerBody.playerToken), /^[a-f0-9]{64}$/);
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
  assert.deepEqual(calls.map((call) => call.path), ['/api/player/register', '/api/player/native-monitors']);
  assert.deepEqual(calls[1]?.monitors, monitors);
  assert.equal(calls[1]?.authorization, `Bearer ${token}`);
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
    else if (req.url === '/api/player/screen-targets') res.end(JSON.stringify({ deviceId: 'device-remote-1', logicalDisplayCount: 2, screenTargets: assignedTargets }));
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
    deviceId: 'device-remote-1', logicalDisplayCount: 2, screenTargets: targets,
  });
  assert.deepEqual(fs.readdirSync(path.dirname(assignmentPath)), ['screen-targets.json']);
  assignedTargets = [];
  assert.equal((await fetch(`${hostUrl}/api/player/manifest`)).status, 200);
  assert.deepEqual(JSON.parse(fs.readFileSync(assignmentPath, 'utf8')), {
    deviceId: 'device-remote-1', logicalDisplayCount: 2, screenTargets: [],
  });
  managerAvailable = false;
  assert.equal((await fetch(`${hostUrl}/api/player/manifest`)).status, 503);
  assert.deepEqual(JSON.parse(fs.readFileSync(assignmentPath, 'utf8')), {
    deviceId: 'device-remote-1', logicalDisplayCount: 2, screenTargets: [],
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

test('manifest and heartbeat do not present an unaccepted registration candidate to Manager', async (t) => {
  const acceptedToken = 'd'.repeat(64);
  const nonRegistrationCalls: string[] = [];
  let releaseRegistration!: () => void;
  const registrationGate = new Promise<void>((resolve) => { releaseRegistration = resolve; });
  let markManagerRequest!: () => void;
  const managerReceived = new Promise<void>((resolve) => { markManagerRequest = resolve; });
  const creds = credentials();
  const manager = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', async () => {
      if (req.url === '/api/player/register') {
        markManagerRequest();
        await registrationGate;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ token: acceptedToken, device: { id: 'device-1' } }));
        return;
      }
      nonRegistrationCalls.push(`${req.method} ${req.url}`);
      res.statusCode = 401;
      res.end('{"error":"unregistered"}');
    });
  });
  t.after(() => releaseRegistration());
  const managerUrl = await listen(manager);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));

  const registration = fetch(`${hostUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'GUGAK1' }),
  });
  await managerReceived;
  assert.equal(creds.current(), null);
  const pendingCandidate = creds.pending.get('GUGAK1');
  assert.match(String(pendingCandidate), /^[a-f0-9]{64}$/);
  const manifest = await fetch(`${hostUrl}/api/player/manifest`);
  const heartbeat = await fetch(`${hostUrl}/api/player/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(manifest.status, 401);
  assert.equal(heartbeat.status, 401);
  assert.equal(creds.current(), null);
  releaseRegistration();
  assert.equal((await registration).status, 200);
  assert.deepEqual(nonRegistrationCalls, []);
  assert.equal(creds.current(), acceptedToken);
});

test('a delayed 401 for the previous credential does not clear the newly accepted token', async (t) => {
  const previousToken = 'e'.repeat(64);
  const acceptedToken = 'f'.repeat(64);
  let releaseManifest!: () => void;
  const manifestGate = new Promise<void>((resolve) => { releaseManifest = resolve; });
  let markManifest!: () => void;
  const manifestReceived = new Promise<void>((resolve) => { markManifest = resolve; });
  const manager = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', async () => {
      if (req.url === '/api/player/manifest') {
        markManifest();
        await manifestGate;
        res.statusCode = 401;
        res.end('{"error":"expired"}');
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ token: acceptedToken, device: { id: 'device-1' } }));
    });
  });
  t.after(() => releaseManifest());
  const managerUrl = await listen(manager);
  const creds = credentials(previousToken);
  const hostServer = createPlayerHostApp({ managerUrl, credentialStore: creds.store, identityStore }).listen(0, '127.0.0.1');
  t.after(async () => { await close(hostServer); await close(manager); });
  const hostUrl = await new Promise<string>((resolve) => hostServer.once('listening', () => {
    const address = hostServer.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));

  const manifest = fetch(`${hostUrl}/api/player/manifest`);
  await manifestReceived;
  assert.equal(creds.current(), previousToken);
  const registration = await fetch(`${hostUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'GUGAK1' }),
  });
  assert.equal(registration.status, 200);
  assert.equal(creds.current(), acceptedToken);
  releaseManifest();
  assert.equal((await manifest).status, 401);
  assert.equal(creds.current(), acceptedToken);
});

test('preserves a pending code and token association across Host restart after a lost registration response', async (t) => {
  const shared: CredentialState = { token: null, pending: new Map(), failActiveWrites: 0 };
  const submittedTokens: string[] = [];
  let firstRequest = true;
  const manager = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      submittedTokens.push(String(body.playerToken));
      if (firstRequest) {
        firstRequest = false;
        res.destroy();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ token: submittedTokens[0], device: { id: 'device-1' } }));
    });
  });
  const managerUrl = await listen(manager);
  let firstHost: Server | undefined = createPlayerHostApp({ managerUrl, credentialStore: credentialsFrom(shared).store, identityStore }).listen(0, '127.0.0.1');
  let secondHost: Server | undefined;
  t.after(async () => {
    if (firstHost?.listening) await close(firstHost);
    if (secondHost?.listening) await close(secondHost);
    await close(manager);
  });
  const firstUrl = await new Promise<string>((resolve) => firstHost!.once('listening', () => {
    const address = firstHost!.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const first = await fetch(`${firstUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'GUGAK1' }),
  });
  assert.equal(first.status, 502);
  assert.equal(shared.token, null);
  const pendingToken = shared.pending.get('GUGAK1');
  assert.equal(pendingToken, submittedTokens[0]);
  await close(firstHost);
  firstHost = undefined;

  secondHost = createPlayerHostApp({ managerUrl, credentialStore: credentialsFrom(shared).store, identityStore }).listen(0, '127.0.0.1');
  const secondUrl = await new Promise<string>((resolve) => secondHost!.once('listening', () => {
    const address = secondHost!.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const retry = await fetch(`${secondUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'GUGAK1' }),
  });
  assert.equal(retry.status, 200);
  assert.equal(submittedTokens.length, 2);
  assert.equal(submittedTokens[1], submittedTokens[0]);
  assert.equal(shared.token, submittedTokens[0]);
  assert.equal(shared.pending.has('GUGAK1'), false);
});

test('retains the pending token when Manager accepts before active credential persistence succeeds', async (t) => {
  const shared: CredentialState = { token: null, pending: new Map(), failActiveWrites: 1 };
  const submittedTokens: string[] = [];
  const manager = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
      submittedTokens.push(String(body.playerToken));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ token: body.playerToken, device: { id: 'device-1' } }));
    });
  });
  const managerUrl = await listen(manager);
  let firstHost: Server | undefined = createPlayerHostApp({ managerUrl, credentialStore: credentialsFrom(shared).store, identityStore }).listen(0, '127.0.0.1');
  let secondHost: Server | undefined;
  t.after(async () => {
    if (firstHost?.listening) await close(firstHost);
    if (secondHost?.listening) await close(secondHost);
    await close(manager);
  });
  const firstUrl = await new Promise<string>((resolve) => firstHost!.once('listening', () => {
    const address = firstHost!.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const first = await fetch(`${firstUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'GUGAK1' }),
  });
  assert.equal(first.status, 503);
  assert.equal(shared.token, null);
  assert.equal(shared.pending.get('GUGAK1'), submittedTokens[0]);
  await close(firstHost);
  firstHost = undefined;

  secondHost = createPlayerHostApp({ managerUrl, credentialStore: credentialsFrom(shared).store, identityStore }).listen(0, '127.0.0.1');
  const secondUrl = await new Promise<string>((resolve) => secondHost!.once('listening', () => {
    const address = secondHost!.address();
    assert.ok(address && typeof address !== 'string');
    resolve(`http://127.0.0.1:${address.port}`);
  }));
  const retry = await fetch(`${secondUrl}/api/player/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: 'GUGAK1' }),
  });
  assert.equal(retry.status, 200);
  assert.equal(submittedTokens.length, 2);
  assert.equal(submittedTokens[1], submittedTokens[0]);
  assert.equal(shared.token, submittedTokens[0]);
  assert.equal(shared.pending.has('GUGAK1'), false);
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

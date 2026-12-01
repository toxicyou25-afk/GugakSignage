/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import test from 'node:test';

interface HttpResult {
  status: number;
  body: string;
}

interface RunningNode {
  child: ChildProcess;
  output: string;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

function requestText(url: URL, ca?: Buffer): Promise<HttpResult> {
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.get(url, ca ? { ca } : {}, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.once('end', () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    request.setTimeout(1_000, () => request.destroy(new Error('Loopback request timed out')));
    request.once('error', reject);
  });
}

function startNode(entryPoint: string, env: NodeJS.ProcessEnv): RunningNode {
  const child = spawn(process.execPath, ['--import', 'tsx', entryPoint], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const running = { child, output: '' };
  child.stdout?.on('data', (chunk: Buffer) => { running.output += chunk.toString('utf8'); });
  child.stderr?.on('data', (chunk: Buffer) => { running.output += chunk.toString('utf8'); });
  return running;
}

async function stopNode(running: RunningNode): Promise<void> {
  const { child } = running;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill();
  await Promise.race([
    new Promise<void>((resolve) => child.once('exit', () => resolve())),
    delay(3_000),
  ]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  }
}

async function waitForResponse(
  url: URL,
  running: RunningNode,
  ca?: Buffer,
): Promise<HttpResult> {
  const deadline = Date.now() + 10_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    if (running.child.exitCode !== null || running.child.signalCode !== null) {
      throw new Error('Service exited before becoming ready. Output: ' + running.output);
    }
    try {
      return await requestText(url, ca);
    } catch (error) {
      lastError = error;
      await delay(75);
    }
  }
  throw new Error('Service did not become ready: ' + String(lastError) + '\n' + running.output);
}

function baseChildEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_EXTRA_CA_CERTS;
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  delete env.NODE_OPTIONS;
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete env[name];
  }
  env.NO_PROXY = 'localhost,127.0.0.1';
  env.no_proxy = 'localhost,127.0.0.1';
  env.GUGAK_ENV_FILE = path.join(os.tmpdir(), 'gugaksignage-missing-test-env');
  return env;
}

for (const managerRole of ['manager', 'all'] as const) test(`${managerRole} LAN Manager serves HTTPS and Player Host trusts only the configured test CA`, {
  timeout: 30_000,
  skip: process.platform !== 'win32',
}, async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gugak-manager-player-tls-'));
  const children: RunningNode[] = [];
  t.after(async () => {
    for (const running of [...children].reverse()) await stopNode(running);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const pkiDirectory = path.join(tempRoot, 'pki');
  const certificateGenerator = path.join(import.meta.dirname, 'helpers', 'New-TestPki.ps1');
  const generated = spawnSync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', certificateGenerator, '-OutputDirectory', pkiDirectory,
  ], { encoding: 'utf8', timeout: 15_000, windowsHide: true });
  assert.equal(generated.error, undefined, generated.error?.message);
  assert.equal(generated.status, 0, generated.stderr || generated.stdout);

  const caPath = path.join(pkiDirectory, 'ca.pem');
  const certPath = path.join(pkiDirectory, 'manager.pem');
  const keyPath = path.join(pkiDirectory, 'manager-key.pem');
  const ca = fs.readFileSync(caPath);
  const managerPort = await freeLoopbackPort();
  const managerData = path.join(tempRoot, 'manager-data');
  const managerEnvironment = {
    ...baseChildEnvironment(),
    GUGAK_ROLE: managerRole,
    GUGAK_MODE: 'lan',
    HOST: '127.0.0.1',
    PORT: String(managerPort),
    DATA_DIR: managerData,
    DB_PATH: path.join(managerData, 'signage.sqlite'),
    UPLOAD_DIR: path.join(managerData, 'uploads'),
    ADMIN_PASSWORD: 'test-only-manager-password-9341',
    SESSION_SECRET: 'manager-player-tls-loopback-test-session-secret',
    SEED_SAMPLES: 'false',
    GUGAK_TLS_CERT_FILE: certPath,
    GUGAK_TLS_KEY_FILE: keyPath,
  };
  const manager = startNode('src/server.ts', managerEnvironment);
  children.push(manager);

  const managerUrl = new URL('https://127.0.0.1:' + managerPort + '/api/time');
  const managerResponse = await waitForResponse(managerUrl, manager, ca);
  assert.equal(managerResponse.status, 200, managerResponse.body);
  assert.equal(typeof JSON.parse(managerResponse.body).serverTimeMs, 'number');

  const untrustedPort = await freeLoopbackPort();
  const untrustedEnvironment = {
    ...baseChildEnvironment(),
    GUGAK_ROLE: 'player',
    GUGAK_MODE: 'lan',
    GUGAK_MANAGER_URL: managerUrl.origin,
    GUGAK_PLAYER_HOST_PORT: String(untrustedPort),
    DATA_DIR: path.join(tempRoot, 'untrusted-player-data'),
  };
  const untrustedPlayer = startNode('src/server.ts', untrustedEnvironment);
  children.push(untrustedPlayer);
  const untrustedBase = new URL('http://127.0.0.1:' + untrustedPort);
  const untrustedHealth = await waitForResponse(new URL('/api/health', untrustedBase), untrustedPlayer);
  assert.equal(untrustedHealth.status, 200, untrustedHealth.body);
  const rejectedUpstream = await requestText(new URL('/api/time', untrustedBase));
  assert.equal(rejectedUpstream.status, 502, rejectedUpstream.body);
  assert.deepEqual(JSON.parse(rejectedUpstream.body), { error: 'Manager request failed' });
  await stopNode(untrustedPlayer);

  const trustedPort = await freeLoopbackPort();
  const trustedEnvironment = {
    ...baseChildEnvironment(),
    GUGAK_ROLE: 'player',
    GUGAK_MODE: 'lan',
    GUGAK_MANAGER_URL: managerUrl.origin,
    GUGAK_PLAYER_HOST_PORT: String(trustedPort),
    DATA_DIR: path.join(tempRoot, 'trusted-player-data'),
    NODE_EXTRA_CA_CERTS: caPath,
  };
  const trustedPlayer = startNode('src/server.ts', trustedEnvironment);
  children.push(trustedPlayer);
  const trustedBase = new URL('http://127.0.0.1:' + trustedPort);
  const trustedHealth = await waitForResponse(new URL('/api/health', trustedBase), trustedPlayer);
  assert.equal(trustedHealth.status, 200, trustedHealth.body);
  const trustedUpstream = await requestText(new URL('/api/time', trustedBase));
  assert.equal(trustedUpstream.status, 200, trustedUpstream.body);
  assert.equal(typeof JSON.parse(trustedUpstream.body).serverTimeMs, 'number');
});


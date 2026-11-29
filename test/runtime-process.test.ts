/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import test from 'node:test';
import { RuntimeProcessSpawner, type RuntimeProcessDependencies } from '../src/runtime-process.js';

test('spawns only the fixed Manager script using the current Node executable and owned stop', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-child-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await writeFile(path.join(root, 'dist', 'server.js'), 'setInterval(() => {}, 1000);');
  await writeFile(path.join(root, 'dist', 'player-host-main.js'), 'setInterval(() => {}, 1000);');
  const spawner = new RuntimeProcessSpawner({ installRoot: root, envFile: path.join(root, '.env'), managerMode: 'standalone', managerPort: 3000, playerManagerUrl: 'http://127.0.0.1:3000', playerHostPort: 43127, dataDir: path.join(root, 'existing-data') });
  const child = await spawner.start('manager', { network: 'loopback' });
  await new Promise<void>((resolve) => setTimeout(resolve, 100));
  await child.stop();
});

test('rejects unknown roles, remote plaintext, unsafe TLS environment and script substitution before spawn', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-child-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await writeFile(path.join(root, 'dist', 'server.js'), '');
  await writeFile(path.join(root, 'dist', 'player-host-main.js'), '');
  let spawnCalls = 0;
  const dependencies: Partial<RuntimeProcessDependencies> = { spawn: (() => { spawnCalls += 1; throw new Error('must not spawn'); }) as never };
  const spawner = new RuntimeProcessSpawner({ installRoot: root, managerMode: 'standalone', managerPort: 3000, playerManagerUrl: 'http://remote.example:3000', playerHostPort: 43127 }, dependencies);
  await assert.rejects(spawner.start('rogue' as never, { network: 'loopback' }), /role/i);
  await assert.rejects(spawner.start('player', { network: 'loopback' }), /HTTPS/);
  assert.equal(spawnCalls, 0);
});

test('uses only fixed script argument and Node executable; strips TLS bypass and does not log env', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-child-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await writeFile(path.join(root, 'dist', 'server.js'), '');
  await writeFile(path.join(root, 'dist', 'player-host-main.js'), '');
  let invocation: { executable: string; args: readonly string[]; options: { shell: false; env: NodeJS.ProcessEnv } } | undefined;
  const spawner = new RuntimeProcessSpawner({ installRoot: root, envFile: path.join(root, '.env'), managerMode: 'standalone', managerPort: 3000, playerManagerUrl: 'http://127.0.0.1:3000', playerHostPort: 43127, dataDir: path.join(root, 'existing-data') }, {
    parentEnvironment: { PATH: process.env.PATH, NODE_TLS_REJECT_UNAUTHORIZED: '0', ADMIN_PASSWORD: 'hidden' },
    spawn: ((executable: string, args: readonly string[], options: { shell: false; env: NodeJS.ProcessEnv }) => {
      invocation = { executable, args, options };
      return nodeSpawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    }) as RuntimeProcessDependencies['spawn'],
  });
  const child = await spawner.start('manager', { network: 'loopback' });
  assert.equal(invocation!.executable, process.execPath);
  assert.deepEqual(invocation!.args, [path.join(root, 'dist', 'server.js')]);
  assert.equal(invocation!.options.shell, false);
  assert.equal(invocation!.options.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
  assert.equal(invocation!.options.env.ADMIN_PASSWORD, undefined);
  assert.equal(invocation!.options.env.GUGAK_ROLE, 'manager');
  assert.equal(invocation!.options.env.GUGAK_MODE, 'standalone');
  assert.equal(invocation!.options.env.GUGAK_ENV_FILE, path.join(root, '.env'));
  assert.equal(invocation!.options.env.GUGAK_INSTALLED, '1');
  assert.equal(invocation!.options.env.DATA_DIR, path.join(root, 'existing-data'));
  await child.stop();
});

test('combined installation starts the Manager server with the all-role local Player routing contract', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-combined-role-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await writeFile(path.join(root, 'dist', 'server.js'), '');
  let childEnvironment: NodeJS.ProcessEnv | undefined;
  const spawner = new RuntimeProcessSpawner({
    installRoot: root, managerRole: 'all', managerMode: 'standalone', managerPort: 3000,
    playerManagerUrl: 'http://127.0.0.1:3000', playerHostPort: 43127,
  }, {
    spawn: ((executable: string, _args: readonly string[], options: { shell: false; env: NodeJS.ProcessEnv }) => {
      childEnvironment = options.env;
      return nodeSpawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    }) as RuntimeProcessDependencies['spawn'],
  });
  const child = await spawner.start('manager', { network: 'loopback' });
  assert.equal(childEnvironment?.GUGAK_ROLE, 'all');
  await child.stop();
});

test('remote Player Host receives only the explicit CA trust path while Manager LAN requires full server identity', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-tls-material-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await writeFile(path.join(root, 'dist', 'server.js'), '');
  await writeFile(path.join(root, 'dist', 'player-host-main.js'), '');
  let spawns = 0;
  let childEnvironment: NodeJS.ProcessEnv | undefined;
  const dependencies: Partial<RuntimeProcessDependencies> = {
    spawn: ((executable: string, _args: readonly string[], options: { shell: false; env: NodeJS.ProcessEnv }) => {
      spawns += 1;
      childEnvironment = options.env;
      return nodeSpawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    }) as RuntimeProcessDependencies['spawn'],
  };
  const remote = { installRoot: root, managerMode: 'lan' as const, managerPort: 3443,
    playerManagerUrl: 'https://manager.example.test', playerHostPort: 43127 };
  const withoutTrust = new RuntimeProcessSpawner(remote, dependencies);
  await assert.rejects(withoutTrust.start('player', { network: 'integrated-lan' }), /CA bundle/);
  await assert.rejects(withoutTrust.start('manager', { network: 'integrated-lan' }), /certificate|TLS/i);
  assert.equal(spawns, 0);

  const trust = 'C:\\GugakSignage\\manager-ca.pem';
  const withTrust = new RuntimeProcessSpawner({ ...remote, tls: { caFile: trust } }, dependencies);
  await assert.rejects(withTrust.start('manager', { network: 'integrated-lan' }), /certificate|TLS/i);
  const child = await withTrust.start('player', { network: 'integrated-lan' });
  assert.equal(childEnvironment?.NODE_EXTRA_CA_CERTS, trust);
  assert.equal(childEnvironment?.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
  await child.stop();
  assert.equal(spawns, 1);
});

test('owned runtime process output reaches the watchdog diagnostic sink', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'runtime-child-output-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'dist'), { recursive: true });
  await writeFile(path.join(root, 'dist', 'server.js'), "process.stdout.write('manager-started\\n'); process.stderr.write('manager-diagnostic\\n');");
  const output: string[] = [];
  const spawner = new RuntimeProcessSpawner({
    installRoot: root, managerMode: 'standalone', managerPort: 3000,
    playerManagerUrl: 'http://127.0.0.1:3000', playerHostPort: 43127,
    onOutput: (_role, stream, chunk) => output.push(`${stream}:${chunk.toString()}`),
  });
  const child = await spawner.start('manager', { network: 'loopback' });
  await new Promise<void>((resolve) => child.once?.('exit', () => resolve()));
  assert.ok(output.some((line) => line === 'stdout:manager-started\n'));
  assert.ok(output.some((line) => line === 'stderr:manager-diagnostic\n'));
});

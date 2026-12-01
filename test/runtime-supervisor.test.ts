/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  RuntimeSupervisor,
  type OwnedChild,
  type RuntimeChildRole,
  type RuntimeSupervisorAdapters,
} from '../src/runtime-supervisor.js';

class FakeChild extends EventEmitter implements OwnedChild {
  readonly pid = 1234;
  stopped = false;
  exited = false;
  isAlive(): boolean { return !this.stopped && !this.exited; }
  async stop(): Promise<void> { this.stopped = true; }
  crash(): void { this.exited = true; this.emit('exit', 1); }
}

function harness(overrides: Partial<RuntimeSupervisorAdapters> = {}) {
  const children: Record<RuntimeChildRole, FakeChild[]> = { manager: [], player: [] };
  let settingsAlive = false;
  const settingsHits: string[] = [];
  const adapters: RuntimeSupervisorAdapters = {
    settings: {
      async start() { settingsAlive = true; },
      async probe() { if (!settingsAlive) throw new Error('settings stopped'); return 'settings-ok'; },
      async stop() { settingsAlive = false; },
    },
    spawn: {
      async start(role) { const child = new FakeChild(); children[role].push(child); return child; },
    },
    health: {
      async check(role, child) { return !child.stopped && !(child instanceof FakeChild && child.exited) && children[role].includes(child); },
    },
    tls: { async verify(configuration) { return Boolean(configuration.identity && configuration.trust); } },
    readinessTimeoutMs: 100,
    readinessIntervalMs: 5,
  };
  const merged = { ...adapters, ...overrides };
  return { supervisor: new RuntimeSupervisor(merged), children, settingsHits, adapters: merged, get settingsAlive() { return settingsAlive; } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

test('Manager can stop and start while independent settings endpoint stays functional', async (t) => {
  const h = harness();
  await h.supervisor.startSettings();
  t.after(() => h.supervisor.shutdown());
  assert.equal(await h.supervisor.probeSettings(), 'settings-ok');
  await h.supervisor.stop('manager');
  assert.equal(await h.supervisor.probeSettings(), 'settings-ok');
  await h.supervisor.start('manager');
  assert.equal(await h.supervisor.probeSettings(), 'settings-ok');
  assert.equal(h.children.manager.length, 1);
  assert.equal(h.settingsAlive, true);
});

test('Manager and Player Host are separate owned children with independent health state', async (t) => {
  const h = harness();
  await Promise.all([h.supervisor.start('manager'), h.supervisor.start('player')]);
  t.after(() => h.supervisor.shutdown());
  assert.equal((await h.supervisor.health('manager')).healthy, true);
  assert.equal((await h.supervisor.health('player')).healthy, true);
  await h.supervisor.stop('manager');
  assert.equal((await h.supervisor.health('manager')).state, 'stopped');
  assert.equal((await h.supervisor.health('player')).healthy, true);
  assert.equal(h.children.manager[0]?.stopped, true);
});

test('unexpected child exit is recovered through a new owned child handle', async (t) => {
  const h = harness();
  await h.supervisor.start('manager');
  t.after(() => h.supervisor.shutdown());
  h.children.manager[0]!.crash();
  await h.supervisor.whenIdle();
  assert.equal(h.children.manager.length, 2);
  assert.equal((await h.supervisor.health('manager')).healthy, true);
});

test('a LAN child restart preserves its verified TLS configuration', async (t) => {
  const starts: unknown[] = [];
  const children: FakeChild[] = [];
  const h = harness({
    spawn: { async start(_role, options) { starts.push(options); const child = new FakeChild(); children.push(child); return child; } },
    health: { async check(_role, child) { return !(child instanceof FakeChild && child.exited); } },
    tls: { async verify(configuration) { return Boolean(configuration.identity && configuration.trust); } },
  });
  t.after(() => h.supervisor.shutdown());
  const options = { network: 'integrated-lan' as const, tls: { identity: 'manager', trust: 'ca' } };
  await h.supervisor.start('manager', options);
  children[0]!.crash();
  await h.supervisor.whenIdle();
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1], options);
});

test('stop during an awaited recovery spawn stops the newly returned owned child', async (t) => {
  const recovery = deferred<OwnedChild>();
  const began = deferred<void>();
  const children: FakeChild[] = [];
  let calls = 0;
  let healthCalls = 0;
  const h = harness({ spawn: { async start() {
    calls += 1;
    if (calls === 1) { const child = new FakeChild(); children.push(child); return child; }
    began.resolve(); return recovery.promise;
  } }, health: { async check(_role, child) { healthCalls += 1; return healthCalls === 1 || (child instanceof FakeChild && !child.exited); } } });
  t.after(() => h.supervisor.shutdown());
  await h.supervisor.start('manager');
  children[0]!.crash();
  await began.promise;
  const stopping = h.supervisor.stop('manager');
  const recoveredChild = new FakeChild();
  recovery.resolve(recoveredChild);
  await stopping;
  await h.supervisor.whenIdle();
  assert.equal(recoveredChild.stopped, true);
  assert.equal((await h.supervisor.health('manager')).state, 'stopped');
});

test('shutdown during an awaited recovery spawn stops the newly returned owned child', async () => {
  const recovery = deferred<OwnedChild>();
  const began = deferred<void>();
  let calls = 0;
  let healthCalls = 0;
  const initial = new FakeChild();
  const h = harness({ spawn: { async start() {
    calls += 1;
    if (calls === 1) return initial;
    began.resolve(); return recovery.promise;
  } }, health: { async check(_role, child) { healthCalls += 1; return healthCalls === 1 || (child instanceof FakeChild && !child.exited); } } });
  await h.supervisor.start('manager');
  initial.crash();
  await began.promise;
  const shuttingDown = h.supervisor.shutdown();
  const recoveredChild = new FakeChild();
  recovery.resolve(recoveredChild);
  await shuttingDown;
  await h.supervisor.whenIdle();
  assert.equal(recoveredChild.stopped, true);
  assert.equal((await h.supervisor.health('manager')).state, 'stopped');
});

test('initial child is not running until readiness succeeds and unhealthy handle is cleaned up', async (t) => {
  const ready = deferred<boolean>();
  const child = new FakeChild();
  let healthCalls = 0;
  const h = harness({ spawn: { async start() { return child; } }, health: { async check() { healthCalls += 1; return ready.promise; } } });
  t.after(() => h.supervisor.shutdown());
  const starting = h.supervisor.start('manager');
  await new Promise<void>((resolve) => setImmediate(resolve));
  ready.resolve(false);
  await assert.rejects(starting, /readiness/);
  assert.equal(child.stopped, true);
  assert.equal((await h.supervisor.health('manager')).state, 'failed');
  assert.ok(healthCalls > 1, 'readiness polling continues until its bounded timeout');
});

test('thrown readiness check cleans up the spawned child', async (t) => {
  const child = new FakeChild();
  const h = harness({ spawn: { async start() { return child; } }, health: { async check() { throw new Error('probe failed'); } } });
  t.after(() => h.supervisor.shutdown());
  await assert.rejects(h.supervisor.start('manager'), /probe failed/);
  assert.equal(child.stopped, true);
  assert.equal((await h.supervisor.health('manager')).state, 'failed');
});

test('cleanup stop failure leaves the child tracked in failed uncertain state', async (t) => {
  const child = new FakeChild();
  child.stop = async () => { throw new Error('stop failed'); };
  const h = harness({ spawn: { async start() { return child; } }, health: { async check() { throw new Error('probe failed'); } } });
  t.after(() => h.supervisor.shutdown());
  await assert.rejects(h.supervisor.start('manager'), /cleanup failed; runtime state is uncertain/);
  const state = await h.supervisor.health('manager');
  assert.equal(state.state, 'failed');
  assert.match(String(state.lastError), /cleanup failed/);
});

test('failed start records failed transition and refuses integrated LAN without verified TLS trust', async (t) => {
  let spawnAttempts = 0;
  const h = harness({ spawn: { async start() { spawnAttempts += 1; throw new Error('spawn failed'); } } });
  t.after(() => h.supervisor.shutdown());
  await assert.rejects(h.supervisor.start('manager'), /spawn failed/);
  assert.equal((await h.supervisor.health('manager')).state, 'failed');
  await assert.rejects(h.supervisor.start('manager', { network: 'integrated-lan' }), /TLS identity\/trust verifier/);
  assert.equal(spawnAttempts, 1);
});

test('integrated LAN requires an injected verifier and rejects verifier failure before spawn', async (t) => {
  let spawnCalls = 0;
  let verifyCalls = 0;
  const h = harness({
    spawn: { async start() { spawnCalls += 1; return new FakeChild(); } },
    tls: { async verify() { verifyCalls += 1; return false; } },
  });
  t.after(() => h.supervisor.shutdown());
  await assert.rejects(h.supervisor.start('manager', { network: 'integrated-lan', tls: { identity: 'manager-cert', trust: 'site-ca' } }), /TLS identity\/trust verification failed/);
  assert.equal(verifyCalls, 1);
  assert.equal(spawnCalls, 0);
});

test('Player Host LAN connections do not require a local Manager certificate identity', async (t) => {
  let verifyCalls = 0;
  const h = harness({
    tls: { async verify() { verifyCalls += 1; return false; } },
  });
  t.after(() => h.supervisor.shutdown());
  await h.supervisor.start('player', { network: 'integrated-lan' });
  assert.equal(h.children.player.length, 1, 'Player Host process validates its configured HTTPS URL and CA bundle');
  assert.equal(verifyCalls, 0, 'local Manager identity validation only applies when starting Manager');
  assert.equal((await h.supervisor.health('player')).healthy, true);
});

test('runtime health snapshots expose only the owned child PID for watchdog status', async (t) => {
  const h = harness();
  t.after(() => h.supervisor.shutdown());
  await h.supervisor.start('manager');
  assert.equal((await h.supervisor.health('manager')).pid, 1234);
});

test('waits for a newly spawned Manager health endpoint instead of failing on the first connection refusal', async (t) => {
  let checks = 0;
  const h = harness({ health: { async check(_role, child) {
    checks += 1;
    return checks >= 3 && child instanceof FakeChild && !child.stopped;
  } } });
  t.after(() => h.supervisor.shutdown());
  await h.supervisor.start('manager');
  assert.equal(checks, 3);
  assert.equal((await h.supervisor.health('manager')).healthy, true);
});

test('does not accept a healthy port when the owned child exited before readiness', async (t) => {
  const child = new FakeChild();
  child.exited = true;
  const h = harness({ spawn: { async start() { return child; } }, health: { async check() { return true; } } });
  t.after(() => h.supervisor.shutdown());
  await assert.rejects(h.supervisor.start('manager'), /owned child exited before readiness/);
  assert.equal(child.stopped, true);
  assert.equal((await h.supervisor.health('manager')).state, 'failed');
});

test('a transient health miss does not permanently fail a live owned child', async (t) => {
  let healthy = true;
  const h = harness({ health: { async check() { return healthy; } } });
  t.after(() => h.supervisor.shutdown());
  await h.supervisor.start('manager');
  healthy = false;
  assert.equal((await h.supervisor.health('manager')).state, 'failed');
  healthy = true;
  const recovered = await h.supervisor.health('manager');
  assert.equal(recovered.state, 'running');
  assert.equal(recovered.healthy, true);
  assert.equal(recovered.lastError, undefined);
});

test('a child whose cleanup stop fails stays owned so a later stop reaches it', async (t) => {
  const child = new FakeChild();
  let stopCalls = 0;
  child.stop = async () => {
    stopCalls += 1;
    if (stopCalls === 1) throw new Error('stop failed');
    child.stopped = true;
  };
  const h = harness({ spawn: { async start() { return child; } }, health: { async check() { throw new Error('probe failed'); } } });
  t.after(() => h.supervisor.shutdown());
  await assert.rejects(h.supervisor.start('manager'), /cleanup failed; runtime state is uncertain/);
  await h.supervisor.stop('manager');
  assert.equal(stopCalls, 2, 'the retained child is stopped instead of becoming untracked');
  assert.equal(child.stopped, true);
  assert.equal((await h.supervisor.health('manager')).state, 'stopped');
});

test('a failed start cannot spawn a replacement while the previous child is unconfirmed', async (t) => {
  let spawns = 0;
  const child = new FakeChild();
  child.stop = async () => { throw new Error('stop failed'); };
  const h = harness({ spawn: { async start() { spawns += 1; return child; } }, health: { async check() { throw new Error('probe failed'); } } });
  t.after(() => h.supervisor.shutdown());
  await assert.rejects(h.supervisor.start('manager'), /cleanup failed; runtime state is uncertain/);
  await assert.rejects(h.supervisor.start('manager'), /stop failed/);
  assert.equal(spawns, 1, 'no second child is spawned while the first may still own the port');
});

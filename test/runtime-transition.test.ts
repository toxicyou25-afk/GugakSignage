/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  RuntimeTransitionAdapter,
  RuntimeTransitionError,
  type RuntimeTransitionCapabilities,
  type RuntimeTransitionState,
} from '../src/runtime-transition.js';

const off: RuntimeTransitionState = {
  managerEnabled: false, playerEnabled: false, lanEnabled: false, autoStartEnabled: false,
};
const allOn: RuntimeTransitionState = {
  managerEnabled: true, playerEnabled: true, lanEnabled: true, autoStartEnabled: true,
};

function harness(failures: Partial<Record<keyof RuntimeTransitionCapabilities, Error>> = {}) {
  const calls: string[] = [];
  const invoke = (name: keyof RuntimeTransitionCapabilities, detail = '') => async () => {
    calls.push(detail ? `${name}:${detail}` : name);
    if (failures[name]) throw failures[name];
  };
  const capabilities: RuntimeTransitionCapabilities = {
    startManager: async (network) => invoke('startManager', network)(), stopManager: invoke('stopManager'),
    startPlayer: async (network) => invoke('startPlayer', network)(), stopPlayer: invoke('stopPlayer'),
    setOwnedAutoStart: async (enabled) => invoke('setOwnedAutoStart', String(enabled))(),
  };
  return { adapter: new RuntimeTransitionAdapter(capabilities), calls };
}

test('starts the TLS Manager before a LAN-connected Player and applies owned autostart', async () => {
  const { adapter, calls } = harness();
  assert.deepEqual(await adapter.apply(off, allOn, { tlsIdentityAvailable: true }), allOn);
  assert.deepEqual(calls, ['startManager:integrated-lan', 'startPlayer:integrated-lan', 'setOwnedAutoStart:true']);
});

test('rebinds both owned services when LAN access is disabled while preserving roles', async () => {
  const { adapter, calls } = harness();
  const current = { managerEnabled: true, playerEnabled: true, lanEnabled: true, autoStartEnabled: true };
  const desired = { ...current, lanEnabled: false };
  await adapter.apply(current, desired, { tlsIdentityAvailable: true });
  assert.deepEqual(calls, ['stopPlayer', 'stopManager', 'startManager:loopback', 'startPlayer:loopback']);
});

test('reconnects an enabled Player Host when Manager is turned back on', async () => {
  const { adapter, calls } = harness();
  const current = { managerEnabled: false, playerEnabled: true, lanEnabled: false, autoStartEnabled: false };
  const desired = { ...current, managerEnabled: true };
  await adapter.apply(current, desired, { tlsIdentityAvailable: true });
  assert.deepEqual(calls, ['stopPlayer', 'startManager:loopback', 'startPlayer:loopback']);
});

test('allows Player-only remote connection intent without opening the Manager LAN listener', async () => {
  const { adapter, calls } = harness();
  const playerOnly = { ...off, playerEnabled: true, lanEnabled: true };
  assert.deepEqual(await adapter.apply(off, playerOnly, { tlsIdentityAvailable: false }), playerOnly);
  assert.deepEqual(calls, ['startPlayer:integrated-lan']);
});

test('rejects LAN listener activation without TLS identity before invoking capabilities', async () => {
  const { adapter, calls } = harness();
  await assert.rejects(adapter.apply(off, allOn, { tlsIdentityAvailable: false }), /TLS identity/);
  assert.deepEqual(calls, []);
});

test('reports partial failure without rollback or asserting effective state', async () => {
  const failure = new Error('LAN listener failed after manager start');
  const { adapter, calls } = harness({ startPlayer: failure });
  await assert.rejects(adapter.apply(off, allOn, { tlsIdentityAvailable: true }), (error: unknown) => {
    assert.ok(error instanceof RuntimeTransitionError);
    assert.equal(error.failure.cause, failure);
    assert.equal(error.failure.failedResource, 'player');
    assert.deepEqual(error.failure.completed, ['manager']);
    assert.deepEqual(error.failure.stateMayDiffer, ['manager', 'player', 'lan']);
    assert.equal('state' in error.failure, false);
    return true;
  });
  assert.deepEqual(calls, ['startManager:integrated-lan', 'startPlayer:integrated-lan']);
});

test('rejects a queued transition with stale current state after prior request succeeds', async () => {
  const { adapter, calls } = harness();
  const managerOn = { ...off, managerEnabled: true };
  const [first, second] = await Promise.allSettled([
    adapter.apply(off, managerOn, { tlsIdentityAvailable: true }),
    adapter.apply(off, off, { tlsIdentityAvailable: true }),
  ]);
  assert.deepEqual(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.match(String((second as PromiseRejectedResult).reason), /Stale runtime snapshot/);
  assert.deepEqual(calls, ['startManager:loopback']);
});

test('requires reconciliation after a partial failure rather than accepting old snapshot', async () => {
  const { adapter } = harness({ startPlayer: new Error('player start failed') });
  await assert.rejects(adapter.apply(off, { ...off, managerEnabled: true, playerEnabled: true }, { tlsIdentityAvailable: true }), RuntimeTransitionError);
  await assert.rejects(adapter.apply(off, off, { tlsIdentityAvailable: true }), /uncertain; reconcile/);
  const observed = { ...off, managerEnabled: true };
  adapter.reconcile(observed);
  await adapter.apply(observed, off, { tlsIdentityAvailable: true });
});

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPlayerCredentialStore, createPlayerIdentityStore } from '../src/player-credentials.js';

test('stores player tokens encrypted at rest and reads them across store instances', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-credentials-'));
  const filePath = path.join(directory, 'player-token');
  const token = '0123456789abcdef'.repeat(4);
  try {
    const firstStore = createPlayerCredentialStore({ filePath });
    assert.equal(await firstStore.readToken(), null);
    await firstStore.writeToken(token);

    const ciphertext = await readFile(filePath, 'utf8');
    assert.ok(ciphertext.length > 0);
    assert.notEqual(ciphertext, token);
    assert.equal(ciphertext.includes(token), false);
    assert.equal(await createPlayerCredentialStore({ filePath }).readToken(), token);

    await firstStore.clear();
    await assert.rejects(stat(filePath), { code: 'ENOENT' });
    assert.equal(await firstStore.readToken(), null);
    await firstStore.clear();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rotating a protected token replaces the prior ciphertext atomically', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-credentials-rotation-'));
  const filePath = path.join(directory, 'player-token');
  const firstToken = '0123456789abcdef'.repeat(4);
  const secondToken = 'fedcba9876543210'.repeat(4);
  try {
    const store = createPlayerCredentialStore({ filePath });
    await store.writeToken(firstToken);
    const firstCiphertext = await readFile(filePath, 'utf8');
    await store.writeToken(secondToken);
    const secondCiphertext = await readFile(filePath, 'utf8');
    assert.notEqual(secondCiphertext, firstCiphertext);
    assert.equal(secondCiphertext.includes(firstToken), false);
    assert.equal(secondCiphertext.includes(secondToken), false);
    assert.equal(await store.readToken(), secondToken);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('persists only protected registration retry identity and conditionally clears the matching token', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-credentials-retry-'));
  const filePath = path.join(directory, 'player-token');
  const token = '0123456789abcdef'.repeat(4);
  const retryIdentity = `${'a'.repeat(64)}.${token}`;
  try {
    const first = createPlayerCredentialStore({ filePath });
    await first.writeToken(token);
    await first.writeRegistrationRetry?.(retryIdentity);
    const ciphertext = await readFile(filePath, 'utf8');
    assert.equal(ciphertext.includes(token), false);
    assert.equal(ciphertext.includes(retryIdentity), false);
    const restarted = createPlayerCredentialStore({ filePath });
    assert.equal(await restarted.readRegistrationRetry?.(), retryIdentity);
    await restarted.writeToken('fedcba9876543210'.repeat(4));
    await restarted.clearIfToken?.(token);
    assert.equal(await restarted.readToken(), 'fedcba9876543210'.repeat(4));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('serializes concurrent active token and pending registration identity mutations', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-credentials-serial-'));
  const filePath = path.join(directory, 'player-token');
  const activeToken = '0123456789abcdef'.repeat(4);
  const pendingIdentity = `${'a'.repeat(64)}.${'fedcba9876543210'.repeat(4)}`;
  try {
    const store = createPlayerCredentialStore({ filePath });
    await Promise.all([
      store.writeToken(activeToken),
      store.writeRegistrationRetry?.(pendingIdentity),
    ]);
    const restarted = createPlayerCredentialStore({ filePath });
    assert.equal(await restarted.readToken(), activeToken);
    assert.equal(await restarted.readRegistrationRetry?.(), pendingIdentity);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('conditionally clearing an active token preserves the pending registration identity', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-credentials-clear-pending-'));
  const filePath = path.join(directory, 'player-token');
  const activeToken = '0123456789abcdef'.repeat(4);
  const pendingIdentity = `${'a'.repeat(64)}.${'fedcba9876543210'.repeat(4)}`;
  try {
    const store = createPlayerCredentialStore({ filePath });
    await store.writeToken(activeToken);
    await store.writeRegistrationRetry?.(pendingIdentity);
    await store.clearIfToken?.(activeToken);
    const restarted = createPlayerCredentialStore({ filePath });
    assert.equal(await restarted.readToken(), null);
    assert.equal(await restarted.readRegistrationRetry?.(), pendingIdentity);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('rejects a malformed credential file instead of treating it as a missing token', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-credentials-corrupt-'));
  const filePath = path.join(directory, 'player-token');
  try {
    await writeFile(filePath, 'plaintext-token', 'utf8');
    const store = createPlayerCredentialStore({ filePath, platform: 'win32' });
    await assert.rejects(store.readToken(), /corrupt/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects tokens outside the player token generator format', async () => {
  const store = createPlayerCredentialStore({ filePath: 'unused', platform: 'win32' });
  await assert.rejects(store.writeToken('not-a-player-token'), /token/i);
});

test('fails closed on unsupported platforms', async () => {
  const store = createPlayerCredentialStore({ filePath: 'unused', platform: 'linux' });
  await assert.rejects(store.readToken(), /Windows/i);
  await assert.rejects(store.writeToken('0123456789abcdef'.repeat(4)), /Windows/i);
  await assert.rejects(store.clear(), /Windows/i);
});

test('persists a stable hardware identity encrypted at rest across store instances', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    const first = createPlayerIdentityStore({ filePath });
    const hardwareId = await first.getOrCreateHardwareId();
    assert.match(hardwareId, /^[0-9a-f-]{36}$/i);
    assert.equal(await createPlayerIdentityStore({ filePath }).getOrCreateHardwareId(), hardwareId);
    const ciphertext = await readFile(filePath, 'utf8');
    assert.ok(ciphertext.length > 0);
    assert.equal(ciphertext.includes(hardwareId), false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('rejects Player identity storage on unsupported platforms', async () => {
  const store = createPlayerIdentityStore({ filePath: 'unused', platform: 'linux' });
  await assert.rejects(store.getOrCreateHardwareId(), /Windows/i);
});

test('bounds stalled DPAPI helper processes instead of hanging pairing operations', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-credentials-timeout-'));
  const filePath = path.join(directory, 'player-token');
  const identityPath = path.join(directory, 'player-identity.dpapi');
  try {
    const bounded = (): Promise<never> => new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('operation ignored the DPAPI helper bound')), 5_000).unref();
    });
    // A 1 ms helper bound cannot be met by a real powershell.exe spawn, so the
    // operation must fail fast instead of leaving pairing requests hanging.
    const store = createPlayerCredentialStore({ filePath, dpapiTimeoutMs: 1 });
    await assert.rejects(Promise.race([store.writeToken('0123456789abcdef'.repeat(4)), bounded()]), /Windows DPAPI/);
    const identityStore = createPlayerIdentityStore({ filePath: identityPath, dpapiTimeoutMs: 1 });
    await assert.rejects(Promise.race([identityStore.getOrCreateHardwareId(), bounded()]), /Windows DPAPI/);
    // Operations still succeed with the default bound on a healthy helper.
    const healthy = createPlayerCredentialStore({ filePath });
    await healthy.writeToken('0123456789abcdef'.repeat(4));
    assert.equal(await healthy.readToken(), '0123456789abcdef'.repeat(4));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects invalid DPAPI helper timeout configuration', async () => {
  for (const dpapiTimeoutMs of [0, -5, 1.5]) {
    assert.throws(() => createPlayerCredentialStore({ filePath: 'unused', dpapiTimeoutMs }), /positive integer/);
    assert.throws(() => createPlayerIdentityStore({ filePath: 'unused', dpapiTimeoutMs }), /positive integer/);
  }
  assert.doesNotThrow(() => createPlayerCredentialStore({ filePath: 'unused', dpapiTimeoutMs: 500 }));
  assert.doesNotThrow(() => createPlayerIdentityStore({ filePath: 'unused', dpapiTimeoutMs: 500 }));
});

test('concurrent callers recover the same persisted identity while a racing writer has not flushed the file', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-race-'));
  const seedPath = path.join(directory, 'seed.dpapi');
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    const expectedId = await createPlayerIdentityStore({ filePath: seedPath }).getOrCreateHardwareId();
    const winnerCiphertext = await readFile(seedPath, 'utf8');

    // The winner published the file through the exclusive create but has not
    // flushed its ciphertext yet, so concurrent readers see an empty file.
    await writeFile(filePath, '', 'utf8');

    let release: Promise<void> | null = null;
    const internal = {
      // The bounded retry sleeps before re-reading; let the winner finish there
      // so the test never depends on wall-clock timing.
      sleep: async () => {
        release ??= writeFile(filePath, winnerCiphertext, 'utf8');
        await release;
      },
    };
    const first = createPlayerIdentityStore({ filePath, internal });
    const second = createPlayerIdentityStore({ filePath, internal });

    const [firstId, secondId] = await Promise.all([first.getOrCreateHardwareId(), second.getOrCreateHardwareId()]);
    assert.equal(firstId, expectedId);
    assert.equal(secondId, expectedId);
    assert.equal(await createPlayerIdentityStore({ filePath }).getOrCreateHardwareId(), expectedId);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a caller that loses the exclusive-create race adopts the winner identity', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-eexist-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    let claimed = false;
    const internal = {
      // Reproduce the race: the first writer publishes an empty file before its
      // ciphertext is flushed, so the other caller gets EEXIST mid-write.
      writeFileExclusive: async (target: string, data: string) => {
        if (claimed) {
          const error = new Error('EEXIST') as NodeJS.ErrnoException;
          error.code = 'EEXIST';
          throw error;
        }
        claimed = true;
        await writeFile(target, '', 'utf8');
        await writeFile(target, data, 'utf8');
      },
    };
    const first = createPlayerIdentityStore({ filePath, internal });
    const second = createPlayerIdentityStore({ filePath, internal });
    const [firstId, secondId] = await Promise.all([first.getOrCreateHardwareId(), second.getOrCreateHardwareId()]);
    assert.equal(firstId, secondId);
    assert.equal(await createPlayerIdentityStore({ filePath }).getOrCreateHardwareId(), firstId);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a delayed first-create writer cannot publish a second identity after a competitor already returned', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-delayed-first-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    // Deterministic rendezvous: no wall-clock timing decides who wins.
    let signalDelayedAtPublish = (): void => {};
    const delayedAtPublish = new Promise<void>((resolve) => { signalDelayedAtPublish = resolve; });
    let releaseDelayedPublish = (): void => {};
    const delayedPublishGate = new Promise<void>((resolve) => { releaseDelayedPublish = resolve; });
    let signalClaimWaiterSlept = (): void => {};
    const claimWaiterSlept = new Promise<void>((resolve) => { signalClaimWaiterSlept = resolve; });
    let releaseClaimWaiterSleep = (): void => {};
    const claimWaiterSleepGate = new Promise<void>((resolve) => { releaseClaimWaiterSleep = resolve; });
    let claimWaiterParked = false;

    let publishAttempts = 0;
    const internal = {
      // A competitor that publishes while first-create is still unresolved. The
      // entry is created before its bytes are flushed and then lost, exactly the
      // publish-then-lost-flush window the review describes. A caller that simply
      // returns after this call has returned an id that is not on disk.
      writeFileExclusive: async (target: string, data: string) => {
        publishAttempts += 1;
        if (publishAttempts === 1) {
          signalDelayedAtPublish();
          await delayedPublishGate;
          await writeFile(target, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
          return;
        }
        await writeFile(target, '', 'utf8');
        await rm(target, { force: true });
      },
      // The claim waiter parks here instead of polling, so its next read happens
      // only after the delayed writer has published. Later sleeps just yield.
      sleep: async () => {
        if (!claimWaiterParked) { claimWaiterParked = true; signalClaimWaiterSlept(); }
        await claimWaiterSleepGate;
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
    };

    const delayed = createPlayerIdentityStore({ filePath, internal });
    const competitor = createPlayerIdentityStore({ filePath, internal });

    // The delayed writer reaches publish first (and owns first-create), then
    // stalls before its file lands.
    const delayedRun = delayed.getOrCreateHardwareId();
    await delayedAtPublish;

    // The competitor starts from the same initial ENOENT and races for the same
    // file. Either it adopts the claim owner's identity, or (pre-fix) it mints
    // and returns its own from a publish that never became durable.
    const competitorRun = competitor.getOrCreateHardwareId();
    await Promise.race([claimWaiterSlept, competitorRun.then(() => undefined, () => undefined)]);

    releaseDelayedPublish();
    releaseClaimWaiterSleep();

    const [delayedId, competitorId] = await Promise.all([delayedRun, competitorRun]);
    // One machine, one persisted identity: both callers must name the same id,
    // and that id must be the one actually on disk.
    assert.equal(competitorId, delayedId);
    assert.equal(await createPlayerIdentityStore({ filePath }).getOrCreateHardwareId(), delayedId);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('reclaims an empty crash-left claim using its stable file timestamp', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-stale-claim-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  const claimPath = `${filePath}.claim`;
  try {
    await writeFile(claimPath, '', { encoding: 'utf8', mode: 0o600 });
    const createdAt = (await stat(claimPath)).birthtimeMs;
    assert.ok(createdAt > 0);

    let clock = createdAt + 90_000;
    const identity = await createPlayerIdentityStore({
      filePath,
      platform: 'win32',
      internal: { now: () => clock, sleep: async (ms) => { clock += ms; } },
    }).getOrCreateHardwareId();

    assert.match(identity, /^[0-9a-f-]{36}$/i);
    assert.equal(await createPlayerIdentityStore({ filePath }).getOrCreateHardwareId(), identity);
    await assert.rejects(stat(claimPath), { code: 'ENOENT' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('fails closed when a persisted identity stays unreadable past the retry window', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-corrupt-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    await writeFile(filePath, 'not-a-valid-dpapi-blob', 'utf8');
    // Advance a fake clock through the bounded retry window: the corrupt file
    // must be rejected, never silently replaced with a fresh identity.
    let clock = 0;
    const store = createPlayerIdentityStore({
      filePath,
      platform: 'win32',
      internal: { now: () => clock, sleep: async (ms) => { clock += ms; } },
    });
    await assert.rejects(store.getOrCreateHardwareId(), /corrupt/i);
    assert.equal(await readFile(filePath, 'utf8'), 'not-a-valid-dpapi-blob');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

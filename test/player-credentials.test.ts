import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, link, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPlayerCredentialStore, createPlayerIdentityStore } from '../src/player-credentials.js';

// Reads the persisted identity exactly the way a fresh process would: only the
// on-disk ciphertext is used, never a value held in memory by a racing caller.
async function readPublishedIdentity(filePath: string): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-inspect-'));
  try {
    const copyPath = path.join(directory, 'copy.dpapi');
    await copyFile(filePath, copyPath);
    return await createPlayerIdentityStore({ filePath: copyPath }).getOrCreateHardwareId();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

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

test('concurrent first creation from an empty directory converges on a single published identity', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-converge-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    const hardwareIds = await Promise.all(
      Array.from({ length: 6 }, () => createPlayerIdentityStore({ filePath }).getOrCreateHardwareId()),
    );
    assert.equal(new Set(hardwareIds).size, 1, `callers returned divergent identities: ${hardwareIds.join(', ')}`);
    const [persistedId] = hardwareIds;
    assert.equal(await createPlayerIdentityStore({ filePath }).getOrCreateHardwareId(), persistedId);
    // Only the published identity remains: no temp files leak and nothing is
    // published under a partial name.
    assert.deepEqual(await readdir(directory), ['player-identity.dpapi']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a delayed publisher never exposes an empty identity and the other caller adopts it', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-delayed-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    let reachedPublication!: () => void;
    const publisherAtLink = new Promise<void>((resolve) => { reachedPublication = resolve; });
    let releasePublisher!: () => void;
    const publisherReleased = new Promise<void>((resolve) => { releasePublisher = resolve; });
    const delayed = createPlayerIdentityStore({
      filePath,
      internal: {
        linkFile: async (temporaryPath, publishedPath) => {
          // The ciphertext is fully written and flushed at this point; only the
          // publication step is stalled, exactly like a slow first creator.
          reachedPublication();
          await publisherReleased;
          await link(temporaryPath, publishedPath);
        },
      },
    });
    const delayedResult = delayed.getOrCreateHardwareId();
    await publisherAtLink;

    // The defining property of the fix: while the winner is mid-publication the
    // published path is absent, never empty or truncated, so no reader can call
    // an in-progress identity corrupt.
    await assert.rejects(stat(filePath), { code: 'ENOENT' });

    const winnerId = await createPlayerIdentityStore({ filePath }).getOrCreateHardwareId();
    releasePublisher();
    const delayedId = await delayedResult;

    assert.equal(delayedId, winnerId);
    assert.equal(await createPlayerIdentityStore({ filePath }).getOrCreateHardwareId(), winnerId);
    assert.deepEqual(await readdir(directory), ['player-identity.dpapi']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a caller that loses the hard-link publication race adopts the winner identity', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-eexist-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    let published!: () => void;
    const winnerPublished = new Promise<void>((resolve) => { published = resolve; });
    const winner = createPlayerIdentityStore({
      filePath,
      internal: {
        linkFile: async (temporaryPath, publishedPath) => {
          await link(temporaryPath, publishedPath);
          published();
        },
      },
    });
    const loser = createPlayerIdentityStore({
      filePath,
      internal: {
        linkFile: async (temporaryPath, publishedPath) => {
          // Wait for the winner to publish, then take the real EEXIST path.
          await winnerPublished;
          await link(temporaryPath, publishedPath);
        },
      },
    });
    const [winnerId, loserId] = await Promise.all([winner.getOrCreateHardwareId(), loser.getOrCreateHardwareId()]);
    assert.equal(loserId, winnerId);
    assert.equal(await readPublishedIdentity(filePath), winnerId);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('fails closed with an actionable error when the identity cannot be published atomically', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-nohardlink-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    const unavailable = new Error('EPERM: hard links are not supported here') as NodeJS.ErrnoException;
    unavailable.code = 'EPERM';
    const store = createPlayerIdentityStore({ filePath, internal: { linkFile: async () => { throw unavailable; } } });
    await assert.rejects(store.getOrCreateHardwareId(), /published atomically.*hard-link/i);
    // Nothing was published and no temp file was left behind for a later caller
    // to mistake for an identity.
    await assert.rejects(stat(filePath), { code: 'ENOENT' });
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('independent processes racing on an empty directory agree on the persisted identity', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-processes-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  const scriptPath = path.join(import.meta.dirname, 'fixtures', 'identity-first-create.mjs');
  try {
    // Real OS processes, no shared in-process state: this is the deployment case
    // (Player Host restart racing the manager-driven helper).
    const results = await Promise.all(
      Array.from({ length: 4 }, () => new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', scriptPath, filePath], {
          cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
        child.once('error', reject);
        child.once('close', (code) => {
          if (code === 0) resolve(stdout.trim());
          else reject(new Error(`identity fixture exited ${code}: ${stderr}`));
        });
      })),
    );
    assert.equal(new Set(results).size, 1, `processes returned divergent identities: ${results.join(', ')}`);
    const [persistedId] = results;
    assert.match(persistedId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    assert.equal(await readPublishedIdentity(filePath), persistedId);
    assert.deepEqual(await readdir(directory), ['player-identity.dpapi']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a process stalled mid-publication never fails its peer, even past a retry deadline', { skip: process.platform !== 'win32' }, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-process-stall-'));
  const markerDirectory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-process-stall-marker-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  const markerPath = path.join(markerDirectory, 'publishing.marker');
  const scriptPath = path.join(import.meta.dirname, 'fixtures', 'identity-first-create.mjs');
  const launched: ReturnType<typeof spawn>[] = [];
  const run = (env: NodeJS.ProcessEnv): Promise<string> => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', scriptPath, filePath], {
      cwd: import.meta.dirname, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, ...env },
    });
    launched.push(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`identity fixture exited ${code}: ${stderr}`));
    });
  });
  try {
    // The stalled process deliberately holds publication far longer than the
    // 1 s bounded-retry window the previous design used.
    const stalled = run({ IDENTITY_DELAY_MS: '6000', IDENTITY_READY_MARKER: markerPath });
    for (let waited = 0; waited < 5_000 && !existsSync(markerPath); waited += 50) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(existsSync(markerPath), true, 'the stalled publisher never reached publication');

    // While it is stalled the published path must be absent, never a
    // zero-byte file that a peer could call corrupt.
    await assert.rejects(stat(filePath), { code: 'ENOENT' });

    // A peer process must succeed and publish in the meantime.
    const peerId = await run({});
    assert.match(peerId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    // The stalled publisher must then adopt the peer's identity rather than
    // failing closed or returning its own discarded candidate.
    const stalledId = await stalled;
    assert.equal(stalledId, peerId);
    assert.equal(await readPublishedIdentity(filePath), peerId);
    assert.deepEqual(await readdir(directory), ['player-identity.dpapi']);
  } finally {
    for (const child of launched) { if (!child.killed && child.exitCode === null) child.kill(); }
    await rm(directory, { recursive: true, force: true });
    await rm(markerDirectory, { recursive: true, force: true });
  }
});

test('rejects an empty persisted identity instead of regenerating it', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-empty-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    // An empty file can only come from a non-atomic legacy writer or real
    // corruption, so it must fail closed rather than silently mint a new ID.
    await writeFile(filePath, '', 'utf8');
    const store = createPlayerIdentityStore({ filePath, platform: 'win32' });
    await assert.rejects(store.getOrCreateHardwareId(), /corrupt/i);
    assert.equal(await readFile(filePath, 'utf8'), '');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('rejects a corrupt persisted identity without overwriting it', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'player-identity-corrupt-'));
  const filePath = path.join(directory, 'player-identity.dpapi');
  try {
    await writeFile(filePath, 'not-a-valid-dpapi-blob', 'utf8');
    const store = createPlayerIdentityStore({ filePath, platform: 'win32' });
    await assert.rejects(store.getOrCreateHardwareId(), /corrupt/i);
    assert.equal(await readFile(filePath, 'utf8'), 'not-a-valid-dpapi-blob');
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

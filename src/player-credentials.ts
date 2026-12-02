/* SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

export interface PlayerCredentialStore {
  readToken(): Promise<string | null>;
  writeToken(token: string): Promise<void>;
  clear(): Promise<void>;
  clearIfToken?(expected: string): Promise<void>;
  // Pending or last-confirmed registration identity, kept apart from the active token used by proxy requests.
  readRegistrationRetry?(): Promise<string | null>;
  writeRegistrationRetry?(value: string | null): Promise<void>;
}

export interface PlayerIdentityStore {
  getOrCreateHardwareId(): Promise<string>;
}

const PROTECT_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  '$inputText = [Console]::In.ReadToEnd().Trim()',
  '$bytes = [Convert]::FromBase64String($inputText)',
  '$encrypted = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($encrypted))',
].join('; ');

const UNPROTECT_SCRIPT = [
  '$ErrorActionPreference = "Stop"',
  'Add-Type -AssemblyName System.Security',
  '$inputText = [Console]::In.ReadToEnd().Trim()',
  '$bytes = [Convert]::FromBase64String($inputText)',
  '$plain = [Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($plain))',
].join('; ');

// Each credential operation shells out to powershell.exe for DPAPI. On contended
// machines (CI runners) a helper spawn can stall long past normal startup, which
// used to leave player pairing requests hanging with no response or retry. Bound
// every helper so failures surface quickly and the registration can recover.
const DEFAULT_DPAPI_TIMEOUT_MS = 10_000;

// First-create is a cross-process race, not just a publish race: every caller
// that reads ENOENT wants to mint its own id, and exclusive `wx` does not order
// them because the plaintext and the DPAPI call both happen before the create. A
// caller that stalls there can create -- and return -- an identity after another
// caller already created a different one, leaving two live ids for one machine.
// A claim file makes exactly one caller the minter; everyone else waits for that
// published id. The bounded window below covers only a publish whose bytes have
// not been flushed yet, never one caller waiting on another's generation.
const DEFAULT_IDENTITY_RACE_DEADLINE_MS = 1_000;
const DEFAULT_IDENTITY_RACE_BACKOFF_MS = 5;
const DEFAULT_IDENTITY_RACE_MAX_BACKOFF_MS = 50;
// A claim's holder is bounded by one DPAPI helper run plus one publish, so a
// claim older than this belongs to a dead process and must be reclaimed;
// otherwise a crashed first-create would permanently brick the machine identity.
const DEFAULT_IDENTITY_CLAIM_STALE_MS = 60_000;

function runDpapi(script: string, input: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const output: Buffer[] = [];
    let timer: NodeJS.Timeout | null = null;
    let settled = false;
    const succeed = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(Buffer.concat(output).toString('utf8').trim());
    };
    const fail = (): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child.kill();
      reject(new Error('Windows DPAPI operation failed'));
    };
    timer = setTimeout(fail, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
    child.once('error', fail);
    child.once('close', (code) => { if (code === 0) succeed(); else fail(); });
    child.stdin.once('error', () => undefined);
    child.stdin.end(input);
  });
}

function resolveDpapiTimeout(value: number | undefined): number {
  if (value === undefined) return DEFAULT_DPAPI_TIMEOUT_MS;
  if (!Number.isInteger(value) || value <= 0) throw new Error('DPAPI helper timeout must be a positive integer');
  return value;
}

export function createPlayerCredentialStore(options: { filePath: string; platform?: NodeJS.Platform; dpapiTimeoutMs?: number }): PlayerCredentialStore {
  const platform = options.platform ?? process.platform;
  const dpapiTimeoutMs = resolveDpapiTimeout(options.dpapiTimeoutMs);
  const ensureWindows = () => {
    if (platform !== 'win32') throw new Error('Player credential storage requires Windows DPAPI');
  };

  type StoredState = { token: string | null; registrationRetry: string | null };
  let queue: Promise<void> = Promise.resolve();
  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.then(() => undefined, () => undefined);
    return result;
  };
  async function readState(): Promise<StoredState> {
      ensureWindows();
      let ciphertext: string;
      try {
        ciphertext = await readFile(options.filePath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { token: null, registrationRetry: null };
        throw error;
      }
      if (!ciphertext.trim() || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext.trim())) {
        throw new Error('Player credential file is corrupt');
      }
      const plaintext = await runDpapi(UNPROTECT_SCRIPT, ciphertext.trim(), dpapiTimeoutMs);
      let decoded: string;
      try { decoded = Buffer.from(plaintext, 'base64').toString('utf8'); }
      catch { throw new Error('Player credential file is corrupt'); }
      let state: StoredState;
      try {
        const parsed: unknown = JSON.parse(decoded);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
        const value = parsed as Record<string, unknown>;
        if (value.version !== 1 || (value.token !== null && typeof value.token !== 'string') ||
            (value.registrationRetry !== null && typeof value.registrationRetry !== 'string')) throw new Error();
        state = { token: value.token as string | null, registrationRetry: value.registrationRetry as string | null };
      } catch {
        state = { token: decoded, registrationRetry: null };
      }
      if ((state.token !== null && !/^[a-f0-9]{64}$/.test(state.token)) || Buffer.from(decoded, 'utf8').toString('base64') !== plaintext) {
        throw new Error('Player credential file is corrupt');
      }
      if (state.registrationRetry !== null && !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(state.registrationRetry)) throw new Error('Player credential file is corrupt');
      return state;
  }
  async function writeState(state: StoredState): Promise<void> {
      ensureWindows();
      const serializedState = JSON.stringify({ version: 1, ...state });
      const ciphertext = await runDpapi(PROTECT_SCRIPT, Buffer.from(serializedState, 'utf8').toString('base64'), dpapiTimeoutMs);
      if (!ciphertext || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext)) throw new Error('Windows DPAPI operation failed');
      const directory = path.dirname(options.filePath);
      await mkdir(directory, { recursive: true });
      const temporaryPath = path.join(directory, `.${path.basename(options.filePath)}.${randomUUID()}.tmp`);
      try { await writeFile(temporaryPath, ciphertext, { encoding: 'utf8', flag: 'wx', mode: 0o600 }); await rename(temporaryPath, options.filePath); }
      finally { await rm(temporaryPath, { force: true }); }
  }

  return {
    async readToken() { return serialized(async () => (await readState()).token); },
    async writeToken(token: string) { return serialized(async () => {
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid player token format');
      const state = await readState(); await writeState({ ...state, token });
    }); },
    async clearIfToken(expected: string) { return serialized(async () => {
      const state = await readState();
      if (state.token === expected) {
        if (state.registrationRetry === null) {
          try { await rm(options.filePath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
        } else {
          await writeState({ ...state, token: null });
        }
      }
    }); },
    async readRegistrationRetry() { return serialized(async () => (await readState()).registrationRetry); },
    async writeRegistrationRetry(value: string | null) { return serialized(async () => {
      if (value !== null && !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(value)) throw new Error('Invalid registration retry identity');
      const state = await readState(); await writeState({ ...state, registrationRetry: value });
    }); },
    async clear() { return serialized(async () => {
      ensureWindows();
      try {
        await rm(options.filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }); },
  };
}

export interface PlayerIdentityStoreOptions {
  filePath: string;
  platform?: NodeJS.Platform;
  dpapiTimeoutMs?: number;
  /**
   * Test-only seams used to replay the first-create race deterministically.
   * Production callers must not set this; the defaults below are used otherwise.
   */
  internal?: {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    writeFileExclusive?: (filePath: string, data: string) => Promise<void>;
    claimPath?: string;
  };
}

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const HARDWARE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function createPlayerIdentityStore(options: PlayerIdentityStoreOptions): PlayerIdentityStore {
  const platform = options.platform ?? process.platform;
  const dpapiTimeoutMs = resolveDpapiTimeout(options.dpapiTimeoutMs);
  const now = options.internal?.now ?? (() => Date.now());
  const sleep = options.internal?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const writeFileExclusive = options.internal?.writeFileExclusive ??
    ((filePath: string, data: string) => writeFile(filePath, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 }));
  const claimPath = options.internal?.claimPath ?? `${options.filePath}.claim`;
  const directory = path.dirname(options.filePath);
  const ensureWindows = () => {
    if (platform !== 'win32') throw new Error('Player identity storage requires Windows DPAPI');
  };

  // A claim is only believable while its creator is still working. Its creator is
  // bounded by one DPAPI helper run plus one publish, so a claim older than a
  // small multiple of that bound belongs to a dead process and may be reclaimed.
  // Without this a crashed first-create would permanently brick the identity.
  const claimStaleMs = Math.max(dpapiTimeoutMs * 3, DEFAULT_IDENTITY_CLAIM_STALE_MS);

  async function readPublishedHardwareIdOnce(): Promise<string | null> {
    let ciphertext: string;
    try { ciphertext = await readFile(options.filePath, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const trimmed = ciphertext.trim();
    if (!trimmed || !BASE64_PATTERN.test(trimmed)) throw new Error('Player identity file is corrupt');
    let plaintext: string;
    try { plaintext = Buffer.from(await runDpapi(UNPROTECT_SCRIPT, trimmed, dpapiTimeoutMs), 'base64').toString('utf8'); }
    catch { throw new Error('Player identity file could not be decrypted'); }
    if (!HARDWARE_ID_PATTERN.test(plaintext)) throw new Error('Player identity file is corrupt');
    return plaintext;
  }

  // Exclusive `wx` creation publishes the directory entry before the ciphertext is
  // flushed, so a caller can legitimately observe an empty or half-written file.
  // Those specific failures are retried inside a short bounded window; anything
  // else, or any failure past the deadline, fails closed.
  const isUnflushedPublish = (error: unknown): boolean =>
    error instanceof Error && /corrupt|could not be decrypted/i.test(error.message);

  async function readPublishedWithinRaceWindow(): Promise<string | null> {
    const deadline = now() + DEFAULT_IDENTITY_RACE_DEADLINE_MS;
    let attempt = 0;
    for (;;) {
      try { return await readPublishedHardwareIdOnce(); }
      catch (error) {
        if (!isUnflushedPublish(error)) throw error;
        const remaining = deadline - now();
        if (remaining <= 0) throw error;
        const backoff = Math.min(DEFAULT_IDENTITY_RACE_BACKOFF_MS * 2 ** attempt, DEFAULT_IDENTITY_RACE_MAX_BACKOFF_MS);
        attempt += 1;
        await sleep(Math.min(backoff, remaining));
      }
    }
  }

  type Claim = { owner: string; claimedAt: number };

  async function readClaim(): Promise<Claim | null> {
    let raw: string;
    try { raw = await readFile(claimPath, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const [owner, timestamp] = raw.split('\n');
    const claimedAt = Number(timestamp);
    if (!owner || !Number.isFinite(claimedAt)) {
      // A creator may crash after wx creates the claim directory entry but
      // before its contents are fully written. Do not reset the age on every
      // read: use the filesystem's stable creation time to allow eventual
      // reclamation. If metadata cannot be read, fail closed instead of
      // treating the malformed claim as fresh forever or stealing it blindly.
      const metadata = await stat(claimPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!metadata) return null;
      const createdAt = metadata.birthtimeMs > 0 ? metadata.birthtimeMs : metadata.mtimeMs;
      if (!Number.isFinite(createdAt)) throw new Error('Player identity claim age is unavailable');
      return { owner: '', claimedAt: createdAt };
    }
    return { owner, claimedAt };
  }

  async function tryClaim(): Promise<string | null> {
    await mkdir(directory, { recursive: true });
    const owner = randomUUID();
    try {
      await writeFile(claimPath, `${owner}\n${now()}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      return owner;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return null;
      throw error;
    }
  }

  // Only the owner may clear the claim: a former owner that was superseded after a
  // stale takeover must not delete the claim of the process now holding it.
  async function releaseClaim(owner: string): Promise<void> {
    try {
      const claim = await readClaim();
      if (claim === null || claim.owner !== owner) return;
      await rm(claimPath, { force: true });
    } catch { /* a claim we cannot clear is reclaimed once it goes stale */ }
  }

  async function reclaimStaleClaim(): Promise<void> {
    const claim = await readClaim();
    if (claim === null) return;
    if (now() - claim.claimedAt < claimStaleMs) return;
    // Racing reclaimers may both unlink here; `force` makes the loser a no-op and
    // the following exclusive claim creation resolves the winner.
    await rm(claimPath, { force: true });
  }

  /**
   * Adopt the identity published by whichever process holds first-create. A
   * caller that cannot claim never mints a competing id, so it can only ever
   * return the one persisted identity. `null` means the claim is gone (holder
   * released or was reclaimed) and the caller should re-evaluate from scratch.
   */
  async function waitForClaimOwnerPublish(): Promise<string | null> {
    let attempt = 0;
    for (;;) {
      try {
        const published = await readPublishedWithinRaceWindow();
        if (published !== null) return published;
      } catch (error) {
        if (!isUnflushedPublish(error)) throw error;
      }
      const claim = await readClaim();
      if (claim === null) return null;
      if (now() - claim.claimedAt >= claimStaleMs) { await reclaimStaleClaim(); return null; }
      const backoff = Math.min(DEFAULT_IDENTITY_RACE_BACKOFF_MS * 2 ** attempt, DEFAULT_IDENTITY_RACE_MAX_BACKOFF_MS);
      attempt += 1;
      await sleep(backoff);
    }
  }

  // A readable identity is authoritative. If a caller holds first-create, its
  // in-progress publish is waited for instead of being misread as corruption; a
  // corrupt file with no live claim still fails closed immediately.
  async function readPublishedOrAwaitClaim(): Promise<string | null> {
    try {
      return await readPublishedWithinRaceWindow();
    } catch (error) {
      if (!isUnflushedPublish(error)) throw error;
      if (await readClaim() === null) throw error;
      const adopted = await waitForClaimOwnerPublish();
      // `undefined` keeps the outer loop running when the claim vanished.
      return adopted === null ? null : adopted;
    }
  }

  return {
    async getOrCreateHardwareId() {
      ensureWindows();
      for (;;) {
        // A published identity is always authoritative and short-circuits
        // first-create entirely. An identity that is being written by a caller
        // holding first-create is awaited, not treated as corruption.
        const published = await readPublishedOrAwaitClaim();
        if (published !== null) return published;

        // The file is absent for this caller. Only the claim owner may generate
        // an id: generating one before claiming is exactly what allowed a delayed
        // caller to publish a second, divergent id after another had returned.
        const owner = await tryClaim();
        if (owner === null) {
          const adopted = await waitForClaimOwnerPublish();
          if (adopted !== null) return adopted;
          continue; // claim vanished or was reclaimed: re-evaluate from scratch
        }

        try {
          // The previous owner may have published between the read above and our
          // claim and only then released it. Its id wins over anything we mint.
          const persisted = await readPublishedWithinRaceWindow();
          if (persisted !== null) return persisted;

          const hardwareId = randomUUID();
          const ciphertext = await runDpapi(PROTECT_SCRIPT, Buffer.from(hardwareId, 'utf8').toString('base64'), dpapiTimeoutMs);
          if (!ciphertext || !BASE64_PATTERN.test(ciphertext)) throw new Error('Windows DPAPI operation failed');
          try {
            // The caller only reports an id once its own ciphertext is fully
            // written, so a successful caller always names the persisted id.
            await writeFileExclusive(options.filePath, ciphertext);
            return hardwareId;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
          // We hold the claim, so a file here was published by an earlier owner
          // whose claim we reclaimed. That id is already authoritative: adopt it
          // rather than replacing it, and never regenerate over it.
          const existing = await readPublishedWithinRaceWindow();
          if (existing !== null) return existing;
          throw new Error('Player identity file is corrupt');
        } finally {
          await releaseClaim(owner);
        }
      }
    },
  };
}

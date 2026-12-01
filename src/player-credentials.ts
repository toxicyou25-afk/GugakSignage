/* SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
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

// Exclusive `wx` creation is not atomic with writing the payload: a winning
// process can publish the identity file before its ciphertext is flushed, so a
// racing loser observes EEXIST (or an empty/partial file) instead of a readable
// identity. Retry reads for a short bounded window before failing closed.
const DEFAULT_IDENTITY_RACE_DEADLINE_MS = 1_000;
const DEFAULT_IDENTITY_RACE_BACKOFF_MS = 5;
const DEFAULT_IDENTITY_RACE_MAX_BACKOFF_MS = 50;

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
   * Test-only seams used to replay the exclusive-create race deterministically.
   * Production callers must not set this; the defaults below are used otherwise.
   */
  internal?: {
    now?: () => number;
    sleep?: (ms: number) => Promise<void>;
    writeFileExclusive?: (filePath: string, data: string) => Promise<void>;
  };
}

export function createPlayerIdentityStore(options: PlayerIdentityStoreOptions): PlayerIdentityStore {
  const platform = options.platform ?? process.platform;
  const dpapiTimeoutMs = resolveDpapiTimeout(options.dpapiTimeoutMs);
  const now = options.internal?.now ?? (() => Date.now());
  const sleep = options.internal?.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const writeFileExclusive = options.internal?.writeFileExclusive ??
    ((filePath: string, data: string) => writeFile(filePath, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 }));
  const ensureWindows = () => {
    if (platform !== 'win32') throw new Error('Player identity storage requires Windows DPAPI');
  };

  async function readExisting(): Promise<string> {
    const ciphertext = (await readFile(options.filePath, 'utf8')).trim();
    if (!ciphertext || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext)) {
      throw new Error('Player identity file is corrupt');
    }
    let plaintext: string;
    try { plaintext = Buffer.from(await runDpapi(UNPROTECT_SCRIPT, ciphertext, dpapiTimeoutMs), 'base64').toString('utf8'); }
    catch { throw new Error('Player identity file could not be decrypted'); }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(plaintext)) {
      throw new Error('Player identity file is corrupt');
    }
    return plaintext;
  }

  // Transient read failures are expected while a winning writer is still
  // flushing its ciphertext: the file may be empty, truncated, or not yet
  // decryptable. Anything else, or any failure past the deadline, is fatal.
  const isRaceRecoverable = (error: unknown): boolean =>
    error instanceof Error && /corrupt|could not be decrypted/i.test(error.message);

  async function readExistingWithinRaceWindow(): Promise<string | null> {
    const deadline = now() + DEFAULT_IDENTITY_RACE_DEADLINE_MS;
    let attempt = 0;
    for (;;) {
      try {
        return await readExisting();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        if (!isRaceRecoverable(error)) throw error;
        const remaining = deadline - now();
        if (remaining <= 0) throw error;
        const backoff = Math.min(DEFAULT_IDENTITY_RACE_BACKOFF_MS * 2 ** attempt, DEFAULT_IDENTITY_RACE_MAX_BACKOFF_MS);
        attempt += 1;
        await sleep(Math.min(backoff, remaining));
      }
    }
  }

  return {
    async getOrCreateHardwareId() {
      ensureWindows();
      const existing = await readExistingWithinRaceWindow();
      if (existing !== null) return existing;
      const hardwareId = randomUUID();
      const ciphertext = await runDpapi(PROTECT_SCRIPT, Buffer.from(hardwareId, 'utf8').toString('base64'), dpapiTimeoutMs);
      if (!ciphertext || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext)) {
        throw new Error('Windows DPAPI operation failed');
      }
      const directory = path.dirname(options.filePath);
      await mkdir(directory, { recursive: true });
      try {
        await writeFileExclusive(options.filePath, ciphertext);
        return hardwareId;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      // Another process won the exclusive create. Wait for its ciphertext to
      // become readable rather than treating a not-yet-flushed file as corrupt.
      const persisted = await readExistingWithinRaceWindow();
      if (persisted !== null) return persisted;
      throw new Error('Player identity file is corrupt');
    },
  };
}

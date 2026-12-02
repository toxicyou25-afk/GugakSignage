/* SPDX-License-Identifier: Apache-2.0 */
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises';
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

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const HARDWARE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Hard links are the only publish primitive that is both exclusive (CreateHardLink
// fails with EEXIST on an existing target) and atomic (the target goes straight
// from absent to the complete ciphertext). A directory that rejects them cannot
// host a safe identity file at all, so the failure is reported instead of falling
// back to a non-atomic create-and-write.
const HARD_LINK_UNAVAILABLE_CODES = new Set(['EPERM', 'ENOSYS', 'EXDEV', 'EOPNOTSUPP', 'ENOTSUP', 'EMLINK']);

// A caller that lost the publish race may still see the published file disappear
// again (another process clearing the data directory). Re-attempting the whole
// operation a bounded number of times absorbs that benign window without any
// time-based waiting, so publication never depends on a timing deadline.
const IDENTITY_PUBLISH_ATTEMPTS = 2;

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
   * Test-only seam for the publication step, used to replay a stalled or failed
   * hard link deterministically. Production callers must not set this.
   */
  internal?: {
    linkFile?: (temporaryPath: string, publishedPath: string) => Promise<void>;
  };
}

// Publication is atomic: the complete ciphertext is flushed into a private
// sibling temp file and then hard-linked onto the published path, which fails
// with EEXIST if an identity already exists. The published path therefore only
// ever transitions absent -> complete ciphertext, so:
//   * a racing loser can never observe an empty or partially flushed identity,
//     and never has to treat an in-progress file as corrupt;
//   * exactly one candidate identity can ever become the persisted one, so no
//     caller can return an ID that differs from what is on disk;
//   * no caller has to wait on another writer, so pairing cannot fail because a
//     timing window elapsed.
// A file that exists but does not decode is consequently real corruption and is
// reported as such: nothing is regenerated or overwritten.
export function createPlayerIdentityStore(options: PlayerIdentityStoreOptions): PlayerIdentityStore {
  const platform = options.platform ?? process.platform;
  const dpapiTimeoutMs = resolveDpapiTimeout(options.dpapiTimeoutMs);
  const linkFile = options.internal?.linkFile ??
    ((temporaryPath: string, publishedPath: string) => link(temporaryPath, publishedPath));
  const ensureWindows = () => {
    if (platform !== 'win32') throw new Error('Player identity storage requires Windows DPAPI');
  };

  async function readPublishedHardwareId(): Promise<string | null> {
    let ciphertext: string;
    try {
      ciphertext = await readFile(options.filePath, 'utf8');
    } catch (error) {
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

  function publishFailure(error: unknown): unknown {
    const code = (error as NodeJS.ErrnoException).code;
    if (code && HARD_LINK_UNAVAILABLE_CODES.has(code)) {
      return new Error(
        `Player identity file cannot be published atomically at ${options.filePath}: ` +
        `hard-link publication failed (${code}); the identity directory must be on a local NTFS volume`,
      );
    }
    return error;
  }

  async function publishIdentity(ciphertext: string): Promise<void> {
    const directory = path.dirname(options.filePath);
    await mkdir(directory, { recursive: true });
    const temporaryPath = path.join(directory, `.${path.basename(options.filePath)}.${randomUUID()}.tmp`);
    try {
      const handle = await open(temporaryPath, 'wx', 0o600);
      try {
        await handle.writeFile(ciphertext, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await linkFile(temporaryPath, options.filePath);
      } catch (error) {
        throw publishFailure(error);
      }
    } finally {
      // The published identity is durable once the link exists; a leftover temp
      // file from a failure must never mask the real error.
      try { await rm(temporaryPath, { force: true }); } catch { /* best effort */ }
    }
  }

  return {
    async getOrCreateHardwareId() {
      ensureWindows();
      for (let attempt = 0; attempt < IDENTITY_PUBLISH_ATTEMPTS; attempt += 1) {
        const existing = await readPublishedHardwareId();
        if (existing !== null) return existing;
        const hardwareId = randomUUID();
        const ciphertext = await runDpapi(PROTECT_SCRIPT, Buffer.from(hardwareId, 'utf8').toString('base64'), dpapiTimeoutMs);
        if (!ciphertext || !BASE64_PATTERN.test(ciphertext)) {
          throw new Error('Windows DPAPI operation failed');
        }
        try {
          await publishIdentity(ciphertext);
          return hardwareId;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        // Another process published first. Its ciphertext is complete by
        // construction, so reading it is never a race against a partial write.
        const persisted = await readPublishedHardwareId();
        if (persisted !== null) return persisted;
      }
      throw new Error('Player identity file disappeared while it was being published');
    },
  };
}

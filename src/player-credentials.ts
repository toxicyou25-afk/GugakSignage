/* SPDX-License-Identifier: Apache-2.0 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';

export interface PlayerCredentialStore {
  readToken(): Promise<string | null>;
  writeToken(token: string): Promise<void>;
  clear(): Promise<void>;
  readPendingRegistration?(code: string): Promise<string | null>;
  writePendingRegistration?(code: string, token: string): Promise<void>;
  clearPendingRegistration?(code: string): Promise<void>;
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

function runDpapi(script: string, input: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const output: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => output.push(chunk));
    child.once('error', () => reject(new Error('Windows DPAPI operation failed')));
    child.once('close', (code) => {
      if (code !== 0) {
        reject(new Error('Windows DPAPI operation failed'));
        return;
      }
      resolve(Buffer.concat(output).toString('utf8').trim());
    });
    child.stdin.once('error', () => undefined);
    child.stdin.end(input);
  });
}

export function createPlayerCredentialStore(options: { filePath: string; platform?: NodeJS.Platform }): PlayerCredentialStore {
  const platform = options.platform ?? process.platform;
  const ensureWindows = () => {
    if (platform !== 'win32') throw new Error('Player credential storage requires Windows DPAPI');
  };
  const normalizePairingCode = (code: string): string => {
    if (typeof code !== 'string') throw new Error('Invalid pairing code');
    const normalized = code.trim().toUpperCase();
    if (!/^[A-Z0-9]{1,64}$/.test(normalized)) throw new Error('Invalid pairing code');
    return normalized;
  };
  const pendingPath = (code: string): string => {
    const digest = createHash('sha256').update(code, 'utf8').digest('hex');
    return path.join(path.dirname(options.filePath), `.${path.basename(options.filePath)}.pending-${digest}`);
  };

  return {
    async readToken() {
      ensureWindows();
      let ciphertext: string;
      try {
        ciphertext = await readFile(options.filePath, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      if (!ciphertext.trim() || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext.trim())) {
        throw new Error('Player credential file is corrupt');
      }
      const plaintext = await runDpapi(UNPROTECT_SCRIPT, ciphertext.trim());
      let token: string;
      try {
        token = Buffer.from(plaintext, 'base64').toString('utf8');
      } catch {
        throw new Error('Player credential file is corrupt');
      }
      if (!/^[a-f0-9]{64}$/.test(token) || Buffer.from(token, 'utf8').toString('base64') !== plaintext) {
        throw new Error('Player credential file is corrupt');
      }
      return token;
    },
    async writeToken(token: string) {
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid player token format');
      ensureWindows();
      const ciphertext = await runDpapi(PROTECT_SCRIPT, Buffer.from(token, 'utf8').toString('base64'));
      if (!ciphertext || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext)) {
        throw new Error('Windows DPAPI operation failed');
      }
      const directory = path.dirname(options.filePath);
      await mkdir(directory, { recursive: true });
      const temporaryPath = path.join(directory, `.${path.basename(options.filePath)}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporaryPath, ciphertext, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        await rename(temporaryPath, options.filePath);
      } finally {
        await rm(temporaryPath, { force: true });
      }
    },
    async clear() {
      ensureWindows();
      try {
        await rm(options.filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    },
    async readPendingRegistration(code: string) {
      const normalized = normalizePairingCode(code);
      ensureWindows();
      let ciphertext: string;
      try {
        ciphertext = (await readFile(pendingPath(normalized), 'utf8')).trim();
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
      if (!ciphertext || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext)) {
        throw new Error('Pending player credential file is corrupt');
      }
      const plaintext = await runDpapi(UNPROTECT_SCRIPT, ciphertext);
      let value: unknown;
      try {
        value = JSON.parse(Buffer.from(plaintext, 'base64').toString('utf8'));
      } catch {
        throw new Error('Pending player credential file is corrupt');
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Pending player credential file is corrupt');
      const pending = value as Record<string, unknown>;
      if (pending.code !== normalized || typeof pending.token !== 'string' || !/^[a-f0-9]{64}$/.test(pending.token)) {
        throw new Error('Pending player credential file is corrupt');
      }
      return pending.token;
    },
    async writePendingRegistration(code: string, token: string) {
      const normalized = normalizePairingCode(code);
      if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid player token format');
      ensureWindows();
      const payload = JSON.stringify({ code: normalized, token });
      const ciphertext = await runDpapi(PROTECT_SCRIPT, Buffer.from(payload, 'utf8').toString('base64'));
      if (!ciphertext || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext)) {
        throw new Error('Windows DPAPI operation failed');
      }
      const directory = path.dirname(options.filePath);
      await mkdir(directory, { recursive: true });
      const targetPath = pendingPath(normalized);
      const temporaryPath = path.join(directory, `.${path.basename(targetPath)}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporaryPath, ciphertext, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        await rename(temporaryPath, targetPath);
      } finally {
        await rm(temporaryPath, { force: true });
      }
    },
    async clearPendingRegistration(code: string) {
      const normalized = normalizePairingCode(code);
      ensureWindows();
      await rm(pendingPath(normalized), { force: true });
    },
  };
}

export function createPlayerIdentityStore(options: { filePath: string; platform?: NodeJS.Platform }): PlayerIdentityStore {
  const platform = options.platform ?? process.platform;
  const ensureWindows = () => {
    if (platform !== 'win32') throw new Error('Player identity storage requires Windows DPAPI');
  };

  async function readExisting(): Promise<string> {
    const ciphertext = (await readFile(options.filePath, 'utf8')).trim();
    if (!ciphertext || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext)) {
      throw new Error('Player identity file is corrupt');
    }
    let plaintext: string;
    try { plaintext = Buffer.from(await runDpapi(UNPROTECT_SCRIPT, ciphertext), 'base64').toString('utf8'); }
    catch { throw new Error('Player identity file could not be decrypted'); }
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(plaintext)) {
      throw new Error('Player identity file is corrupt');
    }
    return plaintext;
  }

  return {
    async getOrCreateHardwareId() {
      ensureWindows();
      try { return await readExisting(); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      const hardwareId = randomUUID();
      const ciphertext = await runDpapi(PROTECT_SCRIPT, Buffer.from(hardwareId, 'utf8').toString('base64'));
      if (!ciphertext || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(ciphertext)) {
        throw new Error('Windows DPAPI operation failed');
      }
      const directory = path.dirname(options.filePath);
      await mkdir(directory, { recursive: true });
      try {
        await writeFile(options.filePath, ciphertext, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        return hardwareId;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        return readExisting();
      }
    },
  };
}

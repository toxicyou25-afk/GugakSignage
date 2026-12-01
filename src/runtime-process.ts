/* SPDX-License-Identifier: Apache-2.0 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ChildStartOptions, OwnedChild, RuntimeChildRole, RuntimeSupervisorAdapters } from './runtime-supervisor.js';

export interface RuntimeProcessTlsFiles {
  /** Validated Manager serving certificate, private key, and CA bundle paths. */
  certificateFile?: string;
  privateKeyFile?: string;
  caFile?: string;
}

export interface RuntimeProcessConfiguration {
  installRoot: string;
  /** Existing per-install environment file, which contains the established DB path and secrets. */
  envFile?: string;
  /** Combined installations keep the Manager's local Player routes enabled. */
  managerRole?: 'manager' | 'all';
  managerMode: 'standalone' | 'lan' | 'central';
  managerPort: number;
  playerManagerUrl: string;
  playerHostPort: number;
  tls?: RuntimeProcessTlsFiles;
  /** An explicitly configured application data directory, never inherited implicitly. */
  dataDir?: string;
  /** Receives child output without exposing environment secrets to the parent log. */
  onOutput?: (role: RuntimeChildRole, stream: 'stdout' | 'stderr', chunk: Buffer) => void;
}

export interface RuntimeProcessDependencies {
  spawn(executable: string, args: readonly string[], options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    shell: false;
    windowsHide: true;
    stdio: 'pipe';
  }): ChildProcess;
  realpath(path: string): Promise<string>;
  stat(path: string): Promise<{ isFile(): boolean }>;
  executable: string;
  parentEnvironment: NodeJS.ProcessEnv;
}

const SCRIPT_FOR_ROLE: Record<RuntimeChildRole, readonly string[]> = {
  manager: ['dist', 'server.js'],
  player: ['dist', 'player-host-main.js'],
};
const STOP_TIMEOUT_MS = 5_000;

function port(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 65535) throw new TypeError(`${label} must be a valid TCP port`);
  return value;
}

function isLoopback(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, '');
  return host === 'localhost' || host === '::1' || host.startsWith('127.');
}

function safeUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new TypeError('Player Manager URL is invalid'); }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new TypeError('Player Manager URL must not contain credentials, path, query, or fragment');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new TypeError('Remote Player Manager connections must use HTTPS');
  }
  return url;
}

function childEnvironment(parent: NodeJS.ProcessEnv, overrides: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'Path', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE']) {
    const value = parent[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) if (value !== undefined) env[key] = value;
  // Never pass through TLS override variables, even if the parent process has them.
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  return env;
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export class RuntimeProcessSpawner {
  private readonly deps: RuntimeProcessDependencies;
  private readonly rootPromise: Promise<string>;

  constructor(private readonly config: RuntimeProcessConfiguration, dependencies: Partial<RuntimeProcessDependencies> = {}) {
    this.deps = {
      spawn: nodeSpawn as RuntimeProcessDependencies['spawn'],
      realpath,
      stat,
      executable: process.execPath,
      parentEnvironment: process.env,
      ...dependencies,
    };
    this.rootPromise = this.deps.realpath(path.resolve(config.installRoot));
  }

  async start(role: RuntimeChildRole, options: ChildStartOptions): Promise<OwnedChild> {
    if (role !== 'manager' && role !== 'player') throw new TypeError('Unsupported runtime child role');
    const managerPort = port(this.config.managerPort, 'Manager port');
    const playerPort = port(this.config.playerHostPort, 'Player Host port');
    const root = await this.rootPromise;
    const scriptPath = path.join(root, ...SCRIPT_FOR_ROLE[role]);
    const script = await this.deps.realpath(scriptPath);
    if (!isWithin(root, script) || script !== scriptPath || !(await this.deps.stat(script)).isFile()) {
      throw new Error('Runtime script is missing or is outside the trusted install root');
    }

    if (role === 'manager' && this.config.managerRole !== undefined && this.config.managerRole !== 'manager' && this.config.managerRole !== 'all') {
      throw new TypeError('Unsupported Manager runtime role');
    }
    const overrides: Record<string, string | undefined> = {
      GUGAK_ROLE: role === 'manager' ? (this.config.managerRole ?? 'manager') : 'player',
    };
    overrides.GUGAK_INSTALLED = '1';
    if (this.config.envFile) overrides.GUGAK_ENV_FILE = path.resolve(this.config.envFile);
    const managerUrl = role === 'player' ? safeUrl(this.config.playerManagerUrl) : undefined;
    if (this.config.dataDir) overrides.DATA_DIR = path.resolve(this.config.dataDir);
    if (role === 'manager') {
      const mode = options.network === 'integrated-lan' ? this.config.managerMode : 'standalone';
      const managerTls = this.config.tls;
      if (mode !== 'standalone' && (!managerTls?.certificateFile || !managerTls.privateKeyFile || !managerTls.caFile)) {
        throw new Error('Manager LAN mode requires a validated certificate, private key, and CA trust bundle');
      }
      if (mode === 'standalone' && this.config.managerMode === 'central') throw new Error('Central Manager mode cannot be started as standalone');
      overrides.GUGAK_MODE = mode;
      // Select the listener address explicitly instead of inheriting the saved binding,
      // so an old loopback HOST cannot keep a LAN Manager unreachable.
      overrides.HOST = mode === 'standalone' ? '127.0.0.1' : '0.0.0.0';
      overrides.PORT = String(managerPort);
      if (mode !== 'standalone') {
        overrides.GUGAK_TLS_CERT_FILE = path.resolve(managerTls!.certificateFile!);
        overrides.GUGAK_TLS_KEY_FILE = path.resolve(managerTls!.privateKeyFile!);
        overrides.GUGAK_TLS_CA_FILE = path.resolve(managerTls!.caFile!);
        overrides.NODE_EXTRA_CA_CERTS = path.resolve(managerTls!.caFile!);
      }
    } else {
      if (options.network === 'integrated-lan' && managerUrl!.protocol !== 'https:') throw new Error('Remote Player Manager connections must use HTTPS');
      if (managerUrl!.protocol === 'https:' && !this.config.tls?.caFile) throw new Error('HTTPS Player Manager connections require a trusted CA bundle');
      overrides.GUGAK_ROLE = 'player';
      overrides.GUGAK_MANAGER_URL = managerUrl!.toString();
      overrides.GUGAK_PLAYER_HOST_PORT = String(playerPort);
      if (managerUrl!.protocol === 'https:' && this.config.tls?.caFile) {
        overrides.GUGAK_TLS_CA_FILE = path.resolve(this.config.tls.caFile);
        overrides.NODE_EXTRA_CA_CERTS = path.resolve(this.config.tls.caFile);
      }
    }

    const env = childEnvironment(this.deps.parentEnvironment, overrides);
    const child = this.deps.spawn(this.deps.executable, [script], {
      cwd: root, env, shell: false, windowsHide: true, stdio: 'pipe',
    });
    child.stdout?.on('data', (chunk) => this.config.onOutput?.(role, 'stdout', Buffer.from(chunk)));
    child.stderr?.on('data', (chunk) => this.config.onOutput?.(role, 'stderr', Buffer.from(chunk)));
    return new OwnedProcessChild(child);
  }
}

class OwnedProcessChild implements OwnedChild {
  private stopPromise?: Promise<void>;
  constructor(private readonly child: ChildProcess) {}

  get pid(): number | undefined { return this.child.pid; }
  isAlive(): boolean { return this.child.pid === undefined || (this.child.exitCode === null && this.child.signalCode === null); }

  once(event: 'exit', listener: (code: number | null, signal?: string | null) => void): unknown {
    return this.child.once(event, listener);
  }
  on(event: 'exit', listener: (code: number | null, signal?: string | null) => void): unknown {
    return this.child.on(event, listener);
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = new Promise<void>((resolve, reject) => {
      if (this.child.exitCode !== null || this.child.signalCode !== null || this.child.pid === undefined) { resolve(); return; }
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.child.removeListener('exit', onExit);
        if (error) reject(error); else resolve();
      };
      const onExit = () => finish();
      const timer = setTimeout(() => finish(new Error(`Owned child did not exit within ${STOP_TIMEOUT_MS}ms after SIGTERM`)), STOP_TIMEOUT_MS);
      timer.unref();
      this.child.once('exit', onExit);
      try {
        if (!this.child.kill('SIGTERM')) finish(new Error('Failed to signal owned child for graceful shutdown'));
      } catch {
        finish(new Error('Failed to signal owned child for graceful shutdown'));
      }
    });
    return this.stopPromise;
  }
}

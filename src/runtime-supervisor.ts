/* SPDX-License-Identifier: Apache-2.0 */

export type RuntimeChildRole = 'manager' | 'player';
export type RuntimeChildState = 'stopped' | 'starting' | 'running' | 'stopping' | 'failed' | 'restarting';

/** Opaque handle returned by this supervisor's injected spawner. No PID operations are exposed. */
export interface OwnedChild {
  /** PID of the process this supervisor directly spawned, for status only. */
  readonly pid?: number;
  /** When available, prevents another process on the same port from satisfying readiness. */
  isAlive?(): boolean;
  stop(): Promise<void>;
  once?(event: 'exit', listener: (code: number | null, signal?: string | null) => void): unknown;
  on?(event: 'exit', listener: (code: number | null, signal?: string | null) => void): unknown;
}

export interface TlsIdentityTrust {
  readonly identity: string;
  readonly trust: string;
}

export interface ChildStartOptions {
  network: 'loopback' | 'integrated-lan';
  tls?: TlsIdentityTrust;
}

export interface RuntimeSupervisorAdapters {
  settings: {
    start(): Promise<void>;
    probe(): Promise<unknown>;
    stop(): Promise<void>;
  };
  spawn: { start(role: RuntimeChildRole, options: ChildStartOptions): Promise<OwnedChild> };
  health: { check(role: RuntimeChildRole, child: OwnedChild, options?: ChildStartOptions): Promise<boolean> };
  tls?: { verify(configuration: TlsIdentityTrust): Promise<boolean> };
  restartDelayMs?: number;
  readinessTimeoutMs?: number;
  readinessIntervalMs?: number;
}

export interface ChildHealth {
  role: RuntimeChildRole;
  state: RuntimeChildState;
  healthy: boolean;
  restartCount: number;
  lastError?: unknown;
  pid?: number;
}

interface ChildRecord {
  state: RuntimeChildState;
  handle?: OwnedChild;
  restartCount: number;
  lastError?: unknown;
  queue: Promise<void>;
  generation: number;
  startOptions?: ChildStartOptions;
}

/** Process orchestration foundation. Settings is an independent, long-lived service adapter. */
export class RuntimeSupervisor {
  private readonly records: Record<RuntimeChildRole, ChildRecord> = {
    manager: { state: 'stopped', restartCount: 0, queue: Promise.resolve(), generation: 0 },
    player: { state: 'stopped', restartCount: 0, queue: Promise.resolve(), generation: 0 },
  };
  private settingsQueue: Promise<void> = Promise.resolve();
  private restartWork: Promise<void> = Promise.resolve();
  private settingsStarted = false;
  private closed = false;

  constructor(private readonly adapters: RuntimeSupervisorAdapters) {
    if (!adapters || !adapters.settings || !adapters.spawn || !adapters.health) throw new TypeError('Supervisor adapters are required');
  }

  startSettings(): Promise<void> {
    return this.enqueueSettings(async () => {
      if (this.closed) throw new Error('Supervisor is shut down');
      if (!this.settingsStarted) { await this.adapters.settings.start(); this.settingsStarted = true; }
    });
  }

  probeSettings(): Promise<unknown> {
    return this.enqueueSettings(async () => {
      if (!this.settingsStarted) throw new Error('Settings service is not running');
      return this.adapters.settings.probe();
    });
  }

  start(role: RuntimeChildRole, options: ChildStartOptions = { network: 'loopback' }): Promise<void> {
    return this.enqueueChild(role, async (record) => {
      if (this.closed) throw new Error('Supervisor is shut down');
      if (role === 'manager' && options.network === 'integrated-lan') {
        if (!options.tls || !options.tls.identity?.trim() || !options.tls.trust?.trim() || !this.adapters.tls) {
          throw new Error('Integrated LAN requires a TLS identity/trust verifier and supplied configuration');
        }
        if (!await this.adapters.tls.verify({ ...options.tls })) throw new Error('TLS identity/trust verification failed');
      }
      if (record.handle && record.state === 'running') return;
      if (record.handle) {
        // A previous child could not be confirmed stopped; terminate it before replacing it
        // so two children can never own the same listener port.
        try { await record.handle.stop(); record.handle = undefined; }
        catch (error) { record.state = 'failed'; record.lastError = error; throw error; }
      }
      record.state = 'starting'; record.lastError = undefined;
      const generation = ++record.generation;
      let handle: OwnedChild | undefined;
      try {
        handle = await this.adapters.spawn.start(role, { ...options });
        if (this.closed || record.generation !== generation || record.state !== 'starting') {
          await this.cleanupUnpublished(role, record, handle, new Error(`${role} start cancelled`));
          return;
        }
        let ready: boolean;
        try { ready = await this.waitForReadiness(role, handle, options, record, generation); }
        catch (error) { await this.cleanupUnpublished(role, record, handle, error); throw error; }
        if (!ready) {
          await this.cleanupUnpublished(role, record, handle, new Error(`${role} start cancelled`));
          return;
        }
        if (this.closed || record.generation !== generation || record.state !== 'starting') {
          await this.cleanupUnpublished(role, record, handle, new Error(`${role} start cancelled`));
          return;
        }
        record.handle = handle;
        record.startOptions = { ...options, ...(options.tls ? { tls: { ...options.tls } } : {}) };
        record.generation += 1;
        const runningGeneration = record.generation;
        record.state = 'running';
        const onExit = () => {
          if (record.generation !== runningGeneration || record.handle !== handle || this.closed) return;
          record.state = 'restarting';
          this.restartWork = this.restartWork.then(() => this.recover(role, runningGeneration), () => this.recover(role, runningGeneration));
        };
        if (handle.once) handle.once('exit', onExit);
        else handle.on?.('exit', onExit);
      } catch (error) {
        if (generation === record.generation && record.state === 'starting') { record.state = 'failed'; record.lastError = error; }
        throw error;
      }
    });
  }

  stop(role: RuntimeChildRole): Promise<void> {
    const current = this.records[role];
    if (current && (current.state === 'starting' || current.state === 'restarting')) {
      current.generation += 1;
      current.state = 'stopping';
    }
    return this.enqueueChild(role, async (record) => {
      const handle = record.handle;
      if (!handle) { if (record.state !== 'failed') record.state = 'stopped'; return; }
      record.state = 'stopping'; record.generation += 1;
      try { await handle.stop(); record.handle = undefined; record.state = 'stopped'; record.lastError = undefined; }
      catch (error) { record.state = 'failed'; record.lastError = error; throw error; }
    });
  }

  health(role: RuntimeChildRole): Promise<ChildHealth> {
    return this.enqueueChild(role, async (record) => {
      // A live owned child is probed again after a failed check: one transient miss must not
      // make the record permanently unhealthy while the caller counts consecutive misses.
      if ((record.state !== 'running' && record.state !== 'failed') || !record.handle) {
        return this.snapshot(role, record, false);
      }
      if (record.handle.isAlive && !record.handle.isAlive()) {
        record.state = 'failed'; record.lastError ??= new Error(`${role} owned child exited`);
        return this.snapshot(role, record, false);
      }
      try {
        const healthy = await this.adapters.health.check(role, record.handle, record.startOptions);
        if (healthy) {
          record.state = 'running'; record.lastError = undefined;
        } else {
          record.state = 'failed'; record.lastError ??= new Error(`${role} health check failed`);
        }
        return this.snapshot(role, record, healthy);
      } catch (error) {
        record.state = 'failed'; record.lastError ??= error;
        return this.snapshot(role, record, false);
      }
    });
  }

  async whenIdle(): Promise<void> {
    for (;;) {
      const pending = this.restartWork;
      await pending;
      if (pending === this.restartWork) return;
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    for (const record of Object.values(this.records)) {
      record.generation += 1;
      if (record.state !== 'stopped') record.state = 'stopping';
    }
    await Promise.all([this.stop('manager').catch(() => undefined), this.stop('player').catch(() => undefined)]);
    await this.whenIdle();
    await this.enqueueSettings(async () => {
      if (this.settingsStarted) { await this.adapters.settings.stop(); this.settingsStarted = false; }
    });
  }

  private async recover(role: RuntimeChildRole, generation: number): Promise<void> {
    const record = this.records[role];
    if (this.closed || record.generation !== generation || record.state !== 'restarting') return;
    const oldHandle = record.handle;
    if (oldHandle && (!oldHandle.isAlive || oldHandle.isAlive())) {
      try {
        if (!await this.adapters.health.check(role, oldHandle, record.startOptions)) throw new Error(`${role} exited unexpectedly`);
        record.state = 'running'; return;
      } catch (error) { record.lastError = error; }
    }
    const pause = this.adapters.restartDelayMs ?? 0;
    if (pause > 0) await new Promise<void>((resolve) => setTimeout(resolve, pause));
    if (this.closed || record.generation !== generation || record.state !== 'restarting') return;
    record.state = 'starting'; record.restartCount += 1;
    try {
      if (!record.startOptions) throw new Error('Previous child start options are unavailable');
      const handle = await this.adapters.spawn.start(role, record.startOptions);
      if (this.closed || record.generation !== generation || record.state !== 'starting') {
        await this.releaseOwnership(role, record, handle, new Error(`${role} recovery cancelled`));
        return;
      }
      let ready: boolean;
      try { ready = await this.waitForReadiness(role, handle, record.startOptions, record, generation); }
      catch (error) { await this.cleanupUnpublished(role, record, handle, error); throw error; }
      if (!ready) {
        await this.cleanupUnpublished(role, record, handle, new Error(`${role} recovery cancelled`));
        return;
      }
      if (this.closed || record.generation !== generation || record.state !== 'starting') {
        await this.releaseOwnership(role, record, handle, new Error(`${role} recovery cancelled`));
        return;
      }
      record.handle = handle; record.generation += 1; record.state = 'running'; record.lastError = undefined;
      const nextGeneration = record.generation;
      const onExit = () => {
        if (record.generation !== nextGeneration || record.handle !== handle || this.closed) return;
        record.state = 'restarting';
        this.restartWork = this.restartWork.then(() => this.recover(role, nextGeneration), () => this.recover(role, nextGeneration));
      };
      if (handle.once) handle.once('exit', onExit); else handle.on?.('exit', onExit);
    } catch (error) {
      if (!this.closed && record.generation === generation && record.state === 'starting') {
        record.state = 'failed'; record.lastError = error;
      }
    }
  }

  private async cleanupUnpublished(role: RuntimeChildRole, record: ChildRecord, handle: OwnedChild, cause: unknown): Promise<void> {
    await this.releaseOwnership(role, record, handle, cause);
    if (record.handle === handle) throw record.lastError;
  }

  /** Stops an unpublished child, keeping ownership of it when termination is not confirmed. */
  private async releaseOwnership(role: RuntimeChildRole, record: ChildRecord, handle: OwnedChild, cause: unknown): Promise<void> {
    try { await handle.stop(); }
    catch (cleanupError) {
      // Keep ownership of the child whose termination could not be confirmed, so a later
      // stop()/shutdown() still reaches it instead of leaving an untracked process behind.
      record.handle = handle;
      record.state = 'failed';
      record.lastError = new AggregateError([cause, cleanupError], `${role} child cleanup failed; runtime state is uncertain`);
    }
  }

  private async waitForReadiness(
    role: RuntimeChildRole,
    handle: OwnedChild,
    options: ChildStartOptions,
    record: ChildRecord,
    generation: number,
  ): Promise<boolean> {
    const timeoutMs = this.adapters.readinessTimeoutMs ?? 30_000;
    const intervalMs = this.adapters.readinessIntervalMs ?? 250;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || !Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new TypeError('Readiness timeout and interval must be positive numbers');
    }
    const deadline = Date.now() + timeoutMs;
    let lastError: unknown;
    for (;;) {
      if (this.closed || record.generation !== generation || record.state !== 'starting') return false;
      if (handle.isAlive && !handle.isAlive()) throw new Error(`${role} owned child exited before readiness`);
      try {
        if (await this.adapters.health.check(role, handle, options)) return true;
        lastError = new Error(`${role} is not healthy yet`);
      } catch (error) { lastError = error; }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        const error = new Error(`${role} readiness check failed within ${timeoutMs}ms${lastError ? `: ${String((lastError as Error).message || lastError)}` : ''}`);
        (error as Error & { cause?: unknown }).cause = lastError;
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(intervalMs, remainingMs)));
    }
  }

  private snapshot(role: RuntimeChildRole, record: ChildRecord, healthy: boolean): ChildHealth {
    return { role, state: record.state, healthy: healthy && record.state === 'running', restartCount: record.restartCount,
      ...(record.handle?.pid === undefined ? {} : { pid: record.handle.pid }),
      ...(record.lastError === undefined ? {} : { lastError: record.lastError }) };
  }

  private enqueueChild<T>(role: RuntimeChildRole, operation: (record: ChildRecord) => Promise<T>): Promise<T> {
    const record = this.records[role];
    if (!record) return Promise.reject(new TypeError(`Unknown child role: ${String(role)}`));
    const run = record.queue.then(() => operation(record));
    record.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private enqueueSettings<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.settingsQueue.then(operation);
    this.settingsQueue = run.then(() => undefined, () => undefined);
    return run;
  }
}

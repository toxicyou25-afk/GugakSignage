/* SPDX-License-Identifier: Apache-2.0 */

/** Runtime snapshot supplied by the single authoritative reconciler. */
export interface RuntimeTransitionState {
  managerEnabled: boolean;
  playerEnabled: boolean;
  /** LAN connection intent; Player-only mode may retain it without a Manager listener. */
  lanEnabled: boolean;
  autoStartEnabled: boolean;
}

export type RuntimeResource = 'manager' | 'player' | 'lan' | 'autoStart';
export type RuntimeStateKey = keyof RuntimeTransitionState;
export type RuntimeNetwork = 'loopback' | 'integrated-lan';

/** Injected runtime capabilities. This module performs no platform operations. */
export interface RuntimeTransitionCapabilities {
  startManager(network: RuntimeNetwork): Promise<void>;
  stopManager(): Promise<void>;
  startPlayer(network: RuntimeNetwork): Promise<void>;
  stopPlayer(): Promise<void>;
  /** Controls only this application's owned scheduled task and verifies its effective state. */
  setOwnedAutoStart(enabled: boolean): Promise<void>;
}

export interface RuntimeTransitionOptions {
  tlsIdentityAvailable: boolean;
}

export interface RuntimeTransitionFailure {
  cause: unknown;
  failedResource: RuntimeResource;
  /** Successfully completed calls before failure; the failing call may also have partial effects. */
  completed: RuntimeResource[];
  /** All these resources may differ from the supplied snapshot; no state is inferred. */
  stateMayDiffer: RuntimeResource[];
}

/** Rejected before any runtime operation; callers may safely clear the pending marker. */
export class RuntimeTransitionPreconditionError extends Error {
  readonly stateMayDiffer = false;
  constructor(message: string) { super(message); this.name = 'RuntimeTransitionPreconditionError'; }
}

export class RuntimeTransitionError extends Error {
  readonly failure: RuntimeTransitionFailure;

  constructor(failure: RuntimeTransitionFailure) {
    super(`Runtime transition failed while changing ${failure.failedResource}`);
    this.name = 'RuntimeTransitionError';
    this.failure = failure;
  }
}

interface Operation {
  resource: RuntimeResource;
  key: RuntimeStateKey;
  apply: () => Promise<void>;
}

const RESOURCE_FOR_KEY: Record<RuntimeStateKey, RuntimeResource> = {
  managerEnabled: 'manager', playerEnabled: 'player', lanEnabled: 'lan', autoStartEnabled: 'autoStart',
};

function validateState(state: RuntimeTransitionState): void {
  if (!state || Object.values(RESOURCE_FOR_KEY).some((_, index) => {
    const key = Object.keys(RESOURCE_FOR_KEY)[index] as RuntimeStateKey;
    return typeof state[key] !== 'boolean';
  })) throw new TypeError('Runtime transition state must contain four booleans');
}

function plan(
  current: RuntimeTransitionState,
  desired: RuntimeTransitionState,
  capabilities: RuntimeTransitionCapabilities,
): Operation[] {
  const ops: Operation[] = [];
  const lanChanged = current.lanEnabled !== desired.lanEnabled;
  const managerChanged = current.managerEnabled !== desired.managerEnabled;
  const managerNeedsChange = managerChanged || (desired.managerEnabled && lanChanged);
  const playerNeedsChange = current.playerEnabled !== desired.playerEnabled ||
    (desired.playerEnabled && (lanChanged || managerChanged));
  const managerResource: RuntimeResource = 'manager';
  const playerResource: RuntimeResource = 'player';
  const managerNetwork: RuntimeNetwork = desired.lanEnabled ? 'integrated-lan' : 'loopback';
  const playerNetwork: RuntimeNetwork = desired.lanEnabled ? 'integrated-lan' : 'loopback';

  // Stop the local Player first when its Manager URL/network is changing, then
  // restart Manager on the target binding and only reconnect Player after health succeeds.
  if (playerNeedsChange && current.playerEnabled) {
    ops.push({ resource: playerResource, key: lanChanged ? 'lanEnabled' : managerChanged ? 'managerEnabled' : 'playerEnabled', apply: capabilities.stopPlayer });
  }
  if (managerNeedsChange && current.managerEnabled) {
    ops.push({ resource: managerResource, key: lanChanged ? 'lanEnabled' : 'managerEnabled', apply: capabilities.stopManager });
  }
  if (managerNeedsChange && desired.managerEnabled) {
    ops.push({ resource: managerResource, key: lanChanged ? 'lanEnabled' : 'managerEnabled', apply: () => capabilities.startManager(managerNetwork) });
  }
  if (playerNeedsChange && desired.playerEnabled) {
    ops.push({ resource: playerResource, key: lanChanged ? 'lanEnabled' : managerChanged ? 'managerEnabled' : 'playerEnabled', apply: () => capabilities.startPlayer(playerNetwork) });
  }
  if (current.autoStartEnabled !== desired.autoStartEnabled) {
    ops.push({ resource: 'autoStart', key: 'autoStartEnabled', apply: () => capabilities.setOwnedAutoStart(desired.autoStartEnabled) });
  }
  return ops;
}

/** Serial transition executor. The caller remains responsible for recovery and persistence. */
export class RuntimeTransitionAdapter {
  private queue: Promise<void> = Promise.resolve();
  private authoritative?: RuntimeTransitionState;
  private needsReconciliation = false;

  constructor(private readonly capabilities: RuntimeTransitionCapabilities) {}

  apply(
    currentInput: RuntimeTransitionState,
    desiredInput: RuntimeTransitionState,
    options: RuntimeTransitionOptions,
  ): Promise<RuntimeTransitionState> {
    // Snapshot inputs now so caller mutation cannot alter a queued request.
    const current = { ...currentInput };
    const desired = { ...desiredInput };
    const run = this.queue.then(() => this.applySerial(current, desired, options));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /** Reset the baseline only after the caller has freshly observed runtime state. */
  reconcile(observed: RuntimeTransitionState): void {
    validateState(observed);
    this.authoritative = { ...observed };
    this.needsReconciliation = false;
  }

  private async applySerial(
    current: RuntimeTransitionState,
    desired: RuntimeTransitionState,
    options: RuntimeTransitionOptions,
  ): Promise<RuntimeTransitionState> {
    validateState(current);
    validateState(desired);
    if (this.needsReconciliation) {
      throw new Error('Runtime state is uncertain; reconcile from a fresh observation before applying changes');
    }
    if (this.authoritative && !sameState(current, this.authoritative)) {
      throw new RuntimeTransitionPreconditionError('Stale runtime snapshot; reconcile from the latest authoritative state');
    }
    if (desired.managerEnabled && desired.lanEnabled && !options.tlsIdentityAvailable) {
      throw new RuntimeTransitionPreconditionError('Cannot enable LAN listener without an available TLS identity');
    }

    const completed: RuntimeResource[] = [];
    let active: Operation | undefined;
    for (const operation of plan(current, desired, this.capabilities)) {
      active = operation;
      try {
        await operation.apply();
        completed.push(operation.resource);
      } catch (cause) {
        this.needsReconciliation = true;
        const uncertain = new Set<RuntimeResource>(completed);
        uncertain.add(operation.resource);
        if (current.lanEnabled !== desired.lanEnabled) uncertain.add('lan');
        throw new RuntimeTransitionError({
          cause,
          failedResource: operation.resource,
          completed: [...completed],
          stateMayDiffer: [...uncertain],
        });
      }
    }
    this.authoritative = { ...desired };
    return { ...desired };
  }
}

function sameState(left: RuntimeTransitionState, right: RuntimeTransitionState): boolean {
  return left.managerEnabled === right.managerEnabled &&
    left.playerEnabled === right.playerEnabled && left.lanEnabled === right.lanEnabled &&
    left.autoStartEnabled === right.autoStartEnabled;
}

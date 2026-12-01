// SPDX-License-Identifier: Apache-2.0
import { verifyRuntimeManagerProcessIdentity } from './watchdog-role.mjs';

/**
 * Raised when a previously owned Manager process cannot be proven stopped.
 * Callers must fail closed: a Manager that may still be running must never be
 * reported as disabled, and a Player-only runtime must not start beside it.
 */
export class ManagerRetirementUncertainError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'ManagerRetirementUncertainError';
    this.code = 'MANAGER_RETIREMENT_UNCERTAIN';
    if (details.pid !== undefined) this.pid = details.pid;
    if (details.cause !== undefined) this.cause = details.cause;
  }
}

/**
 * Find the identity expectation the live process satisfies.
 *
 * The watchdog only ever spawns a Manager from a known node binary running
 * `dist/server.js`: runtime-settings installs use `process.execPath`, legacy
 * installs use the recorded `nodePath`. Both are accepted so a stale recorded
 * `nodePath` can never turn an owned process into an unverifiable one.
 */
function matchedIdentity(processInfo, expected) {
  const nodePaths = [...new Set([...(expected.nodePaths || []), expected.nodePath].filter(Boolean))];
  for (const nodePath of nodePaths) {
    const candidate = { nodePath, serverPath: expected.serverPath };
    if (verifyRuntimeManagerProcessIdentity(processInfo, candidate)) return candidate;
  }
  return null;
}

/**
 * Only a process that cannot be a node Manager at all proves the recorded
 * Manager exited. Any live node process that matches no accepted identity may
 * be our Manager under an unrecorded node path, so it stays ambiguous.
 */
function cannotBeManager(processInfo) {
  const executable = String(processInfo?.executablePath || '');
  const basename = executable.split(/[\\/]/u).pop();
  return !/^node(\.exe)?$/iu.test(basename);
}

/**
 * Stop the Manager process a previous watchdog run recorded in its state file.
 *
 * Manager preference "off" must never leave that process running and must never
 * adopt it as the active runtime. Ownership is verified before the kill so a
 * reused PID is not terminated; anything we cannot confirm is reported as
 * uncertain instead of being treated as stopped.
 *
 * @returns {{ pid: number, outcome: 'absent' | 'replaced' | 'terminated' }}
 *   absent   - nothing is alive at the recorded PID.
 *   replaced - the live PID provably cannot be a node Manager, so the recorded
 *              Manager already exited without being terminated.
 *   terminated - an owned Manager was stopped and confirmed gone.
 */
export async function retirePreviousManagerProcess(options) {
  const {
    previousPid,
    expected,
    isAlive,
    readProcessInfo,
    stopProcess,
    terminationTimeoutMs = 5000,
    terminationPollMs = 100,
    readAttempts = 2,
    readRetryDelayMs = 250,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = options;
  const pid = Number(previousPid || 0);
  if (!Number.isInteger(pid) || pid <= 0 || !isAlive(pid)) return { pid, outcome: 'absent' };
  if (!expected?.serverPath || !(expected.nodePaths?.length || expected.nodePath)) {
    throw new ManagerRetirementUncertainError('previously owned Manager ownership cannot be verified without expected paths', { pid });
  }
  let processInfo;
  let readError;
  for (let attempt = 0; attempt < Math.max(1, readAttempts); attempt += 1) {
    try {
      processInfo = await readProcessInfo(pid);
      readError = undefined;
      break;
    } catch (error) {
      // A slow process query must not turn a live owned Manager into an
      // unverified one on the first transient failure.
      readError = error;
      if (attempt + 1 < readAttempts) await sleep(readRetryDelayMs);
    }
  }
  if (readError) {
    throw new ManagerRetirementUncertainError('previously owned Manager ownership could not be verified', { pid, cause: readError });
  }
  if (processInfo === null) return { pid, outcome: 'absent' };
  const identity = matchedIdentity(processInfo, expected);
  if (!identity) {
    if (cannotBeManager(processInfo)) return { pid, outcome: 'replaced' };
    throw new ManagerRetirementUncertainError(
      'previously owned Manager ownership is ambiguous: the recorded PID is a node process that matches no owned Manager identity',
      { pid },
    );
  }
  try {
    await stopProcess({ pid, adopted: true, __managerIdentityExpectation: identity });
  } catch (error) {
    throw new ManagerRetirementUncertainError(`previously owned Manager could not be stopped: ${error.message}`, { pid, cause: error });
  }
  const deadline = Date.now() + terminationTimeoutMs;
  while (isAlive(pid)) {
    if (Date.now() >= deadline) {
      throw new ManagerRetirementUncertainError('previously owned Manager did not terminate', { pid });
    }
    await sleep(terminationPollMs);
  }
  return { pid, outcome: 'terminated' };
}

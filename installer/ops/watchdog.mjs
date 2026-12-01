// SPDX-License-Identifier: Apache-2.0
import fs from 'node:fs';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import {
  createFullscreenPlayerWindows,
  playerWindowTargetsAreCurrent,
  readTargetsForPlayerReconciliation,
  selectPlayerHealthTargets,
} from './player-windows.mjs';
import { classifyPlayerState } from './watchdog-health.mjs';
import { openAdminOnStartup } from './admin-startup.mjs';
import { verifyAdoptedPlayerStillOwned, verifyPlayerProcessIdentity } from './player-adoption.mjs';
import { createServerChildEnvironment, managerHealthCaCertificates, resolveWatchdogHealthTarget, resolveWatchdogRole, shouldAutoStartPlayerBrowser, verifyRuntimeManagerProcessIdentity } from './watchdog-role.mjs';
import { retirePreviousManagerProcess } from './watchdog-runtime-manager.mjs';
import {
  clearPlayerCommand,
  desiredAfterBrowserExit,
  isPlayerCommandCurrent,
  readPlayerCommand,
  readPlayerState,
  readScreenTargetAssignment,
  readServerInstance,
  writePlayerState as persistPlayerState,
} from './player-state.mjs';

const execFileAsync = promisify(execFile);

function checkedPort(value, fallback, label) {
  const port = Number(value ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`${label} must be a valid TCP port.`);
  return port;
}

const installDir = path.resolve(import.meta.dirname, '..');
const configPath = path.join(installDir, 'install.json');
const config = JSON.parse(fs.readFileSync(configPath, 'utf8').replace(/^\uFEFF/, ''));
const runtimeSettingsEnabled = config.runtimeSettingsVersion === 1;
const managerPort = checkedPort(config.port, 3000, 'Manager port');
const playerHostPort = checkedPort(config.playerHostPort, 43127, 'Player Host port');
const localSettingsPort = checkedPort(config.localSettingsPort, 43128, 'Local settings port');
if (runtimeSettingsEnabled && new Set([managerPort, playerHostPort, localSettingsPort]).size !== 3) {
  throw new Error('Manager, Player Host, and local settings ports must be distinct.');
}
const runtimePreferencesFile = path.join(config.dataDir, 'control', 'runtime-preferences.json');
const runtimeTransitionMarker = runtimePreferencesFile + '.transition-pending';
const roleConfig = resolveWatchdogRole(config);
const { role, serverEntry, healthService, healthPort, playerUrl: configuredPlayerUrl, playerAutoStart, managerUrl, managerCaFile } = roleConfig;
const configuredWatchdog = config.watchdog || {};
// The LAN Manager health endpoint requires a local TLS identity and base URL. A
// remote Player-only installation keeps the integrated role without either, so
// resolve the local Manager target only when a local Manager health check runs.
let localManagerHealthTargetCache = null;
function resolveLocalManagerHealthTarget() {
  if (!localManagerHealthTargetCache) localManagerHealthTargetCache = resolveWatchdogHealthTarget(config, roleConfig);
  return localManagerHealthTargetCache;
}
const watchdogConfig = {
  healthIntervalMs: 5000,
  browserCheckIntervalMs: 15000,
  serverStartupGraceMs: 120000,
  browserStartupGraceMs: 120000,
  browserTargetMissingGraceMs: 15000,
  serverHealthFailureThreshold: 5,
  browserHealthFailureThreshold: 3,
  serverHeartbeatMaxAgeMs: 90000,
  serverBackoffInitialMs: 2000,
  serverBackoffMaxMs: 60000,
  browserBackoffInitialMs: 3000,
  browserBackoffMaxMs: 60000,
  maxConsecutiveFailures: 8,
  stableResetMs: 60000,
  logMaxBytes: 5 * 1024 * 1024,
  ...configuredWatchdog,
};

const logDir = path.resolve(config.logDir || path.join(config.dataDir, 'logs'));
const controlDir = path.join(config.dataDir, 'control');
fs.mkdirSync(logDir, { recursive: true });
fs.mkdirSync(controlDir, { recursive: true });

const watchdogStartedAt = new Date(Date.now() - (process.uptime() * 1000)).toISOString();
const logPath = path.join(logDir, 'watchdog.log');
const serverStdoutPath = path.join(logDir, 'server.stdout.log');
const serverStderrPath = path.join(logDir, 'server.stderr.log');
const playerHostStdoutPath = path.join(logDir, 'player-host.stdout.log');
const playerHostStderrPath = path.join(logDir, 'player-host.stderr.log');
const logSizes = new Map();

function rotateLog(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < watchdogConfig.logMaxBytes) {
      logSizes.set(filePath, stat.size);
      return;
    }
    const previous = filePath + '.1';
    fs.rmSync(previous, { force: true });
    try {
      fs.renameSync(filePath, previous);
    } catch {
      fs.truncateSync(filePath, 0);
    }
  } catch {
    // A missing log starts at size zero.
  }
  try {
    logSizes.set(filePath, fs.statSync(filePath).size);
  } catch {
    logSizes.set(filePath, 0);
  }
}

function appendRotating(filePath, data) {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  let size = logSizes.get(filePath);
  if (size === undefined) {
    try { size = fs.statSync(filePath).size; } catch { size = 0; }
  }
  if (size + buffer.length > watchdogConfig.logMaxBytes) {
    const previous = filePath + '.1';
    try { fs.rmSync(previous, { force: true }); } catch {}
    try {
      fs.renameSync(filePath, previous);
    } catch {
      try {
        fs.truncateSync(filePath, 0);
      } catch {
        return;
      }
    }
    size = 0;
  }
  fs.appendFileSync(filePath, buffer);
  logSizes.set(filePath, size + buffer.length);
}

rotateLog(logPath);
rotateLog(serverStdoutPath);
rotateLog(serverStderrPath);
rotateLog(playerHostStdoutPath);
rotateLog(playerHostStderrPath);

function writeLog(level, message, details) {
  const suffix = details === undefined ? '' : ' ' + JSON.stringify(details);
  const line = new Date().toISOString() + ' [' + level + '] ' + message + suffix + '\n';
  try {
    appendRotating(logPath, line);
  } catch {
    // Logging failure must not terminate the supervisor.
  }
}

const lockPath = path.join(logDir, 'watchdog.lock');
try {
  const existingPid = Number.parseInt(fs.readFileSync(lockPath, 'utf8'), 10);
  if (Number.isInteger(existingPid) && existingPid > 0) {
    try {
      process.kill(existingPid, 0);
      appendRotating(logPath, new Date().toISOString() + ' [INFO] watchdog already running ' + existingPid + '\n');
      process.exit(0);
    } catch {
      fs.rmSync(lockPath, { force: true });
    }
  }
} catch {
  // No previous lock.
}
fs.writeFileSync(lockPath, String(process.pid), 'utf8');

const stopRequestPath = path.join(controlDir, 'stop.request');
const statePath = path.join(logDir, 'watchdog-state.json');
const persistedPlayerState = readPlayerState(config.dataDir);
const hasPersistedPlayerHostState = persistedPlayerState.playerUrl === `http://127.0.0.1:${playerHostPort}/player/` ||
  (runtimeSettingsEnabled && persistedPlayerState.playerUrl === configuredPlayerUrl);
let previousState = null;
try {
  previousState = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, ''));
} catch {
  // First start or an incomplete state file.
}

let server = null;
let browser = null;
let playerHostPid = null;
let runtimePreferences = null;
let runtimeLegacyPreferences = null;
let runtimeTransitionTarget = null;
/** True while a settings transition or reconciliation owns the runtime state. */
let runtimeTransitionBusy = false;
let runtimeSupervisor = null;
let runtimeTransition = null;
let runtimeModules = null;
let runtimeAppConfig = null;
let runtimeTlsFiles = null;
let localSettingsServer = null;
let localSettingsDb = null;
let serverStartedAt = 0;
let browserStartedAt = 0;
let serverHealthySince = 0;
let browserHealthySince = 0;
let serverHealthMisses = 0;
let browserHealthMisses = 0;
let serverFailures = 0;
let browserFailures = 0;
let serverRestartTimer = null;
let browserRestartTimer = null;
let serverActionBusy = false;
let browserActionBusy = false;
let shuttingDown = false;
let halted = false;
let haltedReason = null;
let haltedComponent = null;
let stoppedReason = null;
let lastServerHealthyAt = null;
let lastBrowserCheckAt = null;
let lastBrowserState = null;
let lastBrowserStateKind = null;
let lastBrowserResponsive = null;
let previousServerChecked = false;
let previousManagerRetirement = null;
let managerRetirementUncertain = false;
const adminStartupState = { attempted: false };
const playerStartupState = { attempted: false };
let playerDesired = persistedPlayerState.desired === 'running' ? 'running' : 'stopped';
const persistedAssignment = role === 'player-host' || runtimeSettingsEnabled ? readScreenTargetAssignment(config.dataDir) : null;
let playerDeviceId = persistedAssignment?.deviceId || persistedPlayerState.deviceId;
let playerUrl = runtimeSettingsEnabled
  ? normalizeRuntimePlayerUrl(persistedPlayerState.playerUrl || configuredPlayerUrl)
  : role === 'player-host' ? configuredPlayerUrl : (persistedPlayerState.playerUrl || configuredPlayerUrl);
let playerScreenTargets = persistedAssignment?.screenTargets ||
  (role !== 'player-host' && hasPersistedPlayerHostState ? [] : persistedPlayerState.screenTargets) || [];
let playerWindowSetupPending = playerScreenTargets.length > 0;
let playerWindowConfiguredTargets = null;
let lastScreenWindowCheckAt = 0;
let playerLastError = persistedPlayerState.lastError;
let playerLastExit = null;
let playerCommandBusy = false;
let currentServerInstanceId = null;

function writeState() {
  const state = {
    schemaVersion: 2,
    watchdogPid: process.pid,
    watchdogStartedAt,
    serverPid: server?.pid ?? null,
    browserPid: browser?.pid ?? null,
    serverState: server ? 'running' : 'stopped',
    browserState: browser ? 'running' : 'stopped',
    playerHostPid,
    localSettingsPort: runtimeSettingsEnabled ? localSettingsPort : null,
    runtimePreferences: runtimePreferences ? { ...runtimePreferences } : null,
    serverStartedAt: serverStartedAt ? new Date(serverStartedAt).toISOString() : null,
    browserStartedAt: browserStartedAt ? new Date(browserStartedAt).toISOString() : null,
    lastServerHealthyAt,
    lastBrowserCheckAt,
    lastBrowserState,
    lastBrowserStateKind,
    lastBrowserResponsive,
    playerDesired,
    playerDeviceId,
    playerUrl,
    screenTargetCount: playerScreenTargets.length,
    serverInstanceId: currentServerInstanceId,
    serverHealthMisses,
    browserHealthMisses,
    serverFailures,
    browserFailures,
    halted,
    haltedReason,
    haltedComponent,
    stoppedReason,
    managerRetirementUncertain,
    previousManagerRetirement,
    updatedAt: new Date().toISOString(),
  };
  const temporary = statePath + '.tmp';
  try {
    const json = JSON.stringify(state, null, 2);
    fs.writeFileSync(temporary, json, 'utf8');
    try {
      fs.renameSync(temporary, statePath);
    } catch {
      fs.rmSync(statePath, { force: true });
      fs.renameSync(temporary, statePath);
    }
  } catch (error) {
    writeLog('WARN', 'state file write failed', { message: error.message });
  }
}

function writePlayerState() {
  try {
    persistPlayerState(config.dataDir, {
      schemaVersion: 1,
      desired: playerDesired,
      running: Boolean(browser && browserStartedAt),
      pid: browser?.pid ?? null,
      startedAt: browserStartedAt ? new Date(browserStartedAt).toISOString() : null,
      deviceId: playerDeviceId,
      playerUrl,
      screenTargets: playerScreenTargets,
      lastError: playerLastError,
      updatedAt: new Date().toISOString(),
      ...(playerLastExit ? { lastExit: playerLastExit } : {}),
    });
  } catch (error) {
    writeLog('WARN', 'player state write failed', { message: error.message });
  }
}

function normalizeRuntimePlayerUrl(value) {
  const fallback = `http://127.0.0.1:${playerHostPort}/player/`;
  try {
    const url = new URL(String(value || fallback));
    const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === '::1';
    if (!loopback || url.pathname !== '/player/' || url.username || url.password) return fallback;
    url.protocol = 'http:';
    url.hostname = '127.0.0.1';
    url.port = String(playerHostPort);
    return url.toString();
  } catch { return fallback; }
}

function runtimeManagerBaseUrl() {
  return String(config.managerBaseUrl || process.env.GUGAK_MANAGER_BASE_URL || '').trim();
}

function runtimeRemoteManagerUrl() {
  return String(config.managerUrl || process.env.GUGAK_MANAGER_URL || runtimeManagerBaseUrl()).trim();
}

function runtimeManagerHealthTarget(network) {
  const managerConfig = {
    ...config,
    role: 'manager',
    mode: network === 'integrated-lan' ? 'lan' : 'standalone',
    port: managerPort,
    managerBaseUrl: runtimeManagerBaseUrl(),
    tlsCertFile: runtimeTlsFiles?.caFile || runtimeTlsFiles?.certificateFile,
  };
  return resolveWatchdogHealthTarget(managerConfig, resolveWatchdogRole(managerConfig));
}

function verifyRuntimeManagerTls(configuration) {
  if (!runtimeTlsFiles?.certificateFile || !runtimeTlsFiles.privateKeyFile || !runtimeTlsFiles.caFile ||
      path.resolve(configuration.identity) !== path.resolve(runtimeTlsFiles.certificateFile) ||
      path.resolve(configuration.trust) !== path.resolve(runtimeTlsFiles.caFile)) return false;
  try {
    const certificatePem = fs.readFileSync(runtimeTlsFiles.certificateFile, 'utf8');
    const privateKeyPem = fs.readFileSync(runtimeTlsFiles.privateKeyFile, 'utf8');
    const caPem = fs.readFileSync(runtimeTlsFiles.caFile, 'utf8');
    const certificate = new X509Certificate(certificatePem);
    const privateKey = createPrivateKey(privateKeyPem);
    if (!certificate.checkPrivateKey(privateKey)) return false;
    const managerUrl = new URL(runtimeManagerBaseUrl());
    if (managerUrl.protocol !== 'https:') return false;
    const hostMatches = isIP(managerUrl.hostname)
      ? Boolean(certificate.checkIP(managerUrl.hostname))
      : Boolean(certificate.checkHost(managerUrl.hostname));
    if (!hostMatches) return false;
    tls.createSecureContext({ cert: certificatePem, key: privateKeyPem, ca: caPem });
    return true;
  } catch { return false; }
}

async function fetchHealthTarget(target, service) {
  const data = target.caFile
    ? await new Promise((resolve, reject) => {
      const request = https.get(target.url, {
        ca: managerHealthCaCertificates(tls, fs.readFileSync(target.caFile, 'utf8')),
        servername: target.servername,
        timeout: 2500,
      }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { body += chunk; });
        response.on('end', () => {
          if (response.statusCode < 200 || response.statusCode >= 300) return reject(new Error('HTTP ' + response.statusCode));
          try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
        });
      });
      request.on('timeout', () => request.destroy(new Error('Health probe timeout')));
      request.on('error', reject);
    })
    : await (async () => {
      const response = await fetch(target.url, { signal: AbortSignal.timeout(2500) });
      if (!response.ok) throw new Error('HTTP ' + response.status);
      return response.json();
    })();
  if (!data.ok || data.service !== service) throw new Error('unexpected health payload');
  return data;
}

function delayForFailures(count, initial, maximum) {
  return Math.min(initial * (2 ** Math.max(0, count - 1)), maximum);
}

function clearTimer(timer) {
  if (timer) clearTimeout(timer);
}

function processIsAlive(processId) {
  if (!Number.isInteger(processId) || processId <= 0) return false;
  try {
    process.kill(processId, 0);
    return true;
  } catch {
    return false;
  }
}

async function readWindowsProcessInfo(processId) {
  if (process.platform !== 'win32' || !Number.isInteger(processId) || processId <= 0) return null;
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    `$process = Get-CimInstance Win32_Process -Filter "ProcessId = ${processId}"`,
    'if (-not $process) { exit 3 }',
    '$result = [ordered]@{ executablePath = [string]$process.ExecutablePath; commandLine = [string]$process.CommandLine; creationDate = ([DateTime]$process.CreationDate).ToUniversalTime().ToString("o") }',
    '$result | ConvertTo-Json -Compress',
  ].join('; ');
  try {
    const { stdout } = await execFileAsync(powershell, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script,
    ], { windowsHide: true, timeout: 6000, maxBuffer: 1024 * 1024 });
    const output = String(stdout || '').replace(/^\uFEFF/, '').trim();
    return output ? JSON.parse(output) : null;
  } catch (error) {
    if (error?.code === 3) return null;
    throw error;
  }
}

async function readCdpTargets() {
  const response = await fetch(`http://127.0.0.1:${config.debugPort}/json/list`, {
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error(`CDP HTTP ${response.status}`);
  return response.json();
}

let nativeMonitorModulePromise = null;

async function discoverPlayerMonitors() {
  nativeMonitorModulePromise ||= import(pathToFileURL(path.join(installDir, 'dist', 'native-monitors.js')).href);
  const module = await nativeMonitorModulePromise;
  return module.discoverNativeMonitors(process.platform, installDir);
}

function isPlayerPageTarget(target) {
  const playerBase = String(playerUrl || config.playerUrl).split('?')[0];
  return target?.type === 'page' && typeof target.url === 'string' && target.url.startsWith(playerBase);
}

function isFallbackPlayerTarget(target) {
  if (!isPlayerPageTarget(target)) return false;
  try { return !new URL(target.url).searchParams.has('display'); } catch { return false; }
}

async function readBrowserDebuggerUrl() {
  const response = await fetch(`http://127.0.0.1:${config.debugPort}/json/version`, {
    signal: AbortSignal.timeout(2500),
  });
  if (!response.ok) throw new Error('CDP version endpoint failed.');
  const value = await response.json();
  if (typeof value.webSocketDebuggerUrl !== 'string') throw new Error('CDP browser endpoint is missing.');
  return value.webSocketDebuggerUrl;
}

async function retainFallbackCanvas(existingTargets) {
  try {
    const pages = (existingTargets || await readCdpTargets()).filter(isPlayerPageTarget);
    const fallback = pages.find(isFallbackPlayerTarget);
    return await createFullscreenPlayerWindows({
      webSocketDebuggerUrl: await readBrowserDebuggerUrl(),
      basePlayerUrl: playerUrl || config.playerUrl,
      fallbackTargetId: fallback?.id || '',
      closeFallback: false,
      screenTargets: [],
      existingTargets: pages.map((target) => ({ id: target.id, url: target.url })),
    });
  } catch (error) {
    writeLog('WARN', 'fallback player canvas could not be reconciled', { message: error.message });
    return { success: false, error: 'fallback-canvas-reconcile-failed' };
  }
}

async function configurePlayerWindows(existingTargets) {
  if (!playerScreenTargets.length) {
    if (playerWindowSetupPending) {
      const result = await retainFallbackCanvas(existingTargets);
      if (!result.success) {
        playerLastError = '이전 모니터별 재생 창을 정리하지 못했습니다.';
        writeState();
        writePlayerState();
        return false;
      }
      writeLog('INFO', 'cleared remote display assignments and closed stale player windows');
    }
    playerWindowSetupPending = false;
    playerWindowConfiguredTargets = null;
    playerLastError = null;
    return true;
  }
  lastScreenWindowCheckAt = Date.now();
  let discovered;
  try {
    discovered = await discoverPlayerMonitors();
  } catch (error) {
    await retainFallbackCanvas(existingTargets);
    playerWindowSetupPending = true;
    playerLastError = '실제 모니터 정보를 확인하지 못해 기본 화면으로 재생합니다.';
    writeLog('WARN', 'physical monitor lookup failed; retaining fallback player canvas', { message: error.message });
    writeState();
    writePlayerState();
    return false;
  }
  if (!discovered.supported || discovered.error) {
    await retainFallbackCanvas(existingTargets);
    playerWindowSetupPending = true;
    playerLastError = '실제 모니터 정보를 확인하지 못해 기본 화면으로 재생합니다.';
    writeLog('WARN', 'physical monitor lookup unavailable; retaining fallback player canvas');
    writeState();
    writePlayerState();
    return false;
  }
  const byId = new Map(discovered.monitors.filter((monitor) => monitor.bindingId).map((monitor) => [monitor.bindingId, monitor]));
  const targets = [];
  const missing = [];
  for (const assignment of playerScreenTargets) {
    const monitor = byId.get(assignment.nativeMonitorId);
    if (!monitor) {
      missing.push(assignment.displayId);
      continue;
    }
    targets.push({ ...assignment, bounds: monitor.bounds });
  }
  const complete = missing.length === 0 && targets.length === playerScreenTargets.length;
  const targetRead = await readTargetsForPlayerReconciliation(existingTargets, readCdpTargets);
  if (!targetRead.targets) {
    playerWindowSetupPending = true;
    playerLastError = '모니터별 재생 창을 준비하는 중입니다.';
    writeLog('INFO', 'browser CDP targets are not ready; monitor window setup will retry', {
      message: targetRead.error?.message || 'CDP target list unavailable',
    });
    writeState();
    writePlayerState();
    return false;
  }
  const pages = targetRead.targets.filter(isPlayerPageTarget);
  if (!playerWindowSetupPending && playerWindowTargetsAreCurrent(playerWindowConfiguredTargets, targets, pages)) {
    playerLastError = null;
    return true;
  }
  if (!complete || !targets.length) {
    const fallback = await retainFallbackCanvas(pages);
    playerWindowSetupPending = true;
    playerWindowConfiguredTargets = null;
    playerLastError = targets.length
      ? '일부 배정 모니터가 연결되지 않아 기본 화면으로 재생합니다.'
      : '배정된 모니터가 연결되지 않아 기본 화면으로 재생합니다.';
    writeLog(fallback.success ? 'WARN' : 'ERROR', 'physical monitor assignments are incomplete; using the fallback player canvas', {
      assignedDisplays: playerScreenTargets.length,
      connectedDisplays: targets.length,
    });
    writeState();
    writePlayerState();
    return false;
  }
  try {
    const fallback = pages.find(isFallbackPlayerTarget);
    const result = await createFullscreenPlayerWindows({
      webSocketDebuggerUrl: await readBrowserDebuggerUrl(),
      basePlayerUrl: playerUrl || config.playerUrl,
      fallbackTargetId: fallback?.id || '',
      closeFallback: false,
      screenTargets: targets,
      existingTargets: pages.map((target) => ({ id: target.id, url: target.url })),
    });
    if (!result.success) throw new Error(result.error || 'CDP window setup failed.');
    let ready = false;
    let finalized = false;
    if (complete) {
      ready = await waitForPlayerDisplayTargets(targets, watchdogConfig.browserTargetMissingGraceMs);
      if (ready) {
        const refreshedPages = (await readCdpTargets()).filter(isPlayerPageTarget);
        const refreshedFallback = refreshedPages.find(isFallbackPlayerTarget);
        const finalizationResult = await createFullscreenPlayerWindows({
          webSocketDebuggerUrl: await readBrowserDebuggerUrl(),
          basePlayerUrl: playerUrl || config.playerUrl,
          fallbackTargetId: refreshedFallback?.id || '',
          closeFallback: true,
          skipExistingDisplaySetup: true,
          screenTargets: targets,
          existingTargets: refreshedPages.map((target) => ({ id: target.id, url: target.url })),
        });
        if (!finalizationResult.success) throw new Error(finalizationResult.error || 'CDP fallback close failed.');
        finalized = true;
      }
    }
    const configured = complete && ready && finalized;
    playerWindowSetupPending = !configured;
    playerWindowConfiguredTargets = configured ? targets : null;
    playerLastError = configured ? null : '모니터별 재생 창이 준비되지 않아 기본 화면을 유지합니다.';
    writeLog(complete ? 'INFO' : 'WARN', 'per-display player windows reconciled', {
      assignedDisplays: playerScreenTargets.length,
      connectedDisplays: targets.length,
      openedWindows: result.createdTargetIds.length,
      displaysReady: ready,
      fallbackCanvasRetained: !complete || !ready,
    });
    writeState();
    writePlayerState();
    return configured;
  } catch (error) {
    await retainFallbackCanvas(existingTargets);
    playerWindowSetupPending = true;
    playerLastError = '모니터별 전체 화면을 만들지 못해 기본 화면으로 재생합니다.';
    writeLog('WARN', 'per-display player window setup failed; retaining fallback canvas', { message: error.message });
    writeState();
    writePlayerState();
    return false;
  }
}

let playerWindowReconcilePromise = null;
async function ensurePlayerWindows(existingTargets) {
  if (!playerScreenTargets.length && !playerWindowSetupPending) return;
  if (playerWindowReconcilePromise) return playerWindowReconcilePromise;
  const intervalMs = Number.isFinite(watchdogConfig.monitorCheckIntervalMs) ? watchdogConfig.monitorCheckIntervalMs : 30000;
  if (!playerWindowSetupPending && Date.now() - lastScreenWindowCheckAt < intervalMs) return;
  lastScreenWindowCheckAt = Date.now();
  playerWindowReconcilePromise = configurePlayerWindows(existingTargets).finally(() => {
    playerWindowReconcilePromise = null;
  });
  return playerWindowReconcilePromise;
}

function refreshPersistedScreenTargets() {
  if (role !== 'player-host' && !runtimeSettingsEnabled) return;
  if (runtimeSettingsEnabled && !runtimePreferences?.playerEnabled) return;
  const assignment = readScreenTargetAssignment(config.dataDir);
  if (!assignment) return;
  const next = JSON.stringify(assignment.screenTargets);
  if (assignment.deviceId === playerDeviceId && next === JSON.stringify(playerScreenTargets)) return;
  playerDeviceId = assignment.deviceId;
  playerScreenTargets = assignment.screenTargets;
  playerWindowSetupPending = true;
  playerWindowConfiguredTargets = null;
  lastScreenWindowCheckAt = 0;
  writeLog('INFO', 'Manager screen assignments updated from protected local state', {
    deviceId: playerDeviceId,
    assignedDisplays: playerScreenTargets.length,
  });
  writeState();
  writePlayerState();
  if (browser) void ensurePlayerWindows();
}

function resetPlayerAdoption(reason) {
  playerDesired = 'stopped';
  playerDeviceId = null;
  browser = null;
  browserStartedAt = 0;
  browserHealthySince = 0;
  browserHealthMisses = 0;
  playerLastError = `저장된 재생기 PID를 채택하지 않았습니다: ${reason}`;
  writeState();
  writePlayerState();
}

async function adoptPersistedPlayerOnStartup() {
  if (runtimeSettingsEnabled && !runtimePreferences?.playerEnabled) {
    playerDesired = 'stopped';
    writePlayerState();
    return;
  }
  if (playerDesired !== 'running') return;
  const pid = Number(persistedPlayerState.pid);
  const startedAt = persistedPlayerState.startedAt;
  const expectedPlayerUrl = runtimeSettingsEnabled
    ? normalizeRuntimePlayerUrl(persistedPlayerState.playerUrl || configuredPlayerUrl)
    : persistedPlayerState.playerUrl || config.playerUrl;
  if (!processIsAlive(pid)) {
    resetPlayerAdoption('프로세스가 존재하지 않음');
    writeLog('WARN', 'persisted player PID is not alive; not starting it automatically', { pid });
    return;
  }

  let processInfo = null;
  let cdpTargets = null;
  let lookupError = null;
  try {
    processInfo = await readWindowsProcessInfo(pid);
  } catch (error) {
    lookupError = `process-query-failed:${error.message}`;
  }
  try {
    cdpTargets = await readCdpTargets();
  } catch (error) {
    lookupError = lookupError || `cdp-query-failed:${error.message}`;
  }
  const verification = verifyPlayerProcessIdentity({
    processInfo,
    cdpTargets,
    browserPath: config.browserPath,
    profileDir: config.profileDir,
    debugPort: config.debugPort,
    playerUrl: expectedPlayerUrl,
    startedAt,
  });
  if (lookupError) verification.reasons.push(lookupError);
  if (!verification.ok) {
    writeLog('WARN', 'persisted player PID failed ownership verification; refusing to adopt or stop it', {
      pid,
      reasons: verification.reasons,
    });
    resetPlayerAdoption(verification.reasons.join(', '));
    return;
  }

  browser = {
    pid,
    adopted: true,
    __identityExpectation: {
      browserPath: config.browserPath,
      profileDir: config.profileDir,
      debugPort: config.debugPort,
      playerUrl: expectedPlayerUrl,
      startedAt,
    },
  };
  browserStartedAt = Date.parse(startedAt || '') || Date.now();
  browserHealthySince = Date.now();
  browserHealthMisses = 0;
  playerUrl = expectedPlayerUrl;
  playerLastError = null;
  writeState();
  writePlayerState();
  writeLog('INFO', 'existing player adopted after ownership verification', { pid, deviceId: playerDeviceId });
}

function refreshCurrentServerInstance() {
  if (!server?.pid) return null;
  const instance = readServerInstance(config.dataDir);
  if (!instance || instance.pid !== server.pid) return null;
  const startedAt = Date.parse(instance.startedAt || '');
  if (Number.isFinite(startedAt) && serverStartedAt && startedAt < serverStartedAt - 30000) {
    return null;
  }
  currentServerInstanceId = instance.id;
  return currentServerInstanceId;
}

async function killProcessTree(child) {
  if (!child?.pid) return;
  if (child.adopted && child.__managerIdentityExpectation) {
    let processInfo = null;
    try { processInfo = await readWindowsProcessInfo(Number(child.pid)); }
    catch (error) {
      const ownershipError = new Error(`adopted Manager identity re-check failed: ${error.message}`);
      ownershipError.code = 'MANAGER_IDENTITY_MISMATCH';
      throw ownershipError;
    }
    if (!verifyRuntimeManagerProcessIdentity(processInfo, child.__managerIdentityExpectation)) {
      const ownershipError = new Error('adopted Manager identity mismatch; refusing to stop an unverified process');
      ownershipError.code = 'MANAGER_IDENTITY_MISMATCH';
      throw ownershipError;
    }
  }
  if (child.adopted && child.__identityExpectation) {
    let processInfo = null;
    try {
      processInfo = await readWindowsProcessInfo(Number(child.pid));
    } catch (error) {
      const ownershipError = new Error(`adopted player identity re-check failed: ${error.message}`);
      ownershipError.code = 'PLAYER_IDENTITY_MISMATCH';
      throw ownershipError;
    }
    const verification = verifyAdoptedPlayerStillOwned({
      processInfo,
      ...child.__identityExpectation,
    });
    if (!verification.ok) {
      const ownershipError = new Error(`adopted player identity mismatch: ${verification.reasons.join(', ')}`);
      ownershipError.code = 'PLAYER_IDENTITY_MISMATCH';
      throw ownershipError;
    }
  }
  await new Promise((resolve, reject) => {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    killer.stdout.on('data', (chunk) => { output += chunk.toString(); });
    killer.stderr.on('data', (chunk) => { output += chunk.toString(); });
    const timer = setTimeout(() => {
      killer.kill();
      reject(new Error('taskkill timeout for PID ' + child.pid));
    }, 8000);
    killer.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 && processIsAlive(child.pid)) {
        reject(new Error('taskkill failed for PID ' + child.pid + ': ' + output.trim()));
      } else {
        resolve();
      }
    });
    killer.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function haltWatchdog(component, reason) {
  if (shuttingDown || halted) return;
  halted = true;
  shuttingDown = true;
  haltedComponent = component;
  haltedReason = reason;
  stoppedReason = 'failure-threshold';
  writeLog('CRITICAL', 'watchdog automatic restart stopped', {
    component,
    reason,
    serverFailures,
    browserFailures,
    manualRecovery: 'set-autostart.ps1 -Restart',
  });
  clearTimer(serverRestartTimer);
  clearTimer(browserRestartTimer);
  const currentServer = server;
  const currentBrowser = browser;
  if (currentServer) currentServer.__watchdogIntentionalStop = true;
  if (currentBrowser) currentBrowser.__watchdogIntentionalStop = true;
  try {
    if (runtimeSettingsEnabled && runtimeSupervisor) {
      if (currentServer?.adopted) await stopManagedManager();
      await Promise.all([runtimeSupervisor.shutdown(), killProcessTree(currentBrowser)]);
    } else {
      await Promise.all([killProcessTree(currentServer), killProcessTree(currentBrowser)]);
    }
  } catch (error) {
    writeLog('ERROR', 'child cleanup failed while halting', { message: error.message });
  }
  server = null;
  browser = null;
  serverStartedAt = 0;
  browserStartedAt = 0;
  playerDesired = 'stopped';
  fs.rmSync(lockPath, { force: true });
  writeState();
  writePlayerState();
  setTimeout(() => process.exit(2), 100);
}

function scheduleServerRestart(reason) {
  if (shuttingDown || serverRestartTimer || halted || (runtimeSettingsEnabled && !runtimePreferences?.managerEnabled)) return;
  serverFailures += 1;
  if (serverFailures >= watchdogConfig.maxConsecutiveFailures) {
    void haltWatchdog('server', '연속 실패 한도 도달: ' + reason);
    return;
  }
  const delayMs = delayForFailures(serverFailures, watchdogConfig.serverBackoffInitialMs, watchdogConfig.serverBackoffMaxMs);
  writeLog('WARN', 'server restart scheduled', { reason, failures: serverFailures, delayMs });
  writeState();
  serverRestartTimer = setTimeout(() => {
    serverRestartTimer = null;
    void startServer('backoff');
  }, delayMs);
}

function scheduleBrowserRestart(reason) {
  if (shuttingDown || browserRestartTimer || halted || playerDesired !== 'running' ||
      (runtimeSettingsEnabled && !runtimePreferences?.playerEnabled)) return;
  browserFailures += 1;
  if (browserFailures >= watchdogConfig.maxConsecutiveFailures) {
    void haltWatchdog('browser', '연속 실패 한도 도달: ' + reason);
    return;
  }
  const delayMs = delayForFailures(browserFailures, watchdogConfig.browserBackoffInitialMs, watchdogConfig.browserBackoffMaxMs);
  writeLog('WARN', 'browser restart scheduled', { reason, failures: browserFailures, delayMs });
  writeState();
  browserRestartTimer = setTimeout(() => {
    browserRestartTimer = null;
    void startBrowser('backoff');
  }, delayMs);
}

/**
 * Manager must never be adopted while the effective preference disables it. The
 * transition target wins so a disabling transition is judged by its destination.
 */
function managerPreferenceDisabled() {
  if (!runtimeSettingsEnabled) return false;
  const effective = runtimeTransitionTarget || runtimePreferences;
  return effective?.managerEnabled === false;
}

function previousManagerPid() {
  const pid = Number(previousState?.serverPid || 0);
  return Number.isInteger(pid) && pid > 0 ? pid : 0;
}

/** A Player must never start while a disabled Manager's shutdown is unconfirmed. */
function playerStartBlockedByManagerUncertainty() {
  return managerRetirementUncertain && managerPreferenceDisabled();
}

/**
 * A previous watchdog run can leave an owned Manager running while the saved
 * preference now disables Manager. Retirement stops that process without ever
 * adopting it as the active runtime. When termination cannot be confirmed the
 * error propagates so callers fail closed instead of starting a Player-only
 * runtime beside a live Manager.
 */
async function retirePreviousManagerForDisabledPreference(reason) {
  if (!managerPreferenceDisabled()) return false;
  previousServerChecked = true;
  if (previousManagerRetirement) return previousManagerRetirement.outcome === 'terminated';
  const previousPid = previousManagerPid();
  if (server && server.pid === previousPid) return false;
  try {
    const result = await retirePreviousManagerProcess({
      previousPid,
      expected: {
        nodePath: path.resolve(config.nodePath || process.execPath),
        nodePaths: [
          path.resolve(process.execPath),
          ...(config.nodePath ? [path.resolve(config.nodePath)] : []),
        ],
        serverPath: path.join(installDir, 'dist', 'server.js'),
      },
      isAlive: processIsAlive,
      readProcessInfo: readWindowsProcessInfo,
      stopProcess: (child) => killProcessTree(child),
    });
    previousManagerRetirement = result;
    managerRetirementUncertain = false;
    if (result.outcome === 'terminated') {
      writeLog('WARN', 'previously owned Manager stopped because the saved preference disables Manager', { pid: result.pid, reason });
    } else if (result.outcome === 'replaced') {
      writeLog('WARN', 'recorded Manager PID now belongs to another process; no owned Manager is running', { pid: result.pid, reason });
    }
    writeState();
    return result.outcome === 'terminated';
  } catch (error) {
    managerRetirementUncertain = true;
    writeLog('ERROR', 'previously owned Manager could not be proven stopped while Manager is disabled', {
      pid: previousPid, reason, message: error.message, code: error.code,
    });
    writeState();
    throw error;
  }
}

async function adoptPreviousServer() {
  if (previousServerChecked) return false;
  if (managerPreferenceDisabled()) {
    // Never adopt a Manager the saved preference disables; retirement owns it.
    if (processIsAlive(previousManagerPid())) {
      writeLog('WARN', 'previous Manager process was not adopted because the saved preference disables Manager', { pid: previousManagerPid() });
    }
    return false;
  }
  previousServerChecked = true;
  const previousPid = Number(previousState?.serverPid || 0);
  if (!processIsAlive(previousPid)) return false;
  try {
    let managerIdentityExpectation;
    let adoptedNetwork = 'loopback';
    if (runtimeSettingsEnabled) {
      const processInfo = await readWindowsProcessInfo(previousPid);
      const expectedNodePath = path.resolve(config.nodePath || process.execPath);
      const expectedServerPath = path.join(installDir, 'dist', 'server.js');
      if (!verifyRuntimeManagerProcessIdentity(processInfo, { nodePath: expectedNodePath, serverPath: expectedServerPath })) {
        writeLog('WARN', 'previous Manager process was not adopted because ownership could not be verified', { pid: previousPid });
        return false;
      }
      managerIdentityExpectation = { nodePath: expectedNodePath, serverPath: expectedServerPath };
      const preferredNetwork = runtimePreferences?.lanEnabled ? 'integrated-lan' : 'loopback';
      const networks = [preferredNetwork, preferredNetwork === 'loopback' ? 'integrated-lan' : 'loopback'];
      let healthy = false;
      for (const network of networks) {
        try {
          await checkRuntimeServiceHealth('manager', { network });
          adoptedNetwork = network;
          healthy = true;
          break;
        } catch { /* Check the other supported binding without stopping either process. */ }
      }
      if (!healthy) return false;
    } else {
      await checkServerHealth();
    }
    server = { pid: previousPid, adopted: true, __runtimeNetwork: adoptedNetwork,
      ...(managerIdentityExpectation ? { __managerIdentityExpectation: managerIdentityExpectation } : {}) };
    serverStartedAt = Date.parse(previousState?.serverStartedAt || '') || Date.now();
    serverHealthySince = Date.now();
    serverHealthMisses = 0;
    writeLog('INFO', 'existing server adopted', { pid: previousPid });
    writeState();
    return true;
  } catch {
    return false;
  }
}

/**
 * A Player Host spawned by a previous watchdog can survive a crash and keep its
 * listening port. The new supervisor has no handle for it, so recover ownership
 * before spawning a replacement or reporting Player disabled.
 */
async function releaseSurvivingPlayerHost() {
  const previousPid = Number(previousState?.playerHostPid || 0);
  if (!previousPid || previousPid === process.pid || !processIsAlive(previousPid)) return false;
  try {
    const processInfo = await readWindowsProcessInfo(previousPid);
    const expectedNodePath = path.resolve(config.nodePath || process.execPath);
    const expectedScriptPath = path.join(installDir, 'dist', 'player-host-main.js');
    if (!verifyRuntimeManagerProcessIdentity(processInfo, { nodePath: expectedNodePath, serverPath: expectedScriptPath })) {
      writeLog('WARN', 'surviving Player Host was not adopted because ownership could not be verified', { pid: previousPid });
      return false;
    }
    await killProcessTree({ pid: previousPid });
    writeLog('INFO', 'stopped the Player Host that survived the previous watchdog', { pid: previousPid });
    return true;
  } catch (error) {
    writeLog('WARN', 'surviving Player Host cleanup failed', { pid: previousPid, message: error.message });
    return false;
  }
}

async function startServer(reason) {
  if (runtimeSettingsEnabled) {
    if (!runtimePreferences?.managerEnabled || shuttingDown || server || halted) return;
    try {
      await startManagedManager(runtimePreferences.lanEnabled ? 'integrated-lan' : 'loopback', reason);
    } catch (error) {
      writeLog('ERROR', 'Manager runtime start failed', { message: error.message, reason });
      server = null;
      scheduleServerRestart('start-exception');
    }
    return;
  }
  if (shuttingDown || server || serverActionBusy || halted) return;
  serverActionBusy = true;
  currentServerInstanceId = null;
  clearTimer(serverRestartTimer);
  serverRestartTimer = null;
  try {
    if (await adoptPreviousServer()) return;
    const childEnvironment = createServerChildEnvironment(process.env, config, roleConfig);
    const child = spawn(config.nodePath || process.execPath, [path.join(installDir, 'dist', serverEntry)], {
      cwd: installDir,
      env: childEnvironment,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: false,
    });
    server = child;
    serverStartedAt = Date.now();
    serverHealthySince = 0;
    serverHealthMisses = 0;
    child.stdout.on('data', (chunk) => {
      try { appendRotating(serverStdoutPath, chunk); } catch {}
    });
    child.stderr.on('data', (chunk) => {
      try { appendRotating(serverStderrPath, chunk); } catch {}
    });
    child.once('error', (error) => {
      writeLog('ERROR', 'server process error', { message: error.message });
      if (server === child) server = null;
      scheduleServerRestart('spawn-error');
    });
    child.once('exit', (code, signal) => {
      writeLog('WARN', 'server exited', { pid: child.pid, code, signal });
      if (server === child) server = null;
      currentServerInstanceId = null;
      serverStartedAt = 0;
      serverHealthySince = 0;
      writeState();
      if (!child.__watchdogIntentionalStop) scheduleServerRestart('process-exit');
    });
    writeLog('INFO', 'server started', { pid: child.pid, reason, detached: false });
    writeState();
  } catch (error) {
    writeLog('ERROR', 'server start failed', { message: error.message });
    server = null;
    scheduleServerRestart('start-exception');
  } finally {
    serverActionBusy = false;
  }
}

async function replaceServer(reason) {
  if (!server || serverActionBusy || shuttingDown) return;
  if (runtimeSettingsEnabled) {
    writeLog('WARN', 'Manager health check failed; replacing owned runtime', { pid: server?.pid, reason });
    try {
      await stopManagedManager();
      scheduleServerRestart(reason);
    } catch (error) {
      writeLog('ERROR', 'Manager runtime stop failed', { message: error.message });
      await haltWatchdog('server', '프로세스 종료 실패');
    }
    return;
  }
  serverActionBusy = true;
  const child = server;
  child.__watchdogIntentionalStop = true;
  server = null;
  currentServerInstanceId = null;
  writeLog('WARN', 'server health check failed; replacing process', { pid: child.pid, reason });
  try {
    await killProcessTree(child);
  } catch (error) {
    writeLog('ERROR', 'server replacement kill failed', { message: error.message });
    await haltWatchdog('server', '프로세스 종료 실패');
    return;
  } finally {
    serverActionBusy = false;
  }
  serverStartedAt = 0;
  serverHealthySince = 0;
  serverHealthMisses = 0;
  scheduleServerRestart(reason);
}

async function startBrowser(reason) {
  if (shuttingDown || browser || browserActionBusy || halted ||
      (runtimeSettingsEnabled && !runtimePreferences?.playerEnabled)) return;
  browserActionBusy = true;
  clearTimer(browserRestartTimer);
  browserRestartTimer = null;
  try {
    const browserName = path.basename(config.browserPath).toLowerCase();
    const isEdge = browserName === 'msedge.exe';
    const args = [
      '--user-data-dir=' + config.profileDir,
      '--no-first-run',
      '--no-default-browser-check',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--overscroll-behavior=none',
      '--disable-pinch',
      '--disable-infobars',
      '--noerrdialogs',
      '--hide-scrollbars',
      '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=' + config.debugPort,
    ];
    if (config.browserHeadless === true) {
      args.push('--headless=new', '--disable-gpu');
    }
    if (isEdge) {
      args.push(
        '--app=' + playerUrl,
        '--start-fullscreen',
        '--disable-features=msEdgeFirstRunExperience',
        '--disable-session-crashed-bubble',
      );
    } else {
      args.push('--kiosk', '--start-fullscreen', playerUrl);
    }
    const child = spawn(config.browserPath, args, {
      cwd: installDir,
      stdio: 'ignore',
      windowsHide: false,
      detached: true,
    });
    browser = child;
    browserStartedAt = Date.now();
    playerWindowConfiguredTargets = null;
    browserHealthySince = 0;
    browserHealthMisses = 0;
    child.once('error', (error) => {
      writeLog('ERROR', 'browser process error', { message: error.message });
      if (browser === child) browser = null;
      browserStartedAt = 0;
      browserHealthySince = 0;
      playerLastError = '재생기 실행에 실패했습니다: ' + error.message;
      if (reason === 'admin-request' || reason === 'admin-switch') {
        playerDesired = 'stopped';
        writeState();
        writePlayerState();
      } else {
        scheduleBrowserRestart('spawn-error');
      }
    });
    child.once('exit', (code, signal) => {
      writeLog('WARN', 'browser exited', { pid: child.pid, code, signal });
      if (browser === child) browser = null;
      playerWindowConfiguredTargets = null;
      browserStartedAt = 0;
      browserHealthySince = 0;
      browserHealthMisses = 0;
      playerLastExit = { code, signal, at: new Date().toISOString() };
      const nextDesired = desiredAfterBrowserExit({
        intentional: Boolean(child.__watchdogIntentionalStop),
        desired: playerDesired,
        code,
      });
      if (!child.__watchdogIntentionalStop && nextDesired === 'stopped') {
        playerDesired = 'stopped';
        playerLastError = '재생기 창이 닫혀 실행을 중지했습니다.';
        writeLog('INFO', 'player window closed by user; keeping it stopped', { pid: child.pid });
        writeState();
        writePlayerState();
        return;
      }
      playerDesired = nextDesired;
      writeState();
      writePlayerState();
      if (!child.__watchdogIntentionalStop) scheduleBrowserRestart('process-exit');
    });
    writeLog('INFO', 'browser started', {
      pid: child.pid,
      reason,
      debugPort: config.debugPort,
      detached: true,
      headless: config.browserHeadless === true,
    });
    writeState();
    writePlayerState();
    if (playerScreenTargets.length) await ensurePlayerWindows();
  } catch (error) {
    writeLog('ERROR', 'browser start failed', { message: error.message });
    browser = null;
    browserStartedAt = 0;
    playerLastError = '재생기 실행에 실패했습니다: ' + error.message;
    if (reason === 'admin-request' || reason === 'admin-switch') playerDesired = 'stopped';
    else scheduleBrowserRestart('start-exception');
    writeState();
    writePlayerState();
  } finally {
    browserActionBusy = false;
  }
}

async function stopBrowser(reason, markStopped = true) {
  clearTimer(browserRestartTimer);
  browserRestartTimer = null;
  const child = browser;
  if (markStopped) playerDesired = 'stopped';
  if (child) {
    child.__watchdogIntentionalStop = true;
    browser = null;
    try {
      await killProcessTree(child);
    } catch (error) {
      writeLog('ERROR', 'browser stop failed', { message: error.message });
      playerLastError = '재생기 종료에 실패했습니다: ' + error.message;
    }
  }
  browserStartedAt = 0;
  browserHealthySince = 0;
  browserHealthMisses = 0;
  writeState();
  writePlayerState();
  writeLog('INFO', 'player stopped', { reason });
}

async function handlePlayerCommand() {
  if (playerCommandBusy || browserActionBusy || shuttingDown) return;
  if (runtimeSettingsEnabled && !runtimePreferences?.playerEnabled) return;
  const command = readPlayerCommand(config.dataDir);
  if (!command) return;
  const serverInstanceId = refreshCurrentServerInstance();
  if (!serverInstanceId) return;
  if (!isPlayerCommandCurrent(command, { serverInstanceId })) {
    clearPlayerCommand(config.dataDir);
    writeLog('WARN', 'stale player command ignored and removed', {
      commandId: command.id,
      commandInstanceId: command.serverInstanceId || null,
      currentServerInstanceId: serverInstanceId,
      requestedAt: command.requestedAt || null,
    });
    return;
  }
  playerCommandBusy = true;
  clearPlayerCommand(config.dataDir);
  try {
    if (command.action === 'stop') {
      playerWindowSetupPending = false;
      playerWindowConfiguredTargets = null;
      await stopBrowser('admin-request');
      return;
    }
    let requestedUrl;
    try {
      requestedUrl = new URL(String(command.playerUrl || ''));
    } catch {
      requestedUrl = null;
    }
    if (!requestedUrl || requestedUrl.protocol !== 'http:' || requestedUrl.hostname !== '127.0.0.1' ||
        !requestedUrl.pathname.startsWith('/player')) {
      playerLastError = '재생기 실행 요청의 주소가 올바르지 않습니다.';
      playerDesired = 'stopped';
      playerScreenTargets = [];
      playerWindowSetupPending = false;
      writeState();
      writePlayerState();
      return;
    }
    const samePlayer = Boolean(
      browser && playerDeviceId === String(command.deviceId || '') && playerUrl === requestedUrl.toString() &&
        JSON.stringify(playerScreenTargets) === JSON.stringify(command.screenTargets || []),
    );
    if (samePlayer) {
      playerDesired = 'running';
      writeState();
      writePlayerState();
      return;
    }
    if (browser) await stopBrowser('admin-switch', false);
    playerDesired = 'running';
    playerDeviceId = typeof command.deviceId === 'string' ? command.deviceId : null;
    playerUrl = requestedUrl.toString();
    playerScreenTargets = Array.isArray(command.screenTargets) ? command.screenTargets : [];
    playerWindowSetupPending = playerScreenTargets.length > 0;
    playerWindowConfiguredTargets = null;
    lastScreenWindowCheckAt = 0;
    playerLastError = null;
    playerLastExit = null;
    browserFailures = 0;
    writeState();
    writePlayerState();
    await startBrowser('admin-request');
  } finally {
    playerCommandBusy = false;
  }
}

async function replaceBrowser(reason) {
  if (!browser || browserActionBusy || shuttingDown || playerDesired !== 'running') return;
  browserActionBusy = true;
  const child = browser;
  child.__watchdogIntentionalStop = true;
  browser = null;
  playerWindowConfiguredTargets = null;
  writeLog('WARN', 'browser check failed; replacing process', { pid: child.pid, reason });
  try {
    await killProcessTree(child);
  } catch (error) {
    writeLog('ERROR', 'browser replacement kill failed', { message: error.message });
    if (error.code === 'PLAYER_IDENTITY_MISMATCH') {
      playerDesired = 'stopped';
      playerLastError = '채택한 재생기 프로세스의 소유권이 바뀌어 종료하지 않았습니다.';
      browser = null;
      browserStartedAt = 0;
      browserHealthySince = 0;
      writeState();
      writePlayerState();
      return;
    }
    await haltWatchdog('browser', '프로세스 종료 실패');
    return;
  } finally {
    browserActionBusy = false;
  }
  browserStartedAt = 0;
  browserHealthySince = 0;
  browserHealthMisses = 0;
  writeState();
  writePlayerState();
  scheduleBrowserRestart(reason);
}

async function checkServerHealth() {
  return fetchHealthTarget(resolveLocalManagerHealthTarget(), healthService);
}

function isLoopbackHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/gu, '');
  return host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/u.test(host);
}

function runtimeChildPlan(role, requestedNetwork, target = runtimeTransitionTarget || runtimePreferences) {
  if (!target) throw new Error('Runtime preferences are not loaded');
  const network = requestedNetwork === 'integrated-lan' ? 'integrated-lan' : 'loopback';
  const localManagerUrl = `http://127.0.0.1:${managerPort}`;
  let playerManagerUrl = localManagerUrl;
  let actualNetwork = network;
  if (role === 'player') {
    if (target.managerEnabled) {
      playerManagerUrl = network === 'integrated-lan' ? runtimeManagerBaseUrl() : localManagerUrl;
    } else if (target.lanEnabled) {
      playerManagerUrl = runtimeRemoteManagerUrl();
    } else {
      // Keep the local Player Host available for cached playback without making LAN requests.
      playerManagerUrl = 'http://127.0.0.1:1';
    }
    if (!playerManagerUrl) playerManagerUrl = 'http://127.0.0.1:1';
    let parsed;
    try { parsed = new URL(playerManagerUrl); } catch { throw new Error('Player Manager connection URL is invalid'); }
    if (parsed.protocol === 'https:') actualNetwork = 'integrated-lan';
    else if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) actualNetwork = 'loopback';
    else throw new Error('Remote Player Manager connections must use HTTPS');
  }
  const managerMode = network === 'integrated-lan' ? 'lan' : 'standalone';
  const processTls = runtimeTlsFiles ? {
    ...(runtimeTlsFiles.certificateFile ? { certificateFile: runtimeTlsFiles.certificateFile } : {}),
    ...(runtimeTlsFiles.privateKeyFile ? { privateKeyFile: runtimeTlsFiles.privateKeyFile } : {}),
    ...(role === 'player' && !target.managerEnabled && target.lanEnabled && config.managerCaFile
      ? { caFile: path.resolve(config.managerCaFile) }
      : runtimeTlsFiles.caFile ? { caFile: runtimeTlsFiles.caFile } : {}),
  } : undefined;
  const spawner = new runtimeModules.RuntimeProcessSpawner({
    installRoot: installDir,
    envFile: config.envFile || path.join(config.dataDir, '.env'),
    managerRole: 'all',
    managerMode,
    managerPort,
    playerManagerUrl,
    playerHostPort,
    ...(runtimeAppConfig?.dataDir ? { dataDir: runtimeAppConfig.dataDir } : { dataDir: config.dataDir }),
    ...(processTls ? { tls: processTls } : {}),
    onOutput: (outputRole, stream, chunk) => {
      const target = outputRole === 'manager'
        ? (stream === 'stdout' ? serverStdoutPath : serverStderrPath)
        : (stream === 'stdout' ? playerHostStdoutPath : playerHostStderrPath);
      try { appendRotating(target, chunk); } catch {}
    },
  });
  const options = role === 'manager' && actualNetwork === 'integrated-lan'
    ? { network: actualNetwork, tls: { identity: runtimeTlsFiles?.certificateFile || '', trust: runtimeTlsFiles?.caFile || '' } }
    : { network: actualNetwork };
  return { spawner, options };
}

async function checkRuntimeServiceHealth(role, options = {}) {
  if (role === 'player') {
    await fetchHealthTarget({ url: `http://127.0.0.1:${playerHostPort}/api/health` }, 'gugak-player-host');
    return true;
  }
  const target = runtimeManagerHealthTarget(options.network || 'loopback');
  await fetchHealthTarget(target, 'gugak-signage');
  return true;
}

async function stopManagedManager() {
  if (!runtimeSupervisor) return;
  if (serverActionBusy) throw new Error('Manager transition is already running');
  serverActionBusy = true;
  clearTimer(serverRestartTimer);
  serverRestartTimer = null;
  if (!server) {
    if (managerPreferenceDisabled()) await retirePreviousManagerForDisabledPreference('manager-stop');
    else if (!previousServerChecked) await adoptPreviousServer();
  }
  const child = server;
  try {
    if (child?.adopted) await killProcessTree(child);
    else await runtimeSupervisor.stop('manager');
    server = null;
    currentServerInstanceId = null;
    serverStartedAt = 0;
    serverHealthySince = 0;
    serverHealthMisses = 0;
    writeState();
  } finally { serverActionBusy = false; }
}

async function startManagedManager(network, reason = 'runtime-settings') {
  if (!runtimeSupervisor) throw new Error('Runtime supervisor is not initialized');
  if (shuttingDown || halted) throw new Error('Watchdog is stopping');
  if (!server && !previousServerChecked && await adoptPreviousServer()) {
    if (server?.__runtimeNetwork === network) return;
    await stopManagedManager();
  }
  if (server?.adopted) {
    if (await checkRuntimeServiceHealth('manager', { network })) return;
    await stopManagedManager();
  } else if (server) {
    const health = await runtimeSupervisor.health('manager');
    if (health.healthy) { server = { pid: health.pid, runtimeManaged: true }; return; }
    await runtimeSupervisor.stop('manager');
    server = null;
  }
  if (serverActionBusy) throw new Error('Manager transition is already running');
  serverActionBusy = true;
  currentServerInstanceId = null;
  try {
    const { options } = runtimeChildPlan('manager', network);
    await runtimeSupervisor.start('manager', options);
    const health = await runtimeSupervisor.health('manager');
    if (!health.healthy) throw new Error('Manager readiness check failed');
    server = { pid: health.pid, runtimeManaged: true };
    serverStartedAt = Date.now();
    serverHealthySince = Date.now();
    serverHealthMisses = 0;
    lastServerHealthyAt = new Date().toISOString();
    writeLog('INFO', 'Manager runtime started', { pid: health.pid, network, reason });
    writeState();
  } finally { serverActionBusy = false; }
}

async function startManagedPlayer(network) {
  if (!runtimeSupervisor) throw new Error('Runtime supervisor is not initialized');
  if (shuttingDown || halted) throw new Error('Watchdog is stopping');
  if (playerStartBlockedByManagerUncertainty()) throw new Error('Manager state is uncertain; Player must not start before reconciliation succeeds');
  const { options } = runtimeChildPlan('player', network);
  await runtimeSupervisor.start('player', options);
  const health = await runtimeSupervisor.health('player');
  if (!health.healthy) throw new Error('Player Host readiness check failed');
  playerHostPid = health.pid ?? null;
  writeLog('INFO', 'Player Host runtime started', { pid: playerHostPid, network: options.network });
  writeState();
}

async function stopManagedPlayer(options = {}) {
  if (!runtimeSupervisor) return;
  // A temporary restart keeps the operator's playback intent so the browser is
  // resumed once the new Player Host is ready; only disabling Player stops it.
  const keepPlayback = options.keepPlayback === true;
  if (browser) await stopBrowser(keepPlayback ? 'runtime-settings-restart' : 'player-role-disabled', !keepPlayback);
  await runtimeSupervisor.stop('player');
  playerHostPid = null;
  writeState();
}

function autoStartPlayerBrowserForPreferences(preferences, reason) {
  if (playerStartBlockedByManagerUncertainty()) return false;
  if (!shouldAutoStartPlayerBrowser(config.playerAutoStart, preferences)) return false;
  if (shuttingDown || browser || browserActionBusy || playerDesired === 'running') return false;
  playerStartupState.attempted = true;
  playerDesired = 'running';
  playerDeviceId = null;
  playerUrl = configuredPlayerUrl;
  playerScreenTargets = [];
  playerWindowSetupPending = false;
  playerWindowConfiguredTargets = null;
  lastScreenWindowCheckAt = 0;
  playerLastError = null;
  writeLog('INFO', 'Player-only runtime auto-starts its local Player page', { playerUrl, reason });
  writeState();
  writePlayerState();
  void startBrowser(reason);
  return true;
}

async function runRuntimeAutostartAction(action) {
  if (process.platform !== 'win32') throw new Error('Windows automatic startup is unavailable on this platform');
  const script = path.join(installDir, 'ops', 'runtime-autostart.ps1');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await execFileAsync(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Action', action, '-InstallDir', installDir,
  ], { windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024 });
  return JSON.parse(String(stdout || '').replace(/^\\uFEFF/u, '').trim());
}

async function executeRuntimeAutostart(enabled) {
  const current = await runRuntimeAutostartAction('status');
  if (current.applied !== true || typeof current.effectiveEnabled !== 'boolean') {
    throw new Error('Windows automatic startup status could not be verified');
  }
  if (current.effectiveEnabled === enabled) return;
  const result = await runRuntimeAutostartAction(enabled ? 'enable' : 'disable');
  if (result.applied !== true || result.effectiveEnabled !== enabled) {
    throw new Error('Windows automatic startup did not reach the requested state');
  }
}

async function reconcileRuntimeToSaved() {
  if (!runtimeModules?.readRuntimePreferences || !runtimeSupervisor || !runtimeTransition || !runtimeLegacyPreferences) {
    throw new Error('Runtime reconciliation is not initialized');
  }
  // Hold background supervision while reconciliation replaces the running set.
  runtimeTransitionBusy = true;
  try {
    return await reconcileSavedPreferencesToRuntime();
  } finally {
    runtimeTransitionBusy = false;
  }
}

async function reconcileSavedPreferencesToRuntime() {
  const saved = runtimeModules.readRuntimePreferences(runtimePreferencesFile, runtimeLegacyPreferences);
  const shouldResumePlayer = playerDesired === 'running';
  const previousPlayerUrl = playerUrl;
  runtimePreferences = saved;
  runtimeTransitionTarget = saved;
  await stopManagedPlayer();
  await stopManagedManager();
  if (saved.managerEnabled) await startManagedManager(saved.lanEnabled ? 'integrated-lan' : 'loopback', 'reconcile');
  if (saved.playerEnabled) await startManagedPlayer(saved.lanEnabled ? 'integrated-lan' : 'loopback');
  await executeRuntimeAutostart(saved.autoStartEnabled);
  const manager = await runtimeSupervisor.health('manager');
  const player = await runtimeSupervisor.health('player');
  if (saved.managerEnabled ? !manager.healthy : manager.state !== 'stopped') throw new Error('Manager state could not be reconciled');
  if (saved.playerEnabled ? !player.healthy : player.state !== 'stopped') throw new Error('Player Host state could not be reconciled');
  runtimeTransition.reconcile(saved);
  runtimePreferences = saved;
  managerRetirementUncertain = false;
  if (shouldResumePlayer && saved.playerEnabled) {
    playerDesired = 'running';
    playerUrl = normalizeRuntimePlayerUrl(previousPlayerUrl);
    void startBrowser('runtime-settings-reconcile');
  }
  writeState();
  writePlayerState();
  return saved;
}

async function initializeRuntimeSettings() {
  const envFile = path.resolve(config.envFile || path.join(config.dataDir, '.env'));
  for (const key of [
    'GUGAK_ROLE', 'GUGAK_MODE', 'HOST', 'PORT', 'DATA_DIR', 'DB_PATH', 'UPLOAD_DIR', 'ADMIN_PASSWORD',
    'SESSION_SECRET', 'SEED_SAMPLES', 'GUGAK_TLS_CERT_FILE', 'GUGAK_TLS_KEY_FILE', 'GUGAK_TLS_CA_FILE',
    'GUGAK_MANAGER_BASE_URL', 'GUGAK_MANAGER_URL', 'NODE_EXTRA_CA_CERTS',
  ]) delete process.env[key];
  process.env.GUGAK_ENV_FILE = envFile;
  process.env.GUGAK_ROLE = config.role === 'manager' ? 'manager' : 'all';
  process.env.GUGAK_MODE = 'standalone';
  process.env.DATA_DIR = path.resolve(config.dataDir);
  process.env.PORT = String(managerPort);
  const importDist = (name) => import(pathToFileURL(path.join(installDir, 'dist', name)).href);
  const [envModule, configModule, bootstrapModule, preferenceModule, transitionModule, supervisorModule,
    processModule, settingsModule] = await Promise.all([
    importDist('env.js'), importDist('config.js'), importDist('runtime-bootstrap.js'),
    importDist('runtime-preferences.js'), importDist('runtime-transition.js'), importDist('runtime-supervisor.js'),
    importDist('runtime-process.js'), importDist('local-settings-app.js'),
  ]);
  runtimeModules = { ...preferenceModule, ...transitionModule, ...supervisorModule, ...processModule };
  envModule.loadLocalEnv(envFile);
  process.env.GUGAK_ROLE = config.role === 'manager' ? 'manager' : 'all';
  process.env.GUGAK_MODE = 'standalone';
  // The saved .env keeps the Manager's LAN binding (HOST=0.0.0.0). This process only
  // hosts the loopback settings service, so force its own loopback listener address
  // instead of inheriting a LAN binding that standalone mode rejects.
  process.env.HOST = '127.0.0.1';
  process.env.DATA_DIR = path.resolve(config.dataDir);
  process.env.PORT = String(managerPort);
  runtimeAppConfig = configModule.loadConfig({ rootDir: installDir, dataDir: path.resolve(config.dataDir) });
  runtimeTlsFiles = {
    ...(runtimeAppConfig.tlsCertFile ? { certificateFile: runtimeAppConfig.tlsCertFile } : {}),
    ...(runtimeAppConfig.tlsKeyFile ? { privateKeyFile: runtimeAppConfig.tlsKeyFile } : {}),
    ...((process.env.GUGAK_TLS_CA_FILE || config.managerCaFile || runtimeAppConfig.tlsCertFile)
      ? { caFile: path.resolve(process.env.GUGAK_TLS_CA_FILE || config.managerCaFile || runtimeAppConfig.tlsCertFile) } : {}),
  };
  localSettingsDb = bootstrapModule.initializeSettingsDatabase(runtimeAppConfig);
  const legacy = preferenceModule.legacyRuntimePreferences({
    role: config.role,
    mode: config.mode,
    autoStartRegistered: typeof config.autoStartRegistered === 'boolean' ? config.autoStartRegistered : false,
    ...(typeof config.autoStartEnabled === 'boolean' ? { autoStartEnabled: config.autoStartEnabled } : {}),
  });
  runtimeLegacyPreferences = legacy;
  runtimePreferences = preferenceModule.readRuntimePreferences(runtimePreferencesFile, legacy);
  runtimeTransitionTarget = runtimePreferences;

  const capabilities = {
    startManager: (network) => startManagedManager(network),
    stopManager: () => stopManagedManager(),
    startPlayer: (network) => startManagedPlayer(network),
    // A settings transition restarts the Player Host without discarding the
    // operator's playback intent; only disabling Player stops the browser.
    stopPlayer: () => stopManagedPlayer({ keepPlayback: true }),
    setOwnedAutoStart: (enabled) => executeRuntimeAutostart(enabled),
  };
  runtimeTransition = new transitionModule.RuntimeTransitionAdapter(capabilities);
  runtimeTransition.reconcile(runtimePreferences);

  const localSettingsOptions = {
    db: localSettingsDb,
    sessionSecret: runtimeAppConfig.sessionSecret,
    preferencesFile: runtimePreferencesFile,
    legacyPreferences: legacy,
    adapter: {
      async apply(from, to) {
        const previousTarget = runtimeTransitionTarget;
        const resumePlayback = to.playerEnabled && playerDesired === 'running';
        runtimeTransitionTarget = to;
        runtimeTransitionBusy = true;
        try {
          await runtimeTransition.apply(from, to, { tlsIdentityAvailable: await verifyRuntimeManagerTls({
            identity: runtimeTlsFiles.certificateFile || '', trust: runtimeTlsFiles.caFile || '',
          }) });
        } catch (error) {
          // A rejected transition changed nothing, so stop advertising its target:
          // recovery must keep using the state that is actually persisted.
          if (error && typeof error === 'object' && error.stateMayDiffer === false) {
            runtimeTransitionTarget = previousTarget ?? runtimePreferences;
          }
          throw error;
        } finally {
          runtimeTransitionBusy = false;
        }
        runtimePreferences = to;
        writeState();
        autoStartPlayerBrowserForPreferences(to, 'runtime-settings-auto-start');
        if (resumePlayback && !browser) void startBrowser('runtime-settings-restart');
      },
      reconcile: () => reconcileRuntimeToSaved(),
    },
  };

  runtimeSupervisor = new supervisorModule.RuntimeSupervisor({
    settings: {
      async start() {
        if (!localSettingsServer) {
          localSettingsServer = settingsModule.createLocalSettingsServer(localSettingsOptions, { host: '127.0.0.1', port: localSettingsPort });
        }
        if (!localSettingsServer.listening) await new Promise((resolve, reject) => {
          localSettingsServer.once('listening', resolve);
          localSettingsServer.once('error', reject);
        });
      },
      async probe() {
        const response = await fetch(`http://127.0.0.1:${localSettingsPort}/api/health`, { signal: AbortSignal.timeout(2500) });
        if (!response.ok) throw new Error(`Local settings health returned HTTP ${response.status}`);
        return response.json();
      },
      async stop() {
        if (localSettingsServer?.listening) await new Promise((resolve, reject) => localSettingsServer.close((error) => error ? reject(error) : resolve()));
        localSettingsServer = null;
        if (localSettingsDb) { localSettingsDb.close(); localSettingsDb = null; }
      },
    },
    spawn: { async start(role, options) {
      const plan = runtimeChildPlan(role, options.network);
      return plan.spawner.start(role, plan.options);
    } },
    health: { check: (role, _child, options) => checkRuntimeServiceHealth(role, options) },
    tls: { verify: async (configuration) => verifyRuntimeManagerTls(configuration) },
    restartDelayMs: watchdogConfig.serverBackoffInitialMs,
    readinessTimeoutMs: watchdogConfig.serverStartupGraceMs,
    readinessIntervalMs: 250,
  });
  if (!fs.existsSync(runtimePreferencesFile)) preferenceModule.writeRuntimePreferences(runtimePreferencesFile, runtimePreferences);
  await releaseSurvivingPlayerHost();
  if (fs.existsSync(runtimeTransitionMarker)) {
    try {
      await reconcileRuntimeToSaved();
      fs.rmSync(runtimeTransitionMarker, { force: true });
    } catch (error) {
      writeLog('ERROR', 'runtime startup reconciliation failed; settings remain locked until recovery succeeds', { message: error.message });
    }
  } else {
    let managerRetirementFailed = false;
    if (runtimePreferences.managerEnabled) {
      try { await startManagedManager(runtimePreferences.lanEnabled ? 'integrated-lan' : 'loopback', 'startup'); }
      catch (error) { writeLog('ERROR', 'Manager runtime startup failed; local settings remain available', { message: error.message }); }
    } else {
      try { await retirePreviousManagerForDisabledPreference('startup'); }
      catch (error) {
        managerRetirementFailed = true;
        writeLog('CRITICAL', 'previously owned Manager could not be proven stopped; Player startup is blocked until reconciliation succeeds', { message: error.message });
        // Keep the transition marker so local settings report uncertain state and
        // require an explicit reconcile before any further runtime change.
        try { fs.writeFileSync(runtimeTransitionMarker, 'pending\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 }); } catch { /* already pending */ }
      }
    }
    if (runtimePreferences.playerEnabled && !managerRetirementFailed) {
      try { await startManagedPlayer(runtimePreferences.lanEnabled ? 'integrated-lan' : 'loopback'); }
      catch (error) { writeLog('ERROR', 'Player Host runtime startup failed; local settings remain available', { message: error.message }); }
    }
    try { await executeRuntimeAutostart(runtimePreferences.autoStartEnabled); }
    catch (error) { writeLog('WARN', 'stored automatic startup setting could not be verified', { message: error.message }); }
  }
  await runtimeSupervisor.startSettings();
  await runtimeSupervisor.probeSettings();
  writeLog('INFO', 'local runtime settings service started', { host: '127.0.0.1', port: localSettingsPort });
}

async function evaluatePage(webSocketDebuggerUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(webSocketDebuggerUrl);
    const timer = setTimeout(() => {
      try { socket.close(); } catch {}
      reject(new Error('CDP evaluation timeout'));
    }, 4000);
    const finish = (error, value) => {
      clearTimeout(timer);
      try { socket.close(); } catch {}
      if (error) reject(error);
      else resolve(value);
    };
    socket.addEventListener('open', () => {
      socket.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: {
          expression: '({ playerReady: Boolean(window.__signagePlayer), state: window.__signagePlayer?.getState?.() || null, visibility: document.visibilityState, now: Date.now() })',
          returnByValue: true,
        },
      }));
    }, { once: true });
    socket.addEventListener('message', (event) => {
      try {
        const message = JSON.parse(String(event.data));
        if (message.id !== 1) return;
        if (message.error || message.result?.exceptionDetails) {
          finish(new Error('CDP evaluation failed'));
          return;
        }
        finish(null, message.result?.result?.value || null);
      } catch (error) {
        finish(error);
      }
    });
    socket.addEventListener('error', () => finish(new Error('CDP connection failed')), { once: true });
  });
}

async function waitForPlayerDisplayTargets(screenTargets, timeoutMs = 15000) {
  if (!screenTargets.length) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const pages = (await readCdpTargets()).filter(isPlayerPageTarget);
      const targetByDisplay = new Map();
      for (const page of pages) {
        try {
          const displayId = new URL(page.url).searchParams.get('display');
          if (displayId && page.webSocketDebuggerUrl) targetByDisplay.set(displayId, page);
        } catch { /* ignore malformed browser target URLs */ }
      }
      if (screenTargets.every((target) => targetByDisplay.has(target.displayId))) {
        const states = await Promise.all(screenTargets.map((target) =>
          evaluatePage(targetByDisplay.get(target.displayId).webSocketDebuggerUrl).catch(() => null),
        ));
        const allReady = states.every((result, index) =>
          result?.playerReady === true && Array.isArray(result.state?.wallDisplayIds) &&
          result.state.wallDisplayIds.includes(screenTargets[index].displayId),
        );
        if (allReady) return true;
      }
    } catch { /* browser may still be starting; retry until the bounded deadline */ }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

async function checkBrowserHealth() {
  let targets = await readCdpTargets();
  await ensurePlayerWindows(targets);
  targets = await readCdpTargets();
  const playerPages = targets.filter(isPlayerPageTarget);
  if (!playerPages.length) throw new Error('player target not found');
  const healthTargets = selectPlayerHealthTargets(
    playerPages,
    playerScreenTargets.map((target) => target.displayId),
  );
  if (playerScreenTargets.length > 0 && !healthTargets.allAssigned) playerWindowSetupPending = true;
  if (!healthTargets.pages.length) throw new Error('no responsive player targets found');
  const pagesToCheck = healthTargets.pages;
  const results = await Promise.all(pagesToCheck.map((page) => evaluatePage(page.webSocketDebuggerUrl)));
  const classifications = results.map((result) => classifyPlayerState(result, watchdogConfig.serverHeartbeatMaxAgeMs));
  const classification = classifications.find((item) => item.actionable) ||
    classifications.find((item) => !item.healthy) || classifications[0];
  const result = results[classifications.indexOf(classification)];
  lastBrowserCheckAt = new Date().toISOString();
  lastBrowserState = result?.state || null;
  lastBrowserStateKind = classification.kind;
  lastBrowserResponsive = classification.responsive;
  return classification;
}

async function superviseServer() {
  if (!server || shuttingDown) return;
  // A settings transition owns the runtime until it settles; acting on the
  // half-applied state would restart processes the transition just stopped.
  if (runtimeTransitionBusy) return;
  if (runtimeSettingsEnabled && !runtimePreferences?.managerEnabled) return;
  try {
    if (runtimeSettingsEnabled && server.runtimeManaged) {
      const runtimeHealth = await runtimeSupervisor.health('manager');
      if (runtimeHealth.pid) server = { ...server, pid: runtimeHealth.pid };
      if (runtimeHealth.state === 'starting' || runtimeHealth.state === 'restarting' || runtimeHealth.state === 'stopping') {
        writeState();
        return;
      }
      if (!runtimeHealth.healthy) throw runtimeHealth.lastError || new Error('Manager runtime health check failed');
    } else if (runtimeSettingsEnabled && server.adopted) {
      await checkRuntimeServiceHealth('manager', { network: runtimePreferences.lanEnabled ? 'integrated-lan' : 'loopback' });
    } else {
      await checkServerHealth();
    }
    lastServerHealthyAt = new Date().toISOString();
    serverHealthMisses = 0;
    if (!serverHealthySince) serverHealthySince = Date.now();
    const instanceBefore = currentServerInstanceId;
    const instanceId = refreshCurrentServerInstance();
    if (instanceId && instanceId !== instanceBefore) {
      writeLog('INFO', 'current server instance recorded', { serverPid: server?.pid, serverInstanceId: instanceId });
      writeState();
    }
    if (!runtimeSettingsEnabled && role === 'player-host' && playerAutoStart && !playerStartupState.attempted) {
      playerStartupState.attempted = true;
      playerDesired = 'running';
      playerDeviceId = null;
      playerUrl = configuredPlayerUrl;
      playerScreenTargets = [];
      playerWindowSetupPending = false;
      playerWindowConfiguredTargets = null;
      lastScreenWindowCheckAt = 0;
      playerLastError = null;
      writeLog('INFO', 'Player Host role auto-starts its local Player page after health is ready', { playerUrl });
      writeState();
      writePlayerState();
      void startBrowser('player-host-auto-start');
    }
    if (!adminStartupState.attempted) {
      void openAdminOnStartup({
        config,
        port: config.port,
        installDir,
        state: adminStartupState,
      }).then((result) => {
        writeLog('INFO', 'admin startup decision', result);
      }).catch((error) => {
        writeLog('WARN', 'admin startup decision failed', { message: error.message });
      });
    }
    if (serverFailures > 0 && Date.now() - serverHealthySince >= watchdogConfig.stableResetMs) {
      writeLog('INFO', 'server stable; resetting restart failures', { previousFailures: serverFailures });
      serverFailures = 0;
      writeState();
    }
  } catch (error) {
    serverHealthMisses += 1;
    writeLog('WARN', 'server health check failed', { message: error.message, misses: serverHealthMisses, threshold: watchdogConfig.serverHealthFailureThreshold });
    const age = Date.now() - serverStartedAt;
    if (serverHealthMisses >= watchdogConfig.serverHealthFailureThreshold && age >= watchdogConfig.serverStartupGraceMs) {
      await replaceServer('health-check');
    }
  }
}

async function superviseRuntimePlayer() {
  if (!runtimeSettingsEnabled || !runtimeSupervisor || shuttingDown || !runtimePreferences?.playerEnabled ||
      playerStartBlockedByManagerUncertainty()) return;
  // Background recovery must not race a settings transition: otherwise it can
  // restart a Player Host that the transition intentionally stopped.
  if (runtimeTransitionBusy) return;
  try {
    const health = await runtimeSupervisor.health('player');
    playerHostPid = health.pid ?? null;
    if (health.healthy || health.state === 'starting' || health.state === 'restarting' || health.state === 'stopping') {
      writeState();
      return;
    }
    await runtimeSupervisor.stop('player');
    await startManagedPlayer(runtimePreferences.lanEnabled ? 'integrated-lan' : 'loopback');
  } catch (error) {
    playerHostPid = null;
    writeLog('WARN', 'Player Host health recovery failed', { message: error.message });
    writeState();
  }
}

async function superviseBrowser() {
  if (!browser || shuttingDown) return;
  try {
    const health = await checkBrowserHealth();
    if (health.healthy) {
      browserHealthMisses = 0;
      if (!browserHealthySince) browserHealthySince = Date.now();
      if (browserFailures > 0 && Date.now() - browserHealthySince >= watchdogConfig.stableResetMs) {
        writeLog('INFO', 'browser stable; resetting restart failures', { previousFailures: browserFailures });
        browserFailures = 0;
      }
      writeState();
      return;
    }
    if (health.responsive && !health.actionable) {
      browserHealthMisses = 0;
      browserHealthySince = 0;
      writeLog('WARN', 'browser is responsive but not showing active playback', { stateKind: health.kind });
      writeState();
      return;
    }
    browserHealthMisses += 1;
    const age = Date.now() - browserStartedAt;
    writeLog('WARN', 'browser playback health check failed', {
      stateKind: health.kind,
      misses: browserHealthMisses,
      threshold: watchdogConfig.browserHealthFailureThreshold,
    });
    if (browserHealthMisses >= watchdogConfig.browserHealthFailureThreshold && age >= watchdogConfig.browserStartupGraceMs) {
      await replaceBrowser('playback-health-check');
    }
  } catch (error) {
    browserHealthMisses += 1;
    const age = Date.now() - browserStartedAt;
    writeLog('WARN', 'browser CDP health check failed', { message: error.message, misses: browserHealthMisses });
    if (error.message === 'player target not found' && age >= watchdogConfig.browserTargetMissingGraceMs) {
      playerLastError = '재생기 페이지가 닫혀 실행을 중지했습니다.';
      await stopBrowser('player-target-missing');
      return;
    }
    if (browserHealthMisses >= watchdogConfig.browserHealthFailureThreshold && age >= watchdogConfig.browserStartupGraceMs) {
      await replaceBrowser('cdp-health-check');
    }
  }
}

async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  stoppedReason = reason;
  writeLog('INFO', 'watchdog stopping', { reason });
  clearTimer(serverRestartTimer);
  clearTimer(browserRestartTimer);
  const currentServer = server;
  const currentBrowser = browser;
  playerDesired = 'stopped';
  if (currentServer) currentServer.__watchdogIntentionalStop = true;
  if (currentBrowser) currentBrowser.__watchdogIntentionalStop = true;
  try {
    if (runtimeSettingsEnabled && runtimeSupervisor) {
      if (currentServer?.adopted) await stopManagedManager();
      await Promise.all([runtimeSupervisor.shutdown(), killProcessTree(currentBrowser)]);
    } else {
      await Promise.all([killProcessTree(currentServer), killProcessTree(currentBrowser)]);
    }
  } catch (error) {
    writeLog('ERROR', 'child cleanup failed while stopping', { message: error.message });
  }
  server = null;
  browser = null;
  fs.rmSync(stopRequestPath, { force: true });
  fs.rmSync(lockPath, { force: true });
  writeState();
  writePlayerState();
  setTimeout(() => process.exit(0), 100);
}

if (runtimeSettingsEnabled) {
  await initializeRuntimeSettings();
  await adoptPersistedPlayerOnStartup();
  autoStartPlayerBrowserForPreferences(runtimePreferences, 'player-only-auto-start');
} else {
  void startServer('startup');
  await adoptPersistedPlayerOnStartup();
}

const serverTimer = setInterval(() => {
  if ((!runtimeSettingsEnabled || runtimePreferences?.managerEnabled) && !server && !serverRestartTimer && !shuttingDown && !runtimeTransitionBusy) {
    scheduleServerRestart('missing-process');
  }
  void superviseServer();
}, watchdogConfig.healthIntervalMs);

const playerHostTimer = setInterval(() => {
  void superviseRuntimePlayer();
}, watchdogConfig.healthIntervalMs);

const browserTimer = setInterval(() => {
  if (playerDesired === 'running' && !browser && !browserRestartTimer && !shuttingDown) {
    scheduleBrowserRestart('missing-process');
  }
  void superviseBrowser();
}, watchdogConfig.browserCheckIntervalMs);

const controlTimer = setInterval(() => {
  if (fs.existsSync(stopRequestPath)) void shutdown('stop-request');
  refreshPersistedScreenTargets();
  void handlePlayerCommand();
}, 1000);

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
process.once('uncaughtException', (error) => {
  writeLog('ERROR', 'uncaught exception', { message: error.message, stack: error.stack });
  void shutdown('uncaught-exception');
});
process.once('unhandledRejection', (error) => {
  writeLog('ERROR', 'unhandled rejection', { message: String(error) });
});
process.once('exit', () => {
  clearInterval(serverTimer);
  clearInterval(playerHostTimer);
  clearInterval(browserTimer);
  clearInterval(controlTimer);
});

writeLog('INFO', 'watchdog started', {
  pid: process.pid,
  installDir,
  dataDir: config.dataDir,
  port: config.port,
  manualRestartAfterHalt: Boolean(previousState?.halted),
});
writeState();
writePlayerState();


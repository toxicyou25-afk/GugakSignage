/* SPDX-License-Identifier: Apache-2.0 */
import express, { json, type Request, type Response, type NextFunction } from 'express';
import type { Server } from 'node:http';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createSessionToken, verifySessionToken } from './auth.js';
import { adminSessionEpoch, verifyAdminPassword } from './admin-password.js';
import { adminClientKeyHash, adminLoginRetryAfterSeconds, recordAdminLoginFailure, recordAdminLoginSuccess } from './admin-auth-security.js';
import { requireAdminRequestIntent } from './csrf.js';
import { isDirectLoopbackRequest } from './admin-access.js';
import type { DB } from './db.js';
import { readRuntimePreferences, writeRuntimePreferences, type RuntimePreferences } from './runtime-preferences.js';

const COOKIE = 'gugak_local_settings_session';
const preferenceKeys = ['managerEnabled', 'playerEnabled', 'lanEnabled', 'autoStartEnabled'] as const;
export interface RuntimeTransitionAdapter {
  apply(from: RuntimePreferences, to: RuntimePreferences): void | Promise<void>;
  /** Reapplies the last persisted target and returns it only after live state is observed. */
  reconcile?(): Promise<RuntimePreferences>;
}
export interface LocalSettingsAppOptions {
  db: DB;
  sessionSecret: string;
  preferencesFile: string;
  legacyPreferences: RuntimePreferences;
  adapter: RuntimeTransitionAdapter;
}

function safeEqualAuthority(left: string, right: string): boolean { return left.toLowerCase() === right.toLowerCase(); }
function validLocalAuthority(value: string | undefined): boolean {
  if (!value || /[\\/@\s,]/u.test(value)) return false;
  try {
    const parsed = new URL(`http://${value}`);
    return parsed.username === '' && parsed.password === '' && parsed.pathname === '/' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(parsed.hostname));
  } catch { return false; }
}
function originMatches(req: Request): boolean {
  const origin = req.get('origin');
  const referer = req.get('referer');
  const source = origin || referer;
  if (!source) return true;
  try {
    const url = new URL(source);
    return url.protocol === 'http:' && safeEqualAuthority(url.host, req.get('host') || '') &&
      (url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname));
  } catch { return false; }
}
function localBoundary(req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Cache-Control', 'no-store');
  if (!isDirectLoopbackRequest(req) || !validLocalAuthority(req.get('host')) || !originMatches(req)) {
    res.status(403).json({ error: '요청은 직접 연결된 로컬 주소에서만 허용됩니다.' }); return;
  }
  next();
}
function getCookie(req: Request): string | undefined {
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i >= 0 && part.slice(0, i).trim() === COOKIE) {
      try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return undefined; }
    }
  }
  return undefined;
}
function authenticated(req: Request, secret: string, db: DB): boolean {
  return verifySessionToken(secret, getCookie(req), adminSessionEpoch(db));
}
function requireLocalAuth(secret: string, db: DB) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!authenticated(req, secret, db)) { res.status(401).json({ error: '로그인이 필요합니다.' }); return; }
    next();
  };
}
function validateUpdate(input: unknown, current: RuntimePreferences): RuntimePreferences | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const body = input as Record<string, unknown>;
  if (Object.keys(body).length !== preferenceKeys.length || preferenceKeys.some((key) => !Object.hasOwn(body, key) || typeof body[key] !== 'boolean')) return undefined;
  return { ...current, ...body, version: 1 } as RuntimePreferences;
}

export function createLocalSettingsApp(options: LocalSettingsAppOptions) {
  if (!options.sessionSecret || options.sessionSecret.length < 32) throw new Error('A dedicated local settings session secret of at least 32 characters is required.');
  const localSessionSecret = createHmac('sha256', options.sessionSecret)
    .update('gugaksignage-local-settings-session-v1', 'utf8').digest('hex');
  let transitionQueue: Promise<void> = Promise.resolve();
  const transitionMarker = options.preferencesFile + '.transition-pending';
  let stateUncertain = fs.existsSync(transitionMarker);
  const app = express();
  app.disable('x-powered-by');
  app.use(localBoundary, json({ limit: '8kb', strict: true }), requireAdminRequestIntent);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
    next();
  });
  app.get('/api/health', (_req, res) => res.json({ ok: true, service: 'gugak-local-settings' }));
  app.post('/api/local-settings/login', (req, res) => {
    const key = adminClientKeyHash(req, localSessionSecret);
    const retry = adminLoginRetryAfterSeconds(options.db, key);
    if (retry > 0) { res.setHeader('Retry-After', String(retry)); res.status(429).json({ error: '로그인 시도가 제한되었습니다.' }); return; }
    const password = typeof req.body?.password === 'string' && req.body.password.length <= 1024 ? req.body.password : '';
    if (!verifyAdminPassword(options.db, password)) {
      const failed = recordAdminLoginFailure(options.db, key);
      if (failed.blocked) res.setHeader('Retry-After', String(failed.retryAfterSeconds));
      res.status(failed.blocked ? 429 : 401).json({ error: '비밀번호가 올바르지 않습니다.' }); return;
    }
    recordAdminLoginSuccess(options.db, key);
    res.cookie(COOKIE, createSessionToken(localSessionSecret, adminSessionEpoch(options.db)), {
      httpOnly: true, sameSite: 'strict', secure: false, path: '/', maxAge: 12 * 60 * 60 * 1000,
    });
    res.json({ ok: true });
  });
  app.post('/api/local-settings/logout', (req, res) => {
    res.clearCookie(COOKIE, { httpOnly: true, sameSite: 'strict', path: '/' }); res.json({ ok: true });
  });
  app.get('/api/local-settings', requireLocalAuth(localSessionSecret, options.db), (_req, res) => {
    try { res.json({ preferences: readRuntimePreferences(options.preferencesFile, options.legacyPreferences), stateMayDiffer: stateUncertain }); }
    catch { res.status(500).json({ error: '실행 설정을 읽지 못했습니다.' }); }
  });
  app.post('/api/local-settings/reconcile', requireLocalAuth(localSessionSecret, options.db), async (_req, res) => {
    const work = transitionQueue.then(async () => {
      if (!stateUncertain) {
        try { res.json({ preferences: readRuntimePreferences(options.preferencesFile, options.legacyPreferences), stateMayDiffer: false }); }
        catch { res.status(500).json({ error: '실행 설정을 읽지 못했습니다.' }); }
        return;
      }
      if (!options.adapter.reconcile) {
        res.status(503).json({ error: '실제 실행 상태를 안전하게 복구할 수 없습니다.', stateMayDiffer: true });
        return;
      }
      let effective: RuntimePreferences;
      try { effective = await options.adapter.reconcile(); }
      catch {
        res.status(503).json({ error: '저장된 실행 설정을 다시 적용하지 못했습니다. 현재 상태가 다를 수 있습니다.', stateMayDiffer: true });
        return;
      }
      try {
        writeRuntimePreferences(options.preferencesFile, effective);
        fs.unlinkSync(transitionMarker);
        stateUncertain = false;
        res.json({ preferences: effective, stateMayDiffer: false });
      } catch {
        stateUncertain = true;
        res.status(500).json({ error: '복구한 설정을 저장하거나 확인하지 못했습니다.', stateMayDiffer: true });
      }
    });
    transitionQueue = work.then(() => undefined, () => undefined);
    await work;
  });
  app.put('/api/local-settings', requireLocalAuth(localSessionSecret, options.db), async (req, res) => {
    const work = transitionQueue.then(async () => {
      if (stateUncertain) {
        res.status(409).json({ error: '실제 실행 상태를 확인하기 전에는 설정을 변경할 수 없습니다.', stateMayDiffer: true }); return;
      }
      let oldValue: RuntimePreferences;
      try { oldValue = readRuntimePreferences(options.preferencesFile, options.legacyPreferences); }
      catch { res.status(500).json({ error: '현재 실행 설정을 읽지 못했습니다.' }); return; }
      const nextValue = validateUpdate(req.body, oldValue);
      if (!nextValue) { res.status(400).json({ error: '네 개의 실행 설정은 모두 boolean이어야 합니다.' }); return; }
      if (preferenceKeys.every((key) => oldValue[key] === nextValue[key])) { res.json({ preferences: oldValue }); return; }
      try {
        fs.mkdirSync(path.dirname(transitionMarker), { recursive: true });
        fs.writeFileSync(transitionMarker, 'pending\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      } catch {
        stateUncertain = fs.existsSync(transitionMarker);
        res.status(503).json({ error: '설정 변경을 안전하게 시작할 수 없습니다.', persisted: false, stateMayDiffer: stateUncertain });
        return;
      }
      stateUncertain = true;
      try { await options.adapter.apply(oldValue, nextValue); }
      catch (error) {
        if (error && typeof error === 'object' && 'stateMayDiffer' in error && (error as { stateMayDiffer?: unknown }).stateMayDiffer === false) {
          try {
            fs.rmSync(transitionMarker, { force: true });
            stateUncertain = fs.existsSync(transitionMarker);
            if (stateUncertain) throw new Error('transition marker remains');
          } catch {
            stateUncertain = true;
            res.status(500).json({ error: '설정 변경을 안전하게 마무리하지 못했습니다.', persisted: false, stateMayDiffer: true });
            return;
          }
          res.status(503).json({ error: '실행 설정을 적용하지 못했습니다.', persisted: false, stateMayDiffer: false });
          return;
        }
        res.status(503).json({ error: '실행 설정을 적용하지 못했습니다. 실제 상태를 확인해 주세요.', persisted: false, stateMayDiffer: true }); return;
      }
      try { writeRuntimePreferences(options.preferencesFile, nextValue); }
      catch {
        res.status(500).json({ error: '설정 저장에 실패했습니다. 실제 실행 상태를 확인해 주세요.', persisted: false, stateMayDiffer: true });
        return;
      }
      try {
        fs.unlinkSync(transitionMarker);
        stateUncertain = false;
      } catch {
        res.status(500).json({ error: '설정 확인을 완료하지 못했습니다. 실제 실행 상태를 확인해 주세요.', stateMayDiffer: true });
        return;
      }
      res.json({ preferences: nextValue });
    });
    transitionQueue = work.then(() => undefined, () => undefined);
    await work;
  });
  app.get('/', (_req, res) => res.redirect('/local-settings/'));
  const settingsRoot = path.join(process.cwd(), 'public', 'local-settings');
  app.get('/local-settings/', (_req, res) => res.sendFile(path.join(settingsRoot, 'index.html')));
  app.get('/local-settings/app.js', (_req, res) => res.sendFile(path.join(settingsRoot, 'app.js')));
  app.get('/local-settings/styles.css', (_req, res) => res.sendFile(path.join(settingsRoot, 'styles.css')));
  return app;
}

export function createLocalSettingsServer(
  options: LocalSettingsAppOptions,
  binding: { host?: string; port?: number } = {},
): Server {
  if ((binding.host ?? '127.0.0.1') !== '127.0.0.1') {
    throw new Error('Local settings must bind exactly to 127.0.0.1');
  }
  const server = createServer(createLocalSettingsApp(options));
  server.listen(binding.port ?? 0, '127.0.0.1');
  return server;
}

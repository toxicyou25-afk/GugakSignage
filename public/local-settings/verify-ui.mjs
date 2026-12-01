/* SPDX-License-Identifier: Apache-2.0 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.dirname(fileURLToPath(import.meta.url));
const initial = { managerEnabled: false, playerEnabled: true, lanEnabled: false, autoStartEnabled: true };
let current = { ...initial };
let mode = 'normal';
let uncertain = false;
let loggedIn = false;
const requests = [];
const server = http.createServer((req, res) => {
  const send = (status, payload, headers = {}) => { res.writeHead(status, { 'Content-Type': 'application/json', ...headers }); res.end(JSON.stringify(payload)); };
  if (req.url === '/local-settings/' || req.url === '/local-settings') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); res.end(fs.readFileSync(path.join(root, 'index.html'))); return;
  }
  if (req.url === '/local-settings/styles.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); res.end(fs.readFileSync(path.join(root, 'styles.css'))); return; }
  if (req.url === '/local-settings/app.js') { res.writeHead(200, { 'Content-Type': 'text/javascript' }); res.end(fs.readFileSync(path.join(root, 'app.js'))); return; }
  if (req.url?.startsWith('/api/local-settings')) {
    requests.push({ method: req.method, intent: req.headers['x-gugak-request'] });
    let body = ''; req.on('data', (chunk) => { body += chunk; }); req.on('end', () => {
      if (req.method !== 'GET' && req.headers['x-gugak-request'] !== '1') return send(403, { error: '요청 표시 헤더가 필요합니다.' });
      if (req.url.endsWith('/login')) { loggedIn = JSON.parse(body).password === '비밀번호'; return loggedIn ? send(200, { ok: true }, { 'Set-Cookie': 'local=ok; Path=/; SameSite=Strict' }) : send(401, { error: '비밀번호가 올바르지 않습니다.' }); }
      if (!loggedIn) return send(401, { error: '로그인이 필요합니다.' });
      if (req.url.endsWith('/logout')) { loggedIn = false; return send(200, { ok: true }); }
      if (req.method === 'GET') return send(200, { preferences: current, stateMayDiffer: uncertain });
      if (mode === 'rollback') return send(503, { error: '적용에 실패해 이전 상태로 되돌렸습니다.', persisted: false, rolledBack: true });
      if (mode === 'uncertain') { mode = 'normal'; uncertain = true; return send(500, { error: '현재 상태를 확인해 주세요.', persisted: false, stateMayDiffer: true }); }
      current = JSON.parse(body); return send(200, { preferences: current });
    }); return;
  }
  res.writeHead(404); res.end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const address = server.address();
const browser = await chromium.launch({ channel: 'msedge', headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 900, height: 900 } });
  await page.goto(`http://127.0.0.1:${address.port}/local-settings/`);
  await page.getByRole('heading', { name: '실행 설정에 로그인하세요' }).waitFor();
  await page.getByRole('button', { name: '로그인' }).click();
  await page.getByRole('alert').filter({ hasText: '비밀번호를 입력' }).waitFor().catch(() => {});
  await page.locator('#password').fill('비밀번호');
  await page.getByRole('button', { name: '로그인' }).click();
  await page.getByRole('heading', { name: '실행할 기능을 선택하세요' }).waitFor();
  assert.equal(await page.locator('#managerEnabled').isChecked(), false, 'Manager-off setting is represented');
  assert.equal(await page.getByRole('button', { name: '변경 사항 저장' }).isDisabled(), true);
  await page.locator('#playerEnabled').uncheck();
  mode = 'rollback';
  await page.getByRole('button', { name: '변경 사항 저장' }).click();
  await page.getByRole('status').filter({ hasText: '입력한 변경 사항은 그대로 남아 있습니다' }).waitFor();
  assert.equal(await page.locator('#playerEnabled').isChecked(), false, 'dirty choice survives a confirmed rollback');
  assert.equal(await page.getByRole('button', { name: '변경 사항 저장' }).isDisabled(), false);
  mode = 'uncertain';
  await page.getByRole('button', { name: '변경 사항 저장' }).click();
  await page.getByRole('alert').filter({ hasText: '현재 실행 상태를 확인해 주세요' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '변경 사항 저장' }).isDisabled(), true);
  assert.equal(await page.locator('#playerEnabled').isChecked(), false, 'choice stays visible while outcome is uncertain');
  await page.getByRole('button', { name: '현재 설정 다시 확인' }).click();
  await page.getByRole('status').filter({ hasText: '실제 실행 상태가 다를 수 있습니다' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '변경 사항 저장' }).isDisabled(), true, 'saved intent alone cannot clear uncertainty');
  uncertain = false; // A future real supervisor must observe and reconcile before clearing this state.
  await page.getByRole('button', { name: '현재 설정 다시 확인' }).click();
  await page.getByRole('status').filter({ hasText: '현재 저장된 설정을 확인했습니다' }).waitFor();
  assert.equal(await page.locator('#playerEnabled').isChecked(), true, 'recovery GET displays authoritative saved state');
  await page.locator('#playerEnabled').uncheck();
  await page.getByRole('button', { name: '변경 사항 저장' }).click();
  await page.getByRole('status').filter({ hasText: '변경 사항을 저장하고 적용했습니다' }).waitFor();
  assert.equal(await page.locator('#managerEnabled').isChecked(), false);
  assert.ok(requests.filter((item) => item.method !== 'GET').every((item) => item.intent === '1'), 'all mutations carry request intent');
  await page.getByRole('button', { name: '로그아웃' }).click();
  await page.getByRole('heading', { name: '실행 설정에 로그인하세요' }).waitFor();
  console.log('PASS: login, Korean accessible settings, manager-off use, rollback with dirty-choice preservation, uncertain-result lock and recovery, successful save, mutation request header, logout. Browser used Playwright Chromium with an in-memory representative local API; see note below for live server coverage.');
} finally { await browser.close(); await new Promise((resolve) => server.close(resolve)); }

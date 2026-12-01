/* SPDX-License-Identifier: Apache-2.0 */
const KEYS = ['managerEnabled', 'playerEnabled', 'lanEnabled', 'autoStartEnabled'];
const $ = (id) => document.getElementById(id);
const loginPanel = $('login-panel');
const settingsPanel = $('settings-panel');
const loginForm = $('login-form');
const loginButton = $('login-button');
const password = $('password');
const fields = $('preference-list');
const saveButton = $('save-button');
const dirtyHint = $('dirty-hint');
const status = $('status-message');
const content = $('settings-content');
let saved = null;
let busy = false;
let lockedUncertain = false;

class ApiError extends Error {
  constructor(message, httpStatus, detail = null) { super(message); this.httpStatus = httpStatus; this.detail = detail; }
}

async function api(path, options = {}) {
  const method = (options.method || 'GET').toUpperCase();
  const headers = { ...(options.headers || {}) };
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) headers['X-Gugak-Request'] = '1';
  let body = options.body;
  if (body !== undefined && typeof body !== 'string') { headers['Content-Type'] = 'application/json'; body = JSON.stringify(body); }
  let response;
  try { response = await fetch(path, { ...options, method, headers, body, credentials: 'same-origin', cache: 'no-store' }); }
  catch { throw new ApiError('서버에 연결하지 못했습니다. 이 컴퓨터의 안내판 서버가 실행 중인지 확인해 주세요.'); }
  let data = null;
  try { data = await response.json(); } catch { /* use status-based copy */ }
  if (!response.ok) throw new ApiError(data?.error || `요청을 처리하지 못했습니다. (${response.status})`, response.status, data);
  return data;
}

function setStatus(message = '', type = '') {
  status.textContent = message;
  status.className = `status-message${type ? ` ${type}` : ''}`;
  status.hidden = !message;
}
function readForm() { return Object.fromEntries(KEYS.map((key) => [key, $(key).checked])); }
function isDirty() { return saved !== null && KEYS.some((key) => readForm()[key] !== saved[key]); }
function updateControls() {
  const dirty = isDirty();
  fields.disabled = busy || lockedUncertain || saved === null;
  saveButton.disabled = busy || lockedUncertain || saved === null || !dirty;
  $('logout-button').disabled = busy;
  $('refresh-button').disabled = busy;
  $('refresh-button').textContent = busy ? '실행 상태를 확인하는 중…' : lockedUncertain ? '저장된 설정으로 복구하기' : '현재 설정 다시 확인';
  dirtyHint.textContent = lockedUncertain ? '실제 실행 상태를 확인할 때까지 변경할 수 없습니다.' : dirty ? '저장되지 않은 변경 사항이 있습니다.' : '현재 저장된 설정입니다.';
  content.setAttribute('aria-busy', String(busy));
}
function showSettings() {
  loginPanel.hidden = true;
  settingsPanel.hidden = false;
  document.title = '기기 실행 설정 · 열린안내판';
}
function showLogin(message = '') {
  settingsPanel.hidden = true;
  loginPanel.hidden = false;
  $('uncertain-message').hidden = true;
  $('login-message').textContent = message;
  $('login-message').hidden = !message;
  $('password').setAttribute('aria-invalid', message ? 'true' : 'false');
  document.title = '로그인 · 기기 실행 설정';
  if (!busy) password.focus();
}
function renderPreferences(preferences) {
  if (!preferences || KEYS.some((key) => typeof preferences[key] !== 'boolean')) throw new ApiError('서버에서 올바른 실행 설정을 받지 못했습니다. 다시 확인해 주세요.');
  saved = Object.fromEntries(KEYS.map((key) => [key, preferences[key]]));
  for (const key of KEYS) $(key).checked = saved[key];
  lockedUncertain = false;
  $('uncertain-message').hidden = true;
  setStatus();
  updateControls();
}
async function loadSettings({recovery = false} = {}) {
  busy = true;
  setStatus(recovery ? '저장된 설정을 다시 확인하는 중…' : '설정을 불러오는 중…', 'pending');
  updateControls();
  try {
    const data = recovery && lockedUncertain
      ? await api('/api/local-settings/reconcile', { method: 'POST' })
      : await api('/api/local-settings');
    renderPreferences(data?.preferences);
    if (data?.stateMayDiffer) {
      lockedUncertain = true;
      $('uncertain-message').hidden = false;
      setStatus('저장된 설정과 실제 실행 상태가 다를 수 있습니다. 실제 상태를 확인해야 합니다.', 'error');
    } else if (recovery) setStatus('현재 저장된 설정을 확인했습니다. 아래 값은 서버에서 다시 불러온 상태입니다.');
    $('load-message').hidden = true;
  } catch (error) {
    if (error.httpStatus === 401) { showLogin('로그인이 만료되었습니다. 다시 로그인해 주세요.'); return; }
    if (!recovery) $('load-message').textContent = `${error.message} 다시 불러오기를 선택해 주세요.`;
    $('load-message').hidden = false;
    $('load-message').setAttribute('role', 'alert');
    if (!lockedUncertain) setStatus(error.message, 'error');
  } finally { busy = false; updateControls(); }
}

loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (busy) return;
  const value = password.value;
  $('login-message').hidden = true;
  password.removeAttribute('aria-invalid');
  busy = true;
  loginButton.disabled = true;
  loginButton.textContent = '로그인 중…';
  try {
    await api('/api/local-settings/login', { method: 'POST', body: { password: value } });
    password.value = '';
    showSettings();
    await loadSettings();
  } catch (error) {
    if (!settingsPanel.hidden && error.httpStatus === 401) showLogin('로그인이 만료되었습니다. 다시 로그인해 주세요.');
    else showLogin(error.message);
  } finally {
    busy = false;
    loginButton.disabled = false;
    loginButton.textContent = '로그인';
  }
});

for (const key of KEYS) $(key).addEventListener('change', () => { setStatus(); updateControls(); });
saveButton.addEventListener('click', async () => {
  if (busy || lockedUncertain || !isDirty()) return;
  const intended = readForm();
  busy = true;
  setStatus('변경 사항을 저장하고 실행 상태를 적용하는 중…', 'pending');
  saveButton.textContent = '저장 중…';
  updateControls();
  try {
    const data = await api('/api/local-settings', { method: 'PUT', body: intended });
    if (!data?.preferences || KEYS.some((key) => data.preferences[key] !== intended[key])) {
      lockedUncertain = true;
      $('uncertain-message').hidden = false;
      setStatus('서버 응답이 요청한 설정과 일치하지 않습니다. 성공 여부를 확인할 수 없습니다.', 'error');
      return;
    }
    renderPreferences(data.preferences);
    setStatus('변경 사항을 저장하고 적용했습니다.');
  } catch (error) {
    const detail = error.detail;
    if (detail?.stateMayDiffer) {
      lockedUncertain = true;
      $('uncertain-message').hidden = false;
      setStatus('실행 상태가 설정과 다를 수 있습니다. 실제 상태를 다시 확인해 주세요.', 'error');
    } else if (error.httpStatus === 401) {
      showLogin('로그인이 만료되었습니다. 로그인 후 설정을 다시 확인해 주세요.');
    } else if (detail?.rolledBack === true || detail?.persisted === false) {
      setStatus(`${error.message} 입력한 변경 사항은 그대로 남아 있습니다. 내용을 확인하고 다시 저장할 수 있습니다.`, 'error');
    } else {
      lockedUncertain = true;
      $('uncertain-message').hidden = false;
      setStatus('저장 결과를 확인할 수 없습니다. 실제 실행 상태가 요청과 다를 수 있으므로 먼저 다시 확인해 주세요. 변경 사항은 화면에 남아 있습니다.', 'error');
    }
  } finally {
    busy = false;
    saveButton.textContent = '변경 사항 저장';
    updateControls();
  }
});
$('refresh-button').addEventListener('click', () => { if (!busy) loadSettings({recovery: true}); });
$('logout-button').addEventListener('click', async () => {
  if (busy) return;
  busy = true;
  $('logout-button').textContent = '로그아웃 중…';
  updateControls();
  try {
    await api('/api/local-settings/logout', { method: 'POST' });
    saved = null;
    password.value = '';
    showLogin('로그아웃했습니다. 다시 로그인하면 설정을 확인할 수 있습니다.');
  } catch (error) {
    setStatus(`${error.message} 로그아웃 여부를 확인할 수 없습니다.`, 'error');
  } finally {
    busy = false;
    $('logout-button').textContent = '로그아웃';
    updateControls();
  }
});

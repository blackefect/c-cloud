// API client: Proxmox VE API through the appliance gateway, appliance API (/cloud), SSO session

import { enc, isUpid, parseUPID, sleep } from './util.js';

export class ApiError extends Error {
  constructor(status, message, errors) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.errors = errors || null;
  }
}

export const session = {
  username: null,
  display: null,
  csrf: null,
  cap: {},
  pveuser: null,
  lastRenew: 0,
};

/* Connection context ("vCenter inventory"): settings that exist per cluster/host
   (storage definitions, firewall, SDN, backup jobs …) go to the selected connection.
   Requests below /nodes/<node>/ are routed by the appliance itself. */
const CTX_KEY = 'pvecloud-context';
export const context = { id: localStorage.getItem(CTX_KEY) || '', list: [] };
const contextListeners = new Set();
export function onContext(fn) { contextListeners.add(fn); }
export function setContext(id, list) {
  if (list) context.list = list;
  const ids = context.list.map((c) => c.id);
  const next = ids.includes(id) ? id : (ids[0] || '');
  const changed = next !== context.id;
  context.id = next;
  if (next) localStorage.setItem(CTX_KEY, next);
  if (changed) contextListeners.forEach((fn) => { try { fn(next); } catch (e) { console.error(e); } });
}
export function connectionName(id) {
  const c = context.list.find((x) => x.id === id);
  return c ? c.name : (id || '');
}

let authLostHandler = () => {};
export function onAuthLost(fn) { authLostHandler = fn; }

function encodeParams(params) {
  const usp = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue;
    if (Array.isArray(v)) { v.forEach((x) => usp.append(k, x)); continue; }
    usp.append(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
  }
  return usp.toString();
}

function withQuery(path, params) {
  const qs = encodeParams(params);
  return qs ? `${path}${path.includes('?') ? '&' : '?'}${qs}` : path;
}

async function send(url, init, opts = {}) {
  if (init.method !== 'GET' && session.csrf) init.headers.CSRFPreventionToken = session.csrf;
  let res; let text;
  try {
    res = await fetch(url, { ...init, credentials: 'same-origin', cache: 'no-store' });
    text = await res.text();
  } catch {
    throw new ApiError(0, 'Netzwerkfehler – die Appliance ist nicht erreichbar.');
  }
  let json = null;
  try { json = JSON.parse(text); } catch { /* empty or not json */ }
  if (!res.ok) {
    if (res.status === 401 && !opts.noAuthHandler && session.username) authLostHandler();
    throw new ApiError(res.status, String((json && json.message) || res.statusText || `HTTP ${res.status}`).trim(), json && json.errors);
  }
  return opts.full ? json || {} : json && json.data;
}

/** Proxmox VE API. Options: connection (default: the selected one), full (whole answer), noAuthHandler. */
function request(method, path, params, opts = {}) {
  const init = { method, headers: {} };
  const url = '/api2/json' + (method === 'GET' || method === 'DELETE' ? withQuery(path, params) : path);
  if (method === 'POST' || method === 'PUT') {
    init.body = encodeParams(params);
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
  }
  const conn = opts.connection ?? context.id;
  if (conn) init.headers['X-PVE-Connection'] = conn;
  return send(url, init, opts);
}

export const api = {
  get: (path, params, opts) => request('GET', path, params, opts),
  post: (path, params, opts) => request('POST', path, params, opts),
  put: (path, params, opts) => request('PUT', path, params, opts),
  del: (path, params, opts) => request('DELETE', path, params, opts),
};

export function errorText(e) {
  if (!e) return 'Unbekannter Fehler';
  if (typeof e === 'string') return e;
  let msg = e.message || String(e);
  if (e.errors && typeof e.errors === 'object') {
    const details = Object.entries(e.errors).map(([k, v]) => `${k}: ${String(v).trim()}`).join('\n');
    if (details) msg = `${msg}\n${details}`;
  }
  return msg;
}

/* ------------------------------------------------------------------------
   Upload with progress (multipart, XHR)
   ------------------------------------------------------------------------ */
export function uploadFile(path, fields, file, onProgress) {
  return new Promise((resolve, reject) => {
    const fd = new FormData();
    for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== '') fd.append(k, v);
    fd.append('filename', file, file.name);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api2/json' + path);
    if (session.csrf) xhr.setRequestHeader('CSRFPreventionToken', session.csrf);
    if (context.id) xhr.setRequestHeader('X-PVE-Connection', context.id);
    xhr.upload.addEventListener('progress', (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded, e.total); });
    xhr.addEventListener('load', () => {
      let json = null;
      try { json = JSON.parse(xhr.responseText); } catch { /* ignore */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(json ? json.data : null);
      else reject(new ApiError(xhr.status, (json && json.message) || xhr.statusText || `HTTP ${xhr.status}`, json && json.errors));
    });
    xhr.addEventListener('error', () => reject(new ApiError(0, 'Upload fehlgeschlagen (Netzwerkfehler)')));
    xhr.addEventListener('abort', () => reject(Object.assign(new ApiError(0, 'Upload abgebrochen'), { cancelled: true })));
    xhr.send(fd);
    if (onProgress) onProgress(0, file.size, xhr);
  });
}

/* ------------------------------------------------------------------------
   Tasks
   ------------------------------------------------------------------------ */
export const taskPath = (upid) => `/nodes/${enc(parseUPID(upid).node)}/tasks/${enc(upid)}`;

export async function waitTask(upid, { onUpdate, interval = 1200 } = {}) {
  if (!isUpid(upid)) return null;
  for (;;) {
    let st;
    try {
      st = await api.get(`${taskPath(upid)}/status`);
    } catch (e) {
      if (e.status === 0) { await sleep(interval * 2); continue; }
      throw e;
    }
    if (onUpdate) onUpdate(st);
    if (st.status === 'stopped') {
      const ex = st.exitstatus || '';
      if (ex === 'OK' || ex.startsWith('WARNINGS')) return st;
      throw new ApiError(500, ex || 'Aufgabe fehlgeschlagen');
    }
    await sleep(interval);
  }
}

/* ------------------------------------------------------------------------
   Authentication: single sign-on of the appliance (HttpOnly session cookie)
   ------------------------------------------------------------------------ */
const RENEW_MS = 10 * 60 * 1000;
let renewTimer = null;

function applyLogin(data) {
  session.username = data.username;
  session.display = data.display || data.username;
  session.csrf = data.CSRFPreventionToken;
  session.cap = data.cap || {};
  session.pveuser = data.pveuser || null;
  session.lastRenew = Date.now();
  clearInterval(renewTimer);
  renewTimer = setInterval(() => { renewTicket().catch(() => {}); }, RENEW_MS);
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && session.username && Date.now() - session.lastRenew > RENEW_MS) {
    renewTicket().catch(() => {});
  }
});

/** Extends the session and reloads the permissions (cap). */
export async function renewTicket() {
  if (!session.username) throw new ApiError(401, 'Keine Sitzung');
  applyLogin(await cloud.post('/cloud/session'));
}

/** Returns {ok:true} or {tfa:{ticket}} (second step with loginTfa). */
export async function login(username, password) {
  const data = await cloud.post('/cloud/login', { username, password }, { noAuthHandler: true });
  if (data && data.tfa) return { tfa: { username, ticket: data.tfa_ticket } };
  applyLogin(data);
  return { ok: true };
}

export async function loginTfa(pending, code) {
  applyLogin(await cloud.post('/cloud/login', { tfa_ticket: pending.ticket, otp: code }, { noAuthHandler: true }));
}

/** First start: setup code from the console of the appliance + first administrator. */
export async function setupAppliance(code, username, password, profile = {}) {
  applyLogin(await cloud.post('/cloud/setup', { code, username, password, ...profile }, { noAuthHandler: true }));
}

/** First start: restores the configuration of another appliance (the server restarts itself). */
export function restoreAppliance(code, passphrase, data) {
  return cloud.post('/cloud/setup/restore', { code, passphrase, data }, { noAuthHandler: true });
}

export async function restoreSession() {
  try {
    applyLogin(await cloud.get('/cloud/session', null, { noAuthHandler: true }));
    return true;
  } catch (e) {
    if (e.status === 0 || e.status >= 500) throw e;
    return false;
  }
}

const LOGOUT_MESSAGE = 'pvecloud-logout-message';

/**
 * Ends the session and reloads the page, so that nothing of the user stays in memory.
 * With a message (lost session) it is shown at the login, which leads back to the current page.
 */
export async function logout(message) {
  if (!session.username) return;
  const done = cloud.post('/cloud/logout', {}, { noAuthHandler: true }).catch(() => {});
  session.username = null;
  if (message) sessionStorage.setItem(LOGOUT_MESSAGE, message);
  else history.replaceState(null, '', '/#/dashboard');
  await Promise.race([done, sleep(2000)]);
  location.reload();
}

export function logoutMessage() {
  const message = sessionStorage.getItem(LOGOUT_MESSAGE);
  sessionStorage.removeItem(LOGOUT_MESSAGE);
  return message;
}

/** Short user name for tasks/logs: "bob@pvecloud!sso" -> "bob", service account -> "Appliance". */
export function displayUser(u) {
  const s = String(u || '');
  if (/^appliance@pvecloud(!|$)/.test(s)) return 'Appliance';
  return s.replace(/@pvecloud(![\w.-]+)?$/, '');
}

/** Checks a privilege from the "cap" structure returned on login. */
export const can = (group, priv) => !!session.cap[group]?.[priv];

/* ------------------------------------------------------------------------
   Appliance API (/cloud/…): JSON in, {data} out
   ------------------------------------------------------------------------ */
export function cloudRequest(method, path, body, opts) {
  const init = { method, headers: { 'X-Requested-With': 'pve-cloud' } };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return send(path, init, opts);
}

export const cloud = {
  get: (path, params, opts) => cloudRequest('GET', withQuery(path, params), undefined, opts),
  post: (path, body, opts) => cloudRequest('POST', path, body || {}, opts),
  put: (path, body, opts) => cloudRequest('PUT', path, body || {}, opts),
  del: (path, params, opts) => cloudRequest('DELETE', withQuery(path, params), undefined, opts),
};

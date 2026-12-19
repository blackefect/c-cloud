// API client: Proxmox VE API through the appliance gateway, appliance API (/cloud), SSO session

import { parseUPID, sleep } from './util.js';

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
  tfa: false,
  connections: 0,
  pveuser: null,
  lastRenew: 0,
};

/* Connection context ("vCenter inventory"): settings that exist per cluster/host
   (storage definitions, firewall, SDN, backup jobs …) go to the selected connection.
   Requests below /nodes/<node>/ are routed by the appliance itself. */
const CTX_KEY = 'pvecloud-context';
export const context = { id: localStorage.getItem(CTX_KEY) || '', list: [] };
const contextListeners = new Set();
export function onContext(fn) { contextListeners.add(fn); return () => contextListeners.delete(fn); }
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
  return usp;
}

export async function request(method, path, params, opts = {}) {
  let url = '/api2/json' + path;
  const init = { method, headers: {}, credentials: 'same-origin', cache: 'no-store' };
  const usp = encodeParams(params);
  if (method === 'GET' || method === 'DELETE') {
    const qs = usp.toString();
    if (qs) url += (url.includes('?') ? '&' : '?') + qs;
  } else {
    init.body = usp.toString();
    init.headers['Content-Type'] = 'application/x-www-form-urlencoded';
  }
  if (method !== 'GET' && session.csrf) init.headers.CSRFPreventionToken = session.csrf;
  const conn = opts.connection !== undefined ? opts.connection : context.id;
  if (conn) init.headers['X-PVE-Connection'] = conn;
  if (opts.signal) init.signal = opts.signal;
  let res;
  try {
    res = await fetch(url, init);
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError(0, 'Netzwerkfehler – der Server ist nicht erreichbar.');
  }
  const text = await res.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { /* not json */ }
  }
  if (!res.ok) {
    const msg = String((json && json.message) || res.statusText || `HTTP ${res.status}`).trim();
    if (res.status === 401 && !opts.noAuthHandler && session.username) authLostHandler();
    throw new ApiError(res.status, msg, json && json.errors);
  }
  if (opts.full) return json || {};
  return json ? json.data : null;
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
export function taskPath(upid) {
  const { node } = parseUPID(upid);
  return `/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}`;
}

export async function waitTask(upid, { onUpdate, interval = 1200 } = {}) {
  if (!upid || typeof upid !== 'string' || !upid.startsWith('UPID:')) return null;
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
  session.tfa = !!data.tfa;
  session.connections = data.connections || 0;
  session.pveuser = data.pveuser || null;
  session.lastRenew = Date.now();
  scheduleRenew();
}

function scheduleRenew() {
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
  applyLogin(await cloudRequest('POST', '/cloud/session', {}));
}

/** Returns {ok:true} or {tfa:{ticket}} (second step with loginTfa). */
export async function login(username, password) {
  const data = await cloudRequest('POST', '/cloud/login', { username, password }, { noAuthHandler: true });
  if (data && data.tfa) return { tfa: { username, ticket: data.tfa_ticket } };
  applyLogin(data);
  return { ok: true };
}

export async function loginTfa(pending, code) {
  applyLogin(await cloudRequest('POST', '/cloud/login', { tfa_ticket: pending.ticket, otp: code }, { noAuthHandler: true }));
}

/** First start: setup code from the console of the appliance + first administrator. */
export async function setupAppliance(code, username, password, profile = {}) {
  applyLogin(await cloudRequest('POST', '/cloud/setup', { code, username, password, ...profile }, { noAuthHandler: true }));
}

/** First start: restores the configuration of another appliance (the server restarts itself). */
export function restoreAppliance(code, passphrase, data) {
  return cloudRequest('POST', '/cloud/setup/restore', { code, passphrase, data }, { noAuthHandler: true });
}

export async function restoreSession() {
  try {
    applyLogin(await cloudRequest('GET', '/cloud/session', undefined, { noAuthHandler: true }));
    return true;
  } catch (e) {
    if (e.status === 0 || e.status >= 500) throw e;
    return false;
  }
}

export function logout() {
  clearInterval(renewTimer);
  if (session.username) cloudRequest('POST', '/cloud/logout', {}, { noAuthHandler: true }).catch(() => {});
  session.username = null;
  session.csrf = null;
  session.cap = {};
}

/** Short user name for tasks/logs: "bob@pvecloud!sso" -> "bob", service account -> "Appliance". */
export function displayUser(u) {
  const s = String(u || '');
  if (/^appliance@pvecloud(!|$)/.test(s)) return 'Appliance';
  return s.replace(/@pvecloud(![\w.-]+)?$/, '');
}

/** Checks a privilege from the "cap" structure returned on login. */
export function can(group, priv) {
  const g = session.cap && session.cap[group];
  return !!(g && g[priv]);
}

/* ------------------------------------------------------------------------
   Backend extras (SSH key store, tenants)
   ------------------------------------------------------------------------ */
export async function cloudRequest(method, path, body, opts = {}) {
  const init = { method, credentials: 'same-origin', headers: { 'X-Requested-With': 'pve-cloud' }, cache: 'no-store' };
  if (method !== 'GET' && session.csrf) init.headers.CSRFPreventionToken = session.csrf;
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try { res = await fetch(path, init); } catch { throw new ApiError(0, 'Netzwerkfehler – die Appliance ist nicht erreichbar.'); }
  let json = null;
  try { json = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    if (res.status === 401 && !opts.noAuthHandler && session.username) authLostHandler();
    throw new ApiError(res.status, String((json && json.message) || res.statusText).trim(), json && json.errors);
  }
  return json ? json.data : null;
}

function withQuery(path, params) {
  const qs = encodeParams(params).toString();
  return qs ? `${path}${path.includes('?') ? '&' : '?'}${qs}` : path;
}

/** Appliance API (/cloud/…): JSON in, {data} out. */
export const cloud = {
  get: (path, params, opts) => cloudRequest('GET', withQuery(path, params), undefined, opts),
  post: (path, body, opts) => cloudRequest('POST', path, body || {}, opts),
  put: (path, body, opts) => cloudRequest('PUT', path, body || {}, opts),
  del: (path, params, opts) => cloudRequest('DELETE', withQuery(path, params), undefined, opts),
};

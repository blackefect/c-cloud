// Shared, polled data: cluster resources, guest IPs, running tasks

import { api, waitTask, errorText, cloudRequest, setContext, context } from './api.js';
import { parseUPID, taskTitle, taskStatus } from './util.js';
import { toast } from './ui.js';

/* ------------------------------------------------------------------------
   App config (brand, flavors) from the backend
   ------------------------------------------------------------------------ */
export const appConfig = { brand: 'PVE Cloud', version: '', flavors: [], setup: false, connected: false };

export async function loadAppConfig() {
  try {
    const res = await fetch('/cloud/config.json', { cache: 'no-store' });
    if (res.ok) {
      const js = await res.json();
      Object.assign(appConfig, (js && js.data) || js);
    }
  } catch { /* defaults */ }
  return appConfig;
}

/* ------------------------------------------------------------------------
   Inventory of the appliance: connected clusters / hosts
   ------------------------------------------------------------------------ */
// Only scope displayed rows. Provisioning and migration need the full inventory.
export const hostView = {
  node: '',
  rows(data) {
    return this.node ? (data || []).filter((row) => row.node === this.node) : (data || []);
  },
};

export const inventory = { connections: [], loaded: false };

export async function loadConnections() {
  try {
    inventory.connections = (await cloudRequest('GET', '/cloud/connections')) || [];
    inventory.loaded = true;
  } catch {
    inventory.connections = [];
  }
  const saved = localStorage.getItem('pvecloud-host-view');
  hostView.node = inventory.connections.some((c) => c.id === context.id && c.nodes?.some((n) => n.node === saved)) ? saved : '';
  setContext(context.id, inventory.connections.map((c) => ({ id: c.id, name: c.name, kind: c.kind })));
  return inventory.connections;
}

/** Connection a node belongs to (from the resources of the inventory). */
export function connectionOfNode(node, d) {
  const n = (d || resData || []).find((r) => r.type === 'node' && r.node === node);
  return n ? n.connection : null;
}

/* ------------------------------------------------------------------------
   Tenants ("Mandanten"): context of the logged-in user
   ------------------------------------------------------------------------ */
export const TENANT_ROLES = {
  admin: { label: 'Administrator', text: 'Instanzen verwalten und Benutzer des Mandanten verwalten' },
  member: { label: 'Benutzer', text: 'Instanzen erstellen, ändern, bedienen und löschen' },
  viewer: { label: 'Lesezugriff', text: 'Instanzen und Verbrauch ansehen' },
};

export const tenancy = { loaded: false, operator: false, user: null, membership: [], tenants: [] };

export async function loadTenancy() {
  try {
    const d = await cloudRequest('GET', '/cloud/tenants');
    Object.assign(tenancy, { operator: false, membership: [], tenants: [] }, d || {}, { loaded: true });
  } catch {
    Object.assign(tenancy, { loaded: false, operator: false, membership: [], tenants: [] });
  }
  return tenancy;
}

export function tenantById(id) {
  return tenancy.tenants.find((t) => t.id === id) || null;
}

/** Tenant a pool belongs to (the tenant's pool or one of its sub-pools). */
export function tenantOfPool(pool) {
  if (!pool) return null;
  return tenancy.tenants.find((t) => pool === t.id || pool.startsWith(`${t.id}/`)) || null;
}

/** The tenant the user belongs to ({ tenant, role }) – null for operators and users without tenant. */
export function myTenant() {
  if (tenancy.operator || !tenancy.membership.length) return null;
  const m = tenancy.membership[0];
  const t = tenantById(m.tenant);
  return t ? { tenant: t, role: m.role } : null;
}

/* ------------------------------------------------------------------------
   Cluster resources (polled while subscribed)
   ------------------------------------------------------------------------ */
const POLL_MS = 5000;
const listeners = new Set();
let resData = null;
let resTimer = null;
let resInflight = null;

async function fetchResources() {
  if (resInflight) return resInflight;
  resInflight = api.get('/cluster/resources')
    .then((d) => { resData = d || []; listeners.forEach((fn) => { try { fn(resData); } catch (e) { console.error(e); } }); return resData; })
    .finally(() => { resInflight = null; });
  return resInflight;
}

function tick() {
  if (document.visibilityState === 'visible') fetchResources().catch(() => {});
}

export const resources = {
  get data() { return resData; },
  refresh: () => fetchResources(),
  async load() { return resData || fetchResources(); },
  subscribe(fn) {
    listeners.add(fn);
    if (resData) fn(resData);
    if (!resTimer) {
      resTimer = setInterval(tick, POLL_MS);
      fetchResources().catch(() => {});
    }
    return () => {
      listeners.delete(fn);
      if (!listeners.size) { clearInterval(resTimer); resTimer = null; }
    };
  },
  guests(d = resData) { return (d || []).filter((r) => r.type === 'qemu' || r.type === 'lxc'); },
  nodes(d = resData) { return (d || []).filter((r) => r.type === 'node'); },
  storages(d = resData) { return (d || []).filter((r) => r.type === 'storage'); },
  pools(d = resData) { return (d || []).filter((r) => r.type === 'pool'); },
  guest(vmid, d = resData, scope = {}) {
    const matches = (d || []).filter((r) => (r.type === 'qemu' || r.type === 'lxc') && Number(r.vmid) === Number(vmid)
      && (!scope.node || r.node === scope.node) && (!scope.connection || r.connection === scope.connection)
      && (!scope.type || r.type === scope.type));
    return matches.length === 1 ? matches[0] : null;
  },
};

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && resTimer) fetchResources().catch(() => {});
});

export async function onlineNodes() {
  const d = await resources.load();
  return resources.nodes(d).filter((n) => n.status === 'online').map((n) => n.node).sort();
}

/* ------------------------------------------------------------------------
   Guest IP addresses (guest agent / LXC interfaces), cached
   ------------------------------------------------------------------------ */
const ipCache = new Map();
const ipQueue = [];
let ipActive = 0;
const IP_TTL = 60000;
const IP_FAIL_TTL = 180000;
const ipListeners = new Set();

export function extractIps(ifaces) {
  const out = [];
  for (const nic of ifaces || []) {
    if (!nic || nic.name === 'lo' || /^(lo|docker|veth|br-|virbr|cni|flannel|cali)/.test(nic.name || '')) continue;
    const addrs = nic['ip-addresses'] || [];
    for (const a of addrs) {
      const ip = a['ip-address'];
      if (!ip || ip.startsWith('127.') || ip === '::1' || ip.toLowerCase().startsWith('fe80')) continue;
      out.push(ip);
    }
    if (!addrs.length) {
      for (const k of ['inet', 'inet6']) {
        if (nic[k]) {
          const ip = String(nic[k]).split('/')[0];
          if (ip && !ip.startsWith('127.') && ip !== '::1' && !ip.toLowerCase().startsWith('fe80')) out.push(ip);
        }
      }
    }
  }
  return [...new Set(out)].sort((a, b) => (a.includes(':') ? 1 : 0) - (b.includes(':') ? 1 : 0));
}

export function staticIps(cfg) {
  const out = [];
  for (const [k, v] of Object.entries(cfg || {})) {
    if (!/^ipconfig\d+$/.test(k)) continue;
    for (const part of String(v).split(',')) {
      const [pk, pv] = part.split('=');
      if ((pk === 'ip' || pk === 'ip6') && pv && !['dhcp', 'auto', 'manual'].includes(pv)) out.push(pv.split('/')[0]);
    }
  }
  return out;
}

export async function fetchGuestIps(g) {
  const base = `/nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}`;
  if (g.type === 'qemu') {
    try {
      const r = await api.get(`${base}/agent/network-get-interfaces`, null, { noAuthHandler: true });
      return extractIps(r && r.result);
    } catch (e) {
      // No guest agent: fall back to static cloud-init addresses
      const cfg = await api.get(`${base}/config`, null, { noAuthHandler: true }).catch(() => null);
      const ips = staticIps(cfg);
      if (ips.length) return ips;
      throw e;
    }
  }
  const r = await api.get(`${base}/interfaces`, null, { noAuthHandler: true });
  return extractIps(r);
}

function pumpIps() {
  while (ipActive < 3 && ipQueue.length) {
    const g = ipQueue.shift();
    const key = `${g.type}/${g.vmid}`;
    ipActive++;
    fetchGuestIps(g)
      .then((ips) => ipCache.set(key, { ips, ts: Date.now(), ok: true }))
      .catch(() => ipCache.set(key, { ips: [], ts: Date.now(), ok: false }))
      .finally(() => {
        ipActive--;
        const e = ipCache.get(key);
        if (e) e.pending = false;
        ipListeners.forEach((fn) => fn(key));
        pumpIps();
      });
  }
}

export function guestIps(g) {
  const e = ipCache.get(`${g.type}/${g.vmid}`);
  return e ? e.ips : null;
}

export function requestIps(guests) {
  const now = Date.now();
  for (const g of guests) {
    if (g.status !== 'running' || g.template) continue;
    const key = `${g.type}/${g.vmid}`;
    const e = ipCache.get(key);
    if (e && (e.pending || now - e.ts < (e.ok ? IP_TTL : IP_FAIL_TTL))) continue;
    ipCache.set(key, { ips: e ? e.ips : [], ts: e ? e.ts : 0, ok: e ? e.ok : false, pending: true });
    ipQueue.push(g);
  }
  pumpIps();
}

export function onIpUpdate(fn) {
  ipListeners.add(fn);
  return () => ipListeners.delete(fn);
}

/* ------------------------------------------------------------------------
   Task tracking (started in this session) + cluster task list
   ------------------------------------------------------------------------ */
const taskListeners = new Set();
let clusterTasks = [];
let taskTimer = null;
let openTaskLog = null; // set by views/tasks.js to avoid circular imports

export function setTaskLogOpener(fn) { openTaskLog = fn; }
export function showTaskLog(upid) { if (openTaskLog) openTaskLog(upid); }

export async function refreshClusterTasks() {
  try {
    clusterTasks = (await api.get('/cluster/tasks')) || [];
    clusterTasks.sort((a, b) => (b.starttime || 0) - (a.starttime || 0));
    taskListeners.forEach((fn) => fn(clusterTasks));
  } catch { /* ignore */ }
  return clusterTasks;
}

export function onTasks(fn) {
  taskListeners.add(fn);
  fn(clusterTasks);
  if (!taskTimer) {
    taskTimer = setInterval(() => { if (document.visibilityState === 'visible') refreshClusterTasks(); }, 8000);
    refreshClusterTasks();
  }
  return () => {
    taskListeners.delete(fn);
    if (!taskListeners.size) { clearInterval(taskTimer); taskTimer = null; }
  };
}

export function runningTasks() {
  return clusterTasks.filter((t) => taskStatus(t).running);
}

/**
 * Follows a task started by the user. Shows a toast on completion and
 * refreshes resources. Returns a promise (rejects on failure).
 */
export function trackTask(upid, { title, silent = false, quietSuccess = false } = {}) {
  if (!upid || typeof upid !== 'string' || !upid.startsWith('UPID:')) {
    resources.refresh().catch(() => {});
    return Promise.resolve(null);
  }
  const info = parseUPID(upid);
  const label = title || taskTitle(info);
  setTimeout(refreshClusterTasks, 300);
  const p = waitTask(upid).then((st) => {
    resources.refresh().catch(() => {});
    refreshClusterTasks();
    if (!silent && !quietSuccess) {
      toast({
        kind: String(st.exitstatus).startsWith('WARNINGS') ? 'warning' : 'success',
        title: `${label} abgeschlossen`,
        text: String(st.exitstatus).startsWith('WARNINGS') ? st.exitstatus : null,
        actions: [h2('Protokoll', () => showTaskLog(upid))],
      });
    }
    return st;
  }, (e) => {
    resources.refresh().catch(() => {});
    refreshClusterTasks();
    if (!silent) {
      toast({ kind: 'error', title: `${label} fehlgeschlagen`, text: errorText(e), actions: [h2('Protokoll anzeigen', () => showTaskLog(upid))] });
    }
    e.reported = true;
    throw e;
  });
  return p;
}

function h2(label, onClick) {
  const b = document.createElement('button');
  b.className = 'btn btn-link btn-xs';
  b.type = 'button';
  b.textContent = label;
  b.addEventListener('click', onClick);
  return b;
}

/** Runs an API call that returns a UPID and tracks it; errors are toasted. */
export async function runTask(promise, opts = {}) {
  const upid = await promise;
  const p = trackTask(upid, opts);
  if (opts.wait) return p;
  p.catch(() => {});
  return upid;
}

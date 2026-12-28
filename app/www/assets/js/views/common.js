// Shared parts of the views: option loaders for forms, fields, lists

import { api, cloud, displayUser } from '../api.js';
import { h, btn, closeFloating, showMenu, statusEl, toast } from '../ui.js';
import { enc, fmtBytes, fmtRelative, groupBy, sortBy, taskStatus, taskTitle, volName } from '../util.js';
import { connOpts, connectionOfNode, hostView, resources, showTaskLog, trackTask } from '../store.js';

/** The newest tasks as list (dashboard, task menu). */
export function taskRows(tasks, limit) {
  const list = hostView.rows(tasks).slice(0, limit);
  if (!list.length) return h('div', { class: 'search-empty' }, 'Keine aktuellen Aufgaben.');
  return list.map((t) => {
    const st = taskStatus(t);
    const open = () => { closeFloating(); showTaskLog(t.upid); };
    return h('div', { class: 'task-row', role: 'button', tabindex: '0', onclick: open, onkeydown: (e) => { if (e.key === 'Enter') open(); } },
      st.running ? h('span', { class: 'spinner sm', style: { marginTop: '3px' } }) : statusEl('', st.kind),
      h('div', { class: 't-main' },
        h('div', { class: 't-title ellipsis' }, taskTitle(t)),
        h('div', { class: 't-sub' }, `${t.node} · ${displayUser(t.user)} · ${fmtRelative(t.starttime)}`)),
      h('span', { class: 'small muted' }, st.label));
  });
}

/** Common name of a certificate subject or issuer. */
export const certName = (dn) => /commonName=([^,]+)/.exec(dn)?.[1] || dn || '–';

/** Available storages; shared ones only once per connection. */
export function distinctStorages(d) {
  const seen = new Set();
  return resources.storages(d).filter((s) => {
    const key = `${s.connection}/${s.shared ? '' : s.node}/${s.storage}`;
    return s.status === 'available' && !seen.has(key) && seen.add(key);
  });
}

export async function storageList(node, content) {
  const list = await api.get(`/nodes/${enc(node)}/storage`, { content, enabled: 1 });
  return sortBy((list || []).filter((s) => s.active), (s) => s.storage);
}

/* Proxmox VE also lists storages the user may only read (Datastore.Audit, e.g. the template
   storages of a tenant). New disks, backups and moves need Datastore.AllocateSpace. */
const allocCache = new Map();
function canAllocate(node, storage) {
  const conn = connectionOfNode(node) || '';
  const key = `${conn}/${storage}`;
  const hit = allocCache.get(key);
  if (hit && Date.now() - hit.t < 30000) return hit.p;
  const path = `/storage/${storage}`;
  const p = api.get('/access/permissions', { path }, connOpts(node))
    .then((r) => 'Datastore.AllocateSpace' in ((r && r[path]) || {}))
    .catch(() => true); // unknown: let Proxmox VE decide
  allocCache.set(key, { t: Date.now(), p });
  return p;
}

/** Storages of a host with the content type on which the user may create volumes. */
async function writableStorageList(node, content) {
  const list = await storageList(node, content);
  const ok = await Promise.all(list.map((s) => canAllocate(node, s.storage)));
  return list.filter((_s, i) => ok[i]);
}

const freeSpace = (s) => `${s.storage} (${fmtBytes(s.avail)} frei)`;
export const storageField = (stores, opts) => ({ name: 'storage', label: 'Speicher', type: 'select', options: stores.map((s) => [s.storage, freeSpace(s)]), ...opts });

export async function storageOptions(node, content) {
  const list = await writableStorageList(node, content);
  return list.map((s) => [s.storage, `${s.storage} (${s.type}) – ${fmtBytes(s.avail)} frei`]);
}

/** Lists volumes of a content type across all storages of a node. */
export async function contentList(node, content) {
  const storages = await storageList(node, content);
  const all = await Promise.all(storages.map((s) => api.get(`/nodes/${enc(node)}/storage/${enc(s.storage)}/content`, { content })
    .then((vols) => (vols || []).map((v) => ({ ...v, storage: s.storage, shared: s.shared })))
    .catch(() => [])));
  return all.flat();
}

/** Deletes a volume and waits for the task of the host, if there is one; false if it failed. */
export const removeVolume = async (node, { storage, volid }) => trackTask(
  await api.del(`/nodes/${enc(node)}/storage/${enc(storage)}/content/${enc(volid)}`), { quietSuccess: true });

export async function isoOptions(node) {
  const vols = await contentList(node, 'iso');
  return sortBy(vols, (v) => volName(v.volid).toLowerCase()).map((v) => [v.volid, `${volName(v.volid)} (${v.storage}, ${fmtBytes(v.size)})`]);
}

export async function poolOptions(node) {
  const pools = await api.get('/pools', null, connOpts(node)).catch(() => []);
  return sortBy(pools || [], (p) => p.poolid).map((p) => [p.poolid, p.comment ? `${p.poolid} – ${p.comment}` : p.poolid]);
}

/* Projects: the pools of the same name on several connections are one project. */

/** Projects of all connections: { poolid, comment, connections, members } (members only with `poolid`). */
export const allPools = async (poolid) => (await api.get('/pools', { poolid }, { connection: '' })) || [];

/** Adds guests to a pool – creating it on connections where it is missing – or removes them. */
export async function changePoolGuests(poolid, guests, { remove = false, move = true } = {}) {
  const pools = remove ? [] : await allPools();
  for (const [connection, list] of groupBy(guests, (g) => g.connection)) {
    const vms = list.map((g) => g.vmid).join(',');
    if (!remove) {
      const parts = poolid.split('/');
      for (const id of parts.map((_p, i) => parts.slice(0, i + 1).join('/'))) {
        if (!pools.some((p) => p.poolid === id && p.connections.includes(connection))) await api.post('/pools', { poolid: id }, { connection });
      }
    }
    await api.put('/pools', { poolid, vms, ...(remove ? { delete: 1 } : { 'allow-move': move }) }, { connection });
  }
}

export async function nextId(node) {
  return Number(await api.get('/cluster/nextid', node ? { node } : undefined));
}

async function savedKeys() {
  return (await cloud.get('/cloud/keys').catch(() => [])) || [];
}

export function vmidValidator(existing) {
  return (v) => {
    if (!Number.isInteger(v) || v < 100 || v > 999999999) return 'Gültige IDs: 100 – 999999999';
    if (existing && existing.has(Number(v))) return 'Diese ID ist bereits vergeben';
    return null;
  };
}

/** Textarea for SSH public keys with a picker for saved keys (createForm "custom" field). */
export function sshKeysControl(initial = '') {
  const ta = h('textarea', { class: 'input mono', rows: 4, spellcheck: 'false', placeholder: 'ssh-ed25519 AAAA… benutzer@rechner' });
  ta.value = initial || '';
  const pick = btn('Gespeicherten Schlüssel einfügen', {
    size: 'sm', icon: 'key',
    onClick: async (ev, b) => {
      const keys = await savedKeys();
      if (!keys.length) {
        toast({ kind: 'info', title: 'Keine gespeicherten Schlüssel', text: 'Schlüssel können unter „SSH-Schlüssel“ hinterlegt oder erzeugt werden.' });
        return;
      }
      showMenu(b, keys.map((k) => ({
        label: k.name, icon: 'key', hint: k.type.replace('ssh-', ''),
        onClick: () => {
          const cur = ta.value.trim();
          if (cur.includes(k.publickey)) return;
          ta.value = cur ? `${cur}\n${k.publickey}` : k.publickey;
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        },
      })), { align: 'left' });
    },
  });
  const el = h('div', { class: 'flex-col' }, ta, h('div', null, pick));
  return { el, input: ta, get: () => ta.value.trim(), set: (v) => { ta.value = v || ''; } };
}

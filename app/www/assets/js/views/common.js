// Shared option loaders for forms

import { api, cloudRequest } from '../api.js';
import { h, btn, showMenu, toast } from '../ui.js';
import { fmtBytes, volName, sortBy } from '../util.js';

const enc = encodeURIComponent;

export async function bridgeOptions(node) {
  const out = [];
  const ifaces = await api.get(`/nodes/${enc(node)}/network`, { type: 'any_bridge' }).catch(() => []);
  for (const i of sortBy(ifaces || [], (x) => x.iface)) {
    out.push([i.iface, `${i.iface}${i.cidr ? ` – ${i.cidr}` : ''}${i.comments ? ` (${String(i.comments).trim()})` : ''}`]);
  }
  const vnets = await api.get('/cluster/sdn/vnets').catch(() => []);
  for (const v of vnets || []) {
    if (!out.some(([x]) => x === v.vnet)) out.push([v.vnet, `${v.vnet} – SDN ${v.zone}${v.alias ? ` (${v.alias})` : ''}`]);
  }
  return out;
}

export async function storageList(node, content) {
  const list = await api.get(`/nodes/${enc(node)}/storage`, { content, enabled: 1 });
  return sortBy((list || []).filter((s) => s.active), (s) => s.storage);
}

export async function storageOptions(node, content) {
  const list = await storageList(node, content);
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

export async function isoOptions(node) {
  const vols = await contentList(node, 'iso');
  return sortBy(vols, (v) => volName(v.volid).toLowerCase()).map((v) => [v.volid, `${volName(v.volid)} (${v.storage}, ${fmtBytes(v.size)})`]);
}

export async function poolOptions() {
  const pools = await api.get('/pools').catch(() => []);
  return sortBy(pools || [], (p) => p.poolid).map((p) => [p.poolid, p.comment ? `${p.poolid} – ${p.comment}` : p.poolid]);
}

export async function nextId() {
  return Number(await api.get('/cluster/nextid'));
}

export async function savedKeys() {
  return (await cloudRequest('GET', '/cloud/keys').catch(() => [])) || [];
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

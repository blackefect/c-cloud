// Shared parts of the views: option loaders for forms, fields, lists

import { api, cloud, displayUser } from '../api.js';
import { h, btn, closeFloating, showMenu, statusEl, toast } from '../ui.js';
import { enc, fmtBytes, fmtRelative, groupBy, isCidr4, isCidr6, isIp4, isIp6, sortBy, taskStatus, taskTitle, volName } from '../util.js';
import { connOpts, connectionOfNode, hostView, myTenant, resources, showTaskLog, trackTask } from '../store.js';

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

/* ------------------------------------------------------------------------
   Networks of a guest NIC: bridges, Linux VLANs and SDN VNets.
   A network choice is either "bridge" (untagged; a VLAN tag may be entered
   separately) or "bridge/tag": a fixed VLAN, e.g. the Linux VLAN interface
   vmbr0.21 of the host = bridge vmbr0 with VLAN tag 21.
   ------------------------------------------------------------------------ */
export function splitNetChoice(choice, tag) {
  const [bridge, fixed] = String(choice || '').split('/');
  return { bridge, tag: fixed || String(tag ?? '') || undefined };
}

export const netChoice = (bridge, tag) => (bridge && tag ? `${bridge}/${tag}` : (bridge || ''));

export const isFixedVlan = (choice) => String(choice || '').includes('/');

const ifaceCache = new Map();
/** All network interfaces of a host (cached for a short time). */
export function hostInterfaces(node) {
  const hit = ifaceCache.get(node);
  if (hit && Date.now() - hit.t < 20000) return hit.p;
  const p = api.get(`/nodes/${enc(node)}/network`).then((l) => l || []).catch(() => []);
  ifaceCache.set(node, { t: Date.now(), p });
  return p;
}

const isBridgeIface = (i) => !!i && (i.type === 'bridge' || i.type === 'OVSBridge');

/**
 * Linux VLAN interfaces of a host that guests can use, as bridge + tag:
 * vmbr0.21 (raw device vmbr0) and nic0.21 (nic0 is a port of vmbr0) are VLAN 21 on vmbr0.
 * A VLAN interface that is itself the port of a bridge (vmbr21 with port nic0.21) is skipped:
 * there the bridge is the network.
 */
export function linuxVlans(ifaces) {
  const byName = new Map(ifaces.map((i) => [i.iface, i]));
  const bridgeOfPort = new Map();
  for (const i of ifaces.filter(isBridgeIface)) {
    for (const port of String(i.bridge_ports || i.ovs_ports || '').split(/[\s,]+/).filter(Boolean)) bridgeOfPort.set(port, i.iface);
  }
  const out = [];
  for (const i of ifaces) {
    if (i.type !== 'vlan' || bridgeOfPort.has(i.iface)) continue;
    const m = /^(.+)\.(\d{1,4})$/.exec(i.iface);
    const raw = i['vlan-raw-device'] || (m && m[1]);
    const tag = Number(i['vlan-id'] || (m && m[2]));
    if (!raw || !(tag >= 1 && tag <= 4094)) continue;
    const bridge = isBridgeIface(byName.get(raw)) ? raw : bridgeOfPort.get(raw);
    if (!bridge) continue;
    out.push({
      iface: i.iface, bridge, tag, cidr: i.cidr || '', comments: String(i.comments || '').trim(),
      vlanAware: !!Number(byName.get(bridge).bridge_vlan_aware || 0),
    });
  }
  return sortBy(out, (v) => `${v.bridge} ${String(v.tag).padStart(4, '0')}`);
}

export const bridgeLabel = (i) => `${i.iface}${i.cidr ? ` – ${i.cidr}` : ''}${i.comments ? ` (${String(i.comments).trim()})` : ''}`;
export const vlanLabel = (v) => `VLAN ${v.tag} – ${bridgeLabel(v)}`;

/**
 * Network choices for a NIC on `node`. Members of a tenant get exactly the networks released
 * to their tenant (bridges, VLANs, VNets); everyone else gets the bridges, Linux VLANs and
 * VNets Proxmox VE shows them. `current` (a network choice) is always included.
 */
export async function bridgeOptions(node, current) {
  const conn = connectionOfNode(node);
  const [ifaces, vnets, labels] = await Promise.all([
    hostInterfaces(node),
    api.get('/cluster/sdn/vnets', null, connOpts(node)).then((l) => l || []).catch(() => []),
    cloud.get('/cloud/network-labels').catch(() => ({})),
  ]);
  const byName = new Map(ifaces.map((i) => [i.iface, i]));
  const vlans = linuxVlans(ifaces);
  const vlanOf = (bridge, tag) => vlans.find((v) => v.bridge === bridge && String(v.tag) === String(tag));
  const fixedLabel = (bridge, tag) => { const v = vlanOf(bridge, tag); return v ? vlanLabel(v) : `VLAN ${tag} – Bridge ${bridge}`; };
  const vnetLabel = (v) => `${v.vnet} – SDN ${v.zone}${v.alias ? ` (${v.alias})` : ''}`;
  const out = [];
  const add = (value, label) => { if (value && !out.some(([x]) => x === value)) out.push([value, label]); };

  const mine = myTenant();
  let fromTenant = false;
  if (mine) {
    const own = (list) => (list || []).filter((e) => !conn || e.startsWith(`${conn}/`)).map((e) => e.split('/').slice(1));
    const bridges = own(mine.tenant.bridges);
    const tvnets = own(mine.tenant.vnets);
    fromTenant = bridges.length + tvnets.length > 0;
    for (const [bridge] of sortBy(bridges.filter((b) => !b[1]), (b) => b[0])) add(bridge, byName.has(bridge) ? bridgeLabel(byName.get(bridge)) : bridge);
    for (const [bridge, tag] of sortBy(bridges.filter((b) => b[1]), (b) => `${b[0]} ${b[1].padStart(4, '0')}`)) add(netChoice(bridge, tag), fixedLabel(bridge, tag));
    for (const [zone, vnet] of tvnets) { const v = vnets.find((x) => x.vnet === vnet); add(vnet, v ? vnetLabel(v) : `${vnet} – SDN ${zone}`); }
  }
  if (!fromTenant) {
    const named = (iface, fallback) => (labels?.[node]?.[iface] ? `${labels[node][iface]} · ${fallback}` : fallback);
    for (const i of sortBy(ifaces.filter(isBridgeIface), (x) => x.iface)) add(i.iface, named(i.iface, bridgeLabel(i)));
    for (const v of vlans) add(netChoice(v.bridge, v.tag), named(v.iface, vlanLabel(v)));
    for (const v of vnets) add(v.vnet, vnetLabel(v));
  }
  if (current) {
    const { bridge, tag } = splitNetChoice(current);
    add(current, tag ? fixedLabel(bridge, tag) : bridge);
  }
  return out;
}

/* ------------------------------------------------------------------------
   IP configuration of a NIC (cloud-init "ipconfigN", LXC "netN"): form fields by name
   and back to { ip, gw, ip6, gw6 }. `sfx` keeps the fields of several NICs apart.
   ------------------------------------------------------------------------ */
export function ipFields({ ip, gw, ip6, gw6 } = {}, sfx = '') {
  const mode = (v) => (!v || v === 'manual' ? 'none' : v === 'dhcp' || v === 'auto' ? v : 'static');
  const v4 = `v4${sfx}`;
  const v6 = `v6${sfx}`;
  const addr = (name, group, label, value, placeholder, valid, message, required) => ({
    name: name + sfx, label, value: value || '', placeholder, half: true, required, optional: !required,
    showIf: (v) => v[group] === 'static', validate: (v) => (valid(v) ? null : message),
  });
  return {
    v4: { name: v4, label: 'IPv4-Konfiguration', type: 'segmented', options: [['dhcp', 'DHCP'], ['static', 'Statisch'], ['none', 'Keine']], value: mode(ip) },
    ip: addr('ip', v4, 'IPv4-Adresse (CIDR)', mode(ip) === 'static' && ip, '192.168.1.10/24', isCidr4, 'Format: 192.168.1.10/24', true),
    gw: addr('gw', v4, 'IPv4-Gateway', gw, '192.168.1.1', isIp4, 'Ungültige IPv4-Adresse'),
    v6: { name: v6, label: 'IPv6-Konfiguration', type: 'segmented', options: [['none', 'Keine'], ['auto', 'SLAAC'], ['dhcp', 'DHCPv6'], ['static', 'Statisch']], value: mode(ip6) },
    ip6: addr('ip6', v6, 'IPv6-Adresse (CIDR)', mode(ip6) === 'static' && ip6, '2001:db8::10/64', isCidr6, 'Format: 2001:db8::10/64', true),
    gw6: addr('gw6', v6, 'IPv6-Gateway', gw6, '', isIp6, 'Ungültige IPv6-Adresse'),
  };
}

export function ipConfig(v, sfx = '') {
  const get = (name) => v[name + sfx];
  const part = (mode, ip, gw) => (get(mode) === 'none' ? {} : get(mode) !== 'static' ? { [ip]: get(mode) }
    : { [ip]: get(ip), ...(get(gw) ? { [gw]: get(gw) } : null) });
  return { ...part('v4', 'ip', 'gw'), ...part('v6', 'ip6', 'gw6') };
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

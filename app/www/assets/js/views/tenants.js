// Tenants ("Mandanten"): customers, departments or teams with their own users, instances and limits.
// A tenant consists of a pool on every connection in its scope, three SSO groups and permissions;
// the appliance (/cloud/tenants) creates these objects and enforces the limits. Users are SSO users.

import {
  h, mount, btn, card, pageHeader, createTable, menuButton, formDialog, confirmDialog, toastOk, toast, alertBox,
  badge, emptyState, tabsNav, stat, meter, kv, guestStatus, statusEl, loading,
} from '../ui.js';
import { api, cloud, cloudRequest, errorText, session, context, connectionName } from '../api.js';
import { resources, tenancy, loadTenancy, tenantById, tenantOfPool, TENANT_ROLES } from '../store.js';
import { fmtBytes, fmtPct, fmtDate, guestName, guestUrl, sortBy } from '../util.js';
import { guestMenuItems } from './guest-actions.js';
import { hostInterfaces, linuxVlans, vlanLabel } from './common.js';

const enc = encodeURIComponent;
const GiB = 1024 ** 3;
const ROLE_KEYS = ['admin', 'member', 'viewer'];
const GROUP_SUFFIX = { admin: 'admins', member: 'members', viewer: 'viewers' };
const groupOf = (tid, role) => `${tid}-${GROUP_SUFFIX[role]}`;
const tenantGroups = (tid) => ROLE_KEYS.map((r) => groupOf(tid, r));
const userGroups = (u) => [].concat(u.groups || []).join(',').split(',').filter(Boolean);

function slugify(s) {
  return String(s || '').toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
}

function roleBadge(role) {
  return badge(TENANT_ROLES[role] ? TENANT_ROLES[role].label : role, role === 'admin' ? 'primary' : null);
}

function fmtGiB(n) { return `${Number(n).toLocaleString('de-DE')} GiB`; }

/* ------------------------------------------------------------------------
   Usage vs. limits
   ------------------------------------------------------------------------ */
const DIMS = [
  { key: 'instances', label: 'Instanzen', icon: 'server', fmt: (v) => String(v), fmtLimit: (v) => String(v), scale: 1 },
  { key: 'cpu', label: 'vCPU', icon: 'cpu', fmt: (v) => String(v), fmtLimit: (v) => String(v), scale: 1 },
  { key: 'memory', label: 'Arbeitsspeicher', icon: 'memory', fmt: (v) => fmtBytes(v), fmtLimit: fmtGiB, scale: GiB },
  { key: 'disk', label: 'Disk', icon: 'disk', fmt: (v) => fmtBytes(v), fmtLimit: fmtGiB, scale: GiB },
];

/** Remaining capacity of a tenant per dimension (Infinity without limit). */
export function tenantRemaining(t) {
  const out = {};
  for (const d of DIMS) {
    const lim = (t.limits || {})[d.key];
    out[d.key] = lim ? lim * d.scale - ((t.usage || {})[d.key] || 0) : Infinity;
  }
  return out;
}

export function usageTiles(t) {
  return DIMS.map((d) => {
    const used = (t.usage || {})[d.key] || 0;
    const lim = (t.limits || {})[d.key] || 0;
    if (!lim) {
      return stat({ label: d.label, icon: d.icon, value: d.fmt(used), unit: 'zugewiesen', sub: h('span', { class: 'muted' }, 'Kein Limit') });
    }
    const frac = used / (lim * d.scale);
    const free = lim * d.scale - used;
    return stat({
      label: d.label, icon: d.icon, value: d.fmt(used), unit: `/ ${d.fmtLimit(lim)}`, accent: 'var(--series-1)',
      sub: h('div', { style: { width: '100%' } }, meter({ frac }),
        h('div', { class: ['small', 'mt-4', free < 0 ? 'text-danger' : 'muted'] }, free < 0 ? `${d.fmt(-free)} über dem Limit` : `${d.fmt(free)} frei · ${fmtPct(frac, 0)} belegt`)),
    });
  });
}

function usageCell(t, key) {
  const d = DIMS.find((x) => x.key === key);
  const used = (t.usage || {})[key] || 0;
  const lim = (t.limits || {})[key] || 0;
  if (!lim) return h('div', null, h('div', null, d.fmt(used)), h('div', { class: 'cell-sub' }, 'ohne Limit'));
  return meter({ frac: used / (lim * d.scale), text: `${d.fmt(used)} / ${d.fmtLimit(lim)}` });
}

/* ------------------------------------------------------------------------
   Create / edit (operators)
   ------------------------------------------------------------------------ */
const multiConn = () => context.list.length > 1;
const withConn = (cid, label) => (multiConn() ? `${label} · ${connectionName(cid)}` : label);

/** "cid/rest" -> readable label (connection name only with several connections). */
export function resLabel(entry) {
  const [cid, ...rest] = String(entry).split('/');
  return withConn(cid, rest.join('/'));
}

async function loadNetworkOptions() {
  const d = await resources.load();
  const nodes = resources.nodes(d).filter((n) => n.status === 'online');
  const bridges = new Map();
  const vlans = new Map();
  await Promise.all(nodes.map((n) => hostInterfaces(n.node).then((list) => {
    for (const i of list) {
      const key = `${n.connection}/${i.iface}`;
      if ((i.type === 'bridge' || i.type === 'OVSBridge') && !bridges.has(key)) {
        bridges.set(key, withConn(n.connection, `${i.iface}${i.cidr ? ` – ${i.cidr}` : ''}${Number(i.bridge_vlan_aware || 0) ? ' (VLAN-fähig)' : ''}${i.comments ? ` · ${String(i.comments).trim()}` : ''}`));
      }
    }
    // Linux VLANs (e.g. vmbr0.21): released to the tenant as VLAN tag on their bridge
    for (const v of linuxVlans(list)) {
      const key = `${n.connection}/${v.bridge}/${v.tag}`;
      if (!vlans.has(key)) vlans.set(key, { ...v, hostNet: !!v.cidr && !v.vlanAware, label: withConn(n.connection, `${vlanLabel(v)}${v.cidr && !v.vlanAware ? ' · Host-Netz' : ''}`) });
    }
  })));
  const vnets = [];
  await Promise.all(context.list.map((c) => api.get('/cluster/sdn/vnets', null, { connection: c.id }).then((list) => {
    for (const v of list || []) vnets.push([`${c.id}/${v.zone}/${v.vnet}`, withConn(c.id, `${v.vnet} – Zone ${v.zone}${v.alias ? ` (${v.alias})` : ''}${v.tag ? `, Tag ${v.tag}` : ''}`)]);
  }).catch(() => {})));
  return {
    bridges: sortBy([...bridges.entries()], (x) => x[1]),
    vlans: sortBy([...vlans.entries()], (x) => `${x[0].split('/').slice(0, 2).join('/')} ${String(x[1].tag).padStart(4, '0')}`)
      .map(([key, v]) => ({ key, ...v })),
    vnets: sortBy(vnets, (v) => v[1]),
  };
}

/* Content types of a storage: disks/backups of the tenant vs. read-only templates and images */
const CONTENT_LABEL = { images: 'Disk-Images', rootdir: 'Container', backup: 'Backups', iso: 'ISO', vztmpl: 'CT-Vorlagen', import: 'Import', snippets: 'Snippets' };
const contentOf = (s) => String(s.content || '').split(',').filter(Boolean);
const holdsDisks = (s) => contentOf(s).some((c) => c === 'images' || c === 'rootdir');

function suggestRange() {
  const taken = tenancy.tenants.map((t) => t.vmid_range).filter(Boolean);
  const used = new Set(resources.guests().filter((g) => !tenantOfPool(g.pool)).map((g) => Math.floor(Number(g.vmid) / 1000)));
  for (let k = 1; k < 1000; k++) {
    const lo = k * 1000;
    const hi = lo + 999;
    if (used.has(k)) continue;
    if (taken.some(([a, b]) => lo <= b && a <= hi)) continue;
    return [lo, hi];
  }
  return [100000, 100999];
}

async function tenantDialog(existing) {
  const isNew = !existing;
  const t = existing || { limits: {}, storages: [], images: [], bridges: [], vnets: [], connections: [], vmid_range: null };
  const d = await resources.load();
  const storages = sortBy([...new Map(resources.storages(d).map((s) => [`${s.connection}/${s.storage}`, s])).values()], (s) => `${s.storage} ${s.connection}`);
  const skey = (s) => `${s.connection}/${s.storage}`;
  const storageLabel = (s) => withConn(s.connection, `${s.storage} (${s.plugintype || s.type || 'Speicher'})${s.content ? ` – ${contentOf(s).map((c) => CONTENT_LABEL[c] || c).join(', ')}` : ''}`);
  // offer each storage only where its content types fit (selected entries always stay visible)
  const diskStorageOpts = storages
    .filter((s) => holdsDisks(s) || contentOf(s).includes('backup') || (t.storages || []).includes(skey(s)))
    .map((s) => [skey(s), storageLabel(s)]);
  const imageStorageOpts = storages
    .filter((s) => contentOf(s).some((c) => ['iso', 'vztmpl', 'import'].includes(c)) || (t.images || []).includes(skey(s)))
    .map((s) => [skey(s), storageLabel(s)]);
  const diskKeys = new Set(storages.filter(holdsDisks).map(skey));
  const net = await loadNetworkOptions();
  const plainBridges = (t.bridges || []).filter((b) => b.split('/').length === 2);
  const vlanBridges = (t.bridges || []).filter((b) => b.split('/').length === 3);
  const vlanKeys = new Set(net.vlans.map((v) => v.key));
  const linuxVlanSel = vlanBridges.filter((b) => vlanKeys.has(b));
  const singleConn = context.list.length === 1 ? context.list[0].id : null;
  const vlanText = vlanBridges.filter((b) => !vlanKeys.has(b)).map((b) => (singleConn && b.startsWith(`${singleConn}/`) ? b.slice(singleConn.length + 1) : b));
  const defaultImages = isNew ? storages.filter((s) => /(^|,)(iso|vztmpl|import)(,|$)/.test(s.content || '')).map((s) => `${s.connection}/${s.storage}`) : (t.images || []);
  const parseVlans = (txt) => String(txt || '').split(/[\s,;]+/).filter(Boolean)
    .map((x) => (x.split('/').length === 2 && singleConn ? `${singleConn}/${x}` : x));
  const range = t.vmid_range || (isNew ? suggestRange() : null);
  let idTouched = !isNew;
  const lim = t.limits || {};
  const numOrEmpty = (v) => (v ? v : '');

  const r = await formDialog({
    title: isNew ? 'Mandant erstellen' : `Mandant „${t.name}“ bearbeiten`, icon: 'building', size: 'lg', submitText: isNew ? 'Erstellen' : 'Speichern',
    intro: isNew ? 'Ein Mandant erhält eigene Benutzer und sieht nur seine eigenen Instanzen. Die Appliance legt dafür auf den verbundenen Hosts einen Pool an sowie drei SSO-Gruppen (Administratoren, Benutzer, Lesezugriff) mit passenden Berechtigungen.' : null,
    fields: [
      { type: 'section', label: 'Allgemein' },
      {
        name: 'name', label: 'Name', required: true, value: t.name || '', half: true, placeholder: 'z. B. Muster GmbH',
        validate: (v) => (v.length > 64 || v.includes(':') ? '1–64 Zeichen, ohne Doppelpunkt' : null),
        onChange: (v, f) => { if (!idTouched) f.set('id', slugify(v)); },
      },
      {
        name: 'id', label: 'ID', required: true, value: t.id || '', half: true, disabled: !isNew,
        pattern: /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/, patternMsg: 'Kleinbuchstaben, Ziffern und Bindestrich (max. 32 Zeichen)',
        help: isNew ? 'Name von Pool und Gruppen in Proxmox VE, nicht änderbar' : 'Nicht änderbar',
        onChange: () => { idTouched = true; },
      },
      { name: 'contact', label: 'Ansprechpartner / E-Mail', optional: true, value: t.contact || '', half: true },
      { name: 'description', label: 'Beschreibung', optional: true, value: t.description || '', half: true },

      { type: 'section', label: 'Limits' },
      { type: 'info', content: h('p', { class: 'small muted' }, 'Leer lassen für „unbegrenzt“. Die Limits gelten für alle Instanzen des Mandanten und werden geprüft, wenn Benutzer des Mandanten Instanzen erstellen, klonen, wiederherstellen oder vergrößern.') },
      { name: 'instances', label: 'Instanzen', type: 'number', min: 0, optional: true, value: numOrEmpty(lim.instances), half: true },
      { name: 'cpu', label: 'vCPU', type: 'number', min: 0, optional: true, value: numOrEmpty(lim.cpu), half: true },
      { name: 'memory', label: 'Arbeitsspeicher', type: 'number', min: 0, suffix: 'GiB', optional: true, value: numOrEmpty(lim.memory), half: true },
      { name: 'disk', label: 'Disk', type: 'number', min: 0, suffix: 'GiB', optional: true, value: numOrEmpty(lim.disk), half: true },

      { type: 'section', label: 'Ressourcen' },
      multiConn() ? {
        name: 'connections', label: 'Verbindungen', type: 'multiselect', optional: true, height: '110px', value: t.connections || [],
        options: context.list.map((c) => [c.id, `${c.kind === 'cluster' ? 'Cluster' : 'Host'} ${c.name}`]),
        help: 'Auf welchen Clustern/Hosts der Mandant Instanzen betreiben darf. Keine Auswahl = alle.',
      } : null,
      {
        name: 'storages', label: 'Speicher für Disks und Backups', type: 'multiselect', required: diskKeys.size > 0, height: '150px', value: t.storages || [],
        options: diskStorageOpts, emptyText: 'Keine Speicher für Disks oder Backups gefunden',
        validate: (v) => (v.some((k) => diskKeys.has(k)) ? null : 'Mindestens einen Speicher mit „Disk-Images“ oder „Container“ wählen – sonst kann der Mandant keine Instanzen erstellen.'),
        help: 'Hier legt der Mandant die Disks seiner Instanzen an (Inhalt „Disk-Images“ für VMs, „Container“ für Container), speichert Backups und lädt Images hoch. Fremde Disks und Backups sieht er nicht.',
      },
      {
        name: 'images', label: 'Vorlagen- und ISO-Speicher (nur lesen)', type: 'multiselect', optional: true, height: '120px', value: defaultImages,
        options: imageStorageOpts, emptyText: 'Keine Speicher mit ISO-Images, Vorlagen oder Import gefunden',
        help: 'Container-Vorlagen, ISO-Images und Cloud-Images dieser Speicher kann der Mandant verwenden, aber dort keinen Platz belegen. Disks lassen sich hier nicht anlegen.',
      },
      {
        name: 'bridges', label: 'Bridges (ohne VLAN-Tag)', type: 'multiselect', optional: true, height: '120px', value: plainBridges,
        options: net.bridges, emptyText: 'Keine Bridges gefunden',
      },
      net.vlans.length ? {
        name: 'linuxVlans', label: 'Linux-VLANs', type: 'multiselect', optional: true, height: '160px', value: linuxVlanSel,
        options: net.vlans.map((v) => [v.key, v.label]),
        help: `VLAN-Schnittstellen der Hosts, z. B. ${net.vlans[0].iface}: Der Mandant wählt das VLAN beim Erstellen direkt als Netzwerk aus; seine Netzwerkkarten erhalten die Bridge ${net.vlans[0].bridge} mit diesem VLAN-Tag.${net.vlans.some((v) => v.hostNet) ? ' „Host-Netz“: Das VLAN trägt eine Adresse des Hosts und die Bridge ist nicht VLAN-fähig – eine Gast-Netzwerkkarte in diesem VLAN kann die Verbindung des Hosts stören.' : ''}`,
      } : null,
      {
        name: 'vlans', label: net.vlans.length ? 'Weitere VLANs auf Bridges' : 'Einzelne VLANs auf Bridges', optional: true, value: vlanText.join(', '),
        placeholder: singleConn ? 'z. B. vmbr0/100, vmbr0/101' : 'z. B. verbindung/vmbr0/100',
        validate: (v) => (parseVlans(v).every((x) => /^[a-z0-9-]+\/[A-Za-z0-9][A-Za-z0-9_.-]{0,14}\/[1-9][0-9]{0,3}$/.test(x)) ? null : (singleConn ? 'Format: bridge/VLAN, z. B. vmbr0/100' : 'Format: verbindung/bridge/VLAN')),
        help: net.vlans.length ? 'VLAN-Tags ohne eigene Linux-VLAN-Schnittstelle auf dem Host.' : 'Der Mandant darf Netzwerkkarten nur mit diesen VLAN-Tags an die Bridge hängen.',
      },
      net.vnets.length
        ? { name: 'vnets', label: 'SDN-VNets', type: 'multiselect', optional: true, height: '120px', value: t.vnets || [], options: net.vnets }
        : { type: 'info', content: h('p', { class: 'small muted' }, 'Tipp: Unter „Netzwerke → SDN“ lassen sich private Netze (VNets) anlegen und hier einem Mandanten exklusiv zuordnen.') },

      { type: 'section', label: 'VM-IDs' },
      { name: 'useRange', type: 'checkbox', label: 'Eigenen ID-Bereich verwenden', value: !!range, help: 'Neue Instanzen des Mandanten erhalten IDs aus diesem Bereich. Das verhindert, dass ein anderer Mandant später eine ID erhält, zu der noch alte Backups existieren.' },
      { name: 'rangeFrom', label: 'Von', type: 'number', min: 100, required: true, value: range ? range[0] : '', half: true, showIf: (v) => v.useRange },
      { name: 'rangeTo', label: 'Bis', type: 'number', min: 100, required: true, value: range ? range[1] : '', half: true, showIf: (v) => v.useRange, validate: (v, all) => (v < all.rangeFrom ? 'Muss größer als „Von“ sein' : null) },
    ],
    onSubmit: async (v) => {
      const payload = {
        name: v.name,
        description: v.description || '',
        contact: v.contact || '',
        limits: { instances: v.instances || 0, cpu: v.cpu || 0, memory: v.memory || 0, disk: v.disk || 0 },
        storages: v.storages || [],
        images: v.images || [],
        bridges: [...new Set([...(v.bridges || []), ...(v.linuxVlans || []), ...parseVlans(v.vlans)])],
        vnets: v.vnets || [],
        connections: v.connections || [],
        vmid_range: v.useRange ? [v.rangeFrom, v.rangeTo] : null,
      };
      if (isNew) payload.id = v.id;
      return cloudRequest(isNew ? 'POST' : 'PUT', isNew ? '/cloud/tenants' : `/cloud/tenants/${enc(t.id)}`, payload);
    },
  });
  if (r) {
    toastOk(isNew ? 'Mandant erstellt' : 'Mandant gespeichert', r.log && r.log.length ? r.log.join(' · ') : null);
    await loadTenancy();
  }
  return r;
}

async function repairTenant(t) {
  try {
    const r = await cloudRequest('POST', `/cloud/tenants/${enc(t.id)}/repair`);
    toastOk('Einrichtung geprüft', r.log && r.log.length ? r.log.join(' · ') : 'Alles war bereits korrekt eingerichtet.');
  } catch (e) {
    toast({ kind: 'error', title: 'Reparatur fehlgeschlagen', text: errorText(e) });
  }
  await loadTenancy();
}

async function deleteTenant(t) {
  if ((t.usage || {}).instances) {
    await confirmDialog({
      title: 'Mandant hat noch Instanzen',
      message: `„${t.name}“ hat noch ${t.usage.instances} Instanz(en). Löschen Sie diese zuerst oder verschieben Sie sie in ein anderes Projekt.`,
      confirmText: 'OK',
    });
    return false;
  }
  const r = await confirmDialog({
    title: `Mandant „${t.name}“ löschen?`, danger: true, confirmText: 'Mandant löschen', typeToConfirm: t.id,
    message: 'Pool, Gruppen und Berechtigungen des Mandanten werden aus Proxmox VE entfernt. Backups auf den Speichern bleiben erhalten.',
    checks: [{ name: 'users', label: `Benutzer des Mandanten ebenfalls löschen (${(t.members || []).length})`, checked: true, help: 'Nur Benutzer, die keiner anderen Gruppe angehören.' }],
  });
  if (!r) return false;
  try {
    await cloudRequest('DELETE', `/cloud/tenants/${enc(t.id)}${r.users ? '?users=1' : ''}`);
    toastOk('Mandant gelöscht');
    await loadTenancy();
    return true;
  } catch (e) {
    toast({ kind: 'error', title: 'Löschen fehlgeschlagen', text: errorText(e) });
    await loadTenancy();
    return false;
  }
}

async function setUsersEnabled(t, enable) {
  const members = t.members || [];
  if (!members.length) { toast({ kind: 'info', title: 'Der Mandant hat keine Benutzer' }); return; }
  const ok = await confirmDialog({
    title: enable ? `Alle Benutzer von „${t.name}“ entsperren?` : `Alle Benutzer von „${t.name}“ sperren?`,
    message: enable
      ? `${members.length} Benutzer können sich danach wieder anmelden.`
      : `${members.length} Benutzer können sich nicht mehr anmelden. Laufende Instanzen bleiben unverändert in Betrieb.`,
    confirmText: enable ? 'Entsperren' : 'Sperren', danger: !enable,
  });
  if (!ok) return;
  let failed = 0;
  for (const m of members) {
    try { await cloud.put(`/cloud/sso/users/${enc(m.userid)}`, { enable: enable ? 1 : 0 }); } catch { failed++; }
  }
  toast({ kind: failed ? 'warning' : 'success', title: enable ? 'Benutzer entsperrt' : 'Benutzer gesperrt', text: failed ? `${failed} Änderung(en) fehlgeschlagen` : null });
}

/* ------------------------------------------------------------------------
   List (operators)
   ------------------------------------------------------------------------ */
async function listPage(ctx) {
  ctx.setTitle('Mandanten');
  if (!tenancy.operator) {
    mount(ctx.el, pageHeader({ title: 'Mandanten' }), alertBox('warning', 'Mandanten können nur Administratoren mit dem Recht „Permissions.Modify“ auf „/“ verwalten.'));
    return;
  }
  const create = async () => { if (await tenantDialog()) render(); };
  const table = createTable({
    search: true, rowKey: (t) => t.id, defaultSort: { key: 'name', dir: 'asc' },
    searchPlaceholder: 'Name, ID oder Kontakt …',
    onRowClick: (t) => { location.hash = `#/tenant/${enc(t.id)}`; },
    empty: () => emptyState({
      icon: 'building', title: 'Noch keine Mandanten',
      text: 'Mandanten trennen Kunden, Abteilungen oder Teams voneinander: Jeder Mandant hat eigene Benutzer, sieht nur seine eigenen Instanzen und kann Limits für Instanzen, vCPU, Arbeitsspeicher und Disk erhalten.',
      action: btn('Mandant erstellen', { kind: 'primary', icon: 'plus', onClick: create }),
    }),
    columns: [
      {
        key: 'name', title: 'Mandant', sort: (t) => t.name.toLowerCase(), search: (t) => `${t.name} ${t.id} ${t.contact || ''}`,
        render: (t) => h('div', { class: 'cell-flex' },
          h('span', { class: 'cell-icon' }, statusIcon(t)),
          h('div', { style: { minWidth: 0 } },
            h('a', { class: 'cell-main', href: `#/tenant/${enc(t.id)}` }, t.name),
            h('div', { class: 'cell-sub' }, [t.id, t.contact].filter(Boolean).join(' · ')))),
      },
      { key: 'instances', title: 'Instanzen', sort: (t) => t.usage.instances, render: (t) => usageCell(t, 'instances') },
      { key: 'cpu', title: 'vCPU', sort: (t) => t.usage.cpu, render: (t) => usageCell(t, 'cpu') },
      { key: 'memory', title: 'Arbeitsspeicher', sort: (t) => t.usage.memory, render: (t) => usageCell(t, 'memory') },
      { key: 'disk', title: 'Disk', sort: (t) => t.usage.disk, render: (t) => usageCell(t, 'disk'), thClass: 'col-lg', className: 'col-lg' },
      { key: 'members', title: 'Benutzer', align: 'right', sort: (t) => (t.members || []).length, render: (t) => String((t.members || []).length) },
      { key: 'range', title: 'IDs', render: (t) => (t.vmid_range ? h('span', { class: 'mono small' }, `${t.vmid_range[0]}–${t.vmid_range[1]}`) : h('span', { class: 'faint' }, '–')), thClass: 'col-lg', className: 'col-lg' },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (t) => menuButton('Aktionen', () => [
          { label: 'Öffnen', icon: 'arrowRight', href: `#/tenant/${enc(t.id)}` },
          { label: 'Bearbeiten', icon: 'edit', onClick: async () => { if (await tenantDialog(t)) render(); } },
          { label: 'Einrichtung prüfen und reparieren', icon: 'refresh', onClick: async () => { await repairTenant(t); render(); } },
          'sep',
          { label: 'Löschen', icon: 'trash', danger: true, onClick: async () => { if (await deleteTenant(t)) render(); } },
        ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
  });
  const render = () => table.setRows(tenancy.tenants);
  const howto = card({
    title: 'So funktionieren Mandanten',
    body: h('ul', { class: 'small muted', style: { margin: 0, paddingLeft: '18px', lineHeight: '1.7' } },
      h('li', null, 'Jeder Mandant ist auf den Hosts ein Pool mit drei SSO-Gruppen: ', h('code', null, 'ID-admins'), ', ', h('code', null, 'ID-members'), ' und ', h('code', null, 'ID-viewers'), '. Die Trennung setzt Proxmox VE auf jedem Host selbst durch.'),
      h('li', null, 'Benutzer eines Mandanten sehen nur dessen Instanzen, die freigegebenen Speicher und Netzwerke. Mandanten-Administratoren verwalten ihre Benutzer selbst.'),
      h('li', null, 'Neue Instanzen landen automatisch im Mandanten. Limits und ID-Bereich prüft die Appliance bei jedem Erstellen, Klonen, Wiederherstellen und Vergrößern.'),
      h('li', null, 'Bestehende Instanzen ordnen Sie auf der Seite des Mandanten unter „Instanzen“ zu.')),
  });
  mount(ctx.el,
    pageHeader({
      title: 'Mandanten', icon: 'building',
      subtitle: 'Kunden, Abteilungen oder Teams mit eigenen Benutzern, Instanzen und Limits',
      actions: [
        btn('Aktualisieren', { icon: 'refresh', iconOnly: true, onClick: async () => { await loadTenancy(); render(); } }),
        btn('Mandant erstellen', { kind: 'primary', icon: 'plus', onClick: create }),
      ],
    }),
    card({ body: table.el, flush: true }),
    h('div', { class: 'mt-16' }, howto));
  render();
  ctx.poll(async () => { await loadTenancy(); if (ctx.alive) render(); }, 15000);
}

function statusIcon(t) {
  if (t.issues && t.issues.length) return h('span', { title: `Einrichtung unvollständig: ${t.issues.join(', ')}` }, statusEl('', 'warn'));
  if (t.warnings && t.warnings.length) return h('span', { title: t.warnings.join(' · ') }, statusEl('', 'warn'));
  return h('span', { title: 'Bereit' }, statusEl('', 'ok'));
}

/* ------------------------------------------------------------------------
   Detail
   ------------------------------------------------------------------------ */
async function detailPage(ctx) {
  const tid = ctx.params.id;
  await loadTenancy();
  let t = tenantById(tid);
  if (!t) {
    mount(ctx.el, emptyState({ icon: 'building', title: 'Mandant nicht gefunden', text: `Der Mandant „${tid}“ existiert nicht oder Sie haben keinen Zugriff darauf.`, action: tenancy.operator ? btn('Zu den Mandanten', { href: '#/tenants' }) : null }));
    return;
  }
  ctx.setTitle(t.name);
  const operator = tenancy.operator;
  const myRole = (tenancy.membership.find((m) => m.tenant === tid) || {}).role || null;
  const manageUsers = operator || myRole === 'admin';
  const tabs = [
    { id: 'overview', label: 'Übersicht', icon: 'grid' },
    { id: 'instances', label: 'Instanzen', icon: 'server' },
    manageUsers ? { id: 'users', label: 'Benutzer', icon: 'users' } : null,
  ].filter(Boolean);
  const tab = tabs.some((x) => x.id === ctx.params.tab) ? ctx.params.tab : 'overview';
  const base = `#/tenant/${enc(tid)}`;

  const headerHost = h('div');
  const body = h('div');
  const refresh = async () => { await loadTenancy(); t = tenantById(tid) || t; renderHeader(); };

  function renderHeader() {
    const actions = [];
    if (operator) {
      actions.push(btn('Bearbeiten', { icon: 'edit', onClick: async () => { if (await tenantDialog(t)) { await refresh(); renderTab(); } } }));
      actions.push(menuButton('Weitere', [
        { label: 'Einrichtung prüfen und reparieren', icon: 'refresh', onClick: async () => { await repairTenant(t); await refresh(); renderTab(); } },
        { label: 'Alle Benutzer sperren', icon: 'lock', onClick: async () => { await setUsersEnabled(t, false); renderTab(); } },
        { label: 'Alle Benutzer entsperren', icon: 'unlock', onClick: async () => { await setUsersEnabled(t, true); renderTab(); } },
        'sep',
        { label: 'Mandant löschen', icon: 'trash', danger: true, onClick: async () => { if (await deleteTenant(t)) location.hash = '#/tenants'; } },
      ], { iconOnly: true, icon: 'more' }));
    }
    if (myRole !== 'viewer') actions.push(btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: operator ? `#/instances/new?tenant=${enc(tid)}` : '#/instances/new' }));
    mount(headerHost,
      pageHeader({
        title: t.name, icon: 'building',
        status: myRole ? roleBadge(myRole) : null,
        subtitle: [h('span', null, `Mandant ${t.id}`), t.contact ? [h('span', { class: 'sep' }), h('span', null, t.contact)] : null].flat().filter(Boolean),
        crumbs: operator ? [{ label: 'Mandanten', href: '#/tenants' }, { label: t.name }] : null,
        actions,
      }),
      tabsNav(tabs.map((x) => ({ ...x, href: x.id === 'overview' ? base : `${base}/${x.id}`, badge: x.id === 'users' ? (t.members || []).length : undefined })), tab));
  }

  function renderTab() {
    body.replaceChildren(loading());
    const fn = { overview: overviewTab, instances: instancesTab, users: usersTab }[tab];
    Promise.resolve(fn(body, t, { ctx, operator, myRole, refresh: async () => { await refresh(); return t; } }))
      .catch((e) => mount(body, alertBox('danger', errorText(e))));
  }

  mount(ctx.el, headerHost, body);
  renderHeader();
  renderTab();
}

/* ---------- overview ---------- */
async function overviewTab(el, t, { operator, myRole, refresh }) {
  const issues = operator && t.issues && t.issues.length
    ? h('div', { class: 'mb-16' }, alertBox('warning', `In Proxmox VE fehlt etwas: ${t.issues.join(', ')}.`, 'Einrichtung unvollständig', [
      btn('Jetzt reparieren', { size: 'sm', icon: 'refresh', onClick: async () => { await repairTenant(t); const nt = await refresh(); overviewTab(el, nt, { operator, myRole, refresh }); } }),
    ]))
    : null;
  // configuration problems, e.g. no storage on which the tenant can create disks
  const warnings = operator && t.warnings && t.warnings.length
    ? h('div', { class: 'mb-16' }, alertBox('warning', t.warnings.join(' · '), 'Konfiguration prüfen', [
      btn('Mandant bearbeiten', { size: 'sm', icon: 'edit', onClick: async () => { if (await tenantDialog(t)) { const nt = await refresh(); overviewTab(el, nt, { operator, myRole, refresh }); } } }),
    ]))
    : null;
  const range = t.vmid_range ? `${t.vmid_range[0]} – ${t.vmid_range[1]}` : 'beliebig';
  const nets = [
    ...(t.bridges || []).map((b) => { const [cid, br, vlan] = b.split('/'); return withConn(cid, vlan ? `VLAN ${vlan} (${br})` : br); }),
    ...(t.vnets || []).map((v) => { const [cid, , vnet] = v.split('/'); return withConn(cid, `${vnet} (SDN)`); }),
  ];
  const details = kv([
    ['ID', h('span', { class: 'mono' }, t.id)],
    ['Ansprechpartner', t.contact || '–'],
    ['Beschreibung', t.description || '–'],
    multiConn() ? ['Verbindungen', (t.connections || []).length ? t.connections.map((c) => connectionName(c)).join(', ') : 'alle'] : null,
    ['Speicher', (t.storages || []).length ? h('span', { class: 'tags' }, t.storages.map((s) => badge(resLabel(s)))) : 'keine'],
    ['Vorlagen & ISO', (t.images || []).length ? h('span', { class: 'tags' }, t.images.map((s) => badge(resLabel(s)))) : 'keine'],
    ['Netzwerke', nets.length ? h('span', { class: 'tags' }, nets.map((n) => badge(n))) : 'keine'],
    ['VM-IDs', range],
    ['Erstellt', t.created ? fmtDate(t.created) : '–'],
  ]);
  const roles = h('div', { class: 'flex-col gap-12' }, ROLE_KEYS.map((r) => h('div', null,
    h('div', { class: 'flex gap-8', style: { alignItems: 'center' } }, roleBadge(r), myRole === r ? h('span', { class: 'small muted' }, '(Ihre Rolle)') : null),
    h('div', { class: 'small muted mt-4' }, TENANT_ROLES[r].text))));
  const tech = operator ? card({
    title: 'Technische Umsetzung',
    body: kv([
      ['Pool', h('a', { href: `#/pool/${enc(t.id)}`, class: 'mono' }, t.id)],
      ['SSO-Gruppen', h('span', { class: 'mono small' }, tenantGroups(t.id).join(', '))],
      ['Auf den Hosts', h('span', { class: 'mono small' }, tenantGroups(t.id).map((g) => `sso-${g}`).join(', '))],
    ]),
  }) : null;
  mount(el,
    issues,
    warnings,
    h('div', { class: 'grid grid-4 mb-16' }, usageTiles(t)),
    h('div', { class: 'grid grid-2' },
      card({ title: 'Details', body: details }),
      h('div', { class: 'stack' }, card({ title: 'Rollen im Mandanten', body: roles }), tech)));
}

/* ---------- instances ---------- */
async function instancesTab(el, t, { ctx, operator, myRole, refresh }) {
  const inTenant = (g) => { const x = tenantOfPool(g.pool); return x && x.id === t.id; };
  const table = createTable({
    rowKey: (g) => g.id, search: true, selectable: operator, defaultSort: { key: 'vmid', dir: 'asc' },
    onRowClick: (g) => { location.hash = guestUrl(g); },
    bulkActions: operator ? (sel) => [btn(`${sel.length} aus dem Mandanten entfernen`, { size: 'sm', icon: 'x', onClick: () => removeGuests(sel) })] : null,
    empty: () => emptyState({
      icon: 'server', title: 'Keine Instanzen',
      text: operator ? 'Erstellen Sie eine Instanz für den Mandanten oder ordnen Sie bestehende Instanzen zu.' : 'Hier erscheinen die Instanzen Ihres Mandanten.',
      action: myRole !== 'viewer' ? btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: operator ? `#/instances/new?tenant=${enc(t.id)}` : '#/instances/new' }) : null,
    }),
    columns: [
      { key: 'name', title: 'Name', sort: (g) => guestName(g).toLowerCase(), search: (g) => `${guestName(g)} ${g.vmid}`, render: (g) => h('div', null, h('a', { class: 'cell-main', href: guestUrl(g) }, guestName(g)), h('div', { class: 'cell-sub' }, `${g.type === 'qemu' ? 'VM' : 'Container'} · ID ${g.vmid}${g.pool !== t.id ? ` · ${g.pool}` : ''}`)) },
      { key: 'vmid', title: 'ID', sort: (g) => Number(g.vmid), thClass: 'hidden', className: 'hidden' },
      { key: 'status', title: 'Status', sort: true, render: guestStatus },
      { key: 'maxcpu', title: 'vCPU', align: 'right', sort: true },
      { key: 'maxmem', title: 'Arbeitsspeicher', align: 'right', sort: true, render: (g) => fmtBytes(g.maxmem) },
      { key: 'maxdisk', title: 'Disk', align: 'right', sort: true, render: (g) => fmtBytes(g.maxdisk) },
      { key: 'node', title: 'Host', sort: true, thClass: 'col-node', className: 'col-node' },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (g) => menuButton('Aktionen', () => [
          ...(operator ? [{ label: 'Aus dem Mandanten entfernen', icon: 'x', onClick: () => removeGuests([g]) }, 'sep'] : []),
          ...guestMenuItems(g, { includePower: true }),
        ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
  });

  async function addGuests() {
    const d = await resources.load();
    const candidates = sortBy(resources.guests(d).filter((g) => !inTenant(g)), (g) => Number(g.vmid));
    if (!candidates.length) { toast({ kind: 'info', title: 'Keine weiteren Instanzen vorhanden' }); return; }
    const r = await formDialog({
      title: `Instanzen „${t.name}“ zuordnen`, icon: 'plus', submitText: 'Zuordnen', size: 'lg',
      intro: 'Die Instanzen werden in den Pool des Mandanten verschoben. Benutzer des Mandanten erhalten damit Zugriff, Benutzer anderer Mandanten verlieren ihn.',
      fields: [{
        name: 'vms', label: 'Instanzen', type: 'multiselect', required: true, height: '280px',
        options: candidates.map((g) => {
          const other = tenantOfPool(g.pool);
          return [String(g.vmid), `${guestName(g)} (${g.vmid})${other ? ` – Mandant „${other.name}“` : g.pool ? ` – Projekt „${g.pool}“` : ''}`];
        }),
      }],
      onSubmit: (v) => api.put('/pools', { poolid: t.id, vms: v.vms.join(','), 'allow-move': 1 }),
    });
    if (r) { toastOk('Instanzen zugeordnet'); await resources.refresh().catch(() => {}); await refresh(); }
  }
  async function removeGuests(list) {
    const ok = await confirmDialog({
      title: `${list.length === 1 ? guestName(list[0]) : `${list.length} Instanzen`} aus dem Mandanten entfernen?`,
      message: 'Die Instanzen bleiben unverändert erhalten. Benutzer des Mandanten haben danach keinen Zugriff mehr.',
      confirmText: 'Entfernen',
    });
    if (!ok) return;
    const byPool = new Map();
    for (const g of list) byPool.set(g.pool, [...(byPool.get(g.pool) || []), g.vmid]);
    try {
      for (const [pool, ids] of byPool) await api.put('/pools', { poolid: pool, vms: ids.join(','), delete: 1 });
      toastOk('Aus dem Mandanten entfernt');
    } catch (e) {
      toast({ kind: 'error', title: 'Entfernen fehlgeschlagen', text: errorText(e) });
    }
    table.clearSelection();
    await resources.refresh().catch(() => {});
    await refresh();
  }

  const actions = operator ? [btn('Bestehende Instanzen zuordnen', { size: 'sm', icon: 'plus', onClick: addGuests })] : null;
  mount(el, card({ title: 'Instanzen des Mandanten', actions, body: table.el, flush: true }));
  ctx.onCleanup(resources.subscribe((d) => table.setRows(resources.guests(d).filter(inTenant))));
}

/* ---------- users ---------- */
async function usersTab(el, t, { operator, refresh }) {
  const groups = tenantGroups(t.id);
  let details = new Map();

  const table = createTable({
    rowKey: (u) => u.userid, search: true, defaultSort: { key: 'userid', dir: 'asc' },
    empty: () => emptyState({ icon: 'users', title: 'Noch keine Benutzer', text: 'Legen Sie Benutzer an, die sich mit ihrem eigenen Zugang an der Konsole anmelden und nur diesen Mandanten sehen.', action: btn('Benutzer anlegen', { kind: 'primary', icon: 'plus', onClick: createUser }) }),
    columns: [
      {
        key: 'userid', title: 'Benutzer', sort: true, search: (u) => `${u.userid} ${u.firstname || ''} ${u.lastname || ''} ${u.email || ''}`,
        render: (u) => h('div', null,
          h('div', { class: 'cell-main' }, [u.firstname, u.lastname].filter(Boolean).join(' ') || u.userid, u.userid === session.username ? h('span', { class: 'faint' }, ' (Sie)') : null),
          [u.firstname, u.lastname].filter(Boolean).length ? h('div', { class: 'cell-sub mono' }, u.userid) : null),
      },
      { key: 'role', title: 'Rolle', sort: (u) => ROLE_KEYS.indexOf(u.role), render: (u) => roleBadge(u.role) },
      { key: 'email', title: 'E-Mail', sort: true, render: (u) => u.email || h('span', { class: 'faint' }, '–'), thClass: 'col-lg', className: 'col-lg' },
      {
        key: 'enable', title: 'Status', sort: true,
        render: (u) => {
          if (u.missing) return statusEl('Unbekannt', 'warn');
          if (!(u.enable === undefined || Number(u.enable))) return statusEl('Gesperrt', 'off');
          if (Number(u.expire) && u.expire * 1000 < Date.now()) return statusEl('Abgelaufen', 'warn');
          return statusEl('Aktiv', 'ok');
        },
      },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (u) => menuButton('Aktionen', () => [
          { label: 'Rolle ändern', icon: 'users', onClick: () => changeRole(u) },
          { label: 'Bearbeiten', icon: 'edit', onClick: () => editUser(u) },
          { label: 'Passwort setzen', icon: 'key', onClick: () => setPassword(u) },
          (u.enable === undefined || Number(u.enable))
            ? { label: 'Sperren', icon: 'lock', disabled: u.userid === session.username, onClick: () => setEnabled(u, false) }
            : { label: 'Entsperren', icon: 'unlock', onClick: () => setEnabled(u, true) },
          'sep',
          operator ? { label: 'Aus dem Mandanten entfernen', icon: 'x', onClick: () => removeFromTenant(u) } : null,
          { label: 'Benutzer löschen', icon: 'trash', danger: true, disabled: u.userid === session.username, onClick: () => deleteUser(u) },
        ].filter(Boolean), { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
  });

  async function load() {
    const t2 = await refresh();
    t = t2 || t;
    const list = await cloud.get('/cloud/sso/users').catch(() => []);
    details = new Map((list || []).map((u) => [u.userid, u]));
    table.setRows((t.members || []).map((m) => ({ ...(details.get(m.userid) || { userid: m.userid, missing: true }), role: m.role })));
  }

  async function createUser() {
    const r = await formDialog({
      title: `Benutzer für „${t.name}“ anlegen`, icon: 'user', size: 'lg', submitText: 'Anlegen',
      fields: [
        { name: 'username', label: 'Benutzername', required: true, half: true, pattern: /^[a-z0-9][a-z0-9._-]{0,62}$/, patternMsg: 'Kleinbuchstaben, Ziffern, Punkt, Bindestrich, Unterstrich', help: 'Muss in der gesamten Appliance eindeutig sein – z. B. mit Firmenkürzel: max.muster-firma' },
        { name: 'role', label: 'Rolle', type: 'select', half: true, value: 'member', options: ROLE_KEYS.map((x) => [x, `${TENANT_ROLES[x].label} – ${TENANT_ROLES[x].text}`]) },
        { name: 'password', label: 'Passwort', type: 'password', required: true, half: true, validate: (v) => (v.length < 8 ? 'Mindestens 8 Zeichen' : null) },
        { name: 'password2', label: 'Passwort wiederholen', type: 'password', required: true, half: true, validate: (v, all) => (v !== all.password ? 'Passwörter stimmen nicht überein' : null) },
        { name: 'firstname', label: 'Vorname', optional: true, half: true },
        { name: 'lastname', label: 'Nachname', optional: true, half: true },
        { name: 'email', label: 'E-Mail', type: 'email', optional: true },
      ].filter(Boolean),
      onSubmit: (v) => {
        const p = { userid: v.username, groups: [groupOf(t.id, v.role)], comment: `Mandant ${t.name}`, password: v.password };
        for (const k of ['firstname', 'lastname', 'email']) if (v[k]) p[k] = v[k];
        return cloud.post('/cloud/sso/users', p);
      },
    });
    if (r) { toastOk('Benutzer angelegt', `Anmeldung mit „${r.userid}“ unter ${location.origin}`); load(); }
  }

  async function addExisting() {
    const all = await cloud.get('/cloud/sso/users').catch(() => []);
    const taken = new Set(tenancy.tenants.flatMap((x) => (x.members || []).map((m) => m.userid)));
    const candidates = sortBy((all || []).filter((u) => !taken.has(u.userid)), (u) => u.userid);
    if (!candidates.length) { toast({ kind: 'info', title: 'Keine Benutzer ohne Mandant vorhanden' }); return; }
    const r = await formDialog({
      title: `Bestehenden Benutzer zu „${t.name}“ hinzufügen`, icon: 'user',
      fields: [
        { name: 'userid', label: 'Benutzer', type: 'select', required: true, options: candidates.map((u) => [u.userid, `${u.userid}${u.firstname || u.lastname ? ` – ${[u.firstname, u.lastname].filter(Boolean).join(' ')}` : ''}`]) },
        { name: 'role', label: 'Rolle', type: 'select', value: 'member', options: ROLE_KEYS.map((x) => [x, TENANT_ROLES[x].label]) },
        { type: 'info', content: h('p', { class: 'small muted' }, 'Hat der Benutzer weitere Rechte außerhalb des Mandanten, behält er diese.') },
      ],
      onSubmit: (v) => {
        const cur = (all || []).find((u) => u.userid === v.userid);
        return cloud.put(`/cloud/sso/users/${enc(v.userid)}`, { groups: [...new Set([...(cur ? cur.groups : []), groupOf(t.id, v.role)])] });
      },
    });
    if (r) { toastOk('Benutzer hinzugefügt'); load(); }
  }

  async function changeRole(u) {
    const r = await formDialog({
      title: `Rolle von ${u.userid}`, icon: 'users',
      fields: [
        { name: 'role', label: 'Rolle', type: 'segmented', value: u.role, options: ROLE_KEYS.map((x) => [x, TENANT_ROLES[x].label]) },
        { type: 'info', content: (v) => h('p', { class: 'small muted' }, TENANT_ROLES[v.role] ? TENANT_ROLES[v.role].text : '') },
        u.userid === session.username ? { type: 'info', content: alertBox('warning', 'Sie ändern Ihre eigene Rolle. Ohne Administrator-Rolle können Sie Benutzer danach nicht mehr verwalten.') } : null,
      ].filter(Boolean),
      onSubmit: (v) => {
        if (v.role === u.role) return null;
        const keep = userGroups(u).filter((g) => !groups.includes(g));
        return cloud.put(`/cloud/sso/users/${enc(u.userid)}`, { groups: [...keep, groupOf(t.id, v.role)] });
      },
    });
    if (r) { toastOk('Rolle geändert'); if (u.userid === session.username) location.reload(); else load(); }
  }

  async function editUser(u) {
    const r = await formDialog({
      title: `Benutzer ${u.userid}`, icon: 'user',
      fields: [
        { name: 'firstname', label: 'Vorname', optional: true, half: true, value: u.firstname || '' },
        { name: 'lastname', label: 'Nachname', optional: true, half: true, value: u.lastname || '' },
        { name: 'email', label: 'E-Mail', type: 'email', optional: true, value: u.email || '' },
        { name: 'expire', label: 'Gültig bis', optional: true, value: Number(u.expire) ? new Date(u.expire * 1000).toISOString().slice(0, 10) : '', placeholder: 'JJJJ-MM-TT', pattern: /^\d{4}-\d{2}-\d{2}$/, patternMsg: 'Format: JJJJ-MM-TT', help: 'Leer = unbegrenzt' },
      ],
      onSubmit: (v) => cloud.put(`/cloud/sso/users/${enc(u.userid)}`, {
        firstname: v.firstname, lastname: v.lastname, email: v.email,
        expire: v.expire ? Math.floor(new Date(`${v.expire}T23:59:59`).getTime() / 1000) : 0,
      }),
    });
    if (r) { toastOk('Gespeichert'); load(); }
  }

  async function setPassword(u) {
    const r = await formDialog({
      title: `Passwort für ${u.userid} setzen`, icon: 'key',
      fields: [
        { name: 'password', label: 'Neues Passwort', type: 'password', required: true, validate: (v) => (v.length < 8 ? 'Mindestens 8 Zeichen' : null) },
        { name: 'password2', label: 'Wiederholen', type: 'password', required: true, validate: (v, all) => (v !== all.password ? 'Passwörter stimmen nicht überein' : null) },
      ],
      onSubmit: (v) => cloud.post(`/cloud/sso/users/${enc(u.userid)}/password`, { password: v.password }).then(() => true),
    });
    if (r) toastOk('Passwort geändert', 'Laufende Sitzungen des Benutzers wurden beendet.');
  }

  async function setEnabled(u, enable) {
    try {
      await cloud.put(`/cloud/sso/users/${enc(u.userid)}`, { enable: enable ? 1 : 0 });
      toastOk(enable ? 'Benutzer entsperrt' : 'Benutzer gesperrt');
    } catch (e) { toast({ kind: 'error', title: 'Fehlgeschlagen', text: errorText(e) }); }
    load();
  }

  async function removeFromTenant(u) {
    const ok = await confirmDialog({ title: `${u.userid} aus dem Mandanten entfernen?`, message: 'Der Benutzer bleibt bestehen, hat aber keinen Zugriff mehr auf den Mandanten.', confirmText: 'Entfernen' });
    if (!ok) return;
    try {
      await cloud.put(`/cloud/sso/users/${enc(u.userid)}`, { groups: userGroups(u).filter((g) => !groups.includes(g)) });
      toastOk('Aus dem Mandanten entfernt');
    } catch (e) { toast({ kind: 'error', title: 'Fehlgeschlagen', text: errorText(e) }); }
    load();
  }

  async function deleteUser(u) {
    const ok = await confirmDialog({ title: `Benutzer ${u.userid} löschen?`, message: 'Das Konto wird endgültig gelöscht. Instanzen des Mandanten bleiben erhalten.', confirmText: 'Löschen', danger: true });
    if (!ok) return;
    try {
      await cloud.del(`/cloud/sso/users/${enc(u.userid)}`);
      toastOk('Benutzer gelöscht');
    } catch (e) { toast({ kind: 'error', title: 'Löschen fehlgeschlagen', text: errorText(e) }); }
    load();
  }

  mount(el, card({
    title: 'Benutzer des Mandanten',
    subtitle: `Anmeldung unter ${location.origin} mit dem Benutzernamen`,
    actions: [
      operator ? btn('Bestehenden Benutzer hinzufügen', { size: 'sm', icon: 'plus', onClick: addExisting }) : null,
      btn('Benutzer anlegen', { size: 'sm', kind: 'primary', icon: 'plus', onClick: createUser }),
    ].filter(Boolean),
    body: table.el, flush: true,
  }));
  await load();
}

export default async function tenantsPage(ctx) {
  if (ctx.params.id) return detailPage(ctx);
  return listPage(ctx);
}

// Tenants ("Mandanten"): customers, departments or teams with their own users, instances and limits.
// A tenant consists of a pool on every connection in its scope, three SSO groups and permissions;
// the appliance (/cloud/tenants) creates these objects and enforces the limits. Users are SSO users.

import {
  h, mount, btn, card, cell2, faint, moreMenu, pageHeader, refreshBtn, createTable, menuButton, formDialog, confirmAction, infoDialog, passwordFields,
  toastOk, toast, alertBox, badge, tagBadges, emptyState, tabsNav, stat, meter, kv, guestStatus, statusEl, loading,
} from '../ui.js';
import { api, cloud, errorText, context, connectionName } from '../api.js';
import { resources, tenancy, loadTenancy, tenantById, tenantOfPool, TENANT_ROLES } from '../store.js';
import { enc, fmtBytes, fmtDate, fmtPct, guestName, guestUrl, sortBy, uniq } from '../util.js';
import { guestMenuItems } from './guest-actions.js';
import { changePoolGuests, hostInterfaces, linuxVlans, vlanLabel } from './common.js';
import { expireField, fullName, isSelf, personFields, setPassword, userFromForm, userState, userToForm, userUrl, usernameField } from './iam.js';

const GiB = 1024 ** 3;
const ROLE_KEYS = ['admin', 'member', 'viewer'];
const GROUP_SUFFIX = { admin: 'admins', member: 'members', viewer: 'viewers' };
const groupOf = (tid, role) => `${tid}-${GROUP_SUFFIX[role]}`;
const tenantGroups = (tid) => ROLE_KEYS.map((r) => groupOf(tid, r));
const tenantUrl = (t) => `/cloud/tenants/${enc(t.id)}`;
const logText = (r, empty = null) => (r.log?.length ? r.log.join(' · ') : empty);
const roleOptions = ROLE_KEYS.map((r) => [r, TENANT_ROLES[r].label]);

function slugify(s) {
  return s.toLowerCase()
    .replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32).replace(/-+$/, '');
}

const roleBadge = (role) => badge(TENANT_ROLES[role].label, role === 'admin' ? 'primary' : null);
const fmtGiB = (n) => `${Number(n).toLocaleString('de-DE')} GiB`;

/* ------------------------------------------------------------------------
   Usage vs. limits
   ------------------------------------------------------------------------ */
const DIMS = [
  { key: 'instances', label: 'Instanzen', icon: 'server', fmt: String, fmtLimit: String, scale: 1 },
  { key: 'cpu', label: 'vCPU', icon: 'cpu', fmt: String, fmtLimit: String, scale: 1 },
  { key: 'memory', label: 'Arbeitsspeicher', icon: 'memory', fmt: fmtBytes, fmtLimit: fmtGiB, scale: GiB },
  { key: 'disk', label: 'Disk', icon: 'disk', fmt: fmtBytes, fmtLimit: fmtGiB, scale: GiB },
];

/** Remaining capacity of a tenant per dimension (Infinity without limit). */
export const tenantRemaining = (t) => Object.fromEntries(DIMS.map((d) => [d.key, t.limits[d.key] ? t.limits[d.key] * d.scale - t.usage[d.key] : Infinity]));

export function usageTiles(t) {
  return DIMS.map(({ key, label, icon, fmt, fmtLimit, scale }) => {
    const used = t.usage[key];
    const lim = t.limits[key];
    if (!lim) return stat({ label, icon, value: fmt(used), unit: 'zugewiesen', sub: h('span', { class: 'muted' }, 'Kein Limit') });
    const frac = used / (lim * scale);
    const free = lim * scale - used;
    return stat({
      label, icon, value: fmt(used), unit: `/ ${fmtLimit(lim)}`, accent: 'var(--series-1)',
      sub: h('div', { style: { width: '100%' } }, meter({ frac }),
        h('div', { class: ['small', 'mt-4', free < 0 ? 'text-danger' : 'muted'] }, free < 0 ? `${fmt(-free)} über dem Limit` : `${fmt(free)} frei · ${fmtPct(frac, 0)} belegt`)),
    });
  });
}

const usageColumn = ({ key, label, fmt, fmtLimit, scale }) => ({
  key, title: label, sort: (t) => t.usage[key], className: key === 'disk' && 'col-lg',
  render: (t) => {
    const used = t.usage[key];
    const lim = t.limits[key];
    return lim ? meter({ frac: used / (lim * scale), text: `${fmt(used)} / ${fmtLimit(lim)}` })
      : h('div', null, h('div', null, fmt(used)), h('div', { class: 'cell-sub' }, 'ohne Limit'));
  },
});

/* ------------------------------------------------------------------------
   Create / edit (operators)
   ------------------------------------------------------------------------ */
const multiConn = () => context.list.length > 1;
const withConn = (cid, label) => (multiConn() ? `${label} · ${connectionName(cid)}` : label);

/** "cid/rest" -> readable label (connection name only with several connections). */
function resLabel(entry) {
  const [cid, ...rest] = entry.split('/');
  return withConn(cid, rest.join('/'));
}

async function loadNetworkOptions() {
  const nodes = resources.onlineNodes(await resources.load());
  const bridges = new Map();
  const vlans = new Map();
  await Promise.all(nodes.map((n) => hostInterfaces(n.node).then((list) => {
    for (const i of list) {
      const key = `${n.connection}/${i.iface}`;
      if ((i.type === 'bridge' || i.type === 'OVSBridge') && !bridges.has(key)) {
        bridges.set(key, withConn(n.connection, `${i.iface}${i.cidr ? ` – ${i.cidr}` : ''}${Number(i.bridge_vlan_aware) ? ' (VLAN-fähig)' : ''}${i.comments ? ` · ${String(i.comments).trim()}` : ''}`));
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
    bridges: sortBy([...bridges], ([, label]) => label),
    vlans: sortBy([...vlans].map(([key, v]) => ({ key, ...v })), (v) => `${v.key.split('/').slice(0, 2).join('/')} ${String(v.tag).padStart(4, '0')}`),
    vnets: sortBy(vnets, ([, label]) => label),
  };
}

/* Content types of a storage: disks/backups of the tenant vs. read-only templates and images */
const CONTENT_LABEL = { images: 'Disk-Images', rootdir: 'Container', backup: 'Backups', iso: 'ISO', vztmpl: 'CT-Vorlagen', import: 'Import', snippets: 'Snippets' };
const contentOf = (s) => String(s.content || '').split(',').filter(Boolean);
const holds = (s, ...types) => contentOf(s).some((c) => types.includes(c));

function suggestRange() {
  const taken = tenancy.tenants.map((t) => t.vmid_range).filter(Boolean);
  const used = new Set(resources.guests().filter((g) => !tenantOfPool(g.pool)).map((g) => Math.floor(Number(g.vmid) / 1000)));
  for (let k = 1; k < 1000; k++) {
    const range = [k * 1000, k * 1000 + 999];
    if (!used.has(k) && !taken.some(([a, b]) => range[0] <= b && a <= range[1])) return range;
  }
  return [100000, 100999];
}

async function tenantDialog(existing) {
  const isNew = !existing;
  const t = existing || { limits: {}, bridges: [] };
  const skey = (s) => `${s.connection}/${s.storage}`;
  const storages = sortBy([...new Map(resources.storages(await resources.load()).map((s) => [skey(s), s])).values()], (s) => `${s.storage} ${s.connection}`);
  // offer each storage only where its content types fit (selected entries always stay visible)
  const storageOptions = (selected, ...types) => storages.filter((s) => holds(s, ...types) || selected?.includes(skey(s)))
    .map((s) => [skey(s), withConn(s.connection, `${s.storage} (${s.plugintype || 'Speicher'})${s.content ? ` – ${contentOf(s).map((c) => CONTENT_LABEL[c] || c).join(', ')}` : ''}`)]);
  const diskKeys = new Set(storages.filter((s) => holds(s, 'images', 'rootdir')).map(skey));
  const net = await loadNetworkOptions();
  // "connection/bridge" or "connection/bridge/tag"; tags of Linux VLANs are offered in a list
  const vlanKeys = new Set(net.vlans.map((v) => v.key));
  const isVlan = (b) => b.split('/').length === 3;
  const singleConn = multiConn() ? null : context.list[0]?.id;
  const parseVlans = (txt) => txt.split(/[\s,;]+/).filter(Boolean)
    .map((x) => (x.split('/').length === 2 && singleConn ? `${singleConn}/${x}` : x));
  const range = t.vmid_range || (isNew ? suggestRange() : null);
  let idTouched = !isNew;
  const limit = (name, label, opts) => ({ name, label, type: 'number', min: 0, optional: true, half: true, ...opts });

  const r = await formDialog({
    title: isNew ? 'Mandant erstellen' : `Mandant „${t.name}“ bearbeiten`, icon: 'building', size: 'lg', submitText: isNew ? 'Erstellen' : 'Speichern',
    values: {
      ...t, ...Object.fromEntries(DIMS.map(({ key }) => [key, t.limits[key] || ''])),
      images: isNew ? storages.filter((s) => holds(s, 'iso', 'vztmpl', 'import')).map(skey) : t.images,
      bridges: t.bridges.filter((b) => !isVlan(b)), linuxVlans: t.bridges.filter((b) => vlanKeys.has(b)),
      vlans: t.bridges.filter((b) => isVlan(b) && !vlanKeys.has(b)).map((b) => (b.startsWith(`${singleConn}/`) ? b.slice(singleConn.length + 1) : b)).join(', '),
      useRange: !!range, rangeFrom: range?.[0], rangeTo: range?.[1],
    },
    intro: isNew ? 'Ein Mandant erhält eigene Benutzer und sieht nur seine eigenen Instanzen. Die Appliance legt dafür auf den verbundenen Hosts einen Pool an sowie drei SSO-Gruppen (Administratoren, Benutzer, Lesezugriff) mit passenden Berechtigungen.' : null,
    fields: [
      { type: 'section', label: 'Allgemein' },
      {
        name: 'name', label: 'Name', required: true, half: true, placeholder: 'z. B. Muster GmbH',
        validate: (v) => (v.length > 64 || v.includes(':') ? '1–64 Zeichen, ohne Doppelpunkt' : null),
        onChange: (v, f) => { if (!idTouched) f.set('id', slugify(v)); },
      },
      {
        name: 'id', label: 'ID', required: true, half: true, disabled: !isNew,
        pattern: /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/, patternMsg: 'Kleinbuchstaben, Ziffern und Bindestrich (max. 32 Zeichen)',
        help: isNew ? 'Name von Pool und Gruppen in Proxmox VE, nicht änderbar' : 'Nicht änderbar',
        onChange: () => { idTouched = true; },
      },
      { name: 'contact', label: 'Ansprechpartner / E-Mail', optional: true, half: true },
      { name: 'description', label: 'Beschreibung', optional: true, half: true },

      { type: 'section', label: 'Limits' },
      { type: 'info', content: h('p', { class: 'small muted' }, 'Leer lassen für „unbegrenzt“. Die Limits gelten für alle Instanzen des Mandanten und werden geprüft, wenn Benutzer des Mandanten Instanzen erstellen, klonen, wiederherstellen oder vergrößern.') },
      limit('instances', 'Instanzen'),
      limit('cpu', 'vCPU'),
      limit('memory', 'Arbeitsspeicher', { suffix: 'GiB' }),
      limit('disk', 'Disk', { suffix: 'GiB' }),

      { type: 'section', label: 'Ressourcen' },
      multiConn() || t.connections?.length ? {
        name: 'connections', label: 'Verbindungen', type: 'multiselect', optional: true, height: '110px',
        options: [...context.list.map((c) => [c.id, `${c.kind === 'cluster' ? 'Cluster' : 'Host'} ${c.name}`]),
          ...(t.connections || []).filter((id) => !context.list.some((c) => c.id === id)).map((id) => [id, `${id} (nicht mehr verbunden)`])],
        help: 'Auf welchen Clustern/Hosts der Mandant Instanzen betreiben darf. Keine Auswahl = alle.',
      } : null,
      {
        name: 'storages', label: 'Speicher für Disks und Backups', type: 'multiselect', required: diskKeys.size > 0, height: '150px',
        options: storageOptions(t.storages, 'images', 'rootdir', 'backup'), emptyText: 'Keine Speicher für Disks oder Backups gefunden',
        validate: (v) => (v.some((k) => diskKeys.has(k)) ? null : 'Mindestens einen Speicher mit „Disk-Images“ oder „Container“ wählen – sonst kann der Mandant keine Instanzen erstellen.'),
        help: 'Hier legt der Mandant die Disks seiner Instanzen an (Inhalt „Disk-Images“ für VMs, „Container“ für Container), speichert Backups und lädt Images hoch. Fremde Disks und Backups sieht er nicht.',
      },
      {
        name: 'images', label: 'Vorlagen- und ISO-Speicher (nur lesen)', type: 'multiselect', optional: true, height: '120px',
        options: storageOptions(t.images, 'iso', 'vztmpl', 'import'), emptyText: 'Keine Speicher mit ISO-Images, Vorlagen oder Import gefunden',
        help: 'Container-Vorlagen, ISO-Images und Cloud-Images dieser Speicher kann der Mandant verwenden, aber dort keinen Platz belegen. Disks lassen sich hier nicht anlegen.',
      },
      {
        name: 'bridges', label: 'Bridges (ohne VLAN-Tag)', type: 'multiselect', optional: true, height: '120px',
        options: net.bridges, emptyText: 'Keine Bridges gefunden',
      },
      net.vlans.length ? {
        name: 'linuxVlans', label: 'Linux-VLANs', type: 'multiselect', optional: true, height: '160px',
        options: net.vlans.map((v) => [v.key, v.label]),
        help: `VLAN-Schnittstellen der Hosts, z. B. ${net.vlans[0].iface}: Der Mandant wählt das VLAN beim Erstellen direkt als Netzwerk aus; seine Netzwerkkarten erhalten die Bridge ${net.vlans[0].bridge} mit diesem VLAN-Tag.${net.vlans.some((v) => v.hostNet) ? ' „Host-Netz“: Das VLAN trägt eine Adresse des Hosts und die Bridge ist nicht VLAN-fähig – eine Gast-Netzwerkkarte in diesem VLAN kann die Verbindung des Hosts stören.' : ''}`,
      } : null,
      {
        name: 'vlans', label: net.vlans.length ? 'Weitere VLANs auf Bridges' : 'Einzelne VLANs auf Bridges', optional: true,
        placeholder: singleConn ? 'z. B. vmbr0/100, vmbr0/101' : 'z. B. verbindung/vmbr0/100',
        validate: (v) => (parseVlans(v).every((x) => /^[a-z0-9-]+\/[A-Za-z0-9][A-Za-z0-9_.-]{0,14}\/[1-9][0-9]{0,3}$/.test(x)) ? null : (singleConn ? 'Format: bridge/VLAN, z. B. vmbr0/100' : 'Format: verbindung/bridge/VLAN')),
        help: net.vlans.length ? 'VLAN-Tags ohne eigene Linux-VLAN-Schnittstelle auf dem Host.' : 'Der Mandant darf Netzwerkkarten nur mit diesen VLAN-Tags an die Bridge hängen.',
      },
      net.vnets.length
        ? { name: 'vnets', label: 'SDN-VNets', type: 'multiselect', optional: true, height: '120px', options: net.vnets }
        : { type: 'info', content: h('p', { class: 'small muted' }, 'Tipp: Unter „Netzwerke → SDN“ lassen sich private Netze (VNets) anlegen und hier einem Mandanten exklusiv zuordnen.') },

      { type: 'section', label: 'VM-IDs' },
      { name: 'useRange', type: 'checkbox', label: 'Eigenen ID-Bereich verwenden', help: 'Neue Instanzen des Mandanten erhalten IDs aus diesem Bereich. Das verhindert, dass ein anderer Mandant später eine ID erhält, zu der noch alte Backups existieren.' },
      { name: 'rangeFrom', label: 'Von', type: 'number', min: 100, required: true, half: true, showIf: (v) => v.useRange },
      { name: 'rangeTo', label: 'Bis', type: 'number', min: 100, required: true, half: true, showIf: (v) => v.useRange, validate: (v, all) => (v < all.rangeFrom ? 'Muss größer als „Von“ sein' : null) },
    ],
    onSubmit: (v) => {
      const payload = {
        id: v.id, name: v.name, description: v.description, contact: v.contact,
        limits: Object.fromEntries(DIMS.map(({ key }) => [key, v[key] || 0])),
        storages: v.storages, images: v.images, vnets: v.vnets || t.vnets, connections: v.connections || [],
        bridges: uniq([...v.bridges, ...(v.linuxVlans || []), ...parseVlans(v.vlans)]),
        vmid_range: v.useRange ? [v.rangeFrom, v.rangeTo] : null,
      };
      return isNew ? cloud.post('/cloud/tenants', payload) : cloud.put(tenantUrl(t), payload);
    },
  });
  if (r) {
    toastOk(isNew ? 'Mandant erstellt' : 'Mandant gespeichert', logText(r));
    await loadTenancy();
  }
  return r;
}

async function repairTenant(t) {
  try {
    toastOk('Einrichtung geprüft', logText(await cloud.post(`${tenantUrl(t)}/repair`), 'Alles war bereits korrekt eingerichtet.'));
  } finally { await loadTenancy(); }
}

async function deleteTenant(t) {
  if (t.usage.instances) {
    await infoDialog({ title: 'Mandant hat noch Instanzen', body: h('p', null, `„${t.name}“ hat noch ${t.usage.instances} Instanz(en). Löschen Sie diese zuerst oder verschieben Sie sie in ein anderes Projekt.`) });
    return false;
  }
  try {
    return await confirmAction({
      title: `Mandant „${t.name}“ löschen?`, confirmText: 'Mandant löschen', typeToConfirm: t.id, done: 'Mandant gelöscht',
      message: 'Pool, Gruppen und Berechtigungen des Mandanten werden aus Proxmox VE entfernt. Backups auf den Speichern bleiben erhalten.',
      checks: [{ name: 'users', label: `Benutzer des Mandanten ebenfalls löschen (${t.members.length})`, checked: true, help: 'Nur Benutzer, die keiner anderen Gruppe angehören.' }],
    }, ({ users }) => cloud.del(tenantUrl(t), { users }));
  } finally { await loadTenancy(); }
}

async function setUsersEnabled(t, enable) {
  const members = t.members.filter((m) => enable || !isSelf(m));
  if (!members.length) { toast({ title: t.members.length ? 'Ihr eigenes Konto kann nicht gesperrt werden' : 'Der Mandant hat keine Benutzer' }); return; }
  let failed = 0;
  if (await confirmAction({
    title: `Alle Benutzer von „${t.name}“ ${enable ? 'entsperren' : 'sperren'}?`,
    message: enable
      ? `${members.length} Benutzer können sich danach wieder anmelden.`
      : `${members.length} Benutzer können sich nicht mehr anmelden. Laufende Instanzen bleiben unverändert in Betrieb.`,
    confirmText: enable ? 'Entsperren' : 'Sperren', danger: !enable,
  }, async () => {
    for (const m of members) await cloud.put(userUrl(m), { enable }).catch(() => { failed += 1; });
  })) toast({ kind: failed ? 'warning' : 'success', title: enable ? 'Benutzer entsperrt' : 'Benutzer gesperrt', text: failed ? `${failed} Änderung(en) fehlgeschlagen` : null });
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
        render: (t) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon' }, statusIcon(t)),
          cell2(t.name, [t.id, t.contact].filter(Boolean).join(' · '), `#/tenant/${enc(t.id)}`)),
      },
      ...DIMS.map(usageColumn),
      { key: 'members', title: 'Benutzer', align: 'right', sort: (t) => t.members.length, render: (t) => String(t.members.length) },
      { key: 'range', title: 'IDs', render: (t) => (t.vmid_range ? h('span', { class: 'mono small' }, `${t.vmid_range[0]}–${t.vmid_range[1]}`) : faint()), className: 'col-lg' },
    ],
    rowActions: (t) => moreMenu([
      { label: 'Öffnen', icon: 'arrowRight', href: `#/tenant/${enc(t.id)}` },
      { label: 'Bearbeiten', icon: 'edit', onClick: async () => { if (await tenantDialog(t)) render(); } },
      { label: 'Einrichtung prüfen und reparieren', icon: 'refresh', onClick: async () => { await repairTenant(t); render(); } },
      'sep',
      { label: 'Löschen', icon: 'trash', danger: true, onClick: async () => { if (await deleteTenant(t)) render(); } },
    ]),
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
        refreshBtn(async () => { await loadTenancy(); render(); }),
        btn('Mandant erstellen', { kind: 'primary', icon: 'plus', onClick: create }),
      ],
    }),
    card({ body: table.el, flush: true }),
    h('div', { class: 'mt-16' }, howto));
  render();
  ctx.poll(async () => { await loadTenancy(); if (ctx.alive) render(); }, 15000);
}

function statusIcon(t) {
  const title = t.issues.length ? `Einrichtung unvollständig: ${t.issues.join(', ')}` : t.warnings.join(' · ');
  return h('span', { title: title || 'Bereit' }, statusEl('', title ? 'warn' : 'ok'));
}

/* ------------------------------------------------------------------------
   Detail
   ------------------------------------------------------------------------ */
const createBtn = (t, operator) => btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: `#/instances/new${operator ? `?tenant=${enc(t.id)}` : ''}` });

async function detailPage(ctx) {
  const tid = ctx.params.id;
  await loadTenancy();
  let t = tenantById(tid);
  if (!t) {
    mount(ctx.el, emptyState({ icon: 'building', title: 'Mandant nicht gefunden', text: `Der Mandant „${tid}“ existiert nicht oder Sie haben keinen Zugriff darauf.`, action: tenancy.operator ? btn('Zu den Mandanten', { href: '#/tenants' }) : null }));
    return;
  }
  ctx.setTitle(t.name);
  const { operator } = tenancy;
  const myRole = tenancy.membership.find((m) => m.tenant === tid)?.role;
  const base = `#/tenant/${enc(tid)}`;
  const tabs = [
    { id: 'overview', label: 'Übersicht', icon: 'grid', href: base },
    { id: 'instances', label: 'Instanzen', icon: 'server', href: `${base}/instances` },
    t.members && { id: 'users', label: 'Benutzer', icon: 'users', href: `${base}/users` },
  ].filter(Boolean);
  const tab = tabs.some((x) => x.id === ctx.params.tab) ? ctx.params.tab : 'overview';

  const headerHost = h('div');
  const body = h('div');
  const refresh = async () => { await loadTenancy(); t = tenantById(tid) || t; renderHeader(); return t; };
  const redraw = async () => { await refresh(); renderTab(); };

  function renderHeader() {
    const actions = [];
    if (operator) {
      actions.push(btn('Bearbeiten', { icon: 'edit', onClick: async () => { if (await tenantDialog(t)) await redraw(); } }));
      actions.push(menuButton('Weitere', [
        { label: 'Einrichtung prüfen und reparieren', icon: 'refresh', onClick: async () => { await repairTenant(t); await redraw(); } },
        { label: 'Alle Benutzer sperren', icon: 'lock', onClick: async () => { await setUsersEnabled(t, false); renderTab(); } },
        { label: 'Alle Benutzer entsperren', icon: 'unlock', onClick: async () => { await setUsersEnabled(t, true); renderTab(); } },
        'sep',
        { label: 'Mandant löschen', icon: 'trash', danger: true, onClick: async () => { if (await deleteTenant(t)) location.hash = '#/tenants'; } },
      ], { iconOnly: true, icon: 'more' }));
    }
    if (myRole !== 'viewer') actions.push(createBtn(t, operator));
    mount(headerHost,
      pageHeader({
        title: t.name, icon: 'building',
        status: myRole ? roleBadge(myRole) : null,
        subtitle: [h('span', null, `Mandant ${t.id}`), t.contact ? [h('span', { class: 'sep' }), h('span', null, t.contact)] : null],
        crumbs: operator ? [['Mandanten', '#/tenants'], [t.name]] : null,
        actions,
      }),
      tabsNav(tabs.map((x) => ({ ...x, badge: x.id === 'users' ? t.members.length : undefined })), tab));
  }

  function renderTab() {
    mount(body, loading());
    const fn = { overview: overviewTab, instances: instancesTab, users: usersTab }[tab];
    Promise.resolve(fn(body, t, { ctx, operator, myRole, refresh, redraw })).catch((e) => mount(body, alertBox('danger', errorText(e))));
  }

  mount(ctx.el, headerHost, body);
  renderHeader();
  renderTab();
}

/* ---------- overview ---------- */
function overviewTab(el, t, { operator, myRole, redraw }) {
  // incomplete setup and configuration problems, e.g. no storage on which the tenant can create disks
  const notice = (list, text, title, action) => (list.length ? h('div', { class: 'mb-16' }, alertBox('warning', text, title, [action])) : null);
  const nets = [
    ...t.bridges.map((b) => { const [cid, br, vlan] = b.split('/'); return withConn(cid, vlan ? `VLAN ${vlan} (${br})` : br); }),
    ...t.vnets.map((v) => { const [cid, , vnet] = v.split('/'); return withConn(cid, `${vnet} (SDN)`); }),
  ];
  const details = kv([
    ['ID', h('span', { class: 'mono' }, t.id)],
    ['Ansprechpartner', t.contact || '–'],
    ['Beschreibung', t.description || '–'],
    multiConn() ? ['Verbindungen', t.connections.map(connectionName).join(', ') || 'alle'] : null,
    ['Speicher', tagBadges(t.storages.map(resLabel)) || 'keine'],
    ['Vorlagen & ISO', tagBadges(t.images.map(resLabel)) || 'keine'],
    ['Netzwerke', tagBadges(nets) || 'keine'],
    ['VM-IDs', t.vmid_range?.join(' – ') || 'beliebig'],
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
    notice(t.issues, `In Proxmox VE fehlt etwas: ${t.issues.join(', ')}.`, 'Einrichtung unvollständig',
      btn('Jetzt reparieren', { size: 'sm', icon: 'refresh', onClick: async () => { await repairTenant(t); await redraw(); } })),
    notice(t.warnings, t.warnings.join(' · '), 'Konfiguration prüfen',
      btn('Mandant bearbeiten', { size: 'sm', icon: 'edit', onClick: async () => { if (await tenantDialog(t)) await redraw(); } })),
    h('div', { class: 'grid grid-4 mb-16' }, usageTiles(t)),
    h('div', { class: 'grid grid-2' },
      card({ title: 'Details', body: details }),
      h('div', { class: 'stack' }, card({ title: 'Rollen im Mandanten', body: roles }), tech)));
}

/* ---------- instances ---------- */
function instancesTab(el, t, { ctx, operator, myRole, refresh }) {
  const inTenant = (g) => tenantOfPool(g.pool)?.id === t.id;
  const table = createTable({
    rowKey: (g) => g.id, search: true, selectable: operator, defaultSort: { key: 'vmid', dir: 'asc' },
    onRowClick: (g) => { location.hash = guestUrl(g); },
    bulkActions: operator ? (sel) => [btn(`${sel.length} aus dem Mandanten entfernen`, { size: 'sm', icon: 'x', onClick: () => removeGuests(sel) })] : null,
    empty: () => emptyState({
      icon: 'server', title: 'Keine Instanzen',
      text: operator ? 'Erstellen Sie eine Instanz für den Mandanten oder ordnen Sie bestehende Instanzen zu.' : 'Hier erscheinen die Instanzen Ihres Mandanten.',
      action: myRole !== 'viewer' ? createBtn(t, operator) : null,
    }),
    columns: [
      { key: 'name', title: 'Name', sort: (g) => guestName(g).toLowerCase(), search: (g) => `${guestName(g)} ${g.vmid}`, render: (g) => cell2(guestName(g), `${g.type === 'qemu' ? 'VM' : 'Container'} · ID ${g.vmid}${g.pool !== t.id ? ` · ${g.pool}` : ''}`, guestUrl(g)) },
      { key: 'vmid', title: 'ID', sort: (g) => Number(g.vmid), className: 'hidden' },
      { key: 'status', title: 'Status', sort: true, render: guestStatus },
      { key: 'maxcpu', title: 'vCPU', align: 'right', sort: true },
      { key: 'maxmem', title: 'Arbeitsspeicher', align: 'right', sort: true, render: (g) => fmtBytes(g.maxmem) },
      { key: 'maxdisk', title: 'Disk', align: 'right', sort: true, render: (g) => fmtBytes(g.maxdisk) },
      { key: 'node', title: 'Host', sort: true, className: 'col-node' },
    ],
    rowActions: (g) => moreMenu([
      ...(operator ? [{ label: 'Aus dem Mandanten entfernen', icon: 'x', onClick: () => removeGuests([g]) }, 'sep'] : []),
      ...guestMenuItems(g),
    ]),
  });

  async function addGuests() {
    const candidates = sortBy(resources.guests(await resources.load()).filter((g) => !inTenant(g)), (g) => Number(g.vmid));
    if (!candidates.length) { toast({ title: 'Keine weiteren Instanzen vorhanden' }); return; }
    if (await formDialog({
      title: `Instanzen „${t.name}“ zuordnen`, icon: 'plus', submitText: 'Zuordnen', size: 'lg', done: 'Instanzen zugeordnet',
      intro: 'Die Instanzen werden in den Pool des Mandanten verschoben. Benutzer des Mandanten erhalten damit Zugriff, Benutzer anderer Mandanten verlieren ihn.',
      fields: [{
        name: 'guests', label: 'Instanzen', type: 'multiselect', required: true, height: '280px',
        options: candidates.map((g) => {
          const other = tenantOfPool(g.pool);
          return [g.id, withConn(g.connection, `${guestName(g)} (${g.vmid})${other ? ` – Mandant „${other.name}“` : g.pool ? ` – Projekt „${g.pool}“` : ''}`)];
        }),
      }],
      onSubmit: (v) => changePoolGuests(t.id, candidates.filter((g) => v.guests.includes(g.id))),
    })) await reload();
  }
  async function removeGuests(list) {
    if (!await confirmAction({
      title: `${list.length === 1 ? guestName(list[0]) : `${list.length} Instanzen`} aus dem Mandanten entfernen?`,
      message: 'Die Instanzen bleiben unverändert erhalten. Benutzer des Mandanten haben danach keinen Zugriff mehr.',
      confirmText: 'Entfernen', danger: false, done: 'Aus dem Mandanten entfernt',
    }, async () => {
      for (const pool of uniq(list.map((g) => g.pool))) await changePoolGuests(pool, list.filter((g) => g.pool === pool), { remove: true });
    })) return;
    table.clearSelection();
    await reload();
  }
  const reload = async () => { await resources.refresh().catch(() => {}); await refresh(); };

  const actions = operator ? [btn('Bestehende Instanzen zuordnen', { size: 'sm', icon: 'plus', onClick: addGuests })] : null;
  mount(el, card({ title: 'Instanzen des Mandanten', actions, body: table.el, flush: true }));
  ctx.onCleanup(resources.subscribe((d) => table.setRows(resources.guests(d).filter(inTenant))));
}

/* ---------- users ---------- */
async function usersTab(el, t, { operator, refresh }) {
  const groups = tenantGroups(t.id);
  const otherGroups = (u) => u.groups.filter((g) => !groups.includes(g));

  const table = createTable({
    rowKey: (u) => u.userid, search: true, defaultSort: { key: 'userid', dir: 'asc' },
    empty: () => emptyState({ icon: 'users', title: 'Noch keine Benutzer', text: 'Legen Sie Benutzer an, die sich mit ihrem eigenen Zugang an der Konsole anmelden und nur diesen Mandanten sehen.', action: btn('Benutzer anlegen', { kind: 'primary', icon: 'plus', onClick: createUser }) }),
    columns: [
      {
        key: 'userid', title: 'Benutzer', sort: true, search: (u) => `${u.userid} ${fullName(u)} ${u.email || ''}`,
        render: (u) => cell2([fullName(u) || u.userid, isSelf(u) ? faint(' (Sie)') : null], fullName(u) ? h('span', { class: 'mono' }, u.userid) : null),
      },
      { key: 'role', title: 'Rolle', sort: (u) => ROLE_KEYS.indexOf(u.role), render: (u) => roleBadge(u.role) },
      { key: 'email', title: 'E-Mail', sort: true, render: (u) => u.email || faint(), className: 'col-lg' },
      { key: 'enable', title: 'Status', sort: true, render: userState },
    ],
    rowActions: (u) => (u.missing ? null : moreMenu([
      { label: 'Rolle ändern', icon: 'users', onClick: () => changeRole(u) },
      { label: 'Bearbeiten', icon: 'edit', onClick: () => editUser(u) },
      { label: 'Passwort setzen', icon: 'key', onClick: () => setPassword(u) },
      u.enable
        ? { label: 'Sperren', icon: 'lock', disabled: isSelf(u), onClick: () => setEnabled(u, false) }
        : { label: 'Entsperren', icon: 'unlock', onClick: () => setEnabled(u, true) },
      'sep',
      operator && {
        label: 'Aus dem Mandanten entfernen', icon: 'x',
        onClick: async () => {
          if (await confirmAction({ title: `${u.userid} aus dem Mandanten entfernen?`, message: 'Der Benutzer bleibt bestehen, hat aber keinen Zugriff mehr auf den Mandanten.', confirmText: 'Entfernen', danger: false, done: 'Aus dem Mandanten entfernt' },
            () => cloud.put(userUrl(u), { groups: otherGroups(u) }))) await load();
        },
      },
      {
        label: 'Benutzer löschen', icon: 'trash', danger: true, disabled: isSelf(u),
        onClick: async () => {
          if (await confirmAction({ title: `Benutzer ${u.userid} löschen?`, message: 'Das Konto wird endgültig gelöscht. Instanzen des Mandanten bleiben erhalten.', done: 'Benutzer gelöscht' },
            () => cloud.del(userUrl(u)))) await load();
        },
      },
    ])),
  });

  const load = () => table.load(async () => {
    const [{ members }, users] = await Promise.all([refresh(), cloud.get('/cloud/sso/users')]);
    return members.map(({ userid, role }) => ({ ...(users.find((u) => u.userid === userid) || { userid, missing: true }), role }));
  });

  async function createUser() {
    const r = await formDialog({
      title: `Benutzer für „${t.name}“ anlegen`, icon: 'user', size: 'lg', submitText: 'Anlegen',
      fields: [
        { ...usernameField, help: 'Muss in der gesamten Appliance eindeutig sein – z. B. mit Firmenkürzel: max.muster-firma' },
        { name: 'role', label: 'Rolle', type: 'select', half: true, value: 'member', options: ROLE_KEYS.map((x) => [x, `${TENANT_ROLES[x].label} – ${TENANT_ROLES[x].text}`]) },
        ...passwordFields('Passwort', 'Passwort wiederholen', { half: true }),
        ...personFields,
      ],
      onSubmit: ({ role, password2: _again, ...v }) => cloud.post('/cloud/sso/users', { ...v, groups: [groupOf(t.id, role)], comment: `Mandant ${t.name}` }),
    });
    if (r) { toastOk('Benutzer angelegt', `Anmeldung mit „${r.userid}“ unter ${location.origin}`); await load(); }
  }

  async function addExisting() {
    const taken = new Set(tenancy.tenants.flatMap((x) => x.members.map((m) => m.userid)));
    const candidates = (await cloud.get('/cloud/sso/users')).filter((u) => !taken.has(u.userid));
    if (!candidates.length) { toast({ title: 'Keine Benutzer ohne Mandant vorhanden' }); return; }
    if (await formDialog({
      title: `Bestehenden Benutzer zu „${t.name}“ hinzufügen`, icon: 'user', done: 'Benutzer hinzugefügt',
      fields: [
        { name: 'userid', label: 'Benutzer', type: 'select', required: true, options: candidates.map((u) => [u.userid, `${u.userid}${fullName(u) ? ` – ${fullName(u)}` : ''}`]) },
        { name: 'role', label: 'Rolle', type: 'select', value: 'member', options: roleOptions },
        { type: 'info', content: h('p', { class: 'small muted' }, 'Hat der Benutzer weitere Rechte außerhalb des Mandanten, behält er diese.') },
      ],
      onSubmit: ({ userid, role }) => {
        const u = candidates.find((x) => x.userid === userid);
        return cloud.put(userUrl(u), { groups: [...u.groups, groupOf(t.id, role)] });
      },
    })) await load();
  }

  async function changeRole(u) {
    if (await formDialog({
      title: `Rolle von ${u.userid}`, icon: 'users', done: 'Rolle geändert',
      fields: [
        { name: 'role', label: 'Rolle', type: 'segmented', value: u.role, options: roleOptions },
        { type: 'info', content: (v) => h('p', { class: 'small muted' }, TENANT_ROLES[v.role].text) },
        isSelf(u) ? { type: 'info', content: alertBox('warning', 'Sie ändern Ihre eigene Rolle. Ohne Administrator-Rolle können Sie Benutzer danach nicht mehr verwalten.') } : null,
      ],
      onSubmit: (v) => cloud.put(userUrl(u), { groups: [...otherGroups(u), groupOf(t.id, v.role)] }),
    })) { if (isSelf(u)) location.reload(); else await load(); }
  }

  async function editUser(u) {
    if (await formDialog({
      title: `Benutzer ${u.userid}`, icon: 'user', done: 'Gespeichert', values: userToForm(u), fields: [...personFields, expireField],
      onSubmit: (v) => cloud.put(userUrl(u), userFromForm(v)),
    })) await load();
  }

  async function setEnabled(u, enable) {
    await cloud.put(userUrl(u), { enable });
    toastOk(enable ? 'Benutzer entsperrt' : 'Benutzer gesperrt');
    await load();
  }

  mount(el, card({
    title: 'Benutzer des Mandanten',
    subtitle: `Anmeldung unter ${location.origin} mit dem Benutzernamen`,
    actions: [
      operator ? btn('Bestehenden Benutzer hinzufügen', { size: 'sm', icon: 'plus', onClick: addExisting }) : null,
      btn('Benutzer anlegen', { size: 'sm', kind: 'primary', icon: 'plus', onClick: createUser }),
    ],
    body: table.el, flush: true,
  }));
  await load();
}

export default (ctx) => (ctx.params.id ? detailPage(ctx) : listPage(ctx));

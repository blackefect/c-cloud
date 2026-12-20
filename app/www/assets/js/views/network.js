// Networks: host interfaces (bridges, bonds, VLANs) and SDN (zones, VNets, subnets)

import { h, mount, btn, card, pageHeader, createTable, menuButton, formDialog, confirmDialog, toastOk, alertBox, badge, emptyState, tabsNav, statusEl } from '../ui.js';
import { api, cloud } from '../api.js';
import { hostView as scope, onlineNodes, trackTask } from '../store.js';
import { sortBy, isCidr4, isIp4, isCidr6, isIp6 } from '../util.js';

const enc = encodeURIComponent;

const IF_TYPES = {
  bridge: 'Linux Bridge', bond: 'Bond', eth: 'Netzwerkkarte', vlan: 'VLAN', alias: 'Alias', unknown: 'Unbekannt',
  OVSBridge: 'OVS Bridge', OVSBond: 'OVS Bond', OVSPort: 'OVS Port', OVSIntPort: 'OVS IntPort', fabric: 'Fabric',
};
const BOND_MODES = [['active-backup', 'active-backup (Ausfallsicherheit)'], ['802.3ad', '802.3ad / LACP'], ['balance-rr', 'balance-rr'], ['balance-xor', 'balance-xor'], ['broadcast', 'broadcast'], ['balance-tlb', 'balance-tlb'], ['balance-alb', 'balance-alb']];

/* ------------------------------------------------------------------------
   Host network
   ------------------------------------------------------------------------ */
function ifaceFields(type, cur = {}, ifaces = []) {
  const phys = ifaces.filter((i) => i.type === 'eth' || i.type === 'bond' || i.type === 'vlan').map((i) => i.iface);
  const fields = [];
  if (!cur.iface) {
    const prefix = type === 'bridge' ? 'vmbr' : type === 'bond' ? 'bond' : '';
    let suggestion = '';
    if (prefix) { let n = 0; while (ifaces.some((i) => i.iface === `${prefix}${n}`)) n++; suggestion = `${prefix}${n}`; }
    fields.push({
      name: 'iface', label: 'Name', required: true, value: suggestion, half: true,
      placeholder: type === 'vlan' ? 'z. B. vmbr0.100 oder nic0.20' : '',
      pattern: type === 'bridge' ? /^vmbr\d{1,4}$|^[a-zA-Z][a-zA-Z0-9_]{1,14}$/ : /^[a-zA-Z][a-zA-Z0-9_.-]{1,14}$/,
      patternMsg: type === 'bridge' ? 'z. B. vmbr1' : 'Ungültiger Interface-Name',
    });
  }
  fields.push({ name: 'autostart', type: 'checkbox', label: 'Beim Systemstart aktivieren', value: cur.autostart === undefined ? true : !!Number(cur.autostart), half: !cur.iface });
  if (type === 'bridge') {
    fields.push(
      { name: 'bridge_ports', label: 'Bridge-Ports', optional: true, value: cur.bridge_ports || '', placeholder: phys.length ? `z. B. ${phys[0]}` : 'leer = interne Bridge', help: `Physische Interfaces, durch Leerzeichen getrennt. Verfügbar: ${phys.join(', ') || '–'}. Leer lassen für ein internes Netz ohne Uplink.` },
      { name: 'bridge_vlan_aware', type: 'checkbox', label: 'VLAN-fähig (VLAN-Tags an Netzwerkkarten erlauben)', value: !!Number(cur.bridge_vlan_aware) },
    );
  }
  if (type === 'bond') {
    fields.push(
      { name: 'slaves', label: 'Mitglieder', required: true, value: cur.slaves || '', placeholder: 'z. B. nic1 nic2', help: 'Physische Interfaces, durch Leerzeichen getrennt' },
      { name: 'bond_mode', label: 'Modus', type: 'select', options: BOND_MODES, value: cur.bond_mode || 'active-backup', half: true },
      { name: 'bond_xmit_hash_policy', label: 'Hash-Richtlinie', type: 'select', empty: 'Standard', options: [['layer2', 'layer2'], ['layer2+3', 'layer2+3'], ['layer3+4', 'layer3+4']], value: cur.bond_xmit_hash_policy || '', half: true, showIf: (v) => ['802.3ad', 'balance-xor'].includes(v.bond_mode) },
    );
  }
  if (type === 'vlan') {
    fields.push(
      { name: 'vlan-raw-device', label: 'Basis-Interface', optional: true, value: cur['vlan-raw-device'] || '', half: true, help: 'Nur nötig, wenn der Name nicht „interface.vlan“ lautet' },
      { name: 'vlan-id', label: 'VLAN-ID', type: 'number', min: 1, max: 4094, optional: true, value: cur['vlan-id'] || '', half: true },
    );
  }
  fields.push(
    { type: 'section', label: 'Adressen' },
    { name: 'cidr', label: 'IPv4/CIDR', optional: true, value: cur.cidr || '', placeholder: '10.10.10.1/24', half: true, validate: (v) => (isCidr4(v) ? null : 'Format: 10.10.10.1/24') },
    { name: 'gateway', label: 'Gateway', optional: true, value: cur.gateway || '', half: true, validate: (v) => (isIp4(v) ? null : 'Ungültige IPv4-Adresse'), help: 'Nur ein Interface darf ein Standard-Gateway haben.' },
    { name: 'cidr6', label: 'IPv6/CIDR', optional: true, value: cur.cidr6 || '', half: true, validate: (v) => (isCidr6(v) ? null : 'Ungültiges IPv6-CIDR') },
    { name: 'gateway6', label: 'IPv6-Gateway', optional: true, value: cur.gateway6 || '', half: true, validate: (v) => (isIp6(v) ? null : 'Ungültige IPv6-Adresse') },
    { name: 'mtu', label: 'MTU', type: 'number', min: 1280, max: 65520, optional: true, value: cur.mtu || '', half: true },
    { name: 'comments', label: 'Kommentar', optional: true, value: String(cur.comments || '').trim(), half: true },
  );
  return fields;
}

function ifaceParams(type, v, cur) {
  const p = { type };
  const del = [];
  const opt = (k, val) => { if (val !== undefined && val !== '' && val !== null) p[k] = val; else if (cur && cur[k] !== undefined && cur[k] !== '') del.push(k); };
  if (v.iface) p.iface = v.iface;
  p.autostart = v.autostart ? 1 : 0;
  if (type === 'bridge') { opt('bridge_ports', v.bridge_ports); p.bridge_vlan_aware = v.bridge_vlan_aware ? 1 : 0; }
  if (type === 'bond') { p.slaves = v.slaves; p.bond_mode = v.bond_mode; opt('bond_xmit_hash_policy', ['802.3ad', 'balance-xor'].includes(v.bond_mode) ? v.bond_xmit_hash_policy : ''); }
  if (type === 'vlan') { opt('vlan-raw-device', v['vlan-raw-device']); opt('vlan-id', v['vlan-id']); }
  for (const k of ['cidr', 'gateway', 'cidr6', 'gateway6', 'mtu', 'comments']) opt(k, v[k]);
  if (cur && del.length) p.delete = del.join(',');
  return p;
}

function hostView(el, ctx, nodes) {
  let node = ctx.query.get('node') && nodes.includes(ctx.query.get('node')) ? ctx.query.get('node') : nodes[0];
  let ifaces = [];
  let labels = {};
  const banner = h('div');
  const nodeSel = nodes.length > 1 ? h('select', { class: 'input', style: { width: 'auto' } }, nodes.map((n) => h('option', { value: n, selected: n === node }, n))) : null;
  if (nodeSel) nodeSel.addEventListener('change', () => { node = nodeSel.value; ctx.setQuery({ node }); load(); });

  const table = createTable({
    rowKey: (i) => i.iface, defaultSort: { key: 'iface', dir: 'asc' },
    toolbar: nodeSel ? h('div', { class: 'flex' }, h('span', { class: 'small muted' }, 'Host'), nodeSel) : null,
    columns: [
      { key: 'label', title: 'Netzwerkname', sort: (i) => labels[node]?.[i.iface] || i.iface, render: (i) => labels[node]?.[i.iface] ? h('div', null, h('div', { class: 'cell-main' }, labels[node][i.iface]), h('div', { class: 'cell-sub mono' }, i.iface)) : h('span', { class: 'muted small' }, 'Nicht benannt') },
      { key: 'iface', title: 'Name', sort: true, render: (i) => h('div', null, h('div', { class: 'cell-main mono' }, i.iface), i.altnames ? h('div', { class: 'cell-sub' }, [].concat(i.altnames).join(', ')) : null) },
      { key: 'type', title: 'Typ', sort: true, render: (i) => IF_TYPES[i.type] || i.type },
      { key: 'active', title: 'Status', render: (i) => (Number(i.active) ? statusEl('Aktiv', 'ok') : statusEl('Inaktiv', 'off')) },
      { key: 'autostart', title: 'Autostart', render: (i) => (Number(i.autostart) ? 'ja' : 'nein') },
      { key: 'ports', title: 'Ports / Mitglieder', render: (i) => h('span', { class: 'mono small' }, i.bridge_ports || i.slaves || i['vlan-raw-device'] || '') },
      { key: 'cidr', title: 'IPv4', render: (i) => h('span', { class: 'mono small' }, i.cidr || '') },
      { key: 'gateway', title: 'Gateway', render: (i) => h('span', { class: 'mono small' }, i.gateway || '') },
      { key: 'cidr6', title: 'IPv6', render: (i) => h('span', { class: 'mono small' }, i.cidr6 || '') },
      {
        key: 'flags', title: '', render: (i) => h('span', { class: 'tags' },
          Number(i.bridge_vlan_aware) ? badge('VLAN-fähig') : null,
          i.pending ? badge('geändert', 'warning') : null),
      },
      { key: 'comments', title: 'Kommentar', render: (i) => h('span', { class: 'small' }, String(i.comments || '').trim()) },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (i) => (['bridge', 'bond', 'vlan', 'eth'].includes(i.type) ? menuButton('Aktionen', [
          { label: labels[node]?.[i.iface] ? 'Netzwerk umbenennen' : 'Netzwerk benennen', icon: 'edit', onClick: () => renameNetwork(i) },
          'sep',
          { label: 'Bearbeiten', icon: 'edit', onClick: () => edit(i) },
          i.type !== 'eth' ? 'sep' : null,
          i.type !== 'eth' ? { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(i) } : null,
        ].filter(Boolean), { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }) : ''),
      },
    ],
  });

  async function renameNetwork(i) {
    const r = await formDialog({
      title: 'Netzwerk benennen', icon: 'network', submitText: 'Speichern',
      intro: `Der Anzeigename gilt für ${node} und wird bei der Instanzerstellung als Auswahl angezeigt.`,
      fields: [{ name: 'name', label: 'Anzeigename', value: labels[node]?.[i.iface] || '', placeholder: 'z. B. Produktion', required: true, pattern: /^.{1,80}$/, patternMsg: '1 bis 80 Zeichen' }],
      onSubmit: async (v) => {
        const next = { ...labels, [node]: { ...(labels[node] || {}), [i.iface]: v.name.trim() } };
        const saved = await cloud.put('/cloud/network-labels', { labels: next });
        labels = saved || next;
        table.setRows(ifaces);
        toastOk('Netzwerkname gespeichert');
      },
    });
    return r;
  }

  async function load() {
    try {
      labels = await cloud.get('/cloud/network-labels').catch(() => ({})) || {};
      const res = await api.get(`/nodes/${enc(node)}/network`, null, { full: true });
      ifaces = res.data || [];
      table.setRows(ifaces);
      if (res.changes) {
        mount(banner, h('div', { class: 'mb-16' }, alertBox('warning',
          h('div', null,
            h('div', null, 'Es gibt ausstehende Netzwerkänderungen. Sie werden erst nach „Anwenden“ aktiv.'),
            h('pre', { class: 'code-block mt-8', style: { maxHeight: '260px', overflow: 'auto' } }, res.changes)),
          'Ausstehende Änderungen',
          [btn('Änderungen anwenden', { kind: 'primary', size: 'sm', icon: 'check', onClick: apply }), btn('Verwerfen', { size: 'sm', onClick: revert })])));
      } else banner.replaceChildren();
    } catch (e) { table.setError(e); }
  }

  async function create(type) {
    const r = await formDialog({
      title: `${IF_TYPES[type]} erstellen`, icon: 'network', size: 'lg', submitText: 'Erstellen',
      intro: type === 'bridge' ? 'Eine Bridge ist ein virtueller Switch, an den Instanzen angeschlossen werden. Mit Bridge-Port wird das Netz nach außen verbunden, ohne Port entsteht ein internes Netz.' : null,
      fields: ifaceFields(type, {}, ifaces),
      onSubmit: (v) => api.post(`/nodes/${enc(node)}/network`, ifaceParams(type, v)),
    });
    if (r) { toastOk('Interface angelegt', 'Wird nach „Änderungen anwenden“ aktiv.'); load(); }
  }

  async function edit(i) {
    const r = await formDialog({
      title: `${i.iface} bearbeiten`, icon: 'network', size: 'lg',
      fields: ifaceFields(i.type, i, ifaces),
      onSubmit: (v) => api.put(`/nodes/${enc(node)}/network/${enc(i.iface)}`, ifaceParams(i.type, v, i)),
    });
    if (r) { toastOk('Gespeichert', 'Wird nach „Änderungen anwenden“ aktiv.'); load(); }
  }

  async function remove(i) {
    const ok = await confirmDialog({ title: `${i.iface} löschen?`, message: 'Das Interface wird zum Löschen vorgemerkt. Instanzen, die diese Bridge nutzen, verlieren nach dem Anwenden ihre Netzwerkverbindung.', confirmText: 'Löschen', danger: true });
    if (!ok) return;
    await api.del(`/nodes/${enc(node)}/network/${enc(i.iface)}`);
    toastOk('Zum Löschen vorgemerkt');
    load();
  }

  async function apply() {
    const ok = await confirmDialog({
      title: 'Netzwerkänderungen anwenden?', danger: true, confirmText: 'Anwenden',
      message: 'Die Konfiguration wird mit ifreload neu geladen. Fehlerhafte Einstellungen am Management-Interface können die Verbindung zu diesem Host unterbrechen – prüfen Sie die Änderungen sorgfältig.',
    });
    if (!ok) return;
    const upid = await api.put(`/nodes/${enc(node)}/network`);
    await trackTask(upid, { title: 'Netzwerk anwenden' }).catch(() => {});
    load();
  }

  async function revert() {
    const ok = await confirmDialog({ title: 'Änderungen verwerfen?', message: 'Alle ausstehenden Netzwerkänderungen werden verworfen.', confirmText: 'Verwerfen', danger: true });
    if (!ok) return;
    await api.del(`/nodes/${enc(node)}/network`);
    toastOk('Änderungen verworfen');
    load();
  }

  mount(el, banner, card({
    title: 'Host-Netzwerk', subtitle: 'Bridges, Bonds und VLAN-Interfaces des Hosts',
    actions: [
      btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load }),
      menuButton('Erstellen', [
        { label: 'Linux Bridge', icon: 'network', onClick: () => create('bridge') },
        { label: 'Bond', icon: 'link', onClick: () => create('bond') },
        { label: 'VLAN', icon: 'tag', onClick: () => create('vlan') },
      ], { kind: 'primary', icon: 'plus', size: 'sm' }),
    ],
    body: table.el, flush: true,
  }));
  load();
}

/* ------------------------------------------------------------------------
   SDN
   ------------------------------------------------------------------------ */
const ZONE_TYPES = { simple: 'Simple (isoliert, mit SNAT/DHCP)', vlan: 'VLAN', qinq: 'QinQ', vxlan: 'VXLAN', evpn: 'EVPN', faucet: 'Faucet' };
const ID_RE = /^[a-zA-Z][a-zA-Z0-9]*[a-zA-Z0-9]$/;

function stateBadge(x) {
  if (!x.state) return null;
  return badge({ new: 'neu', changed: 'geändert', deleted: 'wird gelöscht' }[x.state] || x.state, x.state === 'deleted' ? 'danger' : 'warning');
}

function sdnView(el) {
  let zones = [];
  let vnets = [];
  let pending = false;
  const banner = h('div');
  const vnetHost = h('div');

  const zoneTable = createTable({
    rowKey: (z) => z.zone, footer: false,
    empty: () => emptyState({ icon: 'globe', title: 'Keine Zonen', text: 'Zonen definieren, wie virtuelle Netze umgesetzt werden – z. B. „Simple“ für isolierte Netze mit NAT, oder „VLAN“ auf einer bestehenden Bridge.' }),
    columns: [
      { key: 'zone', title: 'Zone', render: (z) => h('div', null, h('div', { class: 'cell-main' }, z.zone, ' ', stateBadge(z)), h('div', { class: 'cell-sub' }, ZONE_TYPES[z.type] || z.type)) },
      { key: 'bridge', title: 'Bridge / Peers', render: (z) => h('span', { class: 'small mono' }, z.bridge || z.peers || '') },
      { key: 'dhcp', title: 'DHCP', render: (z) => (z.dhcp ? badge('dnsmasq') : '') },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (z) => menuButton('Aktionen', [
          { label: 'Bearbeiten', icon: 'edit', onClick: () => zoneDialog(z) },
          'sep',
          { label: 'Löschen', icon: 'trash', danger: true, onClick: async () => { if (await confirmDialog({ title: `Zone ${z.zone} löschen?`, confirmText: 'Löschen', danger: true, message: 'Die Zone darf keine VNets mehr enthalten.' })) { await api.del(`/cluster/sdn/zones/${enc(z.zone)}`); load(); } } },
        ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
  });

  const vnetTable = createTable({
    rowKey: (v) => v.vnet,
    empty: () => emptyState({ icon: 'network', title: 'Keine VNets', text: 'VNets sind die virtuellen Netze, an die Instanzen angeschlossen werden. Legen Sie zuerst eine Zone an.' }),
    columns: [
      { key: 'vnet', title: 'VNet', render: (v) => h('div', null, h('div', { class: 'cell-main mono' }, v.vnet, ' ', stateBadge(v)), v.alias ? h('div', { class: 'cell-sub' }, v.alias) : null) },
      { key: 'zone', title: 'Zone' },
      { key: 'tag', title: 'Tag / VNI', render: (v) => v.tag || '' },
      { key: 'subnets', title: 'Subnetze', render: (v) => h('div', { class: 'flex-col' }, (v._subnets || []).map((s) => h('span', { class: 'mono small' }, s.cidr, s.gateway ? h('span', { class: 'faint' }, ` · GW ${s.gateway}`) : null, Number(s.snat) ? h('span', { class: 'faint' }, ' · SNAT') : null, s['dhcp-range'] ? h('span', { class: 'faint' }, ' · DHCP') : null))) },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (v) => h('div', { class: 'row-actions' },
          btn('Subnetz', { size: 'sm', icon: 'plus', onClick: () => subnetDialog(v) }),
          menuButton('Aktionen', [
            { label: 'Bearbeiten', icon: 'edit', onClick: () => vnetDialog(v) },
            ...(v._subnets || []).map((s) => ({ label: `Subnetz ${s.cidr} bearbeiten`, icon: 'edit', onClick: () => subnetDialog(v, s) })),
            ...(v._subnets || []).map((s) => ({ label: `Subnetz ${s.cidr} löschen`, icon: 'trash', danger: true, onClick: async () => { if (await confirmDialog({ title: `Subnetz ${s.cidr} löschen?`, confirmText: 'Löschen', danger: true, message: 'Das Subnetz wird entfernt.' })) { await api.del(`/cluster/sdn/vnets/${enc(v.vnet)}/subnets/${enc(s.subnet)}`); load(); } } })),
            'sep',
            { label: 'VNet löschen', icon: 'trash', danger: true, onClick: async () => { if (await confirmDialog({ title: `VNet ${v.vnet} löschen?`, confirmText: 'Löschen', danger: true, message: 'Subnetze müssen zuvor entfernt werden. Instanzen dürfen das VNet nicht mehr verwenden.' })) { await api.del(`/cluster/sdn/vnets/${enc(v.vnet)}`); load(); } } },
          ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' })),
      },
    ],
  });

  async function zoneDialog(z) {
    const nodes = await onlineNodes();
    const bridges = await api.get(`/nodes/${enc(nodes[0])}/network`, { type: 'any_bridge' }).catch(() => []);
    const r = await formDialog({
      title: z ? `Zone ${z.zone} bearbeiten` : 'Zone erstellen', icon: 'globe', size: 'lg', submitText: z ? 'Speichern' : 'Erstellen',
      fields: [
        z ? null : { name: 'zone', label: 'ID', required: true, pattern: ID_RE, patternMsg: 'Buchstaben und Ziffern, max. 8 Zeichen', validate: (v) => (v.length > 8 ? 'Maximal 8 Zeichen' : null), half: true },
        z ? null : { name: 'type', label: 'Typ', type: 'select', options: Object.entries(ZONE_TYPES).filter(([k]) => ['simple', 'vlan', 'qinq', 'vxlan'].includes(k)), value: 'simple', half: true },
        { name: 'bridge', label: 'Bridge', type: 'select', options: sortBy(bridges || [], (b) => b.iface).map((b) => [b.iface, b.iface]), value: z ? z.bridge : '', required: true, showIf: (v) => ['vlan', 'qinq'].includes(z ? z.type : v.type) },
        { name: 'tag', label: 'Service-VLAN', type: 'number', min: 2, max: 4094, value: z ? z.tag : '', required: true, showIf: (v) => (z ? z.type : v.type) === 'qinq' },
        { name: 'peers', label: 'Peers', value: z ? z.peers : '', required: true, placeholder: 'IP-Adressen aller Hosts, kommagetrennt', showIf: (v) => (z ? z.type : v.type) === 'vxlan' },
        { name: 'mtu', label: 'MTU', type: 'number', min: 68, max: 65535, optional: true, value: z ? z.mtu || '' : '', half: true },
        { name: 'dhcp', type: 'checkbox', label: 'Automatisches DHCP (dnsmasq)', value: z ? z.dhcp === 'dnsmasq' : false, showIf: (v) => (z ? z.type : v.type) === 'simple', help: 'Erfordert das Paket „dnsmasq“ auf allen Hosts. DHCP-Bereiche werden am Subnetz festgelegt.' },
        { name: 'nodes', label: 'Hosts', type: 'multiselect', options: nodes.map((n) => [n, n]), value: z && z.nodes ? z.nodes.split(',') : [], optional: true, help: 'Leer = alle Hosts', height: '110px' },
      ].filter(Boolean),
      onSubmit: (v) => {
        const type = z ? z.type : v.type;
        const p = {};
        if (!z) { p.zone = v.zone; p.type = type; p.ipam = 'pve'; }
        if (['vlan', 'qinq'].includes(type)) p.bridge = v.bridge;
        if (type === 'qinq') p.tag = v.tag;
        if (type === 'vxlan') p.peers = v.peers;
        if (v.mtu) p.mtu = v.mtu;
        if (type === 'simple') { if (v.dhcp) p.dhcp = 'dnsmasq'; else if (z && z.dhcp) p.delete = 'dhcp'; }
        if (v.nodes && v.nodes.length) p.nodes = v.nodes.join(',');
        return z ? api.put(`/cluster/sdn/zones/${enc(z.zone)}`, p) : api.post('/cluster/sdn/zones', p);
      },
    });
    if (r) { toastOk(z ? 'Zone gespeichert' : 'Zone erstellt'); load(); }
  }

  async function vnetDialog(v0) {
    const r = await formDialog({
      title: v0 ? `VNet ${v0.vnet} bearbeiten` : 'VNet erstellen', icon: 'network', submitText: v0 ? 'Speichern' : 'Erstellen',
      fields: [
        v0 ? null : { name: 'vnet', label: 'ID', required: true, pattern: ID_RE, patternMsg: 'Buchstaben und Ziffern', validate: (v) => (v.length > 8 ? 'Maximal 8 Zeichen' : null), half: true },
        { name: 'zone', label: 'Zone', type: 'select', required: true, options: zones.map((z) => [z.zone, `${z.zone} (${ZONE_TYPES[z.type] || z.type})`]), value: v0 ? v0.zone : '', half: true },
        { name: 'alias', label: 'Beschreibung', optional: true, value: v0 ? v0.alias || '' : '' },
        { name: 'tag', label: 'Tag (VLAN-ID / VNI)', type: 'number', min: 1, max: 16777215, optional: true, value: v0 ? v0.tag || '' : '', half: true, help: 'Erforderlich für VLAN-, QinQ- und VXLAN-Zonen' },
        { name: 'vlanaware', type: 'checkbox', label: 'VLAN-fähig', value: v0 ? !!Number(v0.vlanaware) : false },
      ].filter(Boolean),
      onSubmit: (v) => {
        const p = { zone: v.zone };
        if (!v0) p.vnet = v.vnet;
        const del = [];
        if (v.alias) p.alias = v.alias; else if (v0 && v0.alias) del.push('alias');
        if (v.tag) p.tag = v.tag; else if (v0 && v0.tag) del.push('tag');
        if (v.vlanaware) p.vlanaware = 1; else if (v0 && v0.vlanaware) del.push('vlanaware');
        if (v0 && del.length) p.delete = del.join(',');
        return v0 ? api.put(`/cluster/sdn/vnets/${enc(v0.vnet)}`, p) : api.post('/cluster/sdn/vnets', p);
      },
    });
    if (r) { toastOk(v0 ? 'VNet gespeichert' : 'VNet erstellt'); load(); }
  }

  async function subnetDialog(vnet, s) {
    const range = s && s['dhcp-range'] ? [].concat(s['dhcp-range'])[0] : null;
    const rng = range ? (typeof range === 'string' ? Object.fromEntries(range.split(',').map((x) => x.split('='))) : range) : {};
    const r = await formDialog({
      title: s ? `Subnetz ${s.cidr} bearbeiten` : `Subnetz für ${vnet.vnet}`, icon: 'network', submitText: s ? 'Speichern' : 'Erstellen',
      fields: [
        s ? null : { name: 'subnet', label: 'Subnetz (CIDR)', required: true, placeholder: '10.0.10.0/24', validate: (v) => (isCidr4(v) || isCidr6(v) ? null : 'Ungültiges CIDR') },
        { name: 'gateway', label: 'Gateway', optional: true, value: s ? s.gateway || '' : '', placeholder: '10.0.10.1', half: true },
        { name: 'snat', type: 'checkbox', label: 'SNAT (Internetzugang über den Host)', value: s ? !!Number(s.snat) : true, half: true },
        { name: 'dhcpStart', label: 'DHCP-Bereich von', optional: true, value: rng['start-address'] || '', placeholder: '10.0.10.100', half: true },
        { name: 'dhcpEnd', label: 'DHCP-Bereich bis', optional: true, value: rng['end-address'] || '', placeholder: '10.0.10.200', half: true },
        { name: 'dnszoneprefix', label: 'DNS-Präfix', optional: true, value: s ? s.dnszoneprefix || '' : '', half: true },
      ].filter(Boolean),
      onSubmit: (v) => {
        const p = { snat: v.snat ? 1 : 0 };
        const del = [];
        if (!s) { p.subnet = v.subnet; p.type = 'subnet'; }
        if (v.gateway) p.gateway = v.gateway; else if (s && s.gateway) del.push('gateway');
        if (v.dhcpStart && v.dhcpEnd) p['dhcp-range'] = `start-address=${v.dhcpStart},end-address=${v.dhcpEnd}`; else if (s && s['dhcp-range']) del.push('dhcp-range');
        if (v.dnszoneprefix) p.dnszoneprefix = v.dnszoneprefix;
        if (s && del.length) p.delete = del.join(',');
        return s ? api.put(`/cluster/sdn/vnets/${enc(vnet.vnet)}/subnets/${enc(s.subnet)}`, p) : api.post(`/cluster/sdn/vnets/${enc(vnet.vnet)}/subnets`, p);
      },
    });
    if (r) { toastOk('Subnetz gespeichert'); load(); }
  }

  async function apply() {
    const ok = await confirmDialog({ title: 'SDN-Konfiguration anwenden?', message: 'Die SDN-Konfiguration wird auf allen Hosts neu geladen.', confirmText: 'Anwenden' });
    if (!ok) return;
    const upid = await api.put('/cluster/sdn');
    await trackTask(upid, { title: 'SDN anwenden' }).catch(() => {});
    load();
  }

  async function load() {
    try {
      [zones, vnets] = await Promise.all([api.get('/cluster/sdn/zones', { pending: 1 }), api.get('/cluster/sdn/vnets', { pending: 1 })]);
      zones = zones || []; vnets = vnets || [];
      await Promise.all(vnets.map(async (v) => { v._subnets = (await api.get(`/cluster/sdn/vnets/${enc(v.vnet)}/subnets`, { pending: 1 }).catch(() => [])) || []; }));
      zoneTable.setRows(zones);
      vnetTable.setRows(vnets);
      pending = zones.some((z) => z.state) || vnets.some((v) => v.state || (v._subnets || []).some((s) => s.state));
      mount(banner, pending ? h('div', { class: 'mb-16' }, alertBox('warning', 'Die SDN-Konfiguration wurde geändert. Wenden Sie sie an, damit die Netze auf den Hosts verfügbar werden.', 'Nicht angewendet', [btn('Jetzt anwenden', { kind: 'primary', size: 'sm', icon: 'check', onClick: apply })])) : null);
    } catch (e) { zoneTable.setError(e); vnetTable.setError(e); }
  }

  mount(el, banner,
    h('div', { class: 'grid grid-list-detail wide' },
      card({ title: 'Zonen', actions: [btn('Zone', { size: 'sm', icon: 'plus', onClick: () => zoneDialog(null) })], body: zoneTable.el, flush: true }),
      h('div', null, card({
        title: 'Virtuelle Netze (VNets)', subtitle: 'Werden in Instanzen wie Bridges ausgewählt',
        actions: [btn('Anwenden', { size: 'sm', icon: 'check', onClick: apply }), btn('VNet erstellen', { kind: 'primary', size: 'sm', icon: 'plus', onClick: () => { if (!zones.length) { toastOk('Bitte zuerst eine Zone erstellen'); return; } vnetDialog(null); } })],
        body: vnetTable.el, flush: true,
      }), vnetHost)));
  load();
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
export default async function networkPage(ctx) {
  ctx.setTitle('Netzwerke');
  const tab = ctx.query.get('tab') || 'host';
  const nodes = (await onlineNodes()).filter((name) => !scope.node || name === scope.node);
  const body = h('div');
  mount(ctx.el,
    pageHeader({ title: 'Netzwerke', subtitle: 'Bridges und virtuelle Netze, an die Instanzen angeschlossen werden' }),
    tabsNav([
      { id: 'host', label: 'Host-Netzwerk', href: '#/networks' },
      { id: 'sdn', label: 'SDN (virtuelle Netze)', href: '#/networks?tab=sdn' },
    ], tab),
    body);
  if (tab === 'sdn') sdnView(body);
  else if (!nodes.length) mount(body, alertBox('info', 'Kein Host in dieser Auswahl ist online.'));
  else hostView(body, ctx, nodes);
}

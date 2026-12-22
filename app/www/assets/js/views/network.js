// Networks: host interfaces (bridges, bonds, VLANs) and SDN (zones, VNets, subnets)

import {
  h, mount, btn, card, cell2, faint, pageHeader, createTable, menuButton, moreMenu, refreshBtn, formDialog, confirmAction, toast, alertBox, badge, emptyState, tabsNav, statusEl,
} from '../ui.js';
import { api, cloud, context } from '../api.js';
import { hostView as scope, onlineNodes, trackTask } from '../store.js';
import { enc, isCidr4, isCidr6, isIp4, isIp6, parsePropString, updateParams } from '../util.js';

const IF_TYPES = {
  bridge: 'Linux Bridge', bond: 'Bond', eth: 'Netzwerkkarte', vlan: 'VLAN', alias: 'Alias', unknown: 'Unbekannt',
  OVSBridge: 'OVS Bridge', OVSBond: 'OVS Bond', OVSPort: 'OVS Port', OVSIntPort: 'OVS IntPort', fabric: 'Fabric',
};
const BOND_MODES = [['active-backup', 'active-backup (Ausfallsicherheit)'], ['802.3ad', '802.3ad / LACP'], 'balance-rr', 'balance-xor', 'broadcast', 'balance-tlb', 'balance-alb'];
const mono = (text) => h('span', { class: 'mono small' }, text);

/* ------------------------------------------------------------------------
   Host network
   ------------------------------------------------------------------------ */
function ifaceFields(type, cur, ifaces) {
  const phys = ifaces.filter((i) => ['eth', 'bond', 'vlan'].includes(i.type)).map((i) => i.iface);
  const prefix = { bridge: 'vmbr', bond: 'bond' }[type];
  let n = 0;
  while (ifaces.some((i) => i.iface === `${prefix}${n}`)) n++;
  return [
    cur ? null : {
      name: 'iface', label: 'Name', required: true, value: prefix ? `${prefix}${n}` : '', half: true,
      placeholder: type === 'vlan' ? 'z. B. vmbr0.100 oder nic0.20' : '',
      pattern: type === 'bridge' ? /^vmbr\d{1,4}$|^[a-zA-Z][a-zA-Z0-9_]{1,14}$/ : /^[a-zA-Z][a-zA-Z0-9_.-]{1,14}$/,
      patternMsg: type === 'bridge' ? 'z. B. vmbr1' : 'Ungültiger Interface-Name',
    },
    { name: 'autostart', type: 'checkbox', label: 'Beim Systemstart aktivieren', value: !cur || !!Number(cur.autostart), half: !cur },
    ...({
      bridge: [
        { name: 'bridge_ports', label: 'Bridge-Ports', optional: true, placeholder: phys.length ? `z. B. ${phys[0]}` : 'leer = interne Bridge', help: `Physische Interfaces, durch Leerzeichen getrennt. Verfügbar: ${phys.join(', ') || '–'}. Leer lassen für ein internes Netz ohne Uplink.` },
        { name: 'bridge_vlan_aware', type: 'checkbox', label: 'VLAN-fähig (VLAN-Tags an Netzwerkkarten erlauben)' },
      ],
      bond: [
        { name: 'slaves', label: 'Mitglieder', required: true, placeholder: 'z. B. nic1 nic2', help: 'Physische Interfaces, durch Leerzeichen getrennt' },
        { name: 'bond_mode', label: 'Modus', type: 'select', options: BOND_MODES, value: 'active-backup', half: true },
        { name: 'bond_xmit_hash_policy', label: 'Hash-Richtlinie', type: 'select', empty: 'Standard', options: ['layer2', 'layer2+3', 'layer3+4'], half: true, showIf: (v) => ['802.3ad', 'balance-xor'].includes(v.bond_mode) },
      ],
      vlan: [
        { name: 'vlan-raw-device', label: 'Basis-Interface', optional: true, half: true, help: 'Nur nötig, wenn der Name nicht „interface.vlan“ lautet' },
        { name: 'vlan-id', label: 'VLAN-ID', type: 'number', min: 1, max: 4094, optional: true, half: true },
      ],
    }[type] || []),
    { type: 'section', label: 'Adressen' },
    { name: 'cidr', label: 'IPv4/CIDR', optional: true, placeholder: '10.10.10.1/24', half: true, validate: (v) => (isCidr4(v) ? null : 'Format: 10.10.10.1/24') },
    { name: 'gateway', label: 'Gateway', optional: true, half: true, validate: (v) => (isIp4(v) ? null : 'Ungültige IPv4-Adresse'), help: 'Nur ein Interface darf ein Standard-Gateway haben.' },
    { name: 'cidr6', label: 'IPv6/CIDR', optional: true, half: true, validate: (v) => (isCidr6(v) ? null : 'Ungültiges IPv6-CIDR') },
    { name: 'gateway6', label: 'IPv6-Gateway', optional: true, half: true, validate: (v) => (isIp6(v) ? null : 'Ungültige IPv6-Adresse') },
    { name: 'mtu', label: 'MTU', type: 'number', min: 1280, max: 65520, optional: true, half: true },
    { name: 'comments', label: 'Kommentar', optional: true, half: true },
  ];
}

function hostNetwork(el, ctx, nodes) {
  let node = nodes.includes(ctx.query.get('node')) ? ctx.query.get('node') : nodes[0];
  let ifaces = [];
  let labels = {};
  const labelOf = (i) => labels[node]?.[i.iface];
  const banner = h('div');
  const nodeSel = h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Host', value: node, onchange: () => { node = nodeSel.value; ctx.setQuery({ node }); load(); } },
    nodes.map((n) => h('option', { value: n }, n)));

  const table = createTable({
    rowKey: (i) => i.iface, defaultSort: { key: 'iface', dir: 'asc' },
    toolbar: nodes.length > 1 ? h('div', { class: 'flex' }, h('span', { class: 'small muted' }, 'Host'), nodeSel) : null,
    columns: [
      { key: 'label', title: 'Netzwerkname', sort: (i) => labelOf(i) || i.iface, render: (i) => (labelOf(i) ? cell2(labelOf(i), mono(i.iface)) : h('span', { class: 'muted small' }, 'Nicht benannt')) },
      { key: 'iface', title: 'Name', sort: true, render: (i) => cell2(h('span', { class: 'mono' }, i.iface), [].concat(i.altnames || []).join(', ')) },
      { key: 'type', title: 'Typ', sort: true, render: (i) => IF_TYPES[i.type] || i.type },
      { key: 'active', title: 'Status', render: (i) => (Number(i.active) ? statusEl('Aktiv', 'ok') : statusEl('Inaktiv', 'off')) },
      { key: 'autostart', title: 'Autostart', render: (i) => (Number(i.autostart) ? 'ja' : 'nein') },
      { key: 'ports', title: 'Ports / Mitglieder', render: (i) => mono(i.bridge_ports || i.slaves || i['vlan-raw-device'] || '') },
      { key: 'cidr', title: 'IPv4', render: (i) => mono(i.cidr) },
      { key: 'gateway', title: 'Gateway', render: (i) => mono(i.gateway) },
      { key: 'cidr6', title: 'IPv6', render: (i) => mono(i.cidr6) },
      { key: 'flags', title: '', render: (i) => h('span', { class: 'tags' }, Number(i.bridge_vlan_aware) ? badge('VLAN-fähig') : null, i.pending ? badge('geändert', 'warning') : null) },
      { key: 'comments', title: 'Kommentar', render: (i) => h('span', { class: 'small' }, i.comments?.trim()) },
    ],
    rowActions: (i) => (['bridge', 'bond', 'vlan', 'eth'].includes(i.type) ? moreMenu([
      { label: labelOf(i) ? 'Netzwerk umbenennen' : 'Netzwerk benennen', icon: 'edit', onClick: () => renameNetwork(i) },
      'sep',
      { label: 'Bearbeiten', icon: 'edit', onClick: () => edit(i) },
      ...(i.type === 'eth' ? [] : ['sep', { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(i) }]),
    ]) : null),
  });

  const renameNetwork = (i) => formDialog({
    title: 'Netzwerk benennen', icon: 'network', done: 'Netzwerkname gespeichert',
    intro: `Der Anzeigename gilt für ${node} und wird bei der Instanzerstellung als Auswahl angezeigt.`,
    fields: [{ name: 'name', label: 'Anzeigename', value: labelOf(i), placeholder: 'z. B. Produktion', optional: true, pattern: /^.{1,80}$/, patternMsg: 'Höchstens 80 Zeichen', help: 'Leer lassen, um den Namen zu entfernen.' }],
    onSubmit: async (v) => {
      labels = await cloud.put('/cloud/network-labels', { labels: { ...labels, [node]: { ...labels[node], [i.iface]: v.name || undefined } } });
      table.rerender();
    },
  });

  async function load() {
    const loading = node;
    await table.load(async () => {
      const [names, res] = await Promise.all([cloud.get('/cloud/network-labels').catch(() => null), api.get(`/nodes/${enc(loading)}/network`, null, { full: true })]);
      if (loading !== node) return ifaces; // another host was selected meanwhile
      labels = names || {};
      ifaces = res.data || [];
      mount(banner, res.changes ? h('div', { class: 'mb-16' }, alertBox('warning',
        h('div', null,
          h('div', null, 'Es gibt ausstehende Netzwerkänderungen. Sie werden erst nach „Anwenden“ aktiv.'),
          h('pre', { class: 'code-block mt-8', style: { maxHeight: '260px', overflow: 'auto' } }, res.changes)),
        'Ausstehende Änderungen',
        [btn('Änderungen anwenden', { kind: 'primary', size: 'sm', icon: 'check', onClick: apply }), btn('Verwerfen', { size: 'sm', onClick: revert })])) : null);
      return ifaces;
    });
  }

  /** Creates an interface or changes `cur`; it becomes active with "apply". */
  async function ifaceDialog(type, cur) {
    const base = `/nodes/${enc(node)}/network`;
    if (await formDialog({
      title: cur ? `${cur.iface} bearbeiten` : `${IF_TYPES[type]} erstellen`, icon: 'network', size: 'lg', submitText: cur ? 'Speichern' : 'Erstellen',
      intro: type === 'bridge' && !cur ? 'Eine Bridge ist ein virtueller Switch, an den Instanzen angeschlossen werden. Mit Bridge-Port wird das Netz nach außen verbunden, ohne Port entsteht ein internes Netz.' : null,
      fields: ifaceFields(type, cur, ifaces), values: cur && { ...cur, comments: cur.comments?.trim() },
      onSubmit: (v) => {
        const p = { type, ...updateParams(type === 'bond' ? { bond_xmit_hash_policy: '', ...v } : v, cur) };
        return cur ? api.put(`${base}/${enc(cur.iface)}`, p) : api.post(base, p);
      },
      done: [cur ? 'Gespeichert' : 'Interface angelegt', 'Wird nach „Änderungen anwenden“ aktiv.'],
    })) load();
  }
  const create = (type) => ifaceDialog(type);
  const edit = (i) => ifaceDialog(i.type, i);

  async function remove(i) {
    if (await confirmAction({
      title: `${i.iface} löschen?`, message: 'Das Interface wird zum Löschen vorgemerkt. Instanzen, die diese Bridge nutzen, verlieren nach dem Anwenden ihre Netzwerkverbindung.', done: 'Zum Löschen vorgemerkt',
    }, () => api.del(`/nodes/${enc(node)}/network/${enc(i.iface)}`))) load();
  }

  async function apply() {
    if (await confirmAction({
      title: 'Netzwerkänderungen anwenden?', confirmText: 'Anwenden',
      message: 'Die Konfiguration wird mit ifreload neu geladen. Fehlerhafte Einstellungen am Management-Interface können die Verbindung zu diesem Host unterbrechen – prüfen Sie die Änderungen sorgfältig.',
    }, async () => trackTask(await api.put(`/nodes/${enc(node)}/network`), { title: 'Netzwerk anwenden' }))) load();
  }

  async function revert() {
    if (await confirmAction({ title: 'Änderungen verwerfen?', message: 'Alle ausstehenden Netzwerkänderungen werden verworfen.', confirmText: 'Verwerfen', done: 'Änderungen verworfen' },
      () => api.del(`/nodes/${enc(node)}/network`))) load();
  }

  mount(el, banner, card({
    title: 'Host-Netzwerk', subtitle: 'Bridges, Bonds und VLAN-Interfaces des Hosts',
    actions: [
      refreshBtn(load),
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
const NEW_ZONES = ['simple', 'vlan', 'qinq', 'vxlan'];
const idField = { label: 'ID', required: true, pattern: /^[a-zA-Z][a-zA-Z0-9]{1,7}$/, patternMsg: '2–8 Buchstaben und Ziffern, beginnt mit einem Buchstaben', half: true };

function stateBadge(x) {
  if (!x.state) return null;
  return badge({ new: 'neu', changed: 'geändert', deleted: 'wird gelöscht' }[x.state] || x.state, x.state === 'deleted' ? 'danger' : 'warning');
}

/** Objects of a SDN list with the values that are not applied yet: Proxmox VE lists them under "pending". */
const sdnList = async (path) => ((await api.get(`/cluster/sdn/${path}`, { pending: 1 })) || [])
  .map(({ pending, ...x }) => ({ ...x, ...Object.fromEntries(Object.entries(pending || {}).map(([k, v]) => [k, v === 'deleted' ? undefined : v])) }));

function sdnView(el) {
  let zones = [];
  const banner = h('div');
  const vnetUrl = (v, sub) => `/cluster/sdn/vnets/${enc(v.vnet)}${sub ? `/subnets/${enc(sub.subnet)}` : ''}`;
  const remove = async (path, title, message) => { if (await confirmAction({ title, message }, () => api.del(path))) await load(); };

  const zoneTable = createTable({
    rowKey: (z) => z.zone, footer: false,
    empty: () => emptyState({ icon: 'globe', title: 'Keine Zonen', text: 'Zonen definieren, wie virtuelle Netze umgesetzt werden – z. B. „Simple“ für isolierte Netze mit NAT, oder „VLAN“ auf einer bestehenden Bridge.' }),
    columns: [
      { key: 'zone', title: 'Zone', render: (z) => cell2([z.zone, ' ', stateBadge(z)], ZONE_TYPES[z.type] || z.type) },
      { key: 'bridge', title: 'Bridge / Peers', render: (z) => mono(z.bridge || z.peers) },
      { key: 'dhcp', title: 'DHCP', render: (z) => (z.dhcp ? badge('dnsmasq') : '') },
    ],
    rowActions: (z) => moreMenu([
      { label: 'Bearbeiten', icon: 'edit', onClick: () => zoneDialog(z) },
      'sep',
      { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(`/cluster/sdn/zones/${enc(z.zone)}`, `Zone ${z.zone} löschen?`, 'Die Zone darf keine VNets mehr enthalten.') },
    ]),
  });

  const vnetTable = createTable({
    rowKey: (v) => v.vnet,
    empty: () => emptyState({ icon: 'network', title: 'Keine VNets', text: 'VNets sind die virtuellen Netze, an die Instanzen angeschlossen werden. Legen Sie zuerst eine Zone an.' }),
    columns: [
      { key: 'vnet', title: 'VNet', render: (v) => cell2(h('span', { class: 'mono' }, v.vnet, ' ', stateBadge(v)), v.alias) },
      { key: 'zone', title: 'Zone' },
      { key: 'tag', title: 'Tag / VNI' },
      {
        key: 'subnets', title: 'Subnetze',
        render: (v) => h('div', { class: 'flex-col' }, v.subnets.map((s) => h('span', { class: 'mono small' }, s.cidr,
          faint([s.gateway && `GW ${s.gateway}`, Number(s.snat) && 'SNAT', s['dhcp-range'] && 'DHCP'].filter(Boolean).map((x) => ` · ${x}`).join(''))))),
      },
    ],
    rowActions: (v) => [
      btn('Subnetz', { size: 'sm', icon: 'plus', onClick: () => subnetDialog(v) }),
      moreMenu([
        { label: 'Bearbeiten', icon: 'edit', onClick: () => vnetDialog(v) },
        ...v.subnets.map((s) => ({ label: `Subnetz ${s.cidr} bearbeiten`, icon: 'edit', onClick: () => subnetDialog(v, s) })),
        ...v.subnets.map((s) => ({ label: `Subnetz ${s.cidr} löschen`, icon: 'trash', danger: true, onClick: () => remove(vnetUrl(v, s), `Subnetz ${s.cidr} löschen?`, 'Das Subnetz wird entfernt.') })),
        'sep',
        { label: 'VNet löschen', icon: 'trash', danger: true, onClick: () => remove(vnetUrl(v), `VNet ${v.vnet} löschen?`, 'Subnetze müssen zuvor entfernt werden. Instanzen dürfen das VNet nicht mehr verwenden.') },
      ]),
    ],
  });

  async function zoneDialog(z) {
    const nodes = await onlineNodes(context.id);
    const bridges = nodes.length ? await api.get(`/nodes/${enc(nodes[0])}/network`, { type: 'any_bridge' }).catch(() => []) : [];
    const typeOf = (v) => (z || v).type;
    if (await formDialog({
      title: z ? `Zone ${z.zone} bearbeiten` : 'Zone erstellen', icon: 'globe', size: 'lg', submitText: z ? 'Speichern' : 'Erstellen',
      values: z && { ...z, dhcp: z.dhcp === 'dnsmasq' },
      fields: [
        z ? null : { name: 'zone', ...idField },
        z ? null : { name: 'type', label: 'Typ', type: 'select', options: NEW_ZONES.map((t) => [t, ZONE_TYPES[t]]), half: true },
        { name: 'bridge', label: 'Bridge', type: 'select', options: (bridges || []).map((b) => b.iface).sort(), required: true, showIf: (v) => ['vlan', 'qinq'].includes(typeOf(v)) },
        { name: 'tag', label: 'Service-VLAN', type: 'number', min: 2, max: 4094, required: true, showIf: (v) => typeOf(v) === 'qinq' },
        { name: 'peers', label: 'Peers', required: true, placeholder: 'IP-Adressen aller Hosts, kommagetrennt', showIf: (v) => typeOf(v) === 'vxlan' },
        { name: 'mtu', label: 'MTU', type: 'number', min: 68, max: 65535, optional: true, half: true },
        { name: 'dhcp', type: 'checkbox', label: 'Automatisches DHCP (dnsmasq)', showIf: (v) => typeOf(v) === 'simple', help: 'Erfordert das Paket „dnsmasq“ auf allen Hosts. DHCP-Bereiche werden am Subnetz festgelegt.' },
        { name: 'nodes', label: 'Hosts', type: 'multiselect', options: nodes, optional: true, help: 'Leer = alle Hosts', height: '110px' },
      ],
      onSubmit: (v) => {
        const p = updateParams({ ...v, nodes: v.nodes.join(','), dhcp: v.dhcp ? 'dnsmasq' : '' }, z);
        return z ? api.put(`/cluster/sdn/zones/${enc(z.zone)}`, p) : api.post('/cluster/sdn/zones', { ...p, ipam: 'pve' });
      },
      done: z ? 'Zone gespeichert' : 'Zone erstellt',
    })) load();
  }

  async function vnetDialog(cur) {
    if (await formDialog({
      title: cur ? `VNet ${cur.vnet} bearbeiten` : 'VNet erstellen', icon: 'network', submitText: cur ? 'Speichern' : 'Erstellen', values: cur,
      fields: [
        cur ? null : { name: 'vnet', ...idField },
        { name: 'zone', label: 'Zone', type: 'select', required: true, options: zones.map((z) => [z.zone, `${z.zone} (${ZONE_TYPES[z.type] || z.type})`]), half: true },
        { name: 'alias', label: 'Beschreibung', optional: true },
        { name: 'tag', label: 'Tag (VLAN-ID / VNI)', type: 'number', min: 1, max: 16777215, optional: true, half: true, help: 'Erforderlich für VLAN-, QinQ- und VXLAN-Zonen' },
        { name: 'vlanaware', type: 'checkbox', label: 'VLAN-fähig' },
      ],
      onSubmit: (v) => {
        const p = updateParams({ ...v, vlanaware: v.vlanaware || '' }, cur);
        return cur ? api.put(vnetUrl(cur), p) : api.post('/cluster/sdn/vnets', p);
      },
      done: cur ? 'VNet gespeichert' : 'VNet erstellt',
    })) load();
  }

  async function subnetDialog(vnet, s) {
    const range = parsePropString([].concat(s?.['dhcp-range'] || [])[0]);
    const pair = (v, all) => (all.start && all.end ? null : 'Bitte Anfang und Ende angeben');
    if (await formDialog({
      title: s ? `Subnetz ${s.cidr} bearbeiten` : `Subnetz für ${vnet.vnet}`, icon: 'network', submitText: s ? 'Speichern' : 'Erstellen',
      values: { snat: true, ...s, start: range['start-address'], end: range['end-address'] },
      fields: [
        s ? null : { name: 'subnet', label: 'Subnetz (CIDR)', required: true, placeholder: '10.0.10.0/24', validate: (v) => (isCidr4(v) || isCidr6(v) ? null : 'Ungültiges CIDR') },
        { name: 'gateway', label: 'Gateway', optional: true, placeholder: '10.0.10.1', half: true },
        { name: 'snat', type: 'checkbox', label: 'SNAT (Internetzugang über den Host)', half: true },
        { name: 'start', label: 'DHCP-Bereich von', optional: true, placeholder: '10.0.10.100', half: true, validate: pair },
        { name: 'end', label: 'DHCP-Bereich bis', optional: true, placeholder: '10.0.10.200', half: true, validate: pair },
        { name: 'dnszoneprefix', label: 'DNS-Präfix', optional: true, half: true },
      ],
      onSubmit: ({ start, end, ...v }) => {
        const p = updateParams({ ...v, 'dhcp-range': start && `start-address=${start},end-address=${end}` }, s);
        return s ? api.put(vnetUrl(vnet, s), p) : api.post(`${vnetUrl(vnet)}/subnets`, { ...p, type: 'subnet' });
      },
      done: 'Subnetz gespeichert',
    })) load();
  }

  async function apply() {
    if (await confirmAction({ title: 'SDN-Konfiguration anwenden?', message: 'Die SDN-Konfiguration wird auf allen Hosts neu geladen.', confirmText: 'Anwenden', danger: false },
      async () => trackTask(await api.put('/cluster/sdn'), { title: 'SDN anwenden' }))) load();
  }

  async function load() {
    try {
      const [zoneList, vnets] = await Promise.all([sdnList('zones'), sdnList('vnets')]);
      await Promise.all(vnets.map(async (v) => { v.subnets = await sdnList(`vnets/${enc(v.vnet)}/subnets`).catch(() => []); }));
      zones = zoneList;
      zoneTable.setRows(zones);
      vnetTable.setRows(vnets);
      const pending = [...zones, ...vnets, ...vnets.flatMap((v) => v.subnets)].some((x) => x.state);
      mount(banner, pending ? h('div', { class: 'mb-16' }, alertBox('warning', 'Die SDN-Konfiguration wurde geändert. Wenden Sie sie an, damit die Netze auf den Hosts verfügbar werden.', 'Nicht angewendet', [btn('Jetzt anwenden', { kind: 'primary', size: 'sm', icon: 'check', onClick: apply })])) : null);
    } catch (e) { zoneTable.setError(e); vnetTable.setError(e); }
  }

  mount(el, banner,
    h('div', { class: 'grid grid-list-detail wide' },
      card({ title: 'Zonen', actions: [btn('Zone', { size: 'sm', icon: 'plus', onClick: () => zoneDialog() })], body: zoneTable.el, flush: true }),
      card({
        title: 'Virtuelle Netze (VNets)', subtitle: 'Werden in Instanzen wie Bridges ausgewählt',
        actions: [btn('Anwenden', { size: 'sm', icon: 'check', onClick: apply }), btn('VNet erstellen', { kind: 'primary', size: 'sm', icon: 'plus', onClick: () => (zones.length ? vnetDialog() : toast({ kind: 'warning', title: 'Bitte zuerst eine Zone erstellen' })) })],
        body: vnetTable.el, flush: true,
      })));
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
  else hostNetwork(body, ctx, nodes);
}

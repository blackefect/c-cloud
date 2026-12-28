// Networks of instances: named networks of the appliance, network choices of a card, its addresses

import { api, can, cloud, connectionName } from '../api.js';
import { h, mount, btn, alertBox, formDialog } from '../ui.js';
import { debounce, enc, inNet, ipv4Net, isCidr4, isCidr6, isIp4, isIp6, sortBy } from '../util.js';
import { connOpts, connectionOfNode, inventory, myTenant, resources } from '../store.js';
import { extensions } from '../plugins.js';

/* ------------------------------------------------------------------------
   A network choice of a card is "bridge" (untagged; also the name of a VNet) or "bridge/tag"
   ------------------------------------------------------------------------ */
export function splitNetChoice(choice) {
  const [bridge, tag] = String(choice || '').split('/');
  return { bridge, tag };
}

export const netChoice = (bridge, tag) => (bridge && tag ? `${bridge}/${tag}` : (bridge || ''));

const ifaceCache = new Map();
/** All network interfaces of a host (cached for a short time). */
export function hostInterfaces(node) {
  const hit = ifaceCache.get(node);
  if (hit && Date.now() - hit.t < 20000) return hit.p;
  const p = api.get(`/nodes/${enc(node)}/network`).then((l) => l || []).catch(() => []);
  ifaceCache.set(node, { t: Date.now(), p });
  return p;
}

export const isBridge = (i) => !!i && (i.type === 'bridge' || i.type === 'OVSBridge');

/**
 * Linux VLAN interfaces of a host that guests can use, as bridge + tag:
 * vmbr0.21 (raw device vmbr0) and nic0.21 (nic0 is a port of vmbr0) are VLAN 21 on vmbr0.
 * A VLAN interface that is itself the port of a bridge (vmbr21 with port nic0.21) is skipped:
 * there the bridge is the network.
 */
export function linuxVlans(ifaces) {
  const byName = new Map(ifaces.map((i) => [i.iface, i]));
  const bridgeOfPort = new Map();
  for (const i of ifaces.filter(isBridge)) {
    for (const port of String(i.bridge_ports || i.ovs_ports || '').split(/[\s,]+/).filter(Boolean)) bridgeOfPort.set(port, i.iface);
  }
  const out = [];
  for (const i of ifaces) {
    if (i.type !== 'vlan' || bridgeOfPort.has(i.iface)) continue;
    const m = /^(.+)\.(\d{1,4})$/.exec(i.iface);
    const raw = i['vlan-raw-device'] || (m && m[1]);
    const tag = Number(i['vlan-id'] || (m && m[2]));
    if (!raw || !(tag >= 1 && tag <= 4094)) continue;
    const bridge = isBridge(byName.get(raw)) ? raw : bridgeOfPort.get(raw);
    if (!bridge) continue;
    out.push({
      iface: i.iface, bridge, tag, cidr: i.cidr || '', comments: String(i.comments || '').trim(),
      vlanAware: !!Number(byName.get(bridge).bridge_vlan_aware || 0),
    });
  }
  return sortBy(out, (v) => `${v.bridge} ${String(v.tag).padStart(4, '0')}`);
}

const bridgeLabel = (i) => `${i.iface}${i.cidr ? ` – ${i.cidr}` : ''}${i.comments ? ` (${String(i.comments).trim()})` : ''}`;
export const vlanLabel = (v) => `VLAN ${v.tag} – ${bridgeLabel(v)}`;

/* ------------------------------------------------------------------------
   Named networks: { id, name, vlan, places, cidr, gateway, first, last, note }, see networks.py on the server
   ------------------------------------------------------------------------ */
export const namedNets = async () => (await cloud.get('/cloud/networks').catch(() => null)) || [];
export const mayName = () => can('appliance', 'Sys.Modify');

/** Place of a network: "<connection>/<bridge>[@<host>]" or "<connection>/<zone>/<vnet>". */
export function parsePlace(place) {
  const [cid, first, vnet] = place.split('/');
  const [name, node] = vnet ? [vnet] : first.split('@');
  return { cid, name, node, zone: vnet && first };
}

/** The named network of cards on a bridge or VNet; undefined if it has no name. */
export function findNet(nets, cid, node, name, tag) {
  const at = (host) => nets.find((net) => String(net.vlan || '') === String(tag || '') && net.places.some((place) => {
    const p = parsePlace(place);
    return p.cid === cid && p.name === name && p.node === host;
  }));
  return at(node) || at(undefined);
}

/** "Office (VLAN 21)", without a name "vmbr0 · VLAN 21". */
export function netText(nets, node, choice) {
  const { bridge, tag } = splitNetChoice(choice);
  const net = findNet(nets, connectionOfNode(node), node, bridge, tag);
  return net ? `${net.name}${tag ? ` (VLAN ${tag})` : ''}` : `${bridge}${tag ? ` · VLAN ${tag}` : ''}`;
}

const manyHosts = (cid) => (inventory.connections.find((c) => c.id === cid)?.nodes?.length || 0) > 1;

/** Place of a bridge: without ports it leads nowhere and is a network of its own on every host. */
const bridgePlace = (cid, node, i) => `${cid}/${i.iface}${i.type === 'bridge' && !String(i.bridge_ports || '').trim() && manyHosts(cid) ? `@${node}` : ''}`;

export function placeText(place) {
  const { cid, name, node, zone } = parsePlace(place);
  const where = node || (manyHosts(cid) ? `${connectionName(cid)}, alle Hosts` : connectionName(cid));
  return `${name} · ${zone ? `SDN-Zone ${zone} · ` : ''}${where}`;
}

/**
 * Everything cards can be attached to in the connections that answer: { place, vlan, node, name, label, comment, cidr,
 * gateway }; `label`: name of an interface, given before networks had names.
 * One row for a bridge of a cluster, one for each of its Linux VLANs and one for a VNet.
 */
export async function attachments() {
  const nodes = resources.onlineNodes(await resources.load());
  const found = new Map();
  const add = (row) => {
    const key = `${row.place}#${row.vlan || ''}`;
    if (found.has(key)) for (const [k, v] of Object.entries(row)) found.get(key)[k] ||= v; // the first host that knows it
    else found.set(key, row);
  };
  const labels = await cloud.get('/cloud/network-labels').catch(() => ({}));
  await Promise.all([
    ...nodes.map((n) => hostInterfaces(n.node).then((ifaces) => {
      const of = (i, more) => ({ node: n.node, label: labels[n.node]?.[i.iface], comment: String(i.comments || '').trim().split('\n')[0], cidr: ipv4Net(i.cidr), gateway: i.gateway, vlan: null, ...more });
      const bridges = new Map(ifaces.filter(isBridge).map((i) => [i.iface, i]));
      for (const i of bridges.values()) add(of(i, { place: bridgePlace(n.connection, n.node, i), name: i.iface }));
      for (const v of linuxVlans(ifaces)) add(of(ifaces.find((i) => i.iface === v.iface), { place: bridgePlace(n.connection, n.node, bridges.get(v.bridge)), name: v.bridge, vlan: v.tag }));
    })),
    ...[...new Set(nodes.map((n) => n.connection))].map((cid) => api.get('/cluster/sdn/vnets', null, { connection: cid }).then((list) => {
      for (const v of list || []) add({ place: `${cid}/${v.zone}/${v.vnet}`, vlan: null, node: nodes.find((n) => n.connection === cid).node, name: v.vnet, comment: v.alias });
    }).catch(() => {})),
  ]);
  return sortBy([...found.values()], (r) => `${placeText(r.place)} ${String(r.vlan || '').padStart(4, '0')}`);
}

const ipOf = (v) => isIp4(v) || isIp6(v);
/** Creates a named network or changes `net`; `values`: suggested ones. Resolves to the saved network, null if cancelled. */
export async function netDialog(net, values = {}) {
  const init = net || { places: [], ...values };
  const places = new Map([...init.places, ...(await attachments()).map((a) => a.place)].map((p) => [p, placeText(p)]));
  const isVnet = (place) => !!parsePlace(place).zone;
  const inside = (v, all) => (!ipOf(v) ? 'Ungültige IP-Adresse' : inNet(v, all.cidr) ? null : 'Liegt nicht im Subnetz');
  const address = (name, label, opts) => ({ name, label, half: true, optional: true, showIf: (v) => !!v.cidr, validate: inside, ...opts });
  return formDialog({
    title: net ? `Netz „${net.name}“ bearbeiten` : values.places ? 'Netz benennen' : 'Netz anlegen', icon: 'network', size: 'lg', submitText: net || values.places ? 'Speichern' : 'Anlegen', done: 'Netz gespeichert',
    intro: 'Unter diesem Namen wird das Netz beim Erstellen von Instanzen ausgewählt. Das VLAN wird nur hier einmal festgelegt.',
    values: { ...init, vlan: init.vlan ?? '' },
    fields: [
      { name: 'name', label: 'Name', required: true, half: true, placeholder: 'z. B. Büro', pattern: /^.{1,80}$/, patternMsg: 'Höchstens 80 Zeichen' },
      {
        name: 'vlan', label: 'VLAN-ID', type: 'number', min: 1, max: 4094, optional: true, half: true, placeholder: 'ohne VLAN', help: 'Leer lassen für Netze ohne VLAN-Tag und für VNets',
        validate: (v, all) => (v && all.places.some(isVnet) ? 'Bei einem VNet wird das VLAN in der SDN-Konfiguration festgelegt' : null),
      },
      {
        name: 'places', label: 'Verfügbar über', type: 'multiselect', options: sortBy([...places], ([, label]) => label), optional: true, height: '190px', search: places.size > 8,
        emptyText: 'Keine Bridges gefunden', help: 'Bridges und VNets, an denen dieses Netz anliegt. Ohne Auswahl erscheint das Netz nur in der IP-Übersicht.',
      },
      { type: 'section', label: 'Adressen' },
      { name: 'cidr', label: 'Subnetz', optional: true, half: true, placeholder: 'z. B. 10.0.21.0/24', validate: (v) => (isCidr4(v) || isCidr6(v) ? null : 'Format: 10.0.21.0/24'), help: 'Leer: wird aus den Hosts, Firewalls und Instanzen ermittelt' },
      address('gateway', 'Gateway', { placeholder: 'z. B. 10.0.21.1' }),
      address('first', 'Adressen für Instanzen von', { placeholder: 'ganzes Subnetz', help: 'Nur aus diesem Bereich werden freie Adressen vorgeschlagen' }),
      address('last', 'bis', { placeholder: 'ganzes Subnetz' }),
      { name: 'note', label: 'Notiz', type: 'textarea', rows: 2, optional: true },
    ],
    onSubmit: (v) => (net ? cloud.put(`/cloud/networks/${enc(net.id)}`, v) : cloud.post('/cloud/networks', v)),
  });
}

/** Names the network of a choice on `node` or changes it; the subnet the appliance knows is filled in. */
export async function nameChoice(node, choice) {
  const { bridge, tag } = splitNetChoice(choice);
  const cid = connectionOfNode(node);
  const net = findNet(await namedNets(), cid, node, bridge, tag);
  if (net) return netDialog(net);
  const at = (await attachments()).filter((a) => a.name === bridge && a.place.startsWith(`${cid}/`) && [undefined, node].includes(parsePlace(a.place).node));
  const known = await addressInfo(node, choice).catch(() => null);
  const own = at.find((a) => String(a.vlan || '') === String(tag || ''));
  return netDialog(null, {
    name: own?.label || own?.comment, vlan: Number(tag) || null, cidr: known?.cidr, gateway: known?.gateway,
    places: [(at.find((a) => parsePlace(a.place).node) || at[0])?.place || `${cid}/${bridge}`],
  });
}

/**
 * Networks for a card on `node`: named ones first. Members of a tenant get exactly the networks released to their
 * tenant; everyone else gets the bridges, Linux VLANs and VNets Proxmox VE shows them and the named networks on them.
 * `current` (a network choice) is always included.
 */
export async function bridgeOptions(node, current) {
  const cid = connectionOfNode(node);
  const [ifaces, vnets, labels, nets] = await Promise.all([
    hostInterfaces(node), api.get('/cluster/sdn/vnets', null, connOpts(node)).then((l) => l || []).catch(() => []), cloud.get('/cloud/network-labels').catch(() => ({})), namedNets(),
  ]);
  const vlans = linuxVlans(ifaces);
  const known = new Map([
    ...ifaces.filter(isBridge).map((i) => [i.iface, bridgeLabel(i), i.iface]), ...vlans.map((v) => [netChoice(v.bridge, v.tag), vlanLabel(v), v.iface]), ...vnets.map((v) => [v.vnet, `${v.vnet} – SDN ${v.zone}${v.alias ? ` (${v.alias})` : ''}`]),
  ].map(([choice, text, iface]) => [choice, labels?.[node]?.[iface] ? `${labels[node][iface]} · ${text}` : text]));
  const named = [];
  const other = [];
  let usual = null; // the first bridge: preselected, whatever else has a name
  const add = (choice, text) => {
    const { bridge, tag } = splitNetChoice(choice);
    usual ??= choice;
    if (!bridge || [...named, ...other].some(([x]) => x === choice)) return;
    const net = findNet(nets, cid, node, bridge, tag);
    if (net) named.push([choice, `${net.name} – ${[tag && `VLAN ${tag}`, bridge, net.cidr].filter(Boolean).join(' · ')}`]);
    else other.push([choice, known.get(choice) || text || (tag ? `VLAN ${tag} – ${bridge}` : bridge)]);
  };

  const mine = myTenant();
  const own = (list) => (list || []).filter((e) => !cid || e.startsWith(`${cid}/`)).map((e) => e.split('/').slice(1));
  const [released, releasedVnets] = [own(mine?.tenant.bridges), own(mine?.tenant.vnets)];
  if (released.length + releasedVnets.length) {
    for (const [bridge, tag] of sortBy(released, ([b, t]) => `${t ? 1 : 0} ${b} ${(t || '').padStart(4, '0')}`)) add(netChoice(bridge, tag));
    for (const [zone, vnet] of releasedVnets) add(vnet, `${vnet} – SDN ${zone}`);
  } else {
    for (const choice of known.keys()) add(choice);
    for (const net of nets) {
      for (const place of net.places.map(parsePlace)) {
        if (place.cid === cid && (!place.node || place.node === node) && (known.has(place.name) || !ifaces.length)) add(netChoice(place.name, net.vlan));
      }
    }
  }
  add(current);
  return sortBy([...sortBy(named, ([, text]) => text.toLowerCase()), ...other], ([choice]) => (choice === usual ? 0 : 1));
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

/* ------------------------------------------------------------------------
   Subnet, gateway and next free address of the selected network
   ------------------------------------------------------------------------ */
/** What is known about a network: { cidr, gateway, free, pools }, with `ip` also { taken, dhcp }. */
async function addressInfo(node, choice, more) {
  const { bridge, tag } = splitNetChoice(choice);
  const [answer] = extensions('freeAddress', { node, bridge, tag, ...more });
  if (answer) return answer;
  // without the plugin „IP-Übersicht“: what was entered for the network or set on the host
  const net = findNet(await namedNets(), connectionOfNode(node), node, bridge, tag);
  const ifaces = await hostInterfaces(node);
  const name = tag ? linuxVlans(ifaces).find((v) => v.bridge === bridge && String(v.tag) === tag)?.iface : bridge;
  const iface = ifaces.find((i) => i.iface === name);
  return net?.cidr ? { cidr: net.cidr, gateway: net.gateway } : { cidr: ipv4Net(iface?.cidr), gateway: iface?.gateway };
}

/** Asks for the addresses of a host before they are needed, because the first answer takes a moment. */
export async function prepareAddresses(node) {
  const [first] = await bridgeOptions(node).catch(() => []);
  if (first) addressInfo(node, first[0]).catch(() => null);
}

const WAITING = 'waiting';
const bare = (ip) => String(ip || '').split('/')[0];

/**
 * Shows subnet, gateway and next free address of a network and fills them into the fields of `ipFields` (suffix `sfx`).
 *   choice()   the selected network; `load(form)` has to be called when it changes
 *   vmid, card instance and number of a card that exists: its own address does not count as taken
 *   propose    a new card: the free address is entered right away if the gateway is known, too
 *   gateway    false: a further card, which needs no second default gateway
 *   fields     false: the form has no address fields; `select`: name of the field with the networks, if it has one
 *   state      kept by the caller if the form is built again; `apply(values)` is told about filled in values
 */
export function addressHelp({ node, vmid, card, sfx = '', choice, propose = false, gateway = true, fields = true, select = 'bridge', state = {}, apply }) {
  const box = h('div');
  let form = null;
  const names = { mode: `v4${sfx}`, ip: `ip${sfx}`, gw: `gw${sfx}` };
  const value = (key) => form?.get(names[key]) || '';
  const set = (values) => {
    const named = Object.fromEntries(Object.entries(values).map(([key, v]) => [names[key] || key, v]));
    for (const [name, v] of Object.entries(named)) form.set(name, v);
    if (apply) apply(named);
  };
  /** Free address and gateway as they are entered; empty without a known one. */
  const proposal = () => {
    const { cidr, free, gateway: gw } = state.info || {};
    return { ip: free && cidr ? `${free}/${cidr.split('/')[1]}` : '', gw: (gateway && gw) || '' };
  };
  const untouched = () => !value('ip') || value('ip') === state.filled?.ip;
  const fill = () => {
    state.filled = proposal();
    set({ mode: 'static', ...state.filled });
    show();
  };

  /** Asks who uses the entered address. */
  const examine = async (ip) => {
    const key = state.choice;
    const found = await addressInfo(node, key, { ip, vmid, card }).catch(() => null);
    if (key !== state.choice || !found) return;
    state.checked = { ip, ...found };
    show();
  };
  const examineLater = debounce(() => { const ip = bare(value('ip')); if (value('mode') === 'static' && isIp4(ip) && state.checked?.ip !== ip && state.filled?.ip !== value('ip')) examine(ip); }, 400);

  /** Problem of the entered address: { text, taken }, null if there is none. */
  const problem = () => {
    const ip = bare(value('ip'));
    if (value('mode') !== 'static' || !isIp4(ip) || !state.info?.cidr) return null;
    if (!inNet(ip, state.info.cidr)) return { text: `${ip} gehört nicht zum Subnetz ${state.info.cidr}.` };
    if (state.checked?.ip !== ip) return null;
    if (state.checked.taken) return { taken: true, text: `${ip} ist schon vergeben an „${state.checked.taken}“.` };
    return state.checked.dhcp ? { text: `${ip} liegt im DHCP-Bereich und kann an ein anderes Gerät vergeben werden.` } : null;
  };

  function show() {
    const { info } = state;
    const change = (text, dialog) => btn(text, { kind: 'link', onClick: async () => {
      const saved = await dialog();
      if (!saved) return;
      if (select) {
        const { bridge, tag } = splitNetChoice(choice());
        const cid = connectionOfNode(node);
        const at = !findNet([saved], cid, node, bridge, tag) && saved.places.map(parsePlace).find((p) => p.cid === cid && (!p.node || p.node === node));
        const selected = at ? netChoice(at.name, saved.vlan) : choice();
        form.setOptions(select, await bridgeOptions(node, selected));
        set({ [select]: selected });
      }
      state.choice = null;
      load(form);
    } });
    const actions = mayName() ? h('div', { class: 'net-links' }, change(info?.cidr ? (state.net ? 'Netz bearbeiten' : 'Netz benennen') : 'Subnetz eintragen', () => nameChoice(node, choice())),
      select ? change('Neues Netz', () => netDialog()) : null) : null;
    if (!choice() || info === null) { mount(box); return; }
    if (!info) { mount(box, h('div', { class: 'net-facts' }, h('span', { class: 'spinner sm' }), h('span', { class: 'small muted' }, `Die nächste freie Adresse wird ermittelt …${state.accepted === WAITING ? ' Klicken Sie erneut auf „Weiter“, um nicht darauf zu warten.' : ''}`))); return; }
    const fact = (label, content) => h('div', null, h('div', { class: 'small muted' }, label), h('div', { class: 'mono' }, content));
    const next = proposal();
    const wrong = fields ? problem() : null;
    mount(box,
      info.cidr ? h('div', { class: 'net-facts' },
        'free' in info ? h('div', { class: 'net-free' }, h('div', { class: 'small muted' }, 'Nächste freie IP-Adresse'), h('div', { class: 'flex gap-12' }, h('b', { class: 'mono' }, info.free || 'keine'),
          fields && next.ip && !(value('mode') === 'static' && value('ip') === next.ip) ? btn('Übernehmen', { size: 'sm', onClick: fill }) : null)) : null,
        fact('Subnetz', info.cidr), fact('Gateway', info.gateway || '–'), info.pools?.length ? fact('DHCP-Bereich', info.pools.map((p) => h('div', null, p.join(' – ')))) : null,
        actions)
        : h('div', { class: 'net-facts' }, h('span', { class: 'small muted' }, 'Das Subnetz ist nicht bekannt, deshalb kann keine freie Adresse vorgeschlagen werden.'), actions),
      wrong ? h('div', { class: 'mt-8' }, alertBox('warning', `${wrong.text}${wrong.taken && state.accepted === value('ip') ? ' Klicken Sie erneut auf „Weiter“, um sie trotzdem zu verwenden.' : ''}`)) : null,
      fields && value('mode') === 'dhcp' && 'free' in info && !info.pools?.length ? h('p', { class: 'small muted mt-8' }, 'In diesem Netz ist kein DHCP-Server bekannt. Ohne ihn erhält die Instanz keine IPv4-Adresse.') : null);
  }

  async function load(f) {
    form = f;
    const key = choice();
    if (!key || key === state.choice) { show(); return; }
    Object.assign(state, { choice: key, info: undefined, checked: null, accepted: null });
    show();
    const { bridge, tag } = splitNetChoice(key);
    const [info, nets] = await Promise.all([addressInfo(node, key, { vmid, card }).catch(() => null), namedNets()]);
    if (state.choice !== key) return;
    if (propose && !box.isConnected) { state.choice = null; return; } // the form was left meanwhile
    Object.assign(state, { info, net: findNet(nets, connectionOfNode(node), node, bridge, tag) });
    const next = proposal();
    const complete = next.ip && (next.gw || !gateway);
    const isStatic = value('mode') === 'static';
    if (fields && untouched() && isStatic && state.before && !complete) {
      set({ mode: state.before, ip: '', gw: '' }); // the proposal of the previous network
      Object.assign(state, { filled: null, before: null });
    } else if (fields && untouched() && (isStatic ? next.ip || state.filled : propose && !state.own && complete)) {
      if (!isStatic) state.before = value('mode');
      fill();
    }
    show();
    examineLater();
  }

  return {
    panel: { type: 'info', content: box },
    load,
    /** The fields of `ipFields` with what the panel needs. */
    watch: (f) => Object.assign(f, {
      v4: { ...f.v4, onChange: (mode, its) => {
        form = its;
        state.own = mode !== 'static'; // stays when another network is selected
        if (mode !== 'static') state.before = null;
        const next = proposal();
        if (mode === 'static' && untouched() && (next.ip || next.gw)) fill();
        show();
      } },
      ip: { ...f.ip, onChange: (_v, its) => { form = its; show(); examineLater(); } },
    }),
    /** true if the free address is not known yet or somebody else uses the entered one; the second time it is accepted. */
    objection: () => {
      const waiting = propose && fields && state.info === undefined && value('mode') === 'dhcp' && !state.own;
      const what = waiting ? WAITING : problem()?.taken && value('ip');
      if (!what || state.accepted === what) return false;
      state.accepted = what;
      show();
      return true;
    },
  };
}

/** Name of the device that uses the address by now, null if it is still free. */
export async function takenBy(node, choice, ip) {
  return (await addressInfo(node, choice, { ip: bare(ip) }).catch(() => null))?.taken || null;
}

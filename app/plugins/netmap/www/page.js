// IP overview: all networks with their address maps, all addresses, one network in detail

import {
  h, mount, btn, iconBtn, menuButton, refreshBtn, card, cell2, faint, badge, createTable, formDialog, alertBox, errorBox, emptyState, stat, switchToggle, tabsNav, pageHeader, kv, copyInline, loading,
} from '/assets/js/ui.js';
import { can, cloud, connectionName } from '/assets/js/api.js';
import { debounce, download, enc, guestUrl, isIp4, isIp6, num, uniq } from '/assets/js/util.js';
import { netDialog } from '/assets/js/views/nets.js';
import { build, capacity, ipText, KINDS, nextFree, usable } from './model.js';
import { addressGrid, legend, miniMap } from './map.js';

const KEEP = 45000;
const modify = () => can('appliance', 'Sys.Modify');
const mono = (text) => h('span', { class: 'mono small' }, text);
const netHref = (net) => `#/netmap/net/${enc(net.key)}`;

/* ------------------------------------------------------------------------
   Data
   ------------------------------------------------------------------------ */
let last = null; // { at, scan }

/** Rows of a scan with links and texts. */
function linked(scan) {
  const guest = (row) => ({
    ...row, href: guestUrl(row.guest),
    detail: [`${row.kind === 'ct' ? 'CT' : 'VM'} ${row.guest.vmid} auf ${row.guest.node}`, row.detail, row.vlan && `VLAN ${row.vlan}`, row.running === false && 'gestoppt'].filter(Boolean).join(' · '),
  });
  return {
    ...scan,
    hosts: scan.hosts.map((row) => (row.guest ? guest(row) : !row.node ? row : { ...row, detail: `Proxmox VE · ${row.detail}`, href: `#/node/${enc(row.node)}` })),
    silent: scan.silent.map((row) => ({ ...row, href: guestUrl(row.guest), cards: row.cards.map(guest) })),
    inner: scan.inner.map((row) => ({ ...row, href: guestUrl(row.guest) })),
  };
}

async function read(fresh) {
  if (fresh || !last || Date.now() - last.at > KEEP) last = { at: Date.now(), scan: linked(await cloud.get('/cloud/netmap', fresh ? { fresh: 1 } : null)) };
  return last.scan;
}

/* Networks inside of Docker hosts are nothing anybody can reach from outside; they are only shown on request. */
const DOCKER = 'pvecloud-netmap-docker';
const showsDocker = () => localStorage.getItem(DOCKER) === '1';
const isDocker = (iface) => /^(docker\d+|docker_gwbridge|br-[0-9a-f]{12})$/.test(iface || '');

/** The data without what belongs to Docker networks; `hidden`: how many there are. */
function visible(data) {
  const hidden = data.nets.filter((net) => net.scope).length + new Set(data.inner.filter((r) => isDocker(r.detail)).map((r) => `${r.id} ${r.detail}`)).size;
  return showsDocker() ? { ...data, hidden } : {
    ...data, hidden, nets: data.nets.filter((net) => !net.scope), entries: data.entries.filter((e) => !e.net.scope), conflicts: data.conflicts.filter((e) => !e.net.scope), inner: data.inner.filter((r) => !isDocker(r.detail)),
  };
}

/** Page that shows the data: `render(data)` fills it at the start, after changes and every minute. */
function dataPage(ctx, el, render) {
  const problem = h('div');
  mount(el, loading('Adressen werden gelesen …'));
  const load = async (fresh) => {
    try {
      const scan = await read(fresh === true);
      if (!ctx.alive) return;
      const data = { ...scan, ...build(scan) };
      mount(problem, data.errors.length ? h('div', { class: 'mb-16' }, alertBox('warning', data.errors.join('\n'), 'Nicht alle Quellen haben geantwortet')) : null);
      render(data);
    } catch (e) {
      if (ctx.alive) mount(problem, h('div', { class: 'mb-16' }, errorBox(e, () => load(true))));
    }
  };
  const edit = async (key) => { if (await noteDialog(key, last?.scan.notes || {})) load(); };
  /** Names a network, changes its details or, without `net`, adds one. */
  const name = async (net) => {
    const { tag } = net?.places[0] || {};
    const values = net && { name: net.names[0], vlan: net.places.length ? tag : net.vlans[0], cidr: net.cidr, gateway: net.gateway, places: uniq(net.places.filter((row) => row.tag === tag).map((row) => row.place)) };
    if (!await netDialog(net?.named[0], values)) return;
    last = null;
    load();
  };
  const add = () => menuButton('Eintragen', [{ label: 'Netz anlegen', icon: 'network', onClick: () => name() }, { label: 'Adresse eintragen', icon: 'edit', onClick: () => edit() }], { icon: 'plus', kind: 'primary' });
  ctx.poll(load, 60000);
  return { problem, load, edit, name, add, refresh: refreshBtn(() => load(true)) };
}

/** Name and note of an address; without `key` for a new entry. */
const noteDialog = (key, notes) => formDialog({
  title: key ? `${key} benennen` : 'Adresse eintragen', icon: 'edit', done: 'Eintrag gespeichert',
  intro: key ? null : 'Für alles, was keine Quelle von selbst meldet: zum Beispiel Drucker, Switches oder Access Points. Solche Adressen werden auch nicht mehr als frei vorgeschlagen.',
  fields: [
    ...(key ? [] : [{ name: 'key', label: 'IP-Adresse', required: true, placeholder: '10.0.0.5', validate: (v) => (isIp4(v) || isIp6(v) ? null : 'z. B. 10.0.0.5') }]),
    { name: 'name', label: 'Name', value: notes[key]?.name, optional: !!key, required: !key, placeholder: 'z. B. Drucker Büro', pattern: /^.{0,80}$/, patternMsg: 'Höchstens 80 Zeichen' },
    { name: 'note', label: 'Notiz', type: 'textarea', rows: 3, value: notes[key]?.note, optional: true, help: key ? 'Beides leer lassen, um den Eintrag zu entfernen.' : null },
  ],
  onSubmit: async (v) => {
    const { key: saved, ...entry } = await cloud.put('/cloud/netmap/notes', { key: key || v.key, name: v.name || '', note: v.note || '' });
    delete notes[saved];
    if (entry.name || entry.note) notes[saved] = entry;
    return true;
  },
});

/* ------------------------------------------------------------------------
   Addresses
   ------------------------------------------------------------------------ */
const order = (e) => `${e.size} ${e.num}`;
/** Names of the devices behind an address. */
const names = (e) => uniq(e.rows.filter((r) => r.kind !== 'gateway').map((r) => r.name).filter(Boolean));

function exportCsv(entries) {
  const cell = (v) => { const s = String(v ?? '').replace(/^(?=[=+\-@\t])/, "'"); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const rows = entries.map((e) => [e.ip, e.net.cidr, e.net.title, names(e).join(', '), KINDS[e.kind], e.mac, e.net.vlans.join(', '), e.details.join(', '), e.note?.note]);
  download('ip-uebersicht.csv', `\ufeff${[['IP-Adresse', 'Netz', 'Netzname', 'Name', 'Art', 'MAC-Adresse', 'VLAN', 'Herkunft', 'Notiz'], ...rows].map((r) => r.map(cell).join(';')).join('\r\n')}\r\n`, 'text/csv');
}

function addressTable({ net, edit, toolbar, empty }) {
  return createTable({
    rowKey: (e) => `${e.net.key} ${e.ip}`, search: true, searchPlaceholder: 'IP, Name, MAC …', defaultSort: { key: 'ip', dir: 'asc' }, toolbar, empty,
    searchExtra: (e) => [e.ip, e.mac, ...names(e), ...e.details, e.note?.name, e.note?.note, KINDS[e.kind], e.net.title].join(' '),
    columns: [
      { key: 'ip', title: 'IP-Adresse', sort: order, render: (e) => copyInline(e.ip) },
      { key: 'name', title: 'Name', sort: (e) => e.name, render: (e) => {
        const others = names(e).slice(1);
        const label = h('span', { class: 'flex nm-name' }, h(e.href ? 'a' : 'span', { href: e.href }, e.name || faint('unbekannt')), e.gateway && e.kind !== 'gateway' ? badge('Gateway') : null, e.conflict ? badge('Doppelt vergeben', 'danger') : null);
        return cell2(label, [others.length ? `auch: ${others.join(', ')}` : null, e.note?.name !== e.name && e.note?.name, e.note?.note].filter(Boolean).join(' · '));
      } },
      { key: 'kind', title: 'Art', sort: (e) => KINDS[e.kind], render: (e) => KINDS[e.kind] },
      net ? null : { key: 'net', title: 'Netz', sort: (e) => e.net.cidr || 'z', render: (e) => (e.net.cidr ? cell2(mono(e.net.cidr), e.net.title, netHref(e.net)) : faint()) },
      { key: 'details', title: 'Herkunft', render: (e) => h('div', { class: 'small nm-origin' }, e.details.map((d) => h('div', null, d))) },
      { key: 'mac', title: 'MAC-Adresse', sort: true, render: (e) => (e.mac ? mono(e.mac) : faint()) },
    ].filter(Boolean),
    rowActions: modify() ? (e) => (e.net.scope ? [] : [iconBtn('Name und Notiz', 'edit', () => edit(e.ip))]) : undefined,
  });
}

const conflictBox = (conflicts) => (conflicts.length ? h('div', { class: 'mb-16' }, alertBox('danger', h('ul', { class: 'nm-list' }, conflicts.slice(0, 10).map((e) => h('li', null,
  h('b', { class: 'mono' }, e.ip), ': ', e.rows.filter((r) => r.kind !== 'gateway').flatMap((r, i) => [i ? ', ' : null, h(r.href ? 'a' : 'span', { href: r.href }, r.name || r.mac), h('span', { class: 'small muted' }, ` (${[r.detail, r.mac].filter(Boolean).join(' · ')})`)]))),
conflicts.length > 10 ? h('li', null, `und ${conflicts.length - 10} weitere`) : null), conflicts.length === 1 ? 'Eine Adresse ist doppelt vergeben' : `${conflicts.length} Adressen sind doppelt vergeben`)) : null);

const usageText = (net) => (net.size === 32 && net.cidr ? `${num(net.entries.length)} von ${num(capacity(net))} vergeben` : `${num(net.entries.length)} ${net.entries.length === 1 ? 'Adresse' : 'Adressen'}`);
/** VLANs, and where a network exists that is there several times. */
const netBadges = (net) => {
  const [cid, node, bridge] = net.segment.split('/');
  return [...net.vlans.map((v) => badge(`VLAN ${v}`)), cid ? badge(bridge ? `nur ${node} · ${bridge}` : `nur ${connectionName(cid)}`) : null];
};

/* ------------------------------------------------------------------------
   All networks
   ------------------------------------------------------------------------ */
const REASONS = {
  off: 'Gestoppt; die Adresse ist nur in der Instanz selbst eingestellt', agent: 'Der Gast-Agent antwortet nicht oder ist nicht aktiviert', cards: 'Keine Netzwerkkarte', config: 'Die Konfiguration ist nicht lesbar', address: 'Die Instanz hat noch keine Adresse',
};
const matches = (term) => (e) => [e.ip, e.mac, ...names(e), e.note?.name, e.note?.note].join(' ').toLowerCase().includes(term);

export async function overviewPage(ctx) {
  ctx.setTitle('IP-Übersicht');
  const tab = ['addresses', 'silent'].includes(ctx.params.tab) ? ctx.params.tab : 'nets';
  const [tabs, stats, body] = [h('div'), h('div', { class: 'grid grid-4 mb-16' }), h('div')];
  let all = null;
  let data = null;
  let kind = '';
  const page = dataPage(ctx, body, (d) => { all = d; render(); });
  const docker = h('div', { class: 'flex small' });
  const dockerSwitch = switchToggle(showsDocker(), (on) => { localStorage.setItem(DOCKER, on ? '1' : '0'); render(); }, { label: 'Docker-Netze anzeigen' });

  const search = h('input', { class: 'input', type: 'search', placeholder: 'IP, Name, MAC, Netz …', 'aria-label': 'Netze filtern', oninput: debounce(() => renderNets(), 150) });
  const nets = h('div', { class: 'flex-col gap-16' });
  const kinds = h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Art', onchange: () => filterKind() });
  const table = addressTable({ edit: page.edit, toolbar: h('div', { class: 'flex flex-wrap gap-12' }, kinds, docker), empty: 'Keine Adressen bekannt.' });
  const filterKind = () => { kind = kinds.value; table.setFilter((e) => !kind || (kind === 'conflict' ? e.conflict : e.kind === kind)); };
  const inner = createTable({
    rowKey: (r) => `${r.id} ${r.ip}`, search: true, defaultSort: { key: 'name', dir: 'asc' },
    columns: [{ key: 'name', title: 'Instanz', sort: true, render: (r) => h('a', { href: r.href }, r.name) }, { key: 'detail', title: 'Schnittstelle', sort: true, render: (r) => mono(r.detail) }, { key: 'ip', title: 'IP-Adresse', sort: true, render: (r) => mono(`${r.ip}${r.bits ? `/${r.bits}` : ''}`) }],
  });
  const silent = createTable({
    rowKey: (r) => r.id, search: true, defaultSort: { key: 'name', dir: 'asc' }, empty: 'Von allen Instanzen ist eine Adresse bekannt.',
    columns: [
      { key: 'name', title: 'Instanz', sort: true, render: (r) => cell2(r.name, `${r.kind === 'ct' ? 'CT' : 'VM'} ${r.guest.vmid} auf ${r.guest.node}`, r.href) },
      { key: 'reason', title: 'Grund', sort: (r) => REASONS[r.reason], render: (r) => REASONS[r.reason] },
      { key: 'macs', title: 'Netzwerkkarten', search: (r) => r.cards.map((c) => c.mac).join(' '), render: (r) => h('div', null, r.cards.map((c) => h('div', { class: 'small' }, mono(c.mac || '–'), ' ', c.net))) },
    ],
  });
  const view = tab === 'nets' ? [h('div', { class: 'nm-bar' }, search, docker, h('div', { class: 'spacer' }), legend()), nets] : [card({ body: (tab === 'addresses' ? table : silent).el, flush: true })];

  function renderNets() {
    if (!data) return;
    const term = search.value.trim().toLowerCase();
    const hit = term ? matches(term) : null;
    const shown = data.nets.filter((net) => !term || [net.cidr, net.title, ...net.names, ...net.where, ...net.vlans.map((v) => `vlan ${v}`)].join(' ').toLowerCase().includes(term) || net.entries.some(hit));
    const [maps, others] = [shown.filter((net) => net.size === 32 && !net.scope), shown.filter((net) => net.size !== 32 || net.scope)];
    const more = createTable({
      rowKey: (net) => net.key, compact: true, defaultSort: { key: 'cidr', dir: 'asc' }, footer: false,
      columns: [
        { key: 'cidr', title: 'Netz', sort: true, render: (net) => h('a', { class: 'mono', href: netHref(net) }, net.cidr || 'ohne') }, { key: 'title', title: 'Name', sort: true, render: (net) => h('span', { class: 'flex nm-name' }, net.title, netBadges(net)) },
        { key: 'where', title: 'Gemeldet von', render: (net) => h('span', { class: 'small' }, net.where.join(', ') || 'Instanzen') }, { key: 'used', title: 'Vergeben', align: 'right', sort: (net) => net.entries.length, render: (net) => num(net.entries.length) },
      ],
    });
    more.setRows(others);
    mount(nets,
      maps.length ? h('div', { class: 'nm-nets' }, maps.map((net) => netCard(net, hit))) : null,
      others.length ? card({ title: 'Weitere Netze', subtitle: others.some((net) => net.scope) ? 'IPv6 und Netze, die nur innerhalb eines Docker-Hosts bestehen' : 'IPv6', body: more.el, flush: true }) : null,
      shown.length ? null : card({ body: term ? emptyState({ icon: 'search', title: 'Nichts gefunden' }) : emptyState({ icon: 'map', title: 'Noch keine Netze bekannt', text: 'Hier erscheinen die Netze der Hosts und Instanzen sowie die der verbundenen Firewalls, VMware- und Docker-Hosts.' }) }));
  }

  function render() {
    data = visible(all);
    const { conflicts, entries } = data;
    mount(docker, data.hidden ? [dockerSwitch, faint(`(${num(data.hidden)})`)] : null);
    const devices = entries.filter((e) => e.kind !== 'gateway');
    const plain = data.nets.filter((net) => net.cidr && !net.scope);
    const running = data.silent.filter((r) => r.running);
    mount(stats,
      stat({ label: 'Netze', icon: 'network', value: num(plain.length), sub: [[plain.filter((net) => net.size === 128).length, 'davon IPv6'], [data.nets.filter((net) => net.scope).length, 'weitere in Docker-Hosts']].filter(([n]) => n).map(([n, text]) => `${num(n)} ${text}`).join(' · ') || 'IPv4', href: '#/netmap' }),
      stat({ label: 'Vergebene Adressen', icon: 'map', value: num(devices.length), sub: `${num(devices.filter((e) => e.group === 'guest').length)} davon von Instanzen`, href: '#/netmap/addresses' }),
      stat({ label: 'Doppelt vergeben', icon: 'alert', value: num(conflicts.length), sub: conflicts.length ? 'Bitte prüfen' : 'Keine Überschneidungen', accent: conflicts.length ? 'var(--status-critical)' : 'var(--status-good)' }),
      stat({ label: 'Instanzen ohne Adresse', icon: 'info', value: num(running.length), sub: `${num(data.silent.length - running.length)} weitere gestoppt`, href: '#/netmap/silent' }));
    mount(tabs, tabsNav([
      { id: 'nets', label: 'Netze', href: '#/netmap' }, { id: 'addresses', label: 'Adressen', href: '#/netmap/addresses', badge: entries.length }, { id: 'silent', label: 'Instanzen ohne Adresse', href: '#/netmap/silent', badge: data.silent.length },
    ], tab));
    if (!body.contains(view[0])) mount(body, view);
    if (tab === 'nets') renderNets();
    if (tab === 'silent') silent.setRows(data.silent);
    if (tab === 'addresses') {
      const present = uniq(entries.map((e) => e.kind)).sort((a, b) => KINDS[a].localeCompare(KINDS[b]));
      mount(kinds, h('option', { value: '' }, 'Alle Arten'), present.map((k) => h('option', { value: k }, KINDS[k])), conflicts.length ? h('option', { value: 'conflict' }, 'Doppelt vergeben') : null);
      kinds.value = [...kinds.options].some((o) => o.value === kind) ? kind : '';
      if (kinds.value !== kind) filterKind(); // for example containers, which are hidden by now
      table.setRows(entries);
      inner.setRows(data.inner);
      if (view.length > 1) view.pop().remove();
      if (data.inner.length) body.append(view[view.push(h('div', { class: 'mt-16' }, card({ title: 'Nur innerhalb von Instanzen', subtitle: 'Zum Beispiel Docker-Bridges und VPN-Tunnel, die von außen nicht sichtbar sind', body: inner.el, flush: true }))) - 1]);
    }
    mount(alerts, conflictBox(conflicts));
  }

  const alerts = h('div');
  mount(ctx.el, pageHeader({
    title: 'IP-Übersicht', icon: 'map', subtitle: 'Alle Netze und Adressen von Instanzen, Hosts, Firewalls, VMware und Docker',
    actions: [page.refresh, btn('Als CSV', { icon: 'download', onClick: () => data && exportCsv(data.entries) }), modify() ? page.add() : null],
  }), page.problem, alerts, stats, tabs, h('div', { class: 'mt-16' }, body));
}

function netCard(net, hit) {
  const conflicts = net.entries.filter((e) => e.conflict).length;
  const free = nextFree(net);
  return h('a', { class: 'card nm-net', href: netHref(net) },
    h('div', { class: 'nm-head' }, h('span', { class: 'nm-cidr' }, net.cidr), netBadges(net), conflicts ? badge(`${conflicts}× doppelt`, 'danger') : null),
    h('div', { class: 'nm-title', title: net.names.join(', ') }, net.title || faint('Ohne Namen'), net.gateway ? h('span', { class: 'muted small' }, ` · Gateway ${net.gateway}`) : null),
    miniMap(net, hit),
    h('div', { class: 'nm-foot' }, h('span', null, usageText(net)), h('span', null, free ? ['Nächste freie: ', h('b', { class: 'mono' }, free)] : 'Keine freie Adresse')));
}

/* ------------------------------------------------------------------------
   One network
   ------------------------------------------------------------------------ */
export async function netPage(ctx) {
  const [head, body, map, facts, alerts] = Array.from({ length: 5 }, () => h('div'));
  const page = dataPage(ctx, body, render);
  const table = addressTable({ net: true, edit: page.edit, empty: 'In diesem Netz ist noch keine Adresse bekannt.' });
  const parts = h('div', { class: 'flex-col gap-16' }, map, facts, card({ title: 'Adressen', body: table.el, flush: true }));
  mount(ctx.el, head, page.problem, alerts, body);

  function render(data) {
    const net = data.nets.find((x) => x.key === ctx.params.key);
    const cidr = ctx.params.key.split('~')[0].replace('_', '/');
    ctx.setTitle(net?.cidr || cidr);
    mount(head, pageHeader({
      crumbs: [['IP-Übersicht', '#/netmap'], [net?.cidr || cidr]], title: net ? net.cidr || net.title : cidr, subtitle: net?.cidr ? h('span', { class: 'flex nm-name' }, net.title, netBadges(net)) : null,
      actions: [page.refresh, net && btn('Als CSV', { icon: 'download', onClick: () => exportCsv(net.entries) }), net?.cidr && !net.scope && modify() ? btn(net.named.length ? 'Netz bearbeiten' : 'Benennen', { icon: 'edit', onClick: () => page.name(net) }) : null,
        modify() ? page.add() : null],
    }));
    if (!net) return mount(body, card({ body: emptyState({ icon: 'map', title: 'Dieses Netz gibt es nicht mehr', action: btn('Zur IP-Übersicht', { href: '#/netmap' }) }) }));
    if (!body.contains(parts)) mount(body, parts);
    mount(alerts, conflictBox(net.entries.filter((e) => e.conflict)));
    mount(map, net.size === 32 && net.cidr ? card({ title: 'Adressplan', subtitle: usageText(net), actions: legend(net), body: addressGrid(net, !net.scope && modify() ? page.edit : null) }) : null);
    const [from, to] = net.cidr ? usable(net).map((n) => ipText(n, net.size)) : [];
    const free = net.size === 32 && net.cidr ? nextFree(net) : null;
    mount(facts, net.cidr ? card({ title: 'Eigenschaften', body: kv([
      ['Nächste freie Adresse', net.size !== 32 ? null : free ? [copyInline(free), h('div', { class: 'small muted' }, 'Außerhalb der DHCP-Bereiche. Geräte, die keine Quelle kennt, können sie trotzdem verwenden.')] : 'Alle Adressen sind vergeben oder gehören zu einem DHCP-Bereich'],
      ['Gateway', net.gateway && copyInline(net.gateway)], ['Bereich', mono(`${from} – ${to}`)],
      net.pools.length ? ['DHCP-Bereich', net.pools.map((p) => h('div', null, mono(p.join(' – '))))] : null, net.vlans.length ? ['VLAN', net.vlans.join(', ')] : null,
      ['Gemeldet von', net.where.length ? net.where.map((w) => h('div', null, w)) : net.derived ? 'Adressen und Netzmasken der Instanzen' : null], net.range ? ['Adressen für Instanzen', mono(net.range.join(' – '))] : null,
      net.named.some((n) => n.note) ? ['Notiz', h('span', { style: { whiteSpace: 'pre-line' } }, net.named.map((n) => n.note).filter(Boolean).join('\n'))] : null,
    ].filter((p) => p && p[1])) }) : null);
    table.setRows(net.entries);
    return null;
  }
}

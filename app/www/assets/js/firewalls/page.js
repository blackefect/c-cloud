// Page of the firewalls of one kind: all rules at a glance, port forwards, aliases, DHCP, DNS, interfaces, services

import {
  h, mount, btn, iconBtn, moreMenu, menuButton, refreshBtn, card, cell2, faint, badge, statusEl, createTable, formDialog, confirmAction, alertBox, errorBox, emptyState,
  stat, meter, tabsNav, switchToggle, pageHeader, toastOk, loading,
} from '../ui.js';
import { cloud } from '../api.js';
import { onIpUpdate, requestIps, resources } from '../store.js';
import { enc, fmtBytes, fmtDate, fmtPct, fmtUptime, sortBy } from '../util.js';
import { AREAS, canModify, firewall, loadFirewalls } from './client.js';
import { ALIAS_TYPES, aliasDialog, dhcpDialog, forwardDialog, hostDialog, interfaceDialog, mappingDialog, ruleDialog, vlanDialog, wanOf } from './dialogs.js';
import { describer, forwardColumns, forwardText, guestsColumn, linkDialog, mono, netOf, ruleColumns, ruleText } from './rules.js';

const TABS = [['rules', 'Regeln'], ['forwards', 'Portweiterleitungen'], ['aliases', 'Aliase'], ['dhcp', 'DHCP'], ['dns', 'DNS'], ['interfaces', 'Schnittstellen'], ['services', 'Dienste'], ['overview', 'Status']];
const urlOf = ({ host, port }) => `https://${host.includes(':') ? `[${host}]` : host}${port === 443 ? '' : `:${port}`}/`;
const areaNames = (areas) => areas.map((a) => AREAS[a]).join(', ');

/** Adds a firewall or changes its connection: address first, then certificate and API key. */
async function connectDialog(kind, entry) {
  const title = entry ? 'Verbindung bearbeiten' : `${kind.title} hinzufügen`;
  const address = await formDialog({
    title, icon: 'shield', submitText: 'Zertifikat abrufen', values: entry, intro: entry ? null : alertBox('info', kind.setup(), 'Voraussetzung'),
    fields: [
      { name: 'name', label: 'Anzeigename', optional: true, placeholder: 'z. B. Firewall Berlin' },
      { name: 'host', label: 'Hostname oder IP-Adresse', required: true, placeholder: '10.0.0.1', half: true },
      { name: 'port', label: 'Port', type: 'number', min: 1, max: 65535, value: 443, required: true, half: true },
    ],
    onSubmit: async (v) => ({ ...v, fingerprint: (await cloud.post('/cloud/connections/probe', { host: v.host, port: v.port })).fingerprint }),
  });
  if (!address) return null;
  const known = entry?.fingerprint === address.fingerprint;
  return formDialog({
    title, icon: 'shield', submitText: 'Prüfen und speichern', done: entry ? 'Verbindung gespeichert' : `${kind.title} hinzugefügt`,
    intro: h('div', null, h('strong', null, `${address.host} · Port ${address.port}`),
      h('p', null, known ? 'Das Zertifikat ist unverändert.' : `Bitte den SHA-256-Fingerabdruck mit dem Zertifikat der ${kind.title} vergleichen (${kind.certificates}).`),
      h('div', { class: 'mono small', style: { overflowWrap: 'anywhere' } }, address.fingerprint)),
    fields: kind.credentials.map((field) => ({
      ...field, type: 'password', required: !entry, optional: !!entry, autocomplete: 'off', help: entry ? 'Leer lassen, um den gespeicherten Wert zu behalten.' : field.help,
    })),
    onSubmit: (v) => (entry ? cloud.put(`/cloud/${kind.id}/${entry.id}`, { ...address, ...v }) : cloud.post(`/cloud/${kind.id}`, { ...address, ...v })),
  });
}

/** Note about saved but inactive changes of a firewall; `load` updates it. */
export function pendingBanner(fw, alive = () => true) {
  const el = h('div', { class: 'hidden' });
  const apply = async (areas) => {
    await fw.apply(areas);
    toastOk('Änderungen angewendet', areaNames(areas));
    await load();
  };
  async function load() {
    const areas = await fw.pending();
    if (!alive()) return;
    el.classList.toggle('hidden', !areas.length);
    mount(el, alertBox('warning', `Gespeichert, aber auf „${fw.name}“ noch nicht aktiv: ${areaNames(areas)}.`, 'Ausstehende Änderungen',
      canModify() ? btn('Jetzt anwenden', { size: 'sm', kind: 'primary', icon: 'check', onClick: () => apply(areas) }) : null));
  }
  return { el, apply, load };
}

export async function firewallPage(ctx, kind) {
  ctx.setTitle(kind.title);
  const modify = canModify();
  const entries = await cloud.get(`/cloud/${kind.id}`);
  loadFirewalls(true); // for the pages of the instances
  if (!ctx.alive) return;
  const open = (id, tab = 'rules') => ctx.openPage(`/${kind.id}/${enc(id)}/${tab}`);
  const add = async () => { const saved = await connectDialog(kind); if (saved) open(saved.id); };
  const entry = entries.find((e) => e.id === ctx.params.id) || entries[0];
  if (!entry) {
    mount(ctx.el, pageHeader({ title: kind.title }), card({ body: emptyState({
      icon: 'shieldcheck', title: `Noch keine ${kind.title} verbunden`, text: 'Regeln, Portweiterleitungen, DHCP und DNS der Firewall direkt neben den Instanzen verwalten.',
      action: modify ? btn(`${kind.title} hinzufügen`, { kind: 'primary', icon: 'plus', onClick: add }) : null,
    }) }));
    return;
  }

  const fw = firewall(entry, kind);
  const tab = TABS.some(([id]) => id === ctx.params.tab) ? ctx.params.tab : 'rules';
  const picker = entries.length < 2 ? null : h('select', { class: 'input', style: { width: 'auto', maxWidth: '100%' }, 'aria-label': kind.title, value: entry.id, onchange: (e) => open(e.target.value, tab) },
    entries.map((e) => h('option', { value: e.id }, e.name)));
  const pending = pendingBanner(fw, () => ctx.alive);
  const body = h('div', { class: 'flex-col gap-16' }, loading());
  const remove = async () => {
    if (await confirmAction({ title: `${entry.name} entfernen?`, message: `Die Appliance löscht nur ihren Eintrag, den API-Schlüssel und die Verknüpfungen mit Instanzen. Die Einstellungen der ${kind.title} bleiben unverändert.`, confirmText: 'Entfernen', done: `${kind.title} entfernt` },
      () => cloud.del(`/cloud/${kind.id}/${entry.id}`))) ctx.openPage(`/${kind.id}`);
  };

  mount(ctx.el, pageHeader({
    title: entry.name, icon: 'shieldcheck', subtitle: [`${kind.title} ${entry.version || ''}`, h('span', { class: 'sep' }), h('a', { href: urlOf(entry), target: '_blank', rel: 'noopener' }, urlOf(entry))],
    actions: [picker, modify ? menuButton('Aktionen', [
      { label: 'Firewall-Regeln neu laden', icon: 'refresh', onClick: () => pending.apply(['firewall']) },
      { label: 'Verbindung bearbeiten', icon: 'edit', onClick: async () => { if (await connectDialog(kind, entry)) open(entry.id, tab); } },
      { label: `Weitere ${kind.title} hinzufügen`, icon: 'plus', onClick: add },
      'sep',
      { label: 'Aus Inventar entfernen', icon: 'trash', danger: true, onClick: remove },
    ]) : null],
  }), tabsNav(TABS.map(([id, label]) => ({ id, label, href: `#${fw.page(id)}` })), tab), h('div', { class: 'flex-col gap-16' }, pending.el, body));

  /** Waits for a dialog or an action and shows the new state. */
  const after = async (promise, reload) => {
    let done = true;
    try { done = await promise; } finally { if (done) { reload(); pending.load().catch(() => {}); } }
  };
  pending.load().catch(() => {}); // the tab reports the error
  try {
    await RENDER[tab]({ ctx, fw, modify, body, after });
  } catch (e) {
    console.error(e);
    if (ctx.alive) mount(body, errorBox(e, () => open(entry.id, tab)));
  }
}

/**
 * Card with the objects of one kind. `dialog(fw, row?)` adds or changes one, `name(row)` is its name in messages,
 * `items(row, run)` are more menu entries; run(promise) reloads after a change. Rows with `locked` cannot be changed here.
 */
function objectList({ fw, modify, after }, { kind, title, subtitle, columns, dialog, name, items, load, warning, typed, addLabel, ...table }) {
  const reload = () => list.load(async () => (load ? load(await fw.reload(kind)) : fw.reload(kind)));
  const run = (promise) => after(promise, reload);
  const remove = (row) => run(confirmAction({
    title: `${name(row)} löschen?`, message: warning?.(row) || `Der Eintrag wird auf „${fw.name}“ gelöscht.`, typeToConfirm: typed?.(row), done: 'Gelöscht',
  }, () => fw.remove(kind, row)));
  const edit = (row) => run(dialog(fw, row));
  const menu = (row) => (row.locked ? items?.(row, run) || [] : [
    { label: 'Bearbeiten', icon: 'edit', onClick: () => edit(row) }, ...(items?.(row, run) || []), 'sep',
    { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(row) },
  ]);
  const list = createTable({
    rowKey: (r) => `${r.parent_id ?? ''}/${r.id}`, columns, search: true, rowClass: (r) => r.disabled && 'dim', ...table,
    rowActions: modify ? (row) => [row.locked ? null : iconBtn('Bearbeiten', 'edit', () => edit(row)), menu(row).length ? moreMenu(() => menu(row)) : null] : undefined,
  });
  reload();
  return {
    el: card({ title, subtitle, actions: [refreshBtn(reload), modify && addLabel ? btn(addLabel, { kind: 'primary', size: 'sm', icon: 'plus', onClick: () => run(dialog(fw)) }) : null], body: list.el, flush: true }),
    list, run,
  };
}

/** Switch that turns an entry on or off; run() is the one of its list. */
const activeColumn = (kind, { fw, modify }, run) => ({
  key: 'disabled', title: 'Aktiv',
  render: (row) => switchToggle(!row.disabled, (on) => run()(fw.save(kind, row, { disabled: !on })), { disabled: !modify || !!row.locked, title: 'Aktiv' }),
});

/* ------------------------------------------------------------------------
   Rules, port forwards, aliases
   ------------------------------------------------------------------------ */
const FLOATING = 'floating';

/** Menu entries that move a row among its `peers`. */
function moveItems(fw, kind, row, peers, run) {
  if (row.fixed) return [];
  const [first, last] = [row === peers[0], row === peers.at(-1)];
  const move = (label, icon, to, disabled) => ({ label, icon, disabled, onClick: () => run(fw.move(kind, row, to)) });
  return [move('Nach oben', 'arrowUp', 'up', first), move('Nach unten', 'arrowDown', 'down', last), move('Ganz nach oben', 'chevronUp', 'top', first), move('Ganz nach unten', 'chevronDown', 'bottom', last)];
}

/** Keeps the addresses of the instances up to date while the page is open. */
function watchGuests(ctx, rerender) {
  let timer;
  ctx.onCleanup(onIpUpdate(() => { clearTimeout(timer); timer = setTimeout(rerender, 300); }));
  ctx.onCleanup(() => clearTimeout(timer));
  resources.load().then(() => { requestIps(resources.guests()); rerender(); }).catch(() => {});
}

async function rulesTab(view) {
  const { ctx, fw, body, modify } = view;
  const show = await describer(fw);
  if (!ctx.alive) return;
  const showOf = () => show;
  const groupOf = (r) => (r.floating ? FLOATING : r.interface[0]);
  const label = (ref) => (ref === FLOATING ? 'Übergreifende Regeln' : show.iface(ref));
  let [scope, automatic, order] = [ctx.query.get('if') || '', false, []];

  const listed = (r) => automatic || !r.automatic;
  const visible = (r) => listed(r) && (!scope || groupOf(r) === scope);
  const inGroup = (ref) => rules.list.rows.filter((r) => groupOf(r) === ref);
  const add = (ref) => {
    const lan = show.ifs.some((i) => i.ref === ref && i.id !== wanOf(show.ifs)?.id);
    return ruleDialog(fw, null, { floating: ref === FLOATING, interface: !ref || ref === FLOATING ? [] : [ref], source: lan ? ref : 'any' });
  };
  const select = h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Schnittstelle' });
  const toggle = h('span');
  const setFilter = () => { ctx.setQuery({ if: scope }); rules.list.setFilter(visible); };
  select.onchange = () => { scope = select.value; setFilter(); };

  const head = (ref) => {
    const list = inGroup(ref);
    const shown = list.filter(visible).length;
    const net = netOf(show.ifs.find((i) => i.ref === ref));
    return h('div', { class: 'flex' }, h('strong', null, label(ref)), net ? h('span', { class: 'mono small muted' }, net) : null,
      h('span', { class: 'small muted' }, ref === FLOATING ? 'gelten vor denen der einzelnen Schnittstellen' : shown ? null : 'keine Regeln: ankommende Verbindungen werden verworfen'),
      h('span', { class: 'spacer' }), modify ? btn('Regel', { size: 'sm', kind: 'ghost', icon: 'plus', title: `Regel hinzufügen: ${label(ref)}`, onClick: () => rules.run(add(ref)) }) : null);
  };

  /** Sections and choices for these rules: floating ones, groups and other interfaces, then the interfaces of the firewall. */
  const arrange = (rows) => {
    const used = new Set(rows.filter(listed).map(groupOf));
    const more = [...used].filter((ref) => ref !== FLOATING && !show.ifs.some((i) => i.ref === ref));
    order = [...(used.has(FLOATING) ? [FLOATING] : []), ...more, ...show.ifs.map((i) => i.ref)];
    if (!order.includes(scope)) scope = '';
    select.replaceChildren(h('option', { value: '' }, 'Alle Schnittstellen'),
      ...order.map((ref) => h('option', { value: ref }, `${label(ref)} (${rows.filter((r) => listed(r) && groupOf(r) === ref).length})`)));
    select.value = scope;
    const generated = rows.filter((r) => r.automatic).length;
    mount(toggle, generated ? switchToggle(automatic, (on) => { automatic = on; rules.list.setRows(arrange(rows)); }, { label: `Automatische Regeln (${generated})` }) : null);
    return rows;
  };

  const rules = objectList(view, {
    kind: 'rules', title: 'Alle Regeln', subtitle: `In jedem Abschnitt entscheidet die erste zutreffende Regel. Was keine Regel erlaubt, verwirft die ${fw.kind.title}.`,
    toolbar: [select, toggle], searchPlaceholder: 'Regeln, Adressen, Instanzen …', filter: visible, rowKey: (r) => r.key || r.id, addLabel: 'Regel hinzufügen',
    groupOf, groups: () => order.filter((ref) => !scope || ref === scope).map((ref) => ({ key: ref, head: head(ref) })),
    load: arrange,
    columns: [
      activeColumn('rules', view, () => rules.run), ...ruleColumns(showOf),
      guestsColumn(showOf, modify ? (r) => rules.run(linkDialog(fw, r)) : null),
      {
        ...ruleText, search: (r) => `${r.descr} ${show.ifaces(r)}`,
        render: (r) => [ruleText.render(r), r.floating ? h('div', { class: 'cell-sub' }, show.ifaces(r)) : null],
      },
    ],
    name: (r) => `Regel „${r.descr || show.service(r)}“`,
    dialog: (_fw, row) => (row ? ruleDialog(fw, row) : add(scope)),
    items: (r, run) => [
      r.key ? { label: 'Mit Instanzen verknüpfen', icon: 'link', onClick: () => run(linkDialog(fw, r)) } : null,
      ...(r.locked ? [] : [{ label: 'Duplizieren', icon: 'copy', onClick: () => run(ruleDialog(fw, null, r)) }]),
      ...(r.fixed ? [] : ['sep', ...moveItems(fw, 'rules', r, inGroup(groupOf(r)).filter((p) => !p.fixed), run)]),
    ].filter(Boolean),
  });
  mount(body, rules.el);
  watchGuests(ctx, rules.list.rerender);
}

async function forwardsTab(view) {
  const { ctx, fw, body } = view;
  const show = await describer(fw);
  if (!ctx.alive) return;
  const showOf = () => show;
  const list = objectList(view, {
    kind: 'forwards', title: 'Portweiterleitungen', subtitle: 'Macht Dienste interner Instanzen über die öffentliche Adresse erreichbar.', addLabel: 'Weiterleitung hinzufügen', dialog: forwardDialog,
    columns: [activeColumn('forwards', view, () => list.run), ...forwardColumns(showOf), guestsColumn(showOf), forwardText],
    name: (r) => `Portweiterleitung „${r.descr || r.target}“`,
    warning: (r) => (r.associated_rule_id && r.associated_rule_id !== 'pass' ? 'Die zugehörige Firewall-Regel wird ebenfalls gelöscht.' : null),
    items: (r, run) => [
      ...(r.locked ? [] : [{ label: 'Duplizieren', icon: 'copy', onClick: () => run(forwardDialog(fw, null, { ...r, associated_rule_id: r.associated_rule_id && (r.associated_rule_id === 'pass' ? 'pass' : 'new') })) }]),
      ...(r.fixed ? [] : ['sep', ...moveItems(fw, 'forwards', r, list.list.rows.filter((p) => !p.fixed), run)]),
    ],
    empty: 'Keine Portweiterleitungen.',
  });
  mount(body, list.el);
  watchGuests(ctx, list.list.rerender);
}

async function aliasesTab(view) {
  mount(view.body, objectList(view, {
    kind: 'aliases', title: 'Aliase', subtitle: 'Namen für Adressen, Netze und Ports zur Verwendung in Regeln.', addLabel: 'Alias hinzufügen', dialog: aliasDialog,
    defaultSort: { key: 'name', dir: 'asc' },
    load: (rows) => rows.map((a) => ({ ...a, locked: !ALIAS_TYPES[a.type] })),
    columns: [
      { key: 'name', title: 'Name', sort: true, render: (a) => h('span', { class: 'strong' }, a.name) },
      { key: 'type', title: 'Art', sort: true, render: (a) => ALIAS_TYPES[a.type] || a.type },
      { key: 'address', title: 'Einträge', search: (a) => [...a.address, ...(a.detail || [])].join(' '), render: (a) => (a.address.length ? h('span', { title: a.address.slice(0, 40).join('\n') }, mono(a.address.slice(0, 5).join(', ')), a.address.length > 5 ? faint(` und ${a.address.length - 5} weitere`) : null) : faint('leer')) },
      { key: 'descr', title: 'Beschreibung', render: (a) => [h('span', { class: 'small' }, a.descr || '–'), a.disabled ? [' ', badge('deaktiviert')] : null] },
    ],
    name: (a) => `Alias „${a.name}“`, empty: 'Keine Aliase.',
  }).el);
}

/* ------------------------------------------------------------------------
   DHCP and DNS
   ------------------------------------------------------------------------ */
async function dhcpTab(view) {
  const { ctx, fw, body, modify } = view;
  const [ifs, features] = await Promise.all([fw.get('interfaces'), fw.get('features')]);
  if (!ctx.alive) return;
  if (features.dhcp === '') {
    mount(body, card({ body: emptyState({ icon: 'network', title: 'Kein DHCP-Server aktiv', text: `Auf „${fw.name}“ ist weder Kea noch Dnsmasq eingeschaltet. Danach lassen sich Bereiche und Reservierungen hier verwalten.` }) }));
    return;
  }
  const ifOf = (id) => ifs.find((i) => i.id === id || i.ref === id);
  const always = fw.kind.dhcpServer;
  const removeServer = (s) => view.after(confirmAction({
    title: `DHCP-Bereich ${ifOf(s.iface)?.descr || s.net || ''} löschen?`, message: 'Geräte in diesem Netz erhalten danach keine Adresse mehr. Reservierungen in diesem Netz gehen verloren.', done: 'Gelöscht',
  }, () => fw.remove('dhcp', s)), loadServers);
  const servers = createTable({
    rowKey: (r) => r.key, footer: false, empty: 'Keine Schnittstelle mit statischer IPv4-Adresse.',
    columns: [
      { key: 'descr', title: 'Schnittstelle', render: ({ iface, server }) => cell2(iface?.descr || server.iface || 'Nicht zugeordnet', server?.net || netOf(iface)) },
      { key: 'enable', title: 'Status', render: ({ server }) => (server?.enable ? statusEl('Aktiv', 'ok') : statusEl(server ? 'Deaktiviert' : 'Nicht eingerichtet', '')) },
      { key: 'range', title: 'Bereich', render: ({ server }) => (server?.range_from ? mono(`${server.range_from} – ${server.range_to || ''}`) : null) },
      { key: 'gateway', title: 'Gateway', render: ({ server, iface }) => (server ? mono(server.gateway || iface?.ipaddr || '–') : null) },
      { key: 'dns', title: 'DNS-Server', render: ({ server }) => (server ? server.dnsserver?.length ? mono(server.dnsserver.join(', ')) : fw.kind.title : null) },
    ],
    rowActions: modify ? ({ iface, server }) => [
      iface ? btn(server ? 'Bearbeiten' : 'Einrichten', { size: 'sm', icon: server ? 'edit' : 'plus', onClick: () => view.after(dhcpDialog(fw, server, iface), loadServers) }) : null,
      server && !always ? iconBtn('Löschen', 'trash', () => removeServer(server)) : null,
    ] : undefined,
  });
  const loadServers = () => servers.load(async () => {
    const list = await fw.reload('dhcp');
    return [
      ...ifs.flatMap((iface) => list.filter((s) => s.iface === iface.id).map((server) => ({ key: server.id, iface, server }))), ...list.filter((s) => !ifOf(s.iface)).map((server) => ({ key: server.id, server })),
      ...ifs.filter((iface) => iface.typev4 === 'static' && !list.some((s) => s.iface === iface.id)).map((iface) => ({ key: `/${iface.id}`, iface })),
    ];
  });

  const mappings = objectList(view, {
    kind: 'mappings', title: 'Reservierungen', subtitle: 'Feste Adressen für bekannte Geräte', addLabel: 'Reservierung hinzufügen', dialog: mappingDialog, defaultSort: { key: 'ipaddr', dir: 'asc' },
    load: async (rows) => {
      const list = await fw.get('dhcp');
      return rows.map((m) => { const s = list.find((x) => x.id === m.parent_id); return { ...m, net: s && (ifOf(s.iface)?.descr || s.net) }; });
    },
    columns: [
      { key: 'ipaddr', title: 'IPv4-Adresse', sort: true, render: (m) => (m.ipaddr ? mono(m.ipaddr) : faint('dynamisch')) },
      { key: 'mac', title: 'MAC-Adresse', sort: true, render: (m) => mono(m.mac) },
      { key: 'hostname', title: 'Hostname', sort: true },
      features.dhcp === 'dnsmasq' ? null : { key: 'net', title: 'Schnittstelle', sort: true },
      { key: 'descr', title: 'Beschreibung' },
    ].filter(Boolean),
    name: (m) => `Reservierung ${m.ipaddr || m.mac}`, empty: 'Keine Reservierungen.',
  });

  const ends = ({ ends: end }) => end && h('span', { class: 'small' }, typeof end === 'number' ? fmtDate(end, true) : end);
  const leases = createTable({
    rowKey: (l) => l.id, search: true, defaultSort: { key: 'ip', dir: 'asc' }, empty: 'Keine vergebenen Adressen.',
    columns: [
      { key: 'ip', title: 'IPv4-Adresse', sort: true, render: (l) => mono(l.ip) },
      { key: 'mac', title: 'MAC-Adresse', sort: true, render: (l) => mono(l.mac) },
      { key: 'hostname', title: 'Hostname', sort: true, render: (l) => cell2(l.hostname || '–', l.descr) },
      { key: 'iface', title: 'Schnittstelle', render: (l) => ifOf(l.iface)?.descr || l.iface },
      { key: 'state', title: 'Status', render: (l) => (l.online ? statusEl('Online', 'ok') : statusEl({ static: 'Reserviert', active: 'Vergeben' }[l.state] || 'Abgelaufen', l.online === null && l.state === 'active' ? 'ok' : '')) },
      { key: 'ends', title: 'Gültig bis', render: ends },
    ],
    rowActions: modify ? (l) => [l.state === 'static' ? null : btn('Reservieren', {
      size: 'sm', onClick: () => mappings.run(mappingDialog(fw, null, { mac: l.mac, hostname: l.hostname, descr: l.hostname, iface: ifOf(l.iface)?.id, ...(!always && { ipaddr: l.ip }) })),
    })] : undefined,
  });
  const loadLeases = () => leases.load(() => fw.reload('leases'));
  loadServers();
  loadLeases();
  mount(body, card({ title: 'DHCP-Server', subtitle: { kea: 'Kea', dnsmasq: 'Dnsmasq' }[features.dhcp], actions: [refreshBtn(loadServers)], body: servers.el, flush: true }), mappings.el,
    card({ title: 'Vergebene Adressen', actions: [refreshBtn(loadLeases)], body: leases.el, flush: true }));
}

async function dnsTab(view) {
  mount(view.body, objectList(view, {
    kind: 'hosts', title: 'DNS-Einträge', subtitle: `Eigene Namen im DNS-Resolver der ${view.fw.kind.title}`, addLabel: 'Eintrag hinzufügen', dialog: hostDialog, defaultSort: { key: 'host', dir: 'asc' },
    columns: [
      { key: 'host', title: 'Name', sort: (r) => `${r.host}.${r.domain}`, search: (r) => `${r.host}.${r.domain}`, render: (r) => h('span', { class: 'strong' }, [r.host, r.domain].filter(Boolean).join('.')) },
      { key: 'ip', title: 'Adressen', search: (r) => r.ip.join(' '), render: (r) => mono(r.ip.join(', ')) },
      { key: 'descr', title: 'Beschreibung' },
    ],
    name: (r) => `Eintrag ${[r.host, r.domain].filter(Boolean).join('.')}`, empty: 'Keine eigenen Einträge.',
  }).el);
}

/* ------------------------------------------------------------------------
   Interfaces, services and state
   ------------------------------------------------------------------------ */
const TYPES = { static: 'Statisch', dhcp: 'DHCP', none: 'Keine' };

async function interfacesTab(view) {
  const { ctx, fw, body } = view;
  const features = await fw.choices('features');
  if (!ctx.alive) return;
  const editable = features.interfaces !== false;
  const atOnce = fw.kind.vlansAtOnce;
  mount(body, objectList(view, {
    kind: 'interfaces', title: 'Schnittstellen', subtitle: editable ? null : `Bearbeiten lassen sie sich ab ${fw.kind.title} 26.7.`, addLabel: editable && 'Schnittstelle hinzufügen', dialog: interfaceDialog, search: false,
    load: (rows) => rows.map((i) => ({ ...i, locked: i.locked || i.dialin })),
    columns: [
      { key: 'descr', title: 'Name', render: (i) => cell2(i.descr, i.id) },
      { key: 'enable', title: 'Status', render: (i) => (i.enable ? statusEl('Aktiv', 'ok') : statusEl('Deaktiviert', '')) },
      { key: 'if', title: 'Anschluss', render: (i) => mono(i.if) },
      { key: 'typev4', title: 'IPv4', render: (i) => (i.dialin ? i.dialin : i.typev4 === 'static' ? mono(`${i.ipaddr}/${i.subnet}`) : TYPES[i.typev4] || i.typev4) },
      { key: 'mtu', title: 'MTU', render: (i) => i.mtu || faint('Standard') },
    ],
    name: (i) => `Schnittstelle ${i.descr}`, typed: (i) => i.descr,
    warning: (i) => `${i.descr} (${i.if}) wird ${atOnce ? 'sofort' : 'mit dem Anwenden'} abgeschaltet. Regeln, Portweiterleitungen und DHCP-Einstellungen dieser Schnittstelle gehen verloren.`,
  }).el, objectList(view, {
    kind: 'vlans', title: 'VLANs', subtitle: atOnce ? 'Werden sofort angelegt. Danach einer Schnittstelle zuweisen.' : 'Nach dem Anwenden einer Schnittstelle zuweisen.', addLabel: 'VLAN hinzufügen', dialog: vlanDialog, search: false,
    columns: [
      { key: 'name', title: 'VLAN', render: (v) => mono(v.name) }, { key: 'if', title: 'Übergeordnet', render: (v) => mono(v.if) }, { key: 'tag', title: 'Tag' }, { key: 'descr', title: 'Beschreibung' },
    ],
    name: (v) => `VLAN ${v.name}`, warning: () => (atOnce ? 'Das VLAN wird sofort entfernt.' : null), empty: 'Keine VLANs.',
  }).el);
}

async function servicesTab({ fw, body, modify }) {
  const load = () => table.load(async () => sortBy(await fw.reload('services'), (s) => (s.description || s.name).toLowerCase()));
  const run = async (row, action) => {
    if (action === 'stop') {
      if (!await confirmAction({ title: `${row.description || row.name} stoppen?`, message: 'Der Dienst steht bis zum nächsten Start nicht zur Verfügung.', confirmText: 'Stoppen', done: 'Dienst gestoppt' }, () => fw.service(row, action))) return;
    } else {
      await fw.service(row, action);
      toastOk(action === 'start' ? 'Dienst gestartet' : 'Dienst neu gestartet');
    }
    await load();
  };
  const table = createTable({
    rowKey: (s) => s.id, search: true, empty: 'Keine Dienste.',
    columns: [
      { key: 'description', title: 'Dienst', render: (s) => cell2(s.description || s.name, s.name) },
      { key: 'status', title: 'Status', render: (s) => (s.status ? statusEl('Läuft', 'ok') : statusEl(s.enabled ? 'Gestoppt' : 'Deaktiviert', s.enabled ? 'err' : '')) },
    ],
    rowActions: modify ? (s) => (s.status ? [btn('Neu starten', { size: 'sm', icon: 'restart', onClick: () => run(s, 'restart') }), s.locked ? null : btn('Stoppen', { size: 'sm', icon: 'stop', onClick: () => run(s, 'stop') })]
      : [btn('Starten', { size: 'sm', icon: 'play', onClick: () => run(s, 'start') })]) : undefined,
  });
  mount(body, card({ title: 'Dienste', actions: [refreshBtn(load)], body: table.el, flush: true }));
  await load();
}

const num = (n) => Number(n || 0).toLocaleString('de-DE');

function overviewTab({ ctx, fw, body }) {
  const load = async () => {
    let data;
    try { data = await fw.overview(); } catch (e) { if (ctx.alive) mount(body, errorBox(e, load)); return; }
    if (!ctx.alive) return;
    const { system: sys, states, version, errors } = data;
    const missing = (part) => alertBox('info', errors[part] || 'Keine Angaben');
    const usage = (label, value) => (value === null || value === undefined ? null : meter({ label, frac: value / 100, text: fmtPct(value / 100, 0) }));
    const table = (part, columns) => {
      if (!data[part]) return h('div', { class: 'card-body' }, missing(part));
      const t = createTable({ columns, rowKey: (r) => r.name, footer: false, compact: true });
      t.setRows(data[part]);
      return t.el;
    };
    const load1 = (sys?.load || []).map(num).join(' / ');
    mount(body,
      h('div', { class: 'grid grid-4' },
        stat({ label: 'Version', icon: 'shield', value: version || '–', sub: sys?.platform }),
        stat({ label: 'Laufzeit', icon: 'clock', value: typeof sys?.uptime === 'number' ? fmtUptime(sys.uptime) : sys?.uptime || '–', sub: sys?.temperature ? `Temperatur ${sys.temperature} °C` : null }),
        stat({ label: 'Verbindungen', icon: 'activity', value: states ? num(states.current) : '–', sub: states && `von höchstens ${num(states.maximum)}` }),
        sys?.cpu === undefined ? stat({ label: 'Last', icon: 'cpu', value: load1 || '–', sub: '1 / 5 / 15 Minuten' })
          : stat({ label: 'Prozessor', icon: 'cpu', value: fmtPct((sys.cpu || 0) / 100, 0), sub: `${sys.cores} Kerne · Last ${load1}` })),
      sys ? card({ title: 'Auslastung', body: h('div', { class: 'grid grid-3' }, usage('Arbeitsspeicher', sys.memory), usage('Datenträger', sys.disk), usage('Auslagerung', sys.swap)) }) : missing('system'),
      card({ title: 'Gateways', flush: true, body: table('gateways', [
        { key: 'name', title: 'Name', render: (g) => cell2(g.name, g.address) },
        { key: 'state', title: 'Status', render: (g) => statusEl(g.text, g.state) },
        { key: 'monitor', title: 'Prüfadresse', render: (g) => (g.monitor ? mono(g.monitor) : null) },
        { key: 'delay', title: 'Antwortzeit', align: 'right', render: (g) => (g.delay === null ? null : `${num(g.delay)} ms`) },
        { key: 'loss', title: 'Verlust', align: 'right', render: (g) => (g.loss === null ? null : `${num(g.loss)} %`) },
      ]) }),
      card({ title: 'Schnittstellen', flush: true, body: table('interfaces', [
        { key: 'name', title: 'Name', render: (i) => cell2(i.name, i.if) },
        { key: 'up', title: 'Status', render: (i) => (i.up ? statusEl('Verbunden', 'ok') : statusEl(i.enable ? 'Getrennt' : 'Deaktiviert', i.enable ? 'err' : '')) },
        { key: 'address', title: 'IPv4', render: (i) => (i.address ? mono(i.address) : null) },
        { key: 'media', title: 'Anschluss', render: (i) => i.media && h('span', { class: 'small' }, i.media) },
        { key: 'rx', title: 'Empfangen', align: 'right', render: (i) => fmtBytes(i.rx) },
        { key: 'tx', title: 'Gesendet', align: 'right', render: (i) => fmtBytes(i.tx) },
      ]) }));
  };
  ctx.poll(load, 15000);
}

const RENDER = {
  rules: rulesTab, forwards: forwardsTab, aliases: aliasesTab, dhcp: dhcpTab, dns: dnsTab, interfaces: interfacesTab, services: servicesTab, overview: overviewTab,
};

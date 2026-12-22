// Firewall: security groups, datacenter rules, IP sets, aliases, options
// + reusable rules editor / panel for nodes and guests

import {
  h, mount, btn, card, cell2, faint, pageHeader, createTable, iconBtn, moreMenu, refreshBtn, formDialog, confirmAction, confirmDialog, toastOk, alertBox, badge, emptyState, switchToggle, tabsNav, kv,
} from '../ui.js';
import { api } from '../api.js';
import { enc, sortBy, updateParams } from '../util.js';

const CLUSTER = '/cluster/firewall';
const DIR = { in: 'Eingehend', out: 'Ausgehend', group: 'Security Group', forward: 'Weiterleitung' };
const LOG_LEVELS = [['nolog', 'Kein Log'], 'emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];
const PROTOS = [['tcp', 'TCP'], ['udp', 'UDP'], ['icmp', 'ICMP'], ['icmpv6', 'ICMPv6'], ['gre', 'GRE'], ['esp', 'ESP'], ['ah', 'AH'], ['sctp', 'SCTP'], ['ospf', 'OSPF'], ['vrrp', 'VRRP'], ['igmp', 'IGMP']];
const POLICIES = [['ACCEPT', 'ACCEPT – erlauben'], ['DROP', 'DROP – verwerfen'], ['REJECT', 'REJECT – ablehnen']];
const NAME = { name: 'name', label: 'Name', required: true, pattern: /^[A-Za-z][A-Za-z0-9\-_]+$/, patternMsg: 'Beginnt mit Buchstaben; Buchstaben, Ziffern, - und _' };
const COMMENT = { name: 'comment', label: 'Kommentar', optional: true };
const mono = (text) => h('span', { class: 'mono small' }, text);

let macroCache;
const macroOptions = () => {
  macroCache ||= api.get(`${CLUSTER}/macros`).then((l) => sortBy(l || [], (m) => m.macro).map((m) => [m.macro, `${m.macro} – ${m.descr}`])).catch(() => { macroCache = null; return []; });
  return macroCache;
};
const groupOptions = async () => ((await api.get(`${CLUSTER}/groups`).catch(() => [])) || []).map((g) => [g.group, g.comment ? `${g.group} – ${g.comment}` : g.group]);

/** Loads the rules of a list from its path in the order of `key`. */
const sorted = async (path, key) => sortBy((await api.get(path)) || [], (x) => x[key]);

function ruleFields(rule, allowGroup = true) {
  const single = (v) => v.type !== 'group';
  const ports = (v) => single(v) && !v.macro && ['tcp', 'udp', 'sctp'].includes(v.proto);
  return [
    { name: 'type', label: 'Richtung', type: 'segmented', options: [['in', 'Eingehend'], ['out', 'Ausgehend'], ...(allowGroup ? [['group', 'Security Group']] : [])] },
    { name: 'action', label: 'Aktion', type: 'select', options: POLICIES, half: true, showIf: single },
    { name: 'group', label: 'Security Group', type: 'select', options: groupOptions, value: rule?.type === 'group' ? rule.action : '', required: true, showIf: (v) => !single(v) },
    { name: 'macro', label: 'Makro (vordefinierter Dienst)', type: 'select', empty: '— kein Makro —', options: macroOptions, half: true, showIf: single },
    { name: 'proto', label: 'Protokoll', type: 'select', empty: 'Alle', options: PROTOS, half: true, showIf: (v) => single(v) && !v.macro },
    { name: 'iface', label: 'Interface', optional: true, placeholder: 'z. B. net0', half: true },
    { name: 'source', label: 'Quelle', optional: true, placeholder: 'IP, CIDR, Alias oder +ipset', half: true, showIf: single },
    { name: 'dest', label: 'Ziel', optional: true, placeholder: 'IP, CIDR, Alias oder +ipset', half: true, showIf: single },
    { name: 'sport', label: 'Quell-Port', optional: true, placeholder: 'z. B. 1024:65535', half: true, showIf: ports },
    { name: 'dport', label: 'Ziel-Port', optional: true, placeholder: 'z. B. 22 oder 80,443', half: true, showIf: ports },
    { name: 'log', label: 'Protokollierung', type: 'select', options: LOG_LEVELS, half: true, showIf: single },
    COMMENT,
    { name: 'enable', type: 'checkbox', label: 'Regel aktiv', value: true },
  ];
}

/** Dialog to add a rule or to change `rule`; true if it was saved. */
const ruleDialog = (rulesBase, allowGroup, rule) => formDialog({
  title: rule ? `Regel #${rule.pos} bearbeiten` : 'Regel hinzufügen', icon: 'shield', size: 'lg', submitText: rule ? 'Speichern' : 'Hinzufügen',
  fields: ruleFields(rule, allowGroup), values: rule && { ...rule, action: rule.type === 'group' ? undefined : rule.action },
  onSubmit: ({ group, ...v }) => {
    // fields that are hidden for this kind of rule are cleared
    const hidden = Object.fromEntries(['macro', 'proto', 'source', 'dest', 'sport', 'dport', 'log'].map((k) => [k, '']));
    const p = updateParams({ ...hidden, ...v, action: group || v.action, log: v.log === 'nolog' ? '' : v.log }, rule);
    return rule ? api.put(`${rulesBase}/${rule.pos}`, p) : api.post(rulesBase, p);
  },
  done: rule ? 'Regel gespeichert' : 'Regel hinzugefügt',
});

/** Rules editor; rulesBase is the list URL, items are `${rulesBase}/${pos}`. */
function rulesEditor({ rulesBase, allowGroup, title = 'Regeln', subtitle }) {
  const load = () => table.load(() => sorted(rulesBase, 'pos'));
  const edit = async (rule) => { if (await ruleDialog(rulesBase, allowGroup, rule)) load(); };
  const change = async (r, params) => { await api.put(`${rulesBase}/${r.pos}`, params); load(); };
  const duplicate = async ({ pos, digest: _d, ipversion: _i, ...copy }) => {
    await api.post(rulesBase, { ...copy, pos: pos + 1 });
    toastOk('Regel dupliziert');
    load();
  };
  const remove = async (r) => {
    if (await confirmAction({ title: `Regel #${r.pos} löschen?`, message: [DIR[r.type] || r.type, r.action, r.comment].filter(Boolean).join(' · '), done: 'Regel gelöscht' },
      () => api.del(`${rulesBase}/${r.pos}`))) load();
  };
  const addBtn = (size) => btn('Regel hinzufügen', { kind: 'primary', icon: 'plus', size, onClick: () => edit() });
  const address = (r, value) => (value ? mono(value) : faint(r.type === 'group' ? '' : 'beliebig'));
  const table = createTable({
    rowKey: (r) => r.pos, compact: true,
    empty: () => emptyState({ icon: 'shield', title: 'Keine Regeln', text: 'Ohne Regeln gilt die Standard-Richtlinie (Policy).', action: addBtn() }),
    columns: [
      { key: 'pos', title: '#', render: (r) => h('span', { class: 'mono faint' }, r.pos) },
      { key: 'enable', title: 'Aktiv', render: (r) => switchToggle(!!Number(r.enable), (enable) => change(r, { enable }), { label: 'Regel aktiv' }) },
      { key: 'type', title: 'Richtung', render: (r) => DIR[r.type] || r.type },
      { key: 'action', title: 'Aktion', render: (r) => badge(r.action, r.type === 'group' ? 'primary' : { ACCEPT: 'success', DROP: 'danger', REJECT: 'warning' }[r.action]) },
      { key: 'macro', title: 'Dienst', render: (r) => r.macro || r.proto?.toUpperCase() || (r.type === 'group' ? '' : 'Alle') },
      { key: 'source', title: 'Quelle', render: (r) => address(r, r.source) },
      { key: 'dest', title: 'Ziel', render: (r) => address(r, r.dest) },
      { key: 'dport', title: 'Ports', render: (r) => mono([r.dport && `→ ${r.dport}`, r.sport && ` (von ${r.sport})`]) },
      { key: 'iface', title: 'Interface' },
      { key: 'log', title: 'Log', render: (r) => (r.log === 'nolog' ? '' : r.log) },
      { key: 'comment', title: 'Kommentar', render: (r) => h('span', { class: 'small' }, r.comment) },
    ],
    rowActions: (r) => [
      iconBtn('Bearbeiten', 'edit', () => edit(r)),
      moreMenu([
        { label: 'Nach oben', icon: 'arrowUp', disabled: r.pos === 0, onClick: () => change(r, { moveto: r.pos - 1 }) },
        { label: 'Nach unten', icon: 'arrowDown', disabled: r.pos === table.rows.length - 1, onClick: () => change(r, { moveto: r.pos + 2 }) },
        { label: 'Duplizieren', icon: 'copy', onClick: () => duplicate(r) },
        'sep',
        { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(r) },
      ], 'Weitere'),
    ],
  });
  load();
  return card({ title, subtitle, actions: [refreshBtn(load), addBtn('sm')], body: table.el, flush: true });
}

/* ------------------------------------------------------------------------
   Options panel (cluster / node / guest)
   ------------------------------------------------------------------------ */
/** Options by scope: [name, label, kind or select options, default, label in the dialog]. */
const LOG_OPTIONS = [['log_level_in', 'Log-Level eingehend', LOG_LEVELS, 'nolog'], ['log_level_out', 'Log-Level ausgehend', LOG_LEVELS, 'nolog']];
const POLICY_OPTIONS = [['policy_in', 'Eingehend (Policy)', POLICIES, 'DROP'], ['policy_out', 'Ausgehend (Policy)', POLICIES, 'ACCEPT']];
const OPTIONS = {
  cluster: [...POLICY_OPTIONS, ['ebtables', 'ebtables', null, 1, 'ebtables-Regeln aktivieren']],
  node: [...LOG_OPTIONS, ['nosmurfs', 'SMURFS-Filter', null, 1], ['tcpflags', 'TCP-Flag-Filter', null, 0, 'Ungültige TCP-Flag-Kombinationen filtern']],
  guest: [
    ...POLICY_OPTIONS, ['dhcp', 'DHCP erlauben', null, 1], ['ipfilter', 'IP-Filter (Anti-Spoofing)', null, 0, 'IP-Filter (nur zugewiesene IPs erlauben)'], ['macfilter', 'MAC-Filter', null, 1],
    ['ndp', 'NDP erlauben', null, 1, 'NDP (IPv6 Neighbor Discovery) erlauben'], ...LOG_OPTIONS,
  ],
};

function optionsPanel(base, scope) {
  const body = h('div');
  const options = OPTIONS[scope];
  let current = {};
  const valueOf = ([name, , , initial]) => current[name] ?? initial;
  const load = async () => {
    current = (await api.get(`${base}/options`)) || {};
    // the firewall of a host is on unless it is switched off (it works only with the one of the datacenter)
    const enabled = !!Number(current.enable ?? (scope === 'node' ? 1 : 0));
    mount(body, kv([
      ['Firewall', h('div', { class: 'flex' }, switchToggle(enabled, setEnable, { label: enabled ? 'aktiviert' : 'deaktiviert' }))],
      ...options.map((o) => [o[1], o[2] ? valueOf(o) : Number(valueOf(o)) ? 'ja' : 'nein']),
    ]));
  };
  const setEnable = async (enable) => {
    if (scope === 'cluster' && enable) {
      const port = String(Number(location.port) || 443);
      const res = await confirmDialog({
        title: 'Datacenter-Firewall aktivieren?',
        message: h('div', { class: 'flex-col gap-12' },
          h('div', null, 'Nach dem Aktivieren wird eingehender Verkehr standardmäßig verworfen. Proxmox VE erlaubt automatisch den Zugriff auf Port 8006 und SSH aus dem lokalen Netz.'),
          alertBox('warning', `Diese Oberfläche läuft auf Port ${port} und wäre ohne passende Regel nicht mehr erreichbar.`)),
        confirmText: 'Aktivieren',
        checks: [{ name: 'rule', label: `Regel anlegen: TCP ${port} eingehend erlauben`, checked: true }],
      });
      if (!res) throw Object.assign(new Error('abgebrochen'), { cancelled: true });
      if (res.rule) await api.post(`${CLUSTER}/rules`, { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: port, enable: 1, comment: 'Cloud Console', pos: 0 });
    }
    await api.put(`${base}/options`, { enable });
    toastOk(enable ? 'Firewall aktiviert' : 'Firewall deaktiviert');
    await load();
  };
  const edit = async () => {
    if (await formDialog({
      title: 'Firewall-Optionen', done: 'Optionen gespeichert',
      fields: options.map((o) => ({ name: o[0], label: o[4] || o[1], value: valueOf(o), ...(o[2] ? { type: 'select', options: o[2], half: true } : { type: 'checkbox', value: Number(valueOf(o)) }) })),
      onSubmit: (v) => api.put(`${base}/options`, v),
    })) load();
  };
  load().catch((e) => mount(body, alertBox('danger', e.message)));
  return card({ title: 'Optionen', actions: [btn('Bearbeiten', { size: 'sm', icon: 'edit', onClick: edit })], body });
}

const clusterEnabled = async () => !!Number((await api.get(`${CLUSTER}/options`)).enable);

/** Panel for node or guest firewalls (options + rules). */
export function firewallPanel({ base, scope, node }) {
  const notice = h('div');
  if (scope === 'guest') {
    clusterEnabled().then((on) => on || mount(notice, h('div', { class: 'mb-16' },
      alertBox('info', 'Die Datacenter-Firewall ist deaktiviert. Regeln auf Instanzebene greifen erst, wenn die Firewall im Datacenter sowie hier aktiviert ist und die Netzwerkkarte die Option „Firewall“ besitzt.', null, [btn('Zur Firewall', { size: 'sm', href: '#/firewall?tab=options' })])))).catch(() => {});
  }
  return h('div', null, notice, h('div', { class: 'grid grid-main-side' },
    rulesEditor({ rulesBase: `${base}/rules`, subtitle: scope === 'node' ? `Host ${node}` : 'Regeln werden von oben nach unten ausgewertet' }),
    optionsPanel(base, scope)));
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
export default function firewallPage(ctx) {
  ctx.setTitle('Firewall');
  const tab = ctx.query.get('tab') || 'groups';
  const body = h('div');
  mount(ctx.el,
    pageHeader({ title: 'Firewall', subtitle: 'Security Groups, Regeln, IP-Sets und Aliase für das gesamte Datacenter' }),
    tabsNav([['groups', 'Security Groups'], ['rules', 'Datacenter-Regeln'], ['ipsets', 'IP-Sets'], ['aliases', 'Aliase'], ['options', 'Optionen']]
      .map(([id, label]) => ({ id, label, href: `#/firewall?tab=${id}` })), tab),
    body);

  if (tab === 'rules') mount(body, rulesEditor({ rulesBase: `${CLUSTER}/rules`, title: 'Datacenter-Regeln', subtitle: 'Gelten für alle Hosts des Clusters' }));
  else if (tab === 'options') optionsView(body);
  else if (tab === 'ipsets') setsView(body, ctx);
  else if (tab === 'aliases') aliasesView(body);
  else groupsView(body, ctx);
}

function optionsView(el) {
  const status = h('div');
  mount(el, h('div', { class: 'grid grid-2' }, optionsPanel(CLUSTER, 'cluster'), status));
  clusterEnabled().then((on) => mount(status, card({
    title: 'Hinweise', body: h('div', { class: 'flex-col gap-12' },
      h('div', null, 'Die Firewall arbeitet auf drei Ebenen: Datacenter, Host und Instanz. Damit Regeln einer Instanz greifen, muss die Firewall im Datacenter und in der Instanz aktiviert sein.'),
      on ? alertBox('success', 'Die Datacenter-Firewall ist aktiv.') : alertBox('info', 'Die Datacenter-Firewall ist derzeit deaktiviert.')),
  }))).catch(() => {});
}

/**
 * List on the left, details of the selected entry on the right. The selection is kept in the URL.
 * `detail(name)` returns the element on the right; returns load(name) which reloads and selects.
 */
function listDetail(el, ctx, { tab, param, key, path, title, columns, rowActions, empty, none, detail, create }) {
  let selected = ctx.query.get(param);
  const right = h('div');
  const show = () => mount(right, selected ? detail(selected) : card({ body: emptyState(none) }));
  const table = createTable({
    rowKey: (r) => r[key], footer: false, columns, rowActions,
    onRowClick: (r) => { selected = r[key]; ctx.setQuery({ tab, [param]: selected }); table.rerender(); show(); },
    rowClass: (r) => (r[key] === selected ? 'selected' : null),
    empty: () => emptyState(empty),
  });
  const load = (name) => table.load(async () => {
    const rows = await sorted(path, key);
    selected = rows.find((r) => r[key] === (name || selected))?.[key] || rows[0]?.[key];
    show();
    return rows;
  });
  mount(el, h('div', { class: 'grid grid-list-detail' },
    card({ title, actions: [btn('Erstellen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: create })], body: table.el, flush: true }),
    right));
  load();
  return load;
}

function groupsView(el, ctx) {
  const path = `${CLUSTER}/groups`;
  const comment = { ...COMMENT, label: 'Beschreibung' };
  const create = async () => {
    const r = await formDialog({
      title: 'Security Group erstellen', icon: 'shield', submitText: 'Erstellen', done: 'Security Group erstellt',
      fields: [{ ...NAME, name: 'group', pattern: /^[A-Za-z][A-Za-z0-9\-_]{1,17}$/, patternMsg: '2–18 Zeichen, beginnt mit Buchstaben: Buchstaben, Ziffern, - und _' }, comment],
      onSubmit: (v) => api.post(path, updateParams(v)),
    });
    if (r) load(r.group);
  };
  const editComment = async (g) => {
    if (await formDialog({
      title: `Security Group ${g.group}`, fields: [comment], values: g, done: 'Gespeichert',
      onSubmit: (v) => api.post(path, { group: g.group, rename: g.group, comment: v.comment, digest: g.digest }),
    })) load();
  };
  const remove = async (g) => {
    if (await confirmAction({ title: `Security Group „${g.group}“ löschen?`, message: 'Die Gruppe muss leer sein und darf von keiner Regel mehr referenziert werden.', done: 'Security Group gelöscht' },
      () => api.del(`${path}/${enc(g.group)}`))) load();
  };
  const load = listDetail(el, ctx, {
    tab: 'groups', param: 'group', key: 'group', path, title: 'Security Groups', create,
    empty: { icon: 'shield', title: 'Keine Security Groups', text: 'Security Groups bündeln Regeln, die Sie mehreren Instanzen zuweisen können – z. B. „web“ für HTTP/HTTPS.', action: btn('Security Group erstellen', { kind: 'primary', icon: 'plus', onClick: create }) },
    none: { icon: 'shield', title: 'Keine Gruppe ausgewählt', text: 'Erstellen oder wählen Sie links eine Security Group.' },
    columns: [{ key: 'group', title: 'Name', render: (g) => cell2(g.group, g.comment) }],
    rowActions: (g) => moreMenu([
      { label: 'Kommentar bearbeiten', icon: 'edit', onClick: () => editComment(g) },
      'sep',
      { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(g) },
    ]),
    detail: (name) => rulesEditor({ rulesBase: `${path}/${enc(name)}`, allowGroup: false, title: `Regeln: ${name}`, subtitle: 'Weisen Sie die Gruppe einer Instanz zu: Firewall → Regel hinzufügen → Richtung „Security Group“.' }),
  });
}

function setsView(el, ctx) {
  const path = `${CLUSTER}/ipset`;
  const create = async () => {
    const r = await formDialog({ title: 'IP-Set erstellen', submitText: 'Erstellen', fields: [NAME, COMMENT], onSubmit: (v) => api.post(path, updateParams(v)), done: 'IP-Set erstellt' });
    if (r) load(r.name);
  };
  const remove = async (s) => {
    if (await confirmAction({ title: `IP-Set „${s.name}“ löschen?`, message: 'Das IP-Set muss leer sein und darf nicht mehr verwendet werden.', done: 'IP-Set gelöscht' },
      () => api.del(`${path}/${enc(s.name)}`))) load();
  };
  const load = listDetail(el, ctx, {
    tab: 'ipsets', param: 'set', key: 'name', path, title: 'IP-Sets', create,
    empty: { icon: 'list', title: 'Keine IP-Sets', text: 'IP-Sets fassen Adressen und Netze zusammen, z. B. für Admin-Zugänge. In Regeln mit +name verwenden.' },
    none: { icon: 'list', title: 'Kein IP-Set ausgewählt' },
    columns: [{ key: 'name', title: 'Name', render: (s) => cell2(h('span', { class: 'mono' }, `+${s.name}`), s.comment) }],
    rowActions: (s) => iconBtn('Löschen', 'trash', () => remove(s)),
    detail: (name) => ipSet(name, `${path}/${enc(name)}`),
  });
}

function ipSet(name, path) {
  const load = () => entries.load(() => api.get(path));
  const entries = createTable({
    rowKey: (e) => e.cidr, compact: true, empty: 'Dieses IP-Set ist leer.',
    columns: [
      { key: 'cidr', title: 'Adresse / Netz', render: (e) => h('span', { class: 'mono' }, e.cidr) },
      { key: 'nomatch', title: 'Ausnahme', render: (e) => (Number(e.nomatch) ? badge('nomatch', 'warning') : '') },
      { key: 'comment', title: 'Kommentar' },
    ],
    rowActions: (e) => iconBtn('Entfernen', 'trash', async () => { await api.del(`${path}/${enc(e.cidr)}`); toastOk('Eintrag entfernt'); load(); }),
  });
  const add = async () => {
    if (await formDialog({
      title: `Eintrag zu +${name} hinzufügen`, submitText: 'Hinzufügen', done: 'Eintrag hinzugefügt',
      fields: [
        { name: 'cidr', label: 'IP-Adresse oder Netz', required: true, placeholder: '192.168.1.0/24' },
        COMMENT,
        { name: 'nomatch', type: 'checkbox', label: 'Als Ausnahme (nomatch) behandeln' },
      ],
      onSubmit: (v) => api.post(path, updateParams({ ...v, nomatch: v.nomatch || '' })),
    })) load();
  };
  load();
  return card({ title: `+${name}`, actions: [btn('Eintrag hinzufügen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: add })], body: entries.el, flush: true });
}

function aliasesView(el) {
  const path = `${CLUSTER}/aliases`;
  const load = () => table.load(() => api.get(path));
  const edit = async (a) => {
    if (await formDialog({
      title: a ? `Alias ${a.name}` : 'Alias erstellen', submitText: a ? 'Speichern' : 'Erstellen', values: a, done: a ? 'Alias gespeichert' : 'Alias erstellt',
      fields: [NAME, { name: 'cidr', label: 'IP-Adresse oder Netz', required: true, placeholder: '10.0.0.0/8' }, COMMENT],
      onSubmit: (v) => (a ? api.put(`${path}/${enc(a.name)}`, { rename: v.name === a.name ? undefined : v.name, cidr: v.cidr, comment: v.comment }) : api.post(path, updateParams(v))),
    })) load();
  };
  const remove = async (a) => {
    if (await confirmAction({ title: `Alias „${a.name}“ löschen?`, message: 'Regeln, die den Alias verwenden, werden ungültig.', done: 'Alias gelöscht' }, () => api.del(`${path}/${enc(a.name)}`))) load();
  };
  const table = createTable({
    rowKey: (a) => a.name, search: true,
    empty: () => emptyState({ icon: 'tag', title: 'Keine Aliase', text: 'Aliase geben IP-Adressen oder Netzen einen Namen, der in Regeln verwendet werden kann.' }),
    columns: [
      { key: 'name', title: 'Name', sort: true, render: (a) => h('span', { class: 'cell-main mono' }, a.name) },
      { key: 'cidr', title: 'Adresse / Netz', sort: true, render: (a) => h('span', { class: 'mono' }, a.cidr) },
      { key: 'comment', title: 'Kommentar' },
    ],
    rowActions: (a) => [iconBtn('Bearbeiten', 'edit', () => edit(a)), iconBtn('Löschen', 'trash', () => remove(a))],
  });
  mount(el, card({ title: 'Aliase', actions: [btn('Alias erstellen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: () => edit() })], body: table.el, flush: true }));
  load();
}

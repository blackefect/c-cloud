// Firewall: security groups, datacenter rules, IP sets, aliases, options
// + reusable rules editor / panel for nodes and guests

import { h, mount, btn, card, pageHeader, createTable, menuButton, formDialog, confirmDialog, toastOk, alertBox, badge, emptyState, switchToggle, tabsNav, kv } from '../ui.js';
import { api } from '../api.js';

const enc = encodeURIComponent;

const DIR = { in: 'Eingehend', out: 'Ausgehend', group: 'Security Group', forward: 'Weiterleitung' };
const LOG_LEVELS = [['nolog', 'Kein Log'], ['emerg', 'emerg'], ['alert', 'alert'], ['crit', 'crit'], ['err', 'err'], ['warning', 'warning'], ['notice', 'notice'], ['info', 'info'], ['debug', 'debug']];
const PROTOS = [['tcp', 'TCP'], ['udp', 'UDP'], ['icmp', 'ICMP'], ['icmpv6', 'ICMPv6'], ['gre', 'GRE'], ['esp', 'ESP'], ['ah', 'AH'], ['sctp', 'SCTP'], ['ospf', 'OSPF'], ['vrrp', 'VRRP'], ['igmp', 'IGMP']];

let macroCache = null;
async function macros() {
  if (!macroCache) macroCache = api.get('/cluster/firewall/macros').then((l) => (l || []).sort((a, b) => a.macro.localeCompare(b.macro))).catch(() => []);
  return macroCache;
}
async function groupNames() {
  return ((await api.get('/cluster/firewall/groups').catch(() => [])) || []).map((g) => [g.group, g.comment ? `${g.group} – ${g.comment}` : g.group]);
}

function actionBadge(r) {
  if (r.type === 'group') return badge(r.action, 'primary');
  const kind = { ACCEPT: 'success', DROP: 'danger', REJECT: 'warning' }[r.action];
  return badge(r.action, kind);
}

function ruleFields(r = {}, { allowGroup = true } = {}) {
  return [
    { name: 'type', label: 'Richtung', type: 'segmented', options: [['in', 'Eingehend'], ['out', 'Ausgehend'], ...(allowGroup ? [['group', 'Security Group']] : [])], value: r.type || 'in' },
    { name: 'action', label: 'Aktion', type: 'select', options: [['ACCEPT', 'ACCEPT – erlauben'], ['DROP', 'DROP – verwerfen'], ['REJECT', 'REJECT – ablehnen']], value: r.type !== 'group' ? (r.action || 'ACCEPT') : 'ACCEPT', half: true, showIf: (v) => v.type !== 'group' },
    { name: 'group', label: 'Security Group', type: 'select', options: groupNames, value: r.type === 'group' ? r.action : '', required: true, showIf: (v) => v.type === 'group' },
    { name: 'macro', label: 'Makro (vordefinierter Dienst)', type: 'select', empty: '— kein Makro —', options: async () => (await macros()).map((m) => [m.macro, `${m.macro} – ${m.descr}`]), value: r.macro || '', half: true, showIf: (v) => v.type !== 'group' },
    { name: 'proto', label: 'Protokoll', type: 'select', empty: 'Alle', options: PROTOS, value: r.proto || '', half: true, showIf: (v) => v.type !== 'group' && !v.macro },
    { name: 'iface', label: 'Interface', optional: true, value: r.iface || '', placeholder: 'z. B. net0', half: true },
    { name: 'source', label: 'Quelle', optional: true, value: r.source || '', placeholder: 'IP, CIDR, Alias oder +ipset', half: true, showIf: (v) => v.type !== 'group' },
    { name: 'dest', label: 'Ziel', optional: true, value: r.dest || '', placeholder: 'IP, CIDR, Alias oder +ipset', half: true, showIf: (v) => v.type !== 'group' },
    { name: 'sport', label: 'Quell-Port', optional: true, value: r.sport || '', placeholder: 'z. B. 1024:65535', half: true, showIf: (v) => v.type !== 'group' && !v.macro && ['tcp', 'udp', 'sctp'].includes(v.proto) },
    { name: 'dport', label: 'Ziel-Port', optional: true, value: r.dport || '', placeholder: 'z. B. 22 oder 80,443', half: true, showIf: (v) => v.type !== 'group' && !v.macro && ['tcp', 'udp', 'sctp'].includes(v.proto) },
    { name: 'log', label: 'Protokollierung', type: 'select', options: LOG_LEVELS, value: r.log || 'nolog', half: true, showIf: (v) => v.type !== 'group' },
    { name: 'comment', label: 'Kommentar', optional: true, value: r.comment || '' },
    { name: 'enable', type: 'checkbox', label: 'Regel aktiv', value: r.enable === undefined ? true : !!Number(r.enable) },
  ];
}

function ruleParams(v, existing) {
  const p = { type: v.type, enable: v.enable ? 1 : 0 };
  const del = [];
  const opt = (k, val) => {
    if (val !== undefined && val !== '' && val !== null) p[k] = val;
    else if (existing && existing[k] !== undefined && existing[k] !== '') del.push(k);
  };
  if (v.type === 'group') {
    p.action = v.group;
    for (const k of ['macro', 'proto', 'source', 'dest', 'sport', 'dport', 'log']) opt(k, undefined);
  } else {
    p.action = v.action;
    opt('macro', v.macro);
    opt('proto', v.macro ? undefined : v.proto);
    opt('source', v.source);
    opt('dest', v.dest);
    const ports = !v.macro && ['tcp', 'udp', 'sctp'].includes(v.proto);
    opt('sport', ports ? v.sport : undefined);
    opt('dport', ports ? v.dport : undefined);
    opt('log', v.log && v.log !== 'nolog' ? v.log : undefined);
  }
  opt('iface', v.iface);
  opt('comment', v.comment);
  if (existing && del.length) p.delete = del.join(',');
  return p;
}

/** Rules editor; rulesBase is the list URL, items are `${rulesBase}/${pos}`. */
export function rulesEditor({ rulesBase, allowGroup = true, title = 'Regeln', subtitle }) {
  const table = createTable({
    rowKey: (r) => String(r.pos),
    footer: true,
    compact: true,
    empty: () => emptyState({ icon: 'shield', title: 'Keine Regeln', text: 'Ohne Regeln gilt die Standard-Richtlinie (Policy).', action: btn('Regel hinzufügen', { kind: 'primary', icon: 'plus', onClick: add }) }),
    columns: [
      { key: 'pos', title: '#', render: (r) => h('span', { class: 'mono faint' }, String(r.pos)) },
      {
        key: 'enable', title: 'Aktiv',
        render: (r) => switchToggle(!!Number(r.enable), async (on) => { await api.put(`${rulesBase}/${r.pos}`, { enable: on ? 1 : 0 }); load(); }, { label: 'Regel aktiv' }),
      },
      { key: 'type', title: 'Richtung', render: (r) => DIR[r.type] || r.type },
      { key: 'action', title: 'Aktion', render: actionBadge },
      { key: 'macro', title: 'Dienst', render: (r) => r.macro || (r.proto ? r.proto.toUpperCase() : (r.type === 'group' ? '' : 'Alle')) },
      { key: 'source', title: 'Quelle', render: (r) => (r.source ? h('span', { class: 'mono small' }, r.source) : h('span', { class: 'faint' }, r.type === 'group' ? '' : 'beliebig')) },
      { key: 'dest', title: 'Ziel', render: (r) => (r.dest ? h('span', { class: 'mono small' }, r.dest) : h('span', { class: 'faint' }, r.type === 'group' ? '' : 'beliebig')) },
      { key: 'dport', title: 'Ports', render: (r) => (r.dport || r.sport ? h('span', { class: 'mono small' }, [r.dport ? `→ ${r.dport}` : '', r.sport ? ` (von ${r.sport})` : ''].join('')) : '') },
      { key: 'iface', title: 'Interface', render: (r) => r.iface || '' },
      { key: 'log', title: 'Log', render: (r) => (r.log && r.log !== 'nolog' ? r.log : '') },
      { key: 'comment', title: 'Kommentar', render: (r) => (r.comment ? h('span', { class: 'small' }, r.comment) : '') },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (r) => h('div', { class: 'row-actions' },
          btn('Bearbeiten', { iconOnly: true, icon: 'edit', size: 'sm', kind: 'ghost', onClick: () => edit(r) }),
          menuButton('Weitere', [
            { label: 'Nach oben', icon: 'arrowUp', disabled: r.pos === 0, onClick: () => move(r, r.pos - 1) },
            { label: 'Nach unten', icon: 'arrowDown', disabled: r.pos === table.rows.length - 1, onClick: () => move(r, r.pos + 2) },
            { label: 'Duplizieren', icon: 'copy', onClick: () => duplicate(r) },
            'sep',
            { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(r) },
          ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' })),
      },
    ],
  });

  async function load() {
    try {
      const rules = (await api.get(rulesBase)) || [];
      table.setRows(rules.sort((a, b) => a.pos - b.pos));
    } catch (e) { table.setError(e); }
  }
  async function add() {
    const r = await formDialog({ title: 'Regel hinzufügen', icon: 'shield', size: 'lg', submitText: 'Hinzufügen', fields: ruleFields({}, { allowGroup }), onSubmit: (v) => api.post(rulesBase, ruleParams(v)) });
    if (r !== null) { toastOk('Regel hinzugefügt'); load(); }
  }
  async function edit(rule) {
    const r = await formDialog({ title: `Regel #${rule.pos} bearbeiten`, icon: 'shield', size: 'lg', fields: ruleFields(rule, { allowGroup }), onSubmit: (v) => api.put(`${rulesBase}/${rule.pos}`, ruleParams(v, rule)) });
    if (r !== null) { toastOk('Regel gespeichert'); load(); }
  }
  async function duplicate(rule) {
    const copy = { ...rule };
    delete copy.pos; delete copy.digest; delete copy.ipversion;
    await api.post(rulesBase, { ...copy, pos: rule.pos + 1 });
    toastOk('Regel dupliziert');
    load();
  }
  async function move(rule, to) {
    await api.put(`${rulesBase}/${rule.pos}`, { moveto: to });
    load();
  }
  async function remove(rule) {
    const ok = await confirmDialog({ title: `Regel #${rule.pos} löschen?`, message: `${DIR[rule.type] || rule.type} · ${rule.action}${rule.comment ? ` · ${rule.comment}` : ''}`, confirmText: 'Löschen', danger: true });
    if (!ok) return;
    await api.del(`${rulesBase}/${rule.pos}`);
    toastOk('Regel gelöscht');
    load();
  }

  const el = card({
    title, subtitle,
    actions: [
      btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load }),
      btn('Regel hinzufügen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: add }),
    ],
    body: table.el, flush: true,
  });
  load();
  return { el, reload: load };
}

/* ------------------------------------------------------------------------
   Options panel (cluster / node / guest)
   ------------------------------------------------------------------------ */
const POLICIES = [['ACCEPT', 'ACCEPT – erlauben'], ['DROP', 'DROP – verwerfen'], ['REJECT', 'REJECT – ablehnen']];

function optionsPanel({ base, scope }) {
  const body = h('div');
  let opts = {};
  const load = async () => {
    opts = (await api.get(`${base}/options`)) || {};
    render();
  };
  const policyLabel = (p) => (p ? p : 'Standard');
  const render = () => {
    const enabled = !!Number(opts.enable);
    const pairs = [
      ['Firewall', h('div', { class: 'flex' }, switchToggle(enabled, async (on) => { await setEnable(on); }, { label: enabled ? 'aktiviert' : 'deaktiviert' }))],
    ];
    if (scope !== 'node') {
      pairs.push(['Eingehend (Policy)', policyLabel(opts.policy_in || (scope === 'guest' ? 'DROP' : 'DROP'))]);
      pairs.push(['Ausgehend (Policy)', policyLabel(opts.policy_out || 'ACCEPT')]);
    }
    if (scope === 'guest') {
      pairs.push(['DHCP erlauben', opts.dhcp === undefined ? 'ja' : (Number(opts.dhcp) ? 'ja' : 'nein')]);
      pairs.push(['IP-Filter (Anti-Spoofing)', Number(opts.ipfilter) ? 'ja' : 'nein']);
      pairs.push(['MAC-Filter', opts.macfilter === undefined || Number(opts.macfilter) ? 'ja' : 'nein']);
    }
    if (scope === 'cluster') pairs.push(['ebtables', opts.ebtables === undefined || Number(opts.ebtables) ? 'ja' : 'nein']);
    if (scope !== 'cluster') {
      pairs.push(['Log-Level eingehend', opts.log_level_in || 'nolog']);
      pairs.push(['Log-Level ausgehend', opts.log_level_out || 'nolog']);
    }
    mount(body, kv(pairs));
  };

  const setEnable = async (on) => {
    if (scope === 'cluster' && on) {
      const port = Number(location.port) || 443;
      const res = await confirmDialog({
        title: 'Datacenter-Firewall aktivieren?',
        message: h('div', { class: 'flex-col gap-12' },
          h('div', null, 'Nach dem Aktivieren wird eingehender Verkehr standardmäßig verworfen. Proxmox VE erlaubt automatisch den Zugriff auf Port 8006 und SSH aus dem lokalen Netz.'),
          alertBox('warning', `Diese Oberfläche läuft auf Port ${port} und wäre ohne passende Regel nicht mehr erreichbar.`)),
        confirmText: 'Aktivieren',
        checks: [{ name: 'rule', label: `Regel anlegen: TCP ${port} eingehend erlauben`, checked: true }],
      });
      if (!res) throw Object.assign(new Error('abgebrochen'), { cancelled: true });
      if (res.rule) await api.post('/cluster/firewall/rules', { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: String(port), enable: 1, comment: 'Cloud Console', pos: 0 });
    }
    await api.put(`${base}/options`, { enable: on ? 1 : 0 });
    toastOk(on ? 'Firewall aktiviert' : 'Firewall deaktiviert');
    await load();
  };

  const edit = async () => {
    const fields = [];
    if (scope !== 'node') {
      fields.push({ name: 'policy_in', label: 'Policy eingehend', type: 'select', options: POLICIES, value: opts.policy_in || 'DROP', half: true });
      fields.push({ name: 'policy_out', label: 'Policy ausgehend', type: 'select', options: POLICIES, value: opts.policy_out || 'ACCEPT', half: true });
    }
    if (scope === 'guest') {
      fields.push({ name: 'dhcp', type: 'checkbox', label: 'DHCP erlauben', value: opts.dhcp === undefined ? true : !!Number(opts.dhcp) });
      fields.push({ name: 'ipfilter', type: 'checkbox', label: 'IP-Filter (nur zugewiesene IPs erlauben)', value: !!Number(opts.ipfilter) });
      fields.push({ name: 'macfilter', type: 'checkbox', label: 'MAC-Filter', value: opts.macfilter === undefined ? true : !!Number(opts.macfilter) });
      fields.push({ name: 'ndp', type: 'checkbox', label: 'NDP (IPv6 Neighbor Discovery) erlauben', value: opts.ndp === undefined ? true : !!Number(opts.ndp) });
    }
    if (scope === 'cluster') fields.push({ name: 'ebtables', type: 'checkbox', label: 'ebtables-Regeln aktivieren', value: opts.ebtables === undefined ? true : !!Number(opts.ebtables) });
    if (scope !== 'cluster') {
      fields.push({ name: 'log_level_in', label: 'Log-Level eingehend', type: 'select', options: LOG_LEVELS, value: opts.log_level_in || 'nolog', half: true });
      fields.push({ name: 'log_level_out', label: 'Log-Level ausgehend', type: 'select', options: LOG_LEVELS, value: opts.log_level_out || 'nolog', half: true });
    }
    if (scope === 'node') {
      fields.push({ name: 'nosmurfs', type: 'checkbox', label: 'SMURFS-Filter', value: opts.nosmurfs === undefined ? true : !!Number(opts.nosmurfs) });
      fields.push({ name: 'tcpflags', type: 'checkbox', label: 'Ungültige TCP-Flag-Kombinationen filtern', value: !!Number(opts.tcpflags) });
    }
    const r = await formDialog({
      title: 'Firewall-Optionen', fields,
      onSubmit: (v) => {
        const p = {};
        for (const [k, val] of Object.entries(v)) p[k] = typeof val === 'boolean' ? (val ? 1 : 0) : val;
        return api.put(`${base}/options`, p);
      },
    });
    if (r) { toastOk('Optionen gespeichert'); load(); }
  };

  const el = card({ title: 'Optionen', actions: [btn('Bearbeiten', { size: 'sm', icon: 'edit', onClick: edit })], body });
  load().catch((e) => mount(body, alertBox('danger', e.message)));
  return { el, reload: load };
}

/** Panel for node or guest firewalls (options + rules). */
export function firewallPanel({ base, scope, node }) {
  const notice = h('div');
  if (scope === 'guest') {
    api.get('/cluster/firewall/options').then((o) => {
      if (!Number(o.enable)) {
        mount(notice, h('div', { class: 'mb-16' }, alertBox('info', 'Die Datacenter-Firewall ist deaktiviert. Regeln auf Instanzebene greifen erst, wenn die Firewall im Datacenter sowie hier aktiviert ist und die Netzwerkkarte die Option „Firewall“ besitzt.', null, [btn('Zur Firewall', { size: 'sm', href: '#/firewall?tab=options' })])));
      }
    }).catch(() => {});
  }
  const opts = optionsPanel({ base, scope });
  const rules = rulesEditor({ rulesBase: `${base}/rules`, title: 'Regeln', subtitle: scope === 'node' ? `Host ${node}` : 'Regeln werden von oben nach unten ausgewertet' });
  return h('div', null, notice, h('div', { class: 'grid grid-main-side' }, rules.el, opts.el));
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
export default async function firewallPage(ctx) {
  ctx.setTitle('Firewall');
  const tab = ctx.query.get('tab') || 'groups';
  const body = h('div');
  mount(ctx.el,
    pageHeader({ title: 'Firewall', subtitle: 'Security Groups, Regeln, IP-Sets und Aliase für das gesamte Datacenter' }),
    tabsNav([
      { id: 'groups', label: 'Security Groups', href: '#/firewall?tab=groups' },
      { id: 'rules', label: 'Datacenter-Regeln', href: '#/firewall?tab=rules' },
      { id: 'ipsets', label: 'IP-Sets', href: '#/firewall?tab=ipsets' },
      { id: 'aliases', label: 'Aliase', href: '#/firewall?tab=aliases' },
      { id: 'options', label: 'Optionen', href: '#/firewall?tab=options' },
    ], tab),
    body);

  if (tab === 'rules') {
    mount(body, rulesEditor({ rulesBase: '/cluster/firewall/rules', title: 'Datacenter-Regeln', subtitle: 'Gelten für alle Hosts des Clusters' }).el);
  } else if (tab === 'options') {
    const status = h('div');
    mount(body, h('div', { class: 'grid grid-2' }, optionsPanel({ base: '/cluster/firewall', scope: 'cluster' }).el, status));
    api.get('/cluster/firewall/options').then((o) => {
      mount(status, card({ title: 'Hinweise', body: h('div', { class: 'flex-col gap-12' },
        h('div', null, 'Die Firewall arbeitet auf drei Ebenen: Datacenter, Host und Instanz. Damit Regeln einer Instanz greifen, muss die Firewall im Datacenter und in der Instanz aktiviert sein.'),
        Number(o.enable) ? alertBox('success', 'Die Datacenter-Firewall ist aktiv.') : alertBox('info', 'Die Datacenter-Firewall ist derzeit deaktiviert.')) }));
    }).catch(() => {});
  } else if (tab === 'ipsets') {
    await setsView(body, ctx);
  } else if (tab === 'aliases') {
    aliasesView(body);
  } else {
    await groupsView(body, ctx);
  }
}

async function groupsView(el, ctx) {
  let selected = ctx.query.get('group') || null;
  const right = h('div');
  const table = createTable({
    rowKey: (g) => g.group,
    footer: false,
    onRowClick: (g) => select(g.group),
    rowClass: (g) => (g.group === selected ? 'selected' : null),
    empty: () => emptyState({ icon: 'shield', title: 'Keine Security Groups', text: 'Security Groups bündeln Regeln, die Sie mehreren Instanzen zuweisen können – z. B. „web“ für HTTP/HTTPS.', action: btn('Security Group erstellen', { kind: 'primary', icon: 'plus', onClick: create }) }),
    columns: [
      { key: 'group', title: 'Name', render: (g) => h('div', null, h('div', { class: 'cell-main' }, g.group), g.comment ? h('div', { class: 'cell-sub' }, g.comment) : null) },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (g) => menuButton('Aktionen', [
          { label: 'Kommentar bearbeiten', icon: 'edit', onClick: () => editComment(g) },
          'sep',
          { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(g) },
        ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
  });
  async function load() {
    const groups = (await api.get('/cluster/firewall/groups')) || [];
    table.setRows(groups.sort((a, b) => a.group.localeCompare(b.group)));
    if (!selected && groups.length) selected = groups[0].group;
    if (selected && !groups.some((g) => g.group === selected)) selected = groups[0] ? groups[0].group : null;
    table.rerender();
    renderRight();
  }
  function select(name) {
    selected = name;
    ctx.setQuery({ tab: 'groups', group: name });
    table.rerender();
    renderRight();
  }
  function renderRight() {
    if (!selected) { mount(right, card({ body: emptyState({ icon: 'shield', title: 'Keine Gruppe ausgewählt', text: 'Erstellen oder wählen Sie links eine Security Group.' }) })); return; }
    mount(right,
      rulesEditor({ rulesBase: `/cluster/firewall/groups/${enc(selected)}`, allowGroup: false, title: `Regeln: ${selected}`, subtitle: 'Weisen Sie die Gruppe einer Instanz zu: Firewall → Regel hinzufügen → Richtung „Security Group“.' }).el);
  }
  async function create() {
    const r = await formDialog({
      title: 'Security Group erstellen', icon: 'shield', submitText: 'Erstellen',
      fields: [
        { name: 'group', label: 'Name', required: true, pattern: /^[A-Za-z][A-Za-z0-9\-_]{1,17}$/, patternMsg: '2–18 Zeichen, beginnt mit Buchstaben: Buchstaben, Ziffern, - und _' },
        { name: 'comment', label: 'Beschreibung', optional: true },
      ],
      onSubmit: (v) => api.post('/cluster/firewall/groups', { group: v.group, comment: v.comment || undefined }),
    });
    if (r !== null) { toastOk('Security Group erstellt'); selected = null; await load(); }
  }
  async function editComment(g) {
    const r = await formDialog({
      title: `Security Group ${g.group}`,
      fields: [{ name: 'comment', label: 'Beschreibung', optional: true, value: g.comment || '' }],
      onSubmit: (v) => api.post('/cluster/firewall/groups', { group: g.group, rename: g.group, comment: v.comment, digest: g.digest }),
    });
    if (r !== null) { toastOk('Gespeichert'); load(); }
  }
  async function remove(g) {
    const ok = await confirmDialog({ title: `Security Group „${g.group}“ löschen?`, message: 'Die Gruppe muss leer sein und darf von keiner Regel mehr referenziert werden.', confirmText: 'Löschen', danger: true });
    if (!ok) return;
    await api.del(`/cluster/firewall/groups/${enc(g.group)}`);
    toastOk('Security Group gelöscht');
    if (selected === g.group) selected = null;
    load();
  }
  mount(el, h('div', { class: 'grid grid-list-detail' },
    card({ title: 'Security Groups', actions: [btn('Erstellen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: create })], body: table.el, flush: true }),
    right));
  await load().catch((e) => table.setError(e));
}

async function setsView(el, ctx) {
  let selected = ctx.query.get('set') || null;
  const right = h('div');
  const table = createTable({
    rowKey: (s) => s.name, footer: false,
    onRowClick: (s) => { selected = s.name; ctx.setQuery({ tab: 'ipsets', set: s.name }); table.rerender(); renderRight(); },
    rowClass: (s) => (s.name === selected ? 'selected' : null),
    empty: () => emptyState({ icon: 'list', title: 'Keine IP-Sets', text: 'IP-Sets fassen Adressen und Netze zusammen, z. B. für Admin-Zugänge. In Regeln mit +name verwenden.' }),
    columns: [
      { key: 'name', title: 'Name', render: (s) => h('div', null, h('div', { class: 'cell-main mono' }, `+${s.name}`), s.comment ? h('div', { class: 'cell-sub' }, s.comment) : null) },
      { key: 'a', title: '', className: 'col-actions', render: (s) => btn('Löschen', { iconOnly: true, icon: 'trash', size: 'sm', kind: 'ghost', onClick: () => removeSet(s) }) },
    ],
  });
  const load = async () => {
    const sets = (await api.get('/cluster/firewall/ipset')) || [];
    table.setRows(sets.sort((a, b) => a.name.localeCompare(b.name)));
    if (!selected && sets.length) selected = sets[0].name;
    table.rerender();
    renderRight();
  };
  const renderRight = async () => {
    if (!selected) { mount(right, card({ body: emptyState({ icon: 'list', title: 'Kein IP-Set ausgewählt' }) })); return; }
    const name = selected;
    const entries = createTable({
      rowKey: (e) => e.cidr, compact: true,
      empty: 'Dieses IP-Set ist leer.',
      columns: [
        { key: 'cidr', title: 'Adresse / Netz', render: (e) => h('span', { class: 'mono' }, e.cidr) },
        { key: 'nomatch', title: 'Ausnahme', render: (e) => (Number(e.nomatch) ? badge('nomatch', 'warning') : '') },
        { key: 'comment', title: 'Kommentar' },
        {
          key: 'a', title: '', className: 'col-actions',
          render: (e) => btn('Entfernen', {
            iconOnly: true, icon: 'trash', size: 'sm', kind: 'ghost',
            onClick: async () => { await api.del(`/cluster/firewall/ipset/${enc(name)}/${enc(e.cidr)}`); toastOk('Eintrag entfernt'); loadEntries(); },
          }),
        },
      ],
    });
    const loadEntries = async () => entries.setRows((await api.get(`/cluster/firewall/ipset/${enc(name)}`)) || []);
    const addEntry = async () => {
      const r = await formDialog({
        title: `Eintrag zu +${name} hinzufügen`, submitText: 'Hinzufügen',
        fields: [
          { name: 'cidr', label: 'IP-Adresse oder Netz', required: true, placeholder: '192.168.1.0/24' },
          { name: 'comment', label: 'Kommentar', optional: true },
          { name: 'nomatch', type: 'checkbox', label: 'Als Ausnahme (nomatch) behandeln', value: false },
        ],
        onSubmit: (v) => api.post(`/cluster/firewall/ipset/${enc(name)}`, { cidr: v.cidr, comment: v.comment || undefined, nomatch: v.nomatch ? 1 : undefined }),
      });
      if (r !== null) { toastOk('Eintrag hinzugefügt'); loadEntries(); }
    };
    mount(right, card({ title: `+${name}`, actions: [btn('Eintrag hinzufügen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: addEntry })], body: entries.el, flush: true }));
    loadEntries().catch((e) => entries.setError(e));
  };
  const createSet = async () => {
    const r = await formDialog({
      title: 'IP-Set erstellen', submitText: 'Erstellen',
      fields: [
        { name: 'name', label: 'Name', required: true, pattern: /^[A-Za-z][A-Za-z0-9\-_]+$/, patternMsg: 'Beginnt mit Buchstaben; Buchstaben, Ziffern, - und _' },
        { name: 'comment', label: 'Kommentar', optional: true },
      ],
      onSubmit: (v) => api.post('/cluster/firewall/ipset', { name: v.name, comment: v.comment || undefined }),
    });
    if (r !== null) { toastOk('IP-Set erstellt'); selected = r.name; load(); }
  };
  const removeSet = async (s) => {
    const ok = await confirmDialog({ title: `IP-Set „${s.name}“ löschen?`, message: 'Das IP-Set muss leer sein und darf nicht mehr verwendet werden.', confirmText: 'Löschen', danger: true });
    if (!ok) return;
    await api.del(`/cluster/firewall/ipset/${enc(s.name)}`);
    if (selected === s.name) selected = null;
    toastOk('IP-Set gelöscht');
    load();
  };
  mount(el, h('div', { class: 'grid grid-list-detail' },
    card({ title: 'IP-Sets', actions: [btn('Erstellen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: createSet })], body: table.el, flush: true }),
    right));
  await load().catch((e) => table.setError(e));
}

function aliasesView(el) {
  const table = createTable({
    rowKey: (a) => a.name, search: true,
    empty: () => emptyState({ icon: 'tag', title: 'Keine Aliase', text: 'Aliase geben IP-Adressen oder Netzen einen Namen, der in Regeln verwendet werden kann.' }),
    columns: [
      { key: 'name', title: 'Name', sort: true, render: (a) => h('span', { class: 'cell-main mono' }, a.name) },
      { key: 'cidr', title: 'Adresse / Netz', sort: true, render: (a) => h('span', { class: 'mono' }, a.cidr) },
      { key: 'comment', title: 'Kommentar' },
      {
        key: 'a', title: '', className: 'col-actions',
        render: (a) => h('div', { class: 'row-actions' },
          btn('Bearbeiten', { iconOnly: true, icon: 'edit', size: 'sm', kind: 'ghost', onClick: () => edit(a) }),
          btn('Löschen', { iconOnly: true, icon: 'trash', size: 'sm', kind: 'ghost', onClick: () => remove(a) })),
      },
    ],
  });
  const load = async () => table.setRows((await api.get('/cluster/firewall/aliases')) || []);
  const fields = (a = {}) => [
    { name: 'name', label: 'Name', required: true, value: a.name || '', pattern: /^[A-Za-z][A-Za-z0-9\-_]+$/, patternMsg: 'Beginnt mit Buchstaben; Buchstaben, Ziffern, - und _' },
    { name: 'cidr', label: 'IP-Adresse oder Netz', required: true, value: a.cidr || '', placeholder: '10.0.0.0/8' },
    { name: 'comment', label: 'Kommentar', optional: true, value: a.comment || '' },
  ];
  const create = async () => {
    const r = await formDialog({ title: 'Alias erstellen', submitText: 'Erstellen', fields: fields(), onSubmit: (v) => api.post('/cluster/firewall/aliases', { name: v.name, cidr: v.cidr, comment: v.comment || undefined }) });
    if (r !== null) { toastOk('Alias erstellt'); load(); }
  };
  const edit = async (a) => {
    const r = await formDialog({ title: `Alias ${a.name}`, fields: fields(a), onSubmit: (v) => api.put(`/cluster/firewall/aliases/${enc(a.name)}`, { rename: v.name !== a.name ? v.name : undefined, cidr: v.cidr, comment: v.comment }) });
    if (r !== null) { toastOk('Alias gespeichert'); load(); }
  };
  const remove = async (a) => {
    const ok = await confirmDialog({ title: `Alias „${a.name}“ löschen?`, confirmText: 'Löschen', danger: true, message: 'Regeln, die den Alias verwenden, werden ungültig.' });
    if (!ok) return;
    await api.del(`/cluster/firewall/aliases/${enc(a.name)}`);
    toastOk('Alias gelöscht');
    load();
  };
  mount(el, card({ title: 'Aliase', actions: [btn('Alias erstellen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: create })], body: table.el, flush: true }));
  load().catch((e) => table.setError(e));
}

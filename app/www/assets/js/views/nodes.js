// Hosts: list and detail (overview, shell, services, updates, disks, firewall, syslog, system, tasks)

import {
  h, mount, btn, card, cell2, faint, pageHeader, createTable, menuButton, moreMenu, refreshBtn, formDialog, confirmDialog, toastOk, toast, alertBox, badge, emptyState,
  tabsNav, meter, statusEl, kv, segmented, stat, nodeStatus, loading, infoDialog, icon,
} from '../ui.js';
import { api, cloud, can, context } from '../api.js';
import { connectionOfNode, hostView, resources, trackTask } from '../store.js';
import { timeChart, TIMEFRAMES } from '../charts.js';
import { enc, fmtBytes, fmtPct, fmtUptime, sortBy, sumBy, uniq, updateParams } from '../util.js';
import { consoleFrame, consoleUrl, migrationDialog, openConsoleWindow } from './guest-actions.js';
import { addButton, deviceKinds, deviceSection } from './devices.js';
import { firewallPanel } from './firewall.js';
import { taskTable } from './tasks.js';

const nodeUrl = (node, tab) => `#/node/${enc(node)}${tab ? `/${tab}` : ''}`;
const mono = (text) => h('span', { class: 'mono' }, text);
const openShell = (node) => openConsoleWindow({ type: 'shell', node, mode: 'xtermjs' });

/** Menu items for the instances and the power state of a host. */
const powerItems = (node) => [
  { label: 'Alle Instanzen starten', icon: 'play', onClick: () => bulkGuests(node, 'startall') },
  { label: 'Alle Instanzen stoppen', icon: 'stop', danger: true, onClick: () => bulkGuests(node, 'stopall') },
  'sep',
  { label: 'Host neu starten', icon: 'restart', danger: true, onClick: () => powerNode(node, 'reboot') },
  { label: 'Host herunterfahren', icon: 'power', danger: true, onClick: () => powerNode(node, 'shutdown') },
];

/** Menu of a host. */
export const nodeItems = (n) => [
  { label: 'Öffnen', icon: 'cpu', href: nodeUrl(n.node) },
  { label: 'Shell öffnen', icon: 'terminal', disabled: n.status !== 'online', onClick: () => openShell(n.node) },
  'sep', ...powerItems(n.node),
];

/* ------------------------------------------------------------------------
   List
   ------------------------------------------------------------------------ */
async function listPage(ctx) {
  ctx.setTitle('Hosts');
  const info = h('div', { class: 'grid grid-4 mb-16' });
  const table = createTable({
    rowKey: (n) => n.node, defaultSort: { key: 'node', dir: 'asc' },
    onRowClick: (n) => { location.hash = nodeUrl(n.node); },
    rowMenu: nodeItems,
    columns: [
      { key: 'node', title: 'Host', sort: true, render: (n) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon vm' }, icon('cpu', 16)), cell2(n.node, n.ip || '', nodeUrl(n.node))) },
      { key: 'status', title: 'Status', sort: true, render: nodeStatus },
      { key: 'cpu', title: 'CPU', sort: (n) => n.cpu, width: '170px', render: (n) => (n.status === 'online' ? meter({ frac: n.cpu, text: `${fmtPct(n.cpu)} von ${n.maxcpu} Kernen` }) : '–') },
      { key: 'mem', title: 'Arbeitsspeicher', sort: (n) => n.mem / (n.maxmem || 1), width: '190px', render: (n) => (n.maxmem ? meter({ frac: n.mem / n.maxmem, text: `${fmtBytes(n.mem)} / ${fmtBytes(n.maxmem)}` }) : '–') },
      { key: 'disk', title: 'Root-Disk', sort: (n) => n.disk / (n.maxdisk || 1), width: '190px', render: (n) => (n.maxdisk ? meter({ frac: n.disk / n.maxdisk, text: `${fmtBytes(n.disk)} / ${fmtBytes(n.maxdisk)}` }) : '–') },
      { key: 'guests', title: 'Instanzen', align: 'right', render: (n) => String(resources.guests().filter((g) => g.node === n.node && !g.template).length) },
      { key: 'uptime', title: 'Laufzeit', sort: true, render: (n) => (n.uptime ? fmtUptime(n.uptime) : '–') },
    ],
    rowActions: (n) => [btn('Shell', { size: 'sm', icon: 'terminal', disabled: n.status !== 'online', onClick: () => openShell(n.node) }), moreMenu(() => nodeItems(n))],
  });
  const [cluster, kinds] = await Promise.all([api.get('/cluster/status').catch(() => null).then((r) => r || []), deviceKinds()]);
  const devices = deviceSection(kinds);
  const clusterEntry = cluster.find((x) => x.type === 'cluster');
  const ipOf = new Map(cluster.filter((x) => x.type === 'node').map((x) => [x.name, x.ip]));
  mount(ctx.el,
    pageHeader({ title: 'Hosts', icon: 'cpu',
      actions: can('appliance', 'Sys.Audit') ? addButton(kinds, { href: '#/connections?add=1' }, devices.load) : null,
      subtitle: !hostView.node && context.list.length > 1 ? 'Alle Verbindungen' : clusterEntry ? `Cluster „${clusterEntry.name}“ · ${clusterEntry.quorate ? 'Quorum vorhanden' : 'KEIN Quorum'}` : 'Einzelner Host (kein Cluster)' }),
    info,
    card({ body: table.el, flush: true }), devices.el);
  if (!hostView.node && kinds.length) ctx.poll(devices.load, 15000);
  ctx.onCleanup(resources.subscribe((raw) => {
    const d = hostView.rows(raw);
    const nodes = resources.nodes(d).map((n) => ({ ...n, ip: ipOf.get(n.node) }));
    table.setRows(nodes);
    const online = nodes.filter((n) => n.status === 'online');
    const guests = resources.guests(d).filter((g) => !g.template);
    mount(info,
      stat({ label: 'Hosts', value: `${online.length} / ${nodes.length}`, sub: 'online', icon: 'server' }),
      stat({ label: 'CPU-Kerne', value: String(sumBy(online, (n) => n.maxcpu)), icon: 'cpu' }),
      stat({ label: 'Arbeitsspeicher', value: fmtBytes(sumBy(online, (n) => n.maxmem)), icon: 'memory' }),
      stat({ label: 'Instanzen', value: String(guests.length), sub: `${guests.filter((g) => g.status === 'running').length} laufen`, icon: 'layers' }));
  }));
}

/* ------------------------------------------------------------------------
   Detail
   ------------------------------------------------------------------------ */
async function powerNode(node, command) {
  const label = command === 'reboot' ? 'neu starten' : 'herunterfahren';
  const ok = await confirmDialog({
    title: `Host ${node} ${label}?`, danger: true, confirmText: command === 'reboot' ? 'Neu starten' : 'Herunterfahren', typeToConfirm: node,
    message: `Alle laufenden Instanzen auf ${node} werden heruntergefahren. ${command === 'shutdown' ? 'Der Host muss danach manuell (oder per IPMI) eingeschaltet werden. ' : ''}Diese Oberfläche ist währenddessen nicht erreichbar, falls sie auf diesem Host läuft.`,
  });
  if (!ok) return;
  await api.post(`/nodes/${enc(node)}/status`, { command });
  toast({ kind: 'warning', title: `Host wird ${command === 'reboot' ? 'neu gestartet' : 'heruntergefahren'}` });
}

async function bulkGuests(node, action) {
  const start = action === 'startall';
  const title = start ? 'Alle Instanzen starten' : 'Alle Instanzen stoppen';
  const ok = await confirmDialog({
    title: `${title}?`, danger: !start, confirmText: title,
    message: start ? `Startet alle Instanzen auf ${node} mit aktiviertem Autostart.` : `Betrifft alle laufenden Instanzen auf ${node}.`,
    checks: start ? [{ name: 'force', label: 'Auch Instanzen ohne Autostart starten', checked: false }] : undefined,
  });
  if (!ok) return;
  trackTask(await api.post(`/nodes/${enc(node)}/${action}`, { force: ok.force || undefined }), { title });
}

async function setNodeMaintenance(node, current) {
  if (current.state === 'maintenance' || current.state === 'error') {
    const ok = await confirmDialog({
      title: `Wartungsmodus auf ${node} beenden?`, confirmText: 'Beenden',
      message: current.state === 'error'
        ? `Die Drain-Migration ist mit ${current.errors?.length || 0} Fehler(n) beendet. Auf dem Host können noch Instanzen liegen. Der Host wird wieder als Ziel für neue Instanzen freigegeben.`
        : 'Der Host wird wieder als Ziel für neue Instanzen freigegeben.',
    });
    if (!ok) return;
    await cloud.del(`/cloud/maintenance/${enc(node)}`);
    toastOk('Wartungsmodus beendet');
    return;
  }
  const others = resources.onlineNodes().filter((n) => n.node !== node);
  const states = await Promise.all(others.map((n) => cloud.get(`/cloud/maintenance/${enc(n.node)}`).catch(() => ({ state: 'normal' }))));
  const available = others.filter((_n, i) => !['draining', 'maintenance', 'error'].includes(states[i].state));
  if (!available.length) throw new Error('Kein anderer online Host außerhalb des Wartungsmodus verfügbar.');
  const remote = (target) => connectionOfNode(target) !== connectionOfNode(node);
  const choice = await migrationDialog({
    title: `Host ${node} in Wartungsmodus versetzen`, submitText: 'Ziel auswählen',
    intro: `Alle ${resources.guests().filter((g) => g.node === node).length} Instanz(en) werden auf einen anderen Host migriert. Erst nach erfolgreichem Abschluss bleibt ${node} für neue Instanzen gesperrt.`,
    targets: available.map((n) => [n.node, `${n.node} · ${remote(n.node) ? 'andere Verbindung' : 'gleiche Verbindung'}`]),
    value: available[0].node, remote, onSubmit: (v) => v,
  });
  if (!choice) return;
  const confirmed = await confirmDialog({
    title: `Migration von ${node} starten?`, confirmText: 'Wartungsmodus starten', typeToConfirm: node,
    message: `Alle Instanzen werden nacheinander auf ${choice.target} migriert. Währenddessen nimmt ${node} keine neuen Instanzen an. Die Migration kann je nach belegtem Speicher dauern.`,
  });
  if (!confirmed) return;
  await cloud.post(`/cloud/maintenance/${enc(node)}`, choice);
  toast({ kind: 'info', title: `Wartungsmigration für ${node} gestartet`, text: `Zielhost: ${choice.target}` });
}

async function detailPage(ctx) {
  const node = ctx.params.node;
  const tab = ctx.params.tab || 'overview';
  ctx.setTitle(`Host ${node}`);
  const body = h('div');
  const headerHost = h('div');
  let maintenance = { state: 'normal' };
  let timer;

  const connection = context.list.find((c) => c.id === connectionOfNode(node));
  const renderHeader = () => {
    const n = resources.nodes().find((x) => x.node === node);
    const { state, completed = 0, total = 0, errors = [] } = maintenance;
    mount(headerHost, pageHeader({
      title: node, icon: 'server',
      crumbs: [...(can('appliance', 'Sys.Audit') && connection ? [['Hosts & Cluster', '#/connections'], [connection.name, `#/connection/${enc(connection.id)}`]] : [['Hosts', '#/nodes']]), [node]],
      status: n ? nodeStatus(n) : null,
      subtitle: [n?.uptime && `Laufzeit ${fmtUptime(n.uptime)}`, {
        draining: `Wartungsmigration ${completed} / ${total}`, maintenance: 'Wartungsmodus aktiv', error: `Wartungsmigration mit ${errors.length} Fehler(n)`,
      }[state]].filter(Boolean).join(' · ') || null,
      actions: [
        can('nodes', 'Sys.Modify') ? btn({ draining: 'Migration läuft', normal: 'Wartungsmodus' }[state] || 'Wartung beenden', {
          icon: state === 'normal' ? 'migrate' : 'check', size: 'sm', disabled: state === 'draining', title: state === 'draining' ? 'Die Drain-Migration läuft' : null,
          onClick: async () => { await setNodeMaintenance(node, maintenance); await refreshMaintenance(); },
        }) : null,
        state === 'error' ? btn('Fehler anzeigen', { size: 'sm', kind: 'ghost', icon: 'alert', onClick: () => infoDialog({
          title: `Wartungsmigration auf ${node}`,
          body: h('ul', { class: 'list' }, errors.map((e) => h('li', null, h('strong', null, e.name || (e.vmid ? `VM/CT ${e.vmid}` : 'Fehler')), `: ${e.message}`))),
        }) }) : null,
        btn('Shell', { icon: 'terminal', href: nodeUrl(node, 'shell') }),
        menuButton('Energie', powerItems(node), { icon: 'power' }),
      ],
    }));
  };
  const refreshMaintenance = async () => {
    maintenance = await cloud.get(`/cloud/maintenance/${enc(node)}`).catch(() => ({ state: 'normal' }));
    if (!ctx.alive) return;
    renderHeader();
    clearTimeout(timer);
    if (maintenance.state === 'draining') timer = setTimeout(refreshMaintenance, 3000);
  };
  renderHeader();
  mount(ctx.el, headerHost, tabsNav(Object.entries(TABS).map(([id, [label]]) => ({ id, label, href: nodeUrl(node, id === 'overview' ? '' : id) })), tab), body);
  ctx.onCleanup(resources.subscribe(renderHeader));
  ctx.onCleanup(() => clearTimeout(timer));
  refreshMaintenance();

  const [, fn] = TABS[tab] || TABS.overview;
  await fn(body, node, ctx);
}

async function overviewTab(el, node, ctx) {
  const statusHost = h('div', { class: 'grid grid-4 mb-16' });
  const details = h('div');
  let timeframe = 'hour';
  const chart = (kind, ...series) => timeChart({ kind, height: 170, series: series.map(([key, label], i) => ({ key, label, color: `var(--series-${i + 1})` })) });
  const cpu = chart('percent', ['cpu', 'CPU'], ['iowait', 'IO-Wartezeit']);
  const mem = chart('bytes', ['memused', 'Belegt']);
  const net = chart('rate', ['netin', 'Eingehend'], ['netout', 'Ausgehend']);
  const load = chart('number', ['loadavg', 'Load (1 min)']);
  const charts = [['CPU', cpu], ['Arbeitsspeicher', mem], ['Netzwerk', net], ['Systemlast', load]];
  ctx.onCleanup(() => charts.forEach(([, c]) => c.destroy()));

  const loadCharts = async () => {
    const data = sortBy((await api.get(`/nodes/${enc(node)}/rrddata`, { timeframe, cf: 'AVERAGE' })) || [], (x) => x.time);
    if (!ctx.alive) return;
    const last = data.findLast((x) => x.memtotal);
    cpu.update(data);
    mem.update(data, last ? { value: last.memtotal, label: 'Gesamt' } : null);
    net.update(data);
    load.update(data, last?.maxcpu ? { value: last.maxcpu, label: 'Kerne' } : null);
  };

  const loadStatus = async () => {
    const s = await api.get(`/nodes/${enc(node)}/status`);
    if (!ctx.alive) return;
    const ci = s.cpuinfo || {};
    const usage = (title, frac, text) => card({ body: h('div', null, h('div', { class: 'small muted mb-8' }, title), text ? meter({ frac, text, size: 'lg' }) : faint(`kein ${title}`)) });
    const space = (title, { used, total } = {}) => usage(title, used / total, total ? `${fmtBytes(used)} / ${fmtBytes(total)}` : '');
    mount(statusHost, usage('CPU', s.cpu, `${fmtPct(s.cpu)} · ${ci.cpus} Threads`), space('Arbeitsspeicher', s.memory), space('Root-Dateisystem', s.rootfs), space('Swap', s.swap));
    mount(details, card({
      title: 'Systeminformationen',
      body: kv([
        ['Proxmox VE', String(s.pveversion || '').replace('pve-manager/', '')],
        ['Kernel', s['current-kernel'] ? s['current-kernel'].release : s.kversion],
        ['CPU', ci.model || '–'],
        ['Topologie', `${ci.sockets} Sockel · ${ci.cores} Kerne · ${ci.cpus} Threads`],
        ['Load Average', (s.loadavg || []).join(' · ')],
        ['IO-Wartezeit', fmtPct(s.wait || 0)],
        ['Boot-Modus', s['boot-info'] ? (s['boot-info'].mode === 'efi' ? `UEFI${s['boot-info'].secureboot ? ' (Secure Boot)' : ''}` : 'Legacy BIOS') : '–'],
        ['KSM geteilt', s.ksm ? fmtBytes(s.ksm.shared) : '–'],
        ['Laufzeit', fmtUptime(s.uptime)],
      ]),
    }));
  };

  mount(el, statusHost,
    h('div', { class: 'grid grid-main-side' },
      card({
        title: 'Auslastung',
        actions: [segmented(TIMEFRAMES, timeframe, (v) => { timeframe = v; loadCharts(); }, { size: 'sm' })],
        body: h('div', { class: 'grid grid-2' }, charts.map(([title, c]) => h('div', null, h('div', { class: 'strong mb-8' }, title), c.el))),
      }),
      details));
  ctx.poll(loadStatus, 5000);
  ctx.poll(loadCharts, 60000);
}

async function shellTab(el, node) {
  let mode = localStorage.getItem('pvecloud-shell-mode') || 'xtermjs';
  const { frame, load, buttons } = consoleFrame('Shell', () => ({ type: 'shell', node, mode }));
  mount(el, card({
    title: `Shell auf ${node}`, subtitle: 'Angemeldet als Ihr Proxmox-Benutzer (root@pam erhält eine Root-Shell)',
    actions: [
      segmented([['xtermjs', 'xterm.js'], ['novnc', 'noVNC']], mode, (m) => { mode = m; localStorage.setItem('pvecloud-shell-mode', m); load(); }, { size: 'sm' }),
      buttons,
    ],
    body: frame, flush: true,
  }));
  load();
}

async function servicesTab(el, node, ctx) {
  const table = createTable({
    rowKey: (s) => s.service, search: true, defaultSort: { key: 'service', dir: 'asc' },
    columns: [
      { key: 'service', title: 'Dienst', sort: true, render: (s) => cell2(mono(s.name || s.service), s.desc || '') },
      { key: 'state', title: 'Status', sort: true, render: (s) => (s.state === 'running' ? statusEl('Läuft', 'ok') : s.state === 'dead' || s.state === 'stopped' ? statusEl('Gestoppt', 'off') : statusEl(s.state || s['active-state'] || '–', s['active-state'] === 'failed' ? 'err' : 'warn')) },
      { key: 'unit-state', title: 'Autostart', sort: true, render: (s) => (s['unit-state'] === 'enabled' ? 'aktiviert' : s['unit-state'] || '–') },
    ],
    rowActions: (s) => moreMenu([
      { label: 'Starten', icon: 'play', disabled: s.state === 'running', onClick: () => act(s, 'start') },
      { label: 'Neu starten', icon: 'restart', onClick: () => act(s, 'restart') },
      { label: 'Neu laden', icon: 'refresh', disabled: s.state !== 'running', onClick: () => act(s, 'reload') },
      'sep',
      { label: 'Stoppen', icon: 'stop', danger: true, disabled: s.state !== 'running', onClick: () => act(s, 'stop') },
    ]),
  });
  const act = async (s, cmd) => {
    if (cmd === 'stop' || ['pveproxy', 'pvedaemon', 'pve-cluster', 'corosync'].includes(s.service)) {
      const ok = await confirmDialog({ title: `Dienst ${s.service} ${{ start: 'starten', restart: 'neu starten', reload: 'neu laden', stop: 'stoppen' }[cmd]}?`, message: 'Wichtige Proxmox-Dienste zu stoppen kann den Host bzw. diese Oberfläche unerreichbar machen.', confirmText: 'Fortfahren', danger: true });
      if (!ok) return;
    }
    const upid = await api.post(`/nodes/${enc(node)}/services/${enc(s.service)}/${cmd}`);
    if (await trackTask(upid, { quietSuccess: true })) toastOk('Erledigt');
    load();
  };
  const load = () => table.load(() => api.get(`/nodes/${enc(node)}/services`));
  mount(el, card({ title: 'Systemdienste', actions: [refreshBtn(load)], body: table.el, flush: true }));
  ctx.poll(load, 10000);
}

async function updatesTab(el, node) {
  const repoHost = h('div');
  const table = createTable({
    rowKey: (p) => p.Package, search: true, defaultSort: { key: 'Package', dir: 'asc' },
    empty: () => emptyState({ icon: 'checkCircle', title: 'System ist aktuell', text: 'Es sind keine Updates verfügbar. Aktualisieren Sie die Paketlisten, um nach neuen Versionen zu suchen.' }),
    columns: [
      { key: 'Package', title: 'Paket', sort: true, render: (p) => cell2(mono(p.Package), p.Title || '') },
      { key: 'OldVersion', title: 'Installiert', render: (p) => h('span', { class: 'mono small' }, p.OldVersion || '–') },
      { key: 'Version', title: 'Neu', render: (p) => h('span', { class: 'mono small strong' }, p.Version) },
      { key: 'Origin', title: 'Quelle', sort: true },
      { key: 'Priority', title: 'Priorität', sort: true, render: (p) => (p.Priority === 'required' || p.Priority === 'important' ? badge(p.Priority, 'warning') : p.Priority) },
    ],
  });
  const load = () => table.load(() => api.get(`/nodes/${enc(node)}/apt/update`));
  const refresh = async () => {
    const upid = await api.post(`/nodes/${enc(node)}/apt/update`);
    toast({ kind: 'info', title: 'Paketlisten werden aktualisiert' });
    await trackTask(upid, { title: 'Paketlisten aktualisieren' });
    load();
  };
  const upgrade = () => {
    const frame = h('iframe', { class: 'console-frame', title: 'Upgrade', src: consoleUrl({ type: 'upgrade', node, mode: 'xtermjs' }) });
    infoDialog({ title: `Upgrade auf ${node}`, size: 'xl', body: h('div', null, h('p', { class: 'small muted mb-8' }, 'Führt „apt-get dist-upgrade“ aus. Bestätigen Sie die Abfrage im Terminal mit „Y“.'), frame) });
  };
  const loadRepos = async () => {
    try {
      const r = await api.get(`/nodes/${enc(node)}/apt/repositories`);
      const infos = (r.infos || []).filter((i) => i.kind === 'warning' || i.kind === 'error');
      const std = (r['standard-repos'] || []).filter((s) => s.status === 1).map((s) => s.name);
      mount(repoHost, h('div', { class: 'mb-16' }, card({
        title: 'Paketquellen',
        body: h('div', { class: 'flex-col gap-12' },
          kv([['Aktive Proxmox-Repositories', std.length ? std.join(', ') : 'keine']]),
          infos.slice(0, 5).map((i) => alertBox(i.kind === 'error' ? 'danger' : 'warning', i.message))),
      })));
    } catch { /* ignore */ }
  };
  mount(el, repoHost, card({
    title: 'Verfügbare Updates',
    actions: [btn('Paketlisten aktualisieren', { size: 'sm', icon: 'refresh', onClick: refresh }), btn('Upgrade durchführen', { size: 'sm', icon: 'download', kind: 'primary', onClick: upgrade })],
    body: table.el, flush: true,
  }));
  load();
  loadRepos();
}

async function disksTab(el, node) {
  const table = createTable({
    rowKey: (d) => d.devpath, defaultSort: { key: 'devpath', dir: 'asc' },
    columns: [
      { key: 'devpath', title: 'Gerät', sort: true, render: (d) => cell2(mono(d.devpath), [d.vendor, d.model].filter((x) => x && x !== 'unknown').join(' ')) },
      { key: 'type', title: 'Typ', sort: true, render: (d) => (d.type === 'unknown' ? '–' : String(d.type).toUpperCase()) },
      { key: 'size', title: 'Größe', align: 'right', sort: true, render: (d) => fmtBytes(d.size) },
      { key: 'used', title: 'Verwendung', render: (d) => d.used || faint('frei') },
      { key: 'health', title: 'S.M.A.R.T.', render: (d) => (d.health === 'PASSED' || d.health === 'OK' ? statusEl(d.health, 'ok') : d.health && d.health !== 'UNKNOWN' ? statusEl(d.health, 'err') : faint()) },
      { key: 'wearout', title: 'Verschleiß', render: (d) => (typeof d.wearout === 'number' ? `${100 - d.wearout} % verbraucht` : '–') },
      { key: 'serial', title: 'Seriennummer', render: (d) => h('span', { class: 'mono small' }, d.serial || '') },
    ],
    rowActions: (d) => moreMenu([
      { label: 'S.M.A.R.T.-Werte', icon: 'activity', onClick: () => smart(d) },
      { label: 'Mit GPT initialisieren', icon: 'disk', disabled: !!d.used || !!Number(d.gpt), onClick: () => initGpt(d) },
      'sep',
      { label: 'Disk löschen (wipe)', icon: 'trash', danger: true, disabled: !!d.used && d.used !== 'partitions', onClick: () => wipe(d) },
    ]),
  });
  const poolsHost = h('div', { class: 'mt-16' });
  const disks = `/nodes/${enc(node)}/disks`;
  const listDisks = async () => (await api.get(`${disks}/list`, { 'include-partitions': 0 })) || [];
  const load = async () => {
    await table.load(listDisks);
    const [lvm, thin, zfs, dirs] = await Promise.all(['lvm', 'lvmthin', 'zfs', 'directory'].map((kind) => api.get(`${disks}/${kind}`).catch(() => null)));
    const rows = [];
    const pools = createTable({
      rowKey: (r) => `${r[0]}/${r[1]}`, footer: false, empty: () => emptyState({ icon: 'database', title: 'Keine Pools', text: 'Erstellen Sie auf einer freien Disk ein Verzeichnis, LVM-Thin oder ZFS.' }),
      columns: [
        { key: 0, title: 'Typ' }, { key: 1, title: 'Name', render: (r) => mono(r[1]) }, { key: 2, title: 'Größe', render: (r) => (r[2] ? fmtBytes(r[2]) : '–') },
        { key: 3, title: 'Belegung', width: '220px', render: (r) => (r[2] ? meter({ frac: (r[3] || 0) / r[2], text: fmtBytes(r[3] || 0) }) : '–') }, { key: 4, title: 'Info' },
      ],
    });
    for (const vg of lvm?.children || []) rows.push(['LVM', vg.name, vg.size, vg.size - vg.free]);
    for (const t of thin || []) rows.push(['LVM-Thin', `${t.vg}/${t.lv}`, t.lv_size, t.used]);
    for (const z of zfs || []) rows.push(['ZFS', z.name, z.size, z.alloc, z.health]);
    for (const d of dirs || []) rows.push(['Verzeichnis', d.path, null, null, d.device]);
    pools.setRows(rows);
    mount(poolsHost, card({
      title: 'Volumes & Pools', actions: [menuButton('Erstellen', [
        { label: 'Verzeichnis (ext4/xfs)', icon: 'folder', onClick: () => createOn('directory') },
        { label: 'LVM-Thin', icon: 'layers', onClick: () => createOn('lvmthin') },
        { label: 'ZFS-Pool', icon: 'database', onClick: () => createOn('zfs') },
      ], { size: 'sm', icon: 'plus' })],
      body: pools.el,
      flush: true,
    }));
  };
  const smart = async (d) => {
    const s = await api.get(`${disks}/smart`, { disk: d.devpath });
    let content;
    if (s.text) {
      content = h('pre', { class: 'code-block' }, s.text);
    } else {
      const t = createTable({
        rowKey: (a) => String(a.id), footer: false, compact: true, empty: 'Keine S.M.A.R.T.-Attribute verfügbar.',
        columns: [{ key: 'id', title: 'ID' }, { key: 'name', title: 'Attribut' }, { key: 'value', title: 'Wert' }, { key: 'worst', title: 'Schlechtester' }, { key: 'threshold', title: 'Schwelle' }, { key: 'raw', title: 'Rohwert' }],
      });
      t.setRows(s.attributes || []);
      content = h('div', { class: 'flex-col gap-12' }, kv([['Status', s.health || '–']]), t.el);
    }
    infoDialog({ title: `S.M.A.R.T. – ${d.devpath}`, size: 'lg', body: content });
  };
  const initGpt = async (d) => {
    if (!await confirmDialog({ title: `${d.devpath} initialisieren?`, message: 'Schreibt eine leere GPT-Partitionstabelle auf die Disk.', confirmText: 'Initialisieren', danger: true })) return;
    await trackTask(await api.post(`${disks}/initgpt`, { disk: d.devpath }));
    load();
  };
  const wipe = async (d) => {
    if (!await confirmDialog({ title: `${d.devpath} löschen?`, message: 'Alle Partitionen und Daten auf dieser Disk werden unwiderruflich gelöscht.', confirmText: 'Disk löschen', danger: true, typeToConfirm: d.devpath })) return;
    await trackTask(await api.put(`${disks}/wipedisk`, { disk: d.devpath }));
    load();
  };
  const createOn = async (kind) => {
    const free = (await listDisks()).filter((d) => !d.used);
    if (!free.length) { toast({ kind: 'warning', title: 'Keine freie Disk', text: 'Es ist keine unbenutzte Disk vorhanden. Löschen (wipe) Sie ggf. zuerst eine Disk.' }); return; }
    const opts = free.map((d) => [d.devpath, `${d.devpath} – ${fmtBytes(d.size)} ${d.model || ''}`]);
    const fields = [
      { name: 'name', label: 'Name', required: true, pattern: /^[a-zA-Z][a-zA-Z0-9\-_.]*$/, patternMsg: 'Beginnt mit Buchstaben', half: true },
      kind === 'zfs'
        ? { name: 'devices', label: 'Disks', type: 'multiselect', options: opts, required: true, height: '160px' }
        : { name: 'device', label: 'Disk', type: 'select', options: opts, required: true, half: true },
      kind === 'directory' ? { name: 'filesystem', label: 'Dateisystem', type: 'select', options: ['ext4', 'xfs'], half: true } : null,
      kind === 'zfs' ? { name: 'raidlevel', label: 'RAID-Level', type: 'select', options: [['single', 'Single'], ['mirror', 'Mirror'], ['raid10', 'RAID10'], ['raidz', 'RAIDZ'], ['raidz2', 'RAIDZ2'], ['raidz3', 'RAIDZ3']], half: true } : null,
      kind === 'zfs' ? { name: 'compression', label: 'Komprimierung', type: 'select', options: [['on', 'on (lz4)'], ['zstd', 'zstd'], ['off', 'aus']], value: 'on', half: true } : null,
      { name: 'add_storage', type: 'checkbox', label: 'Als Speicher hinzufügen', value: true },
    ];
    const r = await formDialog({
      title: { directory: 'Verzeichnis erstellen', lvmthin: 'LVM-Thin erstellen', zfs: 'ZFS-Pool erstellen' }[kind], icon: 'database', submitText: 'Erstellen', danger: true,
      intro: alertBox('warning', 'Die gewählten Disks werden dabei vollständig überschrieben.'),
      fields,
      onSubmit: ({ devices, ...v }) => api.post(`${disks}/${kind}`, { ...v, devices: devices?.join(',') }),
    });
    if (r) { await trackTask(r); load(); }
  };
  mount(el, card({ title: 'Physische Disks', actions: [refreshBtn(load)], body: table.el, flush: true }), poolsHost);
  load();
}

function fwTab(el, node) {
  mount(el, firewallPanel({ base: `/nodes/${enc(node)}/firewall`, scope: 'node', node }));
}

async function syslogTab(el, node, ctx) {
  const pre = h('pre', { class: 'log', style: { height: 'calc(100vh - 330px)', minHeight: '360px' } }, loading());
  const filterInput = h('input', { class: 'input', type: 'search', placeholder: 'Filtern …', style: { maxWidth: '260px' } });
  let lines = [];
  let follow = true;
  let live = true;
  const render = () => {
    const f = filterInput.value.trim().toLowerCase();
    pre.textContent = (f ? lines.filter((l) => l.toLowerCase().includes(f)) : lines).join('\n');
    if (follow) pre.scrollTop = pre.scrollHeight;
  };
  pre.addEventListener('scroll', () => { follow = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30; });
  filterInput.addEventListener('input', render);
  const load = async () => {
    if (!live && lines.length) return;
    try { lines = (await api.get(`/nodes/${enc(node)}/journal`, { lastentries: 1000 })) || []; render(); } catch (e) { pre.textContent = e.message; }
  };
  mount(el, card({
    title: 'Systemprotokoll (journal)',
    actions: [filterInput, segmented([['live', 'Live'], ['pause', 'Pausiert']], 'live', (v) => { live = v === 'live'; if (live) load(); }, { size: 'sm' })],
    body: pre, flush: true,
  }));
  ctx.poll(load, 5000);
}

async function systemTab(el, node) {
  const dnsHost = h('div');
  const timeHost = h('div');
  const certHost = h('div');
  const loadDns = async () => {
    const d = await api.get(`/nodes/${enc(node)}/dns`);
    mount(dnsHost, card({
      title: 'DNS',
      actions: [btn('Bearbeiten', {
        size: 'sm', icon: 'edit',
        onClick: async () => {
          const r = await formDialog({
            title: 'DNS-Einstellungen',
            fields: [
              { name: 'search', label: 'Suchdomäne', required: true },
              ...[1, 2, 3].map((i) => ({ name: `dns${i}`, label: `DNS-Server ${i}`, optional: true })),
            ],
            values: d,
            onSubmit: (v) => api.put(`/nodes/${enc(node)}/dns`, updateParams(v, d)),
          });
          if (r) { toastOk('DNS gespeichert'); loadDns(); }
        },
      })],
      body: kv([['Suchdomäne', d.search || '–'], ['DNS-Server', [d.dns1, d.dns2, d.dns3].filter(Boolean).join(', ') || '–']]),
    }));
  };
  const loadTime = async () => {
    const t = await api.get(`/nodes/${enc(node)}/time`);
    const clock = (sec) => new Date(sec * 1000).toISOString().replace('T', ' ').slice(0, 19);
    mount(timeHost, card({
      title: 'Zeit',
      actions: [btn('Zeitzone ändern', {
        size: 'sm', icon: 'clock',
        onClick: async () => {
          const zones = (typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : ['Europe/Berlin', 'UTC']);
          const r = await formDialog({
            title: 'Zeitzone',
            fields: [{ name: 'timezone', label: 'Zeitzone', type: 'select', options: uniq(['UTC', ...zones]), value: t.timezone }],
            onSubmit: (v) => api.put(`/nodes/${enc(node)}/time`, v),
          });
          if (r) { toastOk('Zeitzone gespeichert'); loadTime(); }
        },
      })],
      body: kv([['Zeitzone', t.timezone], ['Lokale Zeit', clock(t.localtime)], ['UTC', clock(t.time)]]),
    }));
  };
  const loadCerts = async () => {
    const list = (await api.get(`/nodes/${enc(node)}/certificates/info`)) || [];
    mount(certHost, card({
      title: 'Zertifikate',
      body: h('div', { class: 'flex-col gap-12' }, sortBy(list, (c) => c.filename).map((c) => kv([
        ['Datei', mono(c.filename)],
        ['Aussteller', c.issuer],
        ['Gültig bis', new Date(c.notafter * 1000).toLocaleDateString('de-DE')],
        ['Namen', (c.san || []).join(', ')],
        ['Fingerprint', h('span', { class: 'mono small', style: { wordBreak: 'break-all' } }, c.fingerprint)],
      ]))),
    }));
  };
  mount(el, h('div', { class: 'grid grid-2' }, h('div', { class: 'flex-col gap-16' }, dnsHost, timeHost), certHost));
  for (const [load, host] of [[loadDns, dnsHost], [loadTime, timeHost], [loadCerts, certHost]]) load().catch((e) => mount(host, alertBox('danger', e.message)));
}

function tasksTab(el, node, ctx) {
  const t = taskTable({ node, limit: 200, title: `Aufgaben auf ${node}` });
  ctx.onCleanup(t.destroy);
  mount(el, t.el);
}

const TABS = {
  overview: ['Übersicht', overviewTab], shell: ['Shell', shellTab], services: ['Dienste', servicesTab], updates: ['Updates', updatesTab], disks: ['Disks', disksTab],
  firewall: ['Firewall', fwTab], syslog: ['Systemprotokoll', syslogTab], system: ['System', systemTab], tasks: ['Aufgaben', tasksTab],
};

export default (ctx) => (ctx.params.node ? detailPage(ctx) : listPage(ctx));

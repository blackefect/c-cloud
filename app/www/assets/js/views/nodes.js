// Hosts: list and detail (overview, shell, services, updates, disks, firewall, syslog, system, tasks)

import {
  h, mount, btn, card, pageHeader, createTable, menuButton, formDialog, confirmDialog, toastOk, toast, alertBox, badge, emptyState, showContextMenu,
  tabsNav, meter, statusEl, kv, segmented, stat, nodeStatus, loading, infoDialog,
} from '../ui.js';
import { api, cloud, can, context } from '../api.js';
import { hostView, resources, trackTask } from '../store.js';
import { timeChart, TIMEFRAMES } from '../charts.js';
import { fmtBytes, fmtPct, fmtUptime, sortBy } from '../util.js';
import { consoleUrl, openConsoleWindow } from './guest-actions.js';
import { addPbs, renderPbs } from './pbs.js';
import { firewallPanel } from './firewall.js';
import { taskTable } from './tasks.js';

const enc = encodeURIComponent;

/* ------------------------------------------------------------------------
   List
   ------------------------------------------------------------------------ */
async function listPage(ctx) {
  ctx.setTitle('Hosts');
  const info = h('div', { class: 'grid grid-4 mb-16' });
  const backups = h('div', { class: 'mt-16' });
  const refreshBackups = () => renderPbs(backups, context.list, can('appliance', 'Sys.Modify'));
  const table = createTable({
    rowKey: (n) => n.node, defaultSort: { key: 'node', dir: 'asc' },
    onRowClick: (n) => { location.hash = `#/node/${enc(n.node)}`; },
    onRowContextMenu: (n, e) => showContextMenu(e.clientX, e.clientY, [
      { label: 'Host öffnen', icon: 'server', onClick: () => { location.hash = `#/node/${enc(n.node)}`; } },
      { label: 'Shell öffnen', icon: 'terminal', disabled: n.status !== 'online', onClick: () => openConsoleWindow({ type: 'shell', node: n.node, mode: 'xtermjs' }) },
      'sep',
      { label: 'Alle Instanzen starten', icon: 'play', onClick: () => bulkGuests(n.node, 'startall') },
      { label: 'Alle Instanzen stoppen', icon: 'stop', danger: true, onClick: () => bulkGuests(n.node, 'stopall') },
      'sep',
      { label: 'Host neu starten', icon: 'restart', danger: true, onClick: () => powerNode(n.node, 'reboot') },
      { label: 'Host herunterfahren', icon: 'power', danger: true, onClick: () => powerNode(n.node, 'shutdown') },
    ]),
    columns: [
      { key: 'node', title: 'Host', sort: true, render: (n) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon' }, '▣'), h('div', null, h('div', { class: 'cell-main' }, n.node), h('div', { class: 'cell-sub' }, n.ip || ''))) },
      { key: 'status', title: 'Status', sort: true, render: (n) => nodeStatus(n) },
      { key: 'cpu', title: 'CPU', sort: (n) => n.cpu, width: '170px', render: (n) => (n.status === 'online' ? meter({ frac: n.cpu, text: `${fmtPct(n.cpu)} von ${n.maxcpu} Kernen` }) : '–') },
      { key: 'mem', title: 'Arbeitsspeicher', sort: (n) => n.mem / (n.maxmem || 1), width: '190px', render: (n) => (n.maxmem ? meter({ frac: n.mem / n.maxmem, text: `${fmtBytes(n.mem)} / ${fmtBytes(n.maxmem)}` }) : '–') },
      { key: 'disk', title: 'Root-Disk', sort: (n) => n.disk / (n.maxdisk || 1), width: '190px', render: (n) => (n.maxdisk ? meter({ frac: n.disk / n.maxdisk, text: `${fmtBytes(n.disk)} / ${fmtBytes(n.maxdisk)}` }) : '–') },
      { key: 'guests', title: 'Instanzen', align: 'right', render: (n) => String(resources.guests().filter((g) => g.node === n.node && !g.template).length) },
      { key: 'uptime', title: 'Laufzeit', sort: true, render: (n) => (n.uptime ? fmtUptime(n.uptime) : '–') },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (n) => h('div', { class: 'row-actions' },
          btn('Shell', { size: 'sm', icon: 'terminal', disabled: n.status !== 'online', onClick: (e) => { e.stopPropagation(); openConsoleWindow({ type: 'shell', node: n.node, mode: 'xtermjs' }); } })),
      },
    ],
  });
  let cluster = null;
  try { cluster = await api.get('/cluster/status'); } catch { /* ignore */ }
  const clusterEntry = (cluster || []).find((x) => x.type === 'cluster');
  const ipOf = new Map((cluster || []).filter((x) => x.type === 'node').map((x) => [x.name, x.ip]));
  mount(ctx.el,
    pageHeader({ title: 'Hosts',
      actions: can('appliance', 'Sys.Modify') ? [btn('PBS hinzufügen', { icon: 'archive', onClick: () => addPbs(refreshBackups) })] : [],
      subtitle: !hostView.node && context.list.length > 1 ? 'Alle Verbindungen' : clusterEntry ? `Cluster „${clusterEntry.name}“ · ${clusterEntry.quorate ? 'Quorum vorhanden' : 'KEIN Quorum'}` : 'Einzelner Host (kein Cluster)' }),
    info,
    card({ body: table.el, flush: true }), backups);
  if (!hostView.node && (can('appliance', 'Sys.Audit') || can('appliance', 'Sys.Modify'))) refreshBackups();
  ctx.onCleanup(resources.subscribe((raw) => {
    const d = hostView.rows(raw);
    const nodes = resources.nodes(d).map((n) => ({ ...n, ip: ipOf.get(n.node) }));
    table.setRows(nodes);
    const online = nodes.filter((n) => n.status === 'online');
    const cpus = online.reduce((a, n) => a + (n.maxcpu || 0), 0);
    const mem = online.reduce((a, n) => a + (n.maxmem || 0), 0);
    const guests = resources.guests(d).filter((g) => !g.template);
    mount(info,
      stat({ label: 'Hosts', value: `${online.length} / ${nodes.length}`, sub: 'online', icon: 'server' }),
      stat({ label: 'CPU-Kerne', value: String(cpus), icon: 'cpu' }),
      stat({ label: 'Arbeitsspeicher', value: fmtBytes(mem), icon: 'memory' }),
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
  const labels = { startall: 'Alle Instanzen starten', stopall: 'Alle Instanzen stoppen', suspendall: 'Alle VMs anhalten' };
  const ok = await confirmDialog({
    title: `${labels[action]}?`, danger: action !== 'startall', confirmText: labels[action],
    message: action === 'startall' ? `Startet alle Instanzen auf ${node} mit aktiviertem Autostart.` : `Betrifft alle laufenden Instanzen auf ${node}.`,
    checks: action === 'startall' ? [{ name: 'force', label: 'Auch Instanzen ohne Autostart starten', checked: false }] : undefined,
  });
  if (!ok) return;
  const p = {};
  if (action === 'startall' && ok.force) p.force = 1;
  const upid = await api.post(`/nodes/${enc(node)}/${action}`, p);
  trackTask(upid, { title: labels[action] }).catch(() => {});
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
  const allNodes = resources.nodes().filter((n) => n.node !== node && n.status === 'online');
  const states = await Promise.all(allNodes.map(async (n) => [n.node, await cloud.get(`/cloud/maintenance/${enc(n.node)}`).catch(() => ({ state: 'normal' }))]));
  const available = allNodes.filter((n) => !['draining', 'maintenance', 'error'].includes((states.find(([name]) => name === n.node) || [null, {}])[1].state));
  if (!available.length) throw new Error('Kein anderer online Host außerhalb des Wartungsmodus verfügbar.');
  const source = resources.nodes().find((n) => n.node === node);
  const connectionOf = (name) => (resources.nodes().find((n) => n.node === name) || {}).connection;
  const storeOptions = async (target) => {
    const list = await api.get(`/nodes/${enc(target)}/storage`).catch(() => []);
    return (list || []).filter((s) => s.enabled !== 0 && s.enabled !== false && /(^|[,;])(images|rootdir)([,;]|$)/.test(String(s.content || '')))
      .map((s) => [s.storage, `${s.storage}${s.type ? ` · ${s.type}` : ''}`]);
  };
  const initialTarget = available[0].node;
  const choice = await formDialog({
    title: `Host ${node} in Wartungsmodus versetzen`, icon: 'migrate', size: 'lg', submitText: 'Ziel auswählen',
    intro: `Alle ${resources.guests().filter((g) => g.node === node).length} Instanz(en) werden auf einen anderen Host migriert. Erst nach erfolgreichem Abschluss bleibt ${node} für neue Instanzen gesperrt.`,
    fields: [
      { name: 'target', label: 'Ziel-Host', type: 'select', required: true,
        options: available.map((n) => [n.node, `${n.node} · ${n.connection === source?.connection ? 'gleiche Verbindung' : 'andere Verbindung'}`]),
        value: initialTarget, onChange: async (target, form) => form.setOptions('target_storage', await storeOptions(target)) },
      { name: 'target_storage', label: 'Ziel-Speicher', type: 'select', options: () => storeOptions(initialTarget), empty: 'Automatisch / gleicher Speicher', keepUnknown: false,
        help: 'Bei einer anderen Verbindung erforderlich. Proxmox prüft die Kompatibilität der einzelnen Disks.' },
      { name: 'target_bridge', label: 'Ziel-Bridge (optional)', placeholder: 'gleicher Name wie auf der Quelle', optional: true,
        showIf: (v) => connectionOf(v.target) !== source?.connection },
    ],
    onSubmit: (v) => {
      if (connectionOf(v.target) !== source?.connection && !v.target_storage) throw new Error('Bitte einen Ziel-Speicher für die Migration auswählen.');
      return v;
    },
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
  const base = `#/node/${enc(node)}`;
  const body = h('div');
  const headerHost = h('div');
  let maintenanceStatus = { state: 'normal' };
  let maintenanceTimer = null;

  const renderHeader = (n) => mount(headerHost, pageHeader({
    title: node, icon: 'server',
    crumbs: [{ label: 'Hosts', href: '#/nodes' }, { label: node }],
    status: n ? nodeStatus(n) : null,
    subtitle: [n && n.uptime ? `Laufzeit ${fmtUptime(n.uptime)}` : null,
      maintenanceStatus.state === 'draining' ? `Wartungsmigration ${maintenanceStatus.completed || 0} / ${maintenanceStatus.total || 0}` : null,
      maintenanceStatus.state === 'maintenance' ? 'Wartungsmodus aktiv' : null,
      maintenanceStatus.state === 'error' ? `Wartungsmigration mit ${maintenanceStatus.errors?.length || 0} Fehler(n)` : null].filter(Boolean).join(' · ') || null,
    actions: [
      can('nodes', 'Sys.Modify') ? btn(
        maintenanceStatus.state === 'draining' ? 'Migration läuft' : maintenanceStatus.state === 'normal' ? 'Wartungsmodus' : 'Wartung beenden',
        { icon: maintenanceStatus.state === 'normal' ? 'migrate' : 'check', size: 'sm', disabled: maintenanceStatus.state === 'draining',
          title: maintenanceStatus.state === 'draining' ? 'Die Drain-Migration läuft' : null,
          onClick: async () => { await setNodeMaintenance(node, maintenanceStatus); await refreshMaintenance(); } }) : null,
      maintenanceStatus.state === 'error' ? btn('Fehler anzeigen', { size: 'sm', kind: 'ghost', icon: 'alert', onClick: () => infoDialog({
        title: `Wartungsmigration auf ${node}`,
        body: h('ul', { class: 'list' }, (maintenanceStatus.errors || []).map((e) => h('li', null,
          h('strong', null, e.name || (e.vmid ? `VM/CT ${e.vmid}` : 'Fehler')), `: ${e.message}`))),
      }) }) : null,
      btn('Shell', { icon: 'terminal', href: `${base}/shell` }),
      menuButton('Energie', [
        { label: 'Alle Instanzen starten', icon: 'play', onClick: () => bulkGuests(node, 'startall') },
        { label: 'Alle Instanzen stoppen', icon: 'stop', onClick: () => bulkGuests(node, 'stopall') },
        'sep',
        { label: 'Host neu starten', icon: 'restart', danger: true, onClick: () => powerNode(node, 'reboot') },
        { label: 'Host herunterfahren', icon: 'power', danger: true, onClick: () => powerNode(node, 'shutdown') },
      ], { icon: 'power' }),
    ],
  }));
  const refreshMaintenance = async () => {
    try { maintenanceStatus = await cloud.get(`/cloud/maintenance/${enc(node)}`); }
    catch { maintenanceStatus = { state: 'normal' }; }
    renderHeader(resources.nodes().find((x) => x.node === node));
    if (maintenanceTimer) clearTimeout(maintenanceTimer);
    if (maintenanceStatus.state === 'draining') maintenanceTimer = setTimeout(refreshMaintenance, 3000);
  };
  renderHeader(null);
  mount(ctx.el, headerHost,
    tabsNav([
      { id: 'overview', label: 'Übersicht', href: base },
      { id: 'shell', label: 'Shell', href: `${base}/shell` },
      { id: 'services', label: 'Dienste', href: `${base}/services` },
      { id: 'updates', label: 'Updates', href: `${base}/updates` },
      { id: 'disks', label: 'Disks', href: `${base}/disks` },
      { id: 'firewall', label: 'Firewall', href: `${base}/firewall` },
      { id: 'syslog', label: 'Systemprotokoll', href: `${base}/syslog` },
      { id: 'system', label: 'System', href: `${base}/system` },
      { id: 'tasks', label: 'Aufgaben', href: `${base}/tasks` },
    ], tab),
    body);
  ctx.onCleanup(resources.subscribe((d) => renderHeader(resources.nodes(d).find((x) => x.node === node))));
  ctx.onCleanup(() => { if (maintenanceTimer) clearTimeout(maintenanceTimer); });
  refreshMaintenance();

  const fn = { overview: overviewTab, shell: shellTab, services: servicesTab, updates: updatesTab, disks: disksTab, firewall: fwTab, syslog: syslogTab, system: systemTab, tasks: tasksTab }[tab] || overviewTab;
  await fn(body, node, ctx);
}

async function overviewTab(el, node, ctx) {
  const statusHost = h('div', { class: 'grid grid-4 mb-16' });
  const details = h('div');
  let timeframe = 'hour';
  const charts = {
    cpu: timeChart({ series: [{ key: 'cpu', label: 'CPU', color: 'var(--series-1)' }, { key: 'iowait', label: 'IO-Wartezeit', color: 'var(--series-2)' }], kind: 'percent', height: 170 }),
    mem: timeChart({ series: [{ key: 'memused', label: 'Belegt', color: 'var(--series-1)' }], kind: 'bytes', height: 170 }),
    net: timeChart({ series: [{ key: 'netin', label: 'Eingehend', color: 'var(--series-1)' }, { key: 'netout', label: 'Ausgehend', color: 'var(--series-2)' }], kind: 'rate', height: 170 }),
    load: timeChart({ series: [{ key: 'loadavg', label: 'Load (1 min)', color: 'var(--series-1)' }], kind: 'number', height: 170 }),
  };
  ctx.onCleanup(() => Object.values(charts).forEach((c) => c.destroy()));

  const loadCharts = async () => {
    const data = ((await api.get(`/nodes/${enc(node)}/rrddata`, { timeframe, cf: 'AVERAGE' })) || []).sort((a, b) => a.time - b.time);
    if (!ctx.alive) return;
    const last = [...data].reverse().find((x) => x.memtotal);
    charts.cpu.update(data);
    charts.mem.update(data, last ? { value: last.memtotal, label: 'Gesamt' } : null);
    charts.net.update(data);
    charts.load.update(data, last && last.maxcpu ? { value: last.maxcpu, label: 'Kerne' } : null);
  };

  const loadStatus = async () => {
    const s = await api.get(`/nodes/${enc(node)}/status`);
    if (!ctx.alive) return;
    const ci = s.cpuinfo || {};
    mount(statusHost,
      card({ body: h('div', null, h('div', { class: 'small muted mb-8' }, 'CPU'), meter({ frac: s.cpu, text: `${fmtPct(s.cpu)} · ${ci.cpus} Threads`, size: 'lg' })) }),
      card({ body: h('div', null, h('div', { class: 'small muted mb-8' }, 'Arbeitsspeicher'), meter({ frac: s.memory.used / s.memory.total, text: `${fmtBytes(s.memory.used)} / ${fmtBytes(s.memory.total)}`, size: 'lg' })) }),
      card({ body: h('div', null, h('div', { class: 'small muted mb-8' }, 'Root-Dateisystem'), meter({ frac: s.rootfs.used / s.rootfs.total, text: `${fmtBytes(s.rootfs.used)} / ${fmtBytes(s.rootfs.total)}`, size: 'lg' })) }),
      card({ body: h('div', null, h('div', { class: 'small muted mb-8' }, 'Swap'), s.swap && s.swap.total ? meter({ frac: s.swap.used / s.swap.total, text: `${fmtBytes(s.swap.used)} / ${fmtBytes(s.swap.total)}`, size: 'lg' }) : h('span', { class: 'faint' }, 'kein Swap')) }));
    mount(details, card({
      title: 'Systeminformationen',
      body: kv([
        ['Proxmox VE', String(s.pveversion || '').replace('pve-manager/', '')],
        ['Kernel', s['current-kernel'] ? s['current-kernel'].release : s.kversion],
        ['CPU', `${ci.model || '–'}`],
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
        body: h('div', { class: 'grid grid-2' },
          h('div', null, h('div', { class: 'strong mb-8' }, 'CPU'), charts.cpu.el),
          h('div', null, h('div', { class: 'strong mb-8' }, 'Arbeitsspeicher'), charts.mem.el),
          h('div', null, h('div', { class: 'strong mb-8' }, 'Netzwerk'), charts.net.el),
          h('div', null, h('div', { class: 'strong mb-8' }, 'Systemlast'), charts.load.el)),
      }),
      details));
  ctx.poll(loadStatus, 5000);
  ctx.poll(loadCharts, 60000);
}

async function shellTab(el, node) {
  let mode = localStorage.getItem('pvecloud-shell-mode') || 'xtermjs';
  const frame = h('iframe', { class: 'console-frame', title: 'Shell', allow: 'fullscreen; clipboard-read; clipboard-write' });
  const load = () => { frame.src = consoleUrl({ type: 'shell', node, mode }); };
  mount(el, card({
    title: `Shell auf ${node}`, subtitle: 'Angemeldet als Ihr Proxmox-Benutzer (root@pam erhält eine Root-Shell)',
    actions: [
      segmented([['xtermjs', 'xterm.js'], ['novnc', 'noVNC']], mode, (m) => { mode = m; localStorage.setItem('pvecloud-shell-mode', m); load(); }, { size: 'sm' }),
      btn('Neu verbinden', { size: 'sm', icon: 'refresh', onClick: load }),
      btn('Vollbild', { size: 'sm', icon: 'external', onClick: () => frame.requestFullscreen && frame.requestFullscreen() }),
      btn('Neues Fenster', { size: 'sm', icon: 'external', onClick: () => openConsoleWindow({ type: 'shell', node, mode }) }),
    ],
    body: frame, flush: true,
  }));
  load();
}

async function servicesTab(el, node, ctx) {
  const table = createTable({
    rowKey: (s) => s.service, search: true, defaultSort: { key: 'service', dir: 'asc' },
    columns: [
      { key: 'service', title: 'Dienst', sort: true, render: (s) => h('div', null, h('div', { class: 'cell-main mono' }, s.name || s.service), h('div', { class: 'cell-sub' }, s.desc || '')) },
      { key: 'state', title: 'Status', sort: true, render: (s) => (s.state === 'running' ? statusEl('Läuft', 'ok') : s.state === 'dead' || s.state === 'stopped' ? statusEl('Gestoppt', 'off') : statusEl(s.state || s['active-state'] || '–', s['active-state'] === 'failed' ? 'err' : 'warn')) },
      { key: 'unit-state', title: 'Autostart', sort: true, render: (s) => (s['unit-state'] === 'enabled' ? 'aktiviert' : s['unit-state'] || '–') },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (s) => menuButton('Aktionen', [
          { label: 'Starten', icon: 'play', disabled: s.state === 'running', onClick: () => act(s, 'start') },
          { label: 'Neu starten', icon: 'restart', onClick: () => act(s, 'restart') },
          { label: 'Neu laden', icon: 'refresh', disabled: s.state !== 'running', onClick: () => act(s, 'reload') },
          'sep',
          { label: 'Stoppen', icon: 'stop', danger: true, disabled: s.state !== 'running', onClick: () => act(s, 'stop') },
        ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
  });
  const act = async (s, cmd) => {
    if (cmd === 'stop' || ['pveproxy', 'pvedaemon', 'pve-cluster', 'corosync'].includes(s.service)) {
      const ok = await confirmDialog({ title: `Dienst ${s.service} ${cmd === 'stop' ? 'stoppen' : 'neu starten'}?`, message: 'Wichtige Proxmox-Dienste zu stoppen kann den Host bzw. diese Oberfläche unerreichbar machen.', confirmText: 'Fortfahren', danger: true });
      if (!ok) return;
    }
    const upid = await api.post(`/nodes/${enc(node)}/services/${enc(s.service)}/${cmd}`);
    await trackTask(upid, { quietSuccess: true }).catch(() => {});
    toastOk('Erledigt');
    load();
  };
  const load = async () => { try { table.setRows((await api.get(`/nodes/${enc(node)}/services`)) || []); } catch (e) { table.setError(e); } };
  mount(el, card({ title: 'Systemdienste', actions: [btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load })], body: table.el, flush: true }));
  ctx.poll(load, 10000);
}

async function updatesTab(el, node) {
  const repoHost = h('div');
  const table = createTable({
    rowKey: (p) => p.Package, search: true, defaultSort: { key: 'Package', dir: 'asc' },
    empty: () => emptyState({ icon: 'checkCircle', title: 'System ist aktuell', text: 'Es sind keine Updates verfügbar. Aktualisieren Sie die Paketlisten, um nach neuen Versionen zu suchen.' }),
    columns: [
      { key: 'Package', title: 'Paket', sort: true, render: (p) => h('div', null, h('div', { class: 'cell-main mono' }, p.Package), h('div', { class: 'cell-sub' }, p.Title || '')) },
      { key: 'OldVersion', title: 'Installiert', render: (p) => h('span', { class: 'mono small' }, p.OldVersion || '–') },
      { key: 'Version', title: 'Neu', render: (p) => h('span', { class: 'mono small strong' }, p.Version) },
      { key: 'Origin', title: 'Quelle', sort: true },
      { key: 'Priority', title: 'Priorität', sort: true, render: (p) => (p.Priority === 'required' || p.Priority === 'important' ? badge(p.Priority, 'warning') : p.Priority) },
    ],
  });
  const load = async () => { try { table.setRows((await api.get(`/nodes/${enc(node)}/apt/update`)) || []); } catch (e) { table.setError(e); } };
  const refresh = async () => {
    const upid = await api.post(`/nodes/${enc(node)}/apt/update`);
    toast({ kind: 'info', title: 'Paketlisten werden aktualisiert' });
    await trackTask(upid, { title: 'Paketlisten aktualisieren' }).catch(() => {});
    load();
  };
  const upgrade = () => {
    const frame = h('iframe', { class: 'console-frame', title: 'Upgrade', src: consoleUrl({ type: 'upgrade', node, mode: 'xtermjs' }) });
    infoDialog({ title: `Upgrade auf ${node}`, size: 'xl', body: h('div', null, h('p', { class: 'small muted mb-8' }, 'Führt „apt-get dist-upgrade“ aus. Bestätigen Sie die Abfrage im Terminal mit „Y“.'), frame), closeText: 'Schließen' });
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
          ...infos.slice(0, 5).map((i) => alertBox(i.kind === 'error' ? 'danger' : 'warning', i.message))),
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
      { key: 'devpath', title: 'Gerät', sort: true, render: (d) => h('div', null, h('div', { class: 'cell-main mono' }, d.devpath), h('div', { class: 'cell-sub' }, [d.vendor, d.model].filter((x) => x && x !== 'unknown').join(' '))) },
      { key: 'type', title: 'Typ', sort: true, render: (d) => (d.type === 'unknown' ? '–' : String(d.type).toUpperCase()) },
      { key: 'size', title: 'Größe', align: 'right', sort: true, render: (d) => fmtBytes(d.size) },
      { key: 'used', title: 'Verwendung', render: (d) => d.used || h('span', { class: 'faint' }, 'frei') },
      { key: 'health', title: 'S.M.A.R.T.', render: (d) => (d.health === 'PASSED' || d.health === 'OK' ? statusEl(d.health, 'ok') : d.health && d.health !== 'UNKNOWN' ? statusEl(d.health, 'err') : h('span', { class: 'faint' }, '–')) },
      { key: 'wearout', title: 'Verschleiß', render: (d) => (typeof d.wearout === 'number' ? `${100 - d.wearout} % verbraucht` : '–') },
      { key: 'serial', title: 'Seriennummer', render: (d) => h('span', { class: 'mono small' }, d.serial || '') },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (d) => menuButton('Aktionen', [
          { label: 'S.M.A.R.T.-Werte', icon: 'activity', onClick: () => smart(d) },
          { label: 'Mit GPT initialisieren', icon: 'disk', disabled: !!d.used || !!Number(d.gpt), onClick: () => initGpt(d) },
          'sep',
          { label: 'Disk löschen (wipe)', icon: 'trash', danger: true, disabled: !!d.used && d.used !== 'partitions', onClick: () => wipe(d) },
        ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
  });
  const poolsHost = h('div', { class: 'mt-16' });
  const load = async () => {
    try { table.setRows((await api.get(`/nodes/${enc(node)}/disks/list`, { 'include-partitions': 0 })) || []); } catch (e) { table.setError(e); }
    const [lvm, thin, zfs, dirs] = await Promise.all([
      api.get(`/nodes/${enc(node)}/disks/lvm`).catch(() => null),
      api.get(`/nodes/${enc(node)}/disks/lvmthin`).catch(() => []),
      api.get(`/nodes/${enc(node)}/disks/zfs`).catch(() => []),
      api.get(`/nodes/${enc(node)}/disks/directory`).catch(() => []),
    ]);
    const rows = [];
    for (const vg of (lvm && lvm.children) || []) rows.push(['LVM', vg.name, vg.size, vg.size - vg.free]);
    for (const t of thin || []) rows.push(['LVM-Thin', `${t.vg}/${t.lv}`, t.lv_size, t.used]);
    for (const z of zfs || []) rows.push(['ZFS', z.name, z.size, z.alloc, z.health]);
    for (const d of dirs || []) rows.push(['Verzeichnis', d.path, null, null, d.device]);
    mount(poolsHost, card({
      title: 'Volumes & Pools', actions: [menuButton('Erstellen', [
        { label: 'Verzeichnis (ext4/xfs)', icon: 'folder', onClick: () => createOn('directory') },
        { label: 'LVM-Thin', icon: 'layers', onClick: () => createOn('lvmthin') },
        { label: 'ZFS-Pool', icon: 'database', onClick: () => createOn('zfs') },
      ], { size: 'sm', icon: 'plus' })],
      body: rows.length ? h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('thead', null, h('tr', null, ['Typ', 'Name', 'Größe', 'Belegung', 'Info'].map((t) => h('th', null, t)))),
        h('tbody', null, rows.map(([t, n, size, used, extra]) => h('tr', null, h('td', null, t), h('td', { class: 'mono' }, n), h('td', null, size ? fmtBytes(size) : '–'),
          h('td', { style: { width: '220px' } }, size ? meter({ frac: (used || 0) / size, text: fmtBytes(used || 0) }) : '–'), h('td', null, extra || '')))))) : emptyState({ icon: 'database', title: 'Keine Pools', text: 'Erstellen Sie auf einer freien Disk ein Verzeichnis, LVM-Thin oder ZFS.' }),
      flush: true,
    }));
  };
  const smart = async (d) => {
    const s = await api.get(`/nodes/${enc(node)}/disks/smart`, { disk: d.devpath });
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
    const ok = await confirmDialog({ title: `${d.devpath} initialisieren?`, message: 'Schreibt eine leere GPT-Partitionstabelle auf die Disk.', confirmText: 'Initialisieren', danger: true });
    if (!ok) return;
    const upid = await api.post(`/nodes/${enc(node)}/disks/initgpt`, { disk: d.devpath });
    await trackTask(upid).catch(() => {});
    load();
  };
  const wipe = async (d) => {
    const ok = await confirmDialog({ title: `${d.devpath} löschen?`, message: 'Alle Partitionen und Daten auf dieser Disk werden unwiderruflich gelöscht.', confirmText: 'Disk löschen', danger: true, typeToConfirm: d.devpath });
    if (!ok) return;
    const upid = await api.put(`/nodes/${enc(node)}/disks/wipedisk`, { disk: d.devpath });
    await trackTask(upid).catch(() => {});
    load();
  };
  const createOn = async (kind) => {
    const free = ((await api.get(`/nodes/${enc(node)}/disks/list`, { 'include-partitions': 0 })) || []).filter((d) => !d.used);
    if (!free.length) { toast({ kind: 'warning', title: 'Keine freie Disk', text: 'Es ist keine unbenutzte Disk vorhanden. Löschen (wipe) Sie ggf. zuerst eine Disk.' }); return; }
    const opts = free.map((d) => [d.devpath, `${d.devpath} – ${fmtBytes(d.size)} ${d.model || ''}`]);
    const fields = [
      { name: 'name', label: 'Name', required: true, pattern: /^[a-zA-Z][a-zA-Z0-9\-_.]*$/, patternMsg: 'Beginnt mit Buchstaben', half: true },
      kind === 'zfs'
        ? { name: 'devices', label: 'Disks', type: 'multiselect', options: opts, required: true, height: '160px' }
        : { name: 'device', label: 'Disk', type: 'select', options: opts, required: true, half: true },
      kind === 'directory' ? { name: 'filesystem', label: 'Dateisystem', type: 'select', options: [['ext4', 'ext4'], ['xfs', 'xfs']], half: true } : null,
      kind === 'zfs' ? { name: 'raidlevel', label: 'RAID-Level', type: 'select', options: [['single', 'Single'], ['mirror', 'Mirror'], ['raid10', 'RAID10'], ['raidz', 'RAIDZ'], ['raidz2', 'RAIDZ2'], ['raidz3', 'RAIDZ3']], half: true } : null,
      kind === 'zfs' ? { name: 'compression', label: 'Komprimierung', type: 'select', options: [['on', 'on (lz4)'], ['zstd', 'zstd'], ['off', 'aus']], value: 'on', half: true } : null,
      { name: 'add_storage', type: 'checkbox', label: 'Als Speicher hinzufügen', value: true },
    ].filter(Boolean);
    const r = await formDialog({
      title: { directory: 'Verzeichnis erstellen', lvmthin: 'LVM-Thin erstellen', zfs: 'ZFS-Pool erstellen' }[kind], icon: 'database', submitText: 'Erstellen', danger: true,
      intro: alertBox('warning', 'Die gewählten Disks werden dabei vollständig überschrieben.'),
      fields,
      onSubmit: (v) => {
        const p = { name: v.name, add_storage: v.add_storage ? 1 : 0 };
        if (kind === 'zfs') { p.devices = v.devices.join(','); p.raidlevel = v.raidlevel; p.compression = v.compression; } else p.device = v.device;
        if (kind === 'directory') p.filesystem = v.filesystem;
        return api.post(`/nodes/${enc(node)}/disks/${kind}`, p);
      },
    });
    if (r) { await trackTask(r).catch(() => {}); load(); resources.refresh().catch(() => {}); }
  };
  mount(el, card({ title: 'Physische Disks', actions: [btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load })], body: table.el, flush: true }), poolsHost);
  load();
}

async function fwTab(el, node) {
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
              { name: 'search', label: 'Suchdomäne', required: true, value: d.search || '' },
              { name: 'dns1', label: 'DNS-Server 1', optional: true, value: d.dns1 || '' },
              { name: 'dns2', label: 'DNS-Server 2', optional: true, value: d.dns2 || '' },
              { name: 'dns3', label: 'DNS-Server 3', optional: true, value: d.dns3 || '' },
            ],
            onSubmit: (v) => {
              const p = { search: v.search };
              const del = [];
              for (const k of ['dns1', 'dns2', 'dns3']) { if (v[k]) p[k] = v[k]; else if (d[k]) del.push(k); }
              if (del.length) p.delete = del.join(',');
              return api.put(`/nodes/${enc(node)}/dns`, p);
            },
          });
          if (r) { toastOk('DNS gespeichert'); loadDns(); }
        },
      })],
      body: kv([['Suchdomäne', d.search || '–'], ['DNS-Server', [d.dns1, d.dns2, d.dns3].filter(Boolean).join(', ') || '–']]),
    }));
  };
  const loadTime = async () => {
    const t = await api.get(`/nodes/${enc(node)}/time`);
    mount(timeHost, card({
      title: 'Zeit',
      actions: [btn('Zeitzone ändern', {
        size: 'sm', icon: 'clock',
        onClick: async () => {
          const zones = (typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : ['Europe/Berlin', 'UTC']);
          const r = await formDialog({
            title: 'Zeitzone',
            fields: [{ name: 'timezone', label: 'Zeitzone', type: 'select', options: [...new Set(['UTC', ...zones])].map((z) => [z, z]), value: t.timezone }],
            onSubmit: (v) => api.put(`/nodes/${enc(node)}/time`, { timezone: v.timezone }),
          });
          if (r) { toastOk('Zeitzone gespeichert'); loadTime(); }
        },
      })],
      body: kv([['Zeitzone', t.timezone], ['Lokale Zeit', new Date(t.localtime * 1000).toISOString().replace('T', ' ').slice(0, 19)], ['UTC', new Date(t.time * 1000).toISOString().replace('T', ' ').slice(0, 19)]]),
    }));
  };
  const loadCerts = async () => {
    const list = (await api.get(`/nodes/${enc(node)}/certificates/info`)) || [];
    mount(certHost, card({
      title: 'Zertifikate',
      body: h('div', { class: 'flex-col gap-12' }, sortBy(list, (c) => c.filename).map((c) => kv([
        ['Datei', h('span', { class: 'mono' }, c.filename)],
        ['Aussteller', c.issuer],
        ['Gültig bis', new Date(c.notafter * 1000).toLocaleDateString('de-DE')],
        ['Namen', (c.san || []).join(', ')],
        ['Fingerprint', h('span', { class: 'mono small', style: { wordBreak: 'break-all' } }, c.fingerprint)],
      ]))),
    }));
  };
  mount(el, h('div', { class: 'grid grid-2' }, h('div', { class: 'flex-col gap-16' }, dnsHost, timeHost), certHost));
  loadDns().catch((e) => mount(dnsHost, alertBox('danger', e.message)));
  loadTime().catch((e) => mount(timeHost, alertBox('danger', e.message)));
  loadCerts().catch((e) => mount(certHost, alertBox('danger', e.message)));
}

async function tasksTab(el, node, ctx) {
  const t = taskTable({ node, limit: 200, title: `Aufgaben auf ${node}` });
  ctx.onCleanup(t.destroy);
  mount(el, t.el);
}

export default async function nodesPage(ctx) {
  if (ctx.params.node) return detailPage(ctx);
  return listPage(ctx);
}

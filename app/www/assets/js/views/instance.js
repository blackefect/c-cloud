import { h, mount, btn, card, pageHeader, guestStatus, emptyState, menuButton, tagBadges, tabsNav, kv, segmented, copyInline, formDialog, toastOk, icon, alertBox } from '../ui.js';
import { api } from '../api.js';
import { resources, fetchGuestIps, tenantOfPool } from '../store.js';
import { timeChart, TIMEFRAMES } from '../charts.js';
import { enc, fmtBytes, fmtDate, fmtUptime, guestName, guestUrl, osLabel, parsePropString, sortBy } from '../util.js';
import { guestBase, guestMenuItems, powerMenuItems, powerAction, consoleFrame, openConsoleWindow, cloneGuest } from './guest-actions.js';
import { hardwareTab, cloudInitTab } from './instance-hw.js';
import { snapshotsTab, backupsTab, optionsTab } from './instance-tabs.js';
import { canAudit, firewallKinds } from '../firewalls/client.js';
import { externalFirewallTab } from '../firewalls/instance.js';
import { firewallPanel } from './firewall.js';
import { taskTable } from './tasks.js';

export default async function instance(ctx) {
  const { node, type } = ctx.params;
  const vmid = Number(ctx.params.vmid);
  const tab = ctx.params.tab || 'overview';
  if (!['qemu', 'lxc'].includes(type) || !vmid) {
    mount(ctx.el, emptyState({ icon: 'alert', title: 'Ungültige Adresse' }));
    return;
  }
  const base = guestBase({ node, type, vmid });

  let status;
  let config;
  const load = async () => { [status, config] = await Promise.all([api.get(`${base}/status/current`), api.get(`${base}/config`)]); };
  try {
    await load();
  } catch (e) {
    await resources.load().catch(() => null);
    const moved = resources.guest(vmid, { type });
    if (moved && moved.node !== node) {
      location.replace(guestUrl(moved, ctx.params.tab));
      return;
    }
    mount(ctx.el,
      pageHeader({ crumbs: [['Instanzen', '#/instances'], [`ID ${vmid}`]], title: `Instanz ${vmid}` }),
      card({ body: emptyState({ icon: 'alert', title: 'Instanz nicht gefunden', text: e.message, action: btn('Zur Instanzliste', { kind: 'primary', href: '#/instances' }) }) }));
    return;
  }
  if (!ctx.alive) return;

  let ips = null;
  const g = () => ({
    node, type, vmid,
    id: `${type}/${vmid}`,
    name: (type === 'lxc' ? config.hostname : config.name) || status.name,
    status: status.status,
    qmpstatus: status.qmpstatus,
    template: !!config.template,
    lock: status.lock || config.lock,
    tags: config.tags,
    maxcpu: status.cpus,
    maxmem: status.maxmem,
  });
  ctx.setTitle(guestName(g()));

  const headerHost = h('div');
  const tabsHost = h('div');
  const body = h('div');
  mount(ctx.el, headerHost, tabsHost, body);

  let tabApi = null;
  const inst = {
    node, type, vmid, base, ctx,
    get config() { return config; },
    get status() { return status; },
    g,
    async refresh() {
      await load();
      renderHeader();
      tabApi?.onConfig?.();
    },
  };

  function renderHeader() {
    const gg = g();
    const running = gg.status === 'running';
    const power = (action) => () => powerAction(gg, action).then(inst.refresh);
    const actions = [
      ...(gg.template ? [btn('Instanz aus Vorlage erstellen', { kind: 'primary', icon: 'copy', onClick: () => cloneGuest(gg) })] : [
        btn('Konsole', { icon: 'terminal', href: guestUrl(gg, 'console') }),
        ...(running
          ? [btn('Herunterfahren', { icon: 'power', onClick: power('shutdown') }), menuButton('Energie', () => powerMenuItems(gg))]
          : [btn('Starten', { kind: 'primary', icon: 'play', onClick: power('start') })]),
      ]),
      menuButton('Aktionen', () => guestMenuItems(gg, { includePower: false, includeOpen: false, onDeleted: () => { location.hash = '#/instances'; } })),
    ];
    const sep = () => h('span', { class: 'sep' });
    const sub = [`${type === 'lxc' ? 'Container' : 'VM'} · ID ${vmid}`, sep(), h('a', { href: `#/node/${enc(node)}` }, `Host ${node}`)];
    if (ips?.length) sub.push(sep(), copyInline(ips[0]));
    if (config.tags) sub.push(sep(), tagBadges(config.tags));
    mount(headerHost, pageHeader({
      crumbs: [['Instanzen', '#/instances'], [guestName(gg)]],
      icon: type === 'lxc' ? 'container' : 'vm',
      title: guestName(gg),
      status: guestStatus(gg),
      subtitle: sub,
      actions,
    }));
  }

  async function loadIps() {
    const list = status.status === 'running' ? await fetchGuestIps(g()).catch(() => ips || []) : null;
    if (JSON.stringify(list) === JSON.stringify(ips)) return;
    ips = list;
    renderHeader();
    tabApi?.onIps?.();
  }

  renderHeader();
  mount(tabsHost, tabsNav([
    ['overview', 'Übersicht'], !config.template && ['console', 'Konsole'], ['hardware', 'Ressourcen'], type === 'qemu' && ['cloudinit', 'Cloud-Init'],
    ['snapshots', 'Snapshots'], ['backups', 'Backups'], ['firewall', 'Firewall'], canAudit() && firewallKinds().length > 0 && ['external', 'Externe Firewall'], ['options', 'Optionen'], ['tasks', 'Aufgaben'],
  ].map((t) => t && { id: t[0], label: t[1], href: guestUrl(g(), t[0]) }), tab));

  switch (tab) {
    case 'overview': tabApi = overviewTab(body, inst, () => ips); break;
    case 'console': tabApi = consoleTab(body, inst); break;
    case 'hardware': tabApi = await hardwareTab(body, inst); break;
    case 'cloudinit': tabApi = await cloudInitTab(body, inst); break;
    case 'snapshots': tabApi = await snapshotsTab(body, inst); break;
    case 'backups': tabApi = await backupsTab(body, inst); break;
    case 'firewall': mount(body, firewallPanel({ base: `${base}/firewall`, scope: 'guest', node })); break;
    case 'external': await externalFirewallTab(body, inst); break;
    case 'options': tabApi = await optionsTab(body, inst); break;
    case 'tasks': { const t = taskTable({ node, vmid }); mount(body, card({ body: t.el, flush: true })); ctx.onCleanup(t.destroy); break; }
    default: mount(body, emptyState({ icon: 'alert', title: 'Unbekannter Bereich' }));
  }
  if (tabApi?.destroy) ctx.onCleanup(tabApi.destroy);

  const stateKey = (st) => `${st.status}|${st.lock}|${st.qmpstatus}`;
  ctx.poll(async () => {
    const st = await api.get(`${base}/status/current`).catch(() => null);
    if (!st || !ctx.alive) return;
    const changed = stateKey(st) !== stateKey(status);
    status = st;
    if (changed) {
      config = await api.get(`${base}/config`).catch(() => config);
      renderHeader();
      tabApi?.onConfig?.();
    }
    tabApi?.onStatus?.(st);
  }, 4000);
  ctx.poll(loadIps, 30000);
}

/* ------------------------------------------------------------------------
   Overview
   ------------------------------------------------------------------------ */
function overviewTab(el, inst, getIps) {
  const { type, base, node, vmid } = inst;
  let timeframe = 'hour';
  const detailsBody = h('div');
  const notesBody = h('div');
  const connBody = h('div');
  let osName;

  const chart = (kind, ...series) => timeChart({ kind, height: 150, series: series.map(([key, label], n) => ({ key, label, color: `var(--series-${n + 1})` })) });
  const cpu = chart('percent', ['cpu', 'CPU']);
  const mem = chart('bytes', ['mem', 'Belegt']);
  const net = chart('rate', ['netin', 'Eingehend'], ['netout', 'Ausgehend']);
  const disk = chart('rate', ['diskread', 'Lesen'], ['diskwrite', 'Schreiben']);
  const charts = [['CPU-Auslastung', cpu], ['Arbeitsspeicher', mem], ['Netzwerk', net], ['Disk-I/O', disk]];

  const loadRrd = async () => {
    const data = await api.get(`${base}/rrddata`, { timeframe, cf: 'AVERAGE' }).catch(() => []);
    const pts = sortBy(data || [], (d) => d.time);
    const last = pts.findLast((d) => d.maxmem);
    cpu.update(pts);
    mem.update(pts, last ? { value: last.maxmem, label: 'Zugewiesen' } : null);
    net.update(pts);
    disk.update(pts);
  };

  const renderDetails = () => {
    const c = inst.config;
    const st = inst.status;
    const g = inst.g();
    const running = st.status === 'running';
    const pool = resources.guest(vmid, { node, type })?.pool;
    const tenant = tenantOfPool(pool);
    const ipsNow = getIps();
    const meta = parsePropString(c.meta);
    const agent = parsePropString(c.agent, 'enabled');
    const vcpu = type === 'qemu' ? (Number(c.sockets || 1) * Number(c.cores || 1)) : (c.cores || 'unbegrenzt');
    mount(detailsBody, kv([
      ['Status', guestStatus(g)],
      ['ID', h('span', { class: 'mono' }, String(vmid))],
      ['Typ', type === 'qemu' ? 'Virtuelle Maschine (QEMU/KVM)' : `Container (LXC${c.unprivileged ? ', unprivilegiert' : ', privilegiert'})`],
      ['Host', h('a', { href: `#/node/${enc(node)}` }, node)],
      ['Betriebssystem', osName || (type === 'qemu' ? osLabel(c.ostype) : (c.ostype || '–'))],
      ['vCPU', String(vcpu)],
      ['Arbeitsspeicher', running ? `${fmtBytes(st.mem)} von ${fmtBytes(st.maxmem)} belegt` : fmtBytes(st.maxmem)],
      [type === 'qemu' ? 'Boot-Disk' : 'Root-Dateisystem', running && type === 'lxc' ? `${fmtBytes(st.disk)} von ${fmtBytes(st.maxdisk)} belegt` : fmtBytes(st.maxdisk)],
      ['IP-Adressen', !running ? '–' : ipsNow === null ? h('span', { class: 'spinner sm' })
        : ipsNow.length ? h('div', { class: 'ip-list' }, ipsNow.map((ip) => copyInline(ip)))
          : h('span', { class: 'muted' }, type === 'qemu' ? 'Unbekannt – QEMU Guest Agent im Gast installieren und aktivieren' : 'Unbekannt')],
      ['Laufzeit', running ? fmtUptime(st.uptime) : '–'],
      tenant ? ['Mandant', h('a', { href: `#/tenant/${enc(tenant.id)}` }, tenant.name)]
        : ['Projekt', pool ? h('a', { href: `#/pool/${enc(pool)}` }, pool) : '–'],
      ['Tags', tagBadges(c.tags)],
      type === 'qemu' ? ['Guest Agent', agent.enabled === '1' ? 'Aktiviert' : 'Deaktiviert'] : null,
      st.ha && st.ha.managed ? ['Hochverfügbarkeit', st.ha.state || 'verwaltet'] : null,
      meta.ctime ? ['Erstellt', fmtDate(meta.ctime)] : null,
    ]));

    // connection card
    const ip4 = (ipsNow || []).find((ip) => !ip.includes(':')) || (ipsNow || [])[0];
    const user = c.ciuser || 'root';
    mount(connBody, ip4 && running
      ? h('div', { class: 'flex-col gap-12' },
        h('div', { class: 'muted small' }, 'Per SSH verbinden:'),
        copyInline(`ssh ${user}@${ip4.includes(':') ? `[${ip4}]` : ip4}`),
        h('div', { class: 'flex flex-wrap' },
          btn('Konsole im Browser', { size: 'sm', icon: 'terminal', href: guestUrl(g, 'console') }),
          btn('Neues Fenster', { size: 'sm', icon: 'external', onClick: () => openConsoleWindow(g) })))
      : h('div', { class: 'flex-col gap-12' },
        h('div', { class: 'muted small' }, running ? 'Noch keine IP-Adresse bekannt.' : 'Die Instanz ist gestoppt.'),
        g.template ? null : btn('Konsole öffnen', { size: 'sm', icon: 'terminal', href: guestUrl(g, 'console') })));

    mount(notesBody, c.description ? h('div', { class: 'notes' }, c.description) : h('div', { class: 'muted' }, 'Keine Notizen hinterlegt.'));
  };

  const editNotes = async () => {
    const r = await formDialog({
      title: 'Notizen bearbeiten', size: 'lg',
      fields: [{ name: 'description', label: 'Notizen', type: 'textarea', rows: 10, value: inst.config.description || '' }],
      onSubmit: (v) => api.put(`${base}/config`, v.description ? { description: v.description } : { delete: 'description' }),
    });
    if (r) { toastOk('Notizen gespeichert'); await inst.refresh(); }
  };

  mount(el,
    h('div', { class: 'grid grid-main-side mb-16' },
      card({ title: 'Details', body: detailsBody }),
      h('div', { class: 'stack' },
        card({ title: 'Verbindung', body: connBody }),
        card({ title: 'Notizen', actions: [btn('Bearbeiten', { size: 'sm', icon: 'edit', onClick: editNotes })], body: notesBody }))),
    card({
      title: 'Metriken',
      actions: [segmented(TIMEFRAMES, timeframe, (v) => { timeframe = v; loadRrd(); }, { size: 'sm' })],
      body: h('div', { class: 'grid grid-2' }, charts.map(([title, c]) => h('div', null, h('div', { class: 'strong mb-8' }, title), c.el))),
    }));

  renderDetails();
  loadRrd();
  const timer = setInterval(() => { if (document.visibilityState === 'visible') loadRrd(); }, 60000);

  if (type === 'qemu' && inst.status.status === 'running' && parsePropString(inst.config.agent, 'enabled').enabled === '1') {
    api.get(`${base}/agent/get-osinfo`).then((r) => {
      osName = r?.result?.['pretty-name'] || r?.result?.name;
      renderDetails();
    }).catch(() => {});
  }

  return {
    onStatus: renderDetails, onConfig: renderDetails, onIps: renderDetails,
    destroy() { clearInterval(timer); for (const [, c] of charts) c.destroy(); },
  };
}

/* ------------------------------------------------------------------------
   Console
   ------------------------------------------------------------------------ */
function consoleTab(el, inst) {
  const { type, node, vmid } = inst;
  const c = inst.config;
  const modes = type === 'qemu'
    ? [['novnc', 'Grafisch (noVNC)'], ...(c.serial0 ? [['xtermjs', 'Seriell (xterm.js)']] : [])]
    : [['xtermjs', 'Terminal (xterm.js)'], ['novnc', 'noVNC']];
  const prefKey = `pvecloud-console-${type}`;
  let mode = localStorage.getItem(prefKey);
  if (!modes.some(([m]) => m === mode)) mode = type === 'lxc' || (c.serial0 && String(c.vga || '').startsWith('serial')) ? 'xtermjs' : 'novnc';

  const target = () => ({ type, node, vmid, name: inst.g().name, mode });
  const { frame, load, buttons } = consoleFrame('Konsole', target);
  const bar = h('div', { class: 'console-bar' },
    modes.length > 1 ? segmented(modes, mode, (m) => { mode = m; localStorage.setItem(prefKey, m); load(); }, { size: 'sm' }) : null,
    h('span', { class: 'spacer' }), buttons);
  mount(el, bar,
    inst.status.status !== 'running' ? h('div', { class: 'mb-12' }, alertBox('info', 'Die Instanz ist gestoppt. Sie können sie direkt in der Konsole über „Start Now“ oder oben über „Starten“ einschalten.')) : null,
    frame,
    type === 'qemu' && !c.serial0 ? h('div', { class: 'small muted mt-8' }, icon('info', 13), ' Für eine serielle Text-Konsole fügen Sie unter „Ressourcen“ eine serielle Schnittstelle hinzu.') : null);
  load();
  let wasRunning = inst.status.status === 'running';
  return {
    onStatus(st) {
      const running = st.status === 'running';
      if (running && !wasRunning) setTimeout(load, 1500);
      wasRunning = running;
    },
  };
}

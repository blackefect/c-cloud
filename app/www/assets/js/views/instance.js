import { h, mount, btn, card, pageHeader, guestStatus, emptyState, menuButton, tagBadges, tabsNav, kv, segmented, copyInline, formDialog, toastOk, icon, alertBox } from '../ui.js';
import { api } from '../api.js';
import { resources, fetchGuestIps, tenantOfPool } from '../store.js';
import { timeChart, TIMEFRAMES } from '../charts.js';
import { fmtBytes, fmtUptime, fmtDate, guestName, guestUrl, osLabel, parsePropString } from '../util.js';
import { guestMenuItems, powerMenuItems, powerAction, consoleUrl, openConsoleWindow, cloneGuest } from './guest-actions.js';
import { hardwareTab, cloudInitTab } from './instance-hw.js';
import { snapshotsTab, backupsTab, optionsTab } from './instance-tabs.js';
import { firewallPanel } from './firewall.js';
import { taskTable } from './tasks.js';

const enc = encodeURIComponent;

export default async function instance(ctx) {
  const { node, type } = ctx.params;
  const vmid = Number(ctx.params.vmid);
  const tab = ctx.params.tab || 'overview';
  if (!['qemu', 'lxc'].includes(type) || !vmid) {
    mount(ctx.el, emptyState({ icon: 'alert', title: 'Ungültige Adresse' }));
    return;
  }
  const base = `/nodes/${enc(node)}/${type}/${vmid}`;

  let status;
  let config;
  try {
    [status, config] = await Promise.all([api.get(`${base}/status/current`), api.get(`${base}/config`)]);
  } catch (e) {
    const res = await resources.load().catch(() => null);
    const moved = res && resources.guest(vmid, res, { type });
    if (moved && (moved.node !== node || moved.type !== type)) {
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
      [status, config] = await Promise.all([api.get(`${base}/status/current`), api.get(`${base}/config`)]);
      renderHeader();
      if (tabApi && tabApi.onConfig) tabApi.onConfig(config);
    },
  };

  function renderHeader() {
    const gg = g();
    const running = gg.status === 'running';
    const actions = [];
    if (gg.template) {
      actions.push(btn('Instanz aus Vorlage erstellen', { kind: 'primary', icon: 'copy', onClick: () => cloneGuest(gg) }));
    } else {
      actions.push(btn('Konsole', { icon: 'terminal', href: guestUrl(gg, 'console') }));
      if (running) {
        actions.push(btn('Herunterfahren', { icon: 'power', onClick: () => powerAction(gg, 'shutdown').then(() => inst.refresh()) }));
        actions.push(menuButton('Energie', () => powerMenuItems(gg)));
      } else {
        actions.push(btn('Starten', { kind: 'primary', icon: 'play', onClick: () => powerAction(gg, 'start').then(() => inst.refresh()) }));
      }
    }
    actions.push(menuButton('Aktionen', () => guestMenuItems(gg, { includePower: false, includeOpen: false, onDeleted: () => { location.hash = '#/instances'; } })));

    const sub = [
      h('span', null, `${type === 'lxc' ? 'Container' : 'VM'} · ID ${vmid}`),
      h('span', { class: 'sep' }),
      h('a', { href: `#/node/${enc(node)}` }, `Host ${node}`),
    ];
    if (ips && ips.length) sub.push(h('span', { class: 'sep' }), copyInline(ips[0]));
    if (config.tags) sub.push(h('span', { class: 'sep' }), tagBadges(config.tags));
    mount(headerHost, pageHeader({
      crumbs: [['Instanzen', '#/instances'], [guestName(gg)]],
      icon: type === 'lxc' ? 'container' : 'vm',
      title: guestName(gg),
      status: guestStatus(gg),
      subtitle: sub,
      actions,
    }));
  }

  const hasCloudInit = () => Object.entries(config).some(([k, v]) => /^(ide|sata|scsi|virtio)\d+$/.test(k) && String(v).includes('cloudinit'));
  function renderTabs() {
    const gg = g();
    mount(tabsHost, tabsNav([
      { id: 'overview', label: 'Übersicht', href: guestUrl(gg, 'overview') },
      !gg.template ? { id: 'console', label: 'Konsole', href: guestUrl(gg, 'console') } : null,
      { id: 'hardware', label: 'Ressourcen', href: guestUrl(gg, 'hardware') },
      type === 'qemu' ? { id: 'cloudinit', label: 'Cloud-Init', href: guestUrl(gg, 'cloudinit'), badge: hasCloudInit() ? null : undefined } : null,
      { id: 'snapshots', label: 'Snapshots', href: guestUrl(gg, 'snapshots') },
      { id: 'backups', label: 'Backups', href: guestUrl(gg, 'backups') },
      { id: 'firewall', label: 'Firewall', href: guestUrl(gg, 'firewall') },
      { id: 'options', label: 'Optionen', href: guestUrl(gg, 'options') },
      { id: 'tasks', label: 'Aufgaben', href: guestUrl(gg, 'tasks') },
    ], tab));
  }

  async function loadIps() {
    if (status.status !== 'running') { if (ips) { ips = null; renderHeader(); } return; }
    try {
      const list = await fetchGuestIps(g());
      if (JSON.stringify(list) !== JSON.stringify(ips)) { ips = list; renderHeader(); if (tabApi && tabApi.onIps) tabApi.onIps(ips); }
    } catch { /* agent not available */ if (ips === null) { ips = []; } }
  }

  renderHeader();
  renderTabs();

  switch (tab) {
    case 'overview': tabApi = overviewTab(body, inst, () => ips); break;
    case 'console': tabApi = consoleTab(body, inst); break;
    case 'hardware': tabApi = await hardwareTab(body, inst); break;
    case 'cloudinit': tabApi = await cloudInitTab(body, inst); break;
    case 'snapshots': tabApi = await snapshotsTab(body, inst); break;
    case 'backups': tabApi = await backupsTab(body, inst); break;
    case 'firewall': mount(body, firewallPanel({ base: `${base}/firewall`, scope: 'guest', node })); break;
    case 'options': tabApi = await optionsTab(body, inst); break;
    case 'tasks': { const t = taskTable({ node, vmid }); mount(body, card({ body: t.el, flush: true })); ctx.onCleanup(t.destroy); break; }
    default: mount(body, emptyState({ icon: 'alert', title: 'Unbekannter Bereich' }));
  }
  if (tabApi && tabApi.destroy) ctx.onCleanup(tabApi.destroy);

  let lastKey = `${status.status}|${status.lock}|${status.qmpstatus}`;
  ctx.poll(async () => {
    const st = await api.get(`${base}/status/current`).catch(() => null);
    if (!st || !ctx.alive) return;
    status = st;
    const key = `${st.status}|${st.lock}|${st.qmpstatus}`;
    if (key !== lastKey) {
      lastKey = key;
      config = await api.get(`${base}/config`).catch(() => config);
      renderHeader();
      if (tabApi && tabApi.onConfig) tabApi.onConfig(config);
    }
    if (tabApi && tabApi.onStatus) tabApi.onStatus(st);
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
  let osName = null;

  const cpu = timeChart({ series: [{ key: 'cpu', label: 'CPU', color: 'var(--series-1)' }], kind: 'percent', height: 150 });
  const mem = timeChart({ series: [{ key: 'mem', label: 'Belegt', color: 'var(--series-1)' }], kind: 'bytes', height: 150 });
  const net = timeChart({ series: [{ key: 'netin', label: 'Eingehend', color: 'var(--series-1)' }, { key: 'netout', label: 'Ausgehend', color: 'var(--series-2)' }], kind: 'rate', height: 150 });
  const disk = timeChart({ series: [{ key: 'diskread', label: 'Lesen', color: 'var(--series-1)' }, { key: 'diskwrite', label: 'Schreiben', color: 'var(--series-2)' }], kind: 'rate', height: 150 });

  const loadRrd = async () => {
    const data = await api.get(`${base}/rrddata`, { timeframe, cf: 'AVERAGE' }).catch(() => []);
    const pts = (data || []).sort((a, b) => a.time - b.time);
    const last = [...pts].reverse().find((d) => d.maxmem);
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
    const res = resources.data ? resources.guest(vmid, undefined, { node, type }) : null;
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
      tenantOfPool(res && res.pool)
        ? ['Mandant', h('a', { href: `#/tenant/${enc(tenantOfPool(res.pool).id)}` }, tenantOfPool(res.pool).name)]
        : ['Projekt', res && res.pool ? h('a', { href: `#/pool/${enc(res.pool)}` }, res.pool) : '–'],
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
          btn('Neues Fenster', { size: 'sm', icon: 'external', onClick: () => openConsoleWindow({ type, node, vmid, name: g.name }) })))
      : h('div', { class: 'flex-col gap-12' },
        h('div', { class: 'muted small' }, running ? 'Noch keine IP-Adresse bekannt.' : 'Die Instanz ist gestoppt.'),
        g.template ? null : btn('Konsole öffnen', { size: 'sm', icon: 'terminal', href: guestUrl(g, 'console') })));

    mount(notesBody, c.description ? h('div', { class: 'notes' }, c.description) : h('div', { class: 'muted' }, 'Keine Notizen hinterlegt.'));
  };

  const editNotes = async () => {
    const r = await formDialog({
      title: 'Notizen bearbeiten', size: 'lg',
      fields: [{ name: 'description', label: 'Notizen', type: 'textarea', rows: 10, value: inst.config.description || '', noTrim: true }],
      onSubmit: (v) => api.put(`${base}/config`, v.description.trim() ? { description: v.description } : { delete: 'description' }),
    });
    if (r) { toastOk('Notizen gespeichert'); await inst.refresh(); renderDetails(); }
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
      body: h('div', { class: 'grid grid-2' },
        h('div', null, h('div', { class: 'strong mb-8' }, 'CPU-Auslastung'), cpu.el),
        h('div', null, h('div', { class: 'strong mb-8' }, 'Arbeitsspeicher'), mem.el),
        h('div', null, h('div', { class: 'strong mb-8' }, 'Netzwerk'), net.el),
        h('div', null, h('div', { class: 'strong mb-8' }, 'Disk-I/O'), disk.el)),
    }));

  renderDetails();
  loadRrd();
  const timer = setInterval(() => { if (document.visibilityState === 'visible') loadRrd(); }, 60000);

  if (type === 'qemu' && inst.status.status === 'running' && parsePropString(inst.config.agent, 'enabled').enabled === '1') {
    api.get(`${base}/agent/get-osinfo`).then((r) => {
      const info = r && r.result;
      if (info && (info['pretty-name'] || info.name)) { osName = info['pretty-name'] || info.name; renderDetails(); }
    }).catch(() => {});
  }

  return {
    onStatus: renderDetails,
    onConfig: renderDetails,
    onIps: renderDetails,
    destroy() { clearInterval(timer); cpu.destroy(); mem.destroy(); net.destroy(); disk.destroy(); },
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
  if (!modes.some(([m]) => m === mode)) mode = type === 'qemu' ? (String(c.vga || '').startsWith('serial') && c.serial0 ? 'xtermjs' : 'novnc') : 'xtermjs';

  const frame = h('iframe', { class: 'console-frame', title: 'Konsole', allow: 'fullscreen; clipboard-read; clipboard-write' });
  const load = () => {
    frame.src = consoleUrl({ type, node, vmid, name: inst.g().name, mode });
  };
  const bar = h('div', { class: 'console-bar' },
    modes.length > 1 ? segmented(modes, mode, (m) => { mode = m; localStorage.setItem(prefKey, m); load(); }, { size: 'sm' }) : null,
    h('span', { class: 'spacer' }),
    btn('Neu verbinden', { size: 'sm', icon: 'refresh', onClick: () => load() }),
    btn('Vollbild', { size: 'sm', icon: 'external', onClick: () => frame.requestFullscreen && frame.requestFullscreen() }),
    btn('Neues Fenster', { size: 'sm', icon: 'external', onClick: () => openConsoleWindow({ type, node, vmid, name: inst.g().name, mode }) }));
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

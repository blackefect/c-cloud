import { h, mount, btn, card, pageHeader, stat, meter, guestStatus, statusEl, emptyState, segmented, createTable, nodeStatus } from '../ui.js';
import { api, session, can, context, displayUser } from '../api.js';
import { hostView, resources, onTasks, showTaskLog, myTenant, loadTenancy, TENANT_ROLES } from '../store.js';
import { usageTiles } from './tenants.js';
import { timeChart, TIMEFRAMES } from '../charts.js';
import { fmtBytes, fmtPct, guestName, guestUrl, taskTitle, taskStatus, fmtRelative, fmtUptime } from '../util.js';

/* Users without access to the hosts (e.g. tenant members) get a view of their own resources. */
async function customerDashboard(ctx) {
  ctx.setTitle('Übersicht');
  const mt = myTenant();
  const stats = h('div', { class: 'grid grid-4 mb-16' });
  const tasksBody = h('div');
  const canCreate = !mt || mt.role !== 'viewer';
  const instTable = createTable({
    rowKey: (g) => g.id, footer: false, defaultSort: { key: 'name', dir: 'asc' },
    onRowClick: (g) => { location.hash = guestUrl(g); },
    columns: [
      { key: 'name', title: 'Name', sort: (g) => guestName(g).toLowerCase(), render: (g) => h('div', null, h('a', { class: 'cell-main', href: guestUrl(g) }, guestName(g)), h('div', { class: 'cell-sub' }, `${g.type === 'lxc' ? 'Container' : 'VM'} ${g.vmid}`)) },
      { key: 'status', title: 'Status', render: guestStatus },
      { key: 'cpu', title: 'CPU', align: 'right', render: (g) => (g.status === 'running' ? fmtPct(g.cpu, 1) : '–') },
      { key: 'mem', title: 'RAM', render: (g) => (g.status === 'running' ? meter({ frac: g.maxmem ? g.mem / g.maxmem : 0, text: `${fmtBytes(g.mem)} / ${fmtBytes(g.maxmem)}` }) : h('span', { class: 'muted' }, fmtBytes(g.maxmem))) },
    ],
    empty: () => emptyState({
      icon: 'server', title: 'Noch keine Instanzen',
      text: canCreate ? 'Erstellen Sie Ihre erste virtuelle Maschine oder Ihren ersten Container.' : 'Hier erscheinen die Instanzen Ihres Mandanten.',
      action: canCreate ? btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: '#/instances/new' }) : null,
    }),
  });
  const side = [];
  if (mt) {
    side.push(card({
      title: 'Mandant', actions: [btn('Details', { size: 'sm', href: `#/tenant/${encodeURIComponent(mt.tenant.id)}` })],
      body: h('div', { class: 'flex-col gap-8' },
        h('div', { class: 'strong' }, mt.tenant.name),
        h('div', { class: 'small muted' }, `Ihre Rolle: ${TENANT_ROLES[mt.role].label} – ${TENANT_ROLES[mt.role].text}`),
        mt.tenant.contact ? h('div', { class: 'small muted' }, `Ansprechpartner: ${mt.tenant.contact}`) : null),
    }));
  }
  side.push(card({ title: 'Letzte Aufgaben', actions: [btn('Alle', { size: 'sm', href: '#/tasks' })], body: tasksBody, flush: true }));
  mount(ctx.el,
    pageHeader({
      title: 'Übersicht',
      subtitle: [mt ? h('span', null, mt.tenant.name) : null, mt ? h('span', { class: 'sep' }) : null, h('span', null, `Angemeldet als ${session.display || session.username}`)].filter(Boolean),
      actions: canCreate ? [btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: '#/instances/new' })] : null,
    }),
    stats,
    h('div', { class: 'grid grid-main-side' },
      h('div', { class: 'stack' }, card({ title: 'Instanzen', actions: [btn('Alle Instanzen', { size: 'sm', href: '#/instances' })], body: instTable.el, flush: true })),
      h('div', { class: 'stack' }, side)));

  const renderStats = (data) => {
    const guests = resources.guests(hostView.rows(data)).filter((g) => !g.template);
    instTable.setRows(guests);
    const cur = myTenant();
    if (cur) { mount(stats, usageTiles(cur.tenant)); return; }
    const running = guests.filter((g) => g.status === 'running');
    mount(stats,
      stat({ label: 'Instanzen', icon: 'server', value: `${running.length}`, unit: `/ ${guests.length} aktiv`, href: '#/instances' }),
      stat({ label: 'vCPU', icon: 'cpu', value: String(guests.reduce((a, g) => a + (g.maxcpu || 0), 0)), unit: 'zugewiesen' }),
      stat({ label: 'Arbeitsspeicher', icon: 'memory', value: fmtBytes(guests.reduce((a, g) => a + (g.maxmem || 0), 0)), unit: 'zugewiesen' }),
      stat({ label: 'Disk', icon: 'disk', value: fmtBytes(guests.reduce((a, g) => a + (g.maxdisk || 0), 0)), unit: 'zugewiesen' }));
  };
  ctx.onCleanup(resources.subscribe(renderStats));
  // usage of the tenant is computed by the backend from the guest configurations
  ctx.poll(async () => { if (myTenant()) { await loadTenancy(); if (ctx.alive) renderStats(resources.data); } }, 20000);
  ctx.onCleanup(onTasks((tasks) => {
    const list = hostView.rows(tasks).slice(0, 8);
    mount(tasksBody, list.length ? list.map((t) => {
      const st = taskStatus(t);
      return h('div', { class: 'task-row', role: 'button', tabindex: '0', onclick: () => showTaskLog(t.upid), onkeydown: (e) => { if (e.key === 'Enter') showTaskLog(t.upid); } },
        st.running ? h('span', { class: 'spinner sm', style: { marginTop: '3px' } }) : statusEl('', st.kind),
        h('div', { class: 't-main' }, h('div', { class: 't-title ellipsis' }, taskTitle(t)), h('div', { class: 't-sub' }, `${displayUser(t.user)} · ${fmtRelative(t.starttime)}`)),
        h('span', { class: 'small muted' }, st.label));
    }) : h('div', { class: 'search-empty' }, 'Keine Aufgaben vorhanden.'));
  }));
}

export default async function dashboard(ctx) {
  if (!can('nodes', 'Sys.Audit')) return customerDashboard(ctx);
  ctx.setTitle('Übersicht');
  const stats = h('div', { class: 'grid grid-4 mb-16' });
  const nodesBody = h('div', { class: 'flex-col gap-16' });
  const storageBody = h('div', { class: 'flex-col gap-16' });
  const tasksBody = h('div');
  const nodeSel = h('select', { class: 'input input-sm', style: { width: 'auto' }, 'aria-label': 'Host' });
  let timeframe = 'hour';
  let node = null;

  const cpuChart = timeChart({ series: [{ key: 'cpu', label: 'CPU', color: 'var(--series-1)' }], kind: 'percent', height: 160 });
  const memChart = timeChart({ series: [{ key: 'memused', label: 'Belegt', color: 'var(--series-1)' }], kind: 'bytes', height: 160 });
  const netChart = timeChart({
    series: [
      { key: 'netin', label: 'Eingehend', color: 'var(--series-1)' },
      { key: 'netout', label: 'Ausgehend', color: 'var(--series-2)' },
    ],
    kind: 'rate', height: 160,
  });
  ctx.onCleanup(() => { cpuChart.destroy(); memChart.destroy(); netChart.destroy(); });

  const instTable = createTable({
    columns: [
      { key: 'name', title: 'Name', render: (g) => h('div', null, h('a', { class: 'cell-main', href: guestUrl(g) }, guestName(g)), h('div', { class: 'cell-sub' }, `${g.type === 'lxc' ? 'Container' : 'VM'} ${g.vmid} · ${g.node}`)) },
      { key: 'status', title: 'Status', render: guestStatus },
      { key: 'cpu', title: 'CPU', align: 'right', render: (g) => (g.status === 'running' ? fmtPct(g.cpu, 1) : '–') },
      { key: 'mem', title: 'RAM', render: (g) => (g.status === 'running' ? meter({ frac: g.maxmem ? g.mem / g.maxmem : 0, text: `${fmtBytes(g.mem)} / ${fmtBytes(g.maxmem)}` }) : h('span', { class: 'muted' }, fmtBytes(g.maxmem))) },
    ],
    rowKey: (g) => g.id,
    onRowClick: (g) => { location.hash = guestUrl(g); },
    footer: false,
    empty: () => emptyState({ icon: 'server', title: 'Noch keine Instanzen', text: 'Erstellen Sie Ihre erste virtuelle Maschine oder Ihren ersten Container.', action: btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: '#/instances/new' }) }),
  });

  const chartCard = card({
    title: 'Auslastung',
    subtitle: 'Host-Metriken aus den RRD-Daten von Proxmox VE',
    actions: [nodeSel, segmented(TIMEFRAMES.slice(0, 4), timeframe, (v) => { timeframe = v; loadCharts(); }, { size: 'sm' })],
    body: h('div', { class: 'grid grid-2' },
      h('div', null, h('div', { class: 'strong mb-8' }, 'CPU'), cpuChart.el),
      h('div', null, h('div', { class: 'strong mb-8' }, 'Arbeitsspeicher'), memChart.el),
      h('div', { class: 'span-2' }, h('div', { class: 'strong mb-8' }, 'Netzwerk'), netChart.el)),
  });

  mount(ctx.el,
    pageHeader({
      title: 'Übersicht',
      subtitle: [h('span', null, context.list.length === 1 ? `${context.list[0].kind === 'cluster' ? 'Cluster' : 'Host'} ${context.list[0].name}` : `${context.list.length} Verbindungen`), h('span', { class: 'sep' }), h('span', null, `Angemeldet als ${session.display || session.username}`)],
      actions: [
        btn('Image hochladen', { icon: 'upload', href: '#/images' }),
        btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: '#/instances/new' }),
      ],
    }),
    stats,
    h('div', { class: 'grid grid-main-side' },
      h('div', { class: 'stack' },
        chartCard,
        card({ title: 'Instanzen mit höchster Last', actions: [btn('Alle Instanzen', { size: 'sm', href: '#/instances' })], body: instTable.el, flush: true })),
      h('div', { class: 'stack' },
        card({ title: 'Hosts', actions: [btn('Details', { size: 'sm', href: '#/nodes' })], body: nodesBody }),
        card({ title: 'Speicher', actions: [btn('Details', { size: 'sm', href: '#/storage' })], body: storageBody }),
        card({ title: 'Letzte Aufgaben', actions: [btn('Alle', { size: 'sm', href: '#/tasks' })], body: tasksBody, flush: true }))));

  nodeSel.addEventListener('change', () => { node = nodeSel.value; loadCharts(); });

  async function loadCharts() {
    if (!node) return;
    try {
      const data = await api.get(`/nodes/${encodeURIComponent(node)}/rrddata`, { timeframe, cf: 'AVERAGE' });
      if (!ctx.alive) return;
      const pts = (data || []).sort((a, b) => a.time - b.time);
      const last = [...pts].reverse().find((d) => d.memtotal);
      cpuChart.update(pts);
      memChart.update(pts, last ? { value: last.memtotal, label: 'Gesamt' } : null);
      netChart.update(pts);
    } catch (e) { console.warn(e); }
  }

  function renderAll(raw) {
    const data = hostView.rows(raw);
    const nodes = resources.nodes(data).sort((a, b) => a.node.localeCompare(b.node));
    const guests = resources.guests(data).filter((g) => !g.template);
    const running = guests.filter((g) => g.status === 'running');
    const vms = guests.filter((g) => g.type === 'qemu').length;
    const cts = guests.filter((g) => g.type === 'lxc').length;
    const online = nodes.filter((n) => n.status === 'online');
    const cpuTotal = online.reduce((s, n) => s + (n.maxcpu || 0), 0);
    const cpuUsed = online.reduce((s, n) => s + (n.cpu || 0) * (n.maxcpu || 0), 0);
    const memTotal = online.reduce((s, n) => s + (n.maxmem || 0), 0);
    const memUsed = online.reduce((s, n) => s + (n.mem || 0), 0);
    const vcpuAssigned = guests.reduce((s, g) => s + (g.maxcpu || 0), 0);
    const seen = new Set();
    let stTotal = 0; let stUsed = 0;
    for (const s of resources.storages(data)) {
      if (s.status !== 'available') continue;
      const key = s.shared ? s.storage : `${s.node}/${s.storage}`;
      if (seen.has(key)) continue;
      seen.add(key);
      stTotal += s.maxdisk || 0;
      stUsed += s.disk || 0;
    }

    mount(stats,
      stat({ label: 'Instanzen', icon: 'server', value: `${running.length}`, unit: `/ ${guests.length} aktiv`, sub: [h('span', null, `${vms} VMs`), h('span', null, `${cts} Container`)], href: '#/instances' }),
      stat({ label: 'CPU-Auslastung', icon: 'cpu', value: fmtPct(cpuTotal ? cpuUsed / cpuTotal : 0, 1), sub: [h('span', null, `${cpuTotal} Kerne`), h('span', null, `${vcpuAssigned} vCPU zugewiesen`)], accent: 'var(--series-1)' }),
      stat({ label: 'Arbeitsspeicher', icon: 'memory', value: fmtBytes(memUsed), unit: `/ ${fmtBytes(memTotal)}`, sub: meter({ frac: memTotal ? memUsed / memTotal : 0 }), accent: 'var(--series-1)' }),
      stat({ label: 'Speicherplatz', icon: 'database', value: fmtBytes(stUsed), unit: `/ ${fmtBytes(stTotal)}`, sub: meter({ frac: stTotal ? stUsed / stTotal : 0 }), accent: 'var(--series-1)', href: '#/storage' }));

    // node selector
    const names = online.map((n) => n.node);
    if (!node || !names.includes(node)) {
      node = names[0] || null;
      nodeSel.replaceChildren(...names.map((n) => h('option', { value: n }, n)));
      if (node) nodeSel.value = node;
      loadCharts();
    } else if (nodeSel.options.length !== names.length) {
      nodeSel.replaceChildren(...names.map((n) => h('option', { value: n }, n)));
      nodeSel.value = node;
    }
    nodeSel.classList.toggle('hidden', names.length <= 1);

    mount(nodesBody, nodes.length ? nodes.map((n) => h('div', null,
      h('div', { class: 'flex between mb-8' }, h('a', { class: 'strong', href: `#/node/${encodeURIComponent(n.node)}` }, n.node), nodeStatus(n)),
      n.status === 'online' ? h('div', { class: 'grid grid-2', style: { gap: '10px 16px' } },
        meter({ label: 'CPU', frac: n.cpu, text: fmtPct(n.cpu, 0) }),
        meter({ label: 'RAM', frac: n.maxmem ? n.mem / n.maxmem : 0, text: `${fmtBytes(n.mem, 1)} / ${fmtBytes(n.maxmem, 0)}` }),
        meter({ label: 'Root-Disk', frac: n.maxdisk ? n.disk / n.maxdisk : 0, text: fmtPct(n.maxdisk ? n.disk / n.maxdisk : 0, 0) }),
        h('div', { class: 'small muted', style: { alignSelf: 'end' } }, `Laufzeit ${fmtUptime(n.uptime)}`)) : h('div', { class: 'muted small' }, 'Host nicht erreichbar'))) : h('div', { class: 'muted' }, 'Keine Hosts'));

    const sts = resources.storages(data).filter((s) => s.status === 'available')
      .sort((a, b) => (b.maxdisk ? b.disk / b.maxdisk : 0) - (a.maxdisk ? a.disk / a.maxdisk : 0));
    const shown = new Set();
    const rows = [];
    for (const s of sts) {
      const key = s.shared ? s.storage : `${s.node}/${s.storage}`;
      if (shown.has(key)) continue;
      shown.add(key);
      rows.push(s);
    }
    mount(storageBody, rows.length ? rows.slice(0, 6).map((s) => h('div', null,
      meter({
        label: h('a', { href: `#/storage/${encodeURIComponent(s.node)}/${encodeURIComponent(s.storage)}` }, `${s.storage}${nodes.length > 1 && !s.shared ? ` (${s.node})` : ''}`),
        frac: s.maxdisk ? s.disk / s.maxdisk : 0,
        text: `${fmtBytes(s.disk)} / ${fmtBytes(s.maxdisk)}`,
      }))) : h('div', { class: 'muted' }, 'Kein Speicher verfügbar'));

    const top = [...running].sort((a, b) => (b.cpu || 0) - (a.cpu || 0)).slice(0, 6);
    instTable.setRows(top.length ? top : guests.slice(0, 6));
  }

  ctx.onCleanup(resources.subscribe(renderAll));
  ctx.onCleanup(onTasks((tasks) => {
    const list = hostView.rows(tasks).slice(0, 8);
    mount(tasksBody, list.length ? list.map((t) => {
      const st = taskStatus(t);
      return h('div', { class: 'task-row', role: 'button', tabindex: '0', onclick: () => showTaskLog(t.upid), onkeydown: (e) => { if (e.key === 'Enter') showTaskLog(t.upid); } },
        st.running ? h('span', { class: 'spinner sm', style: { marginTop: '3px' } }) : statusEl('', st.kind),
        h('div', { class: 't-main' }, h('div', { class: 't-title ellipsis' }, taskTitle(t)), h('div', { class: 't-sub' }, `${displayUser(t.user)} · ${fmtRelative(t.starttime)}`)),
        h('span', { class: 'small muted' }, st.label));
    }) : h('div', { class: 'search-empty' }, 'Keine Aufgaben vorhanden.'));
  }));
  ctx.poll(loadCharts, 60000);
}

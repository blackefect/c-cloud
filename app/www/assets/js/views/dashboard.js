import { h, mount, btn, card, cell2, pageHeader, stat, meter, guestStatus, emptyState, segmented, createTable, nodeStatus } from '../ui.js';
import { api, session, can, context } from '../api.js';
import { hostView, resources, onTasks, myTenant, loadTenancy, TENANT_ROLES } from '../store.js';
import { distinctStorages, taskRows } from './common.js';
import { usageTiles } from './tenants.js';
import { timeChart, TIMEFRAMES } from '../charts.js';
import { enc, fmtBytes, fmtPct, fmtUptime, guestName, guestUrl, sortBy, sumBy } from '../util.js';

const newBtn = () => btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: '#/instances/new' });

function instanceTable({ withNode, canCreate = true, defaultSort }) {
  return createTable({
    footer: false, defaultSort,
    onRowClick: (g) => { location.hash = guestUrl(g); },
    columns: [
      { key: 'name', title: 'Name', sort: defaultSort && ((g) => guestName(g).toLowerCase()), render: (g) => cell2(guestName(g), `${g.type === 'lxc' ? 'Container' : 'VM'} ${g.vmid}${withNode ? ` · ${g.node}` : ''}`, guestUrl(g)) },
      { key: 'status', title: 'Status', render: guestStatus },
      { key: 'cpu', title: 'CPU', align: 'right', render: (g) => (g.status === 'running' ? fmtPct(g.cpu, 1) : '–') },
      { key: 'mem', title: 'RAM', render: (g) => (g.status === 'running' ? meter({ frac: g.maxmem ? g.mem / g.maxmem : 0, text: `${fmtBytes(g.mem)} / ${fmtBytes(g.maxmem)}` }) : h('span', { class: 'muted' }, fmtBytes(g.maxmem))) },
    ],
    empty: () => emptyState({
      icon: 'server', title: 'Noch keine Instanzen',
      text: canCreate ? 'Erstellen Sie Ihre erste virtuelle Maschine oder Ihren ersten Container.' : 'Hier erscheinen die Instanzen Ihres Mandanten.',
      action: canCreate ? newBtn() : null,
    }),
  });
}

function taskCard(ctx) {
  const body = h('div');
  ctx.onCleanup(onTasks((tasks) => mount(body, taskRows(tasks, 8))));
  return card({ title: 'Letzte Aufgaben', actions: [btn('Alle', { size: 'sm', href: '#/tasks' })], body, flush: true });
}

/* Users without access to the hosts (e.g. tenant members) get a view of their own resources. */
async function customerDashboard(ctx) {
  ctx.setTitle('Übersicht');
  const mt = myTenant();
  const stats = h('div', { class: 'grid grid-4 mb-16' });
  const canCreate = !mt || mt.role !== 'viewer';
  const instTable = instanceTable({ canCreate, defaultSort: { key: 'name', dir: 'asc' } });
  mount(ctx.el,
    pageHeader({
      title: 'Übersicht',
      subtitle: [mt ? h('span', null, mt.tenant.name) : null, mt ? h('span', { class: 'sep' }) : null, h('span', null, `Angemeldet als ${session.display || session.username}`)],
      actions: canCreate ? newBtn() : null,
    }),
    stats,
    h('div', { class: 'grid grid-main-side' },
      h('div', { class: 'stack' }, card({ title: 'Instanzen', actions: [btn('Alle Instanzen', { size: 'sm', href: '#/instances' })], body: instTable.el, flush: true })),
      h('div', { class: 'stack' },
        mt ? card({
          title: 'Mandant', actions: [btn('Details', { size: 'sm', href: `#/tenant/${enc(mt.tenant.id)}` })],
          body: h('div', { class: 'flex-col gap-8' },
            h('div', { class: 'strong' }, mt.tenant.name),
            h('div', { class: 'small muted' }, `Ihre Rolle: ${TENANT_ROLES[mt.role].label} – ${TENANT_ROLES[mt.role].text}`),
            mt.tenant.contact ? h('div', { class: 'small muted' }, `Ansprechpartner: ${mt.tenant.contact}`) : null),
        }) : null,
        taskCard(ctx))));

  const renderStats = (data) => {
    const guests = resources.guests(hostView.rows(data)).filter((g) => !g.template);
    instTable.setRows(guests);
    const cur = myTenant();
    if (cur) { mount(stats, usageTiles(cur.tenant)); return; }
    const running = guests.filter((g) => g.status === 'running');
    mount(stats,
      stat({ label: 'Instanzen', icon: 'server', value: `${running.length}`, unit: `/ ${guests.length} aktiv`, href: '#/instances' }),
      stat({ label: 'vCPU', icon: 'cpu', value: String(sumBy(guests, (g) => g.maxcpu)), unit: 'zugewiesen' }),
      stat({ label: 'Arbeitsspeicher', icon: 'memory', value: fmtBytes(sumBy(guests, (g) => g.maxmem)), unit: 'zugewiesen' }),
      stat({ label: 'Disk', icon: 'disk', value: fmtBytes(sumBy(guests, (g) => g.maxdisk)), unit: 'zugewiesen' }));
  };
  ctx.onCleanup(resources.subscribe(renderStats));
  // usage of the tenant is computed by the backend from the guest configurations
  ctx.poll(async () => { if (myTenant()) { await loadTenancy(); if (ctx.alive) renderStats(resources.data); } }, 20000);
}

export default async function dashboard(ctx) {
  if (!can('nodes', 'Sys.Audit')) return customerDashboard(ctx);
  ctx.setTitle('Übersicht');
  const stats = h('div', { class: 'grid grid-4 mb-16' });
  const nodesBody = h('div', { class: 'flex-col gap-16' });
  const storageBody = h('div', { class: 'flex-col gap-16' });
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

  const instTable = instanceTable({ withNode: true });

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
        newBtn(),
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
        taskCard(ctx))));

  nodeSel.addEventListener('change', () => { node = nodeSel.value; loadCharts(); });

  async function loadCharts() {
    if (!node) return;
    try {
      const data = await api.get(`/nodes/${enc(node)}/rrddata`, { timeframe, cf: 'AVERAGE' });
      if (!ctx.alive) return;
      const pts = (data || []).sort((a, b) => a.time - b.time);
      const last = pts.findLast((d) => d.memtotal);
      cpuChart.update(pts);
      memChart.update(pts, last ? { value: last.memtotal, label: 'Gesamt' } : null);
      netChart.update(pts);
    } catch (e) { console.warn(e); }
  }

  function renderAll(raw) {
    const data = hostView.rows(raw);
    const nodes = sortBy(resources.nodes(data), (n) => n.node);
    const guests = resources.guests(data).filter((g) => !g.template);
    const running = guests.filter((g) => g.status === 'running');
    const vms = guests.filter((g) => g.type === 'qemu').length;
    const online = nodes.filter((n) => n.status === 'online');
    const cpuTotal = sumBy(online, (n) => n.maxcpu);
    const cpuUsed = sumBy(online, (n) => n.cpu * n.maxcpu);
    const memTotal = sumBy(online, (n) => n.maxmem);
    const memUsed = sumBy(online, (n) => n.mem);
    const storages = distinctStorages(data);
    const usage = (s) => (s.maxdisk ? s.disk / s.maxdisk : 0);
    const stTotal = sumBy(storages, (s) => s.maxdisk);
    const stUsed = sumBy(storages, (s) => s.disk);

    mount(stats,
      stat({ label: 'Instanzen', icon: 'server', value: `${running.length}`, unit: `/ ${guests.length} aktiv`, sub: [h('span', null, `${vms} VMs`), h('span', null, `${guests.length - vms} Container`)], href: '#/instances' }),
      stat({ label: 'CPU-Auslastung', icon: 'cpu', value: fmtPct(cpuTotal ? cpuUsed / cpuTotal : 0, 1), sub: [h('span', null, `${cpuTotal} Kerne`), h('span', null, `${sumBy(guests, (g) => g.maxcpu)} vCPU zugewiesen`)], accent: 'var(--series-1)' }),
      stat({ label: 'Arbeitsspeicher', icon: 'memory', value: fmtBytes(memUsed), unit: `/ ${fmtBytes(memTotal)}`, sub: meter({ frac: memTotal ? memUsed / memTotal : 0 }), accent: 'var(--series-1)' }),
      stat({ label: 'Speicherplatz', icon: 'database', value: fmtBytes(stUsed), unit: `/ ${fmtBytes(stTotal)}`, sub: meter({ frac: stTotal ? stUsed / stTotal : 0 }), accent: 'var(--series-1)', href: '#/storage' }));

    // node selector
    const names = online.map((n) => n.node);
    const changed = !names.includes(node);
    if (changed) node = names[0] || null;
    if (changed || nodeSel.options.length !== names.length) {
      mount(nodeSel, names.map((n) => h('option', { value: n }, n)));
      nodeSel.value = node;
    }
    if (changed) loadCharts();
    nodeSel.classList.toggle('hidden', names.length <= 1);

    mount(nodesBody, nodes.length ? nodes.map((n) => h('div', null,
      h('div', { class: 'flex between mb-8' }, h('a', { class: 'strong', href: `#/node/${enc(n.node)}` }, n.node), nodeStatus(n)),
      n.status === 'online' ? h('div', { class: 'grid grid-2', style: { gap: '10px 16px' } },
        meter({ label: 'CPU', frac: n.cpu, text: fmtPct(n.cpu, 0) }),
        meter({ label: 'RAM', frac: n.maxmem ? n.mem / n.maxmem : 0, text: `${fmtBytes(n.mem, 1)} / ${fmtBytes(n.maxmem, 0)}` }),
        meter({ label: 'Root-Disk', frac: n.maxdisk ? n.disk / n.maxdisk : 0, text: fmtPct(n.maxdisk ? n.disk / n.maxdisk : 0, 0) }),
        h('div', { class: 'small muted', style: { alignSelf: 'end' } }, `Laufzeit ${fmtUptime(n.uptime)}`)) : h('div', { class: 'muted small' }, 'Host nicht erreichbar'))) : h('div', { class: 'muted' }, 'Keine Hosts'));

    mount(storageBody, storages.length ? sortBy(storages, (s) => -usage(s)).slice(0, 6).map((s) => h('div', null,
      meter({
        label: h('a', { href: `#/storage/${enc(s.node)}/${enc(s.storage)}` }, `${s.storage}${nodes.length > 1 && !s.shared ? ` (${s.node})` : ''}`),
        frac: usage(s),
        text: `${fmtBytes(s.disk)} / ${fmtBytes(s.maxdisk)}`,
      }))) : h('div', { class: 'muted' }, 'Kein Speicher verfügbar'));

    instTable.setRows((running.length ? sortBy(running, (g) => -(g.cpu || 0)) : guests).slice(0, 6));
  }

  ctx.onCleanup(resources.subscribe(renderAll));
  ctx.poll(loadCharts, 60000);
}

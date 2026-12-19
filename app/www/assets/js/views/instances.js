import { h, mount, btn, card, pageHeader, meter, guestStatus, createTable, emptyState, menuButton, tagBadges, segmented, icon, toast, confirmDialog, copyInline } from '../ui.js';
import { api } from '../api.js';
import { resources, guestIps, requestIps, onIpUpdate, trackTask, tenancy, tenantOfPool } from '../store.js';
import { fmtBytes, fmtPct, fmtUptime, guestName, guestUrl, debounce } from '../util.js';
import { guestMenuItems, powerAction, openConsoleWindow, guestBase, POWER } from './guest-actions.js';

export default async function instances(ctx) {
  ctx.setTitle('Instanzen');
  const q = ctx.query;
  const state = {
    type: q.get('type') || 'all',
    status: q.get('status') || 'all',
    node: q.get('node') || 'all',
    templates: q.get('templates') === '1',
    tenant: q.get('tenant') || 'all',
  };
  const showTenants = tenancy.operator && tenancy.tenants.length > 0;
  const saveQuery = () => {
    const o = {};
    if (state.type !== 'all') o.type = state.type;
    if (state.status !== 'all') o.status = state.status;
    if (state.node !== 'all') o.node = state.node;
    if (state.templates) o.templates = '1';
    if (state.tenant !== 'all') o.tenant = state.tenant;
    ctx.setQuery(o);
  };

  const ipCell = (g) => {
    if (g.status !== 'running' || g.template) return h('span', { class: 'faint' }, '–');
    const ips = guestIps(g);
    if (ips === null) return h('span', { class: 'spinner sm' });
    if (!ips.length) return h('span', { class: 'faint small', title: g.type === 'qemu' ? 'Keine Daten – ist der QEMU Guest Agent installiert und aktiviert?' : 'Keine IP-Adressen gemeldet' }, 'unbekannt');
    return h('div', { class: 'ip-list' }, ips.slice(0, 3).map((ip) => copyInline(ip)), ips.length > 3 ? h('span', { class: 'faint' }, `+${ips.length - 3}`) : null);
  };

  const quickPower = (g) => {
    if (g.template) return null;
    if (g.status === 'running') {
      return btn('Herunterfahren', { iconOnly: true, icon: 'power', size: 'sm', kind: 'ghost', onClick: () => powerAction(g, 'shutdown') });
    }
    return btn('Starten', { iconOnly: true, icon: 'play', size: 'sm', kind: 'ghost', onClick: () => powerAction(g, 'start') });
  };

  const table = createTable({
    search: true,
    searchPlaceholder: 'Name, ID, IP oder Tag …',
    selectable: true,
    rowKey: (g) => g.id,
    defaultSort: { key: 'vmid', dir: 'asc' },
    searchExtra: (g) => `${(guestIps(g) || []).join(' ')} ${g.tags || ''} ${g.pool || ''} ${(tenantOfPool(g.pool) || {}).name || ''}`,
    onRowClick: (g) => { location.hash = guestUrl(g); },
    rowClass: (g) => (g.template ? 'dim' : null),
    columns: [
      {
        key: 'name', title: 'Name', sort: (g) => guestName(g).toLowerCase(), search: (g) => `${guestName(g)} ${g.vmid}`,
        render: (g) => h('div', { class: 'cell-flex' },
          h('span', { class: ['cell-icon', g.type === 'lxc' ? 'ct' : 'vm'] }, icon(g.type === 'lxc' ? 'container' : 'vm', 16)),
          h('div', { style: { minWidth: 0 } },
            h('a', { class: 'cell-main', href: guestUrl(g) }, guestName(g)),
            h('div', { class: 'cell-sub' }, `${g.type === 'lxc' ? 'Container' : 'VM'} · ID ${g.vmid}`))),
      },
      { key: 'vmid', title: 'ID', sort: (g) => Number(g.vmid), render: (g) => h('span', { class: 'mono' }, String(g.vmid)), thClass: 'hidden', className: 'hidden' },
      { key: 'status', title: 'Status', sort: (g) => (g.template ? 'z' : g.status), render: guestStatus },
      showTenants ? {
        key: 'tenant', title: 'Mandant', sort: (g) => (tenantOfPool(g.pool) || {}).name || '',
        render: (g) => {
          const t = tenantOfPool(g.pool);
          return t ? h('a', { href: `#/tenant/${encodeURIComponent(t.id)}`, onclick: (e) => e.stopPropagation() }, t.name) : h('span', { class: 'faint' }, '–');
        },
      } : null,
      { key: 'ip', title: 'IP-Adressen', render: ipCell },
      {
        key: 'cpu', title: 'CPU', sort: (g) => (g.status === 'running' ? g.cpu : -1),
        render: (g) => h('div', null, h('div', null, g.status === 'running' ? fmtPct(g.cpu, 1) : '–'), h('div', { class: 'cell-sub' }, `${g.maxcpu} vCPU`)),
        className: 'nowrap',
      },
      {
        key: 'mem', title: 'Arbeitsspeicher', sort: (g) => g.maxmem,
        render: (g) => (g.status === 'running' && g.maxmem
          ? meter({ frac: g.mem / g.maxmem, text: `${fmtBytes(g.mem)} / ${fmtBytes(g.maxmem)}` })
          : h('span', null, fmtBytes(g.maxmem))),
      },
      { key: 'disk', title: 'Disk', align: 'right', sort: (g) => g.maxdisk, render: (g) => fmtBytes(g.maxdisk), thClass: 'col-lg', className: 'col-lg' },
      { key: 'node', title: 'Host', sort: true, thClass: 'col-node', className: 'col-node' },
      { key: 'uptime', title: 'Laufzeit', sort: (g) => g.uptime || 0, render: (g) => (g.status === 'running' ? fmtUptime(g.uptime) : '–'), thClass: 'col-lg', className: 'nowrap col-lg' },
      { key: 'tags', title: 'Tags', render: (g) => tagBadges(g.tags), search: (g) => g.tags || '' },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (g) => h('div', { class: 'row-actions' },
          !g.template && g.status === 'running' ? btn('Konsole', { iconOnly: true, icon: 'terminal', size: 'sm', kind: 'ghost', onClick: () => openConsoleWindow({ type: g.type, node: g.node, vmid: g.vmid, name: g.name }) }) : null,
          quickPower(g),
          menuButton('Aktionen', () => guestMenuItems(g), { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' })),
      },
    ].filter(Boolean),
    bulkActions: (sel) => {
      const act = (action) => async () => {
        const targets = sel.filter((g) => !g.template && (action === 'start' ? g.status !== 'running' : g.status === 'running'));
        if (!targets.length) { toast({ kind: 'warning', title: 'Keine passenden Instanzen ausgewählt' }); return; }
        if (action !== 'start') {
          const ok = await confirmDialog({
            title: `${targets.length} Instanz(en): ${POWER[action].label}?`,
            message: targets.map(guestName).join(', '),
            confirmText: POWER[action].label,
            danger: !!POWER[action].danger,
          });
          if (!ok) return;
        }
        let failed = 0;
        await Promise.all(targets.map(async (g) => {
          try {
            const upid = await api.post(`${guestBase(g)}/status/${action}`);
            trackTask(upid, { quietSuccess: true }).catch(() => {});
          } catch { failed++; }
        }));
        toast({ kind: failed ? 'warning' : 'info', title: `${POWER[action].label}: ${targets.length - failed} Instanz(en) beauftragt`, text: failed ? `${failed} Aufträge fehlgeschlagen` : null });
        table.clearSelection();
      };
      return [
        btn('Starten', { size: 'sm', icon: 'play', onClick: act('start') }),
        btn('Herunterfahren', { size: 'sm', icon: 'power', onClick: act('shutdown') }),
        btn('Neu starten', { size: 'sm', icon: 'restart', onClick: act('reboot') }),
        btn('Stoppen', { size: 'sm', icon: 'stop', kind: 'danger-outline', onClick: act('stop') }),
      ];
    },
    empty: () => emptyState({
      icon: 'server', title: 'Keine Instanzen',
      text: 'Hier erscheinen Ihre virtuellen Maschinen und Container.',
      action: btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: '#/instances/new' }),
    }),
  });

  const nodeSel = h('select', { class: 'input input-sm', style: { width: 'auto' }, 'aria-label': 'Host-Filter' });
  nodeSel.addEventListener('change', () => { state.node = nodeSel.value; applyFilter(); });
  const statusSel = h('select', { class: 'input input-sm', style: { width: 'auto' }, 'aria-label': 'Status-Filter' },
    h('option', { value: 'all' }, 'Alle Status'), h('option', { value: 'running' }, 'Läuft'), h('option', { value: 'stopped' }, 'Gestoppt'));
  statusSel.value = state.status;
  statusSel.addEventListener('change', () => { state.status = statusSel.value; applyFilter(); });
  const tenantSel = h('select', { class: ['input', 'input-sm', !showTenants && 'hidden'], style: { width: 'auto' }, 'aria-label': 'Mandanten-Filter' },
    h('option', { value: 'all' }, 'Alle Mandanten'), h('option', { value: 'none' }, 'Ohne Mandant'),
    ...tenancy.tenants.map((t) => h('option', { value: t.id }, t.name)));
  tenantSel.value = [...tenantSel.options].some((o) => o.value === state.tenant) ? state.tenant : 'all';
  state.tenant = tenantSel.value;
  tenantSel.addEventListener('change', () => { state.tenant = tenantSel.value; applyFilter(); });
  const tplCheck = h('label', { class: 'check small' }, h('input', { type: 'checkbox', checked: state.templates, onchange: (e) => { state.templates = e.target.checked; applyFilter(); } }), 'Vorlagen anzeigen');

  function applyFilter() {
    saveQuery();
    table.setFilter((g) => (state.type === 'all' || g.type === state.type)
      && (state.status === 'all' || (state.status === 'running' ? g.status === 'running' : g.status !== 'running'))
      && (state.node === 'all' || g.node === state.node)
      && (state.tenant === 'all' || (state.tenant === 'none' ? !tenantOfPool(g.pool) : (tenantOfPool(g.pool) || {}).id === state.tenant))
      && (state.templates || !g.template));
  }

  const header = pageHeader({
    title: 'Instanzen',
    subtitle: 'Virtuelle Maschinen und Container',
    actions: [
      btn('Aktualisieren', { icon: 'refresh', iconOnly: true, onClick: () => resources.refresh() }),
      btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: '#/instances/new' }),
    ],
  });
  const toolbar = h('div', { class: 'flex flex-wrap' },
    segmented([['all', 'Alle'], ['qemu', 'VMs'], ['lxc', 'Container']], state.type, (v) => { state.type = v; applyFilter(); }, { size: 'sm' }),
    statusSel, nodeSel, tenantSel, tplCheck);
  table.el.querySelector('.table-toolbar').insertBefore(toolbar, table.el.querySelector('.table-toolbar .spacer'));

  mount(ctx.el, header, card({ body: table.el, flush: true }));
  applyFilter();

  const rerender = debounce(() => table.rerender(), 150);
  ctx.onCleanup(onIpUpdate(rerender));
  ctx.onCleanup(resources.subscribe((data) => {
    const guests = resources.guests(data);
    const nodes = resources.nodes(data).map((n) => n.node).sort();
    if (nodeSel.options.length !== nodes.length + 1) {
      nodeSel.replaceChildren(h('option', { value: 'all' }, 'Alle Hosts'), ...nodes.map((n) => h('option', { value: n }, n)));
      nodeSel.value = nodes.includes(state.node) ? state.node : 'all';
    }
    nodeSel.classList.toggle('hidden', nodes.length <= 1);
    table.el.classList.toggle('single-node', nodes.length <= 1);
    table.setRows(guests);
    requestIps(guests);
  }));
}

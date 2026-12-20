import { h, mount, btn, card, pageHeader, meter, guestStatus, createTable, emptyState, menuButton, tagBadges, segmented, icon, toast, confirmDialog, formDialog, copyInline, showContextMenu } from '../ui.js';
import { api, cloud } from '../api.js';
import { hostView, resources, guestIps, requestIps, onIpUpdate, trackTask, tenancy, tenantOfPool } from '../store.js';
import { fmtBytes, fmtPct, fmtUptime, guestName, guestUrl, debounce } from '../util.js';
import { guestMenuItems, powerAction, openConsoleWindow, guestBase, POWER } from './guest-actions.js';

export default async function instances(ctx) {
  ctx.setTitle('Instanzen');
  const q = ctx.query;
  const state = {
    type: q.get('type') || 'all',
    status: q.get('status') || 'all',
    node: hostView.node ? 'all' : q.get('node') || 'all',
    view: q.get('view') === 'tree' ? 'tree' : 'list',
    templates: q.get('templates') === '1',
    tenant: q.get('tenant') || 'all',
  };
  let folderPrefs = await cloud.get('/cloud/instance-folders').catch(() => ({ folders: [], assignments: {} }));
  folderPrefs = { folders: folderPrefs.folders || [], assignments: folderPrefs.assignments || {} };
  let allGuests = [];
  const guestKey = (g) => `${g.connection || ''}:${g.type}/${g.vmid}`;
  const assignedFolder = (g) => folderPrefs.assignments[guestKey(g)] || '';
  const persistFolders = async () => {
    folderPrefs = await cloud.put('/cloud/instance-folders', folderPrefs);
    table.rerender();
    renderTree();
  };
  const moveToFolder = async (g) => {
    const r = await formDialog({
      title: `„${guestName(g)}“ in Ordner legen`, icon: 'folder', submitText: 'Verschieben',
      fields: [{ name: 'folder', label: 'Ordner', type: 'select', options: [['', 'Kein Ordner'], ...folderPrefs.folders.map((f) => [f, f])], value: assignedFolder(g), keepUnknown: false }],
    });
    if (!r) return;
    const assignments = { ...folderPrefs.assignments };
    if (r.folder) assignments[guestKey(g)] = r.folder; else delete assignments[guestKey(g)];
    folderPrefs = { ...folderPrefs, assignments };
    await persistFolders();
  };
  const createFolder = async () => {
    const r = await formDialog({
      title: 'Instanzordner erstellen', icon: 'folder', submitText: 'Erstellen',
      fields: [
        { name: 'name', label: 'Ordnername', required: true, validate: (v) => (v.length > 64 ? 'Höchstens 64 Zeichen' : (!v.trim() || /[\\/\\x00-\\x1f]/.test(v) ? 'Name ohne Schrägstriche oder Steuerzeichen eingeben' : null)) },
        { name: 'parent', label: 'Übergeordneter Ordner', type: 'select', empty: 'Oberste Ebene', keepUnknown: false, options: folderPrefs.folders.map((f) => [f, f]) },
      ],
    });
    if (!r) return;
    const path = [r.parent, r.name.trim()].filter(Boolean).join('/');
    if (folderPrefs.folders.includes(path)) { toast({ kind: 'warning', title: 'Dieser Ordner existiert bereits' }); return; }
    folderPrefs = { ...folderPrefs, folders: [...folderPrefs.folders, path].sort((a, b) => a.localeCompare(b, 'de')) };
    await persistFolders();
  };
  const removeFolder = async () => {
    if (!folderPrefs.folders.length) { toast({ kind: 'info', title: 'Noch keine Ordner vorhanden' }); return; }
    const r = await formDialog({
      title: 'Ordner entfernen', icon: 'trash', submitText: 'Entfernen', danger: true,
      intro: 'Unterordner werden ebenfalls entfernt. Instanzen rücken in den übergeordneten Ordner.',
      fields: [{ name: 'folder', label: 'Ordner', type: 'select', required: true, options: folderPrefs.folders.map((f) => [f, f]) }],
    });
    if (!r) return;
    const parent = r.folder.includes('/') ? r.folder.slice(0, r.folder.lastIndexOf('/')) : '';
    const removed = new Set(folderPrefs.folders.filter((f) => f === r.folder || f.startsWith(`${r.folder}/`)));
    const folders = folderPrefs.folders.filter((f) => !removed.has(f));
    const assignments = { ...folderPrefs.assignments };
    for (const [id, path] of Object.entries(assignments)) if (removed.has(path)) {
      if (parent) assignments[id] = parent; else delete assignments[id];
    }
    folderPrefs = { folders, assignments };
    await persistFolders();
  };
  const showTenants = tenancy.operator && tenancy.tenants.length > 0;
  const saveQuery = () => {
    const o = {};
    if (state.type !== 'all') o.type = state.type;
    if (state.status !== 'all') o.status = state.status;
    if (state.node !== 'all') o.node = state.node;
    if (state.templates) o.templates = '1';
    if (state.tenant !== 'all') o.tenant = state.tenant;
    if (state.view === 'tree') o.view = 'tree';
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
    onRowContextMenu: (g, e) => showContextMenu(e.clientX, e.clientY, [...guestMenuItems(g), 'sep', { label: 'In Ordner verschieben', icon: 'folder', onClick: () => moveToFolder(g) }]),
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
          menuButton('Aktionen', () => [...guestMenuItems(g), 'sep', { label: 'In Ordner verschieben', icon: 'folder', onClick: () => moveToFolder(g) }], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' })),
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
  const treeHost = h('div', { class: ['instance-tree', state.view !== 'tree' && 'hidden'] });
  const treeSearch = h('input', { class: 'input', type: 'search', placeholder: 'Baum durchsuchen …', 'aria-label': 'Baum durchsuchen' });
  const treeContent = h('div', { class: 'instance-tree-content' });
  treeSearch.addEventListener('input', renderTree);

  function treeLeaf(g) {
    const leaf = h('div', { class: 'instance-tree-leaf' },
      h('a', { href: guestUrl(g), class: 'cell-main' }, guestName(g)),
      h('span', { class: 'cell-sub' }, `${g.type === 'lxc' ? 'Container' : 'VM'} · ${g.vmid} · ${g.node}`),
      guestStatus(g),
      btn('Ordner ändern', { size: 'sm', icon: 'folder', onClick: () => moveToFolder(g) }));
    leaf.addEventListener('contextmenu', (e) => {
      e.preventDefault(); e.stopPropagation();
      showContextMenu(e.clientX, e.clientY, [...guestMenuItems(g), 'sep', { label: 'In Ordner verschieben', icon: 'folder', onClick: () => moveToFolder(g) }]);
    });
    return leaf;
  }

  function renderTree() {
    const needle = treeSearch.value.trim().toLocaleLowerCase('de');
    const guests = allGuests.filter((g) => (state.type === 'all' || g.type === state.type)
      && (state.status === 'all' || (state.status === 'running' ? g.status === 'running' : g.status !== 'running'))
      && (state.node === 'all' || g.node === state.node)
      && (state.tenant === 'all' || (state.tenant === 'none' ? !tenantOfPool(g.pool) : (tenantOfPool(g.pool) || {}).id === state.tenant))
      && (state.templates || !g.template)
      && (!needle || `${guestName(g)} ${g.vmid} ${g.node} ${g.pool || ''} ${assignedFolder(g)}`.toLocaleLowerCase('de').includes(needle)));
    const childFolders = (parent) => folderPrefs.folders.filter((f) => {
      const up = f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '';
      return up === parent;
    });
    const folderNode = (path) => {
      const own = guests.filter((g) => assignedFolder(g) === path);
      const children = childFolders(path);
      const count = own.length + children.reduce((n, f) => n + guests.filter((g) => assignedFolder(g).startsWith(`${f}/`) || assignedFolder(g) === f).length, 0);
      return h('details', { class: 'instance-tree-group', open: true },
        h('summary', null, icon('folder', 15), ` ${path.split('/').at(-1)} `, h('span', { class: 'faint' }, String(count))),
        h('div', { class: 'instance-tree-children' }, children.map(folderNode), own.map(treeLeaf)));
    };
    const knownFolders = new Set(folderPrefs.folders);
    const unfiled = guests.filter((g) => !knownFolders.has(assignedFolder(g)));
    const byNode = new Map();
    for (const g of unfiled) byNode.set(g.node, [...(byNode.get(g.node) || []), g]);
    mount(treeContent,
      folderPrefs.folders.filter((f) => !f.includes('/')).map(folderNode),
      [...byNode.entries()].sort(([a], [b]) => a.localeCompare(b, 'de')).map(([node, items]) =>
        h('details', { class: 'instance-tree-group', open: true },
          h('summary', null, icon('server', 15), ` ${node} `, h('span', { class: 'faint' }, String(items.length))),
          h('div', { class: 'instance-tree-children' }, items.map(treeLeaf)))),
      guests.length && !folderPrefs.folders.length && !byNode.size ? emptyState({ icon: 'server', title: 'Keine passenden Instanzen' }) : null,
      !guests.length ? emptyState({ icon: 'server', title: 'Keine passenden Instanzen' }) : null);
  }

  const viewPicker = segmented([['list', 'Liste'], ['tree', 'Baum']], state.view, (view) => {
    state.view = view;
    saveQuery();
    table.el.querySelector('.table-wrap').classList.toggle('hidden', view === 'tree');
    table.el.querySelector('.table-search')?.classList.toggle('hidden', view === 'tree');
    treeHost.classList.toggle('hidden', view !== 'tree');
    if (view === 'tree') renderTree();
  }, { size: 'sm' });
  const folderMenu = menuButton('Ordner', [
    { label: 'Neuen Ordner erstellen', icon: 'plus', onClick: createFolder },
    { label: 'Ordner entfernen', icon: 'trash', onClick: removeFolder },
  ], { size: 'sm', icon: 'folder' });

  function applyFilter() {
    saveQuery();
    table.setFilter((g) => (state.type === 'all' || g.type === state.type)
      && (state.status === 'all' || (state.status === 'running' ? g.status === 'running' : g.status !== 'running'))
      && (state.node === 'all' || g.node === state.node)
      && (state.tenant === 'all' || (state.tenant === 'none' ? !tenantOfPool(g.pool) : (tenantOfPool(g.pool) || {}).id === state.tenant))
      && (state.templates || !g.template));
    renderTree();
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
    statusSel, nodeSel, tenantSel, tplCheck, viewPicker, folderMenu);
  table.el.querySelector('.table-toolbar').insertBefore(toolbar, table.el.querySelector('.table-toolbar .spacer'));
  table.el.querySelector('.table-wrap').classList.toggle('hidden', state.view === 'tree');
  table.el.querySelector('.table-search')?.classList.toggle('hidden', state.view === 'tree');
  mount(treeHost, h('div', { class: 'instance-tree-toolbar' }, treeSearch), treeContent);

  mount(ctx.el, header, card({ body: h('div', null, table.el, treeHost), flush: true }));
  applyFilter();

  const rerender = debounce(() => table.rerender(), 150);
  ctx.onCleanup(onIpUpdate(rerender));
  ctx.onCleanup(resources.subscribe((raw) => {
    const data = hostView.rows(raw);
    const guests = resources.guests(data);
    allGuests = guests;
    const nodes = resources.nodes(data).map((n) => n.node).sort();
    if (nodeSel.options.length !== nodes.length + 1) {
      nodeSel.replaceChildren(h('option', { value: 'all' }, 'Alle Hosts'), ...nodes.map((n) => h('option', { value: n }, n)));
      nodeSel.value = nodes.includes(state.node) ? state.node : 'all';
    }
    nodeSel.classList.toggle('hidden', nodes.length <= 1);
    table.el.classList.toggle('single-node', nodes.length <= 1);
    table.setRows(guests);
    renderTree();
    requestIps(guests);
  }));
}

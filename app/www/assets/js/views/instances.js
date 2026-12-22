import { h, mount, btn, card, cell2, faint, pageHeader, meter, guestStatus, createTable, emptyState, iconBtn, menuButton, moreMenu, tagBadges, segmented, icon, toast, confirmDialog, formDialog, copyInline, showContextMenu } from '../ui.js';
import { api, cloud } from '../api.js';
import { hostView, resources, guestIps, requestIps, onIpUpdate, trackTask, tenancy, tenantOfPool } from '../store.js';
import { debounce, enc, fmtBytes, fmtPct, fmtUptime, groupBy, guestName, guestUrl, sortBy } from '../util.js';
import { guestMenuItems, powerAction, openConsoleWindow, guestBase, POWER } from './guest-actions.js';

const parentOf = (path) => path.split('/').slice(0, -1).join('/');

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
  let folderPrefs = { folders: [], assignments: {} };
  const loadFolders = async () => { folderPrefs = await cloud.get('/cloud/instance-folders'); };
  await loadFolders().catch(() => {});
  let allGuests = [];
  const guestKey = (g) => `${g.connection || ''}:${g.type}/${g.vmid}`;
  const assignedFolder = (g) => folderPrefs.assignments[guestKey(g)] || '';
  const saveFolders = async (changes) => {
    folderPrefs = await cloud.put('/cloud/instance-folders', { ...folderPrefs, ...changes });
    renderTree();
  };
  // every change starts from the saved state, so that nothing of another browser tab gets lost
  const moveToFolder = async (g) => {
    await loadFolders();
    await formDialog({
      title: `„${guestName(g)}“ in Ordner legen`, icon: 'folder', submitText: 'Verschieben', done: 'Ordner geändert',
      fields: [{ name: 'folder', label: 'Ordner', type: 'select', empty: 'Kein Ordner', options: folderPrefs.folders, value: assignedFolder(g), keepUnknown: false }],
      onSubmit: (v) => saveFolders({ assignments: { ...folderPrefs.assignments, [guestKey(g)]: v.folder } }),
    });
  };
  const createFolder = async () => {
    await loadFolders();
    const path = (v) => (v.parent ? `${v.parent}/${v.name}` : v.name);
    await formDialog({
      title: 'Instanzordner erstellen', icon: 'folder', submitText: 'Erstellen', done: 'Ordner erstellt',
      fields: [
        { name: 'name', label: 'Ordnername', required: true, pattern: /^[\p{L}\p{N}_ .()-]{1,64}$/u, patternMsg: 'Höchstens 64 Zeichen: Buchstaben, Ziffern, Leerzeichen, . _ - ( )', validate: (_v, all) => (folderPrefs.folders.includes(path(all)) ? 'Dieser Ordner existiert bereits' : null) },
        { name: 'parent', label: 'Übergeordneter Ordner', type: 'select', empty: 'Oberste Ebene', options: folderPrefs.folders },
      ],
      onSubmit: (v) => saveFolders({ folders: [...folderPrefs.folders, path(v)] }),
    });
  };
  const removeFolder = async () => {
    await loadFolders();
    if (!folderPrefs.folders.length) { toast({ kind: 'info', title: 'Noch keine Ordner vorhanden' }); return; }
    await formDialog({
      title: 'Ordner entfernen', icon: 'trash', submitText: 'Entfernen', danger: true, done: 'Ordner entfernt',
      intro: 'Unterordner werden ebenfalls entfernt. Instanzen rücken in den übergeordneten Ordner.',
      fields: [{ name: 'folder', label: 'Ordner', type: 'select', required: true, options: folderPrefs.folders }],
      onSubmit: ({ folder }) => {
        const kept = (f) => f !== folder && !f.startsWith(`${folder}/`);
        return saveFolders({
          folders: folderPrefs.folders.filter(kept),
          assignments: Object.fromEntries(Object.entries(folderPrefs.assignments).map(([id, f]) => [id, kept(f) ? f : parentOf(folder)])),
        });
      },
    });
  };
  const showTenants = tenancy.operator && tenancy.tenants.length > 0;
  const saveQuery = () => {
    const set = Object.entries(state).filter(([k, v]) => v !== { view: 'list', templates: false }[k] && v !== 'all');
    ctx.setQuery(Object.fromEntries(set.map(([k, v]) => [k, v === true ? '1' : v])));
  };
  const matches = (g) => (state.type === 'all' || g.type === state.type)
    && (state.status === 'all' || (g.status === 'running') === (state.status === 'running'))
    && (state.node === 'all' || g.node === state.node)
    && (state.tenant === 'all' || (tenantOfPool(g.pool)?.id || 'none') === state.tenant)
    && (state.templates || !g.template);
  const menuItems = (g) => [...guestMenuItems(g), 'sep', { label: 'In Ordner verschieben', icon: 'folder', onClick: () => moveToFolder(g) }];

  const ipCell = (g) => {
    if (g.status !== 'running' || g.template) return faint();
    const ips = guestIps(g);
    if (ips === null) return h('span', { class: 'spinner sm' });
    if (!ips.length) return h('span', { class: 'faint small', title: g.type === 'qemu' ? 'Keine Daten – ist der QEMU Guest Agent installiert und aktiviert?' : 'Keine IP-Adressen gemeldet' }, 'unbekannt');
    return h('div', { class: 'ip-list' }, ips.slice(0, 3).map((ip) => copyInline(ip)), ips.length > 3 ? faint(`+${ips.length - 3}`) : null);
  };

  const toolbar = h('div', { class: 'flex flex-wrap' });
  const table = createTable({
    search: true,
    searchPlaceholder: 'Name, ID, IP oder Tag …',
    selectable: true,
    toolbar,
    filter: matches,
    defaultSort: { key: 'vmid', dir: 'asc' },
    searchExtra: (g) => `${(guestIps(g) || []).join(' ')} ${g.tags || ''} ${g.pool || ''} ${tenantOfPool(g.pool)?.name || ''}`,
    onRowClick: (g) => { location.hash = guestUrl(g); },
    rowMenu: menuItems,
    rowClass: (g) => (g.template ? 'dim' : null),
    columns: [
      {
        key: 'name', title: 'Name', sort: (g) => guestName(g).toLowerCase(), search: (g) => `${guestName(g)} ${g.vmid}`,
        render: (g) => h('div', { class: 'cell-flex' },
          h('span', { class: ['cell-icon', g.type === 'lxc' ? 'ct' : 'vm'] }, icon(g.type === 'lxc' ? 'container' : 'vm', 16)),
          cell2(guestName(g), `${g.type === 'lxc' ? 'Container' : 'VM'} · ID ${g.vmid}`, guestUrl(g))),
      },
      { key: 'vmid', title: 'ID', sort: (g) => Number(g.vmid), render: (g) => h('span', { class: 'mono' }, String(g.vmid)), className: 'hidden' },
      { key: 'status', title: 'Status', sort: (g) => (g.template ? 'z' : g.status), render: guestStatus },
      showTenants ? {
        key: 'tenant', title: 'Mandant', sort: (g) => tenantOfPool(g.pool)?.name || '',
        render: (g) => {
          const t = tenantOfPool(g.pool);
          return t ? h('a', { href: `#/tenant/${enc(t.id)}`, onclick: (e) => e.stopPropagation() }, t.name) : faint();
        },
      } : null,
      { key: 'ip', title: 'IP-Adressen', render: ipCell },
      {
        key: 'cpu', title: 'CPU', sort: (g) => (g.status === 'running' ? g.cpu : -1),
        render: (g) => h('div', null, g.status === 'running' ? fmtPct(g.cpu, 1) : '–', h('div', { class: 'cell-sub' }, `${g.maxcpu} vCPU`)),
        className: 'nowrap',
      },
      {
        key: 'mem', title: 'Arbeitsspeicher', sort: (g) => g.maxmem,
        render: (g) => (g.status === 'running' && g.maxmem
          ? meter({ frac: g.mem / g.maxmem, text: `${fmtBytes(g.mem)} / ${fmtBytes(g.maxmem)}` })
          : h('span', null, fmtBytes(g.maxmem))),
      },
      { key: 'disk', title: 'Disk', align: 'right', sort: (g) => g.maxdisk, render: (g) => fmtBytes(g.maxdisk), className: 'col-lg' },
      { key: 'node', title: 'Host', sort: true, className: 'col-node' },
      { key: 'uptime', title: 'Laufzeit', sort: (g) => g.uptime || 0, render: (g) => (g.status === 'running' ? fmtUptime(g.uptime) : '–'), className: 'nowrap col-lg' },
      { key: 'tags', title: 'Tags', render: (g) => tagBadges(g.tags), search: (g) => g.tags || '' },
    ],
    rowActions: (g) => [
      !g.template && g.status === 'running' ? iconBtn('Konsole', 'terminal', () => openConsoleWindow(g)) : null,
      g.template ? null : g.status === 'running' ? iconBtn('Herunterfahren', 'power', () => powerAction(g, 'shutdown')) : iconBtn('Starten', 'play', () => powerAction(g, 'start')),
      moreMenu(() => menuItems(g)),
    ],
    bulkActions: (sel) => {
      const act = (action) => async () => {
        const targets = sel.filter((g) => !g.template && (action === 'start' ? g.status !== 'running' : g.status === 'running'));
        if (!targets.length) { toast({ kind: 'warning', title: 'Keine passenden Instanzen ausgewählt' }); return; }
        if (action !== 'start') {
          const ok = await confirmDialog({
            title: `${targets.length} Instanz(en): ${POWER[action].label}?`,
            message: targets.map(guestName).join(', '),
            confirmText: POWER[action].label,
            danger: POWER[action].danger,
          });
          if (!ok) return;
        }
        let failed = 0;
        await Promise.all(targets.map(async (g) => {
          try {
            trackTask(await api.post(`${guestBase(g)}/status/${action}`), { quietSuccess: true });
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

  /** Select box for a filter of `state`. */
  const filterSel = (key, label, options) => {
    const sel = h('select', { class: 'input input-sm', style: { width: 'auto' }, 'aria-label': label }, options.map(([value, text]) => h('option', { value }, text)));
    if (options.length > 1 && !options.some(([value]) => value === state[key])) state[key] = 'all';
    sel.value = state[key];
    sel.addEventListener('change', () => { state[key] = sel.value; applyFilter(); });
    return sel;
  };
  const nodeSel = filterSel('node', 'Host-Filter', [['all', 'Alle Hosts']]);
  const statusSel = filterSel('status', 'Status-Filter', [['all', 'Alle Status'], ['running', 'Läuft'], ['stopped', 'Gestoppt']]);
  const tenantSel = filterSel('tenant', 'Mandanten-Filter', [['all', 'Alle Mandanten'], ['none', 'Ohne Mandant'], ...tenancy.tenants.map((t) => [t.id, t.name])]);
  const tplCheck = h('label', { class: 'check small' }, h('input', { type: 'checkbox', checked: state.templates, onchange: (e) => { state.templates = e.target.checked; applyFilter(); } }), 'Vorlagen anzeigen');
  const treeSearch = h('input', { class: 'input', type: 'search', placeholder: 'Baum durchsuchen …', 'aria-label': 'Baum durchsuchen' });
  const treeContent = h('div', { class: 'instance-tree-content' });
  const treeHost = h('div', { class: 'instance-tree' }, h('div', { class: 'instance-tree-toolbar' }, treeSearch), treeContent);
  treeSearch.addEventListener('input', renderTree);

  const treeLeaf = (g) => h('div', { class: 'instance-tree-leaf', oncontextmenu: (e) => showContextMenu(e, menuItems(g)) },
    h('a', { href: guestUrl(g), class: 'cell-main' }, guestName(g)),
    h('span', { class: 'cell-sub' }, `${g.type === 'lxc' ? 'Container' : 'VM'} · ${g.vmid} · ${g.node}`),
    guestStatus(g),
    btn('Ordner ändern', { size: 'sm', icon: 'folder', onClick: () => moveToFolder(g) }));
  const treeGroup = (ic, name, count, ...content) => h('details', { class: 'instance-tree-group', open: true },
    h('summary', null, icon(ic, 15), ` ${name} `, faint(String(count))),
    h('div', { class: 'instance-tree-children' }, content));

  function renderTree() {
    const needle = treeSearch.value.trim().toLocaleLowerCase('de');
    const guests = allGuests.filter((g) => matches(g)
      && `${guestName(g)} ${g.vmid} ${g.node} ${g.pool || ''} ${assignedFolder(g)}`.toLocaleLowerCase('de').includes(needle));
    const folderNode = (path) => treeGroup('folder', path.split('/').at(-1),
      guests.filter((g) => `${assignedFolder(g)}/`.startsWith(`${path}/`)).length,
      folderPrefs.folders.filter((f) => parentOf(f) === path).map(folderNode),
      guests.filter((g) => assignedFolder(g) === path).map(treeLeaf));
    const byNode = groupBy(guests.filter((g) => !folderPrefs.folders.includes(assignedFolder(g))), (g) => g.node);
    mount(treeContent,
      folderPrefs.folders.filter((f) => !f.includes('/')).map(folderNode),
      sortBy([...byNode], ([node]) => node).map(([node, items]) => treeGroup('server', node, items.length, items.map(treeLeaf))),
      guests.length ? null : emptyState({ icon: 'server', title: 'Keine passenden Instanzen' }));
  }

  const showView = () => {
    const tree = state.view === 'tree';
    for (const cls of ['.table-wrap', '.table-search']) table.el.querySelector(cls).classList.toggle('hidden', tree);
    treeHost.classList.toggle('hidden', !tree);
  };
  const viewPicker = segmented([['list', 'Liste'], ['tree', 'Baum']], state.view, (view) => { state.view = view; saveQuery(); showView(); }, { size: 'sm' });
  const folderMenu = menuButton('Ordner', [
    { label: 'Neuen Ordner erstellen', icon: 'plus', onClick: createFolder },
    { label: 'Ordner entfernen', icon: 'trash', onClick: removeFolder },
  ], { size: 'sm', icon: 'folder' });

  function applyFilter() {
    saveQuery();
    table.rerender();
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
  mount(toolbar,
    segmented([['all', 'Alle'], ['qemu', 'VMs'], ['lxc', 'Container']], state.type, (v) => { state.type = v; applyFilter(); }, { size: 'sm' }),
    statusSel, nodeSel, showTenants ? tenantSel : null, tplCheck, viewPicker, folderMenu);
  showView();
  mount(ctx.el, header, card({ body: h('div', null, table.el, treeHost), flush: true }));
  applyFilter();

  ctx.onCleanup(onIpUpdate(debounce(() => table.rerender(), 150)));
  ctx.onCleanup(resources.subscribe((raw) => {
    const data = hostView.rows(raw);
    allGuests = resources.guests(data);
    const nodes = resources.nodes(data).map((n) => n.node).sort();
    if (nodeSel.options.length !== nodes.length + 1) {
      mount(nodeSel, h('option', { value: 'all' }, 'Alle Hosts'), nodes.map((n) => h('option', { value: n }, n)));
      if (!nodes.includes(state.node)) state.node = 'all';
      nodeSel.value = state.node;
    }
    nodeSel.classList.toggle('hidden', nodes.length <= 1);
    table.el.classList.toggle('single-node', nodes.length <= 1);
    table.setRows(allGuests);
    renderTree();
    requestIps(allGuests);
  }));
}

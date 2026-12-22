// Storage: overview of all storages, add/edit/remove, content browser

import {
  h, mount, btn, card, cell2, pageHeader, createTable, faint, menuButton, moreMenu, formDialog, confirmAction, toastOk, alertBox, badge, emptyState,
  meter, statusEl, kv, refreshBtn, segmented, stat, tagBadges,
} from '../ui.js';
import { api, context } from '../api.js';
import { connOpts, hostView, resources, onlineNodes } from '../store.js';
import { enc, fmtBytes, fmtDate, guestName, guestUrl, sumBy, uniq, updateParams, volName } from '../util.js';
import { deleteVolume, uploadDialog, downloadDialog } from './images.js';
import { backupTable } from './instance-tabs.js';
import { distinctStorages } from './common.js';

const CONTENT_LABELS = {
  images: 'Disk-Images', rootdir: 'Container-Volumes', iso: 'ISO-Images', vztmpl: 'Container-Vorlagen',
  backup: 'Backups', snippets: 'Snippets', import: 'Import (Cloud-Images)',
};

const TYPE_LABELS = {
  dir: 'Verzeichnis', lvm: 'LVM', lvmthin: 'LVM-Thin', zfspool: 'ZFS', nfs: 'NFS', cifs: 'SMB/CIFS', pbs: 'Proxmox Backup Server',
  rbd: 'Ceph RBD', cephfs: 'CephFS', iscsi: 'iSCSI', iscsidirect: 'iSCSI (direkt)', glusterfs: 'GlusterFS', btrfs: 'BTRFS', zfs: 'ZFS over iSCSI', esxi: 'ESXi-Import',
};

const FILES = ['iso', 'vztmpl', 'backup', 'snippets', 'import'];
const DISKS = ['images', 'rootdir'];
const TYPE_CONTENT = {
  dir: [...DISKS, ...FILES], nfs: [...DISKS, ...FILES], cifs: [...DISKS, ...FILES], btrfs: [...DISKS, ...FILES],
  cephfs: FILES, pbs: ['backup'], lvm: DISKS, lvmthin: DISKS, zfspool: DISKS, rbd: DISKS,
};

const split = (list) => String(list || '').split(',').filter(Boolean);
const contentLabel = (c) => CONTENT_LABELS[c] || c;
const contentOptions = (list) => list.map((c) => [c, contentLabel(c)]);
const contentBadges = (content) => tagBadges(split(content).sort().map(contentLabel));
const nodesField = (nodes, opts) => ({ name: 'nodes', label: 'Hosts', type: 'multiselect', options: nodes, optional: true, help: 'Leer = alle Hosts', height: '110px', ...opts });

/** Fields of a storage type; `form` values are sent under the same names. */
const typeFields = (type, scanNode) => ({
  dir: [
    { name: 'path', label: 'Verzeichnis', required: true, placeholder: '/mnt/data', pattern: /^\/.+/, patternMsg: 'Absoluter Pfad' },
    { name: 'shared', type: 'checkbox', label: 'Gemeinsam genutzt (auf allen Hosts gleicher Inhalt, z. B. gemountetes NFS)' },
  ],
  nfs: [
    { name: 'server', label: 'Server', required: true, placeholder: '192.168.1.20', half: true },
    {
      name: 'export', label: 'Export', required: true, placeholder: '/export/pve', half: true,
      button: (form) => btn('Suchen', {
        onClick: async () => {
          const list = await api.get(`/nodes/${enc(scanNode)}/scan/nfs`, { server: form.get('server') });
          if (!list || !list.length) throw new Error('Keine Exports gefunden');
          form.set('export', list[0].path);
          toastOk('Exports gefunden', list.map((x) => x.path).join(', '));
        },
      }),
    },
    { name: 'options', label: 'Mount-Optionen', optional: true, placeholder: 'vers=4.2', half: true },
  ],
  cifs: [
    { name: 'server', label: 'Server', required: true, half: true },
    { name: 'share', label: 'Freigabe', required: true, half: true },
    { name: 'username', label: 'Benutzername', optional: true, half: true },
    { name: 'password', label: 'Passwort', type: 'password', optional: true, half: true },
    { name: 'domain', label: 'Domäne', optional: true, half: true },
    { name: 'subdir', label: 'Unterverzeichnis', optional: true, half: true },
  ],
  pbs: [
    { name: 'server', label: 'Server', required: true, placeholder: 'pbs.example.com', half: true },
    { name: 'port', label: 'Port', type: 'number', optional: true, placeholder: '8007', half: true },
    { name: 'datastore', label: 'Datastore', required: true, half: true },
    { name: 'namespace', label: 'Namespace', optional: true, half: true },
    { name: 'username', label: 'Benutzer', required: true, placeholder: 'backup@pbs', half: true },
    { name: 'password', label: 'Passwort / API-Token-Secret', type: 'password', required: true, half: true },
    { name: 'fingerprint', label: 'Fingerprint', optional: true, mono: true, help: 'SHA-256-Fingerprint des PBS-Zertifikats (bei selbstsignierten Zertifikaten erforderlich)' },
  ],
}[type]);

/* ------------------------------------------------------------------------
   Add / edit dialogs
   ------------------------------------------------------------------------ */
async function addStorage(type) {
  const nodes = await onlineNodes(context.id);
  if (await formDialog({
    title: `${TYPE_LABELS[type]} hinzufügen`, done: 'Speicher hinzugefügt', icon: 'database', size: 'lg', submitText: 'Hinzufügen',
    fields: [
      { name: 'storage', label: 'ID', required: true, placeholder: type === 'pbs' ? 'pbs' : `${type}-1`, pattern: /^[a-z][a-z0-9\-_.]*[a-z0-9]$/i, patternMsg: 'Buchstaben, Ziffern, - _ . (beginnt mit Buchstaben)', half: true },
      nodesField(nodes, { half: true }),
      ...typeFields(type, nodes[0]),
      type === 'pbs' ? null : { name: 'content', label: 'Inhaltstypen', type: 'multiselect', options: contentOptions(TYPE_CONTENT[type]), value: type === 'dir' ? ['iso', 'vztmpl', 'backup', 'import'] : ['backup', 'iso', 'vztmpl'], required: true, height: '230px' },
    ],
    onSubmit: (v) => api.post('/storage', updateParams({
      ...v, type, nodes: v.nodes.join(','), content: (v.content || ['backup']).join(','), shared: v.shared ? 1 : '',
      'prune-backups': type === 'pbs' ? '' : 'keep-all=1',
    })),
  })) resources.touch();
}

async function editStorage(id, connection) {
  const [cfg, nodes] = await Promise.all([api.get(`/storage/${enc(id)}`, null, { connection }), onlineNodes(connection)]);
  const r = await formDialog({
    title: `Speicher „${id}“ bearbeiten`, done: 'Speicher gespeichert', icon: 'database', size: 'lg',
    intro: kv([['Typ', TYPE_LABELS[cfg.type] || cfg.type], ['Pfad', cfg.path && h('span', { class: 'mono' }, cfg.path)], ['Server', cfg.server], ['Volume Group', cfg.vgname], ['Thin-Pool', cfg.thinpool], ['Pool', cfg.pool]].filter(([, v]) => v)),
    fields: [
      { name: 'content', label: 'Inhaltstypen', type: 'multiselect', options: contentOptions(TYPE_CONTENT[cfg.type] || split(cfg.content)), value: split(cfg.content), required: cfg.type !== 'pbs', height: '230px', disabled: cfg.type === 'pbs' },
      nodesField(uniq([...nodes, ...split(cfg.nodes)]), { value: split(cfg.nodes) }),
      { name: 'enabled', type: 'checkbox', label: 'Speicher aktiviert', value: !Number(cfg.disable) },
      ['dir', 'btrfs'].includes(cfg.type) ? { name: 'shared', type: 'checkbox', label: 'Gemeinsam genutzt', value: !!Number(cfg.shared) } : null,
      String(cfg.content || '').includes('backup') ? { name: 'prune', label: 'Aufbewahrung von Backups', optional: true, value: cfg['prune-backups'] || '', placeholder: 'keep-last=3,keep-daily=7,keep-weekly=4', help: 'Leer = alle Backups behalten. Gilt für Backup-Jobs ohne eigene Regel.' } : null,
    ],
    onSubmit: (v) => api.put(`/storage/${enc(id)}`, {
      disable: !v.enabled, shared: v.shared, content: cfg.type === 'pbs' ? undefined : v.content.join(','),
      ...updateParams({ nodes: v.nodes.join(','), ...('prune' in v ? { 'prune-backups': v.prune } : null) }, cfg),
    }, { connection }),
  });
  if (r) resources.touch();
  return r;
}

async function removeStorage(id, connection) {
  if (await confirmAction({
    title: `Speicher „${id}“ entfernen?`, confirmText: 'Entfernen', typeToConfirm: id, done: 'Speicher entfernt',
    message: 'Die Speicher-Konfiguration wird entfernt. Die Daten auf dem Datenträger bzw. Server bleiben erhalten, sind aber nicht mehr über Proxmox VE erreichbar.',
  }, () => api.del(`/storage/${enc(id)}`, null, { connection }))) resources.touch();
}

/* ------------------------------------------------------------------------
   List page
   ------------------------------------------------------------------------ */
async function listPage(ctx) {
  ctx.setTitle('Speicher');
  const tiles = h('div', { class: 'grid grid-4 mb-16' });
  const url = (s) => `#/storage/${enc(s.node)}/${enc(s.storage)}`;
  const table = createTable({
    search: true, defaultSort: { key: 'storage', dir: 'asc' },
    onRowClick: (s) => { location.hash = url(s); },
    empty: 'Keine Speicher konfiguriert.',
    columns: [
      { key: 'storage', title: 'Name', sort: true, render: (s) => cell2(s.storage, TYPE_LABELS[s.plugintype] || s.plugintype) },
      { key: 'status', title: 'Status', sort: true, render: (s) => (s.status === 'available' ? statusEl('Verfügbar', 'ok') : s.status === 'unknown' ? statusEl('Unbekannt', 'off') : statusEl('Nicht verfügbar', 'err')) },
      { key: 'node', title: 'Host', sort: true, render: (s) => h('span', null, s.node, Number(s.shared) ? faint(' · gemeinsam') : null) },
      { key: 'content', title: 'Inhalt', search: (s) => s.content, render: (s) => contentBadges(s.content) },
      {
        key: 'usage', title: 'Belegung', sort: (s) => (s.maxdisk ? s.disk / s.maxdisk : 0), width: '220px',
        render: (s) => (s.maxdisk ? meter({ frac: s.disk / s.maxdisk, text: `${fmtBytes(s.disk)} / ${fmtBytes(s.maxdisk)}` }) : faint()),
      },
    ],
    rowActions: (s) => moreMenu([
      { label: 'Inhalt anzeigen', icon: 'folder', href: url(s) },
      { label: 'Bearbeiten', icon: 'edit', onClick: () => editStorage(s.storage, s.connection) },
      'sep',
      { label: 'Entfernen', icon: 'trash', danger: true, onClick: () => removeStorage(s.storage, s.connection) },
    ]),
  });
  const addMenu = [
    { header: 'Speicher hinzufügen' },
    { label: 'Verzeichnis', icon: 'folder', onClick: () => addStorage('dir') },
    { label: 'NFS', icon: 'network', onClick: () => addStorage('nfs') },
    { label: 'SMB/CIFS', icon: 'network', onClick: () => addStorage('cifs') },
    { label: 'Proxmox Backup Server', icon: 'archive', onClick: () => addStorage('pbs') },
  ];
  mount(ctx.el,
    pageHeader({ title: 'Speicher & Volumes', subtitle: 'Datenträger, Netzwerkspeicher und deren Inhalte', actions: [menuButton('Speicher hinzufügen', addMenu, { kind: 'primary', icon: 'plus' })] }),
    tiles,
    card({ body: table.el, flush: true }));
  ctx.onCleanup(resources.subscribe((raw) => {
    const d = hostView.rows(raw);
    const st = resources.storages(d);
    table.setRows(st);
    const uniqueSt = distinctStorages(d);
    const total = sumBy(uniqueSt, (s) => s.maxdisk);
    const used = sumBy(uniqueSt, (s) => s.disk);
    const guests = resources.guests(d);
    mount(tiles,
      stat({ label: 'Speicher', value: String(uniqueSt.length), sub: `${uniqueSt.filter((s) => s.status === 'available').length} verfügbar`, icon: 'database' }),
      stat({ label: 'Kapazität', value: fmtBytes(total), icon: 'disk' }),
      stat({ label: 'Belegt', value: fmtBytes(used), sub: total ? `${((used / total) * 100).toFixed(1)} %` : '', icon: 'activity' }),
      stat({ label: 'Zugewiesene Disks', value: fmtBytes(sumBy(guests, (g) => g.maxdisk)), sub: `${guests.length} Instanzen`, icon: 'layers' }));
  }));
}

/* ------------------------------------------------------------------------
   Detail page (content browser)
   ------------------------------------------------------------------------ */
async function detailPage(ctx) {
  const { node, storage } = ctx.params;
  ctx.setTitle(`Speicher ${storage}`);
  const base = `/nodes/${enc(node)}/storage/${enc(storage)}`;
  await resources.load();
  const { connection } = connOpts(node);
  const [cfg, status] = await Promise.all([
    api.get(`/storage/${enc(storage)}`, null, { connection }).catch(() => ({})),
    api.get(`${base}/status`),
  ]);
  const contents = split(status.content || cfg.content);
  let filter = ctx.query.get('content') || 'all';
  const segEl = h('div');
  const statsEl = h('div', { class: 'grid grid-3 mb-16' });

  const guestLink = (vmid) => {
    if (!vmid) return '';
    const g = resources.guest(vmid, { connection });
    return g ? h('a', { href: guestUrl(g) }, `${guestName(g)} (${vmid})`) : faint(`${vmid} (nicht vorhanden)`);
  };

  const backups = backupTable({ onChange: () => load() });
  const table = createTable({
    rowKey: (v) => v.volid, search: true, searchPlaceholder: 'Volumes durchsuchen …',
    defaultSort: { key: 'name', dir: 'asc' },
    toolbar: segEl,
    filter: (v) => filter === 'all' || v.content === filter,
    empty: () => emptyState({ icon: 'folder', title: 'Keine Inhalte', text: 'Auf diesem Speicher liegen keine Dateien bzw. Volumes.' }),
    columns: [
      { key: 'name', title: 'Name', sort: (v) => volName(v.volid).toLowerCase(), search: (v) => v.volid, render: (v) => cell2(h('span', { class: 'mono small' }, volName(v.volid)), v.notes && v.notes.split('\n')[0]) },
      { key: 'content', title: 'Typ', sort: true, render: (v) => badge(contentLabel(v.content)) },
      { key: 'format', title: 'Format', sort: true },
      { key: 'vmid', title: 'Instanz', sort: (v) => Number(v.vmid) || 0, render: (v) => guestLink(v.vmid) },
      { key: 'size', title: 'Größe', align: 'right', sort: (v) => v.size, render: (v) => cell2(fmtBytes(v.size), v.used && v.content !== 'backup' ? `belegt ${fmtBytes(v.used)}` : null) },
      { key: 'ctime', title: 'Erstellt', sort: (v) => v.ctime || 0, render: (v) => (v.ctime ? fmtDate(v.ctime) : '–') },
    ],
    rowActions: (v) => {
      if (v.content === 'backup') return backups.rowActions({ ...v, storage, node, shared: Number(status.shared) });
      const items = /\.(qcow2|raw|vmdk|img)$/i.test(v.volid) && v.content === 'import'
        ? [{ label: 'Instanz erstellen', icon: 'plus', href: `#/instances/new?source=image&node=${enc(node)}&image=${enc(v.volid)}` }, 'sep'] : [];
      const inUse = DISKS.includes(v.content) && v.vmid && resources.guest(v.vmid, { connection });
      items.push({
        label: 'Löschen', icon: 'trash', danger: true,
        hint: inUse ? 'evtl. in Verwendung' : undefined,
        onClick: async () => {
          if (await deleteVolume(node, { ...v, storage }, {
            message: inUse ? `Dieses Volume gehört zu Instanz ${v.vmid}. Löschen Sie Disks besser über die Instanz (Ressourcen). Nur nicht verwendete Volumes können hier gelöscht werden.` : 'Das Volume wird dauerhaft gelöscht.',
            confirmText: 'Endgültig löschen', typeToConfirm: inUse ? volName(v.volid) : undefined,
          })) await load();
        },
      });
      return moreMenu(items);
    },
  });

  const renderSeg = (list) => {
    const present = uniq(list.map((v) => v.content));
    const opts = [['all', 'Alle'], ...contents.filter((c) => present.includes(c) || ['iso', 'vztmpl', 'import'].includes(c)).map((c) => [c, contentLabel(c)])];
    mount(segEl, segmented(opts, filter, (v) => { filter = v; ctx.setQuery({ content: v === 'all' ? null : v }); table.rerender(); }, { size: 'sm' }));
  };

  const load = () => table.load(async () => {
    const [vols, st] = await Promise.all([api.get(`${base}/content`), api.get(`${base}/status`)]);
    const list = vols || [];
    renderSeg(list);
    mount(statsEl,
      card({ body: h('div', null, h('div', { class: 'small muted mb-8' }, 'Belegung'), st.total ? meter({ frac: st.used / st.total, text: `${fmtBytes(st.used)} von ${fmtBytes(st.total)}`, size: 'lg' }) : faint('unbekannt')) }),
      stat({ label: 'Frei', value: fmtBytes(st.avail), icon: 'disk' }),
      stat({ label: 'Volumes', value: String(list.length), sub: `${uniq(list.map((v) => v.content)).length} Inhaltstypen`, icon: 'layers' }));
    return list;
  });

  const uploadable = ['iso', 'vztmpl', 'import'].filter((c) => contents.includes(c));
  const actions = [
    uploadable.length ? menuButton('Hochladen', uploadable.map((c) => ({ label: CONTENT_LABELS[c], icon: 'upload', onClick: async () => { if (await uploadDialog(node, c)) await load(); } })), { icon: 'upload' }) : null,
    uploadable.length ? menuButton('Von URL', uploadable.map((c) => ({ label: CONTENT_LABELS[c], icon: 'link', onClick: async () => { if (await downloadDialog(node, c)) await load(); } })), { icon: 'download' }) : null,
    btn('Bearbeiten', { icon: 'edit', onClick: async () => { if (await editStorage(storage, connection)) ctx.openPage(ctx.path); } }),
  ];

  mount(ctx.el,
    pageHeader({
      title: storage, icon: 'database',
      subtitle: `${TYPE_LABELS[status.type] || status.type} auf ${node}${Number(status.shared) ? ' · gemeinsam genutzt' : ''}${cfg.path ? ` · ${cfg.path}` : ''}`,
      crumbs: [['Speicher', '#/storage'], [storage]],
      status: status.active ? statusEl('Aktiv', 'ok') : statusEl('Inaktiv', 'err'),
      actions,
    }),
    !status.active ? h('div', { class: 'mb-16' }, alertBox('danger', 'Der Speicher ist derzeit nicht verfügbar.')) : null,
    statsEl,
    card({ title: 'Inhalt', subtitle: h('span', null, contentBadges(status.content || cfg.content)), body: table.el, flush: true, actions: [refreshBtn(load)] }));
  load();
}

export default (ctx) => (ctx.params.storage ? detailPage(ctx) : listPage(ctx));

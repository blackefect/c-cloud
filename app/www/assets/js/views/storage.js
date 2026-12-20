// Storage: overview of all storages, add/edit/remove, content browser

import {
  h, mount, btn, card, pageHeader, createTable, menuButton, formDialog, confirmDialog, toastOk, alertBox, badge, emptyState,
  meter, statusEl, kv, segmented, stat,
} from '../ui.js';
import { api } from '../api.js';
import { hostView, resources, onlineNodes, trackTask } from '../store.js';
import { fmtBytes, fmtDate, volName, guestName, uniq } from '../util.js';
import { uploadDialog, downloadDialog } from './images.js';
import { restoreBackup, toggleProtect, editBackupNotes } from './instance-tabs.js';

const enc = encodeURIComponent;

export const CONTENT_LABELS = {
  images: 'Disk-Images', rootdir: 'Container-Volumes', iso: 'ISO-Images', vztmpl: 'Container-Vorlagen',
  backup: 'Backups', snippets: 'Snippets', import: 'Import (Cloud-Images)',
};

const TYPE_LABELS = {
  dir: 'Verzeichnis', lvm: 'LVM', lvmthin: 'LVM-Thin', zfspool: 'ZFS', nfs: 'NFS', cifs: 'SMB/CIFS', pbs: 'Proxmox Backup Server',
  rbd: 'Ceph RBD', cephfs: 'CephFS', iscsi: 'iSCSI', iscsidirect: 'iSCSI (direkt)', glusterfs: 'GlusterFS', btrfs: 'BTRFS', zfs: 'ZFS over iSCSI', esxi: 'ESXi-Import',
};

const TYPE_CONTENT = {
  dir: ['images', 'rootdir', 'iso', 'vztmpl', 'backup', 'snippets', 'import'],
  nfs: ['images', 'rootdir', 'iso', 'vztmpl', 'backup', 'snippets', 'import'],
  cifs: ['images', 'rootdir', 'iso', 'vztmpl', 'backup', 'snippets', 'import'],
  btrfs: ['images', 'rootdir', 'iso', 'vztmpl', 'backup', 'snippets', 'import'],
  cephfs: ['iso', 'vztmpl', 'backup', 'snippets', 'import'],
  pbs: ['backup'],
  lvm: ['images', 'rootdir'], lvmthin: ['images', 'rootdir'], zfspool: ['images', 'rootdir'], rbd: ['images', 'rootdir'],
};

function contentBadges(content) {
  return h('span', { class: 'tags' }, String(content || '').split(',').filter(Boolean).sort().map((c) => badge(CONTENT_LABELS[c] || c)));
}

const ID_RE = /^[a-z][a-z0-9\-_.]*[a-z0-9]$/i;

/* ------------------------------------------------------------------------
   Add / edit dialogs
   ------------------------------------------------------------------------ */
async function addStorage(type) {
  const nodes = await onlineNodes();
  const scanNode = nodes[0];
  const contentOpts = (TYPE_CONTENT[type] || []).map((c) => [c, CONTENT_LABELS[c] || c]);
  const fields = [
    { name: 'storage', label: 'ID', required: true, placeholder: type === 'pbs' ? 'pbs' : `${type}-1`, pattern: ID_RE, patternMsg: 'Buchstaben, Ziffern, - _ . (beginnt mit Buchstaben)', half: true },
    { name: 'nodes', label: 'Hosts', type: 'multiselect', options: nodes.map((n) => [n, n]), optional: true, help: 'Leer = alle Hosts', height: '110px', half: true },
  ];
  if (type === 'dir') {
    fields.push(
      { name: 'path', label: 'Verzeichnis', required: true, placeholder: '/mnt/data', pattern: /^\/.+/, patternMsg: 'Absoluter Pfad' },
      { name: 'shared', type: 'checkbox', label: 'Gemeinsam genutzt (auf allen Hosts gleicher Inhalt, z. B. gemountetes NFS)' },
    );
  } else if (type === 'nfs') {
    fields.push(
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
    );
  } else if (type === 'cifs') {
    fields.push(
      { name: 'server', label: 'Server', required: true, half: true },
      { name: 'share', label: 'Freigabe', required: true, half: true },
      { name: 'username', label: 'Benutzername', optional: true, half: true },
      { name: 'password', label: 'Passwort', type: 'password', optional: true, half: true },
      { name: 'domain', label: 'Domäne', optional: true, half: true },
      { name: 'subdir', label: 'Unterverzeichnis', optional: true, half: true },
    );
  } else if (type === 'pbs') {
    fields.push(
      { name: 'server', label: 'Server', required: true, placeholder: 'pbs.example.com', half: true },
      { name: 'port', label: 'Port', type: 'number', optional: true, placeholder: '8007', half: true },
      { name: 'datastore', label: 'Datastore', required: true, half: true },
      { name: 'namespace', label: 'Namespace', optional: true, half: true },
      { name: 'username', label: 'Benutzer', required: true, placeholder: 'backup@pbs', half: true },
      { name: 'password', label: 'Passwort / API-Token-Secret', type: 'password', required: true, half: true },
      { name: 'fingerprint', label: 'Fingerprint', optional: true, mono: true, help: 'SHA-256-Fingerprint des PBS-Zertifikats (bei selbstsignierten Zertifikaten erforderlich)' },
    );
  }
  if (type !== 'pbs') {
    fields.push({ name: 'content', label: 'Inhaltstypen', type: 'multiselect', options: contentOpts, value: type === 'dir' ? ['iso', 'vztmpl', 'backup', 'import'] : ['backup', 'iso', 'vztmpl'], required: true, height: '230px' });
  }
  const r = await formDialog({
    title: `${TYPE_LABELS[type]} hinzufügen`, icon: 'database', size: 'lg', submitText: 'Hinzufügen', fields,
    onSubmit: (v) => {
      const p = { storage: v.storage, type };
      for (const [k, val] of Object.entries(v)) {
        if (['storage', 'nodes', 'content', 'shared'].includes(k) || val === '' || val === undefined) continue;
        p[k] = val;
      }
      if (v.nodes && v.nodes.length) p.nodes = v.nodes.join(',');
      if (v.content) p.content = v.content.join(',');
      if (type === 'pbs') p.content = 'backup';
      if (v.shared) p.shared = 1;
      if (type === 'dir' || type === 'nfs' || type === 'cifs') p['prune-backups'] = 'keep-all=1';
      return api.post('/storage', p);
    },
  });
  if (r) { toastOk('Speicher hinzugefügt'); resources.refresh().catch(() => {}); }
  return r;
}

async function editStorage(id) {
  const [cfg, nodes] = await Promise.all([api.get(`/storage/${enc(id)}`), onlineNodes()]);
  const contentOpts = (TYPE_CONTENT[cfg.type] || String(cfg.content || '').split(',')).map((c) => [c, CONTENT_LABELS[c] || c]);
  const r = await formDialog({
    title: `Speicher „${id}“ bearbeiten`, icon: 'database', size: 'lg',
    intro: h('div', null, kv([['Typ', TYPE_LABELS[cfg.type] || cfg.type], cfg.path ? ['Pfad', h('span', { class: 'mono' }, cfg.path)] : null, cfg.server ? ['Server', cfg.server] : null, cfg.vgname ? ['Volume Group', cfg.vgname] : null, cfg.thinpool ? ['Thin-Pool', cfg.thinpool] : null, cfg.pool ? ['Pool', cfg.pool] : null].filter(Boolean))),
    fields: [
      { name: 'content', label: 'Inhaltstypen', type: 'multiselect', options: contentOpts, value: String(cfg.content || '').split(',').filter(Boolean), required: cfg.type !== 'pbs', height: '230px', disabled: cfg.type === 'pbs' },
      { name: 'nodes', label: 'Hosts', type: 'multiselect', options: uniq([...nodes, ...String(cfg.nodes || '').split(',').filter(Boolean)]).map((n) => [n, n]), value: String(cfg.nodes || '').split(',').filter(Boolean), optional: true, help: 'Leer = alle Hosts', height: '110px' },
      { name: 'enabled', type: 'checkbox', label: 'Speicher aktiviert', value: !Number(cfg.disable) },
      ['dir', 'btrfs'].includes(cfg.type) ? { name: 'shared', type: 'checkbox', label: 'Gemeinsam genutzt', value: !!Number(cfg.shared) } : null,
      String(cfg.content || '').includes('backup') ? { name: 'prune', label: 'Aufbewahrung von Backups', optional: true, value: cfg['prune-backups'] || '', placeholder: 'keep-last=3,keep-daily=7,keep-weekly=4', help: 'Leer = alle Backups behalten. Gilt für Backup-Jobs ohne eigene Regel.' } : null,
    ].filter(Boolean),
    onSubmit: (v) => {
      const p = { disable: v.enabled ? 0 : 1 };
      const del = [];
      if (cfg.type !== 'pbs') p.content = v.content.join(',');
      if (v.nodes.length) p.nodes = v.nodes.join(','); else if (cfg.nodes) del.push('nodes');
      if ('shared' in v) p.shared = v.shared ? 1 : 0;
      if ('prune' in v) { if (v.prune) p['prune-backups'] = v.prune; else if (cfg['prune-backups']) del.push('prune-backups'); }
      if (del.length) p.delete = del.join(',');
      return api.put(`/storage/${enc(id)}`, p);
    },
  });
  if (r) { toastOk('Speicher gespeichert'); resources.refresh().catch(() => {}); }
  return r;
}

async function removeStorage(id) {
  const ok = await confirmDialog({
    title: `Speicher „${id}“ entfernen?`,
    message: 'Die Speicher-Konfiguration wird entfernt. Die Daten auf dem Datenträger bzw. Server bleiben erhalten, sind aber nicht mehr über Proxmox VE erreichbar.',
    confirmText: 'Entfernen', danger: true, typeToConfirm: id,
  });
  if (!ok) return false;
  await api.del(`/storage/${enc(id)}`);
  toastOk('Speicher entfernt');
  resources.refresh().catch(() => {});
  return true;
}

/* ------------------------------------------------------------------------
   List page
   ------------------------------------------------------------------------ */
async function listPage(ctx) {
  ctx.setTitle('Speicher');
  const tiles = h('div', { class: 'grid grid-4 mb-16' });
  const table = createTable({
    rowKey: (s) => s.id, search: true, defaultSort: { key: 'storage', dir: 'asc' },
    onRowClick: (s) => { location.hash = `#/storage/${enc(s.node)}/${enc(s.storage)}`; },
    empty: 'Keine Speicher konfiguriert.',
    columns: [
      { key: 'storage', title: 'Name', sort: true, render: (s) => h('div', null, h('div', { class: 'cell-main' }, s.storage), h('div', { class: 'cell-sub' }, TYPE_LABELS[s.plugintype] || s.plugintype)) },
      { key: 'status', title: 'Status', sort: true, render: (s) => (s.status === 'available' ? statusEl('Verfügbar', 'ok') : s.status === 'unknown' ? statusEl('Unbekannt', 'off') : statusEl('Nicht verfügbar', 'err')) },
      { key: 'node', title: 'Host', sort: true, render: (s) => h('span', null, s.node, Number(s.shared) ? h('span', { class: 'faint' }, ' · gemeinsam') : null) },
      { key: 'content', title: 'Inhalt', search: (s) => s.content, render: (s) => contentBadges(s.content) },
      {
        key: 'usage', title: 'Belegung', sort: (s) => (s.maxdisk ? s.disk / s.maxdisk : 0), width: '220px',
        render: (s) => (s.maxdisk ? meter({ frac: s.disk / s.maxdisk, text: `${fmtBytes(s.disk)} / ${fmtBytes(s.maxdisk)}` }) : h('span', { class: 'faint' }, '–')),
      },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (s) => menuButton('Aktionen', [
          { label: 'Inhalt anzeigen', icon: 'folder', href: `#/storage/${enc(s.node)}/${enc(s.storage)}` },
          { label: 'Bearbeiten', icon: 'edit', onClick: () => editStorage(s.storage) },
          'sep',
          { label: 'Entfernen', icon: 'trash', danger: true, onClick: () => removeStorage(s.storage) },
        ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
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
  const unsub = resources.subscribe((raw) => {
    const d = hostView.rows(raw);
    const st = resources.storages(d);
    table.setRows(st);
    const seen = new Map();
    for (const s of st) { const key = Number(s.shared) ? s.storage : s.id; if (!seen.has(key)) seen.set(key, s); }
    const uniqueSt = [...seen.values()];
    const total = uniqueSt.reduce((a, s) => a + (s.maxdisk || 0), 0);
    const used = uniqueSt.reduce((a, s) => a + (s.disk || 0), 0);
    const guests = resources.guests(d);
    mount(tiles,
      stat({ label: 'Speicher', value: String(uniqueSt.length), sub: `${uniqueSt.filter((s) => s.status === 'available').length} verfügbar`, icon: 'database' }),
      stat({ label: 'Kapazität', value: fmtBytes(total), icon: 'disk' }),
      stat({ label: 'Belegt', value: fmtBytes(used), sub: total ? `${((used / total) * 100).toFixed(1)} %` : '', icon: 'activity' }),
      stat({ label: 'Zugewiesene Disks', value: fmtBytes(guests.reduce((a, g) => a + (g.maxdisk || 0), 0)), sub: `${guests.length} Instanzen`, icon: 'layers' }));
  });
  ctx.onCleanup(unsub);
}

/* ------------------------------------------------------------------------
   Detail page (content browser)
   ------------------------------------------------------------------------ */
async function detailPage(ctx) {
  const { node, storage } = ctx.params;
  ctx.setTitle(`Speicher ${storage}`);
  const [cfg, status] = await Promise.all([
    api.get(`/storage/${enc(storage)}`).catch(() => ({})),
    api.get(`/nodes/${enc(node)}/storage/${enc(storage)}/status`),
  ]);
  const contents = String(status.content || cfg.content || '').split(',').filter(Boolean);
  let filter = ctx.query.get('content') || 'all';
  const segEl = h('div');
  const statsEl = h('div', { class: 'grid grid-3 mb-16' });

  const guestLink = (vmid) => {
    if (!vmid) return '';
    const g = resources.data ? resources.guest(vmid) : null;
    return g ? h('a', { href: `#/instance/${enc(g.node)}/${g.type}/${g.vmid}`, onclick: (e) => e.stopPropagation() }, `${guestName(g)} (${vmid})`) : h('span', { class: 'faint' }, `${vmid} (nicht vorhanden)`);
  };

  const table = createTable({
    rowKey: (v) => v.volid, search: true, searchPlaceholder: 'Volumes durchsuchen …',
    defaultSort: { key: 'name', dir: 'asc' },
    toolbar: segEl,
    filter: (v) => filter === 'all' || v.content === filter,
    empty: () => emptyState({ icon: 'folder', title: 'Keine Inhalte', text: 'Auf diesem Speicher liegen keine Dateien bzw. Volumes.' }),
    columns: [
      { key: 'name', title: 'Name', sort: (v) => volName(v.volid).toLowerCase(), search: (v) => v.volid, render: (v) => h('div', null, h('div', { class: 'cell-main mono small' }, volName(v.volid)), v.notes ? h('div', { class: 'cell-sub' }, v.notes.split('\n')[0]) : null) },
      { key: 'content', title: 'Typ', sort: true, render: (v) => badge(CONTENT_LABELS[v.content] || v.content) },
      { key: 'format', title: 'Format', sort: true },
      { key: 'vmid', title: 'Instanz', sort: (v) => Number(v.vmid) || 0, render: (v) => guestLink(v.vmid) },
      { key: 'size', title: 'Größe', align: 'right', sort: (v) => v.size, render: (v) => h('div', null, fmtBytes(v.size), v.used && v.content !== 'backup' ? h('div', { class: 'cell-sub' }, `belegt ${fmtBytes(v.used)}`) : null) },
      { key: 'ctime', title: 'Erstellt', sort: (v) => v.ctime || 0, render: (v) => (v.ctime ? fmtDate(v.ctime) : '–') },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (v) => {
          const items = [];
          if (v.content === 'backup') {
            items.push({ label: 'Wiederherstellen', icon: 'restart', onClick: async () => { await restoreBackup({ ...v, storage }, { node }); load(); } });
            items.push({ label: 'Notiz bearbeiten', icon: 'edit', onClick: async () => { if (await editBackupNotes({ ...v, storage }, node)) load(); } });
            items.push({ label: v.protected ? 'Schutz aufheben' : 'Schützen', icon: v.protected ? 'unlock' : 'lock', onClick: async () => { await toggleProtect({ ...v, storage }, node); load(); } });
          }
          if (v.content === 'import' && /\.(qcow2|raw|vmdk|img)$/i.test(v.volid)) items.push({ label: 'Instanz erstellen', icon: 'plus', href: `#/instances/new?source=image&node=${enc(node)}&image=${enc(v.volid)}` });
          if (items.length) items.push('sep');
          const inUse = (v.content === 'images' || v.content === 'rootdir') && v.vmid && resources.data && resources.guest(v.vmid);
          items.push({
            label: 'Löschen', icon: 'trash', danger: true, disabled: !!v.protected,
            hint: inUse ? 'evtl. in Verwendung' : undefined,
            onClick: async () => {
              const ok = await confirmDialog({
                title: `„${volName(v.volid)}“ löschen?`,
                message: inUse ? `Dieses Volume gehört zu Instanz ${v.vmid}. Löschen Sie Disks besser über die Instanz (Ressourcen). Nur nicht verwendete Volumes können hier gelöscht werden.` : 'Das Volume wird dauerhaft gelöscht.',
                confirmText: 'Endgültig löschen', danger: true, typeToConfirm: inUse ? volName(v.volid) : undefined,
              });
              if (!ok) return;
              const res = await api.del(`/nodes/${enc(node)}/storage/${enc(storage)}/content/${enc(v.volid)}`);
              if (typeof res === 'string' && res.startsWith('UPID:')) await trackTask(res, { quietSuccess: true });
              toastOk('Gelöscht');
              load();
            },
          });
          return menuButton('Aktionen', items, { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' });
        },
      },
    ],
  });

  const renderSeg = (list) => {
    const present = uniq(list.map((v) => v.content));
    const opts = [['all', 'Alle'], ...contents.filter((c) => present.includes(c) || ['iso', 'vztmpl', 'import'].includes(c)).map((c) => [c, CONTENT_LABELS[c] || c])];
    mount(segEl, segmented(opts, filter, (v) => { filter = v; ctx.setQuery({ content: v === 'all' ? null : v }); table.rerender(); }, { size: 'sm' }));
  };

  async function load() {
    try {
      const [list, st] = await Promise.all([api.get(`/nodes/${enc(node)}/storage/${enc(storage)}/content`), api.get(`/nodes/${enc(node)}/storage/${enc(storage)}/status`)]);
      table.setRows(list || []);
      renderSeg(list || []);
      mount(statsEl,
        card({ body: h('div', null, h('div', { class: 'small muted mb-8' }, 'Belegung'), st.total ? meter({ frac: st.used / st.total, text: `${fmtBytes(st.used)} von ${fmtBytes(st.total)}`, size: 'lg' }) : h('span', { class: 'faint' }, 'unbekannt')) }),
        stat({ label: 'Frei', value: fmtBytes(st.avail), icon: 'disk' }),
        stat({ label: 'Volumes', value: String((list || []).length), sub: `${uniq((list || []).map((v) => v.content)).length} Inhaltstypen`, icon: 'layers' }));
    } catch (e) { table.setError(e); }
  }

  const uploadable = ['iso', 'vztmpl', 'import'].filter((c) => contents.includes(c));
  const actions = [
    uploadable.length ? menuButton('Hochladen', uploadable.map((c) => ({ label: CONTENT_LABELS[c], icon: 'upload', onClick: async () => { if (await uploadDialog(node, c)) load(); } })), { icon: 'upload' }) : null,
    uploadable.length ? menuButton('Von URL', uploadable.map((c) => ({ label: CONTENT_LABELS[c], icon: 'link', onClick: async () => { await downloadDialog(node, c); load(); } })), { icon: 'download' }) : null,
    btn('Bearbeiten', { icon: 'edit', onClick: async () => { if (await editStorage(storage)) window.pveCloud.navigate(ctx.path, true); } }),
  ].filter(Boolean);

  mount(ctx.el,
    pageHeader({
      title: storage, icon: 'database',
      subtitle: `${TYPE_LABELS[status.type] || status.type} auf ${node}${Number(status.shared) ? ' · gemeinsam genutzt' : ''}${cfg.path ? ` · ${cfg.path}` : ''}`,
      crumbs: [{ label: 'Speicher', href: '#/storage' }, { label: storage }],
      status: status.active ? statusEl('Aktiv', 'ok') : statusEl('Inaktiv', 'err'),
      actions,
    }),
    !status.active ? h('div', { class: 'mb-16' }, alertBox('danger', 'Der Speicher ist derzeit nicht verfügbar.')) : null,
    statsEl,
    card({ title: 'Inhalt', subtitle: h('span', null, contentBadges(status.content || cfg.content)), body: table.el, flush: true, actions: [btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load })] }));
  load();
}

export default async function storagePage(ctx) {
  if (ctx.params.storage) return detailPage(ctx);
  return listPage(ctx);
}

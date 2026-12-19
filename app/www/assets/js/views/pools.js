// Projects (PVE resource pools)

import { h, mount, btn, card, pageHeader, createTable, menuButton, formDialog, confirmDialog, toastOk, badge, emptyState, guestStatus, meter, stat } from '../ui.js';
import { api, errorText } from '../api.js';
import { resources, tenantOfPool } from '../store.js';
import { fmtBytes, fmtPct, guestName, sortBy } from '../util.js';
import { guestMenuItems } from './guest-actions.js';

const enc = encodeURIComponent;
const POOL_RE = /^[A-Za-z0-9\-_]+(\/[A-Za-z0-9\-_]+){0,2}$/;

async function createPool() {
  const r = await formDialog({
    title: 'Projekt erstellen', icon: 'folder', submitText: 'Erstellen',
    intro: 'Projekte gruppieren Instanzen und Speicher – z. B. pro Kunde, Team oder Umgebung. Berechtigungen können pro Projekt vergeben werden.',
    fields: [
      { name: 'poolid', label: 'Name', required: true, pattern: POOL_RE, patternMsg: 'Buchstaben, Ziffern, - und _ (Unterprojekte mit /)', placeholder: 'z. B. kunde-a oder produktion' },
      { name: 'comment', label: 'Beschreibung', optional: true },
    ],
    onSubmit: (v) => api.post('/pools', { poolid: v.poolid, comment: v.comment || undefined }),
  });
  if (r) { toastOk('Projekt erstellt'); resources.refresh().catch(() => {}); }
  return r;
}

async function poolInfo(poolid) {
  const list = await api.get('/pools', { poolid });
  return (list || [])[0] || { poolid, members: [] };
}

/* ------------------------------------------------------------------------
   List
   ------------------------------------------------------------------------ */
async function listPage(ctx) {
  ctx.setTitle('Projekte');
  const grid = h('div', { class: 'grid grid-3' });
  let pools = [];
  const load = async () => { pools = (await api.get('/pools')) || []; render(resources.data); };
  const render = (d) => {
    if (!d) return;
    const guests = resources.guests(d);
    if (!pools.length) {
      mount(grid, h('div', { style: { gridColumn: '1 / -1' } }, card({ body: emptyState({ icon: 'folder', title: 'Noch keine Projekte', text: 'Projekte bündeln Instanzen und Speicher, z. B. pro Kunde oder Umgebung, und ermöglichen gezielte Berechtigungen.', action: btn('Projekt erstellen', { kind: 'primary', icon: 'plus', onClick: async () => { if (await createPool()) load(); } }) }) })));
      return;
    }
    mount(grid, sortBy(pools, (p) => p.poolid).map((p) => {
      const members = guests.filter((g) => g.pool === p.poolid);
      const running = members.filter((g) => g.status === 'running');
      const cpu = members.reduce((a, g) => a + (g.maxcpu || 0), 0);
      const mem = members.reduce((a, g) => a + (g.maxmem || 0), 0);
      const disk = members.reduce((a, g) => a + (g.maxdisk || 0), 0);
      return h('a', { class: 'card card-link', href: `#/pool/${enc(p.poolid)}`, style: { display: 'block', color: 'inherit', textDecoration: 'none' } },
        h('div', { class: 'card-body' },
          h('div', { class: 'flex', style: { justifyContent: 'space-between', alignItems: 'flex-start' } },
            h('div', null, h('div', { class: 'card-title' }, p.poolid), h('div', { class: 'small muted' }, tenantOfPool(p.poolid) ? `Mandant ${tenantOfPool(p.poolid).name}` : (p.comment || 'Keine Beschreibung'))),
            badge(`${members.length} Instanzen`, members.length ? 'primary' : null)),
          h('div', { class: 'summary-big mt-16', style: { marginBottom: '0' } },
            h('div', null, h('b', null, String(running.length)), h('span', null, 'laufen')),
            h('div', null, h('b', null, String(cpu)), h('span', null, 'vCPU')),
            h('div', null, h('b', null, fmtBytes(mem, 0)), h('span', null, 'RAM')),
            h('div', null, h('b', null, fmtBytes(disk, 0)), h('span', null, 'Disk')))));
    }));
  };
  mount(ctx.el,
    pageHeader({ title: 'Projekte', subtitle: 'Instanzen und Speicher gruppieren und Berechtigungen gezielt vergeben', actions: [btn('Projekt erstellen', { kind: 'primary', icon: 'plus', onClick: async () => { if (await createPool()) load(); } })] }),
    grid);
  ctx.onCleanup(resources.subscribe(render));
  await load();
}

/* ------------------------------------------------------------------------
   Detail
   ------------------------------------------------------------------------ */
async function detailPage(ctx) {
  const poolid = ctx.params.poolid;
  ctx.setTitle(`Projekt ${poolid}`);
  let info = await poolInfo(poolid);
  const tiles = h('div', { class: 'grid grid-4 mb-16' });
  const headerHost = h('div');

  const guestTable = createTable({
    rowKey: (g) => g.id, search: true, selectable: true, defaultSort: { key: 'name', dir: 'asc' },
    onRowClick: (g) => { location.hash = `#/instance/${enc(g.node)}/${g.type}/${g.vmid}`; },
    bulkActions: (sel) => [btn(`${sel.length} aus Projekt entfernen`, { size: 'sm', icon: 'x', onClick: () => removeGuests(sel) })],
    empty: () => emptyState({ icon: 'layers', title: 'Keine Instanzen im Projekt', action: btn('Instanzen hinzufügen', { kind: 'primary', icon: 'plus', onClick: addGuests }) }),
    columns: [
      { key: 'name', title: 'Name', sort: (g) => guestName(g), search: (g) => `${g.name} ${g.vmid}`, render: (g) => h('div', null, h('div', { class: 'cell-main' }, guestName(g)), h('div', { class: 'cell-sub' }, `${g.type === 'qemu' ? 'VM' : 'Container'} ${g.vmid}`)) },
      { key: 'status', title: 'Status', sort: true, render: (g) => guestStatus(g) },
      { key: 'node', title: 'Host', sort: true },
      { key: 'cpu', title: 'CPU', sort: (g) => g.cpu, render: (g) => (g.status === 'running' ? fmtPct(g.cpu) : '–') },
      { key: 'mem', title: 'RAM', width: '160px', render: (g) => (g.status === 'running' && g.maxmem ? meter({ frac: g.mem / g.maxmem, text: fmtBytes(g.maxmem) }) : fmtBytes(g.maxmem)) },
      { key: 'maxdisk', title: 'Disk', align: 'right', sort: true, render: (g) => fmtBytes(g.maxdisk) },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (g) => menuButton('Aktionen', () => [
          { label: 'Aus Projekt entfernen', icon: 'x', onClick: () => removeGuests([g]) },
          'sep',
          ...guestMenuItems(g, { includePower: true }),
        ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
  });
  const storageTable = createTable({
    rowKey: (s) => s.storage, footer: false,
    empty: 'Keine Speicher zugeordnet.',
    columns: [
      { key: 'storage', title: 'Speicher', render: (s) => h('a', { class: 'cell-main', href: `#/storage/${enc(s.node)}/${enc(s.storage)}`, onclick: (e) => e.stopPropagation() }, s.storage) },
      { key: 'usage', title: 'Belegung', render: (s) => (s.maxdisk ? meter({ frac: s.disk / s.maxdisk, text: `${fmtBytes(s.disk)} / ${fmtBytes(s.maxdisk)}` }) : '–') },
      { key: 'a', title: '', className: 'col-actions', render: (s) => btn('Entfernen', { iconOnly: true, icon: 'x', size: 'sm', kind: 'ghost', onClick: () => removeStorage(s) }) },
    ],
  });

  const renderAll = (d) => {
    if (!d) return;
    const guests = resources.guests(d).filter((g) => g.pool === poolid);
    guestTable.setRows(guests);
    const storageIds = new Set((info.members || []).filter((m) => m.type === 'storage').map((m) => m.storage));
    const seen = new Set();
    storageTable.setRows(resources.storages(d).filter((s) => storageIds.has(s.storage) && !seen.has(s.storage) && seen.add(s.storage)));
    const running = guests.filter((g) => g.status === 'running');
    mount(tiles,
      stat({ label: 'Instanzen', value: String(guests.length), sub: `${running.length} laufen`, icon: 'layers' }),
      stat({ label: 'vCPU', value: String(guests.reduce((a, g) => a + (g.maxcpu || 0), 0)), icon: 'cpu' }),
      stat({ label: 'Arbeitsspeicher', value: fmtBytes(guests.reduce((a, g) => a + (g.maxmem || 0), 0)), sub: `${fmtBytes(running.reduce((a, g) => a + (g.mem || 0), 0))} belegt`, icon: 'memory' }),
      stat({ label: 'Disk', value: fmtBytes(guests.reduce((a, g) => a + (g.maxdisk || 0), 0)), icon: 'disk' }));
  };
  const reload = async () => { info = await poolInfo(poolid); renderHeader(); await resources.refresh().catch(() => {}); renderAll(resources.data); };

  async function addGuests() {
    const d = await resources.load();
    const candidates = sortBy(resources.guests(d).filter((g) => g.pool !== poolid), (g) => Number(g.vmid));
    if (!candidates.length) { toastOk('Alle Instanzen sind bereits in diesem Projekt'); return; }
    const r = await formDialog({
      title: 'Instanzen hinzufügen', icon: 'plus', submitText: 'Hinzufügen', size: 'lg',
      fields: [
        { name: 'vms', label: 'Instanzen', type: 'multiselect', required: true, height: '260px', options: candidates.map((g) => [String(g.vmid), `${guestName(g)} (${g.vmid})${g.pool ? ` – derzeit in „${g.pool}“` : ''}`]) },
        { name: 'move', type: 'checkbox', label: 'Aus anderen Projekten hierher verschieben', value: true, help: 'Eine Instanz kann nur einem Projekt angehören.' },
      ],
      onSubmit: (v) => api.put('/pools', { poolid, vms: v.vms.join(','), 'allow-move': v.move ? 1 : 0 }),
    });
    if (r) { toastOk('Instanzen hinzugefügt'); reload(); }
  }
  async function removeGuests(list) {
    const ok = await confirmDialog({ title: `${list.length === 1 ? guestName(list[0]) : `${list.length} Instanzen`} aus dem Projekt entfernen?`, message: 'Die Instanzen bleiben unverändert erhalten und gehören danach keinem Projekt an.', confirmText: 'Entfernen' });
    if (!ok) return;
    await api.put('/pools', { poolid, vms: list.map((g) => g.vmid).join(','), delete: 1 });
    toastOk('Aus Projekt entfernt');
    guestTable.clearSelection();
    reload();
  }
  async function addStorage() {
    const d = await resources.load();
    const ids = [...new Set(resources.storages(d).map((s) => s.storage))].sort();
    const r = await formDialog({
      title: 'Speicher zuordnen', submitText: 'Zuordnen',
      fields: [{ name: 'storage', label: 'Speicher', type: 'multiselect', required: true, options: ids.map((s) => [s, s]) }],
      onSubmit: (v) => api.put('/pools', { poolid, storage: v.storage.join(',') }),
    });
    if (r) { toastOk('Speicher zugeordnet'); reload(); }
  }
  async function removeStorage(s) {
    await api.put('/pools', { poolid, storage: s.storage, delete: 1 });
    toastOk('Speicher entfernt');
    reload();
  }
  async function editPool() {
    const r = await formDialog({
      title: `Projekt ${poolid}`,
      fields: [{ name: 'comment', label: 'Beschreibung', optional: true, value: info.comment || '' }],
      onSubmit: (v) => api.put('/pools', { poolid, comment: v.comment }),
    });
    if (r) { toastOk('Gespeichert'); reload(); }
  }
  async function deletePool() {
    const tenant = tenantOfPool(poolid);
    if (tenant) {
      await confirmDialog({ title: 'Projekt eines Mandanten', message: `Dieses Projekt gehört zum Mandanten „${tenant.name || tenant.id}“. Löschen Sie es über „Mandanten“, damit auch Gruppen und Berechtigungen entfernt werden.`, confirmText: 'OK' });
      return;
    }
    const members = info.members || [];
    const vms = members.filter((m) => m.type === 'qemu' || m.type === 'lxc').map((m) => m.vmid);
    const stores = members.filter((m) => m.type === 'storage').map((m) => m.storage);
    const ok = await confirmDialog({
      title: `Projekt „${poolid}“ löschen?`,
      message: members.length
        ? `Das Projekt enthält ${vms.length} Instanz(en) und ${stores.length} Speicher. Diese werden nur aus dem Projekt entfernt, nicht gelöscht – sie bleiben unverändert bestehen. Berechtigungen auf dem Projekt entfallen.`
        : 'Das leere Projekt wird gelöscht. Berechtigungen auf dem Projekt entfallen.',
      confirmText: 'Projekt löschen', danger: true,
    });
    if (!ok) return;
    try {
      if (vms.length) await api.put('/pools', { poolid, vms: vms.join(','), delete: 1 });
      if (stores.length) await api.put('/pools', { poolid, storage: stores.join(','), delete: 1 });
      await api.del('/pools', { poolid });
    } catch (e) {
      await confirmDialog({ title: 'Projekt konnte nicht gelöscht werden', message: errorText(e), confirmText: 'OK' });
      reload();
      return;
    }
    toastOk('Projekt gelöscht');
    location.hash = '#/pools';
  }
  const renderHeader = () => mount(headerHost, pageHeader({
    title: poolid, icon: 'folder', subtitle: info.comment || null,
    crumbs: [{ label: 'Projekte', href: '#/pools' }, { label: poolid }],
    actions: [
      btn('Instanz erstellen', { icon: 'plus', href: '#/instances/new' }),
      btn('Instanzen hinzufügen', { kind: 'primary', icon: 'plus', onClick: addGuests }),
      menuButton('Weitere', [
        { label: 'Beschreibung bearbeiten', icon: 'edit', onClick: editPool },
        { label: 'Berechtigungen verwalten', icon: 'lock', href: '#/iam/acl' },
        'sep',
        { label: 'Projekt löschen', icon: 'trash', danger: true, onClick: deletePool },
      ], { iconOnly: true, icon: 'more' }),
    ],
  }));
  renderHeader();
  mount(ctx.el, headerHost, tiles,
    card({ title: 'Instanzen', body: guestTable.el, flush: true }),
    h('div', { class: 'mt-16' }, card({ title: 'Speicher', subtitle: 'Dem Projekt zugeordnete Speicher (für Berechtigungen)', actions: [btn('Speicher zuordnen', { size: 'sm', icon: 'plus', onClick: addStorage })], body: storageTable.el, flush: true })));
  ctx.onCleanup(resources.subscribe(renderAll));
}

export default async function poolsPage(ctx) {
  if (ctx.params.poolid) return detailPage(ctx);
  return listPage(ctx);
}

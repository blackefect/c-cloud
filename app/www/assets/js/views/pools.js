// Projects (PVE resource pools)

import { h, mount, btn, card, cell2, pageHeader, createTable, menuButton, moreMenu, formDialog, confirmDialog, infoDialog, toastOk, badge, emptyState, guestStatus, iconBtn, meter, stat } from '../ui.js';
import { api, connectionName, context, errorText } from '../api.js';
import { resources, tenantOfPool } from '../store.js';
import { allPools, changePoolGuests } from './common.js';
import { enc, fmtBytes, fmtPct, groupBy, guestName, guestUrl, sortBy, sumBy } from '../util.js';
import { guestMenuItems } from './guest-actions.js';

const POOL_RE = /^[A-Za-z0-9\-_]+(\/[A-Za-z0-9\-_]+){0,2}$/;

const withConnection = (text, connection) => (context.list.length > 1 ? `${text} · ${connectionName(connection)}` : text);

async function createPool() {
  const r = await formDialog({
    title: 'Projekt erstellen', icon: 'folder', submitText: 'Erstellen',
    intro: 'Projekte gruppieren Instanzen und Speicher – z. B. pro Kunde, Team oder Umgebung. Berechtigungen können pro Projekt vergeben werden.',
    fields: [
      { name: 'poolid', label: 'Name', required: true, pattern: POOL_RE, patternMsg: 'Buchstaben, Ziffern, - und _ (Unterprojekte mit /)', placeholder: 'z. B. kunde-a oder produktion' },
      { name: 'comment', label: 'Beschreibung', optional: true },
      context.list.length > 1 ? { name: 'connection', label: 'Verbindung', type: 'select', options: context.list.map((c) => [c.id, c.name]), value: context.id, help: 'Weitere Verbindungen kommen hinzu, sobald Sie von dort Instanzen zuordnen.' } : null,
    ],
    onSubmit: ({ poolid, comment, connection }) => api.post('/pools', { poolid, comment: comment || undefined }, { connection }),
  });
  if (r) { toastOk('Projekt erstellt'); resources.touch(); }
  return r;
}

/* ------------------------------------------------------------------------
   List
   ------------------------------------------------------------------------ */
async function listPage(ctx) {
  ctx.setTitle('Projekte');
  const grid = h('div', { class: 'grid grid-3' });
  let pools = [];
  const load = async () => { pools = await allPools(); render(resources.data); };
  const createBtn = () => btn('Projekt erstellen', { kind: 'primary', icon: 'plus', onClick: async () => { if (await createPool()) await load(); } });
  const render = (d) => {
    if (!d) return;
    const guests = resources.guests(d);
    if (!pools.length) {
      mount(grid, h('div', { style: { gridColumn: '1 / -1' } }, card({ body: emptyState({ icon: 'folder', title: 'Noch keine Projekte', text: 'Projekte bündeln Instanzen und Speicher, z. B. pro Kunde oder Umgebung, und ermöglichen gezielte Berechtigungen.', action: createBtn() }) })));
      return;
    }
    mount(grid, sortBy(pools, (p) => p.poolid).map((p) => {
      const members = guests.filter((g) => g.pool === p.poolid);
      const tenant = tenantOfPool(p.poolid);
      const fact = (value, label) => h('div', null, h('b', null, value), h('span', null, label));
      return h('a', { class: 'card card-link', href: `#/pool/${enc(p.poolid)}`, style: { display: 'block', color: 'inherit', textDecoration: 'none' } },
        h('div', { class: 'card-body' },
          h('div', { class: 'flex', style: { justifyContent: 'space-between', alignItems: 'flex-start' } },
            h('div', null, h('div', { class: 'card-title' }, p.poolid), h('div', { class: 'small muted' }, tenant ? `Mandant ${tenant.name}` : (p.comment || 'Keine Beschreibung'))),
            badge(`${members.length} Instanzen`, members.length ? 'primary' : null)),
          h('div', { class: 'summary-big mt-16', style: { marginBottom: '0' } },
            fact(members.filter((g) => g.status === 'running').length, 'laufen'),
            fact(sumBy(members, (g) => g.maxcpu), 'vCPU'),
            fact(fmtBytes(sumBy(members, (g) => g.maxmem), 0), 'RAM'),
            fact(fmtBytes(sumBy(members, (g) => g.maxdisk), 0), 'Disk'))));
    }));
  };
  mount(ctx.el,
    pageHeader({ title: 'Projekte', subtitle: 'Instanzen und Speicher gruppieren und Berechtigungen gezielt vergeben', actions: createBtn() }),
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
  let info;
  const loadInfo = async () => { [info] = await allPools(poolid); };
  await loadInfo();
  const tiles = h('div', { class: 'grid grid-4 mb-16' });
  const headerHost = h('div');

  const guestTable = createTable({
    rowKey: (g) => g.id, search: true, selectable: true, defaultSort: { key: 'name', dir: 'asc' },
    onRowClick: (g) => { location.hash = guestUrl(g); },
    bulkActions: (sel) => [btn(`${sel.length} aus Projekt entfernen`, { size: 'sm', icon: 'x', onClick: () => removeGuests(sel) })],
    empty: () => emptyState({ icon: 'layers', title: 'Keine Instanzen im Projekt', action: btn('Instanzen hinzufügen', { kind: 'primary', icon: 'plus', onClick: addGuests }) }),
    columns: [
      { key: 'name', title: 'Name', sort: (g) => guestName(g), search: (g) => `${g.name} ${g.vmid}`, render: (g) => cell2(guestName(g), `${g.type === 'qemu' ? 'VM' : 'Container'} ${g.vmid}`) },
      { key: 'status', title: 'Status', sort: true, render: guestStatus },
      { key: 'node', title: 'Host', sort: true },
      { key: 'cpu', title: 'CPU', sort: (g) => g.cpu, render: (g) => (g.status === 'running' ? fmtPct(g.cpu) : '–') },
      { key: 'mem', title: 'RAM', width: '160px', render: (g) => (g.status === 'running' && g.maxmem ? meter({ frac: g.mem / g.maxmem, text: fmtBytes(g.maxmem) }) : fmtBytes(g.maxmem)) },
      { key: 'maxdisk', title: 'Disk', align: 'right', sort: true, render: (g) => fmtBytes(g.maxdisk) },
    ],
    rowActions: (g) => moreMenu(() => [{ label: 'Aus Projekt entfernen', icon: 'x', onClick: () => removeGuests([g]) }, 'sep', ...guestMenuItems(g)]),
  });
  const storageTable = createTable({
    footer: false,
    empty: 'Keine Speicher zugeordnet.',
    columns: [
      { key: 'storage', title: 'Speicher', render: (s) => h('a', { class: 'cell-main', href: `#/storage/${enc(s.node)}/${enc(s.storage)}`, onclick: (e) => e.stopPropagation() }, withConnection(s.storage, s.connection)) },
      { key: 'usage', title: 'Belegung', render: (s) => (s.maxdisk ? meter({ frac: s.disk / s.maxdisk, text: `${fmtBytes(s.disk)} / ${fmtBytes(s.maxdisk)}` }) : '–') },
    ],
    rowActions: (s) => iconBtn('Entfernen', 'x', () => removeStorage(s)),
  });

  const renderAll = (d) => {
    if (!d) return;
    const guests = resources.guests(d).filter((g) => g.pool === poolid);
    guestTable.setRows(guests);
    storageTable.setRows((info.members || []).filter((m) => m.type === 'storage')
      .map((m) => resources.storages(d).find((s) => s.storage === m.storage && s.connection === m.connection)).filter(Boolean));
    const running = guests.filter((g) => g.status === 'running');
    mount(tiles,
      stat({ label: 'Instanzen', value: String(guests.length), sub: `${running.length} laufen`, icon: 'layers' }),
      stat({ label: 'vCPU', value: String(sumBy(guests, (g) => g.maxcpu)), icon: 'cpu' }),
      stat({ label: 'Arbeitsspeicher', value: fmtBytes(sumBy(guests, (g) => g.maxmem)), sub: `${fmtBytes(sumBy(running, (g) => g.mem))} belegt`, icon: 'memory' }),
      stat({ label: 'Disk', value: fmtBytes(sumBy(guests, (g) => g.maxdisk)), icon: 'disk' }));
  };
  const reload = async () => { await loadInfo(); renderHeader(); renderAll(await resources.refresh()); };

  async function addGuests() {
    const d = await resources.load();
    const candidates = sortBy(resources.guests(d).filter((g) => g.pool !== poolid), (g) => Number(g.vmid));
    if (!candidates.length) { toastOk('Alle Instanzen sind bereits in diesem Projekt'); return; }
    const r = await formDialog({
      title: 'Instanzen hinzufügen', icon: 'plus', submitText: 'Hinzufügen', size: 'lg',
      fields: [
        { name: 'vms', label: 'Instanzen', type: 'multiselect', required: true, height: '260px', options: candidates.map((g) => [g.id, `${withConnection(guestName(g), g.connection)} (${g.vmid})${g.pool ? ` – derzeit in „${g.pool}“` : ''}`]) },
        { name: 'move', type: 'checkbox', label: 'Aus anderen Projekten hierher verschieben', value: true, help: 'Eine Instanz kann nur einem Projekt angehören.' },
      ],
      onSubmit: (v) => changePoolGuests(poolid, candidates.filter((g) => v.vms.includes(g.id)), { move: v.move }),
    });
    if (r) { toastOk('Instanzen hinzugefügt'); await reload(); }
  }
  async function removeGuests(list) {
    const ok = await confirmDialog({ title: `${list.length === 1 ? guestName(list[0]) : `${list.length} Instanzen`} aus dem Projekt entfernen?`, message: 'Die Instanzen bleiben unverändert erhalten und gehören danach keinem Projekt an.', confirmText: 'Entfernen' });
    if (!ok) return;
    await changePoolGuests(poolid, list, { remove: true });
    toastOk('Aus Projekt entfernt');
    guestTable.clearSelection();
    await reload();
  }
  async function addStorage() {
    const d = await resources.load();
    const ids = new Map(resources.storages(d).filter((s) => info.connections.includes(s.connection)).map((s) => [`${s.connection}/${s.storage}`, s]));
    const r = await formDialog({
      title: 'Speicher zuordnen', submitText: 'Zuordnen',
      fields: [{ name: 'storage', label: 'Speicher', type: 'multiselect', required: true, options: sortBy([...ids], ([id]) => id).map(([id, s]) => [id, withConnection(s.storage, s.connection)]) }],
      onSubmit: async (v) => {
        for (const [connection, list] of groupBy(v.storage.map((id) => ids.get(id)), (s) => s.connection)) {
          await api.put('/pools', { poolid, storage: list.map((s) => s.storage).join(',') }, { connection });
        }
      },
    });
    if (r) { toastOk('Speicher zugeordnet'); await reload(); }
  }
  async function removeStorage(s) {
    await api.put('/pools', { poolid, storage: s.storage, delete: 1 }, { connection: s.connection });
    toastOk('Speicher entfernt');
    await reload();
  }
  async function editPool() {
    const r = await formDialog({
      title: `Projekt ${poolid}`,
      fields: [{ name: 'comment', label: 'Beschreibung', optional: true, value: info.comment || '' }],
      onSubmit: async (v) => { for (const connection of info.connections) await api.put('/pools', { poolid, comment: v.comment }, { connection }); },
    });
    if (r) { toastOk('Gespeichert'); await reload(); }
  }
  async function deletePool() {
    const tenant = tenantOfPool(poolid);
    if (tenant) {
      infoDialog({ title: 'Projekt eines Mandanten', size: 'sm', body: h('p', null, `Dieses Projekt gehört zum Mandanten „${tenant.name || tenant.id}“. Löschen Sie es über „Mandanten“, damit auch Gruppen und Berechtigungen entfernt werden.`) });
      return;
    }
    const members = info.members || [];
    const vms = members.filter((m) => m.type === 'qemu' || m.type === 'lxc');
    const stores = members.filter((m) => m.type === 'storage');
    const ok = await confirmDialog({
      title: `Projekt „${poolid}“ löschen?`,
      message: members.length
        ? `Das Projekt enthält ${vms.length} Instanz(en) und ${stores.length} Speicher. Diese werden nur aus dem Projekt entfernt, nicht gelöscht – sie bleiben unverändert bestehen. Berechtigungen auf dem Projekt entfallen.`
        : 'Das leere Projekt wird gelöscht. Berechtigungen auf dem Projekt entfallen.',
      confirmText: 'Projekt löschen', danger: true,
    });
    if (!ok) return;
    try {
      await changePoolGuests(poolid, vms, { remove: true });
      for (const connection of info.connections) {
        const storage = stores.filter((m) => m.connection === connection).map((m) => m.storage).join(',');
        if (storage) await api.put('/pools', { poolid, storage, delete: 1 }, { connection });
        await api.del('/pools', { poolid }, { connection });
      }
    } catch (e) {
      infoDialog({ title: 'Projekt konnte nicht gelöscht werden', size: 'sm', body: h('p', null, errorText(e)) });
      await reload();
      return;
    }
    toastOk('Projekt gelöscht');
    location.hash = '#/pools';
  }
  const renderHeader = () => mount(headerHost, pageHeader({
    title: poolid, icon: 'folder', subtitle: info.comment || null,
    crumbs: [['Projekte', '#/pools'], [poolid]],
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

export default (ctx) => (ctx.params.poolid ? detailPage(ctx) : listPage(ctx));

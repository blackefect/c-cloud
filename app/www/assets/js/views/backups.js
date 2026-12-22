// Backups: all backups, scheduled backup jobs, guests without backup

import { h, mount, btn, card, pageHeader, createTable, menuButton, formDialog, confirmDialog, toastOk, toast, emptyState, tabsNav, switchToggle, stat } from '../ui.js';
import { api, can } from '../api.js';
import { resources, onlineNodes, trackTask } from '../store.js';
import { fmtBytes, fmtDate, fmtRelative, guestName, groupBy, parsePropString, buildPropString, sortBy } from '../util.js';
import { storageList, storageOptions, poolOptions } from './common.js';
import { backupColumns, listBackups } from './instance-tabs.js';

const enc = encodeURIComponent;

const SCHEDULES = [
  ['21:00', 'Täglich um 21:00'],
  ['02:00', 'Täglich um 02:00'],
  ['mon..fri 22:00', 'Werktags um 22:00'],
  ['sat 03:00', 'Samstags um 03:00'],
  ['sun 01:00', 'Sonntags um 01:00'],
  ['*-*-01 03:00', 'Monatlich am 1. um 03:00'],
  ['*/6:00', 'Alle 6 Stunden'],
  ['hourly', 'Stündlich'],
];
const MODES = [['snapshot', 'Snapshot (ohne Unterbrechung)'], ['suspend', 'Suspend'], ['stop', 'Stop']];
const COMPRESS = [['zstd', 'ZSTD'], ['gzip', 'GZIP'], ['lzo', 'LZO'], ['0', 'Keine']];
const KEEP = [['keep-last', 'Letzte'], ['keep-hourly', 'Stündlich'], ['keep-daily', 'Täglich'], ['keep-weekly', 'Wöchentlich'], ['keep-monthly', 'Monatlich'], ['keep-yearly', 'Jährlich']];

function scheduleLabel(s) {
  const f = SCHEDULES.find(([v]) => v === s);
  return f ? f[1] : s;
}

async function allBackups() {
  const nodes = await onlineNodes();
  const seen = new Set();
  const out = [];
  for (const node of nodes) {
    for (const b of await listBackups(node).catch(() => [])) {
      if (seen.has(b.volid)) continue;
      seen.add(b.volid);
      out.push(b);
    }
  }
  return out.sort((a, b) => (b.ctime || 0) - (a.ctime || 0));
}

/* ------------------------------------------------------------------------
   Backup now (several guests)
   ------------------------------------------------------------------------ */
async function backupNowMulti(preselect = []) {
  const d = await resources.load();
  const guests = sortBy(resources.guests(d).filter((g) => !g.template), (g) => Number(g.vmid));
  const nodes = await onlineNodes();
  const r = await formDialog({
    title: 'Jetzt sichern', icon: 'archive', size: 'lg', submitText: 'Backup starten',
    fields: [
      { name: 'vmids', label: 'Instanzen', type: 'multiselect', required: true, value: preselect.map(String), options: guests.map((g) => [String(g.vmid), `${guestName(g)} (${g.vmid}) – ${g.type === 'qemu' ? 'VM' : 'Container'} auf ${g.node}`]), height: '220px' },
      { name: 'storage', label: 'Ziel-Speicher', type: 'select', required: true, options: () => storageOptions(nodes[0], 'backup'), half: true },
      { name: 'mode', label: 'Modus', type: 'select', options: MODES, value: 'snapshot', half: true },
      { name: 'compress', label: 'Komprimierung', type: 'select', options: COMPRESS, value: 'zstd', half: true },
      { name: 'notes', label: 'Notiz', value: '{{guestname}}', optional: true, half: true },
      { name: 'protected', type: 'checkbox', label: 'Backups schützen' },
    ],
    onSubmit: async (v) => {
      const byNode = groupBy(v.vmids.map((id) => guests.find((g) => String(g.vmid) === id)).filter(Boolean), (g) => g.node);
      const upids = [];
      for (const [node, list] of byNode) {
        upids.push(await api.post(`/nodes/${enc(node)}/vzdump`, {
          vmid: list.map((g) => g.vmid).join(','), storage: v.storage, mode: v.mode, compress: v.compress,
          'notes-template': v.notes || undefined, protected: v.protected ? 1 : undefined, remove: 0,
        }));
      }
      return upids;
    },
  });
  if (!r) return null;
  toast({ kind: 'info', title: 'Backup gestartet', text: 'Der Fortschritt wird unter „Aufgaben“ angezeigt.' });
  return Promise.all(r.map((u) => trackTask(u, { title: 'Backup' }).catch(() => null)));
}

/* ------------------------------------------------------------------------
   Backup jobs
   ------------------------------------------------------------------------ */
async function jobDialog(job) {
  const d = await resources.load();
  const nodes = await onlineNodes();
  const guests = sortBy(resources.guests(d).filter((g) => !g.template), (g) => Number(g.vmid));
  const prune = parsePropString(job && job['prune-backups'] ? job['prune-backups'] : '');
  const selMode = job ? (job.pool ? 'pool' : Number(job.all) ? (job.exclude ? 'exclude' : 'all') : 'include') : 'all';
  const isPreset = !job || SCHEDULES.some(([v]) => v === job.schedule);
  const fields = [
    { type: 'section', label: 'Zeitplan & Ziel' },
    { name: 'schedulePreset', label: 'Zeitplan', type: 'select', options: [...SCHEDULES, ['custom', 'Benutzerdefiniert …']], value: isPreset ? (job ? job.schedule : '21:00') : 'custom', half: true },
    { name: 'schedule', label: 'Kalenderausdruck', value: job && !isPreset ? job.schedule : '', required: true, half: true, showIf: (v) => v.schedulePreset === 'custom', placeholder: 'z. B. mon,wed,fri 23:30', help: 'systemd-Kalender-Syntax' },
    { name: 'storage', label: 'Ziel-Speicher', type: 'select', required: true, options: () => storageOptions(nodes[0], 'backup'), value: job ? job.storage : '', half: true },
    { name: 'node', label: 'Host', type: 'select', empty: 'Alle Hosts', options: nodes.map((n) => [n, n]), value: job ? job.node || '' : '', half: true },
    { type: 'section', label: 'Auswahl' },
    { name: 'selMode', label: 'Instanzen', type: 'segmented', options: [['all', 'Alle'], ['include', 'Ausgewählte'], ['exclude', 'Alle außer'], ['pool', 'Projekt']], value: selMode },
    { name: 'vmids', label: 'Instanzen', type: 'multiselect', options: guests.map((g) => [String(g.vmid), `${guestName(g)} (${g.vmid}) – ${g.node}`]), value: job ? String(job.vmid || job.exclude || '').split(',').filter(Boolean) : [], showIf: (v) => v.selMode === 'include' || v.selMode === 'exclude', required: true, height: '200px' },
    { name: 'pool', label: 'Projekt', type: 'select', options: poolOptions, value: job ? job.pool || '' : '', showIf: (v) => v.selMode === 'pool', required: true },
    { type: 'section', label: 'Einstellungen' },
    { name: 'mode', label: 'Modus', type: 'select', options: MODES, value: job ? job.mode || 'snapshot' : 'snapshot', half: true },
    { name: 'compress', label: 'Komprimierung', type: 'select', options: COMPRESS, value: job ? job.compress || 'zstd' : 'zstd', half: true },
    { name: 'notes', label: 'Notiz-Vorlage', value: job ? job['notes-template'] || '' : '{{guestname}}', optional: true, half: true },
    { name: 'comment', label: 'Beschreibung', value: job ? job.comment || '' : '', optional: true, half: true },
    { name: 'enabled', type: 'checkbox', label: 'Job aktiv', value: job ? job.enabled === undefined || !!Number(job.enabled) : true },
    { name: 'repeatMissed', type: 'checkbox', label: 'Verpasste Ausführungen nachholen', value: job ? !!Number(job['repeat-missed']) : false },
    { type: 'section', label: 'Aufbewahrung' },
    { name: 'keepAll', type: 'checkbox', label: 'Alle Backups behalten', value: job ? !!prune['keep-all'] && prune['keep-all'] !== '0' : false },
    ...KEEP.map(([k, label]) => ({ name: k, label, type: 'number', min: 0, optional: true, value: prune[k] || (job ? '' : { 'keep-last': 3, 'keep-daily': 7, 'keep-weekly': 4 }[k] || ''), half: true, showIf: (v) => !v.keepAll })),
  ];
  return formDialog({
    title: job ? `Backup-Job ${job.id} bearbeiten` : 'Backup-Job erstellen', icon: 'clock', size: 'lg', submitText: job ? 'Speichern' : 'Erstellen',
    fields,
    onSubmit: (v) => {
      const p = {
        schedule: v.schedulePreset === 'custom' ? v.schedule : v.schedulePreset,
        storage: v.storage, mode: v.mode, compress: v.compress, enabled: v.enabled ? 1 : 0, 'repeat-missed': v.repeatMissed ? 1 : 0,
      };
      const del = [];
      const opt = (k, val) => { if (val !== undefined && val !== '' && val !== null) p[k] = val; else if (job && job[k] !== undefined) del.push(k); };
      opt('node', v.node);
      opt('notes-template', v.notes);
      opt('comment', v.comment);
      if (v.selMode === 'all') { p.all = 1; opt('vmid'); opt('exclude'); opt('pool'); }
      if (v.selMode === 'include') { p.all = 0; p.vmid = v.vmids.join(','); opt('exclude'); opt('pool'); }
      if (v.selMode === 'exclude') { p.all = 1; p.exclude = v.vmids.join(','); opt('vmid'); opt('pool'); }
      if (v.selMode === 'pool') { p.all = 0; p.pool = v.pool; opt('vmid'); opt('exclude'); }
      if (v.keepAll) p['prune-backups'] = 'keep-all=1';
      else {
        const pr = {};
        for (const [k] of KEEP) if (v[k]) pr[k] = v[k];
        const s = buildPropString(pr);
        if (s) p['prune-backups'] = s; else if (job && job['prune-backups']) del.push('prune-backups');
      }
      if (!job) return api.post('/cluster/backup', p);
      if (del.length) p.delete = del.join(',');
      return api.put(`/cluster/backup/${enc(job.id)}`, p);
    },
  });
}

async function runJobNow(job) {
  const ok = await confirmDialog({ title: 'Backup-Job jetzt ausführen?', message: `Der Job „${job.comment || job.id}“ wird sofort auf ${job.node || 'allen Hosts'} gestartet.`, confirmText: 'Jetzt ausführen' });
  if (!ok) return;
  const params = { ...job };
  for (const k of ['id', 'schedule', 'type', 'enabled', 'next-run', 'comment', 'node', 'repeat-missed', 'digest', 'starttime', 'dow']) delete params[k];
  const nodes = job.node ? [job.node] : await onlineNodes();
  for (const n of nodes) {
    const upid = await api.post(`/nodes/${enc(n)}/vzdump`, params);
    trackTask(upid, { title: `Backup-Job ${job.id} (${n})` }).catch(() => {});
  }
  toast({ kind: 'info', title: 'Backup-Job gestartet' });
}

function jobsView(el) {
  const table = createTable({
    rowKey: (j) => j.id,
    empty: () => emptyState({ icon: 'clock', title: 'Keine Backup-Jobs', text: 'Backup-Jobs sichern Ihre Instanzen automatisch nach Zeitplan und bereinigen alte Backups.', action: btn('Backup-Job erstellen', { kind: 'primary', icon: 'plus', onClick: create }) }),
    columns: [
      {
        key: 'enabled', title: 'Aktiv',
        render: (j) => switchToggle(j.enabled === undefined || !!Number(j.enabled), async (on) => { await api.put(`/cluster/backup/${enc(j.id)}`, { enabled: on ? 1 : 0 }); load(); }, { label: 'Job aktiv' }),
      },
      { key: 'comment', title: 'Job', render: (j) => h('div', null, h('div', { class: 'cell-main' }, j.comment || j.id), h('div', { class: 'cell-sub mono' }, j.id)) },
      { key: 'schedule', title: 'Zeitplan', render: (j) => h('div', null, h('div', null, scheduleLabel(j.schedule)), j['next-run'] ? h('div', { class: 'cell-sub' }, `Nächster Lauf: ${fmtDate(j['next-run'])}`) : null) },
      {
        key: 'selection', title: 'Auswahl',
        render: (j) => {
          if (j.pool) return `Projekt ${j.pool}`;
          if (Number(j.all)) return j.exclude ? `Alle außer ${j.exclude}` : 'Alle Instanzen';
          const ids = String(j.vmid || '').split(',').filter(Boolean);
          return ids.map((id) => { const g = resources.data ? resources.guest(id) : null; return g ? guestName(g) : id; }).join(', ');
        },
      },
      { key: 'storage', title: 'Ziel' },
      { key: 'node', title: 'Host', render: (j) => j.node || 'Alle' },
      { key: 'prune', title: 'Aufbewahrung', render: (j) => h('span', { class: 'small' }, j['prune-backups'] || 'Speicher-Standard') },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (j) => h('div', { class: 'row-actions' },
          btn('Jetzt ausführen', { size: 'sm', icon: 'play', onClick: () => runJobNow(j) }),
          menuButton('Weitere', [
            { label: 'Bearbeiten', icon: 'edit', onClick: async () => { if (await jobDialog(j)) { toastOk('Backup-Job gespeichert'); load(); } } },
            'sep',
            { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(j) },
          ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' })),
      },
    ],
  });
  async function load() { try { table.setRows((await api.get('/cluster/backup')) || []); } catch (e) { table.setError(e); } }
  async function create() { if (await jobDialog(null)) { toastOk('Backup-Job erstellt'); load(); } }
  async function remove(j) {
    const ok = await confirmDialog({ title: 'Backup-Job löschen?', message: `Der Job „${j.comment || j.id}“ wird gelöscht. Vorhandene Backups bleiben erhalten.`, confirmText: 'Löschen', danger: true });
    if (!ok) return;
    await api.del(`/cluster/backup/${enc(j.id)}`);
    toastOk('Backup-Job gelöscht');
    load();
  }
  mount(el, card({ title: 'Backup-Jobs', subtitle: 'Automatische, zeitgesteuerte Sicherungen', actions: [btn('Backup-Job erstellen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: create })], body: table.el, flush: true }));
  load();
}

function notBackedUpView(el) {
  const table = createTable({
    rowKey: (g) => String(g.vmid),
    empty: () => emptyState({ icon: 'shieldcheck', title: 'Alles abgedeckt', text: 'Alle Instanzen sind in mindestens einem Backup-Job enthalten.' }),
    columns: [
      {
        key: 'name', title: 'Instanz',
        render: (x) => {
          const g = resources.data ? resources.guest(x.vmid) : null;
          return g ? h('a', { class: 'cell-main', href: `#/instance/${enc(g.node)}/${g.type}/${g.vmid}` }, guestName(g)) : h('span', null, x.name || x.vmid);
        },
      },
      { key: 'vmid', title: 'ID' },
      { key: 'type', title: 'Typ', render: (x) => (x.type === 'qemu' ? 'VM' : 'Container') },
      { key: 'actions', title: '', className: 'col-actions', render: (x) => btn('Jetzt sichern', { size: 'sm', icon: 'archive', onClick: () => backupNowMulti([x.vmid]) }) },
    ],
  });
  api.get('/cluster/backup-info/not-backed-up').then((l) => table.setRows(l || [])).catch((e) => table.setError(e));
  mount(el, card({ title: 'Instanzen ohne Backup-Job', subtitle: 'Diese Instanzen werden von keinem Backup-Job erfasst', body: table.el, flush: true }));
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
export default async function backupsPage(ctx) {
  ctx.setTitle('Backups');
  // Backup jobs and the "not backed up" report need Sys.Audit on "/" (not granted to tenants)
  const canJobs = can('dc', 'Sys.Audit');
  const tab = canJobs ? (ctx.query.get('tab') || 'list') : 'list';
  const body = h('div');
  mount(ctx.el,
    pageHeader({
      title: 'Backups', subtitle: 'Sicherungen, Wiederherstellung und automatische Backup-Jobs',
      actions: [
        can('appliance', 'Sys.Modify') ? btn('Backup Server', { icon: 'database', href: '#/pbs' }) : null,
        btn('Jetzt sichern', { kind: 'primary', icon: 'archive', onClick: async () => { await backupNowMulti(); } }),
      ].filter(Boolean),
    }),
    canJobs ? tabsNav([
      { id: 'list', label: 'Alle Backups', href: '#/backups' },
      { id: 'jobs', label: 'Backup-Jobs', href: '#/backups?tab=jobs' },
      { id: 'missing', label: 'Ohne Backup', href: '#/backups?tab=missing' },
    ], tab) : null,
    body);

  if (tab === 'jobs') { jobsView(body); return; }
  if (tab === 'missing') { notBackedUpView(body); return; }

  const tiles = h('div', { class: 'grid grid-4 mb-16' });
  const table = createTable({
    rowKey: (b) => b.volid, search: true, searchPlaceholder: 'Backups durchsuchen …', defaultSort: { key: 'ctime', dir: 'desc' },
    columns: backupColumns({ showGuest: true, onChange: () => load() }),
    empty: () => emptyState({
      icon: 'archive', title: 'Noch keine Backups',
      text: canJobs ? 'Erstellen Sie ein Backup oder richten Sie einen Backup-Job ein.' : 'Sichern Sie Ihre Instanzen mit „Jetzt sichern“.',
      action: canJobs ? btn('Backup-Job erstellen', { kind: 'primary', icon: 'clock', href: '#/backups?tab=jobs' }) : btn('Jetzt sichern', { kind: 'primary', icon: 'archive', onClick: () => backupNowMulti() }),
    }),
  });
  async function load() {
    try {
      const [list, stores] = await Promise.all([allBackups(), onlineNodes().then((n) => (n[0] ? storageList(n[0], 'backup') : []))]);
      table.setRows(list);
      const total = list.reduce((a, b) => a + (b.size || 0), 0);
      const latest = list[0];
      const guestsCovered = new Set(list.map((b) => String(b.vmid))).size;
      mount(tiles,
        stat({ label: 'Backups', value: String(list.length), sub: `${guestsCovered} Instanzen`, icon: 'archive' }),
        stat({ label: 'Gesamtgröße', value: fmtBytes(total), icon: 'database' }),
        stat({ label: 'Letztes Backup', value: latest ? fmtRelative(latest.ctime) : '–', sub: latest ? fmtDate(latest.ctime) : '', icon: 'clock' }),
        stat({ label: 'Backup-Speicher', value: String(stores.length), sub: stores.map((s) => s.storage).join(', '), icon: 'disk' }));
    } catch (e) { table.setError(e); }
  }
  mount(body, tiles, card({ body: table.el, flush: true, title: 'Alle Backups', actions: [btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load })] }));
  load();
}

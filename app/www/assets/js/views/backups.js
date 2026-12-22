// Backups: all backups, scheduled backup jobs, guests without backup

import { h, mount, btn, card, cell2, pageHeader, createTable, moreMenu, refreshBtn, formDialog, confirmAction, toast, emptyState, tabsNav, switchToggle, stat } from '../ui.js';
import { api, can, context } from '../api.js';
import { resources, onlineNodes, trackTask } from '../store.js';
import { buildPropString, enc, fmtBytes, fmtDate, fmtRelative, groupBy, guestName, guestUrl, parsePropString, sortBy, sumBy, uniq, updateParams } from '../util.js';
import { storageList, storageOptions, poolOptions } from './common.js';
import { BACKUP_MODES, COMPRESSION, backupFields, backupStarted, backupTable, listBackups, startBackup } from './instance-tabs.js';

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
const KEEP = [['keep-last', 'Letzte', 3], ['keep-hourly', 'Stündlich'], ['keep-daily', 'Täglich', 7], ['keep-weekly', 'Wöchentlich', 4], ['keep-monthly', 'Monatlich'], ['keep-yearly', 'Jährlich']];

const scheduleLabel = (s) => SCHEDULES.find(([v]) => v === s)?.[1] || s;

/** Instances without templates (of one connection). */
const instances = async (connection) => sortBy(resources.guests(await resources.load()).filter((g) => !g.template && (!connection || g.connection === connection)), (g) => Number(g.vmid));

async function allBackups() {
  const lists = await Promise.all((await onlineNodes()).map((node) => listBackups(node).catch(() => [])));
  const byVolume = new Map(lists.flat().reverse().map((b) => [b.volid, b])); // a shared storage lists its backups on every host
  return sortBy([...byVolume.values()], (b) => -(b.ctime || 0));
}

/* ------------------------------------------------------------------------
   Backup now (several guests)
   ------------------------------------------------------------------------ */
async function backupNow(preselect = []) {
  const all = uniq([...await instances(), ...resources.guests().filter((g) => preselect.includes(g.id))]); // a template only if it was chosen
  const picked = (ids) => all.filter((g) => ids.includes(g.id));
  /** Backup storages that all hosts of the selected instances have. */
  const storages = async (ids) => {
    const [first = [], ...others] = await Promise.all(uniq(picked(ids).map((g) => g.node)).map((node) => storageOptions(node, 'backup')));
    return first.filter(([id]) => others.every((list) => list.some(([x]) => x === id)));
  };
  const upids = await formDialog({
    title: 'Jetzt sichern', icon: 'archive', size: 'lg', submitText: 'Backup starten',
    fields: [
      {
        name: 'ids', label: 'Instanzen', type: 'multiselect', required: true, value: preselect, height: '220px',
        options: all.map((g) => [g.id, `${guestName(g)} (${g.vmid}) – ${g.type === 'qemu' ? 'VM' : 'Container'} auf ${g.node}`]),
        onChange: async (ids, form) => {
          const options = await storages(ids);
          if (String(form.get('ids')) === String(ids)) form.setOptions('storage', options);
        },
      },
      ...backupFields({ options: () => storages(preselect), keepUnknown: false, help: 'Zur Auswahl stehen die Backup-Speicher, die alle Hosts der gewählten Instanzen haben.' }),
    ],
    onSubmit: (v) => Promise.all([...groupBy(picked(v.ids), (g) => g.node)].map(([node, list]) => startBackup(node, list, v))),
  });
  if (!upids) return;
  backupStarted();
  await Promise.all(upids.map((u) => trackTask(u, { title: 'Backup' })));
}

/* ------------------------------------------------------------------------
   Backup jobs (of the selected connection)
   ------------------------------------------------------------------------ */
async function jobDialog(job) {
  const [guests, nodes] = await Promise.all([instances(context.id), onlineNodes(context.id)]);
  const prune = parsePropString(job?.['prune-backups']);
  const preset = !job || SCHEDULES.some(([v]) => v === job.schedule);
  const byIds = (v) => ['include', 'exclude'].includes(v.selMode);
  return formDialog({
    title: job ? `Backup-Job ${job.id} bearbeiten` : 'Backup-Job erstellen', icon: 'clock', size: 'lg', submitText: job ? 'Speichern' : 'Erstellen',
    values: job ? { enabled: true, ...job, vmid: job.vmid || job.exclude || '', 'notes-template': job['notes-template'] || '' } : {},
    fields: [
      { type: 'section', label: 'Zeitplan & Ziel' },
      { name: 'preset', label: 'Zeitplan', type: 'select', options: [...SCHEDULES, ['custom', 'Benutzerdefiniert …']], value: preset ? job?.schedule : 'custom', half: true },
      { name: 'schedule', label: 'Kalenderausdruck', required: true, half: true, showIf: (v) => v.preset === 'custom', placeholder: 'z. B. mon,wed,fri 23:30', help: 'systemd-Kalender-Syntax' },
      { name: 'storage', label: 'Ziel-Speicher', type: 'select', required: true, options: () => storageOptions(job?.node || nodes[0], 'backup'), half: true },
      { name: 'node', label: 'Host', type: 'select', empty: 'Alle Hosts', options: nodes, half: true },
      { type: 'section', label: 'Auswahl' },
      { name: 'selMode', label: 'Instanzen', type: 'segmented', options: [['all', 'Alle'], ['include', 'Ausgewählte'], ['exclude', 'Alle außer'], ['pool', 'Projekt']], value: !job ? 'all' : job.pool ? 'pool' : !Number(job.all) ? 'include' : job.exclude ? 'exclude' : 'all' },
      { name: 'vmid', label: 'Instanzen', type: 'multiselect', options: guests.map((g) => [g.vmid, `${guestName(g)} (${g.vmid}) – ${g.node}`]), showIf: byIds, required: true, height: '200px' },
      { name: 'pool', label: 'Projekt', type: 'select', options: () => poolOptions(nodes[0]), showIf: (v) => v.selMode === 'pool', required: true },
      { type: 'section', label: 'Einstellungen' },
      { name: 'mode', label: 'Modus', type: 'select', options: BACKUP_MODES, half: true },
      { name: 'compress', label: 'Komprimierung', type: 'select', options: COMPRESSION, half: true },
      { name: 'notes-template', label: 'Notiz-Vorlage', value: '{{guestname}}', optional: true, half: true },
      { name: 'comment', label: 'Beschreibung', optional: true, half: true },
      { name: 'enabled', type: 'checkbox', label: 'Job aktiv', value: true },
      { name: 'repeat-missed', type: 'checkbox', label: 'Verpasste Ausführungen nachholen' },
      { type: 'section', label: 'Aufbewahrung' },
      { name: 'keepAll', type: 'checkbox', label: 'Alle Backups behalten', value: prune['keep-all'] },
      ...KEEP.map(([name, label, initial]) => ({ name, label, type: 'number', min: 0, optional: true, value: job ? prune[name] : initial, half: true, showIf: (v) => !v.keepAll })),
    ],
    onSubmit: ({ preset: schedule, selMode, keepAll, vmid, ...v }) => {
      const keep = Object.fromEntries(KEEP.map(([k]) => [k, v[k] || undefined]));
      for (const k of Object.keys(keep)) delete v[k];
      const p = updateParams({
        ...v, schedule: schedule === 'custom' ? v.schedule : schedule,
        all: ['all', 'exclude'].includes(selMode), pool: v.pool, vmid: selMode === 'include' ? vmid.join(',') : '', exclude: selMode === 'exclude' ? vmid.join(',') : '',
        'prune-backups': keepAll ? 'keep-all=1' : buildPropString(keep),
      }, job);
      return job ? api.put(`/cluster/backup/${enc(job.id)}`, p) : api.post('/cluster/backup', p);
    },
    done: job ? 'Backup-Job gespeichert' : 'Backup-Job erstellt',
  });
}

async function runJobNow(job) {
  await confirmAction({
    title: 'Backup-Job jetzt ausführen?', message: `Der Job „${job.comment || job.id}“ wird sofort auf ${job.node || 'allen Hosts'} gestartet.`, confirmText: 'Jetzt ausführen', danger: false,
  }, async () => {
    // the answer contains some options in parsed form
    const params = Object.fromEntries(Object.entries(job).map(([k, v]) => [k, v && typeof v === 'object' ? buildPropString(v) : v]));
    for (const k of ['id', 'schedule', 'type', 'enabled', 'next-run', 'comment', 'node', 'repeat-missed', 'digest', 'starttime', 'dow']) delete params[k];
    for (const n of job.node ? [job.node] : await onlineNodes(context.id)) {
      trackTask(await api.post(`/nodes/${enc(n)}/vzdump`, params), { title: `Backup-Job ${job.id} (${n})` });
    }
    toast({ kind: 'info', title: 'Backup-Job gestartet' });
  });
}

function jobsView(el) {
  const ids = (list) => String(list || '').split(',').filter(Boolean).map((id) => { const g = resources.guest(id, { connection: context.id }); return g ? guestName(g) : id; }).join(', ');
  const load = () => table.load(() => api.get('/cluster/backup'));
  const openJob = async (job) => { if (await jobDialog(job)) load(); };
  const remove = async (j) => {
    if (await confirmAction({ title: 'Backup-Job löschen?', message: `Der Job „${j.comment || j.id}“ wird gelöscht. Vorhandene Backups bleiben erhalten.`, done: 'Backup-Job gelöscht' },
      () => api.del(`/cluster/backup/${enc(j.id)}`))) load();
  };
  const table = createTable({
    empty: () => emptyState({ icon: 'clock', title: 'Keine Backup-Jobs', text: 'Backup-Jobs sichern Ihre Instanzen automatisch nach Zeitplan und bereinigen alte Backups.', action: btn('Backup-Job erstellen', { kind: 'primary', icon: 'plus', onClick: () => openJob() }) }),
    columns: [
      { key: 'enabled', title: 'Aktiv', render: (j) => switchToggle(!!Number(j.enabled ?? 1), async (enabled) => { await api.put(`/cluster/backup/${enc(j.id)}`, { enabled }); load(); }, { label: 'Job aktiv' }) },
      { key: 'comment', title: 'Job', render: (j) => cell2(j.comment || j.id, h('span', { class: 'mono' }, j.id)) },
      { key: 'schedule', title: 'Zeitplan', render: (j) => h('div', null, scheduleLabel(j.schedule), j['next-run'] ? h('div', { class: 'cell-sub' }, `Nächster Lauf: ${fmtDate(j['next-run'])}`) : null) },
      { key: 'selection', title: 'Auswahl', render: (j) => (j.pool ? `Projekt ${j.pool}` : !Number(j.all) ? ids(j.vmid) : j.exclude ? `Alle außer ${ids(j.exclude)}` : 'Alle Instanzen') },
      { key: 'storage', title: 'Ziel' },
      { key: 'node', title: 'Host', render: (j) => j.node || 'Alle' },
      { key: 'prune', title: 'Aufbewahrung', render: (j) => h('span', { class: 'small' }, buildPropString(parsePropString(j['prune-backups'])) || 'Speicher-Standard') },
    ],
    rowActions: (j) => [
      btn('Jetzt ausführen', { size: 'sm', icon: 'play', onClick: () => runJobNow(j) }),
      moreMenu([
        { label: 'Bearbeiten', icon: 'edit', onClick: () => openJob(j) },
        'sep',
        { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(j) },
      ], 'Weitere'),
    ],
  });
  mount(el, card({ title: 'Backup-Jobs', subtitle: 'Automatische, zeitgesteuerte Sicherungen', actions: [btn('Backup-Job erstellen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: () => openJob() })], body: table.el, flush: true }));
  load();
}

function notBackedUpView(el) {
  const guestOf = (x) => resources.guest(x.vmid, { connection: context.id });
  const table = createTable({
    rowKey: (g) => g.vmid,
    empty: () => emptyState({ icon: 'shieldcheck', title: 'Alles abgedeckt', text: 'Alle Instanzen sind in mindestens einem Backup-Job enthalten.' }),
    columns: [
      { key: 'name', title: 'Instanz', render: (x) => { const g = guestOf(x); return g ? h('a', { class: 'cell-main', href: guestUrl(g) }, guestName(g)) : x.name || x.vmid; } },
      { key: 'vmid', title: 'ID' },
      { key: 'type', title: 'Typ', render: (x) => (x.type === 'qemu' ? 'VM' : 'Container') },
    ],
    rowActions: (x) => btn('Jetzt sichern', { size: 'sm', icon: 'archive', onClick: () => backupNow([guestOf(x)?.id].filter(Boolean)) }),
  });
  resources.load().catch(() => {}).then(() => table.load(() => api.get('/cluster/backup-info/not-backed-up')));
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
  const nowBtn = () => btn('Jetzt sichern', { kind: 'primary', icon: 'archive', onClick: () => backupNow() });
  mount(ctx.el,
    pageHeader({
      title: 'Backups', subtitle: 'Sicherungen, Wiederherstellung und automatische Backup-Jobs',
      actions: [can('appliance', 'Sys.Modify') ? btn('Backup Server', { icon: 'database', href: '#/pbs' }) : null, nowBtn()],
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
    ...backupTable({ onChange: () => load() }),
    search: true, searchPlaceholder: 'Backups durchsuchen …',
    empty: () => emptyState({
      icon: 'archive', title: 'Noch keine Backups',
      text: canJobs ? 'Erstellen Sie ein Backup oder richten Sie einen Backup-Job ein.' : 'Sichern Sie Ihre Instanzen mit „Jetzt sichern“.',
      action: canJobs ? btn('Backup-Job erstellen', { kind: 'primary', icon: 'clock', href: '#/backups?tab=jobs' }) : nowBtn(),
    }),
  });
  const load = () => table.load(async () => {
    const nodes = await onlineNodes();
    const [list, stores] = await Promise.all([allBackups(), Promise.all(nodes.map((n) => storageList(n, 'backup').catch(() => [])))]);
    const [latest] = list;
    const names = uniq(stores.flat().map((s) => s.storage));
    mount(tiles,
      stat({ label: 'Backups', value: String(list.length), sub: `${uniq(list.map((b) => String(b.vmid))).length} Instanzen`, icon: 'archive' }),
      stat({ label: 'Gesamtgröße', value: fmtBytes(sumBy(list, (b) => b.size)), icon: 'database' }),
      stat({ label: 'Letztes Backup', value: latest ? fmtRelative(latest.ctime) : '–', sub: latest ? fmtDate(latest.ctime) : '', icon: 'clock' }),
      stat({ label: 'Backup-Speicher', value: String(names.length), sub: names.join(', '), icon: 'disk' }));
    return list;
  });
  mount(body, tiles, card({ body: table.el, flush: true, title: 'Alle Backups', actions: [refreshBtn(load)] }));
  load();
}

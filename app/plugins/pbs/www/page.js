// Proxmox Backup Server: registered servers, their datastores, backups and tasks

import { h, mount, btn, card, cell2, formDialog, confirmAction, createTable, loading, alertBox, badge, icon, statusEl } from '/assets/js/ui.js';
import { api, can, cloud, connectionName, context } from '/assets/js/api.js';
import { resources } from '/assets/js/store.js';
import { restoreBackup } from '/assets/js/views/instance-tabs.js';
import { connectDialog, openDevice, secretField, webAddress } from '/assets/js/views/devices.js';
import { enc, fmtDate, fmtBytes } from '/assets/js/util.js';

const countStores = (n) => `${n} ${n === 1 ? 'Datastore' : 'Datastores'}`;

/** The Backup Servers among the connected systems. */
export const pbs = {
  id: 'pbs', title: 'Proxmox Backup Server', icon: 'archive', device: 'Proxmox Backup Server', none: 'Noch kein Backup Server verbunden',
  about: 'Datastores, Sicherungen und Aufgaben eines Proxmox Backup Servers verwalten und Sicherungen auf jedem verbundenen Host wiederherstellen.',
  removal: 'Die Appliance löscht nur ihren Eintrag und den gespeicherten Token. Bereits eingerichtete Speicher in Proxmox VE und die Sicherungen bleiben erhalten.',
  connect: (entry) => connectDialog({
    name: 'Proxmox Backup Server', icon: 'archive', example: 'z. B. Backup Berlin', placeholder: 'pbs.example.com', port: 8007, entry, certificates: 'Dashboard → Fingerabdruck anzeigen',
    fields: [
      { name: 'token', label: 'PBS-Token-ID', placeholder: 'backup@pbs!cloud', required: !entry, optional: !!entry, help: entry ? 'Leer lassen, um den gespeicherten Wert zu behalten.' : null },
      secretField({ name: 'secret', label: 'Token-Secret', help: 'Die Appliance speichert den Token für den Zugriff auf die freigegebenen Datastores.' }, entry),
    ],
    save: (v) => (entry ? cloud.put(`/cloud/pbs/${entry.id}`, v) : cloud.post('/cloud/pbs', v)),
  }),
  web: webAddress,
  async check(e) {
    const { version, stores } = await cloud.get(`/cloud/pbs/${e.id}/check`);
    return { version, detail: stores.length ? [countStores(stores.length), stores.join(', ')] : ['Keine Datastores', 'für diesen Token sichtbar'] };
  },
  items: (e, done) => [{ label: 'Als Backup-Speicher einbinden', icon: 'database', disabled: !context.list.length || !e.stores.length, onClick: async () => { if (await attach(e)) await done(); } }],
};

async function attach(server) {
  const done = await formDialog({
    title: 'Als Backup-Speicher einbinden', done: 'Backup-Speicher eingebunden', icon: 'archive', submitText: 'Einbinden',
    intro: `Der Manager überträgt den gespeicherten PBS-Token von „${server.name}“ an die gewählte Proxmox-VE-Verbindung. Der Speicher gilt für alle Hosts dieser Verbindung.`,
    fields: [
      { name: 'connection', label: 'Proxmox VE', type: 'select', empty: 'Verbindung wählen', required: true, options: context.list.map((c) => [c.id, c.name]) },
      { name: 'storage', label: 'Speicher-ID in Proxmox VE', required: true, placeholder: 'pbs-berlin' },
      { name: 'datastore', label: 'Datastore', type: 'select', required: true, options: server.stores },
      { name: 'namespace', label: 'Namespace', optional: true },
    ],
    onSubmit: (v) => cloud.post(`/cloud/pbs/${server.id}/attach`, v),
  });
  if (done) resources.touch();
  return done;
}

async function restoreOnCluster(server, store, ns, snapshot) {
  const nodes = resources.onlineNodes(await resources.refresh());
  const label = (n) => connectionName(n.connection) + ' · ' + n.node;
  const { 'backup-type': type, 'backup-id': id, 'backup-time': time } = snapshot;
  const origin = [server.name, store, ns, type + '/' + id, fmtDate(time, true)].filter(Boolean).join(' · ');
  async function findBackup(target) {
    const configs = await api.get('/storage', null, { connection: target.connection });
    const matches = (configs || []).filter((c) => c.type === 'pbs' && c.datastore === store
      && String(c.server).toLowerCase() === server.host && Number(c.port || 8007) === server.port
      && (c.namespace || '') === ns && !Number(c.disable)
      && (!c.nodes || String(c.nodes).split(',').includes(target.node)));
    if (!matches.length) throw new Error('Binde zuerst diesen PBS mit demselben Datastore und Namespace auf dem Zielcluster ein. Nutze dafür „Speicher einbinden“.');
    const errors = [];
    for (const cfg of matches) {
      try {
        const path = '/nodes/' + enc(target.node) + '/storage/' + enc(cfg.storage) + '/content';
        const list = await api.get(path, { content: 'backup', vmid: id });
        const backup = list.find((b) => b.format === 'pbs-' + type && String(b.vmid) === String(id)
          && Number(b.ctime) === time && b.volid.startsWith(cfg.storage + ':backup/'));
        if (backup) return backup;
      } catch (e) { errors.push(e.message); }
    }
    throw new Error('Das Backup ist auf dem Zielhost nicht lesbar. Prüfe PBS-Rechte und Namespace. ' + errors.join(' '));
  }
  const choice = await formDialog({
    title: 'Auf einem Cluster wiederherstellen', intro: origin, submitText: 'Backup am Ziel prüfen',
    fields: [{ name: 'node', label: 'Zielcluster und Host', type: 'select', required: true,
      empty: 'Online-Host auswählen', options: nodes.map((n) => [n.node, label(n)]) }],
    onSubmit: async (v) => {
      const target = nodes.find((n) => n.node === v.node);
      return { target, backup: await findBackup(target) };
    },
  });
  if (!choice) return;
  const { target, backup } = choice;
  await restoreBackup(backup, {
    node: target.node,
    source: origin + ' → ' + label(target) + ' · ' + backup.volid.split(':')[0]
      + (backup.encrypted ? ' · Der Entschlüsselungsschlüssel muss am Ziel eingerichtet sein.' : ''),
    checkSource: async () => {
      if ((await findBackup(target)).volid !== backup.volid) throw new Error('Die Speicherzuordnung hat sich geändert. Bitte erneut auswählen.');
    },
  });
}

export default async function pbsPage(ctx) {
  const device = await openDevice(ctx, pbs);
  if (!device) return;
  const server = device.entry;
  const base = `/cloud/pbs/${server.id}`;
  const body = h('div', { class: 'flex-col gap-16' });
  mount(ctx.el, device.header({ refresh: () => ctx.openPage(`/pbs/${enc(server.id)}`) }), body);
  if (!can('appliance', 'Sys.Modify')) { // the token may see backups that the user must not see
    mount(body, card({ title: 'Datastores', body: server.stores.length ? h('div', { class: 'flex flex-wrap' }, server.stores.map((s) => badge(s))) : 'Keine sichtbar' }),
      alertBox('info', 'Sicherungen und Aufgaben zeigt die Appliance nur mit dem Recht Sys.Modify auf „Gesamt“.'));
    return;
  }
  const stores = h('select', { class: 'input', style: { width: 'auto', maxWidth: '100%' }, 'aria-label': 'Datastore', value: server.stores[0] }, server.stores.map((s) => h('option', { value: s }, s)));
  const namespace = h('input', { class: 'input', placeholder: 'Namespace (optional)', 'aria-label': 'Namespace', style: { width: '200px' } });
  const panel = h('div');
  const jobs = createTable({
    rowKey: (t) => `${t.starttime}/${t['worker-type']}/${t['worker-id']}`, empty: 'Keine Aufgaben sichtbar.', footer: false,
    columns: [
      { key: 'worker-type', title: 'Aufgabe', render: (t) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon' }, icon('activity', 16)), cell2(t['worker-type'], t['worker-id'])) },
      { key: 'starttime', title: 'Beginn', render: (t) => fmtDate(t.starttime, true) },
      { key: 'endtime', title: 'Ende', render: (t) => (t.endtime ? fmtDate(t.endtime, true) : null) },
      { key: 'status', title: 'Status', render: (t) => (!t.endtime ? statusEl('Läuft', 'warn', true) : t.status === 'OK' ? statusEl('Erfolgreich', 'ok') : statusEl(t.status || 'Beendet', t.status ? 'err' : '')) },
    ],
  });
  const tasks = () => jobs.load(() => cloud.get(`${base}/tasks`));
  let generation = 0;
  async function load() {
    const run = ++generation;
    const store = stores.value;
    const ns = namespace.value.trim();
    const scope = [server.name, store, ns].filter(Boolean).join(' / ');
    if (!store) { mount(panel, alertBox('info', 'Keine Datastores sichtbar. Prüfe die Rechte des Tokens auf dem Backup Server.')); return; }
    mount(panel, loading());
    async function start(action, snapshot) {
      const gc = action === 'gc';
      const target = snapshot ? scope + ' · ' + snapshot['backup-type'] + '/' + snapshot['backup-id'] + ' · ' + fmtDate(snapshot['backup-time'], true) : scope;
      if (await confirmAction({
        title: gc ? 'Garbage Collection starten?' : 'Integrität prüfen?', confirmText: 'Starten', danger: false, done: 'PBS-Aufgabe gestartet',
        message: gc ? `Ungenutzte Datenblöcke im gesamten Datastore ${server.name} / ${store} bereinigen. Dies betrifft alle Namespaces.` : `Prüfung auf ${target} starten? Dies kann längere Zeit dauern.`,
      }, () => cloud.post(base + '/' + action, { store, ns, snapshot }))) await tasks();
    }
    const [status, snaps] = await Promise.allSettled([cloud.get(base + '/status', { store }), cloud.get(base + '/snapshots', { store, ns })]);
    if (run !== generation || !ctx.alive) return;
    const space = status.value;
    const table = createTable({
      rowKey: (s) => [s['backup-type'], s['backup-id'], s['backup-time']].join('/'),
      search: true, defaultSort: { key: 'backup-time', dir: 'desc' }, empty: 'Keine Sicherungen in diesem Namespace sichtbar.',
      columns: [
        { key: 'backup-id', title: 'Sicherung', sort: true, render: (s) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon' }, icon('archive', 16)), h('span', { class: 'strong' }, s['backup-type'] + '/' + s['backup-id'])) },
        { key: 'backup-time', title: 'Zeitpunkt', sort: true, render: (s) => fmtDate(s['backup-time'], true) },
        { key: 'size', title: 'Größe', render: (s) => s.size ? fmtBytes(s.size) : '–' },
        { key: 'comment', title: 'Notiz' },
        { key: 'verification', title: 'Prüfung', render: ({ verification: v }) => (!v?.state ? statusEl('Ausstehend', '') : v.state === 'ok' ? statusEl('Geprüft', 'ok') : statusEl('Fehlerhaft', 'err')) },
      ],
      rowActions: (s) => [
        btn('Prüfen', { size: 'sm', onClick: () => start('verify', s) }),
        ['vm', 'ct'].includes(s['backup-type']) && /^\d+$/.test(s['backup-id'])
          ? btn('Wiederherstellen', { size: 'sm', icon: 'restart', onClick: () => restoreOnCluster(server, store, ns, s) }) : null,
      ],
    });
    if (snaps.status === 'fulfilled') table.setRows(snaps.value); else table.setError(snaps.reason);
    mount(panel, card({ title: scope, subtitle: space ? fmtBytes(space.used) + ' von ' + fmtBytes(space.total) + ' belegt' : 'Kapazität nicht verfügbar',
      actions: [btn('Alle prüfen', { size: 'sm', onClick: () => start('verify') }),
        btn('Garbage Collection', { size: 'sm', onClick: () => start('gc') })], body: table.el, flush: true }));
  }
  stores.onchange = load;
  namespace.oninput = () => { generation++; mount(panel, alertBox('info', 'Mit „Anzeigen“ den Namespace laden.')); };
  namespace.onkeydown = (e) => { if (e.key === 'Enter') load(); };
  mount(body, h('div', { class: 'flex flex-wrap' }, stores, namespace, btn('Anzeigen', { onClick: load })), panel, card({ title: 'Letzte Aufgaben', flush: true, body: jobs.el }));
  ctx.poll(tasks, 10000);
  await load();
}

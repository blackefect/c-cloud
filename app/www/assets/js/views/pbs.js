import { h, mount, btn, card, formDialog, confirmDialog, toastOk, icon, menuButton, errorBox, pageHeader, createTable, loading, alertBox, emptyState } from '../ui.js';
import { cloud, api, context } from '../api.js';
import { resources } from '../store.js';
import { restoreBackup } from './instance-tabs.js';
import { fmtDate, fmtBytes } from '../util.js';

export async function addPbs(done) {
  const address = await formDialog({
    title: 'Proxmox Backup Server hinzufügen', icon: 'archive', submitText: 'Zertifikat abrufen',
    fields: [
      { name: 'name', label: 'Anzeigename', optional: true, placeholder: 'z. B. Backup Berlin' },
      { name: 'host', label: 'Hostname oder IP-Adresse', required: true, placeholder: 'pbs.example.com', half: true },
      { name: 'port', label: 'Port', type: 'number', min: 1, max: 65535, value: 8007, required: true, half: true },
    ],
    onSubmit: async (v) => {
      const cert = await cloud.post('/cloud/connections/probe', { host: v.host, port: v.port });
      return { ...v, fingerprint: cert.fingerprint };
    },
  });
  if (!address) return;
  const saved = await formDialog({
    title: 'Backup Server verbinden', icon: 'archive', submitText: 'Prüfen und hinzufügen',
    intro: h('div', null, h('strong', null, address.host + ' · Port ' + address.port),
      h('p', null, 'Vergleiche den SHA-256-Fingerabdruck mit dem Zertifikat auf dem PBS.'),
      h('div', { class: 'mono small', style: { overflowWrap: 'anywhere' } }, address.fingerprint)),
    fields: [
      { name: 'token', label: 'PBS-Token-ID', placeholder: 'backup@pbs!cloud', required: true },
      { name: 'secret', label: 'Token-Secret', type: 'password', required: true, autocomplete: 'off',
        help: 'Der Manager speichert den Token für den Zugriff auf die freigegebenen Datastores.' },
    ],
    onSubmit: (v) => cloud.post('/cloud/pbs', { ...address, ...v }),
  });
  if (saved) { toastOk('Backup Server hinzugefügt'); done(); }
}

async function attach(server, connections) {
  const saved = await formDialog({
    title: 'Als Backup-Speicher einbinden', icon: 'archive', submitText: 'Einbinden',
    intro: `Der Manager überträgt den gespeicherten PBS-Token von „${server.name}“ an die gewählte Proxmox-VE-Verbindung. Der Speicher gilt für alle Hosts dieser Verbindung.`,
    fields: [
      { name: 'connection', label: 'Proxmox VE', type: 'select', empty: 'Verbindung wählen', required: true, options: connections.map((c) => [c.id, c.name]) },
      { name: 'storage', label: 'Speicher-ID in Proxmox VE', required: true, placeholder: 'pbs-berlin' },
      { name: 'datastore', label: 'Datastore', type: 'select', required: true, options: server.stores.map((s) => [s, s]) },
      { name: 'namespace', label: 'Namespace', optional: true },
    ],
    onSubmit: (v) => cloud.post(`/cloud/pbs/${server.id}/attach`, v),
  });
  if (saved) { toastOk('Backup-Speicher eingebunden'); resources.refresh().catch(() => {}); }
}

export async function renderPbs(el, connections, modify) {
  const reload = () => renderPbs(el, connections, modify);
  try {
    const servers = await cloud.get('/cloud/pbs');
    const rows = servers.map((s) => {
      const path = '/cloud/pbs/' + s.id;
      const host = s.host.includes(':') ? '[' + s.host + ']' : s.host;
      return h('div', { class: 'inv-row' }, icon('archive', 18),
        h('div', { class: 'grow', style: { overflowWrap: 'anywhere' } },
          h('a', { class: 'strong', href: `https://${host}:${s.port}/`, target: '_blank', rel: 'noopener' }, s.name),
          h('div', { class: 'meta' }, `${host}:${s.port} · Zuletzt geprüft ${fmtDate(s.checked, true)}`),
          h('div', { class: 'meta' }, s.stores.length ? 'Datastores · ' + s.stores.join(', ') : 'Keine Datastores für diesen Token sichtbar')),
        modify ? btn('Verwalten', { size: 'sm', href: '#/pbs?id=' + s.id }) : null,
        modify ? menuButton('Aktionen', [
          { label: 'Verbindung prüfen', icon: 'refresh', onClick: async () => {
            await cloud.post(path + '/refresh'); toastOk('Verbindung erfolgreich'); await reload();
          } },
          { label: 'Als Backup-Speicher einbinden', icon: 'database', disabled: !connections.length || !s.stores.length, onClick: () => attach(s, connections) },
          'sep',
          { label: 'Aus Inventar entfernen', icon: 'trash', danger: true, onClick: async () => {
            if (!await confirmDialog({ title: s.name + ' entfernen?', message: 'Der Manager entfernt den Eintrag und den gespeicherten Token. Bereits eingerichtete VE-Speicher und Backups bleiben erhalten.', danger: true, confirmText: 'Entfernen' })) return;
            await cloud.del(path); await reload();
          } },
        ]) : null);
    });
    mount(el, rows.length ? card({ title: 'Proxmox Backup Server', flush: true, body: h('div', null, rows) }) : null);
  } catch (e) { mount(el, errorBox(e, reload)); }
}

async function restoreOnCluster(server, store, ns, snapshot) {
  const nodes = resources.nodes(await resources.refresh()).filter((n) => n.status === 'online');
  const label = (n) => (context.list.find((c) => c.id === n.connection)?.name || n.connection) + ' · ' + n.node;
  const type = snapshot['backup-type'];
  const id = snapshot['backup-id'];
  const time = snapshot['backup-time'];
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
      if (!target) throw new Error('Kein Zielhost ausgewählt.');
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
  ctx.setTitle('Backup Server');
  const servers = await cloud.get('/cloud/pbs');
  if (!ctx.alive) return;
  const server = servers.find((s) => s.id === ctx.query.get('id')) || servers[0];
  const body = h('div', { class: 'flex-col gap-16' });
  const reload = () => location.reload();
  mount(ctx.el, pageHeader({ title: 'Backup Server', actions: [
    btn('PBS hinzufügen', { icon: 'plus', onClick: () => addPbs(reload) }),
    server ? btn('Speicher einbinden', { icon: 'database', disabled: !server.stores.length || !context.list.length,
      onClick: () => attach(server, context.list) }) : null,
  ].filter(Boolean) }), body);
  if (!server) { mount(body, emptyState({ icon: 'archive', title: 'Noch kein Backup Server verbunden' })); return; }
  const base = '/cloud/pbs/' + server.id;
  const select = (name, options, value) => h('select', { class: 'input', style: { width: 'auto', maxWidth: '100%' }, 'aria-label': name, value },
    options.map(([key, text]) => h('option', { value: key }, text)));
  const picker = select('Backup Server', servers.map((s) => [s.id, s.name + ' · ' + s.host]), server.id);
  picker.onchange = () => { location.hash = '#/pbs?id=' + picker.value; };
  const stores = select('Datastore', server.stores.map((s) => [s, s]), server.stores[0]);
  const namespace = h('input', { class: 'input', placeholder: 'Namespace (optional)', 'aria-label': 'Namespace', style: { width: '200px' } });
  const panel = h('div');
  const jobs = h('div');
  async function tasks() {
    try {
      const list = await cloud.get(base + '/tasks');
      mount(jobs, ...list.map((t) => h('div', { class: 'inv-row' },
        h('span', { class: 'grow' }, [t['worker-type'], t['worker-id']].filter(Boolean).join(' · ')),
        fmtDate(t.starttime, true), h('strong', null, t.status || (t.endtime ? 'Beendet' : 'Läuft')))),
      list.length ? null : 'Keine Aufgaben sichtbar.');
    } catch (e) { mount(jobs, errorBox(e, tasks)); }
  }
  let generation = 0;
  async function load() {
    const run = ++generation;
    const store = stores.value;
    const ns = namespace.value.trim();
    const scope = [server.name, store, ns].filter(Boolean).join(' / ');
    if (!store) { mount(panel, alertBox('info', 'Keine Datastores sichtbar. Prüfe die Token-Rechte und aktualisiere die Verbindung.')); return; }
    mount(panel, loading());
    async function start(action, snapshot) {
      const gc = action === 'gc';
      const target = snapshot ? scope + ' · ' + snapshot['backup-type'] + '/' + snapshot['backup-id'] + ' · ' + fmtDate(snapshot['backup-time'], true) : scope;
      if (!await confirmDialog({ title: gc ? 'Garbage Collection starten?' : 'Integrität prüfen?',
        message: gc ? 'Ungenutzte Datenblöcke im gesamten Datastore ' + server.name + ' / ' + store + ' bereinigen. Dies betrifft alle Namespaces.' : 'Prüfung auf ' + target + ' starten? Dies kann längere Zeit dauern.',
        confirmText: 'Starten' })) return;
      await cloud.post(base + '/' + action, { store, ns, snapshot });
      toastOk('PBS-Aufgabe gestartet');
      await tasks();
    }
    const [status, snaps] = await Promise.allSettled([cloud.get(base + '/status', { store }), cloud.get(base + '/snapshots', { store, ns })]);
    if (run !== generation || !ctx.alive) return;
    const space = status.value;
    const table = createTable({
      rowKey: (s) => [s['backup-type'], s['backup-id'], s['backup-time']].join('/'),
      search: true, defaultSort: { key: 'backup-time', dir: 'desc' }, empty: 'Keine Sicherungen in diesem Namespace sichtbar.',
      columns: [
        { key: 'backup-id', title: 'Sicherung', sort: true, render: (s) => s['backup-type'] + '/' + s['backup-id'] },
        { key: 'backup-time', title: 'Zeitpunkt', sort: true, render: (s) => fmtDate(s['backup-time'], true) },
        { key: 'size', title: 'Größe', render: (s) => s.size ? fmtBytes(s.size) : '–' },
        { key: 'comment', title: 'Notiz' },
        { key: 'verification', title: 'Prüfung', render: (s) => s.verification?.state || 'Ausstehend' },
        { key: 'actions', title: '', render: (s) => h('div', { class: 'row-actions' },
          btn('Prüfen', { size: 'sm', onClick: () => start('verify', s) }),
          ['vm', 'ct'].includes(s['backup-type']) && /^\d+$/.test(s['backup-id'])
            ? btn('Wiederherstellen', { size: 'sm', icon: 'restart', onClick: () => restoreOnCluster(server, store, ns, s) }) : null) },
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
  mount(body, h('div', { class: 'flex wrap gap-12' }, picker, stores, namespace,
    btn('Anzeigen', { kind: 'primary', onClick: load }),
    btn('Verbindung aktualisieren', { icon: 'refresh', onClick: async () => { await cloud.post(base + '/refresh'); location.reload(); } })),
    panel, card({ title: 'Letzte PBS-Aufgaben', body: jobs }));
  ctx.poll(tasks, 10000);
  await load();
}

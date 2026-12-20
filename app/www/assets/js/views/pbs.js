import { h, mount, btn, card, formDialog, confirmDialog, toastOk, icon, menuButton, errorBox } from '../ui.js';
import { cloud } from '../api.js';
import { resources } from '../store.js';
import { fmtDate } from '../util.js';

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

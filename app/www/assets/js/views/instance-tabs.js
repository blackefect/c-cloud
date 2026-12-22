// Instance tabs: snapshots, backups, options

import {
  h, mount, btn, card, cell2, createTable, faint, moreMenu, refreshBtn, formDialog, confirmAction, confirmDialog, toastOk, toast, alertBox, badge, icon, emptyState, switchToggle, tagBadges,
} from '../ui.js';
import { api } from '../api.js';
import { connectionOfNode, resources, trackTask } from '../store.js';
import { buildPropString, enc, fmtBytes, fmtDate, fmtRelative, groupBy, guestName, guestUrl, OS_TYPES, osLabel, parsePropString, sortBy, splitTags, volName } from '../util.js';
import { nextId, removeVolume, storageList, storageOptions } from './common.js';

/* ------------------------------------------------------------------------
   Snapshots
   ------------------------------------------------------------------------ */
export async function snapshotsTab(el, inst) {
  const { type, base } = inst;
  const table = createTable({
    rowKey: (r) => r.name,
    empty: () => emptyState({ icon: 'camera', title: 'Keine Snapshots', text: 'Snapshots halten den Zustand der Instanz fest. Sie können jederzeit dorthin zurückkehren.', action: btn('Snapshot erstellen', { kind: 'primary', icon: 'camera', onClick: create }) }),
    columns: [
      {
        key: 'name', title: 'Name',
        render: (r) => h('div', { class: 'cell-flex', style: { paddingLeft: `${r.depth * 20}px` } },
          r.depth ? faint('└') : null,
          h('span', { class: 'cell-icon' }, icon('camera', 14)),
          cell2(r.name, r.parent && `Basis: ${r.parent}`)),
      },
      { key: 'snaptime', title: 'Erstellt', render: (r) => (r.snaptime ? h('span', { title: fmtDate(r.snaptime) }, fmtRelative(r.snaptime)) : '–') },
      type === 'qemu' ? { key: 'vmstate', title: 'RAM', render: (r) => (r.vmstate ? badge('mit RAM', 'primary') : faint('nein')) } : null,
      { key: 'description', title: 'Beschreibung', render: (r) => (r.description ? h('span', { class: 'notes' }, r.description.trim()) : faint()) },
    ],
    rowActions: (r) => [
      btn('Zurücksetzen', { size: 'sm', icon: 'restart', onClick: () => rollback(r) }),
      moreMenu([
        { label: 'Beschreibung bearbeiten', icon: 'edit', onClick: () => editDesc(r) },
        'sep',
        { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(r) },
      ], 'Weitere'),
    ],
  });

  const load = () => table.load(async () => {
    const snaps = ((await api.get(`${base}/snapshot`)) || []).filter((s) => s.name !== 'current');
    const byParent = groupBy(sortBy(snaps, (s) => s.snaptime || 0), (s) => (snaps.some((x) => x.name === s.parent) ? s.parent : ''));
    const tree = (parent, depth) => (byParent.get(parent) || []).flatMap((s) => [{ ...s, depth }, ...tree(s.name, depth + 1)]);
    return tree('', 0);
  });

  async function create() {
    const running = inst.status.status === 'running';
    const r = await formDialog({
      title: 'Snapshot erstellen', icon: 'camera', submitText: 'Snapshot erstellen',
      fields: [
        { name: 'snapname', label: 'Name', required: true, value: `snap-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`, pattern: /^[a-zA-Z][a-zA-Z0-9_-]{1,39}$/, patternMsg: 'Beginnt mit einem Buchstaben, 2–40 Zeichen: Buchstaben, Ziffern, _ und -' },
        { name: 'description', label: 'Beschreibung', type: 'textarea', optional: true, rows: 3 },
        type === 'qemu' && running ? { name: 'vmstate', type: 'checkbox', label: 'Arbeitsspeicher (RAM) einbeziehen', value: false, help: 'Ermöglicht die Rückkehr in den laufenden Zustand, benötigt aber mehr Zeit und Speicherplatz.' } : null,
      ],
      onSubmit: (v) => api.post(`${base}/snapshot`, { snapname: v.snapname, description: v.description || undefined, vmstate: v.vmstate || undefined }),
    });
    if (r) { await trackTask(r, { title: 'Snapshot erstellen' }); load(); }
  }

  async function rollback(s) {
    if (!await confirmAction({
      title: `Auf „${s.name}“ zurücksetzen?`, confirmText: 'Zurücksetzen',
      message: 'Die Instanz wird auf den Zustand dieses Snapshots zurückgesetzt. Alle Änderungen seit dem Snapshot gehen verloren. Eine laufende Instanz wird dabei gestoppt.',
    }, async () => trackTask(await api.post(`${base}/snapshot/${enc(s.name)}/rollback`), { title: `Rollback auf ${s.name}` }))) return;
    await inst.refresh().catch(() => {});
    load();
  }

  async function editDesc(s) {
    if (await formDialog({
      title: `Snapshot „${s.name}“`, done: 'Beschreibung gespeichert',
      fields: [{ name: 'description', label: 'Beschreibung', type: 'textarea', rows: 4, value: s.description }],
      onSubmit: (v) => api.put(`${base}/snapshot/${enc(s.name)}/config`, v),
    })) load();
  }

  async function remove(s) {
    if (await confirmAction({ title: `Snapshot „${s.name}“ löschen?`, message: 'Der Snapshot wird dauerhaft entfernt. Der aktuelle Zustand der Instanz bleibt unverändert.' },
      async () => trackTask(await api.del(`${base}/snapshot/${enc(s.name)}`), { title: `Snapshot ${s.name} löschen` }))) load();
  }

  mount(el, card({
    title: 'Snapshots',
    subtitle: 'Zeitpunkte, zu denen die Instanz zurückgesetzt werden kann',
    actions: [refreshBtn(load), btn('Snapshot erstellen', { kind: 'primary', icon: 'camera', size: 'sm', onClick: create })],
    body: table.el, flush: true,
  }));
  await load();
}

/* ------------------------------------------------------------------------
   Backups
   ------------------------------------------------------------------------ */
export const BACKUP_MODES = [['snapshot', 'Snapshot (ohne Unterbrechung)'], ['suspend', 'Suspend (kurze Pause)'], ['stop', 'Stop (Instanz wird gestoppt)']];
export const COMPRESSION = [['zstd', 'ZSTD (schnell & gut)'], ['gzip', 'GZIP'], ['lzo', 'LZO'], ['0', 'Keine']];

/** Fields of the dialogs for a manual backup; `extra` is for the storage field. */
export const backupFields = (extra) => [
  { name: 'storage', label: 'Ziel-Speicher', type: 'select', required: true, ...extra },
  { name: 'mode', label: 'Modus', type: 'select', options: BACKUP_MODES, half: true },
  { name: 'compress', label: 'Komprimierung', type: 'select', options: COMPRESSION, half: true, help: 'Wird bei Proxmox Backup Server ignoriert.' },
  { name: 'notes', label: 'Notiz', value: '{{guestname}}', optional: true, help: 'Platzhalter: {{guestname}}, {{node}}, {{vmid}}, {{cluster}}' },
  { name: 'protected', type: 'checkbox', label: 'Backup schützen (wird nicht automatisch bereinigt)' },
];
export const startBackup = (node, guests, v) => api.post(`/nodes/${enc(node)}/vzdump`, {
  vmid: guests.map((g) => g.vmid).join(','), storage: v.storage, mode: v.mode, compress: v.compress, 'notes-template': v.notes || undefined, protected: v.protected || undefined, remove: 0,
});
export const backupStarted = () => toast({ kind: 'info', title: 'Backup gestartet', text: 'Der Fortschritt wird unter „Aufgaben“ angezeigt.' });

const isCt = (b) => b.subtype === 'lxc' || /vzdump-lxc|pbs-ct|\/ct\//.test(`${b.volid} ${b.format}`);
const volUrl = (b) => `/nodes/${enc(b.node)}/storage/${enc(b.storage)}/content/${enc(b.volid)}`;

/** Restores a backup on `node`: as new instance or – with `existing` – over the guest it was made of. */
export async function restoreBackup(b, { node = b.node, existing, source, checkSource } = {}) {
  const lxc = isCt(b);
  const r = await formDialog({
    title: existing ? 'Backup wiederherstellen' : 'Als neue Instanz wiederherstellen',
    icon: 'archive', danger: existing, submitText: existing ? 'Überschreiben & wiederherstellen' : 'Wiederherstellen',
    intro: existing
      ? alertBox('warning', `Die bestehende Instanz ${b.vmid} wird vollständig durch den Stand vom ${fmtDate(b.ctime)} ersetzt. Alle aktuellen Daten gehen verloren.`)
      : source || `Backup vom ${fmtDate(b.ctime)} (${volName(b.volid)})`,
    fields: [
      { name: 'vmid', label: 'ID der Instanz', type: 'number', required: true, min: 100, value: existing ? b.vmid : await nextId(node), readonly: existing, half: true },
      { name: 'storage', label: 'Ziel-Speicher', type: 'select', required: !!source, empty: source ? 'Ziel-Speicher wählen' : 'Wie im Backup', options: () => storageOptions(node, lxc ? 'rootdir' : 'images'), half: true },
      { name: 'unique', type: 'checkbox', label: 'Eindeutige Merkmale neu erzeugen (MAC-Adressen)', value: !existing },
      { name: 'start', type: 'checkbox', label: 'Nach der Wiederherstellung starten' },
      existing ? { name: 'confirm', type: 'checkbox', label: 'Ich habe verstanden, dass die bestehende Instanz überschrieben wird', validate: (v) => (v ? null : 'Bitte bestätigen') } : null,
    ],
    onSubmit: async (v) => {
      if (checkSource) {
        await api.get('/cluster/nextid', { node, vmid: v.vmid });
        await checkSource();
      }
      const p = { vmid: v.vmid, storage: v.storage || undefined, unique: v.unique || undefined, start: v.start || undefined, force: existing || undefined };
      return api.post(`/nodes/${enc(node)}/${lxc ? 'lxc' : 'qemu'}`, lxc ? { ...p, ostemplate: b.volid, restore: 1 } : { ...p, archive: b.volid });
    },
  });
  if (!r) return;
  toast({ kind: 'info', title: 'Wiederherstellung gestartet' });
  await trackTask(r, { title: 'Backup wiederherstellen' });
}

export async function listBackups(node, vmid) {
  const storages = await storageList(node, 'backup');
  const all = await Promise.all(storages.map((s) => api.get(`/nodes/${enc(node)}/storage/${enc(s.storage)}/content`, vmid ? { content: 'backup', vmid } : { content: 'backup' })
    .then((list) => (list || []).map((b) => ({ ...b, storage: s.storage, shared: Number(s.shared), node })))
    .catch(() => [])));
  return sortBy(all.flat(), (b) => -(b.ctime || 0));
}

/**
 * Columns and row buttons for a list of backups. `guest` is the instance whose backups are shown;
 * without it there is a column with the instance of each backup.
 */
export function backupTable({ guest, onChange }) {
  // the instance of a backup may have moved to another host of the cluster
  const guestOf = (b) => guest || resources.guest(b.vmid, { connection: connectionOfNode(b.node) });
  const label = (b) => b.notes?.split('\n')[0] || `ID ${b.vmid}`;
  const then = (fn) => async () => { if (await fn() !== false) onChange(); };
  const restore = async (b) => {
    const g = guestOf(b);
    // over the instance: only where the backup is readable on its host
    let existing = !!g && (g.node === b.node || !!b.shared);
    if (existing && !guest) {
      const choice = await confirmDialog({
        title: 'Wiederherstellung',
        message: 'Die Instanz dieses Backups existiert noch. Soll sie überschrieben oder das Backup als neue Instanz wiederhergestellt werden?',
        confirmText: 'Weiter', checks: [{ name: 'overwrite', label: 'Bestehende Instanz überschreiben (sonst: als neue Instanz)', checked: false }],
      });
      if (!choice) return false;
      existing = choice.overwrite;
    }
    return restoreBackup(b, existing ? { node: g.node, existing } : {});
  };
  const editNotes = (b) => formDialog({
    title: 'Backup-Notiz', done: 'Notiz gespeichert',
    fields: [{ name: 'notes', label: 'Notiz', type: 'textarea', rows: 3, value: b.notes }],
    onSubmit: (v) => api.put(volUrl(b), v),
  });
  const protect = async (b) => {
    await api.put(volUrl(b), { protected: !b.protected });
    toastOk(b.protected ? 'Schutz aufgehoben' : 'Backup geschützt');
  };
  const remove = async (b) => {
    if (!await confirmDialog({ title: 'Backup löschen?', message: `Das Backup „${volName(b.volid)}“ vom ${fmtDate(b.ctime)} wird dauerhaft gelöscht.`, confirmText: 'Löschen', danger: true })) return false;
    if (await removeVolume(b.node, b)) toastOk('Backup gelöscht');
    return true;
  };
  return {
    rowKey: (b) => b.volid, defaultSort: { key: 'ctime', dir: 'desc' },
    columns: [
      { key: 'ctime', title: 'Datum', sort: true, render: (b) => cell2(fmtDate(b.ctime), fmtRelative(b.ctime)) },
      guest ? null : {
        key: 'vmid', title: 'Instanz', sort: (b) => Number(b.vmid), search: (b) => `${b.vmid} ${label(b)}`,
        render: (b) => {
          const g = guestOf(b);
          return cell2(g ? guestName(g) : label(b), `${isCt(b) ? 'Container' : 'VM'} ${b.vmid}${g ? '' : ' · gelöscht'}`, g && guestUrl(g, 'backups'));
        },
      },
      { key: 'storage', title: 'Speicher', sort: true },
      { key: 'size', title: 'Größe', align: 'right', sort: true, render: (b) => fmtBytes(b.size) },
      { key: 'notes', title: 'Notiz', render: (b) => (b.notes ? h('span', { class: 'ellipsis', style: { maxWidth: '260px', display: 'inline-block' }, title: b.notes }, b.notes) : faint()) },
      {
        key: 'flags', title: 'Status',
        render: (b) => h('span', { class: 'tags' },
          b.protected ? badge('geschützt', 'primary') : null,
          b.verification ? (b.verification.state === 'ok' ? badge('verifiziert', 'success') : badge('Verifikation fehlgeschlagen', 'danger')) : null,
          b.encrypted ? badge('verschlüsselt') : null),
      },
    ],
    rowActions: (b) => [
      btn('Wiederherstellen', { size: 'sm', icon: 'restart', onClick: then(() => restore(b)) }),
      moreMenu([
        guest ? { label: 'Als neue Instanz wiederherstellen', icon: 'copy', onClick: then(() => restoreBackup(b)) } : null,
        { label: 'Notiz bearbeiten', icon: 'edit', onClick: then(() => editNotes(b)) },
        { label: b.protected ? 'Schutz aufheben' : 'Schützen', icon: b.protected ? 'unlock' : 'lock', onClick: then(() => protect(b)) },
        'sep',
        { label: 'Löschen', icon: 'trash', danger: true, disabled: b.protected, onClick: then(() => remove(b)) },
      ], 'Weitere'),
    ],
  };
}

export async function backupsTab(el, inst) {
  const { node, vmid } = inst;
  const table = createTable({
    ...backupTable({ guest: inst.g(), onChange: () => load() }),
    empty: () => emptyState({ icon: 'archive', title: 'Noch keine Backups', text: 'Sichern Sie die Instanz jetzt oder richten Sie einen regelmäßigen Backup-Job ein.', action: btn('Jetzt sichern', { kind: 'primary', icon: 'archive', onClick: doBackup }) }),
  });
  const load = () => table.load(() => listBackups(node, vmid));
  async function doBackup() {
    const r = await formDialog({
      title: `${guestName(inst.g())} jetzt sichern`, icon: 'archive', submitText: 'Backup starten',
      fields: backupFields({ options: () => storageOptions(node, 'backup') }),
      onSubmit: (v) => startBackup(node, [inst], v),
    });
    if (!r) return;
    backupStarted();
    await trackTask(r, { title: `Backup ${guestName(inst.g())}` });
    load();
  }
  mount(el, card({
    title: 'Backups',
    subtitle: 'Sicherungen dieser Instanz auf allen Backup-Speichern',
    actions: [
      refreshBtn(load),
      btn('Backup-Jobs', { size: 'sm', icon: 'clock', href: '#/backups?tab=jobs' }),
      btn('Jetzt sichern', { kind: 'primary', icon: 'archive', size: 'sm', onClick: doBackup }),
    ],
    body: table.el, flush: true,
  }));
  await load();
}

/* ------------------------------------------------------------------------
   Options
   ------------------------------------------------------------------------ */
const NAME_RE = /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/;

export function optionsTab(el, inst) {
  const { type, base } = inst;
  const body = h('div');

  /** Changes one option (empty: deletes it). The page is drawn again by `inst.refresh()`. */
  const put = async (key, value) => {
    await api.put(`${base}/config`, value === '' || value === undefined ? { delete: key } : { [key]: value });
    await inst.refresh();
  };
  /** Dialog for the option `key`; `toValue` turns the form values into the value of the option. */
  const edit = (key, title, fields, toValue = (v) => v[key], opts = {}) => btn('Bearbeiten', {
    size: 'sm', icon: 'edit', onClick: () => formDialog({ title, fields: typeof fields === 'function' ? fields() : fields, onSubmit: (v) => put(key, toValue(v)), done: `${title} gespeichert`, ...opts }),
  });

  const editName = (key, label) => edit(key, label, [{ name: key, label, required: true, value: inst.config[key], pattern: NAME_RE, patternMsg: 'Nur Buchstaben, Ziffern, Punkt und Bindestrich (DNS-Name)' }]);

  const editTags = () => edit('tags', 'Tags', [{
    name: 'tags', label: 'Tags', optional: true, value: splitTags(inst.config.tags).join(', '), help: 'Mehrere Tags durch Komma trennen. Erlaubt: Buchstaben, Ziffern, - _ . +',
    validate: (v) => (splitTags(v).every((t) => /^[a-z0-9_][a-z0-9_\-+.]*$/i.test(t)) ? null : 'Ungültiges Zeichen in einem Tag'),
  }], (v) => splitTags(v.tags).join(';'));

  const editStartup = (s) => edit('startup', 'Start- und Stopp-Reihenfolge', [
    { name: 'order', label: 'Reihenfolge', type: 'number', min: 0, optional: true, value: s.order, half: true, help: 'Kleinere Werte starten zuerst' },
    { name: 'up', label: 'Verzögerung nach Start', type: 'number', min: 0, suffix: 's', optional: true, value: s.up, half: true },
    { name: 'down', label: 'Timeout beim Herunterfahren', type: 'number', min: 0, suffix: 's', optional: true, value: s.down, half: true },
  ], (v) => buildPropString(v), { intro: 'Legt fest, in welcher Reihenfolge Instanzen mit „Autostart“ beim Hochfahren des Hosts gestartet werden.' });

  const editOsType = () => edit('ostype', 'Betriebssystem-Typ', [{ name: 'ostype', label: 'Gastbetriebssystem', type: 'select', options: OS_TYPES, value: inst.config.ostype || 'other', help: 'Beeinflusst Optimierungen von QEMU für das Gastsystem.' }]);

  const bootOrder = () => (parsePropString(inst.config.boot, 'legacy').order || '').split(';').filter(Boolean);
  const editBoot = () => {
    const c = inst.config;
    let order; let enabled;
    const list = h('div', { class: 'picker-list' });
    const swap = (i, k) => { [order[i], order[k]] = [order[k], order[i]]; renderList(); };
    const renderList = () => mount(list, order.map((d, i) => {
      const props = parsePropString(c[d], 'file');
      const desc = d.startsWith('net') ? `Netzwerk (PXE) · ${props.bridge ? `bridge=${props.bridge}` : ''}` : props.media === 'cdrom' ? `CD/DVD · ${props.file === 'none' ? 'leer' : volName(props.file)}` : `Disk · ${props.file}`;
      return h('div', { class: 'picker-item' },
        h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: enabled.has(d), onchange: (e) => enabled[e.target.checked ? 'add' : 'delete'](d) }), h('span', { class: 'strong mono' }, d)),
        h('div', { class: 'pi-main' }, h('div', { class: 'pi-sub' }, desc)),
        btn('Nach oben', { iconOnly: true, icon: 'arrowUp', size: 'xs', kind: 'ghost', disabled: i === 0, onClick: () => swap(i, i - 1) }),
        btn('Nach unten', { iconOnly: true, icon: 'arrowDown', size: 'xs', kind: 'ghost', disabled: i === order.length - 1, onClick: () => swap(i, i + 1) }));
    }));
    return edit('boot', 'Bootreihenfolge', () => {
      const devices = Object.keys(c).filter((k) => /^(ide|sata|scsi|virtio|net)\d+$/.test(k) && !String(c[k]).includes('cloudinit'));
      const current = bootOrder().filter((d) => devices.includes(d));
      order = [...current, ...devices.filter((d) => !current.includes(d))];
      enabled = new Set(current);
      renderList();
      return [{ type: 'info', content: h('div', null, h('p', { class: 'muted' }, 'Aktivierte Geräte werden in dieser Reihenfolge zum Booten versucht.'), list) }];
    }, () => { const on = order.filter((d) => enabled.has(d)); return on.length ? `order=${on.join(';')}` : ''; });
  };

  const editFeatures = (f) => {
    const privileged = !inst.config.unprivileged;
    const mounts = String(f.mount || '');
    return edit('features', 'Container-Features', [
      { name: 'nesting', type: 'checkbox', label: 'Nesting (z. B. für Docker, systemd)', value: f.nesting },
      privileged ? null : { name: 'keyctl', type: 'checkbox', label: 'keyctl (für Docker in unprivilegierten Containern)', value: f.keyctl },
      { name: 'fuse', type: 'checkbox', label: 'FUSE erlauben', value: f.fuse },
      privileged ? { name: 'nfs', type: 'checkbox', label: 'NFS-Mounts erlauben', value: mounts.includes('nfs') } : null,
      privileged ? { name: 'cifs', type: 'checkbox', label: 'CIFS/SMB-Mounts erlauben', value: mounts.includes('cifs') } : null,
    ], ({ nfs, cifs, ...v }) => {
      const flags = Object.fromEntries(Object.entries(v).map(([k, on]) => [k, on ? 1 : undefined]));
      return buildPropString({ ...f, ...flags, mount: privileged ? [nfs && 'nfs', cifs && 'cifs'].filter(Boolean).join(';') : f.mount });
    });
  };

  const isOn = (v) => v === '1' || v === 1;
  const toggle = (key, { byDefault = false, prop } = {}) => {
    const raw = inst.config[key];
    const props = prop && parsePropString(raw, prop);
    return switchToggle(raw === undefined ? byDefault : isOn(prop ? props[prop] : raw), async (on) => {
      await put(key, prop ? buildPropString({ ...props, [prop]: on ? 1 : 0 }, prop) : on);
      toastOk('Gespeichert');
    });
  };

  const row = (label, value, action, help) => h('tr', null,
    h('td', { style: { width: '260px' } }, h('div', { class: 'strong' }, label), help ? h('div', { class: 'cell-sub' }, help) : null),
    h('td', null, value || faint()),
    h('td', { class: 'col-actions' }, action));

  function render() {
    const c = inst.config;
    const startup = parsePropString(c.startup);
    const f = parsePropString(c.features);
    const common = [
      row('Tags', tagBadges(c.tags), editTags()),
      row('Beim Host-Start starten', null, toggle('onboot'), 'Instanz automatisch starten, wenn der Host hochfährt'),
      row('Start-/Stopp-Reihenfolge', c.startup ? `Reihenfolge ${startup.order ?? 'beliebig'}${startup.up ? ` · ${startup.up}s Verzögerung` : ''}${startup.down ? ` · ${startup.down}s Timeout` : ''}` : 'Standard', editStartup(startup)),
      row('Löschschutz', null, toggle('protection'), 'Verhindert das Löschen der Instanz und ihrer Disks'),
    ];
    const rows = type === 'qemu' ? [
      row('Name', c.name, editName('name', 'Name')),
      ...common,
      row('Betriebssystem', osLabel(c.ostype), editOsType()),
      row('Bootreihenfolge', bootOrder().join(' → ') || 'Standard', editBoot()),
      row('QEMU Guest Agent', null, toggle('agent', { prop: 'enabled' }), 'Ermöglicht IP-Anzeige, sauberes Herunterfahren und konsistente Backups (Agent muss im Gast installiert sein)'),
      row('KVM-Hardwarevirtualisierung', null, toggle('kvm', { byDefault: true })),
      row('Echtzeituhr in Lokalzeit', null, toggle('localtime'), 'Empfohlen für Windows-Gäste'),
      row('Tablet-Zeiger', null, toggle('tablet', { byDefault: true }), 'Verbessert die Mauszeiger-Synchronisation in der Konsole'),
    ] : [
      row('Hostname', c.hostname, editName('hostname', 'Hostname')),
      ...common,
      row('Betriebssystem', c.ostype),
      row('Typ', c.unprivileged ? 'Unprivilegiert' : 'Privilegiert', null, 'Kann nach dem Erstellen nicht geändert werden'),
      row('Features', Object.keys(f).length ? tagBadges(Object.entries(f).map(([k, v]) => (isOn(v) ? k : `${k}=${v}`))) : 'Keine', editFeatures(f)),
      row('Konsolenmodus', c.cmode || 'tty', edit('cmode', 'Konsolenmodus', [{ name: 'cmode', label: 'Modus', type: 'select', value: c.cmode || 'tty', options: [['tty', 'tty (Standard)'], 'console', ['shell', 'shell (direkt in eine Shell)']] }])),
    ];
    mount(body, h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('tbody', null, rows))));
  }

  mount(el, card({ title: 'Optionen', body, flush: true }));
  render();
  return { onConfig: render };
}

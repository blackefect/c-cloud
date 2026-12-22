// Instance tabs: snapshots, backups, options

import { h, mount, btn, card, createTable, menuButton, formDialog, confirmDialog, toastOk, toast, alertBox, badge, icon, emptyState, switchToggle } from '../ui.js';
import { api } from '../api.js';
import { trackTask, resources } from '../store.js';
import { fmtBytes, fmtDate, fmtRelative, parsePropString, buildPropString, splitTags, OS_TYPES, osLabel, volName, guestName } from '../util.js';
import { storageList, storageOptions } from './common.js';
import { guestBase } from './guest-actions.js';

const enc = encodeURIComponent;

/* ------------------------------------------------------------------------
   Snapshots
   ------------------------------------------------------------------------ */
export async function snapshotsTab(el, inst) {
  const { type, base } = inst;
  const table = createTable({
    rowKey: (r) => r.name,
    footer: true,
    empty: () => emptyState({ icon: 'camera', title: 'Keine Snapshots', text: 'Snapshots halten den Zustand der Instanz fest. Sie können jederzeit dorthin zurückkehren.', action: btn('Snapshot erstellen', { kind: 'primary', icon: 'camera', onClick: create }) }),
    columns: [
      {
        key: 'name', title: 'Name',
        render: (r) => h('div', { class: 'cell-flex', style: { paddingLeft: `${r.depth * 20}px` } },
          r.depth ? h('span', { class: 'faint' }, '└') : null,
          h('span', { class: 'cell-icon' }, icon('camera', 14)),
          h('div', null, h('div', { class: 'cell-main' }, r.name), r.parent ? h('div', { class: 'cell-sub' }, `Basis: ${r.parent}`) : null)),
      },
      { key: 'snaptime', title: 'Erstellt', render: (r) => (r.snaptime ? h('span', { title: fmtDate(r.snaptime) }, fmtRelative(r.snaptime)) : '–') },
      type === 'qemu' ? { key: 'vmstate', title: 'RAM', render: (r) => (r.vmstate ? badge('mit RAM', 'primary') : h('span', { class: 'faint' }, 'nein')) } : null,
      { key: 'description', title: 'Beschreibung', render: (r) => (r.description ? h('span', { class: 'notes' }, String(r.description).trim()) : h('span', { class: 'faint' }, '–')) },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (r) => h('div', { class: 'row-actions' },
          btn('Zurücksetzen', { size: 'sm', icon: 'restart', onClick: () => rollback(r) }),
          menuButton('Weitere', [
            { label: 'Beschreibung bearbeiten', icon: 'edit', onClick: () => editDesc(r) },
            'sep',
            { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(r) },
          ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' })),
      },
    ].filter(Boolean),
  });

  async function load() {
    const list = (await api.get(`${base}/snapshot`)) || [];
    const snaps = list.filter((s) => s.name !== 'current');
    const byParent = new Map();
    for (const s of snaps) {
      const p = s.parent && snaps.some((x) => x.name === s.parent) ? s.parent : '';
      if (!byParent.has(p)) byParent.set(p, []);
      byParent.get(p).push(s);
    }
    const out = [];
    const walk = (p, depth) => {
      for (const s of (byParent.get(p) || []).sort((a, b) => (a.snaptime || 0) - (b.snaptime || 0))) {
        out.push({ ...s, depth });
        walk(s.name, depth + 1);
      }
    };
    walk('', 0);
    table.setRows(out);
  }

  async function create() {
    const running = inst.status.status === 'running';
    const r = await formDialog({
      title: 'Snapshot erstellen', icon: 'camera', submitText: 'Snapshot erstellen',
      fields: [
        { name: 'snapname', label: 'Name', required: true, value: `snap-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`, pattern: /^[a-zA-Z][a-zA-Z0-9_-]{1,39}$/, patternMsg: 'Beginnt mit einem Buchstaben, 2–40 Zeichen: Buchstaben, Ziffern, _ und -' },
        { name: 'description', label: 'Beschreibung', type: 'textarea', optional: true, rows: 3 },
        type === 'qemu' && running ? { name: 'vmstate', type: 'checkbox', label: 'Arbeitsspeicher (RAM) einbeziehen', value: false, help: 'Ermöglicht die Rückkehr in den laufenden Zustand, benötigt aber mehr Zeit und Speicherplatz.' } : null,
      ].filter(Boolean),
      onSubmit: (v) => api.post(`${base}/snapshot`, { snapname: v.snapname, description: v.description || undefined, vmstate: v.vmstate ? 1 : undefined }),
    });
    if (r) { await trackTask(r, { title: 'Snapshot erstellen' }).catch(() => {}); load(); }
  }

  async function rollback(s) {
    const ok = await confirmDialog({
      title: `Auf „${s.name}“ zurücksetzen?`, danger: true, confirmText: 'Zurücksetzen',
      message: 'Die Instanz wird auf den Zustand dieses Snapshots zurückgesetzt. Alle Änderungen seit dem Snapshot gehen verloren. Eine laufende Instanz wird dabei gestoppt.',
    });
    if (!ok) return;
    const upid = await api.post(`${base}/snapshot/${enc(s.name)}/rollback`);
    await trackTask(upid, { title: `Rollback auf ${s.name}` }).catch(() => {});
    await inst.refresh().catch(() => {});
    load();
  }

  async function editDesc(s) {
    const r = await formDialog({
      title: `Snapshot „${s.name}“`,
      fields: [{ name: 'description', label: 'Beschreibung', type: 'textarea', rows: 4, value: s.description || '' }],
      onSubmit: (v) => api.put(`${base}/snapshot/${enc(s.name)}/config`, { description: v.description }),
    });
    if (r) { toastOk('Beschreibung gespeichert'); load(); }
  }

  async function remove(s) {
    const ok = await confirmDialog({ title: `Snapshot „${s.name}“ löschen?`, message: 'Der Snapshot wird dauerhaft entfernt. Der aktuelle Zustand der Instanz bleibt unverändert.', confirmText: 'Löschen', danger: true });
    if (!ok) return;
    const upid = await api.del(`${base}/snapshot/${enc(s.name)}`);
    await trackTask(upid, { title: `Snapshot ${s.name} löschen` }).catch(() => {});
    load();
  }

  mount(el, card({
    title: 'Snapshots',
    subtitle: 'Zeitpunkte, zu denen die Instanz zurückgesetzt werden kann',
    actions: [btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load }), btn('Snapshot erstellen', { kind: 'primary', icon: 'camera', size: 'sm', onClick: create })],
    body: table.el, flush: true,
  }));
  await load().catch((e) => table.setError(e));
  return {};
}

/* ------------------------------------------------------------------------
   Backups
   ------------------------------------------------------------------------ */
export async function backupNow(g, { node } = {}) {
  const n = node || g.node;
  const r = await formDialog({
    title: `${guestName(g)} jetzt sichern`, icon: 'archive', submitText: 'Backup starten',
    fields: [
      { name: 'storage', label: 'Ziel-Speicher', type: 'select', required: true, options: () => storageOptions(n, 'backup') },
      { name: 'mode', label: 'Modus', type: 'select', value: 'snapshot', options: [['snapshot', 'Snapshot (ohne Unterbrechung)'], ['suspend', 'Suspend (kurze Pause)'], ['stop', 'Stop (Instanz wird gestoppt)']], half: true },
      { name: 'compress', label: 'Komprimierung', type: 'select', value: 'zstd', options: [['zstd', 'ZSTD (schnell & gut)'], ['gzip', 'GZIP'], ['lzo', 'LZO'], ['0', 'Keine']], half: true, help: 'Wird bei Proxmox Backup Server ignoriert.' },
      { name: 'notes', label: 'Notiz', value: '{{guestname}}', optional: true, help: 'Platzhalter: {{guestname}}, {{node}}, {{vmid}}, {{cluster}}' },
      { name: 'protected', type: 'checkbox', label: 'Backup schützen (wird nicht automatisch bereinigt)', value: false },
    ],
    onSubmit: (v) => api.post(`/nodes/${enc(n)}/vzdump`, {
      vmid: g.vmid, storage: v.storage, mode: v.mode, compress: v.compress, 'notes-template': v.notes || undefined,
      protected: v.protected ? 1 : undefined, remove: 0,
    }),
  });
  if (r) {
    toast({ kind: 'info', title: 'Backup gestartet', text: 'Der Fortschritt wird unter „Aufgaben“ angezeigt.' });
    return trackTask(r, { title: `Backup ${guestName(g)}` }).catch(() => null);
  }
  return null;
}

export async function restoreBackup(b, { targetVmid, node, existing, source, checkSource } = {}) {
  const isLxc = b.subtype === 'lxc' || /vzdump-lxc|pbs-ct|\/ct\//.test(`${b.volid} ${b.format}`);
  const n = node;
  const overwrite = !!existing;
  const nextid = overwrite ? targetVmid : await api.get('/cluster/nextid', { node: n });
  const r = await formDialog({
    title: overwrite ? 'Backup wiederherstellen' : 'Als neue Instanz wiederherstellen',
    icon: 'archive', danger: overwrite, submitText: overwrite ? 'Überschreiben & wiederherstellen' : 'Wiederherstellen',
    intro: overwrite
      ? alertBox('warning', `Die bestehende Instanz ${targetVmid} wird vollständig durch den Stand vom ${fmtDate(b.ctime)} ersetzt. Alle aktuellen Daten gehen verloren.`)
      : source || `Backup vom ${fmtDate(b.ctime)} (${volName(b.volid)})`,
    fields: [
      { name: 'vmid', label: 'ID der Instanz', type: 'number', required: true, min: 100, value: nextid, readonly: overwrite, half: true },
      { name: 'storage', label: 'Ziel-Speicher', type: 'select', required: !!source, empty: source ? 'Ziel-Speicher wählen' : 'Wie im Backup', options: () => storageOptions(n, isLxc ? 'rootdir' : 'images'), half: true },
      { name: 'unique', type: 'checkbox', label: 'Eindeutige Merkmale neu erzeugen (MAC-Adressen)', value: !overwrite },
      { name: 'start', type: 'checkbox', label: 'Nach der Wiederherstellung starten', value: false },
      overwrite ? { name: 'confirm', type: 'checkbox', label: 'Ich habe verstanden, dass die bestehende Instanz überschrieben wird', value: false, validate: (v) => (v ? null : 'Bitte bestätigen'), required: true } : null,
    ].filter(Boolean),
    onSubmit: async (v) => {
      if (checkSource) {
        await api.get('/cluster/nextid', { node: n, vmid: v.vmid });
        await checkSource();
      }
      if (overwrite && !v.confirm) throw new Error('Bitte bestätigen Sie das Überschreiben.');
      const p = { vmid: v.vmid, storage: v.storage || undefined, unique: v.unique ? 1 : undefined, start: v.start ? 1 : undefined, force: overwrite ? 1 : undefined };
      if (isLxc) return api.post(`/nodes/${enc(n)}/lxc`, { ...p, ostemplate: b.volid, restore: 1 });
      return api.post(`/nodes/${enc(n)}/qemu`, { ...p, archive: b.volid });
    },
  });
  if (r) {
    toast({ kind: 'info', title: 'Wiederherstellung gestartet' });
    return trackTask(r, { title: 'Backup wiederherstellen' }).catch(() => null);
  }
  return null;
}

export async function deleteBackup(b, node) {
  if (b.protected) { toast({ kind: 'warning', title: 'Backup ist geschützt', text: 'Bitte zuerst den Schutz aufheben.' }); return false; }
  const ok = await confirmDialog({ title: 'Backup löschen?', message: `Das Backup „${volName(b.volid)}“ vom ${fmtDate(b.ctime)} wird dauerhaft gelöscht.`, confirmText: 'Löschen', danger: true });
  if (!ok) return false;
  const r = await api.del(`/nodes/${enc(node)}/storage/${enc(b.storage)}/content/${enc(b.volid)}`);
  if (typeof r === 'string' && r.startsWith('UPID:')) await trackTask(r, { quietSuccess: true });
  toastOk('Backup gelöscht');
  return true;
}

export async function toggleProtect(b, node) {
  await api.put(`/nodes/${enc(node)}/storage/${enc(b.storage)}/content/${enc(b.volid)}`, { protected: b.protected ? 0 : 1 });
  toastOk(b.protected ? 'Schutz aufgehoben' : 'Backup geschützt');
}

export async function editBackupNotes(b, node) {
  return formDialog({
    title: 'Backup-Notiz',
    fields: [{ name: 'notes', label: 'Notiz', type: 'textarea', rows: 3, value: b.notes || '' }],
    onSubmit: (v) => api.put(`/nodes/${enc(node)}/storage/${enc(b.storage)}/content/${enc(b.volid)}`, { notes: v.notes }),
  });
}

export async function listBackups(node, vmid) {
  const storages = await storageList(node, 'backup');
  const all = await Promise.all(storages.map((s) => api.get(`/nodes/${enc(node)}/storage/${enc(s.storage)}/content`, vmid ? { content: 'backup', vmid } : { content: 'backup' })
    .then((list) => (list || []).map((b) => ({ ...b, storage: s.storage, storageType: s.type, node })))
    .catch(() => [])));
  return all.flat().sort((a, b) => (b.ctime || 0) - (a.ctime || 0));
}

export function backupColumns({ node, showGuest = false, onChange, existingVmid } = {}) {
  const nodeOf = (b) => node || b.node;
  return [
    { key: 'ctime', title: 'Datum', sort: (b) => b.ctime, render: (b) => h('div', null, h('div', { class: 'cell-main' }, fmtDate(b.ctime)), h('div', { class: 'cell-sub' }, fmtRelative(b.ctime))) },
    showGuest ? {
      key: 'vmid', title: 'Instanz', sort: (b) => Number(b.vmid), search: (b) => `${b.vmid} ${guestLabel(b)}`,
      render: (b) => {
        const g = resources.data ? resources.guest(b.vmid, undefined, { node: nodeOf(b) }) : null;
        return h('div', null, g ? h('a', { class: 'cell-main', href: `#/instance/${enc(g.node)}/${g.type}/${g.vmid}/backups` }, guestName(g)) : h('span', { class: 'cell-main' }, guestLabel(b)),
          h('div', { class: 'cell-sub' }, `${isCt(b) ? 'Container' : 'VM'} ${b.vmid}${g ? '' : ' · gelöscht'}`));
      },
    } : null,
    { key: 'storage', title: 'Speicher', sort: true },
    { key: 'size', title: 'Größe', align: 'right', sort: (b) => b.size, render: (b) => fmtBytes(b.size) },
    { key: 'notes', title: 'Notiz', render: (b) => (b.notes ? h('span', { class: 'ellipsis', style: { maxWidth: '260px', display: 'inline-block' }, title: b.notes }, b.notes) : h('span', { class: 'faint' }, '–')) },
    {
      key: 'flags', title: 'Status',
      render: (b) => h('span', { class: 'tags' },
        b.protected ? badge('geschützt', 'primary') : null,
        b.verification ? badge(b.verification.state === 'ok' ? 'verifiziert' : 'Verifikation fehlgeschlagen', b.verification.state === 'ok' ? 'success' : 'danger') : null,
        b.encrypted ? badge('verschlüsselt') : null),
    },
    {
      key: 'actions', title: '', className: 'col-actions',
      render: (b) => h('div', { class: 'row-actions' },
        btn('Wiederherstellen', {
          size: 'sm', icon: 'restart',
          onClick: async () => {
            const g = resources.data ? resources.guest(b.vmid, undefined, { node: nodeOf(b) }) : null;
            const ex = existingVmid ? existingVmid === Number(b.vmid) : !!g;
            const choice = ex && !existingVmid ? await restoreChoice() : (existingVmid ? 'overwrite' : 'new');
            if (!choice) return;
            await restoreBackup(b, { node: g && choice === 'overwrite' ? g.node : nodeOf(b), targetVmid: Number(b.vmid), existing: choice === 'overwrite' });
            if (onChange) onChange();
          },
        }),
        menuButton('Weitere', [
          existingVmid ? { label: 'Als neue Instanz wiederherstellen', icon: 'copy', onClick: async () => { await restoreBackup(b, { node: nodeOf(b) }); if (onChange) onChange(); } } : null,
          { label: 'Notiz bearbeiten', icon: 'edit', onClick: async () => { if (await editBackupNotes(b, nodeOf(b))) { toastOk('Notiz gespeichert'); if (onChange) onChange(); } } },
          { label: b.protected ? 'Schutz aufheben' : 'Schützen', icon: b.protected ? 'unlock' : 'lock', onClick: async () => { await toggleProtect(b, nodeOf(b)); if (onChange) onChange(); } },
          'sep',
          { label: 'Löschen', icon: 'trash', danger: true, disabled: !!b.protected, onClick: async () => { if (await deleteBackup(b, nodeOf(b)) && onChange) onChange(); } },
        ].filter(Boolean), { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' })),
    },
  ].filter(Boolean);
}

function isCt(b) { return b.subtype === 'lxc' || /vzdump-lxc|pbs-ct|\/ct\//.test(`${b.volid} ${b.format}`); }
function guestLabel(b) { return (b.notes && b.notes.split('\n')[0]) || `ID ${b.vmid}`; }

function restoreChoice() {
  return new Promise((resolve) => {
    confirmDialog({
      title: 'Wiederherstellung',
      message: 'Die Instanz dieses Backups existiert noch. Soll sie überschrieben oder das Backup als neue Instanz wiederhergestellt werden?',
      confirmText: 'Als neue Instanz', cancelText: 'Abbrechen',
      checks: [{ name: 'overwrite', label: 'Stattdessen bestehende Instanz überschreiben', checked: false }],
    }).then((r) => resolve(r ? (r.overwrite ? 'overwrite' : 'new') : null));
  });
}

export async function backupsTab(el, inst) {
  const { node, vmid } = inst;
  const table = createTable({
    rowKey: (b) => b.volid,
    defaultSort: { key: 'ctime', dir: 'desc' },
    columns: backupColumns({ node, onChange: () => load(), existingVmid: vmid }),
    empty: () => emptyState({ icon: 'archive', title: 'Noch keine Backups', text: 'Sichern Sie die Instanz jetzt oder richten Sie einen regelmäßigen Backup-Job ein.', action: btn('Jetzt sichern', { kind: 'primary', icon: 'archive', onClick: doBackup }) }),
  });
  async function load() { table.setRows(await listBackups(node, vmid)); }
  async function doBackup() { await backupNow(inst.g()); load(); }
  mount(el, card({
    title: 'Backups',
    subtitle: 'Sicherungen dieser Instanz auf allen Backup-Speichern',
    actions: [
      btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load }),
      btn('Backup-Jobs', { size: 'sm', icon: 'clock', href: '#/backups?tab=jobs' }),
      btn('Jetzt sichern', { kind: 'primary', icon: 'archive', size: 'sm', onClick: doBackup }),
    ],
    body: table.el, flush: true,
  }));
  await load().catch((e) => table.setError(e));
  return {};
}

/* ------------------------------------------------------------------------
   Options
   ------------------------------------------------------------------------ */
export async function optionsTab(el, inst) {
  const { type, base } = inst;
  const body = h('div');

  const put = async (params, msg) => {
    await api.put(`${base}/config`, params);
    await inst.refresh();
    if (msg) toastOk(msg);
    render();
  };
  const setOrDelete = (key, val) => (val === '' || val === undefined || val === null ? { delete: key } : { [key]: val });

  const textOption = (key, label, opts = {}) => async () => {
    const r = await formDialog({
      title: label,
      fields: [{ name: 'v', label, type: opts.textarea ? 'textarea' : 'text', rows: 6, value: inst.config[key] || '', optional: !opts.required, required: opts.required, pattern: opts.pattern, patternMsg: opts.patternMsg, help: opts.help }],
      onSubmit: (v) => put(setOrDelete(key, v.v), `${label} gespeichert`),
    });
    return r;
  };

  const editStartup = async () => {
    const s = parsePropString(inst.config.startup || '');
    await formDialog({
      title: 'Start- und Stopp-Reihenfolge',
      intro: 'Legt fest, in welcher Reihenfolge Instanzen mit „Autostart“ beim Hochfahren des Hosts gestartet werden.',
      fields: [
        { name: 'order', label: 'Reihenfolge', type: 'number', min: 0, optional: true, value: s.order || '', half: true, help: 'Kleinere Werte starten zuerst' },
        { name: 'up', label: 'Verzögerung nach Start', type: 'number', min: 0, suffix: 's', optional: true, value: s.up || '', half: true },
        { name: 'down', label: 'Timeout beim Herunterfahren', type: 'number', min: 0, suffix: 's', optional: true, value: s.down || '', half: true },
      ],
      onSubmit: (v) => {
        const str = buildPropString({ order: v.order, up: v.up, down: v.down });
        return put(setOrDelete('startup', str), 'Startreihenfolge gespeichert');
      },
    });
  };

  const editTags = async () => {
    await formDialog({
      title: 'Tags',
      fields: [{ name: 'tags', label: 'Tags', optional: true, value: splitTags(inst.config.tags).join(', '), help: 'Mehrere Tags durch Komma trennen. Erlaubt: Buchstaben, Ziffern, - _ . +', validate: (v) => (splitTags(v).every((t) => /^[a-z0-9_][a-z0-9_\-+.]*$/i.test(t)) ? null : 'Ungültiges Zeichen in einem Tag') }],
      onSubmit: (v) => put(setOrDelete('tags', splitTags(v.tags).join(';')), 'Tags gespeichert'),
    });
  };

  const editOsType = async () => {
    await formDialog({
      title: 'Betriebssystem-Typ',
      fields: [{ name: 'ostype', label: 'Gastbetriebssystem', type: 'select', options: OS_TYPES, value: inst.config.ostype || 'other', help: 'Beeinflusst Optimierungen von QEMU für das Gastsystem.' }],
      onSubmit: (v) => put({ ostype: v.ostype }, 'Betriebssystem-Typ gespeichert'),
    });
  };

  const editBoot = async () => {
    const c = inst.config;
    const current = (parsePropString(c.boot || '', 'legacy').order || '').split(';').filter(Boolean);
    const devices = Object.keys(c).filter((k) => /^(ide|sata|scsi|virtio|net)\d+$/.test(k) && !String(c[k]).includes('cloudinit'));
    let order = [...current.filter((d) => devices.includes(d)), ...devices.filter((d) => !current.includes(d))];
    const enabled = new Set(current.filter((d) => devices.includes(d)));
    const list = h('div', { class: 'picker-list' });
    const renderList = () => {
      list.replaceChildren(...order.map((d, i) => {
        const cb = h('input', { type: 'checkbox', checked: enabled.has(d), onchange: (e) => { if (e.target.checked) enabled.add(d); else enabled.delete(d); } });
        const props = parsePropString(c[d], 'file');
        const desc = d.startsWith('net') ? `Netzwerk (PXE) · ${String(c[d]).split(',').find((p) => p.startsWith('bridge=')) || ''}` : props.media === 'cdrom' ? `CD/DVD · ${props.file === 'none' ? 'leer' : volName(props.file)}` : `Disk · ${props.file}`;
        return h('div', { class: 'picker-item' },
          h('label', { class: 'check' }, cb, h('span', { class: 'strong mono' }, d)),
          h('div', { class: 'pi-main' }, h('div', { class: 'pi-sub' }, desc)),
          btn('Nach oben', { iconOnly: true, icon: 'arrowUp', size: 'xs', kind: 'ghost', disabled: i === 0, onClick: () => { [order[i - 1], order[i]] = [order[i], order[i - 1]]; renderList(); } }),
          btn('Nach unten', { iconOnly: true, icon: 'arrowDown', size: 'xs', kind: 'ghost', disabled: i === order.length - 1, onClick: () => { [order[i + 1], order[i]] = [order[i], order[i + 1]]; renderList(); } }));
      }));
    };
    renderList();
    await formDialog({
      title: 'Bootreihenfolge',
      fields: [{ type: 'info', content: h('div', null, h('p', { class: 'muted' }, 'Aktivierte Geräte werden in dieser Reihenfolge zum Booten versucht.'), list) }],
      onSubmit: () => {
        order = order.filter((d) => enabled.has(d));
        return put(order.length ? { boot: `order=${order.join(';')}` } : { delete: 'boot' }, 'Bootreihenfolge gespeichert');
      },
    });
  };

  const editFeatures = async () => {
    const f = parsePropString(inst.config.features || '');
    const privileged = !inst.config.unprivileged;
    await formDialog({
      title: 'Container-Features',
      fields: [
        { name: 'nesting', type: 'checkbox', label: 'Nesting (z. B. für Docker, systemd)', value: f.nesting === '1' },
        { name: 'keyctl', type: 'checkbox', label: 'keyctl (für Docker in unprivilegierten Containern)', value: f.keyctl === '1', showIf: () => !privileged },
        { name: 'fuse', type: 'checkbox', label: 'FUSE erlauben', value: f.fuse === '1' },
        { name: 'nfs', type: 'checkbox', label: 'NFS-Mounts erlauben', value: String(f.mount || '').includes('nfs'), showIf: () => privileged },
        { name: 'cifs', type: 'checkbox', label: 'CIFS/SMB-Mounts erlauben', value: String(f.mount || '').includes('cifs'), showIf: () => privileged },
      ],
      onSubmit: (v) => {
        const o = { ...f };
        o.nesting = v.nesting ? 1 : undefined;
        if ('keyctl' in v) o.keyctl = v.keyctl ? 1 : undefined;
        o.fuse = v.fuse ? 1 : undefined;
        const mounts = [v.nfs && 'nfs', v.cifs && 'cifs'].filter(Boolean);
        o.mount = mounts.length ? mounts.join(';') : undefined;
        const str = buildPropString(o);
        return put(setOrDelete('features', str), 'Features gespeichert');
      },
    });
  };

  const toggle = (key, { invertDefault = false, transform } = {}) => {
    const raw = inst.config[key];
    const on = raw === undefined ? invertDefault : (transform ? transform(raw) : raw === '1' || raw === 1);
    return switchToggle(on, async (checked) => {
      let val = checked ? 1 : 0;
      if (key === 'agent') { const a = parsePropString(raw || '', 'enabled'); a.enabled = val; val = buildPropString(a, 'enabled'); }
      await api.put(`${base}/config`, { [key]: val });
      await inst.refresh();
      toastOk('Gespeichert');
    }, { label: '' });
  };

  const row = (label, value, action, help) => h('tr', null,
    h('td', { style: { width: '260px' } }, h('div', { class: 'strong' }, label), help ? h('div', { class: 'cell-sub' }, help) : null),
    h('td', null, value === undefined || value === null || value === '' ? h('span', { class: 'faint' }, '–') : value),
    h('td', { class: 'col-actions' }, action || null));
  const editBtn = (fn) => btn('Bearbeiten', { size: 'sm', icon: 'edit', onClick: fn });

  function render() {
    const c = inst.config;
    const startup = parsePropString(c.startup || '');
    const rows = [];
    if (type === 'qemu') {
      rows.push(row('Name', c.name, editBtn(textOption('name', 'Name', { required: true, pattern: /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/, patternMsg: 'Nur Buchstaben, Ziffern, Punkt und Bindestrich (DNS-Name)' }))));
    } else {
      rows.push(row('Hostname', c.hostname, editBtn(textOption('hostname', 'Hostname', { required: true, pattern: /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/, patternMsg: 'Ungültiger Hostname' }))));
    }
    rows.push(row('Tags', splitTags(c.tags).length ? h('span', { class: 'tags' }, splitTags(c.tags).map((t) => badge(t))) : null, editBtn(editTags)));
    rows.push(row('Beim Host-Start starten', null, toggle('onboot'), 'Instanz automatisch starten, wenn der Host hochfährt'));
    rows.push(row('Start-/Stopp-Reihenfolge', c.startup ? `Reihenfolge ${startup.order ?? 'beliebig'}${startup.up ? ` · ${startup.up}s Verzögerung` : ''}${startup.down ? ` · ${startup.down}s Timeout` : ''}` : 'Standard', editBtn(editStartup)));
    rows.push(row('Löschschutz', null, toggle('protection'), 'Verhindert das Löschen der Instanz und ihrer Disks'));
    if (type === 'qemu') {
      rows.push(row('Betriebssystem', osLabel(c.ostype), editBtn(editOsType)));
      rows.push(row('Bootreihenfolge', (parsePropString(c.boot || '', 'legacy').order || '').replace(/;/g, ' → ') || 'Standard', editBtn(editBoot)));
      rows.push(row('QEMU Guest Agent', null, toggle('agent', { transform: (v) => parsePropString(v, 'enabled').enabled === '1' }), 'Ermöglicht IP-Anzeige, sauberes Herunterfahren und konsistente Backups (Agent muss im Gast installiert sein)'));
      rows.push(row('KVM-Hardwarevirtualisierung', null, toggle('kvm', { invertDefault: true })));
      rows.push(row('Echtzeituhr in Lokalzeit', null, toggle('localtime'), 'Empfohlen für Windows-Gäste'));
      rows.push(row('Tablet-Zeiger', null, toggle('tablet', { invertDefault: true }), 'Verbessert die Mauszeiger-Synchronisation in der Konsole'));
    } else {
      const f = parsePropString(c.features || '');
      rows.push(row('Betriebssystem', c.ostype || '–', null));
      rows.push(row('Typ', c.unprivileged ? 'Unprivilegiert' : 'Privilegiert', null, 'Kann nach dem Erstellen nicht geändert werden'));
      rows.push(row('Features', Object.keys(f).length ? h('span', { class: 'tags' }, Object.entries(f).map(([k, v]) => badge(v === '1' ? k : `${k}=${v}`))) : 'Keine', editBtn(editFeatures)));
      rows.push(row('Konsolenmodus', c.cmode || 'tty', editBtn(async () => {
        await formDialog({
          title: 'Konsolenmodus',
          fields: [{ name: 'cmode', label: 'Modus', type: 'select', value: c.cmode || 'tty', options: [['tty', 'tty (Standard)'], ['console', 'console'], ['shell', 'shell (direkt in eine Shell)']] }],
          onSubmit: (v) => put({ cmode: v.cmode }, 'Konsolenmodus gespeichert'),
        });
      })));
    }
    mount(body, h('div', { class: 'table-wrap' }, h('table', { class: 'table' }, h('tbody', null, rows))));
  }

  mount(el, card({ title: 'Optionen', body, flush: true }));
  render();
  return { onConfig: render };
}

export { guestBase };

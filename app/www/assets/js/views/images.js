// Images & templates: cloud images (import), ISO images, container templates, VM templates

import {
  h, mount, btn, card, cell2, pageHeader, createTable, moreMenu, formDialog, confirmDialog, toastOk, toast, alertBox, badge,
  emptyState, iconBtn, refreshBtn, tabsNav, openModal, statusEl, segmented,
} from '../ui.js';
import { api, uploadFile, errorText, can } from '../api.js';
import { hostView as scope, resources, onlineNodes, trackTask } from '../store.js';
import { enc, fmtBytes, fmtDate, guestName, guestUrl, sortBy, uniq, volName } from '../util.js';
import { storageList, storageField, contentList, removeVolume } from './common.js';
import { cloneGuest, guestMenuItems } from './guest-actions.js';
import { CLOUD_IMAGES, catalogByFile, osMonogram, parseCtTemplate } from './catalog.js';

// Downloading/uploading images needs Datastore.AllocateTemplate (not granted to tenants)
const canTpl = () => can('storage', 'Datastore.AllocateTemplate');

const KINDS = {
  import: { label: 'Disk-Image', accept: '.qcow2,.img,.raw,.vmdk,.ova', exts: /\.(qcow2|raw|vmdk|ova)$/i, help: 'Erlaubt: .qcow2, .raw, .vmdk, .ova – Ubuntu-.img-Dateien werden automatisch als .qcow2 gespeichert.' },
  iso: { label: 'ISO-Image', accept: '.iso,.img', exts: /\.(iso|img)$/i, help: 'Erlaubt: .iso, .img' },
  vztmpl: { label: 'Container-Vorlage', accept: '.tar.gz,.tar.xz,.tar.zst,.tgz', exts: /\.(tar\.(gz|xz|zst)|tgz)$/i, help: 'Erlaubt: .tar.gz, .tar.xz, .tar.zst' },
};

const fileName = (name, content) => (content === 'import' ? name.replace(/\.img$/i, '.qcow2') : name);

/** Storages of a host for a content type; null with a message if there are none. */
async function storesFor(node, content) {
  const stores = await storageList(node, content);
  if (stores.length) return stores;
  toast({ kind: 'warning', title: 'Kein passender Speicher', text: `Kein Speicher auf ${node} unterstützt den Inhaltstyp „${content}“.` });
  return null;
}

/* ------------------------------------------------------------------------
   Shared dialogs
   ------------------------------------------------------------------------ */
export async function uploadDialog(node, content) {
  const kind = KINDS[content];
  const stores = await storesFor(node, content);
  if (!stores) return null;
  return new Promise((resolve) => {
    let file = null;
    const input = h('input', { type: 'file', accept: kind.accept, class: 'hidden' });
    const fileInfo = h('div', { class: 'small muted' }, kind.help);
    const nameInput = h('input', { class: 'input mono', placeholder: 'Dateiname' });
    const storeSel = h('select', { class: 'input' }, stores.map((s) => h('option', { value: s.storage }, `${s.storage} (${fmtBytes(s.avail)} frei)`)));
    const bar = h('div');
    const progress = h('div', { class: 'progress hidden' }, bar);
    const status = h('div', { class: 'small muted' });
    const err = h('div');
    const drop = h('div', { class: 'dropzone', tabindex: '0', role: 'button' }, h('div', null, h('b', null, 'Datei auswählen'), ' oder hierher ziehen'), fileInfo);
    const setFile = (f) => {
      file = f;
      nameInput.value = fileName(f.name, content);
      fileInfo.textContent = `${f.name} · ${fmtBytes(f.size)}`;
    };
    drop.addEventListener('click', () => input.click());
    drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]); });
    input.addEventListener('change', () => { if (input.files[0]) setFile(input.files[0]); });
    let xhr = null;
    const start = btn('Hochladen', {
      kind: 'primary', icon: 'upload',
      onClick: async () => {
        err.replaceChildren();
        if (!file) { mount(err, alertBox('danger', 'Bitte eine Datei auswählen.')); return; }
        const name = nameInput.value.trim();
        if (!kind.exts.test(name)) { mount(err, alertBox('danger', `Ungültige Dateiendung. ${kind.help}`)); return; }
        m.setBusy(true);
        start.disabled = true;
        progress.classList.remove('hidden');
        const t0 = Date.now();
        try {
          const upid = await uploadFile(`/nodes/${enc(node)}/storage/${enc(storeSel.value)}/upload`, { content }, name === file.name ? file : new File([file], name), (loaded, total, x) => {
            if (x) xhr = x;
            const frac = total ? loaded / total : 0;
            bar.style.width = `${(frac * 100).toFixed(1)}%`;
            const rate = loaded / Math.max(1, (Date.now() - t0) / 1000);
            status.textContent = `${fmtBytes(loaded)} von ${fmtBytes(total)} · ${fmtBytes(rate)}/s${frac >= 1 ? ' · wird auf dem Server verarbeitet …' : ''}`;
          });
          status.textContent = 'Wird übernommen …';
          if (await trackTask(upid, { title: `${name} hochladen`, quietSuccess: true })) toastOk(`${name} hochgeladen`);
          m.close(true);
        } catch (e) {
          if (!e.cancelled) mount(err, alertBox('danger', errorText(e)));
          progress.classList.add('hidden');
          start.disabled = false;
        } finally {
          xhr = null;
          m.setBusy(false);
        }
      },
    });
    const m = openModal({
      title: `${kind.label} hochladen`, icon: 'upload',
      body: h('div', { class: 'flex-col gap-16' }, err, drop, input,
        h('div', { class: 'form' },
          h('div', { class: 'field half' }, h('label', { class: 'field-label' }, 'Speicher'), storeSel),
          h('div', { class: 'field half' }, h('label', { class: 'field-label' }, 'Dateiname'), nameInput)),
        h('div', null, progress, status)),
      buttons: [btn('Abbrechen', { onClick: () => { if (xhr) xhr.abort(); m.close(); } }), start],
      onClose: resolve,
    });
  });
}

export async function downloadDialog(node, content) {
  const kind = KINDS[content];
  const stores = await storesFor(node, content);
  if (!stores) return null;
  const r = await formDialog({
    title: `${kind.label} von URL herunterladen`, icon: 'download', submitText: 'Herunterladen', size: 'lg',
    intro: 'Der Host lädt die Datei direkt herunter – sie wird nicht über Ihren Browser übertragen.',
    fields: [
      {
        name: 'url', label: 'URL', required: true, placeholder: 'https://…', pattern: /^(https?|ftp):\/\/.+/i, patternMsg: 'Bitte eine http(s)-URL angeben',
        button: (form) => btn('Abfragen', {
          onClick: async () => {
            const url = form.get('url');
            if (!url) return;
            const meta = await api.get(`/nodes/${enc(node)}/query-url-metadata`, { url, 'verify-certificates': form.get('verify') ? 1 : 0 });
            if (meta && meta.filename) form.set('filename', fileName(meta.filename, content));
            toastOk('Metadaten abgerufen', meta && meta.size ? `Größe: ${fmtBytes(meta.size)}` : null);
          },
        }),
      },
      { name: 'filename', label: 'Dateiname', required: true, help: kind.help, validate: (v) => (kind.exts.test(v) ? null : 'Ungültige Dateiendung') },
      storageField(stores, { half: true }),
      { name: 'checksumAlgo', label: 'Prüfsumme', type: 'select', empty: 'Keine', options: [['sha256', 'SHA-256'], ['sha512', 'SHA-512'], ['sha1', 'SHA-1'], ['md5', 'MD5']], half: true, optional: true },
      { name: 'checksum', label: 'Prüfsummenwert', mono: true, showIf: (v) => !!v.checksumAlgo, required: true },
      { name: 'verify', type: 'checkbox', label: 'TLS-Zertifikat prüfen', value: true },
    ],
    onSubmit: (v) => api.post(`/nodes/${enc(node)}/storage/${enc(v.storage)}/download-url`, {
      content, url: v.url, filename: v.filename, 'verify-certificates': v.verify,
      'checksum-algorithm': v.checksumAlgo || undefined, checksum: v.checksum,
    }),
  });
  if (!r) return null;
  toast({ kind: 'info', title: 'Download gestartet', text: 'Der Fortschritt ist unter „Aufgaben“ sichtbar.' });
  return trackTask(r, { title: 'Download' });
}

export async function deleteVolume(node, vol, opts) {
  const ok = await confirmDialog({ title: `„${volName(vol.volid)}“ löschen?`, message: `Die Datei wird dauerhaft vom Speicher „${vol.storage}“ entfernt.`, confirmText: 'Löschen', danger: true, ...opts });
  if (!ok) return false;
  if (await removeVolume(node, vol)) toastOk('Gelöscht');
  return true;
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
export default async function imagesPage(ctx) {
  ctx.setTitle('Images & Vorlagen');
  const tab = ctx.query.get('tab') || 'cloud';
  const nodes = (await onlineNodes()).filter((name) => !scope.node || name === scope.node);
  const node = nodes.includes(ctx.query.get('node')) ? ctx.query.get('node') : nodes[0];
  const body = h('div');
  const tabHref = (t, n = node) => `#/images?tab=${t}${nodes.length > 1 ? `&node=${enc(n)}` : ''}`;
  const nodeSel = nodes.length > 1 ? h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Host', value: node, onchange: () => { location.hash = tabHref(tab, nodeSel.value); } },
    nodes.map((n) => h('option', { value: n }, `Host: ${n}`))) : null;

  mount(ctx.el,
    pageHeader({ title: 'Images & Vorlagen', subtitle: 'Betriebssystem-Images, ISOs und Vorlagen für neue Instanzen', actions: [nodeSel, btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: '#/instances/new' })] }),
    tabsNav([
      { id: 'cloud', label: 'Cloud-Images', href: tabHref('cloud') },
      { id: 'iso', label: 'ISO-Images', href: tabHref('iso') },
      { id: 'ct', label: 'Container-Vorlagen', href: tabHref('ct') },
      { id: 'vm', label: 'VM-Vorlagen', href: tabHref('vm') },
    ], tab),
    body);

  if (node) ({ iso: isoTab, ct: ctTab, vm: vmTab }[tab] || cloudTab)(body, node, ctx);
  else mount(body, alertBox('danger', 'Kein Host online.'));
}

/** Table cell of a file or template with the monogram of its system. */
const fileCell = (os, name, sub, href) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon strong' }, osMonogram(os)), cell2(name, sub, href));
const mono = (text) => h('span', { class: 'mono' }, text);
const sizeCol = { key: 'size', title: 'Größe', align: 'right', sort: true, render: (v) => fmtBytes(v.size) };
const dateCol = (title) => ({ key: 'ctime', title, sort: true, render: (v) => (v.ctime ? fmtDate(v.ctime) : '–') });
const newUrl = (node, params) => `#/instances/new?node=${enc(node)}&${params}`;
const newBtn = (label, href, opts) => btn(label, { size: 'sm', icon: 'plus', href, ...opts });
const deleteBtn = (node, v, load) => (canTpl() ? iconBtn('Löschen', 'trash', async () => { if (await deleteVolume(node, v)) await load(); }) : null);
const urlBtn = (node, content, load) => (canTpl() ? btn('Von URL', { size: 'sm', icon: 'link', onClick: async () => { if (await downloadDialog(node, content)) await load(); } }) : null);
const uploadBtn = (node, content, load, opts) => (canTpl() ? btn('Hochladen', { size: 'sm', icon: 'upload', onClick: async () => { if (await uploadDialog(node, content)) await load(); }, ...opts }) : null);

/** The storage for a download: asks if there are several; null if cancelled. */
async function chooseStorage(stores, title) {
  if (stores.length === 1) return stores[0].storage;
  const r = await formDialog({ title: `${title} herunterladen`, submitText: 'Herunterladen', fields: [storageField(stores)] });
  return r && r.storage;
}

/* ---------- Cloud images ---------- */
function cloudTab(el, node) {
  let vols = [];
  let stores = [];
  const loaded = (c) => vols.find((x) => volName(x.volid) === c.file);
  const catTable = createTable({
    rowKey: (c) => c.id, footer: false,
    columns: [
      {
        key: 'name', title: 'Betriebssystem',
        render: (c) => fileCell(c.family, c.name, c.codename),
      },
      { key: 'user', title: 'Standard-Benutzer', render: (c) => h('code', null, c.user) },
      {
        key: 'status', title: 'Status',
        render: (c) => {
          const v = loaded(c);
          return v ? cell2(statusEl('Verfügbar', 'ok'), `${v.storage} · ${fmtBytes(v.size)}`) : statusEl('Nicht geladen', 'off');
        },
      },
    ],
    rowActions: (c) => {
      const v = loaded(c);
      if (v) {
        return [newBtn('Instanz erstellen', newUrl(node, `source=image&image=${enc(v.volid)}`)),
          canTpl() ? moreMenu([
            { label: 'Erneut herunterladen (aktualisieren)', icon: 'refresh', onClick: () => fetchCatalog(c, v) },
            'sep',
            { label: 'Löschen', icon: 'trash', danger: true, onClick: async () => { if (await deleteVolume(node, v)) await load(); } },
          ], 'Weitere') : null];
      }
      return canTpl() ? [btn('Herunterladen', { size: 'sm', icon: 'download', disabled: !stores.length, onClick: () => fetchCatalog(c) }),
        newBtn('Instanz erstellen', newUrl(node, `source=image&catalog=${enc(c.id)}`), { kind: 'ghost' })] : null;
    },
  });
  const ownTable = createTable({
    rowKey: (v) => v.volid, search: true,
    empty: () => emptyState({ icon: 'disk', title: 'Keine eigenen Images', text: 'Laden Sie eigene qcow2-, raw- oder vmdk-Images hoch oder von einer URL herunter.' }),
    columns: [
      { key: 'name', title: 'Datei', sort: (v) => volName(v.volid), search: (v) => v.volid, render: (v) => cell2(mono(volName(v.volid)), v.storage) },
      { key: 'format', title: 'Format', render: (v) => badge(String(v.format || '?').toUpperCase()) },
      sizeCol,
      dateCol('Erstellt'),
    ],
    rowActions: (v) => [
      /\.(qcow2|raw|vmdk|img)$/i.test(v.volid) ? newBtn('Instanz erstellen', newUrl(node, `source=image&image=${enc(v.volid)}`)) : null,
      deleteBtn(node, v, load),
    ],
  });
  const notice = h('div');

  /** Downloads an image – in place of the volume `old`, if given. */
  async function fetchCatalog(c, old) {
    const target = old ? old.storage : await chooseStorage(stores, c.name);
    if (!target) return;
    if (old) {
      const ok = await confirmDialog({ title: `${c.name} aktualisieren?`, message: 'Das vorhandene Image wird gelöscht und die aktuelle Version neu heruntergeladen. Bestehende VMs sind nicht betroffen.', confirmText: 'Aktualisieren' });
      if (!ok || !await removeVolume(node, old)) return;
    }
    const upid = await api.post(`/nodes/${enc(node)}/storage/${enc(target)}/download-url`, { content: 'import', url: c.url, filename: c.file });
    toast({ kind: 'info', title: `${c.name} wird heruntergeladen`, text: 'Das kann je nach Verbindung einige Minuten dauern.' });
    load();
    trackTask(upid, { title: `${c.name} herunterladen` }).then(load);
  }

  async function load() {
    try {
      [vols, stores] = await Promise.all([contentList(node, 'import'), storageList(node, 'import').catch(() => [])]);
      catTable.setRows(CLOUD_IMAGES);
      ownTable.setRows(vols.filter((v) => !catalogByFile(volName(v.volid))));
      mount(notice, stores.length ? null : h('div', { class: 'mb-16' }, alertBox('warning', 'Auf diesem Host ist kein Speicher mit dem Inhaltstyp „Import“ eingerichtet. Aktivieren Sie ihn bei einem Verzeichnis-Speicher (z. B. „local“), um Cloud-Images zu verwenden.', null, [btn('Speicher verwalten', { size: 'sm', href: '#/storage' })])));
    } catch (e) { catTable.setError(e); ownTable.setError(e); }
  }

  mount(el, notice,
    card({ title: 'Offizielle Cloud-Images', subtitle: 'Werden direkt von den Projekt-Servern geladen und per Cloud-Init konfiguriert', actions: [refreshBtn(load)], body: catTable.el, flush: true }),
    h('div', { class: 'mt-16' }, card({
      title: 'Eigene Images',
      actions: canTpl() ? [urlBtn(node, 'import', load), uploadBtn(node, 'import', load, { kind: 'primary' })] : null,
      body: ownTable.el, flush: true,
    })));
  load();
}

/* ---------- ISO ---------- */
function isoTab(el, node) {
  const table = createTable({
    rowKey: (v) => v.volid, search: true, defaultSort: { key: 'name', dir: 'asc' },
    empty: () => emptyState({ icon: 'disc', title: 'Keine ISO-Images', text: 'Laden Sie ein Installationsmedium hoch oder lassen Sie den Host es direkt herunterladen.' }),
    columns: [
      { key: 'name', title: 'Datei', sort: (v) => volName(v.volid).toLowerCase(), search: (v) => v.volid, render: (v) => fileCell(volName(v.volid), volName(v.volid), v.storage) },
      sizeCol,
      dateCol('Hinzugefügt'),
    ],
    rowActions: (v) => [newBtn('VM installieren', newUrl(node, 'source=iso')), deleteBtn(node, v, load)],
  });
  const load = () => table.load(() => contentList(node, 'iso'));
  mount(el, card({
    title: 'ISO-Images',
    actions: [refreshBtn(load), urlBtn(node, 'iso', load), uploadBtn(node, 'iso', load, { kind: 'primary' })],
    body: table.el, flush: true,
  }));
  load();
}

/* ---------- Container templates ---------- */
function ctTab(el, node) {
  let stores = [];
  const localTable = createTable({
    rowKey: (v) => v.volid, search: true,
    empty: () => emptyState({ icon: 'container', title: 'Keine Container-Vorlagen', text: 'Laden Sie unten eine Vorlage aus dem Katalog herunter.' }),
    columns: [
      { key: 'name', title: 'Vorlage', sort: (v) => volName(v.volid), search: (v) => v.volid, render: (v) => { const t = parseCtTemplate(volName(v.volid)); return fileCell(t.os, t.label, mono(volName(v.volid))); } },
      { key: 'storage', title: 'Speicher', sort: true },
      sizeCol,
    ],
    rowActions: (v) => [newBtn('Container erstellen', newUrl(node, 'type=ct')), deleteBtn(node, v, load)],
  });
  let section = 'system';
  const seg = h('div');
  const catTable = createTable({
    rowKey: (a) => a.template, search: true, searchPlaceholder: 'Katalog durchsuchen …', maxRows: 400,
    toolbar: seg,
    filter: (a) => a.section === section,
    columns: [
      { key: 'headline', title: 'Vorlage', sort: (a) => a.headline || a.template, search: (a) => `${a.headline} ${a.template} ${a.description || ''}`, render: (a) => cell2(a.headline || a.template, mono(a.template)) },
      { key: 'version', title: 'Version', sort: true },
      { key: 'os', title: 'Basis', sort: true },
    ],
    rowActions: (a) => (canTpl() ? btn('Herunterladen', { size: 'sm', icon: 'download', disabled: !stores.length, onClick: () => fetchTemplate(a) }) : h('span', { class: 'small muted' }, 'Nicht bereitgestellt')),
  });
  const fetchTemplate = async (a) => {
    const title = a.headline || a.template;
    const storage = await chooseStorage(stores, title);
    if (!storage) return;
    const upid = await api.post(`/nodes/${enc(node)}/aplinfo`, { storage, template: a.template });
    toast({ kind: 'info', title: 'Download gestartet', text: a.template });
    trackTask(upid, { title: `${title} herunterladen` }).then(load);
  };
  const load = async () => {
    await localTable.load(async () => {
      const [vols, list] = await Promise.all([contentList(node, 'vztmpl'), storageList(node, 'vztmpl').catch(() => [])]);
      stores = list;
      return vols;
    });
    catTable.rerender(); // the downloads need a storage
  };
  const loadCatalog = () => catTable.load(async () => {
    const apl = ((await api.get(`/nodes/${enc(node)}/aplinfo`)) || []).filter((a) => (a.architecture || 'amd64') === 'amd64');
    const sections = sortBy(uniq(apl.map((a) => a.section)), (x) => (x === 'system' ? '0' : x));
    const labels = { system: 'Betriebssysteme', turnkeylinux: 'TurnKey-Anwendungen', mail: 'Mail' };
    mount(seg, segmented(sections.map((x) => [x, labels[x] || x]), section, (v) => { section = v; catTable.rerender(); }, { size: 'sm' }));
    return apl;
  });
  mount(el,
    card({
      title: 'Verfügbare Vorlagen',
      actions: [refreshBtn(load), uploadBtn(node, 'vztmpl', load)],
      body: localTable.el, flush: true,
    }),
    h('div', { class: 'mt-16' }, card({
      title: 'Vorlagen-Katalog', subtitle: 'Offizielle Proxmox- und TurnKey-Vorlagen',
      actions: [refreshBtn(loadCatalog)],
      body: catTable.el, flush: true,
    })));
  load();
  loadCatalog();
}

/* ---------- VM templates ---------- */
function vmTab(el, node, ctx) {
  const table = createTable({
    rowKey: (g) => g.id, search: true,
    empty: () => emptyState({ icon: 'template', title: 'Keine VM-Vorlagen', text: 'Richten Sie eine VM ein und wandeln Sie sie über „Aktionen → In Vorlage umwandeln“ in eine Vorlage um. Daraus erstellen Sie beliebig viele identische Instanzen.' }),
    columns: [
      { key: 'name', title: 'Vorlage', sort: (g) => guestName(g), search: (g) => `${g.name} ${g.vmid} ${g.tags || ''}`, render: (g) => fileCell(g.name, guestName(g), `${g.type === 'qemu' ? 'VM' : 'Container'} · ID ${g.vmid}`, guestUrl(g)) },
      { key: 'node', title: 'Host', sort: true },
      { key: 'maxcpu', title: 'vCPU', align: 'right', sort: true },
      { key: 'maxmem', title: 'RAM', align: 'right', sort: true, render: (g) => fmtBytes(g.maxmem) },
      { key: 'maxdisk', title: 'Disk', align: 'right', sort: true, render: (g) => fmtBytes(g.maxdisk) },
    ],
    rowActions: (g) => [
      g.type === 'qemu' ? newBtn('Instanz erstellen', newUrl(g.node, `template=${g.vmid}`)) : btn('Klonen', { size: 'sm', icon: 'copy', onClick: () => cloneGuest(g) }),
      moreMenu(() => guestMenuItems(g, { includePower: false }), 'Weitere'),
    ],
  });
  ctx.onCleanup(resources.subscribe((d) => table.setRows(resources.guests(scope.rows(d)).filter((g) => g.template))));
  mount(el, card({ title: 'VM- und Container-Vorlagen', subtitle: scope.node || 'Vorlagen aller Hosts', body: table.el, flush: true }));
}

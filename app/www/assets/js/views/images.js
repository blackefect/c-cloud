// Images & templates: cloud images (import), ISO images, container templates, VM templates

import {
  h, mount, btn, card, pageHeader, createTable, menuButton, formDialog, confirmDialog, toastOk, toast, alertBox, badge,
  emptyState, tabsNav, openModal, statusEl, segmented,
} from '../ui.js';
import { api, uploadFile, errorText, can } from '../api.js';

// Downloading/uploading images needs Datastore.AllocateTemplate (not granted to tenants)
const canTpl = () => can('storage', 'Datastore.AllocateTemplate');
import { hostView as scope, resources, onlineNodes, trackTask } from '../store.js';
import { fmtBytes, fmtDate, volName, sortBy, guestName } from '../util.js';
import { storageList, contentList } from './common.js';
import { cloneGuest, guestMenuItems } from './guest-actions.js';
import { CLOUD_IMAGES, catalogByFile, osMonogram, parseCtTemplate } from './catalog.js';

const enc = encodeURIComponent;

const KINDS = {
  import: { label: 'Disk-Image', accept: '.qcow2,.img,.raw,.vmdk,.ova', exts: /\.(qcow2|raw|vmdk|ova)$/i, help: 'Erlaubt: .qcow2, .raw, .vmdk, .ova – Ubuntu-.img-Dateien werden automatisch als .qcow2 gespeichert.' },
  iso: { label: 'ISO-Image', accept: '.iso,.img', exts: /\.(iso|img)$/i, help: 'Erlaubt: .iso, .img' },
  vztmpl: { label: 'Container-Vorlage', accept: '.tar.gz,.tar.xz,.tar.zst,.tgz', exts: /\.(tar\.(gz|xz|zst)|tgz)$/i, help: 'Erlaubt: .tar.gz, .tar.xz, .tar.zst' },
};

function fixImportName(name) {
  return /\.img$/i.test(name) ? name.replace(/\.img$/i, '.qcow2') : name;
}

/* ------------------------------------------------------------------------
   Shared dialogs
   ------------------------------------------------------------------------ */
export async function uploadDialog(node, content) {
  const kind = KINDS[content];
  const stores = await storageList(node, content);
  if (!stores.length) { toast({ kind: 'warning', title: 'Kein passender Speicher', text: `Kein Speicher auf ${node} unterstützt den Inhaltstyp „${content}“.` }); return null; }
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
      const name = content === 'import' ? fixImportName(f.name) : f.name;
      nameInput.value = name;
      fileInfo.textContent = `${f.name} · ${fmtBytes(f.size)}`;
    };
    drop.addEventListener('click', () => input.click());
    drop.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
    drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
    drop.addEventListener('dragleave', () => drop.classList.remove('over'));
    drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]); });
    input.addEventListener('change', () => { if (input.files[0]) setFile(input.files[0]); });
    let xhr = null;
    let busy = false;
    const start = btn('Hochladen', {
      kind: 'primary', icon: 'upload',
      onClick: async () => {
        err.replaceChildren();
        if (!file) { mount(err, alertBox('danger', 'Bitte eine Datei auswählen.')); return; }
        const name = nameInput.value.trim();
        if (!kind.exts.test(name)) { mount(err, alertBox('danger', `Ungültige Dateiendung. ${kind.help}`)); return; }
        busy = true;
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
          await trackTask(upid, { title: `${name} hochladen`, quietSuccess: true });
          toastOk(`${name} hochgeladen`);
          m.close('ok');
        } catch (e) {
          if (!e.cancelled) mount(err, alertBox('danger', errorText(e)));
          progress.classList.add('hidden');
          start.disabled = false;
        } finally {
          busy = false;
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
      buttons: [btn('Abbrechen', { onClick: () => { if (busy && xhr) xhr.abort(); m.close(); } }), start],
      onClose: (r) => resolve(r === 'ok' ? true : null),
    });
  });
}

export async function downloadDialog(node, content, preset = {}) {
  const kind = KINDS[content];
  const stores = await storageList(node, content);
  if (!stores.length) { toast({ kind: 'warning', title: 'Kein passender Speicher', text: `Kein Speicher auf ${node} unterstützt den Inhaltstyp „${content}“.` }); return null; }
  const r = await formDialog({
    title: `${kind.label} von URL herunterladen`, icon: 'download', submitText: 'Herunterladen', size: 'lg',
    intro: 'Der Host lädt die Datei direkt herunter – sie wird nicht über Ihren Browser übertragen.',
    fields: [
      {
        name: 'url', label: 'URL', required: true, value: preset.url || '', placeholder: 'https://…', pattern: /^(https?|ftp):\/\/.+/i, patternMsg: 'Bitte eine http(s)-URL angeben',
        button: (form) => btn('Abfragen', {
          onClick: async () => {
            const url = form.get('url');
            if (!url) return;
            const meta = await api.get(`/nodes/${enc(node)}/query-url-metadata`, { url, 'verify-certificates': form.get('verify') ? 1 : 0 });
            if (meta && meta.filename) form.set('filename', content === 'import' ? fixImportName(meta.filename) : meta.filename);
            toastOk('Metadaten abgerufen', meta && meta.size ? `Größe: ${fmtBytes(meta.size)}` : null);
          },
        }),
      },
      { name: 'filename', label: 'Dateiname', required: true, value: preset.filename || '', help: kind.help, validate: (v) => (kind.exts.test(v) ? null : 'Ungültige Dateiendung') },
      { name: 'storage', label: 'Speicher', type: 'select', options: stores.map((s) => [s.storage, `${s.storage} (${fmtBytes(s.avail)} frei)`]), half: true },
      { name: 'checksumAlgo', label: 'Prüfsumme', type: 'select', empty: 'Keine', options: [['sha256', 'SHA-256'], ['sha512', 'SHA-512'], ['sha1', 'SHA-1'], ['md5', 'MD5']], half: true, optional: true },
      { name: 'checksum', label: 'Prüfsummenwert', optional: true, mono: true, showIf: (v) => !!v.checksumAlgo, required: true },
      { name: 'verify', type: 'checkbox', label: 'TLS-Zertifikat prüfen', value: true },
    ],
    onSubmit: (v) => api.post(`/nodes/${enc(node)}/storage/${enc(v.storage)}/download-url`, {
      content, url: v.url, filename: v.filename, 'verify-certificates': v.verify ? 1 : 0,
      'checksum-algorithm': v.checksumAlgo || undefined, checksum: v.checksumAlgo ? v.checksum : undefined,
    }),
  });
  if (!r) return null;
  toast({ kind: 'info', title: 'Download gestartet', text: 'Der Fortschritt ist unter „Aufgaben“ sichtbar.' });
  return trackTask(r, { title: 'Download' }).catch(() => null);
}

export async function deleteVolume(node, vol) {
  const ok = await confirmDialog({ title: `„${volName(vol.volid)}“ löschen?`, message: `Die Datei wird dauerhaft vom Speicher „${vol.storage}“ entfernt.`, confirmText: 'Löschen', danger: true });
  if (!ok) return false;
  const r = await api.del(`/nodes/${enc(node)}/storage/${enc(vol.storage)}/content/${enc(vol.volid)}`);
  if (typeof r === 'string' && r.startsWith('UPID:')) await trackTask(r, { quietSuccess: true });
  toastOk('Gelöscht');
  return true;
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
export default async function imagesPage(ctx) {
  ctx.setTitle('Images & Vorlagen');
  const tab = ctx.query.get('tab') || 'cloud';
  const nodes = (await onlineNodes()).filter((name) => !scope.node || name === scope.node);
  let node = ctx.query.get('node') && nodes.includes(ctx.query.get('node')) ? ctx.query.get('node') : nodes[0];
  const body = h('div');
  const nodeSel = nodes.length > 1 ? h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Host' }, nodes.map((n) => h('option', { value: n, selected: n === node }, `Host: ${n}`))) : null;
  if (nodeSel) nodeSel.addEventListener('change', () => { node = nodeSel.value; ctx.setQuery({ tab, node }); render(); });
  const tabHref = (t) => `#/images?tab=${t}${nodes.length > 1 ? `&node=${enc(node)}` : ''}`;

  mount(ctx.el,
    pageHeader({ title: 'Images & Vorlagen', subtitle: 'Betriebssystem-Images, ISOs und Vorlagen für neue Instanzen', actions: [nodeSel, btn('Instanz erstellen', { kind: 'primary', icon: 'plus', href: '#/instances/new' })].filter(Boolean) }),
    tabsNav([
      { id: 'cloud', label: 'Cloud-Images', href: tabHref('cloud') },
      { id: 'iso', label: 'ISO-Images', href: tabHref('iso') },
      { id: 'ct', label: 'Container-Vorlagen', href: tabHref('ct') },
      { id: 'vm', label: 'VM-Vorlagen', href: tabHref('vm') },
    ], tab),
    body);

  const render = () => {
    body.replaceChildren();
    if (!node) { mount(body, alertBox('danger', 'Kein Host online.')); return; }
    ({ cloud: cloudTab, iso: isoTab, ct: ctTab, vm: vmTab }[tab] || cloudTab)(body, node, ctx);
  };
  render();
}

/* ---------- Cloud images ---------- */
function cloudTab(el, node) {
  let vols = [];
  let stores = [];
  const catTable = createTable({
    rowKey: (c) => c.id, footer: false,
    columns: [
      {
        key: 'name', title: 'Betriebssystem',
        render: (c) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon strong' }, osMonogram(c.family)), h('div', null, h('div', { class: 'cell-main' }, c.name), h('div', { class: 'cell-sub' }, c.codename))),
      },
      { key: 'user', title: 'Standard-Benutzer', render: (c) => h('code', null, c.user) },
      {
        key: 'status', title: 'Status',
        render: (c) => {
          const v = vols.find((x) => volName(x.volid) === c.file);
          return v ? h('div', null, statusEl('Verfügbar', 'ok'), h('div', { class: 'cell-sub' }, `${v.storage} · ${fmtBytes(v.size)}`)) : statusEl('Nicht geladen', 'off');
        },
      },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (c) => {
          const v = vols.find((x) => volName(x.volid) === c.file);
          if (v) {
            return h('div', { class: 'row-actions' },
              btn('Instanz erstellen', { size: 'sm', icon: 'plus', href: `#/instances/new?source=image&node=${enc(node)}&image=${enc(v.volid)}` }),
              canTpl() ? menuButton('Weitere', [
                { label: 'Erneut herunterladen (aktualisieren)', icon: 'refresh', onClick: () => fetchCatalog(c, v.storage, true) },
                'sep',
                { label: 'Löschen', icon: 'trash', danger: true, onClick: async () => { if (await deleteVolume(node, v)) load(); } },
              ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }) : null);
          }
          return h('div', { class: 'row-actions' },
            canTpl() ? btn('Herunterladen', { size: 'sm', icon: 'download', disabled: !stores.length, onClick: () => fetchCatalog(c) }) : null,
            canTpl() ? btn('Instanz erstellen', { size: 'sm', icon: 'plus', kind: 'ghost', href: `#/instances/new?source=image&node=${enc(node)}&catalog=${enc(c.id)}` }) : null);
        },
      },
    ],
  });
  const ownTable = createTable({
    rowKey: (v) => v.volid, search: true,
    empty: () => emptyState({ icon: 'disk', title: 'Keine eigenen Images', text: 'Laden Sie eigene qcow2-, raw- oder vmdk-Images hoch oder von einer URL herunter.' }),
    columns: [
      { key: 'name', title: 'Datei', sort: (v) => volName(v.volid), search: (v) => v.volid, render: (v) => h('div', null, h('div', { class: 'cell-main mono' }, volName(v.volid)), h('div', { class: 'cell-sub' }, v.storage)) },
      { key: 'format', title: 'Format', render: (v) => badge(String(v.format || '?').toUpperCase()) },
      { key: 'size', title: 'Größe', align: 'right', sort: (v) => v.size, render: (v) => fmtBytes(v.size) },
      { key: 'ctime', title: 'Erstellt', sort: (v) => v.ctime, render: (v) => (v.ctime ? fmtDate(v.ctime) : '–') },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (v) => h('div', { class: 'row-actions' },
          /\.(qcow2|raw|vmdk|img)$/i.test(v.volid) ? btn('Instanz erstellen', { size: 'sm', icon: 'plus', href: `#/instances/new?source=image&node=${enc(node)}&image=${enc(v.volid)}` }) : null,
          canTpl() ? btn('Löschen', { iconOnly: true, icon: 'trash', size: 'sm', kind: 'ghost', onClick: async () => { if (await deleteVolume(node, v)) load(); } }) : null),
      },
    ],
  });
  const notice = h('div');

  async function fetchCatalog(c, storage, replace) {
    let target = storage;
    if (!target) {
      if (stores.length === 1) target = stores[0].storage;
      else {
        const r = await formDialog({
          title: `${c.name} herunterladen`, submitText: 'Herunterladen',
          fields: [{ name: 'storage', label: 'Speicher', type: 'select', options: stores.map((s) => [s.storage, `${s.storage} (${fmtBytes(s.avail)} frei)`]) }],
        });
        if (!r) return;
        target = r.storage;
      }
    }
    if (replace) {
      const ok = await confirmDialog({ title: `${c.name} aktualisieren?`, message: 'Das vorhandene Image wird gelöscht und die aktuelle Version neu heruntergeladen. Bestehende VMs sind nicht betroffen.', confirmText: 'Aktualisieren' });
      if (!ok) return;
      const v = vols.find((x) => volName(x.volid) === c.file);
      if (v) await api.del(`/nodes/${enc(node)}/storage/${enc(v.storage)}/content/${enc(v.volid)}`);
    }
    const upid = await api.post(`/nodes/${enc(node)}/storage/${enc(target)}/download-url`, { content: 'import', url: c.url, filename: c.file });
    toast({ kind: 'info', title: `${c.name} wird heruntergeladen`, text: 'Das kann je nach Verbindung einige Minuten dauern.' });
    load();
    trackTask(upid, { title: `${c.name} herunterladen` }).then(() => load()).catch(() => load());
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
    card({ title: 'Offizielle Cloud-Images', subtitle: 'Werden direkt von den Projekt-Servern geladen und per Cloud-Init konfiguriert', actions: [btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load })], body: catTable.el, flush: true }),
    h('div', { class: 'mt-16' }, card({
      title: 'Eigene Images',
      actions: canTpl() ? [
        btn('Von URL', { size: 'sm', icon: 'link', onClick: async () => { await downloadDialog(node, 'import'); load(); } }),
        btn('Hochladen', { size: 'sm', icon: 'upload', kind: 'primary', onClick: async () => { if (await uploadDialog(node, 'import')) load(); } }),
      ] : null,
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
      { key: 'name', title: 'Datei', sort: (v) => volName(v.volid).toLowerCase(), search: (v) => v.volid, render: (v) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon' }, osMonogram(volName(v.volid))), h('div', null, h('div', { class: 'cell-main' }, volName(v.volid)), h('div', { class: 'cell-sub' }, v.storage))) },
      { key: 'size', title: 'Größe', align: 'right', sort: (v) => v.size, render: (v) => fmtBytes(v.size) },
      { key: 'ctime', title: 'Hinzugefügt', sort: (v) => v.ctime, render: (v) => (v.ctime ? fmtDate(v.ctime) : '–') },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (v) => h('div', { class: 'row-actions' },
          btn('VM installieren', { size: 'sm', icon: 'plus', href: `#/instances/new?source=iso&node=${enc(node)}` }),
          canTpl() ? btn('Löschen', { iconOnly: true, icon: 'trash', size: 'sm', kind: 'ghost', onClick: async () => { if (await deleteVolume(node, v)) load(); } }) : null),
      },
    ],
  });
  const load = async () => { try { table.setRows(await contentList(node, 'iso')); } catch (e) { table.setError(e); } };
  mount(el, card({
    title: 'ISO-Images',
    actions: [
      btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load }),
      canTpl() ? btn('Von URL', { size: 'sm', icon: 'link', onClick: async () => { await downloadDialog(node, 'iso'); load(); } }) : null,
      canTpl() ? btn('Hochladen', { size: 'sm', icon: 'upload', kind: 'primary', onClick: async () => { if (await uploadDialog(node, 'iso')) load(); } }) : null,
    ].filter(Boolean),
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
      { key: 'name', title: 'Vorlage', sort: (v) => volName(v.volid), search: (v) => v.volid, render: (v) => { const t = parseCtTemplate(volName(v.volid)); return h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon strong' }, osMonogram(t.os)), h('div', null, h('div', { class: 'cell-main' }, t.label), h('div', { class: 'cell-sub mono' }, volName(v.volid)))); } },
      { key: 'storage', title: 'Speicher', sort: true },
      { key: 'size', title: 'Größe', align: 'right', sort: (v) => v.size, render: (v) => fmtBytes(v.size) },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (v) => h('div', { class: 'row-actions' },
          btn('Container erstellen', { size: 'sm', icon: 'plus', href: `#/instances/new?type=ct&node=${enc(node)}` }),
          canTpl() ? btn('Löschen', { iconOnly: true, icon: 'trash', size: 'sm', kind: 'ghost', onClick: async () => { if (await deleteVolume(node, v)) load(); } }) : null),
      },
    ],
  });
  let section = 'system';
  const seg = h('div');
  const catTable = createTable({
    rowKey: (a) => a.template, search: true, searchPlaceholder: 'Katalog durchsuchen …', maxRows: 400,
    toolbar: seg,
    filter: (a) => a.section === section,
    columns: [
      { key: 'headline', title: 'Vorlage', sort: (a) => a.headline || a.template, search: (a) => `${a.headline} ${a.template} ${a.description || ''}`, render: (a) => h('div', null, h('div', { class: 'cell-main' }, a.headline || a.template), h('div', { class: 'cell-sub mono' }, a.template)) },
      { key: 'version', title: 'Version', sort: true },
      { key: 'os', title: 'Basis', sort: true },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (a) => (canTpl() ? btn('Herunterladen', { size: 'sm', icon: 'download', disabled: !stores.length, onClick: () => download(a) }) : h('span', { class: 'small muted' }, 'Nicht bereitgestellt')),
      },
    ],
  });
  const download = async (a) => {
    let storage = stores[0] && stores[0].storage;
    if (stores.length > 1) {
      const r = await formDialog({ title: `${a.headline || a.template} herunterladen`, submitText: 'Herunterladen', fields: [{ name: 'storage', label: 'Speicher', type: 'select', options: stores.map((s) => [s.storage, `${s.storage} (${fmtBytes(s.avail)} frei)`]) }] });
      if (!r) return;
      storage = r.storage;
    }
    const upid = await api.post(`/nodes/${enc(node)}/aplinfo`, { storage, template: a.template });
    toast({ kind: 'info', title: 'Download gestartet', text: a.template });
    trackTask(upid, { title: `${a.headline || a.template} herunterladen` }).then(load).catch(load);
  };
  const load = async () => {
    try {
      const [vols, s] = await Promise.all([contentList(node, 'vztmpl'), storageList(node, 'vztmpl').catch(() => [])]);
      stores = s;
      localTable.setRows(vols);
    } catch (e) { localTable.setError(e); }
  };
  const loadCatalog = async () => {
    try {
      const apl = ((await api.get(`/nodes/${enc(node)}/aplinfo`)) || []).filter((a) => (a.architecture || 'amd64') === 'amd64');
      const sections = sortBy([...new Set(apl.map((a) => a.section))], (x) => (x === 'system' ? '0' : x));
      const labels = { system: 'Betriebssysteme', turnkeylinux: 'TurnKey-Anwendungen', mail: 'Mail' };
      mount(seg, segmented(sections.map((x) => [x, labels[x] || x]), section, (v) => { section = v; catTable.rerender(); }, { size: 'sm' }));
      catTable.setRows(apl);
    } catch (e) { catTable.setError(e); }
  };
  mount(el,
    card({
      title: 'Verfügbare Vorlagen',
      actions: [
        btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: load }),
        canTpl() ? btn('Hochladen', { size: 'sm', icon: 'upload', onClick: async () => { if (await uploadDialog(node, 'vztmpl')) load(); } }) : null,
      ].filter(Boolean),
      body: localTable.el, flush: true,
    }),
    h('div', { class: 'mt-16' }, card({
      title: 'Vorlagen-Katalog', subtitle: 'Offizielle Proxmox- und TurnKey-Vorlagen',
      actions: [btn('Neu laden', { size: 'sm', icon: 'refresh', iconOnly: true, onClick: loadCatalog })],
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
      { key: 'name', title: 'Vorlage', sort: (g) => guestName(g), search: (g) => `${g.name} ${g.vmid} ${g.tags || ''}`, render: (g) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon strong' }, osMonogram(g.name)), h('div', null, h('a', { class: 'cell-main', href: `#/instance/${enc(g.node)}/${g.type}/${g.vmid}` }, guestName(g)), h('div', { class: 'cell-sub' }, `${g.type === 'qemu' ? 'VM' : 'Container'} · ID ${g.vmid}`))) },
      { key: 'node', title: 'Host', sort: true },
      { key: 'maxcpu', title: 'vCPU', align: 'right', sort: true },
      { key: 'maxmem', title: 'RAM', align: 'right', sort: true, render: (g) => fmtBytes(g.maxmem) },
      { key: 'maxdisk', title: 'Disk', align: 'right', sort: true, render: (g) => fmtBytes(g.maxdisk) },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (g) => h('div', { class: 'row-actions' },
          g.type === 'qemu' ? btn('Instanz erstellen', { size: 'sm', icon: 'plus', href: `#/instances/new?template=${g.vmid}` }) : btn('Klonen', { size: 'sm', icon: 'copy', onClick: () => cloneGuest(g) }),
          menuButton('Weitere', () => guestMenuItems(g, { includePower: false, onDeleted: () => resources.refresh() }), { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' })),
      },
    ],
  });
  const unsub = resources.subscribe((d) => table.setRows(resources.guests(scope.rows(d)).filter((g) => g.template)));
  ctx.onCleanup(unsub);
  mount(el, card({ title: 'VM- und Container-Vorlagen', subtitle: scope.node || 'Vorlagen aller Hosts', body: table.el, flush: true }));
}

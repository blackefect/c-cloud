// Systems the appliance is connected to. One table shows them all, whatever they are: Proxmox VE and the devices of the plugins.
// Devices also share dialog, menu and header of their pages.

import {
  h, mount, btn, card, icon, iconBtn, moreMenu, menuButton, refreshBtn, statusEl, createTable, errorBox, emptyState, formDialog, confirmAction, pageHeader,
} from '../ui.js';
import { can, cloud } from '../api.js';
import { extensions } from '../plugins.js';
import { enc } from '../util.js';

const modify = () => can('appliance', 'Sys.Modify');
const INVENTORY = ['Hosts & Cluster', '#/connections'];

/** Address of the user interface of a system. */
export const webAddress = ({ host, port }, usual = 443) => `https://${host.includes(':') ? `[${host}]` : host}${port === usual ? '' : `:${port}`}/`;

/* ------------------------------------------------------------------------
   Table with all kinds of systems
   ------------------------------------------------------------------------ */
const RANK = { err: 0, warn: 1, ok: 2 };
const lines = (main, sub, title) => h('div', { title }, main, sub ? h('div', { class: 'cell-sub' }, sub) : null);

/** „host:port nicht erreichbar (reason)“ -> reason, as the address is in the same row. */
const reason = (note) => note.replace(/^.* nicht erreichbar \((?:\[Errno -?\d+\] )?(.*)\)\s*$/, '$1');

/**
 * A click on a row opens the page of the system, a right click or „…“ its menu. Rows:
 *   key, name, address, href, icon    `href`: its page in the appliance
 *   type, detail                      [first line, second line]
 *   version
 *   state                             { label, kind, note, title, pulse }
 *   menu()                            menu entries
 *   parent                            row of the cluster a host belongs to
 *   words                             more text for the search
 */
export function systemTable() {
  const closed = new Set();
  let [type, nested, known] = ['', false, ''];
  const own = (r) => r.parent || r; // hosts stay below their cluster, however the table is sorted
  const types = h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Typ', onchange: () => { type = types.value; table.rerender(); } });
  const toggle = (r) => {
    if (!nested || r.parent) return null;
    if (!r.children) return h('span', { class: 'sys-toggle' });
    const open = !closed.has(r.key);
    const b = iconBtn(open ? 'Hosts ausblenden' : 'Hosts einblenden', open ? 'chevronDown' : 'chevronRight', () => { if (open) closed.add(r.key); else closed.delete(r.key); table.rerender(); }, { kind: 'ghost', size: 'xs' });
    b.classList.add('sys-toggle');
    b.setAttribute('aria-expanded', String(open));
    return b;
  };
  const table = createTable({
    rowKey: (r) => r.key, search: true, searchPlaceholder: 'Name, Adresse, Typ …', searchExtra: (r) => [r.address, ...r.type, r.version, r.state.label, r.words].join(' '), toolbar: types,
    empty: 'Noch keine Systeme verbunden.', filter: (r) => (!type || own(r).type[0] === type) && !closed.has(r.parent?.key),
    onRowClick: (r) => { location.hash = r.href; }, rowMenu: (r) => r.menu(), rowClass: (r) => r.parent && 'sys-sub', rowActions: (r) => moreMenu(r.menu),
    columns: [
      { key: 'name', title: 'Name', sort: (r) => own(r).name, render: (r) => h('div', { class: 'cell-flex' }, toggle(r), h('span', { class: ['cell-icon', !r.parent && 'vm'] }, icon(r.icon, 16)), lines(h('a', { class: 'cell-main', href: r.href }, r.name), r.address)) },
      { key: 'state', title: 'Status', sort: (r) => RANK[own(r).state.kind] ?? 3, render: ({ state: s }) => lines(statusEl(s.label, s.kind, s.pulse), s.note && h('span', { class: 'sys-note' }, reason(s.note)), s.title || s.note) },
      { key: 'type', title: 'Typ', className: 'nowrap', sort: (r) => own(r).type[0], render: (r) => lines(...r.type) },
      { key: 'version', title: 'Version', render: (r) => r.version || h('span') },
      { key: 'detail', title: 'Details', className: 'nowrap', render: (r) => (r.detail ? lines(...r.detail) : h('span')) },
    ],
  });
  return {
    el: table.el,
    setRows(rows) {
      nested = rows.some((r) => r.parent);
      rows.forEach((r) => { if (r.parent) r.parent.children = true; });
      const names = [...new Set(rows.map((r) => own(r).type[0]))];
      if (known !== names.join()) { // an open list stays as it is
        known = names.join();
        if (!names.includes(type)) type = '';
        mount(types, h('option', { value: '' }, 'Alle Typen'), names.map((name) => h('option', { value: name, selected: name === type }, name)));
        types.classList.toggle('hidden', names.length < 2);
      }
      table.setRows(rows);
    },
  };
}

/** Button to connect another system; `pve`: how to add a Proxmox VE host, { href } or { onClick }. */
export function addButton(kinds, pve, done) {
  if (!modify()) return null;
  if (!kinds.length) return btn('Host hinzufügen', { kind: 'primary', icon: 'plus', ...pve });
  return menuButton('Hinzufügen', [
    { label: 'Proxmox-VE-Host oder -Cluster', icon: 'server', ...pve },
    ...kinds.map((kind) => ({ label: kind.device, icon: kind.icon, onClick: async () => { if (await connect(kind)) await done(); } })),
  ], { kind: 'primary', icon: 'plus' });
}

/** Selection of a system of the same kind, null if there is only one. */
export const devicePicker = (entries, id, label, open) => (entries.length < 2 ? null
  : h('select', { class: 'input', style: { width: 'auto', maxWidth: '100%' }, 'aria-label': label, value: id, onchange: (e) => open(e.target.value) },
    entries.map((e) => h('option', { value: e.id }, e.name))));

/** Header of the page of a system. `subtitle`: what it is and where; `menu`: entries of „Aktionen“. */
export const systemHeader = ({ name, icon: ic, status, subtitle, picker, refresh, actions, menu }) => pageHeader({
  title: name, icon: ic, status, crumbs: [INVENTORY, [name]],
  subtitle: subtitle.filter(Boolean).flatMap((part, i) => (i ? [h('span', { class: 'sep' }), part] : [part])),
  actions: [picker, refresh ? refreshBtn(refresh) : null, actions, menu.length ? menuButton('Aktionen', menu) : null],
});

export const externalLink = (href) => h('a', { href, target: '_blank', rel: 'noopener' }, href.replace(/\/$/, ''));

/* ------------------------------------------------------------------------
   Devices of the plugins
   ------------------------------------------------------------------------ */

/**
 * The kinds of devices the plugins add (extension point „hosts“). GET /cloud/<id> lists the devices, #/<id>/<device> is the page of one.
 *   id, title, icon       e.g. docker, Docker
 *   device                what one is called, e.g. Docker-Host
 *   none, about           title and text of the page while there is none
 *   connect(entry?)       dialog that adds one or changes its connection; returns the saved entry or null
 *   removal               what the question before the removal of one explains
 *   check(entry)          asks the device: { version, note, warning, detail: [line, line] }; fails if it does not answer
 *   web(entry)            address of its own user interface
 *   type(entry)           second line of the column „Typ“
 *   items(entry, done)    more menu entries for administrators
 *   changed()             called after a device was added, changed or removed
 */
export const deviceKinds = async () => (await Promise.all(extensions('hosts').map((kind) => Promise.resolve(kind).catch((e) => { console.error(e); return null; })))).filter(Boolean);

async function connect(kind, entry) {
  const saved = await kind.connect(entry);
  if (saved) kind.changed?.();
  return saved;
}

async function remove(kind, entry) {
  const done = await confirmAction({ title: `${entry.name} entfernen?`, message: kind.removal, confirmText: 'Entfernen', done: `${entry.name} entfernt` }, () => cloud.del(`/cloud/${kind.id}/${entry.id}`));
  if (done) kind.changed?.();
  return done;
}

/** Menu of a device, the same everywhere; `open`: with its page, `add`: with an entry for another device. */
function deviceMenu(kind, entry, { open, add, changed, removed = changed }) {
  const web = kind.web?.(entry);
  return [
    open && { label: 'Öffnen', icon: kind.icon, href: `#/${kind.id}/${enc(entry.id)}` },
    web && { label: 'Weboberfläche öffnen', icon: 'external', href: web, target: '_blank' },
    ...(modify() ? [
      ...(kind.items?.(entry, changed) || []),
      { label: 'Verbindung bearbeiten', icon: 'edit', onClick: async () => { if (await connect(kind, entry)) await changed(); } },
      add && { label: `${kind.device} hinzufügen`, icon: 'plus', onClick: add },
      'sep',
      { label: 'Aus Inventar entfernen', icon: 'trash', danger: true, onClick: async () => { if (await remove(kind, entry)) await removed(); } },
    ] : []),
  ].filter(Boolean);
}

/** State of a device for the table: `answer` of check(), { error } or nothing yet. */
function deviceState(answer) {
  if (!answer) return { label: 'Wird geprüft', kind: 'warn', pulse: true };
  const { error, warning, note } = answer;
  if (error) return { label: [502, 504].includes(error.status) ? 'Nicht erreichbar' : 'Gestört', kind: 'err', note: error.message };
  return warning ? { label: warning, kind: 'warn', note } : { label: 'Verbunden', kind: 'ok', note };
}

/** Rows for the devices of all plugins. Every device is asked for its state, `show` is called after each answer. */
export function deviceRows(kinds, show) {
  const answers = new Map(); // key -> { at, … }
  const asking = new Map(); // key -> latest question; only its answer counts
  let devices = [];
  async function ask({ key, kind, entry }, fresh) {
    if (!fresh && (asking.has(key) || Date.now() - (answers.get(key)?.at || 0) < 30000)) return;
    const question = Symbol(key);
    asking.set(key, question);
    const answer = await kind.check(entry).catch((error) => ({ error }));
    if (asking.get(key) !== question) return;
    asking.delete(key);
    answers.set(key, { ...answer, at: Date.now() });
    show();
  }
  /** Reads the lists; returns the errors. */
  async function load(fresh) {
    const errors = [];
    const lists = await Promise.all(kinds.map(async (kind) => {
      try { return (await cloud.get(`/cloud/${kind.id}`)).map((entry) => ({ key: `${kind.id}/${entry.id}`, kind, entry })); } catch (e) { errors.push(e); return []; }
    }));
    devices = lists.flat();
    devices.forEach((device) => ask(device, fresh));
    return errors;
  }
  const changed = async () => { await load(true); show(); };
  return {
    load,
    rows: () => devices.map(({ key, kind, entry }) => {
      const answer = answers.get(key);
      return {
        key, name: entry.name, icon: kind.icon, address: `${entry.host}:${entry.port}`, href: `#/${kind.id}/${enc(entry.id)}`, type: [kind.title, kind.type?.(entry)],
        version: /\d\S*/.exec(answer?.version || entry.version || '')?.[0], state: deviceState(answer), detail: answer?.detail, menu: () => deviceMenu(kind, entry, { open: true, changed }),
      };
    }),
  };
}

/**
 * Start of the page of a device: finds the one of the address, null if there is none (the page then says so).
 * header({ tab, refresh, actions, note }) is the header of the page; it asks the device for its state every 30 seconds.
 */
export async function openDevice(ctx, kind) {
  ctx.setTitle(kind.title);
  const entries = await cloud.get(`/cloud/${kind.id}`);
  if (!ctx.alive) return null;
  const open = (id, tab) => ctx.openPage(`/${kind.id}/${enc(id)}${tab ? `/${tab}` : ''}`);
  const add = async () => { const saved = await connect(kind); if (saved) open(saved.id); };
  const entry = ctx.params.id ? entries.find((e) => e.id === ctx.params.id) : entries[0];
  if (!entry) {
    mount(ctx.el, pageHeader({ title: kind.title, icon: kind.icon, crumbs: [INVENTORY, [kind.title]] }), card({ body: ctx.params.id
      ? emptyState({ icon: kind.icon, title: 'Nicht gefunden', text: 'Dieser Eintrag wurde aus dem Inventar entfernt.', action: btn('Zu „Hosts & Cluster“', { href: INVENTORY[1] }) })
      : emptyState({ icon: kind.icon, title: kind.none, text: kind.about, action: modify() ? btn(`${kind.device} hinzufügen`, { kind: 'primary', icon: 'plus', onClick: add }) : null }) }));
    return null;
  }
  ctx.setTitle(entry.name);
  return {
    entry,
    header({ tab, refresh, actions, note }) {
      const status = h('span');
      const show = (answer) => { const s = deviceState(answer); mount(status, statusEl(s.label, s.kind, s.pulse)); status.title = s.note || ''; };
      show();
      const ask = ctx.poll(async () => show(await kind.check(entry).catch((error) => ({ error }))), 30000);
      const web = kind.web?.(entry);
      return systemHeader({
        name: entry.name, icon: kind.icon, status, actions,
        subtitle: [String(entry.version || '').startsWith(kind.title) ? entry.version : `${kind.title} ${entry.version || ''}`, note, web ? externalLink(web) : `${entry.host}:${entry.port}`],
        picker: devicePicker(entries, entry.id, kind.device, (id) => open(id, tab)),
        refresh: () => { ask(); return refresh(); },
        menu: deviceMenu(kind, entry, { add, changed: () => open(entry.id, tab), removed: () => { location.hash = INVENTORY[1]; } }),
      });
    },
  };
}

/** The devices of all plugins for the page „Hosts“; load() fills it. */
export function deviceSection(kinds) {
  const el = h('div', { class: 'mt-16' });
  const table = systemTable();
  const content = card({ title: 'Weitere Systeme', flush: true, body: table.el });
  const show = () => table.setRows(devices.rows());
  const devices = deviceRows(kinds, show);
  const load = async () => {
    const errors = await devices.load();
    show();
    mount(el, errors.map((e) => errorBox(e, load)), devices.rows().length ? content : null);
  };
  return { el, load };
}

/**
 * Adds a device or changes the connection of one (`entry`): address first, then certificate and credentials.
 *   name            what it is, e.g. "pfSense"; `icon`, `placeholder`, `port`, `intro` for the first step
 *   certificates    where the device shows its certificate
 *   fields, values  of the credentials
 *   save(values)    sends name, host, port, fingerprint and credentials
 */
export async function connectDialog({ name, icon: ic, placeholder = '10.0.0.1', example, port = 443, intro, certificates, fields, entry, save }) {
  const title = entry ? 'Verbindung bearbeiten' : `${name} hinzufügen`;
  const address = await formDialog({
    title, icon: ic, submitText: 'Zertifikat abrufen', values: entry, intro: entry ? null : intro,
    fields: [
      { name: 'name', label: 'Anzeigename', optional: true, placeholder: example },
      { name: 'host', label: 'Hostname oder IP-Adresse', required: true, placeholder, half: true },
      { name: 'port', label: 'Port', type: 'number', min: 1, max: 65535, value: port, required: true, half: true },
    ],
    onSubmit: async (v) => ({ ...v, fingerprint: (await cloud.post('/cloud/connections/probe', { host: v.host, port: v.port })).fingerprint }),
  });
  if (!address) return null;
  const known = entry?.fingerprint === address.fingerprint;
  return formDialog({
    title, icon: ic, submitText: 'Prüfen und speichern', done: entry ? 'Verbindung gespeichert' : `${name} hinzugefügt`, values: entry,
    intro: h('div', null, h('strong', null, `${address.host} · Port ${address.port}`),
      h('p', null, known ? 'Das Zertifikat ist unverändert.' : `Bitte den SHA-256-Fingerabdruck mit dem Zertifikat des Geräts vergleichen (${certificates}).`),
      h('div', { class: 'mono small', style: { overflowWrap: 'anywhere' } }, address.fingerprint)),
    fields, onSubmit: (v) => save({ ...address, ...v }),
  });
}

/** Field for a secret; an entry keeps the stored one if it stays empty. */
export const secretField = (field, entry) => ({
  type: 'password', ...field, required: !entry, optional: !!entry, autocomplete: 'off', help: entry ? 'Leer lassen, um den gespeicherten Wert zu behalten.' : field.help,
});

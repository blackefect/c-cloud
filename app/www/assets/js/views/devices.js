// Devices that plugins connect to beside Proxmox VE: dialog for address, certificate and credentials, selection, list

import { h, mount, btn, card, icon, menuButton, errorBox, formDialog, confirmAction } from '../ui.js';
import { cloud } from '../api.js';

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

/** Selection of a device, null if there is only one. */
export const devicePicker = (entries, id, label, open) => (entries.length < 2 ? null
  : h('select', { class: 'input', style: { width: 'auto', maxWidth: '100%' }, 'aria-label': label, value: id, onchange: (e) => open(e.target.value) },
    entries.map((e) => h('option', { value: e.id }, e.name))));

/** Asks before the entry of a device is removed. */
export const removeDevice = (path, entry, message) => confirmAction({ title: `${entry.name} entfernen?`, message, confirmText: 'Entfernen', done: `${entry.name} entfernt` }, () => cloud.del(`${path}/${entry.id}`));

/** Part of the page „Hosts & Cluster“ with the devices of a plugin; `edit(entry)` and `remove(entry)` are left out for readers. */
export async function deviceCard(el, { path, title, icon: ic, meta, edit, remove }) {
  const reload = () => deviceCard(el, { path, title, icon: ic, meta, edit, remove });
  const after = (fn) => async (entry) => { if (await fn(entry)) await reload(); };
  try {
    const entries = await cloud.get(`/cloud${path}`);
    mount(el, entries.length ? card({ title, flush: true, body: entries.map((e) => h('div', { class: 'inv-row' }, icon(ic, 18),
      h('div', { class: 'grow', style: { overflowWrap: 'anywhere' } }, h('a', { class: 'strong', href: `#${path}/${e.id}` }, e.name), h('div', { class: 'meta' }, meta(e))),
      btn('Öffnen', { size: 'sm', href: `#${path}/${e.id}` }),
      edit ? menuButton('Aktionen', [
        { label: 'Verbindung bearbeiten', icon: 'edit', onClick: () => after(edit)(e) }, 'sep',
        { label: 'Aus Inventar entfernen', icon: 'trash', danger: true, onClick: () => after(remove)(e) },
      ]) : null)) }) : null);
  } catch (e) { mount(el, errorBox(e, reload)); }
}

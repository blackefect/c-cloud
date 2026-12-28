// Appliance management (similar to the VAMI of a vCenter): container, name, certificate,
// configuration backup. The network address is set by the container host (Docker).

import { h, mount, btn, card, pageHeader, toastOk, alertBox, kv, loading, errorBox, formDialog } from '../ui.js';
import { cloud, can } from '../api.js';
import { download, fmtUptime, fmtDate } from '../util.js';
import { certName } from './common.js';
import { updateCard } from './updates.js';

const RUNTIME = { docker: 'Docker-Container', host: 'direkt auf dem Host (Entwicklung)' };

async function editName(info, reload) {
  if (await formDialog({
    title: 'Name der Appliance', icon: 'edit', values: info,
    fields: [{ name: 'brand', label: 'Name', required: true, pattern: /^.{1,40}$/, patternMsg: 'höchstens 40 Zeichen', help: 'Kopfzeile, Browser-Tab, Authenticator-Apps' }],
    onSubmit: (v) => cloud.put('/cloud/appliance/settings', v),
    done: ['Gespeichert', 'Der neue Name erscheint nach dem Neuladen der Seite.'],
  })) reload();
}

async function changeCertificate(info) {
  const r = await formDialog({
    title: 'Zertifikat ändern', icon: 'lock', size: 'lg', submitText: 'Zertifikat übernehmen',
    values: { mode: 'self-signed', names: (info.names || []).join(', ') || location.hostname },
    fields: [
      { name: 'mode', label: 'Art', type: 'segmented', options: [['self-signed', 'Selbst signiert'], ['custom', 'Eigenes Zertifikat']] },
      { name: 'names', label: 'Adressen (DNS-Namen und/oder IP-Adressen)', type: 'textarea', rows: 3, required: true, showIf: (v) => v.mode === 'self-signed', help: 'Mehrere durch Komma oder Zeilenumbruch trennen' },
      { name: 'cert', label: 'Zertifikat (PEM, ggf. mit Zwischenzertifikaten)', type: 'textarea', rows: 6, mono: true, required: true, showIf: (v) => v.mode === 'custom' },
      { name: 'key', label: 'Privater Schlüssel (PEM, unverschlüsselt)', type: 'textarea', rows: 6, mono: true, required: true, showIf: (v) => v.mode === 'custom' },
      { type: 'info', content: alertBox('info', 'Das neue Zertifikat ist sofort aktiv; die Seite wird danach neu geladen und der Browser fragt ggf. erneut nach.') },
    ],
    onSubmit: (v) => cloud.post('/cloud/appliance/certificate', v),
  });
  if (r) setTimeout(() => location.reload(), 1500);
}

const exportConfig = () => formDialog({
  title: 'Konfiguration sichern', icon: 'download', submitText: 'Sicherung herunterladen',
  intro: 'Die Sicherung enthält die komplette Konfiguration: Benutzer mit Passwort-Hashes und 2FA, Hosts mit ihren API-Tokens, Mandanten, SSH-Schlüssel und Einstellungen. Sie wird mit dem Kennwort verschlüsselt (AES-256, HMAC-SHA256) – ohne dieses Kennwort ist sie nicht wiederherstellbar.',
  fields: [
    { name: 'password', label: 'Ihr Passwort (zur Bestätigung)', type: 'password', required: true, autocomplete: 'current-password' },
    { name: 'passphrase', label: 'Kennwort der Sicherung (mind. 10 Zeichen)', type: 'password', required: true, autocomplete: 'new-password',
      validate: (x) => (x.length < 10 ? 'mindestens 10 Zeichen' : null) },
    { name: 'passphrase2', label: 'Kennwort wiederholen', type: 'password', required: true, autocomplete: 'new-password',
      validate: (x, v) => (x !== v.passphrase ? 'stimmt nicht überein' : null) },
  ],
  onSubmit: async (v) => {
    const r = await cloud.post('/cloud/appliance/export', { password: v.password, passphrase: v.passphrase });
    download(r.filename, Uint8Array.from(atob(r.data), (x) => x.charCodeAt(0)), 'application/octet-stream');
    toastOk('Sicherung erstellt', r.filename);
  },
});

export default async function appliancePage(ctx) {
  ctx.setTitle('Appliance');
  const body = h('div', null, loading());
  mount(ctx.el, pageHeader({ title: 'Appliance', icon: 'settings', subtitle: 'Zustand, Einstellungen und Sicherung der PVE Cloud Appliance' }), body);
  const modify = can('appliance', 'Sys.Modify');
  const load = async () => {
    let info; let updates;
    try { [info, updates] = await Promise.all([cloud.get('/cloud/appliance'), cloud.get('/cloud/updates')]); } catch (e) { mount(body, errorBox(e, load)); return; }
    if (!ctx.alive) return;
    const cert = info.certificate || {};
    const setup = info.setup || {};
    mount(body, h('div', { class: 'grid grid-main-side' },
      h('div', { class: 'flex-col gap-16' },
        card({
          title: 'Allgemein',
          actions: modify ? [btn('Bearbeiten', { icon: 'edit', size: 'sm', onClick: () => editName(info, load) })] : null,
          body: kv([
            ['Name', info.brand],
            ['Netzwerk', 'vom Container-Host vorgegeben (Docker)'],
            ['Ersteinrichtung', setup.completed ? `${fmtDate(setup.completed)}${setup.by ? ` durch ${setup.by}` : ''}` : 'nicht abgeschlossen'],
          ]),
        }),
        updateCard(updates, modify, load),
        card({
          title: 'Konfigurationssicherung',
          subtitle: 'Alles, was die Appliance weiß, liegt im Daten-Volume des Containers',
          actions: modify ? [btn('Sicherung herunterladen', { icon: 'download', size: 'sm', kind: 'primary', onClick: exportConfig })] : null,
          body: h('div', { class: 'flex-col gap-8' },
            h('p', null, 'Die Instanzen laufen unabhängig von der Appliance weiter. Geht der Container samt Volume verloren, stellen Sie mit einer Sicherung alles wieder her:'),
            h('ol', { class: 'small', style: { margin: 0, paddingLeft: '18px', lineHeight: '1.7' } },
              h('li', null, 'Neuen Container mit leerem Volume starten (', h('code', null, './deploy.sh'), ').'),
              h('li', null, 'Im Einrichtungsassistenten „Aus Sicherung wiederherstellen“ wählen, Datei und Kennwort angeben.')),
            alertBox('info', h('span', null, 'Zusätzlich empfiehlt sich eine regelmäßige Sicherung des Docker-Volumes ', h('code', null, 'pve-cloud-data'), ' bzw. des Docker-Hosts.'))),
        })),
      h('div', { class: 'flex-col gap-16' },
        card({
          title: 'Übersicht',
          body: kv([
            ['Version', info.version],
            updates.image && updates.image !== info.version ? ['Container-Image', updates.image] : null,
            ['Betrieb', RUNTIME[info.runtime] || info.runtime],
            ['Container', info.hostname],
            ['Laufzeit', fmtUptime(info.uptime)],
            ['Daten', h('code', null, info.state_dir)],
            ['Verbindungen', String(info.connections)],
            ['SSO-Benutzer', String(info.users)],
          ]),
        }),
        card({
          title: 'Zertifikat',
          subtitle: 'HTTPS-Zertifikat der Appliance',
          actions: modify ? [btn('Ändern', { icon: 'edit', size: 'sm', onClick: () => changeCertificate(info) })] : null,
          body: cert.error ? alertBox('danger', cert.error) : h('div', { class: 'flex-col gap-8' },
            kv([
              ['Ausgestellt für', certName(cert.subject)],
              ['Aussteller', certName(cert.issuer)],
              ['Gültig bis', cert.not_after || '–'],
              ['Adressen', (info.names || []).join(', ') || '–'],
            ]),
            h('div', { class: 'small muted' }, 'SHA-256-Fingerabdruck'),
            h('div', { class: 'fp' }, cert.fingerprint || '–')),
        }))));
  };
  ctx.poll(load, 30000);
}

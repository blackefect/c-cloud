// Docker: connection to a host

import { h, alertBox, formDialog, secretBox, toastOk } from '/assets/js/ui.js';
import { cloud } from '/assets/js/api.js';
import { secretField } from '/assets/js/views/devices.js';
import { apiOf } from './client.js';

const PORTS = { ssh: 22, tls: 2376, tcp: 2375 };
const KINDS = { ssh: 'SSH', tls: 'TLS', tcp: 'TCP ohne Verschlüsselung' };

/** Adds a host or changes its connection: address first, then what this kind of connection needs. */
async function connect(entry) {
  const title = entry ? 'Verbindung bearbeiten' : 'Docker-Host hinzufügen';
  const save = (v) => (entry ? cloud.put(apiOf(entry.id), v) : cloud.post('/cloud/docker', v));
  const done = entry ? 'Verbindung gespeichert' : 'Docker-Host hinzugefügt';
  const is = (kind) => (v) => v.kind === kind;
  const first = await formDialog({
    title, icon: 'container', submitText: 'Weiter', values: entry,
    fields: [
      { name: 'kind', label: 'Verbindung', type: 'segmented', options: [['ssh', 'SSH (empfohlen)'], ['tls', 'TLS-Zertifikat'], ['tcp', 'Unverschlüsselt']], value: 'ssh', onChange: (kind, form) => { if (Object.values(PORTS).includes(form.get('port'))) form.set('port', PORTS[kind]); } },
      { name: 'name', label: 'Anzeigename', optional: true, placeholder: 'z. B. Docker Berlin' },
      { name: 'host', label: 'Hostname oder IP-Adresse', required: true, placeholder: '10.0.0.20', half: true },
      { name: 'port', label: 'Port', type: 'number', min: 1, max: 65535, value: PORTS.ssh, required: true, half: true },
      { name: 'user', label: 'SSH-Benutzer', required: true, value: 'root', showIf: is('ssh'), help: 'root oder ein Benutzer der Gruppe „docker“.' },
      { type: 'info', showIf: is('ssh'), content: 'Auf dem Host ist nichts zu installieren. Die Appliance meldet sich mit einem eigenen Schlüssel an, der dort ausschließlich den Zugriff auf Docker erlaubt.' },
      { type: 'info', showIf: is('tls'), content: 'Für Hosts, deren Docker-Dienst mit --tlsverify auf einem TCP-Port lauscht. Benötigt werden Client-Zertifikat und Schlüssel (cert.pem, key.pem).' },
      { type: 'info', showIf: is('tcp'), content: alertBox('warning', 'Wer diesen Port erreicht, hat ohne Anmeldung volle Kontrolle über den Host. Nur in einem abgeschotteten Netz verwenden.') },
    ],
    onSubmit: async (v) => {
      if (v.kind === 'tcp') return { saved: await save(v) };
      if (v.kind === 'tls') return { ...v, ...await cloud.post('/cloud/connections/probe', { host: v.host, port: v.port }) };
      return { ...v, ...await cloud.post('/cloud/docker/probe', { host: v.host, port: v.port }) };
    },
  });
  if (!first) return null;
  if (first.saved) { toastOk(done); return first.saved; }
  const known = entry?.fingerprint === first.fingerprint;
  const what = first.kind === 'ssh' ? 'SSH-Host-Schlüssel' : 'Zertifikat';
  return formDialog({
    title, icon: 'container', submitText: 'Prüfen und speichern', done, size: first.kind === 'ssh' ? 'lg' : null,
    intro: h('div', { class: 'flex-col gap-12' },
      h('div', null, h('strong', null, `${first.host} · Port ${first.port}`),
        h('p', null, known ? `Der Fingerabdruck (${what}) ist unverändert.` : first.kind === 'ssh' ? 'Bitte den Fingerabdruck vergleichen. Auf dem Host zeigt ihn dieser Befehl:' : 'Bitte den SHA-256-Fingerabdruck mit dem Server-Zertifikat des Docker-Dienstes vergleichen.'),
        known || first.kind !== 'ssh' ? null : h('div', { class: 'mono small' }, `ssh-keygen -lf /etc/ssh/ssh_host_${first.hostkey.startsWith('ssh-ed25519') ? 'ed25519' : first.hostkey.startsWith('ecdsa') ? 'ecdsa' : 'rsa'}_key.pub`),
        h('div', { class: 'mono small strong mt-8', style: { overflowWrap: 'anywhere' } }, first.fingerprint)),
      first.kind === 'ssh' ? h('div', null, h('p', null, `Einmalig auf dem Host als ${first.user} ausführen, damit sich die Appliance anmelden darf:`), secretBox(first.command)) : null),
    fields: first.kind === 'ssh' ? [] : [
      secretField({ name: 'cert', label: 'Client-Zertifikat (cert.pem)', type: 'textarea', mono: true, rows: 5, placeholder: '-----BEGIN CERTIFICATE-----' }, entry?.kind === 'tls' && entry),
      secretField({ name: 'key', label: 'Privater Schlüssel (key.pem)', type: 'textarea', mono: true, rows: 5, placeholder: '-----BEGIN PRIVATE KEY-----', help: 'Bleibt auf der Appliance und wird nie an den Browser übertragen.' }, entry?.kind === 'tls' && entry),
    ],
    onSubmit: (v) => save({ ...first, ...v }),
  });
}

export const docker = {
  id: 'docker', title: 'Docker', icon: 'container', device: 'Docker-Host', none: 'Noch kein Docker-Host verbunden',
  about: 'Container, Compose-Stacks, Images, Volumes und Netzwerke mehrerer Docker-Hosts an einer Stelle verwalten – ohne Agent auf den Hosts.',
  removal: 'Die Appliance löscht nur ihren Eintrag und die Zugangsdaten. Container und Stacks laufen auf dem Host weiter.',
  connect, type: (e) => KINDS[e.kind],
  async check(e) {
    const info = await cloud.get(`${apiOf(e.id)}/api/info`);
    return { version: info.ServerVersion, detail: [`${info.Containers} Container`, `${info.ContainersRunning} aktiv`] };
  },
};

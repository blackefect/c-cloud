// Appliance management (similar to the VAMI of a vCenter): own guest, high availability, backup, certificate

import { h, mount, btn, card, pageHeader, toastOk, alertBox, badge, statusEl, kv, loading, errorBox, formDialog, confirmDialog, meter } from '../ui.js';
import { cloud, api, can } from '../api.js';
import { fmtBytes, fmtUptime, fmtDate } from '../util.js';

const enc = encodeURIComponent;
const cn = (dn) => { const m = /commonName=([^,]+)/.exec(dn || ''); return m ? m[1] : (dn || '–'); };

function guestCard(info) {
  const g = info.guest;
  if (!g) {
    return card({
      title: 'Gast der Appliance',
      body: alertBox('warning', info.deployed
        ? 'Die Appliance findet ihren eigenen Gast nicht im Inventar. Ist der Host, auf dem sie läuft, als Verbindung hinzugefügt?'
        : 'Diese Instanz wurde nicht mit dem Bereitstellungsskript installiert (Entwicklungs- oder Testbetrieb). Hochverfügbarkeit und Backup der Appliance sind deshalb nicht verfügbar.'),
    });
  }
  return card({
    title: 'Gast der Appliance',
    subtitle: g.verified ? 'Über MAC-Adresse eindeutig erkannt' : null,
    body: h('div', { class: 'flex-col gap-12' },
      kv([
        ['Instanz', h('a', { href: `#/instance/${enc(g.node)}/${g.type}/${g.vmid}` }, `${g.type === 'lxc' ? 'Container' : 'VM'} ${g.vmid}${g.name ? ` (${g.name})` : ''}`)],
        ['Läuft auf', h('span', null, h('a', { href: `#/node/${enc(g.node)}` }, g.node), g.connection_name && g.connection_name !== g.node ? [' · ', h('a', { href: `#/connection/${enc(g.connection)}` }, g.connection_name)] : null)],
        ['Status', g.status === 'running' ? statusEl('Läuft', 'ok') : statusEl(g.status || '–', 'warn')],
      ]),
      g.maxmem ? meter({ frac: (g.mem || 0) / g.maxmem, label: 'Arbeitsspeicher', text: `${fmtBytes(g.mem || 0)} von ${fmtBytes(g.maxmem)}` }) : null,
      g.maxdisk ? meter({ frac: (g.disk || 0) / g.maxdisk, label: 'Disk', text: `${fmtBytes(g.disk || 0)} von ${fmtBytes(g.maxdisk)}` }) : null),
  });
}

function haCard(info, reload) {
  const ha = info.ha;
  if (!ha) return null;
  const modify = can('appliance', 'Sys.Modify');
  const actions = [];
  if (modify && ha.enabled) {
    actions.push(btn('HA deaktivieren', {
      size: 'sm', kind: 'danger-outline', icon: 'x',
      onClick: async () => {
        if (!(await confirmDialog({ title: 'Hochverfügbarkeit der Appliance deaktivieren?', message: 'Fällt der Host aus, wird die Appliance nicht mehr automatisch auf einem anderen Knoten gestartet.', confirmText: 'Deaktivieren', danger: true }))) return;
        const r = await cloud.del('/cloud/appliance/ha');
        toastOk('HA deaktiviert', (r.log || []).join('\n'));
        reload();
      },
    }));
  } else if (modify && ha.possible) {
    actions.push(btn('HA aktivieren', {
      size: 'sm', kind: 'primary', icon: 'shield',
      onClick: async () => {
        const r = await cloud.post('/cloud/appliance/ha');
        toastOk('Hochverfügbarkeit aktiviert', (r.log || []).join('\n'));
        reload();
      },
    }));
  }
  return card({
    title: 'Hochverfügbarkeit',
    subtitle: 'Neustart der Appliance auf einem anderen Knoten bei Ausfall (Proxmox VE HA)',
    actions,
    body: h('div', { class: 'flex-col gap-12' },
      h('div', null, ha.enabled ? statusEl('Aktiv', 'ok') : ha.possible ? statusEl('Möglich, nicht aktiv', 'warn') : statusEl('Nicht verfügbar', 'off')),
      kv([
        ['HA-Ressource', h('span', { class: 'mono' }, ha.sid)],
        ['Cluster', ha.cluster ? `${ha.cluster} (${ha.nodes} Knoten${ha.quorate ? ', Quorum' : ', ohne Quorum'})` : 'kein Cluster (Einzelhost)'],
        ha.resource ? ['Zustand', `${ha.resource.state || '–'}${ha.resource.group ? ` · Gruppe ${ha.resource.group}` : ''}`] : null,
        ha.storages.length ? ['Speicher', h('span', null, ha.storages.map((s) => h('span', null, badge(`${s.storage} (${s.type || '?'})`, s.shared ? 'success' : null), ' ')))] : null,
        ha.needs_replication ? ['Replikation', ha.replication.length ? ha.replication.map((r) => `${r.id} → ${r.target} (${r.schedule})`).join(', ') : 'wird beim Aktivieren eingerichtet'] : null,
      ]),
      ...(ha.reasons || []).map((r) => alertBox('info', r))),
  });
}

function backupCard(info, reload) {
  const b = info.backup;
  if (!b) return null;
  const g = info.guest;
  const modify = can('appliance', 'Sys.Modify');
  const create = async () => {
    const storages = ((await api.get(`/nodes/${enc(g.node)}/storage`, { content: 'backup', enabled: 1 })) || []).map((s) => [s.storage, `${s.storage} (${s.type}${s.avail ? `, ${fmtBytes(s.avail)} frei` : ''})`]);
    const r = await formDialog({
      title: 'Backup der Appliance einrichten', icon: 'archive', submitText: 'Einrichten',
      intro: 'Legt einen täglichen Backup-Job (Snapshot-Modus, zstd) für den Gast der Appliance an. Die Konfiguration der Appliance (Benutzer, Verbindungen, Mandanten) liegt im Gast und wird mitgesichert.',
      fields: [
        { name: 'storage', label: 'Ziel-Speicher', type: 'select', options: storages, required: true, help: storages.length ? 'Idealerweise ein Speicher außerhalb des Hosts (NFS, PBS …).' : 'Kein Speicher mit Inhalt „Backup“ gefunden.' },
        { name: 'schedule', label: 'Uhrzeit', value: '02:30', pattern: /^([01]\d|2[0-3]):[0-5]\d$/, patternMsg: 'HH:MM', half: true },
      ],
      onSubmit: (v) => cloud.post('/cloud/appliance/backup', v),
    });
    if (r) { toastOk('Backup-Job angelegt'); reload(); }
  };
  return card({
    title: 'Sicherung',
    subtitle: 'Backup-Jobs, die den Gast der Appliance enthalten',
    actions: modify && g ? [btn('Backup einrichten', { size: 'sm', icon: 'plus', kind: b.jobs.length ? null : 'primary', onClick: create })] : null,
    body: b.error ? alertBox('danger', b.error) : (b.jobs.length
      ? h('div', { class: 'flex-col gap-8' }, b.jobs.map((j) => h('div', { class: 'flex gap-8', style: { alignItems: 'center' } },
        j.enabled === 0 || j.enabled === '0' ? statusEl('Deaktiviert', 'off') : statusEl('Aktiv', 'ok'),
        h('span', { class: 'strong' }, j.schedule), h('span', { class: 'muted' }, `→ ${j.storage}`), j.all ? badge('alle Instanzen') : null)))
      : alertBox('warning', 'Für die Appliance ist kein Backup eingerichtet. Ohne Sicherung gehen bei einem Defekt Benutzer, Verbindungen und Mandanten verloren.')),
  });
}

export default async function appliancePage(ctx) {
  ctx.setTitle('Appliance');
  const body = h('div', null, loading());
  mount(ctx.el, pageHeader({ title: 'Appliance', icon: 'settings', subtitle: 'Zustand, Hochverfügbarkeit und Sicherung der PVE Cloud Appliance' }), body);
  const load = async () => {
    let info;
    try { info = await cloud.get('/cloud/appliance'); } catch (e) { mount(body, errorBox(e, load)); return; }
    if (!ctx.alive) return;
    const cert = info.certificate || {};
    mount(body, h('div', { class: 'grid grid-main-side' },
      h('div', { class: 'flex-col gap-16' },
        guestCard(info),
        haCard(info, load),
        backupCard(info, load)),
      h('div', { class: 'flex-col gap-16' },
        card({
          title: 'Übersicht',
          body: kv([
            ['Version', info.version],
            ['Hostname', info.hostname],
            ['Laufzeit', fmtUptime(info.uptime)],
            ['Bereitgestellt', info.deployed ? `${fmtDate(info.deployed)}${info.deployed_on ? ` auf ${info.deployed_on}` : ''}` : '–'],
            ['Verbindungen', String(info.connections)],
            ['SSO-Benutzer', String(info.users)],
          ]),
        }),
        card({
          title: 'Zertifikat',
          subtitle: 'HTTPS-Zertifikat der Appliance',
          body: cert.error ? alertBox('danger', cert.error) : h('div', { class: 'flex-col gap-8' },
            kv([
              ['Ausgestellt für', cn(cert.subject)],
              ['Gültig bis', cert.not_after || '–'],
            ]),
            h('div', { class: 'small muted' }, 'SHA-256-Fingerabdruck'),
            h('div', { class: 'fp' }, cert.fingerprint || '–'),
            h('div', { class: 'small muted' }, 'Eigenes Zertifikat: cert.pem und key.pem unter /etc/pve-cloud/tls/ ersetzen – es wird innerhalb einer Minute automatisch geladen.')),
        }))));
  };
  ctx.poll(load, 20000);
}

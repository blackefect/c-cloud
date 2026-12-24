// VMware: hosts, virtual machines, datastores and networks of an ESXi host or vCenter Server

import {
  h, mount, btn, iconBtn, moreMenu, menuButton, card, cell2, faint, badge, statusEl, createTable, formDialog, confirmAction, alertBox, errorBox, emptyState, stat, meter, tabsNav,
  pageHeader, kv, icon, copyInline, toast, toastOk, toastError, loading,
} from '/assets/js/ui.js';
import { can, cloud } from '/assets/js/api.js';
import { connectDialog, deviceCard, devicePicker, removeDevice, secretField } from '/assets/js/views/devices.js';
import { enc, fmtBytes, fmtDate, fmtPct, fmtUptime, sumBy } from '/assets/js/util.js';

const GIB = 1024 ** 3;
const modify = () => can('appliance', 'Sys.Modify');
const origin = ({ host, port }) => `https://${host.includes(':') ? `[${host}]` : host}${port === 443 ? '' : `:${port}`}`;
const apiOf = (id) => `/cloud/vmware/${id}`;
const vmHref = (id, vm) => `#/vmware/${id}/vm/${enc(vm.id)}`;

/* ------------------------------------------------------------------------
   Registered hosts
   ------------------------------------------------------------------------ */
export const connect = (entry) => connectDialog({
  name: 'VMware-Host', icon: 'vm', example: 'z. B. ESXi Berlin', placeholder: 'esxi.example.com', entry, certificates: 'ESXi: Host → Verwalten → Sicherheit und Benutzer → Zertifikate',
  intro: alertBox('info', 'Einzelner ESXi-Host oder vCenter Server ab Version 6.5. Bei einem vCenter erscheinen alle Hosts und virtuellen Maschinen, die der Benutzer sehen darf. Kostenlose ESXi-Versionen erlauben über die Schnittstelle nur lesenden Zugriff.'),
  fields: [
    { name: 'user', label: 'Benutzername', required: true, placeholder: 'root oder administrator@vsphere.local', autocomplete: 'off' },
    secretField({ name: 'password', label: 'Passwort', help: 'Bleibt auf der Appliance und wird nie an den Browser übertragen.' }, entry),
  ],
  save: (v) => (entry ? cloud.put(apiOf(entry.id), v) : cloud.post('/cloud/vmware', v)),
});

const remove = (entry) => removeDevice('/cloud/vmware', entry, 'Die Appliance löscht nur ihren Eintrag und die Zugangsdaten. Auf dem VMware-Host ändert sich nichts.');

export const hostsCard = (el) => deviceCard(el, {
  path: '/vmware', title: 'VMware', icon: 'vm', meta: (e) => `${e.host}:${e.port} · ${e.version || ''}`, edit: modify() && connect, remove,
});

/* ------------------------------------------------------------------------
   States and actions
   ------------------------------------------------------------------------ */
function vmState(vm) {
  if (vm.template) return statusEl('Vorlage', '');
  if (vm.question) return statusEl('Wartet auf Antwort', 'warn');
  return { poweredOn: statusEl('Läuft', 'ok'), suspended: statusEl('Angehalten', 'warn') }[vm.state] || statusEl('Gestoppt', '');
}

function hostState(host) {
  if (host.state !== 'connected') return statusEl(host.state === 'notResponding' ? 'Keine Antwort' : 'Getrennt', 'err');
  return host.maintenance ? statusEl('Wartungsmodus', 'warn') : statusEl('Verbunden', 'ok');
}

const HEALTH = { yellow: ['Warnung', 'warning'], red: ['Alarm', 'danger'] };
const health = (row) => (HEALTH[row.health] ? badge(...HEALTH[row.health]) : null);

/** Waits for the task a change has started. After a few seconds this goes on in the background. */
async function track(id, title, change, reload) {
  const first = await change;
  const finish = async (task) => {
    if (task.error) throw new Error(task.error);
    toastOk(title);
    await reload();
  };
  if (!['queued', 'running'].includes(first.state)) return finish(first);
  toast({ title: `${title}: läuft …`, text: 'Die Aufgabe wird im Hintergrund beendet.' });
  (async () => {
    let task = first;
    while (['queued', 'running'].includes(task.state)) task = await cloud.get(`${apiOf(id)}/task/${enc(first.id)}`);
    await finish(task);
  })().catch((e) => toastError(e, title));
  return reload();
}

const POWER = {
  start: ['Starten', 'play', 'gestartet'],
  shutdown: ['Herunterfahren', 'power', 'wird heruntergefahren', 'Das Betriebssystem fährt geordnet herunter. Dafür müssen die VMware Tools laufen.'],
  reboot: ['Neu starten', 'restart', 'wird neu gestartet', 'Das Betriebssystem startet geordnet neu. Dafür müssen die VMware Tools laufen.'],
  suspend: ['Anhalten', 'pause', 'angehalten', 'Der Arbeitsspeicher wird auf den Datastore geschrieben.'],
  stop: ['Ausschalten', 'stop', 'ausgeschaltet', 'Das entspricht dem Ziehen des Netzsteckers. Nicht gespeicherte Daten gehen verloren.'],
  reset: ['Zurücksetzen', 'refresh', 'zurückgesetzt', 'Die VM startet sofort neu, ohne herunterzufahren. Nicht gespeicherte Daten gehen verloren.'],
};

async function power(id, vm, action, reload) {
  const [label, , done, message] = POWER[action];
  const run = () => track(id, `${vm.name} ${done}`, cloud.post(`${apiOf(id)}/vm/${enc(vm.id)}/${action}`), reload);
  if (!message) await run();
  else await confirmAction({ title: `${vm.name}: ${label}?`, message, confirmText: label, danger: ['stop', 'reset'].includes(action) }, run);
}

const powerItems = (id, vm, reload) => (vm.template ? [] : Object.entries(POWER).map(([action, [label, ic]]) => ({
  label, icon: ic, danger: action === 'stop', onClick: () => power(id, vm, action, reload),
  disabled: action === 'start' ? vm.state === 'poweredOn' : vm.state !== 'poweredOn' && !(action === 'stop' && vm.state === 'suspended'),
})));

const uiLinks = (entry, vm) => {
  const page = entry.vcenter ? `/ui/app/vm;nav=h/urn:vmomi:VirtualMachine:${vm.id}:${entry.uuid}/summary` : `/ui/#/host/vms/${vm.id}`;
  return [
    { label: 'Im VMware-Client öffnen', icon: 'external', onClick: () => window.open(origin(entry) + page, '_blank', 'noopener') },
    { label: 'Konsole (VMware Remote Console)', icon: 'terminal', onClick: () => { location.href = `vmrc://${enc(entry.user)}@${entry.host}:${entry.port}/?moid=${enc(vm.id)}`; } },
  ];
};

/* ------------------------------------------------------------------------
   Page of a host or vCenter
   ------------------------------------------------------------------------ */
const TABS = [['vms', 'Virtuelle Maschinen'], ['hosts', 'Hosts'], ['datastores', 'Datastores'], ['networks', 'Netzwerke']];

export async function vmwarePage(ctx) {
  ctx.setTitle('VMware');
  const entries = await cloud.get('/cloud/vmware');
  if (!ctx.alive) return;
  const tab = TABS.some(([id]) => id === ctx.params.tab) ? ctx.params.tab : 'vms';
  const open = (id, t = 'vms') => ctx.openPage(`/vmware/${id}/${t}`);
  const add = async () => { const saved = await connect(); if (saved) open(saved.id); };
  const entry = entries.find((e) => e.id === ctx.params.id) || entries[0];
  if (!entry) {
    mount(ctx.el, pageHeader({ title: 'VMware' }), card({ body: emptyState({
      icon: 'vm', title: 'Noch kein VMware-Host verbunden', text: 'ESXi-Hosts und vCenter Server mit ihren virtuellen Maschinen direkt neben Proxmox VE verwalten.',
      action: modify() ? btn('VMware-Host hinzufügen', { kind: 'primary', icon: 'plus', onClick: add }) : null,
    }) }));
    return;
  }

  const stats = h('div', { class: 'grid grid-4' });
  const problem = h('div');
  const view = VIEWS[tab]({ entry, load: () => load(true) });
  async function load(fresh) {
    try {
      const data = await cloud.get(`${apiOf(entry.id)}/inventory${fresh ? '?fresh=1' : ''}`);
      if (!ctx.alive) return;
      mount(problem);
      renderStats(stats, data);
      view.show(data);
    } catch (e) {
      if (ctx.alive) mount(problem, errorBox(e, () => load(true)));
    }
  }
  mount(ctx.el, pageHeader({
    title: entry.name, icon: 'vm', subtitle: [entry.version, h('span', { class: 'sep' }), h('a', { href: `${origin(entry)}/ui/`, target: '_blank', rel: 'noopener' }, origin(entry))],
    actions: [devicePicker(entries, entry.id, 'VMware-Host', (id) => open(id, tab)), iconBtn('Aktualisieren', 'refresh', () => load(true), { kind: null }), modify() ? menuButton('Aktionen', [
      { label: 'Verbindung bearbeiten', icon: 'edit', onClick: async () => { if (await connect(entry)) open(entry.id, tab); } },
      { label: 'Weiteren VMware-Host hinzufügen', icon: 'plus', onClick: add }, 'sep',
      { label: 'Aus Inventar entfernen', icon: 'trash', danger: true, onClick: async () => { if (await remove(entry)) ctx.openPage('/vmware'); } },
    ]) : null],
  }), h('div', { class: 'flex-col gap-16' }, problem, stats,
    h('div', null, tabsNav(TABS.map(([id, label]) => ({ id, label, href: `#/vmware/${entry.id}/${id}` })), tab), view.el)));
  await load();
  ctx.poll(load, 15000);
}

function renderStats(el, { hosts, vms, datastores }) {
  const real = vms.filter((v) => !v.template);
  const running = real.filter((v) => v.state === 'poweredOn');
  const online = hosts.filter((x) => x.state === 'connected');
  const [mhz, memory, space] = [sumBy(online, (x) => x.cores * x.mhz), sumBy(online, (x) => x.memory), sumBy(datastores, (d) => d.capacity)];
  const [cpu, ram, used] = [sumBy(online, (x) => (x.cpuUsage || 0) * x.cores * x.mhz), sumBy(online, (x) => x.memoryUsage), sumBy(datastores, (d) => d.capacity - d.free)];
  mount(el,
    stat({ label: 'Virtuelle Maschinen', icon: 'vm', value: String(running.length), unit: ` / ${real.length} aktiv`, sub: `${online.length} von ${hosts.length} ${hosts.length === 1 ? 'Host' : 'Hosts'} verbunden` }),
    stat({ label: 'CPU-Auslastung', icon: 'cpu', value: fmtPct(mhz ? cpu / mhz : null, 0), sub: `${sumBy(online, (x) => x.cores)} Kerne · ${sumBy(running, (v) => v.cpus)} vCPU zugewiesen` }),
    stat({ label: 'Arbeitsspeicher', icon: 'memory', value: fmtBytes(ram), unit: ` / ${fmtBytes(memory)}`, sub: meter({ frac: memory ? ram / memory : 0, size: 'sm' }) }),
    stat({ label: 'Speicherplatz', icon: 'database', value: fmtBytes(used), unit: ` / ${fmtBytes(space)}`, sub: meter({ frac: space ? used / space : 0, size: 'sm' }) }));
}

const table = (opts) => {
  const list = createTable({ search: true, defaultSort: { key: 'name', dir: 'asc' }, ...opts });
  return { list, el: card({ body: list.el, flush: true }) };
};

const VIEWS = {
  vms({ entry, load }) {
    const menu = (vm) => [...(modify() ? [...powerItems(entry.id, vm, load), 'sep', { label: 'Snapshot erstellen', icon: 'camera', onClick: () => snapshotDialog(entry.id, vm, load) }, 'sep'] : []), ...uiLinks(entry, vm)];
    const { list, el } = table({
      searchPlaceholder: 'Name, IP, System …', empty: 'Keine virtuellen Maschinen sichtbar.', rowMenu: menu, onRowClick: (vm) => { location.hash = vmHref(entry.id, vm); }, rowClass: (vm) => vm.template && 'dim',
      searchExtra: (vm) => `${vm.hostname} ${vm.nics.flatMap((n) => [n.mac, n.network, ...n.ips.map((a) => a.ip)]).join(' ')}`,
      columns: [
        { key: 'name', title: 'Name', sort: true, search: (vm) => `${vm.name} ${vm.os}`, render: (vm) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon vm' }, icon('vm', 16)), cell2(vm.name, vm.os, vmHref(entry.id, vm))) },
        { key: 'state', title: 'Status', sort: true, render: (vm) => h('div', { class: 'flex' }, vmState(vm), health(vm)) },
        { key: 'ip', title: 'IP-Adressen', sort: (vm) => vm.ip, render: ipList },
        { key: 'cpu', title: 'CPU', sort: (vm) => vm.cpuUsage ?? -1, className: 'nowrap', render: (vm) => h('div', null, vm.state === 'poweredOn' ? fmtPct(vm.cpuUsage, 0) : '–', h('div', { class: 'cell-sub' }, `${vm.cpus} vCPU`)) },
        { key: 'memory', title: 'Arbeitsspeicher', sort: true, render: (vm) => (vm.state === 'poweredOn' && vm.memoryUsage !== null ? meter({ frac: vm.memoryUsage / vm.memory, text: `${fmtBytes(vm.memoryUsage)} / ${fmtBytes(vm.memory)}` }) : fmtBytes(vm.memory)) },
        { key: 'used', title: 'Speicher', sort: true, align: 'right', className: 'col-lg', render: (vm) => h('span', { title: `Zugewiesen: ${fmtBytes(vm.provisioned)}` }, fmtBytes(vm.used)) },
        entry.vcenter ? { key: 'hostName', title: 'Host', sort: true } : null,
        { key: 'snapshots', title: 'Snapshots', sort: true, align: 'right', className: 'col-lg', render: (vm) => (vm.snapshots ? String(vm.snapshots) : faint()) },
      ],
      rowActions: (vm) => [
        !modify() || vm.template ? null : vm.state === 'poweredOn' ? iconBtn('Herunterfahren', 'power', () => power(entry.id, vm, 'shutdown', load)) : iconBtn('Starten', 'play', () => power(entry.id, vm, 'start', load)),
        moreMenu(() => menu(vm)),
      ],
    });
    return { el, show: (data) => list.setRows(data.vms) };
  },

  hosts({ entry, load }) {
    const maintenance = (host) => confirmAction(host.maintenance
      ? { title: `Wartungsmodus von ${host.name} beenden?`, message: 'Danach können wieder virtuelle Maschinen auf dem Host laufen.', confirmText: 'Beenden', danger: false }
      : { title: `${host.name} in den Wartungsmodus versetzen?`, message: 'Der Host wechselt erst dann, wenn auf ihm keine virtuelle Maschine mehr läuft. Ein vCenter mit DRS verschiebt sie, sonst müssen sie vorher ausgeschaltet oder verschoben werden.', confirmText: 'Wartungsmodus' },
    () => track(entry.id, `${host.name}: Wartungsmodus ${host.maintenance ? 'beendet' : 'aktiv'}`, cloud.post(`${apiOf(entry.id)}/host/${enc(host.id)}/${host.maintenance ? 'exit' : 'enter'}`), load));
    const { list, el } = table({
      empty: 'Keine Hosts sichtbar.', searchExtra: (x) => `${x.nics.map((n) => n.ip).join(' ')} ${x.model}`,
      columns: [
        { key: 'name', title: 'Host', sort: true, render: (x) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon' }, icon('server', 16)), cell2(x.name, [x.vendor, x.model].filter(Boolean).join(' '))) },
        { key: 'state', title: 'Status', sort: true, render: (x) => h('div', { class: 'flex' }, hostState(x), health(x)) },
        entry.vcenter ? { key: 'cluster', title: 'Cluster', sort: true, search: (x) => `${x.cluster || ''} ${x.datacenter || ''}`, render: (x) => cell2(x.cluster || 'Ohne Cluster', x.datacenter) } : null,
        { key: 'cpu', title: 'CPU', sort: (x) => x.cpuUsage, render: (x) => h('div', { title: x.cpu }, meter({ frac: x.cpuUsage, text: fmtPct(x.cpuUsage, 0), label: `${x.cores} Kerne` })) },
        { key: 'memory', title: 'Arbeitsspeicher', sort: (x) => x.memoryUsage / x.memory, render: (x) => meter({ frac: x.memoryUsage / x.memory, text: `${fmtBytes(x.memoryUsage)} / ${fmtBytes(x.memory)}` }) },
        { key: 'nics', title: 'Adressen', render: (x) => h('div', { class: 'ip-list' }, x.nics.filter((n) => n.ip).map((n) => h('div', { title: `${n.name} · ${n.network}` }, copyInline(n.ip)))) },
        { key: 'version', title: 'Version', sort: true, className: 'nowrap col-lg', render: (x) => h('span', { class: 'small' }, x.version?.replace(/^VMware /, '') || '–') },
        { key: 'uptime', title: 'Laufzeit', sort: true, className: 'nowrap col-lg', render: (x) => fmtUptime(x.uptime) },
      ],
      rowActions: modify() ? (x) => [moreMenu([{ label: x.maintenance ? 'Wartungsmodus beenden' : 'Wartungsmodus', icon: 'settings', onClick: () => maintenance(x) }])] : undefined,
    });
    return { el, show: (data) => list.setRows(data.hosts) };
  },

  datastores() {
    const { list, el } = table({
      empty: 'Keine Datastores sichtbar.',
      columns: [
        { key: 'name', title: 'Datastore', sort: true, render: (d) => h('span', { class: 'strong' }, d.name) },
        { key: 'type', title: 'Art', sort: true },
        { key: 'accessible', title: 'Status', render: (d) => (d.accessible ? d.maintenance ? statusEl('Wartungsmodus', 'warn') : statusEl('Verfügbar', 'ok') : statusEl('Nicht erreichbar', 'err')) },
        { key: 'free', title: 'Belegung', sort: (d) => 1 - d.free / d.capacity, render: (d) => meter({ frac: d.capacity ? 1 - d.free / d.capacity : 0, text: `${fmtBytes(d.capacity - d.free)} / ${fmtBytes(d.capacity)}` }) },
        { key: 'rest', title: 'Frei', align: 'right', sort: (d) => d.free, render: (d) => fmtBytes(d.free) },
      ],
    });
    return { el, show: (data) => list.setRows(data.datastores) };
  },

  networks({ entry }) {
    let vms = new Map();
    const { list, el } = table({
      empty: 'Keine Netzwerke sichtbar.',
      columns: [
        { key: 'name', title: 'Portgruppe', sort: true, render: (n) => h('span', { class: 'strong' }, n.name) },
        { key: 'distributed', title: 'Art', render: (n) => (n.distributed ? 'Verteilter Switch' : 'Standard-Switch') },
        { key: 'vlan', title: 'VLAN', sort: true, render: (n) => (n.vlan ? badge(String(n.vlan)) : faint()) },
        {
          key: 'vms', title: 'Virtuelle Maschinen', sort: (n) => n.vms.length, search: (n) => n.vms.map((id) => vms.get(id)?.name).join(' '),
          render: (n) => (n.vms.length ? h('div', { class: 'flex flex-wrap' }, n.vms.slice(0, 8).map((id) => vms.get(id)).filter(Boolean).map((vm) => h('a', { href: vmHref(entry.id, vm) }, vm.name)), n.vms.length > 8 ? faint(`+${n.vms.length - 8}`) : null) : faint('keine')),
        },
      ],
    });
    return { el, show: (data) => { vms = new Map(data.vms.map((vm) => [vm.id, vm])); list.setRows(data.networks); } };
  },
};

function ipList(vm) {
  const ips = [...new Set([vm.ip, ...vm.nics.flatMap((n) => n.ips.map((a) => a.ip))].filter((ip) => ip && !ip.startsWith('fe80')))];
  if (!ips.length) return vm.state === 'poweredOn' ? h('span', { class: 'faint small', title: 'Die Adressen melden die VMware Tools im Gast.' }, 'unbekannt') : faint();
  return h('div', { class: 'ip-list' }, ips.slice(0, 3).map((ip) => copyInline(ip)), ips.length > 3 ? faint(`+${ips.length - 3}`) : null);
}

/* ------------------------------------------------------------------------
   Page of a virtual machine
   ------------------------------------------------------------------------ */
const snapshotDialog = (id, vm, reload) => formDialog({
  title: `Snapshot von ${vm.name}`, icon: 'camera', submitText: 'Snapshot erstellen',
  fields: [
    { name: 'name', label: 'Name', required: true, placeholder: 'vor-update', pattern: /^.{1,80}$/, patternMsg: 'Höchstens 80 Zeichen' },
    { name: 'description', label: 'Beschreibung', optional: true },
    vm.state === 'poweredOn' ? { name: 'memory', type: 'checkbox', text: 'Arbeitsspeicher sichern', help: 'Die VM läuft nach dem Zurücksetzen dort weiter, wo sie jetzt ist.' } : null,
    vm.state === 'poweredOn' && vm.tools ? { name: 'quiesce', type: 'checkbox', text: 'Dateisystem beruhigen', help: 'Die VMware Tools schreiben offene Daten vorher auf die Platte.', showIf: (v) => !v.memory } : null,
  ].filter(Boolean),
  onSubmit: (v) => track(id, 'Snapshot erstellt', cloud.post(`${apiOf(id)}/vm/${enc(vm.id)}/snapshot`, v), reload),
});

const editDialog = (id, vm, reload) => {
  const { details: d } = vm;
  const on = vm.state === 'poweredOn';
  const locked = (hot) => (on && !hot ? 'Nur bei ausgeschalteter VM änderbar.' : null);
  return formDialog({
    title: `${vm.name} bearbeiten`, icon: 'edit',
    fields: [
      { name: 'name', label: 'Name', required: true, pattern: /^.{1,80}$/, patternMsg: 'Höchstens 80 Zeichen', value: vm.name },
      { name: 'cpus', label: 'vCPU', type: 'number', min: 1, max: 768, required: true, half: true, value: vm.cpus, disabled: on && !d.hotAdd.cpu, help: locked(d.hotAdd.cpu), validate: (v) => (Number(v) % (d.coresPerSocket || 1) ? `Muss ein Vielfaches von ${d.coresPerSocket} sein (Kerne je Sockel)` : null) },
      { name: 'memory', label: 'Arbeitsspeicher (GiB)', type: 'number', min: 0.004, max: 24576, step: 'any', required: true, half: true, value: vm.memory / GIB, disabled: on && !d.hotAdd.memory, help: locked(d.hotAdd.memory) },
      { name: 'notes', label: 'Notizen', type: 'textarea', optional: true, value: d.notes },
    ],
    onSubmit: (v) => {
      const [cpus, memory] = [Number(v.cpus), Math.round(Number(v.memory) * 1024)];
      return track(id, 'VM geändert', cloud.post(`${apiOf(id)}/vm/${enc(vm.id)}/config`, {
        changeVersion: d.changeVersion, name: v.name === vm.name ? undefined : v.name, notes: v.notes === d.notes ? undefined : v.notes,
        cpus: cpus === vm.cpus ? undefined : cpus, memory: memory * 1024 ** 2 === vm.memory ? undefined : memory,
      }), reload);
    },
  });
};

export async function vmPage(ctx) {
  const id = ctx.params.id;
  const entry = (await cloud.get('/cloud/vmware')).find((e) => e.id === id);
  if (!entry) { ctx.openPage('/vmware'); return; }
  const el = h('div', null, loading());
  mount(ctx.el, el);
  const load = async (fresh) => {
    let vm;
    try { vm = await cloud.get(`${apiOf(id)}/vm/${enc(ctx.params.vm)}${fresh ? '?fresh=1' : ''}`); } catch (e) {
      if (ctx.alive) mount(el, pageHeader({ title: 'Virtuelle Maschine', crumbs: [['VMware', '#/vmware'], [entry.name, `#/vmware/${id}`]] }), errorBox(e, () => load(true)));
      return;
    }
    if (!ctx.alive) return;
    ctx.setTitle(vm.name);
    render(el, entry, vm, () => load(true));
  };
  await load();
  ctx.poll(() => load(), 15000);
}

function render(el, entry, vm, reload) {
  const { id } = entry;
  const { details: d } = vm;
  const post = (action, body) => cloud.post(`${apiOf(id)}/vm/${enc(vm.id)}/${action}`, body);
  const running = vm.state === 'poweredOn';

  const snapshotRows = [];
  const walk = (nodes, depth) => nodes.forEach((s) => { snapshotRows.push({ ...s, depth }); walk(s.children, depth + 1); });
  walk(d.snapshots, 0);
  const revert = (s) => confirmAction({ title: `Auf „${s.name}“ zurücksetzen?`, message: 'Alle Änderungen seit diesem Snapshot gehen verloren.', confirmText: 'Zurücksetzen' }, () => track(id, 'VM zurückgesetzt', post('snapshot-revert', { snapshot: s.id }), reload));
  const drop = (s) => confirmAction({
    title: `Snapshot „${s.name}“ löschen?`, message: 'Der aktuelle Zustand der VM bleibt erhalten.', checks: s.children.length ? [{ name: 'children', label: 'Auch alle Snapshots löschen, die darauf aufbauen' }] : [],
  }, (answer) => track(id, 'Snapshot gelöscht', post('snapshot-remove', { snapshot: s.id, children: !!answer.children }), reload));

  const small = (columns, rows, empty) => { const t = createTable({ rowKey: (r) => r.name + r.file, footer: false, compact: true, columns, empty }); t.setRows(rows); return t.el; };
  mount(el, pageHeader({
    title: vm.name, status: vmState(vm), crumbs: [['VMware', '#/vmware'], [entry.name, `#/vmware/${id}`], [vm.name]],
    subtitle: [d.guest, vm.hostName ? [h('span', { class: 'sep' }), vm.hostName] : null],
    actions: [
      modify() && !vm.template ? (running ? btn('Herunterfahren', { icon: 'power', onClick: () => power(id, vm, 'shutdown', reload) }) : btn('Starten', { kind: 'primary', icon: 'play', onClick: () => power(id, vm, 'start', reload) })) : null,
      modify() ? btn('Bearbeiten', { icon: 'edit', onClick: () => editDialog(id, vm, reload) }) : null,
      menuButton('Aktionen', [...(modify() ? [...powerItems(id, vm, reload), 'sep'] : []), ...uiLinks(entry, vm)]),
    ],
  }), h('div', { class: 'flex-col gap-16' },
    d.question ? alertBox('warning', `${d.question}\nDie Frage lässt sich im VMware-Client beantworten.`, 'Die VM wartet auf eine Antwort') : null,
    h('div', { class: 'grid grid-4' },
      stat({ label: 'CPU', icon: 'cpu', value: running ? fmtPct(vm.cpuUsage, 0) : '–', sub: `${vm.cpus} vCPU${d.coresPerSocket > 1 ? `, ${d.coresPerSocket} Kerne je Sockel` : ''}` }),
      stat({ label: 'Arbeitsspeicher', icon: 'memory', value: running && vm.memoryUsage !== null ? fmtBytes(vm.memoryUsage) : fmtBytes(vm.memory), unit: running && vm.memoryUsage !== null ? ` / ${fmtBytes(vm.memory)}` : '', sub: running && vm.memoryUsage !== null ? meter({ frac: vm.memoryUsage / vm.memory, size: 'sm' }) : null }),
      stat({ label: 'Speicherplatz', icon: 'database', value: fmtBytes(vm.used), unit: ` / ${fmtBytes(vm.provisioned)}`, sub: 'belegt / zugewiesen' }),
      stat({ label: 'Laufzeit', icon: 'clock', value: running && vm.uptime ? fmtUptime(vm.uptime) : '–', sub: d.started ? `seit ${fmtDate(d.started, true)}` : null })),
    h('div', { class: 'grid grid-2' },
      card({ title: 'Details', body: kv([
        ['Adressen', ipList(vm)], ['Hostname im Gast', vm.hostname], ['Betriebssystem', d.guest], ['VMware Tools', d.tools.status === 'guestToolsRunning' ? statusEl('Laufen', 'ok') : statusEl('Laufen nicht', '')],
        ['Hardware-Version', d.hardware], ['Firmware', d.firmware === 'efi' ? 'UEFI' : 'BIOS'], ['UUID', h('span', { class: 'mono small' }, d.uuid)], ['Konfiguration', h('span', { class: 'mono small', style: { overflowWrap: 'anywhere' } }, d.file)],
      ]) }),
      card({ title: 'Notizen', actions: modify() ? iconBtn('Bearbeiten', 'edit', () => editDialog(id, vm, reload)) : null, body: d.notes ? h('div', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, d.notes) : faint('Keine Notizen') })),
    card({ title: 'Festplatten', flush: true, body: small([
      { key: 'name', title: 'Name', render: (x) => h('span', { class: 'strong' }, x.name) }, { key: 'size', title: 'Größe', render: (x) => fmtBytes(x.size) },
      { key: 'thin', title: 'Bereitstellung', render: (x) => (x.size ? (x.thin ? 'Thin' : 'Thick') : 'Laufwerk') }, { key: 'file', title: 'Datei', render: (x) => h('span', { class: 'mono small' }, x.file) },
    ], [...d.disks, ...d.media], 'Keine Festplatten.') }),
    card({ title: 'Netzwerkadapter', flush: true, body: small([
      { key: 'name', title: 'Name', render: (x) => h('span', { class: 'strong' }, x.name) }, { key: 'network', title: 'Netzwerk' }, { key: 'mac', title: 'MAC-Adresse', render: (x) => copyInline(x.mac) },
      { key: 'model', title: 'Modell' }, { key: 'connected', title: 'Status', render: (x) => (x.connected ? statusEl('Verbunden', 'ok') : statusEl('Getrennt', '')) },
    ], d.nics, 'Keine Netzwerkadapter.') }),
    card({
      title: 'Snapshots', flush: true, actions: modify() && !vm.template ? btn('Snapshot erstellen', { size: 'sm', icon: 'camera', onClick: () => snapshotDialog(id, vm, reload) }) : null,
      body: (() => {
        const t = createTable({
          footer: false, empty: 'Keine Snapshots.',
          columns: [
            { key: 'name', title: 'Name', render: (s) => h('div', { style: { paddingLeft: `${s.depth * 18}px` } }, h('span', { class: 'strong' }, s.name), s.current ? [' ', badge('Aktuell', 'primary')] : null, s.description ? h('div', { class: 'cell-sub' }, s.description) : null) },
            { key: 'created', title: 'Erstellt', render: (s) => fmtDate(s.created) },
            { key: 'running', title: 'Zustand', render: (s) => (s.running ? 'Mit Arbeitsspeicher' : 'Ausgeschaltet') },
          ],
          rowActions: modify() ? (s) => [iconBtn('Zurücksetzen', 'restart', () => revert(s)), iconBtn('Löschen', 'trash', () => drop(s))] : undefined,
        });
        t.setRows(snapshotRows);
        return t.el;
      })(),
    })));
}

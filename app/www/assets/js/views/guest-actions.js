// Shared actions for VMs and containers

import { h, btn, confirmDialog, formDialog, toast, alertBox } from '../ui.js';
import { api, cloud, context, connectionName } from '../api.js';
import { connectionOfNode, resources, trackTask, onlineNodes } from '../store.js';
import { enc, guestName, guestUrl, sortBy } from '../util.js';
import { nextId, poolOptions, storageOptions } from './common.js';

export const POWER = {
  start: { label: 'Starten', icon: 'play' },
  shutdown: { label: 'Herunterfahren', icon: 'power', confirm: 'Das Gastsystem wird per ACPI bzw. Guest-Agent sauber heruntergefahren.' },
  reboot: { label: 'Neu starten', icon: 'restart', confirm: 'Das Gastsystem wird sauber neu gestartet.' },
  stop: { label: 'Stoppen (hart)', icon: 'stop', danger: true, confirm: 'Die Instanz wird sofort ausgeschaltet – wie das Ziehen des Netzsteckers. Ungespeicherte Daten gehen verloren.' },
  reset: { label: 'Zurücksetzen', icon: 'refresh', danger: true, confirm: 'Die VM wird hart zurückgesetzt (Reset-Taste).' },
  suspend: { label: 'Pausieren', icon: 'pause' },
  resume: { label: 'Fortsetzen', icon: 'play' },
};

export const guestBase = (g) => `/nodes/${enc(g.node)}/${g.type}/${g.vmid}`;

export async function powerAction(g, action) {
  const def = POWER[action];
  if (def.confirm && !await confirmDialog({
    title: `${guestName(g)} ${def.label.toLowerCase().replace(' (hart)', '')}?`,
    message: def.confirm, confirmText: def.label, danger: def.danger,
  })) return;
  const upid = await api.post(`${guestBase(g)}/status/${action}`);
  toast({ kind: 'info', title: `${guestName(g)}: ${def.label} …`, timeout: 2500 });
  await trackTask(upid, { title: `${guestName(g)} ${def.label.toLowerCase()}` });
}

export function powerMenuItems(g) {
  const running = g.status === 'running';
  const paused = g.qmpstatus === 'paused' || g.status === 'paused';
  const vm = g.type === 'qemu';
  const item = (action, opts) => ({ label: POWER[action].label, icon: POWER[action].icon, danger: POWER[action].danger, onClick: () => powerAction(g, action), ...opts });
  if (!running) return [item('start', { disabled: g.template })];
  return [
    paused ? item('resume') : null, item('shutdown'), item('reboot'), vm && !paused ? item('suspend') : null,
    'sep',
    item('stop'), vm ? item('reset') : null,
  ];
}

export function consoleUrl({ type, node, vmid, name, mode }) {
  return `/console?${new URLSearchParams({
    console: type === 'qemu' ? 'kvm' : type,
    ...(mode === 'xtermjs' ? { xtermjs: 1 } : { novnc: 1, resize: 'scale' }),
    vmid: vmid || 0, vmname: name || '', node, cmd: '',
  })}`;
}

export function openConsoleWindow(opts) {
  const w = window.open(consoleUrl(opts), `console-${opts.node}-${opts.vmid || opts.type}`,
    'toolbar=no,location=no,status=no,menubar=no,resizable=yes,width=1024,height=768');
  if (w) w.focus();
}

/** A console in the page: frame, `load()` to (re)connect, and the buttons for it. */
export function consoleFrame(title, target) {
  const frame = h('iframe', { class: 'console-frame', title, allow: 'fullscreen; clipboard-read; clipboard-write' });
  const load = () => { frame.src = consoleUrl(target()); };
  return {
    frame, load,
    buttons: [
      btn('Neu verbinden', { size: 'sm', icon: 'refresh', onClick: load }),
      btn('Vollbild', { size: 'sm', icon: 'external', onClick: () => frame.requestFullscreen() }),
      btn('Neues Fenster', { size: 'sm', icon: 'external', onClick: () => openConsoleWindow(target()) }),
    ],
  };
}

async function deleteGuest(g) {
  const running = g.status === 'running';
  const res = await confirmDialog({
    title: `${guestName(g)} löschen?`,
    danger: true,
    confirmText: 'Endgültig löschen',
    typeToConfirm: String(g.vmid),
    message: h('div', { class: 'flex-col gap-12' },
      h('div', null, `${g.type === 'lxc' ? 'Der Container' : 'Die VM'} „${guestName(g)}“ (ID ${g.vmid}) wird mitsamt allen Disks dauerhaft gelöscht. Dies kann nicht rückgängig gemacht werden.`),
      running ? alertBox('warning', 'Die Instanz läuft noch und wird vor dem Löschen hart gestoppt.') : null),
    checks: [
      { name: 'purge', label: 'Aus Backup-Jobs, Replikation und HA entfernen', checked: true },
      { name: 'disks', label: 'Nicht referenzierte Disks ebenfalls löschen', checked: true },
    ],
  });
  if (!res) return false;
  if (running && !await trackTask(await api.post(`${guestBase(g)}/status/stop`), { quietSuccess: true })) return false;
  const upid = await api.del(guestBase(g), { purge: res.purge || undefined, 'destroy-unreferenced-disks': res.disks || undefined });
  toast({ kind: 'info', title: `${guestName(g)} wird gelöscht …`, timeout: 2500 });
  trackTask(upid, { title: `${guestName(g)} löschen` });
  return true;
}

export async function cloneGuest(g) {
  const [newid, nodes, pools] = await Promise.all([nextId(g.node), onlineNodes(g.connection || connectionOfNode(g.node)), poolOptions(g.node)]);
  const isTpl = !!g.template;
  const isCt = g.type === 'lxc';
  const stores = (node) => storageOptions(node, isCt ? 'rootdir' : 'images');
  const result = await formDialog({
    title: `${guestName(g)} klonen`,
    icon: 'copy',
    submitText: 'Klonen',
    intro: isTpl ? 'Aus dieser Vorlage wird eine neue Instanz erstellt.' : 'Es wird eine vollständige, unabhängige Kopie erstellt.',
    fields: [
      { name: 'newid', label: 'Neue ID', type: 'number', required: true, min: 100, value: newid, half: true },
      { name: 'name', label: isCt ? 'Hostname' : 'Name', value: `${g.name || 'clone'}-clone`, required: true, half: true, pattern: /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/, patternMsg: 'Nur Buchstaben, Ziffern, Punkt und Bindestrich' },
      nodes.length > 1 ? { name: 'target', label: 'Ziel-Host', type: 'select', options: nodes, value: g.node, half: true, onChange: async (node, form) => form.setOptions('storage', await stores(node)) } : null,
      isTpl ? { name: 'full', label: 'Vollständiger Klon (unabhängig von der Vorlage)', type: 'checkbox', value: true, help: 'Ohne diese Option wird ein Linked Clone erstellt (schneller, aber an die Vorlage gebunden).' } : null,
      { name: 'storage', label: 'Ziel-Speicher', type: 'select', empty: 'Wie Quelle', keepUnknown: false, options: () => stores(g.node), half: true, showIf: (v) => !isTpl || v.full },
      pools.length ? { name: 'pool', label: 'Projekt', type: 'select', empty: '— keines —', options: pools, half: true } : null,
    ],
    onSubmit: (v) => api.post(`${guestBase(g)}/clone`, {
      newid: v.newid, [isCt ? 'hostname' : 'name']: v.name, target: v.target === g.node ? undefined : v.target,
      full: !isTpl || v.full || undefined, storage: v.storage || undefined, pool: v.pool || undefined,
    }),
  });
  if (!result) return;
  toast({ kind: 'info', title: 'Klonvorgang gestartet', timeout: 2500 });
  trackTask(result, { title: `${guestName(g)} klonen` });
}

async function convertToTemplate(g) {
  if (g.status === 'running') {
    toast({ kind: 'warning', title: 'Instanz läuft', text: 'Bitte die Instanz zuerst herunterfahren.' });
    return;
  }
  const ok = await confirmDialog({
    title: `${guestName(g)} in Vorlage umwandeln?`,
    message: 'Eine Vorlage kann nicht mehr gestartet werden, dient aber als Basis für schnelle Klone. Dieser Schritt ist nicht umkehrbar.',
    confirmText: 'In Vorlage umwandeln',
  });
  if (!ok) return;
  const upid = await api.post(`${guestBase(g)}/template`);
  await trackTask(upid, { title: `${guestName(g)} in Vorlage umwandeln` });
  if (!upid) toast({ kind: 'success', title: 'In Vorlage umgewandelt' });
}

/** Storages of a host for disks as options – the host checks the rights and the compatibility. */
async function diskStorages(node) {
  const list = await api.get(`/nodes/${enc(node)}/storage`).catch(() => []);
  return (list || []).filter((s) => Number(s.enabled ?? 1) && /\b(images|rootdir)\b/.test(s.content))
    .map((s) => [s.storage, `${s.storage}${s.type ? ` · ${s.type}` : ''}`]);
}

/** Dialog for the target of a migration; `remote(node)` tells whether a host is on another connection. */
export const migrationDialog = ({ targets, value, remote, targetHelp, fields = [], onSubmit, ...opts }) => formDialog({
  icon: 'migrate', size: 'lg', ...opts,
  fields: [
    { name: 'target', label: 'Ziel-Host', type: 'select', options: targets, value, required: true, onChange: async (target, form) => form.setOptions('target_storage', await diskStorages(target)), help: targetHelp },
    {
      type: 'info', showIf: (v) => remote(v.target),
      content: alertBox('info', 'Migration zwischen zwei Verbindungen (Cluster/Hosts): Disks und Konfiguration werden über das Netz übertragen, die Instanz behält ihre ID und wird anschließend auf der Quelle entfernt. Der Quellhost muss den Zielhost auf Port 8006 erreichen.', 'Verbindungsübergreifende Migration'),
    },
    { name: 'target_storage', label: 'Ziel-Speicher', type: 'select', optional: true, empty: 'Automatisch / gleicher Speicher', keepUnknown: false, options: () => diskStorages(value), half: true, help: 'Bei einer anderen Verbindung erforderlich. Proxmox prüft die tatsächliche Kompatibilität der Disks.' },
    { name: 'target_bridge', label: 'Ziel-Bridge', optional: true, placeholder: 'gleicher Name wie auf der Quelle', half: true, showIf: (v) => remote(v.target), help: 'z. B. vmbr0' },
    ...fields,
  ],
  onSubmit: (v) => {
    if (remote(v.target) && !v.target_storage) throw new Error('Bitte einen Ziel-Speicher für die Migration auswählen.');
    return onSubmit({ ...v, target_storage: v.target_storage || undefined, target_bridge: v.target_bridge || undefined });
  },
});

async function migrateGuest(g) {
  await resources.load();
  const nodes = resources.onlineNodes().filter((n) => n.node !== g.node);
  if (!nodes.length) {
    toast({ kind: 'warning', title: 'Kein Ziel verfügbar', text: 'Es gibt keinen weiteren Host im Inventar. Fügen Sie unter „Hosts & Cluster“ weitere Hosts hinzu.' });
    return;
  }
  const srcConn = connectionOfNode(g.node);
  const ranking = (await cloud.get('/cloud/placement', { type: g.type, cores: g.maxcpu || 1, memory: Math.ceil((g.maxmem || 0) / 1048576) || 512 }).catch(() => [])) || [];
  const rank = new Map(ranking.map((r) => [r.node, r]));
  const best = ranking.find((r) => r.fits && nodes.some((n) => n.node === r.node));
  const label = (n) => {
    const r = rank.get(n.node);
    const parts = [n.node];
    if (context.list.length > 1) parts.push(`· ${connectionName(n.connection)}`);
    if (n.connection !== srcConn) parts.push('(andere Verbindung)');
    if (best && best.node === n.node) parts.push('– empfohlen');
    else if (r && !r.fits) parts.push(`– ${r.reasons.join(', ')}`);
    return parts.join(' ');
  };
  const ordered = sortBy(nodes, (n) => -(rank.get(n.node)?.score ?? -2));
  const remote = (node) => connectionOfNode(node) !== srcConn;
  const running = g.status === 'running';
  const res = await migrationDialog({
    title: `${guestName(g)} migrieren`,
    submitText: 'Migrieren',
    targets: ordered.map((n) => [n.node, label(n)]), value: (best || ordered[0]).node, remote,
    targetHelp: 'Die Empfehlung berücksichtigt freien Arbeitsspeicher, CPU-Last und Hardware-Virtualisierung.',
    fields: [
      g.type === 'qemu' && running ? { name: 'online', label: 'Live-Migration (ohne Unterbrechung)', type: 'checkbox', value: true } : null,
      g.type === 'qemu' ? { name: 'local', label: 'Lokale Disks mitmigrieren', type: 'checkbox', value: true, showIf: (v) => !remote(v.target) } : null,
      g.type === 'lxc' && running ? { name: 'restart', label: 'Neustart-Migration (Container wird kurz gestoppt)', type: 'checkbox', value: true } : null,
    ],
    onSubmit: (v) => cloud.post('/cloud/migrate', {
      node: g.node, vmid: g.vmid, type: g.type, target: v.target, target_storage: v.target_storage, target_bridge: v.target_bridge,
      online: v.online || v.restart ? 1 : 0, with_local_disks: v.local ? 1 : 0,
    }),
  });
  if (res) trackTask(res.upid, { title: `${guestName(g)} migrieren` });
}

export function guestMenuItems(g, { includePower = true, includeOpen = true, onDeleted } = {}) {
  const instance = !g.template;
  return [
    includeOpen && { label: 'Details öffnen', icon: 'arrowRight', href: guestUrl(g) },
    instance && { label: 'Konsole (neues Fenster)', icon: 'terminal', onClick: () => openConsoleWindow(g) },
    ...(includePower && instance ? [{ header: 'Energie' }, ...powerMenuItems(g).filter((x) => x !== 'sep')] : []),
    { header: 'Verwaltung' },
    { label: instance ? 'Klonen' : 'Instanz aus Vorlage erstellen', icon: 'copy', onClick: () => cloneGuest(g) },
    instance && { label: 'Snapshot erstellen', icon: 'camera', href: guestUrl(g, 'snapshots') },
    instance && { label: 'In Vorlage umwandeln', icon: 'template', onClick: () => convertToTemplate(g) },
    { label: 'Migrieren', icon: 'migrate', onClick: () => migrateGuest(g) },
    'sep',
    { label: 'Löschen', icon: 'trash', danger: true, onClick: async () => { if (await deleteGuest(g) && onDeleted) onDeleted(); } },
  ];
}

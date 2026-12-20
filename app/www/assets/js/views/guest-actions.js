// Shared actions for VMs and containers

import { h, confirmDialog, formDialog, toast, alertBox } from '../ui.js';
import { api, cloud, context, connectionName } from '../api.js';
import { resources, trackTask, onlineNodes } from '../store.js';
import { guestName, guestUrl } from '../util.js';
import { storageOptions } from './common.js';

export const POWER = {
  start: { label: 'Starten', icon: 'play', verb: 'gestartet' },
  shutdown: { label: 'Herunterfahren', icon: 'power', verb: 'heruntergefahren', confirm: 'Das Gastsystem wird per ACPI bzw. Guest-Agent sauber heruntergefahren.' },
  reboot: { label: 'Neu starten', icon: 'restart', verb: 'neu gestartet', confirm: 'Das Gastsystem wird sauber neu gestartet.' },
  stop: { label: 'Stoppen (hart)', icon: 'stop', verb: 'gestoppt', danger: true, confirm: 'Die Instanz wird sofort ausgeschaltet – wie das Ziehen des Netzsteckers. Ungespeicherte Daten gehen verloren.' },
  reset: { label: 'Zurücksetzen (Reset)', icon: 'refresh', verb: 'zurückgesetzt', danger: true, qemuOnly: true, confirm: 'Die VM wird hart zurückgesetzt (Reset-Taste).' },
  suspend: { label: 'Pausieren', icon: 'pause', verb: 'pausiert', qemuOnly: true },
  resume: { label: 'Fortsetzen', icon: 'play', verb: 'fortgesetzt' },
};

export function guestBase(g) {
  return `/nodes/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}`;
}

export async function powerAction(g, action, { skipConfirm = false } = {}) {
  const def = POWER[action];
  if (def.confirm && !skipConfirm) {
    const ok = await confirmDialog({
      title: `${guestName(g)} ${def.label.toLowerCase().replace(' (hart)', '')}?`,
      message: def.confirm,
      confirmText: def.label,
      danger: !!def.danger,
    });
    if (!ok) return null;
  }
  const upid = await api.post(`${guestBase(g)}/status/${action}`);
  toast({ kind: 'info', title: `${guestName(g)}: ${def.label} …`, timeout: 2500 });
  return trackTask(upid, { title: `${guestName(g)} ${def.label.toLowerCase()}` }).catch(() => null);
}

export function powerMenuItems(g) {
  const running = g.status === 'running';
  const paused = g.qmpstatus === 'paused' || g.status === 'paused';
  const items = [];
  if (!running) items.push({ label: 'Starten', icon: 'play', onClick: () => powerAction(g, 'start'), disabled: g.template });
  if (running && paused) items.push({ label: 'Fortsetzen', icon: 'play', onClick: () => powerAction(g, 'resume') });
  if (running) {
    items.push({ label: 'Herunterfahren', icon: 'power', onClick: () => powerAction(g, 'shutdown') });
    items.push({ label: 'Neu starten', icon: 'restart', onClick: () => powerAction(g, 'reboot') });
    if (g.type === 'qemu' && !paused) items.push({ label: 'Pausieren', icon: 'pause', onClick: () => powerAction(g, 'suspend') });
    items.push('sep');
    items.push({ label: 'Stoppen (hart)', icon: 'stop', danger: true, onClick: () => powerAction(g, 'stop') });
    if (g.type === 'qemu') items.push({ label: 'Zurücksetzen', icon: 'refresh', danger: true, onClick: () => powerAction(g, 'reset') });
  }
  return items;
}

export function consoleUrl({ type, node, vmid, name, mode }) {
  const p = new URLSearchParams();
  const consoleType = type === 'qemu' ? 'kvm' : type;
  p.set('console', consoleType);
  if (mode === 'xtermjs') p.set('xtermjs', '1');
  else { p.set('novnc', '1'); p.set('resize', 'scale'); }
  p.set('vmid', String(vmid || 0));
  p.set('vmname', name || '');
  p.set('node', node);
  p.set('cmd', '');
  return `/console?${p.toString()}`;
}

export function openConsoleWindow(opts) {
  const w = window.open(consoleUrl(opts), `console-${opts.node}-${opts.vmid || opts.type}`,
    'toolbar=no,location=no,status=no,menubar=no,resizable=yes,width=1024,height=768');
  if (w) w.focus();
}

export async function deleteGuest(g) {
  const running = g.status === 'running';
  const res = await confirmDialog({
    title: `${guestName(g)} löschen?`,
    danger: true,
    confirmText: 'Endgültig löschen',
    typeToConfirm: String(g.vmid),
    message: h('div', { class: 'flex-col gap-12' },
      h('div', null, `Die ${g.type === 'lxc' ? 'Container' : 'VM'} „${guestName(g)}“ (ID ${g.vmid}) wird mitsamt ihrer Disks dauerhaft gelöscht. Dies kann nicht rückgängig gemacht werden.`),
      running ? alertBox('warning', 'Die Instanz läuft noch und wird vor dem Löschen hart gestoppt.') : null),
    checks: [
      { name: 'purge', label: 'Aus Backup-Jobs, Replikation und HA entfernen', checked: true },
      { name: 'disks', label: 'Nicht referenzierte Disks ebenfalls löschen', checked: true },
    ],
  });
  if (!res) return false;
  if (running) {
    const upid = await api.post(`${guestBase(g)}/status/stop`);
    await trackTask(upid, { silent: true });
  }
  const params = {};
  if (res.purge) params.purge = 1;
  if (res.disks) params['destroy-unreferenced-disks'] = 1;
  const upid = await api.del(guestBase(g), params);
  toast({ kind: 'info', title: `${guestName(g)} wird gelöscht …`, timeout: 2500 });
  trackTask(upid, { title: `${guestName(g)} löschen` }).catch(() => {});
  return true;
}

export async function cloneGuest(g) {
  const nextid = await api.get('/cluster/nextid');
  const nodes = await onlineNodes();
  const pools = (await api.get('/pools').catch(() => [])) || [];
  const isTpl = !!g.template;
  const result = await formDialog({
    title: `${guestName(g)} klonen`,
    icon: 'copy',
    submitText: 'Klonen',
    intro: isTpl ? 'Aus dieser Vorlage wird eine neue Instanz erstellt.' : 'Es wird eine vollständige, unabhängige Kopie erstellt.',
    fields: [
      { name: 'newid', label: 'Neue ID', type: 'number', required: true, min: 100, value: nextid, half: true },
      { name: 'name', label: g.type === 'lxc' ? 'Hostname' : 'Name', value: `${g.name || 'clone'}-clone`, required: true, half: true, pattern: /^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$/, patternMsg: 'Nur Buchstaben, Ziffern, Punkt und Bindestrich' },
      nodes.length > 1 ? { name: 'target', label: 'Ziel-Host', type: 'select', options: nodes, value: g.node, half: true } : null,
      isTpl ? { name: 'full', label: 'Vollständiger Klon (unabhängig von der Vorlage)', type: 'checkbox', value: true, help: 'Ohne diese Option wird ein Linked Clone erstellt (schneller, aber an die Vorlage gebunden).' } : null,
      { name: 'storage', label: 'Ziel-Speicher', type: 'select', empty: 'Wie Quelle', options: () => storageOptions(g.node, g.type === 'lxc' ? 'rootdir' : 'images'), half: true, showIf: (v) => !isTpl || v.full },
      pools.length ? { name: 'pool', label: 'Projekt', type: 'select', empty: '— keines —', options: pools.map((p) => p.poolid), half: true } : null,
    ].filter(Boolean),
    onSubmit: async (v) => {
      const params = { newid: v.newid };
      if (g.type === 'lxc') params.hostname = v.name; else params.name = v.name;
      if (v.target && v.target !== g.node) params.target = v.target;
      if (!isTpl || v.full) params.full = 1;
      if (v.storage) params.storage = v.storage;
      if (v.pool) params.pool = v.pool;
      return api.post(`${guestBase(g)}/clone`, params);
    },
  });
  if (!result) return null;
  toast({ kind: 'info', title: 'Klonvorgang gestartet', timeout: 2500 });
  trackTask(result, { title: `${guestName(g)} klonen` }).catch(() => {});
  return result;
}

export async function convertToTemplate(g) {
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
  if (upid) await trackTask(upid, { title: `${guestName(g)} in Vorlage umwandeln` }).catch(() => {});
  else { toast({ kind: 'success', title: 'In Vorlage umgewandelt' }); resources.refresh(); }
}

export async function migrateGuest(g) {
  const data = await resources.load();
  const nodes = resources.nodes(data).filter((n) => n.status === 'online' && n.node !== g.node);
  if (!nodes.length) {
    toast({ kind: 'warning', title: 'Kein Ziel verfügbar', text: 'Es gibt keinen weiteren Host im Inventar. Fügen Sie unter „Hosts & Cluster“ weitere Hosts hinzu.' });
    return;
  }
  const srcConn = g.connection || (resources.nodes(data).find((n) => n.node === g.node) || {}).connection;
  const memMiB = Math.ceil((g.maxmem || 0) / 1048576) || 512;
  const ranking = await cloud.get('/cloud/placement', { type: g.type, cores: g.maxcpu || 1, memory: memMiB }).catch(() => []);
  const rank = new Map((ranking || []).map((r) => [r.node, r]));
  const best = (ranking || []).find((r) => r.fits && r.node !== g.node);
  const multi = context.list.length > 1;
  const label = (n) => {
    const r = rank.get(n.node);
    const parts = [n.node];
    if (multi) parts.push(`· ${connectionName(n.connection)}`);
    if (n.connection !== srcConn) parts.push('(andere Verbindung)');
    if (best && best.node === n.node) parts.push('– empfohlen');
    else if (r && !r.fits) parts.push(`– ${r.reasons.join(', ')}`);
    return parts.join(' ');
  };
  const ordered = [...nodes].sort((a, b) => ((rank.get(b.node) || {}).score ?? -2) - ((rank.get(a.node) || {}).score ?? -2));
  const connOf = (node) => (nodes.find((n) => n.node === node) || {}).connection;
  const targetStorages = async (target) => {
    if (!target) return [];
    const list = await api.get(`/nodes/${encodeURIComponent(target)}/storage`).catch(() => []);
    return (list || []).filter((s) => s.enabled !== 0 && s.enabled !== false && /(^|[,;])(images|rootdir)([,;]|$)/.test(String(s.content || '')))
      .map((s) => [s.storage, `${s.storage}${s.type ? ` · ${s.type}` : ''}`]);
  };
  const running = g.status === 'running';
  const res = await formDialog({
    title: `${guestName(g)} migrieren`,
    icon: 'migrate',
    submitText: 'Migrieren',
    size: 'lg',
    fields: [
      { name: 'target', label: 'Ziel-Host', type: 'select', options: ordered.map((n) => [n.node, label(n)]), value: best ? best.node : ordered[0].node, required: true, onChange: async (target, form) => form.setOptions('target_storage', await targetStorages(target)), help: 'Die Empfehlung berücksichtigt freien Arbeitsspeicher, CPU-Last und Hardware-Virtualisierung.' },
      {
        type: 'info',
        content: (v) => (connOf(v.target) !== srcConn
          ? alertBox('info', 'Migration zwischen zwei Verbindungen (Cluster/Hosts): Disks und Konfiguration werden über das Netz übertragen, die Instanz behält ihre ID und wird anschließend auf der Quelle entfernt. Der Quellhost muss den Zielhost auf Port 8006 erreichen.', 'Verbindungsübergreifende Migration')
          : null),
      },
      { name: 'target_storage', label: 'Ziel-Speicher', type: 'select', optional: true, empty: 'Automatisch / gleicher Speicher', keepUnknown: false, options: () => targetStorages(best ? best.node : ordered[0]?.node), half: true, showIf: (v) => !!v.target, help: 'Verfügbare Datenspeicher am Zielhost. Proxmox prüft die tatsächliche Kompatibilität der Disks.' },
      { name: 'target_bridge', label: 'Ziel-Bridge', optional: true, placeholder: 'gleicher Name wie auf der Quelle', half: true, showIf: (v) => connOf(v.target) !== srcConn, help: 'z. B. vmbr0' },
      g.type === 'qemu' && running ? { name: 'online', label: 'Live-Migration (ohne Unterbrechung)', type: 'checkbox', value: true } : null,
      g.type === 'qemu' ? { name: 'local', label: 'Lokale Disks mitmigrieren', type: 'checkbox', value: true, showIf: (v) => connOf(v.target) === srcConn } : null,
      g.type === 'lxc' && running ? { name: 'restart', label: 'Neustart-Migration (Container wird kurz gestoppt)', type: 'checkbox', value: true } : null,
    ].filter(Boolean),
    onSubmit: (v) => {
      if (connOf(v.target) !== srcConn && !v.target_storage) throw new Error('Bitte einen Ziel-Speicher für die Migration auswählen.');
      return cloud.post('/cloud/migrate', {
        node: g.node, vmid: g.vmid, type: g.type, target: v.target,
        online: v.online || v.restart ? 1 : 0, with_local_disks: v.local ? 1 : 0,
        target_storage: v.target_storage || undefined, target_bridge: v.target_bridge || undefined,
      });
    },
  });
  if (res && res.upid) trackTask(res.upid, { title: `${guestName(g)} migrieren` }).catch(() => {});
}

export function guestMenuItems(g, { includePower = true, includeOpen = true, onDeleted } = {}) {
  const items = [];
  if (includeOpen) items.push({ label: 'Details öffnen', icon: 'arrowRight', href: guestUrl(g) });
  if (!g.template) items.push({ label: 'Konsole (neues Fenster)', icon: 'terminal', onClick: () => openConsoleWindow({ type: g.type, node: g.node, vmid: g.vmid, name: g.name }) });
  if (includePower && !g.template) {
    const p = powerMenuItems(g);
    if (p.length) items.push({ header: 'Energie' }, ...p.filter((x) => x !== 'sep'));
  }
  items.push({ header: 'Verwaltung' });
  items.push({ label: g.template ? 'Instanz aus Vorlage erstellen' : 'Klonen', icon: 'copy', onClick: () => cloneGuest(g) });
  if (!g.template) items.push({ label: 'Snapshot erstellen', icon: 'camera', href: guestUrl(g, 'snapshots') });
  if (!g.template) items.push({ label: 'In Vorlage umwandeln', icon: 'template', onClick: () => convertToTemplate(g) });
  items.push({ label: 'Migrieren', icon: 'migrate', onClick: () => migrateGuest(g) });
  items.push('sep');
  items.push({ label: 'Löschen', icon: 'trash', danger: true, onClick: async () => { if (await deleteGuest(g) && onDeleted) onDeleted(); } });
  return items;
}

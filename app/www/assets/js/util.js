// Formatting & parsing helpers

const nf = (d) => new Intl.NumberFormat('de-DE', { maximumFractionDigits: d, minimumFractionDigits: 0 });
const NF = [nf(0), nf(1), nf(2)];

export function num(n, digits = 0) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '–';
  return NF[Math.min(digits, 2)].format(Number(n));
}

export function fmtBytes(n, digits = 1) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '–';
  n = Number(n);
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  let i = 0;
  while (Math.abs(n) >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  const d = i === 0 ? 0 : (Math.abs(n) >= 100 ? 0 : digits);
  return `${num(n, d)} ${units[i]}`;
}

export function fmtRate(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '–';
  return `${fmtBytes(n)}/s`;
}

export function fmtPct(frac, digits = 1) {
  if (frac === null || frac === undefined || Number.isNaN(Number(frac))) return '–';
  return `${num(frac * 100, digits)} %`;
}

export function fmtUptime(sec) {
  sec = Number(sec || 0);
  if (!sec) return '–';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d} T ${h} Std`;
  if (h > 0) return `${h} Std ${m} Min`;
  if (m > 0) return `${m} Min`;
  return `${sec} s`;
}

export function fmtDuration(sec) {
  sec = Math.max(0, Math.round(Number(sec || 0)));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h) return `${h}h ${m}m ${s}s`;
  if (m) return `${m}m ${s}s`;
  return `${s}s`;
}

const dtf = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' });
const dtfShort = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const dfmt = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium' });

export function fmtDate(epoch, short = false) {
  if (!epoch) return '–';
  const d = new Date(Number(epoch) * 1000);
  return (short ? dtfShort : dtf).format(d);
}

export function fmtDay(epoch) {
  if (!epoch) return '–';
  return dfmt.format(new Date(Number(epoch) * 1000));
}

export function fmtRelative(epoch) {
  if (!epoch) return '–';
  const diff = Date.now() / 1000 - Number(epoch);
  if (diff < 0) {
    const f = -diff;
    if (f < 3600) return `in ${Math.max(1, Math.round(f / 60))} Min`;
    if (f < 86400) return `in ${Math.round(f / 3600)} Std`;
    return `in ${Math.round(f / 86400)} T`;
  }
  if (diff < 45) return 'gerade eben';
  if (diff < 3600) return `vor ${Math.max(1, Math.round(diff / 60))} Min`;
  if (diff < 86400) return `vor ${Math.round(diff / 3600)} Std`;
  if (diff < 86400 * 30) return `vor ${Math.round(diff / 86400)} T`;
  return fmtDay(epoch);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function debounce(fn, ms = 200) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

export function uniq(arr) { return [...new Set(arr)]; }

export function sortBy(arr, fn) {
  return [...arr].sort((a, b) => {
    const x = fn(a); const y = fn(b);
    if (typeof x === 'number' && typeof y === 'number') return x - y;
    return String(x ?? '').localeCompare(String(y ?? ''), 'de', { numeric: true });
  });
}

export function groupBy(arr, fn) {
  const out = new Map();
  for (const x of arr) {
    const k = fn(x);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(x);
  }
  return out;
}

/** Parses a PVE property string like "virtio=AA:BB,bridge=vmbr0,firewall=1". */
export function parsePropString(str, defaultKey) {
  const out = {};
  if (str === undefined || str === null) return out;
  String(str).split(',').forEach((part, idx) => {
    if (part === '') return;
    const eq = part.indexOf('=');
    if (eq === -1) {
      if (defaultKey && idx === 0) out[defaultKey] = part;
      else out[part] = '1';
    } else {
      out[part.slice(0, eq)] = part.slice(eq + 1);
    }
  });
  return out;
}

/** Builds a PVE property string; defaultKey value is written first without key. */
export function buildPropString(obj, defaultKey) {
  const parts = [];
  if (defaultKey && obj[defaultKey] !== undefined && obj[defaultKey] !== '') parts.push(String(obj[defaultKey]));
  for (const [k, v] of Object.entries(obj)) {
    if (k === defaultKey || v === undefined || v === null || v === '') continue;
    parts.push(`${k}=${typeof v === 'boolean' ? (v ? 1 : 0) : v}`);
  }
  return parts.join(',');
}

const NIC_MODELS = ['virtio', 'e1000', 'e1000e', 'rtl8139', 'vmxnet3', 'ne2k_pci', 'pcnet', 'i82551', 'i82557b', 'i82559er', 'ne2k_isa', 'e1000-82540em', 'e1000-82544gc', 'e1000-82545em'];

/** Parses a qemu netX value: "virtio=BC:24:11:00:00:01,bridge=vmbr0,firewall=1" */
export function parseQemuNet(str) {
  const p = parsePropString(str);
  const out = { ...p };
  for (const m of NIC_MODELS) {
    if (p[m] !== undefined) { out.model = m; out.macaddr = p[m] === '1' ? '' : p[m]; delete out[m]; }
  }
  if (p.model) out.model = p.model;
  return out;
}

export function buildQemuNet(o) {
  const parts = [o.macaddr ? `${o.model || 'virtio'}=${o.macaddr}` : (o.model || 'virtio')];
  for (const [k, v] of Object.entries(o)) {
    if (['model', 'macaddr'].includes(k) || v === undefined || v === null || v === '' || v === false) continue;
    parts.push(`${k}=${v === true ? 1 : v}`);
  }
  return parts.join(',');
}

/** Parses "UPID:node:pid:pstart:starttime:type:id:user:" */
export function parseUPID(upid) {
  const p = String(upid || '').split(':');
  if (p.length < 8 || p[0] !== 'UPID') return { node: null };
  return {
    node: p[1], pid: parseInt(p[2], 16), pstart: parseInt(p[3], 16), starttime: parseInt(p[4], 16),
    type: p[5], id: p[6], user: p[7],
  };
}

const TASK_LABELS = {
  qmstart: 'VM starten', qmstop: 'VM stoppen', qmshutdown: 'VM herunterfahren', qmreboot: 'VM neu starten', qmreset: 'VM zurücksetzen',
  qmsuspend: 'VM anhalten', qmresume: 'VM fortsetzen', qmpause: 'VM pausieren', qmcreate: 'VM erstellen', qmclone: 'VM klonen',
  qmdestroy: 'VM löschen', qmigrate: 'VM migrieren', qmsnapshot: 'Snapshot erstellen', qmrollback: 'Snapshot zurücksetzen',
  qmdelsnapshot: 'Snapshot löschen', qmtemplate: 'In Vorlage umwandeln', qmrestore: 'VM wiederherstellen', qmmove: 'Disk verschieben',
  qmconfig: 'VM-Konfiguration', qmresize: 'Disk vergrößern', qmimport: 'Disk importieren', qmrrestore: 'VM wiederherstellen',
  vzstart: 'Container starten', vzstop: 'Container stoppen', vzshutdown: 'Container herunterfahren', vzreboot: 'Container neu starten',
  vzsuspend: 'Container anhalten', vzresume: 'Container fortsetzen', vzcreate: 'Container erstellen', vzclone: 'Container klonen',
  vzdestroy: 'Container löschen', vzmigrate: 'Container migrieren', vzsnapshot: 'Snapshot erstellen', vzrollback: 'Snapshot zurücksetzen',
  vzdelsnapshot: 'Snapshot löschen', vztemplate: 'In Vorlage umwandeln', vzrestore: 'Container wiederherstellen', vzresize: 'Volume vergrößern',
  move_volume: 'Volume verschieben', vzdump: 'Backup', vncproxy: 'Konsole', vncshell: 'Shell', termproxy: 'Terminal', spiceproxy: 'SPICE-Konsole',
  imgcopy: 'Image kopieren', imgdel: 'Volume löschen', download: 'Download', aptupdate: 'Paketlisten aktualisieren', startall: 'Alle starten',
  stopall: 'Alle stoppen', suspendall: 'Alle anhalten', migrateall: 'Alle migrieren', srvstart: 'Dienst starten', srvstop: 'Dienst stoppen',
  srvrestart: 'Dienst neu starten', srvreload: 'Dienst neu laden', reboot: 'Host neu starten', shutdown: 'Host herunterfahren',
  diskinit: 'Disk initialisieren', wipedisk: 'Disk löschen', zfscreate: 'ZFS-Pool erstellen', lvmcreate: 'LVM erstellen',
  lvmthincreate: 'LVM-Thin erstellen', dircreate: 'Verzeichnis erstellen', acmerenew: 'Zertifikat erneuern', acmenewcert: 'Zertifikat bestellen',
  reloadnetworkall: 'SDN anwenden', 'pull_file': 'Datei laden', prunebackups: 'Backups bereinigen', 'pbs-download': 'PBS-Download',
  'qmcreate-import': 'Import', 'hamigrate': 'HA-Migration', 'hastart': 'HA-Start', 'hastop': 'HA-Stopp', 'auth-realm-sync': 'Realm synchronisieren',
  'auth-realm-sync-test': 'Realm-Sync (Test)', 'vzdump-restore': 'Wiederherstellen', 'pvescheduler': 'Scheduler', 'cephcreatemon': 'Ceph-Monitor',
};

export function taskLabel(type) {
  return TASK_LABELS[type] || type || 'Aufgabe';
}

export function taskTitle(t) {
  const label = taskLabel(t.type);
  return t.id ? `${label} ${t.id}` : label;
}

export function taskStatus(t) {
  if (!t.endtime && (t.status === undefined || t.status === 'running' || t.status === '')) return { kind: 'info', label: 'Läuft', running: true };
  const s = t.status || t.exitstatus || '';
  if (s === 'OK') return { kind: 'ok', label: 'OK' };
  if (String(s).startsWith('WARNINGS')) return { kind: 'warn', label: 'Warnungen' };
  return { kind: 'err', label: 'Fehler' };
}

export function guestTypeLabel(type) {
  return type === 'qemu' ? 'VM' : type === 'lxc' ? 'Container' : type;
}

export function guestName(g) {
  return g.name || `${g.type === 'lxc' ? 'CT' : 'VM'} ${g.vmid}`;
}

export function guestUrl(g, tab) {
  return `#/instance/${encodeURIComponent(g.node)}/${g.type}/${g.vmid}${tab ? `/${tab}` : ''}`;
}

export function splitTags(tags) {
  if (!tags) return [];
  return String(tags).split(/[;, ]+/).filter(Boolean);
}

export const OS_TYPES = [
  ['l26', 'Linux (Kernel 2.6 – 6.x)'],
  ['win11', 'Windows 11 / Server 2022 / 2025'],
  ['win10', 'Windows 10 / Server 2016 / 2019'],
  ['win8', 'Windows 8 / Server 2012'],
  ['win7', 'Windows 7 / Server 2008 R2'],
  ['solaris', 'Solaris'],
  ['other', 'Andere'],
];

export function osLabel(ostype) {
  const f = OS_TYPES.find(([k]) => k === ostype);
  return f ? f[1] : (ostype || '–');
}

export const CPU_TYPES = [
  ['x86-64-v2-AES', 'x86-64-v2-AES (Standard)'],
  ['x86-64-v3', 'x86-64-v3'],
  ['x86-64-v4', 'x86-64-v4'],
  ['host', 'host (alle Host-Features)'],
  ['kvm64', 'kvm64'],
  ['qemu64', 'qemu64'],
  ['max', 'max'],
];

export function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.position = 'fixed';
  ta.style.opacity = '0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } finally { ta.remove(); }
  return Promise.resolve();
}

export function downloadText(filename, text, type = 'text/plain') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

/** volid "local:iso/debian.iso" -> "debian.iso" */
export function volName(volid) {
  const s = String(volid || '');
  const afterColon = s.includes(':') ? s.slice(s.indexOf(':') + 1) : s;
  return afterColon.split('/').pop();
}

export function volStorage(volid) {
  const s = String(volid || '');
  return s.includes(':') ? s.slice(0, s.indexOf(':')) : '';
}

export function isValidHostname(v) {
  return /^(?=.{1,253}$)([a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/.test(v);
}

export function isCidr4(v) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/.exec(v || '');
  return !!m && m.slice(1, 5).every((x) => Number(x) <= 255) && Number(m[5]) <= 32;
}

export function isIp4(v) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v || '');
  return !!m && m.slice(1, 5).every((x) => Number(x) <= 255);
}

export function isCidr6(v) {
  return /^[0-9a-fA-F:]+\/\d{1,3}$/.test(v || '') && (v.match(/:/g) || []).length >= 2;
}

export function isIp6(v) {
  return /^[0-9a-fA-F:]+$/.test(v || '') && (v.match(/:/g) || []).length >= 2;
}

export function parseSshKeys(text) {
  return String(text || '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
}

export function validSshKey(line) {
  return /^(ssh-ed25519|ssh-rsa|ssh-dss|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+[A-Za-z0-9+/=]+(\s.*)?$/.test(line);
}

/** PVE wants qemu sshkeys double URL-encoded (value itself must be URI-encoded). */
export function encodeSshKeys(text) {
  return encodeURIComponent(parseSshKeys(text).join('\n') + '\n').replace(/'/g, '%27');
}

export function decodeSshKeys(value) {
  try { return decodeURIComponent(value || '').trim(); } catch { return value || ''; }
}

export function pathEnc(...segments) {
  return segments.map((s) => encodeURIComponent(String(s))).join('/');
}

export function bytesFromGiB(g) { return Math.round(Number(g) * 1024 * 1024 * 1024); }

/** Parses a PVE size string like "32G", "512M", "1T" into bytes. */
export function parseSize(str) {
  const m = /^(\d+(?:\.\d+)?)([KMGT]?)$/i.exec(String(str || '').trim());
  if (!m) return null;
  const mul = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2].toUpperCase()];
  return Math.round(parseFloat(m[1]) * mul);
}

export function randomBytes(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return a;
}

export function base32(bytes) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0; let value = 0; let out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}

export function b64urlToBytes(s) {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

export function bytesToB64url(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function bytesToB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function initials(name) {
  const base = String(name || '?').split('@')[0];
  const parts = base.split(/[._\-\s]+/).filter(Boolean);
  return ((parts[0] || '?')[0] + (parts[1] ? parts[1][0] : '')).toUpperCase();
}

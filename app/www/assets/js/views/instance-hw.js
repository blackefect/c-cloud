// Instance "Ressourcen" (hardware) and "Cloud-Init" tabs

import { h, mount, btn, card, createTable, menuButton, formDialog, confirmDialog, toastOk, alertBox, badge, icon, emptyState, createForm, toastError, infoDialog } from '../ui.js';
import { api, errorText } from '../api.js';
import { trackTask, myTenant } from '../store.js';
import {
  fmtBytes, parsePropString, buildPropString, parseQemuNet, buildQemuNet, parseSize, volName, CPU_TYPES,
  decodeSshKeys, encodeSshKeys, isCidr4, isIp4, isCidr6, isIp6, parseSshKeys, validSshKey,
} from '../util.js';
import {
  bridgeOptions, storageOptions, isoOptions, sshKeysControl, splitNetChoice, netChoice, isFixedVlan,
} from './common.js';
import { powerAction } from './guest-actions.js';

const DISK_RE = /^(ide|sata|scsi|virtio)(\d+)$/;
const BUS_MAX = { scsi: 31, virtio: 16, sata: 6, ide: 4 };
const MAC_RE = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;

function mib(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || v === undefined || v === null || v === '') return '–';
  if (n === 0) return '0 MiB';
  return n >= 1024 ? `${(n / 1024).toLocaleString('de-DE', { maximumFractionDigits: 2 })} GiB` : `${n} MiB`;
}

async function applyResult(r, title) {
  if (typeof r === 'string' && r.startsWith('UPID:')) await trackTask(r, { title, quietSuccess: true });
}

/* ------------------------------------------------------------------------
   Hardware tab
   ------------------------------------------------------------------------ */
export async function hardwareTab(el, inst) {
  const { type, base, node } = inst;
  let entries = new Map();
  const alertHost = h('div');

  const eff = (key) => {
    const e = entries.get(key);
    if (!e) return undefined;
    return e.pending !== undefined ? e.pending : e.value;
  };
  const usedKeys = () => new Set([...entries.keys()]);
  const nextFree = (prefix, max) => {
    const used = usedKeys();
    for (let i = 0; i < max; i++) if (!used.has(`${prefix}${i}`)) return `${prefix}${i}`;
    return null;
  };

  const put = async (params, title) => {
    const r = await api.put(`${base}/config`, params);
    await applyResult(r, title);
  };
  const post = async (params, title) => {
    const r = await api.post(`${base}/config`, params);
    await applyResult(r, title);
  };
  const done = async (msg) => { if (msg) toastOk(msg); await load(); };

  const table = createTable({
    rowKey: (r) => r.key,
    footer: false,
    columns: [
      {
        key: 'label', title: 'Gerät', width: '260px',
        render: (r) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon' }, icon(r.icon, 15)), h('div', null, h('div', { class: 'cell-main' }, r.label), r.sub ? h('div', { class: 'cell-sub mono' }, r.sub) : null)),
      },
      {
        key: 'value', title: 'Konfiguration',
        render: (r) => h('div', null,
          h('div', null, r.value),
          r.pending !== undefined && r.pending !== null ? h('span', { class: 'pending' }, icon('clock', 12), ' Ausstehend: ', r.pending) : null,
          r.deleting ? h('span', { class: 'pending' }, icon('clock', 12), ' Wird beim nächsten Neustart entfernt') : null),
      },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (r) => {
          const acts = (r.actions || []).filter(Boolean);
          if (!acts.length) return '';
          if (acts.length === 1) return btn(acts[0].label, { size: 'sm', icon: acts[0].icon, kind: acts[0].danger ? 'danger-outline' : null, onClick: acts[0].onClick });
          return h('div', { class: 'row-actions' },
            btn(acts[0].label, { size: 'sm', icon: acts[0].icon, onClick: acts[0].onClick }),
            menuButton('Weitere Aktionen', acts.slice(1), { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }));
        },
      },
    ],
  });

  /* ---------- dialogs: qemu ---------- */
  const editQemuMemory = async () => {
    const mem = parsePropString(eff('memory') || '512', 'current').current;
    const balloon = eff('balloon');
    const r = await formDialog({
      title: 'Arbeitsspeicher', icon: 'memory',
      fields: [
        { name: 'memory', label: 'Arbeitsspeicher', type: 'number', suffix: 'MiB', min: 16, required: true, value: Number(mem), help: '1 GiB = 1024 MiB · z. B. 2048, 4096, 8192' },
        { name: 'ballooning', type: 'checkbox', label: 'Ballooning-Gerät aktivieren', value: balloon !== '0', help: 'Ermöglicht dynamische Speicheranpassung und eine genaue Anzeige des belegten Speichers.' },
        { name: 'balloon', label: 'Minimaler Arbeitsspeicher', type: 'number', suffix: 'MiB', optional: true, min: 0, value: balloon && balloon !== '0' ? Number(balloon) : '', showIf: (v) => v.ballooning, validate: (v, all) => (v > all.memory ? 'Darf nicht größer als der Arbeitsspeicher sein' : null) },
      ],
      onSubmit: (v) => {
        const p = { memory: v.memory };
        if (!v.ballooning) p.balloon = 0;
        else if (v.balloon) p.balloon = v.balloon;
        else if (balloon !== undefined) p.delete = 'balloon';
        return put(p);
      },
    });
    if (r) done('Arbeitsspeicher geändert');
  };

  const editQemuCpu = async () => {
    const cpuProps = parsePropString(eff('cpu') || '', 'cputype');
    const r = await formDialog({
      title: 'Prozessoren', icon: 'cpu',
      fields: [
        { name: 'sockets', label: 'Sockel', type: 'number', min: 1, max: 16, required: true, value: Number(eff('sockets') || 1), half: true },
        { name: 'cores', label: 'Kerne pro Sockel', type: 'number', min: 1, max: 256, required: true, value: Number(eff('cores') || 1), half: true },
        { name: 'cputype', label: 'CPU-Typ', type: 'select', options: CPU_TYPES, empty: 'Standard (kvm64)', value: cpuProps.cputype || '', help: '„host“ bietet maximale Leistung, verhindert aber Live-Migration zwischen unterschiedlichen CPUs.' },
        { name: 'cpulimit', label: 'CPU-Limit', type: 'number', min: 0, max: 128, step: 0.1, optional: true, value: eff('cpulimit') || '', half: true, help: '0 bzw. leer = unbegrenzt' },
        { name: 'cpuunits', label: 'CPU-Gewichtung', type: 'number', min: 1, max: 10000, optional: true, value: eff('cpuunits') || '', half: true, help: 'Standard: 100' },
        { name: 'numa', type: 'checkbox', label: 'NUMA aktivieren', value: eff('numa') === '1' },
      ],
      onSubmit: (v) => {
        const p = { sockets: v.sockets, cores: v.cores, numa: v.numa ? 1 : 0 };
        const del = [];
        if (v.cputype) { cpuProps.cputype = v.cputype; p.cpu = buildPropString(cpuProps, 'cputype'); } else if (eff('cpu') !== undefined) del.push('cpu');
        if (v.cpulimit) p.cpulimit = v.cpulimit; else if (eff('cpulimit') !== undefined) del.push('cpulimit');
        if (v.cpuunits) p.cpuunits = v.cpuunits; else if (eff('cpuunits') !== undefined) del.push('cpuunits');
        if (del.length) p.delete = del.join(',');
        return put(p);
      },
    });
    if (r) done('Prozessor-Konfiguration geändert');
  };

  const editSelect = async (key, title, options, emptyLabel, help) => {
    const r = await formDialog({
      title,
      fields: [{ name: 'v', label: title, type: 'select', options, empty: emptyLabel, value: parsePropString(eff(key) || '', 'type').type || '', help }],
      onSubmit: (v) => {
        if (key === 'vga') {
          const props = parsePropString(eff(key) || '', 'type');
          if (!v.v) return put({ delete: key });
          props.type = v.v;
          return put({ [key]: buildPropString(props, 'type') });
        }
        return put(v.v ? { [key]: v.v } : { delete: key });
      },
    });
    if (r) done(`${title} geändert`);
  };

  const resizeDisk = async (key, sizeStr) => {
    const r = await formDialog({
      title: `${key} vergrößern`, icon: 'disk',
      intro: `Aktuelle Größe: ${sizeStr || 'unbekannt'}. Disks können nur vergrößert werden. Bei Cloud-Images wird das Dateisystem beim nächsten Start automatisch erweitert, sonst muss die Partition im Gast angepasst werden.`,
      fields: [{ name: 'inc', label: 'Vergrößern um', type: 'number', suffix: 'GiB', min: 1, required: true, value: 10 }],
      submitText: 'Vergrößern',
      onSubmit: async (v) => {
        const res = await api.put(`${base}/resize`, { disk: key, size: `+${v.inc}G` });
        await applyResult(res, `${key} vergrößern`);
      },
    });
    if (r) done(`${key} wurde vergrößert`);
  };

  const moveDisk = async (key) => {
    const current = parsePropString(eff(key) || '', type === 'lxc' ? 'volume' : 'file');
    const curStorage = String(current.file || current.volume || '').split(':')[0];
    const r = await formDialog({
      title: `${key} verschieben`, icon: 'migrate',
      intro: `Die Disk liegt aktuell auf „${curStorage}“.`,
      fields: [
        { name: 'storage', label: 'Ziel-Speicher', type: 'select', required: true, options: async () => (await storageOptions(node, type === 'lxc' ? 'rootdir' : 'images')).filter(([s]) => s !== curStorage) },
        { name: 'delete', type: 'checkbox', label: 'Quelle nach dem Verschieben löschen', value: true },
      ],
      submitText: 'Verschieben',
      onSubmit: async (v) => {
        const res = type === 'qemu'
          ? await api.post(`${base}/move_disk`, { disk: key, storage: v.storage, delete: v.delete ? 1 : 0 })
          : await api.post(`${base}/move_volume`, { volume: key, storage: v.storage, delete: v.delete ? 1 : 0 });
        trackTask(res, { title: `${key} verschieben` }).then(() => load()).catch(() => {});
      },
    });
    if (r) toastOk('Verschieben gestartet');
  };

  const editDiskOptions = async (key) => {
    const bus = DISK_RE.exec(key)[1];
    const props = parsePropString(eff(key), 'file');
    const scsihw = eff('scsihw') || 'lsi';
    const r = await formDialog({
      title: `${key} – Optionen`, icon: 'disk',
      fields: [
        { name: 'cache', label: 'Cache', type: 'select', options: [['', 'Standard (kein Cache)'], ['writeback', 'Write back'], ['writethrough', 'Write through'], ['directsync', 'Direct sync'], ['unsafe', 'Write back (unsicher)'], ['none', 'Kein Cache']], value: props.cache || '' },
        { name: 'discard', type: 'checkbox', label: 'Discard / TRIM', value: props.discard === 'on', help: 'Gibt freigegebenen Speicher an Thin-Provisioning-Speicher zurück.' },
        bus !== 'virtio' ? { name: 'ssd', type: 'checkbox', label: 'SSD-Emulation', value: props.ssd === '1' } : null,
        bus === 'virtio' || (bus === 'scsi' && scsihw === 'virtio-scsi-single') ? { name: 'iothread', type: 'checkbox', label: 'IO-Thread', value: props.iothread === '1' } : null,
        { name: 'backup', type: 'checkbox', label: 'In Backups einbeziehen', value: props.backup !== '0' },
      ].filter(Boolean),
      onSubmit: (v) => {
        props.cache = v.cache || undefined;
        props.discard = v.discard ? 'on' : undefined;
        if ('ssd' in v) props.ssd = v.ssd ? 1 : undefined;
        if ('iothread' in v) props.iothread = v.iothread ? 1 : undefined;
        props.backup = v.backup ? undefined : 0;
        return put({ [key]: buildPropString(props, 'file') });
      },
    });
    if (r) done('Disk-Optionen gespeichert');
  };

  const detach = async (key, label) => {
    const ok = await confirmDialog({
      title: `${label} trennen?`,
      message: type === 'lxc' && key.startsWith('mp')
        ? 'Der Mountpoint wird getrennt. Das Volume bleibt als „nicht verwendete Disk“ erhalten und kann später gelöscht oder wieder eingebunden werden.'
        : 'Das Gerät wird von der Instanz getrennt. Disks bleiben als „nicht verwendete Disk“ erhalten.',
      confirmText: 'Trennen', danger: true,
    });
    if (!ok) return;
    await put({ delete: key });
    done(`${label} getrennt`);
  };

  const removeDevice = async (key, label) => {
    const ok = await confirmDialog({ title: `${label} entfernen?`, message: `Das Gerät „${key}“ wird aus der Konfiguration entfernt.`, confirmText: 'Entfernen', danger: true });
    if (!ok) return;
    await put({ delete: key });
    done(`${label} entfernt`);
  };

  const deleteUnused = async (key, volid) => {
    const ok = await confirmDialog({ title: 'Disk endgültig löschen?', message: `Das Volume „${volid}“ wird unwiderruflich gelöscht.`, confirmText: 'Endgültig löschen', danger: true, typeToConfirm: key });
    if (!ok) return;
    const r = await api.put(`${base}/config`, { delete: key });
    await applyResult(r);
    done('Disk gelöscht');
  };

  const attachUnused = async (key, volid) => {
    if (type === 'lxc') {
      const mp = nextFree('mp', 256);
      const r = await formDialog({
        title: 'Volume einbinden',
        fields: [{ name: 'path', label: 'Pfad im Container', required: true, placeholder: '/mnt/data', pattern: /^\/.+/, patternMsg: 'Absoluter Pfad erforderlich' }],
        onSubmit: (v) => put({ [mp]: `${volid},mp=${v.path}`, delete: key }),
      });
      if (r) done('Volume eingebunden');
      return;
    }
    const r = await formDialog({
      title: 'Disk anhängen',
      fields: [{ name: 'bus', label: 'Bus', type: 'select', options: [['scsi', 'SCSI'], ['virtio', 'VirtIO Block'], ['sata', 'SATA'], ['ide', 'IDE']], value: 'scsi' }],
      onSubmit: (v) => {
        const k = nextFree(v.bus, BUS_MAX[v.bus]);
        if (!k) throw new Error('Kein freier Steckplatz auf diesem Bus');
        return put({ [k]: volid });
      },
    });
    if (r) done('Disk angehängt');
  };

  const changeIso = async (key) => {
    const props = parsePropString(eff(key), 'file');
    const r = await formDialog({
      title: 'Medium wechseln', icon: 'disc',
      fields: [{ name: 'iso', label: 'ISO-Image', type: 'select', empty: 'Kein Medium', options: () => isoOptions(node), value: props.file && props.file !== 'none' ? props.file : '' }],
      onSubmit: (v) => { props.file = v.iso || 'none'; props.media = 'cdrom'; return put({ [key]: buildPropString(props, 'file') }); },
    });
    if (r) done('Medium gewechselt');
  };

  // Network of a NIC: "bridge" with an optional VLAN tag, or "bridge/tag" (Linux VLAN / VLAN of the tenant).
  // Tenant members only choose among the networks released to their tenant.
  const netFields = (net, half) => {
    const choice = netChoice(net.bridge, net.tag);
    return [
      { name: 'bridge', label: 'Bridge / Netzwerk', type: 'select', options: () => bridgeOptions(node, choice), value: choice, required: true, half },
      { name: 'tag', label: 'VLAN-Tag', type: 'number', min: 1, max: 4094, optional: true, half: true, showIf: (v) => !myTenant() && !isFixedVlan(v.bridge) },
    ];
  };
  const nicNet = (v) => splitNetChoice(v.bridge, v.tag);

  const qemuNetFields = (net = {}) => [
    { name: 'model', label: 'Modell', type: 'select', options: [['virtio', 'VirtIO (paravirtualisiert, empfohlen)'], ['e1000', 'Intel E1000'], ['e1000e', 'Intel E1000E'], ['rtl8139', 'Realtek RTL8139'], ['vmxnet3', 'VMware vmxnet3']], value: net.model || 'virtio' },
    ...netFields(net, false),
    { name: 'rate', label: 'Bandbreitenlimit', type: 'number', min: 0, step: 0.1, suffix: 'MB/s', optional: true, value: net.rate || '', half: true },
    { name: 'macaddr', label: 'MAC-Adresse', placeholder: 'automatisch', optional: true, value: net.macaddr || '', pattern: MAC_RE, patternMsg: 'Format: AA:BB:CC:DD:EE:FF', half: true },
    { name: 'mtu', label: 'MTU', type: 'number', min: 1, max: 65520, optional: true, value: net.mtu || '', half: true, help: '1 = MTU der Bridge übernehmen' },
    { name: 'firewall', type: 'checkbox', label: 'Firewall aktivieren', value: net.firewall === undefined ? true : net.firewall === '1' },
    { name: 'link_down', type: 'checkbox', label: 'Verbindung getrennt (Kabel gezogen)', value: net.link_down === '1' },
  ];

  const editQemuNet = async (key) => {
    const net = parseQemuNet(eff(key));
    const r = await formDialog({
      title: `Netzwerkkarte ${key}`, icon: 'network',
      fields: qemuNetFields(net),
      onSubmit: (v) => {
        const o = { ...net, model: v.model, macaddr: v.macaddr || undefined, ...nicNet(v), rate: v.rate || undefined, mtu: v.mtu || undefined, firewall: v.firewall ? 1 : undefined, link_down: v.link_down ? 1 : undefined };
        return put({ [key]: buildQemuNet(o) });
      },
    });
    if (r) done('Netzwerkkarte gespeichert');
  };

  /* ---------- dialogs: lxc ---------- */
  const lxcNetFields = (net = {}, idx = 0) => {
    const ip = net.ip || '';
    const ip6 = net.ip6 || '';
    return [
      { name: 'name', label: 'Name im Container', required: true, value: net.name || `eth${idx}`, half: true, pattern: /^[a-zA-Z0-9_.-]{1,15}$/ },
      ...netFields(net, true),
      { name: 'hwaddr', label: 'MAC-Adresse', placeholder: 'automatisch', optional: true, value: net.hwaddr || '', pattern: MAC_RE, patternMsg: 'Format: AA:BB:CC:DD:EE:FF', half: true },
      { type: 'section', label: 'IPv4' },
      { name: 'v4', label: 'IPv4-Konfiguration', type: 'segmented', options: [['dhcp', 'DHCP'], ['static', 'Statisch'], ['none', 'Keine']], value: ip === 'dhcp' ? 'dhcp' : ip && ip !== 'manual' ? 'static' : (ip === '' && idx === 0 && !net.bridge ? 'dhcp' : 'none') },
      { name: 'ip', label: 'IPv4-Adresse (CIDR)', placeholder: '192.168.1.10/24', value: ip && ip !== 'dhcp' && ip !== 'manual' ? ip : '', half: true, required: true, showIf: (v) => v.v4 === 'static', validate: (v) => (isCidr4(v) ? null : 'Format: 192.168.1.10/24') },
      { name: 'gw', label: 'Gateway', placeholder: '192.168.1.1', value: net.gw || '', half: true, optional: true, showIf: (v) => v.v4 === 'static', validate: (v) => (isIp4(v) ? null : 'Ungültige IPv4-Adresse') },
      { type: 'section', label: 'IPv6' },
      { name: 'v6', label: 'IPv6-Konfiguration', type: 'segmented', options: [['none', 'Keine'], ['auto', 'SLAAC'], ['dhcp', 'DHCPv6'], ['static', 'Statisch']], value: ip6 === 'auto' ? 'auto' : ip6 === 'dhcp' ? 'dhcp' : ip6 && ip6 !== 'manual' ? 'static' : 'none' },
      { name: 'ip6', label: 'IPv6-Adresse (CIDR)', placeholder: '2001:db8::10/64', value: ip6 && !['auto', 'dhcp', 'manual'].includes(ip6) ? ip6 : '', half: true, required: true, showIf: (v) => v.v6 === 'static', validate: (v) => (isCidr6(v) ? null : 'Format: 2001:db8::10/64') },
      { name: 'gw6', label: 'IPv6-Gateway', value: net.gw6 || '', half: true, optional: true, showIf: (v) => v.v6 === 'static', validate: (v) => (isIp6(v) ? null : 'Ungültige IPv6-Adresse') },
      { type: 'section', label: 'Erweitert' },
      { name: 'rate', label: 'Bandbreitenlimit', type: 'number', min: 0, step: 0.1, suffix: 'MB/s', optional: true, value: net.rate || '', half: true },
      { name: 'mtu', label: 'MTU', type: 'number', min: 64, max: 65535, optional: true, value: net.mtu || '', half: true },
      { name: 'firewall', type: 'checkbox', label: 'Firewall aktivieren', value: net.firewall === undefined ? true : net.firewall === '1' },
    ];
  };
  const buildLxcNet = (base0, v) => {
    const o = { ...base0, name: v.name, ...nicNet(v), hwaddr: v.hwaddr || undefined, rate: v.rate || undefined, mtu: v.mtu || undefined, firewall: v.firewall ? 1 : undefined };
    delete o.ip; delete o.gw; delete o.ip6; delete o.gw6;
    if (v.v4 === 'dhcp') o.ip = 'dhcp';
    if (v.v4 === 'static') { o.ip = v.ip; if (v.gw) o.gw = v.gw; }
    if (v.v6 === 'auto' || v.v6 === 'dhcp') o.ip6 = v.v6;
    if (v.v6 === 'static') { o.ip6 = v.ip6; if (v.gw6) o.gw6 = v.gw6; }
    return buildPropString(o);
  };
  const editLxcNet = async (key) => {
    const net = parsePropString(eff(key));
    const r = await formDialog({
      title: `Netzwerk ${key}`, icon: 'network', size: 'lg',
      fields: lxcNetFields(net, Number(key.slice(3))),
      onSubmit: (v) => put({ [key]: buildLxcNet(net, v) }),
    });
    if (r) done('Netzwerk gespeichert');
  };

  const editLxcMemory = async () => {
    const r = await formDialog({
      title: 'Arbeitsspeicher', icon: 'memory',
      fields: [
        { name: 'memory', label: 'Arbeitsspeicher', type: 'number', suffix: 'MiB', min: 16, required: true, value: Number(eff('memory') || 512), half: true },
        { name: 'swap', label: 'Swap', type: 'number', suffix: 'MiB', min: 0, required: true, value: Number(eff('swap') ?? 512), half: true },
      ],
      onSubmit: (v) => put({ memory: v.memory, swap: v.swap }),
    });
    if (r) done('Arbeitsspeicher geändert');
  };

  const editLxcCpu = async () => {
    const r = await formDialog({
      title: 'Prozessoren', icon: 'cpu',
      fields: [
        { name: 'cores', label: 'CPU-Kerne', type: 'number', min: 1, max: 8192, optional: true, value: eff('cores') || '', help: 'Leer = alle Kerne des Hosts' },
        { name: 'cpulimit', label: 'CPU-Limit', type: 'number', min: 0, max: 8192, step: 0.1, optional: true, value: eff('cpulimit') || '', half: true, help: '0 bzw. leer = unbegrenzt' },
        { name: 'cpuunits', label: 'CPU-Gewichtung', type: 'number', min: 0, max: 500000, optional: true, value: eff('cpuunits') || '', half: true, help: 'Standard: 100' },
      ],
      onSubmit: (v) => {
        const p = {};
        const del = [];
        for (const k of ['cores', 'cpulimit', 'cpuunits']) {
          if (v[k]) p[k] = v[k]; else if (eff(k) !== undefined) del.push(k);
        }
        if (del.length) p.delete = del.join(',');
        return Object.keys(p).length ? put(p) : null;
      },
    });
    if (r) done('Prozessor-Konfiguration geändert');
  };

  const editLxcDns = async () => {
    const r = await formDialog({
      title: 'DNS', icon: 'globe',
      fields: [
        { name: 'nameserver', label: 'DNS-Server', optional: true, value: eff('nameserver') || '', placeholder: 'vom Host übernehmen', help: 'Mehrere Server durch Leerzeichen trennen' },
        { name: 'searchdomain', label: 'Suchdomäne', optional: true, value: eff('searchdomain') || '', placeholder: 'vom Host übernehmen' },
      ],
      onSubmit: (v) => {
        const p = {};
        const del = [];
        for (const k of ['nameserver', 'searchdomain']) { if (v[k]) p[k] = v[k]; else if (eff(k) !== undefined) del.push(k); }
        if (del.length) p.delete = del.join(',');
        return Object.keys(p).length ? put(p) : null;
      },
    });
    if (r) done('DNS gespeichert');
  };

  /* ---------- add ---------- */
  const addQemuDisk = async () => {
    const scsihw = eff('scsihw') || 'lsi';
    const r = await formDialog({
      title: 'Festplatte hinzufügen', icon: 'disk',
      fields: [
        { name: 'bus', label: 'Bus', type: 'select', options: [['scsi', 'SCSI (empfohlen)'], ['virtio', 'VirtIO Block'], ['sata', 'SATA'], ['ide', 'IDE']], value: 'scsi', half: true },
        { name: 'size', label: 'Größe', type: 'number', suffix: 'GiB', min: 1, required: true, value: 32, half: true },
        { name: 'storage', label: 'Speicher', type: 'select', options: () => storageOptions(node, 'images'), required: true },
        { name: 'discard', type: 'checkbox', label: 'Discard / TRIM', value: true },
        { name: 'ssd', type: 'checkbox', label: 'SSD-Emulation', value: true, showIf: (v) => v.bus !== 'virtio' },
        { name: 'iothread', type: 'checkbox', label: 'IO-Thread', value: true, showIf: (v) => v.bus === 'virtio' || (v.bus === 'scsi' && scsihw === 'virtio-scsi-single') },
        { name: 'backup', type: 'checkbox', label: 'In Backups einbeziehen', value: true },
      ],
      submitText: 'Hinzufügen',
      onSubmit: async (v) => {
        const key = nextFree(v.bus, BUS_MAX[v.bus]);
        if (!key) throw new Error('Kein freier Steckplatz auf diesem Bus');
        const o = { file: `${v.storage}:${v.size}` };
        if (v.discard) o.discard = 'on';
        if (v.ssd && v.bus !== 'virtio') o.ssd = 1;
        if (v.iothread && (v.bus === 'virtio' || (v.bus === 'scsi' && scsihw === 'virtio-scsi-single'))) o.iothread = 1;
        if (!v.backup) o.backup = 0;
        await post({ [key]: buildPropString(o, 'file') }, `Disk ${key} erstellen`);
      },
    });
    if (r) done('Festplatte hinzugefügt');
  };

  const addQemuNet = async () => {
    const key = nextFree('net', 32);
    const r = await formDialog({
      title: 'Netzwerkkarte hinzufügen', icon: 'network',
      fields: qemuNetFields({}),
      submitText: 'Hinzufügen',
      onSubmit: (v) => put({ [key]: buildQemuNet({ model: v.model, macaddr: v.macaddr || undefined, ...nicNet(v), rate: v.rate || undefined, mtu: v.mtu || undefined, firewall: v.firewall ? 1 : undefined, link_down: v.link_down ? 1 : undefined }) }),
    });
    if (r) done('Netzwerkkarte hinzugefügt');
  };

  const addCdrom = async () => {
    const key = nextFree('ide', 4) || nextFree('sata', 6);
    const r = await formDialog({
      title: 'CD/DVD-Laufwerk hinzufügen', icon: 'disc',
      fields: [{ name: 'iso', label: 'ISO-Image', type: 'select', empty: 'Kein Medium', options: () => isoOptions(node) }],
      submitText: 'Hinzufügen',
      onSubmit: (v) => put({ [key]: `${v.iso || 'none'},media=cdrom` }),
    });
    if (r) done('CD/DVD-Laufwerk hinzugefügt');
  };

  const addSerial = async () => {
    const key = nextFree('serial', 4);
    const r = await formDialog({
      title: 'Serielle Schnittstelle hinzufügen', icon: 'terminal',
      intro: 'Eine serielle Schnittstelle ermöglicht die Text-Konsole (xterm.js) – ideal für Cloud-Images.',
      fields: [{ name: 'vga', type: 'checkbox', label: 'Als Standard-Display verwenden (vga=serial0)', value: false, help: 'Dann steht keine grafische Konsole mehr zur Verfügung.' }],
      submitText: 'Hinzufügen',
      onSubmit: (v) => put(v.vga && key === 'serial0' ? { [key]: 'socket', vga: 'serial0' } : { [key]: 'socket' }),
    });
    if (r) done('Serielle Schnittstelle hinzugefügt');
  };

  const addLxcMount = async () => {
    const key = nextFree('mp', 256);
    const r = await formDialog({
      title: 'Mountpoint hinzufügen', icon: 'disk',
      fields: [
        { name: 'storage', label: 'Speicher', type: 'select', options: () => storageOptions(node, 'rootdir'), required: true, half: true },
        { name: 'size', label: 'Größe', type: 'number', suffix: 'GiB', min: 1, required: true, value: 10, half: true },
        { name: 'path', label: 'Pfad im Container', required: true, placeholder: '/mnt/data', pattern: /^\/.+/, patternMsg: 'Absoluter Pfad erforderlich' },
        { name: 'backup', type: 'checkbox', label: 'In Backups einbeziehen', value: true },
      ],
      submitText: 'Hinzufügen',
      onSubmit: (v) => put({ [key]: `${v.storage}:${v.size},mp=${v.path}${v.backup ? ',backup=1' : ''}` }, `Mountpoint ${key} erstellen`),
    });
    if (r) done('Mountpoint hinzugefügt');
  };

  const addLxcNet = async () => {
    const key = nextFree('net', 32);
    const idx = Number(key.slice(3));
    const r = await formDialog({
      title: 'Netzwerkkarte hinzufügen', icon: 'network', size: 'lg',
      fields: lxcNetFields({ name: `eth${idx}` }, idx),
      submitText: 'Hinzufügen',
      onSubmit: (v) => put({ [key]: buildLxcNet({}, v) }),
    });
    if (r) done('Netzwerkkarte hinzugefügt');
  };

  /* ---------- rows ---------- */
  const diskSize = (props) => { const b = parseSize(props.size); return b ? fmtBytes(b) : (props.size || ''); };

  function buildRows() {
    const rows = [];
    const view = (key, fmt) => {
      const e = entries.get(key);
      if (!e) return {};
      return {
        value: e.value !== undefined ? fmt(e.value) : h('span', { class: 'muted' }, 'neu'),
        pending: e.pending !== undefined ? fmt(e.pending) : null,
        deleting: !!e.delete,
      };
    };
    const keys = [...entries.keys()];
    const sortKeys = (re) => keys.filter((k) => re.test(k)).sort((a, b) => {
      const ma = /^(\D+)(\d+)$/.exec(a); const mb = /^(\D+)(\d+)$/.exec(b);
      return ma && mb ? (ma[1] === mb[1] ? Number(ma[2]) - Number(mb[2]) : ma[1].localeCompare(mb[1])) : a.localeCompare(b);
    });

    if (type === 'qemu') {
      const memFmt = () => {
        const mem = parsePropString(eff('memory') || '512', 'current').current;
        const balloon = eff('balloon');
        return `${mib(mem)}${balloon === '0' ? ' · Ballooning aus' : balloon ? ` · min. ${mib(balloon)}` : ''}`;
      };
      const memE = entries.get('memory');
      const balE = entries.get('balloon');
      rows.push({
        key: 'memory', label: 'Arbeitsspeicher', icon: 'memory', value: memFmt(),
        pending: (memE && memE.pending !== undefined) || (balE && balE.pending !== undefined) ? 'Änderung' : null,
        actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: editQemuMemory }],
      });
      const s = Number(eff('sockets') || 1); const c = Number(eff('cores') || 1);
      const cpuType = parsePropString(eff('cpu') || '', 'cputype').cputype || 'kvm64';
      const cpuPending = ['sockets', 'cores', 'cpu', 'cpulimit'].some((k) => entries.get(k) && entries.get(k).pending !== undefined);
      rows.push({
        key: 'cpu', label: 'Prozessoren', icon: 'cpu',
        value: `${s * c} vCPU (${s} Sockel × ${c} Kerne) · ${cpuType}${eff('cpulimit') ? ` · Limit ${eff('cpulimit')}` : ''}`,
        pending: cpuPending ? 'Änderung' : null,
        actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: editQemuCpu }],
      });
      rows.push({ key: 'bios', label: 'BIOS', icon: 'settings', ...view('bios', (v) => (v === 'ovmf' ? 'OVMF (UEFI)' : 'SeaBIOS')), value: eff('bios') === 'ovmf' ? 'OVMF (UEFI)' : 'SeaBIOS (Standard)', actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: () => editSelect('bios', 'BIOS', [['seabios', 'SeaBIOS'], ['ovmf', 'OVMF (UEFI)']], null, 'Für UEFI wird zusätzlich eine EFI-Disk benötigt.') }] });
      rows.push({ key: 'machine', label: 'Maschinentyp', icon: 'settings', value: eff('machine') || 'i440fx (Standard)', actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: () => editSelect('machine', 'Maschinentyp', [['q35', 'q35 (modern, PCIe)'], ['pc', 'i440fx']], 'Standard (i440fx)') }] });
      rows.push({ key: 'scsihw', label: 'SCSI-Controller', icon: 'settings', value: eff('scsihw') || 'lsi (Standard)', actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: () => editSelect('scsihw', 'SCSI-Controller', [['virtio-scsi-single', 'VirtIO SCSI single (empfohlen)'], ['virtio-scsi-pci', 'VirtIO SCSI'], ['lsi', 'LSI 53C895A'], ['lsi53c810', 'LSI 53C810'], ['megasas', 'MegaRAID SAS 8708EM2'], ['pvscsi', 'VMware PVSCSI']], 'Standard (LSI)') }] });
      rows.push({ key: 'vga', label: 'Display', icon: 'vm', value: eff('vga') || 'Standard', actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: () => editSelect('vga', 'Display', [['std', 'Standard VGA'], ['virtio', 'VirtIO-GPU'], ['qxl', 'SPICE (qxl)'], ['vmware', 'VMware-kompatibel'], ['serial0', 'Serielles Terminal 0'], ['none', 'Keines']], 'Standard') }] });

      for (const key of sortKeys(DISK_RE)) {
        const props = parsePropString(eff(key) || '', 'file');
        if (props.media === 'cdrom' && !String(props.file || '').includes('cloudinit')) {
          rows.push({
            key, label: 'CD/DVD-Laufwerk', sub: key, icon: 'disc',
            ...view(key, (v) => { const p = parsePropString(v, 'file'); return p.file && p.file !== 'none' ? `ISO: ${volName(p.file)}` : 'Kein Medium'; }),
            actions: [{ label: 'Medium wechseln', icon: 'disc', onClick: () => changeIso(key) }, { label: 'Entfernen', icon: 'trash', danger: true, onClick: () => removeDevice(key, 'CD/DVD-Laufwerk') }],
          });
        } else if (String(props.file || '').includes('cloudinit')) {
          rows.push({
            key, label: 'Cloud-Init-Laufwerk', sub: key, icon: 'cloud', ...view(key, (v) => parsePropString(v, 'file').file),
            actions: [{ label: 'Konfigurieren', icon: 'edit', onClick: () => { location.hash = `#/instance/${encodeURIComponent(node)}/qemu/${inst.vmid}/cloudinit`; } }, { label: 'Entfernen', icon: 'trash', danger: true, onClick: () => removeDevice(key, 'Cloud-Init-Laufwerk') }],
          });
        } else {
          rows.push({
            key, label: 'Festplatte', sub: key, icon: 'disk',
            ...view(key, (v) => {
              const p = parsePropString(v, 'file');
              return h('span', null, h('span', { class: 'strong' }, diskSize(p)), ' · ', h('span', { class: 'mono small' }, p.file), ' ',
                p.discard === 'on' ? badge('discard') : null, ' ', p.ssd === '1' ? badge('ssd') : null, ' ', p.iothread === '1' ? badge('iothread') : null, ' ',
                p.cache ? badge(`cache=${p.cache}`) : null, ' ', p.backup === '0' ? badge('kein Backup', 'warning') : null);
            }),
            actions: [
              { label: 'Vergrößern', icon: 'arrowUp', onClick: () => resizeDisk(key, diskSize(props)) },
              { label: 'Optionen', icon: 'sliders', onClick: () => editDiskOptions(key) },
              { label: 'Auf anderen Speicher verschieben', icon: 'migrate', onClick: () => moveDisk(key) },
              'sep',
              { label: 'Trennen', icon: 'x', danger: true, onClick: () => detach(key, `Festplatte ${key}`) },
            ],
          });
        }
      }
      for (const key of ['efidisk0', 'tpmstate0']) {
        if (!entries.has(key)) continue;
        rows.push({ key, label: key === 'efidisk0' ? 'EFI-Disk' : 'TPM-Status', sub: key, icon: 'lock', ...view(key, (v) => parsePropString(v, 'file').file), actions: [{ label: 'Entfernen', icon: 'trash', danger: true, onClick: () => removeDevice(key, key === 'efidisk0' ? 'EFI-Disk' : 'TPM-Status') }] });
      }
      for (const key of sortKeys(/^net\d+$/)) {
        rows.push({
          key, label: 'Netzwerkkarte', sub: key, icon: 'network',
          ...view(key, (v) => {
            const n = parseQemuNet(v);
            return h('span', null, h('span', { class: 'strong' }, n.bridge || '–'), ` · ${n.model}`, n.tag ? ` · VLAN ${n.tag}` : '', ' · ', h('span', { class: 'mono small' }, n.macaddr || ''), ' ',
              n.firewall === '1' ? badge('Firewall', 'success') : null, ' ', n.link_down === '1' ? badge('getrennt', 'warning') : null);
          }),
          actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: () => editQemuNet(key) }, { label: 'Entfernen', icon: 'trash', danger: true, onClick: () => removeDevice(key, `Netzwerkkarte ${key}`) }],
        });
      }
      for (const key of sortKeys(/^(serial|usb|hostpci|parallel)\d+$|^(rng0|audio0|watchdog|ivshmem)$/)) {
        const label = key.startsWith('serial') ? 'Serielle Schnittstelle' : key.startsWith('usb') ? 'USB-Gerät' : key.startsWith('hostpci') ? 'PCI-Gerät' : key;
        rows.push({ key, label, sub: key, icon: key.startsWith('serial') ? 'terminal' : 'link', ...view(key, (v) => v), actions: [{ label: 'Entfernen', icon: 'trash', danger: true, onClick: () => removeDevice(key, label) }] });
      }
    } else {
      rows.push({
        key: 'memory', label: 'Arbeitsspeicher', icon: 'memory',
        value: `${mib(eff('memory') || 512)} · Swap ${mib(eff('swap') ?? 512)}`,
        pending: ['memory', 'swap'].some((k) => entries.get(k) && entries.get(k).pending !== undefined) ? 'Änderung' : null,
        actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: editLxcMemory }],
      });
      rows.push({
        key: 'cores', label: 'Prozessoren', icon: 'cpu',
        value: `${eff('cores') ? `${eff('cores')} Kerne` : 'Alle Kerne'}${eff('cpulimit') ? ` · Limit ${eff('cpulimit')}` : ''}${eff('cpuunits') ? ` · Gewichtung ${eff('cpuunits')}` : ''}`,
        actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: editLxcCpu }],
      });
      for (const key of sortKeys(/^(rootfs|mp\d+)$/)) {
        const props = parsePropString(eff(key) || '', 'volume');
        rows.push({
          key, label: key === 'rootfs' ? 'Root-Dateisystem' : `Mountpoint ${props.mp || ''}`, sub: key, icon: 'disk',
          ...view(key, (v) => {
            const p = parsePropString(v, 'volume');
            return h('span', null, h('span', { class: 'strong' }, diskSize(p)), ' · ', h('span', { class: 'mono small' }, p.volume), p.mp ? ` → ${p.mp}` : '', ' ',
              key !== 'rootfs' && p.backup !== '1' ? badge('kein Backup', 'warning') : null);
          }),
          actions: [
            { label: 'Vergrößern', icon: 'arrowUp', onClick: () => resizeDisk(key, diskSize(props)) },
            { label: 'Auf anderen Speicher verschieben', icon: 'migrate', onClick: () => moveDisk(key) },
            key !== 'rootfs' ? 'sep' : null,
            key !== 'rootfs' ? { label: 'Trennen', icon: 'x', danger: true, onClick: () => detach(key, `Mountpoint ${key}`) } : null,
          ].filter(Boolean),
        });
      }
      for (const key of sortKeys(/^net\d+$/)) {
        rows.push({
          key, label: 'Netzwerkkarte', sub: key, icon: 'network',
          ...view(key, (v) => {
            const n = parsePropString(v);
            return h('span', null, h('span', { class: 'strong' }, `${n.name || key} → ${n.bridge || '–'}`), n.tag ? ` · VLAN ${n.tag}` : '',
              ` · IPv4: ${n.ip || 'keine'}${n.gw ? ` (GW ${n.gw})` : ''}`, n.ip6 ? ` · IPv6: ${n.ip6}` : '', ' ', n.firewall === '1' ? badge('Firewall', 'success') : null);
          }),
          actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: () => editLxcNet(key) }, { label: 'Entfernen', icon: 'trash', danger: true, onClick: () => removeDevice(key, `Netzwerkkarte ${key}`) }],
        });
      }
      rows.push({
        key: 'dns', label: 'DNS', icon: 'globe',
        value: `Server: ${eff('nameserver') || 'vom Host'} · Suchdomäne: ${eff('searchdomain') || 'vom Host'}`,
        actions: [{ label: 'Bearbeiten', icon: 'edit', onClick: editLxcDns }],
      });
    }
    for (const key of sortKeys(/^unused\d+$/)) {
      const volid = eff(key);
      rows.push({
        key, label: 'Nicht verwendete Disk', sub: key, icon: 'disk', value: h('span', { class: 'mono small' }, volid),
        actions: [{ label: type === 'lxc' ? 'Einbinden' : 'Anhängen', icon: 'link', onClick: () => attachUnused(key, volid) }, { label: 'Endgültig löschen', icon: 'trash', danger: true, onClick: () => deleteUnused(key, volid) }],
      });
    }
    return rows;
  }

  async function load() {
    const list = await api.get(`${base}/pending`);
    entries = new Map((list || []).map((e) => [e.key, e]));
    table.setRows(buildRows());
    const pendingKeys = (list || []).filter((e) => e.pending !== undefined || e.delete).map((e) => e.key);
    const running = inst.status.status === 'running';
    mount(alertHost, pendingKeys.length ? h('div', { class: 'mb-16' }, alertBox('warning',
      `Folgende Änderungen sind ausstehend und werden erst nach einem Neustart der Instanz wirksam: ${pendingKeys.join(', ')}.`,
      'Ausstehende Änderungen',
      [
        running ? btn('Jetzt neu starten', { size: 'sm', icon: 'restart', onClick: async () => { await powerAction(inst.g(), 'reboot'); await load(); } }) : null,
        btn('Änderungen verwerfen', { size: 'sm', onClick: async () => { await api.put(`${base}/config`, { revert: pendingKeys.join(',') }); await done('Änderungen verworfen'); } }),
      ].filter(Boolean))) : null);
  }

  const addItems = () => (type === 'qemu' ? [
    { label: 'Festplatte', icon: 'disk', onClick: addQemuDisk },
    { label: 'Netzwerkkarte', icon: 'network', onClick: addQemuNet },
    { label: 'CD/DVD-Laufwerk', icon: 'disc', onClick: addCdrom },
    { label: 'Cloud-Init-Laufwerk', icon: 'cloud', onClick: () => addCloudInitDrive(inst, usedKeys()).then((ok) => ok && load()) },
    { label: 'Serielle Schnittstelle', icon: 'terminal', onClick: addSerial },
  ] : [
    { label: 'Mountpoint', icon: 'disk', onClick: addLxcMount },
    { label: 'Netzwerkkarte', icon: 'network', onClick: addLxcNet },
  ]);

  mount(el, alertHost, card({
    title: 'Ressourcen',
    subtitle: type === 'qemu' ? 'Virtuelle Hardware der VM' : 'Ressourcen und Volumes des Containers',
    actions: [
      btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: () => load() }),
      menuButton('Hinzufügen', addItems, { icon: 'plus', kind: 'primary', size: 'sm' }),
    ],
    body: table.el, flush: true,
  }));
  await load().catch((e) => table.setError(e));
  return { onConfig: () => load().catch(() => {}) };
}

export async function addCloudInitDrive(inst, used) {
  const usedKeys = used || new Set(Object.keys(inst.config));
  const key = ['ide2', 'ide0', 'ide1', 'ide3', 'sata0', 'sata1', 'sata2', 'sata3', 'sata4', 'sata5'].find((k) => !usedKeys.has(k));
  if (!key) { toastError(new Error('Kein freier IDE/SATA-Steckplatz')); return false; }
  const r = await formDialog({
    title: 'Cloud-Init-Laufwerk hinzufügen', icon: 'cloud',
    intro: 'Cloud-Init konfiguriert Benutzer, SSH-Schlüssel und Netzwerk beim Start. Das Gastsystem muss cloud-init installiert haben (z. B. offizielle Cloud-Images).',
    fields: [{ name: 'storage', label: 'Speicher', type: 'select', options: () => storageOptions(inst.node, 'images'), required: true }],
    submitText: 'Hinzufügen',
    onSubmit: async (v) => {
      const res = await api.post(`${inst.base}/config`, { [key]: `${v.storage}:cloudinit` });
      await applyResult(res, 'Cloud-Init-Laufwerk erstellen');
    },
  });
  if (r) { toastOk('Cloud-Init-Laufwerk hinzugefügt'); await inst.refresh(); return true; }
  return false;
}

/* ------------------------------------------------------------------------
   Cloud-Init tab
   ------------------------------------------------------------------------ */
export async function cloudInitTab(el, inst) {
  const { base } = inst;

  const render = () => {
    const c = inst.config;
    const ciKey = Object.keys(c).find((k) => DISK_RE.test(k) && String(c[k]).includes('cloudinit'));
    if (!ciKey) {
      mount(el, card({
        body: emptyState({
          icon: 'cloud', title: 'Kein Cloud-Init-Laufwerk',
          text: 'Mit Cloud-Init werden Benutzer, Passwort, SSH-Schlüssel und Netzwerk automatisch beim Start der VM konfiguriert. Voraussetzung ist ein Gastsystem mit installiertem cloud-init.',
          action: btn('Cloud-Init-Laufwerk hinzufügen', { kind: 'primary', icon: 'plus', onClick: async () => { if (await addCloudInitDrive(inst)) render(); } }),
        }),
      }));
      return;
    }
    const nets = Object.keys(c).filter((k) => /^net\d+$/.test(k)).sort((a, b) => Number(a.slice(3)) - Number(b.slice(3)));
    const fields = [
      { type: 'section', label: 'Zugang' },
      { name: 'ciuser', label: 'Benutzername', optional: true, value: c.ciuser || '', placeholder: 'Standard des Images (z. B. debian, ubuntu)', half: true },
      { name: 'cipassword', label: 'Passwort', type: 'password', optional: true, placeholder: c.cipassword ? 'gesetzt – leer lassen zum Beibehalten' : 'kein Passwort', half: true },
      {
        name: 'sshkeys', label: 'Öffentliche SSH-Schlüssel', type: 'custom', value: decodeSshKeys(c.sshkeys),
        render: (_f, init) => sshKeysControl(init),
        validate: (v) => { const bad = parseSshKeys(v).find((l) => !validSshKey(l)); return bad ? `Ungültiger Schlüssel: ${bad.slice(0, 40)} …` : null; },
      },
      { name: 'ciupgrade', type: 'checkbox', label: 'Paket-Updates beim ersten Start installieren', value: c.ciupgrade !== '0' },
      { type: 'section', label: 'Netzwerk' },
    ];
    for (const net of nets) {
      const n = net.slice(3);
      const ipc = parsePropString(c[`ipconfig${n}`] || '');
      const nic = parseQemuNet(c[net]);
      fields.push({ type: 'info', content: h('div', { class: 'strong' }, `${net} · ${nic.bridge || ''}${nic.tag ? ` · VLAN ${nic.tag}` : ''}`) });
      fields.push({ name: `v4_${n}`, label: 'IPv4', type: 'segmented', options: [['dhcp', 'DHCP'], ['static', 'Statisch'], ['none', 'Keine']], value: ipc.ip === 'dhcp' ? 'dhcp' : ipc.ip ? 'static' : 'none', half: true });
      fields.push({ name: `v6_${n}`, label: 'IPv6', type: 'segmented', options: [['none', 'Keine'], ['auto', 'SLAAC'], ['dhcp', 'DHCPv6'], ['static', 'Statisch']], value: ipc.ip6 === 'auto' ? 'auto' : ipc.ip6 === 'dhcp' ? 'dhcp' : ipc.ip6 ? 'static' : 'none', half: true });
      fields.push({ name: `ip_${n}`, label: 'IPv4-Adresse (CIDR)', placeholder: '192.168.1.10/24', value: ipc.ip && ipc.ip !== 'dhcp' ? ipc.ip : '', half: true, required: true, showIf: (v) => v[`v4_${n}`] === 'static', validate: (v) => (isCidr4(v) ? null : 'Format: 192.168.1.10/24') });
      fields.push({ name: `gw_${n}`, label: 'IPv4-Gateway', placeholder: '192.168.1.1', value: ipc.gw || '', half: true, optional: true, showIf: (v) => v[`v4_${n}`] === 'static', validate: (v) => (isIp4(v) ? null : 'Ungültige IPv4-Adresse') });
      fields.push({ name: `ip6_${n}`, label: 'IPv6-Adresse (CIDR)', placeholder: '2001:db8::10/64', value: ipc.ip6 && !['auto', 'dhcp'].includes(ipc.ip6) ? ipc.ip6 : '', half: true, required: true, showIf: (v) => v[`v6_${n}`] === 'static', validate: (v) => (isCidr6(v) ? null : 'Format: 2001:db8::10/64') });
      fields.push({ name: `gw6_${n}`, label: 'IPv6-Gateway', value: ipc.gw6 || '', half: true, optional: true, showIf: (v) => v[`v6_${n}`] === 'static', validate: (v) => (isIp6(v) ? null : 'Ungültige IPv6-Adresse') });
    }
    if (!nets.length) fields.push({ type: 'info', content: h('div', { class: 'muted' }, 'Die VM hat keine Netzwerkkarte.') });
    fields.push(
      { name: 'nameserver', label: 'DNS-Server', optional: true, value: c.nameserver || '', placeholder: 'vom Host übernehmen', half: true },
      { name: 'searchdomain', label: 'Suchdomäne', optional: true, value: c.searchdomain || '', placeholder: 'vom Host übernehmen', half: true },
    );
    if (c.cicustom) fields.push({ type: 'info', content: alertBox('info', `Benutzerdefinierte Cloud-Init-Dateien aktiv: ${c.cicustom}`) });

    const form = createForm(fields);
    const errBox = h('div', { class: 'hidden mb-alert' });

    const save = async () => {
      errBox.classList.add('hidden');
      if (!form.validate()) return;
      const v = form.getValues();
      const p = {};
      const del = [];
      const setOrDel = (k, val) => { if (val !== undefined && val !== '') p[k] = val; else if (c[k] !== undefined) del.push(k); };
      setOrDel('ciuser', v.ciuser);
      if (v.cipassword) p.cipassword = v.cipassword;
      if (v.sshkeys && parseSshKeys(v.sshkeys).length) p.sshkeys = encodeSshKeys(v.sshkeys); else if (c.sshkeys !== undefined) del.push('sshkeys');
      p.ciupgrade = v.ciupgrade ? 1 : 0;
      for (const net of nets) {
        const n = net.slice(3);
        const o = {};
        if (v[`v4_${n}`] === 'dhcp') o.ip = 'dhcp';
        if (v[`v4_${n}`] === 'static') { o.ip = v[`ip_${n}`]; if (v[`gw_${n}`]) o.gw = v[`gw_${n}`]; }
        if (v[`v6_${n}`] === 'auto' || v[`v6_${n}`] === 'dhcp') o.ip6 = v[`v6_${n}`];
        if (v[`v6_${n}`] === 'static') { o.ip6 = v[`ip6_${n}`]; if (v[`gw6_${n}`]) o.gw6 = v[`gw6_${n}`]; }
        setOrDel(`ipconfig${n}`, Object.keys(o).length ? buildPropString(o) : '');
      }
      setOrDel('nameserver', v.nameserver);
      setOrDel('searchdomain', v.searchdomain);
      if (del.length) p.delete = del.join(',');
      try {
        await api.put(`${base}/config`, p);
        await inst.refresh();
        toastOk('Cloud-Init gespeichert', inst.status.status === 'running' ? 'Die Änderungen werden beim nächsten Neustart übernommen.' : 'Die Änderungen werden beim nächsten Start übernommen.');
        render();
      } catch (e) {
        if (e.errors) form.setErrors(e.errors);
        errBox.replaceChildren(alertBox('danger', errorText(e)));
        errBox.classList.remove('hidden');
        throw Object.assign(e, { cancelled: true });
      }
    };

    mount(el, card({
      title: 'Cloud-Init',
      subtitle: `Laufwerk ${ciKey} · ${parsePropString(c[ciKey], 'file').file}`,
      actions: [
        btn('Benutzerdaten anzeigen', {
          size: 'sm', icon: 'file',
          onClick: async () => {
            const data = await api.get(`${base}/cloudinit/dump`, { type: 'user' });
            infoDialog({ title: 'Cloud-Init Benutzerdaten', size: 'lg', body: h('pre', { class: 'code-block' }, data) });
          },
        }),
        btn('Image neu generieren', { size: 'sm', icon: 'refresh', onClick: async () => { await api.put(`${base}/cloudinit`); toastOk('Cloud-Init-Image neu generiert'); } }),
      ],
      body: h('div', null, errBox, form.el),
      footer: [h('span', { class: 'small' }, 'Änderungen werden beim nächsten Start der VM angewendet.'), btn('Speichern', { kind: 'primary', icon: 'check', onClick: save })],
    }));
  };
  render();
  return { onConfig: () => {} };
}

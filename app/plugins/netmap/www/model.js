// IP overview: joins the rows of a scan (see backend.py) to networks with their addresses

import { groupBy, inNet, ipNumber, isIp6, sortBy, uniq } from '/assets/js/util.js';

const RANK = { vm: 0, ct: 0, vmware: 0, docker: 0, firewall: 1, node: 2, reservation: 3, lease: 4, note: 5, gateway: 6 };
export const KINDS = { vm: 'VM', ct: 'Container', vmware: 'VMware-VM', docker: 'Docker-Container', firewall: 'Firewall', node: 'Host', reservation: 'Reservierung', lease: 'DHCP-Gerät', note: 'Eigener Eintrag', gateway: 'Gateway' };
/** Loopback and link-local addresses exist on every device. */
const INTERNAL = /^(127\.|169\.254\.|0\.|fe[89ab][0-9a-f]:|::1?(\/|$))/i;
/** Colour group: instances, infrastructure, other known devices. */
export const groupOf = (kind) => (RANK[kind] === 0 ? 'guest' : ['firewall', 'node', 'gateway'].includes(kind) ? 'infra' : 'other');

/** The same spelling for the same address. */
const canonical = (ip) => (isIp6(ip) && ipNumber(ip) ? new URL(`http://[${ip}]`).hostname.slice(1, -1) : ip);

export function ipText(n, size) {
  const digits = size === 32 ? 8n : 16n;
  const parts = Array.from({ length: size === 32 ? 4 : 8 }, (_, i) => (n >> (BigInt(size) - digits * BigInt(i + 1))) & ((1n << digits) - 1n));
  return size === 32 ? parts.join('.') : canonical(parts.map((p) => p.toString(16)).join(':'));
}

/** "10.0.0.5/24" → { cidr: "10.0.0.0/24", base, bits, size }; null for single addresses. */
export function parseNet(text) {
  const [address, bits] = String(text || '').split('/');
  const n = ipNumber(address);
  if (!n || !/^\d+$/.test(bits) || Number(bits) >= n[1]) return null;
  const shift = BigInt(n[1] - Number(bits));
  const base = (n[0] >> shift) << shift;
  return { cidr: `${ipText(base, n[1])}/${Number(bits)}`, base, bits: Number(bits), size: n[1] };
}

const lower = (mac) => (mac ? mac.toLowerCase() : null);

/** Do two rows with the same address belong to different devices? A host or a firewall can be an instance itself. */
function differ(a, b) {
  if (a.vlan && b.vlan && a.vlan !== b.vlan) return false;
  if (a.id && b.id && RANK[a.kind] === RANK[b.kind]) return a.id !== b.id;
  return !!a.mac && !!b.mac && a.mac !== b.mac;
}

function entryOf(ip, rows, notes, scope) {
  const sorted = sortBy(rows, (r) => `${RANK[r.kind]} ${r.running === false ? 1 : 0} ${r.name || ''} ${r.detail || ''}`);
  const [first] = sorted;
  const others = sorted.slice(1).filter((r) => r.kind !== 'gateway');
  const note = scope ? null : notes[ip];
  return {
    ip, num: ipNumber(ip)[0], size: ipNumber(ip)[1], kind: first.kind, group: groupOf(first.kind), href: first.href, running: first.running,
    name: (first.kind === 'gateway' && note?.name) || first.name || note?.name || '', note, mac: sorted.find((r) => r.mac)?.mac || null, gateway: rows.some((r) => r.kind === 'gateway'),
    details: uniq(sorted.map((r) => r.detail).filter(Boolean)), rows: sorted, others,
    conflict: sorted.some((a, i) => sorted.slice(i + 1).some((b) => differ(a, b))),
  };
}

/**
 * silent: instances without a known address, notes: { address: { name, note } }, named: networks an administrator has named.
 * Returns { nets, entries, conflicts, silent }; every address is an entry of exactly one network, `rest` holds those without.
 */
export function build({ networks, hosts: devices, silent, notes, named }) {
  const hosts = devices.filter((row) => ipNumber(row.ip) && !INTERNAL.test(row.ip)).map((row) => ({ ...row, ip: canonical(row.ip), mac: lower(row.mac) }));

  // Instances that do not tell their address: maybe a firewall has assigned one to the MAC address
  const cards = new Map(silent.flatMap((g) => g.cards.filter((c) => c.mac).map((c) => [c.mac, { ...c, g }])));
  const told = new Set();
  for (const row of hosts.filter((r) => ['lease', 'reservation'].includes(r.kind) && cards.has(r.mac))) {
    const { g, ...card } = cards.get(row.mac);
    told.add(g);
    hosts.push({ ...card, ip: row.ip });
  }

  // Networks: known ones and those of the address and netmask of a device
  const rows = networks.concat(
    hosts.filter((x) => x.bits && !x.scope).map((x) => ({ cidr: `${x.ip}/${x.bits}`, name: x.net, vlan: x.vlan, segment: x.segment, gateway: x.gateway, place: x.place, tag: x.tag, known: x.known, derived: true })),
  ).map((row) => ({ ...row, parsed: parseNet(row.cidr) })).filter((row) => row.parsed && !INTERNAL.test(row.cidr));
  let nets = [];
  for (const [cidr, all] of groupBy(rows, (row) => row.parsed.cidr)) {
    // The same network behind several bridges that lead nowhere: separate ones. A single one is joined with what others report.
    const segments = uniq(all.filter((row) => !row.scope && row.segment).map((row) => row.segment));
    const place = (row) => (row.scope ? `#${row.scope}` : segments.length > 1 && row.segment ? row.segment : '');
    for (const [key, list] of groupBy(all, place)) {
      const known = list.filter((row) => !row.derived);
      const mine = uniq(list.map((row) => row.known).filter(Boolean)).map((id) => named.find((net) => net.id === id)).filter(Boolean);
      const names = mine.length ? mine.map((net) => net.name) : sortBy(uniq((known.some((row) => row.name) ? known : list).map((row) => row.name).filter(Boolean)), (name) => name.toLowerCase());
      const scope = key.startsWith('#') ? key.slice(1) : '';
      nets.push({
        ...all[0].parsed, cidr, scope, segment: key && !scope ? key : '', named: mine, range: list.map((row) => row.range).find(Boolean) || null, names, where: sortBy(uniq(known.map((row) => row.where).filter(Boolean)), (text) => text),
        vlans: uniq(list.map((row) => row.vlan).filter(Boolean)), gateway: canonical(list.map((row) => row.gateway).find((ip) => ip && inNet(ip, cidr))) || null,
        places: list.filter((row) => row.place), // where cards are attached to it
        pools: uniq(list.flatMap((row) => row.pool || []).filter((range) => range.every((ip) => ipNumber(ip))).map(String)).map((range) => range.split(',')), derived: !known.length, found: [],
      });
    }
  }
  nets.sort((a, b) => (!!a.scope - !!b.scope) || a.size - b.size || (a.base < b.base ? -1 : a.base > b.base ? 1 : a.bits - b.bits) || `${a.scope}${a.segment}`.localeCompare(`${b.scope}${b.segment}`));

  const rest = { cidr: null, names: ['Ohne bekanntes Netz'], where: [], vlans: [], pools: [], named: [], places: [], scope: '', segment: '', found: [] };
  const netFor = (row) => {
    const fits = nets.filter((net) => net.scope === (row.scope || '') && inNet(row.ip, net.cidr));
    const own = fits.filter((net) => !net.segment || net.segment === row.segment);
    return (own.length ? own : fits).reduce((best, net) => (!best || net.bits > best.bits || (net.bits === best.bits && net.segment && net.segment === row.segment) ? net : best), null) || rest;
  };
  for (const net of nets) if (net.gateway) net.found.push({ ip: net.gateway, kind: 'gateway', name: 'Gateway' });
  for (const row of hosts) netFor(row).found.push(row);
  for (const [ip, note] of Object.entries(notes)) {
    const net = netFor({ ip });
    if (!net.found.some((row) => row.ip === ip && row.kind !== 'gateway')) net.found.push({ ip, kind: 'note', name: note.name });
  }
  if (rest.found.length) nets.push(rest);
  for (const net of nets) {
    net.entries = [...groupBy(net.found, (row) => row.ip)].map(([ip, list]) => ({ ...entryOf(ip, list, notes, net.scope), net })).sort((a, b) => a.size - b.size || (a.num < b.num ? -1 : 1));
    net.byNumber = new Map(net.entries.map((e) => [e.num, e]));
    net.title = net.names.slice(0, 2).join(', ') || net.vlans.map((v) => `VLAN ${v}`).join(', ');
    net.key = net.cidr ? [net.cidr.replace('/', '_'), net.scope || net.segment].filter(Boolean).join('~') : 'ohne';
    delete net.found;
  }
  nets = nets.filter((net) => !net.derived || net.entries.some((e) => e.kind !== 'gateway')); // a netmask that contradicts the known networks
  const entries = nets.flatMap((net) => net.entries);
  return { nets, entries, conflicts: entries.filter((e) => e.conflict), silent: silent.filter((g) => !told.has(g)) };
}

/** Numbers of the first and last address devices can have. */
export function usable({ base, bits, size }) {
  const last = base + (1n << BigInt(size - bits)) - 1n;
  return size - bits < 2 || size === 128 ? [base, last] : [base + 1n, last - 1n];
}

export const capacity = (net) => { const [from, to] = usable(net); return Number(to - from + 1n); };
export const inPool = (net, n) => net.pools.some(([from, to]) => n >= ipNumber(from)[0] && n <= ipNumber(to)[0]);

/** First address nobody uses and no DHCP server assigns, null if there is none; the same as Scan.free on the server. */
export function nextFree(net) {
  const [from, to] = net.range ? net.range.map((ip) => ipNumber(ip)[0]) : usable(net);
  for (let n = from; n <= to && n - from < 70000n; n++) if (!net.byNumber.has(n) && !inPool(net, n)) return ipText(n, net.size);
  return null;
}

/** The parts of a network the address map shows: blocks of 256 addresses; of larger networks those in use. */
export function blocks(net) {
  const count = 1n << BigInt(net.size - net.bits);
  if (count <= 256n) return [{ base: net.base, count: Number(count) }];
  const used = new Set([net.base, ...net.entries.map((e) => (e.num >> 8n) << 8n)]);
  return [...used].sort((a, b) => (a < b ? -1 : 1)).map((base) => ({ base, count: 256 }));
}

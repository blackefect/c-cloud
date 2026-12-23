// Dialogs for the objects of a firewall, shared by its page and the instances.
// Dialogs that also open at an instance take `extra`: more fields and a step after saving.

import { formDialog, alertBox } from '../ui.js';
import { isCidr4, isIp4, isIp6, ipv4Net } from '../util.js';
import { FAMILIES, guestsField, guestsValue, hasPorts, loadGuests, netOf } from './rules.js';

const PROTOCOLS = ['tcp', 'udp', 'tcp/udp', 'icmp', 'esp', 'ah', 'gre', 'igmp', 'ospf', 'pim', 'carp', 'pfsync', 'ipv6'].map((p) => [p, p.toUpperCase()]);
const ICMP_TYPES = [
  ['any', 'Alle'], ['echoreq', 'Echo-Anfrage (Ping)'], ['echorep', 'Echo-Antwort'], ['unreach', 'Ziel nicht erreichbar'], ['timex', 'Zeit überschritten'],
  ['paramprob', 'Ungültiger Header'], ['redir', 'Umleitung'], ['routeradv', 'Router-Ankündigung'], ['routersol', 'Router-Anfrage'], ['timereq', 'Zeitstempel-Anfrage'], ['timerep', 'Zeitstempel-Antwort'],
];
const PORTS = [['22', 'SSH'], ['25', 'SMTP'], ['53', 'DNS'], ['80', 'HTTP'], ['443', 'HTTPS'], ['3389', 'RDP']];
const MAC_RE = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i;
const NAME_RE = /^[a-z0-9_]([a-z0-9_.-]*[a-z0-9_])?$/i;
const DESCR = { name: 'descr', label: 'Beschreibung', optional: true };

/** Names, separated by commas or spaces. */
const words = (text) => String(text || '').split(/[\s,;]+/).filter(Boolean);
const allIps = (isIp, max) => (v) => (words(v).length > max ? `Höchstens ${max} ${max === 1 ? 'Adresse' : 'Adressen'}` : words(v).every(isIp) ? null : 'Nur IP-Adressen, durch Komma getrennt');
const isAddress = (v) => isIp4(v) || isCidr4(v) || isIp6(v.split('/')[0]);
const titles = (row, name) => ({ title: `${name} ${row ? 'bearbeiten' : 'hinzufügen'}`, submitText: row ? 'Speichern' : 'Hinzufügen', done: `${name} gespeichert` });
const withExtra = (extra, save) => async (v) => { await save(v); await extra?.saved(v); };

/* ------------------------------------------------------------------------
   Addresses and ports of rules
   ------------------------------------------------------------------------ */
const CUSTOM = '=';
const GUEST = /^@(.*)\|(.*)$/; // "@<key of the instance>|<address>"

/**
 * Fields for the source or destination of a rule: any, an instance, a network of the firewall, an alias or any
 * address, optionally inverted, with its `port`. onGuest(form, key, before) is called when an instance is chosen.
 */
function addressFields(name, label, value, { ifs, aliases, guests = [], linked = [] }, port, onGuest) {
  const plain = (value || 'any').replace(/^!/, '');
  const names = [
    ['(self)', 'Diese Firewall (alle Adressen)'], ...ifs.flatMap((i) => [[i.ref, `${i.descr} – Netz`], [`${i.ref}:ip`, `${i.descr} – Adresse der Firewall`]]),
    ...aliases.filter((a) => a.type !== 'port' && !a.name.startsWith('__')).map((a) => [a.name, `Alias ${a.name}`]),
  ];
  const instances = guests.flatMap((g) => g.ips.map((ip) => [`@${g.key}|${ip}`, `Instanz ${g.full} · ${ip}`]));
  const options = [['any', 'Beliebig'], [CUSTOM, 'Adresse oder Netz …'], ...instances, ...names];
  const same = instances.map(([v]) => v).filter((v) => GUEST.exec(v)[2] === plain);
  let current = same.find((v) => linked.some((l) => l.key === GUEST.exec(v)[1])) || same[0] || (options.some(([v]) => v === plain) ? plain : CUSTOM);
  return [
    {
      name, label, type: 'select', options, value: current, half: true,
      onChange: (v, form) => { const before = current; current = v; onGuest?.(form, GUEST.exec(v)?.[1], GUEST.exec(before)?.[1]); },
    },
    {
      name: `${name}_text`, label: 'Adresse oder Netz', value: current === CUSTOM ? plain : '', required: true, half: true, placeholder: '10.0.0.5 oder 10.0.0.0/24', showIf: (v) => v[name] === CUSTOM,
      validate: (v) => (v === plain || isAddress(v) ? null : 'IP-Adresse oder Netz (CIDR) eingeben'),
    },
    port, { name: `${name}_not`, type: 'checkbox', label: 'Umkehren: alles außer dieser Adresse', value: !!value?.startsWith('!'), showIf: (v) => v[name] !== 'any' },
  ];
}
const plainAddress = (v, name) => (v[name] === CUSTOM ? v[`${name}_text`] : GUEST.exec(v[name])?.[2] || v[name]);
const addressValue = (v, name) => (v[`${name}_not`] ? '!' : '') + plainAddress(v, name);

/** IPv4 rules do not take IPv6 addresses and vice versa. */
const familyField = (value, families = Object.entries(FAMILIES)) => ({
  name: 'ipprotocol', label: 'IP-Version', type: 'select', options: families, value, half: true,
  validate: (family, v) => (['source', 'destination'].map((side) => String(plainAddress(v, side)).split('/')[0])
    .some((ip) => (family === 'inet' && isIp6(ip)) || (family === 'inet6' && isIp4(ip))) ? 'Passt nicht zu den Adressen' : null),
});

function portField(name, label, value, aliases, opts) {
  const names = aliases.filter((a) => a.type === 'port').map((a) => a.name);
  return {
    name, label, value: (value || '').replace(':', '-'), half: true, showIf: hasPorts, placeholder: '443, 8000-8010 oder Alias',
    suggest: [...names.map((n) => [n, 'Alias']), ...PORTS],
    validate: (v) => {
      const range = v.split(/[-:]/);
      const valid = range.length <= 2 && range.every((p) => /^\d+$/.test(p) && p >= 1 && p <= 65535) && Number(range[0]) <= Number(range.at(-1));
      return valid || names.includes(v) || v === value ? null : 'Port, Bereich (8000-8010) oder Name eines Port-Alias';
    },
    ...opts,
  };
}
const portValue = (v) => (/^\d/.test(v || '') ? v.replace('-', ':') : v || null);

/** The internet connection: the interface called WAN, else the first one. */
export const wanOf = (ifs) => ifs.find((i) => i.id === 'wan') || ifs[0];

/* ------------------------------------------------------------------------
   Rules, port forwards, aliases
   ------------------------------------------------------------------------ */
/** Adds a rule (`row` null, `preset` fills the form) or changes one; its result is null if it was cancelled. */
export async function ruleDialog(fw, row, preset, extra) {
  const [ifs, aliases, groups, gateways, schedules, guests] = await Promise.all([
    fw.get('interfaces'), ...['aliases', 'groups', 'gateways', 'schedules'].map(fw.choices), loadGuests()]);
  const { kind } = fw;
  const rule = { type: 'pass', interface: [], ipprotocol: 'inet', protocol: 'tcp', source: 'any', destination: 'any', ...(row || preset) };
  const linked = rule.guests || [];
  const where = [...ifs.map((i) => [i.ref, i.descr]), ...groups.map((g) => [g.ifname, `Gruppe ${g.descr || g.ifname}`]), ...kind.otherInterfaces];
  const isFloating = (v) => (row || !kind.floating ? !!rule.floating : v.scope === 'floating');
  const several = { type: 'multiselect', height: '150px', value: rule.interface.filter((i) => i !== 'any' || kind.floating) };
  const onGuest = (other) => (form, key, before) => {
    const keys = new Set(form.get('guests'));
    if (before && GUEST.exec(form.get(other))?.[1] !== before) keys.delete(before);
    if (key) keys.add(key);
    form.set('guests', [...keys]);
  };
  const icmpTypes = [...ICMP_TYPES, ...kind.icmpTypes];
  const otherTypes = (rule.icmptype || []).filter((t) => !icmpTypes.some(([known]) => known === t));
  const ctx = { ifs, aliases, guests, linked };
  return formDialog({
    ...titles(row, 'Regel'), icon: 'shield', size: 'lg',
    fields: [
      { name: 'type', label: 'Aktion', type: 'segmented', options: [['pass', 'Erlauben'], ['block', 'Verwerfen'], ['reject', 'Ablehnen']], value: rule.type },
      ...(kind.floating ? [
        row ? null : { name: 'scope', label: 'Gilt für', type: 'segmented', options: [['', 'Eine Schnittstelle'], ['floating', 'Mehrere (übergreifend)']], value: rule.floating ? 'floating' : '' },
        { name: 'interface', label: 'Schnittstelle', type: 'select', options: where, value: rule.floating ? '' : rule.interface[0], half: true, help: 'Auf der die Pakete eintreffen', showIf: (v) => !isFloating(v) },
        { name: 'interfaces', label: 'Schnittstellen', ...several, options: [...where, ['any', 'Alle Schnittstellen']], required: true, showIf: isFloating },
      ] : [{
        name: 'interface', label: rule.interfacenot ? 'Alle Schnittstellen außer' : 'Schnittstellen', ...several, options: where, optional: true,
        help: 'Auf denen die Pakete eintreffen. Ohne Auswahl gilt die Regel für alle.',
      }]),
      familyField(rule.ipprotocol),
      { name: 'protocol', label: 'Protokoll', type: 'select', empty: 'Alle', options: PROTOCOLS, value: rule.protocol || '', half: true },
      { name: 'icmptype', label: 'ICMP-Typen', type: 'multiselect', options: [...icmpTypes, ...otherTypes], value: rule.icmptype || ['any'], required: true, height: '150px', showIf: (v) => v.protocol === 'icmp' },
      { type: 'section', label: 'Quelle' }, ...addressFields('source', 'Quelle', rule.source, ctx,
        portField('source_port', 'Quell-Port', rule.source_port, aliases, { optional: true, help: 'In der Regel leer lassen' }), onGuest('destination')),
      { type: 'section', label: 'Ziel' }, ...addressFields('destination', 'Ziel', rule.destination, ctx,
        portField('destination_port', 'Ziel-Port', rule.destination_port, aliases, { optional: true }), onGuest('source')),
      { type: 'section', label: 'Instanzen' },
      row && !row.key ? { type: 'info', content: 'Diese Regel hat keine eindeutige Kennung und lässt sich deshalb nicht verknüpfen.' }
        : guestsField(guests, linked, { optional: true, help: 'Die Regel erscheint bei diesen Instanzen unter „Externe Firewall“. Als Quelle oder Ziel gewählte Instanzen werden übernommen.' }),
      { type: 'section', label: 'Weiteres' },
      { ...DESCR, value: rule.descr },
      { name: 'gateway', label: 'Gateway', type: 'select', empty: 'Standard (Routing-Tabelle)', options: gateways.map((g) => g.name), value: rule.gateway || '', half: true },
      { name: 'sched', label: 'Zeitplan', type: 'select', empty: 'Immer', options: schedules.map((s) => s.name), value: rule.sched || '', half: true },
      { name: 'direction', label: 'Richtung', type: 'select', options: [['in', 'Eingehend'], ['out', 'Ausgehend'], ['any', 'Beide']], value: rule.direction || (kind.floating ? 'any' : 'in'), half: true, showIf: (v) => !kind.floating || isFloating(v) },
      { name: 'quick', type: 'checkbox', label: 'Sofort anwenden, ohne weitere Regeln zu prüfen (Quick)', value: rule.quick ?? true, showIf: (v) => !kind.floating || isFloating(v) },
      { name: 'enabled', type: 'checkbox', label: 'Regel aktiv', value: !rule.disabled },
      { name: 'log', type: 'checkbox', label: 'Treffer protokollieren', value: rule.log },
      row ? null : { name: 'top', type: 'checkbox', label: 'Ganz oben einfügen (vor allen Regeln dieser Schnittstelle)', value: false, showIf: (v) => !kind.floating || !isFloating(v) },
      ...(extra?.fields || []),
    ],
    onSubmit: withExtra(extra, (v) => {
      const refs = [].concat(v.interface ?? v.interfaces);
      return fw.save('rules', row, {
        type: v.type, interface: refs.length ? refs : ['any'], ipprotocol: v.ipprotocol, protocol: v.protocol || null,
        source: addressValue(v, 'source'), destination: addressValue(v, 'destination'),
        ...(hasPorts(v) && { source_port: portValue(v.source_port), destination_port: portValue(v.destination_port) }),
        ...(v.protocol === 'icmp' && { icmptype: v.icmptype }),
        ...(v.direction && { direction: v.direction, quick: v.quick }), ...(!row && kind.floating && { floating: isFloating(v) }),
        descr: v.descr, gateway: v.gateway || null, sched: v.sched || null, disabled: !v.enabled, log: v.log,
      }, { top: v.top, guests: v.guests && guestsValue(v.guests, guests, linked) });
    }),
  });
}

const NEW_RULE = ['new', 'Passende Regel automatisch anlegen'];

/** Port forward (destination NAT). */
export async function forwardDialog(fw, row, preset, extra) {
  const [ifs, aliases, guests] = await Promise.all([fw.get('interfaces'), fw.choices('aliases'), loadGuests()]);
  const { kind } = fw;
  const wan = wanOf(ifs)?.ref;
  const nat = { interface: wan, ipprotocol: 'inet', protocol: 'tcp', source: 'any', destination: `${wan}:ip`, associated_rule_id: 'new', ...(row || preset) };
  const linked = nat.associated_rule_id;
  const where = [...ifs.map((i) => [i.ref, i.descr]), ...kind.otherInterfaces];
  return formDialog({
    ...titles(row, 'Portweiterleitung'), icon: 'route', size: 'lg',
    fields: [
      kind.floating ? { name: 'interface', label: 'Schnittstelle', type: 'select', options: where, value: nat.interface, half: true, help: 'Auf der die Anfragen eintreffen, meist WAN' }
        : { name: 'interface', label: 'Schnittstellen', type: 'multiselect', options: where, value: [].concat(nat.interface), required: true, height: '120px', help: 'Auf denen die Anfragen eintreffen, meist WAN' },
      { name: 'protocol', label: 'Protokoll', type: 'select', options: [...PROTOCOLS.slice(0, 9), ['any', 'Alle']], value: nat.protocol, half: true },
      familyField(nat.ipprotocol, Object.entries(FAMILIES).slice(0, kind.floating ? 2 : 3)),
      { type: 'section', label: 'Von außen' }, ...addressFields('destination', 'Öffentliche Adresse', nat.destination, { ifs, aliases },
        portField('destination_port', 'Öffentlicher Port', nat.destination_port, aliases, { required: true })),
      { type: 'section', label: 'Nach innen' },
      {
        name: 'target', label: 'Interne IP-Adresse', value: nat.target, required: true, half: true, placeholder: '10.0.0.50 oder Alias', help: 'Instanzen und Aliase werden vorgeschlagen',
        suggest: [...guests.flatMap((g) => g.ips.map((ip) => [ip, g.full])), ...aliases.filter((a) => a.type === 'host').map((a) => [a.name, 'Alias'])],
      },
      portField('local_port', 'Interner Port', nat.local_port, aliases, { required: true, placeholder: '443', help: 'Bei einem Bereich der erste Port' }),
      { type: 'section', label: 'Zugriff' }, ...addressFields('source', 'Erlaubte Quelle', nat.source, { ifs, aliases }),
      {
        name: 'associated_rule_id', label: 'Firewall-Regel', type: 'select', empty: 'Keine – Regel selbst anlegen', value: linked,
        options: [linked && !['new', 'pass'].includes(linked) ? [linked, 'Verknüpfte Regel'] : NEW_RULE, ['pass', 'Ohne Regel durchlassen']],
      },
      { name: 'natreflection', label: 'Zugriff aus dem internen Netz über die öffentliche Adresse', type: 'select', empty: 'Systemvorgabe', options: kind.natReflection, value: nat.natreflection || '' },
      { ...DESCR, value: nat.descr },
      { name: 'enabled', type: 'checkbox', label: 'Weiterleitung aktiv', value: !nat.disabled },
      ...(extra?.fields || []),
    ],
    onSubmit: withExtra(extra, (v) => fw.save('forwards', row, {
      interface: v.interface, protocol: v.protocol, ipprotocol: v.ipprotocol, source: addressValue(v, 'source'), destination: addressValue(v, 'destination'),
      ...(hasPorts(v) && { destination_port: portValue(v.destination_port), local_port: portValue(v.local_port) }),
      target: v.target, associated_rule_id: v.associated_rule_id, natreflection: v.natreflection || null, descr: v.descr, disabled: !v.enabled,
    })),
  });
}

export const ALIAS_TYPES = { host: 'Hosts', network: 'Netze', port: 'Ports' };

export const aliasDialog = (fw, row) => {
  const detail = fw.kind.aliasDetail;
  return formDialog({
    ...titles(row, 'Alias'), icon: 'tag',
    fields: [
      { name: 'name', label: 'Name', value: row?.name, required: true, disabled: !!row, half: true, pattern: /^(?=.*[A-Za-z])\w{1,31}$/, patternMsg: 'Buchstaben, Ziffern und _ (höchstens 31 Zeichen)' },
      { name: 'type', label: 'Art', type: 'select', options: Object.entries(ALIAS_TYPES), value: row?.type, disabled: !!row, half: true },
      {
        name: 'entries', label: 'Einträge', type: 'textarea', rows: 7, mono: true, placeholder: detail ? '10.0.0.50 Webserver' : '10.0.0.50',
        help: `Ein Eintrag je Zeile${detail ? ', dahinter mit Leerzeichen eine Beschreibung' : ''}. Hosts: IP-Adresse oder Name, Netze: CIDR, Ports: 443 oder 8000-8010.`,
        value: row?.address.map((a, i) => `${a} ${row.detail?.[i] || ''}`.trim()).join('\n'),
      },
      { ...DESCR, value: row?.descr },
    ],
    onSubmit: (v) => {
      const list = v.entries.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => /^(\S+)\s*(.*)$/.exec(l));
      return fw.save('aliases', row, {
        ...(!row && { name: v.name, type: v.type }), descr: v.descr,
        address: list.map(([, a]) => (v.type === 'port' && /^\d/.test(a) ? portValue(a) : a)), ...(detail && { detail: list.map(([, , text]) => text) }),
      });
    },
  });
};

/* ------------------------------------------------------------------------
   DHCP and DNS
   ------------------------------------------------------------------------ */
const LEASE = { type: 'number', min: 60, suffix: 's', optional: true, half: true };

/** DHCP server of an interface; without `row` a new one for the interface `iface`. */
export async function dhcpDialog(fw, row, iface) {
  const { dhcp } = await fw.get('features');
  const options = dhcp !== 'dnsmasq'; // Dnsmasq hands out itself as gateway and DNS server
  const always = fw.kind.dhcpServer;
  const ip = { half: true, optional: true, validate: (v) => (isIp4(v) ? null : 'IPv4-Adresse eingeben') };
  const active = { required: true, optional: false, showIf: (v) => !always || v.enable };
  return formDialog({
    title: `DHCP-Server ${iface.descr}`, icon: 'network', done: 'DHCP-Server gespeichert', intro: `Netz ${row?.net || netOf(iface) || 'unbekannt'}, Adresse der Firewall ${iface.ipaddr || '–'}`,
    values: row ? { ...row, dnsserver: row.dnsserver?.join(', '), ntpserver: row.ntpserver?.join(', '), denyunknown: row.denyunknown || '' } : {},
    fields: [
      always ? { name: 'enable', type: 'checkbox', label: 'Adressen in diesem Netz vergeben', value: true } : null,
      !always && row && !row.enable ? { type: 'info', content: 'Der DHCP-Server antwortet auf dieser Schnittstelle noch nicht. Mit dem Speichern wird sie eingeschaltet.' } : null,
      { name: 'range_from', label: 'Von', ...ip, ...active }, { name: 'range_to', label: 'Bis', ...ip, ...active },
      ...(options ? [
        { name: 'gateway', label: 'Gateway', ...ip, placeholder: iface.ipaddr, validate: (v) => (v === 'none' || isIp4(v) ? null : 'IPv4-Adresse eingeben') },
        { name: 'dnsserver', label: 'DNS-Server', optional: true, half: true, placeholder: fw.kind.title, validate: allIps(isIp4, 4) },
        { name: 'ntpserver', label: 'Zeitserver', optional: true, half: true },
      ] : []),
      { name: 'domain', label: 'Domain', optional: true, half: true },
      { name: 'defaultleasetime', label: always ? 'Standard-Laufzeit' : 'Laufzeit', ...LEASE, placeholder: always ? '7200' : '' },
      ...(always ? [
        { name: 'maxleasetime', label: 'Maximale Laufzeit', ...LEASE, placeholder: '86400' },
        { name: 'denyunknown', label: 'Unbekannte Geräte', type: 'select', empty: 'Erhalten eine Adresse', options: [['enabled', 'Nur Geräte mit Reservierung auf irgendeiner Schnittstelle'], ['class', 'Nur Geräte mit Reservierung auf dieser Schnittstelle']] },
      ] : []),
    ],
    onSubmit: (v) => fw.save('dhcp', row, {
      ...v, ...(!row && { interface: iface.ref }), ...(!always && { enable: true }), ...(options && { dnsserver: words(v.dnsserver), ntpserver: words(v.ntpserver) }),
      defaultleasetime: v.defaultleasetime ?? null, ...(always && { maxleasetime: v.maxleasetime ?? null, denyunknown: v.denyunknown || null }),
    }),
  });
}

/** Fixed address for a network card. */
export async function mappingDialog(fw, row, preset, extra) {
  const [servers, ifs, { dhcp }] = await Promise.all(['dhcp', 'interfaces', 'features'].map(fw.get));
  if (!servers.length) throw new Error(`Auf „${fw.name}“ ist kein DHCP-Server eingerichtet.`);
  const map = { ...(row || preset) };
  const ifOf = (s) => ifs.find((i) => i.id === s.iface);
  const netOfServer = (s) => s.net || netOf(ifOf(s));
  // the network the current address of the instance belongs to
  const own = (s) => { const net = netOfServer(s); return !!net && ipv4Net(`${map.ipaddr}/${net.split('/')[1]}`) === net; };
  const parent = map.parent_id ?? servers.find((s) => (map.ipaddr ? own(s) : map.iface && s.iface === map.iface))?.id;
  return formDialog({
    ...titles(row, 'DHCP-Reservierung'), icon: 'network',
    fields: [
      ...(dhcp === 'dnsmasq' ? [] : [ // it finds the network by the address
        { name: 'parent_id', label: 'Netz', type: 'select', options: servers.map((s) => [s.id, `${ifOf(s)?.descr || s.iface || 'Netz'} · ${netOfServer(s) || ''}`]), value: parent, disabled: !!row },
        { type: 'info', content: ({ parent_id: id }) => { const s = servers.find((x) => x.id === id); return s?.range_from && fw.kind.dhcpServer ? `Die Adresse muss im Netz, aber außerhalb des Bereichs ${s.range_from} – ${s.range_to} liegen.` : 'Die Adresse muss im gewählten Netz liegen.'; } },
      ]),
      { name: 'mac', label: 'MAC-Adresse', value: map.mac, required: true, half: true, pattern: MAC_RE, patternMsg: 'z. B. bc:24:11:00:00:01' },
      { name: 'ipaddr', label: 'IPv4-Adresse', value: map.ipaddr, half: true, ...(fw.kind.dhcpServer ? { optional: true } : { required: true }), validate: (v) => (isIp4(v) ? null : 'IPv4-Adresse eingeben') },
      { name: 'hostname', label: 'Hostname', value: map.hostname, optional: true, half: true, pattern: NAME_RE },
      { ...DESCR, value: map.descr, half: true },
      ...(extra?.fields || []),
    ],
    onSubmit: withExtra(extra, (v) => fw.save('mappings', row, { mac: v.mac.toLowerCase(), ipaddr: v.ipaddr || null, hostname: v.hostname || null, descr: v.descr }, { parent_id: v.parent_id })),
  });
}

/** Name in the DNS resolver. */
export const hostDialog = (fw, row, preset, extra) => {
  const host = { ...(row || preset) };
  const max = fw.kind.dnsAddresses;
  return formDialog({
    ...titles(row, 'DNS-Eintrag'), icon: 'globe',
    fields: [
      { name: 'host', label: 'Hostname', value: host.host, optional: true, half: true, pattern: NAME_RE, help: 'Leer: die Domain selbst' },
      { name: 'domain', label: 'Domain', value: host.domain, required: true, half: true, pattern: NAME_RE, placeholder: 'intern.example.com' },
      { name: 'ip', label: max === 1 ? 'IP-Adresse' : 'IP-Adressen', value: host.ip?.join(', '), required: true, validate: allIps((ip) => isIp4(ip) || isIp6(ip), max) },
      { ...DESCR, value: host.descr },
      ...(extra?.fields || []),
    ],
    onSubmit: withExtra(extra, (v) => fw.save('hosts', row, { host: v.host, domain: v.domain, ip: words(v.ip), descr: v.descr })),
  });
};

/* ------------------------------------------------------------------------
   Interfaces and VLANs
   ------------------------------------------------------------------------ */
export async function interfaceDialog(fw, row) {
  const [ports, gateways] = await Promise.all([fw.get('ports'), fw.choices('gateways')]);
  const free = ports.filter((p) => !p.in_use_by || p.if === row?.if);
  const isStatic = (v) => v.typev4 === 'static';
  return formDialog({
    ...titles(row, 'Schnittstelle'), icon: 'network',
    intro: row && alertBox('warning', `Läuft die Verbindung der Appliance über diese Schnittstelle, kann eine falsche Einstellung den Zugriff auf „${fw.name}“ unterbrechen.`),
    fields: [
      { name: 'descr', label: 'Name', value: row?.descr, required: true, half: true, validate: (v) => (v === row?.descr || /^\w{1,128}$/.test(v) ? null : 'Buchstaben, Ziffern und _') },
      { name: 'if', label: 'Anschluss', type: 'select', options: free.map((p) => [p.if, p.mac ? `${p.if} · ${p.mac}` : p.if]), value: row?.if, required: true, half: true },
      { name: 'enable', type: 'checkbox', label: 'Schnittstelle aktiv', value: row ? row.enable : true },
      { name: 'typev4', label: 'IPv4', type: 'segmented', options: [['static', 'Statisch'], ['dhcp', 'DHCP'], ['none', 'Keine']], value: row?.typev4 },
      { name: 'cidr', label: 'IPv4-Adresse mit Netzmaske', value: row?.typev4 === 'static' ? `${row.ipaddr}/${row.subnet}` : '', required: true, half: true, placeholder: '10.20.0.1/24', showIf: isStatic, validate: (v) => (isCidr4(v) ? null : 'z. B. 10.20.0.1/24') },
      { name: 'gateway', label: 'Übergeordnetes Gateway', type: 'select', empty: 'Keines (lokales Netz)', options: gateways.filter((g) => g.ipprotocol === 'inet').map((g) => g.name), value: row?.gateway || '', half: true, showIf: isStatic, help: 'Nur für Internetanschlüsse' },
      { name: 'mtu', label: 'MTU', type: 'number', min: 1280, max: 8192, value: row?.mtu, optional: true, half: true },
      { name: 'blockpriv', type: 'checkbox', label: 'Private Netze (RFC 1918) an diesem Anschluss sperren', value: row?.blockpriv, help: 'Nur für Internetanschlüsse' },
      { name: 'blockbogons', type: 'checkbox', label: 'Nicht vergebene Netze (Bogons) sperren', value: row?.blockbogons },
      fw.kind.interfaceLock ? { name: 'lock', type: 'checkbox', label: 'Vor dem Löschen schützen', value: row?.lock } : null,
    ],
    onSubmit: ({ cidr, gateway, ...v }) => {
      const [ipaddr, bits] = (cidr || '').split('/');
      return fw.save('interfaces', row, { ...v, mtu: v.mtu ?? null, ...(isStatic(v) ? { ipaddr, subnet: Number(bits), gateway: gateway || null } : {}) });
    },
  });
}

export async function vlanDialog(fw, row) {
  const ports = await fw.get('ports');
  return formDialog({
    ...titles(row, 'VLAN'), icon: 'tag',
    fields: [
      { name: 'if', label: 'Übergeordneter Anschluss', type: 'select', options: ports.map((p) => p.if).filter((p) => !/^vlan|\.\d+$/.test(p)), value: row?.if, required: true, disabled: !!row, half: true },
      { name: 'tag', label: 'VLAN-Tag', type: 'number', min: 1, max: 4094, value: row?.tag, required: true, half: true },
      { ...DESCR, value: row?.descr },
    ],
    onSubmit: (v) => fw.save('vlans', row, { ...(!row && { if: v.if }), tag: v.tag, descr: v.descr }),
  });
}

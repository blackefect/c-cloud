// Rules of a firewall: what their addresses mean, which instances they concern and the columns that show them

import { h, badge, btn, faint, formDialog, icon } from '../ui.js';
import { connectionName, context } from '../api.js';
import { guestIps, ipsSettled, requestIps, resources } from '../store.js';
import { guestName, guestUrl, inNet, ipv4Net, isIp4, isIp6, sortBy } from '../util.js';

export const FAMILIES = { inet: 'IPv4', inet6: 'IPv6', inet46: 'IPv4+IPv6' };
export const mono = (text) => h('span', { class: 'mono small' }, text);
export const hasPorts = (r) => /tcp|udp/.test(r.protocol || '');
export const netOf = (iface) => ipv4Net(`${iface?.ipaddr}/${iface?.subnet}`);
export const guestKey = (g) => `${g.connection}/${g.type}/${g.vmid}`;
const isIp = (text) => isIp4(text) || isIp6(text);

/* ------------------------------------------------------------------------
   Instances
   ------------------------------------------------------------------------ */
/** Name of an instance, with its connection if there are several. */
const fullName = (g) => (context.list.length > 1 ? `${guestName(g)} (${connectionName(g.connection)})` : guestName(g));

/** All instances as { key, name, full, label, ips }; waits a moment for addresses that are still being read. */
export async function loadGuests() {
  await resources.load();
  const guests = resources.guests().filter((g) => !g.template);
  requestIps(guests);
  await ipsSettled(2000);
  return sortBy(guests.map((g) => {
    const ips = guestIps(g) || [];
    return { key: guestKey(g), name: guestName(g), full: fullName(g), ips, label: [fullName(g), `ID ${g.vmid}`, ips[0]].filter(Boolean).join(' · ') };
  }), (g) => g.name.toLowerCase());
}

const guestOfKey = (key) => {
  const [connection, type, vmid] = key.split('/');
  return resources.guest(vmid, { connection, type });
};

let index = { built: 0 };

/** { address: [instances] } of all known addresses. */
function guestsByIp() {
  if (Date.now() - index.built > 1000) {
    const map = new Map();
    for (const g of resources.guests()) for (const ip of guestIps(g) || []) map.set(ip, [...(map.get(ip) || []), g]);
    index = { built: Date.now(), map };
  }
  return index.map;
}

/** Field of a dialog to choose the instances a rule belongs to; `linked` are the ones stored at the rule. */
export const guestsField = (guests, linked, opts) => {
  const gone = linked.filter((l) => !guests.some((g) => g.key === l.key));
  const chosen = new Set(linked.map((l) => l.key));
  return {
    name: 'guests', label: 'Verknüpfte Instanzen', type: 'multiselect', search: true, height: '190px', emptyText: 'Keine Instanzen vorhanden', value: [...chosen],
    options: [...gone.map((l) => [l.key, `${l.name || l.key} – nicht mehr vorhanden`]), ...sortBy(guests, (g) => !chosen.has(g.key)).map((g) => [g.key, g.label])], ...opts,
  };
};
/** The chosen instances with the names under which they are remembered. */
export const guestsValue = (keys, guests, linked) => keys.map((key) => ({ key, name: guests.find((g) => g.key === key)?.name || linked.find((l) => l.key === key)?.name || '' }));

/* ------------------------------------------------------------------------
   Meaning of the addresses
   ------------------------------------------------------------------------ */
/** Names, addresses and instances behind the values in the rules of a firewall. */
export async function describer(fw) {
  const [ifs, aliases, groups] = await Promise.all(['interfaces', 'aliases', 'groups'].map(fw.choices));
  const names = new Map([
    ['any', 'beliebig'], ['(self)', 'Diese Firewall'], ...fw.kind.otherInterfaces, ...groups.map((g) => [g.ifname, g.descr || g.ifname]),
    ...ifs.flatMap((i) => [[i.ref, `${i.descr}-Netz`], [`${i.ref}:ip`, `${i.descr}-Adresse`]]),
  ]);
  const byName = new Map(aliases.map((a) => [a.name, { ...a, entries: new Set(a.address) }]));
  const parts = (value) => String(value || 'any').replace(/^!/, '').split(',');

  /** 2: the value names the address itself, 1: a network with the address, 0: neither. */
  const covers = (value, ip, depth = 0) => {
    const best = Math.max(...parts(value).map((part) => {
      if (part === 'any') return 1;
      const iface = ifs.find((i) => i.ref === part);
      if (iface) return Number(!!iface.ipaddr && inNet(ip, `${iface.ipaddr}/${iface.subnet}`));
      const alias = byName.get(part);
      if (alias) {
        if (alias.type === 'port' || depth > 4) return 0;
        if (alias.entries.has(ip)) return 2;
        const [without, entries] = [alias.address.filter((v) => v.startsWith('!')), alias.address.filter((v) => !v.startsWith('!'))];
        return without.some((v) => covers(v.slice(1), ip, depth + 1)) ? 0 : Math.max(0, ...entries.map((v) => covers(v, ip, depth + 1)));
      }
      return inNet(ip, part) ? (/\/(?!32$|128$)/.test(part) ? 1 : 2) : 0;
    }));
    return String(value).startsWith('!') ? Number(!best) : best;
  };
  /** Instances whose own address is in the value. */
  const guestsIn = (value) => (String(value).startsWith('!') ? [] : parts(value).flatMap((part) => {
    const { entries } = byName.get(part) || {};
    return entries ? [...guestsByIp()].flatMap(([ip, guests]) => (entries.has(ip) ? guests : [])) : guestsByIp().get(part.replace(/\/(32|128)$/, '')) || [];
  }));
  const namesHosts = (value) => parts(value).some((part) => isIp(part.replace(/\/(32|128)$/, '')) || byName.get(part)?.type === 'host');

  const hint = (value) => {
    const alias = byName.get(value);
    return alias && h('span', { class: 'small strong', title: alias.address.slice(0, 40).join('\n') || 'leer' }, value);
  };
  const owner = (ip) => guestsByIp().get(ip)?.map(fullName).join(', ');
  const show = {
    ifs,
    iface: (ref) => ifs.find((i) => i.ref === ref)?.descr || (ref === 'any' ? 'Alle' : names.get(ref) || ref),
    ifaces: (r) => `${r.interfacenot ? 'alle außer ' : ''}${[].concat(r.interface).map(show.iface).join(', ')}`,
    address: (value) => h('span', { class: ['small', parts(value)[0] === 'any' && 'faint'] }, String(value).startsWith('!') ? 'nicht ' : null, parts(value).map((part, i) => [
      i ? ', ' : null, hint(part) || names.get(part) || h('span', { class: 'mono', title: owner(part) }, part),
    ])),
    /** Text for the search: names as they are shown and the entries of aliases. */
    searchText: (value) => parts(value).flatMap((part) => [part, names.get(part), ...(byName.get(part)?.address.slice(0, 200) || [])]).join(' '),
    ports: (value) => (value ? hint(value) || mono(value.replace(':', '-')) : faint('alle')),
    service: (r) => `${r.ipprotocol === 'inet' ? '' : `${FAMILIES[r.ipprotocol] || ''} `}${r.protocol && r.protocol !== 'any' ? r.protocol.toUpperCase() : 'Alle'}`,

    /** The instances of a rule or port forward: linked ones first, then others whose address it contains. */
    guests(r) {
      const linked = (r.guests || []).map((l) => {
        const guest = guestOfKey(l.key);
        return { key: l.key, guest, linked: true, name: guest ? guestName(guest) : l.name || l.key, outdated: !!guest && show.outdated(r, guestIps(guest) || []) };
      });
      const found = [...new Set(r.target === undefined ? [...guestsIn(r.source), ...guestsIn(r.destination)] : guestsIn(r.target))];
      return [...linked, ...found.map((guest) => ({ key: guestKey(guest), guest, name: guestName(guest) })).filter((g) => !linked.some((l) => l.key === g.key))];
    },
    /** The rule names addresses of single hosts, but none of the instance any more. */
    outdated(r, ips) {
      const named = [r.source, r.destination].filter((value) => value && value !== 'any');
      return ips.length > 0 && named.some(namesHosts) && !named.some((value) => ips.some((ip) => covers(value, ip)));
    },
    /** 2: the rule names one of the addresses, 1: it applies to their connections, 0: it does not concern them. */
    relation(r, ips) {
      if (r.target !== undefined) return Math.max(0, ...ips.map((ip) => (covers(r.target, ip) === 2 ? 2 : 0)));
      return Math.max(0, ...ips.map((ip) => {
        const [from, to] = [covers(r.source, ip), covers(r.destination, ip)];
        if (from === 2 || to === 2) return 2;
        // packets of the instance arrive at the interface of its own network, those for it at the others
        const at = r.interface.map((ref) => { const net = !r.interfacenot && ifs.find((i) => i.ref === ref); return net && net.ipaddr ? inNet(ip, `${net.ipaddr}/${net.subnet}`) : null; });
        return Number((from && at.some((own) => own !== false)) || (to && at.some((own) => own !== true)));
      }));
    },
  };
  return show;
}

/* ------------------------------------------------------------------------
   Columns; showOf(row) is the describer of its firewall
   ------------------------------------------------------------------------ */
const ACTIONS = { pass: ['Erlauben', 'success'], block: ['Verwerfen', 'danger'], reject: ['Ablehnen', 'warning'] };

function guestChip({ guest, name, linked, outdated }) {
  const title = !guest ? 'Diese Instanz gibt es nicht mehr.' : `${fullName(guest)}: ${outdated ? 'verknüpft, aber die Regel enthält eine andere Adresse als die der Instanz'
    : linked ? 'verknüpft' : 'Adresse kommt in der Regel vor'}`;
  return h(guest ? 'a' : 'span', { class: ['badge', !guest || outdated ? 'warning' : linked && 'primary'], href: guest && guestUrl(guest, 'external'), title },
    linked ? icon(guest && !outdated ? 'link' : 'alert', 11) : null, name);
}

export const guestsColumn = (showOf, onLink) => ({
  key: 'guests', title: 'Instanzen', search: (r) => showOf(r).guests(r).map((g) => g.name).join(' '),
  render: (r) => {
    const chips = showOf(r).guests(r).map(guestChip);
    return h('div', { class: 'tags' }, chips, onLink && r.key && !chips.length ? btn('Verknüpfen', { size: 'sm', kind: 'ghost', icon: 'link', onClick: () => onLink(r) }) : null);
  },
});

const searchAddress = (showOf, key) => (r) => showOf(r).searchText(r[key]);

export const ruleColumns = (showOf) => [
  { key: 'type', title: 'Aktion', search: (r) => ACTIONS[r.type]?.[0] || r.type, render: (r) => badge(...(ACTIONS[r.type] || [r.type])) },
  { key: 'protocol', title: 'Protokoll', search: (r) => showOf(r).service(r), render: (r) => showOf(r).service(r) },
  { key: 'source', title: 'Quelle', search: searchAddress(showOf, 'source'), render: (r) => [showOf(r).address(r.source), r.source_port ? [' : ', showOf(r).ports(r.source_port)] : null] },
  { key: 'destination', title: 'Ziel', search: searchAddress(showOf, 'destination'), render: (r) => showOf(r).address(r.destination) },
  { key: 'destination_port', title: 'Port', search: (r) => (hasPorts(r) ? showOf(r).searchText(r.destination_port) : ''), render: (r) => (hasPorts(r) ? showOf(r).ports(r.destination_port) : null) },
];

export const ruleText = {
  key: 'descr', title: 'Beschreibung',
  render: (r) => [h('span', { class: 'small' }, r.descr || (r.locked || r.gateway || r.sched || r.log ? '' : '–')),
    [r.locked, r.gateway && `Gateway ${r.gateway}`, r.sched && `Zeitplan ${r.sched}`, r.log && 'protokolliert'].filter(Boolean).map((t) => [' ', badge(t)])],
};

export const forwardColumns = (showOf) => [
  { key: 'interface', title: 'Schnittstelle', search: (r) => showOf(r).ifaces(r), render: (r) => showOf(r).ifaces(r) },
  { key: 'protocol', title: 'Protokoll', render: (r) => showOf(r).service(r) },
  { key: 'source', title: 'Erlaubte Quelle', search: searchAddress(showOf, 'source'), render: (r) => showOf(r).address(r.source) },
  { key: 'destination', title: 'Öffentlich', search: searchAddress(showOf, 'destination'), render: (r) => [showOf(r).address(r.destination), hasPorts(r) ? [' : ', showOf(r).ports(r.destination_port)] : null] },
  { key: 'target', title: 'Intern', search: searchAddress(showOf, 'target'), render: (r) => [showOf(r).address(r.target), hasPorts(r) ? [' : ', showOf(r).ports(r.local_port)] : null] },
];
export const forwardText = {
  key: 'descr', title: 'Beschreibung', render: (r) => [h('span', { class: 'small' }, r.descr || '–'), r.nordr ? [' ', badge('keine Umleitung')] : null, r.locked ? [' ', badge(r.locked)] : null],
};

/* ------------------------------------------------------------------------
   Linking
   ------------------------------------------------------------------------ */
/** Chooses the instances of a rule and enters the address of one on request. */
export async function linkDialog(fw, row) {
  const guests = await loadGuests();
  const linked = row.guests || [];
  const ipOf = ({ guests: keys }) => (keys?.length === 1 && guests.find((g) => g.key === keys[0])?.ips[0]) || null;
  return formDialog({
    title: 'Mit Instanzen verknüpfen', icon: 'link', done: 'Verknüpfung gespeichert',
    intro: row.descr ? `Regel „${row.descr}“` : null,
    fields: [
      guestsField(guests, linked, { height: '260px' }),
      row.locked ? null : {
        name: 'address', label: 'Adresse der Instanz in die Regel eintragen', type: 'select', showIf: (v) => !!ipOf(v),
        options: [['', 'Nein, nur verknüpfen'], ['destination', 'Als Ziel: Zugriffe auf die Instanz'], ['source', 'Als Quelle: Verbindungen der Instanz nach außen']],
        help: 'Ohne diese Angabe ist die Verknüpfung nur eine Zuordnung und ändert nichts an der Firewall.',
      },
    ],
    onSubmit: ({ guests: keys, address }) => fw.save('rules', row, address ? { [address]: ipOf({ guests: keys }) } : {}, { guests: guestsValue(keys, guests, linked) }),
  });
}

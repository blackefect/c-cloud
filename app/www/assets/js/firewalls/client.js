// Firewalls beside Proxmox VE (plugins for pfSense and OPNsense): client for one firewall and the registered ones

import { cloud, cloudRequest, can } from '../api.js';
import { collect, extensions } from '../plugins.js';
import { enc } from '../util.js';

export const AREAS = { interfaces: 'Schnittstellen', firewall: 'Firewall', dhcp: 'DHCP', dns: 'DNS' };
export const canAudit = () => can('appliance', 'Sys.Audit');
export const canModify = () => can('appliance', 'Sys.Modify');

/**
 * What the plugin of a kind of firewall adds to the appliance. `kind` describes how it differs from others:
 *   id, title, setup, certificates   names, preparations on the firewall, where it shows its certificate
 *   credentials                      fields of the API key [{ name, label, help }]
 *   floating                         rules belong to one interface or are „floating“; else every rule may have several
 *   otherInterfaces                  names for rules that are not in the list of interfaces
 *   icmpTypes, natReflection         choices [[value, label]]
 *   aliasDetail, dnsAddresses        aliases have a text for each entry, addresses of a name in the DNS
 *   dhcpServer                       every interface has exactly one DHCP server that can be switched on and off
 *   interfaceLock, vlansAtOnce       interfaces can be protected, VLANs are created without „Anwenden“
 */
export const firewallPlugin = (kind) => ({
  nav: [{ after: '/firewall', path: `/${kind.id}`, label: kind.title, icon: 'shieldcheck', visible: canAudit }],
  routes: {
    [`/${kind.id}/:id?/:tab?`]: async () => {
      const { firewallPage } = await import('./page.js');
      return { default: (ctx) => firewallPage(ctx, kind) };
    },
  },
  firewall: kind,
  hosts: async () => (await import('./page.js')).firewallDevice(kind),
  async networks() {
    if (!canAudit()) return null;
    const { addresses } = await import('./addresses.js');
    return collect((await loadFirewalls()).filter((fw) => fw.kind.id === kind.id), addresses);
  },
});

/** Client for a registered firewall. Lists are kept until something is changed. */
export function firewall(entry, kind) {
  const base = `/cloud/${kind.id}/${entry.id}`;
  const cache = new Map();
  const ref = ({ id, parent_id, rev }) => ({ id, parent_id, rev });
  const changed = () => cache.clear();
  const fw = {
    ...entry, kind,
    page: (tab) => `/${kind.id}/${enc(entry.id)}${tab ? `/${tab}` : ''}`,
    get(name) {
      if (!cache.has(name)) {
        const request = cloud.get(`${base}/${name}`);
        cache.set(name, request);
        request.catch(() => cache.delete(name));
      }
      return cache.get(name);
    },
    reload(name) { cache.delete(name); return fw.get(name); },
    /** List that only helps to choose: empty if the API key must not read it. */
    choices: (name) => fw.get(name).catch(() => []),
    overview: () => cloud.get(`${base}/overview`),
    pending: () => cloud.get(`${base}/pending`),
    /** Changes an object or – without `row` – adds one; `more`: parent_id, top, guests. */
    save: (name, row, values, more) => (row ? cloud.put(`${base}/${name}`, { ...more, ...ref(row), values }) : cloud.post(`${base}/${name}`, { ...more, values })).finally(changed),
    move: (name, row, move) => cloud.put(`${base}/${name}`, { ...ref(row), move }).finally(changed),
    remove: (name, row) => cloudRequest('DELETE', `${base}/${name}`, ref(row)).finally(changed),
    service: (row, action) => cloud.post(`${base}/services`, { ...ref(row), action }),
    apply: (areas) => cloud.post(`${base}/apply`, { groups: areas }),
  };
  return fw;
}

export const firewallKinds = () => extensions('firewall');

let registered = null;

/** Clients for the registered firewalls of all kinds, [] if there are none or the user must not see them. */
export function loadFirewalls(fresh) {
  if (fresh || !registered) {
    registered = Promise.all(firewallKinds().map(async (kind) => {
      try {
        return (await cloud.get(`/cloud/${kind.id}`, null, { noAuthHandler: true })).map((entry) => firewall(entry, kind));
      } catch {
        registered = null; // try again next time
        return [];
      }
    })).then((lists) => lists.flat());
  }
  return registered;
}

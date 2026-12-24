// Installed plugins: /plugins/<id>/main.js is loaded at the start and describes what the plugin adds.
//
// export default {
//   nav: [{ after: '/nodes', path, label, icon, detail, visible }]  menu entries behind a page of the appliance
//   routes: { '/path/:param?': () => import('./page.js') }          pages; the default export gets the page context
//   firewall: { … }                                                 kind of firewall, see firewallPlugin in firewalls/client.js
//   hosts(el) { return { actions, load } }                          buttons for the pages with the hosts; load() fills el
//   backupActions: () => [button]                                   buttons for the page „Backups“
//   networks: async () => collect(devices, read)                    networks and addresses for the plugin „IP-Übersicht“:
//     networks [{ cidr, name, where, gateway, vlan, pool, scope }]  pool: [[first, last]] of the DHCP; `scope`: closed network inside of a host
//     hosts [{ ip, name, kind, detail, href, mac, scope }]          kind: vm, ct, node, firewall, lease, reservation, vmware, docker
// }

import { cloud } from './api.js';
import { h, toastError } from './ui.js';

let loaded = [];

/** Adds the style sheet of a plugin once and waits for it. */
export function loadStyle(href) {
  const known = [...document.querySelectorAll('link[rel=stylesheet]')].some((link) => link.getAttribute('href') === href);
  return known ? null : new Promise((resolve) => {
    const link = h('link', { rel: 'stylesheet', href, onload: resolve, onerror: resolve });
    document.head.append(link);
  });
}

export async function loadPlugins() {
  const list = await cloud.get('/cloud/plugins').catch(() => []);
  loaded = (await Promise.all(list.map(async ({ id }) => {
    try {
      const plugin = (await import(`/plugins/${id}/main.js`)).default;
      return { ...plugin, id, nav: (plugin.nav || []).map((entry) => ({ ...entry, plugin: id })) };
    } catch (e) {
      console.error(e);
      toastError(e, `Das Plugin „${id}“ konnte nicht geladen werden`);
      return null;
    }
  }))).filter(Boolean);
}

/** The values all plugins have for `point`: functions are called with `args`, lists are joined. */
export function extensions(point, ...args) {
  return loaded.flatMap((plugin) => {
    try {
      return (typeof plugin[point] === 'function' ? plugin[point](...args) : plugin[point]) || [];
    } catch (e) {
      console.error(e);
      return [];
    }
  });
}

/** For the extension point „networks“: joins what `read(device)` returns; devices that do not answer are named in `errors`. */
export async function collect(devices, read) {
  const out = { networks: [], hosts: [], errors: [] };
  await Promise.all(devices.map(async (device) => {
    try {
      const { networks, hosts } = await read(device);
      out.networks.push(...networks);
      out.hosts.push(...hosts);
    } catch (e) {
      out.errors.push(`${device.name}: ${e.message}`);
    }
  }));
  return out;
}

/** What plugins add to a page with the hosts: buttons for its header and cards below it. */
export function hostExtras() {
  const el = h('div', { class: 'flex-col gap-16 mt-16' });
  const parts = extensions('hosts', el);
  return { el, actions: parts.flatMap((p) => p.actions), load: () => parts.forEach((p) => p.load()) };
}

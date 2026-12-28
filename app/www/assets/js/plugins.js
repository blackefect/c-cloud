// Installed plugins: /plugins/<id>/main.js is loaded at the start and describes what the plugin adds.
//
// export default {
//   nav: [{ after: '/nodes', path, label, icon, detail, visible }]  menu entries behind a page of the appliance
//   routes: { '/path/:param?': () => import('./page.js') }          pages; the default export gets the page context
//   firewall: { … }                                                 kind of firewall, see firewallPlugin in firewalls/client.js
//   hosts: async () => kind                                         devices for the pages „Hosts & Cluster“ and „Hosts“, see deviceKinds in views/devices.js
//   backupActions: () => [button]                                   buttons for the page „Backups“
//   freeAddress: ({ node, bridge, tag, ip, vmid, card }) => answer   subnet and next free address of a network, see Scan.free of netmap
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

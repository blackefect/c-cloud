// VMware: what the plugin adds to the appliance

import { can, cloud } from '/assets/js/api.js';
import { btn, h } from '/assets/js/ui.js';

const page = (name) => async () => ({ default: (await import('./page.js'))[name] });
const modify = () => can('appliance', 'Sys.Modify');

export default {
  nav: [{ after: '/instances', path: '/vmware', label: 'VMware', icon: 'vm', visible: () => can('appliance', 'Sys.Audit') }],
  routes: { '/vmware/:id?/:tab?': page('vmwarePage'), '/vmware/:id/vm/:vm': page('vmPage') },
  hosts(el) {
    const part = el.appendChild(h('div'));
    const load = async () => (await import('./page.js')).hostsCard(part);
    return { load, actions: modify() ? [btn('VMware-Host hinzufügen', { icon: 'vm', onClick: async () => { if (await (await import('./page.js')).connect()) load(); } })] : [] };
  },
  async networks() {
    const entries = await cloud.get('/cloud/vmware');
    const lists = await Promise.all(entries.map((e) => cloud.get(`/cloud/vmware/${e.id}/inventory`).then((data) => [e, data])));
    const { addresses } = await import('./model.js');
    const parts = lists.map(([entry, data]) => addresses(entry, data));
    return { networks: parts.flatMap((p) => p.networks), hosts: parts.flatMap((p) => p.hosts) };
  },
};

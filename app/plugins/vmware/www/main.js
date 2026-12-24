// VMware: what the plugin adds to the appliance

import { can, cloud } from '/assets/js/api.js';
import { collect } from '/assets/js/plugins.js';

const page = (name) => async () => ({ default: (await import('./page.js'))[name] });

export default {
  nav: [{ after: '/instances', path: '/vmware', label: 'VMware', icon: 'vm', visible: () => can('appliance', 'Sys.Audit') }],
  routes: { '/vmware/:id?/:tab?': page('vmwarePage'), '/vmware/:id/vm/:vm': page('vmPage') },
  hosts: async () => (await import('./page.js')).vmware,
  async networks() {
    if (!can('appliance', 'Sys.Audit')) return null;
    const { addresses } = await import('./model.js');
    return collect(await cloud.get('/cloud/vmware'), async (e) => addresses(e, await cloud.get(`/cloud/vmware/${e.id}/inventory`)));
  },
};

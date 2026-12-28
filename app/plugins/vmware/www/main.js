// VMware: what the plugin adds to the appliance

import { can } from '/assets/js/api.js';

const page = (name) => async () => ({ default: (await import('./page.js'))[name] });

export default {
  nav: [{ after: '/instances', path: '/vmware', label: 'VMware', icon: 'vm', visible: () => can('appliance', 'Sys.Audit') }],
  routes: { '/vmware/:id?/:tab?': page('vmwarePage'), '/vmware/:id/vm/:vm': page('vmPage') },
  hosts: async () => (await import('./page.js')).vmware,
};

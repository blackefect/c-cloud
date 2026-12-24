// Proxmox Backup Server: what the plugin adds to the appliance

import { can } from '/assets/js/api.js';
import { btn } from '/assets/js/ui.js';

const page = () => import('./page.js');
const modify = () => can('appliance', 'Sys.Modify');

export default {
  nav: [{ after: '/nodes', path: '/pbs', label: 'Backup Server', icon: 'archive', visible: modify }],
  routes: { '/pbs/:id?': page },
  hosts: async () => (await page()).pbs,
  backupActions: () => (modify() ? [btn('Backup Server', { icon: 'database', href: '#/pbs' })] : []),
};

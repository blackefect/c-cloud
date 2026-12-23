// Proxmox Backup Server: what the plugin adds to the appliance

import { can } from '/assets/js/api.js';
import { btn, h } from '/assets/js/ui.js';

const page = () => import('./page.js');
const modify = () => can('appliance', 'Sys.Modify');

export default {
  nav: [{ after: '/nodes', path: '/pbs', label: 'Backup Server', icon: 'archive', visible: modify }],
  routes: { '/pbs': page },
  hosts(el) {
    const part = el.appendChild(h('div'));
    const load = async () => (await page()).renderPbs(part);
    return { load, actions: modify() ? [btn('PBS hinzufügen', { icon: 'archive', onClick: async () => (await page()).addPbs(load) })] : [] };
  },
  backupActions: () => (modify() ? [btn('Backup Server', { icon: 'database', href: '#/pbs' })] : []),
};

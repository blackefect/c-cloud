// IP overview: what the plugin adds to the appliance

import { can, cloud } from '/assets/js/api.js';
import { loadStyle } from '/assets/js/plugins.js';

const page = (name) => async () => {
  await loadStyle('/plugins/netmap/style.css');
  return { default: (await import('./page.js'))[name] };
};

export default {
  nav: [{ after: '/networks', path: '/netmap', label: 'IP-Übersicht', icon: 'map', visible: () => can('appliance', 'Sys.Audit') }],
  routes: { '/netmap/net/:key': page('netPage'), '/netmap/:tab?': page('overviewPage') },
  freeAddress: (ask) => cloud.get('/cloud/netmap/free', Object.fromEntries(Object.entries(ask).filter(([, v]) => v !== undefined && v !== ''))),
};

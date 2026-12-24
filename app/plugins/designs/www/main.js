// Designs: what the plugin adds to the appliance

import { can } from '/assets/js/api.js';

const page = (name) => async () => ({ default: (await import('./page.js'))[name] });

export default {
  nav: [{ after: '/plugins', path: '/designs', label: 'Designs', icon: 'palette', visible: () => can('appliance', 'Sys.Audit') }],
  routes: { '/designs': page('gallery'), '/designs/new': page('editor'), '/designs/:id/edit': page('editor') },
};

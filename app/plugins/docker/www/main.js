// Docker: what the plugin adds to the appliance

import { can } from '/assets/js/api.js';
import { loadStyle } from '/assets/js/plugins.js';

const page = (file, name) => async () => {
  await loadStyle('/plugins/docker/style.css');
  return { default: (await import(`./${file}.js`))[name] };
};

export default {
  nav: [{ after: '/instances', path: '/docker', label: 'Docker', icon: 'container', visible: () => can('appliance', 'Sys.Audit') }],
  routes: {
    '/docker/:id/stack/:name?': page('stack', 'stackPage'),
    '/docker/:id/container/:cid/:tab?': page('container', 'containerPage'),
    '/docker/:id/:tab?': page('page', 'dockerPage'),
    '/docker': page('containers', 'containersPage'),
  },
  hosts: async () => (await import('./connect.js')).docker,
};

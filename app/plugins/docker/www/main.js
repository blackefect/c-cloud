// Docker: what the plugin adds to the appliance

import { can, cloud } from '/assets/js/api.js';
import { btn, h } from '/assets/js/ui.js';
import { collect, loadStyle } from '/assets/js/plugins.js';

const page = (file, name) => async () => {
  await loadStyle('/plugins/docker/style.css');
  return { default: (await import(`./${file}.js`))[name] };
};

export default {
  nav: [{ after: '/instances', path: '/docker', label: 'Docker', icon: 'container', visible: () => can('appliance', 'Sys.Audit') }],
  routes: {
    '/docker/:id/stack/:name?': page('stack', 'stackPage'),
    '/docker/:id/container/:cid/:tab?': page('container', 'containerPage'),
    '/docker/:id?/:tab?': page('page', 'dockerPage'),
  },
  hosts(el) {
    const part = el.appendChild(h('div'));
    const load = async () => (await import('./connect.js')).hostsCard(part);
    const add = async () => { if (await (await import('./connect.js')).connect()) load(); };
    return { load, actions: can('appliance', 'Sys.Modify') ? [btn('Docker-Host hinzufügen', { icon: 'container', onClick: add })] : [] };
  },
  async networks() {
    if (!can('appliance', 'Sys.Audit')) return null;
    const { addresses } = await import('./model.js');
    return collect(await cloud.get('/cloud/docker'), async (e) => addresses(e, ...await Promise.all(['networks', 'containers/json'].map((path) => cloud.get(`/cloud/docker/${e.id}/api/${path}`)))));
  },
};

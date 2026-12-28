// Plugin store: functions that can be added to the appliance

import { h, mount, btn, card, pageHeader, badge, confirmAction, alertBox, errorBox, icon, loading } from '../ui.js';
import { cloud, can } from '../api.js';
import { extensions } from '../plugins.js';
import { fmtDate } from '../util.js';
import { updatePlugins } from './updates.js';

const url = (p) => `/cloud/plugins/${p.id}`;

/** The pages of the installed plugins are loaded with the console, so it starts again after a change. */
const restart = () => location.reload();

async function install(p) {
  await cloud.post(url(p));
  restart();
}

async function remove(p) {
  if (await confirmAction({
    title: `${p.name} entfernen?`, confirmText: 'Entfernen',
    message: 'Die Seiten und Funktionen des Plugins verschwinden aus der Appliance. Die angebundenen Geräte selbst bleiben unverändert.',
    checks: p.entries ? [{
      name: 'data', label: 'Auch gespeicherte Daten des Plugins löschen', checked: false,
      help: 'Ohne Haken bleiben sie auf der Appliance und stehen nach einer erneuten Installation wieder bereit.',
    }] : [],
  }, ({ data }) => cloud.del(url(p), { data: data ? 1 : undefined }))) restart();
}

function pluginCard(p, modify) {
  const home = p.active && extensions('nav').find((n) => n.plugin === p.id && (!n.visible || n.visible()));
  const state = p.error ? badge('Fehler', 'danger') : p.installed ? badge('Installiert', 'success') : p.available ? null : badge(`Benötigt Version ${p.requires}`, 'warning');
  return card({
    className: 'plugin',
    body: h('div', { class: 'flex-col gap-12' },
      h('div', { class: 'flex gap-12' }, h('span', { class: 'plugin-icon' }, icon(p.icon || 'package', 22)),
        h('div', { class: 'grow' }, h('div', { class: 'strong' }, p.name || p.id), h('div', { class: 'small muted' }, p.version ? `Version ${p.version}` : null, p.online ? ' · Online-Katalog' : null)),
        state),
      h('p', { class: 'plugin-text' }, p.description),
      p.error ? alertBox('danger', p.error) : null,
      p.installed ? h('div', { class: 'small muted' }, `Installiert ${fmtDate(p.installed.at)}${p.installed.by ? ` von ${p.installed.by}` : ' bei der Aktualisierung der Appliance'}`) : null,
      h('div', { class: 'flex flex-wrap plugin-actions' },
        home ? btn('Öffnen', { kind: 'primary', size: 'sm', icon: 'arrowRight', href: `#${home.path}` }) : null,
        modify && !p.installed ? btn('Installieren', { kind: 'primary', size: 'sm', icon: 'download', disabled: !p.available, onClick: () => install(p) }) : null,
        modify && p.installed && (p.update || p.error) && p.available ? btn(p.update ? `Auf ${p.update} aktualisieren` : 'Erneut laden', { size: 'sm', icon: 'refresh', onClick: () => install(p) }) : null,
        modify && p.installed ? btn('Entfernen', { size: 'sm', icon: 'trash', onClick: () => remove(p) }) : null)),
  });
}

export default async function pluginsPage(ctx) {
  ctx.setTitle('Plugins');
  const modify = can('appliance', 'Sys.Modify');
  const body = h('div', { class: 'flex-col gap-16' }, loading());
  const show = (store) => {
    const { plugins, checked } = store;
    const updates = plugins.filter((p) => p.installed && p.update).length;
    mount(actions,
      modify && updates ? btn(`Alle aktualisieren (${updates})`, { kind: 'primary', icon: 'download', onClick: () => updatePlugins() }) : null,
      modify && store.online ? btn('Nach Updates suchen', { icon: 'refresh', onClick: async () => show(await cloud.post('/cloud/plugins')) }) : null);
    mount(body,
      store.offer ? alertBox('info', h('span', null, `Version ${store.offer} der Appliance ist verfügbar und bringt die neuesten Plugins mit. `, h('a', { href: '#/appliance' }, 'Zur Aktualisierung'))) : null,
      h('div', { class: 'grid grid-3' }, plugins.map((p) => pluginCard(p, modify))),
      h('div', { class: 'small muted' }, 'Mitgelieferte Plugins lassen sich ohne Internetzugang installieren. ',
        store.online ? `„Nach Updates suchen“ lädt den Stand von GitHub, für Plugins und Appliance${checked ? `, zuletzt am ${fmtDate(checked, true)}` : ''}. Installierte Plugins ändern sich erst mit „Aktualisieren“.` : null));
  };
  const actions = h('div', { class: 'flex flex-wrap' });
  mount(ctx.el, pageHeader({ title: 'Plugins', icon: 'package', subtitle: 'Funktionen, die sich bei Bedarf nachladen lassen', actions }), body);
  const load = async () => {
    try { show(await cloud.get('/cloud/plugins', { all: 1 })); } catch (e) { mount(body, errorBox(e, load)); }
  };
  await load();
}

// Updates of the appliance and its plugins: card of the Appliance page, also used by the plugin store

import { h, mount, btn, card, badge, alertBox, icon, loading, openModal, confirmDialog, copyBtn, faint } from '../ui.js';
import { cloud } from '../api.js';
import { fmtDate, sleep } from '../util.js';

const url = (action) => `/cloud/updates/${action}`;
const RESTART_LIMIT = 5 * 60 * 1000;

/** Waits until the appliance runs again after a change of the version: its state then, {} if the session is over, null if it stays away. */
async function restarted(before) {
  for (const end = Date.now() + RESTART_LIMIT; Date.now() < end;) {
    await sleep(1500);
    try {
      const state = await cloud.get('/cloud/updates', null, { noAuthHandler: true });
      if (state.started !== before.started || state.version !== before.version) return state;
    } catch (e) {
      if (e.status === 401) return {};
    }
  }
  return null;
}

/** Runs `action` (software, back) and starts the console again with the other version. */
async function change(action, before, reload) {
  const text = h('div', null, loading('Die Version wird geprüft …'));
  const m = openModal({ title: 'Aktualisierung', icon: 'refresh', size: 'sm', dismissable: false, body: text });
  m.setBusy(true);
  const stop = (...content) => {
    mount(text, ...content);
    m.setBusy(false);
    m.setButtons([btn('Schließen', { kind: 'primary', onClick: () => { m.close(); reload(); } })]);
  };
  let target;
  try {
    target = (await cloud.post(url(action))).version;
  } catch (e) {
    stop(alertBox('danger', e.message, 'Nicht aktualisiert'));
    return;
  }
  mount(text, loading(`Version ${target} wird gestartet …`), h('p', { class: 'small muted' }, 'Die Seite lädt danach von selbst neu. Ihre Instanzen laufen weiter.'));
  const now = await restarted(before);
  if (!now) stop(alertBox('danger', 'Die Appliance meldet sich nicht. Das Container-Protokoll (docker logs pve-cloud) auf dem Docker-Host nennt den Grund.', 'Keine Antwort'));
  else if (now.version && now.version !== target) stop(alertBox('danger', `Version ${target} ist nicht gestartet. Version ${now.version} läuft wieder, Ihre Daten sind unverändert.`, 'Nicht aktualisiert'));
  else location.reload();
}

const list = (plugins) => plugins.map((p) => `${p.name} ${p.update}`).join(', ');

async function install(state, reload) {
  const plugins = state.plugins.filter((p) => p.update);
  if (await confirmDialog({
    title: `Auf Version ${state.offer} aktualisieren?`, confirmText: 'Jetzt aktualisieren',
    message: h('div', { class: 'flex-col gap-8' },
      h('p', null, `Die Appliance startet mit Version ${state.offer} neu und ist dabei kurz nicht erreichbar.`, plugins.length ? ` Mit aktualisiert: ${list(plugins)}.` : null),
      h('p', null, 'Ihre Instanzen laufen weiter, alle Einstellungen bleiben. Laufende Uploads und offene Konsolen werden unterbrochen.'),
      h('p', { class: 'small muted' }, 'Startet die neue Version nicht, läuft automatisch wieder die bisherige.')),
  })) await change('software', state, reload);
}

async function back(state, reload) {
  if (await confirmDialog({
    title: `Zurück zu Version ${state.previous}?`, confirmText: 'Zurückgehen',
    message: `Die Appliance startet mit Version ${state.previous} neu. Alle Einstellungen bleiben; was nur Version ${state.version} kennt, steht dann nicht mehr zur Verfügung.`,
  })) await change('back', state, reload);
}

/** Updates every plugin; the pages of the plugins are loaded with the console, so it starts again. */
export async function updatePlugins(reload) {
  const failed = Object.entries((await cloud.post(url('plugins'))).failed);
  if (!failed.length) { location.reload(); return; }
  const m = openModal({
    title: 'Nicht alle Plugins aktualisiert', icon: 'alert', body: h('div', { class: 'flex-col gap-8' }, failed.map(([name, message]) => alertBox('danger', message, name))),
    buttons: [btn('Schließen', { kind: 'primary', onClick: () => m.close() })], onClose: () => (reload ? reload() : location.reload()),
  });
}

/** Why a new version cannot be installed from here, with the command for the container host. */
function byHand(state) {
  const branch = state.source?.branch || 'main';
  const command = `curl -fsSL https://raw.githubusercontent.com/${state.source?.repo}/${branch}/deploy.sh | bash -s -- --update${branch === 'main' ? '' : ` --ref ${branch}`}`;
  return alertBox('info', h('div', { class: 'flex-col gap-8' },
    h('div', null, state.blocked === 'image' ? 'Diese Version braucht ein neues Container-Image. Führen Sie dafür einmalig auf dem Docker-Host als root aus:' : 'Diese Installation läuft nicht im mitgelieferten Container. Aktualisieren Sie sie dort, wo sie installiert ist, oder mit einem Docker-Host als root:'),
    state.source ? h('div', { class: 'flex gap-8' }, h('pre', { class: 'code-block grow' }, command), copyBtn(command)) : h('code', null, './deploy.sh --update')), `Version ${state.offer} ist verfügbar`);
}

export function updateCard(state, modify, reload) {
  const installable = state.offer && !state.blocked;
  const plugins = state.plugins.filter((p) => p.update);
  const count = plugins.length === 1 ? 'Ein Plugin-Update ist verfügbar' : `${plugins.length} Plugin-Updates sind verfügbar`;
  const [title, text, kind] = installable ? [`Version ${state.offer} ist verfügbar`, plugins.length ? 'Die Plugins werden mit aktualisiert.' : 'Die Aktualisierung dauert wenige Sekunden.', 'info']
    : plugins.length ? [count, 'Die Appliance läuft dabei weiter.', 'info']
      : state.checked ? [state.blocked ? 'Die Plugins sind aktuell' : 'Alles ist auf dem neuesten Stand', `Zuletzt gesucht am ${fmtDate(state.checked, true)}`, 'success']
        : ['Noch nicht nach Updates gesucht', state.online ? 'Gesucht wird nur, wenn Sie es hier auslösen.' : 'Der Online-Katalog ist abgeschaltet.', 'info'];
  const row = (ic, name, version, update) => h('tr', null, h('td', null, h('span', { class: 'flex gap-8' }, icon(ic, 16), name)), h('td', null, version || faint()),
    h('td', null, update ? badge(update, 'success') : faint(state.checked ? 'aktuell' : '–')));
  const { source, updated } = state;
  return card({
    title: 'Aktualisierung',
    subtitle: 'Appliance und Plugins',
    actions: modify && state.online ? [btn('Nach Updates suchen', { icon: 'refresh', size: 'sm', onClick: async () => { await cloud.post(url('check')); await reload(); } })] : null,
    body: h('div', { class: 'flex-col gap-16' },
      state.failed ? alertBox('danger', `Version ${state.failed.version} ist am ${fmtDate(state.failed.at, true)} nicht gestartet. Version ${state.version} läuft weiter. Ursachen stehen im Container-Protokoll (docker logs pve-cloud).`, 'Letzte Aktualisierung fehlgeschlagen') : null,
      h('div', { class: 'flex flex-wrap gap-12' },
        h('span', { class: ['plugin-icon', kind] }, icon(kind === 'success' ? 'checkCircle' : 'download', 22)),
        h('div', { style: { flex: '1 1 200px' } }, h('div', { class: 'strong' }, title), h('div', { class: 'small muted' }, text)),
        !modify ? null : installable ? btn('Jetzt aktualisieren', { kind: 'primary', icon: 'download', onClick: () => install(state, reload) })
          : plugins.length ? btn('Plugins aktualisieren', { kind: 'primary', icon: 'download', onClick: () => updatePlugins() }) : null),
      state.offer && state.blocked ? byHand(state) : null,
      h('div', { class: 'table-wrap' }, h('table', { class: 'table compact' },
        h('thead', null, h('tr', null, h('th', null, 'Komponente'), h('th', null, 'Installiert'), h('th', null, 'Verfügbar'))),
        h('tbody', null, row('cloud', 'Appliance', state.version, state.offer), state.plugins.map((p) => row('package', p.name, p.version, p.update))))),
      h('div', { class: 'flex flex-wrap gap-12 small muted' },
        updated && updated.from !== state.version ? h('span', null, `Zuletzt gewechselt von ${updated.from} am ${fmtDate(updated.at, true)} durch ${updated.by}`) : null,
        source ? h('a', { href: `https://github.com/${source.repo}/commits/${source.branch}`, target: '_blank', rel: 'noopener' }, 'Änderungen auf GitHub ansehen') : null,
        modify && state.previous ? btn(`Zurück zu ${state.previous}`, { size: 'sm', kind: 'ghost', icon: 'restart', onClick: () => back(state, reload) }) : null)),
  });
}

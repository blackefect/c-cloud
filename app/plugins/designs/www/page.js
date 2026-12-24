// Designs: gallery and editor

import { h, mount, btn, card, badge, moreMenu, pageHeader, createForm, confirmAction, errorBox, alertBox, toastOk, isDark, segmented } from '/assets/js/ui.js';
import { can, cloud, errorText } from '/assets/js/api.js';
import { appConfig, loadAppConfig } from '/assets/js/store.js';
import { applyDesign, ownDesign, previewDesign, setOwnDesign } from '/assets/js/design.js';
import { loadStyle } from '/assets/js/plugins.js';
import { CORNERS, DEFAULTS, FONTS, STANDARD, SUPPLIED, TINTS, generate } from './generate.js';

const style = () => loadStyle('/plugins/designs/style.css');
const modify = () => can('appliance', 'Sys.Modify');

/** Variables of the standard design as they stand in app.css; the page may be dressed differently. */
function standardVars(dark) {
  const sheet = [...document.styleSheets].find((s) => s.href && new URL(s.href).pathname === '/assets/app.css');
  const vars = {};
  for (const selector of [':root', ...(dark ? [':root[data-theme="dark"]'] : [])]) {
    for (const rule of [...(sheet?.cssRules || [])].filter((r) => r.selectorText === selector)) {
      for (const name of [...rule.style].filter((n) => n.startsWith('--'))) vars[name] = rule.style.getPropertyValue(name).trim();
    }
  }
  return vars;
}

/** Small picture of the console in a design. */
function picture(design, dark = isDark()) {
  const line = (width) => h('i', { class: 'dz-line', style: { width } });
  return h('div', { class: ['dz-picture', design.light['--radius'] && design.light['--radius'] !== '0px' && 'round'], style: { ...standardVars(dark), ...design.light, ...(dark ? design.dark : {}), colorScheme: dark ? 'dark' : 'light' }, 'aria-hidden': 'true' },
    h('div', { class: 'dz-top' }, h('span', { class: 'brand-mark' }), h('b', null, 'Cloud'), h('span', { class: 'dz-search' }), h('span', { class: 'dz-avatar' }, 'A')),
    h('div', { class: 'dz-side' }, ['Übersicht', 'Instanzen', 'Netzwerke'].map((t, i) => h('span', { class: i === 1 ? 'active' : null }, t))),
    h('div', { class: 'dz-main' },
      h('div', { class: 'dz-head' }, h('b', null, 'Instanzen'), h('span', { class: 'dz-btn' }, 'Erstellen')),
      h('div', { class: 'dz-card' },
        h('div', null, h('span', { class: 'dz-link' }, 'webserver'), badge('Läuft', 'success')), line('62%'),
        h('div', null, h('span', { class: 'dz-link' }, 'datenbank'), badge('v17', 'primary')), line('38%'))));
}

/* ------------------------------------------------------------------------
   Gallery
   ------------------------------------------------------------------------ */
export async function gallery(ctx) {
  ctx.setTitle('Designs');
  await style();
  const head = pageHeader({
    title: 'Designs', icon: 'palette', subtitle: 'Aussehen der Oberfläche. Hell und dunkel lassen sich bei jedem Design oben rechts umschalten.',
    actions: modify() ? [btn('Eigenes Design anlegen', { kind: 'primary', icon: 'plus', href: '#/designs/new' })] : null,
  });
  const body = h('div', { class: 'flex-col gap-16' });
  mount(ctx.el, head, body);

  async function load() {
    let store;
    try { store = await cloud.get('/cloud/designs'); } catch (e) { mount(body, errorBox(e, load)); return; }
    if (!ctx.alive) return;
    const all = [...SUPPLIED, ...store.designs];
    const own = ownDesign();
    const now = own?.id || store.default || STANDARD.id;

    /** Shows a design in this browser; null: the one for everybody. */
    const use = (design) => {
      setOwnDesign(design && { id: design.id, name: design.name, light: design.light, dark: design.dark });
      applyDesign(appConfig.design);
      load();
    };
    const useForAll = async (design) => {
      await cloud.put('/cloud/designs/default', { design: design && { id: design.id, name: design.name, spec: design.spec, light: design.light, dark: design.dark } });
      await loadAppConfig();
      use(null);
      toastOk('Vorgabe geändert', design ? `„${design.name}“ gilt jetzt für alle, auch auf der Anmeldeseite.` : 'Es gilt wieder das Standard-Design.');
    };
    const remove = async (design) => {
      if (!await confirmAction({ title: `Design „${design.name}“ löschen?`, message: store.default === design.id ? 'Es ist die Vorgabe für alle. Danach gilt wieder das Standard-Design.' : 'Das Design wird gelöscht.', done: 'Design gelöscht' },
        () => cloud.del(`/cloud/designs/${design.id}`))) return;
      await loadAppConfig();
      if (own?.id === design.id) setOwnDesign(null);
      applyDesign(appConfig.design);
      load();
    };

    const tile = (design) => {
      const custom = store.designs.includes(design);
      const menu = !modify() ? [] : [
        { label: 'Als Vorgabe für alle festlegen', icon: 'users', disabled: (store.default || STANDARD.id) === design.id, onClick: () => useForAll(design === STANDARD ? null : design) },
        custom ? { label: 'Bearbeiten', icon: 'edit', href: `#/designs/${design.id}/edit` } : null,
        design === STANDARD ? null : { label: 'Als Vorlage für ein eigenes', icon: 'copy', href: `#/designs/new?from=${design.id}` },
        ...(custom ? ['sep', { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(design) }] : []),
      ];
      return card({
        className: ['dz-tile', now === design.id && 'active'].filter(Boolean).join(' '), flush: true,
        body: [
          picture(design),
          h('div', { class: 'dz-foot' },
            h('div', { class: 'grow' }, h('div', { class: 'strong ellipsis' }, design.name), h('div', { class: 'small muted' }, design.text || 'Eigenes Design')),
            (store.default || STANDARD.id) === design.id ? badge('Vorgabe') : null,
            now === design.id ? badge('Aktiv', 'primary') : btn('Verwenden', { size: 'sm', onClick: () => use(design) }),
            menu.length ? moreMenu(menu) : null)],
      });
    };
    const section = (title, list) => [h('h2', { class: 'dz-title' }, title), h('div', { class: 'grid grid-3' }, list.map(tile))];
    const standard = all.find((d) => d.id === store.default) || STANDARD;
    mount(body,
      own ? alertBox('info', `„${own.name}“ gilt nur für diesen Browser. Vorgabe für alle ist „${standard.name}“.`, null, [btn('Vorgabe verwenden', { size: 'sm', onClick: () => use(null) })]) : null,
      store.designs.length ? section('Eigene Designs', store.designs) : null, section('Fertige Designs', SUPPLIED));
  }
  // the pictures show the light or dark variant that is currently selected
  const watch = new MutationObserver(load);
  watch.observe(document.documentElement, { attributeFilter: ['data-theme'] });
  ctx.onCleanup(() => watch.disconnect());
  await load();
}

/* ------------------------------------------------------------------------
   Editor
   ------------------------------------------------------------------------ */
export async function editor(ctx) {
  const id = ctx.params.id;
  await style();
  const { designs, default: standard } = await cloud.get('/cloud/designs');
  const stored = designs.find((d) => d.id === id);
  if (id && !stored) { ctx.openPage('/designs'); return; }
  const template = stored || [...SUPPLIED, ...designs].find((d) => d.id === ctx.query.get('from'));
  const title = stored ? `Design „${stored.name}“ bearbeiten` : 'Eigenes Design anlegen';
  ctx.setTitle(title);

  const pictures = h('div', { class: 'grid grid-2' });
  const form = createForm([
    { name: 'name', label: 'Name', required: true, placeholder: 'z. B. Firma Muster', pattern: /^.{1,40}$/, patternMsg: 'Höchstens 40 Zeichen' },
    { type: 'section', label: 'Farben' },
    { name: 'accent', label: 'Hauptfarbe', type: 'color', half: true, help: 'Schaltflächen, Links, Auswahl' },
    { name: 'topbar', label: 'Kopfzeile', type: 'color', half: true, help: 'Auch Hintergrund der Anmeldeseite' },
    { name: 'sidebar', label: 'Seitenleiste', type: 'segmented', options: [['light', 'Wie die Flächen'], ['topbar', 'Wie die Kopfzeile']] },
    { name: 'tint', label: 'Tönung der Flächen', type: 'color', half: true, help: 'Hintergrund, Karten und Linien' },
    { name: 'strength', label: 'Stärke der Tönung', type: 'segmented', options: TINTS },
    { name: 'contrast', label: 'Kontrast', type: 'segmented', options: [['normal', 'Normal'], ['high', 'Hoch']], help: 'Texte werden immer so weit angepasst, dass sie lesbar bleiben.' },
    { type: 'section', label: 'Form und Schrift' },
    { name: 'radius', label: 'Ecken', type: 'segmented', options: CORNERS },
    { name: 'font', label: 'Schrift', type: 'select', options: Object.entries(FONTS).map(([key, [label]]) => [key, label]), help: 'Es werden nur Schriften verwendet, die auf dem jeweiligen Gerät vorhanden sind.' },
  ], { ...DEFAULTS, ...template?.spec, name: stored?.name || '' }, { onChange: () => show() });

  const current = () => { const { name, ...spec } = form.getValues(); return generate({ id, name: name.trim(), spec }); };
  function show() {
    const design = current();
    previewDesign(design);
    mount(pictures, h('div', null, h('div', { class: 'small muted mb-8' }, 'Hell'), picture(design, false)), h('div', null, h('div', { class: 'small muted mb-8' }, 'Dunkel'), picture(design, true)));
  }
  const errors = h('div');
  const save = async () => {
    if (!form.validate()) return;
    const design = { ...current(), id: undefined };
    try {
      const saved = stored ? await cloud.put(`/cloud/designs/${id}`, design) : await cloud.post('/cloud/designs', design);
      setOwnDesign(stored && standard === id ? null : { id: saved.id, name: saved.name, light: saved.light, dark: saved.dark });
      await loadAppConfig();
      toastOk('Design gespeichert', stored && standard === id ? 'Es ist die Vorgabe für alle und damit überall geändert.' : 'Es ist in diesem Browser aktiv. In der Übersicht lässt es sich als Vorgabe für alle festlegen.');
      location.hash = '#/designs';
    } catch (e) { form.setErrors(e.errors); mount(errors, alertBox('danger', errorText(e))); }
  };
  ctx.onCleanup(() => applyDesign(appConfig.design));

  mount(ctx.el,
    pageHeader({
      title, icon: 'palette', crumbs: [['Designs', '#/designs'], [stored ? stored.name : 'Neu']], subtitle: 'Die ganze Oberfläche zeigt Änderungen sofort. Gespeichert wird erst mit „Speichern“.',
      actions: [btn('Abbrechen', { href: '#/designs' }), btn('Speichern', { kind: 'primary', icon: 'check', onClick: save })],
    }),
    h('div', { class: 'grid dz-editor' }, card({ title: 'Einstellungen', body: [errors, form.el] }),
      h('div', { class: 'flex-col gap-16' }, card({ title: 'Vorschau', body: pictures }), card({ title: 'Beispiele', body: samples() }))));
  show();
}

/** Typical elements to judge a design by. */
function samples() {
  return h('div', { class: 'flex-col gap-16' },
    h('div', { class: 'flex flex-wrap' }, btn('Hauptaktion', { kind: 'primary' }), btn('Weitere Aktion'), btn('Löschen', { kind: 'danger' }), segmented([['a', 'Liste'], ['b', 'Baum']], 'a', () => {})),
    h('div', { class: 'flex flex-wrap' }, badge('Neutral'), badge('Wichtig', 'primary'), badge('Aktiv', 'success'), badge('Hinweis', 'warning'), badge('Fehler', 'danger'), h('a', { href: location.hash }, 'Ein Link im Text')),
    h('input', { class: 'input', placeholder: 'Eingabefeld', 'aria-label': 'Beispiel' }),
    alertBox('info', 'So sieht ein Hinweis in diesem Design aus.', 'Hinweis'));
}

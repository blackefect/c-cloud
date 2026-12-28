// Docker: Compose stacks – files on the host, deployment, containers

import { h, mount, btn, menuButton, card, cell2, statusEl, createTable, createForm, confirmAction, alertBox, errorBox, segmented, pageHeader, toastOk } from '/assets/js/ui.js';
import { cloud } from '/assets/js/api.js';
import { enc } from '/assets/js/util.js';
import { apiOf, containerHref, containerIcon, findEntry, isRunning, markInventory, modify, runJob, stackHref, stateEl } from './client.js';
import { imageName, sinceText } from './model.js';

const run = (id, name, action, body, done) => runJob(id, cloud.post(`${apiOf(id)}/stacks/${enc(name)}/${action}`, body), { done, icon: 'layers' });

/** Items of the menu of a stack; `gone()` is called after its removal. */
export function stackMenu(id, s, reload, gone = reload) {
  const item = (action, label, icon, done, disabled) => ({ label, icon, disabled, onClick: () => run(id, s.name, action, {}, `Stack ${s.name} ${done}`).then(reload) });
  const running = s.containers.some(isRunning);
  return [
    item('start', 'Starten', 'play', 'gestartet', !s.containers.length || s.containers.every(isRunning)), item('stop', 'Stoppen', 'stop', 'gestoppt', !running), item('restart', 'Neu starten', 'restart', 'neu gestartet', !running), 'sep',
    { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(id, s, gone) },
  ];
}

const remove = (id, s, gone) => {
  let answer = null;
  return confirmAction({
    title: `Stack ${s.name} löschen?`, message: 'Alle Container und Netzwerke des Stacks werden entfernt.', typeToConfirm: s.name,
    checks: [
      { name: 'volumes', label: 'Auch die Volumes löschen', help: 'Die Daten des Stacks gehen endgültig verloren.' },
      s.dir === `/opt/stacks/${s.name}` ? { name: 'folder', label: `Auch den Ordner ${s.dir} auf dem Host löschen`, help: 'Mit Compose-Datei, .env und allem, was sonst darin liegt.' } : null,
    ].filter(Boolean),
  }, (a) => { answer = a; }).then(async (ok) => { if (ok && await run(id, s.name, 'remove', answer, `Stack ${s.name} gelöscht`)) await gone(); });
};

/** Text field for a file: the tab key indents, Ctrl+S deploys. */
function editor(text, { env, label, save, readOnly }) {
  const el = h('textarea', { class: ['input', 'mono', env && 'env'], spellcheck: 'false', 'aria-label': label, readOnly, value: text });
  el.addEventListener('keydown', (e) => {
    if (e.key === 's' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); save(); }
    if (e.key !== 'Tab' || e.shiftKey || e.ctrlKey || env) return;
    e.preventDefault();
    el.setRangeText('  ', el.selectionStart, el.selectionEnd, 'end');
    el.dispatchEvent(new Event('input'));
  });
  return el;
}

const TEMPLATE = `services:
  web:
    image: nginx:alpine
    restart: unless-stopped
    ports:
      - "8080:80"
`;

export async function stackPage(ctx) {
  markInventory();
  const { id } = ctx.params;
  const { entry } = await findEntry(ctx);
  if (!ctx.alive) return;
  if (!entry || !modify()) { ctx.openPage(entry ? `/docker/${id}/stacks` : '/docker'); return; }
  const name = ctx.params.name && decodeURIComponent(ctx.params.name);
  const crumbs = [['Hosts & Cluster', '#/connections'], [entry.name, `#/docker/${id}/stacks`], [name || 'Neuer Stack']];
  ctx.setTitle(name || 'Neuer Stack');
  if (!name) { newStack(ctx, id, crumbs); return; }

  const [head, body, containers, problem] = [h('div'), h('div', { class: 'mt-16' }), h('div'), h('div')];
  const list = createTable({
    footer: false, empty: 'Der Stack ist nicht gestartet.', defaultSort: { key: 'service', dir: 'asc' },
    columns: [
      { key: 'service', title: 'Dienst', sort: true, render: (c) => h('div', { class: 'cell-flex' }, containerIcon(), cell2(c.service || c.name, c.name, containerHref(id, c))) },
      { key: 'state', title: 'Status', render: (c) => h('div', null, stateEl(c), h('div', { class: 'cell-sub' }, sinceText(c.status))) }, { key: 'image', title: 'Image', render: (c) => imageName(c.image) },
      { key: 'x', className: 'col-actions', render: (c) => h('div', { class: 'row-actions' }, btn('Protokoll', { size: 'sm', href: containerHref(id, c, 'logs') }), btn('Konsole', { size: 'sm', href: containerHref(id, c, 'console') })) },
    ],
  });
  const show = (s) => {
    const running = s.containers.filter((c) => c.state === 'running').length;
    list.setRows(s.containers);
    mount(head, pageHeader({
      title: s.name, icon: 'layers', crumbs, subtitle: s.dir ? h('span', { class: 'mono small' }, s.dir) : null,
      status: s.containers.length ? statusEl(`${running} von ${s.containers.length} aktiv`, running === s.containers.length ? 'ok' : running ? 'warn' : '') : statusEl('Nicht gestartet', ''),
      actions: menuButton('Aktionen', stackMenu(id, s, refresh, () => { if (ctx.alive) ctx.openPage(`/docker/${id}/stacks`); })),
    }));
  };
  const refresh = async () => {
    const s = (await cloud.get(`${apiOf(id)}/stacks`)).find((x) => x.name === name);
    if (ctx.alive && s) show(s);
  };
  const load = async () => {
    try {
      const s = await cloud.get(`${apiOf(id)}/stacks/${enc(name)}`);
      if (!ctx.alive) return;
      mount(problem);
      show(s);
      mount(containers, card({ title: 'Container', body: list.el, flush: true }));
      mount(body, s.error ? alertBox('info', `${s.error}. Container starten, stoppen und löschen ist trotzdem möglich.`, 'Die Compose-Datei lässt sich hier nicht bearbeiten') : files(s));
    } catch (e) {
      if (ctx.alive) mount(problem, pageHeader({ title: name, crumbs }), errorBox(e, load));
    }
  };

  function files(s) {
    const edited = s.contents.map((f) => ({ ...f, now: f.text }));
    const box = h('div', { class: 'dk-editor' });
    const state = h('span', { class: 'faint small' });
    const changed = () => edited.some((f) => f.now !== f.text);
    const mark = () => { state.textContent = changed() ? 'Ungespeicherte Änderungen' : ''; };
    const open = (path) => {
      const f = edited.find((x) => x.path === path);
      const area = editor(f.now, { env: path.endsWith('/.env'), label: path, save: () => deploy.click() });
      area.addEventListener('input', () => { f.now = area.value; mark(); });
      mount(box, area);
    };
    const options = createForm([
      { name: 'pull', type: 'checkbox', label: 'Images neu laden', help: 'Holt die neueste Version aller Images und ersetzt Container, deren Image sich geändert hat.' },
      { name: 'build', type: 'checkbox', label: 'Images bauen', help: 'Für Dienste mit „build“ in der Compose-Datei.' },
    ]);
    const deploy = btn('Stack bereitstellen', { kind: 'primary', icon: 'play', onClick: async () => {
      const result = await run(id, s.name, 'deploy', { files: edited.map((f) => ({ path: f.path, text: f.now, rev: f.rev })), ...options.getValues() }, `Stack ${s.name} bereitgestellt`);
      if (!ctx.alive) return;
      if (result) await load();
      else {
        // the files may have been saved although the start failed
        const current = await cloud.get(`${apiOf(id)}/stacks/${enc(s.name)}`);
        for (const f of edited) { const c = current.contents.find((x) => x.path === f.path); if (c && c.text === f.now) Object.assign(f, c); }
        mark();
        await refresh();
      }
    } });
    ctx.onCleanup(() => { if (changed()) sessionStorage.setItem(draftKey(id, s.name), JSON.stringify(edited.map((f) => [f.path, f.now, f.rev]))); });
    const draft = JSON.parse(sessionStorage.getItem(draftKey(id, s.name)) || 'null');
    sessionStorage.removeItem(draftKey(id, s.name));
    for (const [path, now, rev] of draft || []) { const f = edited.find((x) => x.path === path && x.rev === rev); if (f) f.now = now; }
    if (changed()) toastOk('Entwurf wiederhergestellt', 'Die Änderungen sind noch nicht bereitgestellt.');
    const names = edited.map((f) => [f.path, f.path.startsWith(`${s.dir}/`) ? f.path.slice(s.dir.length + 1) : f.path]);
    open(names[0][0]);
    mark();
    return card({
      title: 'Dateien', actions: segmented(names, names[0][0], open, { size: 'sm' }), body: h('div', { class: 'flex-col gap-12' }, box, options.el),
      footer: h('div', { class: 'flex', style: { width: '100%', justifyContent: 'flex-end' } }, state, btn('Verwerfen', { onClick: () => { edited.forEach((f) => { f.now = f.text; }); load(); } }), deploy),
    });
  }
  mount(ctx.el, problem, head, containers, body);
  await load();
  ctx.poll(refresh, 6000);
}

const draftKey = (id, name) => `docker-draft-${id}-${name}`;

function newStack(ctx, id, crumbs) {
  let folder = '';
  const compose = editor(TEMPLATE, { label: 'compose.yaml', save: () => deploy.click() });
  const env = editor('', { env: true, label: '.env', save: () => deploy.click() });
  const problem = h('div');
  const form = createForm([
    { name: 'name', label: 'Name', required: true, half: true, placeholder: 'webseite', pattern: /^[a-z0-9][a-z0-9_-]{0,62}$/, patternMsg: 'Kleinbuchstaben, Ziffern, _ und -', onChange: (name, f) => { if (f.get('dir') === folder) { folder = name ? `/opt/stacks/${name}` : ''; f.set('dir', folder); } } },
    { name: 'dir', label: 'Ordner auf dem Host', required: true, half: true, placeholder: '/opt/stacks/webseite', pattern: /^\/[^/:]+[^:]*$/, patternMsg: 'Absoluter Pfad', help: 'Compose-Datei und .env werden dort gespeichert.' },
  ]);
  const deploy = btn('Stack bereitstellen', { kind: 'primary', icon: 'play', onClick: async () => {
    mount(problem);
    if (!form.validate()) return;
    const { name, dir } = form.getValues();
    const path = dir.replace(/\/+$/, '');
    try {
      const files = [{ path: `${path}/compose.yaml`, text: compose.value, rev: '' }, ...(env.value.trim() ? [{ path: `${path}/.env`, text: env.value, rev: '' }] : [])];
      const result = await run(id, name, 'deploy', { new: true, dir: path, files }, `Stack ${name} bereitgestellt`);
      if (!ctx.alive) return;
      if (result) { ctx.openPage(`/docker/${id}/stack/${enc(name)}`); return; }
      const saved = await cloud.get(`${apiOf(id)}/stacks/${enc(name)}`).catch(() => null);
      if (ctx.alive && saved?.contents.length) mount(problem, alertBox('warning', 'Der Stack wurde gespeichert, ließ sich aber nicht starten.', null, [btn('Stack öffnen', { size: 'sm', href: stackHref(id, name) })]));
    } catch (e) { form.setErrors(e.errors); mount(problem, errorBox(e)); }
  } });
  mount(ctx.el, pageHeader({ title: 'Stack erstellen', icon: 'layers', crumbs }), h('div', { class: 'flex-col gap-16' }, problem, card({
    body: h('div', { class: 'flex-col gap-16 dk-editor' }, form.el, h('div', null, h('div', { class: 'field-label' }, 'compose.yaml'), compose),
      h('div', null, h('div', { class: 'field-label' }, '.env ', h('span', { class: 'opt' }, '(optional)')), env)),
    footer: [btn('Abbrechen', { href: `#/docker/${id}/stacks` }), deploy],
  })));
}

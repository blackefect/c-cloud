// Docker: Compose stacks – files on the host, deployment, containers

import { h, mount, btn, menuButton, card, badge, statusEl, createForm, alertBox, errorBox, segmented, pageHeader, toastOk } from '/assets/js/ui.js';
import { cloud } from '/assets/js/api.js';
import { enc } from '/assets/js/util.js';
import { actStack, apiOf, findEntry, isRunning, modify, stackHref, stackJob, stackMenu, updateStack } from './client.js';
import { containerTable } from './containers.js';
import { stackState } from './model.js';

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
  const { id } = ctx.params;
  const { entry } = await findEntry(ctx);
  if (!ctx.alive) return;
  const name = ctx.params.name && decodeURIComponent(ctx.params.name);
  if (!entry || (!name && !modify())) { ctx.openPage('/docker'); return; }
  const crumbs = [['Docker', '#/docker'], [name || 'Neuer Stack']];
  ctx.setTitle(name || 'Neuer Stack');
  if (!name) { newStack(ctx, entry, crumbs); return; }

  const [head, problem, containers, body] = [h('div'), h('div'), h('div'), h('div')];
  const subtitle = (s) => ['Stack', h('span', { class: 'sep' }), h('a', { href: `#/docker/${id}` }, `Host ${entry.name}`), s?.dir ? [h('span', { class: 'sep' }), h('span', { class: 'mono small' }, s.dir)] : null];
  let started = false;
  const list = containerTable(ctx, [entry], { stack: name, onLoad([{ rows, outdated, error }]) {
    const s = rows.find((r) => r.isStack && r.name === name);
    mount(problem, error ? errorBox(error, reload) : s ? null : alertBox('warning', 'Auf diesem Host gibt es keinen Stack mit diesem Namen mehr.', null, [btn('Zur Liste', { size: 'sm', href: '#/docker' })]));
    problem.classList.toggle('mb-16', !!error || !s);
    containers.classList.toggle('hidden', !s);
    body.classList.toggle('hidden', !s);
    const update = s?.containers.some((c) => outdated.has(c.id));
    const running = s?.containers.some(isRunning);
    mount(head, pageHeader({
      title: name, icon: 'layers', crumbs, subtitle: subtitle(s), status: s ? [statusEl(...stackState(s)), update ? badge('Update verfügbar', 'info') : null] : null,
      actions: !s || error || !modify() ? null : [
        s.containers.length ? btn('Stack aktualisieren', { kind: update ? 'primary' : '', icon: 'download', title: 'Neueste Images aller Container laden und die Container damit ersetzen', onClick: () => updateStack(s, reload) }) : null,
        !s.containers.length ? null : running ? btn('Stoppen', { icon: 'stop', onClick: () => actStack(s, 'stop', reload) }) : btn('Starten', { icon: 'play', onClick: () => actStack(s, 'start', reload) }),
        menuButton('Aktionen', () => stackMenu(s, reload, () => { if (ctx.alive) ctx.openPage('/docker'); }, { open: true })),
      ],
    }));
    if (s && !started && modify()) { started = true; loadFiles(); }
  } });
  const reload = () => list.load(id);
  async function loadFiles() {
    try {
      const s = await cloud.get(`${apiOf(id)}/stacks/${enc(name)}`);
      if (ctx.alive) mount(body, s.error ? alertBox('info', `${s.error}. Aktualisieren, starten, stoppen und löschen ist trotzdem möglich.`, 'Die Compose-Datei lässt sich hier nicht bearbeiten') : files(s));
    } catch (e) {
      if (ctx.alive) mount(body, errorBox(e, loadFiles));
    }
  }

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
      const result = await stackJob(id, s.name, 'deploy', { files: edited.map((f) => ({ path: f.path, text: f.now, rev: f.rev })), ...options.getValues() }, `Stack ${s.name} bereitgestellt`);
      if (!ctx.alive) return;
      if (result) await Promise.all([loadFiles(), reload()]);
      else {
        // the files may have been saved although the start failed
        const current = await cloud.get(`${apiOf(id)}/stacks/${enc(s.name)}`);
        for (const f of edited) { const c = current.contents.find((x) => x.path === f.path); if (c && c.text === f.now) Object.assign(f, c); }
        mark();
        await reload();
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
      footer: h('div', { class: 'flex', style: { width: '100%', justifyContent: 'flex-end' } }, state, btn('Verwerfen', { onClick: () => { edited.forEach((f) => { f.now = f.text; }); return loadFiles(); } }), deploy),
    });
  }
  mount(containers, card({ title: 'Container', body: list.el, flush: true }));
  mount(ctx.el, head, problem, h('div', { class: 'flex-col gap-16' }, containers, body));
  ctx.poll(reload, 5000);
}

const draftKey = (id, name) => `docker-draft-${id}-${name}`;

function newStack(ctx, entry, crumbs) {
  const { id } = entry;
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
      const result = await stackJob(id, name, 'deploy', { new: true, dir: path, files }, `Stack ${name} bereitgestellt`);
      if (!ctx.alive) return;
      if (result) { ctx.openPage(`/docker/${id}/stack/${enc(name)}`); return; }
      const saved = await cloud.get(`${apiOf(id)}/stacks/${enc(name)}`).catch(() => null);
      if (ctx.alive && saved?.contents.length) mount(problem, alertBox('warning', 'Der Stack wurde gespeichert, ließ sich aber nicht starten.', null, [btn('Stack öffnen', { size: 'sm', href: stackHref(id, name) })]));
    } catch (e) { form.setErrors(e.errors); mount(problem, errorBox(e)); }
  } });
  mount(ctx.el, pageHeader({ title: 'Stack erstellen', icon: 'layers', crumbs, subtitle: h('a', { href: `#/docker/${id}` }, `Host ${entry.name}`) }), h('div', { class: 'flex-col gap-16' }, problem, card({
    body: h('div', { class: 'flex-col gap-16 dk-editor' }, form.el, h('div', null, h('div', { class: 'field-label' }, 'compose.yaml'), compose),
      h('div', null, h('div', { class: 'field-label' }, '.env ', h('span', { class: 'opt' }, '(optional)')), env)),
    footer: [btn('Abbrechen', { href: '#/docker' }), deploy],
  })));
}

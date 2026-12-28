// Docker: API of a host, long-running jobs, actions of containers

import { h, mount, btn, alertBox, confirmAction, formDialog, icon, meter, openModal, statusEl, toast, toastError, toastOk } from '/assets/js/ui.js';
import { can, cloud } from '/assets/js/api.js';
import { enc, groupBy, sleep, sumBy } from '/assets/js/util.js';
import { portUrl, stateOf } from './model.js';

export const modify = () => can('appliance', 'Sys.Modify');
export const apiOf = (id) => `/cloud/docker/${id}`;
export const containerHref = (id, c, tab) => `#/docker/${id}/container/${enc(c.name)}${tab ? `/${tab}` : ''}`;
/** Page of a stack, without a name the one that creates a stack. */
export const stackHref = (id, name) => `#/docker/${id}/stack${name ? `/${enc(name)}` : ''}`;

/** The API of Docker; `path` like "containers/json". */
export const engine = (id) => {
  const url = (path, query) => `${apiOf(id)}/api/${path}${query ? `?${new URLSearchParams(query)}` : ''}`;
  return {
    get: (path, query) => cloud.get(url(path, query)),
    post: (path, body, query) => cloud.post(url(path, query), body),
    del: (path, query) => cloud.del(url(path, query)),
  };
};

export const stateEl = (c) => statusEl(...stateOf(c.state, c.status), c.state === 'restarting');

/** The pages of a host belong to „Hosts & Cluster“, the entry „Docker“ of the menu to the containers. Holds until the next page. */
export function markInventory() {
  for (const a of document.querySelectorAll('.nav-item')) {
    const active = a.dataset.path === '/connections';
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
}

/** Selected host and the others; without one the page shows how to add it. */
export async function findEntry(ctx) {
  const entries = await cloud.get('/cloud/docker');
  return { entries, entry: entries.find((e) => e.id === ctx.params.id) };
}

/**
 * Shows the progress of jobs the appliance has started and waits for their end: [{ id, name, start }] with one per host,
 * `start` being the request that starts it. Resolves to their results, null for one that failed. The window may be closed, the jobs go on.
 */
async function runJobs(list, { title, icon: ic = 'container' } = {}) {
  const several = list.length > 1;
  const failed = (e, job = { log: '' }) => ({ ...job, state: 'error', error: e.message });
  const jobs = await Promise.all(list.map(({ start }) => (several ? start.catch((e) => failed(e)) : start)));
  title ||= jobs[0].title;
  const [head, output] = [h('div', { class: 'flex-col gap-8' }), h('pre', { class: 'log dk-job' })];
  const m = openModal({ title, icon: ic, size: 'lg', dismissable: false, body: h('div', { class: 'flex-col gap-12' }, head, output) });
  const line = (job, i) => {
    const name = several ? list[i].name : '';
    if (job.state === 'error') return alertBox('danger', job.error, name ? `${name}: fehlgeschlagen` : 'Fehlgeschlagen');
    const text = [name, job.state === 'running' ? job.step || 'Wird vorbereitet …' : 'Fertig'].filter(Boolean).join(': ');
    return h('div', { class: 'dk-step' }, job.state === 'running' ? h('span', { class: 'spinner' }) : icon('check', 16), h('strong', null, text), (job.progress ?? null) === null ? null : meter({ frac: job.progress, size: 'sm' }));
  };
  const show = () => {
    if (m.closed) return;
    mount(head, jobs.map(line));
    const atEnd = output.scrollTop + output.clientHeight >= output.scrollHeight - 30;
    const log = jobs.map((job, i) => (several ? `── ${list[i].name} ──\n${job.log}\n` : job.log)).join('\n');
    if (output.textContent !== log) output.textContent = log;
    if (atEnd) output.scrollTop = output.scrollHeight;
    m.setButtons(btn(jobs.some((job) => job.state === 'running') ? 'Im Hintergrund weiterlaufen lassen' : 'Schließen', { onClick: () => m.close() }));
  };
  show();
  await Promise.all(list.map(async ({ id }, i) => {
    while (jobs[i].state === 'running') {
      await sleep(700);
      try { jobs[i] = await cloud.get(`${apiOf(id)}/jobs/${jobs[i].id}`); } catch (e) { if (e.status !== 0) jobs[i] = failed(e, jobs[i]); }
      show();
    }
  }));
  const errors = jobs.filter((job) => job.state === 'error');
  if (!errors.length) m.close();
  else if (m.closed) errors.forEach((job) => toast({ kind: 'error', title: `${title}: fehlgeschlagen`, text: job.error }));
  return jobs.map((job) => (job.state === 'error' ? null : job.result ?? {}));
}

/** The same for a single job; `done`: message after success, or a function that makes it from the result. */
export async function runJob(id, start, { done, ...opts } = {}) {
  const [result] = await runJobs([{ id, start }], opts);
  if (result && done) toastOk(typeof done === 'function' ? done(result) : done);
  return result;
}

/* ------------------------------------------------------------------------
   Containers: rows of containerRows(), `c.host` is the entry of their host
   ------------------------------------------------------------------------ */
const ACTIONS = {
  start: ['Starten', 'play', 'gestartet'], stop: ['Stoppen', 'stop', 'gestoppt'], restart: ['Neu starten', 'restart', 'neu gestartet'],
  pause: ['Pausieren', 'pause', 'pausiert'], unpause: ['Fortsetzen', 'play', 'fortgesetzt'], kill: ['Sofort beenden', 'bolt', 'beendet'],
};
export const isRunning = (c) => ['running', 'restarting', 'paused'].includes(c.state);

/** Runs an action for one or several containers and reports the result. */
export async function act(containers, action, reload) {
  const list = [containers].flat();
  const results = await Promise.allSettled(list.map((c) => engine(c.host.id).post(`containers/${c.id}/${action}`)));
  const failed = results.filter((r) => r.status === 'rejected');
  failed.forEach((r) => toastError(r.reason));
  if (failed.length < list.length) toastOk(list.length === 1 ? `${list[0].name} ${ACTIONS[action][2]}` : `${list.length - failed.length} Container ${ACTIONS[action][2]}`);
  await reload();
}

export const removeContainers = (list, reload) => confirmAction({
  title: list.length === 1 ? `Container ${list[0].name} löschen?` : `${list.length} Container löschen?`,
  message: `${list.length === 1 ? '' : `${list.map((c) => c.name).join(', ')}\n\n`}Alles, was nur im Container gespeichert ist, geht verloren. Benannte Volumes und Ordner des Hosts bleiben erhalten.`,
  checks: [{ name: 'volumes', label: 'Auch anonyme Volumes löschen', help: 'Volumes ohne Namen, die Docker für diesen Container angelegt hat.' }],
}, async ({ volumes }) => {
  const results = await Promise.allSettled(list.map((c) => engine(c.host.id).del(`containers/${c.id}`, { force: 1, v: volumes ? 1 : 0 })));
  results.filter((r) => r.status === 'rejected').forEach((r) => toastError(r.reason));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  if (ok) toastOk(ok === 1 ? 'Container gelöscht' : `${ok} Container gelöscht`);
  await reload(ok === list.length);
  return ok > 0;
});

/** Containers with a newer image: { outdated: [ids], failed: [images], names: { id: image } }. `fresh` asks the registries again. */
export const findUpdates = (id, fresh) => cloud.get(`${apiOf(id)}/updates`, fresh ? { fresh: 1 } : undefined);

/**
 * Loads the newest images of containers and replaces the containers right away; those that are up to date stay as they are.
 * The appliance treats containers of the same stack as one: first all images, then one container after the other.
 */
export async function updateContainers(containers, reload, name) {
  const list = [containers].flat();
  const verb = name || list.length === 1 ? 'ist' : 'sind';
  name ||= list.length === 1 ? list[0].name : `${list.length} Container`;
  const results = (await runJobs([...groupBy(list, (c) => c.host.id)].map(([id, rows]) => ({
    id, name: rows[0].host.name, start: cloud.post(`${apiOf(id)}/update`, { containers: rows.map((c) => c.id) }),
  })), { title: `${name} aktualisieren`, icon: 'download' })).filter(Boolean);
  const [updated, unchanged] = ['updated', 'unchanged'].map((key) => sumBy(results, (r) => r[key].length));
  const skipped = results.flatMap((r) => r.skipped);
  if (results.length) {
    const text = [`${updated} Container aktualisiert`, unchanged && `${unchanged} bereits aktuell`].filter(Boolean).join(', ');
    toastOk(!updated ? `${name} ${verb} bereits aktuell` : list.length === 1 ? `${name} aktualisiert` : verb === 'ist' ? `${name}: ${text}` : text,
      skipped.length ? `Übersprungen, weil es dafür keine neuere Version geben kann: ${skipped.join(', ')}` : undefined);
  }
  await reload();
}

/** Builds the container again with the same settings, on request with the newest image. */
const recreate = (c, reload) => formDialog({
  title: `${c.name} neu erstellen`, icon: 'refresh', submitText: 'Neu erstellen', values: { pull: true },
  intro: 'Der Container wird durch einen neuen mit denselben Einstellungen, Volumes und Netzwerken ersetzt. Schlägt das fehl, läuft der alte weiter.',
  fields: [
    { name: 'pull', type: 'checkbox', label: 'Neueste Version des Images laden', help: 'Ist das Image schon aktuell, bleibt der Container, wie er ist.' },
    c.stack ? { type: 'info', content: `Der Container gehört zum Stack „${c.stack}“. Alle seine Container zusammen bringt „Stack aktualisieren“ auf den neuesten Stand.` } : null,
  ],
}).then(async (v) => {
  if (!v) return;
  const result = await runJob(c.host.id, cloud.post(`${apiOf(c.host.id)}/recreate/${c.id}`, { pull: v.pull }), { done: (r) => (r.unchanged ? 'Das Image ist bereits aktuell' : `${c.name} neu erstellt`) });
  if (result) await reload();
});

const rename = (c, reload) => formDialog({
  title: `${c.name} umbenennen`, icon: 'edit', done: 'Container umbenannt', fields: [{ name: 'name', label: 'Name', required: true, value: c.name, pattern: /^[a-zA-Z0-9][\w.-]*$/, patternMsg: 'Buchstaben, Ziffern, _ . -' }],
  onSubmit: async (v) => { await engine(c.host.id).post(`containers/${c.id}/rename`, {}, { name: v.name }); return v; },
}).then((v) => v && reload(v.name));

/** Items of the menu of a container; `reload(name)` is called after a change, `gone()` after its removal. */
export function containerMenu(c, reload, gone = reload) {
  const go = (tab) => () => { location.hash = containerHref(c.host.id, c, tab); };
  const item = (action, disabled) => ({ label: ACTIONS[action][0], icon: ACTIONS[action][1], disabled, onClick: () => act(c, action, () => reload()) });
  const form = async (copy) => (await import('./container.js')).containerDialog(c.host, { source: c, copy, done: reload });
  if (!modify()) return [{ label: 'Details', icon: 'info', onClick: go() }];
  return [
    isRunning(c) ? null : item('start'), isRunning(c) ? item('stop') : null, item('restart', !isRunning(c)),
    c.state === 'paused' ? item('unpause') : item('pause', c.state !== 'running'), item('kill', !isRunning(c)), 'sep',
    { label: 'Protokoll', icon: 'list', onClick: go('logs') }, { label: 'Konsole', icon: 'terminal', disabled: c.state !== 'running', onClick: go('console') }, 'sep',
    { label: 'Aktualisieren', icon: 'download', onClick: () => updateContainers(c, () => reload()) }, { label: 'Bearbeiten', icon: 'edit', onClick: () => form(false) }, { label: 'Neu erstellen …', icon: 'refresh', onClick: () => recreate(c, () => reload()) },
    { label: 'Umbenennen', icon: 'tag', onClick: () => rename(c, reload) }, { label: 'Duplizieren', icon: 'copy', onClick: () => form(true) }, 'sep',
    { label: 'Löschen', icon: 'trash', danger: true, onClick: () => removeContainers([c], gone) },
  ];
}

/* ------------------------------------------------------------------------
   Stacks: rows of treeRows() with `host` and `containers`
   ------------------------------------------------------------------------ */
/** Runs an action of the appliance for a stack; `done` is the message after success. */
export const stackJob = (id, name, action, body, done) => runJob(id, cloud.post(`${apiOf(id)}/stacks/${enc(name)}/${action}`, body), { done, icon: 'layers' });

export const actStack = async (s, action, reload) => { await stackJob(s.host.id, s.name, action, {}, `Stack ${s.name} ${ACTIONS[action][2]}`); await reload(); };

/** Brings all containers of a stack to the newest version of their images. */
export const updateStack = (s, reload) => updateContainers(s.containers, reload, `Stack ${s.name}`);

function removeStack(s, gone) {
  let answer = null;
  return confirmAction({
    title: `Stack ${s.name} löschen?`, message: 'Alle Container und Netzwerke des Stacks werden entfernt.', typeToConfirm: s.name,
    checks: [
      { name: 'volumes', label: 'Auch die Volumes löschen', help: 'Die Daten des Stacks gehen endgültig verloren.' },
      s.dir === `/opt/stacks/${s.name}` ? { name: 'folder', label: `Auch den Ordner ${s.dir} auf dem Host löschen`, help: 'Mit Compose-Datei, .env und allem, was sonst darin liegt.' } : null,
    ].filter(Boolean),
  }, (a) => { answer = a; }).then(async (ok) => { if (ok && await stackJob(s.host.id, s.name, 'remove', answer, `Stack ${s.name} gelöscht`)) await gone(); });
}

/** Items of the menu of a stack; `gone()` is called after its removal, `open` leaves out the link to its page. */
export function stackMenu(s, reload, gone = reload, { open } = {}) {
  const item = (action, disabled) => ({ label: ACTIONS[action][0], icon: ACTIONS[action][1], disabled, onClick: () => actStack(s, action, reload) });
  const running = s.containers.some(isRunning);
  const page = open ? null : { label: 'Stack öffnen', icon: 'layers', onClick: () => { location.hash = stackHref(s.host.id, s.name); } };
  if (!modify()) return [page];
  return [
    page, { label: 'Stack aktualisieren', icon: 'download', disabled: !s.containers.length, onClick: () => updateStack(s, reload) }, 'sep',
    item('start', !s.containers.length || s.containers.every(isRunning)), item('stop', !running), item('restart', !running), 'sep',
    { label: 'Stack löschen', icon: 'trash', danger: true, onClick: () => removeStack(s, gone) },
  ];
}

export const stackIcon = () => h('span', { class: 'cell-icon vm' }, icon('layers', 16));
export const containerIcon = () => h('span', { class: 'cell-icon' }, icon('container', 16));

/** Published port as a link that opens it in the browser. */
export function portLink(entry, p) {
  const text = `${p.ip ? `${p.ip}:` : ''}${p.public}→${p.private}${p.type === 'tcp' ? '' : `/${p.type}`}`;
  return p.type === 'tcp' && !p.local ? h('a', { href: portUrl(entry.host, p), target: '_blank', rel: 'noopener', title: `Port ${p.private} im Container, im Browser öffnen` }, text) : h('span', null, text);
}

// Docker: API of a host, long-running jobs, actions of containers

import { h, mount, btn, alertBox, confirmAction, formDialog, icon, meter, openModal, statusEl, toast, toastError, toastOk } from '/assets/js/ui.js';
import { can, cloud } from '/assets/js/api.js';
import { enc, sleep } from '/assets/js/util.js';
import { portUrl, stateOf } from './model.js';

export const modify = () => can('appliance', 'Sys.Modify');
export const apiOf = (id) => `/cloud/docker/${id}`;
export const containerHref = (id, c, tab) => `#/docker/${id}/container/${enc(c.name)}${tab ? `/${tab}` : ''}`;
export const stackHref = (id, name) => `#/docker/${id}/stack/${enc(name)}`;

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

/** Selected host and the others; without one the page shows how to add it. */
export async function findEntry(ctx) {
  const entries = await cloud.get('/cloud/docker');
  return { entries, entry: entries.find((e) => e.id === ctx.params.id) };
}

/**
 * Shows the progress of a job the appliance has started and waits for its end. Resolves to its result, null if it
 * failed. The window may be closed, the job goes on.
 */
export async function runJob(id, start, { done, title, icon: ic = 'container' } = {}) {
  let job = await start;
  title ||= job.title;
  const [head, output] = [h('div'), h('pre', { class: 'log dk-job' })];
  const m = openModal({ title, icon: ic, size: 'lg', dismissable: false, body: h('div', { class: 'flex-col gap-12' }, head, output) });
  const show = () => {
    if (m.closed) return;
    mount(head, job.state === 'error' ? alertBox('danger', job.error, 'Fehlgeschlagen')
      : h('div', { class: 'dk-step' }, h('span', { class: 'spinner' }), h('strong', null, job.step || 'Wird vorbereitet …'), job.progress === null ? null : meter({ frac: job.progress, size: 'sm' })));
    const atEnd = output.scrollTop + output.clientHeight >= output.scrollHeight - 30;
    if (output.textContent !== job.log) output.textContent = job.log;
    if (atEnd) output.scrollTop = output.scrollHeight;
    m.setButtons(btn(job.state === 'running' ? 'Im Hintergrund weiterlaufen lassen' : 'Schließen', { onClick: () => m.close() }));
  };
  show();
  while (job.state === 'running') {
    await sleep(700);
    try { job = await cloud.get(`${apiOf(id)}/jobs/${job.id}`); } catch (e) {
      if (e.status === 0) continue;
      m.close();
      throw e;
    }
    show();
  }
  if (job.state === 'error') {
    if (m.closed) toast({ kind: 'error', title: `${title}: fehlgeschlagen`, text: job.error });
    return null;
  }
  m.close();
  if (done) toastOk(typeof done === 'function' ? done(job.result) : done);
  return job.result ?? {};
}

/* ------------------------------------------------------------------------
   Containers
   ------------------------------------------------------------------------ */
const ACTIONS = {
  start: ['Starten', 'play', 'gestartet'], stop: ['Stoppen', 'stop', 'gestoppt'], restart: ['Neu starten', 'restart', 'neu gestartet'],
  pause: ['Pausieren', 'pause', 'pausiert'], unpause: ['Fortsetzen', 'play', 'fortgesetzt'], kill: ['Sofort beenden', 'bolt', 'beendet'],
};
export const isRunning = (c) => ['running', 'restarting', 'paused'].includes(c.state);

/** Runs an action for one or several containers and reports the result. */
export async function act(id, containers, action, reload) {
  const list = [containers].flat();
  const results = await Promise.allSettled(list.map((c) => engine(id).post(`containers/${c.id}/${action}`)));
  const failed = results.filter((r) => r.status === 'rejected');
  failed.forEach((r) => toastError(r.reason));
  if (failed.length < list.length) toastOk(list.length === 1 ? `${list[0].name} ${ACTIONS[action][2]}` : `${list.length - failed.length} Container ${ACTIONS[action][2]}`);
  await reload();
}

export const removeContainers = (id, list, reload) => confirmAction({
  title: list.length === 1 ? `Container ${list[0].name} löschen?` : `${list.length} Container löschen?`,
  message: 'Alles, was nur im Container gespeichert ist, geht verloren. Benannte Volumes und Ordner des Hosts bleiben erhalten.',
  checks: [{ name: 'volumes', label: 'Auch anonyme Volumes löschen', help: 'Volumes ohne Namen, die Docker für diesen Container angelegt hat.' }],
}, async ({ volumes }) => {
  const results = await Promise.allSettled(list.map((c) => engine(id).del(`containers/${c.id}`, { force: 1, v: volumes ? 1 : 0 })));
  results.filter((r) => r.status === 'rejected').forEach((r) => toastError(r.reason));
  const ok = results.filter((r) => r.status === 'fulfilled').length;
  if (ok) toastOk(ok === 1 ? 'Container gelöscht' : `${ok} Container gelöscht`);
  await reload(ok === list.length);
  return ok > 0;
});

/** Containers with a newer image: { outdated: [ids], failed: [images], names: { id: image } }. `fresh` asks the registries again. */
export const findUpdates = (id, fresh) => cloud.get(`${apiOf(id)}/updates`, fresh ? { fresh: 1 } : undefined);

/** Loads the newest images of containers and replaces the containers right away; those that are up to date stay as they are. */
export async function updateContainers(id, containers, reload) {
  const list = [containers].flat();
  const name = list.length === 1 ? list[0].name : `${list.length} Container`;
  await runJob(id, cloud.post(`${apiOf(id)}/update`, { containers: list.map((c) => c.id) }), {
    title: `${name} aktualisieren`, icon: 'download',
    done: ({ updated, unchanged }) => (list.length === 1 ? `${name} ${updated.length ? 'aktualisiert' : 'ist bereits aktuell'}` : [updated.length && `${updated.length} Container aktualisiert`, unchanged.length && `${unchanged.length} bereits aktuell`].filter(Boolean).join(', ')),
  });
  await reload();
}

/** Builds the container again with the same settings, on request with the newest image. */
const recreate = (id, c, reload) => formDialog({
  title: `${c.name} neu erstellen`, icon: 'refresh', submitText: 'Neu erstellen', values: { pull: true },
  intro: 'Der Container wird durch einen neuen mit denselben Einstellungen, Volumes und Netzwerken ersetzt. Schlägt das fehl, läuft der alte weiter.',
  fields: [
    { name: 'pull', type: 'checkbox', label: 'Neueste Version des Images laden', help: 'Ist das Image schon aktuell, bleibt der Container, wie er ist.' },
    c.stack ? { type: 'info', content: `Der Container gehört zum Stack „${c.stack}“. Alle seine Images aktualisiert „Stack bereitstellen“ mit der Option „Images neu laden“.` } : null,
  ],
}).then(async (v) => {
  if (!v) return;
  const result = await runJob(id, cloud.post(`${apiOf(id)}/recreate/${c.id}`, { pull: v.pull }), { done: (r) => (r.unchanged ? 'Das Image ist bereits aktuell' : `${c.name} neu erstellt`) });
  if (result) await reload();
});

const rename = (id, c, reload) => formDialog({
  title: `${c.name} umbenennen`, icon: 'edit', done: 'Container umbenannt', fields: [{ name: 'name', label: 'Name', required: true, value: c.name, pattern: /^[a-zA-Z0-9][\w.-]*$/, patternMsg: 'Buchstaben, Ziffern, _ . -' }],
  onSubmit: async (v) => { await engine(id).post(`containers/${c.id}/rename`, {}, { name: v.name }); return v; },
}).then((v) => v && reload(v.name));

/** Items of the menu of a container; `reload(name)` is called after a change, `gone()` after its removal. */
export function containerMenu(id, c, reload, gone = reload) {
  const go = (tab) => () => { location.hash = containerHref(id, c, tab); };
  const item = (action, disabled) => ({ label: ACTIONS[action][0], icon: ACTIONS[action][1], disabled, onClick: () => act(id, c, action, () => reload()) });
  const form = async (copy) => (await import('./container.js')).containerDialog(id, { source: c, copy, done: reload });
  if (!modify()) return [{ label: 'Details', icon: 'info', onClick: go() }];
  return [
    isRunning(c) ? null : item('start'), isRunning(c) ? item('stop') : null, item('restart', !isRunning(c)),
    c.state === 'paused' ? item('unpause') : item('pause', c.state !== 'running'), item('kill', !isRunning(c)), 'sep',
    { label: 'Protokoll', icon: 'list', onClick: go('logs') }, { label: 'Konsole', icon: 'terminal', disabled: c.state !== 'running', onClick: go('console') }, 'sep',
    { label: 'Aktualisieren', icon: 'download', onClick: () => updateContainers(id, c, () => reload()) }, { label: 'Bearbeiten', icon: 'edit', onClick: () => form(false) }, { label: 'Neu erstellen …', icon: 'refresh', onClick: () => recreate(id, c, () => reload()) },
    { label: 'Umbenennen', icon: 'tag', onClick: () => rename(id, c, reload) }, { label: 'Duplizieren', icon: 'copy', onClick: () => form(true) }, 'sep',
    { label: 'Löschen', icon: 'trash', danger: true, onClick: () => removeContainers(id, [c], gone) },
  ];
}

export const containerIcon = () => h('span', { class: 'cell-icon' }, icon('container', 16));

/** Published port as a link that opens it in the browser. */
export function portLink(entry, p) {
  const text = `${p.ip ? `${p.ip}:` : ''}${p.public}→${p.private}${p.type === 'tcp' ? '' : `/${p.type}`}`;
  return p.type === 'tcp' && !p.local ? h('a', { href: portUrl(entry.host, p), target: '_blank', rel: 'noopener', title: `Port ${p.private} im Container, im Browser öffnen` }, text) : h('span', null, text);
}

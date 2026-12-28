// Docker: stacks and containers of one host or of all hosts in one table; page with those of all hosts

import {
  h, mount, btn, iconBtn, menuButton, moreMenu, refreshBtn, card, cell2, faint, badge, statusEl, alertBox, emptyState, createTable, confirmAction, copyInline, pageHeader, toastError, toastOk,
} from '/assets/js/ui.js';
import { cloud } from '/assets/js/api.js';
import { fmtBytes, fmtPct, sumBy, uniq } from '/assets/js/util.js';
import {
  act, actStack, apiOf, containerHref, containerIcon, containerMenu, engine, findUpdates, isRunning, modify, portLink, removeContainers, stackHref, stackIcon, stackMenu, stateEl, updateContainers, updateStack,
} from './client.js';
import { docker } from './connect.js';
import { containerDialog } from './container.js';
import { containerRows, imageName, rates, shortId, sinceText, stackState, treeRows } from './model.js';

const OPEN = 'docker-open-stacks';
const saved = () => { try { return JSON.parse(localStorage.getItem(OPEN)) || []; } catch { return []; } };
const keyOf = (r) => `${r.host.id}/${r.id}`;
const top = (r) => r.parent || r;
/** Stacks among the rows stand for their containers. */
const containersOf = (rows) => uniq(rows.flatMap((r) => (r.isStack ? r.containers : [r])));

/**
 * Table with the containers of `hosts`; a stack is a row of its own that opens to show its containers. Every host is asked
 * on its own: one that does not answer does not hold up the others.
 *   all        page with all hosts: shows the host of a container and leaves out those of hosts that do not answer
 *   kind       'stacks': only stacks and their containers
 *   stack      name of a stack: only its containers, without a row for the stack
 *   toolbar    more elements for the toolbar
 *   onLoad     called after each answer with the hosts: [{ host, error, rows, outdated }]
 */
export function containerTable(ctx, hosts, { all, kind, stack, toolbar, onLoad } = {}) {
  const sources = new Map(hosts.map((host) => [host.id, { host, api: engine(host.id), rows: [], usage: {}, last: null, outdated: new Set(), names: {}, known: new Set(), asked: 0, ready: false, error: null }]));
  const each = [...sources.values()];
  const state = { kind: kind || ctx.query.get('kind') || 'all', status: ctx.query.get('status') || 'all', host: ctx.query.get('host') || 'all' };
  const opened = new Set(saved());
  const of = (r) => sources.get(r.host.id);
  const isOutdated = (r) => (r.isStack ? r.containers.some(isOutdated) : of(r).outdated.has(r.id));
  const image = (c) => of(c).names[c.id] || c.image; // the name, even if it now belongs to a newer image
  const used = (r, key) => {
    if (!r.isStack) return of(r).usage[shortId(r.id)]?.[key];
    const values = r.containers.map((c) => used(c, key)).filter((v) => (v ?? null) !== null);
    return values.length ? sumBy(values, (v) => v) : null;
  };
  const running = (r) => (r.isStack ? r.containers.some(isRunning) : isRunning(r));

  const matches = (r) => (state.host === 'all' || r.host.id === state.host)
    && (state.kind === 'all' || (state.kind === 'stacks') === !!top(r).isStack)
    && (state.status === 'all' || (r.isStack && r.containers.length ? r.containers.some(matches) : isRunning(r) === (state.status === 'running')));
  const searching = () => !!list.el.querySelector('input[type=search]')?.value.trim();
  const forced = () => state.status !== 'all' || searching(); // shows what was found, also in closed stacks
  const isOpen = (s) => forced() || opened.has(keyOf(s));
  const visible = (r) => matches(r) && (stack ? !r.isStack && r.stack === stack : !r.parent || isOpen(r.parent));
  const stacks = () => (stack ? [] : list.rows.filter((r) => r.isStack && r.containers.length));
  function toggle(some, open) {
    for (const s of some) opened[open ? 'add' : 'delete'](keyOf(s));
    localStorage.setItem(OPEN, JSON.stringify([...opened]));
    redraw();
  }

  const outdated = () => list.rows.filter((c) => !c.isStack && matches(c) && isOutdated(c)).sort((a, b) => a.name.localeCompare(b.name));
  const updateAll = btn(h('span'), { size: 'sm', icon: 'download', className: 'hidden', onClick: () => {
    const rows = outdated();
    return confirmAction({
      title: `${rows.length} Container aktualisieren?`, confirmText: 'Aktualisieren', danger: false,
      message: `Die neuen Images werden geladen und die Container nacheinander ersetzt, dabei sind sie kurz nicht erreichbar: ${rows.map((c) => c.name).join(', ')}`,
    }, () => updateContainers(rows, reload(rows)));
  } });
  const allOpen = () => stacks().every((s) => opened.has(keyOf(s)));
  const openAll = h('span', { class: 'hidden' });
  const count = h('span');
  function show() {
    const rows = each.filter((s) => !(all && s.error)).flatMap((s) => s.rows);
    if (rows.length || each.every((s) => s.ready)) list.setRows(rows);
    after();
  }
  const redraw = () => { list.rerender(); after(); };
  /** What depends on the rows that are shown. */
  function after() {
    fit();
    const updates = modify() && !stack ? outdated().length : 0;
    updateAll.classList.toggle('hidden', updates < 2);
    updateAll.lastChild.textContent = `Alle aktualisieren (${updates})`;
    list.el.classList.toggle('dk-tree', !stack && list.rows.some((r) => r.isStack));
    openAll.classList.toggle('hidden', !stacks().length || forced());
    mount(openAll, iconBtn(allOpen() ? 'Alle Stacks zuklappen' : 'Alle Stacks aufklappen', allOpen() ? 'chevronUp' : 'chevronDown', () => toggle(stacks(), !allOpen()), { kind: null }));
    const rows = list.rows.filter((r) => matches(r) && (!stack || r.stack === stack));
    const found = rows.filter((r) => r.isStack).length;
    count.textContent = `${found ? `${found} ${found === 1 ? 'Stack' : 'Stacks'} · ` : ''}${rows.length - found} Container`;
  }
  /** Saves space if the rows are too wide for the window: first in the cells, then without the column of the addresses. */
  function fit() {
    const wrap = list.el.querySelector('.table-wrap');
    wrap.classList.remove('dk-tight', 'dk-narrow');
    for (const name of ['dk-tight', 'dk-narrow']) if (wrap.scrollWidth > wrap.clientWidth) wrap.classList.add(name);
  }

  async function load(s) {
    try {
      const [containers, found] = await Promise.all([s.api.get('containers/json', { all: 1 }), cloud.get(`${apiOf(s.host.id)}/stacks`)]);
      s.rows = treeRows(containerRows(containers, s.host), found, s.host);
      s.error = null;
    } catch (e) { s.error = e; }
    if (!ctx.alive) return;
    s.ready = true;
    show();
    onLoad?.(each);
    if (s.error) return;
    const containers = s.rows.filter((r) => !r.isStack);
    if (containers.some((c) => !s.known.has(c.id))) findOutdated(s).catch(() => {}); // the button reports errors
    s.known = new Set(containers.map((c) => c.id));
    const active = containers.filter((c) => c.state === 'running' && (!stack || c.stack === stack));
    const now = active.length ? await cloud.get(`${apiOf(s.host.id)}/stats`, { ids: active.map((c) => shortId(c.id)).join(',') }) : { containers: {} };
    if (!ctx.alive) return;
    s.usage = rates(s.last, now);
    s.last = now;
    redraw();
  }
  /** Reads the hosts of these rows again, after something was done with them. */
  const reload = (rows) => () => Promise.all(uniq(rows.map((c) => c.host.id)).map((id) => load(sources.get(id))));

  /** Looks for newer images. Once per container the page does it by itself, then with answers the appliance has kept. */
  async function findOutdated(s, fresh) {
    const mine = ++s.asked;
    const found = await findUpdates(s.host.id, fresh);
    if (!ctx.alive || mine !== s.asked) return null;
    s.outdated = new Set(found.outdated);
    s.names = found.names;
    redraw();
    onLoad?.(each);
    return { count: s.rows.filter((c) => s.outdated.has(c.id) && (!stack || c.stack === stack)).length, failed: found.failed.length };
  }
  async function checkUpdates() {
    const results = await Promise.allSettled(each.filter((s) => !s.error).map((s) => findOutdated(s, true)));
    results.filter((r) => r.status === 'rejected').forEach((r) => toastError(r.reason));
    const found = results.map((r) => r.value).filter(Boolean);
    if (!found.length) return;
    const [updates, failed] = ['count', 'failed'].map((key) => sumBy(found, (f) => f[key]));
    toastOk(updates ? `Neue Images für ${updates} Container verfügbar` : 'Alle geprüften Images sind aktuell', failed ? `${failed} ${failed === 1 ? 'Image ließ' : 'Images ließen'} sich nicht prüfen.` : undefined);
  }

  const filter = (key, label, options) => {
    if (!options.some(([value]) => value === state[key])) state[key] = 'all';
    const change = () => {
      state[key] = sel.value;
      ctx.setQuery(Object.fromEntries(Object.entries(state).filter(([k, v]) => v !== 'all' && !(k === 'kind' && kind))));
      redraw();
    };
    const sel = h('select', { class: 'input input-sm', style: { width: 'auto', maxWidth: '200px' }, 'aria-label': label, onchange: change }, options.map(([value, text]) => h('option', { value }, text)));
    sel.value = state[key];
    return sel;
  };
  const menu = (r) => (r.isStack ? stackMenu(r, reload([r])) : containerMenu(r, reload([r])));
  const href = (r) => (r.isStack ? stackHref(r.host.id, r.name) : containerHref(r.host.id, r));
  const info = (r) => `${r.name} ${r.stack} ${r.service} ${image(r)} ${r.host.name} ${r.ports.map((p) => p.public).join(' ')} ${r.networks.map(([name, n]) => `${name} ${n.IPAddress}`).join(' ')}`;
  const name = (r) => {
    const update = !isOutdated(r) ? null : h('div', { class: 'dk-update' }, !modify() ? badge('Update verfügbar', 'primary')
      : r.isStack ? btn('Stack aktualisieren', { size: 'xs', icon: 'download', title: 'Neue Images aller Container laden und die Container damit ersetzen', onClick: () => updateStack(r, reload([r])) })
        : btn('Aktualisieren', { size: 'xs', icon: 'download', title: 'Neues Image laden und Container damit ersetzen', onClick: () => updateContainers(r, reload([r])) }));
    if (!r.isStack) return h('div', { class: 'cell-flex dk-name' }, containerIcon(), h('div', null, cell2(r.name, imageName(image(r)), href(r)), update));
    const open = isOpen(r);
    const arrow = r.containers.length ? iconBtn(`Stack ${r.name} ${open ? 'zuklappen' : 'aufklappen'}`, open ? 'chevronDown' : 'chevronRight', () => toggle([r], !open), { disabled: forced(), className: 'dk-arrow' }) : null;
    arrow?.setAttribute('aria-expanded', open);
    return h('div', { class: 'cell-flex dk-name' }, arrow || h('span', { class: 'dk-arrow' }), stackIcon(), h('div', null, cell2(r.name, kind && r.dir ? h('span', { class: 'mono small' }, r.dir) : `${r.containers.length} Container`, href(r)), update));
  };
  const ports = (r) => {
    const found = containersOf([r]).flatMap((c) => c.ports);
    return found.length ? h('div', { class: 'dk-ports' }, found.slice(0, 6).map((p) => portLink(r.host, p)), found.length > 6 ? faint(`+${found.length - 6}`) : null) : faint();
  };
  const list = createTable({
    search: !stack, searchPlaceholder: 'Name, Image, Stack, IP, Port …', defaultSort: { key: 'name', dir: 'asc' }, selectable: modify(), rowKey: keyOf, rowMenu: menu, filter: visible, footer: false,
    rowClass: (r) => `dk-row${r.isStack ? ' dk-stack' : r.parent && !stack ? ' dk-child' : ''}`,
    onRowClick: (r) => { location.hash = href(r); },
    searchExtra: (r) => containersOf([r]).map(info).join(' '),
    empty: () => (stack ? 'Der Stack ist nicht gestartet.' : kind ? 'Auf diesem Host gibt es noch keine Stacks. Ein Stack fasst mehrere Container in einer Compose-Datei zusammen.'
      : !all ? 'Auf diesem Host gibt es noch keine Container.'
        : emptyState({ icon: 'container', title: 'Keine Container', text: each.some((s) => s.error) ? 'Auf den erreichbaren Docker-Hosts gibt es keine Container.' : 'Hier erscheinen die Container aller Docker-Hosts.' })),
    toolbar: [
      openAll, toolbar, kind || stack ? null : filter('kind', 'Art-Filter', [['all', 'Alle Arten'], ['stacks', 'Stacks'], ['single', 'Container']]),
      stack ? null : filter('status', 'Status-Filter', [['all', 'Alle Status'], ['running', 'Läuft'], ['stopped', 'Gestoppt']]),
      hosts.length > 1 ? filter('host', 'Host-Filter', [['all', 'Alle Hosts'], ...hosts.map((host) => [host.id, host.name])]) : null,
      btn('Auf Updates prüfen', { size: 'sm', icon: 'refresh', title: 'Vergleicht die Images mit ihren Registries', onClick: checkUpdates }), updateAll,
    ],
    bulkActions: (rows) => {
      const some = containersOf(rows);
      const single = rows.some((r) => r.isStack);
      return [
        ...[['start', 'Starten', 'play'], ['stop', 'Stoppen', 'stop'], ['restart', 'Neu starten', 'restart']].map(([action, label, ic]) => btn(label, { size: 'sm', icon: ic, onClick: () => act(some, action, reload(rows)) })),
        btn('Aktualisieren', { size: 'sm', icon: 'download', title: 'Neueste Images laden und Container damit ersetzen', onClick: () => updateContainers(some, reload(rows)) }),
        btn('Löschen', { size: 'sm', icon: 'trash', disabled: single, title: single ? 'Stacks werden einzeln über ihr Menü gelöscht' : null, onClick: () => removeContainers(rows, reload(rows)) }),
      ];
    },
    // the containers of a stack sort like the stack itself and so stay below it
    columns: [
      { key: 'name', title: 'Name', sort: (r) => top(r).name, search: (r) => r.name, render: name },
      stack ? { key: 'service', title: 'Dienst', sort: true } : { key: 'kind', title: 'Art', sort: (r) => (top(r).isStack ? 0 : 1), render: (r) => (r.isStack ? badge('Stack', 'primary') : badge('Container')) },
      { key: 'state', title: 'Status', sort: (r) => (running(top(r)) ? 0 : 1), render: (r) => (r.isStack ? statusEl(...stackState(r)) : h('div', null, stateEl(r), h('div', { class: 'cell-sub' }, sinceText(r.status)))) },
      all ? { key: 'host', title: 'Host', sort: (r) => r.host.name.toLowerCase(), search: (r) => r.host.name, render: (r) => h('div', { class: 'ellipsis dk-host', title: r.host.name }, r.host.name) } : null,
      { key: 'ports', title: 'Ports', sort: (r) => containersOf([top(r)]).flatMap((c) => c.ports)[0]?.public, render: ports },
      { key: 'ip', title: 'IP-Adresse', className: 'col-lg', sort: (r) => top(r).networks?.find(([, n]) => n.IPAddress)?.[1].IPAddress, render: (r) => (r.isStack ? faint() : h('div', { class: 'ip-list' }, r.networks.filter(([, n]) => n.IPAddress).map(([net, n]) => h('div', { title: net }, copyInline(n.IPAddress))))) },
      { key: 'cpu', title: 'CPU', align: 'right', sort: (r) => used(top(r), 'share') ?? -1, render: (r) => h('span', { title: 'Anteil an allen Kernen des Hosts' }, fmtPct(used(r, 'share'), 1)) },
      { key: 'memory', title: 'RAM', align: 'right', sort: (r) => used(top(r), 'memory') ?? -1, render: (r) => fmtBytes(used(r, 'memory')) },
    ],
    rowActions(r) {
      if (!modify()) return moreMenu(() => menu(r));
      const run = r.isStack ? actStack : act;
      return [
        r.state === 'running' ? iconBtn('Konsole', 'terminal', () => { location.hash = containerHref(r.host.id, r, 'console'); }) : null,
        running(r) ? iconBtn('Stoppen', 'stop', () => run(r, 'stop', reload([r]))) : r.isStack && !r.containers.length ? null : iconBtn('Starten', 'play', () => run(r, 'start', reload([r]))),
        moreMenu(() => menu(r)),
      ];
    },
  });
  list.el.append(h('div', { class: 'table-footer' }, count));
  list.el.querySelector('input[type=search]')?.addEventListener('input', after); // the table has drawn its rows by then
  window.addEventListener('resize', fit);
  ctx.onCleanup(() => window.removeEventListener('resize', fit));
  return { el: list.el, sources: each, load: (id) => load(sources.get(id)) };
}

/** Page behind „Docker“: the stacks and containers of all hosts, like the instances. */
export async function containersPage(ctx) {
  ctx.setTitle('Docker');
  const hosts = await cloud.get('/cloud/docker');
  if (!ctx.alive) return;
  const header = (actions) => pageHeader({ title: 'Docker', subtitle: 'Stacks und Container aller Docker-Hosts', actions });
  if (!hosts.length) {
    const add = async () => { if (await docker.connect() && ctx.alive) ctx.openPage('/docker'); };
    mount(ctx.el, header(), card({ body: emptyState({ icon: 'container', title: docker.none, text: docker.about, action: modify() ? btn('Docker-Host hinzufügen', { kind: 'primary', icon: 'plus', onClick: add }) : null }) }));
    return;
  }
  const problems = h('div', { class: 'flex-col gap-12' });
  let shown = '';
  const table = containerTable(ctx, hosts, {
    all: true,
    onLoad(sources) {
      const failed = sources.filter((s) => s.error);
      const key = JSON.stringify(failed.map((s) => [s.host.id, s.error.message]));
      if (key === shown) return;
      shown = key;
      problems.classList.toggle('mb-16', failed.length > 0);
      mount(problems, failed.map(({ host, error }) => alertBox('warning', error.message, `Die Container von ${host.name} werden gerade nicht angezeigt`, [btn('Host öffnen', { size: 'sm', href: `#/docker/${host.id}` })])));
    },
  });
  const createBtn = menuButton('Erstellen', () => table.sources.flatMap(({ host, error }) => [
    hosts.length > 1 ? { header: `Auf ${host.name}` } : null,
    { label: 'Container erstellen', icon: 'container', disabled: !!error, onClick: () => containerDialog(host, { done: () => table.load(host.id) }) },
    { label: 'Stack erstellen', icon: 'layers', disabled: !!error, onClick: () => { location.hash = stackHref(host.id); } },
  ]), { kind: 'primary', icon: 'plus' });
  mount(ctx.el, header([refreshBtn(() => Promise.all(hosts.map((host) => table.load(host.id)))), modify() ? createBtn : null]), problems, card({ body: table.el, flush: true }));
  for (const host of hosts) ctx.poll(() => table.load(host.id), 5000);
}

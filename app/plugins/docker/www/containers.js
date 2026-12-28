// Docker: containers of one host or of all hosts in one table; page with those of all hosts

import {
  h, mount, btn, iconBtn, menuButton, moreMenu, refreshBtn, card, cell2, faint, badge, alertBox, emptyState, createTable, confirmAction, copyInline, pageHeader, toastError, toastOk,
} from '/assets/js/ui.js';
import { cloud } from '/assets/js/api.js';
import { fmtBytes, fmtPct, sumBy, uniq } from '/assets/js/util.js';
import { act, apiOf, containerHref, containerIcon, containerMenu, engine, findUpdates, isRunning, modify, portLink, removeContainers, stackHref, stateEl, updateContainers } from './client.js';
import { docker } from './connect.js';
import { containerDialog } from './container.js';
import { containerRows, imageName, rates, shortId, sinceText } from './model.js';

/**
 * Table with the containers of `hosts`. Every host is asked on its own: one that does not answer does not hold up the others.
 *   all        page with all hosts: shows the host of a container and leaves out those of hosts that do not answer
 *   toolbar    more elements for the toolbar
 *   onLoad     called after each answer with the hosts: [{ host, error }]
 */
export function containerTable(ctx, hosts, { all, toolbar, onLoad } = {}) {
  const sources = new Map(hosts.map((host) => [host.id, { host, api: engine(host.id), rows: [], usage: {}, last: null, outdated: new Set(), names: {}, known: new Set(), asked: 0, ready: false, error: null }]));
  const each = [...sources.values()];
  const state = { status: ctx.query.get('status') || 'all', host: ctx.query.get('host') || 'all' };
  const of = (c) => sources.get(c.host.id);
  const isOutdated = (c) => of(c).outdated.has(c.id);
  const image = (c) => of(c).names[c.id] || c.image; // the name, even if it now belongs to a newer image
  const used = (c, key) => of(c).usage[shortId(c.id)]?.[key];
  const matches = (c) => (state.host === 'all' || c.host.id === state.host) && (state.status === 'all' || isRunning(c) === (state.status === 'running'));

  const outdated = () => list.rows.filter((c) => matches(c) && isOutdated(c)).sort((a, b) => a.name.localeCompare(b.name));
  const updateAll = btn(h('span'), { size: 'sm', icon: 'download', className: 'hidden', onClick: () => {
    const rows = outdated();
    return confirmAction({
      title: `${rows.length} Container aktualisieren?`, confirmText: 'Aktualisieren', danger: false,
      message: `Die neuen Images werden geladen und die Container nacheinander ersetzt, dabei sind sie kurz nicht erreichbar: ${rows.map((c) => c.name).join(', ')}`,
    }, () => updateContainers(rows, reload(rows)));
  } });
  function show() {
    const rows = each.filter((s) => !(all && s.error)).flatMap((s) => s.rows);
    if (rows.length || each.every((s) => s.ready)) list.setRows(rows);
    fit();
    showUpdates();
  }
  /** Shortens buttons and names of hosts if the rows are too wide for the window. */
  function fit() {
    const wrap = list.el.querySelector('.table-wrap');
    wrap.classList.remove('dk-tight');
    wrap.classList.toggle('dk-tight', wrap.scrollWidth > wrap.clientWidth);
  }
  const redraw = () => { list.rerender(); fit(); };
  function showUpdates() {
    const count = modify() ? outdated().length : 0;
    updateAll.classList.toggle('hidden', count < 2);
    updateAll.lastChild.textContent = `Alle aktualisieren (${count})`;
  }

  async function load(s) {
    try {
      s.rows = containerRows(await s.api.get('containers/json', { all: 1 }), s.host);
      s.error = null;
    } catch (e) { s.error = e; }
    if (!ctx.alive) return;
    s.ready = true;
    show();
    onLoad?.(each);
    if (s.error) return;
    if (s.rows.some((c) => !s.known.has(c.id))) findOutdated(s).catch(() => {}); // the button reports errors
    s.known = new Set(s.rows.map((c) => c.id));
    const running = s.rows.filter((c) => c.state === 'running');
    const now = running.length ? await cloud.get(`${apiOf(s.host.id)}/stats`, { ids: running.map((c) => shortId(c.id)).join(',') }) : { containers: {} };
    if (!ctx.alive) return;
    s.usage = rates(s.last, now);
    s.last = now;
    redraw();
  }
  /** Reads the hosts of these containers again, after something was done with them. */
  const reload = (rows) => () => Promise.all(uniq(rows.map((c) => c.host.id)).map((id) => load(sources.get(id))));

  /** Looks for newer images. Once per container the page does it by itself, then with answers the appliance has kept. */
  async function findOutdated(s, fresh) {
    const mine = ++s.asked;
    const found = await findUpdates(s.host.id, fresh);
    if (!ctx.alive || mine !== s.asked) return null;
    s.outdated = new Set(found.outdated);
    s.names = found.names;
    redraw();
    showUpdates();
    return { count: s.rows.filter((c) => s.outdated.has(c.id)).length, failed: found.failed.length };
  }
  async function checkUpdates() {
    const results = await Promise.allSettled(each.filter((s) => !s.error).map((s) => findOutdated(s, true)));
    results.filter((r) => r.status === 'rejected').forEach((r) => toastError(r.reason));
    const found = results.map((r) => r.value).filter(Boolean);
    if (!found.length) return;
    const [count, failed] = ['count', 'failed'].map((key) => sumBy(found, (f) => f[key]));
    toastOk(count ? `Neue Images für ${count} Container verfügbar` : 'Alle geprüften Images sind aktuell', failed ? `${failed} ${failed === 1 ? 'Image ließ' : 'Images ließen'} sich nicht prüfen.` : undefined);
  }

  const filter = (key, label, options) => {
    if (!options.some(([value]) => value === state[key])) state[key] = 'all';
    const change = () => {
      state[key] = sel.value;
      ctx.setQuery(Object.fromEntries(Object.entries(state).filter(([, v]) => v !== 'all')));
      redraw();
      showUpdates();
    };
    const sel = h('select', { class: 'input input-sm', style: { width: 'auto', maxWidth: '200px' }, 'aria-label': label, onchange: change }, options.map(([value, text]) => h('option', { value }, text)));
    sel.value = state[key];
    return sel;
  };
  const menu = (c) => containerMenu(c, reload([c]));
  const list = createTable({
    search: true, searchPlaceholder: 'Name, Image, Stack, IP, Port …', defaultSort: { key: 'name', dir: 'asc' }, selectable: modify(), rowKey: (c) => `${c.host.id}/${c.id}`, rowMenu: menu, filter: matches,
    onRowClick: (c) => { location.hash = containerHref(c.host.id, c); },
    searchExtra: (c) => `${c.stack} ${c.ports.map((p) => p.public).join(' ')} ${c.networks.map(([name, n]) => `${name} ${n.IPAddress}`).join(' ')}`,
    empty: () => (all ? emptyState({ icon: 'container', title: 'Keine Container', text: each.some((s) => s.error) ? 'Auf den erreichbaren Docker-Hosts gibt es keine Container.' : 'Hier erscheinen die Container aller Docker-Hosts.' }) : 'Auf diesem Host gibt es noch keine Container.'),
    toolbar: [
      toolbar, filter('status', 'Status-Filter', [['all', 'Alle Status'], ['running', 'Läuft'], ['stopped', 'Gestoppt']]),
      hosts.length > 1 ? filter('host', 'Host-Filter', [['all', 'Alle Hosts'], ...hosts.map((host) => [host.id, host.name])]) : null,
      btn('Auf Updates prüfen', { size: 'sm', icon: 'refresh', title: 'Vergleicht die Images mit ihren Registries', onClick: checkUpdates }), updateAll,
    ],
    bulkActions: (rows) => [
      ...[['start', 'Starten', 'play'], ['stop', 'Stoppen', 'stop'], ['restart', 'Neu starten', 'restart']].map(([action, label, ic]) => btn(label, { size: 'sm', icon: ic, onClick: () => act(rows, action, reload(rows)) })),
      btn('Aktualisieren', { size: 'sm', icon: 'download', title: 'Neueste Images laden und Container damit ersetzen', onClick: () => updateContainers(rows, reload(rows)) }),
      btn('Löschen', { size: 'sm', icon: 'trash', onClick: () => removeContainers(rows, reload(rows)) }),
    ],
    columns: [
      {
        key: 'name', title: 'Name', sort: true, search: (c) => `${c.name} ${image(c)}`,
        render: (c) => h('div', { class: 'cell-flex dk-name' }, containerIcon(), cell2(c.name, [imageName(image(c)), ' ', isOutdated(c) ? badge('Update verfügbar', 'info') : null], containerHref(c.host.id, c))),
      },
      { key: 'state', title: 'Status', sort: true, render: (c) => h('div', null, stateEl(c), h('div', { class: 'cell-sub' }, sinceText(c.status))) },
      all ? { key: 'host', title: 'Host', sort: (c) => c.host.name.toLowerCase(), search: (c) => c.host.name, render: (c) => h('div', { class: 'ellipsis dk-host', title: c.host.name }, c.host.name) } : null,
      { key: 'stack', title: 'Stack', sort: true, render: (c) => (c.stack ? h('a', { href: stackHref(c.host.id, c.stack) }, c.stack) : faint()) },
      { key: 'ports', title: 'Ports', sort: (c) => c.ports[0]?.public, render: (c) => (c.ports.length ? h('div', { class: 'dk-ports' }, c.ports.slice(0, 6).map((p) => portLink(c.host, p)), c.ports.length > 6 ? faint(`+${c.ports.length - 6}`) : null) : faint()) },
      { key: 'ip', title: 'IP-Adresse', className: 'col-lg', sort: (c) => c.networks.find(([, n]) => n.IPAddress)?.[1].IPAddress, render: (c) => h('div', { class: 'ip-list' }, c.networks.filter(([, n]) => n.IPAddress).map(([name, n]) => h('div', { title: name }, copyInline(n.IPAddress)))) },
      { key: 'cpu', title: 'CPU', align: 'right', sort: (c) => used(c, 'share') ?? -1, render: (c) => h('span', { title: 'Anteil an allen Kernen des Hosts' }, fmtPct(used(c, 'share'), 1)) },
      { key: 'memory', title: 'RAM', align: 'right', sort: (c) => used(c, 'memory') ?? -1, render: (c) => fmtBytes(used(c, 'memory')) },
    ],
    rowActions: (c) => [
      modify() && isOutdated(c) ? btn(h('span', { class: 'dk-update' }, 'Aktualisieren'), { size: 'sm', icon: 'download', title: 'Neues Image laden und Container damit ersetzen', onClick: () => updateContainers(c, reload([c])) }) : null,
      modify() && c.state === 'running' ? iconBtn('Konsole', 'terminal', () => { location.hash = containerHref(c.host.id, c, 'console'); }) : null,
      !modify() ? null : isRunning(c) ? iconBtn('Stoppen', 'stop', () => act(c, 'stop', reload([c]))) : iconBtn('Starten', 'play', () => act(c, 'start', reload([c]))),
      moreMenu(() => menu(c)),
    ],
  });
  window.addEventListener('resize', fit);
  ctx.onCleanup(() => window.removeEventListener('resize', fit));
  return { el: list.el, sources: each, load: (id) => load(sources.get(id)) };
}

/** Page behind „Docker“: the containers of all hosts, like the instances. */
export async function containersPage(ctx) {
  ctx.setTitle('Docker');
  const hosts = await cloud.get('/cloud/docker');
  if (!ctx.alive) return;
  const header = (actions) => pageHeader({ title: 'Docker', subtitle: 'Container aller Docker-Hosts', actions });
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
  const create = (host) => containerDialog(host, { done: () => table.load(host.id) });
  const createBtn = hosts.length === 1 ? btn('Container erstellen', { kind: 'primary', icon: 'plus', onClick: () => create(hosts[0]) })
    : menuButton('Container erstellen', () => table.sources.map(({ host, error }) => ({ label: `Auf ${host.name}`, icon: 'server', disabled: !!error, onClick: () => create(host) })), { kind: 'primary', icon: 'plus' });
  mount(ctx.el, header([refreshBtn(() => Promise.all(hosts.map((host) => table.load(host.id)))), modify() ? createBtn : null]), problems, card({ body: table.el, flush: true }));
  for (const host of hosts) ctx.poll(() => table.load(host.id), 5000);
}

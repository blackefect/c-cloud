// App bootstrap: session restore, shell, router, global search, task tray

import { h, mount, icon, btn, showMenu, showFloating, closeFloating, closeAllModals, loading, errorBox, emptyState, statusEl } from './ui.js';
import { session, restoreSession, logout, onAuthLost, can, context, setContext, onContext } from './api.js';
import { hostView, appConfig, loadAppConfig, resources, onTasks, guestIps, setTaskLogOpener, showTaskLog, tenancy, loadTenancy, myTenant, TENANT_ROLES, loadConnections, inventory } from './store.js';
import { renderLogin } from './views/login.js';
import { renderSetupWizard } from './views/setup.js';
import { guestName, guestUrl, initials, taskTitle, taskStatus, fmtRelative } from './util.js';
import { displayUser } from './api.js';

const app = document.getElementById('app');
let contentHost = null;
let navEl = null;
let current = null;

/* ---------------- theme ---------------- */
export function getTheme() { return document.documentElement.dataset.theme || 'light'; }
export function setTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem('pvecloud-theme', t);
}
(() => {
  const saved = localStorage.getItem('pvecloud-theme');
  document.documentElement.dataset.theme = saved || (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
})();

setTaskLogOpener(async (upid) => (await import('./views/tasks.js')).openTaskLog(upid));

/* ---------------- routes ---------------- */
const ROUTES = [];
function route(pattern, loader) {
  const keys = [];
  const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; })}$`);
  ROUTES.push({ re, keys, loader });
}
route('/dashboard', () => import('./views/dashboard.js'));
route('/instances', () => import('./views/instances.js'));
route('/instances/new', () => import('./views/create.js'));
route('/instance/:node/:type/:vmid', () => import('./views/instance.js'));
route('/instance/:node/:type/:vmid/:tab', () => import('./views/instance.js'));
route('/images', () => import('./views/images.js'));
route('/keys', () => import('./views/keys.js'));
route('/storage', () => import('./views/storage.js'));
route('/storage/:node/:storage', () => import('./views/storage.js'));
route('/pbs', () => import('./views/pbs.js'));
route('/backups', () => import('./views/backups.js'));
route('/networks', () => import('./views/network.js'));
route('/firewall', () => import('./views/firewall.js'));
route('/nodes', () => import('./views/nodes.js'));
route('/node/:node', () => import('./views/nodes.js'));
route('/node/:node/:tab', () => import('./views/nodes.js'));
route('/tasks', () => import('./views/tasks.js'));
route('/pools', () => import('./views/pools.js'));
route('/tenants', () => import('./views/tenants.js'));
route('/tenant/:id', () => import('./views/tenants.js'));
route('/tenant/:id/:tab', () => import('./views/tenants.js'));
route('/pool/:poolid', () => import('./views/pools.js'));
route('/iam', () => import('./views/iam.js'));
route('/iam/:tab', () => import('./views/iam.js'));
route('/account', () => import('./views/account.js'));
route('/connections', () => import('./views/connections.js'));
route('/connection/:id', () => import('./views/connections.js'));
route('/appliance', () => import('./views/appliance.js'));
route('/appliance/:tab', () => import('./views/appliance.js'));

// Tenant members (customers) see only what concerns their own resources
const isTenantUser = () => !tenancy.operator && tenancy.membership.length > 0;

const NAV = [
  { items: [{ path: '/dashboard', label: 'Übersicht', icon: 'grid' }] },
  {
    section: 'Compute',
    items: [
      { path: '/instances', label: 'Instanzen', icon: 'server', match: ['/instances', '/instance/'] },
      { path: '/images', label: 'Images & Vorlagen', icon: 'layers' },
      { path: '/keys', label: 'SSH-Schlüssel', icon: 'key' },
    ],
  },
  {
    section: 'Speicher',
    items: [
      { path: '/storage', label: 'Speicher & Volumes', icon: 'database', match: ['/storage'], visible: () => !isTenantUser() || can('storage', 'Datastore.Allocate') },
      { path: '/backups', label: 'Backups', icon: 'archive' },
    ],
  },
  {
    section: 'Netzwerk',
    items: [
      { path: '/networks', label: 'Netzwerke', icon: 'network', visible: () => can('nodes', 'Sys.Audit') || can('sdn', 'SDN.Allocate') },
      { path: '/firewall', label: 'Firewall', icon: 'shield', visible: () => can('dc', 'Sys.Audit') },
    ],
  },
  {
    section: 'Infrastruktur',
    items: [
      { path: '/connections', label: 'Hosts & Cluster', icon: 'globe', match: ['/connections', '/connection/'], visible: () => can('appliance', 'Sys.Audit') },
      { path: '/nodes', label: 'Hosts', icon: 'cpu', match: ['/nodes', '/node/'], visible: () => can('nodes', 'Sys.Audit') },
      { path: '/pbs', label: 'Backup Server', icon: 'archive', visible: () => can('appliance', 'Sys.Modify') },
      { path: '/tasks', label: 'Aufgaben', icon: 'activity' },
    ],
  },
  {
    section: 'Verwaltung',
    items: [
      { path: '/tenants', label: 'Mandanten', icon: 'building', match: ['/tenants', '/tenant/'], visible: () => tenancy.operator },
      { path: () => `/tenant/${encodeURIComponent(myTenant().tenant.id)}`, label: 'Mein Mandant', icon: 'building', match: ['/tenant/'], visible: () => !!myTenant() },
      { path: '/pools', label: 'Projekte', icon: 'folder', match: ['/pools', '/pool/'], visible: () => !isTenantUser() },
      { path: '/iam', label: 'Zugriff (SSO)', icon: 'users', match: ['/iam'], visible: () => can('access', 'Permissions.Modify') },
      { path: '/appliance', label: 'Appliance', icon: 'settings', match: ['/appliance'], visible: () => can('appliance', 'Sys.Audit') },
      { path: '/account', label: 'Mein Konto', icon: 'user' },
    ],
  },
];

const navPath = (it) => (typeof it.path === 'function' ? it.path() : it.path);
const PAGES = () => NAV.flatMap((s) => s.items).filter((it) => !it.visible || it.visible())
  .map((it) => ({ ...it, path: navPath(it) }))
  .concat([{ path: '/instances/new', label: 'Instanz erstellen', icon: 'plus' }])
  .concat(!can('access', 'Permissions.Modify') ? [] : [
    { path: '/iam/users', label: 'Benutzer (SSO)', icon: 'user' },
    { path: '/iam/groups', label: 'Gruppen (SSO)', icon: 'users' },
    { path: '/iam/acl', label: 'Berechtigungen (SSO)', icon: 'lock' },
  ])
  .concat(!can('appliance', 'Sys.Modify') ? [] : [{ path: '/connections?add=1', label: 'Host hinzufügen', icon: 'plus' }]);

function parseHash() {
  const raw = location.hash.replace(/^#/, '') || '/dashboard';
  const [path, qs] = raw.split('?');
  return { path: path || '/dashboard', query: new URLSearchParams(qs || '') };
}

export function navigate(path, replace = false) {
  if (replace) {
    history.replaceState(null, '', `#${path}`);
    renderRoute();
  } else {
    location.hash = path;
  }
}

function makeCtx(el, params, query, path) {
  const cleanups = [];
  const ctx = {
    el, params, query, path, alive: true,
    onCleanup(fn) { cleanups.push(fn); },
    poll(fn, ms) {
      let running = false;
      const run = async () => {
        if (!ctx.alive || running || document.visibilityState !== 'visible') return;
        running = true;
        try { await fn(); } catch (e) { console.warn(e); } finally { running = false; }
      };
      const t = setInterval(run, ms);
      cleanups.push(() => clearInterval(t));
      run();
      return run;
    },
    setTitle(t) { document.title = t ? `${t} · ${appConfig.brand}` : appConfig.brand; },
    setQuery(obj) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(obj || {})) if (v !== null && v !== undefined && v !== '') q.set(k, v);
      const s = q.toString();
      history.replaceState(null, '', `#${path}${s ? `?${s}` : ''}`);
      ctx.query = q;
    },
    destroy() {
      ctx.alive = false;
      cleanups.splice(0).forEach((fn) => { try { fn(); } catch (e) { console.warn(e); } });
    },
  };
  return ctx;
}

let lastPath = null;

async function renderRoute() {
  if (!session.username || !contentHost) return;
  const { path, query } = parseHash();
  if (path === '/' || path === '') { navigate('/dashboard', true); return; }
  closeFloating();
  closeAllModals();
  if (current) current.destroy();
  current = null;
  closeMobileNav();
  updateNav(path);
  mount(document.querySelector('.tb-scope'), buildContextSelect());
  const el = h('div', { class: 'content' });
  mount(contentHost, el);
  if (path !== lastPath) window.scrollTo(0, 0);
  lastPath = path;

  let match = null;
  for (const r of ROUTES) {
    const m = r.re.exec(path);
    if (m) {
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      match = { ...r, params };
      break;
    }
  }
  if (!match) {
    mount(el, emptyState({ icon: 'alert', title: 'Seite nicht gefunden', text: `Die Adresse „${path}“ existiert nicht.`, action: btn('Zur Übersicht', { kind: 'primary', href: '#/dashboard' }) }));
    return;
  }
  const ctx = makeCtx(el, match.params, query, path);
  current = ctx;
  ctx.setTitle('');
  el.append(loading());
  try {
    const mod = await match.loader();
    if (!ctx.alive) return;
    el.replaceChildren();
    await mod.default(ctx);
  } catch (e) {
    console.error(e);
    if (ctx.alive) mount(el, errorBox(e, () => renderRoute()));
  }
}

function updateNav(path) {
  if (!navEl) return;
  navEl.querySelectorAll('.nav-item').forEach((a) => {
    const prefixes = (a.dataset.match || a.dataset.path).split('|');
    const active = prefixes.some((p) => path === p || (p.endsWith('/') ? path.startsWith(p) : path.startsWith(`${p}/`) || path === p));
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  });
}

/* ---------------- shell ---------------- */
// Burger menu: on narrow screens the sidebar slides in over the content,
// on wide screens it is collapsed/expanded (remembered in the browser).
const NAV_KEY = 'pvecloud-nav';
const narrowNav = window.matchMedia('(max-width: 1000px)');
let navToggle = null;
if (localStorage.getItem(NAV_KEY) === 'collapsed') document.body.classList.add('nav-collapsed');

function navVisible() {
  return narrowNav.matches ? document.body.classList.contains('nav-open') : !document.body.classList.contains('nav-collapsed');
}
function syncNavToggle() {
  if (!navToggle) return;
  const open = navVisible();
  navToggle.setAttribute('aria-expanded', String(open));
  navToggle.title = open ? 'Menü ausblenden' : 'Menü einblenden';
}
function closeMobileNav() {
  document.body.classList.remove('nav-open');
  syncNavToggle();
}
function toggleNav() {
  if (narrowNav.matches) {
    document.body.classList.toggle('nav-open');
  } else {
    const collapsed = document.body.classList.toggle('nav-collapsed');
    localStorage.setItem(NAV_KEY, collapsed ? 'collapsed' : 'open');
  }
  syncNavToggle();
  if (narrowNav.matches && navVisible() && navEl) (navEl.querySelector('.nav-item.active') || navEl.querySelector('.nav-item'))?.focus({ preventScroll: true });
}
narrowNav.addEventListener('change', closeMobileNav);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && document.body.classList.contains('nav-open') && !document.querySelector('.modal-backdrop')) {
    closeMobileNav();
    navToggle?.focus();
  }
});

function buildSidebar() {
  navEl = h('nav', { 'aria-label': 'Hauptnavigation' });
  for (const sec of NAV) {
    const items = sec.items.filter((it) => !it.visible || it.visible());
    if (!items.length) continue;
    if (sec.section) navEl.append(h('div', { class: 'nav-section' }, sec.section));
    for (const it of items) {
      const p = navPath(it);
      navEl.append(h('a', {
        class: 'nav-item', href: `#${p}`, dataset: { path: p, match: (it.match || [p]).join('|') },
        // the current page does not fire hashchange: close the slide-in menu anyway
        onclick: () => { if (narrowNav.matches) closeMobileNav(); },
      }, icon(it.icon, 17), it.label));
    }
  }
  return h('aside', { class: 'sidebar', id: 'sidebar' }, navEl,
    h('div', { class: 'nav-footer' },
      h('div', null, `${appConfig.brand} Appliance ${appConfig.version || ''}`),
      context.list.length ? h('div', { class: 'faint mt-4' }, `${context.list.length} ${context.list.length === 1 ? 'Verbindung' : 'Verbindungen'}`) : null));
}

function buildSearch() {
  const input = h('input', { type: 'search', placeholder: 'Instanzen, IP-Adressen, Hosts, Seiten suchen …', 'aria-label': 'Globale Suche', autocomplete: 'off' });
  const results = h('div', { class: 'search-results hidden', role: 'listbox' });
  const wrap = h('div', { class: 'tb-search' }, icon('search', 15), input, h('kbd', null, '/'), results);
  let items = [];
  let active = 0;
  let fetched = 0;

  const hide = () => results.classList.add('hidden');
  const go = (href) => { hide(); input.value = ''; input.blur(); location.hash = href.replace(/^#/, ''); };

  function renderResults() {
    const q = input.value.trim().toLowerCase();
    if (!q) { hide(); return; }
    const data = hostView.rows(resources.data);
    const groups = [];
    const guests = resources.guests(data).filter((g) => [g.name, String(g.vmid), g.tags, ...(guestIps(g) || [])]
      .some((s) => String(s || '').toLowerCase().includes(q))).slice(0, 8);
    if (guests.length) {
      groups.push(['Instanzen', guests.map((g) => ({
        href: guestUrl(g), icon: g.type === 'lxc' ? 'container' : 'vm', label: guestName(g),
        meta: `${g.type === 'lxc' ? 'CT' : 'VM'} ${g.vmid} · ${g.node}`,
      }))]);
    }
    const nodes = resources.nodes(data).filter((n) => n.node.toLowerCase().includes(q)).slice(0, 4);
    if (nodes.length) groups.push(['Hosts', nodes.map((n) => ({ href: `#/node/${encodeURIComponent(n.node)}`, icon: 'cpu', label: n.node, meta: n.status }))]);
    const conns = can('appliance', 'Sys.Audit') ? context.list.filter((c) => !hostView.node || c.id === context.id).filter((c) => `${c.name} ${c.id}`.toLowerCase().includes(q)).slice(0, 4) : [];
    if (conns.length) groups.push(['Verbindungen', conns.map((c) => ({ href: `#/connection/${encodeURIComponent(c.id)}`, icon: 'globe', label: c.name, meta: c.kind === 'cluster' ? 'Cluster' : 'Host' }))]);
    const st = resources.storages(data).filter((s) => s.storage.toLowerCase().includes(q)).slice(0, 4);
    if (st.length) groups.push(['Speicher', st.map((s) => ({ href: `#/storage/${encodeURIComponent(s.node)}/${encodeURIComponent(s.storage)}`, icon: 'database', label: s.storage, meta: s.node }))]);
    const tenants = tenancy.operator ? tenancy.tenants.filter((t) => `${t.name} ${t.id}`.toLowerCase().includes(q)).slice(0, 4) : [];
    if (tenants.length) groups.push(['Mandanten', tenants.map((t) => ({ href: `#/tenant/${encodeURIComponent(t.id)}`, icon: 'building', label: t.name, meta: t.id }))]);
    const pages = PAGES().filter((p) => p.label.toLowerCase().includes(q)).slice(0, 5);
    if (pages.length) groups.push(['Seiten', pages.map((p) => ({ href: `#${p.path}`, icon: p.icon, label: p.label, meta: '' }))]);

    items = groups.flatMap(([, list]) => list);
    active = Math.min(active, Math.max(0, items.length - 1));
    results.replaceChildren();
    if (!items.length) {
      results.append(h('div', { class: 'search-empty' }, `Keine Treffer für „${input.value.trim()}“`));
    } else {
      let idx = 0;
      for (const [title, list] of groups) {
        results.append(h('div', { class: 'search-group' }, title));
        for (const it of list) {
          const i = idx++;
          const a = h('a', { class: ['search-item', i === active && 'active'], href: it.href, role: 'option' }, icon(it.icon, 15), h('span', { class: 'ellipsis' }, it.label), h('span', { class: 'meta' }, it.meta));
          a.addEventListener('click', (e) => { e.preventDefault(); go(it.href); });
          results.append(a);
        }
      }
    }
    results.classList.remove('hidden');
  }

  input.addEventListener('input', () => { active = 0; renderResults(); });
  input.addEventListener('focus', () => {
    if (Date.now() - fetched > 15000) { fetched = Date.now(); resources.refresh().then(renderResults).catch(() => {}); }
    renderResults();
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(items.length - 1, active + 1); renderResults(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); renderResults(); }
    else if (e.key === 'Enter') { e.preventDefault(); if (items[active]) go(items[active].href); }
    else if (e.key === 'Escape') { hide(); input.blur(); }
  });
  document.addEventListener('mousedown', (e) => { if (!wrap.contains(e.target)) hide(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) && !document.querySelector('.modal-backdrop')) {
      e.preventDefault();
      input.focus();
    }
  });
  return wrap;
}

function buildTaskButton() {
  const count = h('span', { class: 'tb-count hidden' });
  const b = h('button', { class: 'tb-btn', type: 'button', title: 'Aufgaben', 'aria-label': 'Aufgaben' }, icon('activity', 17), h('span', { class: 'tb-hide-sm' }, 'Aufgaben'), count);
  let tasks = [];
  onTasks((list) => {
    tasks = list;
    const running = hostView.rows(list).filter((t) => taskStatus(t).running).length;
    count.textContent = String(running);
    count.classList.toggle('hidden', !running);
  });
  b.addEventListener('click', () => {
    const body = h('div', { class: 'popover-body' });
    const list = hostView.rows(tasks).slice(0, 15);
    if (!list.length) body.append(h('div', { class: 'search-empty' }, 'Keine aktuellen Aufgaben.'));
    for (const t of list) {
      const st = taskStatus(t);
      body.append(h('div', {
        class: 'task-row', role: 'button', tabindex: '0',
        onclick: () => { closeFloating(); showTaskLog(t.upid); },
        onkeydown: (e) => { if (e.key === 'Enter') { closeFloating(); showTaskLog(t.upid); } },
      },
      st.running ? h('span', { class: 'spinner sm', style: { marginTop: '3px' } }) : statusEl('', st.kind),
      h('div', { class: 't-main' },
        h('div', { class: 't-title ellipsis' }, taskTitle(t)),
        h('div', { class: 't-sub' }, `${t.node} · ${displayUser(t.user)} · ${fmtRelative(t.starttime)}`)),
      st.running ? null : h('span', { class: 'small muted' }, st.label)));
    }
    const pop = h('div', { class: 'popover', role: 'dialog', 'aria-label': 'Aufgaben' },
      h('div', { class: 'popover-header' }, 'Letzte Aufgaben', h('a', { href: '#/tasks', class: 'small', onclick: () => closeFloating() }, 'Alle anzeigen')),
      body);
    showFloating(b, pop);
  });
  return b;
}

function buildUserMenu() {
  const b = h('button', { class: 'tb-btn', type: 'button', 'aria-haspopup': 'menu', 'aria-label': 'Benutzermenü' },
    h('span', { class: 'tb-avatar' }, initials(session.display || session.username)),
    h('span', { class: 'tb-hide-sm' }, session.display || session.username),
    icon('chevronDown', 14, 'muted'));
  b.addEventListener('click', () => {
    const dark = getTheme() === 'dark';
    const mt = myTenant();
    showMenu(b, [
      { node: h('div', { class: 'menu-user' }, h('b', null, session.display || session.username), h('span', null, mt ? `${mt.tenant.name} · ${TENANT_ROLES[mt.role].label}` : `${session.username} · Single Sign-on`)) },
      mt ? { label: 'Mein Mandant', icon: 'building', href: `#/tenant/${encodeURIComponent(mt.tenant.id)}` } : null,
      { label: 'Mein Konto', icon: 'user', href: '#/account' },
      { label: dark ? 'Helles Design' : 'Dunkles Design', icon: dark ? 'sun' : 'moon', onClick: () => setTheme(dark ? 'light' : 'dark') },
      'sep',
      { label: 'Abmelden', icon: 'logout', onClick: () => doLogout() },
    ].filter(Boolean));
  });
  return b;
}

function renderShell() {
  const themeBtn = h('button', { class: 'tb-btn tb-hide-sm', type: 'button', title: 'Design umschalten', 'aria-label': 'Design umschalten' }, icon(getTheme() === 'dark' ? 'sun' : 'moon', 17));
  themeBtn.addEventListener('click', () => {
    setTheme(getTheme() === 'dark' ? 'light' : 'dark');
    themeBtn.replaceChildren(icon(getTheme() === 'dark' ? 'sun' : 'moon', 17));
  });
  const mt = myTenant();
  navToggle = h('button', { class: 'tb-btn tb-menu-toggle', type: 'button', 'aria-label': 'Menü', 'aria-controls': 'sidebar', onclick: toggleNav }, icon('menu', 18));
  const topbar = h('header', { class: 'topbar' },
    navToggle,
    h('a', { class: 'brand', href: '#/dashboard', title: appConfig.brand }, h('span', { class: 'brand-mark' }), h('span', { class: 'brand-name' }, appConfig.brand)),
    mt ? h('a', { class: 'tb-tenant', href: `#/tenant/${encodeURIComponent(mt.tenant.id)}`, title: `Mandant ${mt.tenant.name}` }, icon('building', 15), h('span', { class: 'ellipsis' }, mt.tenant.name)) : null,
    h('div', { class: 'tb-scope' }),
    buildSearch(),
    h('div', { class: 'tb-right' },
      h('a', { class: 'tb-btn tb-hide-sm', href: '#/instances/new', title: 'Instanz erstellen' }, icon('plus', 17), 'Erstellen'),
      buildTaskButton(),
      themeBtn,
      h('span', { class: 'tb-sep tb-hide-sm' }),
      buildUserMenu()));
  contentHost = h('main', { class: 'main', id: 'main' });
  mount(app, topbar, buildSidebar(), h('div', { class: 'nav-backdrop', onclick: closeMobileNav }), contentHost);
  syncNavToggle();
}

function buildContextSelect() {
  const hosts = inventory.connections.flatMap((c) => (c.nodes || []).map((n) => ({ ...n, cid: c.id })))
    .sort((a, b) => a.node.localeCompare(b.node, 'de', { numeric: true }));
  function choose(node, id) {
    hostView.node = node;
    localStorage.setItem('pvecloud-host-view', node);
    const { path, query } = parseHash();
    if (['/instances', '/tasks'].includes(path)) {
      query.delete('node');
      history.replaceState(null, '', '#' + path + (query.size ? '?' + query : ''));
    }
    if (context.id === id) renderRoute();
    else setContext(id);
  }
  function picker(label, symbol, value, options, change) {
    const sel = h('select', { class: 'input tb-context', 'aria-label': label },
      options.map(([key, text]) => h('option', { value: key }, text)));
    sel.value = value;
    sel.title = label + ' · ' + sel.selectedOptions[0]?.textContent;
    sel.addEventListener('change', () => change(sel.value));
    return h('div', { class: 'tb-context-wrap' }, icon(symbol, 15), sel);
  }
  return [
    hosts.length > 1 || hostView.node ? picker('Hostfilter', 'server', hostView.node,
      [['', 'Alle Hosts'], ...hosts.map((n) => [n.node, n.node])],
      (node) => choose(node, hosts.find((n) => n.node === node)?.cid || context.id)) : null,
    context.list.length > 1 ? picker('Verbindung für Cluster-Einstellungen', 'globe', context.id,
      context.list.map((c) => [c.id, c.name]), (id) => choose('', id)) : null,
  ];
}

onContext(() => { if (session.username && contentHost) renderRoute(); });

/* ---------------- auth flow ---------------- */
function showLogin(message) {
  if (current) current.destroy();
  current = null;
  contentHost = null;
  navEl = null;
  closeAllModals();
  closeFloating();
  document.title = `Anmelden · ${appConfig.brand}`;
  renderLogin(app, { message, onSuccess: startApp });
}

async function startApp(opts = {}) {
  await Promise.all([loadTenancy(), loadConnections()]);
  if (!session.username) return;
  // first start: the setup wizard runs once, before the console is shown
  if (appConfig.setup === 'pending' && can('appliance', 'Sys.Modify')) {
    document.title = `Ersteinrichtung · ${appConfig.brand}`;
    renderSetupWizard(app, {
      onDone: async () => {
        await loadAppConfig();
        document.title = appConfig.brand;
        startApp({ firstRun: true });
      },
    });
    return;
  }
  renderShell();
  // fresh appliance: guide the administrator to the inventory first
  if ((opts.firstRun || !inventory.connections.length) && can('appliance', 'Sys.Modify')) {
    navigate(inventory.connections.length ? '/dashboard' : (opts.firstRun ? '/connections' : '/connections?add=1'), true);
    return;
  }
  renderRoute();
}

function doLogout() {
  logout();
  history.replaceState(null, '', '/#/dashboard');
  showLogin();
}

onAuthLost(() => {
  if (!session.username) return;
  logout();
  showLogin('Ihre Sitzung ist abgelaufen. Bitte melden Sie sich erneut an.');
});

window.addEventListener('hashchange', () => { if (session.username) renderRoute(); });

async function boot() {
  await loadAppConfig();
  document.title = appConfig.brand;
  let ok = false;
  try {
    ok = await restoreSession();
  } catch (e) {
    mount(app, h('div', { class: 'content', style: { maxWidth: '640px', margin: '10vh auto' } },
      errorBox(e, () => location.reload())));
    return;
  }
  if (ok) startApp(); else showLogin();
}

// expose small helpers for views without import cycles
window.pveCloud = {
  navigate,
  can,
  /** Reloads the tenant context (names, limits, usage). */
  reloadTenancy: () => loadTenancy(),
};

boot();

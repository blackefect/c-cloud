// Tasks: page, per-node/guest task tables, live task log viewer

import { h, mount, btn, card, pageHeader, createTable, openModal, statusEl, kv, segmented, emptyState, toastOk } from '../ui.js';
import { api, taskPath, displayUser } from '../api.js';
import { hostView, resources, refreshClusterTasks } from '../store.js';
import { parseUPID, taskTitle, taskLabel, taskStatus, fmtDate, fmtRelative, fmtDuration, downloadText, guestName } from '../util.js';

const enc = encodeURIComponent;

function guestRef(t) {
  if (!t.id || !/^\d+$/.test(String(t.id))) return t.id || '';
  const g = resources.data ? resources.guest(Number(t.id), undefined, { node: t.node }) : null;
  if (!g) return `ID ${t.id}`;
  return h('a', { href: `#/instance/${enc(g.node)}/${g.type}/${g.vmid}`, onclick: (e) => e.stopPropagation() }, `${guestName(g)} (${g.vmid})`);
}

function durationOf(t) {
  if (!t.starttime) return '';
  const end = t.endtime || Math.floor(Date.now() / 1000);
  return fmtDuration(Math.max(0, end - t.starttime));
}

function statusCell(t) {
  const s = taskStatus(t);
  return h('div', null, statusEl(s.label, s.kind, s.running),
    s.kind === 'err' && t.status ? h('div', { class: 'cell-sub ellipsis', style: { maxWidth: '280px' }, title: t.status }, t.status) : null);
}

function taskColumns({ showNode = true, showGuest = true } = {}) {
  return [
    { key: 'starttime', title: 'Start', sort: (t) => t.starttime, render: (t) => h('div', null, h('div', null, fmtDate(t.starttime)), h('div', { class: 'cell-sub' }, fmtRelative(t.starttime))) },
    { key: 'type', title: 'Aufgabe', sort: (t) => taskLabel(t.type), search: (t) => `${taskLabel(t.type)} ${t.type} ${t.id || ''}`, render: (t) => h('span', { class: 'cell-main' }, taskLabel(t.type)) },
    showGuest ? { key: 'id', title: 'Objekt', render: guestRef, search: (t) => String(t.id || '') } : null,
    showNode ? { key: 'node', title: 'Host', sort: true } : null,
    { key: 'user', title: 'Benutzer', sort: true, search: (t) => displayUser(t.user), render: (t) => displayUser(t.user) },
    { key: 'duration', title: 'Dauer', align: 'right', render: durationOf },
    { key: 'status', title: 'Status', sort: (t) => taskStatus(t).label, search: (t) => `${taskStatus(t).label} ${t.status || ''}`, render: statusCell },
  ].filter(Boolean);
}

/* ------------------------------------------------------------------------
   Task log modal
   ------------------------------------------------------------------------ */
export function openTaskLog(upid) {
  const info = parseUPID(upid);
  if (!info.node) return;
  const base = taskPath(upid);
  const logEl = h('pre', { class: 'log' }, 'Wird geladen …');
  const statusHost = h('div');
  let lines = [];
  let stopped = false;
  let timer = null;
  let follow = true;
  logEl.addEventListener('scroll', () => { follow = logEl.scrollTop + logEl.clientHeight >= logEl.scrollHeight - 30; });

  const stopBtn = btn('Aufgabe abbrechen', {
    kind: 'danger-outline', icon: 'stop',
    onClick: async () => { await api.del(base); toastOk('Abbruch angefordert'); poll(); },
  });
  const dlBtn = btn('Herunterladen', { icon: 'download', onClick: () => downloadText(`task-${info.type}-${info.id || info.node}-${info.starttime}.log`, lines.join('\n')) });

  const renderStatus = (st) => {
    const s = taskStatus({ ...st, status: st.status === 'running' ? undefined : st.exitstatus, endtime: st.status === 'stopped' ? 1 : 0 });
    mount(statusHost, kv([
      ['Aufgabe', taskTitle(info)],
      ['Status', statusEl(st.status === 'running' ? 'Läuft' : (st.exitstatus || s.label), st.status === 'running' ? 'info' : s.kind, st.status === 'running')],
      ['Host', info.node],
      ['Benutzer', displayUser(info.user)],
      ['Gestartet', fmtDate(info.starttime)],
      ['Dauer', st.status === 'running' ? fmtDuration(Math.floor(Date.now() / 1000) - info.starttime) : '–'],
    ]));
    stopBtn.classList.toggle('hidden', st.status !== 'running');
  };

  const poll = async () => {
    clearTimeout(timer);
    try {
      const [st, log] = await Promise.all([api.get(`${base}/status`), api.get(`${base}/log`, { start: 0, limit: 50000 })]);
      lines = (log || []).sort((a, b) => a.n - b.n).map((l) => l.t);
      logEl.textContent = lines.join('\n') || '(noch keine Ausgabe)';
      if (follow) logEl.scrollTop = logEl.scrollHeight;
      renderStatus(st);
      stopped = st.status === 'stopped';
    } catch (e) {
      logEl.textContent = `Fehler beim Laden: ${e.message}`;
    }
    if (!stopped && m.el.isConnected) timer = setTimeout(poll, 1500);
  };

  const m = openModal({
    title: taskTitle(info), icon: 'list', size: 'xl',
    body: h('div', { class: 'flex-col gap-16' }, statusHost, logEl),
    buttons: [stopBtn, dlBtn, h('span', { class: 'spacer' }), btn('Schließen', { kind: 'primary', onClick: () => m.close() })],
    onClose: () => clearTimeout(timer),
  });
  stopBtn.classList.add('hidden');
  poll();
}

/* ------------------------------------------------------------------------
   Task table for a node / guest
   ------------------------------------------------------------------------ */
export function taskTable({ node, vmid, limit = 100, title = 'Aufgaben' }) {
  let destroyed = false;
  let timer = null;
  const table = createTable({
    rowKey: (t) => t.upid,
    search: true, compact: true,
    defaultSort: { key: 'starttime', dir: 'desc' },
    onRowClick: (t) => openTaskLog(t.upid),
    empty: () => emptyState({ icon: 'list', title: 'Keine Aufgaben', text: 'Hier erscheinen Aktionen wie Starten, Stoppen oder Backups.' }),
    columns: taskColumns({ showNode: false, showGuest: !vmid }),
  });
  const load = async () => {
    try {
      const params = { limit, source: 'all' };
      if (vmid) params.vmid = vmid;
      table.setRows((await api.get(`/nodes/${enc(node)}/tasks`, params)) || []);
    } catch (e) { table.setError(e); }
    if (!destroyed) timer = setTimeout(load, 6000);
  };
  load();
  const el = card({ title, actions: [btn('Aktualisieren', { iconOnly: true, icon: 'refresh', size: 'sm', onClick: () => { clearTimeout(timer); return load(); } })], body: table.el, flush: true });
  return { el, destroy: () => { destroyed = true; clearTimeout(timer); } };
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
export default async function tasksPage(ctx) {
  ctx.setTitle('Aufgaben');
  let filterMode = ctx.query.get('filter') || 'all';
  let nodeFilter = hostView.node || ctx.query.get('node') || '';
  const nodeSel = h('select', { class: 'input', style: { width: 'auto', minWidth: '140px' }, 'aria-label': 'Host' }, h('option', { value: '' }, 'Alle Hosts'));
  nodeSel.hidden = !!hostView.node;
  nodeSel.addEventListener('change', () => { nodeFilter = nodeSel.value; ctx.setQuery({ filter: filterMode, node: nodeFilter || null }); load(); });
  const seg = segmented([['all', 'Alle'], ['running', 'Laufend'], ['errors', 'Fehler']], filterMode, (v) => { filterMode = v; ctx.setQuery({ filter: v, node: nodeFilter || null }); table.rerender(); }, { size: 'sm' });

  const table = createTable({
    rowKey: (t) => t.upid,
    search: true, searchPlaceholder: 'Aufgaben durchsuchen …',
    defaultSort: { key: 'starttime', dir: 'desc' },
    onRowClick: (t) => openTaskLog(t.upid),
    toolbar: h('div', { class: 'flex' }, seg, nodeSel),
    filter: (t) => {
      const s = taskStatus(t);
      if (filterMode === 'running' && !s.running) return false;
      if (filterMode === 'errors' && s.kind !== 'err' && s.kind !== 'warn') return false;
      return true;
    },
    empty: () => emptyState({ icon: 'list', title: 'Keine Aufgaben gefunden' }),
    columns: taskColumns(),
  });

  const load = async () => {
    try {
      const nodes = (await api.get('/nodes')) || [];
      if (nodeSel.options.length === 1) {
        for (const n of nodes.map((x) => x.node).sort()) nodeSel.append(h('option', { value: n }, n));
        nodeSel.value = nodeFilter;
      }
      const targets = nodes.filter((n) => n.status === 'online' && (!nodeFilter || n.node === nodeFilter));
      const lists = await Promise.all(targets.map((n) => api.get(`/nodes/${enc(n.node)}/tasks`, { limit: 500, source: 'all' }).catch(() => [])));
      table.setRows(lists.flat());
      refreshClusterTasks();
    } catch (e) { table.setError(e); }
  };

  mount(ctx.el,
    pageHeader({
      title: 'Aufgaben', subtitle: 'Alle Vorgänge auf den Hosts – klicken Sie auf eine Aufgabe, um das Protokoll zu sehen',
      actions: [btn('Aktualisieren', { icon: 'refresh', onClick: load })],
    }),
    card({ body: table.el, flush: true }));
  ctx.poll(load, 8000);
}

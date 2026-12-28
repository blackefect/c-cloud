// Docker: page of a container with log, usage and console; form for its settings

import {
  h, mount, btn, iconBtn, menuButton, card, cell2, faint, badge, createTable, formDialog, confirmAction, alertBox, errorBox, emptyState, loading, tabsNav, pageHeader, kv,
  copyInline, switchToggle, toastOk,
} from '/assets/js/ui.js';
import { cloud } from '/assets/js/api.js';
import { loadStyle } from '/assets/js/plugins.js';
import { timeChart } from '/assets/js/charts.js';
import { debounce, download, enc, fmtBytes, fmtDate, fmtPct, fmtRate, isIp4 } from '/assets/js/util.js';
import { act, apiOf, containerHref, containerMenu, engine, findEntry, findUpdates, isRunning, modify, portLink, runJob, stackHref, stateEl, updateContainers } from './client.js';
import { containerRows, duplicate, fromForm, hidden, imageName, parseBinds, parsePairs, parsePorts, PROJECT, rates, shortId, splitWords, toForm } from './model.js';

const mono = (text) => h('span', { class: 'mono small', style: { overflowWrap: 'anywhere' } }, text);
const time = (iso) => (iso && !iso.startsWith('0001') ? fmtDate(Date.parse(iso) / 1000) : null);

/* ------------------------------------------------------------------------
   Create, edit, duplicate
   ------------------------------------------------------------------------ */
const RESTART = [['no', 'Nie'], ['unless-stopped', 'Immer, außer er wurde gestoppt'], ['always', 'Immer'], ['on-failure', 'Nur nach einem Fehler']];
const check = (parse) => (v) => { try { parse(v); return null; } catch (e) { return e.message; } };

/** Form for a new container on `host` or – with `source` – for changing (`copy`: duplicating) one; `done(name)` after success. */
export async function containerDialog(host, { source, copy, image, done }) {
  const { id } = host;
  const api = engine(id);
  const [networks, images, blueprint] = await Promise.all([api.get('networks'), api.get('images/json'), source ? cloud.get(`${apiOf(id)}/blueprint/${source.id}`) : null]);
  const base = blueprint && copy ? duplicate(blueprint) : blueprint;
  const kept = base ? hidden(base) : [];
  const change = source && !copy;
  const more = (v) => v.more;
  const fields = [
    change && source.stack ? { type: 'info', content: alertBox('warning', `Dieser Container gehört zum Stack „${source.stack}“. Beim nächsten Bereitstellen des Stacks gelten wieder die Angaben der Compose-Datei.`) } : null,
    { name: 'name', label: 'Name', required: true, half: true, placeholder: 'web', pattern: /^[a-zA-Z0-9][\w.-]*$/, patternMsg: 'Buchstaben, Ziffern, _ . -' },
    { name: 'image', label: 'Image', required: true, half: true, placeholder: 'nginx:alpine', value: image, suggest: images.flatMap((i) => i.RepoTags || []).map((t) => [t]) },
    { name: 'pull', type: 'checkbox', label: 'Neueste Version des Images laden' },
    { name: 'ports', label: 'Veröffentlichte Ports', type: 'textarea', mono: true, rows: 3, half: true, optional: true, placeholder: '8080:80\n127.0.0.1:5432:5432\n53:53/udp', help: 'Je Zeile Host:Container, auch mit IP oder Bereichen.', validate: check(parsePorts) },
    { name: 'volumes', label: 'Volumes und Ordner', type: 'textarea', mono: true, rows: 3, half: true, optional: true, placeholder: 'daten:/var/lib/daten\n/srv/web:/usr/share/nginx/html:ro', help: 'Je Zeile Volume oder Ordner:Pfad im Container.', validate: check(parseBinds) },
    { name: 'env', label: 'Umgebungsvariablen', type: 'textarea', mono: true, rows: 4, optional: true, placeholder: 'TZ=Europe/Berlin', help: 'Je Zeile NAME=Wert.', validate: check(parsePairs) },
    { name: 'network', label: 'Netzwerk', type: 'select', half: true, options: networks.map((n) => [n.Name, n.Name === 'host' ? 'host – Netzwerk des Hosts' : n.Name === 'none' ? 'none – kein Netzwerk' : `${n.Name} (${n.Driver})`]) },
    { name: 'restart', label: 'Automatisch starten', type: 'select', half: true, options: RESTART },
    { name: 'more', type: 'checkbox', label: 'Erweiterte Einstellungen' },
    { name: 'command', label: 'Befehl', half: true, optional: true, showIf: more, validate: check(splitWords), help: 'Leer: Vorgabe des Images.' },
    { name: 'entrypoint', label: 'Entrypoint', half: true, optional: true, showIf: more, validate: check(splitWords) },
    { name: 'cpus', label: 'CPU-Limit (Kerne)', type: 'number', min: 0.01, step: 'any', half: true, optional: true, showIf: more, placeholder: 'unbegrenzt' },
    { name: 'memory', label: 'RAM-Limit (MiB)', type: 'number', min: 6, half: true, optional: true, showIf: more, placeholder: 'unbegrenzt' },
    { name: 'user', label: 'Benutzer', half: true, optional: true, showIf: more, placeholder: '1000:1000' }, { name: 'workdir', label: 'Arbeitsverzeichnis', half: true, optional: true, showIf: more, placeholder: '/app' },
    { name: 'hostname', label: 'Hostname', half: true, optional: true, showIf: more }, { name: 'caps', label: 'Zusätzliche Rechte (Capabilities)', half: true, optional: true, showIf: more, placeholder: 'NET_ADMIN SYS_TIME' },
    { name: 'devices', label: 'Geräte des Hosts', type: 'textarea', mono: true, rows: 2, half: true, optional: true, showIf: more, placeholder: '/dev/ttyUSB0', validate: check((v) => fromForm({ ...toForm({}), devices: v })) },
    { name: 'labels', label: 'Labels', type: 'textarea', mono: true, rows: 2, half: true, optional: true, showIf: more, placeholder: 'traefik.enable=true', validate: check(parsePairs) },
    { name: 'privileged', type: 'checkbox', label: 'Privilegiert', showIf: more, help: 'Der Container hat vollen Zugriff auf den Host. Nur für Images, denen Sie vertrauen.' },
    { name: 'init', type: 'checkbox', label: 'Init-Prozess (--init)', showIf: more }, { name: 'tty', type: 'checkbox', label: 'Terminal zuweisen (-it)', showIf: more, help: 'Für Images, die sonst sofort enden, etwa eine Shell.' },
    kept.length ? { type: 'info', content: `Unverändert übernommen, hier nicht änderbar: ${kept.join(', ')}.` } : null,
  ];
  const values = toForm(base || { HostConfig: { RestartPolicy: { Name: 'unless-stopped' } }, Image: image });
  const result = await formDialog({
    title: change ? `${source.name} bearbeiten` : copy ? `${source.name} duplizieren` : `Container auf ${host.name} erstellen`, icon: 'container', size: 'lg', submitText: change ? 'Neu erstellen' : 'Erstellen', values, fields,
    intro: change ? 'Docker kann diese Einstellungen nicht im laufenden Betrieb ändern: Der Container wird durch einen neuen ersetzt. Schlägt das fehl, läuft der alte weiter.' : null,
    onSubmit: (_v, form) => {
      const v = form.getValues({ all: true });
      const container = fromForm(v, base || {});
      return { start: () => cloud.post(change ? `${apiOf(id)}/recreate/${source.id}` : `${apiOf(id)}/containers`, { container, pull: v.pull }), name: v.name };
    },
  });
  if (!result) return;
  if (await runJob(id, result.start(), { done: change ? `${result.name} neu erstellt` : `${result.name} erstellt und gestartet` })) await done(result.name);
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
export async function containerPage(ctx) {
  const { id, cid } = ctx.params;
  const { entry } = await findEntry(ctx);
  if (!ctx.alive) return;
  if (!entry) { ctx.openPage('/docker'); return; }
  const api = engine(id);
  const name = decodeURIComponent(cid);
  const [head, body, problem] = [h('div'), h('div'), h('div')];
  const tabs = modify() ? [['details', 'Details'], ['logs', 'Protokoll'], ['stats', 'Auslastung'], ['console', 'Konsole']] : [['details', 'Details'], ['stats', 'Auslastung']];
  const tab = tabs.some(([t]) => t === ctx.params.tab) ? ctx.params.tab : 'details';
  let [view, shown, outdated] = [null, '', new Set()];

  const reload = (renamed) => { if (ctx.alive) { if (renamed && renamed !== name) ctx.openPage(`/docker/${id}/container/${enc(renamed)}`); else return load(); } return undefined; };
  async function load() {
    let data;
    try { data = await api.get(`containers/${enc(name)}/json`); } catch (e) {
      if (!ctx.alive) return;
      if (view) mount(problem, errorBox(e, load)); else mount(ctx.el, pageHeader({ title: name, crumbs: crumbs(name) }), errorBox(e, () => ctx.openPage(ctx.path)));
      return;
    }
    if (!ctx.alive) return;
    mount(problem);
    const { State: state } = data;
    const health = state.Health && state.Health.Status !== 'none' ? ` (${state.Health.Status === 'starting' ? 'health: starting' : state.Health.Status})` : '';
    const c = {
      host: entry, id: data.Id, name: data.Name.replace(/^\//, ''), image: data.Config.Image, state: state.Status, stack: data.Config.Labels?.[PROJECT] || '',
      status: state.Status === 'exited' ? `Exited (${state.ExitCode})` : `Up${health}`, data,
    };
    if (view && shown !== c.id) { ctx.openPage(ctx.path); return; } // replaced by a new one: its log, usage and console start over
    shown = c.id;
    ctx.setTitle(c.name);
    mount(head, pageHeader({
      title: c.name, icon: 'container', status: outdated.has(c.id) ? [stateEl(c), badge('Update verfügbar', 'info')] : stateEl(c), crumbs: crumbs(c.name, c.stack),
      subtitle: ['Container', h('span', { class: 'sep' }), imageName(c.image), h('span', { class: 'sep' }), h('a', { href: `#/docker/${id}` }, `Host ${entry.name}`), c.stack ? [h('span', { class: 'sep' }), 'Stack ', h('a', { href: stackHref(id, c.stack) }, c.stack)] : null],
      actions: modify() ? [
        outdated.has(c.id) ? btn('Aktualisieren', { kind: isRunning(c) ? 'primary' : '', icon: 'download', title: 'Neues Image laden und Container damit ersetzen', onClick: () => updateContainers(c, () => reload()) }) : null,
        isRunning(c) ? btn('Stoppen', { icon: 'stop', onClick: () => act(c, 'stop', load) }) : btn('Starten', { kind: 'primary', icon: 'play', onClick: () => act(c, 'start', load) }),
        isRunning(c) ? btn('Neu starten', { icon: 'restart', onClick: () => act(c, 'restart', load) }) : null,
        btn('Bearbeiten', { icon: 'edit', onClick: () => containerDialog(entry, { source: c, done: reload }) }),
        menuButton('Aktionen', () => containerMenu(c, reload, () => { if (ctx.alive) ctx.openPage('/docker'); })),
      ] : null,
    }), tabsNav(tabs.map(([t, label]) => ({ id: t, label, href: containerHref(id, c, t === 'details' ? '' : t) })), tab));
    if (!view) {
      mount(body, loading());
      view = TABS[tab]({ ctx, entry, id, api, load }, c);
      mount(body, view.el);
    }
    await view.update?.(c);
  }
  const crumbs = (last, stack) => [['Docker', '#/docker'], ...(stack ? [[stack, stackHref(id, stack)]] : []), [last]];
  mount(ctx.el, head, problem, body);
  ctx.poll(load, 5000);
  findUpdates(id).then((found) => { outdated = new Set(found.outdated); if (ctx.alive && outdated.has(shown)) load(); }, () => {});
}

const TABS = { details: detailsTab, logs: logsTab, stats: statsTab, console: consoleTab };

/* ---------------------------------------------------------------- details */
const small = (columns, rows, empty, rowKey) => { const t = createTable({ rowKey, footer: false, compact: true, columns, empty }); t.setRows(rows); return t.el; };
const SENSITIVE = /pass|secret|token|key|credential|auth/i;

function detailsTab({ entry, id, api, load }) {
  const el = h('div', { class: 'flex-col gap-16' });
  let [reveal, shown] = [false, ''];

  const connectDialog = async (c) => {
    const nets = (await api.get('networks')).filter((n) => !['host', 'none', 'ingress'].includes(n.Name) && !c.data.NetworkSettings.Networks[n.Name]);
    if (!nets.length) { toastOk('Der Container ist bereits mit allen Netzwerken verbunden'); return; }
    await formDialog({
      title: 'Mit Netzwerk verbinden', icon: 'network', submitText: 'Verbinden', done: 'Netzwerk verbunden',
      fields: [
        { name: 'network', label: 'Netzwerk', type: 'select', options: nets.map((n) => [n.Id, `${n.Name} (${n.Driver})`]) },
        { name: 'ip', label: 'Feste IP-Adresse', optional: true, half: true, validate: (v) => (isIp4(v) ? null : 'Ungültige IPv4-Adresse'), help: 'Nur in Netzwerken mit selbst gewähltem Subnetz.' },
        { name: 'alias', label: 'Zusätzlicher Name im Netzwerk', optional: true, half: true, pattern: /^[\w.-]+$/ },
      ],
      onSubmit: async (v) => { await api.post(`networks/${v.network}/connect`, { Container: c.id, EndpointConfig: { ...(v.ip && { IPAMConfig: { IPv4Address: v.ip } }), ...(v.alias && { Aliases: [v.alias] }) } }); await load(); },
    });
  };

  const update = (c) => {
    const { data } = c;
    const { Config: config, HostConfig: host, State: state } = data;
    const key = JSON.stringify([data, reveal]);
    if (key === shown) return;
    shown = key;
    const [row] = containerRows([{ Id: c.id, Ports: Object.entries(data.NetworkSettings.Ports || {}).flatMap(([p, list]) => (list || []).map((b) => ({ IP: b.HostIp, PublicPort: Number(b.HostPort), PrivatePort: Number(p.split('/')[0]), Type: p.split('/')[1] }))) }]);
    const lastCheck = state.Health?.Log?.at(-1);
    const limits = [host.NanoCpus ? `${host.NanoCpus / 1e9} Kerne` : null, host.Memory ? `${fmtBytes(host.Memory)} RAM` : null].filter(Boolean).join(', ');
    const env = (config.Env || []).map((e) => { const at = e.indexOf('='); return { name: at < 0 ? e : e.slice(0, at), value: at < 0 ? '' : e.slice(at + 1) }; });
    const labels = Object.entries(config.Labels || {});
    mount(el,
      state.Error || state.OOMKilled ? alertBox('danger', state.OOMKilled ? 'Der Container wurde beendet, weil er mehr Arbeitsspeicher wollte, als er darf.' : state.Error, 'Letzter Fehler') : null,
      lastCheck && state.Health.Status === 'unhealthy' ? alertBox('warning', lastCheck.Output.trim() || `Code ${lastCheck.ExitCode}`, 'Die Zustandsprüfung schlägt fehl') : null,
      h('div', { class: 'grid grid-2', style: { alignItems: 'start' } },
        card({ title: 'Container', body: kv([
          ['ID', copyInline(shortId(c.id))], ['Image', h('span', null, c.image, ' ', faint(shortId(data.Image)))], ['Gestartet', time(state.StartedAt)], isRunning(c) ? null : ['Beendet', time(state.FinishedAt)], ['Erstellt', time(data.Created)],
          ['Automatisch starten', RESTART.find(([v]) => v === (host.RestartPolicy?.Name || 'no'))?.[1]], data.RestartCount ? ['Neustarts durch Docker', data.RestartCount] : null,
          ['Befehl', mono([data.Path, ...(data.Args || [])].join(' '))], config.User ? ['Benutzer', config.User] : null, config.WorkingDir ? ['Arbeitsverzeichnis', mono(config.WorkingDir)] : null,
          ['Limits', limits || 'keine'], host.Privileged ? ['Privilegiert', 'Ja – voller Zugriff auf den Host'] : null, host.CapAdd?.length ? ['Zusätzliche Rechte', host.CapAdd.join(', ')] : null,
        ]) }),
        h('div', { class: 'flex-col gap-16' },
          card({ title: 'Ports', body: row.ports.length ? h('div', { class: 'dk-ports', style: { maxWidth: 'none' } }, row.ports.map((p) => portLink(entry, p))) : faint(host.NetworkMode === 'host' ? 'Der Container verwendet das Netzwerk des Hosts.' : 'Keine Ports veröffentlicht') }),
          card({
            title: 'Netzwerke', flush: true, actions: modify() && !['host', 'none'].includes(host.NetworkMode) && !host.NetworkMode.startsWith('container:') ? btn('Verbinden', { size: 'sm', icon: 'plus', onClick: () => connectDialog(c) }) : null,
            body: small([
              { key: 'name', title: 'Netzwerk', render: (n) => cell2(n.name, n.Aliases?.filter((a) => a !== shortId(c.id)).join(', ')) }, { key: 'IPAddress', title: 'IP-Adresse', render: (n) => (n.IPAddress ? copyInline(n.IPAddress) : null) },
              { key: 'MacAddress', title: 'MAC', className: 'col-lg', render: (n) => (n.MacAddress ? mono(n.MacAddress) : null) },
              modify() ? { key: 'x', className: 'col-actions', render: (n) => (['host', 'none'].includes(n.name) ? '' : iconBtn('Trennen', 'x', () => confirmAction({ title: `Von ${n.name} trennen?`, message: 'Bestehende Verbindungen über dieses Netzwerk brechen ab.', confirmText: 'Trennen', done: 'Netzwerk getrennt' }, async () => { await api.post(`networks/${n.NetworkID}/disconnect`, { Container: c.id }); await load(); }))) } : null,
            ], Object.entries(data.NetworkSettings.Networks || {}).map(([name, n]) => ({ ...n, name })), 'Mit keinem Netzwerk verbunden', (n) => n.name),
          }))),
      card({ title: 'Volumes und Ordner', flush: true, body: small([
        { key: 'Destination', title: 'Pfad im Container', render: (m) => mono(m.Destination) },
        { key: 'Type', title: 'Art', render: (m) => ({ bind: 'Ordner des Hosts', volume: 'Volume', tmpfs: 'Arbeitsspeicher' }[m.Type] || m.Type) },
        { key: 'Source', title: 'Quelle', render: (m) => (m.Type === 'volume' ? cell2(m.Name, null, `#/docker/${id}/volumes`) : m.Source ? mono(m.Source) : null) }, { key: 'RW', title: 'Zugriff', render: (m) => (m.RW ? 'Lesen und schreiben' : 'Nur lesen') },
      ], data.Mounts || [], 'Keine Volumes oder Ordner eingebunden', (m) => m.Destination) }),
      env.length ? card({
        title: 'Umgebungsvariablen', flush: true, actions: modify() && env.some((e) => SENSITIVE.test(e.name)) ? switchToggle(reveal, (on) => { reveal = on; update(c); }, { label: 'Geheime Werte anzeigen' }) : null,
        body: small([{ key: 'name', title: 'Name', render: (e) => mono(e.name) }, { key: 'value', title: 'Wert', render: (e) => (SENSITIVE.test(e.name) && !reveal ? faint('••••••') : e.value ? mono(e.value) : null) }], env, '', (e) => e.name),
      }) : null,
      labels.length ? h('details', { class: 'card' }, h('summary', { class: 'card-header', style: { cursor: 'pointer' } }, h('div', { class: 'card-title' }, `Labels (${labels.length})`)),
        small([{ key: 'name', title: 'Name', render: ([k]) => mono(k) }, { key: 'value', title: 'Wert', render: ([, v]) => mono(v) }], labels, '', ([k]) => k)) : null);
  };
  return { el, update };
}

/* ---------------------------------------------------------------- log */
const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\r/g;

function logsTab({ ctx, id }, c) {
  const pre = h('pre', { class: 'log dk-log', tabindex: '0' });
  let [lines, tail, times, follow, term] = [[], '500', false, true, ''];
  const local = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

  const render = (l) => {
    const at = term ? l.text.toLowerCase().indexOf(term) : -1;
    const text = at < 0 ? l.text : [l.text.slice(0, at), h('mark', null, l.text.slice(at, at + term.length)), l.text.slice(at + term.length)];
    return h('div', null, times ? h('span', { class: 'time' }, `${l.time ? local.format(new Date(l.time)) : ''}  `) : null, text);
  };
  const matches = (l) => !term || l.text.toLowerCase().includes(term);
  const show = (fresh) => {
    const atEnd = !fresh || pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 40;
    if (!fresh || !pre.querySelector('div')) mount(pre);
    pre.append(...(fresh || lines).filter(matches).map(render));
    while (pre.childNodes.length > 20000) pre.firstChild.remove();
    if (!pre.childNodes.length) pre.textContent = lines.length ? 'Keine Treffer für die Suche.' : 'Noch keine Ausgaben.';
    if (atEnd) pre.scrollTop = pre.scrollHeight;
  };
  const read = async (query) => {
    const { text } = await cloud.get(`${apiOf(id)}/logs/${c.id}`, query);
    let stamp = '';
    return text.split('\n').filter(Boolean).map((l) => {
      const at = /^\d{4}-\d\d-\d\dT[\d:.]+Z /.test(l) ? l.indexOf(' ') : 0;
      if (at) stamp = l.slice(0, at);
      return { time: stamp, text: (at ? l.slice(at + 1) : l).replace(ANSI, '') };
    });
  };
  const load = async () => {
    try { lines = await read({ tail }); if (ctx.alive) show(); } catch (e) { if (ctx.alive) mount(pre, h('span', { class: 'err' }, e.message)); }
  };
  const poll = async () => {
    if (!follow) return;
    // Lines of the two outputs are not always stored in the order of their times: read a little of the past again and leave out what is known
    const newest = lines.reduce((max, l) => (l.time > max ? l.time : max), '');
    const rows = await read(newest ? { since: ((Date.parse(newest) - 250) / 1000).toFixed(3), tail: 20000 } : { tail });
    const known = new Set(lines.map((l) => l.time + l.text));
    const fresh = rows.filter((l) => !known.has(l.time + l.text) && (!lines.length || l.time >= lines[0].time));
    if (!ctx.alive || !fresh.length) return;
    lines.push(...fresh);
    if (lines.length > 20000) lines = lines.slice(-20000);
    show(fresh);
  };
  load().then(() => ctx.alive && ctx.poll(poll, 2000));
  return {
    el: h('div', null, h('div', { class: 'dk-bar' },
      h('input', { class: 'input', type: 'search', placeholder: 'Zeilen filtern …', 'aria-label': 'Zeilen filtern', oninput: debounce((e) => { term = e.target.value.trim().toLowerCase(); show(); }, 150) }),
      h('select', { class: 'input', 'aria-label': 'Anzahl der Zeilen', value: tail, onchange: (e) => { tail = e.target.value; load(); } }, ['100', '500', '2000', '10000'].map((n) => h('option', { value: n }, `Letzte ${n} Zeilen`))),
      switchToggle(follow, (on) => { follow = on; }, { label: 'Live' }), switchToggle(times, (on) => { times = on; show(); }, { label: 'Zeitstempel' }), h('span', { class: 'spacer' }),
      btn('Herunterladen', { size: 'sm', icon: 'download', onClick: () => download(`${c.name}.log`, lines.map((l) => `${l.time} ${l.text}`).join('\n')) })), pre),
  };
}

/* ---------------------------------------------------------------- usage */
function statsTab({ ctx, id, api }, c) {
  const chart = (kind, ...series) => timeChart({ kind, height: 170, series: series.map(([key, label], i) => ({ key, label, color: `var(--series-${i + 1})` })) });
  const charts = [
    ['CPU', 'Anteil an allen Kernen des Hosts', chart('percent', ['share', 'CPU'])], ['Arbeitsspeicher', null, chart('bytes', ['memory', 'Belegt'])],
    ['Netzwerk', null, chart('rate', ['rx', 'Eingehend'], ['tx', 'Ausgehend'])], ['Datenträger', null, chart('rate', ['read', 'Lesen'], ['write', 'Schreiben'])],
  ];
  ctx.onCleanup(() => charts.forEach(([, , x]) => x.destroy()));
  const [idle, top, grid] = [h('div'), h('div'), h('div', { class: 'grid grid-2' })];
  const values = charts.map(([title, subtitle, x]) => { const now = h('span', { class: 'strong' }); grid.append(card({ title, subtitle, actions: now, body: x.el })); return now; });
  let [last, history, state] = [null, [], c.state];
  ctx.poll(async () => {
    if (state !== 'running') { mount(idle, card({ body: emptyState({ icon: 'activity', title: 'Der Container läuft nicht', text: 'Auslastung gibt es nur von laufenden Containern.' }) })); grid.classList.add('hidden'); mount(top); last = null; return; }
    mount(idle);
    grid.classList.remove('hidden');
    const now = await cloud.get(`${apiOf(id)}/stats`, { ids: shortId(c.id) });
    if (!ctx.alive) return;
    const row = rates(last, now)[shortId(c.id)];
    last = now;
    if (!row) return;
    history = [...history.slice(-300), { time: now.time, ...row }];
    const limited = c.data.HostConfig.Memory > 0;
    charts.forEach(([, , x], i) => x.update(history, i === 1 && limited ? { value: row.limit, label: 'Limit' } : null));
    [fmtPct(row.share), `${fmtBytes(row.memory)}${limited ? ` / ${fmtBytes(row.limit)}` : ''}`, `${fmtRate(row.rx)} / ${fmtRate(row.tx)}`, `${fmtRate(row.read)} / ${fmtRate(row.write)}`].forEach((text, i) => { values[i].textContent = text; });
  }, 3000);
  if (modify()) {
    ctx.poll(async () => {
      if (state !== 'running') return;
      const { Titles: titles, Processes: rows } = await api.get(`containers/${c.id}/top`);
      if (ctx.alive) mount(top, card({ title: `Prozesse (${rows.length})`, flush: true, body: small(titles.map((title, i) => ({ key: String(i), title, render: (r) => mono(r[i]) })), rows, 'Keine Prozesse', (r) => r[1]) }));
    }, 6000);
  }
  return { el: h('div', { class: 'flex-col gap-16' }, idle, grid, top), update(next) { state = next.state; c = next; } };
}

/* ---------------------------------------------------------------- console */
function consoleTab({ ctx, id }, c) {
  const [screen, note] = [h('div', { class: 'dk-terminal' }), h('div')];
  const [cmd, user] = [['Befehl', 'Shell (automatisch)'], ['Benutzer', 'Vorgabe des Images']].map(([label, placeholder]) => h('input', { class: 'input', placeholder, 'aria-label': label, title: label, autocomplete: 'off', spellcheck: 'false' }));
  let [socket, term, fit] = [null, null, null];
  const size = () => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ resize: [term.cols, term.rows] })); };

  async function open() {
    if (!term) {
      await Promise.all([loadStyle('/plugins/docker/xterm.css'), import('./xterm.js'), import('./xterm-fit.js')]);
      if (!ctx.alive) return;
      term = new window.Terminal({ fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono'), fontSize: 13, cursorBlink: true, scrollback: 5000, theme: { background: '#0b0f14', foreground: '#d5dce5' } });
      fit = new window.FitAddon.FitAddon();
      term.loadAddon(fit);
      term.open(screen);
      const watch = new ResizeObserver(() => fit.fit());
      watch.observe(screen);
      const encoder = new TextEncoder();
      term.onData((data) => { if (socket?.readyState === WebSocket.OPEN) socket.send(encoder.encode(data)); });
      term.onResize(size);
      ctx.onCleanup(() => { watch.disconnect(); socket?.close(); term.dispose(); });
    }
    socket?.close();
    term.reset();
    fit.fit();
    mount(note);
    const query = new URLSearchParams(Object.entries({ cmd: cmd.value.trim(), user: user.value.trim() }).filter(([, v]) => v));
    const own = socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}${apiOf(id)}/console/${c.id}?${query}`);
    let problem = '';
    own.binaryType = 'arraybuffer';
    own.onopen = () => { size(); term.focus(); };
    own.onmessage = (e) => { if (typeof e.data === 'string') problem = JSON.parse(e.data).error; else if (own === socket) term.write(new Uint8Array(e.data)); };
    own.onclose = () => {
      if (own !== socket || !ctx.alive) return;
      mount(note, alertBox(problem ? 'danger' : 'info', problem || 'Die Sitzung ist beendet.', null, [btn('Neu verbinden', { size: 'sm', icon: 'refresh', onClick: open })]));
    };
  }
  if (c.state === 'running') open().catch((e) => mount(note, errorBox(e)));
  else mount(note, alertBox('info', 'Die Konsole ist nur bei laufendem Container verfügbar.'));
  return { el: h('div', null, h('div', { class: 'dk-bar' }, cmd, user, btn('Verbinden', { size: 'sm', icon: 'terminal', onClick: open })), note, screen) };
}

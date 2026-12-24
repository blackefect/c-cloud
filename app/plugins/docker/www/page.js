// Docker: overview, containers, stacks, images, volumes and networks of a host

import {
  h, mount, btn, iconBtn, moreMenu, menuButton, refreshBtn, card, cell2, faint, badge, statusEl, createTable, formDialog, confirmAction, errorBox, emptyState, stat, meter, tabsNav,
  pageHeader, kv, icon, copyInline, switchToggle, toastOk,
} from '/assets/js/ui.js';
import { cloud } from '/assets/js/api.js';
import { devicePicker } from '/assets/js/views/devices.js';
import { enc, fmtBytes, fmtDate, fmtPct, fmtRelative, groupBy, isCidr4, isCidr6, isIp4, isIp6, sumBy } from '/assets/js/util.js';
import { act, apiOf, containerHref, containerIcon, containerMenu, engine, isRunning, modify, portLink, recreate, removeContainers, runJob, stackHref, stateEl } from './client.js';
import { connect, KINDS, remove } from './connect.js';
import { containerDialog } from './container.js';
import { stackMenu } from './stack.js';
import { containerRows, imageName, isAnonymous, isId, rates, shortId, sinceText } from './model.js';

const TABS = [['overview', 'Übersicht'], ['containers', 'Container'], ['stacks', 'Stacks'], ['images', 'Images'], ['volumes', 'Volumes'], ['networks', 'Netzwerke']];

export async function dockerPage(ctx) {
  ctx.setTitle('Docker');
  const entries = await cloud.get('/cloud/docker');
  if (!ctx.alive) return;
  const tab = TABS.some(([id]) => id === ctx.params.tab) ? ctx.params.tab : 'overview';
  const open = (id, t = 'overview') => ctx.openPage(`/docker/${id}/${t}`);
  const add = async () => { const saved = await connect(); if (saved) open(saved.id); };
  const entry = entries.find((e) => e.id === ctx.params.id) || entries[0];
  if (!entry) {
    mount(ctx.el, pageHeader({ title: 'Docker' }), card({ body: emptyState({
      icon: 'container', title: 'Noch kein Docker-Host verbunden', text: 'Container, Compose-Stacks, Images, Volumes und Netzwerke mehrerer Docker-Hosts an einer Stelle verwalten – ohne Agent auf den Hosts.',
      action: modify() ? btn('Docker-Host hinzufügen', { kind: 'primary', icon: 'plus', onClick: add }) : null,
    }) }));
    return;
  }

  const problem = h('div');
  const view = VIEWS[tab]({ ctx, entry, id: entry.id, api: engine(entry.id), load });
  async function load() {
    try {
      await view.load();
      if (ctx.alive) mount(problem);
    } catch (e) {
      if (ctx.alive) mount(problem, errorBox(e, load));
    }
  }
  mount(ctx.el, pageHeader({
    title: entry.name, icon: 'container', subtitle: [`Docker ${entry.version}`, h('span', { class: 'sep' }), `${entry.host}:${entry.port}`, h('span', { class: 'sep' }), KINDS[entry.kind]],
    actions: [devicePicker(entries, entry.id, 'Docker-Host', (id) => open(id, tab)), refreshBtn(load), modify() ? menuButton('Aktionen', [
      { label: 'Verbindung bearbeiten', icon: 'edit', onClick: async () => { if (await connect(entry)) open(entry.id, tab); } },
      { label: 'Weiteren Docker-Host hinzufügen', icon: 'plus', onClick: add }, 'sep',
      { label: 'Aus Inventar entfernen', icon: 'trash', danger: true, onClick: async () => { if (await remove(entry)) ctx.openPage('/docker'); } },
    ]) : null],
  }), h('div', { class: 'flex-col gap-16' }, problem, h('div', null, tabsNav(TABS.map(([id, label]) => ({ id, label, href: `#/docker/${entry.id}/${id}` })), tab), view.el)));
  ctx.poll(load, view.every || 10000);
}

const table = (opts) => {
  const list = createTable({ search: true, defaultSort: { key: 'name', dir: 'asc' }, ...opts });
  return { list, el: card({ body: list.el, flush: true }) };
};
const mono = (text) => h('span', { class: 'mono small' }, text);

/** Containers that use an image, a volume or a network, as links. */
const users = (id, containers) => (containers?.length ? h('div', { class: 'dk-chips' }, containers.slice(0, 6).map((c) => h('a', { href: containerHref(id, c) }, c.name)), containers.length > 6 ? faint(`+${containers.length - 6}`) : null) : faint('unbenutzt'));

/** Deletes several objects and reports what could not be deleted. */
async function removeAll(list, call, label, reload) {
  const results = await Promise.allSettled(list.map(call));
  const failed = results.filter((r) => r.status === 'rejected');
  await reload();
  if (failed.length) throw new Error(failed.map((r) => r.reason.message).join('\n'));
  toastOk(list.length === 1 ? `${label} gelöscht` : `${list.length} gelöscht`);
}

const prune = (api, what, { title, message, checks, filters = () => ({}) }, reload) => confirmAction({ title, message, checks, confirmText: 'Aufräumen' }, async (answer) => {
  const result = await api.post(`${what}/prune`, {}, { filters: JSON.stringify(filters(answer)) });
  toastOk('Aufgeräumt', `${fmtBytes(result.SpaceReclaimed || 0)} Speicherplatz freigegeben`);
  await reload();
});
const PRUNE = {
  containers: { title: 'Gestoppte Container löschen?', message: 'Alle Container, die gerade nicht laufen, werden gelöscht. Benannte Volumes bleiben erhalten.' },
  images: {
    title: 'Unbenutzte Images löschen?', message: 'Images, die kein Container verwendet, werden gelöscht. Sie lassen sich bei Bedarf erneut laden.',
    checks: [{ name: 'all', label: 'Auch Images mit Namen (Tag)', checked: true, help: 'Ohne diese Option nur alte Versionen, deren Tag inzwischen auf ein neueres Image zeigt.' }], filters: (a) => ({ dangling: [String(!a.all)] }),
  },
  volumes: {
    title: 'Unbenutzte Volumes löschen?', message: 'Die Daten dieser Volumes gehen endgültig verloren.',
    checks: [{ name: 'all', label: 'Auch benannte Volumes, die gerade kein Container verwendet' }], filters: (a) => (a.all ? { all: ['true'] } : {}),
  },
  networks: { title: 'Unbenutzte Netzwerke löschen?', message: 'Netzwerke ohne Container werden gelöscht.' },
  build: { title: 'Build-Cache leeren?', message: 'Zwischenstände von „docker build“ werden gelöscht. Der nächste Build dauert dann länger.' },
};

/** Loads an image; resolves to its name. */
const pullDialog = (id, reload, image) => formDialog({
  title: 'Image laden', icon: 'download', submitText: 'Laden',
  fields: [{ name: 'image', label: 'Image', required: true, value: image, placeholder: 'nginx:alpine oder ghcr.io/besitzer/name:tag', help: 'Ohne Tag wird „latest“ geladen. Anmeldungen für private Registries stehen unter „Übersicht“.' }],
}).then(async (v) => v && await runJob(id, cloud.post(`${apiOf(id)}/pull`, v), { done: 'Image geladen', icon: 'download' }) && reload());

const VIEWS = {
  /* ---------------------------------------------------------------- overview */
  overview({ ctx, id, api, load }) {
    const [stats, trouble, disk, info, logins] = Array.from({ length: 5 }, () => h('div'));
    stats.className = 'grid grid-4';
    let [last, started] = [null, false];

    async function loadDisk() {
      const df = await api.get('system/df');
      if (!ctx.alive) return;
      const row = (label, what, list, size, free) => ({ label, what, count: list?.length || 0, size: sumBy(list || [], size), free: sumBy((list || []).filter(free), size) });
      const images = row('Images', 'images', df.Images, (x) => x.Size, (x) => !x.Containers);
      const rows = [
        { ...images, size: df.LayersSize || images.size },
        row('Container', 'containers', df.Containers, (x) => x.SizeRw || 0, (x) => x.State !== 'running'),
        row('Volumes', 'volumes', df.Volumes, (x) => Math.max(0, x.UsageData?.Size || 0), (x) => !x.UsageData?.RefCount),
        row('Build-Cache', 'build', df.BuildCache, (x) => x.Size, (x) => !x.InUse),
      ];
      const list = createTable({
        rowKey: (r) => r.what, footer: false, compact: true,
        columns: [{ key: 'label', title: 'Art' }, { key: 'count', title: 'Anzahl', align: 'right' }, { key: 'size', title: 'Belegt', align: 'right', render: (r) => fmtBytes(r.size) }, { key: 'free', title: 'Davon unbenutzt', align: 'right', render: (r) => fmtBytes(Math.min(r.free, r.size)) }],
        rowActions: modify() ? (r) => [btn('Aufräumen', { size: 'sm', disabled: !r.count, onClick: () => prune(api, r.what, PRUNE[r.what], async () => { await load(); await loadDisk(); }) })] : undefined,
      });
      list.setRows(rows);
      mount(disk, card({ title: 'Speicherplatz', actions: refreshBtn(loadDisk), body: list.el, flush: true }));
    }

    async function loadLogins(change) {
      const rows = change ? await cloud.put(`${apiOf(id)}/registries`, { registries: change }) : await cloud.get(`${apiOf(id)}/registries`);
      if (!ctx.alive) return rows;
      const addLogin = () => formDialog({
        title: 'Bei Registry anmelden', icon: 'key', submitText: 'Speichern', done: 'Anmeldung gespeichert',
        intro: 'Für private Images. Die Anmeldung bleibt auf der Appliance und gilt für das Laden von Images und für Stacks auf diesem Host.',
        fields: [
          { name: 'server', label: 'Registry', value: 'docker.io', required: true, placeholder: 'ghcr.io', suggest: [['docker.io', 'Docker Hub'], ['ghcr.io', 'GitHub'], ['registry.gitlab.com', 'GitLab'], ['quay.io', 'Quay']] },
          { name: 'user', label: 'Benutzername', required: true, autocomplete: 'off' }, { name: 'password', label: 'Passwort oder Zugriffstoken', type: 'password', required: true },
        ],
        onSubmit: (v) => loadLogins([...rows.filter((r) => r.server !== v.server), v]),
      });
      mount(logins, card({
        title: 'Registry-Anmeldungen', actions: btn('Hinzufügen', { size: 'sm', icon: 'plus', onClick: addLogin }), flush: rows.length > 0,
        body: rows.length ? rows.map((r) => h('div', { class: 'inv-row' }, icon('key', 16), h('div', { class: 'grow' }, h('span', { class: 'strong' }, r.server), h('div', { class: 'meta' }, r.user)),
          iconBtn('Entfernen', 'trash', () => confirmAction({ title: `Anmeldung für ${r.server} entfernen?`, message: 'Images von dort lassen sich dann nur noch laden, wenn sie öffentlich sind.', confirmText: 'Entfernen' }, () => loadLogins(rows.filter((x) => x !== r))))))
          : faint('Öffentliche Images lassen sich ohne Anmeldung laden.'),
      }));
      return rows;
    }

    return {
      el: h('div', { class: 'flex-col gap-16' }, stats, trouble, h('div', { class: 'grid grid-2', style: { alignItems: 'start' } }, h('div', { class: 'flex-col gap-16' }, disk, logins), info)),
      every: 5000,
      async load() {
        const [x, list] = await Promise.all([api.get('info'), api.get('containers/json', { all: 1 })]);
        const containers = containerRows(list);
        const running = containers.filter((c) => c.state === 'running');
        const now = running.length ? await cloud.get(`${apiOf(id)}/stats`, { ids: running.map((c) => shortId(c.id)).join(',') }) : { time: Date.now() / 1000, containers: {} };
        if (!ctx.alive) return;
        const used = Object.values(rates(last, now));
        const cpu = last && running.length ? sumBy(used, (r) => r.share) : last ? 0 : null;
        const memory = sumBy(used, (r) => r.memory);
        last = now;
        const stacks = groupBy(containers.filter((c) => c.stack), (c) => c.stack).size;
        const bad = containers.filter((c) => stateEl(c).classList.contains('err') || c.state === 'restarting');
        mount(stats,
          stat({ label: 'Container', icon: 'container', value: String(running.length), unit: ` / ${containers.length} aktiv`, sub: `${stacks} ${stacks === 1 ? 'Stack' : 'Stacks'} · ${containers.length - running.length} gestoppt`, href: `#/docker/${id}/containers` }),
          stat({ label: 'CPU der Container', icon: 'cpu', value: fmtPct(cpu, 1), sub: `${x.NCPU} Kerne` }),
          stat({ label: 'Arbeitsspeicher der Container', icon: 'memory', value: fmtBytes(memory), unit: ` / ${fmtBytes(x.MemTotal)}`, sub: meter({ frac: x.MemTotal ? memory / x.MemTotal : 0, size: 'sm' }) }),
          stat({ label: 'Images', icon: 'layers', value: String(x.Images), sub: x.Driver && `Speichertreiber ${x.Driver}`, href: `#/docker/${id}/images` }));
        mount(trouble, bad.length ? card({ title: 'Braucht Aufmerksamkeit', flush: true, body: bad.map((c) => h('div', { class: 'inv-row' }, icon('container', 16), h('div', { class: 'grow' }, h('a', { class: 'strong', href: containerHref(id, c) }, c.name), h('div', { class: 'meta' }, sinceText(c.status))), stateEl(c),
          modify() ? btn('Protokoll', { size: 'sm', href: containerHref(id, c, 'logs') }) : null)) }) : null);
        mount(info, card({ title: 'Host', body: kv([
          ['Name', x.Name], ['Betriebssystem', x.OperatingSystem], ['Kernel', x.KernelVersion], ['Architektur', x.Architecture], ['Docker', x.ServerVersion], ['CPU-Kerne', x.NCPU], ['Arbeitsspeicher', fmtBytes(x.MemTotal)],
          ['Datenverzeichnis', mono(x.DockerRootDir)], ['Protokolltreiber', x.LoggingDriver], ['Neustart ohne Unterbrechung', x.LiveRestoreEnabled ? 'Ja (live-restore)' : 'Nein'],
          x.Swarm?.LocalNodeState === 'active' ? ['Swarm', 'Aktiv – Dienste des Swarms werden hier nur als Container angezeigt'] : null, x.Warnings?.length ? ['Hinweise von Docker', h('div', { style: { whiteSpace: 'pre-line' } }, x.Warnings.join('\n'))] : null,
        ]) }));
        if (!started) {
          started = true;
          loadDisk().catch((e) => { if (ctx.alive) mount(disk, errorBox(e, loadDisk)); });
          if (modify()) loadLogins().catch(() => {});
        }
      },
    };
  },

  /* ---------------------------------------------------------------- containers */
  containers({ ctx, entry, id, api, load }) {
    let [last, usage, outdated] = [null, {}, new Set()];
    const create = () => containerDialog(id, { done: load });
    const menu = (c) => containerMenu(id, c, () => load());

    /** Compares the digests of the images in use with those of the registries. */
    async function checkUpdates() {
      const digests = new Map((await api.get('images/json')).map((i) => [i.Id, (i.RepoDigests || []).map((d) => d.split('@')[1])]));
      const groups = [...groupBy(list.rows.filter((c) => !isId(c.image) && !c.image.includes('@')), (c) => c.image).values()];
      let failed = 0;
      outdated = new Set();
      await Promise.all(groups.map(async ([first, ...rest]) => {
        const local = digests.get(first.imageId) || [];
        if (!local.length) return; // built on the host
        try {
          const { Descriptor: { digest } } = await api.get(`distribution/${enc(first.image)}/json`);
          if (!local.includes(digest)) [first, ...rest].forEach((c) => outdated.add(c.id));
        } catch { failed++; }
      }));
      if (!ctx.alive) return;
      list.rerender();
      toastOk(outdated.size ? `Neue Images für ${outdated.size} Container verfügbar` : 'Alle geprüften Images sind aktuell', failed ? `${failed} ${failed === 1 ? 'Image ließ' : 'Images ließen'} sich nicht prüfen.` : undefined);
    }

    const { list, el } = table({
      selectable: modify(), empty: 'Auf diesem Host gibt es noch keine Container.', searchPlaceholder: 'Name, Image, Stack, IP, Port …', rowMenu: menu,
      onRowClick: (c) => { location.hash = containerHref(id, c); },
      searchExtra: (c) => `${c.stack} ${c.ports.map((p) => p.public).join(' ')} ${c.networks.map(([name, n]) => `${name} ${n.IPAddress}`).join(' ')}`,
      toolbar: [
        modify() ? btn('Container erstellen', { kind: 'primary', size: 'sm', icon: 'plus', onClick: create }) : null,
        btn('Auf Updates prüfen', { size: 'sm', icon: 'download', title: 'Vergleicht die Images mit ihren Registries', onClick: checkUpdates }),
        switchToggle(false, (on) => list.setFilter(on ? (c) => c.state === 'running' : null), { label: 'Nur laufende' }),
      ],
      bulkActions: (rows) => [
        ...[['start', 'Starten', 'play'], ['stop', 'Stoppen', 'stop'], ['restart', 'Neu starten', 'restart']].map(([action, label, ic]) => btn(label, { size: 'sm', icon: ic, onClick: () => act(id, rows, action, load) })),
        btn('Löschen', { size: 'sm', icon: 'trash', onClick: () => removeContainers(id, rows, load) }),
      ],
      columns: [
        {
          key: 'name', title: 'Name', sort: true, search: (c) => `${c.name} ${c.image}`,
          render: (c) => h('div', { class: 'cell-flex' }, containerIcon(), cell2(c.name, [imageName(c.image), ' ',
            isId(c.image) ? h('span', { title: 'Der Name des Images zeigt auf dem Host inzwischen auf eine neuere Version. „Neu erstellen“ übernimmt sie.' }, badge('veraltet', 'warning')) : null,
            outdated.has(c.id) ? h('a', { href: containerHref(id, c), title: 'Neues Image laden und Container neu erstellen', onclick: (e) => { e.preventDefault(); if (modify()) recreate(id, c, load); } }, badge('Update verfügbar', 'info')) : null], containerHref(id, c))),
        },
        { key: 'state', title: 'Status', sort: true, render: (c) => h('div', null, stateEl(c), h('div', { class: 'cell-sub' }, sinceText(c.status))) },
        { key: 'stack', title: 'Stack', sort: true, render: (c) => (c.stack ? h('a', { href: stackHref(id, c.stack) }, c.stack) : faint()) },
        { key: 'ports', title: 'Ports', sort: (c) => c.ports[0]?.public, render: (c) => (c.ports.length ? h('div', { class: 'dk-ports' }, c.ports.slice(0, 6).map((p) => portLink(entry, p)), c.ports.length > 6 ? faint(`+${c.ports.length - 6}`) : null) : faint()) },
        { key: 'ip', title: 'IP-Adresse', className: 'col-lg', sort: (c) => c.networks.find(([, n]) => n.IPAddress)?.[1].IPAddress, render: (c) => h('div', { class: 'ip-list' }, c.networks.filter(([, n]) => n.IPAddress).map(([name, n]) => h('div', { title: name }, copyInline(n.IPAddress)))) },
        { key: 'cpu', title: 'CPU', align: 'right', sort: (c) => usage[shortId(c.id)]?.share ?? -1, render: (c) => h('span', { title: 'Anteil an allen Kernen des Hosts' }, fmtPct(usage[shortId(c.id)]?.share, 1)) },
        { key: 'memory', title: 'RAM', align: 'right', sort: (c) => usage[shortId(c.id)]?.memory ?? -1, render: (c) => fmtBytes(usage[shortId(c.id)]?.memory) },
      ],
      rowActions: (c) => [
        !modify() ? null : isRunning(c) ? iconBtn('Stoppen', 'stop', () => act(id, c, 'stop', load)) : iconBtn('Starten', 'play', () => act(id, c, 'start', load)),
        moreMenu(() => menu(c)),
      ],
    });
    return {
      el, every: 5000,
      async load() {
        const rows = containerRows(await api.get('containers/json', { all: 1 }));
        if (!ctx.alive) return;
        list.setRows(rows);
        const running = rows.filter((c) => c.state === 'running');
        const now = running.length ? await cloud.get(`${apiOf(id)}/stats`, { ids: running.map((c) => shortId(c.id)).join(',') }) : null;
        if (!ctx.alive || !now) return;
        usage = rates(last, now);
        last = now;
        list.rerender();
      },
    };
  },

  /* ---------------------------------------------------------------- stacks */
  stacks({ ctx, id, load }) {
    const running = (s) => s.containers.filter((c) => c.state === 'running').length;
    const { list, el } = table({
      rowKey: (s) => s.name, searchPlaceholder: 'Stack, Dienst, Image …', searchExtra: (s) => s.containers.map((c) => `${c.name} ${c.image}`).join(' '), onRowClick: (s) => { location.hash = stackHref(id, s.name); },
      empty: 'Auf diesem Host gibt es noch keine Stacks. Ein Stack fasst mehrere Container in einer Compose-Datei zusammen.',
      toolbar: modify() ? btn('Stack erstellen', { kind: 'primary', size: 'sm', icon: 'plus', href: `#/docker/${id}/stack` }) : null,
      columns: [
        { key: 'name', title: 'Stack', sort: true, render: (s) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon' }, icon('layers', 16)), cell2(s.name, s.dir ? mono(s.dir) : null, stackHref(id, s.name))) },
        { key: 'state', title: 'Status', sort: (s) => running(s) / (s.containers.length || 1), render: (s) => (!s.containers.length ? statusEl('Nicht gestartet', '') : statusEl(`${running(s)} von ${s.containers.length} aktiv`, running(s) === s.containers.length ? 'ok' : running(s) ? 'warn' : '')) },
        { key: 'containers', title: 'Dienste', render: (s) => h('div', { class: 'dk-chips' }, s.containers.map((c) => h('a', { href: containerHref(id, c), title: c.image }, c.service || c.name))) },
      ],
      rowActions: modify() ? (s) => [btn('Öffnen', { size: 'sm', href: stackHref(id, s.name) }), moreMenu(() => stackMenu(id, s, load))] : undefined,
    });
    return { el, async load() { const rows = await cloud.get(`${apiOf(id)}/stacks`); if (ctx.alive) list.setRows(rows); } };
  },

  /* ---------------------------------------------------------------- images */
  images({ ctx, id, api, load }) {
    let used = new Map();
    const tagDialog = (i) => formDialog({
      title: 'Weiteren Namen vergeben', icon: 'tag', done: 'Image benannt', fields: [{ name: 'name', label: 'Name mit Tag', required: true, placeholder: 'registry.example.com/web:1.2', pattern: /^[a-z0-9][\w./:-]*$/, patternMsg: 'Ungültiger Name' }],
      onSubmit: async (v) => { const at = v.name.lastIndexOf(':'); const tagged = at > v.name.lastIndexOf('/'); await api.post(`images/${enc(i.Id)}/tag`, {}, { repo: tagged ? v.name.slice(0, at) : v.name, tag: tagged ? v.name.slice(at + 1) : 'latest' }); await load(); },
    });
    const drop = (rows) => confirmAction({
      title: rows.length === 1 ? 'Image löschen?' : `${rows.length} Images löschen?`, message: rows.length === 1 ? label(rows[0]) : null,
      checks: [{ name: 'force', label: 'Auch löschen, wenn das Image mehrere Namen hat oder ein gestoppter Container es verwendet' }],
    }, ({ force }) => removeAll(rows, (i) => api.del(`images/${enc(i.Id)}`, { force: force ? 1 : 0 }), 'Image', load));
    const label = (i) => i.tags[0] || (i.RepoDigests?.[0] ? `${i.RepoDigests[0].split('@')[0]} (ohne Tag)` : `${shortId(i.Id)} (ohne Tag)`);
    const { list, el } = table({
      rowKey: (i) => i.Id, selectable: modify(), empty: 'Auf diesem Host gibt es noch keine Images.', searchExtra: (i) => i.Id,
      toolbar: modify() ? [btn('Image laden', { kind: 'primary', size: 'sm', icon: 'download', onClick: () => pullDialog(id, load) }), btn('Aufräumen', { size: 'sm', icon: 'trash', onClick: () => prune(api, 'images', PRUNE.images, load) })] : null,
      bulkActions: (rows) => btn('Löschen', { size: 'sm', icon: 'trash', onClick: () => drop(rows) }),
      columns: [
        { key: 'name', title: 'Image', sort: true, render: (i) => cell2(label(i), i.tags.slice(1).join(', ')) },
        { key: 'id', title: 'ID', className: 'col-lg', render: (i) => mono(shortId(i.Id)) },
        { key: 'Size', title: 'Größe', sort: true, align: 'right', render: (i) => fmtBytes(i.Size) },
        { key: 'Created', title: 'Erstellt', sort: true, className: 'nowrap', render: (i) => h('span', { title: fmtDate(i.Created) }, fmtRelative(i.Created)) },
        { key: 'used', title: 'Container', sort: (i) => used.get(i.Id)?.length || 0, search: (i) => (used.get(i.Id) || []).map((c) => c.name).join(' '), render: (i) => users(id, used.get(i.Id)) },
      ],
      rowActions: modify() ? (i) => [moreMenu([
        { label: 'Neueste Version laden', icon: 'download', disabled: !i.tags.length, onClick: () => runJob(id, cloud.post(`${apiOf(id)}/pull`, { image: i.tags[0] }), { done: 'Image ist aktuell', icon: 'download' }).then(load) },
        { label: 'Container daraus erstellen', icon: 'plus', onClick: () => containerDialog(id, { image: i.tags[0] || i.Id, done: () => { location.hash = `#/docker/${id}/containers`; } }) },
        { label: 'Weiteren Namen vergeben', icon: 'tag', onClick: () => tagDialog(i) }, 'sep',
        { label: 'Löschen', icon: 'trash', danger: true, onClick: () => drop([i]) },
      ])] : undefined,
    });
    return {
      el,
      async load() {
        const [images, containers] = await Promise.all([api.get('images/json'), api.get('containers/json', { all: 1 })]);
        if (!ctx.alive) return;
        used = groupBy(containerRows(containers), (c) => c.imageId);
        list.setRows(images.map((i) => { const tags = (i.RepoTags || []).filter((t) => t !== '<none>:<none>'); const row = { ...i, tags }; return { ...row, name: label(row) }; }));
      },
    };
  },

  /* ---------------------------------------------------------------- volumes */
  volumes({ ctx, id, api, load }) {
    let [used, sizes] = [{}, null];
    const create = () => formDialog({
      title: 'Volume erstellen', icon: 'database', submitText: 'Erstellen', done: 'Volume erstellt',
      fields: [
        { name: 'Name', label: 'Name', required: true, placeholder: 'daten', pattern: /^[a-zA-Z0-9][\w.-]+$/, patternMsg: 'Mindestens 2 Zeichen: Buchstaben, Ziffern, _ . -' },
        { name: 'kind', label: 'Speicherort', type: 'segmented', options: [['local', 'Auf dem Host'], ['nfs', 'NFS'], ['cifs', 'SMB/CIFS']], value: 'local' },
        { name: 'server', label: 'Server', required: true, half: true, placeholder: '10.0.0.5', showIf: (v) => v.kind !== 'local' },
        { name: 'path', label: 'Freigabe', required: true, half: true, placeholder: '/export/daten bzw. daten', showIf: (v) => v.kind !== 'local' },
        { name: 'user', label: 'Benutzer', half: true, required: true, showIf: (v) => v.kind === 'cifs' }, { name: 'password', label: 'Passwort', type: 'password', half: true, required: true, showIf: (v) => v.kind === 'cifs', help: 'Docker speichert es lesbar in den Angaben zum Volume.' },
      ],
      onSubmit: async (v) => {
        const options = v.kind === 'nfs' ? { type: 'nfs', o: `addr=${v.server},rw`, device: `:${v.path}` } : v.kind === 'cifs' ? { type: 'cifs', o: `addr=${v.server},username=${v.user},password=${v.password}`, device: `//${v.server}/${v.path.replace(/^\/+/, '')}` } : {};
        await api.post('volumes/create', { Name: v.Name, Driver: 'local', DriverOpts: options });
        await load();
      },
    });
    const drop = (rows) => confirmAction({ title: rows.length === 1 ? 'Volume löschen?' : `${rows.length} Volumes löschen?`, message: `${rows.length === 1 ? `${rows[0].Name}\n` : ''}Die Daten gehen endgültig verloren.` }, () => removeAll(rows, (v) => api.del(`volumes/${enc(v.Name)}`), 'Volume', load));
    const { list, el } = table({
      rowKey: (v) => v.Name, selectable: modify(), empty: 'Auf diesem Host gibt es noch keine Volumes.', defaultSort: { key: 'Name', dir: 'asc' },
      toolbar: modify() ? [btn('Volume erstellen', { kind: 'primary', size: 'sm', icon: 'plus', onClick: create }), btn('Aufräumen', { size: 'sm', icon: 'trash', onClick: () => prune(api, 'volumes', PRUNE.volumes, load) })] : null,
      bulkActions: (rows) => btn('Löschen', { size: 'sm', icon: 'trash', onClick: () => drop(rows) }),
      columns: [
        { key: 'Name', title: 'Name', sort: (v) => (isAnonymous(v.Name) ? `~${v.Name}` : v.Name), render: (v) => (isAnonymous(v.Name) ? cell2(h('span', { title: v.Name }, `${v.Name.slice(0, 12)}…`), 'ohne Namen') : cell2(v.Name, v.Options?.device ? `${v.Options.type} · ${v.Options.device}` : null)) },
        { key: 'stack', title: 'Stack', sort: true, render: (v) => (v.stack ? h('a', { href: stackHref(id, v.stack) }, v.stack) : faint()) },
        { key: 'used', title: 'Container', sort: (v) => used[v.Name]?.length || 0, search: (v) => (used[v.Name] || []).map((c) => c.name).join(' '), render: (v) => users(id, used[v.Name]) },
        { key: 'size', title: 'Größe', align: 'right', sort: (v) => sizes?.get(v.Name) ?? -1, render: (v) => (sizes ? (sizes.get(v.Name) >= 0 ? fmtBytes(sizes.get(v.Name)) : faint()) : faint('…')) },
        { key: 'Mountpoint', title: 'Ordner auf dem Host', className: 'col-lg', render: (v) => h('div', { style: { maxWidth: '320px' } }, copyInline(v.Mountpoint)) },
        { key: 'CreatedAt', title: 'Erstellt', sort: true, className: 'nowrap', render: (v) => fmtDate(Date.parse(v.CreatedAt) / 1000, true) },
      ],
      rowActions: modify() ? (v) => [iconBtn('Löschen', 'trash', () => drop([v]))] : undefined,
    });
    return {
      el,
      async load() {
        const [data, containers] = await Promise.all([api.get('volumes'), api.get('containers/json', { all: 1 })]);
        if (!ctx.alive) return;
        used = {};
        for (const c of containerRows(containers)) for (const m of c.mounts) if (m.Type === 'volume') (used[m.Name] ??= []).push(c);
        list.setRows((data.Volumes || []).map((v) => ({ ...v, stack: v.Labels?.['com.docker.compose.project'] || '' })));
        if (sizes) return;
        sizes = new Map();
        const df = await api.get('system/df', { type: 'volume' }).catch(() => null);
        sizes = new Map((df?.Volumes || []).map((v) => [v.Name, v.UsageData?.Size ?? -1]));
        if (ctx.alive) list.rerender();
      },
    };
  },

  /* ---------------------------------------------------------------- networks */
  networks({ ctx, id, api, load }) {
    let used = {};
    const builtIn = (n) => ['bridge', 'host', 'none', 'ingress', 'docker_gwbridge'].includes(n.Name);
    const create = () => formDialog({
      title: 'Netzwerk erstellen', icon: 'network', submitText: 'Erstellen', done: 'Netzwerk erstellt',
      fields: [
        { name: 'name', label: 'Name', required: true, placeholder: 'frontend', pattern: /^[a-zA-Z0-9][\w.-]*$/, patternMsg: 'Buchstaben, Ziffern, _ . -', half: true },
        { name: 'driver', label: 'Art', type: 'select', half: true, options: [['bridge', 'Bridge – nur auf diesem Host'], ['macvlan', 'Macvlan – eigene Adresse im LAN'], ['ipvlan', 'IPvlan – eigene Adresse im LAN, MAC des Hosts']] },
        { name: 'parent', label: 'Netzwerkkarte des Hosts', required: true, placeholder: 'eth0 oder eth0.20 (VLAN 20)', showIf: (v) => v.driver !== 'bridge' },
        { name: 'subnet', label: 'Subnetz (CIDR)', placeholder: '172.30.0.0/24', half: true, optional: true, validate: (v) => (isCidr4(v) || isCidr6(v) ? null : 'z. B. 172.30.0.0/24'), help: 'Leer: Docker wählt ein freies Netz.' },
        { name: 'gateway', label: 'Gateway', placeholder: '172.30.0.1', half: true, optional: true, validate: (v) => (isIp4(v) || isIp6(v) ? null : 'Ungültige IP-Adresse') },
        { name: 'range', label: 'Bereich für Container', placeholder: '172.30.0.128/25', optional: true, validate: (v) => (isCidr4(v) || isCidr6(v) ? null : 'z. B. 172.30.0.128/25'), help: 'Bei Macvlan und IPvlan einen Bereich wählen, den im LAN kein DHCP-Server vergibt.' },
        { name: 'internal', type: 'checkbox', label: 'Intern', help: 'Container erreichen sich nur untereinander, nicht das übrige Netz.' },
      ],
      onSubmit: async (v) => {
        if (!v.subnet && (v.gateway || v.range || v.driver !== 'bridge')) throw new Error('Bitte auch das Subnetz angeben.');
        await api.post('networks/create', {
          Name: v.name, Driver: v.driver, Internal: v.internal, EnableIPv6: !!v.subnet && isCidr6(v.subnet), Attachable: true, Options: v.parent ? { parent: v.parent } : {},
          IPAM: v.subnet ? { Config: [{ Subnet: v.subnet, ...(v.gateway && { Gateway: v.gateway }), ...(v.range && { IPRange: v.range }) }] } : undefined,
        });
        await load();
      },
    });
    const drop = (rows) => confirmAction({ title: rows.length === 1 ? `Netzwerk ${rows[0].Name} löschen?` : `${rows.length} Netzwerke löschen?`, message: 'Netzwerke, mit denen noch Container verbunden sind, lassen sich nicht löschen.' }, () => removeAll(rows, (n) => api.del(`networks/${n.Id}`), 'Netzwerk', load));
    const { list, el } = table({
      rowKey: (n) => n.Id, defaultSort: { key: 'Name', dir: 'asc' }, empty: 'Keine Netzwerke vorhanden.',
      toolbar: modify() ? [btn('Netzwerk erstellen', { kind: 'primary', size: 'sm', icon: 'plus', onClick: create }), btn('Aufräumen', { size: 'sm', icon: 'trash', onClick: () => prune(api, 'networks', PRUNE.networks, load) })] : null,
      columns: [
        { key: 'Name', title: 'Name', sort: true, render: (n) => cell2(n.Name, builtIn(n) ? 'Teil von Docker' : n.Labels?.['com.docker.compose.project'] ? `Stack ${n.Labels['com.docker.compose.project']}` : null) },
        { key: 'Driver', title: 'Art', sort: true, render: (n) => h('div', { class: 'flex' }, n.Driver, n.Internal ? badge('intern') : null, n.Options?.parent ? faint(n.Options.parent) : null) },
        { key: 'subnet', title: 'Subnetz', search: (n) => (n.IPAM?.Config || []).map((c) => c.Subnet).join(' '), render: (n) => h('div', { class: 'flex-col' }, (n.IPAM?.Config || []).map((c) => mono(c.Subnet))) },
        { key: 'gateway', title: 'Gateway', render: (n) => h('div', { class: 'flex-col' }, (n.IPAM?.Config || []).map((c) => (c.Gateway ? mono(c.Gateway) : null))) },
        { key: 'used', title: 'Container', sort: (n) => used[n.Name]?.length || 0, search: (n) => (used[n.Name] || []).map((c) => c.name).join(' '), render: (n) => users(id, used[n.Name]) },
      ],
      rowActions: modify() ? (n) => [builtIn(n) ? null : iconBtn('Löschen', 'trash', () => drop([n]))] : undefined,
    });
    return {
      el,
      async load() {
        const [networks, containers] = await Promise.all([api.get('networks'), api.get('containers/json', { all: 1 })]);
        if (!ctx.alive) return;
        used = {};
        for (const c of containerRows(containers)) for (const [name] of c.networks) (used[name] ??= []).push(c);
        list.setRows(networks);
      },
    };
  },
};

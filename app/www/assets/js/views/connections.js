// Inventory of the appliance ("Hosts & Cluster"): connected Proxmox VE clusters, standalone hosts and the devices of the plugins.
// Adding a host: certificate check (fingerprint pinning) → one-time administrator login → the
// appliance creates its own service account and token there; the credentials are not stored.

import { h, mount, btn, card, faint, pageHeader, moreMenu, refreshBtn, confirmAction, toast, toastOk, alertBox, badge, emptyState, icon, stat, statusEl, kv, openModal, formDialog, createForm, loading, errorBox, createTable } from '../ui.js';
import { cloud, can, errorText } from '../api.js';
import { loadConnections, resources } from '../store.js';
import { enc, fmtDate, fmtRelative, sumBy } from '../util.js';
import { certName } from './common.js';
import { addButton, deviceKinds, devicePicker, deviceRows, externalLink, systemHeader, systemTable, webAddress } from './devices.js';
import { nodeItems } from './nodes.js';

const url = (c) => `/cloud/connections/${enc(c.id)}`;
const hrefOf = (c) => `#/connection/${enc(c.id)}`;
const iconOf = (c) => (c.kind === 'cluster' ? 'layers' : 'server');
const versionOf = (c) => (c.version ? String(c.version).split('/').pop() : null);
const canModify = () => can('appliance', 'Sys.Modify');

/** State of a connection for the table and its page. */
function connState(c) {
  const s = c.sync;
  if (c.ok === undefined || c.ok === null) return { label: 'Wird geprüft', kind: 'warn', pulse: true };
  if (!c.ok) return { label: 'Nicht erreichbar', kind: 'err', note: c.error };
  const offline = (c.nodes || []).filter((n) => n.status !== 'online').length;
  if (offline) return { label: `${offline} ${offline === 1 ? 'Host' : 'Hosts'} offline`, kind: 'warn' };
  if (!s) return { label: 'Verbunden', kind: 'ok', note: 'Noch nicht abgeglichen' };
  return s.ok ? { label: 'Verbunden', kind: 'ok', note: `Abgeglichen ${fmtRelative(s.at)}`, title: fmtDate(s.at, true) }
    : { label: 'Abgleich fehlerhaft', kind: 'warn', note: (s.errors || [])[0], title: (s.errors || []).join('\n') };
}
const connStatus = (c) => { const s = connState(c); return statusEl(s.label, s.kind, s.pulse); };

const kindLabel = (c) => (c.kind === 'cluster' ? `Cluster${c.cluster ? ` „${c.cluster}“` : ''}` : 'Einzelner Host');
const kvmBadge = (n) => (n.kvm === false ? badge('ohne KVM', 'warning') : n.kvm ? badge('KVM') : null);
const nodeState = (n) => (n.status === 'online' ? { label: 'Online', kind: 'ok' } : { label: n.status === 'offline' ? 'Offline' : n.status || 'Unbekannt', kind: 'err' });
const nodeHref = (n) => `#/node/${enc(n.node)}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/* ------------------------------------------------------------------------
   Add host wizard
   ------------------------------------------------------------------------ */
export function addHostWizard(onDone) {
  const address = { host: '', port: 8006 };
  let login = {};
  let cert;
  let takeover;
  const steps = ['Adresse', 'Zertifikat', 'Anmeldung', 'Ergebnis'];
  const errBox = h('div', { class: 'hidden mb-alert' });
  const content = h('div');
  const stepBar = h('div', { class: 'add-steps' });
  const showErr = (e) => { errBox.replaceChildren(alertBox('danger', errorText(e))); errBox.classList.remove('hidden'); };
  const m = openModal({ title: 'Host oder Cluster hinzufügen', icon: 'plus', size: 'lg', body: h('div', null, stepBar, errBox, content) });

  const show = (step, ...nodes) => {
    mount(stepBar, steps.map((s, i) => h('span', { class: [i + 1 === step && 'active', i + 1 < step && 'done'] }, `${i + 1}. ${s}`)));
    mount(content, nodes);
    errBox.classList.add('hidden');
  };

  function step1() {
    const form = createForm([
      { name: 'host', label: 'Adresse des Hosts (IP oder DNS-Name)', required: true, placeholder: 'z. B. 172.20.40.11', pattern: /^[A-Za-z0-9.\-:]+$/, patternMsg: 'IP-Adresse oder Hostname' },
      { name: 'port', label: 'Port der Proxmox-VE-API', type: 'number', required: true, min: 1, max: 65535, half: true },
      { type: 'info', content: alertBox('info', 'Bei einem Cluster genügt ein Knoten: Die weiteren Knoten werden automatisch erkannt und als Ausweichendpunkte genutzt.') },
    ], address);
    show(1, form.el);
    const next = btn('Weiter', {
      kind: 'primary', icon: 'chevronRight',
      onClick: async () => {
        if (!form.validate()) return;
        Object.assign(address, form.getValues());
        try {
          cert = await cloud.post('/cloud/connections/probe', address);
          step2();
        } catch (e) { showErr(e); }
      },
    });
    m.setButtons([btn('Abbrechen', { onClick: () => m.close() }), next]);
  }

  function step2() {
    const confirm = h('input', { type: 'checkbox' });
    show(2, h('div', { class: 'flex-col gap-12' },
      h('p', null, `${address.host}:${address.port} meldet sich mit folgendem Zertifikat. Die Appliance akzeptiert künftig nur noch genau dieses Zertifikat (Fingerabdruck-Pinning).`),
      kv([
        ['Ausgestellt für', certName(cert.subject)],
        ['Aussteller', certName(cert.issuer)],
        ['Gültig', `${cert.not_before || '?'} – ${cert.not_after || '?'}`],
        ['SHA-256-Fingerabdruck', h('div', { class: 'fp' }, cert.fingerprint)],
      ]),
      alertBox('warning', h('div', null, 'Vergleichen Sie den Fingerabdruck mit dem Host, z. B. auf dessen Konsole mit ',
        h('code', null, 'pvenode cert info'), ' oder in der Proxmox-VE-Oberfläche unter Host → System → Zertifikate. So schließen Sie einen Man-in-the-Middle aus.')),
      h('label', { class: 'check' }, confirm, h('span', null, 'Ich habe den Fingerabdruck geprüft und vertraue diesem Host.'))));
    const next = btn('Weiter', { kind: 'primary', icon: 'chevronRight', disabled: true, onClick: step3 });
    confirm.addEventListener('change', () => { next.disabled = !confirm.checked; });
    m.setButtons([btn('Zurück', { onClick: step1 }), next]);
  }

  function step3() {
    const form = createForm([
      { name: 'name', label: 'Anzeigename', optional: true, placeholder: 'Standard: Cluster- bzw. Hostname', half: true },
      { name: 'type', label: 'Anmeldung', type: 'segmented', options: [['password', 'Benutzer & Passwort'], ['token', 'API-Token']], value: 'password' },
      { name: 'username', label: 'Benutzer', value: 'root@pam', showIf: (v) => v.type === 'password', required: true, half: true },
      { name: 'password', label: 'Passwort', type: 'password', showIf: (v) => v.type === 'password', required: true, half: true, autocomplete: 'off' },
      { name: 'otp', label: 'TOTP-Code', optional: true, showIf: (v) => v.type === 'password', half: true, inputmode: 'numeric', help: 'Nur falls für das Konto eine Zwei-Faktor-Anmeldung aktiv ist' },
      { name: 'tokenid', label: 'Token-ID', placeholder: 'root@pam!einrichtung', showIf: (v) => v.type === 'token', required: true, half: true },
      { name: 'secret', label: 'Geheimnis', type: 'password', showIf: (v) => v.type === 'token', required: true, half: true },
      takeover ? { name: 'takeover', type: 'checkbox', label: `Verwaltung von Appliance ${takeover} übernehmen`, help: 'Die andere Appliance verliert ihren Zugriff auf diesen Host.' } : null,
      { type: 'info', content: alertBox('info', 'Die Anmeldedaten werden nur einmal verwendet, um auf dem Host das Dienstkonto „appliance@pvecloud“ mit eigenem API-Token einzurichten. Sie werden nicht gespeichert. Benötigt werden Administrator-Rechte auf „/“.') },
    ], login);
    show(3, form.el);
    const add = btn('Hinzufügen', {
      kind: 'primary', icon: 'plus',
      onClick: async () => {
        if (!form.validate()) return;
        login = form.getValues();
        const { name, ...auth } = login;
        m.setBusy(true);
        mount(content, loading('Host wird eingerichtet und abgeglichen …'));
        m.setButtons([]);
        try {
          const r = await cloud.post('/cloud/connections', { ...address, fingerprint: cert.fingerprint, name, auth });
          step4(r);
        } catch (e) {
          if (e.status === 409) takeover = e.errors?.takeover || takeover;
          step3();
          showErr(e);
        } finally {
          m.setBusy(false);
        }
      },
    });
    m.setButtons([btn('Zurück', { onClick: step2 }), add]);
  }

  function step4(r) {
    show(4, h('div', { class: 'flex-col gap-12' },
      (r.errors || []).length
        ? alertBox('warning', 'Der Host wurde hinzugefügt, beim Abgleich gab es aber Fehler. Details siehe unten; der Abgleich wird automatisch wiederholt.', 'Hinzugefügt mit Warnungen')
        : alertBox('success', 'Der Host ist jetzt Teil des Inventars. Benutzer, Gruppen und Berechtigungen des Single Sign-on wurden übertragen.', 'Hinzugefügt'),
      h('div', { class: 'log-list' }, [...(r.log || []), ...(r.errors || []).map((x) => `FEHLER: ${x}`)].join('\n') || 'Keine Änderungen nötig.')));
    m.setButtons([btn('Fertig', {
      kind: 'primary',
      onClick: async () => {
        m.close();
        await loadConnections();
        resources.touch();
        onDone();
      },
    })]);
  }

  step1();
}

/* ------------------------------------------------------------------------
   Actions
   ------------------------------------------------------------------------ */
async function renameConnection(c, onDone) {
  if (await formDialog({
    title: `Verbindung ${c.name} umbenennen`, icon: 'edit', done: 'Umbenannt',
    fields: [{ name: 'name', label: 'Anzeigename', required: true, value: c.name, pattern: /^.{1,64}$/, patternMsg: 'Höchstens 64 Zeichen' }],
    onSubmit: (v) => cloud.put(url(c), v),
  })) { await loadConnections(); onDone(); }
}

async function syncConnection(c, onDone) {
  const s = await cloud.post(`${url(c)}/sync`);
  if (s.ok) toastOk('Abgleich abgeschlossen', s.actions?.length ? `${s.actions.length} Änderung(en) übertragen` : 'Alles aktuell');
  else toast({ kind: 'warning', title: 'Abgleich mit Fehlern', text: (s.errors || []).slice(0, 3).join('\n') });
  onDone();
}

async function removeConnection(c, onDone) {
  if (await confirmAction({
    title: `${c.name} aus dem Inventar entfernen?`, confirmText: 'Entfernen', typeToConfirm: c.name,
    message: 'Die Instanzen auf dem Host laufen unverändert weiter, werden aber nicht mehr über die Appliance verwaltet. Mandanten-Pools auf dem Host bleiben bestehen.',
    checks: [{ name: 'cleanup', label: 'Konten, Gruppen, Rollen und Berechtigungen der Appliance auf dem Host entfernen', checked: true, help: 'Empfohlen. Ohne Bereinigung bleiben „…@pvecloud“-Benutzer und „sso-…“-Gruppen auf dem Host zurück.' }],
  }, async ({ cleanup }) => {
    const res = await cloud.del(url(c), { cleanup });
    toastOk(`${c.name} entfernt`, (res?.log || []).slice(-3).join('\n'));
  })) {
    await loadConnections();
    resources.touch();
    onDone();
  }
}

/** Menu of a connection, in the order of the other systems. `open`: with its page. */
function connectionItems(c, reload, { open, removed = reload } = {}) {
  const [ep] = c.endpoints || [];
  return [
    open && { label: 'Öffnen', icon: iconOf(c), href: hrefOf(c) },
    ep && { label: 'Weboberfläche öffnen', icon: 'external', href: webAddress(ep), target: '_blank' },
    ...(canModify() ? [
      { label: 'Jetzt abgleichen', icon: 'refresh', onClick: () => syncConnection(c, reload) },
      { label: 'Umbenennen', icon: 'edit', onClick: () => renameConnection(c, reload) },
      'sep',
      { label: 'Aus Inventar entfernen', icon: 'trash', danger: true, onClick: () => removeConnection(c, removed) },
    ] : []),
  ].filter(Boolean);
}

/* ------------------------------------------------------------------------
   List
   ------------------------------------------------------------------------ */
/** Rows of a connection and its hosts, see systemTable. */
function connectionRows(c, reload) {
  const [ep] = c.endpoints || [];
  const nodes = c.nodes || [];
  const row = {
    key: `pve/${c.id}`, name: c.name, icon: iconOf(c), address: ep ? `${ep.host}:${ep.port}` : null, href: hrefOf(c), type: ['Proxmox VE', kindLabel(c)], version: versionOf(c), state: connState(c),
    detail: [plural(c.guests || 0, 'Instanz', 'Instanzen'), plural(nodes.length, 'Host', 'Hosts')], words: nodes.map((n) => n.node).join(' '), menu: () => connectionItems(c, reload, { open: true }),
  };
  return [row, ...nodes.map((n) => ({
    parent: row, key: `pve/${c.id}/${n.node}`, name: n.node, icon: 'cpu', address: (c.endpoints || []).find((e) => e.node === n.node)?.host, href: nodeHref(n), type: ['Host', null],
    state: nodeState(n), detail: [kvmBadge(n)], words: c.name, menu: () => nodeItems(n),
  }))];
}

async function listPage(ctx) {
  ctx.setTitle('Hosts & Cluster');
  const kinds = await deviceKinds();
  if (!ctx.alive) return;
  const [stats, problem, body] = [h('div', { class: 'grid grid-4' }), h('div', { class: 'flex-col gap-16 hidden' }), h('div', null, loading())];
  const table = systemTable();
  const inventory = card({ flush: true, body: table.el });
  const devices = deviceRows(kinds, () => show());
  const pve = { onClick: () => addHostWizard(() => load(true)) };
  let list = null;
  mount(ctx.el,
    pageHeader({
      title: 'Hosts & Cluster', icon: 'globe', subtitle: 'Alle Systeme, die mit der Appliance verbunden sind',
      actions: [refreshBtn(() => load(true)), addButton(kinds, pve, () => load(true))],
    }),
    h('div', { class: 'flex-col gap-16' }, stats, problem, body));

  function show() {
    if (!ctx.alive || !list) return;
    const others = devices.rows();
    const rows = [...list.flatMap((c) => connectionRows(c, () => load(true))), ...others];
    const [systems, nodes] = [rows.filter((r) => !r.parent), list.flatMap((c) => c.nodes || [])];
    const [waiting, reached] = [systems.filter((r) => r.state.pulse).length, systems.filter((r) => !r.state.pulse && r.state.kind !== 'err').length];
    stats.classList.toggle('hidden', !rows.length);
    mount(stats,
      stat({ label: 'Systeme', icon: 'globe', value: `${reached} / ${systems.length}`, sub: waiting ? `erreichbar, ${waiting} ${waiting === 1 ? 'wird' : 'werden'} geprüft` : 'erreichbar' }),
      stat({ label: 'Proxmox-VE-Hosts', icon: 'server', value: `${nodes.filter((n) => n.status === 'online').length} / ${nodes.length}`, sub: 'online' }),
      stat({ label: 'Instanzen', icon: 'layers', value: String(sumBy(list, (c) => c.guests)), sub: 'auf Proxmox VE' }),
      stat({ label: 'Benutzer und Rechte', icon: 'users', value: `${list.filter((c) => c.sync?.ok).length} / ${list.length}`, sub: 'Verbindungen abgeglichen' }));
    table.setRows(rows);
    mount(body, rows.length ? inventory : card({
      body: emptyState({
        icon: 'globe', title: 'Noch keine Proxmox-VE-Hosts verbunden',
        text: 'Fügen Sie einen Proxmox-VE-Host oder einen Knoten eines Clusters hinzu. Die Appliance richtet dort ein eigenes Dienstkonto ein und überträgt Benutzer und Berechtigungen automatisch.',
        action: canModify() ? btn('Host hinzufügen', { kind: 'primary', icon: 'plus', ...pve }) : null,
      }),
    }));
  }

  async function load(fresh) {
    const errors = [];
    const [found, failed] = await Promise.all([cloud.get('/cloud/connections').catch((e) => { errors.push(e); }), devices.load(fresh)]);
    if (!ctx.alive) return;
    errors.push(...failed);
    problem.classList.toggle('hidden', !errors.length);
    mount(problem, errors.map((e) => errorBox(e, () => load(true))));
    list = found || list || [];
    show();
  }

  ctx.poll(() => load(), 15000);
  if (ctx.query.get('add') === '1' && canModify()) {
    ctx.setQuery({});
    pve.onClick();
  }
}

/* ------------------------------------------------------------------------
   Detail
   ------------------------------------------------------------------------ */
async function detailPage(ctx) {
  const id = ctx.params.id;
  const body = h('div', null, loading());
  mount(ctx.el, body);

  async function load() {
    let list;
    try { list = (await cloud.get('/cloud/connections')) || []; } catch (e) { mount(body, errorBox(e, load)); return; }
    if (!ctx.alive) return;
    const c = list.find((x) => x.id === id);
    if (!c) {
      mount(body, emptyState({ icon: 'alert', title: 'Verbindung nicht gefunden', action: btn('Zur Übersicht', { href: '#/connections' }) }));
      return;
    }
    ctx.setTitle(c.name);
    const [ep] = c.endpoints || [];
    const endpoints = createTable({
      rowKey: (e) => `${e.host}:${e.port}`, footer: false, compact: true,
      columns: [
        { key: 'node', title: 'Knoten', render: (e) => h('span', { class: 'strong' }, e.node) },
        { key: 'host', title: 'Adresse', render: (e) => h('span', { class: 'mono' }, `${e.host}:${e.port}`) },
        { key: 'fingerprint', title: 'Fingerabdruck (SHA-256)', render: (e) => h('span', { class: 'fp small' }, e.fingerprint) },
        { key: 'active', title: '', render: (e) => (e.active ? badge('aktiv', 'success') : '') },
      ],
    });
    endpoints.setRows(c.endpoints || []);
    const nodes = createTable({
      rowKey: (n) => n.node, footer: false, onRowClick: (n) => { location.hash = nodeHref(n); }, rowMenu: nodeItems, rowActions: (n) => moreMenu(() => nodeItems(n)),
      columns: [
        { key: 'node', title: 'Host', render: (n) => h('div', { class: 'cell-flex' }, h('span', { class: 'cell-icon' }, icon('cpu', 16)), h('a', { class: 'cell-main', href: nodeHref(n) }, n.node)) },
        { key: 'status', title: 'Status', render: (n) => { const st = nodeState(n); return statusEl(st.label, st.kind); } },
        { key: 'kvm', title: 'Virtualisierung', render: (n) => (n.kvm === false ? h('span', null, badge('ohne KVM', 'warning'), ' nur Container sinnvoll') : n.kvm ? badge('KVM verfügbar', 'success') : faint('unbekannt')) },
      ],
    });
    nodes.setRows(c.nodes || []);
    const s = c.sync || {};
    mount(body,
      systemHeader({
        name: c.name, icon: iconOf(c), status: connStatus(c), subtitle: [`Proxmox VE ${versionOf(c) || ''}`, kindLabel(c), ep && externalLink(webAddress(ep))],
        picker: devicePicker(list, id, 'Verbindung', (other) => { location.hash = `#/connection/${enc(other)}`; }), refresh: load,
        menu: connectionItems(c, load, { removed: () => { location.hash = '#/connections'; } }),
      }),
      c.error ? alertBox('danger', c.error, 'Verbindung gestört') : null,
      h('div', { class: 'grid grid-main-side' },
        h('div', { class: 'flex-col gap-16' },
          card({ title: 'Hosts', flush: true, body: nodes.el }),
          card({ title: 'API-Endpunkte', subtitle: 'Die Appliance nutzt bevorzugt den Endpunkt des jeweiligen Knotens und weicht bei Ausfall auf die anderen aus.', flush: true, body: endpoints.el }),
          card({
            title: 'Abgleich des Single Sign-on',
            subtitle: s.at ? `Zuletzt ${fmtDate(s.at, true)}` : 'Noch nicht abgeglichen',
            body: h('div', { class: 'flex-col gap-12' },
              s.at ? (s.ok ? statusEl('Erfolgreich', 'ok') : statusEl('Mit Fehlern', 'err')) : null,
              (s.errors || []).length ? h('div', { class: 'log-list' }, s.errors.join('\n')) : null,
              (s.actions || []).length ? h('div', null, h('div', { class: 'small muted mb-8' }, 'Zuletzt übertragene Änderungen'), h('div', { class: 'log-list' }, s.actions.join('\n'))) : h('div', { class: 'small muted' }, 'Beim letzten Abgleich waren keine Änderungen nötig.')),
          })),
        h('div', { class: 'flex-col gap-16' },
          card({
            title: 'Eigenschaften',
            body: kv([
              ['ID', h('span', { class: 'mono' }, c.id)],
              ['Typ', kindLabel(c)],
              ['Version', c.version || '–'],
              ['Instanzen', String(c.guests || 0)],
              ['Zuletzt geprüft', c.checked ? fmtRelative(c.checked) : '–'],
              ['Hinzugefügt', c.added ? `${fmtDate(c.added)}${c.added_by ? ` von ${c.added_by}` : ''}` : '–'],
            ]),
            footer: h('span', { class: 'small muted' }, 'VM-IDs sind nur innerhalb einer Verbindung eindeutig. Getrennte Verbindungen können dieselbe VM-ID verwenden.'),
          }),
          card({
            title: 'Konto der Appliance',
            body: h('div', { class: 'small flex-col gap-8' },
              h('div', null, 'Dienstkonto ', h('code', null, 'appliance@pvecloud'), ' mit API-Token, Rolle Administrator auf „/“.'),
              h('div', null, 'Jeder SSO-Benutzer erhält dort das Konto ', h('code', null, '<name>@pvecloud'), ' mit eigenem Token – Proxmox VE prüft und filtert damit jede Anfrage selbst.')),
          }))));
  }
  ctx.poll(load, 15000);
}

export default (ctx) => (ctx.params.id ? detailPage(ctx) : listPage(ctx));

// Inventory of the appliance ("Hosts & Cluster"): connected Proxmox VE clusters and standalone hosts.
// Adding a host: certificate check (fingerprint pinning) → one-time administrator login → the
// appliance creates its own service account and token there; the credentials are not stored.

import { h, mount, btn, card, pageHeader, menuButton, confirmDialog, toastOk, alertBox, badge, emptyState, statusEl, kv, openModal, formDialog, createForm, loading, icon, errorBox, createTable } from '../ui.js';
import { addPbs, renderPbs } from './pbs.js';
import { cloud, can, errorText } from '../api.js';
import { loadConnections, resources } from '../store.js';
import { fmtDate, fmtRelative } from '../util.js';

const enc = encodeURIComponent;
const cn = (dn) => { const m = /commonName=([^,]+)/.exec(dn || ''); return m ? m[1] : (dn || '–'); };
const canModify = () => can('appliance', 'Sys.Modify');

function connStatus(c) {
  if (c.ok === undefined || c.ok === null) return statusEl('Wird geprüft', 'warn', true);
  if (!c.ok) return statusEl('Nicht erreichbar', 'err');
  const offline = (c.nodes || []).filter((n) => n.status !== 'online').length;
  if (offline) return statusEl(`${offline} Host(s) offline`, 'warn');
  return statusEl('Verbunden', 'ok');
}

function syncStatus(c) {
  const s = c.sync;
  if (!s) return h('span', { class: 'faint' }, 'noch nicht abgeglichen');
  return s.ok
    ? h('span', { title: fmtDate(s.at, true) }, statusEl(`Abgeglichen ${fmtRelative(s.at)}`, 'ok'))
    : h('span', { title: (s.errors || []).join('\n') }, statusEl(`${(s.errors || []).length} Fehler beim Abgleich`, 'err'));
}

const kindLabel = (c) => (c.kind === 'cluster' ? `Cluster${c.cluster ? ` „${c.cluster}“` : ''}` : 'Einzelner Host');
const kvmBadge = (n) => (n.kvm === false ? badge('ohne KVM', 'warning') : n.kvm ? badge('KVM') : null);

/* ------------------------------------------------------------------------
   Add host wizard
   ------------------------------------------------------------------------ */
export function addHostWizard(onDone) {
  const state = { step: 1, host: '', port: 8006, cert: null, takeover: null };
  const steps = ['Adresse', 'Zertifikat', 'Anmeldung', 'Ergebnis'];
  const errBox = h('div', { class: 'hidden mb-alert' });
  const content = h('div');
  const stepBar = h('div', { class: 'add-steps' });
  const showErr = (e) => { errBox.replaceChildren(alertBox('danger', errorText(e))); errBox.classList.remove('hidden'); };
  const m = openModal({ title: 'Host oder Cluster hinzufügen', icon: 'plus', size: 'lg', body: h('div', null, stepBar, errBox, content) });

  const renderSteps = () => {
    stepBar.replaceChildren(...steps.map((s, i) => h('span', { class: [i + 1 === state.step && 'active', i + 1 < state.step && 'done'] }, `${i + 1}. ${s}`)));
    errBox.classList.add('hidden');
  };

  const step1 = () => {
    state.step = 1;
    renderSteps();
    const form = createForm([
      { name: 'host', label: 'Adresse des Hosts (IP oder DNS-Name)', required: true, value: state.host, placeholder: 'z. B. 172.20.40.11', pattern: /^[A-Za-z0-9.\-:]+$/, patternMsg: 'IP-Adresse oder Hostname' },
      { name: 'port', label: 'Port der Proxmox-VE-API', type: 'number', value: state.port, min: 1, max: 65535, half: true },
      { type: 'info', content: alertBox('info', 'Bei einem Cluster genügt ein Knoten: Die weiteren Knoten werden automatisch erkannt und als Ausweichendpunkte genutzt.') },
    ]);
    mount(content, form.el);
    const next = btn('Weiter', {
      kind: 'primary', icon: 'chevronRight',
      onClick: async () => {
        if (!form.validate()) return;
        const v = form.getValues();
        state.host = v.host.trim();
        state.port = Number(v.port) || 8006;
        try {
          state.cert = await cloud.post('/cloud/connections/probe', { host: state.host, port: state.port });
          step2();
        } catch (e) { showErr(e); }
      },
    });
    m.setButtons([btn('Abbrechen', { onClick: () => m.close() }), next]);
  };

  const step2 = () => {
    state.step = 2;
    renderSteps();
    const c = state.cert;
    const confirm = h('input', { type: 'checkbox' });
    mount(content, h('div', { class: 'flex-col gap-12' },
      h('p', null, `${state.host}:${state.port} meldet sich mit folgendem Zertifikat. Die Appliance akzeptiert künftig nur noch genau dieses Zertifikat (Fingerabdruck-Pinning).`),
      kv([
        ['Ausgestellt für', cn(c.subject)],
        ['Aussteller', cn(c.issuer)],
        ['Gültig', `${c.not_before || '?'} – ${c.not_after || '?'}`],
        ['SHA-256-Fingerabdruck', h('div', { class: 'fp' }, c.fingerprint)],
      ]),
      alertBox('warning', h('div', null, 'Vergleichen Sie den Fingerabdruck mit dem Host, z. B. auf dessen Konsole mit ',
        h('code', null, 'pvenode cert info'), ' oder in der Proxmox-VE-Oberfläche unter Host → System → Zertifikate. So schließen Sie einen Man-in-the-Middle aus.')),
      h('label', { class: 'check' }, confirm, h('span', null, 'Ich habe den Fingerabdruck geprüft und vertraue diesem Host.'))));
    const next = btn('Weiter', { kind: 'primary', icon: 'chevronRight', disabled: true, onClick: () => step3() });
    confirm.addEventListener('change', () => { next.disabled = !confirm.checked; });
    m.setButtons([btn('Zurück', { onClick: () => step1() }), next]);
  };

  const step3 = () => {
    state.step = 3;
    renderSteps();
    const form = createForm([
      { name: 'name', label: 'Anzeigename', optional: true, placeholder: 'Standard: Cluster- bzw. Hostname', half: true },
      { name: 'type', label: 'Anmeldung', type: 'segmented', options: [['password', 'Benutzer & Passwort'], ['token', 'API-Token']], value: 'password' },
      { name: 'username', label: 'Benutzer', value: 'root@pam', showIf: (v) => v.type === 'password', required: true, half: true },
      { name: 'password', label: 'Passwort', type: 'password', showIf: (v) => v.type === 'password', required: true, half: true, autocomplete: 'off' },
      { name: 'otp', label: 'TOTP-Code', optional: true, showIf: (v) => v.type === 'password', half: true, inputmode: 'numeric', help: 'Nur falls für das Konto eine Zwei-Faktor-Anmeldung aktiv ist' },
      { name: 'tokenid', label: 'Token-ID', placeholder: 'root@pam!einrichtung', showIf: (v) => v.type === 'token', required: true, half: true },
      { name: 'secret', label: 'Geheimnis', type: 'password', showIf: (v) => v.type === 'token', required: true, half: true },
      state.takeover ? { name: 'takeover', type: 'checkbox', label: `Verwaltung von Appliance ${state.takeover} übernehmen`, help: 'Die andere Appliance verliert ihren Zugriff auf diesen Host.' } : null,
      { type: 'info', content: alertBox('info', 'Die Anmeldedaten werden nur einmal verwendet, um auf dem Host das Dienstkonto „appliance@pvecloud“ mit eigenem API-Token einzurichten. Sie werden nicht gespeichert. Benötigt werden Administrator-Rechte auf „/“.') },
    ].filter(Boolean));
    mount(content, form.el);
    const add = btn('Hinzufügen', {
      kind: 'primary', icon: 'plus',
      onClick: async () => {
        if (!form.validate()) return;
        const v = form.getValues();
        const auth = v.type === 'token'
          ? { type: 'token', tokenid: v.tokenid, secret: v.secret }
          : { type: 'password', username: v.username, password: v.password, otp: v.otp || undefined };
        if (v.takeover) auth.takeover = true;
        m.setBusy(true);
        mount(content, loading('Host wird eingerichtet und abgeglichen …'));
        m.setButtons([]);
        try {
          const r = await cloud.post('/cloud/connections', { host: state.host, port: state.port, fingerprint: state.cert.fingerprint, name: v.name || undefined, auth });
          step4(r);
        } catch (e) {
          if (e.status === 409 && e.errors && e.errors.takeover) state.takeover = e.errors.takeover;
          step3();
          showErr(e);
        } finally {
          m.setBusy(false);
        }
      },
    });
    m.setButtons([btn('Zurück', { onClick: () => step2() }), add]);
  };

  const step4 = (r) => {
    state.step = 4;
    renderSteps();
    mount(content, h('div', { class: 'flex-col gap-12' },
      (r.errors || []).length
        ? alertBox('warning', 'Der Host wurde hinzugefügt, beim Abgleich gab es aber Fehler. Details siehe unten; der Abgleich wird automatisch wiederholt.', 'Hinzugefügt mit Warnungen')
        : alertBox('success', 'Der Host ist jetzt Teil des Inventars. Benutzer, Gruppen und Berechtigungen des Single Sign-on wurden übertragen.', 'Hinzugefügt'),
      h('div', { class: 'log-list' }, [...(r.log || []), ...(r.errors || []).map((x) => `FEHLER: ${x}`)].join('\n') || 'Keine Änderungen nötig.')));
    m.setButtons([btn('Fertig', {
      kind: 'primary',
      onClick: async () => {
        m.close();
        await loadConnections();
        resources.refresh().catch(() => {});
        if (onDone) onDone(r);
      },
    })]);
  };

  step1();
  return m;
}

/* ------------------------------------------------------------------------
   Actions
   ------------------------------------------------------------------------ */
async function renameConnection(c, onDone) {
  const r = await formDialog({
    title: `Verbindung ${c.name} umbenennen`, icon: 'edit',
    fields: [{ name: 'name', label: 'Anzeigename', required: true, value: c.name, validate: (v) => (v.length > 64 ? 'Höchstens 64 Zeichen' : null) }],
    onSubmit: (v) => cloud.put(`/cloud/connections/${enc(c.id)}`, { name: v.name }).then(() => true),
  });
  if (r) { toastOk('Umbenannt'); await loadConnections(); onDone(); }
}

async function syncConnection(c, onDone) {
  const s = await cloud.post(`/cloud/connections/${enc(c.id)}/sync`);
  if (s && s.ok) toastOk('Abgleich abgeschlossen', (s.actions || []).length ? `${s.actions.length} Änderung(en) übertragen` : 'Alles aktuell');
  else toastOk('Abgleich mit Fehlern', (s && s.errors || []).slice(0, 3).join('\n'));
  onDone();
}

async function removeConnection(c, onDone) {
  const r = await confirmDialog({
    title: `${c.name} aus dem Inventar entfernen?`, danger: true, confirmText: 'Entfernen', typeToConfirm: c.name,
    message: 'Die Instanzen auf dem Host laufen unverändert weiter, werden aber nicht mehr über die Appliance verwaltet. Mandanten-Pools auf dem Host bleiben bestehen.',
    checks: [{ name: 'cleanup', label: 'Konten, Gruppen, Rollen und Berechtigungen der Appliance auf dem Host entfernen', checked: true, help: 'Empfohlen. Ohne Bereinigung bleiben „…@pvecloud“-Benutzer und „sso-…“-Gruppen auf dem Host zurück.' }],
  });
  if (!r) return;
  const res = await cloud.del(`/cloud/connections/${enc(c.id)}`, { cleanup: r.cleanup ? 1 : 0 });
  toastOk(`${c.name} entfernt`, (res && res.log || []).slice(-3).join('\n'));
  await loadConnections();
  resources.refresh().catch(() => {});
  onDone();
}

function connectionMenu(c, reload) {
  return menuButton('Aktionen', [
    { label: 'Details', icon: 'info', href: `#/connection/${enc(c.id)}` },
    canModify() ? { label: 'Jetzt abgleichen', icon: 'refresh', onClick: () => syncConnection(c, reload) } : null,
    canModify() ? { label: 'Umbenennen', icon: 'edit', onClick: () => renameConnection(c, reload) } : null,
    c.endpoints && c.endpoints[0] ? { label: 'Proxmox-VE-Oberfläche', icon: 'external', href: `https://${c.endpoints[0].host.includes(':') ? `[${c.endpoints[0].host}]` : c.endpoints[0].host}:${c.endpoints[0].port}/`, target: '_blank' } : null,
    canModify() ? 'sep' : null,
    canModify() ? { label: 'Aus Inventar entfernen', icon: 'trash', danger: true, onClick: () => removeConnection(c, reload) } : null,
  ].filter(Boolean), { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' });
}

/* ------------------------------------------------------------------------
   List
   ------------------------------------------------------------------------ */
async function listPage(ctx) {
  ctx.setTitle('Hosts & Cluster');
  const body = h('div', { class: 'flex-col gap-16' }, loading());
  const pbs = h('div', { class: 'mt-16' });
  const reload = () => load();
  mount(ctx.el,
    pageHeader({
      title: 'Hosts & Cluster', icon: 'globe',
      subtitle: 'Proxmox VE und Proxmox Backup Server',
      actions: canModify() ? [btn('PBS hinzufügen', { icon: 'archive', onClick: () => addPbs(reload) }), btn('Host hinzufügen', { kind: 'primary', icon: 'plus', onClick: () => addHostWizard(reload) })] : null,
    }),
    body, pbs);

  async function load() {
    let list;
    try { list = (await cloud.get('/cloud/connections')) || []; } catch (e) { mount(body, errorBox(e, load)); return; }
    if (!ctx.alive) return;
    renderPbs(pbs, list, canModify());
    if (!list.length) {
      mount(body, card({
        body: emptyState({
          icon: 'globe', title: 'Noch keine Proxmox-VE-Hosts verbunden',
          text: 'Fügen Sie einen Proxmox-VE-Host oder einen Knoten eines Clusters hinzu. Die Appliance richtet dort ein eigenes Dienstkonto ein und überträgt Benutzer und Berechtigungen automatisch.',
          action: canModify() ? btn('Host hinzufügen', { kind: 'primary', icon: 'plus', onClick: () => addHostWizard(reload) }) : null,
        }),
      }));
      return;
    }
    const conflicts = [...new Set(list.flatMap((c) => c.conflicts || []))];
    const totalNodes = list.reduce((a, c) => a + (c.nodes || []).length, 0);
    const totalGuests = list.reduce((a, c) => a + (c.guests || 0), 0);
    const tree = h('div', { class: 'inv-tree' });
    for (const c of list) {
      tree.append(h('div', { class: 'inv-row' },
        icon(c.kind === 'cluster' ? 'layers' : 'server', 18),
        h('div', { class: 'grow' },
          h('a', { class: 'strong', href: `#/connection/${enc(c.id)}` }, c.name),
          h('div', { class: 'meta' }, [kindLabel(c), c.version ? `PVE ${String(c.version).split('/').pop()}` : null, `${c.guests || 0} Instanzen`].filter(Boolean).join(' · '))),
        h('div', { class: 'tb-hide-sm' }, syncStatus(c)),
        connStatus(c),
        connectionMenu(c, reload)));
      for (const n of c.nodes || []) {
        tree.append(h('div', { class: 'inv-row sub' },
          icon('cpu', 16),
          h('div', { class: 'grow' }, h('a', { href: `#/node/${enc(n.node)}` }, n.node), ' ', kvmBadge(n)),
          n.status === 'online' ? statusEl('Online', 'ok') : statusEl(n.status || 'unbekannt', 'err')));
      }
    }
    mount(body,
      h('div', { class: 'grid grid-3' },
        card({ body: kv([['Verbindungen', String(list.length)], ['Hosts', String(totalNodes)], ['Instanzen', String(totalGuests)]]) }),
        card({ body: kv([['Erreichbar', `${list.filter((c) => c.ok).length} von ${list.length}`], ['Abgleich ok', `${list.filter((c) => c.sync && c.sync.ok).length} von ${list.length}`]]) }),
        card({ body: h('div', { class: 'small muted' }, 'VM-IDs sind innerhalb eines Proxmox-Clusters eindeutig. Getrennte Verbindungen können dieselbe VM-ID verwenden.') })),
      conflicts.length ? alertBox('warning', `Folgende VM-IDs existieren auf mehreren Verbindungen: ${conflicts.join(', ')}. Eine Migration zwischen diesen Verbindungen ist für diese Instanzen erst nach einer Umnummerierung möglich.`, 'Doppelte VM-IDs') : null,
      card({ title: 'Inventar', flush: true, body: tree }));
  }

  ctx.poll(load, 15000);
  if (ctx.query.get('add') === '1' && canModify()) {
    ctx.setQuery({});
    addHostWizard(reload);
  }
}

/* ------------------------------------------------------------------------
   Detail
   ------------------------------------------------------------------------ */
async function detailPage(ctx) {
  const id = ctx.params.id;
  const body = h('div', null, loading());
  mount(ctx.el, body);
  const reload = () => load();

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
      rowKey: (n) => n.node, footer: false, compact: true,
      columns: [
        { key: 'node', title: 'Host', render: (n) => h('a', { class: 'strong', href: `#/node/${enc(n.node)}` }, n.node) },
        { key: 'status', title: 'Status', render: (n) => (n.status === 'online' ? statusEl('Online', 'ok') : statusEl(n.status || 'unbekannt', 'err')) },
        { key: 'kvm', title: 'Virtualisierung', render: (n) => (n.kvm === false ? h('span', null, badge('ohne KVM', 'warning'), ' nur Container sinnvoll') : n.kvm ? badge('KVM verfügbar', 'success') : h('span', { class: 'faint' }, 'unbekannt')) },
      ],
    });
    nodes.setRows(c.nodes || []);
    const s = c.sync || {};
    mount(body,
      pageHeader({
        title: c.name, icon: c.kind === 'cluster' ? 'layers' : 'server', status: connStatus(c),
        crumbs: [['Hosts & Cluster', '#/connections'], [c.name]],
        subtitle: kindLabel(c),
        actions: [
          canModify() ? btn('Jetzt abgleichen', { icon: 'refresh', onClick: () => syncConnection(c, reload) }) : null,
          connectionMenu(c, () => { if (!list.some((x) => x.id === id)) location.hash = '#/connections'; else reload(); }),
        ].filter(Boolean),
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
          }),
          card({
            title: 'Konto der Appliance',
            body: h('div', { class: 'small flex-col gap-8' },
              h('div', null, 'Dienstkonto ', h('code', null, 'appliance@pvecloud'), ' mit API-Token, Rolle Administrator auf „/“.'),
              h('div', null, 'Jeder SSO-Benutzer erhält dort das Konto ', h('code', null, '<name>@pvecloud'), ' mit eigenem Token – Proxmox VE prüft und filtert damit jede Anfrage selbst.')),
          }),
          (c.conflicts || []).length ? alertBox('warning', `VM-IDs, die auch auf anderen Verbindungen existieren: ${c.conflicts.join(', ')}`) : null)));
  }
  ctx.poll(load, 15000);
}

export default async function connectionsPage(ctx) {
  if (ctx.params.id) return detailPage(ctx);
  return listPage(ctx);
}

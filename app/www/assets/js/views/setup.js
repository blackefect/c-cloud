// First-start setup wizard (after the first administrator was created). Runs exactly once:
// the appliance marks the setup as completed and never shows it again.

import { h, mount, btn, alertBox, kv, loading, createForm, segmented } from '../ui.js';
import { cloud, errorText, session } from '../api.js';
import { appConfig, inventory, loadConnections } from '../store.js';
import { addHostWizard } from './connections.js';

const isIp = (s) => /^[0-9.]+$/.test(s) || s.includes(':');

export function renderSetupWizard(app, { onDone }) {
  const st = {
    step: 0,
    brand: appConfig.brand || 'PVE Cloud',
    certMode: 'self',
    names: location.hostname,
    cert: '', key: '',
    current: null,
  };
  const steps = ['Allgemein', 'Adresse & Zertifikat', 'Hosts & Cluster', 'Abschluss'];
  const stepsNav = h('div', { class: 'add-steps' });
  const errBox = h('div', { class: 'hidden mb-alert' });
  const body = h('div');
  const nav = h('div', { class: 'setup-nav' });
  const showErr = (e) => { errBox.replaceChildren(alertBox('danger', errorText(e))); errBox.classList.remove('hidden'); };
  const title = h('div', { class: 'card-title' });

  mount(app, h('div', { class: 'setup-page' },
    h('div', { class: 'setup-head' }, h('span', { class: 'brand-mark' }), h('div', null,
      h('h1', null, 'Ersteinrichtung'),
      h('p', { class: 'muted' }, `Angemeldet als ${session.display || session.username} · ${appConfig.brand} ${appConfig.version || ''}`))),
    stepsNav,
    h('div', { class: 'card' }, h('div', { class: 'card-header' }, title), h('div', { class: 'card-body' }, errBox, body), nav)));

  cloud.get('/cloud/appliance').then((a) => { st.current = a; if (st.step === 1) render(); }).catch(() => {});

  function go(i) { st.step = i; render(); }
  function buttons(...b) { mount(nav, ...b); }

  function render() {
    errBox.classList.add('hidden');
    stepsNav.replaceChildren(...steps.map((s, i) => h('span', { class: [i === st.step && 'active', i < st.step && 'done'] }, `${i + 1}. ${s}`)));
    title.textContent = steps[st.step];
    [general, certificate, hosts, finish][st.step]();
  }

  /* 1 ------------------------------------------------------------------ */
  function general() {
    const form = createForm([
      { name: 'brand', label: 'Name der Appliance', value: st.brand, required: true, pattern: /^.{1,40}$/, patternMsg: 'höchstens 40 Zeichen', help: 'Erscheint in der Kopfzeile, im Browser-Tab und in Authenticator-Apps (2FA).' },
      { type: 'info', content: alertBox('info', h('div', null,
        'Die Netzwerkadresse der Appliance legt der Container-Host fest (Docker). Alle übrigen Einstellungen nehmen Sie hier vor – dieser Assistent erscheint nur bei der Ersteinrichtung. ',
        'Später können Sie alles unter „Appliance“ bzw. „Hosts & Cluster“ ändern.')) },
    ]);
    mount(body, form.el);
    buttons(h('span'), btn('Weiter', { kind: 'primary', icon: 'chevronRight', onClick: () => {
      if (!form.validate()) return;
      st.brand = form.getValues().brand.trim();
      go(1);
    } }));
  }

  /* 2 ------------------------------------------------------------------ */
  function certificate() {
    const cur = st.current && st.current.certificate;
    const sub = h('div');
    let form = null;
    const renderSub = () => {
      if (st.certMode === 'self') {
        form = createForm([
          { name: 'names', label: 'Adressen der Appliance (DNS-Namen und/oder IP-Adressen)', type: 'textarea', rows: 3, value: st.names, required: true,
            help: 'Unter diesen Namen rufen Benutzer die Appliance auf; sie kommen ins Zertifikat. Mehrere durch Komma oder Zeilenumbruch trennen.' },
          { type: 'info', content: alertBox('warning', 'Ein selbst signiertes Zertifikat muss jeder Browser einmal bestätigen. Für den Produktivbetrieb empfiehlt sich ein Zertifikat Ihrer eigenen Zertifizierungsstelle.') },
        ]);
      } else if (st.certMode === 'custom') {
        form = createForm([
          { name: 'cert', label: 'Zertifikat (PEM, ggf. mit Zwischenzertifikaten)', type: 'textarea', rows: 6, mono: true, value: st.cert, required: true, placeholder: '-----BEGIN CERTIFICATE-----' },
          { name: 'key', label: 'Privater Schlüssel (PEM, unverschlüsselt)', type: 'textarea', rows: 6, mono: true, value: st.key, required: true, placeholder: '-----BEGIN PRIVATE KEY-----' },
        ]);
      } else {
        form = null;
      }
      mount(sub, form ? form.el : alertBox('info', 'Das beim ersten Start erzeugte, selbst signierte Zertifikat bleibt bestehen.'));
    };
    mount(body, h('div', { class: 'flex-col gap-16' },
      cur && !cur.error ? kv([
        ['Aktuelles Zertifikat', 'selbst signiert, beim ersten Start erzeugt'],
        ['SHA-256-Fingerabdruck', h('div', { class: 'fp' }, cur.fingerprint || '–')],
      ]) : null,
      h('div', null, segmented([['self', 'Selbst signiert für meine Adressen'], ['custom', 'Eigenes Zertifikat'], ['keep', 'Beibehalten']], st.certMode, (v) => {
        if (form) Object.assign(st, form.getValues());
        st.certMode = v;
        renderSub();
      })),
      sub));
    renderSub();
    buttons(btn('Zurück', { onClick: () => { if (form) Object.assign(st, form.getValues()); go(0); } }),
      btn('Weiter', { kind: 'primary', icon: 'chevronRight', onClick: () => {
        if (form && !form.validate()) return;
        if (form) Object.assign(st, form.getValues());
        go(2);
      } }));
  }

  /* 3 ------------------------------------------------------------------ */
  function hosts() {
    const list = h('div');
    const draw = () => {
      const conns = inventory.connections || [];
      mount(list, conns.length
        ? h('div', { class: 'inv-tree' }, conns.map((c) => h('div', { class: 'inv-row' },
          h('div', { class: 'grow' }, h('b', null, c.name || c.id), h('div', { class: 'small muted' },
            `${c.kind === 'cluster' ? 'Cluster' : 'Einzelner Host'} · ${(c.nodes || []).length || 1} Knoten`)),
          h('span', { class: 'small' }, c.ok === false ? 'nicht erreichbar' : 'verbunden'))))
        : alertBox('info', 'Noch kein Host verbunden. Fügen Sie Ihren ersten Proxmox-VE-Host oder -Cluster hinzu – oder überspringen Sie diesen Schritt und holen Sie es später unter „Hosts & Cluster“ nach.'));
    };
    mount(body, h('div', { class: 'flex-col gap-16' },
      h('p', null, 'Die Appliance verwaltet beliebig viele Proxmox-VE-Hosts und -Cluster. Für einen Cluster genügt ein Knoten.'),
      list,
      h('div', null, btn('Host oder Cluster hinzufügen', { icon: 'plus', onClick: () => addHostWizard(() => { loadConnections().then(draw); }) }))));
    draw();
    loadConnections().then(draw).catch(() => {});
    buttons(btn('Zurück', { onClick: () => go(1) }),
      btn((inventory.connections || []).length ? 'Weiter' : 'Überspringen', { kind: 'primary', icon: 'chevronRight', onClick: () => go(3) }));
  }

  /* 4 ------------------------------------------------------------------ */
  function finish() {
    const certText = { self: `selbst signiert für ${st.names.split(/[\s,;]+/).filter(Boolean).join(', ')}`, custom: 'eigenes Zertifikat', keep: 'unverändert' }[st.certMode];
    mount(body, h('div', { class: 'flex-col gap-16' },
      kv([
        ['Name', st.brand],
        ['Zertifikat', certText],
        ['Hosts & Cluster', String((inventory.connections || []).length)],
        ['Administrator', session.display || session.username],
      ]),
      st.certMode !== 'keep'
        ? alertBox('info', 'Nach dem Abschluss lädt die Seite mit dem neuen Zertifikat neu; ggf. muss der Browser es einmal bestätigen.')
        : null));
    const done = btn('Einrichtung abschließen', { kind: 'primary', icon: 'check' });
    done.addEventListener('click', async () => {
      done.classList.add('busy');
      const payload = { brand: st.brand };
      if (st.certMode === 'self') payload.certificate = { mode: 'self-signed', names: st.names };
      if (st.certMode === 'custom') payload.certificate = { mode: 'custom', cert: st.cert, key: st.key };
      try {
        const r = await cloud.post('/cloud/setup/complete', payload);
        appConfig.setup = false;
        appConfig.brand = st.brand;
        if (r.certificate_changed) {
          mount(body, alertBox('success', 'Die Einrichtung ist abgeschlossen. Das neue Zertifikat ist aktiv – die Seite wird neu geladen. Bestätigen Sie dann das neue Zertifikat im Browser. Bleibt die Seite leer, schließen Sie den Tab und rufen Sie die Adresse neu auf.'), loading('Neu laden …'));
          mount(nav);
          let target = location.href;
          const names = st.names.split(/[\s,;]+/).filter(Boolean);
          if (st.certMode === 'self' && names.length && !names.includes(location.hostname)) {
            const n = names[0];
            target = `https://${isIp(n) && n.includes(':') ? `[${n}]` : n}${location.port ? `:${location.port}` : ''}/`;
          }
          setTimeout(() => { location.href = target; location.reload(); }, 2500);
          return;
        }
        onDone();
      } catch (e) {
        showErr(e);
        done.classList.remove('busy');
        if (e.status === 400 && e.errors && (e.errors.names || e.errors.cert || e.errors.key)) go(1);
      }
    });
    buttons(btn('Zurück', { onClick: () => go(2) }), done);
  }

  render();
}

export default renderSetupWizard;

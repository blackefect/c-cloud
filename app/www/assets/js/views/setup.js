// First-start setup wizard (after the first administrator was created). Runs exactly once:
// the appliance marks the setup as completed and never shows it again.

import { h, mount, btn, alertBox, kv, loading, createForm, segmented } from '../ui.js';
import { cloud, errorText, session } from '../api.js';
import { appConfig, inventory, loadConnections } from '../store.js';
import { addHostWizard } from './connections.js';

const splitNames = (names) => names.split(/[\s,;]+/).filter(Boolean);

export function renderSetupWizard(app, { onDone }) {
  const st = {
    step: 0, current: null,
    brand: appConfig.brand || 'PVE Cloud', certMode: 'self', names: location.hostname, cert: '', key: '',
  };
  const steps = ['Allgemein', 'Adresse & Zertifikat', 'Hosts & Cluster', 'Abschluss'];
  const stepsNav = h('div', { class: 'add-steps' });
  const errBox = h('div', { class: 'hidden mb-alert' });
  const body = h('div');
  const nav = h('div', { class: 'setup-nav' });
  const showErr = (e) => { mount(errBox, alertBox('danger', errorText(e))); errBox.classList.remove('hidden'); };
  const title = h('div', { class: 'card-title' });

  mount(app, h('div', { class: 'setup-page' },
    h('div', { class: 'setup-head' }, h('span', { class: 'brand-mark' }), h('div', null,
      h('h1', null, 'Ersteinrichtung'),
      h('p', { class: 'muted' }, `Angemeldet als ${session.display || session.username} · ${appConfig.brand} ${appConfig.version || ''}`))),
    stepsNav,
    h('div', { class: 'card' }, h('div', { class: 'card-header' }, title), h('div', { class: 'card-body' }, errBox, body), nav)));

  cloud.get('/cloud/appliance').then((a) => { st.current = a; if (st.step === 1) render(); }).catch(() => {});

  const go = (i) => { st.step = i; render(); };
  const nextBtn = (label, onClick) => btn(label, { kind: 'primary', icon: 'chevronRight', onClick });

  function render() {
    errBox.classList.add('hidden');
    mount(stepsNav, steps.map((s, i) => h('span', { class: [i === st.step && 'active', i < st.step && 'done'] }, `${i + 1}. ${s}`)));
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
    mount(nav, h('span'), nextBtn('Weiter', () => {
      if (!form.validate()) return;
      Object.assign(st, form.getValues());
      go(1);
    }));
  }

  /* 2 ------------------------------------------------------------------ */
  function certificate() {
    const cur = st.current?.certificate;
    const sub = h('div');
    let form;
    const save = () => Object.assign(st, form?.getValues());
    const renderSub = () => {
      form = {
        self: () => createForm([
          { name: 'names', label: 'Adressen der Appliance (DNS-Namen und/oder IP-Adressen)', type: 'textarea', rows: 3, required: true,
            help: 'Unter diesen Namen rufen Benutzer die Appliance auf; sie kommen ins Zertifikat. Mehrere durch Komma oder Zeilenumbruch trennen.' },
          { type: 'info', content: alertBox('warning', 'Ein selbst signiertes Zertifikat muss jeder Browser einmal bestätigen. Für den Produktivbetrieb empfiehlt sich ein Zertifikat Ihrer eigenen Zertifizierungsstelle.') },
        ], st),
        custom: () => createForm([
          { name: 'cert', label: 'Zertifikat (PEM, ggf. mit Zwischenzertifikaten)', type: 'textarea', rows: 6, mono: true, required: true, placeholder: '-----BEGIN CERTIFICATE-----' },
          { name: 'key', label: 'Privater Schlüssel (PEM, unverschlüsselt)', type: 'textarea', rows: 6, mono: true, required: true, placeholder: '-----BEGIN PRIVATE KEY-----' },
        ], st),
      }[st.certMode]?.();
      mount(sub, form ? form.el : alertBox('info', 'Das beim ersten Start erzeugte, selbst signierte Zertifikat bleibt bestehen.'));
    };
    mount(body, h('div', { class: 'flex-col gap-16' },
      cur?.fingerprint ? kv([
        ['Aktuelles Zertifikat', 'selbst signiert, beim ersten Start erzeugt'],
        ['SHA-256-Fingerabdruck', h('div', { class: 'fp' }, cur.fingerprint)],
      ]) : null,
      h('div', null, segmented([['self', 'Selbst signiert für meine Adressen'], ['custom', 'Eigenes Zertifikat'], ['keep', 'Beibehalten']], st.certMode, (v) => {
        save();
        st.certMode = v;
        renderSub();
      })),
      sub));
    renderSub();
    mount(nav, btn('Zurück', { onClick: () => { save(); go(0); } }), nextBtn('Weiter', () => {
      if (form && !form.validate()) return;
      save();
      go(2);
    }));
  }

  /* 3 ------------------------------------------------------------------ */
  function hosts() {
    const list = h('div');
    const draw = () => {
      const conns = inventory.connections;
      mount(nav, btn('Zurück', { onClick: () => go(1) }), nextBtn(conns.length ? 'Weiter' : 'Überspringen', () => go(3)));
      mount(list, conns.length
        ? h('div', { class: 'inv-tree' }, conns.map((c) => h('div', { class: 'inv-row' },
          h('div', { class: 'grow' }, h('b', null, c.name || c.id), h('div', { class: 'small muted' },
            `${c.kind === 'cluster' ? 'Cluster' : 'Einzelner Host'} · ${c.nodes?.length || 1} Knoten`)),
          h('span', { class: 'small' }, c.ok === false ? 'nicht erreichbar' : 'verbunden'))))
        : alertBox('info', 'Noch kein Host verbunden. Fügen Sie Ihren ersten Proxmox-VE-Host oder -Cluster hinzu – oder überspringen Sie diesen Schritt und holen Sie es später unter „Hosts & Cluster“ nach.'));
    };
    mount(body, h('div', { class: 'flex-col gap-16' },
      h('p', null, 'Die Appliance verwaltet beliebig viele Proxmox-VE-Hosts und -Cluster. Für einen Cluster genügt ein Knoten.'),
      list,
      h('div', null, btn('Host oder Cluster hinzufügen', { icon: 'plus', onClick: () => addHostWizard(draw) }))));
    draw();
    loadConnections().then(() => { if (st.step === 2) draw(); });
  }

  /* 4 ------------------------------------------------------------------ */
  function finish() {
    const certText = { self: `selbst signiert für ${splitNames(st.names).join(', ')}`, custom: 'eigenes Zertifikat', keep: 'unverändert' }[st.certMode];
    mount(body, h('div', { class: 'flex-col gap-16' },
      kv([
        ['Name', st.brand],
        ['Zertifikat', certText],
        ['Hosts & Cluster', String(inventory.connections.length)],
        ['Administrator', session.display || session.username],
      ]),
      st.certMode !== 'keep'
        ? alertBox('info', 'Nach dem Abschluss lädt die Seite mit dem neuen Zertifikat neu; ggf. muss der Browser es einmal bestätigen.')
        : null));
    const done = btn('Einrichtung abschließen', { kind: 'primary', icon: 'check', onClick: async () => {
      const cert = { self: { mode: 'self-signed', names: st.names }, custom: { mode: 'custom', cert: st.cert, key: st.key } }[st.certMode];
      try {
        const r = await cloud.post('/cloud/setup/complete', { brand: st.brand, certificate: cert });
        Object.assign(appConfig, { setup: false, brand: st.brand });
        if (r.certificate_changed) {
          mount(body, alertBox('success', 'Die Einrichtung ist abgeschlossen. Das neue Zertifikat ist aktiv – die Seite wird neu geladen. Bestätigen Sie dann das neue Zertifikat im Browser. Bleibt die Seite leer, schließen Sie den Tab und rufen Sie die Adresse neu auf.'), loading('Neu laden …'));
          mount(nav);
          const names = splitNames(st.names);
          const moved = st.certMode === 'self' && names.length && !names.includes(location.hostname.replace(/^\[|\]$/g, ''));
          setTimeout(() => {
            if (moved) location.href = `https://${names[0].includes(':') ? `[${names[0]}]` : names[0]}${location.port ? `:${location.port}` : ''}/`;
            else location.reload();
          }, 2500);
          return;
        }
        onDone();
      } catch (e) {
        if (e.errors?.names || e.errors?.cert || e.errors?.key) go(1);
        showErr(e);
      }
    } });
    mount(nav, btn('Zurück', { onClick: () => go(2) }), done);
  }

  render();
}

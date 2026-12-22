// Login of the appliance (own single sign-on): password, TOTP / recovery code, first-run setup

import { h, mount, icon, btn, alertBox, segmented, loading } from '../ui.js';
import { login, loginTfa, setupAppliance, restoreAppliance, errorText } from '../api.js';
import { appConfig } from '../store.js';
import { bytesToB64, sleep } from '../util.js';

const STORE_KEY = 'pvecloud-login';

function aside() {
  const feature = (ic, text) => h('div', { class: 'login-feature' }, icon(ic, 18), h('span', null, text));
  return h('div', { class: 'login-aside' },
    h('div', { class: 'login-brand' }, h('span', { class: 'brand-mark' }), appConfig.brand),
    h('div', { class: 'login-hero' },
      h('h1', null, 'Ihre Cloud.', h('br'), 'Über alle Ihre Hosts.'),
      h('p', null, 'Eine zentrale Appliance für alle Proxmox-VE-Hosts und -Cluster: Instanzen bereitstellen, verteilen, migrieren und absichern – mit eigener Anmeldung und Mandanten.'),
      h('div', { class: 'login-features' },
        feature('cpu', 'Mehrere Hosts & Cluster'),
        feature('activity', 'Platzierung & Migration'),
        feature('users', 'Single Sign-on & Mandanten'),
        feature('lock', 'Zwei-Faktor-Anmeldung'),
        feature('terminal', 'Konsole direkt im Browser'),
        feature('package', 'Läuft als Docker-Container'))),
    h('div', { class: 'login-foot' }, appConfig.hostname ? `Appliance ${appConfig.hostname} · ` : '', `${appConfig.brand} ${appConfig.version || ''}`));
}

function errorArea(msg) {
  const box = h('div', { class: ['mb-alert', !msg && 'hidden'] }, msg ? alertBox('warning', msg) : null);
  box.show = (text) => { mount(box, alertBox('danger', text)); box.classList.remove('hidden'); };
  box.hide = () => box.classList.add('hidden');
  return box;
}

const input = (id, attrs) => h('input', { class: 'input', id, autocapitalize: 'off', spellcheck: 'false', ...attrs });

const labelled = (label, control, help) => h('div', { class: 'field' },
  h('label', { class: 'field-label', for: control.id }, label), control, help ? h('div', { class: 'field-help' }, help) : null);

/** Form with one button; errors thrown by onSubmit are shown in `err`. */
function loginForm(err, submitText, fields, onSubmit) {
  const submit = btn(submitText, { kind: 'primary', size: 'lg', className: 'btn-block', type: 'submit' });
  return h('form', {
    class: 'form', novalidate: true,
    onsubmit: async (e) => {
      e.preventDefault();
      if (submit.classList.contains('busy')) return;
      submit.classList.add('busy');
      err.hide();
      try { await onSubmit(); } catch (ex) { err.show(errorText(ex)); } finally { submit.classList.remove('busy'); }
    },
  }, fields, h('div', { class: 'field' }, submit));
}

/** Throws the message of the first condition that is true. */
const check = (...problems) => { for (const [bad, message] of problems) if (bad) throw new Error(message); };

export function renderLogin(app, { message, onSuccess }) {
  const main = h('div', { class: 'login-box' });
  mount(app, h('div', { class: 'login' }, aside(), h('div', { class: 'login-main' }, main)));
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); } catch { /* ignore */ }

  const meta = () => h('div', { class: 'login-meta' }, h('span', null, `${appConfig.brand} ${appConfig.version || ''}`),
    h('span', { class: 'faint' }, 'Single Sign-on der Appliance'));

  /* ---------------- first start ---------------- */
  const showSetup = (mode) => {
    const err = errorArea();
    const code = input('setup-code', { autocomplete: 'off', placeholder: 'XXXX-XXXX-XXXX-XXXX', maxlength: 40 });
    const codeField = labelled('Einrichtungscode', code,
      h('span', null, 'Steht beim ersten Start im Protokoll des Containers: ', h('code', null, 'docker logs pve-cloud'), '.'));
    const noCode = () => [!code.value.trim(), 'Bitte den Einrichtungscode eingeben.'];
    let form;
    if (mode === 'new') {
      const user = input('setup-user', { autocomplete: 'username', value: 'admin' });
      const first = input('setup-first', { autocomplete: 'given-name' });
      const last = input('setup-last', { autocomplete: 'family-name' });
      const mail = input('setup-mail', { type: 'email', autocomplete: 'email' });
      const pass = input('setup-pass', { type: 'password', autocomplete: 'new-password' });
      const pass2 = input('setup-pass2', { type: 'password', autocomplete: 'new-password' });
      form = loginForm(err, 'Weiter', [
        codeField,
        labelled('Benutzername des ersten Administrators', user),
        labelled('Vorname (optional)', first),
        labelled('Nachname (optional)', last),
        labelled('E-Mail (optional)', mail),
        labelled('Passwort (mind. 8 Zeichen)', pass),
        labelled('Passwort wiederholen', pass2),
      ], async () => {
        const username = user.value.trim().toLowerCase();
        check(noCode(),
          [!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(username), 'Benutzername: Kleinbuchstaben, Ziffern, Punkt, Unterstrich und Bindestrich.'],
          [pass.value.length < 8, 'Das Passwort muss mindestens 8 Zeichen lang sein.'],
          [pass.value !== pass2.value, 'Die Passwörter stimmen nicht überein.']);
        await setupAppliance(code.value.trim(), username, pass.value,
          { firstname: first.value.trim(), lastname: last.value.trim(), email: mail.value.trim() });
        localStorage.setItem(STORE_KEY, JSON.stringify({ username }));
        appConfig.setup = 'pending';
        onSuccess({ firstRun: true });
      });
    } else {
      const file = h('input', { class: 'input', id: 'setup-file', type: 'file', accept: '.pvecbak,application/octet-stream' });
      const pass = input('setup-pass', { type: 'password', autocomplete: 'off' });
      form = loginForm(err, 'Wiederherstellen', [
        codeField,
        labelled('Sicherungsdatei (.pvecbak)', file, 'Erstellt auf der bisherigen Appliance unter „Appliance → Konfigurationssicherung“.'),
        labelled('Kennwort der Sicherung', pass),
      ], async () => {
        const f = file.files[0];
        check(noCode(), [!f, 'Bitte die Sicherungsdatei auswählen.'], [f && f.size > 8 * 1024 * 1024, 'Die Datei ist zu groß für eine Konfigurationssicherung.']);
        const data = bytesToB64(await f.arrayBuffer());
        const res = await restoreAppliance(code.value.trim(), pass.value, data);
        mount(main,
          h('h2', null, 'Konfiguration wiederhergestellt'),
          alertBox('success', `Die Konfiguration von „${res.hostname || 'Appliance'}“ wurde übernommen. Die Appliance startet neu; anschließend melden Sie sich mit den bisherigen Zugangsdaten an.`),
          loading('Appliance startet neu …'));
        await sleep(2500);
        for (let i = 0; i < 30; i += 1) {
          const r = await fetch('/cloud/config.json', { cache: 'no-store' }).catch(() => null); // restarting
          if (r && r.ok) break;
          await sleep(1000);
        }
        location.reload();
      });
    }
    mount(main,
      h('h2', null, 'Willkommen'),
      h('p', { class: 'lead' }, mode === 'new'
        ? 'Die Appliance startet zum ersten Mal. Legen Sie zuerst den Administrator an; danach führt Sie der Assistent durch die übrigen Einstellungen.'
        : 'Übernehmen Sie die komplette Konfiguration einer bisherigen Appliance: Benutzer, Hosts, Mandanten und Einstellungen.'),
      h('div', { class: 'mb-16' }, segmented([['new', 'Neu einrichten'], ['restore', 'Aus Sicherung wiederherstellen']], mode, showSetup)),
      err, form, meta());
    code.focus();
  };

  /* ---------------- password ---------------- */
  const showPasswordStep = (msg) => {
    const err = errorArea(msg);
    const user = input('login-user', { autocomplete: 'username', value: saved.username || '' });
    const pass = input('login-pass', { type: 'password', autocomplete: 'current-password' });
    const form = loginForm(err, 'Anmelden', [labelled('Benutzername', user), labelled('Passwort', pass)], async () => {
      const username = user.value.trim().toLowerCase();
      check([!username || !pass.value, 'Bitte Benutzername und Passwort eingeben.']);
      try {
        const r = await login(username, pass.value);
        localStorage.setItem(STORE_KEY, JSON.stringify({ username }));
        if (r.tfa) showTfaStep(r.tfa); else onSuccess();
      } catch (ex) {
        pass.value = '';
        pass.focus();
        check([ex.status === 401, 'Anmeldung fehlgeschlagen. Bitte Benutzername und Passwort prüfen.']);
        throw ex;
      }
    });
    mount(main,
      h('h2', null, 'Anmelden'),
      h('p', { class: 'lead' }, 'Melden Sie sich mit Ihrem Konto der Appliance an.'),
      err, form, meta());
    (saved.username ? pass : user).focus();
  };

  /* ---------------- second factor ---------------- */
  const showTfaStep = (pending, recovery = false) => {
    const err = errorArea();
    const code = input('login-code', {
      class: ['input', !recovery && 'tfa-code'], autocomplete: 'one-time-code', inputmode: recovery ? 'text' : 'numeric',
      maxlength: recovery ? 32 : 6, placeholder: recovery ? 'xxxxxx-xxxxxx' : '000000',
    });
    const form = loginForm(err, 'Bestätigen', labelled(recovery ? 'Einer Ihrer Wiederherstellungscodes' : 'Sechsstelliger Code aus Ihrer Authenticator-App', code), async () => {
      const v = code.value.trim();
      if (!v) return;
      try {
        await loginTfa(pending, v);
        onSuccess();
      } catch (ex) {
        if (ex.status === 401 && /abgelaufen/.test(ex.message)) { showPasswordStep('Die Anmeldung ist abgelaufen. Bitte erneut anmelden.'); return; }
        code.value = '';
        code.focus();
        check([ex.status === 401, 'Der Code ist falsch.']);
        throw ex;
      }
    });
    if (!recovery) code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, ''); if (code.value.length === 6) form.requestSubmit(); });
    mount(main,
      h('h2', null, 'Zwei-Faktor-Bestätigung'),
      h('p', { class: 'lead' }, `Für ${pending.username} ist ein zweiter Faktor eingerichtet.`),
      err, form,
      h('div', { class: 'mt-12' }, h('a', { href: '#', class: 'small', onclick: (e) => { e.preventDefault(); showTfaStep(pending, !recovery); } },
        recovery ? 'Code aus der Authenticator-App verwenden' : 'Kein Zugriff auf die App? Wiederherstellungscode verwenden')),
      h('div', { class: 'mt-24' }, btn('Zurück zur Anmeldung', { kind: 'ghost', icon: 'chevronLeft', onClick: () => showPasswordStep() })));
    code.focus();
  };

  if (appConfig.setup === 'code') showSetup('new'); else showPasswordStep(message);
}

// Login of the appliance (own single sign-on): password, TOTP / recovery code, first-run setup

import { h, mount, icon, btn, alertBox } from '../ui.js';
import { login, loginTfa, setupAppliance, errorText } from '../api.js';
import { appConfig } from '../store.js';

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
        feature('shield', 'Hochverfügbare Appliance'))),
    h('div', { class: 'login-foot' }, appConfig.hostname ? `Appliance ${appConfig.hostname} · ` : '', `${appConfig.brand} ${appConfig.version || ''}`));
}

function errorArea(msg, kind = 'warning') {
  const box = h('div', { class: msg ? 'mb-alert' : 'hidden mb-alert' }, msg ? alertBox(kind, msg) : null);
  box.show = (text, k = 'danger') => { box.replaceChildren(alertBox(k, text)); box.classList.remove('hidden'); };
  box.hide = () => box.classList.add('hidden');
  return box;
}

function input(id, attrs = {}) {
  return h('input', { class: 'input', id, autocapitalize: 'off', spellcheck: 'false', ...attrs });
}

const labelled = (id, label, control, help) => h('div', { class: 'field' },
  h('label', { class: 'field-label', for: id }, label), control, help ? h('div', { class: 'field-help' }, help) : null);

export function renderLogin(app, { message, onSuccess }) {
  const main = h('div', { class: 'login-box' });
  mount(app, h('div', { class: 'login' }, aside(), h('div', { class: 'login-main' }, main)));
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}'); } catch { /* ignore */ }

  const meta = () => h('div', { class: 'login-meta' }, h('span', null, `${appConfig.brand} ${appConfig.version || ''}`),
    h('span', { class: 'faint' }, 'Single Sign-on der Appliance'));

  /* ---------------- first start ---------------- */
  const showSetup = () => {
    const err = errorArea();
    const code = input('setup-code', { autocomplete: 'off', placeholder: 'XXXX-XXXX-XXXX-XXXX', maxlength: 40 });
    const user = input('setup-user', { autocomplete: 'username', value: 'admin' });
    const pass = input('setup-pass', { type: 'password', autocomplete: 'new-password' });
    const pass2 = input('setup-pass2', { type: 'password', autocomplete: 'new-password' });
    const submit = btn('Appliance einrichten', { kind: 'primary', size: 'lg', className: 'btn-block', type: 'submit' });
    const form = h('form', { class: 'form', novalidate: true },
      labelled('setup-code', 'Einrichtungscode', code, 'Steht in der Ausgabe des Bereitstellungsskripts bzw. in /var/lib/pve-cloud/setup-code auf der Appliance.'),
      labelled('setup-user', 'Benutzername des ersten Administrators', user),
      labelled('setup-pass', 'Passwort (mind. 8 Zeichen)', pass),
      labelled('setup-pass2', 'Passwort wiederholen', pass2),
      h('div', { class: 'field' }, submit));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = user.value.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9._-]{0,62}$/.test(name)) { err.show('Benutzername: Kleinbuchstaben, Ziffern, Punkt, Unterstrich und Bindestrich.'); return; }
      if (pass.value.length < 8) { err.show('Das Passwort muss mindestens 8 Zeichen lang sein.'); return; }
      if (pass.value !== pass2.value) { err.show('Die Passwörter stimmen nicht überein.'); return; }
      submit.classList.add('busy');
      err.hide();
      try {
        await setupAppliance(code.value.trim(), name, pass.value);
        localStorage.setItem(STORE_KEY, JSON.stringify({ username: name }));
        appConfig.setup = false;
        onSuccess({ firstRun: true });
      } catch (ex) {
        err.show(errorText(ex));
      } finally {
        submit.classList.remove('busy');
      }
    });
    mount(main,
      h('h2', null, 'Willkommen'),
      h('p', { class: 'lead' }, 'Die Appliance ist noch nicht eingerichtet. Legen Sie den ersten Administrator des Single Sign-on an.'),
      err, form, meta());
    code.focus();
  };

  /* ---------------- password ---------------- */
  const showPasswordStep = (msg) => {
    const err = errorArea(msg);
    const user = input('login-user', { autocomplete: 'username', value: saved.username || '' });
    const pass = input('login-pass', { type: 'password', autocomplete: 'current-password' });
    const submit = btn('Anmelden', { kind: 'primary', size: 'lg', className: 'btn-block', type: 'submit' });
    const form = h('form', { class: 'form', novalidate: true },
      labelled('login-user', 'Benutzername', user),
      labelled('login-pass', 'Passwort', pass),
      h('div', { class: 'field' }, submit));

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!user.value.trim() || !pass.value) { err.show('Bitte Benutzername und Passwort eingeben.'); return; }
      submit.classList.add('busy');
      err.hide();
      try {
        const username = user.value.trim().toLowerCase();
        const r = await login(username, pass.value);
        localStorage.setItem(STORE_KEY, JSON.stringify({ username }));
        if (r.tfa) { showTfaStep(r.tfa); return; }
        onSuccess();
      } catch (ex) {
        err.show(ex.status === 401 ? 'Anmeldung fehlgeschlagen. Bitte Benutzername und Passwort prüfen.' : errorText(ex));
        pass.value = '';
        pass.focus();
      } finally {
        submit.classList.remove('busy');
      }
    });

    mount(main,
      h('h2', null, 'Anmelden'),
      h('p', { class: 'lead' }, 'Melden Sie sich mit Ihrem Konto der Appliance an.'),
      err, form, meta());
    (saved.username ? pass : user).focus();
  };

  /* ---------------- second factor ---------------- */
  const showTfaStep = (pending) => {
    const err = errorArea();
    let recovery = false;
    const body = h('div');
    const render = () => {
      err.hide();
      const code = h('input', {
        class: ['input', !recovery && 'tfa-code'], autocomplete: 'one-time-code', inputmode: recovery ? 'text' : 'numeric',
        maxlength: recovery ? 32 : 6, placeholder: recovery ? 'xxxxx-xxxxx' : '000000', 'aria-label': 'Code', spellcheck: 'false',
      });
      const submit = btn('Bestätigen', { kind: 'primary', size: 'lg', className: 'btn-block', type: 'submit' });
      const form = h('form', { class: 'flex-col gap-12', novalidate: true },
        h('label', { class: 'field-label' }, recovery ? 'Einer Ihrer Wiederherstellungscodes' : 'Sechsstelliger Code aus Ihrer Authenticator-App'),
        code, submit);
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const v = code.value.trim();
        if (!v) return;
        submit.classList.add('busy');
        err.hide();
        try {
          await loginTfa(pending, v);
          onSuccess();
        } catch (ex) {
          if (ex.status === 401 && /abgelaufen/.test(ex.message)) showPasswordStep('Die Anmeldung ist abgelaufen. Bitte erneut anmelden.');
          else { err.show(ex.status === 401 ? 'Der Code ist falsch.' : errorText(ex)); code.value = ''; code.focus(); }
        } finally {
          submit.classList.remove('busy');
        }
      });
      if (!recovery) code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, ''); if (code.value.length === 6) form.requestSubmit(); });
      mount(body, form,
        h('div', { class: 'mt-12' }, h('a', {
          href: '#', class: 'small',
          onclick: (e) => { e.preventDefault(); recovery = !recovery; render(); },
        }, recovery ? 'Code aus der Authenticator-App verwenden' : 'Kein Zugriff auf die App? Wiederherstellungscode verwenden')));
      setTimeout(() => code.focus(), 0);
    };
    mount(main,
      h('h2', null, 'Zwei-Faktor-Bestätigung'),
      h('p', { class: 'lead' }, `Für ${pending.username} ist ein zweiter Faktor eingerichtet.`),
      err, body,
      h('div', { class: 'mt-24' }, btn('Zurück zur Anmeldung', { kind: 'ghost', icon: 'chevronLeft', onClick: () => showPasswordStep() })));
    render();
  };

  if (appConfig.setup) showSetup(); else showPasswordStep(message);
}

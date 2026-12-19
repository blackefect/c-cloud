// "Mein Konto": profile, password, two-factor authentication (single sign-on of the appliance), appearance

import { h, mount, btn, card, pageHeader, formDialog, toastOk, alertBox, statusEl, kv, segmented, openModal, secretBox } from '../ui.js';
import { cloud, cloudRequest, session, logout, renewTicket } from '../api.js';
import { appConfig } from '../store.js';
import { fmtDate, downloadText, initials } from '../util.js';
import { getTheme, setTheme } from '../main.js';

let qrPromise = null;
export function loadQr() {
  if (window.QRCode) return Promise.resolve(window.QRCode);
  if (!qrPromise) {
    qrPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = '/qrcode.min.js';
      s.onload = () => resolve(window.QRCode);
      s.onerror = () => { qrPromise = null; reject(new Error('QR-Code-Bibliothek konnte nicht geladen werden (kein Host erreichbar)')); };
      document.head.append(s);
    });
  }
  return qrPromise;
}

export function showRecoveryCodes(codes, name, onDone) {
  const text = codes.join('\n');
  const m = openModal({
    title: 'Ihre Wiederherstellungscodes', icon: 'key', dismissable: false,
    body: h('div', { class: 'flex-col gap-16' },
      alertBox('warning', 'Bewahren Sie diese Codes sicher auf (z. B. im Passwortmanager oder ausgedruckt). Jeder Code funktioniert genau einmal, falls Sie keinen Zugriff auf Ihre Authenticator-App haben. Sie werden nicht erneut angezeigt.'),
      h('div', { class: 'recovery-codes' }, codes.map((c) => h('span', null, c)))),
    buttons: [
      btn('Herunterladen', { icon: 'download', onClick: () => downloadText(`wiederherstellungscodes-${name}.txt`, `${appConfig.brand} – Wiederherstellungscodes für ${name}\n\n${text}\n`) }),
      btn('Fertig', { kind: 'primary', onClick: () => { m.close(); if (onDone) onDone(); } }),
    ],
  });
}

async function enableTotp(onDone) {
  const step1 = await formDialog({
    title: 'Authenticator-App einrichten', icon: 'shieldcheck', submitText: 'Weiter',
    intro: 'Zur Bestätigung geben Sie bitte Ihr Passwort ein.',
    fields: [{ name: 'password', label: 'Ihr Passwort', type: 'password', required: true, autocomplete: 'current-password' }],
    onSubmit: (v) => cloud.post('/cloud/account/totp', { password: v.password }),
  });
  if (!step1) return;
  const qrBox = h('div', { class: 'qr-box', style: { width: '200px', height: '200px' } });
  loadQr().then((QRCode) => {
    new QRCode(qrBox, { text: step1.uri, width: 180, height: 180, correctLevel: QRCode.CorrectLevel.M });
  }).catch((e) => mount(qrBox, h('span', { class: 'small' }, e.message)));
  const r = await formDialog({
    title: 'Authenticator-App einrichten', icon: 'shieldcheck', size: 'lg', submitText: 'Aktivieren',
    intro: h('div', { class: 'flex wrap gap-16', style: { alignItems: 'flex-start' } },
      qrBox,
      h('div', { class: 'flex-col gap-8', style: { flex: '1', minWidth: '240px' } },
        h('div', null, '1. Scannen Sie den QR-Code mit einer Authenticator-App (z. B. Aegis, Google Authenticator, 1Password).'),
        h('div', null, '2. Oder geben Sie den Schlüssel manuell ein:'),
        secretBox(step1.secret.replace(/(.{4})/g, '$1 ').trim()),
        h('div', null, '3. Geben Sie zur Bestätigung den aktuellen 6-stelligen Code ein.'))),
    fields: [
      { name: 'code', label: 'Code aus der App', required: true, pattern: /^\d{6}$/, patternMsg: '6 Ziffern', autocomplete: 'one-time-code', inputmode: 'numeric' },
    ],
    onSubmit: (v) => cloud.put('/cloud/account/totp', { code: v.code }),
  });
  if (!r) return;
  toastOk('Zwei-Faktor-Anmeldung aktiviert');
  showRecoveryCodes(r.recovery || [], session.username, onDone);
}

export default async function accountPage(ctx) {
  ctx.setTitle('Mein Konto');
  const profileHost = h('div');
  const tfaHost = h('div');
  let me = null;

  const editProfile = async () => {
    const r = await formDialog({
      title: 'Profil bearbeiten', icon: 'user',
      fields: [
        { name: 'firstname', label: 'Vorname', half: true, value: me.firstname },
        { name: 'lastname', label: 'Nachname', half: true, value: me.lastname },
        { name: 'email', label: 'E-Mail', type: 'email', value: me.email, optional: true },
      ],
      onSubmit: (v) => cloud.put('/cloud/account', v),
    });
    if (r) { toastOk('Profil gespeichert'); renewTicket().catch(() => {}); load(); }
  };

  const disableTotp = async () => {
    const r = await formDialog({
      title: 'Zwei-Faktor-Anmeldung deaktivieren?', danger: true, submitText: 'Deaktivieren', icon: 'alert',
      intro: 'Ihr Konto ist danach nur noch durch das Passwort geschützt. Die Wiederherstellungscodes werden ungültig.',
      fields: [{ name: 'password', label: 'Ihr Passwort', type: 'password', required: true, autocomplete: 'current-password' }],
      onSubmit: (v) => cloudRequest('DELETE', '/cloud/account/totp', { password: v.password }).then(() => true),
    });
    if (r) { toastOk('Zwei-Faktor-Anmeldung deaktiviert'); renewTicket().catch(() => {}); load(); }
  };

  const load = async () => {
    try { me = await cloud.get('/cloud/account'); } catch (e) { mount(profileHost, alertBox('danger', e.message)); return; }
    const name = [me.firstname, me.lastname].filter(Boolean).join(' ');
    mount(profileHost, card({
      title: 'Profil',
      actions: [btn('Bearbeiten', { size: 'sm', icon: 'edit', onClick: editProfile })],
      body: h('div', { class: 'flex gap-16', style: { alignItems: 'center' } },
        h('div', { class: 'avatar avatar-lg', style: { width: '56px', height: '56px', display: 'grid', placeItems: 'center', background: 'var(--primary)', color: '#fff', fontSize: '20px', fontWeight: '700', flex: 'none' } }, initials(name || me.userid)),
        h('div', { style: { flex: '1' } }, kv([
          ['Benutzer', h('span', { class: 'strong' }, me.userid)],
          ['Name', name || '–'],
          ['E-Mail', me.email || '–'],
          ['Gruppen', me.groups.length ? me.groups.join(', ') : '–'],
          ['Letzte Anmeldung', me.last_login ? fmtDate(me.last_login, true) : '–'],
          ['Gültig bis', Number(me.expire) ? fmtDate(me.expire, true) : 'unbegrenzt'],
        ]))),
    }));
    mount(tfaHost, card({
      title: 'Zwei-Faktor-Anmeldung',
      subtitle: 'Zusätzlicher Schutz für Ihr Konto der Appliance',
      actions: me.tfa
        ? [btn('Deaktivieren', { size: 'sm', icon: 'trash', kind: 'danger-outline', onClick: disableTotp })]
        : [btn('Authenticator-App einrichten', { size: 'sm', icon: 'plus', kind: 'primary', onClick: () => enableTotp(load) })],
      body: me.tfa
        ? h('div', { class: 'flex-col gap-8' },
          h('div', null, statusEl('Aktiv – Authenticator-App (TOTP)', 'ok')),
          h('div', { class: 'small muted' }, `Wiederherstellungscodes übrig: ${me.recovery_left}`),
          me.recovery_left <= 2 ? alertBox('warning', 'Nur noch wenige Wiederherstellungscodes. Deaktivieren und neu einrichten erzeugt neue Codes.') : null)
        : h('div', { class: 'flex-col gap-8' },
          h('div', null, statusEl('Nicht eingerichtet', 'off')),
          h('div', { class: 'small muted' }, 'Bei der Anmeldung wird zusätzlich ein Code aus einer Authenticator-App abgefragt.')),
    }));
  };

  const changePassword = async () => {
    const r = await formDialog({
      title: 'Passwort ändern', icon: 'lock', submitText: 'Passwort ändern',
      intro: 'Nach der Änderung werden alle anderen Sitzungen abgemeldet.',
      fields: [
        { name: 'current', label: 'Aktuelles Passwort', type: 'password', required: true, autocomplete: 'current-password' },
        { name: 'password', label: 'Neues Passwort', type: 'password', required: true, autocomplete: 'new-password', validate: (v) => (v.length < 8 ? 'Mindestens 8 Zeichen' : null) },
        { name: 'password2', label: 'Neues Passwort wiederholen', type: 'password', required: true, autocomplete: 'new-password', validate: (v, all) => (v !== all.password ? 'Passwörter stimmen nicht überein' : null) },
      ],
      onSubmit: async (v) => {
        await cloud.post('/cloud/account/password', { current: v.current, password: v.password });
        await renewTicket().catch(() => {});
        return true;
      },
    });
    if (r) toastOk('Passwort geändert');
  };

  const themeSeg = segmented([['light', 'Hell'], ['dark', 'Dunkel']], getTheme(), (v) => { setTheme(v); });

  mount(ctx.el,
    pageHeader({ title: 'Mein Konto', subtitle: 'Anmeldung, Sicherheit und Darstellung' }),
    h('div', { class: 'grid grid-main-side' },
      h('div', { class: 'flex-col gap-16' }, profileHost, tfaHost),
      h('div', { class: 'flex-col gap-16' },
        card({
          title: 'Sicherheit',
          body: h('div', { class: 'flex-col gap-12' },
            h('div', null, h('div', { class: 'strong' }, 'Passwort'), h('div', { class: 'small muted mb-8' }, 'Konto des Single Sign-on der Appliance – gilt für alle verbundenen Hosts'), btn('Passwort ändern', { icon: 'lock', onClick: changePassword })),
            h('div', null, h('div', { class: 'strong' }, 'Sitzung'), h('div', { class: 'small muted mb-8' }, 'Die Anmeldung wird automatisch verlängert, solange die Oberfläche geöffnet ist.'), btn('Abmelden', { icon: 'logout', kind: 'danger-outline', onClick: () => { logout(); setTimeout(() => location.reload(), 150); } }))),
        }),
        card({ title: 'Darstellung', body: h('div', null, h('div', { class: 'small muted mb-8' }, 'Farbschema dieser Oberfläche'), themeSeg) }),
        card({
          title: 'Über',
          body: kv([
            ['Oberfläche', `${appConfig.brand} ${appConfig.version || ''}`],
            ['Appliance', appConfig.hostname || location.hostname],
            ['Konto auf den Hosts', h('span', { class: 'mono small' }, session.pveuser || '–')],
          ]),
        }))));
  load();
}

// SSH keys: stored per PVE user by the backend, generated in the browser

import { h, mount, btn, card, pageHeader, createTable, formDialog, confirmDialog, toastOk, alertBox, badge, emptyState, openModal, copyBtn, copyInline, iconBtn } from '../ui.js';
import { cloud, session } from '../api.js';
import { bytesToB64, download, enc, fmtDate, validSshKey } from '../util.js';

/* ------------------------------------------------------------------------
   OpenSSH key encoding
   ------------------------------------------------------------------------ */
const te = new TextEncoder();

const concat = (...parts) => Uint8Array.from(parts.flatMap((p) => [...p]));
function u32(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; }
function sshStr(x) { const b = typeof x === 'string' ? te.encode(x) : x; return concat(u32(b.length), b); }
function mpint(bytes) {
  let b = bytes;
  while (b.length > 1 && b[0] === 0) b = b.slice(1);
  if (b[0] & 0x80) b = concat([0], b);
  return sshStr(b);
}
const b64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

function opensshPrivate(keyType, pubBlob, privFields, comment) {
  const check = crypto.getRandomValues(new Uint8Array(4));
  let priv = concat(check, check, sshStr(keyType), privFields, sshStr(comment));
  for (let i = 1; priv.length % 8; i++) priv = concat(priv, [i]);
  const blob = concat(te.encode('openssh-key-v1\0'), sshStr('none'), sshStr('none'), sshStr(''), u32(1), sshStr(pubBlob), sshStr(priv));
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${bytesToB64(blob).match(/.{1,70}/g).join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`;
}

async function generateEd25519(comment) {
  const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', kp.publicKey));
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', kp.privateKey));
  const seed = pkcs8.slice(pkcs8.length - 32);
  const pubBlob = concat(sshStr('ssh-ed25519'), sshStr(pub));
  const privFields = concat(sshStr(pub), sshStr(concat(seed, pub)));
  return {
    publickey: `ssh-ed25519 ${bytesToB64(pubBlob)} ${comment}`,
    privatekey: opensshPrivate('ssh-ed25519', pubBlob, privFields, comment),
  };
}

async function generateEcdsa(comment) {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
  const q = concat([4], b64url(jwk.x), b64url(jwk.y));
  const pubBlob = concat(sshStr('ecdsa-sha2-nistp256'), sshStr('nistp256'), sshStr(q));
  const privFields = concat(sshStr('nistp256'), sshStr(q), mpint(b64url(jwk.d)));
  return {
    publickey: `ecdsa-sha2-nistp256 ${bytesToB64(pubBlob)} ${comment}`,
    privatekey: opensshPrivate('ecdsa-sha2-nistp256', pubBlob, privFields, comment),
  };
}

async function generateKeyPair(type, comment) {
  if (!crypto.subtle) throw new Error('Ihr Browser unterstützt keine Schlüsselerzeugung (WebCrypto nicht verfügbar).');
  if (type === 'ed25519') {
    try { return await generateEd25519(comment); } catch { /* fall back */ }
  }
  return generateEcdsa(comment);
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
const KEY_TYPES = {
  'ssh-ed25519': 'Ed25519', 'ssh-rsa': 'RSA', 'ecdsa-sha2-nistp256': 'ECDSA P-256', 'ecdsa-sha2-nistp384': 'ECDSA P-384', 'ecdsa-sha2-nistp521': 'ECDSA P-521', 'sk-ssh-ed25519@openssh.com': 'Ed25519-SK', 'sk-ecdsa-sha2-nistp256@openssh.com': 'ECDSA-SK', 'ssh-dss': 'DSA',
};
const keyTypeLabel = (t) => KEY_TYPES[t] || t;
const nameField = (opts) => ({ name: 'name', label: 'Name', required: true, pattern: /^[\w .@+-]{1,64}$/, patternMsg: '1–64 Zeichen: Buchstaben, Ziffern, Leerzeichen, . _ - @ +', ...opts });

export default async function keysPage(ctx) {
  ctx.setTitle('SSH-Schlüssel');
  const table = createTable({
    rowKey: (k) => k.name, search: true, defaultSort: { key: 'name', dir: 'asc' },
    empty: () => emptyState({
      icon: 'key', title: 'Noch keine SSH-Schlüssel',
      text: 'Hinterlegen Sie Ihren öffentlichen Schlüssel, um ihn beim Erstellen von Instanzen mit einem Klick auszuwählen.',
      action: h('div', { class: 'flex gap-8' }, btn('Schlüssel hinzufügen', { kind: 'primary', icon: 'plus', onClick: add }), btn('Schlüssel erzeugen', { icon: 'key', onClick: generate })),
    }),
    columns: [
      { key: 'name', title: 'Name', sort: true, render: (k) => h('span', { class: 'cell-main' }, k.name) },
      { key: 'type', title: 'Typ', sort: true, render: (k) => badge(keyTypeLabel(k.type)) },
      { key: 'fingerprint', title: 'Fingerprint', render: (k) => copyInline(k.fingerprint, h('span', { class: 'mono small' }, k.fingerprint)) },
      { key: 'created', title: 'Hinzugefügt', sort: true, render: (k) => fmtDate(k.created) },
    ],
    rowActions: (k) => [copyBtn(k.publickey, 'Öffentlichen Schlüssel kopieren'), iconBtn('Löschen', 'trash', () => remove(k))],
  });

  const load = () => table.load(() => cloud.get('/cloud/keys'));

  async function add() {
    const r = await formDialog({
      title: 'SSH-Schlüssel hinzufügen', icon: 'key', size: 'lg', submitText: 'Hinzufügen',
      fields: [
        nameField({ placeholder: 'z. B. Laptop' }),
        {
          name: 'publickey', label: 'Öffentlicher Schlüssel', type: 'textarea', mono: true, rows: 5, required: true,
          placeholder: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA… benutzer@rechner',
          help: 'Inhalt der Datei ~/.ssh/id_ed25519.pub (bzw. id_rsa.pub). Niemals den privaten Schlüssel einfügen!',
          validate: (v) => (v.includes('PRIVATE KEY') ? 'Das ist ein privater Schlüssel – bitte nur den öffentlichen Schlüssel einfügen.' : validSshKey(v.replace(/\s+/g, ' ').trim()) ? null : 'Kein gültiger öffentlicher SSH-Schlüssel'),
        },
        {
          name: 'file', type: 'custom',
          render: (form) => {
            const input = h('input', { type: 'file', accept: '.pub,text/plain', class: 'hidden' });
            input.addEventListener('change', async () => {
              const f = input.files[0];
              if (!f) return;
              const text = (await f.text()).trim();
              form.set('publickey', text);
              if (!form.get('name')) form.set('name', (text.split(/\s+/)[2] || f.name.replace(/\.pub$/, '')).slice(0, 64).replace(/[^\w .@+-]/g, '-'));
            });
            return { el: h('div', null, input, btn('Aus Datei laden (.pub)', { size: 'sm', icon: 'upload', onClick: () => input.click() })), get: () => undefined };
          },
        },
      ],
      onSubmit: (v) => cloud.post('/cloud/keys', { name: v.name, publickey: v.publickey }),
    });
    if (r) { toastOk('Schlüssel hinzugefügt'); load(); }
  }

  async function generate() {
    const r = await formDialog({
      title: 'Schlüsselpaar erzeugen', icon: 'key', submitText: 'Erzeugen',
      intro: 'Das Schlüsselpaar wird lokal in Ihrem Browser erzeugt. Nur der öffentliche Schlüssel wird gespeichert – der private Schlüssel wird ausschließlich Ihnen zum Download angeboten.',
      fields: [
        nameField({ value: `cloud-${new Date().toISOString().slice(0, 10)}` }),
        { name: 'type', label: 'Typ', type: 'segmented', options: [['ed25519', 'Ed25519 (empfohlen)'], ['ecdsa', 'ECDSA P-256']], value: 'ed25519' },
      ],
      onSubmit: async (v) => {
        const kp = await generateKeyPair(v.type, `${v.name.replace(/\s+/g, '-')}@${session.username.replace(/[^\w.@-]/g, '')}`);
        await cloud.post('/cloud/keys', { name: v.name, publickey: kp.publickey });
        return { ...v, ...kp };
      },
    });
    if (!r) return;
    load();
    const file = r.name.replace(/[^\w.-]+/g, '_');
    let downloaded = false;
    const m = openModal({
      title: 'Schlüsselpaar erzeugt', icon: 'key', size: 'lg', dismissable: false,
      body: h('div', { class: 'flex-col gap-16' },
        alertBox('warning', 'Laden Sie den privaten Schlüssel jetzt herunter. Er wird nicht gespeichert und kann später nicht erneut angezeigt werden.', 'Nur einmal verfügbar'),
        h('div', null, h('div', { class: 'field-label' }, `Öffentlicher Schlüssel (${keyTypeLabel(r.publickey.split(' ')[0])})`), h('pre', { class: 'code-block', style: { whiteSpace: 'pre-wrap', wordBreak: 'break-all' } }, r.publickey)),
        h('div', null, h('div', { class: 'field-label' }, 'Verwendung'),
          h('pre', { class: 'code-block' }, `# Linux / macOS\nmv ~/Downloads/${file} ~/.ssh/${file}\nchmod 600 ~/.ssh/${file}\nssh -i ~/.ssh/${file} benutzer@<IP-Adresse>`))),
      buttons: [
        btn('Öffentlichen Schlüssel herunterladen', { icon: 'download', onClick: () => download(`${file}.pub`, `${r.publickey}\n`) }),
        btn('Privaten Schlüssel herunterladen', {
          kind: 'primary', icon: 'download',
          onClick: () => { download(file, r.privatekey, 'application/x-pem-file'); downloaded = true; },
        }),
        btn('Fertig', {
          onClick: async () => {
            if (!downloaded) {
              const ok = await confirmDialog({ title: 'Ohne Download schließen?', message: 'Der private Schlüssel wurde noch nicht heruntergeladen und geht beim Schließen verloren.', confirmText: 'Trotzdem schließen', danger: true });
              if (!ok) return;
            }
            m.close();
          },
        }),
      ],
    });
  }

  async function remove(k) {
    const ok = await confirmDialog({
      title: `Schlüssel „${k.name}“ löschen?`,
      message: 'Der Schlüssel wird aus Ihrer Liste entfernt. Bereits erstellte Instanzen behalten ihn – entfernen Sie ihn dort ggf. manuell (Cloud-Init bzw. ~/.ssh/authorized_keys).',
      confirmText: 'Löschen', danger: true,
    });
    if (!ok) return;
    await cloud.del(`/cloud/keys/${enc(k.name)}`);
    toastOk('Schlüssel gelöscht');
    load();
  }

  mount(ctx.el,
    pageHeader({
      title: 'SSH-Schlüssel',
      subtitle: `Öffentliche Schlüssel von ${session.username} – auswählbar beim Erstellen von Instanzen`,
      actions: [btn('Schlüssel erzeugen', { icon: 'key', onClick: generate }), btn('Schlüssel hinzufügen', { kind: 'primary', icon: 'plus', onClick: add })],
    }),
    card({ body: table.el, flush: true }));
  load();
}

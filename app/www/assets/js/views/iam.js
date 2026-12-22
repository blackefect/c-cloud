// Access (single sign-on of the appliance): users, groups, permissions on inventory objects, roles.
// Everything is mirrored automatically to every connected host (realm "pvecloud", groups "sso-…").

import { h, mount, btn, card, cell2, faint, iconBtn, moreMenu, pageHeader, passwordFields, createTable, formDialog, confirmAction, badge, tagBadges, alertBox, emptyState, tabsNav, statusEl } from '../ui.js';
import { cloud, session, connectionName } from '../api.js';
import { enc, fmtDate, sortBy } from '../util.js';

const ROLE_INFO = {
  Administrator: 'Vollzugriff auf alles',
  NoAccess: 'Kein Zugriff (sperrt geerbte Rechte)',
  PVEAdmin: 'Fast alles außer Systemeinstellungen',
  PVEAuditor: 'Nur Lesezugriff',
  PVEVMAdmin: 'Instanzen vollständig verwalten',
  PVEVMUser: 'Instanzen benutzen (Konsole, Start/Stopp, Backup)',
  PVEDatastoreAdmin: 'Speicher und Backups verwalten',
  PVEDatastoreUser: 'Speicherplatz belegen, Backups erstellen',
  PVEPoolAdmin: 'Projekte verwalten',
  PVEPoolUser: 'Projekte sehen',
  PVETemplateUser: 'Vorlagen ansehen und klonen',
  PVEUserAdmin: 'Benutzer verwalten',
  PVESysAdmin: 'Systemverwaltung (Netzwerk, Dienste, Logs)',
  PVESDNAdmin: 'SDN verwalten',
  PVESDNUser: 'SDN-Netze nutzen',
  PVEMappingAdmin: 'Ressourcen-Mappings verwalten',
  PVEMappingUser: 'Ressourcen-Mappings nutzen',
  CloudTenant: 'Mandant: Instanzen im eigenen Pool verwalten',
  CloudTenantViewer: 'Mandant: Lesezugriff',
  CloudImageUser: 'Vorlagen und ISO-Images eines Speichers nutzen',
};
const KIND_LABEL = { builtin: 'vordefiniert', system: 'Appliance', custom: 'eigene' };

const roleText = (r) => ROLE_INFO[r.roleid] || r.comment;
const withText = (id, text) => (text ? `${id} – ${text}` : id);

/* ------------------------------------------------------------------------
   Users (also used by the user list of a tenant)
   ------------------------------------------------------------------------ */
export const userUrl = (u) => `/cloud/sso/users/${enc(u.userid)}`;
export const isSelf = (u) => u.userid === session.username;
export const fullName = (u) => [u.firstname, u.lastname].filter(Boolean).join(' ');
const userLabel = (u) => (fullName(u) ? `${fullName(u)} (${u.userid})` : u.userid);

export function userState(u) {
  if (u.missing) return statusEl('Unbekannt', 'warn');
  if (!u.enable) return statusEl('Gesperrt', 'off');
  return u.expire && u.expire * 1000 < Date.now() ? statusEl('Abgelaufen', 'warn') : statusEl('Aktiv', 'ok');
}

export const usernameField = { name: 'userid', label: 'Benutzername', required: true, half: true, pattern: /^[a-z0-9][a-z0-9._-]{0,62}$/, patternMsg: 'Kleinbuchstaben, Ziffern, Punkt, Bindestrich, Unterstrich' };
export const personFields = [
  { name: 'firstname', label: 'Vorname', optional: true, half: true },
  { name: 'lastname', label: 'Nachname', optional: true, half: true },
  { name: 'email', label: 'E-Mail', type: 'email', optional: true, half: true },
];
const endOfDay = (day) => Math.floor(new Date(`${day}T23:59:59`).getTime() / 1000);
export const expireField = {
  name: 'expire', label: 'Gültig bis', optional: true, half: true, placeholder: 'JJJJ-MM-TT', help: 'Leer = unbegrenzt',
  pattern: /^\d{4}-\d{2}-\d{2}$/, patternMsg: 'Format: JJJJ-MM-TT', validate: (v) => (v && !endOfDay(v) ? 'Ungültiges Datum' : null),
};
/** Values of a user for the form (expiry as day) and back. */
export const userToForm = (u) => ({ ...u, expire: u.expire ? new Date(u.expire * 1000).toLocaleDateString('sv-SE') : '' });
export const userFromForm = ({ password2: _again, ...v }) => ({ ...v, expire: v.expire ? endOfDay(v.expire) : 0 });

export const setPassword = (u) => formDialog({
  title: `Passwort für ${u.userid} setzen`, icon: 'key', done: 'Passwort gesetzt',
  intro: 'Laufende Sitzungen des Benutzers werden beendet.',
  fields: passwordFields('Neues Passwort'),
  onSubmit: ({ password }) => cloud.post(`${userUrl(u)}/password`, { password }),
});

/* ------------------------------------------------------------------------
   Object paths of the inventory
   ------------------------------------------------------------------------ */
const TYPE_LABEL = { root: 'Rechenzentrum', connection: 'Verbindung', node: 'Host', qemu: 'VM', lxc: 'Container', storage: 'Speicher', pool: 'Pool' };

const PATH_LABEL = { nodes: 'Host', vms: 'Instanz', storage: 'Speicher', pool: 'Pool', 'sdn/zones': 'Netz' };

function pathLabel(path) {
  if (path === '/') return 'Rechenzentrum (alle Verbindungen)';
  if (path.startsWith('/pool/')) return `Pool ${path.slice(6)} (alle Verbindungen)`;
  const [, cid, rest] = /^\/c\/([^/]+)\/?(.*)$/.exec(path) || [];
  if (!cid) return path;
  const conn = connectionName(cid);
  if (!rest) return `Verbindung ${conn}`;
  const [, kind, name] = /^(nodes|vms|storage|pool|sdn\/zones)\/(.+)$/.exec(rest) || [];
  return `${kind ? `${PATH_LABEL[kind]} ${kind === 'sdn/zones' ? name.replace(/\//g, ' / ') : name}` : `/${rest}`} · ${conn}`;
}

const objectOptions = async () => (await cloud.get('/cloud/sso/objects'))
  .map((o) => [o.path, `${TYPE_LABEL[o.type] || o.type}: ${o.label}${o.connection && o.type !== 'connection' ? ` · ${connectionName(o.connection)}` : ''}`]);
const userOptions = (users) => sortBy(users, (u) => u.userid).map((u) => [u.userid, userLabel(u)]);
const groupOptions = (groups) => groups.map((g) => [g.groupid, withText(g.groupid, g.comment)]);

/* ------------------------------------------------------------------------
   Permissions
   ------------------------------------------------------------------------ */
async function aclDialog(preset = {}) {
  const [users, groups, roles] = await Promise.all(['users', 'groups', 'roles'].map((x) => cloud.get(`/cloud/sso/${x}`)));
  return formDialog({
    title: 'Berechtigung hinzufügen', icon: 'shield', size: 'lg', submitText: 'Hinzufügen', done: ['Berechtigung hinzugefügt', 'Wird auf die Hosts übertragen.'],
    intro: 'Berechtigungen werden auf allen betroffenen Hosts automatisch eingerichtet. Ein Objekt einer Verbindung gilt nur dort, „Rechenzentrum“ und Pools gelten überall.',
    values: { path: '/', type: 'groups', role: 'PVEVMUser', propagate: true, ...preset },
    fields: [
      { name: 'path', label: 'Objekt', type: 'select', options: objectOptions, help: 'Mit Vererbung gilt die Berechtigung auch für alles unterhalb des Objekts.' },
      { name: 'type', label: 'Für', type: 'segmented', options: [['groups', 'Gruppe'], ['users', 'Benutzer']] },
      { name: 'users', label: 'Benutzer', type: 'select', options: userOptions(users), showIf: (v) => v.type === 'users', required: true },
      { name: 'groups', label: 'Gruppe', type: 'select', options: groupOptions(groups), showIf: (v) => v.type === 'groups', required: true },
      { name: 'role', label: 'Rolle', type: 'select', required: true, options: sortBy(roles, (x) => `${x.kind === 'builtin' ? 1 : 0}${x.roleid}`).map((x) => [x.roleid, withText(x.roleid, roleText(x))]) },
      { name: 'propagate', type: 'checkbox', label: 'An untergeordnete Objekte vererben' },
    ],
    onSubmit: (v) => cloud.put('/cloud/sso/acl', { path: v.path, roles: v.role, propagate: v.propagate, [v.type]: v[v.type] }),
  });
}

function aclView(el) {
  const table = createTable({
    rowKey: (a) => `${a.path}|${a.ugid}|${a.role}`, search: true, defaultSort: { key: 'path', dir: 'asc' },
    empty: () => emptyState({ icon: 'shield', title: 'Keine Berechtigungen', text: 'Benutzer sehen nur Objekte, für die sie eine Berechtigung haben.' }),
    columns: [
      { key: 'path', title: 'Objekt', sort: true, search: (a) => `${a.path} ${pathLabel(a.path)}`, render: (a) => cell2(pathLabel(a.path), h('span', { class: 'mono' }, a.path)) },
      { key: 'ugid', title: 'Für', sort: true, render: (a) => { const [kind, id] = a.ugid.split(':'); return h('span', null, badge(kind === 'user' ? 'Benutzer' : 'Gruppe'), ' ', h('span', { class: 'strong' }, id)); } },
      { key: 'role', title: 'Rolle', sort: true, render: (a) => cell2(a.role, ROLE_INFO[a.role]) },
      { key: 'propagate', title: 'Vererbt', render: (a) => (a.propagate ? 'ja' : 'nein') },
    ],
    rowActions: (a) => iconBtn('Entfernen', 'trash', async () => {
      const [kind, id] = a.ugid.split(':');
      if (await confirmAction({ title: 'Berechtigung entfernen?', message: `${a.role} für ${id} auf ${pathLabel(a.path)}`, confirmText: 'Entfernen', done: 'Berechtigung entfernt' },
        () => cloud.put('/cloud/sso/acl', { path: a.path, roles: a.role, delete: true, [`${kind}s`]: id }))) load();
    }),
  });
  const load = () => table.load(() => cloud.get('/cloud/sso/acl'));
  mount(el, card({ title: 'Berechtigungen', subtitle: 'Wer darf was auf welchem Objekt des Inventars', actions: [btn('Berechtigung hinzufügen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: async () => { if (await aclDialog()) load(); } })], body: table.el, flush: true }));
  load();
}

/* ------------------------------------------------------------------------
   User list
   ------------------------------------------------------------------------ */
const userDialog = (u, groups) => formDialog({
  title: u ? `Benutzer ${u.userid}` : 'Benutzer anlegen', icon: 'user', size: 'lg', submitText: u ? 'Speichern' : 'Anlegen',
  done: u ? 'Benutzer gespeichert' : 'Benutzer angelegt',
  values: u ? userToForm(u) : { enable: true },
  fields: [
    ...(u ? [] : [
      usernameField,
      { type: 'info', content: alertBox('info', 'Auf den Hosts heißt der Benutzer „<name>@pvecloud“. Er meldet sich nur an der Appliance an.') },
      ...passwordFields('Passwort', 'Passwort wiederholen', { half: true }),
    ]),
    ...personFields, expireField,
    { name: 'groups', label: 'Gruppen', type: 'multiselect', optional: true, options: groupOptions(groups), height: '160px', emptyText: 'Keine Gruppen vorhanden' },
    { name: 'comment', label: 'Kommentar', optional: true },
    { name: 'enable', type: 'checkbox', label: 'Konto aktiv', disabled: u && isSelf(u) },
  ],
  onSubmit: (v) => (u ? cloud.put(userUrl(u), userFromForm(v)) : cloud.post('/cloud/sso/users', userFromForm(v))),
});

function usersView(el) {
  let groups = [];
  const table = createTable({
    rowKey: (u) => u.userid, search: true, defaultSort: { key: 'userid', dir: 'asc' },
    columns: [
      { key: 'userid', title: 'Benutzer', sort: true, search: (u) => `${u.userid} ${fullName(u)} ${u.email}`, render: (u) => cell2([u.userid, isSelf(u) ? faint(' (Sie)') : null], [fullName(u), u.email].filter(Boolean).join(' · ')) },
      { key: 'enable', title: 'Status', sort: true, render: userState },
      { key: 'groups', title: 'Gruppen', render: (u) => tagBadges(u.groups) },
      { key: 'tfa', title: '2FA', sort: true, render: (u) => (u.tfa ? badge('TOTP', 'success') : faint()) },
      { key: 'last_login', title: 'Letzte Anmeldung', sort: true, render: (u) => (u.last_login ? fmtDate(u.last_login, true) : faint('nie')) },
    ],
    rowActions: (u) => moreMenu([
      { label: 'Bearbeiten', icon: 'edit', onClick: async () => { if (await userDialog(u, groups)) load(); } },
      { label: 'Passwort setzen', icon: 'key', onClick: () => setPassword(u) },
      { label: 'Berechtigung hinzufügen', icon: 'shield', onClick: () => aclDialog({ type: 'users', users: u.userid }) },
      u.tfa && {
        label: '2FA zurücksetzen', icon: 'unlock',
        onClick: async () => {
          if (await confirmAction({ title: `2FA von ${u.userid} zurücksetzen?`, message: 'Der Benutzer kann sich danach nur mit dem Passwort anmelden und die Authenticator-App neu einrichten.', confirmText: 'Zurücksetzen', done: '2FA zurückgesetzt' },
            () => cloud.del(`${userUrl(u)}/totp`))) load();
        },
      },
      'sep',
      {
        label: 'Löschen', icon: 'trash', danger: true, disabled: isSelf(u),
        onClick: async () => {
          if (await confirmAction({ title: `Benutzer ${u.userid} löschen?`, message: 'Der Benutzer, seine Berechtigungen und seine Konten auf allen Hosts werden entfernt.', typeToConfirm: u.userid, done: 'Benutzer gelöscht' },
            () => cloud.del(userUrl(u)))) load();
        },
      },
    ]),
  });
  const load = () => table.load(async () => {
    const [users, list] = await Promise.all([cloud.get('/cloud/sso/users'), cloud.get('/cloud/sso/groups')]);
    groups = list;
    return users;
  });
  mount(el, card({ title: 'Benutzer', actions: [btn('Benutzer anlegen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: async () => { if (await userDialog(null, groups)) load(); } })], body: table.el, flush: true }));
  load();
}

/* ------------------------------------------------------------------------
   Groups
   ------------------------------------------------------------------------ */
function groupsView(el) {
  const url = (g) => `/cloud/sso/groups/${enc(g.groupid)}`;
  const comment = { name: 'comment', label: 'Beschreibung', optional: true };
  const table = createTable({
    rowKey: (g) => g.groupid, search: true, defaultSort: { key: 'groupid', dir: 'asc' },
    empty: () => emptyState({ icon: 'users', title: 'Keine Gruppen', text: 'Gruppen vereinfachen die Rechtevergabe: Berechtigungen an eine Gruppe gelten für alle Mitglieder.' }),
    columns: [
      { key: 'groupid', title: 'Gruppe', sort: true, search: (g) => `${g.groupid} ${g.comment}`, render: (g) => cell2([g.groupid, g.tenant ? [' ', badge(`Mandant ${g.tenant}`)] : null], g.comment) },
      { key: 'members', title: 'Mitglieder', render: (g) => tagBadges(g.members) },
    ],
    rowActions: (g) => moreMenu([
      { label: 'Bearbeiten', icon: 'edit', onClick: () => edit(g) },
      { label: 'Berechtigung hinzufügen', icon: 'shield', onClick: () => aclDialog({ groups: g.groupid }) },
      'sep',
      {
        label: 'Löschen', icon: 'trash', danger: true, disabled: !!g.tenant,
        onClick: async () => {
          if (await confirmAction({ title: `Gruppe ${g.groupid} löschen?`, message: 'Die Mitglieder verlieren die über die Gruppe vergebenen Berechtigungen.', done: 'Gruppe gelöscht' }, () => cloud.del(url(g)))) load();
        },
      },
    ]),
  });
  const load = () => table.load(() => cloud.get('/cloud/sso/groups'));
  const create = async () => {
    if (await formDialog({
      title: 'Gruppe anlegen', submitText: 'Anlegen', icon: 'users', done: 'Gruppe angelegt',
      fields: [{ name: 'groupid', label: 'Name', required: true, pattern: /^[A-Za-z0-9][A-Za-z0-9._-]{0,58}$/, patternMsg: 'Buchstaben, Ziffern, . _ -' }, comment],
      onSubmit: (v) => cloud.post('/cloud/sso/groups', v),
    })) load();
  };
  const edit = async (g) => {
    const users = await cloud.get('/cloud/sso/users');
    if (await formDialog({
      title: `Gruppe ${g.groupid}`, size: 'lg', icon: 'users', done: 'Gruppe gespeichert', values: g,
      fields: [comment, { name: 'members', label: 'Mitglieder', type: 'multiselect', options: userOptions(users), height: '240px' }],
      onSubmit: (v) => cloud.put(url(g), v),
    })) load();
  };
  mount(el, card({ title: 'Gruppen', actions: [btn('Gruppe anlegen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: create })], body: table.el, flush: true }));
  load();
}

/* ------------------------------------------------------------------------
   Roles
   ------------------------------------------------------------------------ */
function rolesView(el) {
  const url = (r) => `/cloud/sso/roles/${enc(r.roleid)}`;
  const privList = (r) => String(r.privs || '').split(',').filter(Boolean);
  let privs = [];
  const table = createTable({
    rowKey: (r) => r.roleid, search: true, defaultSort: { key: 'roleid', dir: 'asc' },
    columns: [
      { key: 'roleid', title: 'Rolle', sort: true, search: (r) => `${r.roleid} ${roleText(r)}`, render: (r) => cell2([r.roleid, ' ', badge(KIND_LABEL[r.kind] || r.kind, r.kind === 'custom' ? 'primary' : null)], roleText(r)) },
      { key: 'privs', title: 'Rechte', search: (r) => r.privs, render: (r) => h('span', { class: 'small mono', style: { whiteSpace: 'normal' } }, privList(r).join(', ')) },
    ],
    rowActions: (r) => (r.kind === 'custom' ? moreMenu([
      { label: 'Bearbeiten', icon: 'edit', onClick: () => dialog(r) },
      'sep',
      {
        label: 'Löschen', icon: 'trash', danger: true,
        onClick: async () => {
          if (await confirmAction({ title: `Rolle ${r.roleid} löschen?`, message: 'Nur möglich, wenn die Rolle in keiner Berechtigung verwendet wird.', done: 'Rolle gelöscht' }, () => cloud.del(url(r)))) load();
        },
      },
    ]) : null),
  });
  const load = () => table.load(async () => {
    const [roles, list] = await Promise.all([cloud.get('/cloud/sso/roles'), cloud.get('/cloud/sso/privileges')]);
    privs = list;
    return roles;
  });
  const dialog = async (r) => {
    if (await formDialog({
      title: r ? `Rolle ${r.roleid}` : 'Rolle erstellen', size: 'lg', submitText: r ? 'Speichern' : 'Erstellen', icon: 'shield', done: 'Rolle gespeichert',
      values: r ? { ...r, privs: privList(r) } : {},
      fields: [
        r ? null : { name: 'roleid', label: 'Name', required: true, pattern: /^[A-Za-z][A-Za-z0-9._-]{0,58}$/, patternMsg: 'Beginnt mit einem Buchstaben; Buchstaben, Ziffern, . _ -', validate: (v) => (/^PVE/i.test(v) ? 'Namen mit „PVE“ sind reserviert' : null) },
        { name: 'comment', label: 'Beschreibung', optional: true },
        { name: 'privs', label: 'Rechte', type: 'multiselect', options: privs, height: '320px' },
      ],
      onSubmit: (v) => (r ? cloud.put(url(r), v) : cloud.post('/cloud/sso/roles', v)),
    })) load();
  };
  mount(el, card({ title: 'Rollen', subtitle: 'Bündel von Rechten, die in Berechtigungen vergeben werden – eigene Rollen werden auf alle Hosts übertragen', actions: [btn('Rolle erstellen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: () => dialog() })], body: table.el, flush: true }));
  load();
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
const TABS = { users: ['Benutzer', usersView], groups: ['Gruppen', groupsView], acl: ['Berechtigungen', aclView], roles: ['Rollen', rolesView] };

export default function iamPage(ctx) {
  ctx.setTitle('Zugriff (SSO)');
  const tab = TABS[ctx.params.tab] ? ctx.params.tab : 'users';
  const body = h('div');
  mount(ctx.el,
    pageHeader({ title: 'Zugriff (SSO)', subtitle: 'Single Sign-on der Appliance – Benutzer, Gruppen und Berechtigungen gelten für alle verbundenen Hosts und Cluster' }),
    tabsNav(Object.entries(TABS).map(([id, [label]]) => ({ id, label, href: `#/iam/${id}` })), tab),
    body);
  TABS[tab][1](body);
}

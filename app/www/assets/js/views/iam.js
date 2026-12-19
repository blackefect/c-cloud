// Access (single sign-on of the appliance): users, groups, permissions on inventory objects, roles.
// Everything is mirrored automatically to every connected host (realm "pvecloud", groups "sso-…").

import { h, mount, btn, card, pageHeader, createTable, menuButton, formDialog, confirmDialog, toastOk, alertBox, badge, emptyState, tabsNav, statusEl } from '../ui.js';
import { cloud, session, connectionName } from '../api.js';
import { fmtDate, sortBy } from '../util.js';

const enc = encodeURIComponent;

export const ROLE_INFO = {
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

function userLabel(u) {
  const name = [u.firstname, u.lastname].filter(Boolean).join(' ');
  return name ? `${name} (${u.userid})` : u.userid;
}

/* ------------------------------------------------------------------------
   Object paths of the inventory
   ------------------------------------------------------------------------ */
const TYPE_LABEL = { root: 'Rechenzentrum', connection: 'Verbindung', node: 'Host', qemu: 'VM', lxc: 'Container', storage: 'Speicher', pool: 'Pool' };

export function pathLabel(path) {
  if (path === '/') return 'Rechenzentrum (alle Verbindungen)';
  let m = /^\/pool\/(.+)$/.exec(path);
  if (m) return `Pool ${m[1]} (alle Verbindungen)`;
  m = /^\/c\/([^/]+)(\/.*)?$/.exec(path);
  if (!m) return path;
  const conn = connectionName(m[1]);
  const rest = m[2] || '';
  if (!rest) return `Verbindung ${conn}`;
  let r = /^\/nodes\/(.+)$/.exec(rest);
  if (r) return `Host ${r[1]} · ${conn}`;
  r = /^\/vms\/(\d+)$/.exec(rest);
  if (r) return `Instanz ${r[1]} · ${conn}`;
  r = /^\/storage\/(.+)$/.exec(rest);
  if (r) return `Speicher ${r[1]} · ${conn}`;
  r = /^\/pool\/(.+)$/.exec(rest);
  if (r) return `Pool ${r[1]} · ${conn}`;
  r = /^\/sdn\/zones\/(.+)$/.exec(rest);
  if (r) return `Netz ${r[1].replace(/\//g, ' / ')} · ${conn}`;
  return `${rest} · ${conn}`;
}

async function objectOptions() {
  const list = (await cloud.get('/cloud/sso/objects')) || [];
  return list.map((o) => [o.path, `${TYPE_LABEL[o.type] || o.type}: ${o.label}${o.connection && o.type !== 'connection' ? ` · ${connectionName(o.connection)}` : ''}`]);
}

/* ------------------------------------------------------------------------
   Permissions
   ------------------------------------------------------------------------ */
export async function aclDialog(preset = {}) {
  const [users, groups, roles] = await Promise.all([
    cloud.get('/cloud/sso/users').catch(() => []), cloud.get('/cloud/sso/groups').catch(() => []), cloud.get('/cloud/sso/roles').catch(() => [])]);
  const r = await formDialog({
    title: 'Berechtigung hinzufügen', icon: 'shield', size: 'lg', submitText: 'Hinzufügen',
    intro: 'Berechtigungen werden auf allen betroffenen Hosts automatisch eingerichtet. Ein Objekt einer Verbindung gilt nur dort, „Rechenzentrum“ und Pools gelten überall.',
    fields: [
      { name: 'path', label: 'Objekt', type: 'select', options: objectOptions, value: preset.path || '/', help: 'Mit Vererbung gilt die Berechtigung auch für alles unterhalb des Objekts.' },
      { name: 'type', label: 'Für', type: 'segmented', options: [['group', 'Gruppe'], ['user', 'Benutzer']], value: preset.type || 'group' },
      { name: 'user', label: 'Benutzer', type: 'select', options: sortBy(users || [], (u) => u.userid).map((u) => [u.userid, userLabel(u)]), value: preset.type === 'user' ? preset.ugid : '', showIf: (v) => v.type === 'user', required: true },
      { name: 'group', label: 'Gruppe', type: 'select', options: (groups || []).map((g) => [g.groupid, g.comment ? `${g.groupid} – ${g.comment}` : g.groupid]), value: preset.type === 'group' ? preset.ugid : '', showIf: (v) => v.type === 'group', required: true },
      { name: 'role', label: 'Rolle', type: 'select', required: true, options: sortBy(roles || [], (x) => `${x.kind === 'builtin' ? 1 : 0}${x.roleid}`).map((x) => [x.roleid, `${x.roleid}${ROLE_INFO[x.roleid] ? ` – ${ROLE_INFO[x.roleid]}` : (x.comment ? ` – ${x.comment}` : '')}`]), value: 'PVEVMUser' },
      { name: 'propagate', type: 'checkbox', label: 'An untergeordnete Objekte vererben', value: true },
    ],
    onSubmit: (v) => {
      const p = { path: v.path, roles: v.role, propagate: v.propagate ? 1 : 0 };
      if (v.type === 'user') p.users = v.user; else p.groups = v.group;
      return cloud.put('/cloud/sso/acl', p).then(() => true);
    },
  });
  if (r) toastOk('Berechtigung hinzugefügt', 'Wird auf die Hosts übertragen.');
  return r;
}

function aclView(el) {
  const table = createTable({
    rowKey: (a) => `${a.path}|${a.ugid}|${a.role}`, search: true, defaultSort: { key: 'path', dir: 'asc' },
    empty: () => emptyState({ icon: 'shield', title: 'Keine Berechtigungen', text: 'Benutzer sehen nur Objekte, für die sie eine Berechtigung haben.' }),
    columns: [
      { key: 'path', title: 'Objekt', sort: true, search: (a) => `${a.path} ${pathLabel(a.path)}`, render: (a) => h('div', null, h('div', { class: 'cell-main' }, pathLabel(a.path)), h('div', { class: 'cell-sub mono' }, a.path)) },
      { key: 'ugid', title: 'Für', sort: true, render: (a) => { const [k, id] = a.ugid.split(':'); return h('span', null, badge(k === 'user' ? 'Benutzer' : 'Gruppe'), ' ', h('span', { class: 'strong' }, id)); } },
      { key: 'role', title: 'Rolle', sort: true, render: (a) => h('div', null, h('div', { class: 'strong' }, a.role), ROLE_INFO[a.role] ? h('div', { class: 'cell-sub' }, ROLE_INFO[a.role]) : null) },
      { key: 'propagate', title: 'Vererbt', render: (a) => (a.propagate ? 'ja' : 'nein') },
      {
        key: 'a', title: '', className: 'col-actions',
        render: (a) => btn('Entfernen', {
          iconOnly: true, icon: 'trash', size: 'sm', kind: 'ghost',
          onClick: async () => {
            const ok = await confirmDialog({ title: 'Berechtigung entfernen?', message: `${a.role} für ${a.ugid.split(':')[1]} auf ${pathLabel(a.path)}`, confirmText: 'Entfernen', danger: true });
            if (!ok) return;
            const [k, id] = a.ugid.split(':');
            await cloud.put('/cloud/sso/acl', { path: a.path, roles: a.role, delete: 1, [k === 'user' ? 'users' : 'groups']: id });
            toastOk('Berechtigung entfernt');
            load();
          },
        }),
      },
    ],
  });
  const load = async () => { try { table.setRows((await cloud.get('/cloud/sso/acl')) || []); } catch (e) { table.setError(e); } };
  mount(el, card({ title: 'Berechtigungen', subtitle: 'Wer darf was auf welchem Objekt des Inventars', actions: [btn('Berechtigung hinzufügen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: async () => { if (await aclDialog()) load(); } })], body: table.el, flush: true }));
  load();
}

/* ------------------------------------------------------------------------
   Users
   ------------------------------------------------------------------------ */
async function userDialog(u, groups) {
  const isNew = !u;
  const r = await formDialog({
    title: isNew ? 'Benutzer anlegen' : `Benutzer ${u.userid}`, icon: 'user', size: 'lg', submitText: isNew ? 'Anlegen' : 'Speichern',
    fields: [
      isNew ? { name: 'userid', label: 'Benutzername', required: true, pattern: /^[a-z0-9][a-z0-9._-]{0,62}$/, patternMsg: 'Kleinbuchstaben, Ziffern, . _ -', half: true } : null,
      isNew ? { type: 'info', content: alertBox('info', 'Auf den Hosts heißt der Benutzer „<name>@pvecloud“. Er meldet sich nur an der Appliance an.') } : null,
      isNew ? { name: 'password', label: 'Passwort', type: 'password', required: true, half: true, validate: (v) => (v.length < 8 ? 'Mindestens 8 Zeichen' : null) } : null,
      isNew ? { name: 'password2', label: 'Passwort wiederholen', type: 'password', required: true, half: true, validate: (v, all) => (v !== all.password ? 'Passwörter stimmen nicht überein' : null) } : null,
      { name: 'firstname', label: 'Vorname', optional: true, value: u ? u.firstname : '', half: true },
      { name: 'lastname', label: 'Nachname', optional: true, value: u ? u.lastname : '', half: true },
      { name: 'email', label: 'E-Mail', type: 'email', optional: true, value: u ? u.email : '', half: true },
      { name: 'expire', label: 'Ablaufdatum', optional: true, value: u && Number(u.expire) ? new Date(u.expire * 1000).toISOString().slice(0, 10) : '', placeholder: 'JJJJ-MM-TT', pattern: /^\d{4}-\d{2}-\d{2}$/, patternMsg: 'Format: JJJJ-MM-TT', half: true },
      { name: 'groups', label: 'Gruppen', type: 'multiselect', optional: true, options: groups.map((g) => [g.groupid, g.comment ? `${g.groupid} – ${g.comment}` : g.groupid]), value: u ? u.groups : [], height: '160px', emptyText: 'Keine Gruppen vorhanden' },
      { name: 'comment', label: 'Kommentar', optional: true, value: u ? u.comment : '' },
      { name: 'enable', type: 'checkbox', label: 'Konto aktiv', value: u ? !!u.enable : true, disabled: u && u.userid === session.username },
    ].filter(Boolean),
    onSubmit: (v) => {
      const p = {
        firstname: v.firstname, lastname: v.lastname, email: v.email, comment: v.comment, groups: v.groups || [],
        enable: v.enable ? 1 : 0, expire: v.expire ? Math.floor(new Date(`${v.expire}T23:59:59`).getTime() / 1000) : 0,
      };
      if (isNew) return cloud.post('/cloud/sso/users', { ...p, userid: v.userid, password: v.password });
      return cloud.put(`/cloud/sso/users/${enc(u.userid)}`, p);
    },
  });
  if (r) toastOk(isNew ? 'Benutzer angelegt' : 'Benutzer gespeichert');
  return r;
}

async function setPassword(u) {
  const r = await formDialog({
    title: `Passwort für ${u.userid} setzen`, icon: 'lock',
    intro: 'Laufende Sitzungen des Benutzers werden beendet.',
    fields: [
      { name: 'password', label: 'Neues Passwort', type: 'password', required: true, validate: (v) => (v.length < 8 ? 'Mindestens 8 Zeichen' : null) },
      { name: 'password2', label: 'Wiederholen', type: 'password', required: true, validate: (v, all) => (v !== all.password ? 'Passwörter stimmen nicht überein' : null) },
    ],
    onSubmit: (v) => cloud.post(`/cloud/sso/users/${enc(u.userid)}/password`, { password: v.password }).then(() => true),
  });
  if (r) toastOk('Passwort gesetzt');
}

function usersView(el) {
  let groups = [];
  const table = createTable({
    rowKey: (u) => u.userid, search: true, defaultSort: { key: 'userid', dir: 'asc' },
    columns: [
      { key: 'userid', title: 'Benutzer', sort: true, search: (u) => `${u.userid} ${u.firstname} ${u.lastname} ${u.email}`, render: (u) => h('div', null, h('div', { class: 'cell-main' }, u.userid, u.userid === session.username ? h('span', { class: 'faint' }, ' (Sie)') : null), h('div', { class: 'cell-sub' }, [[u.firstname, u.lastname].filter(Boolean).join(' '), u.email].filter(Boolean).join(' · '))) },
      { key: 'enable', title: 'Status', sort: true, render: (u) => (u.enable ? (Number(u.expire) && u.expire * 1000 < Date.now() ? statusEl('Abgelaufen', 'warn') : statusEl('Aktiv', 'ok')) : statusEl('Gesperrt', 'off')) },
      { key: 'groups', title: 'Gruppen', render: (u) => h('span', { class: 'tags' }, (u.groups || []).map((g) => badge(g))) },
      { key: 'tfa', title: '2FA', sort: true, render: (u) => (u.tfa ? badge('TOTP', 'success') : h('span', { class: 'faint' }, '–')) },
      { key: 'last_login', title: 'Letzte Anmeldung', sort: true, render: (u) => (u.last_login ? fmtDate(u.last_login, true) : h('span', { class: 'faint' }, 'nie')) },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (u) => menuButton('Aktionen', [
          { label: 'Bearbeiten', icon: 'edit', onClick: async () => { if (await userDialog(u, groups)) load(); } },
          { label: 'Passwort setzen', icon: 'lock', onClick: () => setPassword(u) },
          { label: 'Berechtigung hinzufügen', icon: 'shield', onClick: () => aclDialog({ type: 'user', ugid: u.userid }) },
          u.tfa ? { label: '2FA zurücksetzen', icon: 'unlock', onClick: async () => { if (await confirmDialog({ title: `2FA von ${u.userid} zurücksetzen?`, message: 'Der Benutzer kann sich danach nur mit dem Passwort anmelden und die Authenticator-App neu einrichten.', confirmText: 'Zurücksetzen', danger: true })) { await cloud.del(`/cloud/sso/users/${enc(u.userid)}/totp`); toastOk('2FA zurückgesetzt'); load(); } } } : null,
          'sep',
          { label: 'Löschen', icon: 'trash', danger: true, disabled: u.userid === session.username, onClick: () => remove(u) },
        ].filter(Boolean), { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
  });
  const load = async () => {
    try {
      const [users, g] = await Promise.all([cloud.get('/cloud/sso/users'), cloud.get('/cloud/sso/groups').catch(() => [])]);
      groups = g || [];
      table.setRows(users || []);
    } catch (e) { table.setError(e); }
  };
  const remove = async (u) => {
    const ok = await confirmDialog({ title: `Benutzer ${u.userid} löschen?`, message: 'Der Benutzer, seine Berechtigungen und seine Konten auf allen Hosts werden entfernt.', confirmText: 'Löschen', danger: true, typeToConfirm: u.userid });
    if (!ok) return;
    await cloud.del(`/cloud/sso/users/${enc(u.userid)}`);
    toastOk('Benutzer gelöscht');
    load();
  };
  mount(el, card({ title: 'Benutzer', actions: [btn('Benutzer anlegen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: async () => { if (await userDialog(null, groups)) load(); } })], body: table.el, flush: true }));
  load();
}

/* ------------------------------------------------------------------------
   Groups
   ------------------------------------------------------------------------ */
function groupsView(el) {
  const table = createTable({
    rowKey: (g) => g.groupid, search: true, defaultSort: { key: 'groupid', dir: 'asc' },
    empty: () => emptyState({ icon: 'users', title: 'Keine Gruppen', text: 'Gruppen vereinfachen die Rechtevergabe: Berechtigungen an eine Gruppe gelten für alle Mitglieder.' }),
    columns: [
      { key: 'groupid', title: 'Gruppe', sort: true, render: (g) => h('div', null, h('div', { class: 'cell-main' }, g.groupid, g.tenant ? h('span', null, ' ', badge(`Mandant ${g.tenant}`)) : null), g.comment ? h('div', { class: 'cell-sub' }, g.comment) : null) },
      { key: 'members', title: 'Mitglieder', render: (g) => h('span', { class: 'tags' }, (g.members || []).map((u) => badge(u))) },
      {
        key: 'actions', title: '', className: 'col-actions',
        render: (g) => menuButton('Aktionen', [
          { label: 'Bearbeiten', icon: 'edit', onClick: () => edit(g) },
          { label: 'Berechtigung hinzufügen', icon: 'shield', onClick: () => aclDialog({ type: 'group', ugid: g.groupid }) },
          'sep',
          { label: 'Löschen', icon: 'trash', danger: true, disabled: !!g.tenant, onClick: () => remove(g) },
        ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' }),
      },
    ],
  });
  const load = async () => { try { table.setRows((await cloud.get('/cloud/sso/groups')) || []); } catch (e) { table.setError(e); } };
  const create = async () => {
    const r = await formDialog({
      title: 'Gruppe anlegen', submitText: 'Anlegen', icon: 'users',
      fields: [
        { name: 'groupid', label: 'Name', required: true, pattern: /^[A-Za-z0-9][A-Za-z0-9._-]{0,58}$/, patternMsg: 'Buchstaben, Ziffern, . _ -' },
        { name: 'comment', label: 'Beschreibung', optional: true },
      ],
      onSubmit: (v) => cloud.post('/cloud/sso/groups', v).then(() => true),
    });
    if (r) { toastOk('Gruppe angelegt'); load(); }
  };
  const edit = async (g) => {
    const users = (await cloud.get('/cloud/sso/users')) || [];
    const r = await formDialog({
      title: `Gruppe ${g.groupid}`, size: 'lg', icon: 'users',
      fields: [
        { name: 'comment', label: 'Beschreibung', optional: true, value: g.comment || '' },
        { name: 'members', label: 'Mitglieder', type: 'multiselect', options: sortBy(users, (u) => u.userid).map((u) => [u.userid, userLabel(u)]), value: g.members || [], height: '240px' },
      ],
      onSubmit: (v) => cloud.put(`/cloud/sso/groups/${enc(g.groupid)}`, { comment: v.comment, members: v.members }).then(() => true),
    });
    if (r) { toastOk('Gruppe gespeichert'); load(); }
  };
  const remove = async (g) => {
    const ok = await confirmDialog({ title: `Gruppe ${g.groupid} löschen?`, message: 'Die Mitglieder verlieren die über die Gruppe vergebenen Berechtigungen.', confirmText: 'Löschen', danger: true });
    if (!ok) return;
    await cloud.del(`/cloud/sso/groups/${enc(g.groupid)}`);
    toastOk('Gruppe gelöscht');
    load();
  };
  mount(el, card({ title: 'Gruppen', actions: [btn('Gruppe anlegen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: create })], body: table.el, flush: true }));
  load();
}

/* ------------------------------------------------------------------------
   Roles
   ------------------------------------------------------------------------ */
function rolesView(el) {
  let privs = [];
  const table = createTable({
    rowKey: (r) => r.roleid, search: true, defaultSort: { key: 'roleid', dir: 'asc' },
    columns: [
      { key: 'roleid', title: 'Rolle', sort: true, render: (r) => h('div', null, h('div', { class: 'cell-main' }, r.roleid, ' ', badge(KIND_LABEL[r.kind] || r.kind, r.kind === 'custom' ? 'primary' : null)), ROLE_INFO[r.roleid] || r.comment ? h('div', { class: 'cell-sub' }, ROLE_INFO[r.roleid] || r.comment) : null) },
      { key: 'privs', title: 'Rechte', search: (r) => r.privs, render: (r) => h('span', { class: 'small mono', style: { whiteSpace: 'normal' } }, String(r.privs || '').split(',').join(', ')) },
      {
        key: 'a', title: '', className: 'col-actions',
        render: (r) => (r.kind !== 'custom' ? '' : menuButton('Aktionen', [
          { label: 'Bearbeiten', icon: 'edit', onClick: () => dialog(r) },
          'sep',
          { label: 'Löschen', icon: 'trash', danger: true, onClick: async () => { if (await confirmDialog({ title: `Rolle ${r.roleid} löschen?`, confirmText: 'Löschen', danger: true, message: 'Nur möglich, wenn die Rolle in keiner Berechtigung verwendet wird.' })) { await cloud.del(`/cloud/sso/roles/${enc(r.roleid)}`); load(); } } },
        ], { iconOnly: true, icon: 'more', size: 'sm', kind: 'ghost' })),
      },
    ],
  });
  const load = async () => {
    try {
      const [roles, p] = await Promise.all([cloud.get('/cloud/sso/roles'), cloud.get('/cloud/sso/privileges')]);
      privs = p || [];
      table.setRows(roles || []);
    } catch (e) { table.setError(e); }
  };
  const dialog = async (r) => {
    const res = await formDialog({
      title: r ? `Rolle ${r.roleid}` : 'Rolle erstellen', size: 'lg', submitText: r ? 'Speichern' : 'Erstellen', icon: 'shield',
      fields: [
        r ? null : { name: 'roleid', label: 'Name', required: true, pattern: /^[A-Za-z][A-Za-z0-9._-]{0,58}$/, patternMsg: 'Beginnt mit einem Buchstaben; Buchstaben, Ziffern, . _ -', validate: (v) => (/^PVE/i.test(v) ? 'Namen mit „PVE“ sind reserviert' : null) },
        { name: 'comment', label: 'Beschreibung', optional: true, value: r ? r.comment : '' },
        { name: 'privs', label: 'Rechte', type: 'multiselect', options: privs.map((p) => [p, p]), value: r ? String(r.privs || '').split(',').filter(Boolean) : [], height: '320px' },
      ].filter(Boolean),
      onSubmit: (v) => (r ? cloud.put(`/cloud/sso/roles/${enc(r.roleid)}`, { privs: v.privs, comment: v.comment }) : cloud.post('/cloud/sso/roles', { roleid: v.roleid, privs: v.privs, comment: v.comment })).then(() => true),
    });
    if (res) { toastOk('Rolle gespeichert'); load(); }
  };
  mount(el, card({ title: 'Rollen', subtitle: 'Bündel von Rechten, die in Berechtigungen vergeben werden – eigene Rollen werden auf alle Hosts übertragen', actions: [btn('Rolle erstellen', { kind: 'primary', icon: 'plus', size: 'sm', onClick: () => dialog(null) })], body: table.el, flush: true }));
  load();
}

/* ------------------------------------------------------------------------
   Page
   ------------------------------------------------------------------------ */
export default async function iamPage(ctx) {
  ctx.setTitle('Zugriff (SSO)');
  const tab = ctx.params.tab || 'users';
  const body = h('div');
  mount(ctx.el,
    pageHeader({ title: 'Zugriff (SSO)', subtitle: 'Single Sign-on der Appliance – Benutzer, Gruppen und Berechtigungen gelten für alle verbundenen Hosts und Cluster' }),
    tabsNav([
      { id: 'users', label: 'Benutzer', href: '#/iam/users' },
      { id: 'groups', label: 'Gruppen', href: '#/iam/groups' },
      { id: 'acl', label: 'Berechtigungen', href: '#/iam/acl' },
      { id: 'roles', label: 'Rollen', href: '#/iam/roles' },
    ], tab),
    body);
  ({ users: usersView, groups: groupsView, acl: aclView, roles: rolesView }[tab] || usersView)(body, ctx);
}

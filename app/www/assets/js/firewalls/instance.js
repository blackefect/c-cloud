// What the firewalls beside Proxmox VE know about an instance: tab with its rules and actions for its network cards

import { h, mount, alertBox, badge, btn, card, cell2, confirmAction, createTable, emptyState, formDialog, iconBtn, loading, moreMenu, refreshBtn, switchToggle, toastError } from '../ui.js';
import { errorText } from '../api.js';
import { connectionOfNode, fetchGuestIps, resources, staticIps } from '../store.js';
import { AREAS, canModify, firewallKinds, loadFirewalls } from './client.js';
import { forwardDialog, hostDialog, mappingDialog, ruleDialog, wanOf } from './dialogs.js';
import { describer, forwardColumns, forwardText, guestKey, ruleColumns, ruleText } from './rules.js';
import { pendingBanner } from './page.js';

/** Under this the instance is stored at the rules. */
const linkOf = ({ node, type, vmid, name }) => ({ key: guestKey({ connection: connectionOfNode(node), type, vmid }), name });

/** Client of the firewall to use; asks if there are several, null if that was cancelled. */
async function chooseFirewall(firewalls) {
  if (firewalls.length < 2) return firewalls[0];
  const choice = await formDialog({
    title: 'Firewall auswählen', icon: 'shield', submitText: 'Weiter', size: 'sm',
    fields: [{ name: 'id', label: 'Firewall', type: 'select', options: firewalls.map((fw) => [fw.id, `${fw.name} (${fw.kind.title})`]) }],
  });
  return choice && firewalls.find((fw) => fw.id === choice.id);
}

/** Preset for connections from outside to the instance. */
const incoming = async (fw, guest) => ({ interface: [wanOf(await fw.get('interfaces'))?.ref].filter(Boolean), destination: guest.ip || 'any', guests: [{ key: guest.key, name: guest.name }], descr: guest.name });

/* ------------------------------------------------------------------------
   Menu of a network card
   ------------------------------------------------------------------------ */
/** Menu entries that create an object for the instance; `guest()` resolves to { node, type, vmid, name, mac, ip }. */
export function guestActions(firewalls, guest) {
  const open = (area, dialog) => async () => {
    const fw = await chooseFirewall(firewalls);
    if (!fw) return;
    const g = await guest();
    await dialog(fw, { ...g, ...linkOf(g) }, {
      fields: [{ name: 'activate', type: 'checkbox', label: `Sofort auf „${fw.name}“ anwenden`, value: true, help: `Aktiviert auch andere gespeicherte Änderungen im Bereich ${AREAS[area]}.` }],
      saved: async ({ activate }) => {
        if (!activate) return;
        // the entry itself is saved: close the dialog so that it is not added once more
        await fw.apply([area]).catch((e) => toastError(e, 'Gespeichert, aber nicht angewendet'));
      },
    });
  };
  const titles = new Set(firewalls.map((fw) => fw.kind.title));
  const where = titles.size > 1 ? 'Firewall' : [...titles][0];
  return [
    { label: `Regel (${where})`, icon: 'shield', onClick: open('firewall', async (fw, g, extra) => ruleDialog(fw, null, await incoming(fw, g), extra)) },
    { label: `Portweiterleitung (${where})`, icon: 'route', onClick: open('firewall', (fw, g, extra) => forwardDialog(fw, null, { target: g.ip, descr: g.name }, extra)) },
    { label: `DHCP-Reservierung (${where})`, icon: 'network', onClick: open('dhcp', (fw, g, extra) => mappingDialog(fw, null, { mac: g.mac, ipaddr: g.ip, hostname: g.name, descr: g.name }, extra)) },
    { label: `DNS-Eintrag (${where})`, icon: 'globe', onClick: open('dns', (fw, g, extra) => hostDialog(fw, null, { host: g.name, ip: g.ip && [g.ip] }, extra)) },
  ];
}

/* ------------------------------------------------------------------------
   Tab of an instance
   ------------------------------------------------------------------------ */
/** The rules and port forwards of all firewalls that belong to the instance. */
export async function externalFirewallTab(el, inst) {
  const { ctx } = inst;
  const modify = canModify();
  mount(el, loading());
  const [firewalls] = await Promise.all([loadFirewalls(true), resources.load()]);
  if (!ctx.alive) return;
  if (!firewalls.length) {
    mount(el, card({ body: emptyState({
      icon: 'shieldcheck', title: 'Noch keine Firewall verbunden', text: 'Hier erscheinen die Regeln und Portweiterleitungen, die zu dieser Instanz gehören.',
      action: h('div', { class: 'flex flex-wrap' }, firewallKinds().map((kind) => btn(`${kind.title} öffnen`, { icon: 'shieldcheck', href: `#/${kind.id}` }))),
    }) }));
    return;
  }

  const me = linkOf(inst.g());
  const showOf = (r) => r.show;
  let ips = [];
  let general = false;
  const isLinked = (r) => r.guests?.some((g) => g.key === me.key);
  const banners = firewalls.map((fw) => pendingBanner(fw, () => ctx.alive));
  const errors = h('div', { class: 'flex-col gap-16 hidden' });
  const guest = () => ({ ...me, ip: ips[0] });

  const run = async (promise) => {
    let done = true;
    try { done = await promise; } finally { if (done) load(); }
  };
  const relink = (r, link) => r.fw.save('rules', r, {}, { guests: [...r.guests.filter((g) => g.key !== me.key), ...(link ? [me] : [])] });
  const toggle = h('span');

  const about = (r) => {
    if (isLinked(r)) {
      return r.show.outdated(r, ips) ? h('span', { title: 'Die Regel enthält eine andere Adresse als die der Instanz.' }, badge('Adresse weicht ab', 'warning')) : badge('verknüpft', 'primary');
    }
    return badge(r.relation === 2 ? 'Adresse' : 'allgemein');
  };
  const place = { key: 'fw', title: 'Firewall', search: (r) => `${r.fw.name} ${r.show.ifaces(r)}`, render: (r) => cell2(r.fw.name, r.show.ifaces(r), `#${r.fw.page('rules')}`) };
  const remove = (kind, name) => (r) => run(confirmAction({ title: `${name} „${r.descr || r.show.service(r)}“ löschen?`, message: `Der Eintrag wird auf „${r.fw.name}“ gelöscht.`, done: 'Gelöscht' }, () => r.fw.remove(kind, r)));
  const actions = (kind, dialog, name, more) => (modify ? (r) => {
    const items = [
      ...more(r), r.locked ? null : { label: r.disabled ? 'Aktivieren' : 'Deaktivieren', icon: r.disabled ? 'play' : 'pause', onClick: () => run(r.fw.save(kind, r, { disabled: !r.disabled })) },
      ...(r.locked ? [] : ['sep', { label: 'Löschen', icon: 'trash', danger: true, onClick: () => remove(kind, name)(r) }]),
    ].filter(Boolean);
    return [r.locked ? null : iconBtn('Bearbeiten', 'edit', () => run(dialog(r.fw, r))), items.length ? moreMenu(items) : null];
  } : undefined);

  const rules = createTable({
    rowKey: (r) => `${r.fw.id}/${r.key || r.id}`, search: true, toolbar: toggle, rowClass: (r) => r.disabled && 'dim', filter: (r) => r.relation === 2 || general,
    columns: [place, ...ruleColumns(showOf), { key: 'about', title: 'Bezug', render: about }, ruleText],
    rowActions: actions('rules', ruleDialog, 'Regel', (r) => [
      isLinked(r) ? { label: 'Verknüpfung lösen', icon: 'x', onClick: () => run(relink(r, false)) }
        : r.key ? { label: 'Mit dieser Instanz verknüpfen', icon: 'link', onClick: () => run(relink(r, true)) } : null]),
    empty: () => emptyState({ icon: 'shield', title: 'Keine Regeln', text: 'Mit dieser Instanz ist noch keine Regel verknüpft, und ihre Adresse kommt in keiner vor.' }),
  });
  const forwards = createTable({
    rowKey: (r) => `${r.fw.id}/${r.id}`, rowClass: (r) => r.disabled && 'dim', empty: 'Keine Portweiterleitungen zu dieser Instanz.',
    columns: [{ key: 'fw', title: 'Firewall', render: (r) => cell2(r.fw.name, null, `#${r.fw.page('forwards')}`) }, ...forwardColumns(showOf), forwardText],
    rowActions: actions('forwards', forwardDialog, 'Portweiterleitung', () => []),
  });
  const address = h('span');

  let all = [];
  const read = async (fw) => {
    const show = await describer(fw);
    const lists = await Promise.all(['rules', 'forwards'].map(fw.reload));
    return lists.map((rows) => rows.filter((r) => !r.automatic).map((r) => ({ ...r, fw, show })));
  };
  async function load() {
    banners.forEach((b) => b.load().catch(() => {}));
    const current = inst.status.status === 'running' ? await fetchGuestIps(inst.g()).catch(() => []) : [];
    const results = await Promise.allSettled(firewalls.map(read));
    if (!ctx.alive) return;
    ips = [...new Set([...current, ...staticIps(inst.config)])];
    mount(address, ips.length ? `Adressen der Instanz: ${ips.join(', ')}` : 'Die Adresse der Instanz ist nicht bekannt, deshalb erscheinen nur verknüpfte Regeln.');
    const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [alertBox('danger', errorText(r.reason), `„${firewalls[i].name}“ ist nicht erreichbar`)] : []));
    errors.classList.toggle('hidden', !failed.length);
    mount(errors, failed);
    const [ruleRows, forwardRows] = [0, 1].map((n) => results.flatMap((r) => r.value?.[n] || []));
    all = ruleRows;
    const mine = ruleRows.map((r) => ({ ...r, relation: isLinked(r) ? 2 : r.show.relation(r, ips) })).filter((r) => r.relation);
    const others = mine.filter((r) => r.relation === 1).length;
    mount(toggle, others ? switchToggle(general, (on) => { general = on; rules.rerender(); }, { label: `Auch allgemeine Regeln (${others})`, title: 'Regeln für ganze Netze, die auch für diese Instanz gelten' }) : null);
    rules.setRows(mine);
    forwards.setRows(forwardRows.filter((r) => r.show.relation(r, ips)));
  }

  const add = (dialog, preset) => async () => {
    const fw = await chooseFirewall(firewalls);
    if (fw) await run(dialog(fw, null, await preset(fw)));
  };
  const linkExisting = () => {
    const free = all.filter((r) => r.key && !isLinked(r));
    const text = (r) => [firewalls.length > 1 && r.fw.name, r.show.ifaces(r), `${{ pass: 'Erlauben', block: 'Verwerfen', reject: 'Ablehnen' }[r.type] || r.type} ${r.show.service(r)}`,
      `${r.show.address(r.source).textContent} → ${r.show.address(r.destination).textContent}${r.destination_port ? `:${r.destination_port.replace(':', '-')}` : ''}`, r.descr].filter(Boolean).join(' · ');
    return run(formDialog({
      title: 'Vorhandene Regeln verknüpfen', icon: 'link', size: 'lg', submitText: 'Verknüpfen', done: 'Verknüpfung gespeichert',
      fields: [{ name: 'rules', label: 'Regeln', type: 'multiselect', search: true, required: true, height: '320px', emptyText: 'Keine weiteren Regeln', options: free.map((r, i) => [i, text(r)]) }],
      onSubmit: async (v) => { for (const i of v.rules) await relink(free[i], true); },
    }));
  };

  mount(el, h('div', { class: 'flex-col gap-16' }, banners.map((b) => b.el), errors,
    card({
      title: 'Regeln dieser Instanz', subtitle: address, flush: true, body: rules.el,
      actions: [refreshBtn(load), modify ? btn('Vorhandene verknüpfen', { size: 'sm', icon: 'link', onClick: linkExisting }) : null,
        modify ? btn('Regel hinzufügen', { kind: 'primary', size: 'sm', icon: 'plus', onClick: add(ruleDialog, (fw) => incoming(fw, guest())) }) : null],
    }),
    card({
      title: 'Portweiterleitungen', flush: true, body: forwards.el,
      actions: modify ? [btn('Weiterleitung hinzufügen', { kind: 'primary', size: 'sm', icon: 'plus', onClick: add(forwardDialog, () => ({ target: ips[0], descr: me.name })) })] : null,
    })));
  await load();
}

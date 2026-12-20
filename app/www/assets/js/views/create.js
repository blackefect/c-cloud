// "Instanz erstellen" wizard: VM from cloud image / template / ISO, container from template

import {
  h, mount, btn, card, pageHeader, segmented, createForm, alertBox, badge, icon, emptyState, loading, kv,
} from '../ui.js';
import { api, cloud, waitTask, taskPath, errorText, can, context, connectionName } from '../api.js';
import {
  hostView, resources, onlineNodes, appConfig, showTaskLog, refreshClusterTasks, tenancy, loadTenancy, myTenant, tenantById, tenantOfPool,
} from '../store.js';
import {
  fmtBytes, buildPropString, buildQemuNet, parseQemuNet, parsePropString, parseSize, splitTags, volName, sortBy,
  encodeSshKeys, parseSshKeys, validSshKey, isCidr4, isIp4, isCidr6, isIp6, guestName, CPU_TYPES,
} from '../util.js';
import {
  bridgeOptions, storageList, storageOptions, contentList, isoOptions, poolOptions, nextId, sshKeysControl, vmidValidator,
  splitNetChoice, netChoice, isFixedVlan, hostInterfaces, linuxVlans,
} from './common.js';
import { CLOUD_IMAGES, AGENT_SNIPPET, catalogByFile, osMonogram, parseCtTemplate } from './catalog.js';
import { tenantRemaining } from './tenants.js';

const enc = encodeURIComponent;
const GiB = 1024 ** 3;

const FALLBACK_FLAVORS = [
  { id: 'xs', name: 'XS', cores: 1, memory: 1024, disk: 10 },
  { id: 's', name: 'S', cores: 1, memory: 2048, disk: 20 },
  { id: 'm', name: 'M', cores: 2, memory: 4096, disk: 40 },
  { id: 'l', name: 'L', cores: 4, memory: 8192, disk: 80 },
];

const ISO_OS = [
  ['l26', 'Linux (Kernel 2.6 – 6.x)'],
  ['win11', 'Windows 11 / Server 2022 / 2025'],
  ['win10', 'Windows 10 / Server 2016 / 2019'],
  ['other', 'Anderes Betriebssystem'],
];

const STEPS = [
  { id: 'source', label: 'Image' },
  { id: 'size', label: 'Größe' },
  { id: 'network', label: 'Netzwerk' },
  { id: 'access', label: 'Zugang' },
  { id: 'options', label: 'Optionen' },
  { id: 'review', label: 'Prüfen & Erstellen' },
];

const NAME_RE = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

function gib(mib) { return Number(mib) / 1024; }
function fmtGiB(v) { return `${Number(v).toLocaleString('de-DE', { maximumFractionDigits: 2 })} GiB`; }

/* ------------------------------------------------------------------------
   Per-node data cache
   ------------------------------------------------------------------------ */
function makeLoader() {
  const cache = new Map();
  return (key, fn) => {
    if (!cache.has(key)) cache.set(key, fn().catch((e) => { cache.delete(key); throw e; }));
    return cache.get(key);
  };
}

export default async function createPage(ctx) {
  ctx.setTitle('Instanz erstellen');
  const q = ctx.query;
  const [d, allNodes] = await Promise.all([resources.load(), onlineNodes()]);
  // placement recommendation of the appliance (memory/CPU headroom, KVM); also limits tenants to their connections
  const wantCt = q.get('type') === 'ct';
  const ranking = (await cloud.get('/cloud/placement', { type: wantCt ? 'lxc' : 'qemu', cores: 1, memory: 1024 }).catch(() => null)) || null;
  const allowed = ranking ? new Set(ranking.map((r) => r.node)) : null;
  const nodes = allowed && allowed.size ? allNodes.filter((n) => allowed.has(n)) : allNodes;
  const recommended = ranking ? (ranking.find((r) => r.fits && nodes.includes(r.node)) || {}).node : null;
  const nodeConn = new Map(resources.nodes(d).map((n) => [n.node, n.connection]));
  if (!nodes.length) {
    mount(ctx.el, pageHeader({ title: 'Instanz erstellen' }), alertBox('danger', 'Es ist kein Host online.'));
    return;
  }
  await loadTenancy(); // current usage of the tenant
  const mine = myTenant(); // the user is a member of a tenant (customer view)
  if (mine && mine.role === 'viewer') {
    mount(ctx.el, pageHeader({ title: 'Instanz erstellen' }), alertBox('info', `Mit der Rolle „Lesezugriff“ im Mandanten „${mine.tenant.name}“ können Sie keine Instanzen erstellen.`));
    return;
  }
  // Downloading images/templates needs Datastore.AllocateTemplate (tenants usually do not have it)
  const canDownload = can('storage', 'Datastore.AllocateTemplate');
  const presetTenant = mine ? mine.tenant : (tenancy.operator && q.get('tenant') ? tenantById(q.get('tenant')) : null);
  const flavors = (appConfig.flavors && appConfig.flavors.length ? appConfig.flavors : FALLBACK_FLAVORS);
  const existingIds = () => new Set(resources.guests(d).filter((g) => g.connection === nodeConn.get(st.node)).map((g) => Number(g.vmid)));
  const load = makeLoader();

  const preTemplate = q.get('template') ? resources.guest(Number(q.get('template')), d, q.get('node') ? { node: q.get('node') } : {}) : null;
  const defFlavor = flavors.find((f) => f.id === 's') || flavors[0];

  const st = {
    kind: q.get('type') === 'ct' ? 'ct' : 'vm',
    node: preTemplate ? preTemplate.node : (q.get('node') && nodes.includes(q.get('node')) ? q.get('node') : (nodes.includes(hostView.node) ? hostView.node : recommended || nodes[0])),
    source: preTemplate ? 'template' : (['image', 'template', 'iso'].includes(q.get('source')) ? q.get('source') : 'image'),
    image: null, // { file, catalog, volid }
    importStorage: '',
    template: preTemplate ? Number(preTemplate.vmid) : null,
    templateInfo: null,
    iso: '', isoOs: 'l26', virtioIso: '',
    ct: null, // { volid } | { apl }
    ctStorage: '',
    flavor: defFlavor ? defFlavor.id : 'custom',
    cores: defFlavor ? defFlavor.cores : 1,
    memory: defFlavor ? gib(defFlavor.memory) : 2,
    disk: defFlavor ? defFlavor.disk : 20,
    swap: 512,
    bridge: '', vlan: '', firewall: true,
    v4: 'dhcp', ip: '', gw: '', v6: 'none', ip6: '', gw6: '', nameserver: '', searchdomain: '',
    name: '', user: '', userTouched: false, password: '', sshkeys: '', ciupgrade: false,
    vmid: null, storage: '', pool: presetTenant ? presetTenant.id : '', tags: '', description: '',
    start: true, onboot: false, agent: true, installAgent: true, unprivileged: true, nesting: true,
    cpu: '', noKvm: false,
  };
  if (preTemplate && preTemplate.type === 'lxc') st.kind = 'ct';

  let stepIdx = 0;
  let maxReached = 0;
  let current = null; // { validate() }

  /* ---------- derived ---------- */
  const isVm = () => st.kind === 'vm';
  const usesCloudInit = () => isVm() && (st.source === 'image' || (st.source === 'template' && st.templateInfo && st.templateInfo.hasCi));
  const usesIpConfig = () => !isVm() || usesCloudInit();
  // network of the NIC: "bridge" (+ optional VLAN tag) or "bridge/tag" (Linux VLAN / VLAN of the tenant);
  // tenant members only get the networks of their tenant, without free VLAN tags
  const nicNet = () => splitNetChoice(st.bridge, mine ? undefined : st.vlan);
  const netText = () => { const n = nicNet(); return `${n.bridge}${n.tag ? ` · VLAN ${n.tag}` : ''}`; };
  const memMiB = () => Math.round(Number(st.memory) * 1024);
  const snippetVolid = () => (st._snippet && st._snippet[st.node]) || null;
  const catalogItem = () => (st.image && st.image.catalog) || null;
  const needsAgentInstall = () => isVm() && st.source === 'image' && !(catalogItem() && catalogItem().agent);
  const minDiskGiB = () => {
    if (isVm() && st.source === 'template' && st.templateInfo) return Math.ceil(st.templateInfo.diskBytes / GiB) || 1;
    if (isVm() && st.source === 'image' && st.image && st.image.size) return Math.ceil(st.image.size / GiB);
    return 1;
  };
  const sourceLabel = () => {
    if (isVm()) {
      if (st.source === 'image') return st.image ? (catalogItem() ? catalogItem().name : st.image.file) : null;
      if (st.source === 'template') { const g = st.template ? resources.guest(st.template, undefined, { node: st.node }) : null; return g ? `Vorlage ${guestName(g)}` : null; }
      return st.iso ? volName(st.iso) : null;
    }
    if (!st.ct) return null;
    return st.ct.apl ? st.ct.apl.headline || st.ct.apl.template : parseCtTemplate(volName(st.ct.volid)).label;
  };

  /* ---------- tenant (limits, VMID range) ---------- */
  const targetTenant = () => (mine ? mine.tenant : tenantOfPool(st.pool));
  const MiB = 1024 ** 2;
  function quotaProblems(req = { cores: st.cores, memory: st.memory, disk: st.disk }) {
    const t = targetTenant();
    if (!t) return [];
    const rem = tenantRemaining(t);
    const out = [];
    if (rem.instances < 1) out.push(`Instanzen: Limit von ${t.limits.instances} erreicht`);
    if (Number(req.cores) > rem.cpu) out.push(`vCPU: ${req.cores} angefordert, ${Math.max(0, rem.cpu)} frei`);
    if (Number(req.memory) * 1024 * MiB > rem.memory) out.push(`Arbeitsspeicher: ${fmtGiB(req.memory)} angefordert, ${fmtBytes(Math.max(0, rem.memory))} frei`);
    if (Number(req.disk) * GiB > rem.disk) out.push(`Disk: ${req.disk} GiB angefordert, ${fmtBytes(Math.max(0, rem.disk))} frei`);
    return out;
  }
  function quotaInfo() {
    const t = targetTenant();
    if (!t) return null;
    const rem = tenantRemaining(t);
    const parts = [];
    if (rem.instances !== Infinity) parts.push(`${Math.max(0, rem.instances)} Instanz(en)`);
    if (rem.cpu !== Infinity) parts.push(`${Math.max(0, rem.cpu)} vCPU`);
    if (rem.memory !== Infinity) parts.push(`${fmtBytes(Math.max(0, rem.memory))} RAM`);
    if (rem.disk !== Infinity) parts.push(`${fmtBytes(Math.max(0, rem.disk))} Disk`);
    return parts.length ? `Noch verfügbar im Mandanten „${t.name}“: ${parts.join(' · ')}` : null;
  }
  async function nextIdFor(t) {
    const range = t && t.vmid_range;
    if (!range) {
      let id = await nextId(st.node);
      const taken = existingIds();
      while (taken.has(id)) id++;
      return id;
    }
    let tries = 0;
    for (let id = range[0]; id <= range[1] && tries < 40; id++) {
      if (existingIds().has(id)) continue;
      tries++;
      try {
        // returns the ID if it is free in the whole cluster, fails otherwise
        if (Number(await api.get('/cluster/nextid', { vmid: id, node: st.node })) === id) return id;
      } catch { /* taken */ }
    }
    return range[0];
  }

  const defaultCpu = () => (catalogItem() && catalogItem().cpu) || 'x86-64-v2-AES';
  async function checkKvm() {
    const status = await load(`status:${st.node}`, () => api.get(`/nodes/${enc(st.node)}/status`)).catch(() => null);
    st.noKvm = !!(status && status.cpuinfo && !status.cpuinfo.hvm);
    return st.noKvm;
  }

  /* ---------- layout ---------- */
  const stepsNav = h('nav', { class: 'wizard-steps', 'aria-label': 'Schritte' });
  const panelBody = h('div', { class: 'card-body' });
  const navBar = h('div', { class: 'wizard-nav' });
  const panel = h('div', { class: 'card wizard-panel' }, h('div', { class: 'card-header' }, h('div', { class: 'card-title', id: 'wz-title' }, '')), panelBody, navBar);
  const summaryBody = h('div');
  const summary = h('div', { class: 'wizard-summary' }, card({ title: 'Zusammenfassung', body: summaryBody }));
  const wizard = h('div', { class: 'wizard' }, stepsNav, panel, summary);

  mount(ctx.el,
    pageHeader({
      title: 'Instanz erstellen',
      subtitle: 'Virtuelle Maschine oder Container in wenigen Schritten bereitstellen',
      crumbs: [{ label: 'Instanzen', href: '#/instances' }, { label: 'Erstellen' }],
    }),
    mine && tenantRemaining(mine.tenant).instances < 1
      ? h('div', { class: 'mb-16' }, alertBox('warning', `Ihr Mandant „${mine.tenant.name}“ hat das Limit von ${mine.tenant.limits.instances} Instanz(en) erreicht. Löschen Sie eine nicht mehr benötigte Instanz oder wenden Sie sich an Ihren Administrator, um das Limit zu erhöhen.`, 'Limit erreicht'))
      : null,
    wizard);

  function renderStepsNav() {
    stepsNav.replaceChildren(...STEPS.map((s, i) => h('button', {
      type: 'button',
      class: ['wstep', i === stepIdx && 'active', i < stepIdx && i <= maxReached && 'done'],
      disabled: i > maxReached,
      onclick: () => { if (i <= maxReached && i !== stepIdx) go(i); },
    }, h('span', { class: 'num' }, i < stepIdx ? icon('check', 13) : String(i + 1)), s.label)));
  }

  function renderNav() {
    const last = stepIdx === STEPS.length - 1;
    navBar.replaceChildren(
      stepIdx > 0 ? btn('Zurück', { icon: 'chevronLeft', onClick: () => go(stepIdx - 1) }) : btn('Abbrechen', { href: '#/instances' }),
      last
        ? btn(isVm() ? 'VM erstellen' : 'Container erstellen', { kind: 'primary', icon: 'check', onClick: () => submit() })
        : btn('Weiter', { kind: 'primary', icon: 'chevronRight', onClick: () => next() }),
    );
  }

  function go(i) {
    stepIdx = i;
    maxReached = Math.max(maxReached, i);
    renderStepsNav();
    renderNav();
    panel.querySelector('#wz-title').textContent = `${i + 1}. ${STEPS[i].label}`;
    panelBody.replaceChildren(loading());
    const renderer = { source: stepSource, size: stepSize, network: stepNetwork, access: stepAccess, options: stepOptions, review: stepReview }[STEPS[i].id];
    current = null;
    Promise.resolve(renderer()).then((r) => { current = r; }).catch((e) => mount(panelBody, alertBox('danger', errorText(e))));
    updateSummary();
    window.scrollTo({ top: 0 });
  }

  async function next() {
    if (current && current.validate && !(await current.validate())) return;
    go(stepIdx + 1);
  }

  /* ---------- summary ---------- */
  function updateSummary() {
    const rows = [
      ['Typ', isVm() ? 'Virtuelle Maschine' : 'Container'],
      ['Image', sourceLabel() || h('span', { class: 'faint' }, 'nicht gewählt')],
      ['Host', st.node],
    ];
    if (st.bridge) rows.push(['Netzwerk', netText()]);
    if (usesIpConfig()) rows.push(['IPv4', st.v4 === 'dhcp' ? 'DHCP' : st.v4 === 'static' ? (st.ip || '–') : 'keine']);
    if (st.name) rows.push(['Name', st.name]);
    if (st.vmid) rows.push(['ID', String(st.vmid)]);
    if (st.storage) rows.push(['Speicher', st.storage]);
    const tt = targetTenant();
    if (tt) rows.push(['Mandant', tt.name]);
    const over = quotaProblems();
    mount(summaryBody,
      over.length ? h('div', { class: 'mb-12' }, alertBox(mine ? 'danger' : 'warning', over.join(' · '), 'Über dem Limit des Mandanten')) : null,
      h('div', { class: 'summary-big' },
        h('div', null, h('b', null, String(st.cores)), h('span', null, 'vCPU')),
        h('div', null, h('b', null, Number(st.memory).toLocaleString('de-DE', { maximumFractionDigits: 2 })), h('span', null, 'GiB RAM')),
        h('div', null, h('b', null, String(st.disk)), h('span', null, 'GiB Disk'))),
      h('dl', { class: 'summary-list' }, rows.flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v)])));
  }

  /* ======================================================================
     Step 1: source
     ====================================================================== */
  async function stepSource() {
    const top = h('div', { class: 'flex wrap gap-12 mb-16' });
    const content = h('div');
    const kindSeg = segmented([['vm', 'Virtuelle Maschine'], ['ct', 'Container (LXC)']], st.kind, (v) => {
      st.kind = v; renderContent(); updateSummary();
    });
    top.append(kindSeg);
    if (nodes.length > 1) {
      const multi = context.list.length > 1;
      const sel = h('select', { class: 'input', style: { width: 'auto' }, 'aria-label': 'Host', title: 'Die Empfehlung berücksichtigt freien Arbeitsspeicher, CPU-Last und Hardware-Virtualisierung' },
        nodes.map((n) => h('option', { value: n, selected: n === st.node }, `Host: ${n}${multi ? ` · ${connectionName(nodeConn.get(n))}` : ''}${n === recommended ? ' (empfohlen)' : ''}`)));
      sel.addEventListener('change', () => {
        st.node = sel.value; st.image = null; st.ct = null; st.iso = ''; st.bridge = ''; st.storage = ''; st.vmid = null;
        renderContent(); updateSummary();
      });
      top.append(sel);
    }
    let sub = null;

    function renderContent() {
      sub = null;
      if (isVm()) {
        const srcSeg = segmented([['image', 'Cloud-Images'], ['template', 'Vorlagen'], ['iso', 'ISO-Installation']], st.source, (v) => { st.source = v; st.cpu = ''; renderVm(); updateSummary(); }, { size: 'sm' });
        const vmBody = h('div');
        mount(content, h('div', { class: 'mb-16' }, srcSeg), vmBody);
        const renderVm = () => {
          vmBody.replaceChildren(loading());
          const fn = { image: vmImages, template: vmTemplates, iso: vmIso }[st.source];
          fn(vmBody).then((r) => { sub = r; }).catch((e) => mount(vmBody, alertBox('danger', errorText(e))));
        };
        renderVm();
      } else {
        content.replaceChildren(loading());
        ctTemplates(content).then((r) => { sub = r; }).catch((e) => mount(content, alertBox('danger', errorText(e))));
      }
    }

    mount(panelBody, top, content);
    renderContent();
    return { validate: () => (sub && sub.validate ? sub.validate() : false) };
  }

  function choice({ selected, title, sub, mono, specs, onClick, disabled }) {
    return h('button', {
      type: 'button', class: ['choice', selected && 'selected', disabled && 'disabled'], disabled: !!disabled, 'aria-pressed': selected ? 'true' : 'false',
      onclick: onClick,
    },
    h('div', { class: 'choice-head' },
      h('div', { class: 'choice-icon', style: { fontWeight: '700', fontSize: '13px' } }, mono),
      h('div', { style: { minWidth: '0' } }, h('div', { class: 'choice-title' }, title), sub ? h('div', { class: 'choice-sub' }, sub) : null)),
    specs && specs.length ? h('div', { class: 'choice-specs' }, specs) : null);
  }

  async function vmImages(el) {
    const [vols, importStores, snippets] = await Promise.all([
      load(`import:${st.node}`, () => contentList(st.node, 'import')),
      load(`importStores:${st.node}`, () => storageList(st.node, 'import').catch(() => [])),
      load(`snippets:${st.node}`, () => contentList(st.node, 'snippets').catch(() => [])),
    ]);
    st._snippet = st._snippet || {};
    const snip = snippets.find((v) => volName(v.volid) === AGENT_SNIPPET);
    st._snippet[st.node] = snip ? snip.volid : null;
    const images = vols.filter((v) => /\.(qcow2|raw|vmdk|img)$/i.test(v.volid));
    const byFile = new Map(images.map((v) => [volName(v.volid), v]));
    if (!st.importStorage || !importStores.some((s) => s.storage === st.importStorage)) st.importStorage = importStores[0] ? importStores[0].storage : '';
    if (!st.image && (q.get('image') || q.get('catalog'))) {
      const v = images.find((x) => x.volid === q.get('image'));
      const c = v ? catalogByFile(volName(v.volid)) : CLOUD_IMAGES.find((x) => x.id === q.get('catalog'));
      const vol = v || (c ? byFile.get(c.file) : null);
      if (v || c) {
        st.image = { file: vol ? volName(vol.volid) : c.file, catalog: c, volid: vol ? vol.volid : null, size: vol ? vol.size : 0 };
        if (!st.userTouched && c) st.user = c.user;
        updateSummary();
      }
    }

    const grid = h('div', { class: 'choice-grid' });
    const custom = h('div');
    const below = h('div', { class: 'mt-16' });

    const select = (file, catalog, vol) => {
      st.image = { file, catalog, volid: vol ? vol.volid : null, size: vol ? vol.size : 0 };
      if (!st.userTouched) st.user = catalog ? catalog.user : '';
      st.cpu = '';
      render();
      updateSummary();
    };
    const render = () => {
      grid.replaceChildren(...CLOUD_IMAGES.map((c) => {
        const vol = byFile.get(c.file);
        return choice({
          selected: st.image && st.image.file === c.file,
          title: c.name, sub: c.codename, mono: osMonogram(c.family),
          specs: [vol ? badge('Verfügbar', 'success') : badge(canDownload ? 'Wird geladen beim Erstellen' : 'Nicht bereitgestellt'), vol ? badge(fmtBytes(vol.size)) : null].filter(Boolean),
          onClick: () => select(c.file, c, vol),
          disabled: !vol && (!importStores.length || !canDownload),
        });
      }));
      const others = images.filter((v) => !catalogByFile(volName(v.volid)));
      custom.replaceChildren(...(others.length ? [
        h('div', { class: 'form-section mt-16' }, 'Eigene Images'),
        h('div', { class: 'choice-grid' }, others.map((v) => choice({
          selected: st.image && st.image.volid === v.volid,
          title: volName(v.volid), sub: v.storage, mono: osMonogram(volName(v.volid)),
          specs: [badge(fmtBytes(v.size)), badge(String(v.format || '').toUpperCase() || 'Image')],
          onClick: () => select(volName(v.volid), null, v),
        }))),
      ] : []));
      const parts = [];
      if (!canDownload && CLOUD_IMAGES.some((c) => !byFile.has(c.file))) {
        parts.push(h('p', { class: 'small muted' }, 'Nicht bereitgestellte Images kann Ihr Administrator unter „Images & Vorlagen“ herunterladen.'));
      }
      if (!importStores.length && !canDownload) {
        parts.push(alertBox('info', 'Für Sie ist kein Speicher mit Cloud-Images freigegeben. Nutzen Sie eine Vorlage, ein ISO-Image oder einen Container.'));
      } else if (!importStores.length) {
        parts.push(alertBox('warning', 'Auf diesem Host ist kein Speicher für Disk-Images (Inhaltstyp „Import“) eingerichtet. Aktivieren Sie den Inhaltstyp „Import“ bei einem Verzeichnis-Speicher, um Cloud-Images zu nutzen.', null, [btn('Zu den Speichern', { size: 'sm', href: '#/storage' })]));
      } else if (st.image && !st.image.volid) {
        const sel = h('select', { class: 'input', style: { width: 'auto' } }, importStores.map((s) => h('option', { value: s.storage, selected: s.storage === st.importStorage }, s.storage)));
        sel.addEventListener('change', () => { st.importStorage = sel.value; });
        parts.push(alertBox('info', h('div', { class: 'flex wrap gap-8' }, h('span', null, `„${st.image.catalog.name}“ wird beim Erstellen von der offiziellen Quelle heruntergeladen und gespeichert auf`), sel, h('span', null, '. Weitere Instanzen nutzen das Image danach direkt.'))));
      }
      parts.push(h('p', { class: 'small muted mt-16' }, 'Cloud-Images sind vorinstallierte Systeme, die per Cloud-Init beim ersten Start konfiguriert werden (Benutzer, SSH-Schlüssel, Netzwerk). Die Disk wird automatisch auf die gewählte Größe erweitert.'));
      below.replaceChildren(...parts);
    };
    mount(el, grid, custom, below);
    render();
    return {
      validate: () => {
        if (!st.image) { mount(below, alertBox('danger', 'Bitte wählen Sie ein Image.')); return false; }
        if (!st.image.volid && !st.importStorage) return false;
        return true;
      },
    };
  }

  async function vmTemplates(el) {
    const all = resources.guests(await resources.load()).filter((g) => g.template && g.type === 'qemu');
    const info = h('div', { class: 'mt-16' });
    if (!all.length) {
      mount(el, emptyState({ icon: 'template', title: 'Keine VM-Vorlagen vorhanden', text: 'Wandeln Sie eine eingerichtete VM in eine Vorlage um (Instanz → Aktionen → In Vorlage umwandeln), um sie hier als Basis zu nutzen.' }));
      return { validate: () => false };
    }
    const grid = h('div', { class: 'choice-grid wide' });
    const pick = async (g) => {
      st.template = Number(g.vmid);
      st.node = g.node;
      st.cpu = '';
      st.templateInfo = null;
      render();
      mount(info, loading('Vorlage wird gelesen …'));
      try {
        const cfg = await api.get(`/nodes/${enc(g.node)}/qemu/${g.vmid}/config`);
        const bootOrder = (parsePropString(cfg.boot || '', 'legacy').order || '').split(';');
        const diskKey = bootOrder.find((k) => /^(scsi|virtio|sata|ide)\d+$/.test(k) && cfg[k] && !String(cfg[k]).includes('media=cdrom'))
          || Object.keys(cfg).find((k) => /^(scsi|virtio|sata|ide)\d+$/.test(k) && !String(cfg[k]).includes('media=cdrom') && !String(cfg[k]).includes('cloudinit'));
        const diskBytes = diskKey ? parseSize(parsePropString(cfg[diskKey], 'file').size) || 0 : 0;
        const hasCi = Object.keys(cfg).some((k) => /^(ide|sata|scsi)\d+$/.test(k) && String(cfg[k]).includes('cloudinit'));
        st.templateInfo = { cfg, diskKey, diskBytes, hasCi };
        if (!st.userTouched) st.user = cfg.ciuser || '';
        st.cores = Number(cfg.cores || 1) * Number(cfg.sockets || 1);
        st.memory = gib(parsePropString(cfg.memory || '512', 'current').current);
        st.disk = Math.max(Math.ceil(diskBytes / GiB), st.disk);
        st.flavor = 'custom';
        const net0 = cfg.net0 ? parseQemuNet(cfg.net0) : null;
        if (net0 && !st.bridge) { st.bridge = netChoice(net0.bridge, net0.tag); st.vlan = ''; }
        mount(info, kv([
          ['Boot-Disk', diskKey ? `${diskKey} · ${fmtBytes(diskBytes)}` : 'keine'],
          ['Cloud-Init', hasCi ? 'vorhanden – Benutzer, SSH-Schlüssel und IP können gesetzt werden' : 'nicht vorhanden'],
          ['Betriebssystem', cfg.ostype || '–'],
          ['Host', g.node],
        ]));
      } catch (e) {
        mount(info, alertBox('danger', errorText(e)));
      }
      updateSummary();
    };
    const render = () => {
      grid.replaceChildren(...sortBy(all, (g) => guestName(g).toLowerCase()).map((g) => choice({
        selected: st.template === Number(g.vmid) && st.node === g.node,
        title: guestName(g), sub: `ID ${g.vmid} · ${g.node}`, mono: osMonogram(g.name),
        specs: [badge(`${g.maxcpu} vCPU`), badge(fmtBytes(g.maxmem)), badge(fmtBytes(g.maxdisk))],
        onClick: () => pick(g),
      })));
    };
    mount(el, grid, info);
    render();
    if (st.template) {
      const g = all.find((x) => Number(x.vmid) === st.template && x.node === st.node) || all.find((x) => Number(x.vmid) === st.template);
      if (g) pick(g);
    }
    return {
      validate: () => {
        if (!st.template) { mount(info, alertBox('danger', 'Bitte wählen Sie eine Vorlage.')); return false; }
        return !!st.templateInfo;
      },
    };
  }

  async function vmIso(el) {
    const form = createForm([
      {
        name: 'iso', label: 'Installations-ISO', type: 'select', required: true, options: () => isoOptions(st.node), empty: '— ISO wählen —',
        help: h('span', null, 'Fehlt ein ISO? ', h('a', { href: '#/images?tab=iso' }, 'ISO hochladen oder herunterladen')),
      },
      { name: 'isoOs', label: 'Betriebssystem', type: 'select', options: ISO_OS },
      {
        name: 'virtioIso', label: 'VirtIO-Treiber-ISO (empfohlen für Windows)', type: 'select', empty: 'Keines', options: () => isoOptions(st.node),
        showIf: (v) => String(v.isoOs).startsWith('win'),
        help: 'Ohne Treiber-ISO werden SATA und Intel-Netzwerkkarte verwendet, damit das Setup die Hardware erkennt.',
      },
    ], { iso: st.iso, isoOs: st.isoOs, virtioIso: st.virtioIso }, {
      onChange: () => { Object.assign(st, form.getValues({ all: true })); updateSummary(); },
    });
    mount(el, form.el, h('p', { class: 'small muted mt-16' }, 'Die VM startet vom ISO und Sie installieren das System über die Konsole. Netzwerk und Benutzer richten Sie während der Installation ein.'));
    return { validate: () => { if (!form.validate()) return false; Object.assign(st, form.getValues()); return true; } };
  }

  async function ctTemplates(el) {
    const [vols, stores, apl] = await Promise.all([
      load(`vztmpl:${st.node}`, () => contentList(st.node, 'vztmpl')),
      load(`vztmplStores:${st.node}`, () => storageList(st.node, 'vztmpl').catch(() => [])),
      load(`aplinfo:${st.node}`, () => api.get(`/nodes/${enc(st.node)}/aplinfo`).catch(() => [])),
    ]);
    if (!st.ctStorage || !stores.some((s) => s.storage === st.ctStorage)) st.ctStorage = stores[0] ? stores[0].storage : '';
    const local = sortBy(vols, (v) => volName(v.volid));
    const localNames = new Set(local.map((v) => volName(v.volid)));
    const catalog = sortBy((apl || []).filter((a) => a.section === 'system' && (a.architecture || 'amd64') === 'amd64' && !localNames.has(a.template)), (a) => a.template);
    const localGrid = h('div', { class: 'choice-grid' });
    const catGrid = h('div', { class: 'choice-grid' });
    const msg = h('div', { class: 'mt-16' });
    const render = () => {
      localGrid.replaceChildren(...(local.length ? local.map((v) => {
        const t = parseCtTemplate(volName(v.volid));
        return choice({
          selected: st.ct && st.ct.volid === v.volid,
          title: t.label, sub: volName(v.volid), mono: osMonogram(t.os),
          specs: [badge('Verfügbar', 'success'), badge(fmtBytes(v.size))],
          onClick: () => { st.ct = { volid: v.volid }; render(); updateSummary(); },
        });
      }) : [h('div', { class: 'muted small' }, canDownload ? 'Noch keine Container-Vorlagen heruntergeladen – wählen Sie unten eine aus dem Katalog.' : 'Es sind noch keine Container-Vorlagen bereitgestellt. Ihr Administrator kann sie unter „Images & Vorlagen“ herunterladen.')]));
      catGrid.replaceChildren(...catalog.map((a) => {
        const t = parseCtTemplate(a.template);
        return choice({
          selected: st.ct && st.ct.apl && st.ct.apl.template === a.template,
          title: t.label !== a.template ? t.label : (a.headline || a.template), sub: a.headline || a.template, mono: osMonogram(a.os || a.template),
          specs: [badge(canDownload ? 'Wird geladen beim Erstellen' : 'Nicht bereitgestellt'), badge(a.version)],
          onClick: () => { st.ct = { apl: a }; render(); updateSummary(); },
          disabled: !stores.length || !canDownload,
        });
      }));
      const parts = [];
      if (st.ct && st.ct.apl && stores.length) {
        const sel = h('select', { class: 'input', style: { width: 'auto' } }, stores.map((s) => h('option', { value: s.storage, selected: s.storage === st.ctStorage }, s.storage)));
        sel.addEventListener('change', () => { st.ctStorage = sel.value; });
        parts.push(alertBox('info', h('div', { class: 'flex wrap gap-8' }, h('span', null, 'Die Vorlage wird beim Erstellen heruntergeladen auf'), sel)));
      }
      if (!stores.length) parts.push(alertBox('warning', 'Kein Speicher mit Inhaltstyp „Container-Vorlagen“ verfügbar.'));
      msg.replaceChildren(...parts);
    };
    mount(el,
      h('div', { class: 'form-section' }, 'Verfügbare Vorlagen'), localGrid,
      catalog.length ? h('div', { class: 'form-section mt-16' }, 'Aus dem Proxmox-Katalog') : null, catGrid, msg);
    render();
    return {
      validate: () => {
        if (!st.ct) { mount(msg, alertBox('danger', 'Bitte wählen Sie eine Vorlage.')); return false; }
        return !!(st.ct.volid || st.ctStorage);
      },
    };
  }

  /* ======================================================================
     Step 2: size
     ====================================================================== */
  async function stepSize() {
    const grid = h('div', { class: 'choice-grid' });
    const minDisk = minDiskGiB();
    const fields = [
      { type: 'section', label: 'Ressourcen anpassen' },
      { name: 'cores', label: 'vCPU', type: 'number', min: 1, max: 512, required: true, half: true },
      { name: 'memory', label: 'Arbeitsspeicher', type: 'number', min: 0.25, step: 0.25, suffix: 'GiB', required: true, half: true },
      {
        name: 'disk', label: isVm() ? 'Disk' : 'Root-Dateisystem', type: 'number', min: Math.max(1, minDisk), suffix: 'GiB', required: true, half: true,
        help: minDisk > 1 ? `Mindestens ${minDisk} GiB (Größe des Images)` : null,
        validate: (v) => (v < minDisk ? `Mindestens ${minDisk} GiB` : null),
      },
      !isVm() ? { name: 'swap', label: 'Swap', type: 'number', min: 0, suffix: 'MiB', required: true, half: true } : null,
    ];
    let form;
    const sync = () => {
      const f = flavors.find((x) => x.cores === Number(st.cores) && gib(x.memory) === Number(st.memory) && x.disk === Number(st.disk));
      st.flavor = f ? f.id : 'custom';
      renderGrid();
      updateSummary();
    };
    const quotaBox = h('div');
    const fits = (f) => !quotaProblems({ cores: f.cores, memory: gib(f.memory), disk: Math.max(f.disk, minDisk) }).length;
    const renderGrid = () => {
      const qi = quotaInfo();
      quotaBox.replaceChildren(...(qi ? [h('div', { class: 'mb-16' }, alertBox('info', qi))] : []));
      grid.replaceChildren(...flavors.map((f) => h('button', {
        type: 'button', class: ['choice', st.flavor === f.id && 'selected', mine && !fits(f) && 'disabled'], disabled: !!mine && !fits(f),
        onclick: () => {
          st.cores = f.cores; st.memory = gib(f.memory); st.disk = Math.max(f.disk, minDisk); st.flavor = f.id;
          form.set('cores', st.cores); form.set('memory', st.memory); form.set('disk', st.disk);
          renderGrid(); updateSummary();
        },
      },
      h('div', { class: 'choice-head' }, h('div', { class: 'choice-icon', style: { fontWeight: '700' } }, f.name), h('div', null, h('div', { class: 'choice-title' }, `${f.cores} vCPU · ${fmtGiB(gib(f.memory))}`), h('div', { class: 'choice-sub' }, `${f.disk} GiB Disk`))),
      (f.disk < minDisk || !fits(f)) ? h('div', { class: 'choice-specs' },
        f.disk < minDisk ? badge(`Disk wird auf ${minDisk} GiB angehoben`, 'warning') : null,
        !fits(f) ? badge('Über dem Limit', mine ? 'danger' : 'warning') : null) : null)),
      h('button', { type: 'button', class: ['choice', st.flavor === 'custom' && 'selected'], onclick: () => { st.flavor = 'custom'; renderGrid(); form.input('cores')?.focus(); } },
        h('div', { class: 'choice-head' }, h('div', { class: 'choice-icon' }, icon('sliders', 16)), h('div', null, h('div', { class: 'choice-title' }, 'Individuell'), h('div', { class: 'choice-sub' }, 'Werte frei wählen')))));
    };
    form = createForm(fields, { cores: st.cores, memory: st.memory, disk: Math.max(st.disk, minDisk), swap: st.swap }, {
      onChange: () => { Object.assign(st, form.getValues({ all: true })); sync(); },
    });
    st.disk = Math.max(st.disk, minDisk);
    const err = h('div');
    mount(panelBody, h('p', { class: 'muted mb-16' }, 'Wählen Sie eine vordefinierte Größe oder passen Sie die Werte individuell an. Alle Werte lassen sich später ändern; Disks können nur vergrößert werden.'), quotaBox, grid, h('div', { class: 'mt-16' }, form.el), err);
    renderGrid();
    return {
      validate: () => {
        err.replaceChildren();
        if (!form.validate()) return false;
        Object.assign(st, form.getValues());
        const over = quotaProblems();
        if (mine && over.length) {
          mount(err, h('div', { class: 'mt-16' }, alertBox('danger', over.join(' · '), 'Das überschreitet die Limits Ihres Mandanten')));
          return false;
        }
        return true;
      },
    };
  }

  /* ======================================================================
     Step 3: network
     ====================================================================== */
  async function stepNetwork() {
    // Host interfaces (bridges, Linux VLANs) with their address, to show the subnet and suggest the gateway
    let ifaces = [];
    const ifaceFor = (choice, tag) => {
      const n = splitNetChoice(choice, mine ? undefined : tag);
      if (!n.tag) return ifaces.find((i) => i.iface === n.bridge) || null;
      const v = linuxVlans(ifaces).find((x) => x.bridge === n.bridge && String(x.tag) === n.tag);
      return v ? ifaces.find((i) => i.iface === v.iface) || null : null;
    };
    const ipv4Net = (cidr) => {
      const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)\/(\d+)$/.exec(cidr || '');
      if (!m) return null;
      const bits = Number(m[5]);
      const ip = ((Number(m[1]) << 24) | (Number(m[2]) << 16) | (Number(m[3]) << 8) | Number(m[4])) >>> 0;
      const net = bits === 0 ? 0 : (ip & (~0 << (32 - bits))) >>> 0;
      return `${[24, 16, 8, 0].map((sh) => (net >>> sh) & 255).join('.')}/${bits}`;
    };
    const bridgeHint = (v) => {
      const b = ifaceFor(v.bridge, v.vlan);
      if (!b || !b.cidr) return null;
      const net = ipv4Net(b.cidr);
      if (!net) return null;
      return h('p', { class: 'small muted' },
        `Netz von ${b.iface}: ${net}${b.gateway ? ` · Gateway ${b.gateway}` : ''}. `,
        v.v4 === 'dhcp' ? 'DHCP setzt einen DHCP-Server in diesem Netz voraus – ohne ihn erhält die Instanz keine IPv4-Adresse. Wählen Sie dann „Statisch“.' : 'Wählen Sie eine freie Adresse aus diesem Netz.');
    };
    let prevV4 = st.v4;
    const ipFields = usesIpConfig() ? [
      { type: 'section', label: 'IPv4' },
      { name: 'v4', label: 'Konfiguration', type: 'segmented', options: [['dhcp', 'DHCP'], ['static', 'Statisch'], ['none', 'Keine']] },
      { type: 'info', showIf: (v) => v.v4 !== 'none', content: bridgeHint },
      { name: 'ip', label: 'IPv4-Adresse (CIDR)', placeholder: '192.168.1.50/24', half: true, required: true, showIf: (v) => v.v4 === 'static', validate: (v) => (isCidr4(v) ? null : 'Format: 192.168.1.50/24') },
      { name: 'gw', label: 'Gateway', placeholder: '192.168.1.1', half: true, optional: true, showIf: (v) => v.v4 === 'static', validate: (v) => (isIp4(v) ? null : 'Ungültige IPv4-Adresse') },
      { type: 'section', label: 'IPv6' },
      { name: 'v6', label: 'Konfiguration', type: 'segmented', options: [['none', 'Keine'], ['auto', 'SLAAC'], ['dhcp', 'DHCPv6'], ['static', 'Statisch']] },
      { name: 'ip6', label: 'IPv6-Adresse (CIDR)', placeholder: '2001:db8::50/64', half: true, required: true, showIf: (v) => v.v6 === 'static', validate: (v) => (isCidr6(v) ? null : 'Format: 2001:db8::50/64') },
      { name: 'gw6', label: 'IPv6-Gateway', half: true, optional: true, showIf: (v) => v.v6 === 'static', validate: (v) => (isIp6(v) ? null : 'Ungültige IPv6-Adresse') },
      { type: 'section', label: 'DNS' },
      { name: 'nameserver', label: 'DNS-Server', optional: true, placeholder: 'vom Host übernehmen', half: true, help: 'Mehrere durch Leerzeichen trennen' },
      { name: 'searchdomain', label: 'Suchdomäne', optional: true, placeholder: 'vom Host übernehmen', half: true },
    ] : [
      { type: 'info', content: h('p', { class: 'small muted' }, st.source === 'template' ? 'Die Vorlage hat kein Cloud-Init-Laufwerk – die IP-Konfiguration erfolgt im Gastsystem.' : 'Die IP-Konfiguration nehmen Sie während der Installation im Gastsystem vor.') },
    ];
    const form = createForm([
      {
        name: 'bridge', label: 'Netzwerk (Bridge / VLAN / VNet)', type: 'select', required: true, options: () => bridgeOptions(st.node, st.bridge), half: true,
        onLoad: (f) => { st.bridge = f.get('bridge'); updateSummary(); },
      },
      // a Linux VLAN already fixes the tag; tenant members only use the networks of their tenant
      { name: 'vlan', label: 'VLAN-Tag', type: 'number', min: 1, max: 4094, optional: true, half: true, showIf: (v) => !mine && !isFixedVlan(v.bridge) },
      { name: 'firewall', type: 'checkbox', label: 'Firewall für diese Netzwerkkarte aktivieren', help: 'Regeln greifen erst, wenn die Firewall auch für die Instanz und im Datacenter aktiv ist.' },
      ...ipFields,
    ], st, {
      onChange: () => {
        Object.assign(st, form.getValues({ all: true }));
        // switching to a static address: suggest the gateway of the bridge / Linux VLAN
        const b = ifaceFor(st.bridge, st.vlan);
        if (st.v4 === 'static' && prevV4 !== 'static' && !st.gw && b && b.gateway && ipv4Net(b.cidr)) {
          st.gw = b.gateway;
          form.set('gw', b.gateway);
        }
        prevV4 = st.v4;
        updateSummary();
      },
    });
    mount(panelBody, form.el);
    if (usesIpConfig()) {
      hostInterfaces(st.node).then((list) => {
        ifaces = list;
        if (ctx.alive) form.refresh();
      });
    }
    return { validate: () => { if (!form.validate()) return false; Object.assign(st, form.getValues()); return true; } };
  }

  /* ======================================================================
     Step 4: access
     ====================================================================== */
  async function stepAccess() {
    const ci = usesCloudInit();
    const ct = !isVm();
    const def = catalogItem();
    const keysField = {
      name: 'sshkeys', label: 'Öffentliche SSH-Schlüssel', type: 'custom', optional: true,
      render: (_f, init) => sshKeysControl(init),
      validate: (v) => { const bad = parseSshKeys(v).find((l) => !validSshKey(l)); return bad ? `Ungültiger Schlüssel: ${bad.slice(0, 40)} …` : null; },
      help: 'Empfohlen: Anmeldung per SSH-Schlüssel statt Passwort.',
    };
    const fields = [
      {
        name: 'name', label: ct ? 'Hostname' : 'Name', required: true, placeholder: ct ? 'z. B. web-01' : 'z. B. app-server-01',
        pattern: NAME_RE, patternMsg: 'Nur Buchstaben, Ziffern und Bindestriche (DNS-Name)',
        help: ct ? 'Wird als Hostname im Container gesetzt.' : (ci ? 'Wird auch als Hostname im Gastsystem gesetzt.' : null),
      },
    ];
    if (ci) {
      fields.push(
        { type: 'section', label: 'Anmeldung' },
        { name: 'user', label: 'Benutzername', optional: true, placeholder: def ? def.user : 'Standard des Images', half: true, onChange: () => { st.userTouched = true; } },
        { name: 'password', label: 'Passwort', type: 'password', optional: true, half: true, placeholder: 'optional', validate: (v) => (v && v.length < 5 ? 'Mindestens 5 Zeichen' : null) },
        keysField,
        { name: 'ciupgrade', type: 'checkbox', label: 'Beim ersten Start alle Paket-Updates installieren', help: 'Dauert je nach Image einige Minuten.' },
      );
    } else if (ct) {
      fields.push(
        { type: 'section', label: 'Anmeldung (root)' },
        { name: 'password', label: 'Root-Passwort', type: 'password', optional: true, placeholder: 'optional bei SSH-Schlüssel', validate: (v) => (v && v.length < 5 ? 'Mindestens 5 Zeichen' : null) },
        keysField,
      );
    } else {
      fields.push({ type: 'info', content: h('p', { class: 'small muted' }, st.source === 'iso' ? 'Benutzer und Passwort legen Sie während der Installation fest.' : 'Die Zugangsdaten entsprechen denen der Vorlage.') });
    }
    const err = h('div');
    const form = createForm(fields, { ...st, user: st.user || '' }, { onChange: () => { Object.assign(st, form.getValues({ all: true })); updateSummary(); } });
    mount(panelBody, err, form.el);
    return {
      validate: () => {
        err.replaceChildren();
        if (!form.validate()) return false;
        const v = form.getValues();
        Object.assign(st, v);
        const needsCreds = ct || (ci && st.source === 'image');
        if (needsCreds && !v.password && !parseSshKeys(v.sshkeys).length) {
          mount(err, h('div', { class: 'mb-16' }, alertBox('warning', 'Bitte ein Passwort oder mindestens einen SSH-Schlüssel angeben – sonst ist keine Anmeldung möglich.')));
          return false;
        }
        if (resources.guests().some((g) => g.name === v.name) && !st._dupOk) {
          st._dupOk = true;
          mount(err, h('div', { class: 'mb-16' }, alertBox('info', `Es gibt bereits eine Instanz mit dem Namen „${v.name}“. Klicken Sie erneut auf „Weiter“, um trotzdem fortzufahren.`)));
          return false;
        }
        return true;
      },
    };
  }

  /* ======================================================================
     Step 5: options
     ====================================================================== */
  async function stepOptions() {
    const inRange = (id, t) => !t || !t.vmid_range || (id >= t.vmid_range[0] && id <= t.vmid_range[1]);
    if (!st.vmid || !inRange(Number(st.vmid), targetTenant())) st.vmid = await nextIdFor(targetTenant());
    const vm = isVm();
    const snippet = snippetVolid();
    const baseIdCheck = vmidValidator(existingIds());
    const tenantPools = async () => (await poolOptions()).map(([id, label]) => {
      const t = tenantOfPool(id);
      return [id, t ? (t.id === id ? `Mandant: ${t.name}` : `Mandant ${t.name}: ${id}`) : label];
    });
    let noStorage = false;
    const storageRequired = !(vm && st.source === 'template');
    const fields = [
      {
        name: 'vmid', label: 'ID', type: 'number', required: true, min: 100, half: true,
        validate: (v) => baseIdCheck(v) || (inRange(v, targetTenant()) ? null : `Erlaubt im Mandanten: ${targetTenant().vmid_range[0]} – ${targetTenant().vmid_range[1]}`),
        help: targetTenant() && targetTenant().vmid_range ? `Bereich des Mandanten: ${targetTenant().vmid_range[0]} – ${targetTenant().vmid_range[1]}` : 'Eindeutige Nummer der Instanz',
      },
      {
        name: 'storage', label: 'Speicher für Disks', type: 'select', half: true,
        required: storageRequired,
        empty: storageRequired ? undefined : 'Wie Vorlage',
        // only storages on which the user may create disks (Datastore.AllocateSpace)
        options: async () => {
          const opts = await storageOptions(st.node, vm ? 'images' : 'rootdir');
          noStorage = !opts.length;
          return opts;
        },
        onLoad: (f) => { st.storage = f.get('storage'); updateSummary(); },
      },
      mine
        ? { name: 'tenantName', label: 'Mandant', type: 'select', options: [[mine.tenant.id, mine.tenant.name]], disabled: true, half: true, help: 'Neue Instanzen gehören automatisch zu Ihrem Mandanten' }
        : {
          name: 'pool', label: tenancy.tenants.length ? 'Projekt / Mandant' : 'Projekt', type: 'select', empty: 'Kein Projekt', options: tenantPools, half: true, optional: true,
          onChange: async (v, f) => {
            st.pool = v;
            const t = tenantOfPool(v);
            if (t && t.vmid_range && !inRange(Number(f.get('vmid')), t)) f.set('vmid', await nextIdFor(t));
            updateSummary();
          },
        },
      {
        type: 'info', showIf: () => noStorage && storageRequired,
        content: alertBox('warning', mine
          ? `Ihrem Mandanten „${mine.tenant.name}“ ist auf ${st.node} kein Speicher für ${vm ? 'VM-Disks' : 'Container'} zugewiesen. Bitte wenden Sie sich an Ihren Administrator.`
          : `Auf ${st.node} gibt es keinen Speicher für ${vm ? 'VM-Disks (Inhaltstyp „Disk-Image“)' : 'Container (Inhaltstyp „Container“)'}, auf dem Sie Disks anlegen dürfen.`,
        'Kein Speicher verfügbar'),
      },
      { name: 'tags', label: 'Tags', optional: true, placeholder: 'z. B. web, produktion', half: true, validate: (v) => (splitTags(v).every((t) => /^[a-z0-9_][a-z0-9_\-+.]*$/i.test(t)) ? null : 'Ungültiges Zeichen in einem Tag') },
      { name: 'description', label: 'Beschreibung / Notizen', type: 'textarea', rows: 2, optional: true },
      { type: 'section', label: 'Verhalten' },
      { name: 'start', type: 'checkbox', label: 'Nach dem Erstellen starten' },
      { name: 'onboot', type: 'checkbox', label: 'Beim Start des Hosts automatisch starten' },
    ];
    if (vm) {
      if (!st.cpu) st.cpu = st.source === 'template' ? '' : defaultCpu();
      const noKvm = await checkKvm();
      fields.push({ type: 'section', label: 'Virtuelle Maschine' });
      if (noKvm) fields.push({ type: 'info', content: alertBox('warning', 'Dieser Host bietet keine Hardware-Virtualisierung (KVM), z. B. weil er selbst virtualisiert ist. Die VM wird per Software emuliert (KVM deaktiviert) und läuft deutlich langsamer.', 'Keine Hardware-Virtualisierung') });
      fields.push({
        name: 'cpu', label: 'CPU-Typ', type: 'select', options: CPU_TYPES, half: true,
        empty: st.source === 'template' ? 'Wie Vorlage' : undefined,
        help: catalogItem() && catalogItem().cpu ? `${catalogItem().name} benötigt mindestens ${catalogItem().cpu}.` : '„host“ bietet maximale Leistung, verhindert aber Live-Migration auf Hosts mit anderer CPU.',
      });
      fields.push({ name: 'agent', type: 'checkbox', label: 'QEMU Guest Agent aktivieren', help: 'Ermöglicht IP-Anzeige, sauberes Herunterfahren und konsistente Backups. Der Agent muss im Gast laufen.' });
      if (st.source === 'image' && needsAgentInstall()) {
        if (snippet) {
          fields.push({ name: 'installAgent', type: 'checkbox', label: 'Guest Agent beim ersten Start automatisch installieren', help: `Per Cloud-Init (${snippet}). Benötigt Internetzugang der VM.`, showIf: (v) => v.agent });
        } else {
          fields.push({ type: 'info', content: h('p', { class: 'small muted' }, 'Hinweis: Dieses Image enthält keinen QEMU Guest Agent. Installieren Sie das Paket „qemu-guest-agent“ im Gast, damit IP-Adressen angezeigt werden.') });
        }
      }
    } else {
      fields.push(
        { type: 'section', label: 'Container' },
        { name: 'unprivileged', type: 'checkbox', label: 'Unprivilegierter Container (empfohlen)', help: 'Erhöhte Sicherheit: root im Container ist kein root auf dem Host. Nicht nachträglich änderbar.' },
        { name: 'nesting', type: 'checkbox', label: 'Nesting aktivieren', help: 'Erforderlich für aktuelle systemd-Versionen und Docker im Container.' },
      );
    }
    const form = createForm(fields, st, { onChange: () => { Object.assign(st, form.getValues({ all: true })); updateSummary(); } });
    mount(panelBody, form.el);
    updateSummary();
    return { validate: () => { if (!form.validate()) return false; Object.assign(st, form.getValues()); return true; } };
  }

  /* ======================================================================
     Step 6: review
     ====================================================================== */
  async function stepReview() {
    const vm = isVm();
    const rows = [
      ['Typ', vm ? 'Virtuelle Maschine (KVM)' : `Container (LXC, ${st.unprivileged ? 'unprivilegiert' : 'privilegiert'})`],
      ['Image', sourceLabel()],
      ['Name', st.name],
      ['ID', String(st.vmid)],
      ['Host', st.node],
      ['Ressourcen', `${st.cores} vCPU · ${fmtGiB(st.memory)} RAM · ${st.disk} GiB Disk${vm ? '' : ` · ${st.swap} MiB Swap`}`],
      ['Speicher', st.storage || 'wie Vorlage'],
      ['Netzwerk', `${netText()}${st.firewall ? ' · Firewall' : ''}`],
    ];
    if (usesIpConfig()) {
      rows.push(['IPv4', st.v4 === 'dhcp' ? 'DHCP' : st.v4 === 'static' ? `${st.ip}${st.gw ? ` · Gateway ${st.gw}` : ''}` : 'keine']);
      rows.push(['IPv6', { none: 'keine', auto: 'SLAAC', dhcp: 'DHCPv6' }[st.v6] || `${st.ip6}${st.gw6 ? ` · Gateway ${st.gw6}` : ''}`]);
    }
    if (usesCloudInit() || !vm) {
      if (vm) rows.push(['Benutzer', st.user || (catalogItem() ? catalogItem().user : 'Standard')]);
      rows.push(['Passwort', st.password ? 'gesetzt' : 'nicht gesetzt']);
      rows.push(['SSH-Schlüssel', `${parseSshKeys(st.sshkeys).length}`]);
    }
    const tt = targetTenant();
    if (tt) rows.push(['Mandant', tt.name]);
    else if (st.pool) rows.push(['Projekt', st.pool]);
    if (st.tags) rows.push(['Tags', h('span', { class: 'tags' }, splitTags(st.tags).map((t) => badge(t)))]);
    rows.push(['Start', st.start ? 'sofort nach dem Erstellen' : 'manuell']);
    const notes = [];
    if (vm && st.source === 'image' && st.image && !st.image.volid) notes.push(`Das Image „${catalogItem().name}“ wird zuerst heruntergeladen (einige hundert MB).`);
    if (!vm && st.ct && st.ct.apl) notes.push('Die Container-Vorlage wird zuerst heruntergeladen.');
    if (vm && st.noKvm) notes.push('Ohne Hardware-Virtualisierung wird die VM per Software emuliert (langsam).');
    const over = quotaProblems();
    const quotaWarn = over.length
      ? alertBox(mine ? 'danger' : 'warning', `${over.join(' · ')}.${mine ? '' : ' Als Administrator dürfen Sie die Limits überschreiten.'}`, 'Über dem Limit des Mandanten')
      : null;
    if (vm && st.cpu) rows.splice(6, 0, ['CPU-Typ', st.cpu]);
    mount(panelBody,
      quotaWarn ? h('div', { class: 'mb-16' }, quotaWarn) : null,
      notes.length ? h('div', { class: 'mb-16' }, alertBox('info', notes.join(' '))) : null,
      kv(rows));
    return { validate: () => !(mine && over.length) };
  }

  /* ======================================================================
     Creation
     ====================================================================== */
  function ipconfig() {
    const o = {};
    if (st.v4 === 'dhcp') o.ip = 'dhcp';
    if (st.v4 === 'static') { o.ip = st.ip; if (st.gw) o.gw = st.gw; }
    if (st.v6 === 'auto' || st.v6 === 'dhcp') o.ip6 = st.v6;
    if (st.v6 === 'static') { o.ip6 = st.ip6; if (st.gw6) o.gw6 = st.gw6; }
    return o;
  }

  function ciParams() {
    const p = {};
    const ipc = buildPropString(ipconfig());
    if (ipc) p.ipconfig0 = ipc;
    if (st.user) p.ciuser = st.user;
    if (st.password) p.cipassword = st.password;
    if (parseSshKeys(st.sshkeys).length) p.sshkeys = encodeSshKeys(st.sshkeys);
    if (st.nameserver) p.nameserver = st.nameserver;
    if (st.searchdomain) p.searchdomain = st.searchdomain;
    p.ciupgrade = st.ciupgrade ? 1 : 0;
    return p;
  }

  function commonParams() {
    const p = {};
    if (st.onboot) p.onboot = 1;
    if (st.pool) p.pool = st.pool;
    if (splitTags(st.tags).length) p.tags = splitTags(st.tags).join(';');
    if (st.description) p.description = st.description;
    return p;
  }

  /** Waits for a task, showing its latest log line as detail. */
  async function follow(upid, setDetail, filter) {
    let seen = 0;
    let stop = false;
    const tail = async () => {
      while (!stop) {
        try {
          const lines = (await api.get(`${taskPath(upid)}/log`, { start: seen, limit: 500 })) || [];
          if (lines.length) {
            seen = lines[lines.length - 1].n;
            const last = [...lines].reverse().map((l) => l.t).find((t) => t && t !== 'no content' && (!filter || filter(t)));
            if (last) setDetail(last.length > 140 ? `${last.slice(0, 140)} …` : last);
          }
        } catch { /* ignore */ }
        await new Promise((r) => setTimeout(r, 1500));
      }
    };
    tail();
    try {
      return await waitTask(upid, { interval: 1500 });
    } catch (e) {
      e.upid = upid;
      throw e;
    } finally {
      stop = true;
    }
  }

  function buildPlan() {
    const plan = [];
    const vm = isVm();
    const node = st.node;
    const vmid = Number(st.vmid);
    const base = () => `/nodes/${enc(st.node)}/${vm ? 'qemu' : 'lxc'}/${vmid}`;
    const net = nicNet();
    const nic = (model) => buildQemuNet({ model, bridge: net.bridge, tag: net.tag, firewall: st.firewall ? 1 : undefined });
    let imageVolid = st.image ? st.image.volid : null;
    let ctTemplate = st.ct ? st.ct.volid : null;

    const resizeTo = async (setDetail, diskKey) => {
      const cfg = await api.get(`${base()}/config`);
      const cur = parseSize(parsePropString(cfg[diskKey], 'file').size) || 0;
      const want = Number(st.disk) * GiB;
      if (want <= cur + 1024 * 1024) { setDetail(`Bereits ${fmtBytes(cur)}`); return; }
      const upid = await api.put(`${base()}/resize`, { disk: diskKey, size: `${st.disk}G` });
      if (typeof upid === 'string' && upid.startsWith('UPID:')) await follow(upid, setDetail);
      setDetail(`${fmtBytes(cur)} → ${st.disk} GiB`);
    };

    if (vm && st.source === 'image') {
      const item = catalogItem();
      if (!imageVolid) {
        plan.push({
          label: `Image „${item.name}“ herunterladen`,
          run: async (setDetail) => {
            const upid = await api.post(`/nodes/${enc(node)}/storage/${enc(st.importStorage)}/download-url`, { content: 'import', filename: item.file, url: item.url });
            await follow(upid, setDetail, (t) => /%|downloaded|MiB|GiB|size/i.test(t));
            imageVolid = `${st.importStorage}:import/${item.file}`;
          },
        });
      }
      plan.push({
        label: 'Virtuelle Maschine erstellen und Image importieren',
        run: async (setDetail) => {
          const p = {
            vmid, name: st.name, memory: memMiB(), cores: Number(st.cores), sockets: 1, cpu: st.cpu || defaultCpu(),
            ostype: (item && item.ostype) || 'l26', scsihw: 'virtio-scsi-single',
            scsi0: `${st.storage}:0,import-from=${imageVolid},discard=on,ssd=1,iothread=1`,
            ide2: `${st.storage}:cloudinit`,
            boot: 'order=scsi0', serial0: 'socket',
            net0: nic('virtio'),
            ...ciParams(), ...commonParams(),
          };
          if (st.agent) p.agent = 'enabled=1';
          if (st.noKvm) p.kvm = 0;
          if (st.agent && st.installAgent && needsAgentInstall() && snippetVolid()) p.cicustom = `vendor=${snippetVolid()}`;
          const upid = await api.post(`/nodes/${enc(node)}/qemu`, p);
          await follow(upid, setDetail, (t) => /%|transferred|import/i.test(t));
        },
      });
      plan.push({ label: `Disk auf ${st.disk} GiB vergrößern`, run: (setDetail) => resizeTo(setDetail, 'scsi0') });
    } else if (vm && st.source === 'template') {
      const tg = resources.guest(st.template, undefined, { node: st.node });
      const info = st.templateInfo;
      plan.push({
        label: 'Vorlage klonen',
        run: async (setDetail) => {
          const p = { newid: vmid, name: st.name, full: 1 };
          if (st.storage) p.storage = st.storage;
          if (st.pool) p.pool = st.pool;
          const upid = await api.post(`/nodes/${enc(tg.node)}/qemu/${tg.vmid}/clone`, p);
          await follow(upid, setDetail, (t) => /%|transferred|drive/i.test(t));
        },
      });
      plan.push({
        label: 'Konfiguration anwenden',
        run: async () => {
          const cfg = await api.get(`${base()}/config`);
          const p = { memory: memMiB(), cores: Number(st.cores), sockets: 1 };
          if (cfg.net0) {
            const n = parseQemuNet(cfg.net0);
            n.bridge = net.bridge; n.tag = net.tag; n.firewall = st.firewall ? 1 : undefined;
            p.net0 = buildQemuNet(n);
          } else {
            p.net0 = nic('virtio');
          }
          if (info.hasCi) Object.assign(p, ciParams());
          const c = commonParams();
          delete c.pool;
          Object.assign(p, c);
          if (st.agent) p.agent = 'enabled=1';
          if (st.cpu) p.cpu = st.cpu;
          if (st.noKvm) p.kvm = 0;
          await api.put(`${base()}/config`, p);
        },
      });
      if (info.diskKey) plan.push({ label: `Disk auf ${st.disk} GiB vergrößern`, run: (setDetail) => resizeTo(setDetail, info.diskKey) });
    } else if (vm) {
      plan.push({
        label: 'Virtuelle Maschine erstellen',
        run: async (setDetail) => {
          const win = String(st.isoOs).startsWith('win');
          const virtio = !win || !!st.virtioIso;
          const bus = virtio ? 'scsi0' : 'sata0';
          const p = {
            vmid, name: st.name, memory: memMiB(), cores: Number(st.cores), sockets: 1, cpu: st.cpu || defaultCpu(),
            ostype: st.isoOs, scsihw: 'virtio-scsi-single',
            [bus]: `${st.storage}:${st.disk},discard=on,ssd=1${bus === 'scsi0' ? ',iothread=1' : ''}`,
            ide2: `${st.iso},media=cdrom`,
            net0: nic(virtio ? 'virtio' : 'e1000e'),
            boot: `order=${bus};ide2;net0`,
            ...commonParams(),
          };
          if (st.agent) p.agent = 'enabled=1';
          if (st.noKvm) p.kvm = 0;
          if (win) {
            Object.assign(p, { machine: 'q35', bios: 'ovmf', efidisk0: `${st.storage}:1,efitype=4m,pre-enrolled-keys=1`, localtime: 1 });
            if (st.isoOs === 'win11') p.tpmstate0 = `${st.storage}:1,version=v2.0`;
            if (st.virtioIso) p.ide0 = `${st.virtioIso},media=cdrom`;
          }
          const upid = await api.post(`/nodes/${enc(node)}/qemu`, p);
          await follow(upid, setDetail);
        },
      });
    } else {
      if (!ctTemplate) {
        plan.push({
          label: 'Container-Vorlage herunterladen',
          run: async (setDetail) => {
            const upid = await api.post(`/nodes/${enc(node)}/aplinfo`, { storage: st.ctStorage, template: st.ct.apl.template });
            await follow(upid, setDetail);
            ctTemplate = `${st.ctStorage}:vztmpl/${st.ct.apl.template}`;
          },
        });
      }
      plan.push({
        label: 'Container erstellen',
        run: async (setDetail) => {
          const eth0 = { name: 'eth0', bridge: net.bridge, tag: net.tag, firewall: st.firewall ? 1 : undefined, ...ipconfig() };
          const p = {
            vmid, hostname: st.name, ostemplate: ctTemplate, memory: memMiB(), swap: Number(st.swap), cores: Number(st.cores),
            rootfs: `${st.storage}:${st.disk}`, net0: buildPropString(eth0), unprivileged: st.unprivileged ? 1 : 0,
            ...commonParams(),
          };
          if (st.nesting) p.features = 'nesting=1';
          if (st.password) p.password = st.password;
          if (parseSshKeys(st.sshkeys).length) p['ssh-public-keys'] = `${parseSshKeys(st.sshkeys).join('\n')}\n`;
          if (st.nameserver) p.nameserver = st.nameserver;
          if (st.searchdomain) p.searchdomain = st.searchdomain;
          const upid = await api.post(`/nodes/${enc(node)}/lxc`, p);
          await follow(upid, setDetail);
        },
      });
    }
    if (st.start) {
      plan.push({
        label: vm ? 'VM starten' : 'Container starten',
        run: async (setDetail) => {
          const upid = await api.post(`${base()}/status/start`);
          await follow(upid, setDetail);
        },
      });
    }
    return plan;
  }

  async function submit() {
    if (current && current.validate && !(await current.validate())) return;
    const plan = buildPlan();
    const vm = isVm();
    const items = plan.map((p) => {
      const stateEl = h('span', { class: 'sp-state' }, h('span', { class: 'small' }, '·'));
      const detail = h('div', { class: 'sp-detail' });
      const el = h('div', { class: 'sp-item' }, stateEl, h('div', { class: 'sp-text' }, h('div', { class: 'strong' }, p.label), detail));
      return { ...p, el, stateEl, detail };
    });
    const resultEl = h('div');
    const progress = card({
      title: `${st.name} wird erstellt`,
      subtitle: `${vm ? 'Virtuelle Maschine' : 'Container'} ${st.vmid} auf ${st.node}`,
      body: h('div', null, h('div', { class: 'steps-progress' }, items.map((i) => i.el)), resultEl),
    });
    mount(ctx.el,
      pageHeader({ title: 'Instanz erstellen', crumbs: [{ label: 'Instanzen', href: '#/instances' }, { label: 'Erstellen' }] }),
      h('div', { style: { maxWidth: '820px' } }, progress));
    window.scrollTo({ top: 0 });

    const instUrl = `#/instance/${enc(st.node)}/${vm ? 'qemu' : 'lxc'}/${st.vmid}`;
    for (const it of items) {
      if (!ctx.alive) return;
      it.el.classList.add('running');
      it.stateEl.replaceChildren(h('span', { class: 'spinner', style: { width: '12px', height: '12px' } }));
      try {
        await it.run((t) => { it.detail.textContent = t; });
        it.el.classList.remove('running');
        it.el.classList.add('done');
        it.stateEl.replaceChildren(icon('check', 13));
      } catch (e) {
        it.el.classList.remove('running');
        it.el.classList.add('error');
        it.stateEl.replaceChildren(icon('x', 13));
        it.detail.textContent = errorText(e);
        refreshClusterTasks();
        resources.refresh().catch(() => {});
        const created = resources.guest(st.vmid, undefined, { node: st.node });
        mount(resultEl, h('div', { class: 'mt-16' }, alertBox('danger', `Schritt „${it.label}“ ist fehlgeschlagen: ${errorText(e)}`, 'Erstellung fehlgeschlagen', [
          e.upid ? btn('Protokoll anzeigen', { size: 'sm', icon: 'list', onClick: () => showTaskLog(e.upid) }) : null,
          created ? btn('Zur Instanz', { size: 'sm', href: instUrl }) : null,
          btn('Neu beginnen', { size: 'sm', onClick: () => window.pveCloud.navigate('/instances/new', true) }),
        ].filter(Boolean))));
        return;
      }
    }
    resources.refresh().catch(() => {});
    refreshClusterTasks();
    const tips = [];
    if (vm && usesCloudInit()) tips.push('Cloud-Init richtet das System beim ersten Start ein – das kann ein bis zwei Minuten dauern.');
    if (vm && st.source === 'iso') tips.push('Öffnen Sie die Konsole, um die Installation durchzuführen.');
    const sshUser = vm ? (st.user || (catalogItem() ? catalogItem().user : '')) : 'root';
    if (st.v4 === 'static' && st.ip && usesIpConfig() && sshUser) tips.push(`Anmeldung: ssh ${sshUser}@${st.ip.split('/')[0]}`);
    mount(resultEl, h('div', { class: 'mt-16' },
      alertBox('success', tips.join(' ') || 'Die Instanz ist bereit.', `${st.name} wurde erfolgreich erstellt`, [
        btn('Zur Instanz', { kind: 'primary', size: 'sm', icon: 'arrowRight', href: instUrl }),
        btn('Konsole', { size: 'sm', icon: 'terminal', href: `${instUrl}/console` }),
        btn('Weitere Instanz erstellen', { size: 'sm', icon: 'plus', onClick: () => window.pveCloud.navigate('/instances/new', true) }),
      ])));
  }

  /* ---------- start ---------- */
  go(0);
}

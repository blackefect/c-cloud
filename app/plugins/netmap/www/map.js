// IP overview: address maps – a small one for the cards, a large one with the last number of every address

import { h } from '/assets/js/ui.js';
import { blocks, inPool, ipText, KINDS } from './model.js';

const COLUMNS = 32;
const SVG = 'http://www.w3.org/2000/svg';
const svg = (tag, attrs) => { const el = document.createElementNS(SVG, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; };

const LEGEND = [['guest', 'Instanzen'], ['infra', 'Hosts, Firewalls, Gateways'], ['other', 'Andere Geräte'], ['conflict', 'Doppelt vergeben'], ['pool', 'DHCP-Bereich'], ['free', 'Frei']];
export const legend = (net) => h('div', { class: 'chart-legend' }, LEGEND.filter(([id]) => !net || id !== 'pool' || net.pools.length).map(([id, label]) => h('span', null, h('span', { class: `swatch nm-${id}` }), label)));

const special = (net, n) => (net.size - net.bits < 2 ? null : n === net.base ? 'Netzadresse' : n === net.base + (1n << BigInt(net.size - net.bits)) - 1n ? 'Broadcast-Adresse' : null);
const classOf = (net, n) => { const e = net.byNumber.get(n); return e ? (e.conflict ? 'conflict' : e.group) : special(net, n) ? 'special' : inPool(net, n) ? 'pool' : 'free'; };

/* One tooltip for all maps */
const tip = h('div', { class: 'chart-tooltip nm-tip hidden', role: 'tooltip' });
const hide = () => tip.classList.add('hidden');
window.addEventListener('hashchange', hide);

function show(net, n, box) {
  const e = net.byNumber.get(n);
  const lines = e ? e.rows.filter((r) => r.kind !== 'gateway' || e.rows.length === 1).map((r) => h('div', { class: 'tt-row' }, r.name || KINDS[r.kind], h('span', { class: 'muted' }, r.detail || (r.name === KINDS[r.kind] ? '' : KINDS[r.kind]))))
    : [h('div', { class: 'muted' }, special(net, n) || (inPool(net, n) ? 'Frei, wird per DHCP vergeben' : 'Frei'))];
  tip.replaceChildren(h('div', { class: 'strong mono' }, ipText(n, net.size)), ...lines, ...(e?.conflict ? [h('div', { class: 'nm-warn' }, 'Doppelt vergeben')] : []));
  if (!tip.isConnected) document.body.append(tip);
  tip.classList.remove('hidden');
  const left = Math.max(8, Math.min(box.left + box.width / 2 - tip.offsetWidth / 2, window.innerWidth - tip.offsetWidth - 8));
  tip.style.left = `${left}px`;
  tip.style.top = `${box.top - tip.offsetHeight - 8 < 8 ? box.bottom + 8 : box.top - tip.offsetHeight - 8}px`;
}

/** Map for a card: 32 addresses per line; `hit` tells which addresses match the search. */
export function miniMap(net, hit) {
  const all = blocks(net);
  const shown = all.slice(0, 2);
  return h('div', { class: 'nm-mini', role: 'img', 'aria-label': `Adressplan: ${net.entries.length} Adressen vergeben` },
    shown.map(({ base, count }) => {
      const lines = Math.ceil(count / COLUMNS);
      const el = svg('svg', { viewBox: `0 0 ${COLUMNS * 10 - 2} ${lines * 10 - 2}` });
      const paths = { free: '', pool: '', special: '' };
      const used = [];
      for (let i = 0; i < count; i++) {
        const [n, x, y] = [base + BigInt(i), (i % COLUMNS) * 10, Math.floor(i / COLUMNS) * 10];
        const kind = classOf(net, n);
        if (kind in paths) paths[kind] += `M${x} ${y}h8v8h-8z`;
        else used.push(svg('rect', { x, y, width: 8, height: 8, class: `nm-${kind}${hit && !hit(net.byNumber.get(n)) ? ' dim' : ''}` }));
      }
      el.append(...Object.entries(paths).filter(([, d]) => d).map(([kind, d]) => svg('path', { d, class: `nm-${kind}` })), ...used);
      el.addEventListener('mousemove', (ev) => {
        const box = el.getBoundingClientRect();
        const cell = box.width / COLUMNS;
        const [x, y] = [Math.floor((ev.clientX - box.left) / cell), Math.floor((ev.clientY - box.top) / cell)];
        const i = y * COLUMNS + x;
        if (x < 0 || x >= COLUMNS || i < 0 || i >= count) return hide();
        const top = box.top + y * cell;
        return show(net, base + BigInt(i), { left: box.left + x * cell, width: cell, top, bottom: top + cell });
      });
      el.addEventListener('mouseleave', hide);
      return [all.length > 1 ? h('div', { class: 'nm-block' }, `${ipText(base, 32)} – ${ipText(base + 255n, 32)}`) : null, el];
    }),
    all.length > shown.length ? h('div', { class: 'nm-block' }, `und ${all.length - shown.length === 1 ? 'ein weiterer Bereich' : `${all.length - shown.length} weitere Bereiche`} mit Adressen`) : null);
}

/** Map of a network with one cell for every address; `pick(ip)` for those without a page. */
export function addressGrid(net, pick) {
  const all = blocks(net);
  const el = h('div', { class: 'nm-grids' }, all.slice(0, 32).map(({ base, count }) => [
    all.length > 1 ? h('div', { class: 'nm-block' }, `${ipText(base, 32)} – ${ipText(base + 255n, 32)}`) : null,
    h('div', { class: 'nm-grid' }, Array.from({ length: count }, (_, i) => {
      const n = base + BigInt(i);
      const [e, kind] = [net.byNumber.get(n), classOf(net, n)];
      const attrs = { class: `nm-cell nm-${kind}`, 'data-n': String(n) };
      const text = String(n & 255n);
      if (e?.href) return h('a', { ...attrs, href: e.href, 'aria-label': `${e.ip} ${e.name}` }, text);
      if (!pick || kind === 'special') return h('span', attrs, text);
      return h('button', { ...attrs, type: 'button', tabindex: e ? null : '-1', 'aria-label': e ? `${e.ip} ${e.name}` : null, onclick: () => pick(ipText(n, 32)) }, text);
    })),
  ]), all.length > 32 ? h('div', { class: 'nm-block' }, `und ${all.length - 32} weitere Bereiche, siehe Tabelle`) : null);
  const over = (ev) => { const cell = ev.target.closest('[data-n]'); if (cell) show(net, BigInt(cell.dataset.n), cell.getBoundingClientRect()); else hide(); };
  el.addEventListener('mouseover', over);
  el.addEventListener('focusin', over);
  el.addEventListener('mouseleave', hide);
  el.addEventListener('focusout', hide);
  return el;
}

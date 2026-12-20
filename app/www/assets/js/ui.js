// DOM helpers and UI components

import { icon } from './icons.js';
import { errorText } from './api.js';
import { copyText, fmtPct, splitTags } from './util.js';

export { icon };

/* ------------------------------------------------------------------------
   Hyperscript
   ------------------------------------------------------------------------ */
const BOOL_PROPS = new Set(['checked', 'disabled', 'selected', 'multiple', 'readOnly', 'required', 'indeterminate', 'hidden', 'autofocus']);

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs !== null && attrs !== undefined && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  let value;
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = Array.isArray(v) ? v.filter(Boolean).join(' ') : v;
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'value') value = v;
      else if (BOOL_PROPS.has(k)) el[k] = !!v;
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  append(el, children);
  if (value !== undefined) el.value = value;
  return el;
}

export function append(el, children) {
  for (const c of [children].flat(Infinity)) {
    if (c === null || c === undefined || c === false || c === true) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function mount(el, ...children) {
  el.replaceChildren();
  append(el, children);
  return el;
}

/* ------------------------------------------------------------------------
   Buttons
   ------------------------------------------------------------------------ */
export function btn(label, opts = {}) {
  const { kind, icon: ic, onClick, disabled, title, size, type = 'button', href, iconOnly, className, caret, target } = opts;
  const isIconOnly = iconOnly || (!label && ic);
  const el = h(href ? 'a' : 'button', {
    class: ['btn', kind && `btn-${kind}`, size && `btn-${size}`, isIconOnly && 'btn-icon', className, href && disabled && 'disabled'],
    type: href ? null : type,
    href,
    target,
    rel: target === '_blank' ? 'noopener' : null,
    title: title || (isIconOnly ? label : null),
    'aria-label': isIconOnly ? label : null,
    disabled: !href && disabled,
  },
  ic ? icon(ic, size === 'sm' || size === 'xs' ? 14 : 16) : null,
  isIconOnly ? null : label,
  caret ? icon('chevronDown', 14, 'caret') : null);
  if (onClick) {
    el.addEventListener('click', async (ev) => {
      if (el.classList.contains('busy')) return;
      const r = onClick(ev, el);
      if (r && typeof r.then === 'function') {
        el.classList.add('busy');
        try { await r; } catch (e) { toastError(e); } finally { el.classList.remove('busy'); }
      }
    });
  }
  return el;
}

/* ------------------------------------------------------------------------
   Status & badges
   ------------------------------------------------------------------------ */
export function statusEl(label, kind, pulse) {
  return h('span', { class: ['status', kind, pulse && 'pulse'] }, label);
}

const LOCKS = {
  backup: 'Backup läuft', clone: 'Wird geklont', create: 'Wird erstellt', migrate: 'Migration', rollback: 'Rollback',
  snapshot: 'Snapshot', 'snapshot-delete': 'Snapshot wird gelöscht', suspended: 'Ruhezustand', suspending: 'Geht in Ruhezustand',
  disk: 'Disk-Operation', mounted: 'Gemountet', destroyed: 'Wird gelöscht', copy: 'Kopiervorgang', fstrim: 'fstrim',
};

export function guestStatus(g) {
  if (g.template) return statusEl('Vorlage', 'info');
  if (g.lock) return statusEl(LOCKS[g.lock] || `Gesperrt (${g.lock})`, 'warn', true);
  switch (g.status) {
    case 'running':
      if (g.qmpstatus === 'paused') return statusEl('Pausiert', 'warn');
      return statusEl('Läuft', 'ok');
    case 'stopped': return statusEl('Gestoppt', '');
    case 'paused': return statusEl('Pausiert', 'warn');
    case 'suspended': return statusEl('Angehalten', 'warn');
    default: return statusEl(g.status ? `Unbekannt (${g.status})` : 'Unbekannt', 'err');
  }
}

export function nodeStatus(n) {
  return n.status === 'online' ? statusEl('Online', 'ok') : statusEl(n.status === 'offline' ? 'Offline' : (n.status || 'Unbekannt'), 'err');
}

export function badge(text, kind) {
  return h('span', { class: ['badge', kind] }, text);
}

export function tagBadges(tags) {
  const list = splitTags(tags);
  if (!list.length) return null;
  return h('span', { class: 'tags' }, list.map((t) => badge(t)));
}

export function meter({ frac, label, text, size, title }) {
  const f = Math.max(0, Math.min(1, Number(frac) || 0));
  return h('div', { class: ['meter', size], title },
    (label || text !== undefined) ? h('div', { class: 'meter-top' }, h('span', null, label || ''), h('b', null, text ?? fmtPct(f, 0))) : null,
    h('div', { class: 'meter-track', role: 'meter', 'aria-valuenow': Math.round(f * 100), 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-label': label || 'Auslastung' },
      h('div', { class: ['meter-fill', f >= 0.9 ? 'crit' : f >= 0.75 ? 'warn' : null], style: { width: `${(f * 100).toFixed(1)}%` } })));
}

/* ------------------------------------------------------------------------
   Layout blocks
   ------------------------------------------------------------------------ */
export function card({ title, subtitle, actions, body, flush, footer, className, id } = {}) {
  return h('section', { class: ['card', className], id },
    (title || actions) ? h('div', { class: 'card-header' },
      h('div', { style: { minWidth: 0 } }, title ? h('div', { class: 'card-title' }, title) : null, subtitle ? h('div', { class: 'card-subtitle' }, subtitle) : null),
      actions ? h('div', { class: 'card-actions' }, actions) : null) : null,
    body !== undefined ? h('div', { class: ['card-body', flush && 'flush'] }, body) : null,
    footer ? h('div', { class: 'card-footer' }, footer) : null);
}

export function pageHeader({ title, subtitle, crumbs, actions, icon: ic, status }) {
  return h('div', { class: 'page-header' },
    h('div', { class: 'page-header-main' },
      crumbs && crumbs.length ? h('nav', { class: 'crumbs', 'aria-label': 'Brotkrümel' },
        crumbs.map((c, i) => {
          const [label, href] = Array.isArray(c) ? c : [c.label, c.href];
          return [
          i > 0 ? icon('chevronRight', 12) : null,
          href ? h('a', { href }, label) : h('span', null, label),
          ];
        })) : null,
      h('h1', { class: 'page-title' }, ic ? h('span', { class: 'page-title-icon' }, icon(ic, 20)) : null, title, status || null),
      subtitle ? h('div', { class: 'page-subtitle' }, subtitle) : null),
    actions ? h('div', { class: 'page-actions' }, actions) : null);
}

export function tabsNav(items, active, onSelect) {
  return h('nav', { class: 'tabs', role: 'tablist' }, items.filter(Boolean).map((it) => {
    const attrs = { class: ['tab', it.id === active && 'active'], role: 'tab', 'aria-selected': it.id === active ? 'true' : 'false' };
    const content = [it.icon ? icon(it.icon, 15) : null, it.label, it.badge !== undefined && it.badge !== null ? badge(String(it.badge)) : null];
    if (it.href) return h('a', { ...attrs, href: it.href }, content);
    return h('button', { ...attrs, type: 'button', onclick: () => onSelect && onSelect(it.id) }, content);
  }));
}

export function segmented(options, value, onChange, { size } = {}) {
  const wrap = h('div', { class: ['seg', size === 'sm' && 'seg-sm'], role: 'radiogroup' });
  const render = (val) => {
    wrap.replaceChildren(...options.map(([v, label]) => h('button', {
      type: 'button', class: v === val ? 'active' : null, role: 'radio', 'aria-checked': v === val ? 'true' : 'false',
      onclick: () => { render(v); onChange(v); },
    }, label)));
  };
  render(value);
  wrap.setValue = render;
  return wrap;
}

export function emptyState({ icon: ic = 'info', title, text, action }) {
  return h('div', { class: 'empty' },
    h('div', { class: 'empty-icon' }, icon(ic, 24)),
    title ? h('div', { class: 'empty-title' }, title) : null,
    text ? h('div', { class: 'empty-text' }, text) : null,
    action || null);
}

export function loading(text = 'Wird geladen …') {
  return h('div', { class: 'loading' }, h('span', { class: 'spinner' }), text);
}

export function alertBox(kind, body, title, actions) {
  const ic = { danger: 'errorCircle', warning: 'alert', success: 'checkCircle' }[kind] || 'info';
  return h('div', { class: ['alert', kind], role: kind === 'danger' ? 'alert' : null },
    icon(ic, 18),
    h('div', { class: 'alert-body' },
      title ? h('div', { class: 'alert-title' }, title) : null,
      typeof body === 'string' ? h('div', { style: { whiteSpace: 'pre-line' } }, body) : body,
      actions ? h('div', { class: 'alert-actions' }, actions) : null));
}

export function errorBox(err, retry) {
  return alertBox('danger', errorText(err), 'Fehler beim Laden', retry ? [btn('Erneut versuchen', { size: 'sm', icon: 'refresh', onClick: retry })] : null);
}

export function kv(pairs) {
  const dl = h('dl', { class: 'kv' });
  for (const p of pairs) {
    if (!p) continue;
    const [label, value] = p;
    dl.append(h('dt', null, label), h('dd', null, value === undefined || value === null || value === '' ? '–' : value));
  }
  return dl;
}

export function stat({ label, value, unit, sub, icon: ic, accent, href }) {
  return h(href ? 'a' : 'div', { class: 'stat', href, style: accent ? { '--accent': accent } : null },
    h('div', { class: 'stat-label' }, ic ? icon(ic, 15) : null, label),
    h('div', { class: 'stat-value' }, value, unit ? h('small', null, unit) : null),
    sub ? h('div', { class: 'stat-sub' }, sub) : null);
}

export function copyBtn(text, label = 'Kopieren') {
  return btn(label, {
    iconOnly: true, icon: 'copy', size: 'xs', kind: 'ghost',
    onClick: async () => { await copyText(typeof text === 'function' ? text() : text); toast({ kind: 'success', title: 'In die Zwischenablage kopiert', timeout: 1800 }); },
  });
}

export function copyInline(text, display) {
  return h('span', { class: 'copy-inline' }, h('span', { class: 'mono', title: String(text) }, display ?? text), copyBtn(text));
}

export function checkbox(label, checked, onChange, { disabled, help } = {}) {
  const input = h('input', { type: 'checkbox', checked, disabled });
  if (onChange) input.addEventListener('change', () => onChange(input.checked));
  const el = h('div', null, h('label', { class: 'check' }, input, h('span', null, label)), help ? h('div', { class: 'check-help' }, help) : null);
  el.input = input;
  return el;
}

export function switchToggle(checked, onChange, { disabled, label, title } = {}) {
  const input = h('input', { type: 'checkbox', checked, disabled, 'aria-label': label || title || 'Umschalten' });
  if (onChange) {
    input.addEventListener('change', async () => {
      const prev = !input.checked;
      input.disabled = true;
      try {
        await onChange(input.checked);
      } catch (e) {
        input.checked = prev;
        toastError(e);
      } finally {
        input.disabled = !!disabled;
      }
    });
  }
  const el = h('label', { class: 'switch', title }, input, label ? h('span', null, label) : null);
  el.input = input;
  return el;
}

/* ------------------------------------------------------------------------
   Toasts
   ------------------------------------------------------------------------ */
let toastWrap = null;

export function toast({ kind = 'info', title, text, timeout, actions }) {
  if (!toastWrap || !toastWrap.isConnected) {
    toastWrap = h('div', { class: 'toasts', 'aria-live': 'polite' });
    document.body.append(toastWrap);
  }
  const ic = { success: 'checkCircle', error: 'errorCircle', warning: 'alert' }[kind] || 'info';
  let timer = null;
  const dismiss = () => {
    clearTimeout(timer);
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 180);
  };
  const el = h('div', { class: ['toast', kind], role: kind === 'error' ? 'alert' : 'status' },
    icon(ic, 18),
    h('div', { class: 'toast-main' },
      h('div', { class: 'toast-title' }, title),
      text ? h('div', { class: 'toast-text' }, text) : null,
      actions ? h('div', { class: 'toast-actions' }, actions) : null),
    h('button', { class: 'toast-close', type: 'button', 'aria-label': 'Schließen', onclick: dismiss }, icon('x', 14)));
  toastWrap.append(el);
  while (toastWrap.children.length > 5) toastWrap.firstChild.remove();
  const ms = timeout ?? (kind === 'error' ? 10000 : 4500);
  if (ms > 0) timer = setTimeout(dismiss, ms);
  el.addEventListener('mouseenter', () => clearTimeout(timer));
  el.addEventListener('mouseleave', () => { if (ms > 0) timer = setTimeout(dismiss, 2500); });
  return { el, dismiss };
}

export function toastError(e, title = 'Fehler') {
  if (!e || e.cancelled) return;
  console.error(e);
  toast({ kind: 'error', title, text: errorText(e) });
}

export function toastOk(title, text) {
  toast({ kind: 'success', title, text });
}

/* ------------------------------------------------------------------------
   Floating: menus & popovers
   ------------------------------------------------------------------------ */
let floatEl = null;
let floatAnchor = null;

export function closeFloating() {
  if (floatEl) floatEl.remove();
  floatEl = null;
  floatAnchor = null;
  document.removeEventListener('mousedown', onOutside, true);
  document.removeEventListener('keydown', onFloatKey, true);
  window.removeEventListener('resize', closeFloating);
}

function onOutside(e) {
  if (!floatEl) return;
  if (floatEl.contains(e.target)) return;
  if (floatAnchor && floatAnchor.contains(e.target)) return; // anchor click toggles
  closeFloating();
}

function onFloatKey(e) {
  if (!floatEl) return;
  if (e.key === 'Escape') { e.stopPropagation(); const a = floatAnchor; closeFloating(); a?.focus?.(); return; }
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const items = [...floatEl.querySelectorAll('.menu-item:not([disabled])')];
    if (!items.length) return;
    e.preventDefault();
    const idx = items.indexOf(document.activeElement);
    const next = e.key === 'ArrowDown' ? (idx + 1) % items.length : (idx - 1 + items.length) % items.length;
    items[next].focus();
  }
}

function placeFloating(anchor, el, align) {
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth;
  const hgt = el.offsetHeight;
  let left = align === 'left' ? r.left : r.right - w;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  let top = r.bottom + 4;
  if (top + hgt > window.innerHeight - 8) top = Math.max(8, r.top - hgt - 4);
  el.style.left = `${left}px`;
  el.style.top = `${top}px`;
}

export function showFloating(anchor, el, { align = 'right' } = {}) {
  if (floatEl && floatAnchor === anchor) { closeFloating(); return null; }
  closeFloating();
  document.body.append(el);
  placeFloating(anchor, el, align);
  floatEl = el;
  floatAnchor = anchor;
  document.addEventListener('mousedown', onOutside, true);
  document.addEventListener('keydown', onFloatKey, true);
  window.addEventListener('resize', closeFloating);
  return el;
}

export function showMenu(anchor, items, opts = {}) {
  const menu = h('div', { class: 'menu', role: 'menu' });
  for (const it of items) {
    if (!it) continue;
    if (it === 'sep') { menu.append(h('div', { class: 'menu-sep' })); continue; }
    if (it.header) { menu.append(h('div', { class: 'menu-header' }, it.header)); continue; }
    if (it.node) { menu.append(it.node); continue; }
    const item = h(it.href ? 'a' : 'button', {
      class: ['menu-item', it.danger && 'danger'], role: 'menuitem', href: it.href, target: it.target,
      rel: it.target === '_blank' ? 'noopener' : null, disabled: it.disabled, type: it.href ? null : 'button', title: it.title,
    }, it.icon ? icon(it.icon, 15) : null, it.label, it.hint ? h('span', { class: 'hint' }, it.hint) : null);
    item.addEventListener('click', (e) => {
      closeFloating();
      if (it.onClick) {
        const r = it.onClick(e);
        if (r && typeof r.catch === 'function') r.catch(toastError);
      }
    });
    menu.append(item);
  }
  const shown = showFloating(anchor, menu, opts);
  if (shown) {
    const first = menu.querySelector('.menu-item:not([disabled])');
    if (first && opts.focus !== false) first.focus({ preventScroll: true });
  }
  return shown;
}

export function showContextMenu(x, y, items) {
  const anchor = { getBoundingClientRect: () => ({ left: x, right: x + 1, top: y, bottom: y + 1 }) };
  return showMenu(anchor, items, { align: 'left' });
}

export function menuButton(label, items, opts = {}) {
  const b = btn(label, { ...opts, caret: opts.caret !== false && !opts.iconOnly });
  b.setAttribute('aria-haspopup', 'menu');
  b.addEventListener('click', (e) => {
    e.stopPropagation();
    showMenu(b, typeof items === 'function' ? items() : items, { align: opts.align || 'right' });
  });
  return b;
}

/* ------------------------------------------------------------------------
   Modals
   ------------------------------------------------------------------------ */
const modalStack = [];

export function closeAllModals() {
  [...modalStack].reverse().forEach((m) => m.close());
}

export function openModal({ title, body, buttons = [], size, onClose, dismissable = true, flush, icon: ic }) {
  const prevFocus = document.activeElement;
  const footerEl = h('div', { class: 'modal-footer' });
  const bodyEl = h('div', { class: ['modal-body', flush && 'flush'] }, body);
  let busy = false;
  let closed = false;
  let api;
  const close = (result) => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
    const idx = modalStack.indexOf(api);
    if (idx >= 0) modalStack.splice(idx, 1);
    if (onClose) onClose(result);
    if (prevFocus && prevFocus.isConnected && prevFocus.focus) prevFocus.focus({ preventScroll: true });
  };
  const closeBtn = h('button', { class: 'btn btn-ghost btn-sm btn-icon', type: 'button', 'aria-label': 'Schließen', onclick: () => { if (!busy) close(); } }, icon('x', 16));
  const titleEl = h('div', { class: 'modal-title' }, ic ? icon(ic, 18) : null, h('span', { class: 'ellipsis' }, title));
  const dialog = h('div', { class: ['modal', size], role: 'dialog', 'aria-modal': 'true', 'aria-label': typeof title === 'string' ? title : null },
    h('div', { class: 'modal-header' }, titleEl, closeBtn), bodyEl, footerEl);
  const backdrop = h('div', { class: 'modal-backdrop' }, dialog);
  backdrop.addEventListener('mousedown', (e) => { if (e.target === backdrop && dismissable && !busy) close(); });
  function onKey(e) {
    if (e.key === 'Escape' && modalStack[modalStack.length - 1] === api && dismissable && !busy && !floatEl) {
      e.stopPropagation();
      close();
    }
  }
  const setButtons = (btns) => {
    footerEl.replaceChildren();
    append(footerEl, btns);
    footerEl.classList.toggle('hidden', !footerEl.childNodes.length);
  };
  setButtons(buttons);
  document.addEventListener('keydown', onKey);
  document.body.append(backdrop);
  api = {
    el: dialog, body: bodyEl, footer: footerEl, close, setButtons,
    setBusy(b) { busy = b; closeBtn.disabled = b; },
    setTitle(t) { titleEl.lastChild.textContent = t; },
    get closed() { return closed; },
  };
  modalStack.push(api);
  requestAnimationFrame(() => {
    const f = dialog.querySelector('.modal-body input:not([type=hidden]):not([type=checkbox]):not([disabled]):not([readonly]), .modal-body select:not([disabled]), .modal-body textarea:not([disabled])')
      || dialog.querySelector('.modal-footer .btn-primary') || closeBtn;
    f.focus({ preventScroll: true });
  });
  return api;
}

export function confirmDialog({ title, message, confirmText = 'Bestätigen', danger = false, typeToConfirm, details, cancelText = 'Abbrechen', checks }) {
  return new Promise((resolve) => {
    let input = null;
    const checkEls = (checks || []).map((c) => checkbox(c.label, !!c.checked, null, { help: c.help }));
    const confirmBtn = btn(confirmText, { kind: danger ? 'danger' : 'primary', onClick: () => m.close(true) });
    const body = h('div', { class: 'flex-col gap-12' },
      typeof message === 'string' ? h('div', { style: { whiteSpace: 'pre-line' } }, message) : message,
      details || null,
      checkEls.length ? h('div', { class: 'flex-col' }, checkEls) : null,
      typeToConfirm ? h('div', { class: 'field' },
        h('label', { class: 'field-label' }, 'Zur Bestätigung ', h('code', null, typeToConfirm), ' eingeben'),
        input = h('input', { class: 'input', autocomplete: 'off', spellcheck: 'false' })) : null);
    if (input) {
      confirmBtn.disabled = true;
      input.addEventListener('input', () => { confirmBtn.disabled = input.value.trim() !== String(typeToConfirm); });
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !confirmBtn.disabled) m.close(true); });
    }
    const m = openModal({
      title, body, size: 'sm', icon: danger ? 'alert' : null,
      buttons: [btn(cancelText, { onClick: () => m.close(false) }), confirmBtn],
      onClose: (r) => {
        if (r !== true) return resolve(false);
        if (checks && checks.length) {
          const out = {};
          checks.forEach((c, i) => { out[c.name] = checkEls[i].input.checked; });
          return resolve(out);
        }
        return resolve(true);
      },
    });
  });
}

export function infoDialog({ title, body, size, icon: ic, closeText = 'Schließen' }) {
  return new Promise((resolve) => {
    const m = openModal({ title, body, size, icon: ic, buttons: [btn(closeText, { kind: 'primary', onClick: () => m.close() })], onClose: () => resolve() });
  });
}

/* ------------------------------------------------------------------------
   Forms
   ------------------------------------------------------------------------ */
function normOptions(opts) {
  return (opts || []).map((o) => {
    if (Array.isArray(o)) return { value: String(o[0]), label: o[1] ?? String(o[0]), disabled: o[2] };
    if (typeof o === 'object') return { value: String(o.value), label: o.label ?? String(o.value), disabled: o.disabled };
    return { value: String(o), label: String(o) };
  });
}

export function createForm(fields, initial = {}, { onChange } = {}) {
  const entries = [];
  const el = h('div', { class: 'form' });
  const api = {};

  const refresh = () => {
    const values = api.getValues({ all: true });
    for (const e of entries) {
      if (e.f.showIf) e.wrap.classList.toggle('hidden', !e.f.showIf(values));
      if (e.f.type === 'info' && typeof e.f.content === 'function') e.body.replaceChildren(...[e.f.content(values)].flat().filter(Boolean).map((x) => (x instanceof Node ? x : document.createTextNode(String(x)))));
      if (e.f.disabledIf && e.input) e.input.disabled = !!e.f.disabledIf(values);
    }
  };
  const changed = (name) => {
    refresh();
    const e = entries.find((x) => x.f.name === name);
    if (e && e.f.onChange) e.f.onChange(e.get(), api);
    if (onChange) onChange(name, api);
  };

  fields.forEach((f, idx) => {
    if (!f) return;
    const name = f.name || `__f${idx}`;
    f.name = name;
    const init = initial[name] !== undefined ? initial[name] : f.value;
    const entry = { f, wrap: null, input: null, errEl: h('div', { class: 'field-error hidden' }), get: () => undefined, set: () => {} };

    if (f.type === 'section') {
      entry.wrap = h('div', { class: 'form-section' }, f.label);
      entries.push(entry);
      el.append(entry.wrap);
      return;
    }
    if (f.type === 'info') {
      entry.body = h('div', null, typeof f.content === 'function' ? null : f.content);
      entry.wrap = h('div', { class: 'form-info' }, entry.body);
      entries.push(entry);
      el.append(entry.wrap);
      return;
    }
    if (f.type === 'hidden') {
      let v = init;
      entry.get = () => v;
      entry.set = (x) => { v = x; };
      entry.wrap = h('div', { class: 'hidden' });
      entries.push(entry);
      return;
    }

    let control;
    const id = `f-${name}-${Math.random().toString(36).slice(2, 7)}`;
    switch (f.type) {
      case 'checkbox':
      case 'switch': {
        const input = h('input', { type: 'checkbox', id, checked: !!(init === true || init === 1 || init === '1'), disabled: f.disabled });
        input.addEventListener('change', () => changed(name));
        control = h('label', { class: f.type === 'switch' ? 'switch' : 'check' }, input, h('span', null, f.label));
        entry.input = input;
        entry.get = () => input.checked;
        entry.set = (v) => { input.checked = !!(v === true || v === 1 || v === '1'); };
        break;
      }
      case 'select': {
        const select = h('select', { class: 'input', id, disabled: f.disabled });
        let current = init === undefined || init === null ? '' : String(init);
        const fill = (opts) => {
          const list = normOptions(opts);
          select.replaceChildren(
            ...(f.empty !== undefined ? [h('option', { value: '' }, f.empty)] : []),
            ...list.map((o) => h('option', { value: o.value, disabled: o.disabled }, o.label)),
          );
          if (current !== '' && !list.some((o) => o.value === current) && f.keepUnknown !== false) {
            select.append(h('option', { value: current }, current));
          }
          if (current === '' && f.empty === undefined && list.length) current = list[0].value;
          select.value = current;
        };
        if (typeof f.options === 'function') {
          select.append(h('option', { value: current }, 'Wird geladen …'));
          select.disabled = true;
          Promise.resolve(f.options()).then((opts) => { fill(opts); select.disabled = !!f.disabled; refresh(); if (f.onLoad) f.onLoad(api); })
            .catch((e) => { select.replaceChildren(h('option', { value: '' }, `Fehler: ${e.message}`)); });
        } else {
          fill(f.options);
        }
        select.addEventListener('change', () => { current = select.value; changed(name); });
        control = select;
        entry.input = select;
        entry.get = () => select.value;
        entry.set = (v) => { current = v === undefined || v === null ? '' : String(v); select.value = current; };
        entry.setOptions = (opts) => fill(opts);
        break;
      }
      case 'multiselect': {
        const box = h('div', { class: 'picker-list', style: { maxHeight: f.height || '200px' } });
        let selected = new Set((Array.isArray(init) ? init : String(init || '').split(/[,;\s]+/)).filter(Boolean).map(String));
        const fill = (opts) => {
          box.replaceChildren(...normOptions(opts).map((o) => {
            const cb = h('input', { type: 'checkbox', checked: selected.has(o.value) });
            cb.addEventListener('change', () => { if (cb.checked) selected.add(o.value); else selected.delete(o.value); changed(name); });
            return h('label', { class: 'check', style: { padding: '7px 12px', display: 'flex', borderBottom: '1px solid var(--border)' } }, cb, h('span', null, o.label));
          }));
          if (!box.childNodes.length) box.append(h('div', { class: 'muted small', style: { padding: '10px 12px' } }, f.emptyText || 'Keine Einträge'));
        };
        if (typeof f.options === 'function') {
          box.append(loading());
          Promise.resolve(f.options()).then(fill).catch((e) => box.replaceChildren(h('div', { class: 'text-danger small', style: { padding: '10px' } }, e.message)));
        } else fill(f.options);
        control = box;
        entry.get = () => [...selected];
        entry.set = (v) => { selected = new Set((v || []).map(String)); };
        break;
      }
      case 'segmented': {
        let val = init ?? normOptions(f.options)[0]?.value;
        const seg = segmented(normOptions(f.options).map((o) => [o.value, o.label]), String(val), (v) => { val = v; changed(name); });
        control = seg;
        entry.get = () => val;
        entry.set = (v) => { val = String(v); seg.setValue(val); };
        break;
      }
      case 'textarea': {
        const ta = h('textarea', { class: ['input', f.mono && 'mono'], id, rows: f.rows || 4, placeholder: f.placeholder, disabled: f.disabled, readOnly: f.readonly, spellcheck: f.mono ? 'false' : null });
        ta.value = init ?? '';
        ta.addEventListener('input', () => changed(name));
        control = ta;
        entry.input = ta;
        entry.get = () => (f.noTrim ? ta.value : ta.value.trim());
        entry.set = (v) => { ta.value = v ?? ''; };
        break;
      }
      case 'custom': {
        const c = f.render(api, init);
        control = c.el;
        entry.get = c.get;
        entry.set = c.set || (() => {});
        entry.input = c.input || null;
        if (c.input) c.input.addEventListener('input', () => changed(name));
        break;
      }
      default: {
        const type = f.type === 'number' ? 'number' : f.type === 'password' ? 'password' : f.type === 'email' ? 'email' : 'text';
        const input = h('input', {
          class: 'input', id, type, placeholder: f.placeholder, disabled: f.disabled, readOnly: f.readonly,
          min: f.min, max: f.max, step: f.step, autocomplete: f.autocomplete || (type === 'password' ? 'new-password' : 'off'),
          spellcheck: 'false', inputmode: f.inputmode,
        });
        input.value = init === undefined || init === null ? '' : String(init);
        input.addEventListener('input', () => changed(name));
        entry.input = input;
        entry.get = () => {
          const v = f.noTrim || type === 'password' ? input.value : input.value.trim();
          if (type === 'number') return v === '' ? undefined : Number(v);
          return v;
        };
        entry.set = (v) => { input.value = v === undefined || v === null ? '' : String(v); };
        const parts = [];
        if (f.prefix) parts.push(h('span', { class: 'addon' }, f.prefix));
        parts.push(input);
        if (type === 'password' && f.reveal !== false) {
          const eye = h('button', { class: 'btn btn-icon', type: 'button', title: 'Anzeigen', tabindex: '-1' }, icon('eye', 16));
          eye.addEventListener('click', () => {
            input.type = input.type === 'password' ? 'text' : 'password';
            eye.replaceChildren(icon(input.type === 'password' ? 'eye' : 'eyeOff', 16));
          });
          parts.push(eye);
        }
        if (f.suffix) parts.push(h('span', { class: 'addon' }, f.suffix));
        if (f.button) parts.push(f.button(api));
        control = parts.length > 1 ? h('div', { class: 'input-group' }, parts) : input;
      }
    }

    const isCheck = f.type === 'checkbox' || f.type === 'switch';
    entry.wrap = h('div', { class: ['field', f.half && 'half', f.className] },
      !isCheck && f.label ? h('label', { class: 'field-label', for: id },
        f.label, f.required ? h('span', { class: 'req', 'aria-hidden': 'true' }, '*') : null,
        f.optional ? h('span', { class: 'opt' }, '(optional)') : null) : null,
      control,
      f.help ? h('div', { class: ['field-help', isCheck && 'check-help'] }, f.help) : null,
      entry.errEl);
    entries.push(entry);
    el.append(entry.wrap);
  });

  const visible = (e) => !e.wrap || !e.wrap.classList.contains('hidden') || e.f.type === 'hidden';
  const isValueField = (e) => !['section', 'info'].includes(e.f.type);

  api.el = el;
  api.getValues = ({ all = false } = {}) => {
    const out = {};
    for (const e of entries) {
      if (!isValueField(e)) continue;
      if (!all && !visible(e)) continue;
      out[e.f.name] = e.get();
    }
    return out;
  };
  api.get = (name) => entries.find((e) => e.f.name === name)?.get();
  api.set = (name, v) => { const e = entries.find((x) => x.f.name === name); if (e) { e.set(v); refresh(); } };
  api.setOptions = (name, opts) => { const e = entries.find((x) => x.f.name === name); if (e && e.setOptions) e.setOptions(opts); };
  api.input = (name) => entries.find((e) => e.f.name === name)?.input;
  api.refresh = refresh;
  api.setErrors = (errs) => {
    let mapped = false;
    for (const [k, v] of Object.entries(errs || {})) {
      const e = entries.find((x) => x.f.name === k);
      if (e && visible(e)) {
        e.errEl.textContent = String(v).trim();
        e.errEl.classList.remove('hidden');
        if (e.input) e.input.classList.add('invalid');
        mapped = true;
      }
    }
    return mapped;
  };
  api.clearErrors = () => {
    for (const e of entries) {
      e.errEl.classList.add('hidden');
      if (e.input) e.input.classList.remove('invalid');
    }
  };
  api.validate = () => {
    api.clearErrors();
    const values = api.getValues();
    const errors = {};
    for (const e of entries) {
      if (!isValueField(e) || !visible(e) || e.f.type === 'hidden') continue;
      const f = e.f;
      const v = values[f.name];
      const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
      if (f.required && empty && f.type !== 'checkbox' && f.type !== 'switch') { errors[f.name] = 'Pflichtfeld'; continue; }
      if (empty) continue;
      if (f.type === 'number') {
        if (Number.isNaN(v)) { errors[f.name] = 'Ungültige Zahl'; continue; }
        if (f.min !== undefined && v < f.min) { errors[f.name] = `Minimum: ${f.min}`; continue; }
        if (f.max !== undefined && v > f.max) { errors[f.name] = `Maximum: ${f.max}`; continue; }
      }
      if (f.pattern && typeof v === 'string' && !f.pattern.test(v)) { errors[f.name] = f.patternMsg || 'Ungültiges Format'; continue; }
      if (f.validate) {
        const msg = f.validate(v, values);
        if (msg) errors[f.name] = msg;
      }
    }
    if (Object.keys(errors).length) {
      api.setErrors(errors);
      const first = entries.find((e) => errors[e.f.name] && e.input);
      if (first) first.input.focus();
      return false;
    }
    return true;
  };
  refresh();
  return api;
}

export function formDialog({ title, fields, values = {}, submitText = 'Speichern', size, intro, onSubmit, danger, icon: ic }) {
  return new Promise((resolve) => {
    const form = createForm(fields, values);
    const errBox = h('div', { class: 'hidden mb-alert' });
    const body = h('div', null,
      intro ? (typeof intro === 'string' ? h('p', { class: 'muted', style: { marginBottom: '16px' } }, intro) : h('div', { class: 'mb-16' }, intro)) : null,
      errBox, form.el);
    let result = null;
    const submitBtn = btn(submitText, { kind: danger ? 'danger' : 'primary' });
    let m;
    const submit = async () => {
      if (submitBtn.classList.contains('busy')) return;
      errBox.classList.add('hidden');
      if (!form.validate()) return;
      const vals = form.getValues();
      submitBtn.classList.add('busy');
      m.setBusy(true);
      let ok = false;
      try {
        const r = onSubmit ? await onSubmit(vals, form) : vals;
        if (r !== false) { result = r === undefined || r === null ? vals : r; ok = true; }
      } catch (e) {
        if (e && e.errors) form.setErrors(e.errors);
        errBox.replaceChildren(alertBox('danger', errorText(e)));
        errBox.classList.remove('hidden');
      } finally {
        submitBtn.classList.remove('busy');
        m.setBusy(false);
      }
      if (ok) m.close('ok');
    };
    submitBtn.addEventListener('click', submit);
    form.el.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT' && e.target.type !== 'checkbox') { e.preventDefault(); submit(); }
    });
    m = openModal({
      title, body, size, icon: ic,
      buttons: [btn('Abbrechen', { onClick: () => m.close() }), submitBtn],
      onClose: (r) => resolve(r === 'ok' ? result : null),
    });
  });
}

/* ------------------------------------------------------------------------
   Data table
   ------------------------------------------------------------------------ */
function cmp(a, b) {
  const an = a === null || a === undefined || a === '';
  const bn = b === null || b === undefined || b === '';
  if (an && bn) return 0;
  if (an) return 1;
  if (bn) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), 'de', { numeric: true, sensitivity: 'base' });
}

export function createTable(opts) {
  const {
    columns, rowKey = (r) => r.id, selectable = false, onSelectionChange, onRowClick, onRowContextMenu, empty = 'Keine Einträge vorhanden.',
    search = false, searchPlaceholder = 'Filtern …', toolbar, actions, defaultSort, rowClass, footer = true, compact,
    bulkActions, maxRows = 2000, searchExtra, filter,
  } = opts;
  let rows = [];
  let filtered = [];
  let sort = defaultSort ? { ...defaultSort } : null;
  let filterText = '';
  let extFilter = filter || null;
  const selected = new Set();
  let isLoading = true;
  let error = null;

  const thead = h('thead');
  const tbody = h('tbody');
  const table = h('table', { class: ['table', compact && 'compact'] }, thead, tbody);
  const searchInput = search ? h('input', { class: 'input', type: 'search', placeholder: searchPlaceholder, 'aria-label': 'Tabelle filtern' }) : null;
  if (searchInput) searchInput.addEventListener('input', () => { filterText = searchInput.value.trim().toLowerCase(); render(); });
  const bulkbar = h('div', { class: 'bulkbar hidden' });
  const footerEl = footer ? h('div', { class: 'table-footer' }) : null;
  const toolbarEl = (search || toolbar || actions)
    ? h('div', { class: 'table-toolbar' },
      search ? h('div', { class: 'table-search' }, icon('search', 15), searchInput) : null,
      toolbar || null, h('div', { class: 'spacer' }), actions || null)
    : null;
  const el = h('div', { class: 'table-container' }, toolbarEl, bulkbar, h('div', { class: 'table-wrap' }, table), footerEl);

  const emitSel = () => { if (onSelectionChange) onSelectionChange(api.getSelected()); };

  function searchText(r) {
    let s = columns.map((c) => {
      if (c.search) return c.search(r);
      const v = r[c.key];
      return typeof v === 'string' || typeof v === 'number' ? v : '';
    }).join(' ');
    if (searchExtra) s += ` ${searchExtra(r)}`;
    return s.toLowerCase();
  }

  function compute() {
    let out = rows;
    if (extFilter) out = out.filter(extFilter);
    if (filterText) {
      const terms = filterText.split(/\s+/);
      out = out.filter((r) => { const hay = searchText(r); return terms.every((t) => hay.includes(t)); });
    }
    if (sort) {
      const col = columns.find((c) => c.key === sort.key);
      if (col && col.sort) {
        const fn = typeof col.sort === 'function' ? col.sort : (r) => r[col.key];
        out = [...out].sort((a, b) => cmp(fn(a), fn(b)));
        if (sort.dir === 'desc') out.reverse();
      }
    }
    filtered = out;
  }

  function renderHead() {
    const tr = h('tr');
    if (selectable) {
      const keys = filtered.map(rowKey);
      const count = keys.filter((k) => selected.has(k)).length;
      const cb = h('input', { type: 'checkbox', class: 'cb', 'aria-label': 'Alle auswählen' });
      cb.checked = count > 0 && count === keys.length;
      cb.indeterminate = count > 0 && count < keys.length;
      cb.addEventListener('change', () => {
        if (cb.checked) keys.forEach((k) => selected.add(k)); else keys.forEach((k) => selected.delete(k));
        render();
        emitSel();
      });
      tr.append(h('th', { class: 'col-check' }, cb));
    }
    for (const col of columns) {
      const sortable = !!col.sort;
      const th = h('th', { class: [col.align === 'right' && 'num', sortable && 'sortable', col.thClass], style: col.width ? { width: col.width } : null, scope: 'col' }, col.title ?? '');
      if (sortable) {
        if (sort && sort.key === col.key) th.append(h('span', { class: 'sort' }, icon(sort.dir === 'asc' ? 'arrowUp' : 'arrowDown', 11)));
        th.setAttribute('aria-sort', sort && sort.key === col.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none');
        th.addEventListener('click', () => {
          sort = sort && sort.key === col.key ? { key: col.key, dir: sort.dir === 'asc' ? 'desc' : 'asc' } : { key: col.key, dir: 'asc' };
          render();
        });
      }
      tr.append(th);
    }
    thead.replaceChildren(tr);
  }

  function updateBulk() {
    if (!bulkActions) return;
    const sel = api.getSelected();
    if (!sel.length) { bulkbar.classList.add('hidden'); bulkbar.replaceChildren(); return; }
    bulkbar.classList.remove('hidden');
    bulkbar.replaceChildren(
      h('strong', null, `${sel.length} ausgewählt`),
      ...[bulkActions(sel)].flat().filter(Boolean),
      h('span', { class: 'spacer' }),
      btn('Auswahl aufheben', { size: 'sm', kind: 'ghost', onClick: () => api.clearSelection() }),
    );
  }

  function render() {
    compute();
    renderHead();
    const colspan = columns.length + (selectable ? 1 : 0);
    if (error && !rows.length) {
      tbody.replaceChildren(h('tr', null, h('td', { colspan, style: { padding: '16px' } }, errorBox(error))));
    } else if (isLoading && !rows.length) {
      tbody.replaceChildren(h('tr', null, h('td', { colspan }, loading())));
    } else if (!filtered.length) {
      const emptyContent = rows.length ? 'Keine Treffer für den aktuellen Filter.' : (typeof empty === 'function' ? empty() : empty);
      tbody.replaceChildren(h('tr', null, h('td', { colspan, class: 'table-empty' }, emptyContent)));
    } else {
      const frag = document.createDocumentFragment();
      for (const r of filtered.slice(0, maxRows)) {
        const key = rowKey(r);
        const tr = h('tr', { class: [onRowClick && 'clickable', selected.has(key) && 'selected', rowClass && rowClass(r)] });
        if (selectable) {
          const cb = h('input', { type: 'checkbox', class: 'cb', checked: selected.has(key), 'aria-label': 'Zeile auswählen' });
          cb.addEventListener('click', (e) => e.stopPropagation());
          cb.addEventListener('change', () => {
            if (cb.checked) selected.add(key); else selected.delete(key);
            tr.classList.toggle('selected', cb.checked);
            renderHead();
            updateBulk();
            updateFooter();
            emitSel();
          });
          tr.append(h('td', { class: 'col-check' }, cb));
        }
        for (const col of columns) {
          const v = col.render ? col.render(r) : r[col.key];
          tr.append(h('td', { class: [col.align === 'right' && 'num', col.className] }, v === undefined || v === null || v === '' ? '–' : v));
        }
        if (onRowClick) {
          tr.addEventListener('click', (e) => {
            if (e.target.closest('a,button,input,select,textarea,label,.no-row-click')) return;
            if (window.getSelection && String(window.getSelection()).length) return;
            onRowClick(r, e);
          });
        }
        if (onRowContextMenu) tr.addEventListener('contextmenu', (e) => {
          e.preventDefault();
          e.stopPropagation();
          onRowContextMenu(r, e);
        });
        frag.append(tr);
      }
      tbody.replaceChildren(frag);
    }
    updateFooter();
    updateBulk();
  }

  function updateFooter() {
    if (!footerEl) return;
    const total = rows.length;
    footerEl.replaceChildren(
      h('span', null, filtered.length === total ? `${total} ${total === 1 ? 'Eintrag' : 'Einträge'}` : `${filtered.length} von ${total} Einträgen`),
      selectable && selected.size ? h('span', null, `${selected.size} ausgewählt`) : h('span'),
    );
  }

  const api = {
    el,
    setRows(r) {
      rows = r || [];
      isLoading = false;
      error = null;
      const keys = new Set(rows.map(rowKey));
      let pruned = false;
      for (const k of [...selected]) if (!keys.has(k)) { selected.delete(k); pruned = true; }
      render();
      if (pruned) emitSel();
    },
    setError(e) { error = e; isLoading = false; render(); },
    setLoading() { isLoading = true; rows = []; render(); },
    setFilter(fn) { extFilter = fn; render(); },
    setSearch(text) { if (searchInput) { searchInput.value = text; filterText = text.toLowerCase(); render(); } },
    getSelected() { return rows.filter((r) => selected.has(rowKey(r))); },
    clearSelection() { selected.clear(); render(); emitSel(); },
    rerender: render,
    get rows() { return rows; },
    get filteredRows() { return filtered; },
  };
  render();
  return api;
}

/* ------------------------------------------------------------------------
   Misc
   ------------------------------------------------------------------------ */
export function secretBox(value) {
  return h('div', { class: 'secret-box' }, h('code', null, value), btn('Kopieren', {
    icon: 'copy', onClick: async () => { await copyText(value); toast({ kind: 'success', title: 'Kopiert', timeout: 1500 }); },
  }));
}

export function field(label, control, help) {
  return h('div', { class: 'field' }, label ? h('label', { class: 'field-label' }, label) : null, control, help ? h('div', { class: 'field-help' }, help) : null);
}

export function linkTo(href, text, cls) {
  return h('a', { href, class: cls }, text);
}

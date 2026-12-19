// Lightweight SVG time-series chart: thin lines, recessive grid, crosshair tooltip,
// legend for >= 2 series and a table view as accessible alternative.

import { h } from './ui.js';
import { fmtBytes, fmtRate, fmtPct, num } from './util.js';

const SVGNS = 'http://www.w3.org/2000/svg';

function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(SVGNS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === 'style') Object.assign(el.style, v);
    else el.setAttribute(k, String(v));
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

function niceStep(raw) {
  const exp = 10 ** Math.floor(Math.log10(raw));
  const f = raw / exp;
  const nf = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nf * exp;
}

function niceScale(max, kind, ticks = 4) {
  if (kind === 'percent') {
    const m = Math.max(max, 0.0001);
    if (m <= 0.05) return { max: 0.05, step: 0.0125 };
    if (m <= 0.1) return { max: 0.1, step: 0.025 };
    if (m <= 0.25) return { max: 0.25, step: 0.0625 };
    if (m <= 0.5) return { max: 0.5, step: 0.125 };
    return { max: 1, step: 0.25 };
  }
  if (!max || max <= 0) return { max: 1, step: 0.25 };
  if (kind === 'bytes' || kind === 'rate') {
    let unit = 1;
    while (max / unit >= 1024) unit *= 1024;
    const step = niceStep(max / unit / ticks) * unit;
    return { max: Math.ceil(max / step) * step, step };
  }
  const step = niceStep(max / ticks);
  return { max: Math.ceil(max / step) * step, step };
}

export function formatValue(v, kind) {
  if (v === undefined || v === null || Number.isNaN(v)) return '–';
  switch (kind) {
    case 'percent': return fmtPct(v, 1);
    case 'bytes': return fmtBytes(v);
    case 'rate': return fmtRate(v);
    default: return num(v, 2);
  }
}

function axisValue(v, kind) {
  if (kind === 'percent') return `${num(v * 100, 0)} %`;
  if (kind === 'bytes') return fmtBytes(v, 1);
  if (kind === 'rate') return fmtRate(v);
  return num(v, 2);
}

const fmtTime = new Intl.DateTimeFormat('de-DE', { hour: '2-digit', minute: '2-digit' });
const fmtDayTime = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
const fmtDayOnly = new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: '2-digit' });
const fmtMonth = new Intl.DateTimeFormat('de-DE', { month: 'short', year: '2-digit' });
const fmtFull = new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' });

function timeLabel(t, span) {
  const d = new Date(t * 1000);
  if (span <= 86400 * 1.05) return fmtTime.format(d);
  if (span <= 86400 * 8) return fmtDayTime.format(d);
  if (span <= 86400 * 60) return fmtDayOnly.format(d);
  return fmtMonth.format(d);
}

/**
 * timeChart({ data:[{time,...}], series:[{key,label,color,value?}], kind, height, refLine:{value,label} })
 * color: CSS color (e.g. 'var(--series-1)').
 */
export function timeChart({ data = [], series, kind = 'number', height = 170, refLine, fixedMax }) {
  const svgWrap = h('div', { class: 'chart', style: { height: `${height}px` } });
  const tooltip = h('div', { class: 'chart-tooltip hidden' });
  svgWrap.append(tooltip);
  const tableWrap = h('div', { class: 'chart-table hidden' });
  const legend = h('div', { class: 'chart-legend' });
  const tableBtn = h('button', { class: 'btn btn-xs btn-ghost', type: 'button', 'aria-pressed': 'false' }, 'Tabelle');
  const head = h('div', { class: 'chart-head' }, legend, tableBtn);
  const el = h('div', null, head, svgWrap, tableWrap);
  let points = data;
  let lastWidth = 0;
  let showTable = false;

  const getVal = (sr, d) => {
    const v = sr.value ? sr.value(d) : d[sr.key];
    return v === undefined || v === null || Number.isNaN(Number(v)) ? null : Number(v);
  };

  function renderLegend() {
    const items = series.map((sr) => h('span', null, h('span', { class: 'swatch line', style: { background: sr.color } }), sr.label));
    if (refLine) items.push(h('span', null, h('span', { class: 'swatch line', style: { background: 'var(--text-3)' } }), refLine.label));
    legend.replaceChildren(...(series.length > 1 || refLine ? items : []));
  }

  function renderTable() {
    if (!showTable) return;
    const rows = points.filter((d) => series.some((sr) => getVal(sr, d) !== null)).slice(-60).reverse();
    tableWrap.replaceChildren(h('table', { class: 'table compact' },
      h('thead', null, h('tr', null, h('th', null, 'Zeit'), series.map((sr) => h('th', { class: 'num' }, sr.label)))),
      h('tbody', null, rows.map((d) => h('tr', null,
        h('td', { class: 'nowrap' }, fmtFull.format(new Date(d.time * 1000))),
        series.map((sr) => h('td', { class: 'num' }, formatValue(getVal(sr, d), kind))))))));
  }

  tableBtn.addEventListener('click', () => {
    showTable = !showTable;
    tableBtn.setAttribute('aria-pressed', String(showTable));
    tableBtn.classList.toggle('btn-primary', showTable);
    tableBtn.classList.toggle('btn-ghost', !showTable);
    tableWrap.classList.toggle('hidden', !showTable);
    renderTable();
  });

  function render() {
    const width = svgWrap.clientWidth;
    if (!width) return;
    lastWidth = width;
    svgWrap.querySelector('svg')?.remove();
    svgWrap.querySelector('.chart-empty')?.remove();
    const pts = points.filter((d) => d && d.time);
    const hasData = pts.some((d) => series.some((sr) => getVal(sr, d) !== null));
    if (!hasData) {
      svgWrap.prepend(h('div', { class: 'chart-empty' }, 'Keine Daten im gewählten Zeitraum'));
      return;
    }
    const padL = 64; const padR = 10; const padT = 8; const padB = 24;
    const W = width; const H = height;
    const iw = Math.max(10, W - padL - padR);
    const ih = Math.max(10, H - padT - padB);
    const t0 = pts[0].time; const t1 = pts[pts.length - 1].time;
    const span = Math.max(1, t1 - t0);
    let max = 0;
    for (const d of pts) for (const sr of series) { const v = getVal(sr, d); if (v !== null && v > max) max = v; }
    if (refLine && refLine.value > max) max = refLine.value;
    if (fixedMax !== undefined) max = Math.max(max, fixedMax);
    const scale = niceScale(max, kind);
    const x = (t) => padL + ((t - t0) / span) * iw;
    const y = (v) => padT + ih - (v / scale.max) * ih;

    const svg = s('svg', { width: W, height: H, viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': series.map((sr) => sr.label).join(', ') });
    const grid = s('g');
    for (let v = 0; v <= scale.max + scale.step / 2; v += scale.step) {
      const yy = Math.round(y(v)) + 0.5;
      grid.append(s('line', { class: v === 0 ? 'base-line' : 'grid-line', x1: padL, x2: W - padR, y1: yy, y2: yy }));
      grid.append(s('text', { class: 'axis-label', x: padL - 8, y: yy + 4, 'text-anchor': 'end' }, document.createTextNode(axisValue(v, kind))));
    }
    const ticks = Math.max(2, Math.min(6, Math.floor(iw / 110)));
    for (let i = 0; i <= ticks; i++) {
      const t = t0 + (span * i) / ticks;
      const anchor = i === 0 ? 'start' : i === ticks ? 'end' : 'middle';
      grid.append(s('text', { class: 'axis-label', x: x(t), y: H - 6, 'text-anchor': anchor }, document.createTextNode(timeLabel(t, span))));
    }
    svg.append(grid);

    if (refLine && refLine.value) {
      const yy = Math.round(y(refLine.value)) + 0.5;
      svg.append(s('line', { class: 'ref-line', x1: padL, x2: W - padR, y1: yy, y2: yy }));
    }

    for (const sr of series) {
      let line = ''; let area = ''; let seg = [];
      const flush = () => {
        if (!seg.length) return;
        line += seg.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('');
        if (series.length === 1) {
          area += `M${seg[0][0].toFixed(1)},${y(0).toFixed(1)}${seg.map((p) => `L${p[0].toFixed(1)},${p[1].toFixed(1)}`).join('')}L${seg[seg.length - 1][0].toFixed(1)},${y(0).toFixed(1)}Z`;
        }
        seg = [];
      };
      for (const d of pts) {
        const v = getVal(sr, d);
        if (v === null) { flush(); continue; }
        seg.push([x(d.time), y(Math.min(v, scale.max))]);
      }
      flush();
      if (area) svg.append(s('path', { class: 'series-area', d: area, style: { fill: sr.color } }));
      svg.append(s('path', { class: 'series-line', d: line, style: { stroke: sr.color } }));
    }

    // hover layer
    const hoverLine = s('line', { class: 'hover-line', y1: padT, y2: padT + ih, visibility: 'hidden' });
    const dots = series.map((sr) => s('rect', { class: 'hover-dot', width: 9, height: 9, visibility: 'hidden', style: { fill: sr.color } }));
    svg.append(hoverLine, ...dots);
    const overlay = s('rect', { x: padL, y: 0, width: iw, height: H, fill: 'transparent', style: { cursor: 'crosshair' } });
    svg.append(overlay);
    const hide = () => {
      hoverLine.setAttribute('visibility', 'hidden');
      dots.forEach((d) => d.setAttribute('visibility', 'hidden'));
      tooltip.classList.add('hidden');
    };
    overlay.addEventListener('pointerleave', hide);
    overlay.addEventListener('pointermove', (ev) => {
      const rect = svg.getBoundingClientRect();
      const mx = ev.clientX - rect.left;
      const t = t0 + ((mx - padL) / iw) * span;
      let best = pts[0];
      for (const d of pts) if (Math.abs(d.time - t) < Math.abs(best.time - t)) best = d;
      const bx = x(best.time);
      hoverLine.setAttribute('x1', bx);
      hoverLine.setAttribute('x2', bx);
      hoverLine.setAttribute('visibility', 'visible');
      series.forEach((sr, i) => {
        const v = getVal(sr, best);
        if (v === null) { dots[i].setAttribute('visibility', 'hidden'); return; }
        dots[i].setAttribute('x', bx - 4.5);
        dots[i].setAttribute('y', y(Math.min(v, scale.max)) - 4.5);
        dots[i].setAttribute('visibility', 'visible');
      });
      tooltip.replaceChildren(
        h('div', { class: 'tt-time' }, fmtFull.format(new Date(best.time * 1000))),
        ...series.map((sr) => h('div', { class: 'tt-row' }, h('span', { class: 'swatch', style: { background: sr.color } }), sr.label, h('b', null, formatValue(getVal(sr, best), kind)))),
        refLine ? h('div', { class: 'tt-row muted' }, h('span', { class: 'swatch', style: { background: 'var(--text-3)' } }), refLine.label, h('b', null, formatValue(refLine.value, kind))) : null,
      );
      tooltip.classList.remove('hidden');
      const tw = tooltip.offsetWidth;
      let left = bx + 12;
      if (left + tw > W) left = bx - tw - 12;
      tooltip.style.left = `${Math.max(0, left)}px`;
      tooltip.style.top = '4px';
    });
    svgWrap.prepend(svg);
  }

  const ro = new ResizeObserver(() => {
    if (svgWrap.clientWidth !== lastWidth) render();
  });
  ro.observe(svgWrap);

  renderLegend();
  return {
    el,
    update(newData, newRef) {
      points = newData || [];
      if (newRef !== undefined) refLine = newRef;
      renderLegend();
      render();
      renderTable();
    },
    destroy() { ro.disconnect(); },
  };
}

/** Builds a chart card body with title + current value. */
export const TIMEFRAMES = [
  ['hour', 'Stunde'],
  ['day', 'Tag'],
  ['week', 'Woche'],
  ['month', 'Monat'],
  ['year', 'Jahr'],
];

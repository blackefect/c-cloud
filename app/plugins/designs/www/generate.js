// Calculates a complete design (all variables of app.css, light and dark) from a few choices.
// Colours are mixed in OKLab, where equal steps look equal; texts are shifted until they are readable (WCAG AA).

/* ---------------- colours ---------------- */
const toLinear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toGamma = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
const rgbOf = (hex) => [1, 3, 5].map((i) => toLinear(parseInt(hex.slice(i, i + 2), 16) / 255));

/** Lightness, a and b of "#rrggbb". */
function labOf(hex) {
  const [r, g, b] = rgbOf(hex);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}

function linearOf([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
}

/** "#rrggbb"; colours a screen cannot show lose saturation, not lightness. */
function hexOf([L, a, b]) {
  let rgb = null;
  for (let k = 1; k >= 0; k -= 0.04) {
    rgb = linearOf([L, a * k, b * k]);
    if (rgb.every((v) => v >= -0.0005 && v <= 1.0005)) break;
  }
  return `#${rgb.map((v) => Math.round(toGamma(Math.min(1, Math.max(0, v))) * 255).toString(16).padStart(2, '0')).join('')}`;
}

const lchOf = (hex) => { const [L, a, b] = labOf(hex); return { L, C: Math.hypot(a, b), H: Math.atan2(b, a) }; };
const lch = (L, C, H) => hexOf([L, C * Math.cos(H), C * Math.sin(H)]);
const mix = (from, to, part) => { const [x, y] = [labOf(from), labOf(to)]; return hexOf(x.map((v, i) => v + (y[i] - v) * part)); };
const luminance = (hex) => { const [r, g, b] = rgbOf(hex); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };

export function contrast(one, two) {
  const [a, b] = [luminance(one), luminance(two)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

const [WHITE, BLACK] = ['#ffffff', '#000000'];
/** Text on a colour: white if it is readable, else black – one of them always is. */
const inkOn = (hex) => (contrast(WHITE, hex) >= 4.5 ? WHITE : BLACK);

/** Moves a colour towards `to` until it stands out from all `grounds`. */
function readable(hex, to, grounds, wanted = 4.5) {
  for (let part = 0; part < 1; part += 0.04) {
    const out = mix(hex, to, part);
    if (grounds.every((ground) => contrast(out, ground) >= wanted)) return out;
  }
  return to;
}

/* ---------------- choices ---------------- */
export const FONTS = {
  system: ['Systemschrift', '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", "Liberation Sans", sans-serif'],
  humanist: ['Humanistisch', 'Seravek, "Gill Sans Nova", Ubuntu, Calibri, "DejaVu Sans", source-sans-pro, sans-serif'],
  geometric: ['Geometrisch', 'Avenir, Montserrat, Corbel, "URW Gothic", source-sans-pro, sans-serif'],
  rounded: ['Rund', 'ui-rounded, "Hiragino Maru Gothic ProN", Quicksand, Comfortaa, Manjari, "Arial Rounded MT Bold", Calibri, sans-serif'],
  serif: ['Mit Serifen', 'Charter, "Bitstream Charter", "Sitka Text", Cambria, "Liberation Serif", serif'],
  mono: ['Schreibmaschine', 'ui-monospace, "Cascadia Code", "Source Code Pro", Menlo, Consolas, "DejaVu Sans Mono", "Liberation Mono", monospace'],
};
export const CORNERS = [['0', 'Eckig'], ['4', 'Leicht'], ['8', 'Rund'], ['14', 'Sehr rund']];
export const TINTS = [['0', 'Keine'], ['1', 'Zart'], ['2', 'Mittel'], ['3', 'Kräftig']];
const CONTROLS = { 0: 0, 4: 3, 8: 6, 14: 10 }; // corners of cards → of buttons and fields
const CHROMA = [0, 0.006, 0.013, 0.024];

/** Lightness of the neutral colours: background, surfaces, borders, texts. */
const LADDER = {
  light: { bg: 0.967, surface: 1, s2: 0.981, s3: 0.952, border: 0.913, strong: 0.838, text: 0.21, text2: 0.49, text3: 0.655, row: 0.976, input: 1 },
  dark: { bg: 0.172, surface: 0.214, s2: 0.24, s3: 0.274, border: 0.315, strong: 0.386, text: 0.931, text2: 0.742, text3: 0.588, row: 0.244, input: 0.19 },
  lightHigh: { bg: 0.955, surface: 1, s2: 0.97, s3: 0.93, border: 0.72, strong: 0.5, text: 0.1, text2: 0.34, text3: 0.45, row: 0.965, input: 1 },
  darkHigh: { bg: 0.08, surface: 0.14, s2: 0.18, s3: 0.23, border: 0.48, strong: 0.68, text: 1, text2: 0.88, text3: 0.77, row: 0.19, input: 0.08 },
};

export const DEFAULTS = { accent: '#1e5eff', topbar: '#0c1118', sidebar: 'light', tint: '#1e5eff', strength: '1', radius: '4', font: 'system', contrast: 'normal' };

/* ---------------- variables ---------------- */
function bars(color, dark) {
  const { L, C, H } = lchOf(color);
  const base = dark ? lch(L > 0.6 ? 0.2 : Math.min(L, 0.36), L > 0.6 ? Math.min(C, 0.02) : C * 0.85, H) : color;
  const ink = inkOn(base);
  const step = (part) => mix(base, ink, part);
  // areas become more like the text as long as it stays readable on them, else less
  const area = (part) => (contrast(step(part), ink) >= 4.5 ? step(part) : mix(base, ink === WHITE ? BLACK : WHITE, part));
  const text = (part) => readable(step(part), ink, [base]);
  return { base, ink, area, text, border: step(0.18), line: ink === BLACK ? step(0.16) : mix(base, BLACK, 0.4) };
}

function variables(spec, dark) {
  const tint = lchOf(spec.tint);
  const chroma = tint.C < 0.02 ? 0 : CHROMA[spec.strength];
  const ladder = LADDER[(dark ? 'dark' : 'light') + (spec.contrast === 'high' ? 'High' : '')];
  const paper = !dark && chroma >= CHROMA[2]; // strongly tinted: no pure white
  const n = Object.fromEntries(Object.entries(ladder).map(([name, L]) => [name, lch(paper && L === 1 ? 0.992 : L, chroma * (L === 1 ? 0.45 : dark ? 1.25 : 1), tint.H)]));

  const own = lchOf(spec.accent);
  const primary = dark && own.L < 0.62 ? lch(own.C < 0.04 ? 0.82 : 0.64, own.C, own.H) : spec.accent;
  const on = inkOn(primary);
  const hover = mix(primary, on === WHITE ? BLACK : WHITE, 0.16);
  const soft = mix(n.surface, primary, dark ? 0.17 : 0.09);
  const ink = readable(primary, dark ? WHITE : BLACK, [n.surface, n.bg, soft]);

  const top = bars(spec.topbar, dark);
  const side = spec.sidebar === 'topbar'
    ? { bg: top.base, text: top.text(0.76), strong: top.ink, heading: top.text(0.55), hover: top.area(0.09), active: top.area(0.17), activeText: top.ink, border: top.line }
    : { bg: n.surface, text: n.text2, strong: n.text, heading: n.text3, hover: n.s2, active: soft, activeText: ink, border: n.border };

  return {
    '--font': FONTS[spec.font][1],
    '--radius': `${spec.radius}px`,
    '--radius-sm': `${CONTROLS[spec.radius]}px`,
    '--bg': n.bg, '--surface': n.surface, '--surface-2': n.s2, '--surface-3': n.s3,
    '--border': n.border, '--border-strong': n.strong,
    '--text': n.text, '--text-2': n.text2, '--text-3': n.text3,
    '--row-hover': n.row, '--input-bg': n.input,
    '--primary': primary, '--primary-hover': hover, '--primary-soft': soft, '--primary-line': mix(n.surface, primary, dark ? 0.4 : 0.28),
    '--primary-ink': ink, '--on-primary': on,
    '--meter-fill': readable(primary, dark ? WHITE : BLACK, [n.surface], 3), '--meter-track': mix(n.surface, primary, dark ? 0.2 : 0.14),
    '--chart-grid': n.border, '--chart-axis': n.strong,
    '--topbar-bg': top.base, '--topbar-text': top.text(0.92), '--topbar-strong': top.ink, '--topbar-muted': top.text(0.55),
    '--topbar-hover': top.area(0.1), '--topbar-input': top.area(0.07), '--topbar-focus': top.area(0.03), '--topbar-border': top.border,
    '--topbar-avatar': top.area(0.2), '--topbar-line': top.line,
    '--sidebar-bg': side.bg, '--nav-text': side.text, '--nav-strong': side.strong, '--nav-heading': side.heading,
    '--nav-hover': side.hover, '--nav-active': side.active, '--nav-active-text': side.activeText, '--nav-border': side.border,
  };
}

/** Complete design from the choices of the editor; what is missing or invalid gets the default. */
export function generate({ id, name, spec }) {
  const clean = { ...DEFAULTS, ...spec };
  for (const key of ['accent', 'topbar', 'tint']) if (!/^#[0-9a-f]{6}$/i.test(clean[key])) clean[key] = DEFAULTS[key];
  if (!(clean.radius in CONTROLS)) clean.radius = DEFAULTS.radius;
  if (!(clean.strength in CHROMA)) clean.strength = DEFAULTS.strength;
  if (!(clean.font in FONTS)) clean.font = DEFAULTS.font;
  return { id, name, spec: clean, light: variables(clean, false), dark: variables(clean, true) };
}

/* ---------------- supplied designs ---------------- */
export const STANDARD = { id: 'standard', name: 'Standard', text: 'Klar, eckig und blau: das Design der Appliance', light: {}, dark: {} };

const design = (id, name, text, spec) => ({ ...generate({ id, name, spec }), text });
export const SUPPLIED = [
  STANDARD,
  design('ozean', 'Ozean', 'Petrol mit ruhigen, kühlen Flächen', { accent: '#0e7490', topbar: '#0b3b4a', tint: '#0e7490', strength: '1', radius: '8' }),
  design('wald', 'Wald', 'Tannengrün mit dunkler Seitenleiste', { accent: '#15803d', topbar: '#14321f', sidebar: 'topbar', tint: '#3f7d4e', strength: '1', radius: '4' }),
  design('abendrot', 'Abendrot', 'Warmes Orange auf sandigem Grund', { accent: '#ea580c', topbar: '#3b1a12', tint: '#c2703d', strength: '2', radius: '8' }),
  design('beere', 'Beere', 'Kräftiges Magenta, sehr runde Formen', { accent: '#a21caf', topbar: '#3b0f45', tint: '#a21caf', strength: '1', radius: '14', font: 'rounded' }),
  design('lavendel', 'Lavendel', 'Helle Kopfzeile und zartes Violett', { accent: '#6d5bd0', topbar: '#ffffff', tint: '#8b7fd6', strength: '2', radius: '14' }),
  design('graphit', 'Graphit', 'Neutral in Grau, ganz ohne Farbe', { accent: '#3f4753', topbar: '#1f242b', tint: '#6b7280', strength: '0', radius: '4' }),
  design('papier', 'Papier', 'Cremeweiß mit Serifenschrift', { accent: '#9a3412', topbar: '#f4ecdd', tint: '#b08948', strength: '3', radius: '4', font: 'serif' }),
  design('nordlicht', 'Nordlicht', 'Türkis auf Nachtblau', { accent: '#0d9488', topbar: '#101d2e', sidebar: 'topbar', tint: '#3b5b8c', strength: '2', radius: '8' }),
  design('kirsche', 'Kirsche', 'Kopfzeile in Kirschrot', { accent: '#be123c', topbar: '#be123c', tint: '#be123c', strength: '1', radius: '8' }),
  design('terminal', 'Terminal', 'Grün und Schreibmaschinenschrift', { accent: '#16a34a', topbar: '#07130b', sidebar: 'topbar', tint: '#1f7a3d', strength: '2', radius: '0', font: 'mono' }),
  design('kontrast', 'Kontrast', 'Hoher Kontrast für beste Lesbarkeit', { accent: '#0b3bd6', topbar: '#000000', tint: '#6b7280', strength: '0', radius: '0', contrast: 'high' }),
];

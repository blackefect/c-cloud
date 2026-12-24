// Design of the console: values for the variables of app.css, set by the plugin „Designs“.
// A design is { id, name, light: { '--primary': '#1e5eff', … }, dark: { … } }; `dark` adds to `light` on dark pages.

const OWN = 'pvecloud-design'; // choice of the user in this browser
const LAST = 'pvecloud-design-last'; // shown until the configuration is loaded
const root = document.documentElement;
const sheet = document.head.appendChild(document.createElement('style'));

function read(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
function write(key, value) {
  if (value) localStorage.setItem(key, JSON.stringify(value)); else localStorage.removeItem(key);
}

const rule = (selector, vars) => `${selector}{${Object.entries(vars || {})
  .filter(([name, value]) => /^--[a-z0-9-]+$/.test(name) && /^[^;{}<>\\]+$/.test(value))
  .map((entry) => entry.join(':')).join(';')}}`;

/** Shows a design until the next applyDesign(). */
export function previewDesign(design) {
  const used = !!Object.keys(design?.light || {}).length;
  sheet.textContent = used ? rule(':root', design.light) + rule(':root[data-theme="dark"]', { ...design.light, ...design.dark }) : '';
  root.classList.toggle('designed', used);
  root.classList.toggle('rounded', used && !/^0/.test(design.light['--radius'] || '0'));
}

/** Shows the own choice or the design of the appliance; `standard` is undefined without the plugin. */
export function applyDesign(standard) {
  const design = standard === undefined ? null : read(OWN) || standard;
  previewDesign(design);
  write(LAST, design);
}

export const ownDesign = () => read(OWN);
export const setOwnDesign = (design) => write(OWN, design);

previewDesign(read(LAST));

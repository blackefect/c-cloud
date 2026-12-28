// Docker: names, states and settings of containers

const MIB = 1024 ** 2;
export const PROJECT = 'com.docker.compose.project';
const SERVICE = 'com.docker.compose.service';
const DEPENDS = 'com.docker.compose.depends_on';
const HELPER = 'c-cloud.helper';
const ANONYMOUS = /^[0-9a-f]{64}$/;

export const shortId = (id) => String(id || '').replace(/^sha256:/, '').slice(0, 12);
export const isId = (name) => /^(sha256:)?[0-9a-f]{12,64}$/.test(name);
export const isAnonymous = (volume) => ANONYMOUS.test(volume);
export const imageName = (name) => (isId(name) ? shortId(name) : String(name).replace(/@sha256:.*$/, ''));

/** Containers of `containers/json` in the form the pages use; `host` is the entry of their host. */
export const containerRows = (list, host) => list.filter((c) => !c.Labels?.[HELPER]).map((c) => ({
  host, id: c.Id, name: (c.Names?.[0] || shortId(c.Id)).replace(/^\//, ''), image: c.Image, imageId: c.ImageID, state: c.State, status: c.Status || '', created: c.Created,
  stack: c.Labels?.[PROJECT] || '', service: c.Labels?.[SERVICE] || '', needs: (c.Labels?.[DEPENDS] || '').split(','), ports: portList(c.Ports), networks: Object.entries(c.NetworkSettings?.Networks || {}), mounts: c.Mounts || [],
}));

/** Rows of a host for the table: each stack, followed by its containers, and the containers without one. A container has its stack in `parent`. */
export function treeRows(containers, stacks, host) {
  const rows = [...containers].sort((a, b) => a.name.localeCompare(b.name, 'de', { numeric: true }));
  const tree = stacks.flatMap((s) => {
    const stack = { ...s, host, isStack: true, id: `stack ${s.name}`, containers: rows.filter((c) => c.stack === s.name) };
    stack.containers.forEach((c) => { c.parent = stack; });
    return [stack, ...stack.containers];
  });
  return [...tree, ...rows.filter((c) => !c.parent)];
}

const UNITS = { second: 's', minute: 'Min', hour: 'Std', day: 'T', week: 'Wo', month: 'Mon', year: 'J' };

/** "Up 3 hours (healthy)" → "seit 3 Std", "Exited (0) 2 days ago" → "vor 2 T" */
export function sinceText(status) {
  const m = /(?:(\d+)|About an?|Less than an?) (second|minute|hour|day|week|month|year)s?/.exec(status);
  if (!m) return '';
  return `${/^Up/.test(status) ? 'seit' : 'vor'} ${m[1] || (status.includes('Less') ? '<1' : '1')} ${UNITS[m[2]]}`;
}

/** [label, kind] of the state of a container; `status` is the text of `docker ps`. */
export function stateOf(state, status = '') {
  if (state === 'running') return status.includes('(unhealthy)') ? ['Nicht gesund', 'err'] : status.includes('(health: starting)') ? ['Startet', 'warn'] : ['Läuft', 'ok'];
  const code = Number(/Exited \((\d+)\)/.exec(status)?.[1]);
  if (state === 'exited' && code && ![130, 137, 143].includes(code)) return [`Beendet mit Code ${code}`, 'err'];
  return { paused: ['Pausiert', 'warn'], restarting: ['Startet neu', 'warn'], removing: ['Wird entfernt', 'warn'], dead: ['Defekt', 'err'], created: ['Erstellt', ''] }[state] || ['Gestoppt', ''];
}

/** Ran only to prepare something for others of its stack, and has done so. */
const isDone = (c) => /^Exited \(0\)/.test(c.status) && c.parent.containers.some((x) => x.needs.some((need) => need.startsWith(`${c.service}:service_completed_successfully`)));

/** [label, kind] of the state of a stack: how many of its containers are running. */
export function stackState({ containers }) {
  if (!containers.length) return ['Nicht gestartet', ''];
  const running = containers.filter((c) => c.state === 'running').length;
  const all = containers.length - (running ? containers.filter(isDone).length : 0);
  const bad = containers.some((c) => stateOf(c.state, c.status)[1] === 'err');
  return [`${running} von ${all} aktiv`, bad ? 'err' : running === all ? 'ok' : running ? 'warn' : ''];
}

/** Published ports once each, although Docker lists them for IPv4 and IPv6. */
function portList(ports) {
  const out = new Map();
  for (const p of ports || []) {
    if (!p.PublicPort) continue;
    const local = /^(127\.|::1$)/.test(p.IP || '');
    const any = !p.IP || ['0.0.0.0', '::'].includes(p.IP);
    out.set(`${any ? '' : p.IP}:${p.PublicPort}/${p.Type}`, { ip: any ? '' : p.IP, local, public: p.PublicPort, private: p.PrivatePort, type: p.Type });
  }
  return [...out.values()].sort((a, b) => a.public - b.public);
}

export const portUrl = (host, p) => {
  const address = p.ip || host;
  return `${[443, 8443, 9443].includes(p.private) || p.public === 443 ? 'https' : 'http'}://${address.includes(':') ? `[${address}]` : address}:${p.public}`;
};

/** Rates between two answers of `stats`: { id: { share (of all cores), memory, limit, rx, tx, read, write } } */
export function rates(before, after) {
  const out = {};
  const seconds = before ? after.time - before.time : 0;
  for (const [id, now] of Object.entries(after.containers)) {
    const old = before?.containers[id];
    const system = old ? now.system - old.system : 0;
    const used = old ? now.cpu - old.cpu : -1;
    const share = system > 0 && used >= 0 ? used / system : null;
    const rate = (key) => (old && seconds > 0 && now[key] >= old[key] ? (now[key] - old[key]) / seconds : null);
    out[id] = { ...now, share, rx: rate('rx'), tx: rate('tx'), read: rate('read'), write: rate('write') };
  }
  return out;
}

/* ------------------------------------------------------------------------
   Form ↔ body of `containers/create`
   ------------------------------------------------------------------------ */
/** Words of a command line, quoted as in a shell; throws if a quote is not closed. */
export function splitWords(text) {
  const words = [];
  let [word, quote] = [null, ''];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
      else if (c === '\\' && quote === '"' && /["\\$`]/.test(text[i + 1] || '')) word += text[++i];
      else word += c;
    } else if (c === '"' || c === "'") { quote = c; word ??= ''; } else if (c === '\\' && i + 1 < text.length) word = (word ?? '') + text[++i];
    else if (/\s/.test(c)) { if (word !== null) words.push(word); word = null; } else word = (word ?? '') + c;
  }
  if (quote) throw new Error('Anführungszeichen nicht geschlossen');
  return word === null ? words : [...words, word];
}
export const joinWords = (list) => (list || []).map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : `'${w.replaceAll("'", "'\\''")}'`)).join(' ');

const lines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
const PORT = /^(?:(\[[0-9a-f:]+\]|\d+\.\d+\.\d+\.\d+):)?(?:(\d+(?:-\d+)?)?:)?(\d+(?:-\d+)?)(?:\/(tcp|udp|sctp))?$/i;

/** "[IP:][Host:]Container[/udp]" by line, also with ranges → bindings of Docker */
export function parsePorts(text) {
  const out = {};
  const span = (range) => { const [a, b = a] = range.split('-').map(Number); return Array.from({ length: Math.max(0, Math.min(b - a + 1, 2000)) }, (_, i) => a + i); };
  for (const line of lines(text)) {
    const m = PORT.exec(line);
    const [inside, outside] = m ? [span(m[3]), m[2] ? span(m[2]) : null] : [[]];
    if (!inside.length || [...inside, ...(outside || [])].some((p) => p < 1 || p > 65535) || (outside && outside.length !== inside.length)) throw new Error(`Ungültige Zeile: ${line}`);
    inside.forEach((port, i) => {
      (out[`${port}/${(m[4] || 'tcp').toLowerCase()}`] ??= []).push({ HostIp: (m[1] || '').replace(/[[\]]/g, ''), HostPort: outside ? String(outside[i]) : '' });
    });
  }
  return out;
}
const portText = (bindings) => Object.entries(bindings || {}).flatMap(([port, list]) => (list || []).map(({ HostIp: ip, HostPort: outside }) => {
  const address = ip && !['0.0.0.0', '::'].includes(ip) ? `${ip.includes(':') ? `[${ip}]` : ip}:` : '';
  return `${address}${outside || address ? `${outside || ''}:` : ''}${port.replace(/\/tcp$/, '')}`;
}));

export function parseBinds(text) {
  const list = lines(text);
  const bad = list.find((l) => !/^(\/[^:]*|[a-zA-Z0-9][\w.-]*):\/[^:]*(:[\w,]+)?$/.test(l));
  if (bad) throw new Error(`Ungültige Zeile: ${bad}`);
  return list;
}
export function parsePairs(text, key = /^[^=\s]+$/) {
  return lines(text).map((l) => {
    const at = l.indexOf('=');
    const name = at < 0 ? l : l.slice(0, at);
    if (!key.test(name)) throw new Error(`Ungültige Zeile: ${l}`);
    return [name, at < 0 ? null : l.slice(at + 1)];
  });
}
const parseDevices = (text) => lines(text).map((l) => {
  const [host, inside = host, permissions = 'rwm'] = l.split(':');
  if (!/^\/dev\//.test(host) || !inside.startsWith('/')) throw new Error(`Ungültige Zeile: ${l}`);
  return { PathOnHost: host, PathInContainer: inside, CgroupPermissions: permissions };
});

const oneLine = (text) => !String(text).includes('\n');
/** Mounts that can be written as "source:target". */
const simpleMount = (m) => ['bind', 'volume'].includes(m.Type) && m.Source && Object.keys(m).every((k) => ['Type', 'Source', 'Target', 'ReadOnly'].includes(k) || !m[k]);
const special = (network) => ['host', 'none'].includes(network) || network.startsWith('container:');
const networkOf = (config) => { const mode = config.HostConfig?.NetworkMode || 'default'; return mode === 'default' ? 'bridge' : mode; };

export function toForm(c) {
  const host = c.HostConfig || {};
  return {
    name: c.name || '', image: c.Image || '', network: networkOf(c), ports: portText(host.PortBindings).join('\n'),
    volumes: [...(host.Binds || []), ...(host.Mounts || []).filter(simpleMount).map((m) => `${m.Source}:${m.Target}${m.ReadOnly ? ':ro' : ''}`)].join('\n'),
    env: (c.Env || []).filter(oneLine).join('\n'), restart: host.RestartPolicy?.Name || 'no',
    command: joinWords(c.Cmd), entrypoint: joinWords(c.Entrypoint), user: c.User || '', workdir: c.WorkingDir || '', hostname: c.Hostname || '',
    cpus: host.NanoCpus ? host.NanoCpus / 1e9 : '', memory: host.Memory ? Math.round(host.Memory / MIB) : '',
    labels: Object.entries(c.Labels || {}).filter(([, v]) => oneLine(v)).map(([k, v]) => `${k}=${v}`).join('\n'),
    devices: (host.Devices || []).map((d) => [d.PathOnHost, d.PathInContainer, d.CgroupPermissions].join(':')).join('\n'), caps: (host.CapAdd || []).join(' '),
    privileged: !!host.Privileged, init: !!host.Init, tty: !!c.Tty,
  };
}

/** What the form does not show and therefore stays as it is. */
export function hidden(c) {
  const count = [(c.Env || []).filter((e) => !oneLine(e)).length, (c.HostConfig?.Mounts || []).filter((m) => !simpleMount(m)).length];
  return [count[0] && `${count[0]} mehrzeilige Umgebungsvariablen`, count[1] && `${count[1]} besondere Einbindungen (z. B. tmpfs)`].filter(Boolean);
}

/** Body of `create` for the values of the form; everything else is taken from `base`. */
export function fromForm(v, base = {}) {
  const c = structuredClone(base);
  const host = c.HostConfig = c.HostConfig || {};
  const set = (o, key, value) => { if (value === '' || value === undefined || (Array.isArray(value) && !value.length)) delete o[key]; else o[key] = value; };
  c.name = v.name;
  c.Image = v.image;
  const bindings = parsePorts(v.ports);
  c.ExposedPorts = Object.fromEntries([...Object.keys(c.ExposedPorts || {}).filter((p) => !host.PortBindings?.[p]), ...Object.keys(bindings)].map((p) => [p, {}]));
  host.PortBindings = bindings;
  host.Binds = parseBinds(v.volumes);
  host.Mounts = (host.Mounts || []).filter((m) => !simpleMount(m));
  c.Env = [...parsePairs(v.env).map(([k, x]) => (x === null ? k : `${k}=${x}`)), ...(c.Env || []).filter((e) => !oneLine(e))];
  c.Labels = { ...Object.fromEntries(Object.entries(c.Labels || {}).filter(([, x]) => !oneLine(x))), ...Object.fromEntries(parsePairs(v.labels).map(([k, x]) => [k, x ?? ''])) };
  if (v.restart !== (host.RestartPolicy?.Name || 'no')) host.RestartPolicy = { Name: v.restart };
  // a command that was removed on purpose (null) stays removed
  if (v.command !== joinWords(c.Cmd)) set(c, 'Cmd', splitWords(v.command));
  if (v.entrypoint !== joinWords(c.Entrypoint)) set(c, 'Entrypoint', splitWords(v.entrypoint));
  set(c, 'User', v.user);
  set(c, 'WorkingDir', v.workdir);
  set(c, 'Hostname', v.hostname);
  host.NanoCpus = Math.round(Number(v.cpus || 0) * 1e9);
  if (Number(v.memory || 0) !== (host.Memory ? Math.round(host.Memory / MIB) : 0)) Object.assign(host, { Memory: Number(v.memory || 0) * MIB, MemorySwap: 0 });
  host.Devices = parseDevices(v.devices);
  host.CapAdd = splitWords(v.caps.replaceAll(',', ' ')).map((x) => x.toUpperCase());
  Object.assign(host, { Privileged: v.privileged });
  if (v.init !== !!host.Init) host.Init = v.init;
  if (v.tty !== !!c.Tty) Object.assign(c, { Tty: v.tty, OpenStdin: v.tty });
  if (v.network !== networkOf(c)) {
    const nets = { ...c.NetworkingConfig?.EndpointsConfig };
    delete nets[networkOf(c)];
    host.NetworkMode = v.network;
    if (special(v.network)) delete c.Hostname;
    c.NetworkingConfig = { EndpointsConfig: special(v.network) ? {} : nets };
  }
  return c;
}

/** The settings for a second container beside the first one. */
export function duplicate(base) {
  const c = structuredClone(base);
  c.name = `${base.name}-kopie`;
  c.Labels = Object.fromEntries(Object.entries(c.Labels || {}).filter(([k]) => !k.startsWith('com.docker.compose.')));
  c.HostConfig.Binds = (c.HostConfig.Binds || []).filter((b) => !isAnonymous(b.split(':')[0]));
  c.NetworkingConfig = { EndpointsConfig: Object.fromEntries(Object.keys(c.NetworkingConfig?.EndpointsConfig || {}).map((name) => [name, {}])) };
  return c;
}

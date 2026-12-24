// Networks and addresses a firewall knows, for the plugin „IP-Übersicht“

import { inNet, ipv4Net, isIp4 } from '../util.js';

export async function addresses(fw) {
  const quiet = (name) => fw.reload(name).catch(() => []);
  const [ifs, servers, mappings, leases, vlans] = await Promise.all([fw.reload('interfaces'), ...['dhcp', 'mappings', 'leases', 'vlans'].map(quiet)]);
  const dynamic = ifs.some((i) => i.enable && (i.dialin || !['static', 'none'].includes(i.typev4)));
  const current = dynamic ? (await fw.overview().catch(() => ({}))).interfaces || [] : [];
  const [networks, hosts] = [[], []];
  for (const i of ifs.filter((x) => x.enable)) {
    const address = i.typev4 === 'static' && i.ipaddr ? `${i.ipaddr}/${i.subnet}` : current.find((c) => c.if === i.if)?.address;
    const [ip, bits] = String(address || '').split('/');
    if (!isIp4(ip)) continue;
    const cidr = bits && ipv4Net(address);
    const dhcp = servers.filter((s) => s.enable && s.range_from && cidr && inNet(s.range_from, cidr));
    const vlan = vlans.find((v) => v.name === i.if)?.tag || Number(/\.(\d+)$/.exec(i.if)?.[1]) || null;
    if (cidr) networks.push({ cidr, name: i.descr, where: `${fw.kind.title} · ${fw.name}`, vlan, gateway: dhcp.length ? dhcp.map((s) => s.gateway).find(isIp4) || ip : undefined, pool: dhcp.map((s) => [s.range_from, s.range_to || s.range_from]) });
    hosts.push({ ip, name: fw.name, kind: 'firewall', id: `${fw.kind.id}/${fw.id}`, detail: `${fw.kind.title} · ${i.descr}`, vlan, href: `#${fw.page('interfaces')}` });
  }
  const device = (row, ip, kind, detail) => ({ ip, mac: row.mac || undefined, name: row.hostname || row.descr || row.mac || '', kind, detail: `${detail} · ${fw.name}`, href: `#${fw.page('dhcp')}` });
  hosts.push(...mappings.filter((m) => m.ipaddr).map((m) => device(m, m.ipaddr, 'reservation', 'Reservierung')));
  hosts.push(...leases.filter((l) => l.state === 'active').map((l) => device(l, l.ip, 'lease', 'DHCP')));
  return { networks, hosts };
}

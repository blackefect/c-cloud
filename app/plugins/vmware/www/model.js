// VMware: addresses of an inventory for the plugin „IP-Übersicht“

import { ipv4Net } from '/assets/js/util.js';

const bits = (mask) => mask.split('.').reduce((n, part) => n + Number(part).toString(2).replace(/0/g, '').length, 0);

export function addresses(entry, data) {
  const [networks, hosts] = [[], []];
  const vlanOf = (name) => data.networks.find((n) => n.name === name)?.vlan || null;
  for (const host of data.hosts) {
    for (const nic of host.nics.filter((n) => n.ip && n.netmask)) {
      networks.push({ cidr: ipv4Net(`${nic.ip}/${bits(nic.netmask)}`), name: nic.network, where: `${host.name} (${nic.name})`, vlan: nic.vlan });
      hosts.push({ ip: nic.ip, name: host.name, kind: 'node', detail: `ESXi · ${nic.name}`, mac: nic.mac, href: `#/vmware/${entry.id}/hosts` });
    }
  }
  for (const vm of data.vms) {
    for (const nic of vm.nics) {
      for (const { ip } of nic.ips) {
        hosts.push({ ip, name: vm.name, kind: 'vmware', detail: ['VMware', nic.network, vlanOf(nic.network) && `VLAN ${vlanOf(nic.network)}`].filter(Boolean).join(' · '), mac: nic.mac, href: `#/vmware/${entry.id}/vm/${encodeURIComponent(vm.id)}` });
      }
    }
  }
  return { networks, hosts };
}

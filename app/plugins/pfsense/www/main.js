// pfSense: what this kind of firewall adds to the appliance

import { h } from '/assets/js/ui.js';
import { firewallPlugin } from '/assets/js/firewalls/client.js';

const PACKAGE = 'https://github.com/pfrest/pfSense-pkg-RESTAPI';

export default firewallPlugin({
  id: 'pfsense', title: 'pfSense', certificates: 'System → Zertifikate',
  setup: () => h('div', null,
    'Auf der pfSense muss das Paket ', h('a', { href: PACKAGE, target: '_blank', rel: 'noopener' }, 'pfSense-pkg-RESTAPI'), ' (Version 2) installiert sein. ',
    'Danach unter System → REST API die Anmeldung per API-Schlüssel („API Key“) erlauben und unter „Keys“ einen Schlüssel erstellen.'),
  credentials: [{
    name: 'key', label: 'API-Schlüssel', help: 'Hat die Rechte des Benutzers, der ihn erstellt hat. Er bleibt auf der Appliance und wird nie an den Browser übertragen.',
  }],
  floating: true,
  otherInterfaces: [['openvpn', 'OpenVPN'], ['enc0', 'IPsec']],
  icmpTypes: [['trace', 'Traceroute']],
  natReflection: [['purenat', 'Ja, reines NAT'], ['enable', 'Ja, NAT und Proxy'], ['disable', 'Nein']],
  aliasDetail: true, dnsAddresses: 32, dhcpServer: true, interfaceLock: false, vlansAtOnce: true,
});

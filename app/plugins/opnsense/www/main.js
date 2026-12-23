// OPNsense: what this kind of firewall adds to the appliance

import { h } from '/assets/js/ui.js';
import { firewallPlugin } from '/assets/js/firewalls/client.js';

export default firewallPlugin({
  id: 'opnsense', title: 'OPNsense', certificates: 'System → Trust → Certificates',
  setup: () => h('div', null,
    'Benötigt wird OPNsense 26.1 oder neuer, ein Zusatzpaket ist nicht nötig. Unter System → Access → Users beim gewünschten Benutzer einen API-Schlüssel erstellen: ',
    'Die heruntergeladene Datei enthält „key“ und „secret“. Der Benutzer braucht das Recht „All pages“ oder die in der README genannten Einzelrechte.'),
  credentials: [
    { name: 'key', label: 'API-Key', help: 'Der Wert hinter „key=“ in der heruntergeladenen Datei' },
    { name: 'secret', label: 'API-Secret', help: 'Der Wert hinter „secret=“. Beide bleiben auf der Appliance und werden nie an den Browser übertragen.' },
  ],
  floating: false,
  otherInterfaces: [],
  icmpTypes: [],
  natReflection: [['purenat', 'Ja'], ['disable', 'Nein']],
  aliasDetail: false, dnsAddresses: 1, dhcpServer: false, interfaceLock: true, vlansAtOnce: false,
});

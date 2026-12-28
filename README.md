# PVE Cloud Appliance 2.0

Zentrale Verwaltung für Proxmox-VE-Hosts und -Cluster nach dem Vorbild der vCenter Server
Appliance – als **Docker-Container**: Self-Service-Oberfläche, eigenes Single Sign-on mit 2FA,
Inventar über mehrere Hosts/Cluster, Platzierungsempfehlung, Migration zwischen Hosts, Mandanten.
Weitere Funktionen lädt der [Plugin-Store](#plugins) nach: Docker, VMware, pfSense, OPNsense,
Proxmox Backup Server, eine Übersicht aller IP-Adressen und eigene Designs.

Von außen wird **nur die IP-Adresse** vergeben – durch den Container-Host. Alle weiteren
Einstellungen (Administrator, Name, Zertifikat, erster Proxmox-VE-Host) nimmt der
**Einrichtungsassistent der Weboberfläche** beim ersten Start auf. Er läuft nur ein einziges Mal.

## Bereitstellen

### A) Auf einem Proxmox-VE-Host – Docker-Host wird mit angelegt

```sh
git clone git@github.com:blackefect/c-cloud.git && cd c-cloud
deploy/create-docker-host.sh --ip 172.20.40.252/24 --gw 172.20.40.1
```

Das Skript legt einen unprivilegierten Debian-13-Container mit Docker an (768 MiB RAM, 8 GiB,
`nesting`/`keyctl`), überträgt den Code, baut das Image und startet die Appliance. Die Adresse des
Containers ist die Adresse der Appliance. Optionen: `--help`.

### B) Auf einem vorhandenen Docker-Host

Voraussetzungen: Docker mit Compose (Debian: `apt install docker.io docker-cli docker-buildx docker-compose`).

```sh
git clone git@github.com:blackefect/c-cloud.git && cd c-cloud
./deploy.sh
```

oder ohne Klon direkt aus dem privaten Repository (Fine-grained Token mit „Contents: Read-only“
für nur dieses Repository, abgelegt mit `install -m 0600 /dev/stdin /root/.github-token`):

```sh
curl -fsSL -H "Authorization: Bearer $(cat /root/.github-token)" \
  https://raw.githubusercontent.com/blackefect/c-cloud/main/deploy.sh \
  | bash -s -- --token-file /root/.github-token
```

`deploy.sh` baut das Image `pve-cloud-appliance:<version>`, legt `/opt/pve-cloud/docker-compose.yml`
und `.env` an und startet den Container `pve-cloud` (HTTPS auf Port 443, HTTP 80 leitet auf HTTPS
um, Daten im Volume `pve-cloud-data`). Nur eine bestimmte Adresse des Docker-Hosts verwenden:
`--bind 172.20.40.252`; andere Ports: `--https-port`, `--http-port`. Am Ende zeigt es Adresse,
Zertifikats-Fingerabdruck und den Einrichtungscode.

Ohne Skript geht es auch von Hand:

```sh
docker build -t pve-cloud-appliance .
docker run -d --name pve-cloud --restart unless-stopped -p 443:8443 -p 80:8080 \
  -v pve-cloud-data:/data --read-only --tmpfs /tmp --cap-drop ALL \
  --security-opt no-new-privileges pve-cloud-appliance
docker logs pve-cloud          # Einrichtungscode
```

## Ersteinrichtung

1. `https://<IP-Adresse>/` öffnen und das selbst signierte Zertifikat bestätigen.
2. **Einrichtungscode** eingeben (`docker logs pve-cloud`; er schützt die frische Appliance davor,
   dass jemand anderes im Netz sie zuerst einrichtet) und den ersten Administrator anlegen –
   oder **„Aus Sicherung wiederherstellen“** wählen.
3. Der Assistent fragt nacheinander ab: Name der Appliance · Adressen und Zertifikat (selbst
   signiert für die angegebenen Namen/IPs oder eigenes Zertifikat) · ersten Proxmox-VE-Host oder
   -Cluster (kann übersprungen werden) · Abschluss.

Danach erscheint der Assistent nicht mehr; alle Einstellungen lassen sich unter **Appliance** und
**Hosts & Cluster** ändern.

## Aktualisieren

Oberfläche → **Verwaltung → Appliance → Aktualisierung**: „Nach Updates suchen“ lädt den aktuellen Stand
aus dem GitHub-Repository dieses Projekts (Zweig `main`), „Jetzt aktualisieren“ installiert ihn. Die
Appliance und ihre Plugins werden zusammen aktualisiert; gibt es nur neue Plugins, läuft die Appliance
dabei weiter.

* Es ändert sich nichts von selbst. Gesucht und installiert wird nur auf Knopfdruck, und nur mit
  `Sys.Modify` auf „Gesamt“.
* Die neue Version startet zuerst zur Probe mit einer Kopie der Daten. Danach startet die Appliance neu,
  das dauert wenige Sekunden. Instanzen laufen weiter; Uploads und offene Konsolen werden unterbrochen.
* Startet die neue Version trotzdem nicht, läuft automatisch wieder die bisherige. Mit „Zurück zu …“
  kommen Sie auch später zur vorherigen Version.
* Ohne Internetzugang oder mit `{"plugin_catalog": ""}` in `/data/config.json` bleibt der Weg über
  `deploy.sh`.

Auf dem Docker-Host geht es weiterhin so. Dabei wird das Image neu gebaut und der Container neu erstellt;
Volume, Benutzer, Hosts und Einstellungen bleiben erhalten:

```sh
cd c-cloud && git pull && ./deploy.sh --update
```

Nötig ist das nur in zwei Fällen: einmal, um von einer Version vor 2.10.0 zu kommen, und wenn eine neue
Version ein neues Container-Image braucht. Dann steht der Befehl in der Oberfläche. Nach `deploy.sh`
läuft immer die Version des Images, auch wenn vorher eine andere über die Oberfläche installiert war.

## Weitere Hosts und Cluster

**Hosts & Cluster** zeigt alles, was mit der Appliance verbunden ist, in einer Tabelle: Proxmox-VE-Cluster
mit ihren Hosts und die Geräte der [Plugins](#plugins), jeweils mit Status und Version. Ein Klick auf eine
Zeile öffnet immer die Seite des Eintrags in der Appliance; Rechtsklick oder **…** zeigt die Aktionen,
darunter die eigene Weboberfläche des Geräts.

Oberfläche → **Hosts & Cluster → Hinzufügen → Proxmox-VE-Host oder -Cluster** (ohne Plugins mit Geräten
direkt **Host hinzufügen**): Adresse, Zertifikat prüfen, mit `root@pam`
(Passwort, ggf. 2FA) oder einem API-Token anmelden. Das Passwort wird nur für die Einrichtung
verwendet und nicht gespeichert. Ohne Passwort-Eingabe: auf dem Host `deploy/register-host.sh`
ausführen und das ausgegebene Token verwenden. Der Docker-Host muss die Hosts auf Port 8006
erreichen.

Ein Cluster wird als **eine** Verbindung eingetragen; die Appliance kennt alle Knoten und weicht
automatisch auf einen anderen Knoten aus, wenn einer ausfällt. Jeder Host bzw. Cluster kann nur von
einer Appliance verwaltet werden (Kennzeichnung am Dienstkonto, Übernahme ist ausdrücklich möglich).

## Netze benennen

Unter **Netzwerke → Netze** stehen alle Netze, an die sich Instanzen anschließen lassen. Mit **Benennen**
bekommt jedes einen Namen, mit **Netz anlegen** entsteht ein weiteres, zum Beispiel für ein VLAN, das auf den
Hosts keine eigene Schnittstelle hat. Ein Netz besteht aus

* Name, VLAN-ID (nur hier einmal eingetragen) und den Bridges oder VNets, über die es erreichbar ist,
* auf Wunsch Subnetz, Gateway und einem Bereich, aus dem Adressen für Instanzen vorgeschlagen werden.

Beim Erstellen einer Instanz und in ihren Netzwerkkarten wird nur noch das Netz ausgewählt; ein VLAN-Tag
muss niemand mehr eintippen. Mit dem Plugin [IP-Übersicht](#ip-übersicht) erscheint dort auch die **nächste
freie IP-Adresse**. Sind Subnetz und Gateway bekannt, ist sie bereits eingetragen; wer lieber DHCP verwendet,
schaltet um. Wird eine vergebene Adresse eingegeben, nennt die Appliance das Gerät, das sie verwendet.

## Host-Wartung und Instanzordner

Auf der Host-Detailseite startet **Wartungsmodus** eine Drain-Migration. Sie wählen den Zielhost und,
bei Bedarf, den Ziel-Speicher sowie die Ziel-Bridge. Die Appliance verfolgt alle gestarteten Aufgaben;
der Host wird erst nach erfolgreichem Abschluss als wartungsbereit markiert. Während Drain und
Wartungsmodus wird der Host von Platzierungsempfehlungen ausgeschlossen und die Appliance lehnt neue
VMs/Container auf diesem Host ab. Schlägt eine Migration fehl, bleibt der Host gesperrt und die
Fehlerliste wird angezeigt. Nach Behebung kann der Wartungsmodus beendet werden.

Unter **Instanzen** wechselt **Baum** zwischen Tabellen- und Baumansicht. Ordner können beliebig
verschachtelt angelegt werden; Instanzen lassen sich aus der Tabelle oder direkt im Baum zuordnen.
Ordner und Zuordnungen werden pro SSO-Benutzer in der Appliance gespeichert.

## Plugins

Zusatzfunktionen liegen im **Plugin-Store** (Oberfläche → **Verwaltung → Plugins**) und werden dort
mit einem Klick installiert, aktualisiert und wieder entfernt, ohne Neustart der Appliance:

| Plugin | Funktion |
|---|---|
| [Docker](#docker) | alle Stacks und Container mehrerer Docker-Hosts in einer Liste, die Hosts wie in Portainer: Container, Compose-Stacks, Images, Volumes, Netzwerke, Konsole |
| [VMware](#vmware) | ESXi-Hosts und vCenter Server: VMs starten, stoppen und ändern, Snapshots, Hosts, Datastores |
| [IP-Übersicht](#ip-übersicht) | alle Netze und IP-Adressen auf einen Blick, doppelt vergebene Adressen, nächste freie Adresse beim Erstellen |
| [Designs](#designs) | fertige Designs für die Oberfläche und ein Editor für das eigene |
| [Proxmox Backup Server](#proxmox-backup-server) | Datastores, Sicherungen und Aufgaben, Wiederherstellung auf jedem Host |
| [pfSense](#pfsense-und-opnsense) | Firewall-Regeln mit Instanzen verknüpfen, Portweiterleitungen, DHCP, DNS … |
| [OPNsense](#pfsense-und-opnsense) | wie pfSense, für OPNsense ab 26.1 |

* Alle sind Teil der Appliance und brauchen **keinen Internetzugang**. „Nach Updates suchen“
  lädt zusätzlich den Online-Katalog aus dem GitHub-Repository dieses Projekts (Zweig `main`).
  Installierte Plugins ändern sich dabei nicht, sondern erst mit **Auf … aktualisieren** oder
  **Alle aktualisieren**. Dieselbe Suche findet auch neue Versionen der [Appliance](#aktualisieren).
* Plugins sind Programmcode mit den Rechten der Appliance. Installieren darf nur, wer `Sys.Modify`
  auf „Gesamt“ hat. Online-Katalog und
  Aktualisierung über die Oberfläche abschalten: `{"plugin_catalog": ""}` in `/data/config.json`.
* Beim Entfernen bleiben gespeicherte Zugangsdaten und Zuordnungen erhalten, außer man wählt ihr
  Löschen mit aus. Nach einer erneuten Installation ist dann alles wieder da.
* War vor der Aktualisierung auf 2.5.0 schon ein Backup Server eingetragen, ist dessen Plugin
  automatisch installiert.

## Docker

Plugin „Docker“ installieren, dann **Hosts & Cluster → Hinzufügen → Docker-Host**. Auf dem Host ist nichts
zu installieren; die Appliance spricht direkt mit seinem Docker-Dienst:

| Verbindung | Voraussetzung auf dem Host |
|---|---|
| **SSH** (empfohlen) | Benutzer `root` oder ein Mitglied der Gruppe `docker`. Der Dialog zeigt einen Befehl, der einmalig auszuführen ist. Er hinterlegt den Schlüssel der Appliance so, dass er nur den Zugriff auf Docker erlaubt, kein Anmelden |
| **TLS** | Docker-Dienst mit `--tlsverify` auf einem TCP-Port (meist 2376); gebraucht werden `cert.pem` und `key.pem` eines Clients |
| **Unverschlüsselt** | Docker-Dienst auf einem TCP-Port (meist 2375). Wer ihn erreicht, hat ohne Anmeldung volle Kontrolle über den Host – nur in einem abgeschotteten Netz |

* **Docker** im Menü zeigt die Stacks und Container aller Hosts in einer Liste, wie „Instanzen“ die VMs:
  mit Art, Host, Status, Ports, IP-Adresse und Auslastung, nach Art, Status und Host gefiltert. Ein Stack
  ist eine eigene Zeile mit blauem Symbol; der Pfeil davor klappt seine Container auf, sein Name öffnet
  seine Seite. Die Suche findet auch Container in zugeklappten Stacks. Auswahl und „Alle aktualisieren“
  wirken über alle Hosts. Antwortet ein Host nicht, steht das über der Liste.
* Die **Docker-Hosts** selbst stehen unter „Hosts & Cluster“ und „Hosts“. Ihre Seite enthält Übersicht,
  Stacks, Images, Volumes und Netzwerke.
* **Container** erstellen, starten, stoppen, bearbeiten und duplizieren; Protokoll live, Auslastung,
  Prozesse und eine Konsole im Browser. Startet ein geänderter Container nicht, läuft der alte weiter.
* **Aktualisieren mit einem Klick**: Gibt es ein neueres Image, erscheint beim Container der Knopf
  „Aktualisieren“. Er lädt das Image und ersetzt den Container; Einstellungen, Volumes und Netzwerke
  bleiben. Beendet sich die neue Version gleich nach dem Start, kommt die alte zurück. Mehrere Container
  aktualisiert die Auswahl oder „Alle aktualisieren“. Gesucht wird die neueste Fassung desselben Tags:
  Aus `nginx:1.27` wird nicht `nginx:1.28`, das Tag ändert „Bearbeiten“. Die Registries werden höchstens
  alle sechs Stunden gefragt, sofort mit „Auf Updates prüfen“. Alte Images entfernt „Images → Aufräumen“.
* **Stack aktualisieren** bringt mit einem Klick alle Container eines Stacks auf den neuesten Stand. Erst
  werden alle Images geladen; fehlt eines, bleibt der ganze Stack, wie er ist. Dann werden die Container in
  der Reihenfolge ihrer Abhängigkeiten (`depends_on`) ersetzt. Das geht auch bei Stacks aus Portainer und
  bei gestoppten Stacks, die dabei gestoppt bleiben. Selbst gebaute und auf einen Digest festgelegte
  Images werden übersprungen. Änderungen an der Compose-Datei übernimmt erst „Stack bereitstellen“.
* **Stacks**: Compose-Datei und `.env` im Browser bearbeiten und bereitstellen. Die Dateien liegen auf
  dem Docker-Host, für neue Stacks unter `/opt/stacks/<name>`. Stacks, die auf der Kommandozeile
  gestartet wurden, erscheinen ebenfalls und lassen sich in ihrem Ordner bearbeiten. Stacks aus Portainer
  lassen sich aktualisieren, starten, stoppen und entfernen; ihre Dateien verwaltet Portainer selbst.
* **Images, Volumes, Netzwerke**: laden, anlegen, löschen, aufräumen. Anmeldungen für private
  Registries stehen auf der Seite „Übersicht“ des Hosts.
* Lesen darf, wer `Sys.Audit` auf „Gesamt“ hat, aber ohne Werte von Umgebungsvariablen. Protokolle,
  Konsole, Stack-Dateien und alle Änderungen erfordern `Sys.Modify`: Wer Docker steuert, hat praktisch
  root-Rechte auf dem Host.
* Läuft die Appliance selbst auf einem verbundenen Docker-Host, schützt sie ihren eigenen Container
  vor dem Stoppen, Löschen und Ersetzen.
* Für Stacks startet die Appliance auf dem Host kurzzeitig einen Hilfscontainer (Image `docker:cli`),
  der den Ordner des Stacks liest und `docker compose` ausführt. Der Host muss dieses Image laden können.

Die Konsole verwendet [xterm.js](https://xtermjs.org) (MIT-Lizenz, liegt dem Plugin bei).

## VMware

Plugin „VMware“ installieren, dann **VMware → VMware-Host hinzufügen**: Adresse eines ESXi-Hosts oder
vCenter Servers (ab Version 6.5), Zertifikat prüfen, Benutzer und Passwort. Bei einem vCenter
erscheinen alle Hosts und virtuellen Maschinen, die der Benutzer sehen darf.

* VMs starten, herunterfahren, neu starten und anhalten; vCPU, Arbeitsspeicher, Name und Notizen
  ändern; Snapshots erstellen, zurücksetzen und löschen
* Hosts mit Auslastung und Wartungsmodus, Datastores mit freiem Platz, Netzwerke mit VLAN
* Was möglich ist, bestimmen die Rechte des eingetragenen Benutzers. Kostenlose ESXi-Versionen erlauben
  über die Schnittstelle nur lesenden Zugriff.
* Nach einem abgelehnten Passwort versucht es die Appliance nicht erneut, damit vSphere das Konto nicht
  sperrt. Das neue Passwort unter **Verbindung bearbeiten** eintragen.

## IP-Übersicht

Plugin „IP-Übersicht“ installieren, dann **Netzwerk → IP-Übersicht**. Die Seite zeigt jedes Netz mit
seinem Adressplan, alle Adressen mit Name, Herkunft und MAC-Adresse und zu jedem Netz die nächste freie
Adresse außerhalb der DHCP-Bereiche. Doppelt vergebene Adressen stehen ganz oben.

* Quellen sind die Proxmox-VE-Hosts mit ihren Instanzen und SDN-Netzen sowie die Plugins pfSense,
  OPNsense (Schnittstellen, Reservierungen, vergebene DHCP-Adressen), VMware und Docker, soweit
  installiert und verbunden.
* Bei virtuellen Maschinen kommt die Adresse vom **QEMU-Gast-Agent**, sonst aus Cloud-Init oder vom
  DHCP-Server einer verbundenen Firewall. Fehlt alles, steht die VM unter „Instanzen ohne Adresse“.
* Docker-Netze sind ausgeblendet, die der Docker-Hosts ebenso wie die innerhalb von Instanzen. Der
  Schalter **Docker-Netze anzeigen** blendet sie ein.
* Mit **Eintragen** lassen sich Netze und Geräte ergänzen, die keine Quelle kennt, etwa Drucker und
  Switches. Jede Adresse und jedes Netz kann einen Namen und eine Notiz haben. Die Namen der Netze sind
  dieselben wie unter [Netzwerke → Netze](#netze-benennen).
* Eine Adresse, die gerade an eine neue Instanz vergeben wurde, gilt sofort als belegt. Mehrere Instanzen
  nacheinander bekommen so verschiedene Adressen.
* Das Netz wird nicht abgesucht. Unbekannte Geräte fehlen also, und eine als frei angezeigte Adresse
  kann von einem solchen Gerät belegt sein.

## Designs

Plugin „Designs“ installieren, dann **Verwaltung → Designs**. Zur Auswahl stehen fertige Designs, jeweils
hell und dunkel. **Eigenes Design anlegen** öffnet den Editor für Farben, Kopfzeile, Ecken und Schrift;
die Oberfläche zeigt jede Änderung sofort. Ein Design gilt zunächst nur im eigenen Browser. Auf Wunsch
wird es zur Vorgabe für alle, auch für Mandanten und die Anmeldeseite.

## Proxmox Backup Server

Plugin „Proxmox Backup Server“ installieren, dann **Hosts & Cluster → Hinzufügen**: Adresse,
Zertifikat prüfen, API-Token des PBS angeben. Danach zeigt die Appliance Datastores, Sicherungen und
Aufgaben, startet Prüfung und Speicherbereinigung und bindet Datastores als Speicher auf den Hosts
ein. Sicherungen lassen sich so auch auf einem anderen Host oder Cluster wiederherstellen. Einen neuen
Token oder eine neue Adresse unter **Verbindung bearbeiten** eintragen.

## pfSense und OPNsense

Beide Plugins sind gleich aufgebaut. Der Reiter **Regeln** zeigt sofort alle Regeln der Firewall,
gegliedert nach Schnittstelle, und zu jeder Regel die Instanzen, die sie betrifft:

* **Blau** sind Instanzen, mit denen die Regel verknüpft ist: über **Verknüpfen** in der Zeile, im
  Regel-Dialog oder automatisch, wenn eine Instanz als Quelle oder Ziel ausgewählt wird. Beim
  Verknüpfen kann die Adresse der Instanz gleich als Quelle oder Ziel in die Regel eingetragen werden.
* **Grau** sind Instanzen, deren IP-Adresse in der Regel vorkommt, direkt oder über einen Alias.
* **Gelb** warnt: Die verknüpfte Regel enthält eine andere Adresse als die der Instanz.

Jede Instanz hat dazu den Reiter **Externe Firewall** mit ihren Regeln und Portweiterleitungen auf
allen verbundenen Firewalls. Dort lassen sich Regeln anlegen und vorhandene verknüpfen. Unter
**Ressourcen → Netzwerkkarte → …** gibt es außerdem Regel, Portweiterleitung, DHCP-Reservierung und
DNS-Eintrag; Name, MAC- und IP-Adresse sind schon eingetragen.

Verwalten lassen sich auch Portweiterleitungen, Aliase, DHCP-Server und Reservierungen, DNS-Einträge,
Schnittstellen, VLANs und Dienste. Änderungen werden wie auf der Firewall selbst erst gespeichert und
dann über **Jetzt anwenden** aktiv. Dienste wirken sofort, auf der pfSense auch VLANs und das Löschen
einer Schnittstelle.

* Eine Verknüpfung ist eine Zuordnung in der Appliance; auf der Firewall ändert sie nichts. Ändert sich
  die IP-Adresse einer Instanz, passt die Appliance die Regel nicht selbst an, sondern weist darauf hin.
* Adressen kennt die Appliance von laufenden Instanzen (VMs mit QEMU-Gast-Agent, Container) und aus
  fest eingetragenen IP-Konfigurationen.
* Ansehen erfordert `Sys.Audit`, Ändern `Sys.Modify` auf „Gesamt“; Mandanten haben keinen Zugriff.
* Die Regel, die der Appliance selbst den Zugriff auf die Firewall erlaubt, nicht sperren. Antwortet
  die Firewall nach dem Anwenden nicht mehr, meldet die Appliance das.

### pfSense verbinden

pfSense bringt keine API mit. Das Plugin nutzt das Community-Paket
[pfSense-pkg-RESTAPI](https://github.com/pfrest/pfSense-pkg-RESTAPI) (Version 2). Es stammt nicht von
Netgate und muss **nach jedem Update der pfSense neu installiert werden**.

1. Auf der pfSense (Diagnostics → Command Prompt oder SSH) das zur eigenen Version passende Paket
   von der [Release-Seite](https://github.com/pfrest/pfSense-pkg-RESTAPI/releases) installieren, z. B.:

   ```sh
   pkg-static add https://github.com/pfrest/pfSense-pkg-RESTAPI/releases/latest/download/pfSense-2.8.1-pkg-RESTAPI.pkg
   ```

2. **System → REST API → Settings**: bei den Anmeldeverfahren „API Key“ erlauben. „Read Only“ darf
   nur eingeschaltet sein, wenn die Appliance nichts ändern soll.
3. **System → REST API → Keys**: Schlüssel erstellen. Er hat die Rechte des Benutzers, der ihn anlegt.
4. Appliance → **pfSense → pfSense hinzufügen**: Adresse eingeben, Fingerabdruck des Zertifikats
   vergleichen, Schlüssel eintragen.

Einwahlverbindungen (PPPoE, PPTP, L2TP) kennt die REST-API nicht. Die Appliance sperrt ihre
Bearbeitung, damit die Zugangsdaten nicht verloren gehen.

### OPNsense verbinden

Benötigt wird **OPNsense 26.1 oder neuer**; die API ist eingebaut.

1. **System → Access → Users**: beim gewünschten Benutzer einen API-Schlüssel erstellen. Die
   heruntergeladene Datei enthält `key` und `secret`.
2. Der Benutzer braucht das Recht „All pages“ oder diese Einzelrechte: Lobby: Dashboard ·
   Firewall: Rules · Firewall: NAT: Destination NAT · Firewall: Alias: Edit · Interfaces: Assign
   network ports · Interfaces: VLAN · Services: DHCP: Kea(v4) bzw. Services: Dnsmasq DNS/DHCP:
   Settings · Services: Unbound · Status: Interfaces · Status: Services · System: Gateways.
3. Appliance → **OPNsense → OPNsense hinzufügen**: Adresse eingeben, Fingerabdruck vergleichen,
   Schlüssel eintragen.

* Bearbeitet werden die Regeln der neuen Regelseite (in 26.1 „Rules [new]“, später „Rules“). Regeln
  der bisherigen Regelseite und automatische Regeln werden angezeigt, lassen sich aber nur auf der
  OPNsense ändern.
* Schnittstellen lassen sich ab OPNsense 26.7 bearbeiten, vorher nur ansehen.
* DHCP: Kea oder Dnsmasq, je nachdem, was auf der OPNsense eingeschaltet ist.

## Anmeldung und Berechtigungen (SSO)

* Eigene Benutzer und Gruppen der Appliance, Passwörter mit scrypt, optional TOTP (2FA) mit
  Wiederherstellungscodes.
* Rollen und Berechtigungen auf **Gesamt / Verbindung / Host / Instanz / Speicher / Projekt /
  Netzwerkzone** (Oberfläche → Zugriff (SSO)).
* Die Appliance spiegelt Benutzer, Gruppen, Rollen und Berechtigungen auf jeden verbundenen Host
  (Realm `pvecloud`, Gruppen `sso-*`) und arbeitet dort mit einem Token pro Benutzer. Proxmox VE
  setzt die Berechtigungen also selbst durch, auch für Konsolen.

## Sicherung

* Oberfläche → **Appliance → Sicherung herunterladen**: verschlüsselte Datei (`.pvecbak`) mit der
  kompletten Konfiguration. Wiederherstellen: neuen Container mit leerem Volume starten und im
  Einrichtungsassistenten „Aus Sicherung wiederherstellen“ wählen.
* Zusätzlich das Docker-Volume `pve-cloud-data` bzw. den Docker-Host sichern (z. B. per
  Proxmox-Backup, wenn er ein Proxmox-Gast ist).

Die Instanzen laufen unabhängig von der Appliance weiter; fällt sie aus, sind die Hosts weiter über
ihre eigene Oberfläche (Port 8006) erreichbar.

## Betrieb

| | |
| --- | --- |
| Container | `pve-cloud`, Image `pve-cloud-appliance:<version>` (Alpine, Python 3.13, ~50 MB); nach einer Aktualisierung über die Oberfläche ist die laufende Version neuer als das Image |
| Daten | Volume `pve-cloud-data` → `/data` |
| Ports | 443 → 8443 (HTTPS), 80 → 8080 (Weiterleitung) |
| Protokoll | `docker logs pve-cloud` |
| Steuerung | `cd /opt/pve-cloud && docker compose restart \| down \| up -d` |
| Sicherheit | UID 10001, schreibgeschützt, keine Capabilities, `no-new-privileges`, Healthcheck |

## Entwicklung

* `python3 -I tests/run.py` – Unit- und Integrationstests (gegen simulierte Proxmox-Hosts, Backup Server,
  Firewalls, VMware- und Docker-Hosts, ohne Netz)
* Architektur: `ARCHITEKTUR.md`

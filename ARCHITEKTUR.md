# PVE Cloud Appliance – Architektur (Version 2)

Die Konsole läuft als eigene **Appliance in einem Docker-Container** und verwaltet von dort
beliebig viele Proxmox-VE-Hosts und -Cluster – nach dem Vorbild von VMware vCenter (VCSA).
Von außen wird nur die IP-Adresse vorgegeben (die des Docker-Hosts); alle weiteren Einstellungen
erfolgen beim ersten Start im Einrichtungsassistenten der Weboberfläche.

```
 Browser ──HTTPS:443──▶ Docker-Host ──▶ Container „pve-cloud“ (Port 8443, Volume /data)
                          ├─ SSO: eigene Benutzer, Gruppen, Rollen, Berechtigungen, TOTP
                          ├─ Inventar: Verbindungen (Cluster / Einzelhost), Cache, Platzierung
                          ├─ API-Gateway /api2/json/* ──▶ Host-API mit Token des Benutzers
                          └─ Synchronisation ──────────▶ Realm, Benutzer, Gruppen, Rollen, ACLs
                                                          auf jedem verbundenen Host/Cluster
```

## Begriffe

| vCenter | PVE Cloud Appliance |
|---|---|
| vCenter Server Appliance | PVE Cloud Appliance (Docker-Container) |
| vSphere SSO-Domäne | SSO der Appliance (`/data/sso.json`) |
| Rechenzentrum | Inventar-Wurzel „Rechenzentrum“ |
| Cluster / Host hinzufügen | Verbindung: ein PVE-Cluster oder ein Einzelhost |
| vpxuser | Dienstkonto `appliance@pvecloud` mit Token `!svc` je Verbindung |
| Berechtigung auf Objekt | SSO-ACL auf Inventarpfad, wird als PVE-ACL synchronisiert |
| DRS (Erstplatzierung) | Platzierungsempfehlung beim Erstellen |
| vMotion zwischen vCentern/Hosts | Migration im Cluster bzw. `remote_migrate` zwischen Verbindungen |
| Stage-2-Setup der VCSA | Einrichtungsassistent beim ersten Start |
| Datei-basierte Sicherung der VCSA | verschlüsselte Konfigurationssicherung (Seite „Appliance“) |
| VAMI (Port 5480) | Seite „Appliance“ |

## Anmeldung und Rechte

* Benutzer melden sich an der Appliance an (Benutzername + Passwort, optional TOTP).
  Sitzungscookie `PVECloudAuth` (HttpOnly, HMAC-signiert, 2 h gültig, wird erneuert),
  CSRF-Token im Header `CSRFPreventionToken`.
* Für jede Verbindung legt die Synchronisation an:
  * Realm `pvecloud` vom Typ LDAP mit dem nicht auflösbaren Server `sso.invalid` – nur ein
    Namensraum. Diese Benutzer können sich auf Port 8006 **nicht** anmelden.
  * Benutzer `<name>@pvecloud` und Token `<name>@pvecloud!sso` (ohne Rechtetrennung). Das Token
    kennt nur die Appliance.
  * Gruppen `sso-<gruppe>` mit den Mitgliedern.
  * Eigene Rollen (gleicher Name) und die Mandantenrollen `CloudTenant`, `CloudTenantViewer`.
  * ACLs aus den SSO-Berechtigungen. Verwaltet werden nur ACLs von `@pvecloud`-Benutzern und
    `sso-*`-Gruppen; alle anderen Einträge des Hosts bleiben unberührt.
* Anfragen des Browsers an `/api2/json/...` leitet die Appliance mit dem Token des Benutzers an
  den richtigen Host weiter. **Proxmox VE prüft und filtert dadurch selbst** – die Appliance kann
  nie mehr, als der Benutzer auf dem Host darf.
* SSO-Inventarpfade → PVE-Pfade:

  | SSO-Pfad | PVE-Pfad | auf |
  |---|---|---|
  | `/` | `/` | allen Verbindungen |
  | `/pool/<p>` | `/pool/<p>` | allen Verbindungen (Mandanten, Projekte) |
  | `/c/<cid>` | `/` | Verbindung `<cid>` |
  | `/c/<cid>/nodes/<n>` | `/nodes/<n>` | `<cid>` |
  | `/c/<cid>/vms/<id>` | `/vms/<id>` | `<cid>` |
  | `/c/<cid>/storage/<s>` | `/storage/<s>` | `<cid>` |
  | `/c/<cid>/pool/<p>` | `/pool/<p>` | `<cid>` |
  | `/c/<cid>/sdn/zones/<z>[/<vnet>[/<vlan>]]` | gleich | `<cid>` |

* Rechte innerhalb der Appliance (gleiche Privilegnamen wie in PVE, ausgewertet auf `/`):
  `Permissions.Modify` → SSO und Mandanten verwalten, `Sys.Modify` → Verbindungen und
  Appliance verwalten, `Sys.Audit` → Inventar- und Appliance-Status sehen.
  Mandanten-Administratoren verwalten Benutzer, die nur in den Gruppen ihres Mandanten sind.

## Routing im Gateway

| Pfad | Ziel |
|---|---|
| `/nodes/<node>/...` | Verbindung, zu der der Knoten gehört (Knotennamen sind im Inventar eindeutig) |
| `GET /nodes`, `/cluster/resources`, `/cluster/tasks`, `/cluster/status` | alle Verbindungen, zusammengeführt (Feld `connection`) |
| `GET /cluster/nextid` | freie VMID der gewählten Verbindung (Header, Zielhost); dieselbe VMID darf auf mehreren Clustern vorkommen, eine Instanz ist deshalb immer durch Verbindung **und** VMID bestimmt |
| `/pools...` | Verbindung aus Header `X-PVE-Connection`, sonst Verbindung der genannten VMIDs; `GET /pools` zusammengeführt |
| übrige `/cluster/...`, `/storage...` | Verbindung aus Header `X-PVE-Connection`, bei nur einer Verbindung diese |
| `/access/...` | gesperrt (außer `GET /access/permissions`) – Benutzer und Rechte verwaltet das SSO |
| `/console`, `/novnc/`, `/xtermjs/` | Host des Knotens; Benutzername und CSRF-Token werden in die Konsolenseite eingesetzt |

## Verbindungen (Hosts / Cluster hinzufügen)

1. Zertifikat abrufen und Fingerabdruck (SHA-256) bestätigen lassen; danach wird er für jeden
   Endpunkt festgehalten (Pinning). Weitere Knoten eines Clusters werden über
   `/nodes/<n>/certificates/info` des bereits vertrauten Endpunkts übernommen.
2. Einmalige Anmeldung als `root@pam` (Passwort wird nicht gespeichert) oder mit einem
   vorhandenen Admin-Token.
3. Prüfen: Knotennamen kollidieren nicht mit dem Inventar.
4. Dienstkonto, Realm und Token anlegen, dann synchronisieren.

Ein Cluster ist eine Verbindung mit mehreren Endpunkten; fällt einer aus, wird der nächste genutzt.
Ein Inventar-Cache (alle 10 s `/cluster/resources` je Verbindung über das Dienstkonto) liefert
Knoten→Verbindung, VMID→Verbindung, Platzierung, Verbrauch der Mandanten und den Status.

## Mandanten

Wie Version 1.1, aber verbindungsübergreifend: SSO-Gruppen `<id>-admins|members|viewers`,
Pool `<id>` auf jeder Verbindung des Mandanten, ACLs als SSO-Berechtigungen. Freigaben werden
als `<cid>/<speicher>`, `<cid>/<bridge>[/<vlan>]`, `<cid>/<zone>/<vnet>` gespeichert. Limits gelten
über alle Verbindungen. Da Mandanten-Benutzer keine Zugangsdaten für die Hosts haben, lassen
sich die Limits nicht mehr über Port 8006 umgehen.

* **Speicher**: Disks neuer Instanzen landen auf den „Speichern für Disks und Backups“ (Mitglied des
  Pools → `CloudTenant` mit `Datastore.AllocateSpace`). Mindestens einer davon braucht den Inhaltstyp
  `images` (VMs) bzw. `rootdir` (Container). „Vorlagen- und ISO-Speicher“ sind nur lesbar
  (`CloudImageUser` = `Datastore.Audit`); dort lehnt Proxmox VE neue Disks ab. Der Dialog bietet
  jeden Speicher nur in der passenden Liste an, die Übersicht warnt bei fehlendem Disk-Speicher,
  und beim Erstellen erscheinen nur Speicher, auf denen der Benutzer Disks anlegen darf.
* **Linux-VLANs**: Eine VLAN-Schnittstelle des Hosts wie `vmbr0.21` (Raw-Device `vmbr0` oder ein
  Port von `vmbr0`) wird als `<cid>/vmbr0/21` freigegeben → ACL `PVESDNUser` auf
  `/sdn/zones/localnetwork/vmbr0/21` ohne Vererbung. Mandanten-Benutzer wählen beim Erstellen das
  VLAN direkt als Netzwerk; die Netzwerkkarte erhält `bridge=vmbr0,tag=21`. VLANs ohne Schnittstelle
  auf dem Host stehen zur Auswahl, sobald es dafür ein benanntes Netz gibt.

## Netze

`networks.py` verwaltet benannte Netze (`/cloud/networks`, Abschnitt `networks` der `settings.json`): Name, VLAN,
Orte, Subnetz, Gateway, Adressbereich, Notiz. Ein Ort ist `<cid>/<bridge>` (auf allen Hosts der Verbindung),
`<cid>/<bridge>@<host>` (nur auf einem, etwa bei Bridges ohne Anschluss nach außen) oder `<cid>/<zone>/<vnet>`.
Zu Ort und VLAN gehört höchstens ein Netz.

* Die Oberfläche (`views/nets.js`) bietet überall dieselbe Auswahl: die Bridges, VLANs und VNets des Hosts und
  die benannten Netze darauf. Vorausgewählt ist die erste Bridge. An Proxmox VE gehen wie bisher `bridge` und `tag`.
* Benutzer ohne `Sys.Audit` und `Sys.Modify` sehen nur Netze, die ihr Mandant verwenden darf (Freigabe oder
  `SDN.Use`), ohne Notiz und Adressbereich.
* Das Gateway merkt sich 15 Minuten lang jede feste Adresse, die es in einer Netzwerkkarte setzt. Bis die
  Instanz in der IP-Übersicht erscheint, gilt die Adresse dadurch schon als vergeben.
* Ältere Namen je Host und Schnittstelle (`/cloud/network-labels`) werden weiter angezeigt und beim Benennen
  als Vorschlag übernommen.

## Wartungsmodus, Ordner

* **Wartungsmodus** (`/cloud/maintenance/<knoten>`): Die Appliance verschiebt die Instanzen eines Hosts
  nacheinander auf den Zielhost und verfolgt die Aufgaben. Solange er aktiv ist, lehnt das Gateway
  Erstellen, Klonen, Wiederherstellen und Migration auf diesen Host ab, und die Platzierung lässt ihn aus.
* **Instanzordner** (`/cloud/instance-folders`) sind eine persönliche Ansicht je Benutzer und haben
  keine Wirkung auf Rechte oder Hosts.

## Plugins

Ein Plugin ist ein Ordner `<id>/` und erweitert die laufende Appliance um API-Routen und Seiten:

| Datei | Inhalt |
|---|---|
| `plugin.json` | `id`, `name`, `version`, `description`, `icon`, `requires` (kleinste Version der Appliance), `data` (Abschnitt der `secrets.json`, der dem Plugin gehört), `everyone` (`true`: die Oberfläche lädt das Plugin auch für Benutzer ohne Rechte auf das Inventar) |
| `backend.py` | Klasse `Plugin(app)` mit `routes`: Methode, Pfadmuster, Name der aufgerufenen Funktion |
| `www/main.js` | Menüeinträge, Seiten und Erweiterungen vorhandener Seiten; ausgeliefert unter `/plugins/<id>/`. Aufbau: Kommentar in `assets/js/plugins.js` |

Gemeinsame Teile für Plugins:

* `registry.py` (`Registry`): Liste verbundener Geräte mit Adresse, Fingerabdruck und Zugangsdaten in
  `secrets.json`, samt Routen zum Auflisten, Hinzufügen, Ändern und Entfernen. Darauf bauen alle Plugins
  mit Geräten auf; sie prüfen in `save()` nur noch die Zugangsdaten.
* `views/devices.js`: die Oberfläche dazu. Ein Plugin beschreibt seine Geräte über den Erweiterungspunkt
  `hosts` (Name, Symbol, Dialog, Statusabfrage, zusätzliche Aktionen). Tabelle, Menü, Kopfzeile und Status
  sind für alle Geräte und für Proxmox-VE-Verbindungen dieselben.
* `public()` eines Plugins ergänzt `config.json`, das auch die Anmeldeseite liest (z. B. das Design).
* `known(entry)` einer `Registry` meldet Netze und Adressen eines Geräts an die IP-Übersicht.
* Der Erweiterungspunkt `freeAddress` in `main.js` nennt Subnetz, Gateway und nächste freie Adresse eines
  Netzes; die IP-Übersicht stellt ihn bereit.

`pluginstore.py` kennt zwei Quellen: die mitgelieferten Pakete (`app/plugins`) und den Online-Katalog,
das Archiv des GitHub-Repositorys (`plugin_catalog`, leer = aus). Der Katalog wird nur auf Anforderung
eines Administrators geladen; ausgepackt werden ausschließlich Paketdateien, mit Obergrenzen für Größe
und Umfang. Von zwei Paketen mit derselben `id` gilt das mit der höheren Version, das zur Appliance
passt. Installierte Pakete aus dem Katalog liegen in `/data/plugins`.

| Route | |
|---|---|
| `GET /cloud/plugins` | was die Oberfläche beim Start laden muss; mit `?all=1` der ganze Store |
| `POST /cloud/plugins` | Online-Katalog laden (dieselbe Suche wie `POST /cloud/updates/check`) |
| `POST /cloud/plugins/<id>` | installieren oder aktualisieren |
| `DELETE /cloud/plugins/<id>[?data=1]` | entfernen, auf Wunsch samt gespeicherter Daten |

* Plugin-Code läuft im Prozess der Appliance und hat deren Rechte. Installieren und Entfernen
  erfordern `Sys.Modify` auf `/`; ein Plugin prüft in seinen Funktionen selbst (`req.need(...)`).
* Ein fehlerhaftes Plugin hält die Appliance nicht auf: Der Fehler steht im Store. Lässt sich eine neue
  Version nicht laden, bleibt die mitgelieferte in Betrieb.
* Beim ersten Start mit Plugin-Store (`plugins.json` fehlt) wird installiert, wofür schon Daten
  vorliegen. Das gilt auch nach der Wiederherstellung einer älteren Sicherung.
* `busy()` eines Plugins nennt laufende Arbeit, die eine Aktualisierung nicht unterbrechen darf (z. B. ein
  Container, den das Docker-Plugin gerade neu erstellt).

### Docker

`backend.py` spricht die Docker Engine API und braucht auf dem Host keinen Agenten. Je Host wird eine
API-Version ausgehandelt, höchstens die, für die das Plugin geschrieben ist.

* **SSH**: `ssh … docker system dial-stdio` stellt die Verbindung zum Docker-Dienst her. Die Appliance hat
  einen eigenen ed25519-Schlüssel; der angezeigte Eintrag für `authorized_keys` erlaubt nur diesen Befehl
  (`restrict,command=…`). Der Host-Schlüssel wird beim Hinzufügen bestätigt und danach erzwungen.
  Anfragen teilen sich eine SSH-Verbindung (`ControlMaster`). **TLS**: Client-Zertifikat und
  Fingerabdruck des Servers. **TCP**: unverschlüsselt, mit Warnung.
* Die Oberfläche erreicht über `/cloud/docker/<id>/api/…` nur eine feste Liste von API-Aufrufen. Anlegen und
  Neuerstellen von Containern, Stacks und Images laufen als Aufträge im Backend (`/jobs/<id>`).
* Die Seite „Docker“ (`containers.js`) fragt jeden Host im Browser für sich ab. Ein Host, der nicht antwortet,
  hält die anderen nicht auf. Dieselbe Tabelle zeigen die Reiter „Container“ und „Stacks“ eines Hosts und die
  Seite eines Stacks. Betrifft eine Aktualisierung mehrere Hosts, läuft je Host ein Auftrag, alle in einem
  Fenster. Ein Stack und seine Container sind gewöhnliche Zeilen (`treeRows` in `model.js`): Die Container
  sortieren mit den Werten ihres Stacks und bleiben so in jeder Reihenfolge unter ihm.
* „Neu erstellen“ benennt den alten Container um, startet den neuen und löscht den alten erst danach;
  bei einem Fehler wird zurückgetauscht. „Aktualisieren“ geht denselben Weg, nachdem das Image geladen ist,
  und beobachtet den neuen Container noch fünf Sekunden. Container, die sein Netzwerk mitbenutzen
  (`network_mode: service:…`), werden mit ersetzt, weil sie die Kennung des alten enthalten. Bei Containern
  eines Stacks wird die Kennung des Images im Label von Compose nachgeführt, sonst würde das nächste
  `docker compose up` sie erneut ersetzen.
* `POST …/update` behandelt Container mit demselben `com.docker.compose.project` als Einheit: Erst alle Images
  laden, dann in der Reihenfolge von `com.docker.compose.depends_on` ersetzen. Wie bei `docker compose up`
  wartet ein laufender Container vorher auf `service_healthy` und lässt Vorbereitungen
  (`service_completed_successfully`) mit der neuen Version laufen; scheitert das, bleibt er unverändert.
  Compose selbst kommt dabei nicht zum Einsatz, denn es bräuchte die Dateien und Variablen, mit denen der
  Stack gestartet wurde, und würde inzwischen geänderte Dateien mit übernehmen.
* `GET …/updates` vergleicht die Digests der Images auf dem Host mit denen der Registries. Deren Antworten
  werden sechs Stunden behalten, weil zum Beispiel Docker Hub die Zahl der Anfragen begrenzt. Images ohne
  Digest (auf dem Host gebaut) und auf einen Digest festgelegte bleiben außen vor.
* **Stacks** liegen als Dateien auf dem Host. Ein Hilfscontainer (`docker:cli`, Kennzeichen
  `c-cloud.helper`) mit dem Ordner des Stacks liest und schreibt sie und führt `docker compose` aus. Wurde
  eine Datei inzwischen auf dem Host geändert, wird sie nicht überschrieben.
* **Konsole**: WebSocket zur Appliance, von dort `exec` mit übernommener Verbindung. Geprüft werden
  Anmeldung, Recht und Herkunft der Seite.
* Der Container, in dem die Appliance läuft, wird an seiner Kennung erkannt und nie gestoppt oder ersetzt.

### VMware

Zugriff über die vSphere Web Services API (SOAP), die ESXi und vCenter gleichermaßen anbieten. Der
Zertifikats-Fingerabdruck ist gepinnt, die Sitzung wird wiederverwendet. Abgelehnte Zugangsdaten werden
gemerkt und nicht erneut gesendet, weil vSphere Konten nach wenigen Fehlversuchen sperrt. Aktionen
warten auf das Ende der Aufgabe in vSphere und melden deren Fehler.

### IP-Übersicht

`GET /cloud/netmap` liest mit dem Token des Benutzers Netzwerke der Hosts, SDN, Konfigurationen und Adressen
der Instanzen (Gast-Agent, Container), dazu die Meldungen der Firewalls, VMware- und Docker-Hosts, und hält das
Ergebnis 45 Sekunden. Im Browser fasst `model.js` alles zusammen:

* Eine Adresse gehört zum kleinsten passenden Netz. Unbekannte Netze ergeben sich aus der Netzmaske der
  Instanzen.
* Bridges ohne Anschluss nach außen und Netze in Docker-Hosts sind eigene Bereiche: Gleiche Adressen darin
  sind keine Überschneidung.
* Doppelt vergeben ist eine Adresse, wenn verschiedene Geräte sie melden, erkennbar an Instanz oder
  MAC-Adresse. Firewall, Host und Instanz können dasselbe Gerät sein.
* Namen und Notizen von Adressen stehen in `secrets.json`, Abschnitt `netmap`, die der Netze in
  `settings.json`.

`GET /cloud/netmap/free` nennt für Host, Bridge und VLAN die nächste freie Adresse. Grundlage ist ein Durchlauf
mit dem Dienstkonto, damit auch Adressen zählen, die der Benutzer nicht sehen darf. Fragen darf nur, wer das Netz
verwenden darf; wem eine belegte Adresse gehört, erfahren nur Benutzer mit Rechten auf das Inventar.

### Designs

Ein Design ist eine Liste von Werten für die CSS-Variablen aus `app.css`, je einmal für hell und dunkel;
`generate.js` errechnet sie aus wenigen Einstellungen. Das Backend lässt nur Variablennamen und einfache
Werte zu. `assets/js/design.js` wendet sie an und merkt sich das letzte Design, damit die Seite beim Laden
nicht umspringt.

### Proxmox Backup Server

Ein PBS wird mit Adresse, bestätigtem Zertifikats-Fingerabdruck und API-Token eingetragen
(`/cloud/pbs`). Das Plugin zeigt Datastores, Sicherungen und Aufgaben, startet Prüfung und
Speicherbereinigung und trägt einen Datastore als Speicher auf den verbundenen Hosts ein. Darüber
lassen sich Sicherungen auch auf einem anderen Cluster wiederherstellen. Das Token bleibt in
`secrets.json` und wird nie an den Browser gegeben.

### Firewalls (pfSense, OPNsense)

`firewalls.py` und `www/assets/js/firewalls/` enthalten alles, was beide Plugins gemeinsam haben. Ein
Plugin übersetzt nur noch zwischen den gemeinsamen Zeilen und der API seiner Firewall: pfSense über die
REST-API des Pakets pfSense-pkg-RESTAPI, OPNsense über die eingebaute API. Adresse, Fingerabdruck,
Schlüssel und Verknüpfungen stehen in `secrets.json` (und damit in der Konfigurationssicherung); der
Schlüssel wird nie an den Browser gegeben.

| Route (`<art>` = `pfsense` oder `opnsense`) | |
|---|---|
| `GET, POST /cloud/<art>`, `PUT, DELETE …/<id>` | Firewalls auflisten, eintragen, ändern, entfernen |
| `GET …/<id>/overview`, `…/pending`, `…/features` | Zustand; Bereiche mit nicht angewendeten Änderungen; was diese Firewall kann |
| `GET, POST, PUT, DELETE …/<id>/<objekt>` | `rules`, `forwards`, `aliases`, `interfaces`, `vlans`, `dhcp`, `mappings`, `hosts` |
| `POST …/<id>/apply`, `POST …/<id>/services` | Änderungen anwenden; Dienst starten, stoppen, neu starten |

* **Verknüpfungen mit Instanzen** gehören der Appliance. Jede Regel hat einen Schlüssel, der Änderungen
  und Verschieben übersteht (`tracker` der pfSense, UUID der OPNsense); darunter merkt sich die Appliance
  die Instanzen als `<verbindung>/<typ>/<vmid>` mit ihrem Namen. Welche Regeln eine Instanz außerdem
  über ihre Adresse betreffen, ermittelt die Oberfläche aus Quelle, Ziel und den Einträgen der Aliase.
* **Nur bekannte Felder**: `Kind` legt je Objektart fest, was gelesen und geschrieben wird. Steuerfelder
  der APIs (`apply`, `append`, `placement`, `sequence` …) kann der Browser nicht setzen.
* **Keine Verwechslung**: Jede Zeile trägt `rev`, einen Hash ihres Inhalts. Vor jeder Änderung liest die
  Appliance die Liste neu und sucht das Objekt mit diesem Inhalt; fehlt es oder ist es nicht eindeutig,
  bricht sie mit 409 ab. Gesendet werden nur geänderte Felder.
* **Sperren**: Aliase und VLANs, die noch verwendet werden, bleiben erhalten. Was sich über die API
  nicht verlustfrei ändern lässt (Einwahlverbindungen, automatische Regeln, Regeln der bisherigen
  Regelseite der OPNsense), ist nur lesbar.
* **Anwenden**: Ausstehende Änderungen melden die Firewalls nur teilweise, daher merkt sich die Appliance
  auch ihre eigenen. Nach dem Anwenden prüft sie, ob die Firewall noch erreichbar ist.
* **Abgelehnter Schlüssel**: wird bis zur Änderung der Verbindung nicht erneut gesendet, sonst sperrt
  der Anmeldeschutz der Firewall die Adresse der Appliance.

## Ersteinrichtung (nur beim ersten Start)

1. Der Container erzeugt beim ersten Start ein selbst signiertes Zertifikat und einen
   Einrichtungscode; der Code steht im Container-Protokoll (`docker logs pve-cloud`) und in
   `/data/setup-code`. Ohne Code kann niemand im Netz die frische Appliance übernehmen.
2. Im Browser: Code + erster Administrator (`POST /cloud/setup`) – oder stattdessen
   Wiederherstellung aus einer Sicherung (`POST /cloud/setup/restore`, danach Neustart des
   Prozesses mit der übernommenen Konfiguration).
3. Angemeldet führt der Assistent durch Name, Adressen/Zertifikat und den ersten Host bzw.
   Cluster; `POST /cloud/setup/complete` speichert alles und markiert die Einrichtung in
   `/data/settings.json` als abgeschlossen. Danach erscheint der Assistent nie wieder – auch nicht
   nach Neustarts oder Updates, solange das Volume erhalten bleibt.

## Aktualisierung

Das Archiv des Online-Katalogs ist das ganze Repository und enthält damit auch die aktuelle Version der
Appliance. Das Image ist schreibgeschützt und der Container hat keinen Zugriff auf Docker; neue
Versionen liegen deshalb im Volume:

```
launcher.py (aus dem Image) ──▶ /app/server.py                      Version des Images
                            └─▶ /data/software/<version>/server.py  über die Oberfläche installiert
```

1. **Suchen** (`updates.py`): Archiv laden (TLS geprüft, Obergrenzen wie beim Katalog), Katalog
   erneuern. Ist `VERSION` in `server.py` höher als die laufende, werden die Dateien unter `app/` nach
   `/data/software/<version>/` ausgepackt. Am laufenden Programm ändert sich nichts.
2. **Probestart**: `server.py --check` der neuen Version lädt eine Kopie der Konfiguration samt Plugins. Bei
   einem Fehler bleibt alles, wie es war.
3. **Umschalten**: `state.json` nennt die neue Version, der Prozess ersetzt sich durch `launcher.py`, und
   der startet sie. Docker sieht keinen Neustart.
4. **Rückfall**: `launcher.py` zählt die Startversuche, der Server setzt den Zähler zurück, sobald er
   Verbindungen annimmt. Nach zwei vergeblichen Versuchen läuft wieder die vorherige Version, sonst die
   des Images. Eine Version, die beim Start hängt, beendet nach zwei Minuten ein Alarm (`SIGALRM`
   überdauert `exec`); den Neustart übernimmt die Restart-Policy des Containers.

* Die Version des Images läuft, wenn sie gleich alt oder neuer ist oder wenn `deploy.sh` den Container neu
  erstellt hat (`PVE_CLOUD_DEPLOYED` ändert sich). Aufgehoben werden nur die laufende, die vorherige und
  die angebotene Version.
* Braucht eine Version mehr als das vorhandene Image (Pakete, Python-Version), werden `IMAGE` in
  `server.py` und `PVE_CLOUD_IMAGE` im `Dockerfile` erhöht. Ältere Images bieten sie dann nicht zur
  Installation an, sondern nennen den Befehl für den Docker-Host. `launcher.py` kommt immer aus dem Image:
  Ändert sich das Format von `state.json`, muss `IMAGE` ebenfalls steigen.
* Vertrauen: Wie bei `deploy.sh` gilt, was im Zweig `main` steht; abgesichert ist der Abruf durch TLS. Wer
  installieren darf (`Sys.Modify` auf `/`), bestimmt damit den Code der Appliance.

| Route | |
|---|---|
| `GET /cloud/updates` | installierte und angebotene Versionen, letzter Fehlschlag |
| `POST /cloud/updates/check` | suchen |
| `POST /cloud/updates/software`, `…/back` | angebotene bzw. vorherige Version starten |
| `POST /cloud/updates/plugins` | alle installierten Plugins aktualisieren |

## Betrieb und Sicherung

* Image: `python:3.13-alpine` + openssl + tini, Prozess als UID 10001, schreibgeschütztes
  Dateisystem, keine Capabilities, `no-new-privileges`, Healthcheck.
* Ports im Container: 8443 (HTTPS) und 8080 (HTTP → HTTPS); der Docker-Host veröffentlicht sie
  als 443/80 auf seiner Adresse.
* Konfigurationssicherung: alle Zustandsdateien, verschlüsselt mit AES-256-CBC und
  authentifiziert mit HMAC-SHA256 (Schlüssel per PBKDF2-SHA256, 600 000 Runden, aus dem Kennwort).
* Ausfallsicherheit: Restart-Policy des Containers; läuft der Docker-Host als Proxmox-Gast, kann
  dieser über Proxmox-HA/Backup abgesichert werden.

## Migration

* Gleiche Verbindung (Cluster): normale (Live-)Migration mit dem Token des Benutzers.
* Andere Verbindung: `remote_migrate` mit dem Token des Benutzers auf der Quelle. Das Ziel
  verlangt `Sys.Incoming` auf `/`; dafür nutzt die Appliance ihr Dienstkonto, nachdem sie geprüft
  hat, dass der Benutzer am Ziel `VM.Allocate` hat (auf `/vms` oder dem Ziel-Pool).

## Dateien im Container

```
/app/                  Programm (server.py, Module, www/)
/data/                 Docker-Volume pve-cloud-data – alles, was die Appliance weiß:
  settings.json        Name, Adressen, Status der Ersteinrichtung, Netze, Wartungsmodus
  sso.json             Benutzer, Gruppen, Rollen, Berechtigungen
  connections.json     Verbindungen, Endpunkte, Fingerabdrücke
  secrets.json         Token-Geheimnisse (0600)
  session.key          Schlüssel für Sitzungen (0600), instance.key: Kennung der Appliance
  tenants.json, ssh-keys.json, instance-folders.json
  plugins.json         installierte Plugins; plugins/, plugin-catalog/: Pakete aus dem Online-Katalog
  software/            über die Oberfläche installierte Versionen, state.json: welche läuft
  tls/cert.pem, key.pem  Zertifikat (über die Oberfläche änderbar)
  config.json          optionale Einstellungen für Fortgeschrittene (Größen, Anmeldelimits, Plugin-Katalog …)
```

## Quellbaum

```
├── app/                         Programm (wird ins Image kopiert)
│   ├── server.py                HTTPS-Server, Routen /cloud/*, Gateway /api2/*, Konsole
│   ├── inventory.py, pve.py     Verbindungen, Synchronisation, Platzierung; HTTP-Client mit Pinning
│   ├── sso.py, pveroles.py      Benutzer, Gruppen, Rollen, Berechtigungen, TOTP
│   ├── tenancy.py               Mandanten: Freigaben, Limits, Prüfung der Anfragen
│   ├── networks.py              benannte Netze, gerade vergebene Adressen
│   ├── appliance.py, common.py  Einstellungen, Zertifikat, Sicherung; gemeinsame Hilfen
│   ├── pluginstore.py           Plugin-Store: Pakete, Online-Katalog, Installation
│   ├── updates.py, launcher.py  Aktualisierung über die Oberfläche; Einstiegspunkt des Containers
│   ├── registry.py, firewalls.py  gemeinsame Teile für Plugins mit Geräten bzw. Firewalls
│   ├── plugins/                 mitgelieferte Plugins: designs, docker, netmap, opnsense, pbs, pfsense, vmware
│   └── www/                     Oberfläche: ES-Module ohne Build-Schritt
│       └── assets/js/           api.js, store.js, ui.js, util.js, main.js (Routen), plugins.js, design.js,
│                                views/ (Seiten), firewalls/ (Oberfläche der Firewall-Plugins)
├── Dockerfile, docker-compose.yml
├── deploy.sh                    Image bauen und Container starten/aktualisieren (Docker-Host)
├── deploy/create-docker-host.sh Docker-Host als LXC auf einem Proxmox-VE-Host anlegen
├── deploy/register-host.sh      Einmal-Token zum Hinzufügen eines Hosts ohne Passwort
└── tests/                       python3 -I tests/run.py: Unit-Tests (run.py, test_plugins.py), Aktualisierung
                                 mit echten Prozessen (test_updates.py) und Integrationstests
                                 (integration.py und die übrigen test_*.py) der laufenden Appliance gegen
                                 simulierte Gegenstellen (fake*.py): Proxmox VE und Backup Server, pfSense,
                                 OPNsense, VMware, Docker
```

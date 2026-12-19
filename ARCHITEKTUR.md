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
| `GET /cluster/nextid` | im ganzen Inventar freie VMID (VMIDs bleiben inventarweit eindeutig) |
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
  VLAN direkt als Netzwerk; die Netzwerkkarte erhält `bridge=vmbr0,tag=21`. Freie VLAN-Tags können
  sie nicht setzen. VLANs ohne Schnittstelle auf dem Host lassen sich weiterhin von Hand eintragen.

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
  settings.json        Name, Adressen, Status der Ersteinrichtung
  sso.json             Benutzer, Gruppen, Rollen, Berechtigungen
  connections.json     Verbindungen, Endpunkte, Fingerabdrücke
  secrets.json         Token-Geheimnisse (0600)
  session.key          Schlüssel für Sitzungen (0600), instance.key: Kennung der Appliance
  tenants.json, ssh-keys.json
  tls/cert.pem, key.pem  Zertifikat (über die Oberfläche änderbar)
  config.json          optionale Einstellungen für Fortgeschrittene (Größen, Anmeldelimits …)
```

## Quellbaum

```
├── app/                         Programm (wird ins Image kopiert)
├── Dockerfile, docker-compose.yml
├── deploy.sh                    Image bauen und Container starten/aktualisieren (Docker-Host)
├── deploy/create-docker-host.sh Docker-Host als LXC auf einem Proxmox-VE-Host anlegen
├── deploy/register-host.sh      Einmal-Token zum Hinzufügen eines Hosts ohne Passwort
└── tests/                       Unit-Tests (python3 -I tests/run.py)
```

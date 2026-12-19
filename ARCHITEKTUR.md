# PVE Cloud Appliance – Architektur (Version 2)

Die Konsole läuft nicht mehr auf einem Proxmox-Host, sondern als eigene **Appliance** (VM oder
LXC-Container) und verwaltet von dort beliebig viele Proxmox-VE-Hosts und -Cluster – nach dem
Vorbild von VMware vCenter (VCSA).

```
 Browser ──HTTPS:443──▶ PVE Cloud Appliance (Gast auf einem der Hosts)
                          ├─ SSO: eigene Benutzer, Gruppen, Rollen, Berechtigungen, TOTP
                          ├─ Inventar: Verbindungen (Cluster / Einzelhost), Cache, Platzierung
                          ├─ API-Gateway /api2/json/* ──▶ Host-API mit Token des Benutzers
                          └─ Synchronisation ──────────▶ Realm, Benutzer, Gruppen, Rollen, ACLs
                                                          auf jedem verbundenen Host/Cluster
```

## Begriffe

| vCenter | PVE Cloud Appliance |
|---|---|
| vCenter Server Appliance | PVE Cloud Appliance (VM, auf Hosts ohne KVM LXC) |
| vSphere SSO-Domäne | SSO der Appliance (`/var/lib/pve-cloud/sso.json`) |
| Rechenzentrum | Inventar-Wurzel „Rechenzentrum“ |
| Cluster / Host hinzufügen | Verbindung: ein PVE-Cluster oder ein Einzelhost |
| vpxuser | Dienstkonto `appliance@pvecloud` mit Token `!svc` je Verbindung |
| Berechtigung auf Objekt | SSO-ACL auf Inventarpfad, wird als PVE-ACL synchronisiert |
| DRS (Erstplatzierung) | Platzierungsempfehlung beim Erstellen |
| vMotion zwischen vCentern/Hosts | Migration im Cluster bzw. `remote_migrate` zwischen Verbindungen |
| vCenter HA | PVE-HA-Ressource für den Appliance-Gast (nur im Cluster) |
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

## Hochverfügbarkeit der Appliance

Die Appliance kennt ihren eigenen Gast (`/etc/pve-cloud/appliance.json`, abgeglichen über die
MAC-Adresse). Läuft sie in einem Cluster mit mindestens zwei Knoten, kann sie sich als
HA-Ressource eintragen (`/cluster/ha/resources`). Voraussetzung ist gemeinsamer Speicher oder
ZFS mit Replikation (die Seite richtet Replikationsjobs zu den anderen Knoten ein). Auf einem
Einzelhost steht HA nicht zur Verfügung; dort sichert ein Backup-Job den Appliance-Gast.

## Migration

* Gleiche Verbindung (Cluster): normale (Live-)Migration mit dem Token des Benutzers.
* Andere Verbindung: `remote_migrate` mit dem Token des Benutzers auf der Quelle. Das Ziel
  verlangt `Sys.Incoming` auf `/`; dafür nutzt die Appliance ihr Dienstkonto, nachdem sie geprüft
  hat, dass der Benutzer am Ziel `VM.Allocate` hat (auf `/vms` oder dem Ziel-Pool).

## Dateien in der Appliance

```
/opt/pve-cloud/                 Programm (server.py, Module, www/)
/etc/pve-cloud/config.json      Einstellungen (Port 443, Marke, Limits der Anmeldung …)
/etc/pve-cloud/appliance.json   eigener Gast (vmid, Typ, Host bei der Bereitstellung)
/etc/pve-cloud/tls/             Zertifikat der Appliance (selbst signiert oder eigenes)
/var/lib/pve-cloud/sso.json         Benutzer, Gruppen, Rollen, Berechtigungen
/var/lib/pve-cloud/connections.json Verbindungen, Endpunkte, Fingerabdrücke
/var/lib/pve-cloud/secrets.json     Token-Geheimnisse (0600)
/var/lib/pve-cloud/session.key      Schlüssel für Sitzungen (0600)
/var/lib/pve-cloud/tenants.json, ssh-keys.json
```

## Quellbaum (auf dem Bereitstellungs-Host)

```
/opt/pve-cloud-appliance/
├── app/           Inhalt von /opt/pve-cloud in der Appliance
├── deploy/        deploy-appliance.sh, register-host.sh, Systemd-Unit
├── tests/         Unit-Tests (python3 -I tests/run.py)
└── dist/          gebautes Paket pve-cloud-appliance-<version>.tar.gz
```

# PVE Cloud Appliance 2.0

Zentrale Verwaltung für Proxmox-VE-Hosts und -Cluster, nach dem Vorbild der vCenter Server
Appliance: eine eigene, kleine VM (bzw. ein Container auf Hosts ohne Hardware-Virtualisierung)
mit Self-Service-Oberfläche, eigenem Single Sign-on, Inventar über mehrere Hosts/Cluster,
Platzierungsempfehlung, Migration zwischen Hosts und Mandanten.

## Bereitstellen

Auf einem Proxmox-VE-Host als root:

```sh
deploy/deploy-appliance.sh --ip 172.20.40.252/24 --gw 172.20.40.1
```

Das Skript

1. wählt automatisch den Gasttyp: **VM** (Debian 13 Cloud-Image, 1 GiB RAM), wenn der Host
   KVM hat, sonst einen **unprivilegierten Container** (Debian 13, 512 MiB),
2. installiert die Appliance im Gast (`/opt/pve-cloud`, Dienst `pve-cloud`, Port 443),
3. trägt den Host mit einem einmaligen, nach einer Stunde ablaufenden API-Token automatisch im
   Inventar ein (die Appliance legt dabei ihr eigenes Dienstkonto `appliance@pvecloud` an; das
   Einmal-Token wird danach gelöscht),
4. gibt Adresse, Zertifikats-Fingerabdruck und den **Einrichtungscode** aus.

Beim ersten Aufruf von `https://<adresse>/` legen Sie mit dem Einrichtungscode den ersten
Administrator an. Optionen: `deploy/deploy-appliance.sh --help`.

Aktualisieren: `deploy/deploy-appliance.sh --update <vmid>` auf dem Host, auf dem die Appliance läuft.

### Direkt aus GitHub bereitstellen

`deploy.sh` im Hauptverzeichnis lädt den Code aus GitHub und ruft `deploy/deploy-appliance.sh`
mit denselben Optionen auf. Für das private Repository braucht der Proxmox-VE-Host einen
Lesezugang, wahlweise

* ein **Fine-grained Personal Access Token** (GitHub → Settings → Developer settings → Fine-grained
  tokens; nur dieses Repository, Berechtigung „Contents: Read-only“), abgelegt als root mit
  `install -m 0600 /dev/stdin /root/.github-token` (Token einfügen, dann Strg+D):

  ```sh
  curl -fsSL -H "Authorization: Bearer $(cat /root/.github-token)" \
    https://raw.githubusercontent.com/blackefect/c-cloud/main/deploy.sh \
    | bash -s -- --token-file /root/.github-token --ip 172.20.40.252/24 --gw 172.20.40.1
  ```

* oder einen **Deploy Key** (Repository → Settings → Deploy keys, nur lesen):

  ```sh
  apt install git
  git clone git@github.com:blackefect/c-cloud.git && cd c-cloud
  ./deploy.sh --ip 172.20.40.252/24 --gw 172.20.40.1
  ```

Aktualisieren geht auf beiden Wegen mit `--update <vmid>` statt `--ip …`.

## Weitere Hosts und Cluster

Oberfläche → **Hosts & Cluster → Host hinzufügen**: Adresse, Zertifikat prüfen, mit `root@pam`
(Passwort, ggf. 2FA) oder einem API-Token anmelden. Das Passwort wird nur für die Einrichtung
verwendet und nicht gespeichert. Ohne Passwort-Eingabe: auf dem Host `deploy/register-host.sh`
ausführen und das ausgegebene Token verwenden.

Ein Cluster wird als **eine** Verbindung eingetragen; die Appliance kennt alle Knoten und weicht
automatisch auf einen anderen Knoten aus, wenn einer ausfällt. Jeder Host bzw. Cluster kann nur von
einer Appliance verwaltet werden (Kennzeichnung am Dienstkonto, Übernahme ist ausdrücklich möglich).

## Anmeldung und Berechtigungen (SSO)

* Eigene Benutzer und Gruppen der Appliance, Passwörter mit scrypt, optional TOTP (2FA) mit
  Wiederherstellungscodes.
* Rollen und Berechtigungen auf **Gesamt / Verbindung / Host / Instanz / Speicher / Projekt /
  Netzwerkzone** (Oberfläche → Zugriff (SSO)).
* Die Appliance spiegelt Benutzer, Gruppen, Rollen und Berechtigungen auf jeden verbundenen Host
  (Realm `pvecloud`, Gruppen `sso-*`) und arbeitet dort mit einem Token pro Benutzer. Proxmox VE
  setzt die Berechtigungen also selbst durch, auch für Konsolen.

## Hochverfügbarkeit und Sicherung der Appliance

Oberfläche → **Appliance**:

* **HA** (nur im Cluster): PVE-HA-Ressource für die Appliance; bei lokalem ZFS zusätzlich
  Replikation auf die anderen Knoten. Auf einem Einzelhost nicht verfügbar.
* **Sicherung**: täglicher vzdump-Auftrag für die Appliance.

Die Instanzen selbst laufen unabhängig von der Appliance weiter; fällt die Appliance aus, sind die
Hosts weiter über ihre eigene Oberfläche (Port 8006) erreichbar.

## Dateien im Gast

| Pfad | Inhalt |
| --- | --- |
| `/opt/pve-cloud/` | Programm (Python 3, nur Standardbibliothek) |
| `/etc/pve-cloud/config.json` | Einstellungen (Port, Marke, Größen, `tls_san`) |
| `/etc/pve-cloud/tls/` | Zertifikat `cert.pem` / `key.pem` (eigenes Zertifikat einfach ersetzen) |
| `/var/lib/pve-cloud/` | Zustand: SSO, Verbindungen, Geheimnisse (0600), Mandanten, SSH-Schlüssel |

Protokoll: `journalctl -u pve-cloud`. Für eine vollständige Sicherung genügt der Gast-Backup bzw.
`/var/lib/pve-cloud` und `/etc/pve-cloud`.

## Entwicklung

* `python3 -I tests/run.py` – Unit-Tests
* `deploy/build-bundle.sh` – baut `dist/pve-cloud-appliance-<version>.tar.gz`
* Architektur: `ARCHITEKTUR.md`

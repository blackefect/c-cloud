#!/bin/bash
# Legt auf einem Proxmox-VE-Host einen kleinen Docker-Host an (unprivilegierter Debian-13-Container)
# und startet darin die PVE Cloud Appliance. Vergeben wird nur die IP-Adresse; alles Weitere
# erledigt der Einrichtungsassistent der Weboberfläche beim ersten Aufruf.
#
#   deploy/create-docker-host.sh --ip 172.20.40.252/24 --gw 172.20.40.1 [Optionen]
#
# Optionen:
#   --ip CIDR | dhcp     Adresse des Docker-Hosts = Adresse der Appliance (Pflicht)
#   --gw IP              Gateway (bei fester Adresse Pflicht)
#   --vmid N             ID (Standard: nächste freie)      --hostname NAME  (Standard: pve-cloud)
#   --bridge NAME        Standard: vmbr0                    --vlan TAG       optional
#   --storage NAME       Standard: local-lvm, sonst erster Speicher für Container
#   --memory MiB         Standard: 768                      --disk GiB       Standard: 8
#   --dns IP             Standard: wie der Proxmox-Host
#   --yes                ohne Rückfrage
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
IP="" GW="" VMID="" NAME=pve-cloud BRIDGE=vmbr0 VLAN="" STORAGE="" MEMORY=768 DISK=8 DNS="" YES=0
TEMPLATE_RE='debian-13-standard_.*_amd64\.tar\.zst'
die() { echo "FEHLER: $*" >&2; exit 1; }
info() { echo "==> $*"; }
while [ $# -gt 0 ]; do
  case "$1" in
    --ip) IP="$2"; shift 2 ;;
    --gw) GW="$2"; shift 2 ;;
    --vmid) VMID="$2"; shift 2 ;;
    --hostname) NAME="$2"; shift 2 ;;
    --bridge) BRIDGE="$2"; shift 2 ;;
    --vlan) VLAN="$2"; shift 2 ;;
    --storage) STORAGE="$2"; shift 2 ;;
    --memory) MEMORY="$2"; shift 2 ;;
    --disk) DISK="$2"; shift 2 ;;
    --dns) DNS="$2"; shift 2 ;;
    --yes|-y) YES=1; shift ;;
    -h|--help) sed -n '2,17p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unbekannte Option: $1" ;;
  esac
done
[ "$(id -u)" = 0 ] || die "bitte als root auf dem Proxmox-VE-Host ausführen"
command -v pct >/dev/null || die "das ist kein Proxmox-VE-Host"
[ -f "$ROOT/Dockerfile" ] && [ -f "$ROOT/deploy.sh" ] || die "Quellbaum unvollständig ($ROOT)"
[ -n "$IP" ] || die "--ip fehlt (z. B. --ip 172.20.40.252/24 --gw 172.20.40.1)"
if [ "$IP" != dhcp ]; then
  [[ "$IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+$ ]] || die "--ip im Format a.b.c.d/nn angeben"
  [ -n "$GW" ] || die "--gw fehlt"
  ! ping -c1 -W1 "${IP%/*}" >/dev/null 2>&1 || die "${IP%/*} antwortet bereits – Adresse ist belegt"
fi
ip link show "$BRIDGE" >/dev/null 2>&1 || die "Bridge $BRIDGE existiert nicht"
VMID=${VMID:-$(pvesh get /cluster/nextid)}
pvesh get /cluster/nextid --vmid "$VMID" >/dev/null 2>&1 || die "VMID $VMID ist bereits vergeben"
if [ -z "$STORAGE" ]; then
  AVAIL=$(pvesm status --content rootdir --enabled 1 2>/dev/null | awk 'NR>1 {print $1}')
  if grep -qx local-lvm <<<"$AVAIL"; then STORAGE=local-lvm; else STORAGE=${AVAIL%%$'\n'*}; fi
fi
[ -n "$STORAGE" ] || die "kein Speicher für Container gefunden (--storage)"
NET="name=eth0,bridge=$BRIDGE${VLAN:+,tag=$VLAN},$([ "$IP" = dhcp ] && echo ip=dhcp || echo "ip=$IP,gw=$GW")"

cat <<INFO

PVE Cloud Appliance (Docker) bereitstellen
  Docker-Host     Container $VMID „$NAME“ (Debian 13, unprivilegiert, nesting + keyctl)
  Adresse         $IP${GW:+ via $GW} auf $BRIDGE${VLAN:+ (VLAN $VLAN)}
  Ressourcen      $MEMORY MiB RAM, $DISK GiB auf $STORAGE
  Appliance       https://${IP%/*}/ – alles Weitere im Einrichtungsassistenten

INFO
if [ "$YES" != 1 ]; then
  a=""
  if [ -t 0 ]; then read -r -p "Fortfahren? [j/N] " a || true
  elif { : </dev/tty; } 2>/dev/null; then read -r -p "Fortfahren? [j/N] " a </dev/tty || true
  else die "keine Rückfrage möglich (kein Terminal) – zum Bestätigen --yes angeben"; fi
  case "$a" in j|J|y|Y|ja|Ja) ;; *) die "abgebrochen" ;; esac
fi

TMPL=$(pveam list local 2>/dev/null | awk 'NR>1 {print $1}' | grep -E "$TEMPLATE_RE" | sort -V | tail -n1 || true)
if [ -z "$TMPL" ]; then
  info "Lade Debian-13-Vorlage"
  pveam update >/dev/null
  T=$(pveam available --section system | awk '{print $2}' | grep -E "$TEMPLATE_RE" | sort -V | tail -n1 || true)
  [ -n "$T" ] || die "keine Debian-13-Vorlage verfügbar"
  pveam download local "$T" >/dev/null
  TMPL="local:vztmpl/$T"
fi
info "Erstelle Container $VMID"
pct create "$VMID" "$TMPL" --hostname "$NAME" --memory "$MEMORY" --swap 512 --cores 2 \
  --rootfs "$STORAGE:$DISK" --net0 "$NET" --unprivileged 1 --features nesting=1,keyctl=1 \
  --onboot 1 --startup order=1 ${DNS:+--nameserver "$DNS"} --tags pve-cloud \
  --description "PVE Cloud Appliance (Docker-Host) – https://${IP%/*}/" >/dev/null
pct start "$VMID"
for _ in $(seq 1 60); do
  s=$(pct exec "$VMID" -- systemctl is-system-running 2>/dev/null || true)
  case "$s" in running|degraded) break ;; esac
  sleep 1
done
info "Installiere Docker im Container"
pct exec "$VMID" -- env LANG=C.UTF-8 LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive sh -c 'apt-get update -qq && apt-get install -y -qq --no-install-recommends docker.io docker-cli docker-buildx docker-compose ca-certificates curl python3 openssl >/dev/null && systemctl enable --now docker >/dev/null 2>&1'
ok=0
for _ in $(seq 1 30); do
  if pct exec "$VMID" -- docker info >/dev/null 2>&1; then ok=1; break; fi
  sleep 2
done
[ "$ok" = 1 ] || die "Docker startet im Container nicht (pct enter $VMID; journalctl -u docker)"
info "Übertrage den Quellcode"
tar -C "$ROOT" --exclude=.git --exclude=dist --exclude=__pycache__ -czf - . > "/tmp/pve-cloud-src-$VMID.tgz"
pct push "$VMID" "/tmp/pve-cloud-src-$VMID.tgz" /root/pve-cloud-src.tgz
rm -f "/tmp/pve-cloud-src-$VMID.tgz"
pct exec "$VMID" -- sh -c 'rm -rf /root/pve-cloud-src && mkdir -p /root/pve-cloud-src && tar -xzf /root/pve-cloud-src.tgz -C /root/pve-cloud-src && rm /root/pve-cloud-src.tgz'
info "Baue und starte die Appliance"
pct exec "$VMID" -- bash /root/pve-cloud-src/deploy.sh --local
echo
echo "Aktualisieren später: Quellcode erneut übertragen bzw. im Docker-Host"
echo "  pct enter $VMID   →   cd /root/pve-cloud-src && git pull / neu kopieren && ./deploy.sh --update"

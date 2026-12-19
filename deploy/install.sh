#!/bin/sh
# Installs or updates the PVE Cloud Appliance inside its guest (container or VM).
# Called by deploy-appliance.sh; can also be run by hand from an unpacked bundle:
#   sh install.sh [--seed DIR]
# The seed directory may contain config.json, appliance.json, setup-code and bootstrap.json.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
SEED=""
while [ $# -gt 0 ]; do
  case "$1" in
    --seed) SEED="$2"; shift 2 ;;
    *) echo "unbekannte Option: $1" >&2; exit 2 ;;
  esac
done
[ "$(id -u)" = 0 ] || { echo "install.sh muss als root laufen" >&2; exit 1; }
command -v python3 >/dev/null || { echo "python3 fehlt" >&2; exit 1; }
command -v openssl >/dev/null || { echo "openssl fehlt" >&2; exit 1; }

id pvecloud >/dev/null 2>&1 || useradd --system --home-dir /var/lib/pve-cloud --no-create-home --shell /usr/sbin/nologin pvecloud

# application files (atomic switch, previous version kept as /opt/pve-cloud.old)
rm -rf /opt/pve-cloud.new
cp -a "$HERE/pve-cloud" /opt/pve-cloud.new
find /opt/pve-cloud.new -name __pycache__ -prune -exec rm -rf {} +
chown -R root:root /opt/pve-cloud.new
chmod -R u=rwX,go=rX /opt/pve-cloud.new
if [ -d /opt/pve-cloud ]; then rm -rf /opt/pve-cloud.old; mv /opt/pve-cloud /opt/pve-cloud.old; fi
mv /opt/pve-cloud.new /opt/pve-cloud

install -d -m 0750 -o root -g pvecloud /etc/pve-cloud /etc/pve-cloud/tls
install -d -m 0700 -o pvecloud -g pvecloud /var/lib/pve-cloud

if [ -n "$SEED" ]; then
  [ -f "$SEED/config.json" ] && [ ! -f /etc/pve-cloud/config.json ] && install -m 0640 -o root -g pvecloud "$SEED/config.json" /etc/pve-cloud/config.json
  [ -f "$SEED/appliance.json" ] && install -m 0640 -o root -g pvecloud "$SEED/appliance.json" /etc/pve-cloud/appliance.json
  [ -f "$SEED/setup-code" ] && [ ! -f /var/lib/pve-cloud/sso.json ] && install -m 0600 -o pvecloud -g pvecloud "$SEED/setup-code" /var/lib/pve-cloud/setup-code
  [ -f "$SEED/bootstrap.json" ] && install -m 0600 -o pvecloud -g pvecloud "$SEED/bootstrap.json" /var/lib/pve-cloud/bootstrap.json
  rm -rf "$SEED"
fi
[ -f /etc/pve-cloud/config.json ] || { printf '{"port": 443}\n' > /etc/pve-cloud/config.json; chgrp pvecloud /etc/pve-cloud/config.json; chmod 0640 /etc/pve-cloud/config.json; }

# TLS certificate (+ setup code if none was seeded), as root because /etc/pve-cloud is read-only for the service
PVE_CLOUD_CONFIG=/etc/pve-cloud/config.json STATE_DIRECTORY=/var/lib/pve-cloud python3 -I /opt/pve-cloud/server.py --init >/dev/null
chown root:pvecloud /etc/pve-cloud/tls/key.pem /etc/pve-cloud/tls/cert.pem
chmod 0640 /etc/pve-cloud/tls/key.pem
chmod 0644 /etc/pve-cloud/tls/cert.pem
chown -R pvecloud:pvecloud /var/lib/pve-cloud

install -m 0644 "$HERE/pve-cloud.service" /etc/systemd/system/pve-cloud.service
[ -f "$HERE/README.md" ] && install -m 0644 "$HERE/README.md" /opt/pve-cloud/README.md
systemctl daemon-reload
systemctl enable pve-cloud.service >/dev/null 2>&1
systemctl restart pve-cloud.service
sleep 2
if systemctl is-active --quiet pve-cloud.service; then
  echo "pve-cloud: Dienst läuft ($(python3 -I -c 'import sys; sys.path.insert(0, "/opt/pve-cloud"); import server; print(server.VERSION)' 2>/dev/null || echo '?'))"
else
  echo "pve-cloud: Dienst startet nicht:" >&2
  journalctl -u pve-cloud.service -n 30 --no-pager >&2 || true
  exit 1
fi

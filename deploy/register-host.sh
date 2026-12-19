#!/bin/bash
# Prepares this Proxmox VE host for "Host hinzufügen" in the PVE Cloud Appliance without
# entering the root password there: creates a short-lived API token of root@pam and prints
# it together with the certificate fingerprint. The appliance uses it once to create its own
# service account (appliance@pvecloud) and token; afterwards this token can be deleted.
#
#   register-host.sh [--hours N]     (Standard: Token läuft nach 1 Stunde ab)
set -euo pipefail
HOURS=1
while [ $# -gt 0 ]; do
  case "$1" in
    --hours) HOURS="$2"; shift 2 ;;
    -h|--help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unbekannte Option: $1" >&2; exit 2 ;;
  esac
done
[ "$(id -u)" = 0 ] || { echo "bitte als root ausführen" >&2; exit 1; }
command -v pveum >/dev/null || { echo "das ist kein Proxmox-VE-Host" >&2; exit 1; }
NAME="pvecloud-register-$(date +%s)"
TOK=$(pveum user token add root@pam "$NAME" --privsep 0 --expire $(( $(date +%s) + HOURS * 3600 )) \
  --comment "PVE Cloud Appliance: einmalige Registrierung" --output-format json)
CERT=/etc/pve/local/pveproxy-ssl.pem
[ -f "$CERT" ] || CERT=/etc/pve/local/pve-ssl.pem
FP=$(openssl x509 -in "$CERT" -noout -fingerprint -sha256 | cut -d= -f2)
IP=$(pvesh get /cluster/status --output-format json | python3 -I -c 'import json,sys; print(next((s.get("ip","") for s in json.load(sys.stdin) if s.get("type")=="node" and s.get("local")), ""))')
TOK="$TOK" python3 -I -c '
import json, os, sys
t = json.loads(os.environ["TOK"])
ip, fp, hours = sys.argv[1:4]
print("In der Appliance: Hosts & Cluster → Host hinzufügen")
print()
print("  Adresse             %s (Port 8006)" % ip)
print("  Fingerabdruck       %s" % fp)
print("  Anmeldung           API-Token")
print("  Token-ID            %s" % t["full-tokenid"])
print("  Geheimnis           %s" % t["value"])
print()
print("Das Token läuft nach %s Stunde(n) ab. Nach dem Hinzufügen kann es gelöscht werden:" % hours)
print("  pveum user token remove root@pam %s" % t["full-tokenid"].split("!", 1)[1])
' "$IP" "$FP" "$HOURS"

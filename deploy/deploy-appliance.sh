#!/bin/bash
# Deploys the PVE Cloud Appliance as its own guest on this Proxmox VE host – similar to a vCenter
# Server Appliance. Hosts with hardware virtualisation get a small VM (Debian cloud image),
# hosts without (e.g. nested setups) an unprivileged LXC container with the same content.
#
#   deploy-appliance.sh --ip 172.20.40.252/24 --gw 172.20.40.1 [Optionen]
#   deploy-appliance.sh --update <vmid>          # neue Version in eine bestehende Appliance einspielen
#
# Optionen:
#   --type auto|lxc|vm   Gasttyp (Standard: auto = VM mit KVM, sonst Container)
#   --ip CIDR | dhcp     Adresse der Appliance (Pflicht, ohne DHCP im Netz)
#   --gw IP              Gateway
#   --bridge NAME        Bridge (Standard: vmbr0)    --vlan TAG   VLAN-Tag (optional)
#   --vmid N             ID (Standard: nächste freie) --hostname NAME  (Standard: pve-cloud)
#   --storage NAME       Speicher für die Disk (Standard: local-lvm, sonst local)
#   --memory MiB         Standard: 512 (Container) bzw. 1024 (VM)
#   --disk GiB           Standard: 4 (Container) bzw. 8 (VM)
#   --dns IP             DNS-Server (Standard: wie der Host)
#   --bundle DATEI       fertiges Bundle (Standard: dist/ bzw. wird aus dem Quellbaum gebaut)
#   --no-register        diesen Host nicht automatisch im Inventar eintragen
#   --takeover           Host übernehmen, auch wenn ihn eine andere Appliance verwaltet
#   --yes                keine Rückfrage
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
TYPE=auto IP="" GW="" BRIDGE=vmbr0 VLAN="" VMID="" NAME=pve-cloud STORAGE="" MEMORY="" DISK="" DNS=""
BUNDLE="" REGISTER=1 TAKEOVER=0 YES=0 UPDATE=""
CT_TEMPLATE_PATTERN='debian-13-standard_.*_amd64\.tar\.zst'
CLOUD_IMAGE_URL=https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2

die() { echo "FEHLER: $*" >&2; exit 1; }
info() { echo "==> $*"; }
usage() { sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-0}"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --type) TYPE="$2"; shift 2 ;;
    --ip) IP="$2"; shift 2 ;;
    --gw) GW="$2"; shift 2 ;;
    --bridge) BRIDGE="$2"; shift 2 ;;
    --vlan) VLAN="$2"; shift 2 ;;
    --vmid) VMID="$2"; shift 2 ;;
    --hostname) NAME="$2"; shift 2 ;;
    --storage) STORAGE="$2"; shift 2 ;;
    --memory) MEMORY="$2"; shift 2 ;;
    --disk) DISK="$2"; shift 2 ;;
    --dns) DNS="$2"; shift 2 ;;
    --bundle) BUNDLE="$2"; shift 2 ;;
    --no-register) REGISTER=0; shift ;;
    --takeover) TAKEOVER=1; shift ;;
    --yes|-y) YES=1; shift ;;
    --update) UPDATE="$2"; shift 2 ;;
    -h|--help) usage 0 ;;
    *) echo "unbekannte Option: $1" >&2; usage 2 ;;
  esac
done

[ "$(id -u)" = 0 ] || die "bitte als root auf dem Proxmox-VE-Host ausführen"
command -v pvesh >/dev/null && command -v pct >/dev/null || die "das ist kein Proxmox-VE-Host"
NODE=$(hostname)
WORK=$(mktemp -d /tmp/pve-cloud-deploy.XXXXXX)
BOOT_TOKEN=""
cleanup() {
  if [ -n "$BOOT_TOKEN" ]; then pveum user token remove root@pam "$BOOT_TOKEN" >/dev/null 2>&1 || true; fi
  rm -rf "$WORK"
}
trap cleanup EXIT

# ---------------------------------------------------------------- bundle
if [ -z "$BUNDLE" ]; then
  VERSION=$(sed -n 's/^VERSION = "\(.*\)"$/\1/p' "$ROOT/app/server.py" 2>/dev/null || true)
  if [ -n "$VERSION" ] && [ -d "$ROOT/app" ]; then
    BUNDLE=$("$HERE/build-bundle.sh")
  else
    BUNDLE=$(ls -1 "$ROOT"/dist/pve-cloud-appliance-*.tar.gz 2>/dev/null | sort -V | tail -n1 || true)
  fi
fi
[ -f "$BUNDLE" ] || die "kein Bundle gefunden (--bundle angeben)"
BNAME=$(basename "$BUNDLE" .tar.gz)
tar -tzf "$BUNDLE" "$BNAME/install.sh" >/dev/null 2>&1 || die "$BUNDLE ist kein gültiges Bundle"
info "Bundle: $(basename "$BUNDLE")"

# ---------------------------------------------------------------- update of an existing appliance
if [ -n "$UPDATE" ]; then
  CONF=$(pvesh get /cluster/resources --type vm --output-format json | python3 -I -c '
import json, sys
vmid = sys.argv[1]
for r in json.load(sys.stdin):
    if str(r.get("vmid")) == vmid:
        print(r["type"], r["node"], r.get("status"))
' "$UPDATE")
  [ -n "$CONF" ] || die "Gast $UPDATE nicht gefunden"
  read -r GTYPE GNODE GSTATUS <<<"$CONF"
  [ "$GNODE" = "$NODE" ] || die "Gast $UPDATE läuft auf $GNODE – bitte dort ausführen"
  [ "$GSTATUS" = running ] || die "Gast $UPDATE läuft nicht"
  if [ "$GTYPE" = lxc ]; then
    pct push "$UPDATE" "$BUNDLE" /root/pve-cloud-bundle.tar.gz
    pct exec "$UPDATE" -- sh -c "cd /root && rm -rf $BNAME && tar -xzf pve-cloud-bundle.tar.gz && sh $BNAME/install.sh && rm -rf $BNAME pve-cloud-bundle.tar.gz"
  else
    GIP=$(qm guest cmd "$UPDATE" network-get-interfaces 2>/dev/null | python3 -I -c '
import json, sys
for nic in json.load(sys.stdin):
    for a in nic.get("ip-addresses", []):
        if a.get("ip-address-type") == "ipv4" and not a["ip-address"].startswith("127."):
            print(a["ip-address"]); raise SystemExit
' || true)
    [ -n "$GIP" ] || die "IP der VM unbekannt (Gast-Agent?). Manuell: Bundle per scp kopieren, entpacken, install.sh ausführen."
    scp -o StrictHostKeyChecking=accept-new "$BUNDLE" "root@$GIP:/root/pve-cloud-bundle.tar.gz"
    ssh "root@$GIP" "cd /root && rm -rf $BNAME && tar -xzf pve-cloud-bundle.tar.gz && sh $BNAME/install.sh && rm -rf $BNAME pve-cloud-bundle.tar.gz"
  fi
  info "Appliance $UPDATE aktualisiert."
  exit 0
fi

# ---------------------------------------------------------------- parameters
[ -n "$IP" ] || die "--ip fehlt (z. B. --ip 172.20.40.252/24 --gw 172.20.40.1, oder --ip dhcp)"
if [ "$IP" != dhcp ]; then
  [[ "$IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+/[0-9]+$ ]] || die "--ip im Format a.b.c.d/nn angeben"
  [ -n "$GW" ] || die "--gw fehlt"
  ADDR=${IP%/*}
  if ping -c1 -W1 "$ADDR" >/dev/null 2>&1; then die "$ADDR antwortet bereits auf Ping – Adresse ist belegt"; fi
fi
ip link show "$BRIDGE" >/dev/null 2>&1 || die "Bridge $BRIDGE existiert nicht"

HVM=$(pvesh get "/nodes/$NODE/status" --output-format json | python3 -I -c 'import json,sys; print("1" if str((json.load(sys.stdin).get("cpuinfo") or {}).get("hvm")).strip().lower() in ("1", "true") else "0")')
if [ "$TYPE" = auto ]; then
  if [ "$HVM" = 1 ] && [ -e /dev/kvm ]; then TYPE=vm; else TYPE=lxc; fi
fi
[ "$TYPE" = lxc ] || [ "$TYPE" = vm ] || die "--type muss auto, lxc oder vm sein"
[ "$TYPE" = vm ] && [ "$HVM" != 1 ] && info "Warnung: keine Hardware-Virtualisierung – die VM läuft emuliert und langsam"
MEMORY=${MEMORY:-$([ "$TYPE" = lxc ] && echo 512 || echo 1024)}
DISK=${DISK:-$([ "$TYPE" = lxc ] && echo 4 || echo 8)}
VMID=${VMID:-$(pvesh get /cluster/nextid)}
pvesh get /cluster/nextid --vmid "$VMID" >/dev/null 2>&1 || die "VMID $VMID ist bereits vergeben"
if [ -z "$STORAGE" ]; then
  CONTENT=$([ "$TYPE" = lxc ] && echo rootdir || echo images)
  AVAIL=$(pvesm status --content "$CONTENT" --enabled 1 2>/dev/null | awk 'NR>1 {print $1}')
  if grep -qx local-lvm <<<"$AVAIL"; then STORAGE=local-lvm; else STORAGE=${AVAIL%%$'\n'*}; fi
fi
[ -n "$STORAGE" ] || die "kein geeigneter Speicher gefunden (--storage angeben)"
NET="bridge=$BRIDGE${VLAN:+,tag=$VLAN}"

# own node in the cluster status: address, cluster name
read -r HOST_IP CLUSTER <<<"$(pvesh get /cluster/status --output-format json | python3 -I -c '
import json, sys
st = json.load(sys.stdin)
me = next((s for s in st if s.get("type") == "node" and s.get("local")), {})
cl = next((s for s in st if s.get("type") == "cluster"), {})
print(me.get("ip") or "", cl.get("name") or "-")
')"
[ -n "$HOST_IP" ] || die "eigene IP-Adresse im Clusterstatus nicht gefunden"
[ "$CLUSTER" = - ] && CLUSTER=""
CERT=/etc/pve/local/pveproxy-ssl.pem
[ -f "$CERT" ] || CERT=/etc/pve/local/pve-ssl.pem
FP=$(openssl x509 -in "$CERT" -noout -fingerprint -sha256 | cut -d= -f2)

cat <<EOF

PVE Cloud Appliance bereitstellen
  Host            $NODE ($HOST_IP)${CLUSTER:+, Cluster $CLUSTER}
  Gasttyp         $([ "$TYPE" = lxc ] && echo "Container (LXC, unprivilegiert)" || echo "VM (Debian 13 Cloud-Image)")
  VMID / Name     $VMID / $NAME
  Netzwerk        $IP${GW:+ via $GW} auf $NET
  Ressourcen      $MEMORY MiB RAM, $DISK GiB auf $STORAGE
  Inventar        $([ "$REGISTER" = 1 ] && echo "dieser Host wird automatisch eingetragen" || echo "kein automatischer Eintrag")

EOF
if [ "$YES" != 1 ]; then
  a=""
  if [ -t 0 ]; then
    read -r -p "Fortfahren? [j/N] " a || true
  elif { : </dev/tty; } 2>/dev/null; then
    read -r -p "Fortfahren? [j/N] " a </dev/tty || true  # e.g. "curl … | bash": stdin is the script
  else
    die "keine Rückfrage möglich (kein Terminal) – zum Bestätigen --yes angeben"
  fi
  case "$a" in j|J|y|Y|ja|Ja) ;; *) die "abgebrochen" ;; esac
fi

# ---------------------------------------------------------------- seed files
SEED="$WORK/seed"
mkdir -p "$SEED"
SETUP_CODE=$(python3 -I -c 'import secrets; print("-".join(secrets.token_hex(2).upper() for _ in range(4)))')
printf '%s\n' "$SETUP_CODE" > "$SEED/setup-code"
SAN=$([ "$IP" != dhcp ] && echo "\"${IP%/*}\"" || true)
printf '{"port": 443, "tls_san": [%s]}\n' "$SAN" > "$SEED/config.json"
printf '{"vmid": %s, "type": "%s", "node": "%s", "deployed": %s, "version": "%s"}\n' \
  "$VMID" "$([ "$TYPE" = lxc ] && echo lxc || echo qemu)" "$NODE" "$(date +%s)" "${BNAME#pve-cloud-appliance-}" > "$SEED/appliance.json"
if [ "$REGISTER" = 1 ]; then
  BOOT_TOKEN="pvecloud-bootstrap-$(date +%s)"
  TOKJSON=$(pveum user token add root@pam "$BOOT_TOKEN" --privsep 0 --expire $(( $(date +%s) + 3600 )) \
    --comment "PVE Cloud Appliance: einmalige Registrierung (läuft nach 1 h ab)" --output-format json)
  TOKJSON="$TOKJSON" python3 -I -c '
import json, os, sys
path, host, fp, takeover, name = sys.argv[1:6]
tok = json.loads(os.environ["TOKJSON"])
data = {"host": host, "port": 8006, "fingerprint": fp, "tokenid": tok["full-tokenid"], "secret": tok["value"],
        "name": name, "takeover": takeover == "1"}
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
with os.fdopen(fd, "w") as fh:
    json.dump(data, fh)
' "$SEED/bootstrap.json" "$HOST_IP" "$FP" "$TAKEOVER" "${CLUSTER:-$NODE}"
  unset TOKJSON
fi

# ---------------------------------------------------------------- container
deploy_lxc() {
  local tmpl
  tmpl=$(pveam list local 2>/dev/null | awk 'NR>1 {print $1}' | grep -E "$CT_TEMPLATE_PATTERN" | sort -V | tail -n1 || true)
  if [ -z "$tmpl" ]; then
    info "Lade Debian-13-Vorlage herunter"
    pveam update >/dev/null
    local avail
    avail=$(pveam available --section system | awk '{print $2}' | grep -E "$CT_TEMPLATE_PATTERN" | sort -V | tail -n1)
    [ -n "$avail" ] || die "keine Debian-13-Vorlage verfügbar"
    pveam download local "$avail" >/dev/null
    tmpl="local:vztmpl/$avail"
  fi
  info "Erstelle Container $VMID aus $tmpl"
  local ipconf="ip=$IP${GW:+,gw=$GW}"
  [ "$IP" = dhcp ] && ipconf="ip=dhcp"
  pct create "$VMID" "$tmpl" --hostname "$NAME" --memory "$MEMORY" --swap 256 --cores 1 \
    --rootfs "$STORAGE:$DISK" --net0 "name=eth0,$NET,$ipconf" --unprivileged 1 --features nesting=1 \
    --onboot 1 --startup order=1 ${DNS:+--nameserver "$DNS"} \
    --description "PVE Cloud Appliance – zentrale Verwaltung (Web: https://${IP%/*}/)" --tags pve-cloud >/dev/null
  pct start "$VMID"
  local state=""
  for _ in $(seq 1 60); do
    state=$(pct exec "$VMID" -- systemctl is-system-running 2>/dev/null || true)
    case "$state" in running|degraded) break ;; esac
    sleep 1
  done
  [ -n "$state" ] || die "der Container startet nicht"
  info "Installiere die Appliance im Container"
  pct exec "$VMID" -- install -d -m 0700 /root/pve-cloud-seed
  for f in "$SEED"/*; do pct push "$VMID" "$f" "/root/pve-cloud-seed/$(basename "$f")" --perms 0600; done
  pct push "$VMID" "$BUNDLE" /root/pve-cloud-bundle.tar.gz
  pct exec "$VMID" -- sh -c "cd /root && tar -xzf pve-cloud-bundle.tar.gz && sh $BNAME/install.sh --seed /root/pve-cloud-seed && rm -rf $BNAME pve-cloud-bundle.tar.gz"
}

# ---------------------------------------------------------------- virtual machine
deploy_vm() {
  local img=/var/lib/vz/import/debian-13-genericcloud-amd64.qcow2
  if [ ! -f "$img" ]; then
    info "Lade Debian-13-Cloud-Image herunter"
    mkdir -p /var/lib/vz/import
    curl -fsSL -o "$img.part" "$CLOUD_IMAGE_URL" && mv "$img.part" "$img"
  fi
  local snipstore
  snipstore=$(pvesm status --content snippets --enabled 1 2>/dev/null | awk 'NR>1 {print $1; exit}')
  [ -n "$snipstore" ] || die "kein Speicher mit Inhalt „snippets“ (z. B. local: Datacenter → Storage → local → Inhalt „Snippets“ aktivieren)"
  local snipdir
  snipdir=$(pvesm path "$snipstore:snippets/x" 2>/dev/null | sed 's#/x$##')
  [ -d "$snipdir" ] || mkdir -p "$snipdir"
  local snippet="pve-cloud-$VMID-user.yaml"
  local pubkey=""
  [ -f /root/.ssh/id_rsa.pub ] && pubkey=$(cat /root/.ssh/id_rsa.pub)
  {
    echo "#cloud-config"
    echo "hostname: $NAME"
    echo "manage_etc_hosts: true"
    echo "package_update: true"
    echo "packages: [qemu-guest-agent, openssl]"
    [ -n "$pubkey" ] && printf 'users:\n  - name: root\n    ssh_authorized_keys: ["%s"]\ndisable_root: false\n' "$pubkey"
    echo "write_files:"
    for f in "$SEED"/*; do
      printf '  - path: /root/pve-cloud-seed/%s\n    permissions: "0600"\n    encoding: b64\n    content: %s\n' "$(basename "$f")" "$(base64 -w0 "$f")"
    done
    printf '  - path: /root/pve-cloud-bundle.tar.gz\n    permissions: "0600"\n    encoding: b64\n    content: %s\n' "$(base64 -w0 "$BUNDLE")"
    echo "runcmd:"
    echo "  - [systemctl, enable, --now, qemu-guest-agent]"
    echo "  - [sh, -c, 'cd /root && tar -xzf pve-cloud-bundle.tar.gz && sh $BNAME/install.sh --seed /root/pve-cloud-seed && rm -rf $BNAME pve-cloud-bundle.tar.gz']"
  } > "$snipdir/$snippet"
  chmod 0600 "$snipdir/$snippet"
  info "Erstelle VM $VMID"
  local ipconf="ip=$IP${GW:+,gw=$GW}"
  [ "$IP" = dhcp ] && ipconf="ip=dhcp"
  qm create "$VMID" --name "$NAME" --memory "$MEMORY" --cores 1 --cpu x86-64-v2-AES --ostype l26 \
    --net0 "virtio,$NET" --scsihw virtio-scsi-single \
    --scsi0 "$STORAGE:0,import-from=$img,discard=on,iothread=1" --ide2 "$STORAGE:cloudinit" \
    --boot order=scsi0 --serial0 socket --vga serial0 --agent 1 --onboot 1 --startup order=1 \
    --ipconfig0 "$ipconf" ${DNS:+--nameserver "$DNS"} --cicustom "user=$snipstore:snippets/$snippet" \
    --description "PVE Cloud Appliance – zentrale Verwaltung (Web: https://${IP%/*}/)" --tags pve-cloud >/dev/null
  qm disk resize "$VMID" scsi0 "${DISK}G" >/dev/null
  qm start "$VMID"
  VM_SNIPPET="$snipdir/$snippet"
}

VM_SNIPPET=""
if [ "$TYPE" = lxc ]; then deploy_lxc; else deploy_vm; fi

# ---------------------------------------------------------------- wait until ready
if [ "$IP" != dhcp ]; then
  URL="https://${IP%/*}"
  info "Warte auf $URL"
  READY=0
  for _ in $(seq 1 $([ "$TYPE" = vm ] && echo 180 || echo 60)); do
    CFG=$(curl -ksf --max-time 3 "$URL/cloud/config.json" 2>/dev/null || true)
    if [ -n "$CFG" ]; then
      READY=1
      if [ "$REGISTER" != 1 ] || grep -q '"connected": true' <<<"$CFG"; then break; fi
    fi
    sleep 2
  done
  [ "$READY" = 1 ] || die "die Appliance antwortet nicht unter $URL"
  if [ "$REGISTER" = 1 ] && ! grep -q '"connected": true' <<<"$CFG"; then
    info "Warnung: der Host wurde (noch) nicht eingetragen – bitte in der Oberfläche unter „Hosts & Cluster“ prüfen"
  fi
fi
if [ -n "$VM_SNIPPET" ]; then
  # the user-data contained the one-time token: remove it and regenerate the cloud-init drive
  rm -f "$VM_SNIPPET"
  qm set "$VMID" --delete cicustom >/dev/null
  qm cloudinit update "$VMID" >/dev/null 2>&1 || true
fi
if [ -n "$BOOT_TOKEN" ]; then
  pveum user token remove root@pam "$BOOT_TOKEN" >/dev/null 2>&1 || true
  BOOT_TOKEN=""
fi
APPFP=$(echo | openssl s_client -connect "${IP%/*}:443" 2>/dev/null | openssl x509 -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2 || true)

cat <<EOF

Fertig. Die PVE Cloud Appliance läuft als $([ "$TYPE" = lxc ] && echo Container || echo VM) $VMID auf $NODE.

  Adresse            https://${IP%/*}/
  Einrichtungscode   $SETUP_CODE
  Zertifikat         ${APPFP:-?}

Beim ersten Aufruf legen Sie mit dem Einrichtungscode den ersten Administrator an.
Weitere Hosts fügen Sie in der Oberfläche unter „Hosts & Cluster“ hinzu.
EOF

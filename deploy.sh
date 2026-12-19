#!/bin/bash
# PVE Cloud Appliance direkt aus GitHub auf einem Proxmox-VE-Host bereitstellen (als root).
#
# Im geklonten Repository:
#   ./deploy.sh --ip 172.20.40.252/24 --gw 172.20.40.1
#
# Ohne Klon, direkt aus dem privaten Repository (Token mit Leserecht in /root/.github-token):
#   curl -fsSL -H "Authorization: Bearer $(cat /root/.github-token)" \
#     https://raw.githubusercontent.com/blackefect/c-cloud/main/deploy.sh \
#     | bash -s -- --token-file /root/.github-token --ip 172.20.40.252/24 --gw 172.20.40.1
#
# Bestehende Appliance aktualisieren (auf dem Host, auf dem sie läuft):
#   ./deploy.sh --update 101
#
# Eigene Optionen dieses Skripts:
#   --repo OWNER/NAME    GitHub-Repository (Standard: blackefect/c-cloud oder $PVE_CLOUD_REPO)
#   --ref NAME           Branch oder Tag (Standard: main)
#   --token-file DATEI   Fine-grained Personal Access Token (nur dieses Repository, Recht
#                        „Contents: Read-only“); alternativ Umgebungsvariable GITHUB_TOKEN
#   --ssh-key DATEI      SSH-Schlüssel, der im Repository als Deploy Key eingetragen ist (braucht git)
#   --local              nicht herunterladen, sondern den Code neben diesem Skript verwenden
# Alle anderen Optionen gehen unverändert an deploy/deploy-appliance.sh
# (u. a. --ip, --gw, --bridge, --vlan, --vmid, --storage, --memory, --type, --update, --yes; siehe --help).

# Everything runs inside main(), so that bash has read the whole script before anything is
# executed – important for "curl … | bash", where stdin is the script itself.
main() {
  set -euo pipefail
  local REPO="${PVE_CLOUD_REPO:-blackefect/c-cloud}" REF=main TOKEN_FILE="" SSH_KEY="" LOCAL=0 HELP=0
  local -a ARGS=()
  while [ $# -gt 0 ]; do
    case "$1" in
      --repo) REPO="$2"; shift 2 ;;
      --ref) REF="$2"; shift 2 ;;
      --token-file) TOKEN_FILE="$2"; shift 2 ;;
      --ssh-key) SSH_KEY="$2"; shift 2 ;;
      --local) LOCAL=1; shift ;;
      -h|--help) HELP=1; ARGS+=("$1"); shift ;;
      *) ARGS+=("$1"); shift ;;
    esac
  done
  die() { echo "FEHLER: $*" >&2; exit 1; }
  info() { echo "==> $*"; }

  local HERE=""
  case "${BASH_SOURCE[0]:-}" in
    */*) HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd || true) ;;
    ?*) [ -f "${BASH_SOURCE[0]}" ] && HERE=$(pwd) ;;
  esac
  if [ "$HELP" = 1 ]; then
    if [ -n "$HERE" ] && [ -f "$HERE/deploy.sh" ]; then sed -n '2,25p' "$HERE/deploy.sh" | sed 's/^# \{0,1\}//'; fi
    [ -n "$HERE" ] && [ -x "$HERE/deploy/deploy-appliance.sh" ] && { echo; "$HERE/deploy/deploy-appliance.sh" --help; }
    exit 0
  fi
  [ "$(id -u)" = 0 ] || die "bitte als root auf dem Proxmox-VE-Host ausführen"
  command -v pveversion >/dev/null || die "das ist kein Proxmox-VE-Host"

  # code next to this script (cloned repository)?
  if [ -n "$HERE" ] && [ -f "$HERE/deploy/deploy-appliance.sh" ] && [ -f "$HERE/app/server.py" ] \
     && { [ "$LOCAL" = 1 ] || [ -z "$TOKEN_FILE$SSH_KEY${GITHUB_TOKEN:-}" ]; }; then
    info "Verwende den Code in $HERE"
    bash "$HERE/deploy/deploy-appliance.sh" "${ARGS[@]}"
    return
  fi
  [ "$LOCAL" = 1 ] && die "--local: neben diesem Skript liegt kein vollständiger Quellbaum"
  [ -n "$REPO" ] || die "--repo OWNER/NAME angeben"
  [[ "$REPO" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || die "--repo im Format OWNER/NAME angeben"

  # global (not local): the EXIT trap runs outside main()
  WORK=$(mktemp -d /tmp/pve-cloud-src.XXXXXX)
  trap 'rm -rf "${WORK:-}"' EXIT
  local SRC="$WORK/src"
  mkdir -p "$SRC"

  if [ -n "$SSH_KEY" ]; then
    command -v git >/dev/null || die "--ssh-key braucht git (apt install git)"
    [ -r "$SSH_KEY" ] || die "SSH-Schlüssel $SSH_KEY nicht lesbar"
    # GitHub's published SSH host keys (https://api.github.com/meta), no trust-on-first-use
    cat > "$WORK/known_hosts" <<'KEYS'
github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl
github.com ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBEmKSENjQEezOmxkZMy7opKgwFB9nkt5YRrYMjNuG5N87uRgg6CLrbo5wAdT/y6v0mKV0U2w0WZ2YB/++Tpockg=
github.com ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQCj7ndNxQowgcQnjshcLrqPEiiphnt+VTTvDP6mHBL9j1aNUkY4Ue1gvwnGLVlOhGeYrnZaMgRK6+PKCUXaDbC7qtbW8gIkhL7aGCsOr/C56SJMy/BCZfxd1nWzAOxSDPgVsmerOBYfNqltV9/hWCqBywINIR+5dIg6JTJ72pcEpEjcYgXkE2YEFXV1JHnsKgbLWNlhScqb2UmyRkQyytRLtL+38TGxkxCflmO+5Z8CSSNY7GidjMIZ7Q4zMjA2n1nGrlTDkzwDCsw+wqFPGQA179cnfGWOWRVruj16z6XyvxvjJwbz0wQZ75XK5tKSb7FNyeIEs4TT4jk+S4dhPeAUC5y+bDYirYgM4GC7uEnztnZyaVWQ7B381AK4Qdrwt51ZqExKbQpTUNn+EjqoTwvqNj4kqx5QUCI0ThS/YkOxJCXmPUWZbhjpCg56i+2aB6CmK2JGhn57K5mj0MNdBXA4/WnwH6XoPWJzK5Nyu2zB3nAZp+S5hpQs+p1vN1/wsjk=
KEYS
    info "Lade $REPO ($REF) per SSH"
    GIT_SSH_COMMAND="ssh -i $(printf %q "$SSH_KEY") -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$WORK/known_hosts" \
      git clone -q --depth 1 --branch "$REF" "git@github.com:$REPO.git" "$SRC" || die "Klonen fehlgeschlagen (Deploy Key eingetragen?)"
  else
    local TOKEN="${GITHUB_TOKEN:-}"
    if [ -n "$TOKEN_FILE" ]; then
      [ -r "$TOKEN_FILE" ] || die "Token-Datei $TOKEN_FILE nicht lesbar"
      TOKEN=$(tr -d ' \r\n' < "$TOKEN_FILE")
    fi
    local -a AUTH=()
    if [ -n "$TOKEN" ]; then
      # header from a 0600 file, so the token does not appear in the process list
      (umask 077; printf 'Authorization: Bearer %s\n' "$TOKEN" > "$WORK/auth")
      AUTH=(-H "@$WORK/auth")
    fi
    info "Lade $REPO ($REF) über die GitHub-API"
    local CODE
    CODE=$(curl -sSL "${AUTH[@]}" -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
      -o "$WORK/src.tar.gz" -w "%{http_code}" "https://api.github.com/repos/$REPO/tarball/$REF") || die "Download fehlgeschlagen"
    case "$CODE" in
      200) ;;
      401) die "GitHub: Token ungültig oder abgelaufen" ;;
      404) die "GitHub: $REPO@$REF nicht gefunden – bei einem privaten Repository Token angeben (--token-file)" ;;
      *) die "GitHub antwortet mit HTTP $CODE" ;;
    esac
    tar -xzf "$WORK/src.tar.gz" -C "$SRC" --strip-components=1 --no-same-owner
  fi
  [ -f "$SRC/deploy/deploy-appliance.sh" ] && [ -f "$SRC/app/server.py" ] || die "das Repository enthält keine PVE Cloud Appliance"
  info "Version $(sed -n 's/^VERSION = "\(.*\)"$/\1/p' "$SRC/app/server.py")"
  bash "$SRC/deploy/deploy-appliance.sh" "${ARGS[@]}"
}

main "$@"

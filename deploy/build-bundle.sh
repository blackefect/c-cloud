#!/bin/sh
# Builds dist/pve-cloud-appliance-<version>.tar.gz from the source tree.
set -eu
ROOT=$(cd "$(dirname "$0")/.." && pwd)
VERSION=$(sed -n 's/^VERSION = "\(.*\)"$/\1/p' "$ROOT/app/server.py")
[ -n "$VERSION" ] || { echo "Version nicht gefunden" >&2; exit 1; }
python3 -I "$ROOT/tests/run.py" >/dev/null || { echo "Tests schlagen fehl – kein Bundle gebaut" >&2; exit 1; }
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
B="$WORK/pve-cloud-appliance-$VERSION"
mkdir -p "$B/pve-cloud"
cp -a "$ROOT/app/." "$B/pve-cloud/"
find "$B" -name __pycache__ -prune -exec rm -rf {} +
cp "$ROOT/deploy/install.sh" "$ROOT/deploy/pve-cloud.service" "$B/"
[ -f "$ROOT/README.md" ] && cp "$ROOT/README.md" "$B/"
mkdir -p "$ROOT/dist"
OUT="$ROOT/dist/pve-cloud-appliance-$VERSION.tar.gz"
tar -C "$WORK" --owner=0 --group=0 --numeric-owner -czf "$OUT" "pve-cloud-appliance-$VERSION"
sha256sum "$OUT" | sed "s#$ROOT/dist/##" > "$OUT.sha256"
echo "$OUT"

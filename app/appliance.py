"""The appliance itself (Docker container): settings, certificate, configuration backup.

Everything the appliance knows lives in the state directory (a Docker volume). The only
thing configured outside the web GUI is the network address, which the container host
provides; all other settings are made in the first-start setup and on the "Appliance" page.
"""

import base64
import hashlib
import hmac
import ipaddress
import json
import logging
import os
import re
import secrets
import socket
import subprocess
import tempfile
import time

from common import ApiError, JsonFile

log = logging.getLogger("pve-cloud")

# files of the state directory that make up the configuration
STATE_FILES = ("instance.key", "session.key", "secrets.json", "connections.json", "sso.json",
               "tenants.json", "ssh-keys.json", "settings.json")
MAGIC = b"PVECLOUD-BACKUP\x001"
KDF_ITER = 600000
LABEL = r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
NAME_RE = re.compile(r"^(?:\*\.)?%s(?:\.%s)*$" % (LABEL, LABEL))


def uptime():
    try:
        with open("/proc/uptime") as fh:
            return int(float(fh.read().split()[0]))
    except (OSError, ValueError, IndexError):
        return None


def runtime():
    if os.environ.get("PVE_CLOUD_RUNTIME"):
        return os.environ["PVE_CLOUD_RUNTIME"]
    if os.path.exists("/.dockerenv"):
        return "docker"
    return "host"


def parse_names(raw):
    """DNS names / IP addresses for the certificate (comma, space or newline separated)."""
    out = []
    items = raw if isinstance(raw, list) else re.split(r"[\s,;]+", str(raw or ""))
    for item in items:
        item = str(item).strip().strip("[]").lower()
        if not item:
            continue
        try:
            out.append(str(ipaddress.ip_address(item)))
            continue
        except ValueError:
            pass
        if len(item) > 253 or not NAME_RE.match(item):
            raise ApiError(400, "Ungültiger Name oder ungültige Adresse: %s" % item, {"names": "ungültig: %s" % item})
        out.append(item)
    out = list(dict.fromkeys(out))
    if len(out) > 20:
        raise ApiError(400, "Höchstens 20 Namen/Adressen", {"names": "zu viele"})
    return out


class Settings:
    """settings.json: what the setup wizard and the Appliance page configure."""

    DEFAULT = {"brand": "", "names": [], "setup": {}, "maintenance": {}}

    def __init__(self, state_dir):
        self.file = JsonFile(os.path.join(state_dir, "settings.json"), self.DEFAULT)

    def load(self):
        return self.file.load()

    def update(self, **values):
        with self.file.lock:
            data = self.file.load()
            data.update(values)
            self.file.save(data)
            return data

    def setup_completed(self):
        return bool(self.load()["setup"].get("completed"))

    def complete_setup(self, user):
        with self.file.lock:
            data = self.file.load()
            data["setup"] = {"completed": int(time.time()), "by": user}
            self.file.save(data)


# ---------------------------------------------------------------------- certificate
def _openssl(args, data=None, timeout=60):
    try:
        return subprocess.run(["openssl"] + args, input=data, capture_output=True, timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ApiError(500, "openssl nicht ausführbar: %s" % exc) from exc


def _write(path, data, mode):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tmp-")
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _install(cert, key, cert_pem, key_pem):
    """Writes key and certificate atomically (the TLS manager is reloaded by the caller)."""
    _write(key, key_pem, 0o600)
    _write(cert, cert_pem, 0o644)


def self_signed(cert, key, names, brand="PVE Cloud"):
    """New self-signed EC certificate for the given names (plus the container hostname)."""
    host = socket.gethostname()
    sans = []
    for n in list(names) + [host, "localhost"]:
        try:
            ipaddress.ip_address(n)
            sans.append("IP:%s" % n)
        except ValueError:
            sans.append("DNS:%s" % n)
    cn = re.sub(r"[/=,+]", "", (names[0] if names else host))[:64]
    org = re.sub(r"[/=,+]", "", brand or "")[:60] or "PVE Cloud"
    with tempfile.TemporaryDirectory() as tmp:
        c, k = os.path.join(tmp, "cert.pem"), os.path.join(tmp, "key.pem")
        res = _openssl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
                        "-days", "3650", "-subj", "/CN=%s/O=%s" % (cn, org),
                        "-addext", "subjectAltName=%s" % ",".join(dict.fromkeys(sans)),
                        "-addext", "basicConstraints=critical,CA:FALSE",
                        "-addext", "extendedKeyUsage=serverAuth", "-keyout", k, "-out", c])
        if res.returncode != 0:
            raise ApiError(500, "Zertifikat konnte nicht erstellt werden: %s" % res.stderr.decode(errors="replace")[-300:])
        with open(c, "rb") as fh:
            cert_pem = fh.read()
        with open(k, "rb") as fh:
            key_pem = fh.read()
    _install(cert, key, cert_pem, key_pem)
    log.info("self-signed certificate created for %s", ", ".join(sans))


def custom_certificate(cert, key, cert_pem, key_pem):
    """Own certificate (PEM, optionally with chain) and unencrypted private key."""
    cert_pem = str(cert_pem or "").strip().encode()
    key_pem = str(key_pem or "").strip().encode()
    if b"-----BEGIN CERTIFICATE-----" not in cert_pem:
        raise ApiError(400, "Kein Zertifikat im PEM-Format", {"cert": "PEM-Zertifikat erwartet"})
    if b"PRIVATE KEY-----" not in key_pem or b"ENCRYPTED" in key_pem:
        raise ApiError(400, "Kein unverschlüsselter privater Schlüssel im PEM-Format",
                       {"key": "unverschlüsselter PEM-Schlüssel erwartet"})
    a = _openssl(["x509", "-noout", "-pubkey"], cert_pem)
    if a.returncode != 0:
        raise ApiError(400, "Das Zertifikat ist ungültig", {"cert": "ungültig"})
    b = _openssl(["pkey", "-pubout"], key_pem)
    if b.returncode != 0:
        raise ApiError(400, "Der Schlüssel ist ungültig", {"key": "ungültig"})
    if a.stdout.strip() != b.stdout.strip():
        raise ApiError(400, "Zertifikat und Schlüssel passen nicht zusammen", {"key": "passt nicht zum Zertifikat"})
    if _openssl(["x509", "-noout", "-checkend", "0"], cert_pem).returncode != 0:
        raise ApiError(400, "Das Zertifikat ist abgelaufen", {"cert": "abgelaufen"})
    _install(cert, key, cert_pem + b"\n", key_pem + b"\n")
    log.info("custom certificate installed")


# ---------------------------------------------------------------------- configuration backup
def _keys(passphrase, salt):
    km = hashlib.pbkdf2_hmac("sha256", str(passphrase).encode(), salt, KDF_ITER, dklen=64)
    return km[:32], km[32:]


def export_backup(state_dir, passphrase, version):
    """Encrypted, authenticated archive of the configuration (AES-256-CBC, then HMAC-SHA256)."""
    if len(passphrase or "") < 10:
        raise ApiError(400, "Das Kennwort der Sicherung muss mindestens 10 Zeichen haben",
                       {"passphrase": "mindestens 10 Zeichen"})
    files = {}
    for name in STATE_FILES:
        try:
            with open(os.path.join(state_dir, name), "rb") as fh:
                files[name] = base64.b64encode(fh.read()).decode()
        except FileNotFoundError:
            continue
    payload = json.dumps({"format": 1, "version": version, "created": int(time.time()),
                          "hostname": socket.gethostname(), "files": files}).encode()
    salt, iv = secrets.token_bytes(16), secrets.token_bytes(16)
    ekey, mkey = _keys(passphrase, salt)
    res = _openssl(["enc", "-aes-256-cbc", "-K", ekey.hex(), "-iv", iv.hex()], payload)
    if res.returncode != 0:
        raise ApiError(500, "Verschlüsselung fehlgeschlagen")
    body = MAGIC + salt + iv + res.stdout
    return body + hmac.new(mkey, body, hashlib.sha256).digest()


def read_backup(blob, passphrase):
    head = len(MAGIC)
    if not blob.startswith(MAGIC) or len(blob) < head + 32 + 16 + 32:
        raise ApiError(400, "Das ist keine Sicherung der PVE Cloud Appliance", {"file": "unbekanntes Format"})
    body, tag = blob[:-32], blob[-32:]
    salt, iv = body[head:head + 16], body[head + 16:head + 32]
    ekey, mkey = _keys(passphrase or "", salt)
    if not hmac.compare_digest(hmac.new(mkey, body, hashlib.sha256).digest(), tag):
        raise ApiError(400, "Falsches Kennwort oder beschädigte Sicherung", {"passphrase": "falsch"})
    res = _openssl(["enc", "-d", "-aes-256-cbc", "-K", ekey.hex(), "-iv", iv.hex()], body[head + 32:])
    if res.returncode != 0:
        raise ApiError(400, "Die Sicherung lässt sich nicht entschlüsseln")
    data = json.loads(res.stdout)
    if data.get("format") != 1 or not isinstance(data.get("files"), dict):
        raise ApiError(400, "Unbekanntes Sicherungsformat")
    files = {}
    for name, b64 in data["files"].items():
        if name in STATE_FILES:
            files[name] = base64.b64decode(b64)
            if name.endswith(".json"):
                json.loads(files[name])
    if "sso.json" not in files:
        raise ApiError(400, "Die Sicherung ist unvollständig")
    return data, files


def restore_backup(state_dir, files):
    """Replaces the configuration files of the state directory with those of a backup."""
    for name in STATE_FILES:
        path = os.path.join(state_dir, name)
        if name in files:
            _write(path, files[name], 0o600)
        elif os.path.exists(path):
            os.unlink(path)

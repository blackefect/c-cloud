#!/usr/bin/env python3
"""PVE Cloud Appliance - backend.

Runs inside its own guest and manages any number of Proxmox VE clusters and
standalone hosts ("connections"), similar to a vCenter Server Appliance:

* own single sign-on (users, groups, roles, permissions on inventory objects, TOTP),
* an API gateway: /api2/json/* is forwarded to the right host with the user's
  own API token, so Proxmox VE itself enforces and filters every request,
* synchronisation of the SSO directory to all hosts, tenants with limits,
  placement, migration between hosts and HA for the appliance itself.

Only the Python standard library is used.
"""

import base64
import concurrent.futures
import gzip
import hashlib
import hmac
import http.client
import ipaddress
import json
import logging
import mimetypes
import os
import re
import select
import secrets
import signal
import socket
import socketserver
import ssl
import subprocess
import sys
import threading
import time
import urllib.parse
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

VERSION = "2.3.0"
APP_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, APP_DIR)  # python3 -I does not add the script directory

# pylint: disable=wrong-import-position
import appliance as appliance_mod  # noqa: E402
import inventory as inventory_mod  # noqa: E402
import pve  # noqa: E402
import sso as sso_mod  # noqa: E402
import tenancy  # noqa: E402
from common import ApiError, JsonFile, latin1, read_secret_file  # noqa: E402
from pve import PveError  # noqa: E402

CONFIG_FILE = os.environ.get("PVE_CLOUD_CONFIG", "/etc/pve-cloud/config.json")

DEFAULT_FLAVORS = [
    {"id": "xs", "name": "XS", "cores": 1, "memory": 1024, "disk": 10},
    {"id": "s", "name": "S", "cores": 1, "memory": 2048, "disk": 20},
    {"id": "m", "name": "M", "cores": 2, "memory": 4096, "disk": 40},
    {"id": "l", "name": "L", "cores": 4, "memory": 8192, "disk": 80},
    {"id": "xl", "name": "XL", "cores": 8, "memory": 16384, "disk": 160},
]

DEFAULT_CONFIG = {
    "listen": "::",
    "port": 443,
    "cert": "/etc/pve-cloud/tls/cert.pem",
    "key": "/etc/pve-cloud/tls/key.pem",
    "tls_san": [],
    "http_port": 0,
    "public_port": 443,
    "webroot": os.path.join(APP_DIR, "www"),
    "state_dir": os.environ.get("STATE_DIRECTORY", "/var/lib/pve-cloud"),
    "setup_code_file": "",
    "brand": "PVE Cloud",
    "login_max_failures": 10,
    "login_window": 600,
    "hsts": False,
    "debug": False,
    "flavors": DEFAULT_FLAVORS,
}

log = logging.getLogger("pve-cloud")


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    try:
        with open(CONFIG_FILE, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            cfg.update({k: v for k, v in data.items() if k in DEFAULT_CONFIG})
    except FileNotFoundError:
        pass
    except Exception as exc:  # noqa: BLE001
        print("pve-cloud: cannot read %s: %s" % (CONFIG_FILE, exc), file=sys.stderr)
    for key in ("listen", "port", "http_port", "public_port", "brand", "state_dir", "cert", "key"):
        val = os.environ.get("PVE_CLOUD_" + key.upper())
        if val:
            cfg[key] = int(val) if key.endswith("port") else val
    if not cfg["setup_code_file"]:
        cfg["setup_code_file"] = os.path.join(cfg["state_dir"], "setup-code")
    return cfg


CFG = load_config()
BUFFER_LIMIT = 1 << 20
CHUNK = 64 * 1024
UP_TIMEOUT = 600
COOKIE = "PVECloudAuth"

HOP_HEADERS = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "proxy-connection", "te", "trailer", "trailers", "transfer-encoding", "upgrade",
}
DROP_HEADERS = HOP_HEADERS | {
    "host", "content-length", "cookie", "authorization", "csrfpreventiontoken", "x-pve-connection",
    "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-real-ip", "forwarded", "origin", "referer",
}
STATIC_PROXY = ("/novnc/", "/xtermjs/")
STATIC_PROXY_FILES = {"/qrcode.min.js"}
CONSOLE_TYPES = {"kvm", "lxc", "shell", "upgrade", "cmd"}
API_PATH_RE = re.compile(r"^/api2/(json|extjs)(/[^?]*)?(?:\?(.*))?$")
NODE_PATH_RE = re.compile(r"^/nodes/([^/]+)(?:/.*)?$")
AGGREGATES = {"/nodes", "/cluster/resources", "/cluster/tasks", "/cluster/status", "/cluster/nextid", "/pools"}
CAP_GROUPS = {
    "vms": re.compile(r"^(VM\.|Permissions\.Modify$)"),
    "storage": re.compile(r"^(Datastore\.|Permissions\.Modify$)"),
    "nodes": re.compile(r"^(Sys\.|Permissions\.Modify$)"),
    "sdn": re.compile(r"^(SDN\.|Permissions\.Modify$)"),
    "dc": re.compile(r"^(Sys\.Audit$|Sys\.Modify$|SDN\.)"),
    "mapping": re.compile(r"^Mapping\."),
}


class QuietAbort(Exception):
    """Abort a connection without logging."""


# --------------------------------------------------------------------------
# TLS (own certificate; generated on first start)
# --------------------------------------------------------------------------
def ensure_certificate(cert, key, sans):
    if os.path.isfile(cert) and os.path.isfile(key):
        return
    os.makedirs(os.path.dirname(cert), exist_ok=True)
    host = socket.gethostname()
    names = ["DNS:%s" % host, "DNS:localhost"]
    try:
        fqdn = socket.getfqdn()
        if fqdn and fqdn != host:
            names.append("DNS:%s" % fqdn)
    except OSError:
        pass
    for san in sans or []:
        try:
            ipaddress.ip_address(san)
            names.append("IP:%s" % san)
        except ValueError:
            names.append("DNS:%s" % san)
    cmd = ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
           "-days", "3650", "-subj", "/CN=%s/O=PVE Cloud Appliance" % host, "-addext",
           "subjectAltName=%s" % ",".join(dict.fromkeys(names)), "-keyout", key, "-out", cert]
    subprocess.run(cmd, check=True, capture_output=True, timeout=60)
    os.chmod(key, 0o600)
    log.info("self-signed certificate created: %s", cert)


class TLSManager:
    CHECK_INTERVAL = 60

    def __init__(self, cert, key):
        self.paths = (cert, key)
        self._lock = threading.Lock()
        self._ctx = None
        self._stamp = None
        self._checked = time.monotonic()
        self.generation = 0
        self.reload(force=True)

    def reload(self, force=False):
        stamp = tuple((p, os.stat(p).st_mtime_ns, os.stat(p).st_size) for p in self.paths)
        if not force and stamp == self._stamp:
            return
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.options |= ssl.OP_NO_COMPRESSION | ssl.OP_CIPHER_SERVER_PREFERENCE
        ctx.load_cert_chain(self.paths[0], self.paths[1])
        ctx.set_alpn_protocols(["http/1.1"])
        self._ctx, self._stamp = ctx, stamp
        self.generation += 1  # connections of older generations are closed (see Handler)
        log.info("TLS certificate loaded from %s", self.paths[0])

    def context(self):
        now = time.monotonic()
        if now - self._checked > self.CHECK_INTERVAL:
            with self._lock:
                if now - self._checked > self.CHECK_INTERVAL:
                    self._checked = now
                    try:
                        self.reload()
                    except Exception as exc:  # noqa: BLE001
                        log.error("TLS reload failed: %s", exc)
        return self._ctx

    def info(self):
        try:
            with open(self.paths[0], "r", encoding="utf-8") as fh:
                pem = fh.read()
            der = ssl.PEM_cert_to_DER_cert(pem.split("-----END CERTIFICATE-----")[0] + "-----END CERTIFICATE-----\n")
            info = pve.describe_certificate(der)
            info["fingerprint"] = pve.fingerprint_of(der)
            return info
        except (OSError, ValueError) as exc:
            return {"error": str(exc)}


# --------------------------------------------------------------------------
# Login rate limiting (per client IP)
# --------------------------------------------------------------------------
class LoginLimiter:
    def __init__(self, max_failures, window):
        self.max = int(max_failures)
        self.window = int(window)
        self.lock = threading.Lock()
        self.fails = {}

    def _queue(self, ip):
        q = self.fails.get(ip)
        if q is None:
            return None
        now = time.monotonic()
        while q and now - q[0] > self.window:
            q.popleft()
        if not q:
            del self.fails[ip]
            return None
        return q

    def blocked(self, ip):
        if self.max <= 0:
            return False
        with self.lock:
            q = self._queue(ip)
            return q is not None and len(q) >= self.max

    def failure(self, ip):
        with self.lock:
            if len(self.fails) > 20000:
                for key in list(self.fails)[:5000]:
                    self.fails.pop(key, None)
            self.fails.setdefault(ip, deque(maxlen=max(self.max, 1) * 2)).append(time.monotonic())

    def success(self, ip):
        with self.lock:
            self.fails.pop(ip, None)


# --------------------------------------------------------------------------
# Static files
# --------------------------------------------------------------------------
class StaticFiles:
    TYPES = {
        ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
        ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
        ".ico": "image/x-icon", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
        ".webmanifest": "application/manifest+json",
    }
    COMPRESSIBLE = ("text/", "application/json", "image/svg+xml", "application/manifest+json")

    def __init__(self, root):
        self.root = os.path.realpath(root)
        self.cache = {}
        self.lock = threading.Lock()

    def resolve(self, urlpath):
        path = urllib.parse.unquote(urlpath)
        if "\x00" in path:
            return None
        if path.endswith("/"):
            path += "index.html"
        full = os.path.realpath(os.path.join(self.root, path.lstrip("/")))
        if full != self.root and not full.startswith(self.root + os.sep):
            return None
        return full if os.path.isfile(full) else None

    def get(self, full):
        st = os.stat(full)
        with self.lock:
            ent = self.cache.get(full)
            if ent and ent["mtime"] == st.st_mtime_ns and ent["size"] == st.st_size:
                return ent
        with open(full, "rb") as fh:
            data = fh.read()
        ext = os.path.splitext(full)[1].lower()
        ctype = self.TYPES.get(ext) or mimetypes.guess_type(full)[0] or "application/octet-stream"
        gz = gzip.compress(data, 6) if ctype.startswith(self.COMPRESSIBLE) and len(data) > 1024 else None
        ent = {"mtime": st.st_mtime_ns, "size": st.st_size, "data": data, "gz": gz, "ctype": ctype,
               "etag": '"%s"' % hashlib.sha1(data).hexdigest()[:24]}
        with self.lock:
            self.cache[full] = ent
        return ent


# --------------------------------------------------------------------------
# SSH key store - public keys only, per SSO user
# --------------------------------------------------------------------------
SSH_KEY_RE = re.compile(
    r"^(ssh-ed25519|ssh-rsa|ssh-dss|ecdsa-sha2-nistp256|ecdsa-sha2-nistp384|ecdsa-sha2-nistp521|"
    r"sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+([A-Za-z0-9+/=]+)(\s+.*)?$"
)


class KeyStore:
    def __init__(self, state_dir):
        from common import JsonFile  # pylint: disable=import-outside-toplevel
        self.file = JsonFile(os.path.join(state_dir, "ssh-keys.json"), {})

    @staticmethod
    def fingerprint(pubkey):
        m = SSH_KEY_RE.match(pubkey.strip())
        raw = base64.b64decode(m.group(2) + "==="[: (4 - len(m.group(2)) % 4) % 4])
        return "SHA256:" + base64.b64encode(hashlib.sha256(raw).digest()).decode().rstrip("=")

    def list(self, user):
        return list(self.file.load().get(user, []))

    def add(self, user, name, pubkey):
        pubkey = " ".join(pubkey.strip().split())
        m = SSH_KEY_RE.match(pubkey)
        if not m:
            raise ApiError(400, "Ungültiger öffentlicher SSH-Schlüssel")
        try:
            base64.b64decode(m.group(2), validate=True)
        except Exception as exc:  # noqa: BLE001
            raise ApiError(400, "Ungültiger öffentlicher SSH-Schlüssel") from exc
        name = name.strip()
        if not re.match(r"^[\w .@+-]{1,64}$", name):
            raise ApiError(400, "Ungültiger Name (1-64 Zeichen: Buchstaben, Ziffern, Leerzeichen, . _ - @ +)")
        with self.file.lock:
            data = self.file.load()
            keys = data.setdefault(user, [])
            if any(k["name"] == name for k in keys):
                raise ApiError(409, "Ein Schlüssel mit diesem Namen existiert bereits")
            entry = {"name": name, "type": m.group(1), "publickey": pubkey, "fingerprint": self.fingerprint(pubkey),
                     "created": int(time.time())}
            keys.append(entry)
            self.file.save(data)
            return entry

    def delete(self, user, name):
        with self.file.lock:
            data = self.file.load()
            keys = data.get(user, [])
            new = [k for k in keys if k["name"] != name]
            if len(new) == len(keys):
                return False
            data[user] = new
            self.file.save(data)
            return True

    def drop_user(self, user):
        with self.file.lock:
            data = self.file.load()
            if data.pop(user, None) is not None:
                self.file.save(data)


# --------------------------------------------------------------------------
# WebSocket tunnel
# --------------------------------------------------------------------------
def tunnel(a, b):
    socks = (a, b)
    peer = {a: b, b: a}
    pending = {a: bytearray(), b: bytearray()}
    for s in socks:
        s.setblocking(False)
    want_errors = (ssl.SSLWantReadError, ssl.SSLWantWriteError, BlockingIOError, InterruptedError)
    try:
        while True:
            want_r = [s for s in socks if len(pending[peer[s]]) < (4 << 20)]
            want_w = [s for s in socks if pending[s]]
            ready = [s for s in want_r if isinstance(s, ssl.SSLSocket) and s.pending()]
            if ready:
                r = ready
                _, w, _ = select.select([], want_w, [], 0)
            else:
                r, w, _ = select.select(want_r, want_w, [], 300)
            for s in r:
                try:
                    data = s.recv(CHUNK)
                except want_errors:
                    continue
                if not data:
                    other = peer[s]
                    if pending[other]:
                        try:
                            other.settimeout(5)
                            other.sendall(bytes(pending[other]))
                        except OSError:
                            pass
                    return
                pending[peer[s]] += data
            for s in socks:
                buf = pending[s]
                if not buf:
                    continue
                try:
                    n = s.send(buf[:16384])
                    del buf[:n]
                except want_errors:
                    pass
    except (OSError, ssl.SSLError, ValueError):
        return


def qs_get(query, key, default=None):
    vals = urllib.parse.parse_qs(query or "", keep_blank_values=True).get(key)
    return vals[0] if vals else default


# --------------------------------------------------------------------------
# HTTP handler
# --------------------------------------------------------------------------
class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "pve-cloud/" + VERSION
    sys_version = ""
    timeout = 120

    tls = files = limiter = keys = sso = inv = tenants = guard = settings = None
    pool = None
    cap_cache = {}
    cap_lock = threading.Lock()
    tenant_admin_lock = threading.Lock()
    maintenance_lock = threading.RLock()
    maintenance_jobs = set()
    folder_file = None
    ROUTES = []

    # -- connection setup ---------------------------------------------------
    def setup(self):
        self._ups = {}
        sock = self.request
        sock.settimeout(15)
        try:
            first = sock.recv(1, socket.MSG_PEEK)
        except OSError:
            raise QuietAbort()
        if not first:
            raise QuietAbort()
        if first != b"\x16":
            self._plain_redirect(sock)
            raise QuietAbort()
        try:
            self.request = self.tls.context().wrap_socket(sock, server_side=True)
            self._tls_gen = self.tls.generation
        except (ssl.SSLError, OSError):
            raise QuietAbort()
        super().setup()

    def parse_request(self):
        # After a certificate change, kept-alive connections still speak with the old
        # certificate. Close them without an answer instead of serving: the browser retries on
        # a new connection, sees the new certificate and asks the user, instead of silently
        # failing script requests on new connections.
        if getattr(self, "_tls_gen", None) is not None and self._tls_gen != self.tls.generation:
            self.close_connection = True
            return False
        return super().parse_request()

    @staticmethod
    def _plain_redirect(sock):
        try:
            data = b""
            while b"\r\n\r\n" not in data and len(data) < 16384:
                chunk = sock.recv(4096)
                if not chunk:
                    break
                data += chunk
            lines = data.decode("latin-1", "replace").split("\r\n")
            parts = lines[0].split(" ")
            path = parts[1] if len(parts) >= 2 and re.fullmatch(r"/[\x21-\x7e]*", parts[1]) else "/"
            host = ""
            for line in lines[1:]:
                if line.lower().startswith("host:"):
                    host = line[5:].strip()
                    break
            if re.fullmatch(r"[A-Za-z0-9.\-]+(:\d+)?|\[[0-9A-Fa-f:.]+\](:\d+)?", host):
                resp = ("HTTP/1.1 301 Moved Permanently\r\nLocation: https://%s%s\r\n"
                        "Content-Length: 0\r\nConnection: close\r\n\r\n" % (host, path))
            else:
                resp = "HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            sock.sendall(resp.encode("latin-1"))
        except OSError:
            pass

    def finish(self):
        try:
            super().finish()
        except OSError:
            pass
        finally:
            for conn, _ep in list(self._ups.values()):
                try:
                    conn.close()
                except OSError:
                    pass
            self._ups = {}
            try:
                self.connection.close()
            except OSError:
                pass

    def log_message(self, fmt, *args):
        if CFG.get("debug"):
            log.debug("%s %s", self.client_ip(), fmt % args)

    def log_request(self, code="-", size="-"):
        if CFG.get("debug"):
            log.debug('%s "%s" %s', self.client_ip(), self.requestline, code)

    def client_ip(self):
        ip = self.client_address[0] if self.client_address else "-"
        return ip[7:] if ip.startswith("::ffff:") else ip

    # -- response helpers ----------------------------------------------------
    def security_headers(self, html=False):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "same-origin")
        if CFG.get("hsts"):
            self.send_header("Strict-Transport-Security", "max-age=31536000")
        if html:
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                "img-src 'self' data: blob:; connect-src 'self'; frame-src 'self'; "
                "frame-ancestors 'self'; form-action 'self'; base-uri 'none'; object-src 'none'")

    def send_bytes(self, code, body, ctype, reason=None, extra=()):
        self.send_response(code, reason)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in extra:
            self.send_header(k, v)
        self.security_headers()
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_json(self, code, obj, reason=None, extra=()):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_bytes(code, body, "application/json;charset=UTF-8", latin1(reason) if reason else None, extra)

    def send_error_json(self, code, message, errors=None):
        obj = {"data": None, "message": message + "\n"}
        if errors:
            obj["errors"] = errors
        self.send_json(code, obj, reason=message)

    def read_exact(self, length):
        buf = bytearray()
        while len(buf) < length:
            chunk = self.rfile.read(min(CHUNK, length - len(buf)))
            if not chunk:
                raise QuietAbort()
            buf += chunk
        return bytes(buf)

    def request_length(self):
        te = self.headers.get("Transfer-Encoding", "").lower()
        if te and te != "identity":
            return None
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            return None
        return length if length >= 0 else None

    # -- session ----------------------------------------------------------------
    def cookie_ticket(self):
        m = re.search(r"(?:^|;\s*)%s=([^;]+)" % COOKIE, self.headers.get("Cookie", ""))
        return urllib.parse.unquote(m.group(1)) if m else None

    def session_user(self):
        return self.sso.verify_ticket(self.cookie_ticket())

    def same_origin(self):
        origin = self.headers.get("Origin")
        return not (origin and urllib.parse.urlsplit(origin).netloc != self.headers.get("Host", ""))

    def csrf_ok(self, user):
        return self.same_origin() and self.sso.verify_csrf(user, self.headers.get("CSRFPreventionToken"))

    def session_cookie(self, ticket):
        return ("Set-Cookie", "%s=%s; Path=/; Secure; HttpOnly; SameSite=Strict" % (COOKIE, urllib.parse.quote(ticket, safe="")))

    @staticmethod
    def clear_cookie():
        return ("Set-Cookie", "%s=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0" % COOKIE)

    def priv(self, user, privilege, path="/"):
        return self.sso.has(user, privilege, path)

    def need(self, user, privilege):
        if not self.priv(user, privilege):
            raise ApiError(403, "Keine Berechtigung (%s auf „/“ in der Appliance erforderlich)" % privilege)

    def user_call(self, cid, user, method, path, params=None, timeout=60, node=None):
        conn = self.inv.connection(cid)
        token = self.inv.user_token(cid, user)
        try:
            return conn.call(method, path, params, token=token, timeout=timeout, node=node, client_ip=self.client_ip())
        except PveError as exc:
            if exc.status != 401:
                raise
            token = self.inv.user_token(cid, user, force=True)
            return conn.call(method, path, params, token=token, timeout=timeout, node=node, client_ip=self.client_ip())

    def compute_cap(self, user, fresh=False):
        key = user
        now = time.monotonic()
        with self.cap_lock:
            hit = self.cap_cache.get(key)
            if hit and not fresh and now - hit[1] < 30:
                return hit[0]
        cap = {g: {} for g in list(CAP_GROUPS) + ["access"]}

        def fetch(cid):
            try:
                return self.user_call(cid, user, "GET", "/access/permissions", timeout=20) or {}
            except (PveError, ApiError) as exc:
                log.debug("permissions of %s on %s: %s", user, cid, getattr(exc, "message", exc))
                return {}

        for perms in self.pool.map(fetch, sorted(self.inv.connections())):
            for path, privs in (perms or {}).items():
                for priv, val in (privs or {}).items():
                    if not val:
                        continue
                    for group, rx in CAP_GROUPS.items():
                        if not rx.match(priv):
                            continue
                        if group == "dc" and path not in ("/", "/sdn"):
                            continue
                        if group == "nodes" and not (path == "/" or path.startswith("/nodes")):
                            continue
                        cap[group][priv] = 1
        if self.priv(user, "Permissions.Modify"):
            cap["access"] = {"User.Modify": 1, "Group.Allocate": 1, "Permissions.Modify": 1, "Realm.Allocate": 1, "Sys.Audit": 1}
        elif self.tenant_admin_groups(user):
            cap["access"] = {"User.Modify": 1}
        cap["appliance"] = {p: 1 for p in ("Sys.Audit", "Sys.Modify", "Permissions.Modify") if self.priv(user, p)}
        with self.cap_lock:
            if len(self.cap_cache) > 2000:
                self.cap_cache.clear()
            self.cap_cache[key] = (cap, now)
        return cap

    def session_info(self, user, fresh=False):
        u = self.sso.user(user) or {}
        display = " ".join(x for x in (u.get("firstname"), u.get("lastname")) if x) or user
        return {
            "username": user, "display": display, "CSRFPreventionToken": self.sso.csrf_token(user),
            "cap": self.compute_cap(user, fresh=fresh), "tfa": self.sso.tfa_enabled(user),
            "connections": len(self.inv.specs()), "pveuser": sso_mod.pve_user(user),
        }

    def tenant_admin_groups(self, user):
        u = self.sso.user(user) or {}
        groups = set(u.get("groups", []))
        out = set()
        for tid in self.tenants.all():
            if tenancy.group_id(tid, "admin") in groups:
                out |= {tenancy.group_id(tid, r) for r in tenancy.ROLE_ORDER}
        return out

    def can_manage(self, user, groups):
        if self.priv(user, "Permissions.Modify"):
            return True
        allowed = self.tenant_admin_groups(user)
        groups = set(groups or [])
        return bool(allowed) and bool(groups) and groups <= allowed

    # -- dispatch ---------------------------------------------------------------
    def do_GET(self):
        try:
            self.dispatch()
        except (QuietAbort, ConnectionError, TimeoutError, socket.timeout, ssl.SSLError):
            self.close_connection = True

    do_HEAD = do_POST = do_PUT = do_DELETE = do_OPTIONS = do_PATCH = do_GET

    def dispatch(self):
        if not self.path.startswith("/"):
            return self.send_error_json(400, "Bad Request")
        path = self.path.split("?", 1)[0]
        try:
            if path.startswith("/api2/"):
                return self.gateway(self.path)
            if path.startswith(STATIC_PROXY) or path in STATIC_PROXY_FILES:
                if self.command not in ("GET", "HEAD"):
                    return self.send_error_json(405, "Method Not Allowed")
                return self.static_proxy()
            if path == "/console":
                return self.console()
            if path.startswith("/cloud/"):
                return self.cloud_api(path)
        except ApiError as exc:
            return self.send_error_json(exc.status, exc.message, exc.errors)
        except PveError as exc:
            return self.send_error_json(exc.status if exc.status < 600 else 502, exc.message, exc.errors)
        if self.command in ("GET", "HEAD"):
            return self.static(path)
        return self.send_error_json(405, "Method Not Allowed")

    def static(self, path):
        full = self.files.resolve(path)
        if full is None:
            return self.send_bytes(404, b"Not Found\n", "text/plain; charset=utf-8")
        ent = self.files.get(full)
        html = ent["ctype"].startswith("text/html")
        inm = self.headers.get("If-None-Match")
        if inm and ent["etag"] in [t.strip() for t in inm.split(",")]:
            self.send_response(304)
            self.send_header("ETag", ent["etag"])
            self.send_header("Cache-Control", "no-cache")
            self.security_headers(html)
            self.end_headers()
            return None
        use_gz = ent["gz"] is not None and "gzip" in self.headers.get("Accept-Encoding", "")
        body = ent["gz"] if use_gz else ent["data"]
        self.send_response(200)
        self.send_header("Content-Type", ent["ctype"])
        self.send_header("Content-Length", str(len(body)))
        self.send_header("ETag", ent["etag"])
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Vary", "Accept-Encoding")
        if use_gz:
            self.send_header("Content-Encoding", "gzip")
        self.security_headers(html)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)
        return None

    # ===================================================================
    # /cloud/* API
    # ===================================================================
    def json_body(self, limit=262144):
        length = self.request_length()
        if length is None or length > limit:
            raise ApiError(400, "Ungültiger Anfrageinhalt")
        raw = self.read_exact(length) if length else b""
        if not raw:
            return {}
        ctype = self.headers.get("Content-Type", "")
        try:
            if "json" in ctype:
                data = json.loads(raw.decode("utf-8"))
            else:
                data = {k: v[0] for k, v in urllib.parse.parse_qs(raw.decode("utf-8"), keep_blank_values=True).items()}
        except ValueError as exc:
            raise ApiError(400, "Ungültiges JSON") from exc
        if not isinstance(data, dict):
            raise ApiError(400, "Ungültiger Anfrageinhalt")
        return data

    def cloud_api(self, path):
        query = self.path.split("?", 1)[1] if "?" in self.path else ""
        allowed = []
        for method, rx, name, auth in self.ROUTES:
            m = rx.match(path)
            if not m:
                continue
            allowed.append(method)
            if self.command != method and not (method == "GET" and self.command == "HEAD"):
                continue
            user = None
            if auth:
                user = self.session_user()
                if not user:
                    return self.send_error_json(401, "Nicht angemeldet")
                if method != "GET" and not self.csrf_ok(user):
                    return self.send_error_json(403, "Ungültiges CSRF-Token – bitte die Seite neu laden")
            elif method != "GET" and (not self.same_origin() or self.headers.get("X-Requested-With") != "pve-cloud"):
                return self.send_error_json(403, "CSRF-Prüfung fehlgeschlagen")
            body = self.json_body() if method in ("POST", "PUT", "DELETE") else {}
            try:
                result = getattr(self, name)(user, m, body, query)
            except ApiError as exc:
                return self.send_error_json(exc.status, exc.message, exc.errors)
            except tenancy.QuotaError as exc:
                return self.send_error_json(exc.status, exc.message)
            except ValueError as exc:
                return self.send_error_json(400, str(exc))
            except PveError as exc:
                status = 409 if exc.status in (401, 403) else (exc.status if exc.status < 600 else 502)
                return self.send_error_json(status, exc.message, exc.errors)
            except OSError as exc:
                log.error("%s %s: %s", self.command, path, exc)
                return self.send_error_json(500, "Speicherfehler der Appliance: %s" % exc)
            if result is None:
                return None
            return self.send_json(200, {"data": result})
        if allowed:
            return self.send_error_json(405, "Method Not Allowed")
        return self.send_error_json(404, "Not Found")

    # -- public ------------------------------------------------------------------
    @staticmethod
    def brand():
        return Handler.settings.load().get("brand") or CFG["brand"]

    def setup_state(self):
        if self.sso.needs_setup():
            return "code"
        return False if self.settings.setup_completed() else "pending"

    def h_config(self, _user, _m, _body, _q):
        return {"brand": self.brand(), "version": VERSION, "flavors": CFG["flavors"], "hostname": socket.gethostname(),
                "setup": self.setup_state(), "appliance": True, "runtime": appliance_mod.runtime(),
                "realm": sso_mod.REALM, "connected": bool(self.inv.specs())}

    def h_setup_get(self, _user, _m, _body, _q):
        return {"state": self.setup_state(), "runtime": appliance_mod.runtime()}

    def _check_setup_code(self, body):
        if not self.sso.needs_setup():
            raise ApiError(409, "Die Appliance ist bereits eingerichtet")
        ip = self.client_ip()
        if self.limiter.blocked(ip):
            raise ApiError(429, "Zu viele Fehlversuche – bitte später erneut versuchen")
        try:
            with open(CFG["setup_code_file"], "r", encoding="utf-8") as fh:
                code = fh.read().strip()
        except OSError as exc:
            raise ApiError(503, "Kein Einrichtungscode vorhanden – bitte den Container neu starten") from exc
        given = re.sub(r"[\s-]+", "", str(body.get("code") or "")).upper()
        if not code or not hmac.compare_digest(given.encode(), re.sub(r"[\s-]+", "", code).upper().encode()):
            self.limiter.failure(ip)
            log.warning("setup: wrong code from %s", ip)
            raise ApiError(403, "Der Einrichtungscode ist falsch", {"code": "falsch"})
        return ip

    @staticmethod
    def _drop_setup_code():
        try:
            os.unlink(CFG["setup_code_file"])
        except OSError:
            pass

    def h_setup(self, _user, _m, body, _q):
        """Step 1 of the first-start setup: setup code + first administrator."""
        ip = self._check_setup_code(body)
        name = str(body.get("username") or "admin").strip().lower()
        self.sso.setup(name, str(body.get("password") or ""))
        profile = {k: str(body.get(k) or "").strip() for k in ("firstname", "lastname", "email") if body.get(k)}
        if profile:
            try:
                self.sso.update_user(name, profile)
            except (ApiError, ValueError) as exc:
                log.warning("setup: profile of %s not saved: %s", name, getattr(exc, "message", exc))
        self._drop_setup_code()
        self.inv.sync_all()  # mirror the first administrator before the first API call
        log.info("appliance set up by %s, first administrator %s", ip, name)
        return self._login_ok(name)

    def h_setup_restore(self, _user, _m, body, _q):
        """Alternative step 1: restore the configuration of another appliance from a backup."""
        self._check_setup_code(body)
        try:
            blob = base64.b64decode(str(body.get("data") or ""), validate=True)
        except ValueError as exc:
            raise ApiError(400, "Die Sicherungsdatei ist beschädigt", {"file": "beschädigt"}) from exc
        info, files = appliance_mod.read_backup(blob, str(body.get("passphrase") or ""))
        self.inv.stop()
        appliance_mod.restore_backup(CFG["state_dir"], files)
        settings = appliance_mod.Settings(CFG["state_dir"])
        if not settings.setup_completed():
            settings.complete_setup("restore")
        self._drop_setup_code()
        log.warning("configuration restored from a backup of %s (%s, version %s) – restarting",
                    info.get("hostname"), time.strftime("%Y-%m-%d %H:%M", time.localtime(info.get("created") or 0)),
                    info.get("version"))
        threading.Timer(1.0, restart_process).start()
        return {"restored": sorted(files), "hostname": info.get("hostname"), "created": info.get("created"),
                "version": info.get("version"), "restart": True}

    def h_setup_complete(self, user, _m, body, _q):
        """Last step of the first-start setup: settings, certificate, done (never shown again)."""
        self.need(user, "Sys.Modify")
        if self.setup_state() != "pending":
            raise ApiError(409, "Die Einrichtung ist bereits abgeschlossen")
        self._apply_settings(body)
        cert = body.get("certificate") if isinstance(body.get("certificate"), dict) else None
        if cert:
            self._apply_certificate(cert, reload_later=True)
        self.settings.complete_setup(user)
        log.info("first-start setup completed by %s", user)
        return {"completed": True, "certificate_changed": bool(cert)}

    def _login_ok(self, name):
        ticket, _csrf = self.sso.issue_ticket(name)
        self.sso.record_login(name)
        self.limiter.success(self.client_ip())
        info = self.session_info(name, fresh=True)
        self.send_json(200, {"data": info}, extra=[self.session_cookie(ticket)])
        return None

    def h_login(self, _user, _m, body, _q):
        ip = self.client_ip()
        if self.limiter.blocked(ip):
            log.warning("login blocked by rate limit; rhost=%s", ip)
            raise ApiError(429, "Zu viele fehlgeschlagene Anmeldeversuche – bitte später erneut versuchen")
        if body.get("tfa_ticket"):
            name = self.sso.verify_tfa_ticket(body.get("tfa_ticket"))
            if not name:
                raise ApiError(401, "Die Anmeldung ist abgelaufen – bitte erneut anmelden")
            if not self.sso.check_second_factor(name, body.get("otp")):
                self.limiter.failure(ip)
                log.warning("tfa failure; rhost=%s user=%s", ip, latin1(name, 80))
                raise ApiError(401, "Der Code ist falsch")
            log.info("login %s from %s (TOTP)", name, ip)
            return self._login_ok(name)
        name = self.sso.authenticate(body.get("username"), str(body.get("password") or ""))
        if not name:
            self.limiter.failure(ip)
            log.warning("authentication failure; rhost=%s user=%s", ip, latin1(body.get("username"), 80))
            raise ApiError(401, "Benutzername oder Passwort falsch")
        if self.sso.tfa_enabled(name):
            return {"tfa": True, "tfa_ticket": self.sso.tfa_ticket(name)}
        log.info("login %s from %s", name, ip)
        return self._login_ok(name)

    def h_logout(self, _user, _m, _body, _q):
        self.send_json(200, {"data": None}, extra=[self.clear_cookie()])

    def h_session(self, _user, _m, _body, _q):
        user = self.session_user()
        if not user:
            raise ApiError(401, "Nicht angemeldet")
        return self.session_info(user)

    def h_renew(self, user, _m, _body, _q):
        ticket, _csrf = self.sso.issue_ticket(user)
        self.send_json(200, {"data": self.session_info(user)}, extra=[self.session_cookie(ticket)])

    # -- account -----------------------------------------------------------------
    def h_account(self, user, _m, _body, _q):
        u = self.sso.user(user)
        out = self.sso.public_user(user, u)
        out["recovery_left"] = self.sso.recovery_left(user)
        out["pveuser"] = sso_mod.pve_user(user)
        return out

    def h_account_put(self, user, _m, body, _q):
        fields = {k: body.get(k) for k in ("firstname", "lastname", "email") if k in body}
        return self.sso.update_user(user, fields)

    def h_account_password(self, user, _m, body, _q):
        if not self.sso.authenticate(user, str(body.get("current") or "")):
            raise ApiError(403, "Das aktuelle Passwort ist falsch")
        self.sso.set_password(user, str(body.get("password") or ""))
        log.info("password of %s changed", user)
        return self.h_renew(user, None, None, None)

    def h_totp_begin(self, user, _m, body, _q):
        if not self.sso.authenticate(user, str(body.get("password") or "")):
            raise ApiError(403, "Das Passwort ist falsch")
        return self.sso.totp_begin(user)

    def h_totp_enable(self, user, _m, body, _q):
        codes = self.sso.totp_enable(user, body.get("code"))
        log.info("TOTP enabled for %s", user)
        return {"recovery": codes}

    def h_totp_disable(self, user, _m, body, _q):
        if not self.sso.authenticate(user, str(body.get("password") or "")):
            raise ApiError(403, "Das Passwort ist falsch")
        self.sso.totp_disable(user)
        log.info("TOTP disabled for %s", user)
        self.send_json(200, {"data": None})

    # -- SSH keys -------------------------------------------------------------------
    def h_keys(self, user, _m, _body, _q):
        return self.keys.list(user)

    def h_keys_add(self, user, _m, body, _q):
        return self.keys.add(user, str(body.get("name", "")), str(body.get("publickey", "")))

    def h_keys_del(self, user, m, _body, _q):
        if not self.keys.delete(user, urllib.parse.unquote(m.group(1))):
            raise ApiError(404, "Schlüssel nicht gefunden")
        self.send_json(200, {"data": None})

    # -- SSO directory --------------------------------------------------------------
    def h_sso_users(self, user, _m, _body, _q):
        users = self.sso.list_users()
        if self.priv(user, "Permissions.Modify"):
            return users
        allowed = self.tenant_admin_groups(user)
        if not allowed:
            raise ApiError(403, "Keine Berechtigung")
        return [u for u in users if u["groups"] and set(u["groups"]) <= allowed]

    def h_sso_user_create(self, user, _m, body, _q):
        groups = body.get("groups") or []
        if isinstance(groups, str):
            groups = [g for g in groups.split(",") if g]
        if not self.can_manage(user, groups):
            raise ApiError(403, "Sie dürfen Benutzer nur in den Gruppen Ihres Mandanten anlegen")
        password = body.get("password")
        res = self.sso.create_user(body.get("userid"), dict(body, groups=groups), password=str(password) if password else None)
        log.info("user %s created by %s", res["userid"], user)
        return res

    def _target_user(self, user, name, new_groups=None):
        u = self.sso.user(name)
        if not u:
            raise ApiError(404, "Benutzer „%s“ nicht gefunden" % name)
        if not self.can_manage(user, u.get("groups")) or (new_groups is not None and not self.can_manage(user, new_groups)):
            raise ApiError(403, "Keine Berechtigung für diesen Benutzer")
        return u

    def h_sso_user_update(self, user, m, body, _q):
        name = urllib.parse.unquote(m.group(1))
        groups = body.get("groups")
        if isinstance(groups, str):
            groups = [g for g in groups.split(",") if g]
        if groups is not None:
            body = dict(body, groups=groups)
        self._target_user(user, name, groups)
        if name == user and str(body.get("enable", "1")) in ("0", "false"):
            raise ApiError(400, "Sie können sich nicht selbst sperren")
        return self.sso.update_user(name, body)

    def h_sso_user_delete(self, user, m, _body, _q):
        name = urllib.parse.unquote(m.group(1))
        self._target_user(user, name)
        if name == user:
            raise ApiError(400, "Sie können sich nicht selbst löschen")
        self.sso.delete_user(name)
        self.keys.drop_user(name)
        log.info("user %s deleted by %s", name, user)
        self.send_json(200, {"data": None})

    def h_sso_user_password(self, user, m, body, _q):
        name = urllib.parse.unquote(m.group(1))
        self._target_user(user, name)
        self.sso.set_password(name, str(body.get("password") or ""))
        log.info("password of %s set by %s", name, user)
        self.send_json(200, {"data": None})

    def h_sso_user_totp(self, user, m, _body, _q):
        name = urllib.parse.unquote(m.group(1))
        self._target_user(user, name)
        self.sso.totp_disable(name)
        log.info("TOTP of %s reset by %s", name, user)
        self.send_json(200, {"data": None})

    def h_sso_groups(self, user, _m, _body, _q):
        groups = self.sso.list_groups()
        if self.priv(user, "Permissions.Modify"):
            return groups
        allowed = self.tenant_admin_groups(user)
        if not allowed:
            raise ApiError(403, "Keine Berechtigung")
        return [g for g in groups if g["groupid"] in allowed]

    def h_sso_group_create(self, user, _m, body, _q):
        self.need(user, "Permissions.Modify")
        self.sso.create_group(str(body.get("groupid") or ""), body.get("comment", ""))
        self.send_json(200, {"data": None})

    def h_sso_group_update(self, user, m, body, _q):
        self.need(user, "Permissions.Modify")
        members = body.get("members")
        if isinstance(members, str):
            members = [x for x in members.split(",") if x]
        self.sso.update_group(urllib.parse.unquote(m.group(1)), body.get("comment"), members)
        self.send_json(200, {"data": None})

    def h_sso_group_delete(self, user, m, _body, _q):
        self.need(user, "Permissions.Modify")
        gid = urllib.parse.unquote(m.group(1))
        g = self.sso.data()["groups"].get(gid) or {}
        if g.get("tenant") and g["tenant"] in self.tenants.all():
            raise ApiError(409, "Die Gruppe gehört zum Mandanten „%s“ und wird mit ihm gelöscht" % g["tenant"])
        self.sso.delete_group(gid)
        self.send_json(200, {"data": None})

    def h_sso_roles(self, _user, _m, _body, _q):
        return self.sso.list_roles()

    def h_sso_privs(self, _user, _m, _body, _q):
        return sso_mod.ALL_PRIVS

    def h_sso_role_create(self, user, _m, body, _q):
        self.need(user, "Permissions.Modify")
        self.sso.save_role(str(body.get("roleid") or ""), body.get("privs") or [], body.get("comment", ""), create=True)
        self.send_json(200, {"data": None})

    def h_sso_role_update(self, user, m, body, _q):
        self.need(user, "Permissions.Modify")
        self.sso.save_role(urllib.parse.unquote(m.group(1)), body.get("privs") or [], body.get("comment", ""))
        self.send_json(200, {"data": None})

    def h_sso_role_delete(self, user, m, _body, _q):
        self.need(user, "Permissions.Modify")
        self.sso.delete_role(urllib.parse.unquote(m.group(1)))
        self.send_json(200, {"data": None})

    def h_sso_acl(self, user, _m, _body, _q):
        self.need(user, "Permissions.Modify")
        return self.sso.list_acl()

    def h_sso_acl_put(self, user, _m, body, _q):
        self.need(user, "Permissions.Modify")
        ugids = ["user:" + u for u in self._list(body.get("users"))] + ["group:" + g for g in self._list(body.get("groups"))]
        if not ugids:
            raise ApiError(400, "Benutzer oder Gruppe angeben")
        for role in self._list(body.get("roles")):
            self.sso.set_acl(str(body.get("path") or ""), ugids, role, propagate=str(body.get("propagate", 1)) not in ("0", "false"),
                             delete=str(body.get("delete", 0)) in ("1", "true"))
        log.info("permissions on %s changed by %s", body.get("path"), user)
        self.send_json(200, {"data": None})

    @staticmethod
    def _list(val):
        if isinstance(val, list):
            return [str(x) for x in val if str(x)]
        return [x.strip() for x in str(val or "").split(",") if x.strip()]

    def h_sso_objects(self, user, _m, _body, _q):
        """Inventory objects for the permission editor."""
        self.need(user, "Permissions.Modify")
        out = [{"path": "/", "type": "root", "label": "Rechenzentrum (alle Verbindungen)"}]
        pools = set()
        for t in self.tenants.all().values():
            pools.add(t["id"])
        for r in self.inv.resources("pool"):
            pools.add(r.get("pool"))
        for p in sorted(x for x in pools if x):
            out.append({"path": "/pool/" + p, "type": "pool", "label": "Pool / Mandant %s (alle Verbindungen)" % p})
        for cid, conn in sorted(self.inv.connections().items()):
            out.append({"path": "/c/" + cid, "type": "connection", "label": conn.name, "connection": cid})
            for r in sorted(self.inv.resources(), key=lambda x: (x.get("type", ""), str(x.get("id")))):
                if r["connection"] != cid:
                    continue
                t = r.get("type")
                if t == "node":
                    out.append({"path": "/c/%s/nodes/%s" % (cid, r["node"]), "type": "node", "label": r["node"], "connection": cid})
                elif t in ("qemu", "lxc"):
                    out.append({"path": "/c/%s/vms/%s" % (cid, r["vmid"]), "type": t, "connection": cid,
                                "label": "%s (%s)" % (r.get("name") or r["vmid"], r["vmid"])})
                elif t == "storage" and r.get("storage"):
                    path = "/c/%s/storage/%s" % (cid, r["storage"])
                    if not any(o["path"] == path for o in out):
                        out.append({"path": path, "type": "storage", "label": r["storage"], "connection": cid})
                elif t == "pool":
                    out.append({"path": "/c/%s/pool/%s" % (cid, r["pool"]), "type": "pool", "label": r["pool"], "connection": cid})
        return out

    # -- connections ------------------------------------------------------------------
    def h_conns(self, user, _m, _body, _q):
        if not (self.priv(user, "Sys.Audit") or self.priv(user, "Sys.Modify")):
            return [{"id": c["id"], "name": c["name"], "kind": c["kind"], "nodes": c["nodes"], "ok": c["ok"]}
                    for c in self.inv.status()]
        return self.inv.status()

    @staticmethod
    def _pbs_stores(entry):
        auth = "PBSAPIToken=%s:%s" % (entry["token"], entry["secret"])
        rows = pve.request(entry["host"], entry["port"], entry["fingerprint"], "GET",
                           "/admin/datastore", auth=auth, timeout=12)
        if not isinstance(rows, list) or any(not isinstance(r, dict) or not isinstance(r.get("store"), str) for r in rows):
            raise ApiError(502, "Keine gültige Datastore-Liste vom Backup Server erhalten")
        return sorted(r["store"] for r in rows)

    def h_pbs_admin(self, user, m, body, query):
        # The stored token can see backups outside a tenant's PVE scope.
        self.need(user, "Sys.Modify")
        key, action = m.groups()
        entry = self.inv.secrets.load().get("pbs", {}).get(key)
        if not entry:
            raise ApiError(404, "Backup Server nicht gefunden")
        auth = "PBSAPIToken=%s:%s" % (entry["token"], entry["secret"])

        def call(method, path, params):
            return pve.request(entry["host"], entry["port"], entry["fingerprint"], method,
                               path, params, auth=auth, timeout=30)

        if action == "tasks":
            tasks = call("GET", "/nodes/localhost/tasks", {"limit": 25})
            return [{k: t.get(k) for k in ("worker-type", "worker-id", "starttime", "endtime", "status")}
                    for t in tasks or []]
        write = self.command == "POST"
        store = body.get("store") if write else qs_get(query, "store")
        if store not in entry["stores"] or not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*", store):
            raise ApiError(400, "Unbekannter Datastore. Bitte die Verbindung aktualisieren.")
        base = "/admin/datastore/%s/" % store
        ns = body.get("ns") if write else qs_get(query, "ns")
        params = {"ns": ns} if ns else {}
        if action == "status":
            return call("GET", base + "status", {})
        if action == "snapshots":
            rows = call("GET", base + "snapshots", params)
            fields = ("backup-type", "backup-id", "backup-time", "size", "comment", "protected", "verification")
            return [{k: row.get(k) for k in fields} for row in rows or []]
        if action == "verify":
            params["ignore-verified"] = 0
            if "snapshot" in body:
                snap = body["snapshot"]
                fields = ("backup-type", "backup-id", "backup-time")
                if not isinstance(snap, dict) or not all(snap.get(k) for k in fields):
                    raise ApiError(400, "Unvollständige Snapshot-Angabe")
                params.update({k: snap[k] for k in fields})
        elif action == "gc":
            params = {}
        else:
            raise ApiError(400, "Unbekannte PBS-Aktion")
        return {"upid": call("POST", base + action, params)}

    def h_pbs(self, user, m, body, _q):
        vault = self.inv.secrets
        if self.command in ("GET", "HEAD"):
            if not (self.priv(user, "Sys.Audit") or self.priv(user, "Sys.Modify")):
                raise ApiError(403, "Keine Berechtigung")
            return [dict(id=key, **{k: row[k] for k in ("name", "host", "port", "stores", "checked")})
                    for key, row in vault.load().get("pbs", {}).items()]
        self.need(user, "Sys.Modify")
        if not m.groups():
            host = str(body.get("host") or "").strip().lower()
            port = int(body.get("port") or 8007)
            name = str(body.get("name") or "").strip() or host
            token = str(body.get("token") or "").strip()
            secret = str(body.get("secret") or "").strip()
            if not re.fullmatch(r"[a-z0-9.-]{1,253}|[0-9a-f:]{2,39}", host) or not 1 <= port <= 65535 or len(name) > 80:
                raise ApiError(400, "Ungültige Adresse, Port oder Anzeigename")
            if not re.fullmatch(r"[A-Za-z0-9_.+-]+@[A-Za-z0-9_.-]+![A-Za-z0-9_.-]+", token) or not re.fullmatch(r"[!-~]{1,512}", secret):
                raise ApiError(400, "Bitte eine vollständige PBS-Token-ID und das zugehörige Secret eingeben")
            entry = dict(name=name, host=host, port=port, token=token, secret=secret,
                         fingerprint=pve.normalize_fingerprint(body.get("fingerprint")))
            entry.update(stores=self._pbs_stores(entry), checked=int(time.time()))
            with vault.lock:
                data = vault.load()
                servers = data.setdefault("pbs", {})
                if any((v["host"], v["port"]) == (host, port) for v in servers.values()):
                    raise ApiError(409, "Dieser Backup Server ist bereits eingetragen")
                servers[secrets.token_hex(12)] = entry
                vault.save(data)
            return {"added": True}

        key = m.group(1)
        entry = vault.load().get("pbs", {}).get(key)
        if not entry:
            raise ApiError(404, "Backup Server nicht gefunden")
        if self.command == "DELETE":
            with vault.lock:
                data = vault.load()
                data.get("pbs", {}).pop(key, None)
                vault.save(data)
            return {"removed": True}
        stores = self._pbs_stores(entry)
        with vault.lock:
            data = vault.load()
            if key not in data.get("pbs", {}):
                raise ApiError(404, "Backup Server wurde entfernt")
            data["pbs"][key].update(stores=stores, checked=int(time.time()))
            vault.save(data)
        if m.group(2) == "attach":
            cid, store = str(body.get("connection") or ""), body.get("datastore")
            storage = str(body.get("storage") or "").strip()
            if cid not in self.inv.specs() or store not in stores or not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_.-]{0,63}", storage):
                raise ApiError(400, "Verbindung, Datastore und Speicher-ID prüfen")
            params = dict(type="pbs", content="backup", storage=storage, datastore=store,
                          server=entry["host"], port=entry["port"], fingerprint=entry["fingerprint"],
                          username=entry["token"], password=entry["secret"])
            if body.get("namespace"):
                params["namespace"] = str(body["namespace"]).strip()
            self.user_call(cid, user, "POST", "/storage", params)
        return {"stores": stores}

    def h_conn_probe(self, user, _m, body, _q):
        self.need(user, "Sys.Modify")
        return self.inv.probe(body.get("host"), body.get("port") or pve.DEFAULT_PORT)

    def h_conn_add(self, user, _m, body, _q):
        self.need(user, "Sys.Modify")
        auth = body.get("auth") if isinstance(body.get("auth"), dict) else {}
        res = self.inv.add(body.get("host"), body.get("port"), body.get("fingerprint"), auth, user, body.get("name"))
        with self.cap_lock:
            self.cap_cache.clear()
        return res

    def h_conn_update(self, user, m, body, _q):
        self.need(user, "Sys.Modify")
        self.inv.rename(m.group(1), body.get("name"))
        self.send_json(200, {"data": None})

    def h_conn_delete(self, user, m, _body, query):
        self.need(user, "Sys.Modify")
        out = self.inv.remove(m.group(1), cleanup=qs_get(query, "cleanup", "1") == "1")
        with self.cap_lock:
            self.cap_cache.clear()
        return {"log": out}

    def h_conn_sync(self, user, m, _body, _q):
        self.need(user, "Sys.Modify")
        self.inv.connection(m.group(1))
        self.inv.refresh(m.group(1))
        state = self.inv.sync_connection(m.group(1))
        with self.cap_lock:
            self.cap_cache.clear()
        return state

    # -- placement / migration ------------------------------------------------------
    def allowed_connections(self, user):
        """Connections the user may place guests on (tenant scope), None = all."""
        if self.priv(user, "Permissions.Modify"):
            return None
        snap_groups = set((self.sso.user(user) or {}).get("groups", []))
        scopes = []
        for tid, spec in self.tenants.all().items():
            if any(tenancy.group_id(tid, r) in snap_groups for r in tenancy.ROLE_ORDER):
                scopes.append(set(spec.get("connections") or []))
        if not scopes or any(not s for s in scopes):
            return None
        return set().union(*scopes)

    def h_placement(self, user, _m, _body, query):
        def num(key, default):
            try:
                return max(0, int(float(qs_get(query, key, default))))
            except (TypeError, ValueError):
                return default
        allowed = self.allowed_connections(user)
        excluded = set((self.settings.load().get("maintenance") or {}).keys())
        nodes = {r["node"] for r in self.inv.resources("node")
                 if r["node"] not in excluded and (allowed is None or r["connection"] in allowed)}
        return self.inv.placement(
            qs_get(query, "type", "qemu"), num("cores", 1), num("memory", 1024), num("disk", 0),
            qs_get(query, "storage") or None, nodes)

    def h_migrate(self, user, _m, body, _q):
        node, target = str(body.get("node") or ""), str(body.get("target") or "")
        gtype = str(body.get("type") or "")
        try:
            vmid = int(body.get("vmid"))
        except (TypeError, ValueError) as exc:
            raise ApiError(400, "VMID fehlt") from exc
        if gtype not in ("qemu", "lxc") or not node or not target or node == target:
            raise ApiError(400, "Quelle und Ziel angeben")
        src, dst = self.inv.node_owner(node), self.inv.node_owner(target)
        if not src or not dst:
            raise ApiError(404, "Host nicht im Inventar")
        if target in (self.settings.load().get("maintenance") or {}):
            raise ApiError(409, "Der Zielhost befindet sich im Wartungsmodus")
        guest = next((g for g in self.inv.guests() if g["connection"] == src and int(g["vmid"]) == vmid), {})
        running = guest.get("status") == "running"
        online = str(body.get("online", 1)) not in ("0", "false") and running
        base = "/nodes/%s/%s/%d" % (urllib.parse.quote(node, safe=""), gtype, vmid)
        if src == dst:
            params = {"target": target}
            if gtype == "qemu":
                if online:
                    params["online"] = 1
                if body.get("with_local_disks", 1):
                    params["with-local-disks"] = 1
                if body.get("target_storage"):
                    params["targetstorage"] = body["target_storage"]
            else:
                if online:
                    params["restart"] = 1
                if body.get("target_storage"):
                    params["targetstorage"] = body["target_storage"]
            upid = self.user_call(src, user, "POST", base + "/migrate", params)
            return {"upid": upid, "kind": "cluster"}
        # between connections: remote migration
        target_storage = str(body.get("target_storage") or "").strip()
        if not target_storage:
            raise ApiError(400, "Für eine Migration zwischen Verbindungen muss ein Ziel-Speicher ausgewählt werden")
        pool = guest.get("pool")
        tid = None
        for t in self.tenants.all():
            if pool and (pool == t or pool.startswith(t + "/")):
                tid = t
        if tid:
            scope = self.tenants.get(tid).get("connections") or []
            if scope and dst not in scope:
                raise ApiError(403, "Der Mandant darf auf dieser Verbindung keine Instanzen betreiben")
        check_path = ("/pool/" + pool) if pool else "/vms/%d" % vmid
        perms = self.user_call(dst, user, "GET", "/access/permissions", {"path": check_path}) or {}
        if not (perms.get(check_path) or {}).get("VM.Allocate"):
            raise ApiError(403, "Sie dürfen auf „%s“ keine Instanzen anlegen (VM.Allocate auf %s)"
                           % (self.inv.connection(dst).name, check_path))
        if vmid in {int(g["vmid"]) for g in self.inv.guests() if g["connection"] == dst}:
            raise ApiError(409, "Die ID %d ist auf dem Ziel bereits vergeben" % vmid)
        dconn = self.inv.connection(dst)
        ep = dconn.ordered_endpoints(target)[0]
        if not dconn.service_token or not ep.fingerprint:
            raise ApiError(503, "Ziel ohne Dienstkonto oder Fingerabdruck")
        endpoint = "apitoken=PVEAPIToken=%s=%s,host=%s,port=%d,fingerprint=%s" % (
            dconn.service_token[0], dconn.service_token[1], ep.host, ep.port, ep.fingerprint)
        params = {"target-endpoint": endpoint, "target-vmid": vmid, "delete": 1,
                  "target-storage": target_storage,
                  "target-bridge": str(body.get("target_bridge") or "1")}
        if gtype == "qemu" and online:
            params["online"] = 1
        if gtype == "lxc" and online:
            params["restart"] = 1
        upid = self.user_call(src, user, "POST", base + "/remote_migrate", params)
        log.info("remote migration of %d from %s to %s (%s) by %s", vmid, src, dst, ep.node, user)
        threading.Thread(target=self._after_remote_migration,
                         args=(src, node, upid, dst, pool, vmid, gtype), daemon=True).start()
        return {"upid": upid, "kind": "remote", "target_node": ep.node}

    def h_maintenance(self, user, m, body, _q):
        node = urllib.parse.unquote(m.group(1))
        cid = self.inv.node_owner(node)
        if not cid:
            raise ApiError(404, "Host nicht im Inventar")
        path = "/c/%s/nodes/%s" % (cid, node)
        method = self.command
        records = self.settings.load().get("maintenance") or {}
        record = records.get(node)
        if method == "GET":
            if not self.priv(user, "Sys.Audit", path) and not self.priv(user, "Sys.Modify", path):
                raise ApiError(403, "Keine Berechtigung")
            if record and record.get("state") == "draining" and record.get("job") not in self.maintenance_jobs:
                with self.maintenance_lock, self.settings.file.lock:
                    data = self.settings.load()
                    record = (data.get("maintenance") or {}).get(node) or record
                    if record.get("state") == "draining" and record.get("job") not in self.maintenance_jobs:
                        record.update({"state": "error", "error": "Wartungsmigration wurde durch einen Neustart unterbrochen"})
                        self.settings.file.save(data)
            return record or {"state": "normal"}
        if not self.priv(user, "Sys.Modify", path):
            raise ApiError(403, "Keine Berechtigung (Sys.Modify auf Host „%s“ erforderlich)" % node)
        if method == "DELETE":
            with self.maintenance_lock:
                record = (self.settings.load().get("maintenance") or {}).get(node)
                if record and record.get("state") == "draining":
                    raise ApiError(409, "Die Migrationen laufen noch")
                with self.settings.file.lock:
                    data = self.settings.load()
                    data.setdefault("maintenance", {}).pop(node, None)
                    self.settings.file.save(data)
            log.info("host %s left maintenance mode by %s", node, user)
            return {"state": "normal"}
        if method != "POST":
            raise ApiError(405, "Method Not Allowed")
        target = str(body.get("target") or "").strip()
        if not target or target == node:
            raise ApiError(400, "Einen anderen Zielhost auswählen")
        if not self.inv.node_owner(target):
            raise ApiError(404, "Zielhost nicht im Inventar")
        nodes = {r["node"]: r for r in self.inv.resources("node")}
        if nodes.get(node, {}).get("status") != "online":
            raise ApiError(409, "Der Quellhost ist nicht online und kann nicht drainiert werden")
        if nodes.get(target, {}).get("status") != "online":
            raise ApiError(409, "Der Zielhost ist nicht online")
        maintenance = self.settings.load().get("maintenance") or {}
        if target in maintenance:
            raise ApiError(409, "Der Zielhost befindet sich im Wartungsmodus")
        src, dst = self.inv.node_owner(node), self.inv.node_owner(target)
        target_storage = str(body.get("target_storage") or "").strip()
        if src != dst and not target_storage:
            raise ApiError(400, "Für eine Migration zwischen Verbindungen muss ein Ziel-Speicher ausgewählt werden")
        target_bridge = str(body.get("target_bridge") or "").strip()
        with self.maintenance_lock:
            if node in (self.settings.load().get("maintenance") or {}):
                raise ApiError(409, "Für diesen Host läuft bereits eine Wartungsmigration")
            guests = [g for g in self.inv.guests() if g.get("node") == node]
            job = secrets.token_hex(12)
            record = {"state": "draining", "job": job, "target": target,
                      "completed": 0, "total": len(guests), "errors": [], "started": int(time.time())}
            with self.settings.file.lock:
                data = self.settings.load()
                data.setdefault("maintenance", {})[node] = record
                self.settings.file.save(data)
            self.maintenance_jobs.add(job)
        threading.Thread(target=self._maintenance_worker,
                         args=(node, target, target_storage, target_bridge, user, job, guests),
                         name="maintenance-" + node, daemon=True).start()
        log.info("host %s entered maintenance drain toward %s by %s", node, target, user)
        return record

    def _maintenance_worker(self, node, target, target_storage, target_bridge, user, job, guests):
        errors, done = [], 0
        def save(**updates):
            with self.settings.file.lock:
                data = self.settings.load()
                item = (data.get("maintenance") or {}).get(node)
                if not item or item.get("job") != job:
                    return
                item.update(updates)
                self.settings.file.save(data)
        try:
            for guest in guests:
                try:
                    result = self.h_migrate(user, None, {
                        "node": guest["node"], "target": target, "type": guest["type"],
                        "vmid": guest["vmid"], "target_storage": target_storage or None,
                        "target_bridge": target_bridge or None, "online": 1, "with_local_disks": 1,
                    }, None)
                except Exception as exc:  # noqa: BLE001
                    errors.append({"vmid": guest.get("vmid"), "name": guest.get("name"),
                                   "message": getattr(exc, "message", str(exc))})
                    save(completed=done, errors=errors)
                    continue
                deadline = time.monotonic() + 4 * 3600
                finished = False
                while time.monotonic() < deadline:
                    try:
                        conn = self.inv.connection(self.inv.node_owner(guest["node"]))
                        status = conn.call("GET", "/nodes/%s/tasks/%s/status" % (q(guest["node"]), q(result["upid"])),
                                           node=guest["node"], timeout=15) or {}
                    except (PveError, ApiError, OSError, TimeoutError):
                        time.sleep(3)
                        continue
                    if status.get("status") == "stopped":
                        if str(status.get("exitstatus", "")).startswith(("OK", "WARNINGS")):
                            done += 1
                        else:
                            errors.append({"vmid": guest.get("vmid"), "name": guest.get("name"),
                                           "message": str(status.get("exitstatus") or "Migration fehlgeschlagen")})
                        finished = True
                        break
                    time.sleep(3)
                if not finished:
                    errors.append({"vmid": guest.get("vmid"), "name": guest.get("name"),
                                   "message": "Zeitüberschreitung beim Warten auf Migration"})
                save(completed=done, errors=errors)
            state = "error" if errors else "maintenance"
            save(state=state, completed=done, errors=errors, finished=int(time.time()))
        except Exception as exc:  # noqa: BLE001
            log.exception("maintenance drain of %s failed", node)
            save(state="error", errors=errors + [{"message": str(exc)}], finished=int(time.time()))
        finally:
            self.maintenance_jobs.discard(job)

    def h_instance_folders(self, user, _m, body, _q):
        key = str(user)
        store = self.folder_file
        with store.lock:
            data = store.load()
            users = data.setdefault("users", {})
            current = users.get(key) or {"folders": [], "assignments": {}}
            if self.command == "GET":
                return current
            if self.command != "PUT":
                raise ApiError(405, "Method Not Allowed")
            folders = body.get("folders")
            assignments = body.get("assignments")
            if not isinstance(folders, list) or not isinstance(assignments, dict):
                raise ApiError(400, "Ordner und Zuordnungen fehlen")
            clean = []
            for path in folders:
                path = str(path).strip()
                parts = path.split("/")
                if len(parts) > 8 or any(not p or len(p) > 64 or not re.fullmatch(r"[\w .()-]+", p, re.UNICODE) for p in parts):
                    raise ApiError(400, "Ungültiger Ordnername")
                if path not in clean:
                    clean.append(path)
            if len(clean) > 200 or len(assignments) > 5000:
                raise ApiError(400, "Zu viele Ordner oder Instanzen")
            valid = set(clean)
            for path in clean:
                parent = path.rsplit("/", 1)[0] if "/" in path else ""
                if parent and parent not in valid:
                    raise ApiError(400, "Übergeordneter Ordner „%s“ fehlt" % parent)
            out = {}
            for ident, path in assignments.items():
                ident, path = str(ident), str(path or "")
                if not re.fullmatch(r"[\w.-]{1,80}:(qemu|lxc)/\d+", ident):
                    raise ApiError(400, "Ungültige Instanzzuordnung")
                if path and path not in valid:
                    raise ApiError(400, "Der zugewiesene Ordner existiert nicht")
                if path:
                    out[ident] = path
            users[key] = {"folders": sorted(clean, key=str.casefold), "assignments": out}
            store.save(data)
            return users[key]

    def _after_remote_migration(self, src, node, upid, dst, pool, vmid, gtype):
        """Restores guest pool and folder placement after remote_migrate completes."""
        conn = self.inv.connection(src)
        for _ in range(4 * 3600 // 5):
            try:
                st = conn.call("GET", "/nodes/%s/tasks/%s/status" % (urllib.parse.quote(node, safe=""),
                                                                      urllib.parse.quote(upid, safe="")), node=node)
            except (PveError, ApiError):
                st = {}
            if st.get("status") == "stopped":
                if str(st.get("exitstatus", "")).startswith(("OK", "WARNINGS")):
                    if pool:
                        try:
                            dconn = self.inv.connection(dst)
                            pools = {p.get("poolid") for p in dconn.call("GET", "/pools") or []}
                            if pool not in pools:
                                dconn.call("POST", "/pools", {"poolid": pool})
                            dconn.call("PUT", "/pools", {"poolid": pool, "vms": vmid, "allow-move": 1})
                            log.info("migrated guest %d added to pool %s on %s", vmid, pool, dst)
                        except (PveError, ApiError) as exc:
                            log.error("pool assignment after migration of %d failed: %s", vmid, getattr(exc, "message", exc))
                    try:
                        old_key = "%s:%s/%d" % (src, gtype, vmid)
                        new_key = "%s:%s/%d" % (dst, gtype, vmid)
                        with self.folder_file.lock:
                            data = self.folder_file.load()
                            changed = False
                            for prefs in (data.get("users") or {}).values():
                                assignments = prefs.get("assignments") or {}
                                if old_key in assignments:
                                    assignments[new_key] = assignments.pop(old_key)
                                    changed = True
                            if changed:
                                self.folder_file.save(data)
                    except (OSError, ValueError, AttributeError) as exc:
                        log.error("folder assignment after migration of %d failed: %s", vmid, exc)
                return
            time.sleep(5)

    # -- appliance ----------------------------------------------------------------------
    STARTED = time.time()

    def h_appliance(self, user, _m, _body, _q):
        if not (self.priv(user, "Sys.Audit") or self.priv(user, "Sys.Modify")):
            raise ApiError(403, "Keine Berechtigung")
        st = self.settings.load()
        return {
            "version": VERSION, "runtime": appliance_mod.runtime(), "hostname": socket.gethostname(),
            "uptime": int(time.time() - self.STARTED), "state_dir": CFG["state_dir"],
            "brand": self.brand(), "names": st.get("names") or [], "setup": st.get("setup") or {},
            "certificate": self.tls.info(), "ports": {"https": CFG["port"], "http": CFG["http_port"]},
            "connections": len(self.inv.specs()), "users": len(self.sso.data()["users"]),
            "python": sys.version.split()[0],
        }

    def h_network_labels(self, user, _m, body, _q):
        if self.command == "GET":
            if not (self.priv(user, "Sys.Audit") or self.priv(user, "Sys.Modify")):
                raise ApiError(403, "Keine Berechtigung")
            return self.settings.load().get("network_labels") or {}
        self.need(user, "Sys.Modify")
        labels = body.get("labels") or {}
        if not isinstance(labels, dict):
            raise ApiError(400, "Netzwerknamen müssen hostweise angegeben werden")
        clean = {}
        for node, entries in labels.items():
            if not isinstance(node, str) or not re.fullmatch(r"[A-Za-z0-9._-]{1,64}", node) or not isinstance(entries, dict):
                raise ApiError(400, "Ungültige Hostzuordnung")
            clean[node] = {}
            for iface, name in entries.items():
                name = re.sub(r"\s+", " ", str(name or "")).strip()
                if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,32}", iface) or len(name) > 80:
                    raise ApiError(400, "Ungültiger Interface-Name oder Netzwerkname")
                if name:
                    clean[node][iface] = name
        self.settings.update(network_labels=clean)
        return clean

    def _apply_settings(self, body):
        if "brand" in body:
            brand = re.sub(r"\s+", " ", str(body.get("brand") or "")).strip()
            if len(brand) > 40:
                raise ApiError(400, "Der Name darf höchstens 40 Zeichen haben", {"brand": "höchstens 40 Zeichen"})
            self.settings.update(brand=brand)

    def _apply_certificate(self, cert, reload_later=False):
        mode = cert.get("mode")
        if mode == "self-signed":
            names = appliance_mod.parse_names(cert.get("names"))
            appliance_mod.self_signed(CFG["cert"], CFG["key"], names, self.brand())
            self.settings.update(names=names)
        elif mode == "custom":
            appliance_mod.custom_certificate(CFG["cert"], CFG["key"], cert.get("cert"), cert.get("key"))
        else:
            raise ApiError(400, "Unbekannte Zertifikatsart", {"mode": "self-signed oder custom"})
        if reload_later:  # answer over the current connection first
            threading.Timer(1.0, lambda: Handler.tls.reload(force=True)).start()
        else:
            Handler.tls.reload(force=True)

    def h_appliance_settings(self, user, _m, body, _q):
        self.need(user, "Sys.Modify")
        self._apply_settings(body)
        return {"brand": self.brand()}

    def h_appliance_certificate(self, user, _m, body, _q):
        self.need(user, "Sys.Modify")
        self._apply_certificate(body, reload_later=True)
        return {"changed": True}

    def h_appliance_export(self, user, _m, body, _q):
        self.need(user, "Sys.Modify")
        if not self.sso.authenticate(user, str(body.get("password") or "")):
            raise ApiError(403, "Ihr Kennwort ist falsch", {"password": "falsch"})
        blob = appliance_mod.export_backup(CFG["state_dir"], str(body.get("passphrase") or ""), VERSION)
        log.info("configuration backup exported by %s", user)
        name = "pve-cloud-%s-%s.pvecbak" % (re.sub(r"[^A-Za-z0-9-]", "", socket.gethostname()) or "appliance",
                                            time.strftime("%Y%m%d-%H%M"))
        return {"filename": name, "data": base64.b64encode(blob).decode()}

    # -- tenants ------------------------------------------------------------------------
    def h_tenants(self, user, _m, _body, _q):
        return self.guard.context(user, self.priv(user, "Permissions.Modify"))

    def h_tenant_write(self, user, m, body, query):
        if not self.priv(user, "Permissions.Modify"):
            raise ApiError(403, "Mandanten können nur SSO-Administratoren (Permissions.Modify) verwalten")
        tid, repair = m.group(1), bool(m.group(2))
        prov = tenancy.Provisioner(self.sso, self.inv)
        cids = set(self.inv.connections())
        with self.tenant_admin_lock:
            all_tenants = self.tenants.all()
            existing = all_tenants.get(tid) if tid else None
            try:
                if self.command == "POST" and not tid:
                    spec = tenancy.normalize_spec(body, None, all_tenants, known_cids=cids)
                    if spec["id"] in all_tenants:
                        raise ApiError(409, "Ein Mandant mit der ID „%s“ existiert bereits" % spec["id"])
                    if spec["id"] + "-admins" in self.sso.data()["groups"]:
                        raise ApiError(409, "Es gibt bereits SSO-Gruppen mit diesem Namen")
                    action = "created"
                elif existing is None:
                    raise ApiError(404, "Mandant nicht gefunden")
                elif self.command == "POST" and repair:
                    spec, action = existing, "repaired"
                elif self.command == "PUT" and not repair:
                    spec = tenancy.normalize_spec(body, tid, all_tenants, existing, known_cids=cids)
                    action = "updated"
                elif self.command == "DELETE" and not repair:
                    prov.remove(existing, delete_users=qs_get(query, "users") == "1")
                    self.tenants.delete(tid)
                    log.info("tenant %s deleted by %s (%s)", tid, user, "; ".join(prov.log) or "-")
                    return {"log": prov.log}
                else:
                    raise ApiError(405, "Method Not Allowed")
            except ValueError as exc:
                raise ApiError(400, str(exc)) from exc
            self.tenants.put(spec)
            try:
                prov.apply(spec)
            except PveError as exc:
                log.warning("tenant %s %s by %s, provisioning incomplete: %s", spec["id"], action, user, exc.message)
                raise ApiError(502, "Mandant gespeichert, Einrichtung unvollständig: %s" % exc.message) from exc
            if repair:
                self.inv.request_sync("repair")
            log.info("tenant %s %s by %s (%s)", spec["id"], action, user, "; ".join(prov.log) or "-")
            with self.cap_lock:
                self.cap_cache.clear()
            return {"tenant": spec, "log": prov.log}

    # ===================================================================
    # Gateway /api2/json/*
    # ===================================================================
    def route(self, apipath, query, body):
        m = NODE_PATH_RE.match(apipath)
        if m:
            node = urllib.parse.unquote(m.group(1))
            cid = self.inv.node_owner(node)
            if not cid:
                raise ApiError(404, "Host „%s“ ist nicht im Inventar" % node)
            return cid, node
        conns = self.inv.connections()
        if not conns:
            raise ApiError(503, "Es ist noch kein Host verbunden – unter „Hosts & Cluster“ einen Host hinzufügen")
        hdr = self.headers.get("X-PVE-Connection")
        if hdr:
            if hdr not in conns:
                raise ApiError(400, "Unbekannte Verbindung „%s“" % hdr)
            return hdr, None
        if apipath.rstrip("/") == "/pools":
            vms = qs_get(query, "vms")
            if vms is None and body:
                vms = qs_get(body.decode("utf-8", "replace"), "vms")
            owners = set()
            for v in re.split(r"[,;\s]+", vms or ""):
                if v.isdigit():
                    owners.update(self.inv.vmid_owners(int(v)))
            if len(owners) == 1:
                return owners.pop(), None
        if len(conns) == 1:
            return next(iter(conns)), None
        raise ApiError(400, "Bitte oben eine Verbindung (Cluster/Host) wählen – diese Einstellung gilt pro Verbindung")

    def gateway(self, target):
        user = self.session_user()
        if not user:
            return self.send_error_json(401, "authentication failure")
        m = API_PATH_RE.match(target)
        if not m:
            return self.send_error_json(400, "Bad Request")
        apipath, query = m.group(2) or "/", m.group(3) or ""
        is_ws = self.headers.get("Upgrade", "").lower() == "websocket"
        if self.command not in ("GET", "HEAD") and not self.csrf_ok(user):
            return self.send_error_json(401, "Permission check failed (invalid CSRF token)")
        if apipath.startswith("/access") and not (self.command == "GET" and apipath.rstrip("/") == "/access/permissions"):
            return self.send_error_json(403, "Benutzer und Rechte werden in der Appliance verwaltet (Zugriff → SSO)")
        if is_ws:
            return self.gateway_ws(user, apipath, target)
        key = apipath.rstrip("/") or "/"
        if self.command == "GET" and key in AGGREGATES and not (key == "/pools" and self.headers.get("X-PVE-Connection")):
            return self.aggregate(user, key, query)
        length = self.request_length()
        if length is None:
            return self.send_error_json(411, "Length Required")
        body = self.read_exact(length) if length <= BUFFER_LIMIT else None
        cid, node = self.route(apipath, query, body)
        conn = self.inv.connection(cid)

        create = tenancy.CREATE_RE.match(apipath)
        if self.command == "POST" and create:
            target_node = urllib.parse.unquote(create.group(1))
            if target_node in (self.settings.load().get("maintenance") or {}):
                return self.send_error_json(409, "Der Host befindet sich im Wartungsmodus und nimmt keine neuen Instanzen an")

        gate = None
        if self.command in ("POST", "PUT") and (tenancy.CREATE_RE.match(apipath) or tenancy.GUEST_OP_RE.match(apipath)):
            if body is None:
                return self.send_error_json(413, "Request Entity Too Large")
            try:
                gate = self.guard.check(user, cid, self.command, apipath, query, body, self.headers.get("Content-Type", ""),
                                        lambda meth, p, params=None: self.user_call(cid, user, meth, p, params, node=node))
            except tenancy.QuotaError as exc:
                log.info("tenant limit: %s %s by %s: %s", self.command, apipath, user, exc.message)
                return self.send_error_json(exc.status, exc.message)
            if gate is not None and gate.body is not None:
                body = gate.body
                length = len(body)

        resp = None
        try:
            token = self.inv.user_token(cid, user)
            resp = self._forward(conn, node, target, body, length, token)
            if resp is not None and resp.status == 401 and body is not None:
                resp.read()
                token = self.inv.user_token(cid, user, force=True)
                resp = self._forward(conn, node, target, body, length, token)
        finally:
            if gate is not None:
                gate.finish(resp is not None and 200 <= resp.status < 300)
        if resp is None:
            return None
        try:
            self._relay(resp)
        except (OSError, http.client.HTTPException):
            self._close_up(cid)
            raise QuietAbort()
        if resp.will_close:
            self._close_up(cid)
        return None

    def _close_up(self, cid):
        item = self._ups.pop(cid, None)
        if item:
            try:
                item[0].close()
            except OSError:
                pass

    def _forward(self, conn, node, target, body, length, token):
        headers = [(k, v) for k, v in self.headers.items() if k.lower() not in DROP_HEADERS]
        headers += [("Authorization", pve.token_header(*token)), ("X-Forwarded-For", self.client_ip()),
                    ("X-Forwarded-Proto", "https")]
        if length or self.command in ("POST", "PUT", "PATCH"):
            headers.append(("Content-Length", str(length)))
        for attempt in (1, 2):
            cached = self._ups.get(conn.id)
            reused = (attempt == 1 and cached is not None and body is not None
                      and (node is None or cached[1].node == node or len(conn.endpoints) == 1))
            ep = None
            try:
                if reused:
                    up, ep = cached
                else:
                    self._close_up(conn.id)
                    up, ep = conn.open_http(node, timeout=UP_TIMEOUT)
                    self._ups[conn.id] = (up, ep)
                up.putrequest(self.command, target, skip_host=True, skip_accept_encoding=True)
                up.putheader("Host", ep.address())
                for k, v in headers:
                    up.putheader(k, v)
                up.endheaders()
                if body is not None:
                    if body:
                        up.send(body)
                else:
                    remaining = length
                    while remaining > 0:
                        chunk = self.rfile.read(min(CHUNK, remaining))
                        if not chunk:
                            raise QuietAbort()
                        up.send(chunk)
                        remaining -= len(chunk)
                return up.getresponse()
            except QuietAbort:
                raise
            except PveError as exc:
                self.send_error_json(exc.status if exc.status < 600 else 502, exc.message)
                return None
            except (OSError, http.client.HTTPException) as exc:
                self._close_up(conn.id)
                if attempt == 1 and body is not None:
                    if not reused and ep is not None:
                        conn.mark(ep, False)  # try the next endpoint
                    continue
                log.error("upstream error %s %s via %s: %s", self.command, target.split("?")[0], conn.name, exc)
                self.send_error_json(502, "„%s“ nicht erreichbar (%s)" % (conn.name, exc))
                return None
        return None

    def _relay(self, resp):
        self.send_response(resp.status, latin1(resp.reason) or None)
        length = resp.getheader("Content-Length")
        for k, v in resp.getheaders():
            lk = k.lower()
            if lk in HOP_HEADERS or lk in ("content-length", "server", "date", "set-cookie"):
                continue
            self.send_header(k, v)
        no_body = self.command == "HEAD" or resp.status in (204, 304) or resp.status < 200
        if no_body:
            if length is not None:
                self.send_header("Content-Length", length)
            self.end_headers()
            resp.read()
            return
        if length is not None:
            self.send_header("Content-Length", length)
            self.end_headers()
            remaining = int(length)
            while remaining > 0:
                chunk = resp.read(min(CHUNK, remaining))
                if not chunk:
                    raise ConnectionError("upstream closed early")
                self.wfile.write(chunk)
                remaining -= len(chunk)
            return
        if self.request_version == "HTTP/1.1":
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            while True:
                chunk = resp.read1(CHUNK)
                if not chunk:
                    break
                self.wfile.write(b"%x\r\n%s\r\n" % (len(chunk), chunk))
            self.wfile.write(b"0\r\n\r\n")
        else:
            self.close_connection = True
            self.end_headers()
            while True:
                chunk = resp.read1(CHUNK)
                if not chunk:
                    break
                self.wfile.write(chunk)

    # -- aggregation over all connections -------------------------------------------
    def _each(self, user, path, params):
        conns = self.inv.connections()

        def one(cid):
            try:
                return cid, self.user_call(cid, user, "GET", path, params, timeout=30), None
            except (PveError, ApiError) as exc:
                return cid, None, getattr(exc, "message", str(exc))

        return list(self.pool.map(one, sorted(conns)))

    def aggregate(self, user, key, query):
        params = {k: v[0] for k, v in urllib.parse.parse_qs(query, keep_blank_values=True).items()}
        if key == "/cluster/nextid":
            node = params.get("node")
            if node:
                cid = self.inv.node_owner(node)
                if not cid:
                    return self.send_error_json(404, "Host nicht gefunden: %s" % node)
            else:
                cid = self.headers.get("X-PVE-Connection")
                if not cid:
                    conns = self.inv.connections()
                    if len(conns) != 1:
                        return self.send_error_json(400, "Bitte einen Zielhost für die VMID-Prüfung wählen")
                    cid = next(iter(conns))
            return self.next_id(user, cid, params.get("vmid"))
        results = self._each(user, key, params)
        failed = [cid for cid, _d, err in results if err]
        if failed and len(failed) == len(results) and results:
            err = results[0][2]
            return self.send_error_json(502, "Keine Verbindung erreichbar: %s" % err)
        out = []
        if key == "/pools":
            merged = {}
            for cid, data, _err in results:
                for p in data or []:
                    e = merged.get(p.get("poolid"))
                    if e is None:
                        e = merged[p.get("poolid")] = {k: v for k, v in p.items() if k != "members"}
                        e["connections"] = []
                    e["connections"].append(cid)
                    if p.get("members") is not None:
                        e["members"] = e.get("members", []) + [dict(x, connection=cid) for x in p["members"]]
            out = sorted(merged.values(), key=lambda x: x.get("poolid") or "")
        else:
            for cid, data, _err in results:
                for item in data or []:
                    if isinstance(item, dict):
                        item = dict(item, connection=cid)
                        if key == "/cluster/resources" and item.get("type") in ("qemu", "lxc"):
                            item["id"] = "%s:%s" % (cid, item.get("id", "%s/%s" % (item.get("type"), item.get("vmid"))))
                    out.append(item)
            if key == "/cluster/tasks":
                out.sort(key=lambda t: -(t.get("starttime") or 0))
        extra = [("X-PVE-Cloud-Partial", ",".join(failed))] if failed else ()
        return self.send_json(200, {"data": out}, extra=extra)

    def next_id(self, user, cid, wanted):
        params = {"vmid": wanted} if wanted else {}
        try:
            data = self.user_call(cid, user, "GET", "/cluster/nextid", params)
        except PveError as err:
            if wanted:
                return self.send_error_json(400, "VM %s ist auf dieser Verbindung bereits vergeben" % wanted,
                                            {"vmid": "VM %s ist bereits vergeben" % wanted})
            return self.send_error_json(err.status, str(err))
        if wanted:
            try:
                vmid = int(wanted)
            except ValueError:
                return self.send_error_json(400, "Parameter verification failed.", {"vmid": "ungültig"})
            return self.send_json(200, {"data": str(vmid)})
        return self.send_json(200, {"data": str(data)})

    # -- websockets, console, static assets of the hosts -----------------------------------
    def gateway_ws(self, user, apipath, target):
        m = NODE_PATH_RE.match(apipath)
        if not m:
            return self.send_error_json(400, "WebSocket nur für Knoten-Pfade")
        node = urllib.parse.unquote(m.group(1))
        cid = self.inv.node_owner(node)
        if not cid:
            return self.send_error_json(404, "Host nicht im Inventar")
        conn = self.inv.connection(cid)
        token = self.inv.user_token(cid, user)
        try:
            up, ep = conn.open_socket(node)
        except PveError as exc:
            return self.send_error_json(502, exc.message)
        lines = ["%s %s HTTP/1.1" % (self.command, target), "Host: %s" % ep.address()]
        for k, v in self.headers.items():
            if k.lower() in ("host", "cookie", "authorization", "x-pve-connection", "x-forwarded-for", "forwarded", "origin"):
                continue
            lines.append("%s: %s" % (k, v))
        lines.append("Authorization: %s" % pve.token_header(*token))
        lines.append("X-Forwarded-For: %s" % self.client_ip())
        self.close_connection = True
        try:
            up.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1", "replace"))
            self.connection.settimeout(None)
            up.settimeout(None)
            tunnel(self.connection, up)
        finally:
            try:
                up.close()
            except OSError:
                pass
        return None

    def console(self):
        if self.command not in ("GET", "HEAD"):
            return self.send_error_json(405, "Method Not Allowed")
        user = self.session_user()
        if not user:
            return self.send_bytes(401, "Nicht angemeldet\n".encode(), "text/plain; charset=utf-8")
        query = self.path.split("?", 1)[1] if "?" in self.path else ""
        ctype = qs_get(query, "console", "")
        if ctype not in CONSOLE_TYPES or not (qs_get(query, "novnc") or qs_get(query, "xtermjs")):
            return self.send_bytes(400, b"invalid console parameters\n", "text/plain; charset=utf-8")
        node = qs_get(query, "node")
        cid = self.inv.node_owner(node) if node else next(iter(sorted(self.inv.connections())), None)
        if not cid:
            return self.send_bytes(404, b"unknown node\n", "text/plain; charset=utf-8")
        conn = self.inv.connection(cid)
        up, ep = conn.open_http(node, timeout=30)
        try:
            up.request("GET", "/?" + query, headers={"Host": ep.address(), "Accept-Encoding": "identity"})
            resp = up.getresponse()
            html = resp.read().decode("utf-8", "replace")
        finally:
            up.close()
        if resp.status != 200:
            return self.send_bytes(502, b"console page not available\n", "text/plain; charset=utf-8")
        tokenid = "%s!%s" % (sso_mod.pve_user(user), sso_mod.USER_TOKEN)
        csrf = self.sso.csrf_token(user)
        if not re.fullmatch(r"[A-Za-z0-9@.!_-]+", tokenid) or not re.fullmatch(r"[A-Za-z0-9:_-]+", csrf):
            return self.send_bytes(500, b"invalid session\n", "text/plain; charset=utf-8")
        html = re.sub(r"PVE\.UserName = '[^']*';", "PVE.UserName = '%s';" % tokenid, html, count=1)
        html = re.sub(r"PVE\.CSRFPreventionToken = '[^']*';", "PVE.CSRFPreventionToken = '%s';" % csrf, html, count=1)
        return self.send_bytes(200, html.encode("utf-8"), "text/html; charset=utf-8")

    def static_proxy(self):
        conns = self.inv.connections()
        if not conns:
            return self.send_bytes(404, b"Not Found\n", "text/plain; charset=utf-8")
        ordered = sorted(conns.values(), key=lambda c: (not self.inv.entry(c.id).get("ok"), c.id))
        for conn in ordered:
            try:
                up, ep = conn.open_http(timeout=30)
            except PveError:
                continue
            try:
                up.request(self.command, self.path, headers={"Host": ep.address(),
                                                              "Accept-Encoding": self.headers.get("Accept-Encoding", "identity")})
                resp = up.getresponse()
                self._relay(resp)
            finally:
                up.close()
            return None
        return self.send_bytes(502, b"no host reachable\n", "text/plain; charset=utf-8")


def add_route(method, pattern, name, auth=True):
    Handler.ROUTES.append((method, re.compile("^" + pattern + "$"), name, auth))


SEG = r"([^/]+)"
for _r in [
    ("GET", "/cloud/config\\.json", "h_config", False),
    ("GET", "/cloud/setup", "h_setup_get", False),
    ("POST", "/cloud/setup", "h_setup", False),
    ("POST", "/cloud/setup/restore", "h_setup_restore", False),
    ("POST", "/cloud/setup/complete", "h_setup_complete", True),
    ("POST", "/cloud/login", "h_login", False),
    ("POST", "/cloud/logout", "h_logout", False),
    ("GET", "/cloud/session", "h_session", False),
    ("POST", "/cloud/session", "h_renew", True),
    ("GET", "/cloud/account", "h_account", True),
    ("PUT", "/cloud/account", "h_account_put", True),
    ("POST", "/cloud/account/password", "h_account_password", True),
    ("POST", "/cloud/account/totp", "h_totp_begin", True),
    ("PUT", "/cloud/account/totp", "h_totp_enable", True),
    ("DELETE", "/cloud/account/totp", "h_totp_disable", True),
    ("GET", "/cloud/keys", "h_keys", True),
    ("POST", "/cloud/keys", "h_keys_add", True),
    ("DELETE", "/cloud/keys/" + SEG, "h_keys_del", True),
    ("GET", "/cloud/sso/users", "h_sso_users", True),
    ("POST", "/cloud/sso/users", "h_sso_user_create", True),
    ("PUT", "/cloud/sso/users/" + SEG, "h_sso_user_update", True),
    ("DELETE", "/cloud/sso/users/" + SEG, "h_sso_user_delete", True),
    ("POST", "/cloud/sso/users/" + SEG + "/password", "h_sso_user_password", True),
    ("DELETE", "/cloud/sso/users/" + SEG + "/totp", "h_sso_user_totp", True),
    ("GET", "/cloud/sso/groups", "h_sso_groups", True),
    ("POST", "/cloud/sso/groups", "h_sso_group_create", True),
    ("PUT", "/cloud/sso/groups/" + SEG, "h_sso_group_update", True),
    ("DELETE", "/cloud/sso/groups/" + SEG, "h_sso_group_delete", True),
    ("GET", "/cloud/sso/roles", "h_sso_roles", True),
    ("GET", "/cloud/sso/privileges", "h_sso_privs", True),
    ("POST", "/cloud/sso/roles", "h_sso_role_create", True),
    ("PUT", "/cloud/sso/roles/" + SEG, "h_sso_role_update", True),
    ("DELETE", "/cloud/sso/roles/" + SEG, "h_sso_role_delete", True),
    ("GET", "/cloud/sso/acl", "h_sso_acl", True),
    ("PUT", "/cloud/sso/acl", "h_sso_acl_put", True),
    ("GET", "/cloud/sso/objects", "h_sso_objects", True),
    ("GET", "/cloud/pbs/" + SEG + "/(snapshots|status|tasks)", "h_pbs_admin", True),
    ("POST", "/cloud/pbs/" + SEG + "/(verify|gc)", "h_pbs_admin", True),
    ("GET", "/cloud/pbs", "h_pbs", True),
    ("POST", "/cloud/pbs", "h_pbs", True),
    ("POST", "/cloud/pbs/" + SEG + "/(refresh|attach)", "h_pbs", True),
    ("DELETE", "/cloud/pbs/" + SEG, "h_pbs", True),
    ("GET", "/cloud/connections", "h_conns", True),
    ("POST", "/cloud/connections/probe", "h_conn_probe", True),
    ("POST", "/cloud/connections", "h_conn_add", True),
    ("PUT", "/cloud/connections/" + SEG, "h_conn_update", True),
    ("DELETE", "/cloud/connections/" + SEG, "h_conn_delete", True),
    ("POST", "/cloud/connections/" + SEG + "/sync", "h_conn_sync", True),
    ("GET", "/cloud/placement", "h_placement", True),
    ("POST", "/cloud/migrate", "h_migrate", True),
    ("GET", "/cloud/maintenance/([A-Za-z0-9._-]+)", "h_maintenance", True),
    ("POST", "/cloud/maintenance/([A-Za-z0-9._-]+)", "h_maintenance", True),
    ("DELETE", "/cloud/maintenance/([A-Za-z0-9._-]+)", "h_maintenance", True),
    ("GET", "/cloud/instance-folders", "h_instance_folders", True),
    ("PUT", "/cloud/instance-folders", "h_instance_folders", True),
    ("GET", "/cloud/appliance", "h_appliance", True),
    ("GET", "/cloud/network-labels", "h_network_labels", True),
    ("PUT", "/cloud/network-labels", "h_network_labels", True),
    ("PUT", "/cloud/appliance/settings", "h_appliance_settings", True),
    ("POST", "/cloud/appliance/certificate", "h_appliance_certificate", True),
    ("POST", "/cloud/appliance/export", "h_appliance_export", True),
    ("GET", "/cloud/tenants", "h_tenants", True),
    ("POST", "/cloud/tenants()()", "h_tenant_write", True),
    ("POST", "/cloud/tenants/([a-z0-9-]+)(/repair)?", "h_tenant_write", True),
    ("PUT", "/cloud/tenants/([a-z0-9-]+)()", "h_tenant_write", True),
    ("DELETE", "/cloud/tenants/([a-z0-9-]+)()", "h_tenant_write", True),
]:
    add_route(*_r)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True
    request_queue_size = 128

    def server_bind(self):
        if self.address_family == socket.AF_INET6:
            try:
                self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
            except OSError:
                pass
        socketserver.TCPServer.server_bind(self)
        host, port = self.server_address[:2]
        self.server_name = host
        self.server_port = port

    def handle_error(self, request, client_address):
        exc = sys.exc_info()[1]
        if isinstance(exc, (QuietAbort, ConnectionError, TimeoutError, socket.timeout, ssl.SSLError, OSError)):
            return
        log.exception("unhandled error for %s", client_address)


def build(state_dir=None):
    """Creates the shared objects (also used by the tests)."""
    state = state_dir or CFG["state_dir"]
    os.makedirs(state, mode=0o700, exist_ok=True)
    key = read_secret_file(os.path.join(state, "session.key"))
    Handler.settings = appliance_mod.Settings(state)
    Handler.folder_file = JsonFile(os.path.join(state, "instance-folders.json"), {"users": {}})
    Handler.maintenance_jobs = set()
    sso = sso_mod.Sso(os.path.join(state, "sso.json"), key, issuer=Handler.settings.load().get("brand") or CFG["brand"])
    inv = inventory_mod.Inventory(state, sso)
    sso.on_change = inv.request_sync

    def synced(_cid):
        with Handler.cap_lock:
            Handler.cap_cache.clear()
    inv.on_synced = synced
    tenants = tenancy.TenantStore(state)
    Handler.sso, Handler.inv, Handler.tenants = sso, inv, tenants
    Handler.guard = tenancy.Guard(tenants, inv, sso)
    Handler.keys = KeyStore(state)
    Handler.limiter = LoginLimiter(CFG["login_max_failures"], CFG["login_window"])
    Handler.files = StaticFiles(CFG["webroot"])
    Handler.pool = concurrent.futures.ThreadPoolExecutor(max_workers=16, thread_name_prefix="gw")
    return sso, inv


def ensure_setup_code(sso):
    """First start: a one-time code (shown in the container log) protects the setup wizard."""
    if not sso.needs_setup():
        return
    path = CFG["setup_code_file"]
    if not os.path.isfile(path):
        import secrets  # pylint: disable=import-outside-toplevel
        code = "-".join(secrets.token_hex(2).upper() for _ in range(4))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(code + "\n")
    with open(path, "r", encoding="utf-8") as fh:
        code = fh.read().strip()
    bar = "=" * 64
    log.warning("\n%s\n  PVE Cloud Appliance: Ersteinrichtung\n  Rufen Sie https://<IP-Adresse>/ auf und geben Sie diesen\n"
                "  Einrichtungscode ein:   %s\n%s", bar, code, bar)


def restart_process():
    """Re-executes the server (after a restore); the PID stays, Docker sees no restart."""
    log.warning("restarting")
    logging.shutdown()
    os.execv(sys.executable, [sys.executable, "-I", os.path.abspath(__file__)] + sys.argv[1:])


class RedirectHandler(BaseHTTPRequestHandler):
    """Plain HTTP (port 80 of the container host): redirect to HTTPS."""
    server_version = "pve-cloud"
    sys_version = ""

    def _go(self):
        host = (self.headers.get("Host") or "").strip()
        m = re.fullmatch(r"(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.\-]+)(?::\d+)?", host)
        if not m:
            self.send_error(400)
            return
        port = int(CFG["public_port"] or 443)
        path = self.path if re.fullmatch(r"/[\x21-\x7e]*", self.path or "") else "/"
        self.send_response(301)
        self.send_header("Location", "https://%s%s%s" % (m.group(1), "" if port == 443 else ":%d" % port, path))
        self.send_header("Content-Length", "0")
        self.send_header("Connection", "close")
        self.end_headers()

    do_GET = do_HEAD = do_POST = do_PUT = do_DELETE = _go

    def log_message(self, *_args):
        return


def make_server(listen, port, handler):
    Server.address_family = socket.AF_INET6 if ":" in listen else socket.AF_INET
    try:
        return type("S", (Server,), {"address_family": Server.address_family})((listen, port), handler)
    except OSError as exc:
        if ":" in listen and listen == "::":
            log.warning("IPv6 not available (%s), falling back to 0.0.0.0", exc)
            return type("S", (Server,), {"address_family": socket.AF_INET})(("0.0.0.0", port), handler)
        raise


def main():
    logging.basicConfig(level=logging.DEBUG if CFG.get("debug") else logging.INFO,
                        format="%(levelname)s: %(message)s", stream=sys.stderr)
    ensure_certificate(CFG["cert"], CFG["key"], CFG.get("tls_san"))
    Handler.tls = TLSManager(CFG["cert"], CFG["key"])
    sso, inv = build()
    ensure_setup_code(sso)
    inv.start()
    inv.request_sync("startup")

    listen = CFG["listen"]
    srv = make_server(listen, int(CFG["port"]), Handler)
    redirect = None
    if int(CFG["http_port"] or 0):
        redirect = make_server(listen, int(CFG["http_port"]), RedirectHandler)
        threading.Thread(target=redirect.serve_forever, kwargs={"poll_interval": 1.0}, name="http", daemon=True).start()

    def stop(_signum, _frame):
        inv.stop()
        threading.Thread(target=srv.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    log.info("PVE Cloud Appliance %s (%s) listening on https port %d%s (%d connection(s))", VERSION,
             appliance_mod.runtime(), int(CFG["port"]),
             ", http port %d (redirect)" % int(CFG["http_port"]) if redirect else "", len(inv.specs()))
    srv.serve_forever(poll_interval=1.0)
    srv.server_close()
    return None


if __name__ == "__main__":
    main()

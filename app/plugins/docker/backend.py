"""Docker: containers, stacks, images, volumes and networks of Docker hosts over the Docker Engine API.

Connections: SSH (the host only permits `docker system dial-stdio`), TCP with a client certificate, or plain TCP.
Hosts, keys and registry passwords are kept in secrets.json (section "docker").

Compose stacks live in a folder on the Docker host. A short-lived container (HELPER) with this folder reads and writes
the files and runs `docker compose` there, so relative paths, .env and `build` work as on the command line.
"""

import base64
import concurrent.futures
import contextlib
import hashlib
import http.client
import io
import json
import logging
import os
import re
import secrets
import select
import socket
import ssl
import struct
import subprocess
import tarfile
import tempfile
import threading
import time
import urllib.parse

import pve
from common import ApiError, now, q, truthy
from pve import PveError
from registry import Registry

log = logging.getLogger("pve-cloud")

HELPER = "docker:cli"
STACKS = "/opt/stacks"
SOCKET = "/var/run/docker.sock"
MAX_ANSWER = 32 << 20
MAX_FILE = 512 << 10
API = (1, 51)  # newest version of the API this plugin was written for
PORTS = {"ssh": 22, "tls": 2376, "tcp": 2375}
SETTLE = 5  # seconds a container has to keep running after its image was renewed
PATIENCE = 900  # seconds others of its stack may take to get ready before a container is replaced
KEPT = 6 * 3600  # seconds the answer of a registry about its newest image is kept
IDLE = 25  # seconds a connection is kept for the next request
PROJECT = "com.docker.compose.project"
COMPOSE_IMAGE = "com.docker.compose.image"
SERVICE = "com.docker.compose.service"
DEPENDS = "com.docker.compose.depends_on"
SHELL = ["/bin/sh", "-c", "if [ -x /bin/bash ]; then exec /bin/bash; else exec /bin/sh; fi"]

ONE = "/cloud/docker/([0-9a-f]+)"
CID = r"([A-Za-z0-9][\w.-]{0,127})"
STACK = "([a-z0-9][a-z0-9_-]{0,62})"
OBJECT = r"[A-Za-z0-9_][\w.:/@+-]{0,255}"
IMAGE_ID = re.compile("(sha256:)?[0-9a-f]{12,64}")
# requests of the user interface that are passed on as they are
PASSED = {method: re.compile(pattern.replace("ID", OBJECT)) for method, pattern in {
    "GET": "info|version|system/df|containers/json|containers/ID/(json|top)|images/json|images/ID/(json|history)|distribution/ID/json|volumes|volumes/ID|networks|networks/ID",
    "POST": "containers/ID/(start|stop|restart|kill|pause|unpause|rename|update)|(containers|images|volumes|networks|build)/prune|images/ID/tag|volumes/create|networks/create|networks/ID/(connect|disconnect)",
    "DELETE": "(containers|images|volumes|networks)/ID"}.items()}
SECRET = re.compile("containers/.*/top")  # only for users who may also change something


def own_container():
    """Id of the container the appliance runs in, if any: it must not stop or replace itself."""
    with contextlib.suppress(OSError):
        with open("/proc/self/mountinfo", encoding="ascii", errors="replace") as fh:
            found = re.search("/containers/([0-9a-f]{64})/", fh.read())
            return found and found.group(1)
    return None


OWN = own_container()


# ------------------------------------------------------------ connection
class Pipe(http.client.HTTPConnection):
    """HTTP over a socket that is already connected; `proc` is the ssh process behind it."""

    auto_open = 0

    def __init__(self, sock, proc=None, errors=None):
        super().__init__("docker")
        self.sock, self.proc, self.errors, self.since = sock, proc, errors, 0
        self.raw = sock

    def usable(self):
        """Not closed by the other side in the meantime?"""
        return self.sock is not None and time.monotonic() - self.since < IDLE and not select.select([self.sock], [], [], 0)[0]

    def finish(self):
        self.close()
        with contextlib.suppress(OSError):
            self.raw.close()
        if self.proc:
            self.proc.terminate()

    def reason(self, exc):
        """Why there is no answer: the message of ssh, else the error of the connection."""
        if not self.proc:
            refused = isinstance(exc, ssl.SSLError) and re.search("UNKNOWN_CA|CERTIFICATE_REQUIRED|BAD_CERTIFICATE|HANDSHAKE_FAILURE", str(exc), re.I)
            return "Das Client-Zertifikat wurde abgelehnt" if refused else str(exc) or type(exc).__name__
        with contextlib.suppress(subprocess.TimeoutExpired):
            self.proc.wait(1)
        self.errors.seek(0)
        text = self.errors.read(4000).decode("utf-8", "replace").strip()
        for pattern, message in (
                ("REMOTE HOST IDENTIFICATION|Host key verification failed", "Der SSH-Host-Schlüssel hat sich geändert – bitte die Verbindung prüfen"),
                ("docker daemon socket|docker API", "Der SSH-Benutzer darf Docker nicht verwenden (Gruppe „docker“) oder der Dienst läuft nicht"),
                ("Permission denied", "Die SSH-Anmeldung wurde abgelehnt – ist der Schlüssel der Appliance auf dem Host hinterlegt?"),
                ("not found|No such file", "Auf dem Host gibt es den Befehl „docker“ nicht")):
            if re.search(pattern, text, re.I):
                return message
        return re.sub("^ssh: ", "", text.splitlines()[-1]) if text else str(exc) or "Verbindung beendet"


class Host:
    """The API of one Docker host."""

    def __init__(self, entry, files):
        self.entry, self.files = entry, files
        self.lock, self.idle, self.tls, self.version, self.prefix = threading.Lock(), [], None, "", None
        self.changing, self.digests = threading.RLock(), {}  # one container is replaced at a time; image: (time, digest in the registry)

    # ---- connections
    def open(self, timeout=15):
        entry = self.entry
        address = (entry["host"], entry["port"])
        if entry["kind"] == "ssh":
            ours, theirs = socket.socketpair()
            errors = tempfile.TemporaryFile()
            try:
                proc = subprocess.Popen(self.files.ssh(entry) + ["docker", "system", "dial-stdio"], stdin=theirs, stdout=theirs, stderr=errors, start_new_session=True)
            except OSError as exc:
                ours.close()
                raise PveError(500, "Der SSH-Client der Appliance fehlt – bitte die Appliance aktualisieren") from exc
            finally:
                theirs.close()
            return Pipe(ours, proc, errors)
        try:
            sock = socket.create_connection(address, timeout)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            if entry["kind"] == "tls":
                self.tls = self.tls or client_context(entry["cert"], entry["key"])
                sock = self.tls.wrap_socket(sock)
                got = pve.fingerprint_of(sock.getpeercert(binary_form=True))
                if got != entry["fingerprint"]:
                    sock.close()
                    raise pve.CertificateMismatch(entry["host"], entry["fingerprint"], got)
        except OSError as exc:
            raise PveError(502, "%s:%s nicht erreichbar (%s)" % (*address, exc)) from exc
        return Pipe(sock)

    def _take(self):
        with self.lock:
            while self.idle:
                conn = self.idle.pop()
                if conn.usable():
                    return conn
                conn.finish()
        return None

    def keep(self, conn, resp):
        """Returns a connection after its answer was read."""
        if resp.will_close or not resp.isclosed():
            return conn.finish()
        conn.since = time.monotonic()
        with self.lock:
            self.idle.append(conn)
            old = self.idle.pop(0) if len(self.idle) > 6 else None
        return old and old.finish()

    def close(self):
        with self.lock:
            idle, self.idle = self.idle, []
        for conn in idle:
            conn.finish()

    def negotiate(self):
        """The version of the API both sides know, as the first part of a path."""
        if self.prefix is None:
            info = self.call("GET", "/version", timeout=20) or {}
            newest, oldest = (tuple(int(n) for n in re.findall(r"\d+", str(info.get(k) or "1.41"))[:2]) for k in ("ApiVersion", "MinAPIVersion"))
            self.version = str(info.get("Version") or "")
            self.prefix = "/v%d.%d" % max(oldest, min(newest, API))
        return self.prefix

    # ---- requests
    def send(self, method, path, body=None, headers=None, timeout=60):
        """(connection, answer); the caller reads the answer and gives the connection to keep() or finishes it."""
        path = path if path == "/version" else self.negotiate() + path
        while True:
            conn = self._take()
            used = conn is not None
            conn = conn or self.open()
            try:
                conn.sock.settimeout(timeout)
                conn.request(method, path, body=body, headers=headers or {})
                resp = conn.getresponse()
            except (OSError, http.client.HTTPException) as exc:
                timed_out = isinstance(exc, TimeoutError)
                reason = "keine Antwort innerhalb von %d s" % timeout if timed_out else conn.reason(exc)
                conn.finish()
                if used and method == "GET" and not timed_out:
                    continue  # the host has closed the kept connection
                raise PveError(504 if used or timed_out else 502, "%s: %s" % (self.entry["name"], reason)) from exc
            if resp.status >= 400:
                raise self._refusal(conn, resp)
            return conn, resp

    def _refusal(self, conn, resp):
        try:
            raw = resp.read(1 << 20)
            self.keep(conn, resp)
            message = str(json.loads(raw).get("message") or "")
        except (OSError, http.client.HTTPException, ValueError, AttributeError):
            message = ""
        if "client version" in message:
            self.prefix = None  # the host was updated
        return PveError(resp.status, "Docker: %s" % (message or resp.reason))

    def call(self, method, path, body=None, headers=None, timeout=60, raw=False):
        """One request. Returns the JSON of the answer (or its bytes)."""
        data = None
        if body is not None:
            data = body if isinstance(body, bytes) else json.dumps(body).encode()
            headers = dict({"Content-Type": "application/x-tar" if data is body else "application/json"}, **(headers or {}))
        conn, resp = self.send(method, path, data, headers, timeout)
        try:
            answer = resp.read(MAX_ANSWER + 1)
            if len(answer) > MAX_ANSWER:
                raise PveError(502, "Die Antwort von %s ist zu groß" % self.entry["name"])
        except (OSError, http.client.HTTPException) as exc:
            conn.finish()
            raise PveError(504, "%s: Antwort abgebrochen (%s)" % (self.entry["name"], exc)) from exc
        except PveError:
            conn.finish()
            raise
        self.keep(conn, resp)
        try:
            return answer if raw else json.loads(answer) if answer.strip() else None
        except ValueError as exc:
            raise PveError(502, "%s hat keine gültige Antwort der Docker-API geliefert" % self.entry["name"]) from exc

    def lines(self, method, path, headers=None, timeout=600):
        """JSON objects of an answer that is sent while the host is working."""
        conn, resp = self.send(method, path, None, headers, timeout)
        try:
            for line in resp:
                if line.strip():
                    yield json.loads(line)
        except (OSError, http.client.HTTPException, ValueError) as exc:
            raise PveError(504, "%s: Antwort abgebrochen (%s)" % (self.entry["name"], exc)) from exc
        finally:
            conn.finish()

    def hijack(self, path, body, timeout=30):
        """Two-way stream of `exec`: (connection, bytes that have already arrived)."""
        path, conn, data = self.negotiate() + path, self.open(), json.dumps(body).encode()
        try:
            conn.sock.settimeout(timeout)
            conn.sock.sendall(("POST %s HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Length: %d\r\n\r\n"
                               % (path, len(data))).encode() + data)
            head = b""
            while b"\r\n\r\n" not in head:
                chunk = conn.sock.recv(4096)
                if not chunk or len(head) > 65536:
                    raise ConnectionError("Verbindung beendet")
                head += chunk
        except OSError as exc:
            reason = conn.reason(exc)
            conn.finish()
            raise PveError(502, "%s: %s" % (self.entry["name"], reason)) from exc
        head, _, rest = head.partition(b"\r\n\r\n")
        if head.split(b" ", 2)[1:2] not in ([b"101"], [b"200"]):
            conn.finish()
            raise PveError(409, "Docker: %s" % rest.decode("utf-8", "replace").strip()[:300])
        return conn, rest


def client_context(cert, key):
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    ctx.check_hostname, ctx.verify_mode = False, ssl.CERT_NONE  # trust is established by fingerprint pinning
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    with tempfile.NamedTemporaryFile("w", suffix=".pem") as fh:
        fh.write(cert.strip() + "\n" + key.strip() + "\n")
        fh.flush()
        try:
            ctx.load_cert_chain(fh.name)
        except (ssl.SSLError, OSError) as exc:
            raise ApiError(400, "Client-Zertifikat und Schlüssel passen nicht zusammen oder sind ungültig", {"cert": "ungültig"}) from exc
    return ctx


class SshFiles:
    """Key pair of the appliance and the files ssh needs, in a private temporary folder."""

    def __init__(self, plugin):
        self.plugin, self.dir, self.lock = plugin, None, threading.Lock()

    def key(self):
        """{private, public}; created when it is needed for the first time."""
        with self.plugin.vault.lock:
            data = self.plugin.vault.load()
            section = data.setdefault("docker", {})
            if "key" not in section:
                with tempfile.TemporaryDirectory() as folder:
                    path = os.path.join(folder, "key")
                    run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "c-cloud", "-f", path])
                    with open(path, encoding="ascii") as private, open(path + ".pub", encoding="ascii") as public:
                        section["key"] = {"private": private.read(), "public": public.read().strip()}
                self.plugin.vault.save(data)
            return section["key"]

    def _write(self, name, content):
        path = os.path.join(self.dir, name)
        with open(os.open(path + ".new", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w", encoding="ascii") as fh:
            fh.write(content)
        os.replace(path + ".new", path)
        return path

    def ssh(self, entry):
        # own shared connection for every host key: an open one must not vouch for another key
        alias = "docker-" + hashlib.sha256("|".join(str(entry[k]) for k in ("host", "port", "user", "hostkey")).encode()).hexdigest()[:20]
        with self.lock:
            if not self.dir or not os.path.isdir(self.dir):
                self.dir = tempfile.mkdtemp(prefix="docker-")
            key = os.path.join(self.dir, "key")
            if not os.path.exists(key):
                self._write("key", self.key()["private"])
            known = self._write(alias, "%s %s\n" % (alias, entry["hostkey"]))
        options = {"IdentitiesOnly": "yes", "BatchMode": "yes", "StrictHostKeyChecking": "yes", "UserKnownHostsFile": known, "GlobalKnownHostsFile": "/dev/null",
                   "HostKeyAlias": alias, "ConnectTimeout": 10, "ServerAliveInterval": 15, "ControlMaster": "auto", "ControlPersist": 60,
                   "ControlPath": os.path.join(self.dir, alias[-20:]), "LogLevel": "ERROR"}
        return ["ssh", "-T", "-F", "/dev/null", "-i", key, "-p", str(entry["port"]), "-l", entry["user"],
                *(x for k, v in options.items() for x in ("-o", "%s=%s" % (k, v))), "--", entry["host"]]


def run(cmd, timeout=20):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, check=False)
    except FileNotFoundError as exc:
        raise PveError(500, "Der SSH-Client der Appliance fehlt – bitte die Appliance aktualisieren") from exc
    except subprocess.TimeoutExpired as exc:
        raise PveError(504, "Keine Antwort innerhalb von %d s" % timeout) from exc


def ssh_fingerprint(hostkey):
    return "SHA256:" + base64.b64encode(hashlib.sha256(base64.b64decode(hostkey.split()[1])).digest()).decode().rstrip("=")


# ------------------------------------------------------------ WebSocket
def ws_accept(key):
    return base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()


def ws_frame(data, opcode=2):
    size = len(data)
    head = bytes([0x80 | opcode]) + (bytes([size]) if size < 126 else struct.pack("!BH", 126, size) if size < 65536 else struct.pack("!BQ", 127, size))
    return head + data


def ws_parse(buffer):
    """Takes one complete frame of a browser from the buffer: (opcode, data), None if there is none yet."""
    if len(buffer) < 2:
        return None
    size, start = buffer[1] & 127, 2
    if size > 125:
        length = 2 if size == 126 else 8
        if len(buffer) < 2 + length:
            return None
        size, start = int.from_bytes(buffer[2:2 + length], "big"), 2 + length
    if size > 1 << 20 or not buffer[1] & 128:
        raise ConnectionError("invalid frame")
    if len(buffer) < start + 4 + size:
        return None
    mask, data = buffer[start:start + 4], buffer[start + 4:start + 4 + size]
    opcode = buffer[0] & 15
    del buffer[:start + 4 + size]
    mask = (bytes(mask) * (size // 4 + 1))[:size]
    return opcode, (int.from_bytes(data, "big") ^ int.from_bytes(mask, "big")).to_bytes(size, "big")


def bridge(browser, docker, first, resize):
    """Connects the WebSocket of a terminal with the stream of `exec` until one of them ends."""
    buffer, waited = bytearray(), 0
    for sock in (browser, docker):
        sock.settimeout(30)
    if first:
        browser.sendall(ws_frame(first))
    while True:
        ready = [s for s in (browser, docker) if isinstance(s, ssl.SSLSocket) and s.pending()] or select.select([browser, docker], [], [], 30)[0]
        if not ready:
            waited += 1
            if waited > 240:  # two hours without a sign of life
                return
            browser.sendall(ws_frame(b"", 9))
        if docker in ready:
            data = docker.recv(65536)
            if not data:
                browser.sendall(ws_frame(struct.pack("!H", 1000), 8))
                return
            browser.sendall(ws_frame(data))
        if browser in ready:
            data = browser.recv(65536)
            if not data:
                return
            buffer += data
            frame = ws_parse(buffer)
            while frame:
                opcode, data = frame
                if opcode == 8:
                    return
                if opcode in (0, 2):
                    waited = 0
                    docker.sendall(data)
                elif opcode == 1:
                    resize(data)
                elif opcode == 9:
                    browser.sendall(ws_frame(data, 10))
                frame = ws_parse(buffer)


# ------------------------------------------------------------ containers
def plain_log(raw):
    """Text of `logs`: frames with a header of 8 bytes unless the container has a terminal."""
    out, pos = [], 0
    while pos + 8 <= len(raw) and raw[pos] in (0, 1, 2) and raw[pos + 1:pos + 4] == b"\0\0\0":
        size = int.from_bytes(raw[pos + 4:pos + 8], "big")
        out.append(raw[pos + 8:pos + 8 + size])
        pos += 8 + size
    return (b"".join(out) if out else raw).decode("utf-8", "replace")


def numbers(stats):
    """The counters of a container the user interface needs."""
    cpu, mem = stats.get("cpu_stats") or {}, stats.get("memory_stats") or {}
    detail, nets = mem.get("stats") or {}, (stats.get("networks") or {}).values()
    io_ = {"read": 0, "write": 0}
    for row in (stats.get("blkio_stats") or {}).get("io_service_bytes_recursive") or ():
        if row.get("op", "").lower() in io_:
            io_[row["op"].lower()] += row["value"]
    return dict(io_, cpu=(cpu.get("cpu_usage") or {}).get("total_usage"), system=cpu.get("system_cpu_usage"), cpus=cpu.get("online_cpus"),
                memory=max(0, mem.get("usage", 0) - (detail.get("inactive_file") or detail.get("total_inactive_file") or 0)), limit=mem.get("limit"),
                rx=sum(n["rx_bytes"] for n in nets), tx=sum(n["tx_bytes"] for n in nets), pids=(stats.get("pids_stats") or {}).get("current"))


def blueprint(old, image):
    """Body of `create` that builds the container again. `image`: configuration of its image, whose defaults are left
    out, so that a newer image brings its own."""
    config, host, cid = dict(old["Config"]), dict(old["HostConfig"]), old["Id"]
    for key in ("Cmd", "Entrypoint", "WorkingDir", "User", "StopSignal", "Healthcheck", "Shell"):
        if config.get(key) == image.get(key):
            config.pop(key, None)
    config["Env"] = [e for e in config.get("Env") or [] if e not in (image.get("Env") or [])]
    for key in ("Labels", "ExposedPorts", "Volumes"):
        default = image.get(key) or {}
        config[key] = {k: v for k, v in (config.get(key) or {}).items() if k not in default or default[k] != v}
    mode = host.get("NetworkMode") or "default"
    if config.get("Hostname") == cid[:12] or mode == "host" or mode.startswith("container:"):
        config.pop("Hostname", None)
    config.pop("MacAddress", None)

    # volumes without a name keep their content
    mounts = [dict(m) for m in host.get("Mounts") or []]
    names = {m["Destination"]: m for m in old.get("Mounts") or [] if m.get("Type") == "volume"}
    for mount in mounts:
        if mount.get("Type") == "volume" and not mount.get("Source") and mount.get("Target") in names:
            mount["Source"] = names[mount["Target"]]["Name"]
    known = {m.get("Target") for m in mounts} | {b.split(":")[1] for b in host.get("Binds") or [] if ":" in b}
    host["Mounts"] = mounts
    host["Binds"] = list(host.get("Binds") or []) + ["%s:%s%s" % (m["Name"], path, "" if m.get("RW", True) else ":ro") for path, m in names.items() if path not in known]
    for path in names:
        config["Volumes"].pop(path, None)

    nets = {}
    for name, net in ((old.get("NetworkSettings") or {}).get("Networks") or {}).items():
        if name in ("host", "none"):
            continue
        end = {k: net[k] for k in ("IPAMConfig", "Links", "DriverOpts", "GwPriority") if net.get(k)}
        aliases = [a for a in net.get("Aliases") or [] if a != cid[:12]]
        if aliases and name != "bridge":
            end["Aliases"] = aliases
        nets[name] = end
        if mode == net.get("NetworkID"):
            host["NetworkMode"] = name
    return dict(config, name=old["Name"].lstrip("/"), HostConfig=host, NetworkingConfig={"EndpointsConfig": nets})


class Job:
    """Work that takes longer than a request: pulling images, building a container again, deploying a stack."""

    def __init__(self, title, work):
        self.id, self.title, self.started = secrets.token_hex(8), title, time.monotonic()
        self.state, self.step, self.progress, self.error, self.result, self.log = "running", "", None, None, None, []
        threading.Thread(target=self._run, args=(work,), daemon=True).start()

    def _run(self, work):
        try:
            self.result = work(self)
            self.state = "success"
        except (ApiError, PveError) as exc:
            self.error, self.state = exc.message, "error"
        except Exception as exc:  # noqa: BLE001
            log.exception("docker: %s", self.title)
            self.error, self.state = "Interner Fehler: %s" % exc, "error"

    def say(self, step, progress=None):
        self.step, self.progress = step, progress
        self.log.append(step)

    def public(self):
        return {k: getattr(self, k) for k in ("id", "title", "state", "step", "progress", "error", "result")} | {"log": "\n".join(self.log[-2000:])}


# ------------------------------------------------------------ plugin
class Plugin(Registry):
    id, title = "docker", "Der Docker-Host"
    shown = ("name", "host", "port", "fingerprint", "version", "kind", "user", "hostkey")
    routes = [
        ("GET", "/cloud/docker()", "handle"), ("POST", "/cloud/docker()", "handle"), ("PUT", ONE, "handle"), ("DELETE", ONE, "handle"),
        ("POST", "/cloud/docker/probe", "probe"),
        *((method, ONE + "/api/(.+)", "passed") for method in ("GET", "POST", "DELETE")),
        ("GET", ONE + "/stats", "stats"), ("GET", ONE + "/logs/" + CID, "logs"), ("GET", ONE + "/console/" + CID, "console"),
        ("POST", ONE + "/pull", "pull"), ("POST", ONE + "/containers", "create"), ("GET", ONE + "/blueprint/" + CID, "read_blueprint"), ("POST", ONE + "/recreate/" + CID, "recreate"),
        ("GET", ONE + "/updates", "updates"), ("POST", ONE + "/update", "update"),
        ("GET", ONE + "/jobs/([0-9a-f]+)", "job"), ("GET", ONE + "/registries", "registries"), ("PUT", ONE + "/registries", "registries"),
        ("GET", ONE + "/stacks", "stacks"), ("GET", ONE + "/stacks/" + STACK, "read_stack"), ("POST", ONE + "/stacks/" + STACK + "/(deploy|remove|start|stop|restart)", "write_stack"),
    ]

    def __init__(self, app):
        super().__init__(app)
        self.files = SshFiles(self)
        self.hosts, self.jobs = {}, {}

    # ---- registered hosts
    def host(self, m, req, user, write=False):
        """The host of a request, after checking the privileges of the user."""
        req.need(user, *(("Sys.Modify",) if write else ("Sys.Audit", "Sys.Modify")))
        return self._host(self.entry(m.group(1)))

    def _host(self, entry):
        with self._lock:
            host = self.hosts.get(entry["id"])
            if host is None:
                host = self.hosts[entry["id"]] = Host(entry, self.files)
            return host

    def forget(self, key):
        with self._lock:
            host = self.hosts.pop(key, None)
        if host:
            host.close()

    def known(self, entry):
        """Networks and addresses of the containers for the plugin "netmap"; networks inside of the host are a `scope` of their own."""
        host, own, link = self._host(entry), "docker:" + entry["id"], "#/docker/" + entry["id"]
        nets, networks = host.call("GET", "/networks") or [], []
        scope = {n["Name"]: None if n.get("Driver") in ("macvlan", "ipvlan") else own for n in nets}
        hosts = [{"ip": entry["host"], "name": entry["name"], "kind": "node", "detail": "Docker-Host", "href": link}]
        for net in nets:
            networks += [{"cidr": c["Subnet"], "gateway": str(c.get("Gateway") or "").split("/")[0] or None, "name": net["Name"], "where": "Docker · " + entry["name"], "scope": scope[net["Name"]]}
                         for c in (net.get("IPAM") or {}).get("Config") or () if c.get("Subnet")]
        for c in host.call("GET", "/containers/json?all=1") or []:
            name, running = c["Names"][0].lstrip("/") if c.get("Names") else c["Id"][:12], c.get("State") == "running"
            for label, end in () if "c-cloud.helper" in (c.get("Labels") or {}) else ((c.get("NetworkSettings") or {}).get("Networks") or {}).items():
                for ip in {end.get("IPAddress") or (end.get("IPAMConfig") or {}).get("IPv4Address"), end.get("GlobalIPv6Address")} - {None, ""}:
                    hosts.append({"ip": ip, "name": name, "kind": "docker", "detail": "Docker · %s%s" % (label, "" if running else " · gestoppt"), "running": running, "mac": end.get("MacAddress") or None,
                                  "scope": scope.get(label, own), "href": "%s/container/%s" % (link, q(name))})
        return networks, hosts

    def probe(self, req, user, _m, body, _q):
        """Host key of an SSH server and the command that gives the appliance access."""
        req.need(user, "Sys.Modify")
        address = self.address(dict(body, port=body.get("port") or 22), {}, pinned=False)
        out = run(["ssh-keyscan", "-T", "8", "-p", str(address["port"]), "--", address["host"]]).stdout
        keys = [line.split(None, 1)[1].strip() for line in out.splitlines() if line and not line.startswith("#") and len(line.split()) == 3]
        if not keys:
            raise PveError(502, "Unter %s:%d antwortet kein SSH-Server" % (address["host"], address["port"]))
        hostkey = min(keys, key=lambda k: (not k.startswith("ssh-ed25519"), not k.startswith("ecdsa"), k))
        line = 'restrict,command="docker system dial-stdio" ' + self.files.key()["public"]
        return {"hostkey": hostkey, "fingerprint": ssh_fingerprint(hostkey), "authorized": line,
                "command": "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '%s' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys" % line}

    def save(self, key, body, actor):
        old = self.entry(key) if key else {}
        kind = body.get("kind") or old.get("kind")
        if kind not in PORTS:
            raise ApiError(400, "Ungültige Art der Verbindung")
        entry = dict(self.address(dict(body, port=body.get("port") or old.get("port") or PORTS[kind]), old, pinned=kind == "tls"), kind=kind)
        if kind == "ssh":
            entry["user"] = str(body.get("user") or old.get("user") or "root").strip()
            entry["hostkey"] = str(body.get("hostkey") or old.get("hostkey") or "").strip()
            if not re.fullmatch(r"[A-Za-z_][\w.-]{0,63}", entry["user"]):
                raise ApiError(400, "Ungültiger Benutzername", {"user": "ungültig"})
            if not re.fullmatch(r"[a-z0-9@.-]{3,60} [A-Za-z0-9+/]{40,2000}={0,2}", entry["hostkey"]):
                raise ApiError(400, "Der Host-Schlüssel fehlt")
            entry["fingerprint"] = ssh_fingerprint(entry["hostkey"])
        elif kind == "tls":
            for field in ("cert", "key"):
                entry[field] = str(body.get(field) or old.get(field) or "").strip()
            client_context(entry["cert"], entry["key"])
        host = Host(entry, self.files)
        try:
            host.negotiate()
            entry["version"] = host.version
        finally:
            host.close()
        saved = self.store(key, entry, actor)
        self.forget(saved["id"])
        return saved

    @staticmethod
    def spare_own(host, *containers):
        """Refuses to stop or replace the container of the appliance."""
        for cid in containers if OWN else ():
            try:
                found = host.call("GET", "/containers/%s/json" % cid)["Id"]
            except PveError:
                continue
            if found == OWN:
                raise ApiError(409, "In diesem Container läuft die Appliance selbst. Bitte auf dem Docker-Host verwalten (Aktualisierung mit deploy.sh).")

    # ---- requests that are passed on
    def passed(self, req, user, m, body, query):
        host, path = self.host(m, req, user, write=req.method != "GET"), urllib.parse.unquote(m.group(2))
        if not PASSED[req.method].fullmatch(path) or ".." in path:
            raise ApiError(404, "Unbekannte Anfrage")
        full = req.priv(user, "Sys.Modify")
        if SECRET.fullmatch(path) and not full:
            raise ApiError(403, "Keine Berechtigung")
        parts = path.split("/")
        if parts[0] == "containers" and (req.method == "DELETE" or parts[-1] in ("stop", "kill", "pause", "rename")):
            self.spare_own(host, parts[1])
        headers = {}
        if path.startswith("distribution/"):
            headers = self.auth_header(host.entry, path[len("distribution/"):-len("/json")])
        timeout = 330 if path.endswith(("stop", "restart", "prune", "df")) or req.method == "DELETE" else 60
        answer = host.call(req.method, "/" + path + ("?" + query if query else ""), body if req.method == "POST" and body else None, headers, timeout)
        if req.method != "GET":
            self.log(m, "%s %s" % (req.method, path), user)
        elif not full:
            for part in (answer if isinstance(answer, dict) else {},):
                config = part.get("Config")
                if isinstance(config, dict) and config.get("Env"):
                    config["Env"] = [e.partition("=")[0] + "=•••" for e in config["Env"]]
        return {} if answer is None else answer

    def stats(self, req, user, m, _body, query):
        """Counters of running containers; the browser calculates rates from two answers."""
        host = self.host(m, req, user)
        ids = [i for i in dict(urllib.parse.parse_qsl(query)).get("ids", "").split(",") if re.fullmatch(CID, i)][:200]

        def one(cid):
            try:
                return cid, numbers(host.call("GET", "/containers/%s/stats?stream=false&one-shot=true" % cid, timeout=15))
            except (PveError, KeyError, TypeError):
                return cid, None
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            return {"time": time.time(), "containers": {cid: row for cid, row in pool.map(one, ids) if row}}

    def logs(self, req, user, m, _body, query):
        host, args = self.host(m, req, user, write=True), dict(urllib.parse.parse_qsl(query))
        since = args.get("since", "")
        params = {"stdout": 1, "stderr": 1, "timestamps": 1, "tail": min(20000, int(args.get("tail") or 500))}
        if re.fullmatch(r"\d+(\.\d+)?", since):
            params["since"] = since
        return {"text": plain_log(host.call("GET", "/containers/%s/logs?%s" % (m.group(2), urllib.parse.urlencode(params)), raw=True))}

    def console(self, req, user, m, _body, query):
        """WebSocket with a shell in the container."""
        key = req.headers.get("Sec-WebSocket-Key") or ""
        if not req.same_origin() or req.headers.get("Upgrade", "").lower() != "websocket" or not key:
            raise ApiError(400, "Ungültige Anfrage")
        host, args = self.host(m, req, user, write=True), dict(urllib.parse.parse_qsl(query))
        body = {"AttachStdin": True, "AttachStdout": True, "AttachStderr": True, "Tty": True, "Env": ["TERM=xterm-256color"],
                "Cmd": ["/bin/sh", "-c", args["cmd"][:1000]] if args.get("cmd") else SHELL, "User": args.get("user", "")[:64]}
        req.close_connection = True
        browser, conn = req.connection, None
        browser.sendall(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n" % ws_accept(key)).encode())
        try:
            eid = host.call("POST", "/containers/%s/exec" % m.group(2), body)["Id"]
            conn, first = host.hijack("/exec/%s/start" % eid, {"Detach": False, "Tty": True})
            self.log(m, "console in container " + m.group(2), user)

            def resize(data):
                with contextlib.suppress(PveError, ValueError, KeyError, TypeError):
                    cols, rows = (min(1000, max(1, int(n))) for n in json.loads(data)["resize"])
                    host.call("POST", "/exec/%s/resize?h=%d&w=%d" % (eid, rows, cols))
            try:
                bridge(browser, conn.sock, first, resize)
            finally:  # Docker leaves the shell running when the browser goes away: Ctrl+C and Ctrl+D end it
                for key in (b"\x03", b"\x04"):
                    conn.sock.sendall(key)
                    time.sleep(0.3)
        except PveError as exc:
            browser.sendall(ws_frame(json.dumps({"error": exc.message}).encode(), 1) + ws_frame(struct.pack("!H", 1000), 8))
        except OSError:
            pass
        finally:
            if conn:
                conn.finish()

    # ---- jobs
    def start(self, title, work):
        with self._lock:
            for old in [j for j in self.jobs.values() if j.state != "running" and time.monotonic() - j.started > 3600]:
                del self.jobs[old.id]
            if sum(j.state == "running" for j in self.jobs.values()) >= 20:
                raise ApiError(429, "Es laufen bereits zu viele Aufgaben")
            job = Job(title, work)
            self.jobs[job.id] = job
        return job.public()

    def busy(self):
        running = next((j for j in list(self.jobs.values()) if j.state == "running"), None)
        return running and "Docker: „%s“ läuft noch – bitte erst abwarten" % running.title

    def job(self, req, user, m, _body, _q):
        req.need(user, "Sys.Modify")
        job = self.jobs.get(m.group(2))
        if job is None:
            raise ApiError(404, "Diese Aufgabe gibt es nicht mehr")
        return job.public()

    # ---- images
    @staticmethod
    def registry_of(image):
        first = image.split("/")[0]
        return first.lower() if "/" in image and re.search(r"[.:]|^localhost$", first) else "docker.io"

    @staticmethod
    def tagged(image):
        return image if re.search(r":[\w.-]+$|@sha256:[0-9a-f]+$", image) else image + ":latest"

    @staticmethod
    def fixed(image):
        """Whether the name of an image stands for one version only."""
        return "@" in image or bool(IMAGE_ID.fullmatch(image))

    def auth_header(self, entry, image):
        """Login for the registry of an image, if one is stored."""
        entry = self.entry(entry["id"])
        for row in entry.get("registries") or ():
            if row["server"] == self.registry_of(image):
                login = {"username": row["user"], "password": row["password"], "serveraddress": "https://index.docker.io/v1/" if row["server"] == "docker.io" else row["server"]}
                return {"X-Registry-Auth": base64.urlsafe_b64encode(json.dumps(login).encode()).decode()}
        return {}

    def registries(self, req, user, m, body, _q):
        entry = self.host(m, req, user, write=True).entry
        stored = {r["server"]: r for r in self.entry(entry["id"]).get("registries") or ()}
        if req.method == "PUT":
            rows = []
            for row in (body.get("registries") or [])[:30]:
                server, name = re.sub("^https?://|/.*$", "", str(row.get("server") or "").strip().lower()), str(row.get("user") or "").strip()
                server = "docker.io" if server in ("", "hub.docker.com", "index.docker.io", "registry-1.docker.io") else server
                password = str(row.get("password") or "") or stored.get(server, {}).get("password", "")
                if not re.fullmatch(r"[a-z0-9.-]{1,253}(:\d+)?", server) or not name or not password or server in [r["server"] for r in rows]:
                    raise ApiError(400, "Bitte Registry, Benutzername und Passwort angeben (jede Registry nur einmal)")
                rows.append({"server": server, "user": name, "password": password})
            self._update(entry["id"], lambda _all, e: e and e.update(registries=rows))
            self.log(m, "registries changed", user)
            stored = {r["server"]: r for r in rows}
        return [{"server": r["server"], "user": r["user"]} for r in stored.values()]

    def fetch(self, job, host, image):
        """Pulls an image and reports the progress."""
        image = str(image or "").strip()
        if not re.fullmatch(OBJECT, image):
            raise ApiError(400, "Ungültiger Name des Images", {"image": "ungültig"})
        image, layers = self.tagged(image), {}
        job.say("Image %s laden" % image, 0)
        for row in host.lines("POST", "/images/create?fromImage=" + q(image), self.auth_header(host.entry, image)):
            if row.get("error"):
                raise PveError(409, "Docker: %s" % row["error"])
            detail = row.get("progressDetail") or {}
            if detail.get("total") and row.get("id"):
                part = 0.5 if row.get("status") == "Extracting" else 0
                layers[row["id"]] = (part + 0.5 * detail.get("current", 0) / detail["total"], detail["total"])
            if row.get("status") == "Pull complete" and row.get("id") in layers:
                layers[row["id"]] = (1, layers[row["id"]][1])
            if layers:
                job.progress = sum(done * size for done, size in layers.values()) / sum(size for _done, size in layers.values())
            elif row.get("status", "").startswith("Status:"):
                job.log.append(row["status"][8:])
        job.progress = None
        host.digests.pop(image, None)
        return image

    def pull(self, req, user, m, body, _q):
        host = self.host(m, req, user, write=True)
        self.log(m, "pull %s" % body.get("image"), user)
        return self.start("Image laden", lambda job: self.fetch(job, host, body.get("image")))

    # ---- containers
    @staticmethod
    def _image(host, image):
        """Image on the host, None if there is none with this name."""
        try:
            return host.call("GET", "/images/%s/json" % image)
        except PveError as exc:
            if exc.status != 404:
                raise
            return None

    @staticmethod
    def build(host, body):
        """Creates a container with all of its networks; returns its id."""
        body = dict(body)
        name, nets = body.pop("name", ""), dict((body.get("NetworkingConfig") or {}).get("EndpointsConfig") or {})
        mode = (body.get("HostConfig") or {}).get("NetworkMode") or "default"
        first = mode if mode in nets else "bridge" if mode == "default" else None
        body["NetworkingConfig"] = {"EndpointsConfig": {first: nets.pop(first)}} if first in nets else {}
        cid = host.call("POST", "/containers/create" + ("?name=" + q(name) if name else ""), body, timeout=120)["Id"]
        if mode in ("host", "none") or mode.startswith("container:"):
            nets = {}
        try:
            for net, end in nets.items():
                host.call("POST", "/networks/%s/connect" % q(net), {"Container": cid, "EndpointConfig": end})
        except PveError:
            host.call("DELETE", "/containers/%s?force=1" % cid)
            raise
        return cid

    @staticmethod
    def _body(value):
        """Body of `create` from the user interface."""
        if not isinstance(value, dict) or not isinstance(value.get("HostConfig", {}), dict) or not re.fullmatch(OBJECT, str(value.get("Image") or "")):
            raise ApiError(400, "Ungültige Angaben zum Container")
        if value.get("name") and not re.fullmatch(CID, str(value["name"])):
            raise ApiError(400, "Ungültiger Name", {"name": "Buchstaben, Ziffern, _ . -"})
        return value

    def create(self, req, user, m, body, _q):
        host, config = self.host(m, req, user, write=True), self._body(body.get("container"))

        def work(job):
            if truthy(body.get("pull")) or not self._image(host, config["Image"]):
                self.fetch(job, host, config["Image"])
            job.say("Container anlegen")
            cid = self.build(host, config)
            job.say("Container starten")
            try:
                host.call("POST", "/containers/%s/start" % cid)
            except PveError:
                host.call("DELETE", "/containers/%s?force=1&v=1" % cid)
                raise
            return {"id": cid}
        self.log(m, "create container %s (%s)" % (config.get("name"), config["Image"]), user)
        return self.start("Container erstellen", work)

    @staticmethod
    def _blueprint(host, cid):
        old = host.call("GET", "/containers/%s/json" % cid)
        try:
            image = host.call("GET", "/images/%s/json" % old["Image"]).get("Config") or {}
        except PveError:
            image = {}
        return old, blueprint(old, image)

    def read_blueprint(self, req, user, m, _body, _q):
        return self._blueprint(self.host(m, req, user, write=True), m.group(2))[1]

    @staticmethod
    def _watch(job, host, cid):
        """Waits whether a container keeps running: a new version may give up at once, for example because of its old data."""
        end = time.monotonic() + SETTLE
        while True:
            row = host.call("GET", "/containers/%s/json" % cid)
            state = row["State"]
            if state.get("Restarting") or row.get("RestartCount") or not state["Running"] and state["ExitCode"]:
                job.log += plain_log(host.call("GET", "/containers/%s/logs?stdout=1&stderr=1&tail=50" % cid, raw=True)).splitlines()
                raise PveError(409, "Der neue Container hat sich gleich nach dem Start beendet" + (" (Code %s)" % state["ExitCode"] if state["ExitCode"] else ""))
            if not state["Running"] or time.monotonic() >= end:
                return
            time.sleep(min(0.5, SETTLE))

    def _replace(self, job, host, cid, wanted=None, network=None, running=None):
        """Builds a container again, with the version of its image the host has now or as `wanted`; the old one comes back
        if that fails. Containers that use its network follow. Returns {old id: new id}."""
        with host.changing:
            old, config = self._blueprint(host, cid)
            config, name, cid = dict(wanted or config), old["Name"].lstrip("/"), old["Id"]
            running = old["State"]["Running"] if running is None else running
            if network:
                config["HostConfig"] = dict(config["HostConfig"], NetworkMode=network)
            if COMPOSE_IMAGE in (config.get("Labels") or {}):  # otherwise the next `docker compose up` would build it again
                config["Labels"] = dict(config["Labels"], **{COMPOSE_IMAGE: (self._image(host, config["Image"]) or old)["Id"]})
            guests = [c for c in host.call("GET", "/containers/json?all=1") if (c.get("HostConfig") or {}).get("NetworkMode") in ("container:" + cid, "container:" + name)]
            self.spare_own(host, cid, *(c["Id"] for c in guests))
            using = [c["Names"][0].lstrip("/") for c in guests if c["State"] == "running"]
            if using and not running:
                raise ApiError(409, "%s ist gestoppt, aber %s läuft noch in seinem Netzwerk. Bitte zuerst %s starten." % (name, ", ".join(using), name))
            spare, new = "%s-alt-%s" % (name[:100], secrets.token_hex(3)), None
            job.say("%s: Container neu anlegen" % name)
            host.call("POST", "/containers/%s/rename?name=%s" % (cid, q(spare)))
            try:
                new = self.build(host, config)
                if running:
                    job.say("%s: alten Container stoppen" % name)
                    host.call("POST", "/containers/%s/stop" % cid, timeout=330)
                    job.say("%s: neuen Container starten" % name)
                    host.call("POST", "/containers/%s/start" % new)
                    if not wanted and not network and not old["State"].get("Restarting") and not old["HostConfig"].get("AutoRemove"):
                        self._watch(job, host, new)
            except PveError as exc:
                if network and new:  # the network of the old one is gone, it could not start any more
                    host.call("DELETE", "/containers/%s?force=1" % cid)
                    raise
                job.say("%s: fehlgeschlagen – alter Container wird wiederhergestellt" % name)
                try:
                    if new:
                        host.call("DELETE", "/containers/%s?force=1" % new)
                    host.call("POST", "/containers/%s/rename?name=%s" % (cid, q(name)))
                    if running:
                        host.call("POST", "/containers/%s/start" % cid)
                        for c in guests:
                            if c["State"] == "running":  # its network is a new one
                                host.call("POST", "/containers/%s/restart" % c["Id"], timeout=330)
                except PveError as second:
                    raise PveError(exc.status, "%s. Auch der alte Container ließ sich nicht wiederherstellen: %s" % (exc.message.rstrip("."), second.message)) from second
                raise PveError(exc.status, "%s. Der alte Container %s." % (exc.message.rstrip("."), "läuft wieder" if running else "ist unverändert")) from exc
            try:
                host.call("DELETE", "/containers/%s?force=1" % cid)
            except PveError as exc:
                if exc.status != 404:  # started with --rm: it is already gone
                    raise
            moved, failed = {cid: new}, []
            for c in guests:
                try:
                    moved.update(self._replace(job, host, c["Id"], network="container:" + new, running=c["State"] == "running"))
                except PveError as exc:
                    failed.append("%s: %s" % (c["Names"][0].lstrip("/"), exc.message))
            if failed:
                raise PveError(409, "%s wurde ersetzt, aber Container in seinem Netzwerk laufen nicht mehr. %s" % (name, " · ".join(failed)))
            return moved

    def recreate(self, req, user, m, body, _q):
        """Replaces a container by one with a newer image or other settings."""
        host = self.host(m, req, user, write=True)
        wanted, pull = self._body(body["container"]) if body.get("container") else None, truthy(body.get("pull"))
        self.spare_own(host, m.group(2))

        def work(job):
            old = host.call("GET", "/containers/%s/json" % m.group(2))
            image = (wanted or old["Config"])["Image"]
            if pull or not self._image(host, image):
                self.fetch(job, host, image)
                if pull and not wanted and self._image(host, image)["Id"] == old["Image"]:
                    job.say("Das Image ist bereits aktuell")
                    return {"id": old["Id"], "unchanged": True}
            return {"id": self._replace(job, host, old["Id"], wanted)[old["Id"]]}
        self.log(m, "recreate container " + m.group(2), user)
        return self.start("Container neu erstellen", work)

    # ---- updates
    def _newest(self, host, image, fresh):
        """Digest of an image in its registry, None if that does not tell. The answer is kept for a while, because
        registries limit the number of requests."""
        asked, digest = host.digests.get(image, (float("-inf"), None))
        if fresh or time.monotonic() - asked > (KEPT if digest else KEPT / 24):
            try:
                digest = host.call("GET", "/distribution/%s/json" % image, headers=self.auth_header(host.entry, image))["Descriptor"]["digest"]
            except PveError:
                digest = None
            host.digests[image] = time.monotonic(), digest
        return digest

    def updates(self, req, user, m, _body, query):
        """Containers with a newer version of their image, either in the registry or already on the host. names: images of
        containers for which Docker only lists the id, because the name belongs to a newer version."""
        host, fresh = self.host(m, req, user), truthy(dict(urllib.parse.parse_qsl(query)).get("fresh"))
        digests = {i["Id"]: {d.rpartition("@")[2] for d in i.get("RepoDigests") or ()} for i in host.call("GET", "/images/json")}
        outdated, groups, names = [], {}, {}
        for c in host.call("GET", "/containers/json?all=1"):
            if c["Id"] == OWN or "c-cloud.helper" in (c.get("Labels") or {}):
                continue
            image = c["Image"]
            if IMAGE_ID.fullmatch(image):
                with contextlib.suppress(PveError):  # the container may be gone
                    image = names[c["Id"]] = host.call("GET", "/containers/%s/json" % c["Id"])["Config"]["Image"]
                    if not self.fixed(image) and (self._image(host, image) or {"Id": c["ImageID"]})["Id"] != c["ImageID"]:
                        outdated.append(c["Id"])
                        continue
            if not self.fixed(image) and digests.get(c["ImageID"]):  # without a digest it was built on the host
                groups.setdefault((self.tagged(image), c["ImageID"]), []).append(c["Id"])
        asked = sorted({image for image, _id in groups})
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            newest = dict(zip(asked, pool.map(lambda image: self._newest(host, image, fresh), asked)))
        for (image, number), ids in groups.items():
            if newest[image] and newest[image] not in digests[number]:
                outdated += ids
        return {"outdated": outdated, "failed": [n for n in asked if not newest[n]], "names": names}

    def _renew(self, job, host, old, loaded):
        """Loads the newest version of the image of a container."""
        image = old["Config"]["Image"]
        if self.fixed(image):
            raise ApiError(409, "Das Image ist auf eine bestimmte Version festgelegt (%s). Eine andere wählst du mit „Bearbeiten“." % image)
        found = self._image(host, image)
        newer = found and found["Id"] != old["Image"]
        if found and not found.get("RepoDigests"):
            if not newer:
                raise ApiError(409, "Das Image %s wurde auf dem Host gebaut und stammt aus keiner Registry" % image)
        elif image not in loaded:
            try:
                self.fetch(job, host, image)
            except PveError as exc:
                if not newer:
                    raise
                job.say("%s – verwendet wird die neuere Version, die schon auf dem Host liegt" % exc.message)
            loaded.add(image)

    @staticmethod
    def _needs(container):
        """{service: condition} a container of a stack waits for before it starts; docker compose keeps that in a label."""
        text = (container["Config"].get("Labels") or {}).get(DEPENDS) or ""
        return dict(row.split(":")[:2] for row in text.split(",") if ":" in row)

    def _ordered(self, containers):
        """Containers of a stack, each after those it depends on."""
        todo, out = list(containers), []
        while todo:
            waiting = {(c["Config"].get("Labels") or {}).get(SERVICE) for c in todo}
            free = [c for c in todo if not waiting.intersection(self._needs(c))] or todo
            out += free
            todo = [c for c in todo if c not in free]
        return out

    def _await(self, job, host, old):
        """Waits like `docker compose up` for the containers this one depends on: until they are healthy or, for those that
        only prepare something, until they have done so. Raises if that fails; the container then stays as it is."""
        for service, condition in self._needs(old).items():
            if condition not in ("service_healthy", "service_completed_successfully"):
                continue
            labels = ["%s=%s" % (PROJECT, old["Config"]["Labels"].get(PROJECT)), "%s=%s" % (SERVICE, service)]
            for c in host.call("GET", "/containers/json?all=1&filters=" + q(json.dumps({"label": labels}))):
                name, end, told, started = c["Names"][0].lstrip("/"), time.monotonic() + PATIENCE, False, False
                while True:
                    found = host.call("GET", "/containers/%s/json" % c["Id"])
                    state = found["State"]
                    if condition == "service_healthy":
                        health = (state.get("Health") or {}).get("Status") if state["Running"] else None
                        if health == "unhealthy":
                            raise PveError(409, "%s ist nicht gesund" % name)
                        if health != "starting":
                            break
                    elif not state["Running"]:
                        if state["Status"] != "created" and not state["ExitCode"]:
                            break
                        if started:
                            job.log += plain_log(host.call("GET", "/containers/%s/logs?stdout=1&stderr=1&tail=50" % c["Id"], raw=True)).splitlines()
                            raise PveError(409, "%s ist fehlgeschlagen (Code %s)" % (name, state["ExitCode"]))
                        self._await(job, host, found)
                        host.call("POST", "/containers/%s/start" % c["Id"])
                        started = True
                    if time.monotonic() > end:
                        raise PveError(409, "%s ist nach %d Minuten noch nicht bereit" % (name, PATIENCE // 60))
                    if not told:
                        job.say("%s: warten auf %s" % (old["Name"].lstrip("/"), name))
                        told = True
                    time.sleep(min(0.7, SETTLE))

    def update(self, req, user, m, body, _q):
        """Brings containers to the newest version of their images; nothing happens to those that already have it. Containers
        of the same stack belong together: none is replaced before all their images are loaded, and each follows those it
        depends on. Of several containers those that cannot have a newer version are skipped."""
        host, wanted = self.host(m, req, user, write=True), body.get("containers")
        if not isinstance(wanted, list) or not 0 < len(wanted) <= 500 or not all(re.fullmatch(CID, str(c)) for c in wanted):
            raise ApiError(400, "Ungültige Angaben zum Container")

        def work(job):
            done, failed, lost, moved, loaded, groups = {"updated": [], "unchanged": [], "skipped": []}, [], 0, {}, set(), {}
            for ref in wanted:
                try:
                    found = host.call("GET", "/containers/%s/json" % ref)
                    groups.setdefault((found["Config"].get("Labels") or {}).get(PROJECT) or found["Id"], {})[found["Id"]] = found
                except PveError as exc:
                    failed.append("%s: %s" % (ref, exc.message))
                    lost += 1
            for stack, group in groups.items():
                rows = []
                try:
                    for old in self._ordered(group.values()):
                        name = old["Name"].lstrip("/")
                        try:
                            self.spare_own(host, old["Id"])
                            self._renew(job, host, old, loaded)
                            rows.append(old)
                        except ApiError as exc:
                            if len(wanted) == 1:
                                raise
                            job.say("%s: übersprungen – %s" % (name, exc.message))
                            done["skipped"].append(name)
                except (ApiError, PveError) as exc:
                    failed.append("%s: %s" % (name, exc.message) if len(group) == 1 else "%s: %s – am Stack %s wurde nichts geändert" % (name, exc.message.rstrip("."), stack))
                    lost += len(group)
                    continue
                for before in rows:
                    name, cid = before["Name"].lstrip("/"), before["Id"]
                    try:
                        while cid in moved:  # it uses the network of a container that was replaced
                            cid = moved[cid]
                        old = host.call("GET", "/containers/%s/json" % cid)
                        if self._image(host, old["Config"]["Image"])["Id"] != old["Image"]:
                            if old["State"]["Running"]:
                                self._await(job, host, old)
                            moved.update(self._replace(job, host, cid))
                        elif old["Image"] == before["Image"]:
                            job.say("%s: Das Image ist aktuell" % name)
                            done["unchanged"].append(name)
                            continue
                        done["updated"].append(name)
                    except (ApiError, PveError) as exc:
                        failed.append("%s: %s" % (name, exc.message))
                        lost += 1
            if failed:
                good = len(done["updated"]) + len(done["unchanged"])
                raise PveError(409, failed[0] if len(failed) == 1 and not good else "%d von %d Containern sind aktuell. %s" % (good, good + lost, " · ".join(failed)))
            return done
        self.log(m, "update containers " + ", ".join(wanted), user)
        return self.start("Container aktualisieren", work)

    # ---- stacks
    @contextlib.contextmanager
    def helper(self, host, folders, cmd, create=False, job=None, docker=False):
        """A container that sees folders of the host; it is only created, not started. create: also folders that do not exist yet."""
        image = HELPER
        if not self._image(host, HELPER):
            images = [] if docker else host.call("GET", "/images/json")
            if images:  # any image will do to read files
                image = images[0]["Id"]
            elif job:
                self.fetch(job, host, HELPER)
            else:
                raise ApiError(409, "Auf dem Host ist noch kein Image vorhanden")
        binds = {"Binds": ["%s:%s" % (f, f) for f in folders if create] + ["%s:%s" % (SOCKET, SOCKET)] * docker,
                 "Mounts": [{"Type": "bind", "Source": f, "Target": f} for f in folders if not create]}
        cid = host.call("POST", "/containers/create", {"Image": image, "Cmd": cmd, "WorkingDir": folders[0], "Labels": {"c-cloud.helper": "1"},
                                                          "HostConfig": dict(binds, NetworkMode="bridge", SecurityOpt=["label=disable"])})["Id"]
        try:
            yield cid
        finally:
            with contextlib.suppress(PveError):
                host.call("DELETE", "/containers/%s?force=1&v=1" % cid)

    @staticmethod
    def read_file(host, cid, path):
        """(tar header, text) of a file, None if it does not exist."""
        try:
            raw = host.call("GET", "/containers/%s/archive?path=%s" % (cid, q(path)), raw=True)
        except PveError as exc:
            if exc.status == 404:
                return None
            raise
        with tarfile.open(fileobj=io.BytesIO(raw)) as tar:
            info = tar.next()
            if info is None or not info.isfile() or info.size > MAX_FILE:
                raise ApiError(409, "%s ist keine Textdatei oder zu groß" % path)
            try:
                return info, tar.extractfile(info).read().decode("utf-8")
            except UnicodeDecodeError as exc:
                raise ApiError(409, "%s ist keine Textdatei" % path) from exc

    @staticmethod
    def write_files(host, cid, files):
        """files: [(path, text, old tar header or None, mode)]"""
        for folder in {os.path.dirname(f[0]) for f in files}:
            out = io.BytesIO()
            with tarfile.open(fileobj=out, mode="w") as tar:
                for path, content, old, mode in files:
                    if os.path.dirname(path) == folder:
                        info, data = tarfile.TarInfo(os.path.basename(path)), content.encode()
                        info.size, info.mtime, info.mode = len(data), now(), old.mode if old else mode
                        if old:
                            info.uid, info.gid = old.uid, old.gid
                        tar.addfile(info, io.BytesIO(data))
            host.call("PUT", "/containers/%s/archive?path=%s" % (cid, q(folder)), out.getvalue())

    def _stacks(self, host):
        """{name: stack} from the labels of the containers and from the stacks that were created here."""
        out = {name: dict(s, name=name, containers=[], own=True) for name, s in (self.entry(host.entry["id"]).get("stacks") or {}).items()}
        for c in host.call("GET", "/containers/json?all=1&filters=" + q(json.dumps({"label": [PROJECT]}))):
            labels = c["Labels"]
            files = [f for f in labels.get(PROJECT + ".config_files", "").split(",") if f.startswith("/")]
            folder = labels.get(PROJECT + ".working_dir", "")
            stack = out.setdefault(labels[PROJECT], {"name": labels[PROJECT], "dir": folder if folder.startswith("/") else "", "files": files, "containers": [], "own": False})
            stack["containers"].append({"id": c["Id"], "name": c["Names"][0].lstrip("/") if c.get("Names") else c["Id"][:12], "service": labels.get(SERVICE, ""), "state": c["State"], "status": c["Status"], "image": c["Image"]})
        return out

    def stacks(self, req, user, m, _body, _q):
        return sorted(self._stacks(self.host(m, req, user)).values(), key=lambda s: s["name"])

    @staticmethod
    def rev(text):
        return hashlib.sha256(text.encode()).hexdigest()[:24]

    def read_stack(self, req, user, m, _body, _q):
        host = self.host(m, req, user, write=True)
        stack = self._stacks(host).get(m.group(2))
        if stack is None:
            raise ApiError(404, "Diesen Stack gibt es nicht mehr")
        contents, error = [], None
        paths = stack["files"] + ([stack["dir"] + "/.env"] if stack["dir"] else [])
        try:
            if not stack["files"] or not stack["dir"]:
                raise ApiError(409, "Docker nennt für diesen Stack keine Compose-Datei")
            with self.helper(host, self._folders(stack), ["true"]) as cid:
                for path in paths:
                    found = self.read_file(host, cid, path)
                    if found is None and path in stack["files"]:
                        raise ApiError(409, "%s gibt es auf dem Host nicht" % path)
                    contents.append({"path": path, "text": found[1] if found else "", "rev": self.rev(found[1]) if found else ""})
        except (ApiError, PveError) as exc:
            missing = "bind source path does not exist" in exc.message
            contents, error = [], "Den Ordner %s gibt es auf dem Host nicht (zum Beispiel, weil Portainer den Stack in seinem eigenen Container angelegt hat)" % stack["dir"] if missing else exc.message
        return dict(stack, contents=contents, error=error)

    @staticmethod
    def _folders(stack):
        """The project folder first, then others that contain files of the stack."""
        folders = [stack["dir"]]
        for path in stack["files"]:
            if not any(path.startswith(f + "/") for f in folders):
                folders.append(os.path.dirname(path))
        if any(len(f.strip("/")) < 2 or not re.fullmatch(r"/[^\0-\x1f:]{1,400}", f) or ".." in f.split("/") for f in folders):
            raise ApiError(400, "Ungültiger Ordner", {"dir": "ungültig"})
        return folders

    def compose(self, job, host, stack, args, files=()):
        """Runs docker compose on the host and adds its output to the job. files: [{path, text, rev}] to write before."""
        logins = {"https://index.docker.io/v1/" if r["server"] == "docker.io" else r["server"]: {"auth": base64.b64encode(("%s:%s" % (r["user"], r["password"])).encode()).decode()}
                  for r in self.entry(host.entry["id"]).get("registries") or ()}
        if not self._image(host, HELPER):
            self.fetch(job, host, HELPER)
        for old in host.call("GET", "/containers/json?all=1&filters=" + q(json.dumps({"label": ["c-cloud.helper"], "status": ["created", "exited"]}))):
            if now() - old["Created"] > 3600:  # left over, e.g. after a restart of the appliance
                host.call("DELETE", "/containers/%s?force=1" % old["Id"])
        cmd = ["docker", "compose", "--ansi", "never", "--progress", "plain", "-p", stack["name"], "--project-directory", stack["dir"],
               *(x for f in stack["files"] for x in ("-f", f)), *args]
        with self.helper(host, self._folders(stack), cmd, create=bool(files), job=job, docker=True) as cid:
            changed = []
            for row in files:
                old = self.read_file(host, cid, row["path"])
                if (self.rev(old[1]) if old else "") != row["rev"]:
                    raise ApiError(409, "%s wurde inzwischen auf dem Host geändert%s" % (row["path"], " – bitte neu laden" if row["rev"] else " oder gibt es dort bereits"))
                if row["text"] != (old[1] if old else "") or not old and row["path"] in stack["files"]:
                    changed.append((row["path"], row["text"], old and old[0], 0o600 if row["path"].endswith(".env") else 0o644))
            if changed:
                job.say("Dateien speichern: " + ", ".join(os.path.basename(c[0]) for c in changed))
                self.write_files(host, cid, changed)
            if logins:
                out = io.BytesIO()
                with tarfile.open(fileobj=out, mode="w") as tar:
                    data = json.dumps({"auths": logins}).encode()
                    for name, content in (("root/.docker", None), ("root/.docker/config.json", data)):
                        info = tarfile.TarInfo(name)
                        info.type, info.mode, info.size = (tarfile.REGTYPE, 0o600, len(content)) if content else (tarfile.DIRTYPE, 0o700, 0)
                        tar.addfile(info, io.BytesIO(content) if content else None)
                host.call("PUT", "/containers/%s/archive?path=/" % cid, out.getvalue())
            job.say("docker compose " + " ".join(args))
            host.call("POST", "/containers/%s/start" % cid)
            seen = 0
            while True:
                state = host.call("GET", "/containers/%s/json" % cid)["State"]
                lines = plain_log(host.call("GET", "/containers/%s/logs?stdout=1&stderr=1" % cid, raw=True)).splitlines()
                job.log += lines[seen:]
                seen = max(seen, len(lines))
                if not state["Running"]:
                    break
                time.sleep(0.7)
            if state["ExitCode"]:
                raise PveError(409, "docker compose ist fehlgeschlagen: %s" % (lines[-1] if lines else "Code %s" % state["ExitCode"]))

    def write_stack(self, req, user, m, body, _q):
        host, name, action = self.host(m, req, user, write=True), m.group(2), m.group(3)
        stack = self._stacks(host).get(name)
        self.spare_own(host, *(c["id"] for c in stack["containers"] if c["id"] == OWN) if stack else ())
        if action == "deploy":
            work = self._deploy(host, name, stack, body)
        elif stack is None:
            raise ApiError(404, "Diesen Stack gibt es nicht mehr")
        elif action == "remove":
            work = self._remove(host, stack, body)
        else:
            def work(job):
                job.say({"start": "Container starten", "stop": "Container stoppen", "restart": "Container neu starten"}[action])
                with concurrent.futures.ThreadPoolExecutor(4) as pool:
                    list(pool.map(lambda c: host.call("POST", "/containers/%s/%s" % (c["id"], action), timeout=330), stack["containers"]))
        self.log(m, "%s stack %s" % (action, name), user)
        return self.start("Stack „%s“" % name, work)

    def _deploy(self, host, name, stack, body):
        new = stack is None
        if new:
            folder = str(body.get("dir") or "%s/%s" % (STACKS, name)).rstrip("/")
            stack = {"name": name, "dir": folder, "files": [folder + "/compose.yaml"]}
        elif truthy(body.get("new")):
            raise ApiError(409, "Einen Stack mit diesem Namen gibt es schon", {"name": "bereits vergeben"})
        self._folders(stack)
        allowed = stack["files"] + [stack["dir"] + "/.env"]
        files = [{k: str(f.get(k) or "") for k in ("path", "text", "rev")} for f in body.get("files") or []]
        if any(f["path"] not in allowed or len(f["text"].encode()) > MAX_FILE for f in files) or new and not (files and files[0]["text"].strip()):
            raise ApiError(400, "Ungültige Angaben zum Stack")
        args = ["up", "-d", "--remove-orphans"] + ["--pull", "always"] * truthy(body.get("pull")) + ["--build"] * truthy(body.get("build"))

        def work(job):
            self._remember(host, name, {"dir": stack["dir"], "files": stack["files"]})
            self.compose(job, host, stack, args, files)
        return work

    def _remember(self, host, name, stack):
        def change(_entries, entry):
            stacks = entry.setdefault("stacks", {}) if entry else {}
            if stack:
                stacks[name] = stack
            else:
                stacks.pop(name, None)
        self._update(host.entry["id"], change)

    def _remove(self, host, stack, body):
        folder = truthy(body.get("folder"))
        if folder and stack["dir"] != "%s/%s" % (STACKS, stack["name"]):
            raise ApiError(400, "Dieser Ordner lässt sich hier nicht löschen")

        def work(job):
            if stack["containers"]:
                try:
                    self.compose(job, host, stack, ["down", "--remove-orphans"] + ["--volumes"] * truthy(body.get("volumes")))
                except (ApiError, PveError) as exc:
                    # without a readable compose file the labels are enough
                    job.say("%s – Container werden einzeln entfernt" % exc.message)
                    for c in stack["containers"]:
                        host.call("DELETE", "/containers/%s?force=1" % c["id"], timeout=330)
                    label = "?filters=" + q(json.dumps({"label": ["%s=%s" % (PROJECT, stack["name"])]}))
                    for net in host.call("GET", "/networks" + label):
                        host.call("DELETE", "/networks/" + net["Id"])
                    if truthy(body.get("volumes")):
                        for vol in host.call("GET", "/volumes" + label).get("Volumes") or ():
                            host.call("DELETE", "/volumes/" + q(vol["Name"]))
            if folder:
                job.say("Ordner %s löschen" % stack["dir"])
                with self.helper(host, [STACKS], ["/bin/rm", "-rf", "--", stack["dir"]], create=True, job=job) as cid:
                    host.call("POST", "/containers/%s/start" % cid)
                    if host.call("POST", "/containers/%s/wait" % cid, timeout=300)["StatusCode"]:
                        raise PveError(409, "Der Ordner konnte nicht gelöscht werden")
            self._remember(host, stack["name"], None)
        return work

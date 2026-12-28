"""A tiny in-memory Docker Engine for the tests: images, containers, files, logs, exec and `docker compose` in the helper container.

Reachable over TCP, TLS and – with the programs written by fake_ssh() – over "SSH"."""

import io
import json
import os
import re
import stat
import struct
import sys
import tarfile
import tempfile
import threading
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import fakepve
from fakepve import Refuse

PROJECT = "com.docker.compose.project"
SSH = r'''#!%s -I
import os, select, socket, sys
args, home = sys.argv[1:], %r
with open(home + "/calls", "a") as fh:
    fh.write(" ".join(args) + "\n")
name = os.path.basename(sys.argv[0])
if name == "ssh-keygen":
    path = args[args.index("-f") + 1]
    open(path, "w").write("PRIVATE\n")
    open(path + ".pub", "w").write("ssh-ed25519 QUFBQQ== c-cloud\n")
elif name == "ssh-keyscan":
    host, port = args[-1], args[args.index("-p") + 1]
    if port != "1":
        print("# comment\n[%%s]:%%s ssh-rsa %%s\n[%%s]:%%s ssh-ed25519 %%s" %% (host, port, "Qk" * 30, host, port, "QU" * 30))
else:
    options = dict(a.split("=", 1) for a, before in zip(args[1:], args) if before == "-o")
    known = open(options["UserKnownHostsFile"]).read().split()
    if args[-3:] != ["docker", "system", "dial-stdio"] or known[0] != options["HostKeyAlias"] or known[2] != "QU" * 30:
        sys.exit("Host key verification failed.")
    if not os.path.exists(home + "/allowed") or open(args[args.index("-i") + 1]).read() != "PRIVATE\n":
        sys.exit("root@host: Permission denied (publickey).")
    peer = socket.create_connection(("127.0.0.1", int(args[args.index("-p") + 1])))
    while True:
        for side in select.select([0, peer], [], [])[0]:
            data = os.read(0, 65536) if side == 0 else peer.recv(65536)
            if not data:
                sys.exit()
            peer.sendall(data) if side == 0 else os.write(1, data)
'''


def fake_ssh():
    """Folder with programs that stand in for OpenSSH; the login works once a file "allowed" exists in it."""
    folder = tempfile.mkdtemp()
    for name in ("ssh", "ssh-keygen", "ssh-keyscan"):
        path = os.path.join(folder, name)
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(SSH % (sys.executable, folder))
        os.chmod(path, stat.S_IRWXU)
    return folder


class FakeDocker(fakepve.FakePve):
    def __init__(self, tls=False):
        self.name, self.number, self.calls, self.auth = "docker", 0, [], None
        self.api, self.broken, self.crash = "1.60", None, None  # environment variable of containers that do not start; image whose containers end at once
        self.once, self.health, self.gone = 0, "healthy", None  # exit code of containers that only prepare something; result of the first health check; image that cannot be pulled any more
        self.images = {"docker:cli": self.image(1), "nginx:alpine": self.image(2, Env=["PATH=/bin"], Cmd=["nginx"], Labels={"maintainer": "x"})}
        self.registry = {"nginx:alpine": 2, "redis:7": 3, "privat.example.com/web:1": 4}
        self.containers, self.files, self.volumes = {}, {}, set()
        self.networks = {"bridge": "n0", "front": "n1"}
        if tls:
            self.handler = Handler
            self._serve()
            return
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), type("Bound", (Handler,), {"host": self}))
        self.server.daemon_threads = True
        self.server.handle_error = lambda *_args: None  # clients close kept connections
        self.port = self.server.server_address[1]
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    @staticmethod
    def image(number, **config):
        return {"Id": "sha256:%064x" % number, "Config": config}

    def digests(self, tag):
        """Images that did not come from a registry have no digest."""
        return ["%s@%s" % (tag.rpartition(":")[0], self.images[tag]["Id"])] if tag in self.registry else []

    def find(self, ref):
        for c in self.containers.values():
            if ref in (c["Id"], c["Name"][1:]) or len(ref) >= 12 and c["Id"].startswith(ref):
                return c
        raise Refuse(404, "No such container: " + ref)

    def create(self, name, body):
        if body["Image"] not in self.images and body["Image"] not in [i["Id"] for i in self.images.values()]:
            raise Refuse(404, "No such image: " + body["Image"])
        if any(c["Name"] == "/" + name for c in self.containers.values()):
            raise Refuse(409, "name in use")
        for mount in body["HostConfig"].get("Mounts") or ():
            if mount["Type"] == "bind" and not any(f.startswith(mount["Source"] + "/") for f in self.files):
                raise Refuse(400, "invalid mount config for type \"bind\": bind source path does not exist: " + mount["Source"])
        self.number += 1
        cid = "%064x" % (0xabc000000000 << 200 | self.number)
        image = self.images.get(body["Image"]) or {"Id": body["Image"], "Config": {}}
        config = {k: v for k, v in body.items() if k not in ("HostConfig", "NetworkingConfig")}
        config["Env"] = (config.get("Env") or []) + (image["Config"].get("Env") or [])
        config["Labels"] = dict(image["Config"].get("Labels") or {}, **(config.get("Labels") or {}))
        config["Cmd"], config["Hostname"] = config.get("Cmd") or image["Config"].get("Cmd"), config.get("Hostname") or cid[:12]
        mode = body["HostConfig"].setdefault("NetworkMode", "default")
        if mode.startswith("container:"):
            self.find(mode[10:])
        nets = {} if mode.startswith("container:") else (body.get("NetworkingConfig") or {}).get("EndpointsConfig") or {"bridge" if mode == "default" else mode: {}}
        self.containers[cid] = {"Id": cid, "Name": "/" + (name or "c%d" % self.number), "Image": image["Id"], "Config": config, "HostConfig": body["HostConfig"], "Created": "2026-01-01T00:00:00Z",
                                "Mounts": [{"Type": "volume", "Name": "f" * 64, "Destination": "/anon", "RW": True}] if body.get("Volumes") else [], "State": {"Running": False, "Status": "created", "ExitCode": 0},
                                "NetworkSettings": {"Networks": {n: dict(e, NetworkID=self.networks[n], IPAddress="") for n, e in nets.items()}}, "log": []}
        return cid

    def start(self, c):
        mode = c["HostConfig"]["NetworkMode"]
        if self.broken in c["Config"]["Env"]:
            raise Refuse(500, "port is already allocated")
        if mode.startswith("container:") and not self.find(mode[10:])["State"]["Running"]:
            raise Refuse(409, "cannot join network namespace of a non running container")
        c["State"].update(Running=True, Status="running")
        if c["Image"] == self.crash:
            c["State"].update(Running=False, Status="exited", ExitCode=3)
            c["log"].append((2, "Datenbank ist zu alt"))
        if "ONCE=1" in c["Config"]["Env"]:  # only prepares something
            c["State"].update(Running=False, Status="exited", ExitCode=self.once)
        if "HEALTH=1" in c["Config"]["Env"]:
            c["State"]["Health"], c["asks"] = {"Status": "starting"}, 0
        if c["Config"].get("Labels", {}).get("c-cloud.helper"):
            c["State"].update(Running=False, Status="exited", ExitCode=self.helper(c))

    def helper(self, c):
        cmd = c["Config"]["Cmd"]
        if cmd[0] == "/bin/rm":
            self.files = {f: v for f, v in self.files.items() if not f.startswith(cmd[-1] + "/")}
            return 0
        project, files = cmd[cmd.index("-p") + 1], [x for x, before in zip(cmd[1:], cmd) if before == "-f"]
        text = self.files[files[0]][0]
        c["log"] += [(2, "Container %s-web-1 Creating" % project)]
        if "kaputt" in text:
            c["log"] += [(2, "yaml: line 2: kaputt")]
            return 15
        for old in [x for x in self.containers.values() if x["Config"]["Labels"].get(PROJECT) == project]:
            del self.containers[old["Id"]]
        if "up" in cmd:
            self.start(self.containers[self.create(project + "-web-1", {"Image": "nginx:alpine", "HostConfig": {}, "Labels": {
                PROJECT: project, PROJECT + ".working_dir": os.path.dirname(files[0]), PROJECT + ".config_files": ",".join(files), "com.docker.compose.service": "web"}})])
        return 0


class Handler(BaseHTTPRequestHandler):
    host = None
    protocol_version = "HTTP/1.1"

    def log_message(self, *_args):
        pass

    def reply(self, status, data=None, raw=None):
        body = raw if raw is not None else json.dumps(data).encode() if data is not None else b""
        self.send_response(status)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def any(self):
        fake, url = self.host, urllib.parse.urlsplit(self.path)
        query = dict(urllib.parse.parse_qsl(url.query))
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        path = urllib.parse.unquote(url.path)
        m = re.fullmatch(r"/v([\d.]+)(/.*)", path)
        body = json.loads(raw) if raw and "json" in self.headers.get("Content-Type", "") else raw
        try:
            if path != "/version" and (not m or float(m.group(1)) > float(fake.api)):
                raise Refuse(400, "client version is too new")
            path = m.group(2) if m else path
            fake.calls.append((self.command, path, query, body))
            self.route(fake, "%s %s" % (self.command, path), query, body)
        except Refuse as exc:
            self.reply(exc.status, {"message": exc.args[0]})

    do_GET = do_POST = do_PUT = do_DELETE = any

    def route(self, fake, what, query, body):
        for pattern, name in ROUTES:
            m = re.fullmatch(pattern, what)
            if m:
                answer = getattr(self, name)(fake, query, body, *m.groups())
                return None if answer is Handler else self.reply(204 if answer is None else 200, answer)
        raise Refuse(404, "page not found")

    def version(self, fake, _q, _b):
        return {"Version": "99.1", "ApiVersion": fake.api, "MinAPIVersion": "1.40"}

    def image(self, fake, _q, _b, name):
        for tag, image in fake.images.items():
            if name in (tag, image["Id"]):
                return dict(image, RepoDigests=fake.digests(tag))
        raise Refuse(404, "No such image: " + name)

    def list_images(self, fake, _q, _b):
        return [{"Id": i["Id"], "RepoTags": [t], "RepoDigests": fake.digests(t)} for t, i in fake.images.items()]

    def pull(self, fake, query, _b):
        image, fake.auth = query["fromImage"], self.headers.get("X-Registry-Auth")
        rows = [{"status": "Pulling", "id": "7"}, {"status": "Downloading", "id": "l1", "progressDetail": {"current": 5, "total": 10}}, {"status": "Pull complete", "id": "l1", "progressDetail": {}}]
        if image in fake.registry and image != fake.gone:
            fake.images[image] = dict(fake.images.get(image) or fake.image(0), Id="sha256:%064x" % fake.registry[image])
        else:
            rows.append({"error": "pull access denied for " + image})
        self.send_response(200)
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        for row in rows:
            data = json.dumps(row).encode() + b"\r\n"
            self.wfile.write(b"%x\r\n%s\r\n" % (len(data), data))
        self.wfile.write(b"0\r\n\r\n")
        return Handler

    def list(self, fake, query, _b):
        wanted = json.loads(query.get("filters", "{}")).get("label", [])
        return [{"Id": c["Id"], "Names": [c["Name"]], "Image": c["Config"]["Image"] if fake.images.get(c["Config"]["Image"], {}).get("Id") == c["Image"] else c["Image"], "ImageID": c["Image"],
                 "HostConfig": {"NetworkMode": c["HostConfig"]["NetworkMode"]}, "State": c["State"]["Status"], "Status": "Up", "Created": 0, "Labels": c["Config"]["Labels"], "Ports": []}
                for c in fake.containers.values() if all((k in c["Config"]["Labels"] if not v else c["Config"]["Labels"].get(k) == v) for k, _, v in (w.partition("=") for w in wanted))]

    def create(self, fake, query, body):
        return {"Id": fake.create(query.get("name", ""), body)}

    def inspect(self, fake, _q, _b, ref):
        c = fake.find(ref)
        if c["State"].get("Health"):  # the result takes a while
            c["asks"] += 1
            c["State"]["Health"] = {"Status": fake.health if c["asks"] > 5 else "starting"}
        return {k: v for k, v in c.items() if k != "log"}

    def act(self, fake, query, _b, ref, action):
        c = fake.find(ref)
        if action in ("start", "restart"):
            fake.start(c)
        elif action == "rename":
            c["Name"] = "/" + query["name"]
        elif action == "wait":
            return {"StatusCode": c["State"]["ExitCode"]}
        else:
            c["State"].update(Running=False, Status="exited")
        return None

    def remove(self, fake, _q, _b, ref):
        del fake.containers[fake.find(ref)["Id"]]

    def top(self, _fake, _q, _b, _ref):
        return {"Titles": ["PID"], "Processes": [["1"]]}

    def logs(self, fake, query, _b, ref):
        c, out = fake.find(ref), b""
        for stream, line in c["log"]:
            data = line.encode() + b"\n"
            out += struct.pack("!BxxxI", stream, len(data)) + data
        c["asked"] = query
        self.reply(200, raw=out)
        return Handler

    def stats(self, fake, _q, _b, ref):
        fake.find(ref)
        return {"cpu_stats": {"cpu_usage": {"total_usage": 7}, "system_cpu_usage": 100, "online_cpus": 2}, "memory_stats": {"usage": 50, "limit": 90, "stats": {"inactive_file": 10}},
                "networks": {"eth0": {"rx_bytes": 1, "tx_bytes": 2}}, "blkio_stats": {"io_service_bytes_recursive": [{"op": "Read", "value": 3}]}, "pids_stats": {"current": 4}}

    def read(self, fake, query, _b, _ref):
        if query["path"] not in fake.files:
            raise Refuse(404, "Could not find the file")
        content, mode = fake.files[query["path"]]
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode="w") as tar:
            info = tarfile.TarInfo(os.path.basename(query["path"]))
            info.size, info.mode, info.uid = len(content.encode()), mode, 7
            tar.addfile(info, io.BytesIO(content.encode()))
        self.reply(200, raw=out.getvalue())
        return Handler

    def write(self, fake, query, body, _ref):
        with tarfile.open(fileobj=io.BytesIO(body)) as tar:
            for info in tar:
                if info.isfile():
                    fake.files[os.path.join(query["path"], info.name)] = (tar.extractfile(info).read().decode(), info.mode)

    def execute(self, fake, _q, body, ref):
        fake.exec = body
        return {"Id": fake.find(ref)["Id"][:20]}

    def attach(self, _fake, _q, _b, _ref):
        """Terminal that repeats everything in capital letters until "exit"."""
        self.connection.sendall(b"HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n$ ")
        self.close_connection = True
        while True:
            data = self.connection.recv(4096)
            if not data or b"exit" in data:
                return Handler
            self.connection.sendall(data.upper())

    def resize(self, fake, query, _b, _ref):
        fake.size = (query["w"], query["h"])

    def list_networks(self, fake, query, _b):
        labelled = "label" in query.get("filters", "")  # none of the networks has a label
        return [] if labelled else [{"Name": n, "Id": i, "Labels": {}} for n, i in fake.networks.items()]

    def connect(self, fake, _q, body, name):
        fake.find(body["Container"])["NetworkSettings"]["Networks"][name] = dict(body["EndpointConfig"], NetworkID=fake.networks[name])

    def prune(self, _fake, query, _b, _what):
        return {"SpaceReclaimed": 5, "filters": query.get("filters")}

    def distribution(self, fake, _q, _b, name):
        fake.auth = self.headers.get("X-Registry-Auth")
        if name not in fake.registry:
            raise Refuse(403, "denied: " + name)
        return {"Descriptor": {"digest": "sha256:%064x" % fake.registry[name]}}


REF = "([^/]+)"
ROUTES = [
    ("GET /version", "version"), ("GET /images/json", "list_images"), ("GET /images/(.+)/json", "image"), ("POST /images/create", "pull"), ("GET /distribution/(.+)/json", "distribution"),
    ("GET /containers/json", "list"), ("POST /containers/create", "create"), ("GET /containers/%s/json" % REF, "inspect"), ("GET /containers/%s/top" % REF, "top"), ("GET /containers/%s/logs" % REF, "logs"),
    ("GET /containers/%s/stats" % REF, "stats"), ("GET /containers/%s/archive" % REF, "read"), ("PUT /containers/%s/archive" % REF, "write"), ("POST /containers/%s/exec" % REF, "execute"),
    ("POST /containers/%s/(start|stop|kill|restart|rename|wait)" % REF, "act"), ("DELETE /containers/%s" % REF, "remove"), ("POST /exec/%s/start" % REF, "attach"), ("POST /exec/%s/resize" % REF, "resize"),
    ("GET /networks", "list_networks"), ("POST /networks/%s/connect" % REF, "connect"), ("POST /(containers|images|volumes|networks|build)/prune", "prune"),
]

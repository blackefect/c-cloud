"""Updates of the appliance from the user interface: the real process, started like in the container (called by run.py)."""

import http.client
import io
import json
import logging
import os
import shutil
import signal
import socket
import subprocess
import sys
import tarfile
import tempfile
import threading

import launcher
import test_plugins
from integration import Client, wait

APP = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "app")
OWN = launcher.constant(APP, "VERSION")


def version(number, *changes, image=None, plugins=()):
    """Archive of the repository with another version of the appliance. changes: (old, new) in server.py; plugins: (id, version)"""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz", compresslevel=1) as tar:
        for folder, dirs, names in os.walk(APP):
            dirs[:] = [d for d in dirs if d != "__pycache__"]
            for name in names:
                path = os.path.join(folder, name)
                with open(path, "rb") as fh:
                    data = fh.read()
                rel = os.path.relpath(path, APP)
                if rel == "server.py":
                    for old, new in (('VERSION = "%s"' % OWN, 'VERSION = "%s"' % number), *changes, *([("IMAGE = 1", "IMAGE = %d" % image)] if image else [])):
                        assert old.encode() in data, old
                        data = data.replace(old.encode(), new.encode(), 1)
                for pid, new in plugins:
                    if rel == os.path.join("plugins", pid, "plugin.json"):
                        data = json.dumps(dict(json.loads(data), version=new)).encode()
                info = tarfile.TarInfo("c-cloud-main/app/" + rel)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
    return out.getvalue()


class Container:
    """What Docker does: starts the entry point again whenever it ends."""

    def __init__(self, folder, url):
        self.image, self.data = os.path.join(folder, "image"), os.path.join(folder, "data")
        shutil.copytree(APP, self.image, ignore=shutil.ignore_patterns("__pycache__"))
        os.makedirs(self.data)
        with open(os.path.join(self.data, "config.json"), "w", encoding="utf-8") as fh:
            json.dump({"plugin_catalog": url}, fh)
        with socket.create_server(("127.0.0.1", 0)) as sock:
            self.port = sock.getsockname()[1]
        self.env = {
            "PATH": os.environ.get("PATH", ""), "TMPDIR": folder, "PYTHONDONTWRITEBYTECODE": "1", "PVE_CLOUD_RUNTIME": "docker", "PVE_CLOUD_IMAGE": "1", "PVE_CLOUD_DEPLOYED": "1",
            "PVE_CLOUD_CONFIG": os.path.join(self.data, "config.json"), "PVE_CLOUD_STATE_DIR": self.data, "PVE_CLOUD_CERT": os.path.join(self.data, "tls", "cert.pem"),
            "PVE_CLOUD_KEY": os.path.join(self.data, "tls", "key.pem"), "PVE_CLOUD_LISTEN": "127.0.0.1", "PVE_CLOUD_PORT": str(self.port)}
        self.starts, self.process, self.running = 0, None, False

    def start(self):
        self.running = True
        self.loop = threading.Thread(target=self._loop, daemon=True)
        self.loop.start()

    def _loop(self):
        with open(os.path.join(self.data, "log"), "ab") as out:
            while self.running:
                self.starts += 1
                self.process = subprocess.Popen([sys.executable, "-I", os.path.join(self.image, "launcher.py")], env=self.env, stdin=subprocess.DEVNULL, stdout=out, stderr=out)
                self.process.wait()

    def stop(self):
        self.running = False
        self.process.send_signal(signal.SIGTERM)
        self.loop.join(20)

    def version(self):
        """The version that answers, None while there is none."""
        try:
            return Client(self.port)("GET", "/cloud/config.json")[1]["version"]
        except (OSError, http.client.HTTPException, ValueError):
            return None

    def state(self):
        return launcher.software(self.data)[1].load()

    def folders(self):
        return sorted(n for n in os.listdir(os.path.join(self.data, "software")) if n != "state.json")


def container(check):
    folder, web = tempfile.mkdtemp(), test_plugins.Web()
    box = Container(folder, web.url)
    try:
        _container(check, box, web)
    except Exception as exc:  # noqa: BLE001 - runs in a thread
        with open(os.path.join(box.data, "log"), encoding="utf-8") as fh:
            print(fh.read()[-3000:])
        check("updates: %r" % exc, False)
    finally:
        box.stop()
        web.server.shutdown()
        web.server.server_close()


def _container(check, box, web):
    box.start()
    check("updates: first start", wait(lambda: box.version() == OWN, 30) and box.state()["active"] is None)
    admin = Client(box.port)
    with open(os.path.join(box.data, "setup-code"), encoding="utf-8") as fh:
        check("updates: set up", admin("POST", "/cloud/setup", {"code": fh.read().strip(), "username": "admin", "password": "Admin-Pass-1"})[0] == 200)

    def call(*args):
        """A request of the same session on a new connection: the server starts again in between."""
        return admin.copy()(*args)

    def started():
        try:
            return call("GET", "/cloud/updates")[1]["started"]
        except (OSError, http.client.HTTPException):
            return 0

    def changed(action, expected, seconds=60):
        """Changes the version: (answer, is the expected one running afterwards?)"""
        before = started()
        answer = call("POST", "/cloud/updates/" + action)
        return answer, wait(lambda: started() > before, seconds) and box.version() == expected

    status = call("GET", "/cloud/updates")[1]
    check("updates: nothing known", status["version"] == status["image"] == OWN and status["online"] and not (status["offer"] or status["checked"] or status["previous"] or status["plugins"]))
    check("updates: nothing to install", call("POST", "/cloud/updates/software")[0] == 409 and call("POST", "/cloud/updates/back")[0] == 409)
    web.blob = version(OWN)
    check("updates: up to date", call("POST", "/cloud/updates/check")[1]["offer"] is None and call("GET", "/cloud/updates")[1]["checked"] and box.folders() == [])
    web.blob = version("1.0.0")
    check("updates: older version", call("POST", "/cloud/updates/check")[1]["offer"] is None and box.folders() == [])

    # plugins alone and together with the appliance
    call("POST", "/cloud/plugins/designs")
    call("POST", "/cloud/plugins/pbs")
    web.blob = version(OWN, plugins=[("designs", "50.0.0"), ("pbs", "50.0.0")])
    rows = call("POST", "/cloud/updates/check")[1]["plugins"]
    check("updates: plugins found", [(p["id"], p["update"]) for p in rows] == [("designs", "50.0.0"), ("pbs", "50.0.0")])
    check("updates: all plugins", call("POST", "/cloud/updates/plugins") == (200, {"failed": {}}) and [(p["version"], p["update"]) for p in call("GET", "/cloud/updates")[1]["plugins"]] == [("50.0.0", None)] * 2)

    web.blob = version("99.0.0", plugins=[("designs", "60.0.0")])
    status = call("POST", "/cloud/plugins")[1]
    check("updates: the store finds the appliance, too", status["offer"] == "99.0.0" and box.version() == OWN and box.folders() == ["99.0.0"])
    answer, ok = changed("software", "99.0.0")
    status = call("GET", "/cloud/updates")[1]
    check("updates: installed", ok and answer == (200, {"version": "99.0.0", "restart": True}) and box.starts == 1)
    check("updates: state afterwards", status["version"] == "99.0.0" and status["image"] == status["previous"] == OWN and status["updated"]["by"] == "admin" and status["updated"]["from"] == OWN
          and not (status["offer"] or status["failed"]) and box.state()["starts"] == 0)
    check("updates: plugins come along", [(p["id"], p["version"]) for p in status["plugins"]] == [("designs", "60.0.0"), ("pbs", "50.0.0")])

    # versions that do not work
    web.blob = version("99.1.0", ("def build(state_dir=None):", "def build(state_dir=None):\n    raise RuntimeError('kaputt')\n\n\ndef unused():"))
    call("POST", "/cloud/updates/check")
    status, message = call("POST", "/cloud/updates/software")
    check("updates: does not pass the test start", status == 500 and "kaputt" in message and box.version() == "99.0.0" and box.state()["active"] == "99.0.0")
    web.blob = version("99.2.0", ("    ensure_certificate(CFG[\"cert\"]", "    raise SystemExit(3)\n    ensure_certificate(CFG[\"cert\"]"))
    call("POST", "/cloud/updates/check")
    starts = box.starts
    answer, ok = changed("software", "99.0.0")
    status = call("GET", "/cloud/updates")[1]
    check("updates: back after a crash", ok and answer[0] == 200 and box.starts == starts + 2 and status["failed"]["version"] == "99.2.0" and status["previous"] == OWN)
    check("updates: can be tried again", status["offer"] == "99.2.0" and box.folders() == ["99.0.0", "99.2.0"])
    web.blob = version("99.3.0", image=2)
    status = call("POST", "/cloud/updates/check")[1]
    check("updates: needs another image", status["offer"] == "99.3.0" and status["blocked"] == "image" and call("POST", "/cloud/updates/software")[0] == 409)
    web.blob = b"<html>"
    check("updates: damaged archive", call("POST", "/cloud/updates/check")[0] == 502 and call("GET", "/cloud/updates")[1]["offer"] == "99.3.0")

    # two versions from the user interface, both ways back
    web.blob = version("99.4.0")
    call("POST", "/cloud/updates/check")
    check("updates: one after the other", changed("software", "99.4.0")[1] and call("GET", "/cloud/updates")[1]["previous"] == "99.0.0" and box.folders() == ["99.0.0", "99.4.0"])
    check("updates: back", changed("back", "99.0.0")[1] and call("GET", "/cloud/updates")[1]["previous"] == OWN)
    check("updates: back to the image", changed("back", OWN)[1] and call("GET", "/cloud/updates")[1]["previous"] is None)
    check("updates: the other version is still offered", call("GET", "/cloud/updates")[1]["offer"] == "99.4.0" and box.folders() == ["99.4.0"])

    # after deploy.sh the image runs
    check("updates: again", changed("software", "99.4.0")[1])
    box.stop()
    box.start()
    check("updates: survives a restart", wait(lambda: box.version() == "99.4.0", 30))
    box.stop()
    box.env["PVE_CLOUD_DEPLOYED"] = "2"
    box.start()
    check("updates: deploy.sh wins", wait(lambda: box.version() == OWN, 30) and wait(lambda: box.folders() == []) and call("GET", "/cloud/updates")[1]["previous"] is None)
    left = [n for n in os.listdir(box.data) if n.startswith(".tmp-")]
    check("updates: nothing left behind", not left)


def choice(check):
    """launcher.choose: cases the running container does not reach."""
    log = logging.getLogger("pve-cloud")
    level = log.level
    log.setLevel(logging.CRITICAL)
    state_dir, image = tempfile.mkdtemp(), tempfile.mkdtemp()
    folder, file = launcher.software(state_dir)

    def put(path, number):
        os.makedirs(path, exist_ok=True)
        with open(os.path.join(path, "server.py"), "w", encoding="utf-8") as fh:
            fh.write('"""x"""\nVERSION = "%s"\nIMAGE = 3  # comment\n' % number)

    def run(**state):
        file.save(dict(launcher.STATE, **state))
        return os.path.relpath(launcher.choose(state_dir, image), folder) if launcher.choose(state_dir, image) != image else None

    put(image, "2.10.0")
    for number in ("2.9.0", "2.11.0", "2.12.0"):
        put(os.path.join(folder, number), number)
    check("launcher: constants", launcher.constant(image, "IMAGE") == "3" and launcher.constant(image, "NAME") is None and launcher.constant(folder, "VERSION") is None)
    check("launcher: installed version", run(active="2.12.0", previous="2.11.0") == "2.12.0" and file.load()["starts"] == 2)
    check("launcher: gives up", launcher.choose(state_dir, image).endswith("2.11.0") and file.load()["failed"]["version"] == "2.12.0" and file.load()["previous"] is None)
    check("launcher: newer image", run(active="2.9.0") is None and file.load()["active"] is None)
    check("launcher: missing folder", run(active="2.13.0", previous="2.11.0") is None and run(active="../2.12.0") is None)
    put(os.path.join(folder, "2.14.0"), "2.15.0")
    check("launcher: wrong content", run(active="2.14.0") is None)
    with open(file.path, "w", encoding="utf-8") as fh:
        fh.write("{")
    check("launcher: damaged state", launcher.choose(state_dir, image) == image and file.load() == launcher.STATE)
    log.setLevel(level)

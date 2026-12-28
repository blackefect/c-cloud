"""Plugin store: packages, online catalogue, installation and removal (called by run.py)."""

import io
import json
import logging
import os
import tarfile
import tempfile
import threading
import types
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pluginstore
from common import ApiError, JsonFile

BACKEND = '''
class Plugin:
    def __init__(self, app):
        self.routes = [("GET", "/cloud/%s", "hello")]

    def hello(self, req, user, m, body, query):
        return "%s"
'''


def package(pid, version="1.0.0", requires="2.5.0", backend=None, **more):
    """Files of a package."""
    manifest = dict({"id": pid, "name": pid.title(), "version": version, "requires": requires, "icon": "package", "data": pid,
                     "description": "Test"}, **more)
    return {"plugin.json": json.dumps(manifest), "backend.py": BACKEND % (pid, version) if backend is None else backend,
            "www/main.js": "export default { version: '%s' };" % version}


def archive(plugins, extra=()):
    """tar.gz as GitHub delivers it. extra: (name, content or None for a link)"""
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tar:
        rows = [("c-cloud-main/app/plugins/%s/%s" % (pid, name), text) for pid, files in plugins.items() for name, text in files.items()]
        for name, text in rows + list(extra):
            info = tarfile.TarInfo(name)
            if text is None:
                info.type, info.linkname = tarfile.SYMTYPE, "/etc/passwd"
                tar.addfile(info)
            else:
                data = text.encode() if isinstance(text, str) else text
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
    return out.getvalue()


class Web:
    """The online catalogue."""

    def __init__(self):
        web = self
        self.blob, self.status = b"", 200

        class Request(BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                self.send_response(web.status)
                self.send_header("Content-Length", str(len(web.blob)))
                self.end_headers()
                self.wfile.write(web.blob)

            def log_message(self, *_args):
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Request)
        self.url = "http://127.0.0.1:%d/" % self.server.server_port
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()


def write(folder, plugins):
    for pid, files in plugins.items():
        for name, text in files.items():
            pluginstore.write_file(os.path.join(folder, pid, *name.split("/")), text.encode(), 0o600)


def error(fn, *args):
    try:
        fn(*args)
    except ApiError as exc:
        return exc.status, exc.message
    return None


def store(check):
    """The store itself with packages of its own."""
    log = logging.getLogger("pve-cloud")
    level = log.level
    log.setLevel(logging.CRITICAL)  # faulty packages are part of the test
    bundled, state, web = tempfile.mkdtemp(), tempfile.mkdtemp(), Web()
    app = types.SimpleNamespace(inv=types.SimpleNamespace(secrets=JsonFile(os.path.join(state, "secrets.json"), {})))
    write(bundled, {"alt": package("alt"), "neu": package("neu"), "zukunft": package("zukunft", requires="9.0.0")})
    write(bundled, {"kaputt": dict(package("kaputt"), **{"plugin.json": "{"}), "falsch": package("anders"), "Gross": package("Gross")})
    app.inv.secrets.save({"alt": {"x": {"key": "geheim"}}, "connections": {}})

    def fresh(version="2.5.0"):
        return pluginstore.PluginStore(app, bundled, state, version, web.url)

    def hello(s, pid):
        """Answer of the running plugin."""
        return next((fn(None, "admin", None, {}, {}) for method, rx, fn, _auth in s.routes if method == "GET" and rx.match("/cloud/" + pid)), None)

    def row(s, pid):
        return next((p for p in s.list()["plugins"] if p["id"] == pid), None)

    # first start: what is in use stays available, everything else is an offer
    s = fresh()
    check("plugins: invalid packages are ignored", set(s.bundled) == {"alt", "neu", "zukunft"})
    check("plugins: used functions stay", hello(s, "alt") == "1.0.0" and hello(s, "neu") is None and s.installed() == [{"id": "alt", "version": "1.0.0"}])
    check("plugins: list", row(s, "alt")["installed"]["by"] is None and row(s, "alt")["entries"] == 1 and row(s, "neu")["available"] and not row(s, "neu")["installed"])
    check("plugins: requires a later appliance", not row(s, "zukunft")["available"] and error(s.install, "zukunft", "admin")[0] == 404)
    check("plugins: unknown", error(s.install, "fremd", "admin")[0] == 404 and error(s.remove, "neu", False, "admin")[0] == 404)
    s.install("neu", "admin")
    check("plugins: installed at once", hello(s, "neu") == "1.0.0" and row(s, "neu")["installed"]["by"] == "admin")
    s.remove("alt", False, "admin")
    check("plugins: removed, data kept", hello(s, "alt") is None and "alt" in app.inv.secrets.load() and s.www("alt") is None)
    s = fresh()
    check("plugins: state survives a restart", [p["id"] for p in s.installed()] == ["neu"] and hello(s, "alt") is None)
    s.install("alt", "admin")
    s.remove("alt", True, "admin")
    check("plugins: removed with data", app.inv.secrets.load() == {"connections": {}})

    # online catalogue
    web.blob = archive({"neu": package("neu", "1.10.0"), "extra": package("extra"), "spaeter": package("spaeter", requires="2.6.0")},
                       [("c-cloud-main/README.md", "x"), ("c-cloud-main/app/plugins/extra/../../../boese", "x"), ("c-cloud-main/app/plugins/extra/www/link.js", None),
                        ("c-cloud-main/app/plugins/extra/www/../../x.js", "x"), ("/app/plugins/extra/backend.py", "x"), ("c-cloud-main/app/server.py", "x")])
    s.refresh()
    files = sorted(os.path.relpath(os.path.join(d, f), s.catalog) for d, _dirs, names in os.walk(s.catalog) for f in names)
    check("plugins: only packages are unpacked", files == sorted("%s/%s" % (p, f) for p in ("neu", "extra", "spaeter") for f in ("plugin.json", "backend.py", "www/main.js")))
    check("plugins: nothing is updated by itself", hello(s, "neu") == "1.0.0" and row(s, "neu")["update"] == "1.10.0" and row(s, "extra")["online"] and s.list()["checked"])
    check("plugins: later version is only shown", row(s, "spaeter")["requires"] == "2.6.0" and not row(s, "spaeter")["available"])
    s.install("neu", "admin")
    s.install("extra", "admin")
    check("plugins: updated", hello(s, "neu") == "1.10.0" and hello(s, "extra") == "1.0.0" and row(s, "neu")["update"] is None)
    with open(os.path.join(s.www("neu"), "main.js"), encoding="utf-8") as fh:
        check("plugins: pages of the new version", "1.10.0" in fh.read())
    s = fresh()
    check("plugins: update survives a restart", hello(s, "neu") == "1.10.0" and hello(s, "extra") == "1.0.0")
    write(bundled, {"neu": package("neu", "1.11.0")})
    check("plugins: newer version of the appliance wins", hello(fresh(), "neu") == "1.11.0")
    write(bundled, {"neu": package("neu")})

    # a plugin that is working is not replaced
    write(bundled, {"neu": package("neu", "1.11.0", backend=BACKEND % ("neu", "1.11.0") + "\n    def busy(self):\n        return 'laeuft'\n")})
    s = fresh()
    web.blob = archive({"neu": package("neu", "1.12.0"), "extra": package("extra", "1.5.0")})
    s.refresh()
    check("plugins: all at once", s.update_all("admin") == {"Neu": "laeuft"} and hello(s, "neu") == "1.11.0" and hello(s, "extra") == "1.5.0")
    check("plugins: what is left to update", [(r["id"], r["version"], r["update"]) for r in s.updates()] == [("extra", "1.5.0", None), ("neu", "1.11.0", "1.12.0")] and error(s.need_idle) == (409, "laeuft"))
    check("plugins: other version of the appliance", next(r["update"] for r in fresh("2.4.0").updates("2.5.0") if r["id"] == "neu") == "1.12.0")
    write(bundled, {"neu": package("neu")})

    # faulty update: the running version stays
    s = fresh()
    web.blob = archive({"neu": package("neu", "2.0.0", backend="raise RuntimeError('kaputt')"), "extra": package("extra", "2.0.0", backend="class Plugin: pass")})
    s.refresh()
    check("plugins: faulty update", error(s.install, "neu", "admin")[0] == 500 and hello(s, "neu") == "1.0.0" and not row(s, "neu")["error"])
    check("plugins: faulty package without fallback", error(s.install, "extra", "admin")[0] == 500 and hello(s, "extra") is None and row(s, "extra")["error"])
    s = fresh()
    check("plugins: the appliance starts without it", hello(s, "neu") == "1.0.0" and row(s, "extra")["error"] and hello(s, "extra") is None)
    s.remove("extra", True, "admin")
    check("plugins: broken one can be removed", row(s, "extra")["installed"] is None)

    # catalogue unavailable or damaged: the last one stays
    good = web.blob
    for name, blob, status in (("not an archive", b"<html>", 200), ("cut off", good[:-200], 200), ("without plugins", archive({}, [("c/README.md", "x")]), 200),
                               ("not found", b"", 404), ("huge file", archive({"neu": dict(package("neu", "3.0.0"), **{"backend.py": b"#" * ((1 << 20) + 1)})}), 200)):
        web.blob, web.status = blob, status
        check("plugins: catalogue " + name, (error(s.refresh) or [0])[0] == 502 and row(s, "neu")["update"] == "2.0.0")
    limit, pluginstore.MAX_UNPACKED = pluginstore.MAX_UNPACKED, 100
    web.blob, web.status = good, 200
    check("plugins: archive with too much content", error(s.refresh)[0] == 502)
    pluginstore.MAX_UNPACKED = limit
    web.server.shutdown()
    web.server.server_close()
    check("plugins: catalogue unreachable", error(s.refresh)[0] == 502)
    check("plugins: nothing left behind", not [n for n in os.listdir(state) + os.listdir(s.dir) if n.startswith(".tmp-")])
    s.url = ""
    check("plugins: catalogue switched off", error(s.refresh)[0] == 409 and s.list()["online"] is False)
    log.setLevel(level)


def api(check, admin, eva):
    """Routes of the store. pbs, pfsense and opnsense are installed at this point."""
    rows = {p["id"]: p for p in admin("GET", "/cloud/plugins?all=1")[1]["plugins"]}
    used = {pid for pid, p in rows.items() if p["installed"]}
    check("store", used == {"pbs", "pfsense", "opnsense"} and all(rows[p]["active"] and rows[p]["installed"]["by"] == "admin" for p in used)
          and set(rows) == set(os.listdir(os.path.join(os.path.dirname(__file__), "..", "app", "plugins"))) and not any(p["error"] for p in rows.values()))
    check("store only for administrators", eva("GET", "/cloud/plugins?all=1")[0] == 403 and eva("GET", "/cloud/plugins") == (200, [])
          and eva("POST", "/cloud/plugins")[0] == 403 and eva("POST", "/cloud/plugins/pbs")[0] == 403 and eva("DELETE", "/cloud/plugins/pbs")[0] == 403)
    page, text = admin.raw("GET", "/plugins/pfsense/main.js")
    check("plugin page", page.status == 200 and page.getheader("Content-Type").startswith("text/javascript") and page.getheader("Cache-Control") == "no-cache" and b"pfSense" in text)
    check("plugin files stay inside www", {admin.raw("GET", "/plugins/" + p)[0].status for p in (
        "pfsense/backend.py", "pfsense/../backend.py", "pfsense/%2e%2e/backend.py", "pfsense/..%2f..%2f..%2fserver.py", "pfsense//etc/passwd", "pfsense/", "pfsense",
        "fremd/main.js", "../server.py", "%2e%2e/server.py")} == {404})
    check("plugin removed", admin("DELETE", "/cloud/plugins/pbs")[0] == 200 and admin("GET", "/cloud/pbs")[0] == 404 and admin.raw("GET", "/plugins/pbs/main.js")[0].status == 404
          and [p["id"] for p in admin("GET", "/cloud/plugins")[1]] == ["opnsense", "pfsense"])
    check("plugin installed again", admin("POST", "/cloud/plugins/pbs")[0] == 200 and admin("GET", "/cloud/pbs")[0] == 200)
    check("unknown plugin", admin("POST", "/cloud/plugins/fremd")[0] == 404 and admin("POST", "/cloud/plugins/..")[0] == 404)
    check("errors of plugins", admin("GET", "/cloud/pfsense/fremd/rules")[0] == 404)


def designs(check, admin, eva, visitor):
    """Plugin "designs"."""
    path, vars_ = "/cloud/designs", {"--primary": "#15803d", "--font": '"Gill Sans", serif'}
    config = lambda: visitor("GET", "/cloud/config.json")[1]
    check("designs: installed", "design" not in config() and admin("POST", "/cloud/plugins/designs")[0] == 200 and config()["design"] is None)
    status, own = admin("POST", path, {"name": " Firma  Muster ", "spec": {"accent": "#15803d"}, "light": vars_, "dark": {}})
    check("designs: added", status == 200 and own["name"] == "Firma Muster" and admin("GET", path)[1] == {"default": None, "designs": [own]})
    check("designs: name in use", admin("POST", path, {"name": "firma muster", "light": {}, "dark": {}})[0] == 409)
    check("designs: only for administrators", {eva(*r)[0] for r in (("GET", path), ("POST", path, {}), ("PUT", path + "/default", {}), ("DELETE", path + "/" + own["id"]))} == {403})
    wrong = [{"primary": "red"}, {"--primary": "red;} body{display:none"}, {"--primary": "url(//x)"}, {"--primary": "</style>"}, {"--primary": 5}, ["--primary"]]
    check("designs: nothing but values", {admin("PUT", path + "/default", {"design": {"id": "x", "name": "x", "light": v, "dark": {}}})[0] for v in wrong} == {400})
    check("designs: default", admin("PUT", path + "/default", {"design": own})[1] == {"default": own["id"]}
          and config()["design"] == {"id": own["id"], "name": "Firma Muster", "light": vars_, "dark": {}})
    changed = admin("PUT", path + "/" + own["id"], dict(own, light={"--primary": "#aa0055"}))
    check("designs: default follows", changed[0] == 200 and config()["design"]["light"] == {"--primary": "#aa0055"} and len(admin("GET", path)[1]["designs"]) == 1)
    check("designs: deleted", admin("DELETE", path + "/" + own["id"])[0] == 200 and config()["design"] is None and admin("DELETE", path + "/" + own["id"])[0] == 404
          and admin("PUT", path + "/" + own["id"], own)[0] == 404)
    admin("PUT", path + "/default", {"design": dict(own, id="wald")})
    check("designs: a removed plugin leaves the standard design", config()["design"]["id"] == "wald" and admin("DELETE", "/cloud/plugins/designs")[0] == 200 and "design" not in config())

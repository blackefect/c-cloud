"""Plugin store: packages that add pages and API routes while the appliance is running.

A package is a folder <id>/ with
    plugin.json   id, name, version, description, icon, requires (version of the appliance) and
                  data (section of secrets.json that belongs to the plugin); "everyone": true if the
                  user interface loads the plugin for users without rights for the inventory, too
    backend.py    class Plugin(app) with `routes`: (method, path pattern, name of a method);
                  the methods are called like the handlers of server.py: (req, user, m, body, query);
                  public(), if there is one, adds to the configuration every visitor receives;
                  busy(), if there is one, says why the plugin must not be interrupted by an update now
    www/          files served at /plugins/<id>/; main.js describes pages and menu entries

Packages come with the appliance (app/plugins) or from the online catalogue: the same folder of the
public repository, which is only read when an administrator asks for it. Of two packages with the same
id the newer one is used; an older appliance ignores packages that require a later version.
"""

import contextlib
import importlib.util
import io
import json
import logging
import os
import re
import shutil
import ssl
import tarfile
import tempfile
import threading
import urllib.error
import urllib.request

from common import ApiError, JsonFile, now, version_key, write_file

log = logging.getLogger("pve-cloud")

ID = r"[a-z][a-z0-9-]{1,31}"
VERSION_RE = re.compile(r"\d{1,4}(\.\d{1,4}){1,3}")
MEMBER_RE = re.compile(r"[^/]+/app/plugins/(%s/(?:plugin\.json|backend\.py|www/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+))" % ID)
MAX_DOWNLOAD = 16 << 20
MAX_UNPACKED = 64 << 20
MAX_FILE = 1 << 20


def read_manifest(folder):
    """plugin.json of a package folder, None if there is no usable one."""
    try:
        with open(os.path.join(folder, "plugin.json"), "r", encoding="utf-8") as fh:
            data = json.load(fh)
        pid = os.path.basename(folder)
        texts = {k: data[k] for k in ("name", "version", "description", "icon", "requires")}
        if (data["id"] != pid or not re.fullmatch(ID, pid) or not all(isinstance(v, str) for v in texts.values())
                or not VERSION_RE.fullmatch(texts["version"]) or not VERSION_RE.fullmatch(texts["requires"])
                or not re.fullmatch(ID, data["data"]) or not os.path.isfile(os.path.join(folder, "backend.py"))):
            raise ValueError("invalid manifest")
        return dict(texts, id=pid, data=data["data"], everyone=data.get("everyone") is True, folder=folder)
    except FileNotFoundError:
        return None
    except (OSError, ValueError, KeyError, TypeError) as exc:
        log.error("plugin package %s: %s", folder, exc)
        return None


def packages(folder):
    """id -> manifest of all packages below a folder."""
    try:
        names = sorted(os.listdir(folder))
    except FileNotFoundError:
        return {}
    found = (read_manifest(os.path.join(folder, name)) for name in names if re.fullmatch(ID, name))
    return {m["id"]: m for m in found if m}


def download(url, limit=MAX_DOWNLOAD):
    try:
        with urllib.request.urlopen(url, timeout=30, context=ssl.create_default_context()) as resp:
            data = resp.read(limit + 1)
    except urllib.error.HTTPError as exc:
        raise ApiError(502, "Der Online-Katalog antwortet mit HTTP %d" % exc.code) from exc
    except (OSError, ValueError) as exc:
        raise ApiError(502, "Der Online-Katalog ist nicht erreichbar (%s)" % (getattr(exc, "reason", None) or exc)) from exc
    if len(data) > limit:
        raise ApiError(502, "Der Online-Katalog ist unerwartet groß")
    return data


def unpack(blob, target, wanted=MEMBER_RE):
    """Writes the wanted files of a repository archive (tar.gz) below `target`: by default the plugin packages, nothing else."""
    total = 0
    try:
        with tarfile.open(fileobj=io.BytesIO(blob), mode="r|gz") as tar:
            for member in tar:
                total += member.size
                if total > MAX_UNPACKED:
                    raise ValueError("archive too large")
                m = wanted.fullmatch(member.name)
                if not m or not member.isreg():
                    continue
                if member.size > MAX_FILE:
                    raise ValueError("%s too large" % member.name)
                write_file(os.path.join(target, *m.group(1).split("/")), tar.extractfile(member).read(), 0o600)
    except (tarfile.TarError, EOFError, OSError, ValueError) as exc:
        raise ApiError(502, "Der Online-Katalog ist beschädigt (%s)" % exc) from exc


class PluginStore:
    def __init__(self, app, bundled, state_dir, version, url):
        self.app = app  # class with the shared objects (server.Handler)
        self.version = version
        self.url = url
        self.vault = app.inv.secrets
        self.bundled = packages(bundled)
        self.dir = os.path.join(state_dir, "plugins")  # installed packages of the online catalogue
        self.catalog = os.path.join(state_dir, "plugin-catalog")  # everything the last download contained
        self.file = JsonFile(os.path.join(state_dir, "plugins.json"), {"installed": {}, "checked": None})
        self.lock = threading.RLock()
        self.active = {}  # id -> {manifest, plugin, routes}
        self.failed = {}  # id -> message
        self.routes = []
        if not os.path.exists(self.file.path):
            self._migrate()
        for pid in self.file.load()["installed"]:
            self._start(pid)

    def _migrate(self):
        """Functions that were part of the appliance before stay available if they are in use."""
        data = self.vault.load()
        installed = {pid: {"at": now(), "by": None} for pid, m in self.bundled.items() if data.get(m["data"])}
        self.file.save({"installed": installed, "checked": None})

    # ------------------------------------------------------------ packages
    def _newest(self, pid, *sources, version=None):
        """The newest package that fits the appliance (or another version of it)."""
        limit = version_key(version or self.version)
        fitting = [s[pid] for s in sources if pid in s and version_key(s[pid]["requires"]) <= limit]
        return max(fitting, key=lambda m: version_key(m["version"]), default=None)  # equal versions: the first source

    def _start(self, pid):
        """Loads the newest installed package. A faulty plugin must not keep the appliance from starting."""
        manifest = self._newest(pid, self.bundled, packages(self.dir))
        self.active.pop(pid, None)
        self.failed.pop(pid, None)
        try:
            if not manifest:
                raise ApiError(404, "Das Paket fehlt – bitte im Plugin-Store erneut laden")
            path = os.path.join(manifest["folder"], "backend.py")
            spec = importlib.util.spec_from_file_location("pve_cloud_plugin_" + pid.replace("-", "_"), path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            plugin = module.Plugin(self.app)
            routes = [(method, re.compile("^" + pattern + "$"), getattr(plugin, name), True) for method, pattern, name in plugin.routes]
            self.active[pid] = {"manifest": manifest, "plugin": plugin, "routes": routes}
        except Exception as exc:  # noqa: BLE001
            log.exception("plugin %s cannot be started", pid)
            self.failed[pid] = getattr(exc, "message", None) or "Das Plugin lässt sich nicht starten: %s" % exc
        self.routes = [route for entry in self.active.values() for route in entry["routes"]]

    # ------------------------------------------------------------ store
    def list(self):
        """All known plugins with their state."""
        with self.lock:
            state = self.file.load()
            catalog = packages(self.catalog)
            data = self.vault.load()
            rows = []
            for pid in sorted({*self.bundled, *catalog, *state["installed"]}):
                running = self.active.get(pid, {}).get("manifest")
                offer = self._newest(pid, self.bundled, catalog)
                info = running or offer or catalog.get(pid) or self.bundled.get(pid) or {}
                newer = offer and running and version_key(offer["version"]) > version_key(running["version"])
                rows.append(dict(
                    {k: info.get(k) for k in ("name", "description", "icon", "version", "requires")}, id=pid,
                    installed=state["installed"].get(pid), active=pid in self.active, error=self.failed.get(pid),
                    available=offer is not None, update=offer["version"] if newer else None,
                    online=pid not in self.bundled, entries=len(data.get(info.get("data")) or {})))
            return {"plugins": rows, "checked": state["checked"], "online": bool(self.url)}

    def updates(self, version=None):
        """Installed plugins and the version each of them can have now or with another version of the appliance."""
        with self.lock:
            catalog, rows = packages(self.catalog), []
            for pid in sorted(self.file.load()["installed"]):
                running = self.active.get(pid, {}).get("manifest")
                offer = self._newest(pid, self.bundled, catalog, version=version)
                newer = offer and (not running or version_key(offer["version"]) > version_key(running["version"]))
                rows.append({"id": pid, "name": (running or offer or {}).get("name") or pid, "version": running and running["version"], "update": offer["version"] if newer else None})
            return rows

    def update_all(self, actor):
        """Updates every installed plugin; messages of those that keep their version."""
        failed = {}
        for row in self.updates():
            if row["update"]:
                try:
                    self.install(row["id"], actor)
                except ApiError as exc:
                    failed[row["name"]] = exc.message
        return failed

    def need_idle(self, *pids):
        """Plugins (default: all) must not be replaced or stopped in the middle of their work."""
        for pid, entry in list(self.active.items()):
            text = (not pids or pid in pids) and hasattr(entry["plugin"], "busy") and entry["plugin"].busy()
            if text:
                raise ApiError(409, text)

    def installed(self, audit=True):
        """What the user interface has to load; without `audit` only plugins that are made for everyone."""
        return [{"id": pid, "version": entry["manifest"]["version"]} for pid, entry in sorted(self.active.items()) if audit or entry["manifest"]["everyone"]]

    def public(self):
        """What the plugins add to config.json, which is also read before the login."""
        out = {}
        for pid, entry in list(self.active.items()):
            if hasattr(entry["plugin"], "public"):
                try:
                    out.update(entry["plugin"].public())
                except Exception:  # noqa: BLE001
                    log.exception("plugin %s: public()", pid)
        return out

    def www(self, pid):
        entry = self.active.get(pid)
        return os.path.join(entry["manifest"]["folder"], "www") if entry else None

    def refresh(self):
        """Reads the online catalogue and returns the archive. Installed plugins only change with install()."""
        if not self.url:
            raise ApiError(409, "Der Online-Katalog ist in der Konfiguration abgeschaltet")
        blob = download(self.url)
        with self.lock:
            folder = os.path.dirname(self.catalog)
            fresh = tempfile.mkdtemp(prefix=".tmp-", dir=folder)
            try:
                unpack(blob, fresh)
                if not packages(fresh):
                    raise ApiError(502, "Der Online-Katalog enthält keine Plugins")
                shutil.rmtree(self.catalog, ignore_errors=True)
                os.rename(fresh, self.catalog)
            finally:
                shutil.rmtree(fresh, ignore_errors=True)
            with self.file.lock:
                self.file.save(dict(self.file.load(), checked=now()))
        return blob

    def install(self, pid, actor):
        """Installs a plugin or updates it to the newest known version."""
        with self.lock:
            offer = self._newest(pid, self.bundled, packages(self.catalog))
            if not offer:
                raise ApiError(404, "Dieses Plugin gibt es nicht oder es braucht eine neuere Version der Appliance")
            self.need_idle(pid)
            target = os.path.join(self.dir, pid)
            loaded = offer is not self.bundled.get(pid)
            if loaded:
                os.makedirs(self.dir, exist_ok=True)
                fresh = tempfile.mkdtemp(prefix=".tmp-", dir=self.dir)
                try:
                    shutil.copytree(offer["folder"], fresh, dirs_exist_ok=True)
                    shutil.rmtree(target, ignore_errors=True)
                    os.rename(fresh, target)
                finally:
                    shutil.rmtree(fresh, ignore_errors=True)
            self._start(pid)
            if pid in self.failed:
                error = self.failed[pid]
                if loaded:
                    shutil.rmtree(target, ignore_errors=True)  # back to the version of the appliance, if there is one
                if pid in self.file.load()["installed"]:
                    self._start(pid)
                raise ApiError(500, error)
            with self.file.lock:
                state = self.file.load()
                state["installed"][pid] = {"at": now(), "by": actor}
                self.file.save(state)
        log.info("plugin %s %s installed by %s", pid, offer["version"], actor)

    def remove(self, pid, data, actor):
        """Removes a plugin; `data`: also what it has stored (addresses, keys, assignments)."""
        with self.lock:
            with self.file.lock:
                state = self.file.load()
                if state["installed"].pop(pid, None) is None:
                    raise ApiError(404, "Dieses Plugin ist nicht installiert")
                self.file.save(state)
            entry = self.active.pop(pid, None)
            self.failed.pop(pid, None)
            self.routes = [route for e in self.active.values() for route in e["routes"]]
            section = (entry or {}).get("manifest", self.bundled.get(pid) or {}).get("data")
            if data and section:
                with self.vault.lock:
                    secrets = self.vault.load()
                    if secrets.pop(section, None) is not None:
                        self.vault.save(secrets)
            with contextlib.suppress(FileNotFoundError):
                shutil.rmtree(os.path.join(self.dir, pid))
        log.info("plugin %s removed by %s%s", pid, actor, " with its data" if data else "")

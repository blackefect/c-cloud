"""Updates started in the user interface: the appliance itself and its plugins.

The archive of the online catalogue is the public repository, so it also contains the current version of
the appliance. A newer one is unpacked to /data/software/<version>/ (the image is read-only and there is no
access to Docker); launcher.py, the entry point of the container, starts it after the process was replaced.
Before that the version has to start once with a copy of the data, and if it does not come up afterwards
the launcher returns to the one before. The image is only needed again if a version requires another
base (IMAGE in server.py is higher than PVE_CLOUD_IMAGE of the Dockerfile).
"""

import contextlib
import logging
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading

import appliance
import launcher
from common import ApiError, now, version_key
from launcher import constant
from pluginstore import unpack

log = logging.getLogger("pve-cloud")

FILES = re.compile(r"[^/]+/app/((?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+)")
GITHUB = re.compile(r"https://codeload\.github\.com/([\w.-]+/[\w.-]+)/tar\.gz/refs/heads/([\w./-]+)")
PROBE_LIMIT = 90  # seconds


class Updates:
    def __init__(self, store, state_dir, version):
        self.store, self.state_dir, self.version = store, state_dir, version
        self.folder, self.file = launcher.software(state_dir)
        self.launcher = os.environ.get("PVE_CLOUD_LAUNCHER")  # not set: started without it, updates are up to the host
        self.image = constant(os.path.dirname(self.launcher), "VERSION") if self.launcher else None
        self.lock = threading.Lock()
        self.started = now()

    @contextlib.contextmanager
    def _alone(self):
        if not self.lock.acquire(blocking=False):
            raise ApiError(409, "Es läuft bereits eine Suche oder Aktualisierung")
        try:
            yield
        finally:
            self.lock.release()

    def _save(self, **values):
        with self.file.lock:
            self.file.save(dict(self.file.load(), **values))

    def ready(self):
        """The server is listening: this version works."""
        signal.alarm(0)
        try:
            if self.file.load()["starts"]:
                self._save(starts=0)
            self._clean()
        except OSError as exc:
            log.error("%s: %s", self.file.path, exc)

    def _clean(self):
        """Keeps the running version, the one before and the one that can be installed."""
        state = self.file.load()
        if state["offer"] and version_key(state["offer"]["version"]) <= version_key(self.version):
            self._save(offer=None)
            state["offer"] = None
        keep = {"state.json", state["active"], state["previous"], (state["offer"] or {}).get("version")}
        for name in set(os.listdir(self.folder) if os.path.isdir(self.folder) else ()) - keep:
            shutil.rmtree(os.path.join(self.folder, name), ignore_errors=True)

    # ------------------------------------------------------------ state
    def _back(self, state):
        """Version before the last update, None if there is no way back."""
        if not self.launcher or not state["active"]:
            return None  # the version of the image is running
        return state["previous"] or self.image

    def status(self):
        state, store = self.file.load(), self.store
        offer, failed = state["offer"], state["failed"]
        github = GITHUB.fullmatch(store.url)
        return {
            "version": self.version, "image": self.image, "started": self.started, "checked": store.file.load()["checked"], "online": bool(store.url),
            "offer": offer and offer["version"], "blocked": self._blocked(offer) if offer else None,
            "previous": self._back(state), "updated": state["updated"],
            "failed": failed if failed and version_key(failed["version"]) > version_key(self.version) else None,
            "plugins": store.updates(offer["version"] if offer and not self._blocked(offer) else None),
            "source": {"repo": github.group(1), "branch": github.group(2)} if github else None,
        }

    def _blocked(self, offer):
        """Why the offered version cannot be installed from here: "host" or "image", None if it can."""
        if not self.launcher:
            return "host"
        return "image" if int(offer["image"]) > int(os.environ.get("PVE_CLOUD_IMAGE") or 0) else None

    # ------------------------------------------------------------ actions
    def check(self):
        """Loads what the source offers; nothing that is running changes."""
        with self._alone():
            blob = self.store.refresh()
            os.makedirs(self.folder, mode=0o700, exist_ok=True)
            fresh = tempfile.mkdtemp(prefix=".tmp-", dir=self.folder)
            try:
                unpack(blob, fresh, FILES)
                version = constant(fresh, "VERSION")
                offer = None
                if version and version_key(version) > version_key(self.version):
                    offer = {"version": version, "image": constant(fresh, "IMAGE") or "1"}
                    target = os.path.join(self.folder, version)
                    shutil.rmtree(target, ignore_errors=True)
                    os.rename(fresh, target)
                self._save(offer=offer)
            finally:
                shutil.rmtree(fresh, ignore_errors=True)
            self._clean()

    def install(self, actor):
        """Prepares the offered version; the caller restarts the process."""
        with self._alone():
            state = self.file.load()
            offer = state["offer"]
            if not offer or constant(os.path.join(self.folder, offer["version"]), "VERSION") != offer["version"]:
                raise ApiError(409, "Es ist keine neuere Version geladen – bitte zuerst nach Updates suchen")
            if self._blocked(offer):
                raise ApiError(409, "Version %s lässt sich nur auf dem Docker-Host mit deploy.sh installieren" % offer["version"])
            self._switch(offer["version"], actor, previous=state["active"], offer=offer)
            return offer["version"]

    def back(self, actor):
        """Prepares the version before the last update; the caller restarts the process."""
        with self._alone():
            state = self.file.load()
            version = self._back(state)
            if not version:
                raise ApiError(409, "Es gibt keine vorherige Version")
            # the version that is left can be installed again
            self._switch(version, actor, previous=None, offer=state["offer"] or {"version": self.version, "image": constant(os.path.dirname(__file__), "IMAGE")})
            return version

    def _switch(self, version, actor, **state):
        self.store.need_idle()
        folder = os.path.join(self.folder, version)
        if version == self.image:
            version, folder = None, os.path.dirname(self.launcher)
        self._probe(folder)
        self._save(active=version, starts=0, failed=None, deployed=launcher.deployed(), updated={"from": self.version, "at": now(), "by": actor}, **state)
        log.warning("%s changes the version from %s to %s", actor, self.version, version or self.image)

    def _probe(self, folder):
        """The version has to start with a copy of the data (server.py --check)."""
        with tempfile.TemporaryDirectory(prefix=".tmp-", dir=self.folder) as copy:
            for name in appliance.STATE_FILES:
                with contextlib.suppress(FileNotFoundError):
                    shutil.copyfile(os.path.join(self.state_dir, name), os.path.join(copy, name))
            if os.path.isdir(self.store.dir):
                shutil.copytree(self.store.dir, os.path.join(copy, "plugins"))
            try:
                res = subprocess.run([sys.executable, "-I", os.path.join(folder, "server.py"), "--check"], env=dict(os.environ, PVE_CLOUD_STATE_DIR=copy),
                                     stdin=subprocess.DEVNULL, capture_output=True, timeout=PROBE_LIMIT, check=False)
                error = None if res.returncode == 0 else res.stderr.decode(errors="replace").strip() or "Status %d" % res.returncode
            except (OSError, subprocess.TimeoutExpired) as exc:
                error = str(exc)
        if error:
            log.error("the other version does not start: %s", error)
            raise ApiError(500, "Der Probestart ist fehlgeschlagen, es wurde nichts geändert (%s)" % error.splitlines()[-1][:300])

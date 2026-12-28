"""Devices beside Proxmox VE that plugins connect to. Addresses and credentials are kept in secrets.json (section `id`)."""

import logging
import re
import secrets
import threading

import pve
from common import ApiError, latin1, now

log = logging.getLogger("pve-cloud")

HOST = re.compile(r"[a-z0-9.-]{1,253}|[0-9a-f:]{2,39}")


class Registry:
    id = title = ""
    port = 443
    shown = ("name", "host", "port", "fingerprint", "version")  # what the browser receives of an entry

    def __init__(self, app):
        self.vault = app.inv.secrets
        self._lock = threading.Lock()

    # ---- for plugins
    def save(self, key, body, actor):
        """Checks the data of a request, connects to the device and calls store(); key None: a new device."""
        raise NotImplementedError

    def forget(self, key):
        """Called after an entry was removed."""

    def known(self, _entry):
        """Networks and addresses a device knows, for the plugin "netmap" (rows: see its backend.py)."""
        return [], []

    def handle(self, req, user, m, body, _q):
        """Handler for the registered devices; without an id: list or add."""
        req.need(user, *(("Sys.Audit", "Sys.Modify") if req.method == "GET" else ("Sys.Modify",)))
        key = m.group(1) or None
        if req.method == "GET":
            return self.list()
        if req.method == "DELETE":
            self.remove(key, user)
            self.forget(key)
            return {"removed": True}
        return self.save(key, body, user)

    # ---- entries

    def entries(self):
        """The registered devices; plugins may keep other things in their section."""
        return {key: e for key, e in self.vault.load().get(self.id, {}).items() if isinstance(e, dict) and "host" in e}

    def entry(self, key):
        entry = self.entries().get(key)
        if entry is None:
            raise ApiError(404, "%s ist nicht mehr eingetragen" % self.title)
        return dict(entry, id=key)

    def public(self, key, entry):
        return dict({k: entry.get(k) for k in self.shown}, id=key)

    def list(self):
        return sorted((self.public(key, e) for key, e in self.entries().items()), key=lambda e: e["name"].casefold())

    def _update(self, key, change):
        """change(entries, entry) modifies the stored data; entry is None for a new or removed one."""
        with self.vault.lock:
            data = self.vault.load()
            entries = data.setdefault(self.id, {})
            change(entries, entries.get(key))
            self.vault.save(data)

    def address(self, body, old, pinned=True):
        """Checked name, host, port and fingerprint of a request; fields that are not given stay as they are."""
        new = {k: body.get(k, old.get(k)) for k in ("name", "host", "port", "fingerprint")}
        host = str(new["host"] or "").strip().lower()
        name = str(new["name"] or "").strip() or host
        try:
            port = int(new["port"] or self.port)
        except (TypeError, ValueError):
            port = 0
        if not HOST.fullmatch(host) or host.startswith("-") or not 1 <= port <= 65535 or len(name) > 80:
            raise ApiError(400, "Ungültige Adresse, Port oder Anzeigename")
        return {"name": name, "host": host, "port": port, "fingerprint": pve.normalize_fingerprint(new["fingerprint"]) if pinned else None}

    def store(self, key, entry, actor):
        """Adds an entry (key None) or changes one; returns what the browser may see."""
        new, key = key is None, key or secrets.token_hex(6)

        def change(entries, current):
            if any((e.get("host"), e.get("port")) == (entry["host"], entry["port"]) for i, e in entries.items() if i != key):
                raise ApiError(409, "%s ist bereits eingetragen" % entry["host"])
            if not new and current is None:
                raise ApiError(404, "%s ist nicht mehr eingetragen" % self.title)
            entries[key] = dict(current or {"added": now()}, **entry)

        self._update(key, change)
        log.info("%s %s (%s) %s by %s", self.id, latin1(entry["name"]), entry["host"], "added" if new else "changed", actor)
        return self.public(key, entry)

    def remove(self, key, actor):
        self.entry(key)
        self._update(key, lambda entries, _entry: entries.pop(key, None))
        log.info("%s %s removed by %s", self.id, key, actor)

    def log(self, m, what, actor):
        """Notes a change on the device of a request."""
        log.info("%s %s: %s by %s", self.id, self.entry(m.group(1))["host"], latin1(what), actor)

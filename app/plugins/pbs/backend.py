"""Proxmox Backup Server: datastores, backups and tasks of registered servers.

Addresses and API tokens are kept in secrets.json (section "pbs"); the token never reaches the browser.
"""

import re
import urllib.parse

import pve
from common import ApiError
from registry import Registry

SERVER = "/cloud/pbs/([^/]+)"


def text(body, key):
    return str(body.get(key) or "").strip()


class Plugin(Registry):
    id, title, port = "pbs", "Der Backup Server", 8007
    shown = Registry.shown + ("stores",)
    routes = [
        ("GET", "/cloud/pbs()", "handle"), ("POST", "/cloud/pbs()", "handle"), ("PUT", SERVER, "handle"), ("DELETE", SERVER, "handle"),
        ("GET", SERVER + "/check", "check"),
        ("POST", SERVER + "/attach", "attach"),
        ("GET", SERVER + "/(snapshots|status|tasks)", "admin"),
        ("POST", SERVER + "/(verify|gc)", "admin"),
    ]

    @staticmethod
    def call(entry, method, path, params=None, timeout=30):
        return pve.request(entry["host"], entry["port"], entry["fingerprint"], method, path, params,
                           auth="PBSAPIToken=%s:%s" % (entry["token"], entry["secret"]), timeout=timeout)

    def state(self, entry):
        """Version and datastores of a server that answers."""
        rows = self.call(entry, "GET", "/admin/datastore", timeout=12)
        if not isinstance(rows, list) or any(not isinstance(r, dict) or not isinstance(r.get("store"), str) for r in rows):
            raise ApiError(502, "Keine gültige Datastore-Liste vom Backup Server erhalten")
        try:
            about = self.call(entry, "GET", "/version", timeout=12) or {}
        except pve.PveError:  # only for display
            about = {}
        return {"version": ".".join(str(about[k]) for k in ("version", "release") if about.get(k)) or None, "stores": sorted(r["store"] for r in rows)}

    def save(self, key, body, actor):
        old = self.entry(key) if key else {}
        entry = dict(self.address(body, old), token=text(body, "token") or old.get("token", ""), secret=text(body, "secret") or old.get("secret", ""))
        if not re.fullmatch(r"[A-Za-z0-9_.+-]+@[A-Za-z0-9_.-]+![A-Za-z0-9_.-]+", entry["token"]) or not re.fullmatch(r"[!-~]{1,512}", entry["secret"]):
            raise ApiError(400, "Bitte eine vollständige PBS-Token-ID und das zugehörige Secret eingeben")
        return self.store(key, dict(entry, **self.state(entry)), actor)

    def check(self, req, user, m, _body, _q):
        """Whether the server answers; notes a new version and new datastores."""
        req.need(user, "Sys.Audit", "Sys.Modify")
        entry = self.entry(m.group(1))
        state = self.state(entry)
        if state != {k: entry.get(k) for k in state}:
            self._update(entry["id"], lambda _all, stored: stored and stored.update(state))
        return state

    def attach(self, req, user, m, body, _q):
        """Adds a datastore as a storage of a connection."""
        req.need(user, "Sys.Modify")
        entry = self.entry(m.group(1))
        cid, store, storage = str(body.get("connection") or ""), body.get("datastore"), text(body, "storage")
        if cid not in req.inv.specs() or store not in self.state(entry)["stores"] or not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_.-]{0,63}", storage):
            raise ApiError(400, "Verbindung, Datastore und Speicher-ID prüfen")
        req.user_call(cid, user, "POST", "/storage", {
            "type": "pbs", "content": "backup", "storage": storage, "datastore": store,
            "server": entry["host"], "port": entry["port"], "fingerprint": entry["fingerprint"],
            "username": entry["token"], "password": entry["secret"], "namespace": text(body, "namespace") or None})
        return {"added": True}

    def admin(self, req, user, m, body, query):
        # The stored token can see backups outside a tenant's PVE scope.
        req.need(user, "Sys.Modify")
        entry, action = self.entry(m.group(1)), m.group(2)
        if action == "tasks":
            fields = ("worker-type", "worker-id", "starttime", "endtime", "status")
            rows = self.call(entry, "GET", "/nodes/localhost/tasks", {"limit": 25})
            return [{k: row.get(k) for k in fields} for row in rows or []]
        args = body if req.method == "POST" else dict(urllib.parse.parse_qsl(query))
        store = args.get("store")
        if store not in entry["stores"] or not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*", store):
            raise ApiError(400, "Unbekannter Datastore. Bitte die Seite neu laden.")
        path = "/admin/datastore/%s/%s" % (store, action)
        params = {"ns": args.get("ns") or None}
        if action == "status":
            return self.call(entry, "GET", path)
        if action == "snapshots":
            fields = ("backup-type", "backup-id", "backup-time", "size", "comment", "protected", "verification")
            return [{k: row.get(k) for k in fields} for row in self.call(entry, "GET", path, params) or []]
        if action == "gc":
            params = {}
        else:  # verify
            params["ignore-verified"] = 0
            if "snapshot" in body:
                snap, fields = body["snapshot"], ("backup-type", "backup-id", "backup-time")
                if not isinstance(snap, dict) or not all(snap.get(k) for k in fields):
                    raise ApiError(400, "Unvollständige Snapshot-Angabe")
                params.update({k: snap[k] for k in fields})
        return {"upid": self.call(entry, "POST", path, params)}

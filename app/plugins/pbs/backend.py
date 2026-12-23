"""Proxmox Backup Server: datastores, backups and tasks of registered servers.

Addresses and API tokens are kept in secrets.json (section "pbs"); the token never reaches the browser.
"""

import re
import secrets
import urllib.parse

import pve
from common import ApiError, now

SERVER = "/cloud/pbs/([^/]+)"


def text(body, key):
    return str(body.get(key) or "").strip()


class Plugin:
    routes = [
        ("GET", "/cloud/pbs", "list"),
        ("POST", "/cloud/pbs", "add"),
        ("DELETE", SERVER, "delete"),
        ("POST", SERVER + "/(refresh|attach)", "refresh"),
        ("GET", SERVER + "/(snapshots|status|tasks)", "admin"),
        ("POST", SERVER + "/(verify|gc)", "admin"),
    ]

    def __init__(self, app):
        self.vault = app.inv.secrets

    def servers(self):
        return self.vault.load().get("pbs", {})

    def entry(self, m):
        entry = self.servers().get(m.group(1))
        if not entry:
            raise ApiError(404, "Backup Server nicht gefunden")
        return entry

    @staticmethod
    def call(entry, method, path, params=None, timeout=30):
        return pve.request(entry["host"], entry["port"], entry["fingerprint"], method, path, params,
                           auth="PBSAPIToken=%s:%s" % (entry["token"], entry["secret"]), timeout=timeout)

    def stores(self, entry):
        rows = self.call(entry, "GET", "/admin/datastore", timeout=12)
        if not isinstance(rows, list) or any(not isinstance(r, dict) or not isinstance(r.get("store"), str) for r in rows):
            raise ApiError(502, "Keine gültige Datastore-Liste vom Backup Server erhalten")
        return sorted(r["store"] for r in rows)

    def list(self, req, user, _m, _body, _q):
        req.need(user, "Sys.Audit", "Sys.Modify")
        return [dict({k: row[k] for k in ("name", "host", "port", "stores", "checked")}, id=key) for key, row in self.servers().items()]

    def add(self, req, user, _m, body, _q):
        req.need(user, "Sys.Modify")
        host, token, secret = text(body, "host").lower(), text(body, "token"), text(body, "secret")
        port = int(body.get("port") or 8007)
        name = text(body, "name") or host
        if not re.fullmatch(r"[a-z0-9.-]{1,253}|[0-9a-f:]{2,39}", host) or not 1 <= port <= 65535 or len(name) > 80:
            raise ApiError(400, "Ungültige Adresse, Port oder Anzeigename")
        if not re.fullmatch(r"[A-Za-z0-9_.+-]+@[A-Za-z0-9_.-]+![A-Za-z0-9_.-]+", token) or not re.fullmatch(r"[!-~]{1,512}", secret):
            raise ApiError(400, "Bitte eine vollständige PBS-Token-ID und das zugehörige Secret eingeben")
        entry = {"name": name, "host": host, "port": port, "token": token, "secret": secret,
                 "fingerprint": pve.normalize_fingerprint(body.get("fingerprint")), "checked": now()}
        entry["stores"] = self.stores(entry)
        with self.vault.lock:
            data = self.vault.load()
            servers = data.setdefault("pbs", {})
            if any((v["host"], v["port"]) == (host, port) for v in servers.values()):
                raise ApiError(409, "Dieser Backup Server ist bereits eingetragen")
            servers[secrets.token_hex(12)] = entry
            self.vault.save(data)
        return {"added": True}

    def delete(self, req, user, m, _body, _q):
        req.need(user, "Sys.Modify")
        self.entry(m)
        with self.vault.lock:
            data = self.vault.load()
            data["pbs"].pop(m.group(1), None)
            self.vault.save(data)
        return {"removed": True}

    def refresh(self, req, user, m, body, _q):
        """Reads the datastores again; "attach" also adds one as a storage of a connection."""
        req.need(user, "Sys.Modify")
        entry = self.entry(m)
        stores = self.stores(entry)
        with self.vault.lock:
            data = self.vault.load()
            if m.group(1) not in data["pbs"]:
                raise ApiError(404, "Backup Server wurde entfernt")
            data["pbs"][m.group(1)].update(stores=stores, checked=now())
            self.vault.save(data)
        if m.group(2) == "attach":
            cid, store, storage = str(body.get("connection") or ""), body.get("datastore"), text(body, "storage")
            if cid not in req.inv.specs() or store not in stores or not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_.-]{0,63}", storage):
                raise ApiError(400, "Verbindung, Datastore und Speicher-ID prüfen")
            req.user_call(cid, user, "POST", "/storage", {
                "type": "pbs", "content": "backup", "storage": storage, "datastore": store,
                "server": entry["host"], "port": entry["port"], "fingerprint": entry["fingerprint"],
                "username": entry["token"], "password": entry["secret"], "namespace": text(body, "namespace") or None})
        return {"stores": stores}

    def admin(self, req, user, m, body, query):
        # The stored token can see backups outside a tenant's PVE scope.
        req.need(user, "Sys.Modify")
        entry, action = self.entry(m), m.group(2)
        if action == "tasks":
            fields = ("worker-type", "worker-id", "starttime", "endtime", "status")
            rows = self.call(entry, "GET", "/nodes/localhost/tasks", {"limit": 25})
            return [{k: row.get(k) for k in fields} for row in rows or []]
        args = body if req.method == "POST" else dict(urllib.parse.parse_qsl(query))
        store = args.get("store")
        if store not in entry["stores"] or not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]*", store):
            raise ApiError(400, "Unbekannter Datastore. Bitte die Verbindung aktualisieren.")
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

"""Firewalls beside Proxmox VE: the common part of the plugins for pfSense and OPNsense.

A plugin translates the objects of its product into a common form (that of the pfSense REST API):
    rules     type, interface [names], ipprotocol, protocol, icmptype [..], source, source_port, destination,
              destination_port, descr, disabled, log, gateway, sched, floating, quick, direction
    forwards  interface, ipprotocol, protocol, source, destination, destination_port, target, local_port, …
Addresses are "any", "(self)", an interface (its network), "<interface>:ip", an alias or a literal one, inverted by
a leading "!"; port ranges are written "a:b".

Every row carries `rev`, a hash of its content: a change is only sent if the object the user saw is still there.
Rules also carry `key`, an identifier that survives changes; the instances a rule was linked to are stored under it.
"""

import concurrent.futures
import contextlib
import hashlib
import ipaddress
import json
import logging
import re
import secrets
import threading
import time
import urllib.parse

import pve
from common import ApiError, latin1
from networks import interface
from registry import Registry

log = logging.getLogger("pve-cloud")

GUEST = re.compile(r"[a-z0-9][a-z0-9-]{0,63}/(qemu|lxc)/[1-9]\d{2,8}")
MOVES = {"up": lambda pos, last: pos - 1, "down": lambda pos, last: pos + 1, "top": lambda pos, last: 0, "bottom": lambda pos, last: last}


class Kind:
    """A type of object: the fields that may be written (none: only read) and what else tells objects apart."""

    def __init__(self, area=None, fields="", identity="", **api):
        self.area = area  # group of changes that is applied together, None = active at once
        self.fields = tuple(fields.split())
        self.identity = tuple(identity.split())
        self.api = api  # where the driver finds the objects

    def rev(self, row):
        content = {k: row.get(k) for k in self.fields + self.identity}
        return hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()[:24]


class Firewalls(Registry):
    """The registered firewalls of one product."""

    credentials = {}  # name -> label
    kinds = {}
    areas = ()  # in the order in which they are applied

    def __init__(self, app):
        super().__init__(app)
        self._write_locks = {}
        self._denied = {}  # id -> rejected credentials; more attempts would get the appliance blocked
        base, one = "/cloud/" + self.id, "/cloud/%s/([0-9a-f]+)" % self.id
        self.routes = [("GET", base + "()", "handle"), ("POST", base + "()", "handle"), ("PUT", one, "handle"), ("DELETE", one, "handle")]
        self.routes += [(method, one + "/([a-z]+)", "handle_objects") for method in ("GET", "POST", "PUT", "DELETE")]

    # ------------------------------------------------------------ driver
    def headers(self, entry):
        raise NotImplementedError

    def result(self, status, reason, answer, path):
        """Payload of an answer; raises PveError for a refusal."""
        raise NotImplementedError

    def version(self, entry, timeout=20):
        """Version of the firewall. Also the check whether it answers."""
        raise NotImplementedError

    def features(self, _entry):
        """What this firewall can do, for the user interface."""
        return {}

    def state(self, entry):
        """Overview: {part: value or PveError}."""
        raise NotImplementedError

    def read(self, entry, name):
        """Rows of a kind in the common form, each with an `id`."""
        raise NotImplementedError

    def create(self, entry, name, values, body):
        """Adds an object and returns its `key`; body["top"]: in front of its peers."""
        raise NotImplementedError

    def update(self, entry, name, row, changes):
        raise NotImplementedError

    def delete(self, entry, name, row):
        raise NotImplementedError

    def move(self, entry, name, row, peers, pos):
        """Moves an object to the place of peers[pos]."""
        raise NotImplementedError

    def control(self, entry, row, action):
        """Starts, stops or restarts a service."""
        raise NotImplementedError

    def activate(self, entry, area):
        """Applies the saved changes of an area."""
        raise NotImplementedError

    # ------------------------------------------------------------ requests of the user interface
    def handle_objects(self, req, user, m, body, _q):
        req.need(user, *(("Sys.Audit", "Sys.Modify") if req.method == "GET" else ("Sys.Modify",)))
        fid, name = m.groups()
        if req.method == "GET":
            if name in ("check", "overview", "pending"):
                return getattr(self, name)(fid)
            entry = self.entry(fid)
            return self.features(entry) if name == "features" else self.rows(entry, name)
        if req.method == "POST" and name == "apply":
            return self.apply(fid, body.get("groups"), user)
        if req.method == "POST" and name == "services":
            return self.service(fid, body, user)
        action = {"POST": "create", "DELETE": "delete", "PUT": "move" if "move" in body else "update"}[req.method]
        return self.write(fid, name, action, body, user)

    # ------------------------------------------------------------ inventory
    def save(self, fid, body, actor):
        """Adds a firewall (fid None) or changes the given fields of one – only if it answers."""
        old = self.entry(fid) if fid else {}
        entry = self.address(body, old)
        for field, label in self.credentials.items():
            entry[field] = str(body.get(field) or "").strip() or old.get(field, "")
            if not re.fullmatch(r"[!-~]{16,256}", entry[field]):
                raise ApiError(400, "Bitte %s vollständig eingeben" % label, {field: "ungültig"})
        entry["version"] = self.version(entry)
        saved = self.store(fid, entry, actor)
        self._denied.pop(saved["id"], None)
        return saved

    # ------------------------------------------------------------ API
    def call(self, entry, method, path, data=None, timeout=20):
        fid, secret = entry.get("id"), [entry[k] for k in self.credentials]
        if fid and self._denied.get(fid) == secret:
            raise pve.PveError(401, "%s hat den API-Schlüssel abgelehnt – bitte unter „Verbindung bearbeiten“ einen gültigen hinterlegen" % self.title)
        headers, raw = self.headers(entry), None
        if method == "GET":
            path += "?" + urllib.parse.urlencode(data) if data else ""
        else:
            headers["Content-Type"] = "application/json"
            raw = json.dumps(data or {}).encode()
        status, reason, answer = pve.exchange(entry["host"], entry["port"], entry["fingerprint"], method, path, raw, headers, timeout)
        if status == 401:
            if fid:
                self._denied[fid] = secret
            raise pve.PveError(401, "%s hat den API-Schlüssel abgelehnt" % self.title)
        return self.result(status, reason, answer, path)

    def parallel(self, entry, paths):
        """Answers (or PveError) of several reads by name."""
        def read(path):
            try:
                return self.call(entry, "GET", path)
            except pve.PveError as exc:
                return exc
        with concurrent.futures.ThreadPoolExecutor(4) as pool:
            return dict(zip(paths, pool.map(read, paths.values())))

    def _current(self, fid):
        """(entry, version) of a firewall that answers; notes a new version."""
        entry = self.entry(fid)
        version = self.version(entry)
        if version != entry.get("version"):
            self._update(fid, lambda _all, stored: stored and stored.update(version=version))
        return entry, version

    def check(self, fid):
        """Whether the firewall answers, with its version and the areas that wait for being applied."""
        return {"version": self._current(fid)[1], "pending": self.pending(fid)}

    def overview(self, fid):
        """State of the firewall. Parts that the key must not read are missing and explained in `errors`."""
        entry, version = self._current(fid)
        res = {"version": version, "errors": {}}
        for part, value in self.state(entry).items():
            if isinstance(value, pve.PveError):
                res["errors"][part] = value.message
            else:
                res[part] = value
        return res

    def known(self, entry):
        """For the plugin "netmap": the networks of the firewall with their DHCP ranges, its addresses and its DHCP clients."""
        def rows(name):
            try:
                return self.read(entry, name)
            except (ApiError, pve.PveError):
                if name == "interfaces":
                    raise
                return []
        with concurrent.futures.ThreadPoolExecutor(5) as pool:
            ifs, servers, mappings, leases, vlans = pool.map(rows, ("interfaces", "dhcp", "mappings", "leases", "vlans"))
        ifs, current = [i for i in ifs if i.get("enable")], []
        if any(i.get("dialin") or i.get("typev4") not in ("static", "none") for i in ifs):
            with contextlib.suppress(ApiError, pve.PveError):
                current = self.overview(entry["id"]).get("interfaces") or []

        def ipv4(text):
            return isinstance(text, str) and re.fullmatch(r"\d+(\.\d+){3}", text)

        link, networks, hosts = "#/%s/%s/" % (self.id, entry["id"]), [], []
        for i in ifs:
            fixed = i.get("typev4") == "static" and i.get("ipaddr")
            address = interface("%s/%s" % (i["ipaddr"], i.get("subnet")) if fixed else next((c.get("address") for c in current if c.get("if") == i.get("if")), None))
            if not address or not ipv4(address[0]):
                continue
            net = ipaddress.ip_network("%s/%s" % address, strict=False)
            dhcp = [s for s in servers if s.get("enable") and interface(s.get("range_from")) and ipaddress.ip_address(s["range_from"]) in net]
            tag = next((v.get("tag") for v in vlans if v.get("name") == i.get("if")), None) or next(iter(re.findall(r"\.(\d+)$", str(i.get("if")))), None)
            vlan, where = int(tag) if tag else None, "%s · %s" % (self.title, entry["name"])
            if net.num_addresses > 1:
                own = dhcp or fixed and not i.get("gateway") and i.get("id") != "wan"  # no way out here: the firewall is the way out
                networks.append({"cidr": str(net), "name": i.get("descr"), "where": where, "vlan": vlan, "pool": [[s["range_from"], s.get("range_to") or s["range_from"]] for s in dhcp],
                                 "gateway": next((s["gateway"] for s in dhcp if ipv4(s.get("gateway"))), address[0] if own else None)})
            hosts.append({"ip": address[0], "name": entry["name"], "kind": "firewall", "id": "%s/%s" % (self.id, entry["id"]), "detail": "%s · %s" % (self.title, i.get("descr")), "vlan": vlan, "href": link + "interfaces"})
        for kind, text, found in (("reservation", "Reservierung", [(m.get("ipaddr"), m) for m in mappings]), ("lease", "DHCP", [(x.get("ip"), x) for x in leases if x.get("state") == "active"])):
            hosts += [{"ip": ip, "mac": row.get("mac"), "name": row.get("hostname") or row.get("descr") or row.get("mac") or "", "kind": kind, "detail": "%s · %s" % (text, entry["name"]),
                       "href": link + "dhcp"} for ip, row in found if ip]
        return networks, hosts

    # ------------------------------------------------------------ objects
    def kind(self, name, write=False):
        kind = self.kinds.get(name)
        if kind is None or (write and not kind.fields):
            raise ApiError(404, "Diese Funktion gibt es für %s nicht" % self.title)
        return kind

    def rows(self, entry, name):
        kind = self.kind(name)
        rows = self.read(entry, name)
        links = entry.get("links") or {}
        for row in rows:
            row["rev"] = kind.rev(row)
            if name == "rules":
                row["guests"] = [{"key": k, "name": v} for k, v in (links.get(row.get("key")) or {}).items()]
        return rows

    @staticmethod
    def _find(rows, ref):
        """The object the user saw: at its old position or – unambiguously – at a new one."""
        same = [row for row in rows if row["rev"] == ref.get("rev") and row.get("parent_id") == ref.get("parent_id")]
        hit = [row for row in same if row["id"] == ref.get("id")] or same
        if len(hit) != 1:
            raise ApiError(409, "Der Eintrag wurde inzwischen auf der Firewall geändert oder entfernt – bitte neu laden")
        return hit[0]

    @staticmethod
    def peers(rows, row):
        """Rows among which the order matters: rules of one interface, floating rules, all port forwards."""
        def group(r):
            return "floating" if r.get("floating") else isinstance(r.get("interface"), list) and "floating" in r and r["interface"]
        return [r for r in rows if group(r) == group(row) and not r.get("fixed")]

    def _write_lock(self, fid):
        with self._lock:
            return self._write_locks.setdefault(fid, threading.RLock())

    def write(self, fid, name, action, body, actor):
        """action: create, update, delete or move ("up"/"down"/"top"/"bottom" in body["move"])."""
        kind = self.kind(name, write=True)
        values = body.get("values") if isinstance(body.get("values"), dict) else {}
        values = {k: v for k, v in values.items() if k in kind.fields}
        guests = self._guests(body["guests"]) if name == "rules" and body.get("guests") is not None else None
        with self._write_lock(fid):
            entry = self.entry(fid)
            if action == "create":
                key = self.create(entry, name, values, body)
            else:
                rows = self.rows(entry, name)
                row = self._find(rows, body)
                key = row.get("key")
                values = {k: v for k, v in values.items() if k not in row or v != row[k]}
                if row.get("locked") and (action == "delete" or values or (action == "move" and row.get("fixed"))):
                    raise ApiError(409, "Dieser Eintrag lässt sich hier nicht ändern (%s)" % row["locked"])
                if guests and not key:
                    raise ApiError(409, "Die Regel hat keine eindeutige Kennung und lässt sich deshalb nicht verknüpfen")
                if action == "move":
                    self._move(entry, name, row, self.peers(rows, row), body.get("move"))
                elif action == "delete":
                    self.delete(entry, name, row)
                elif values:
                    self.update(entry, name, row, values)
                elif guests is None:
                    return {"changed": False}
            # an interface takes its rules and port forwards with it
            areas = {kind.area, "firewall" if (name, action) == ("interfaces", "delete") else None} - {None}
            self._remember(fid, areas if action != "update" or values else (), key, {} if action == "delete" else guests)
        log.info("%s %s: %s %s by %s", self.id, entry["host"], action, name, actor)
        return {"changed": True, "key": key}

    def _move(self, entry, name, row, peers, to):
        pos = peers.index(row) if row in peers else -1
        target = MOVES[to](pos, len(peers) - 1) if to in MOVES and pos >= 0 else -1
        if name not in ("rules", "forwards") or not 0 <= target < len(peers) or target == pos:
            raise ApiError(400, "Der Eintrag lässt sich nicht weiter verschieben")
        self.move(entry, name, row, peers, target)

    @staticmethod
    def _guests(value):
        """{"connection/type/vmid": name} from the list of the user interface."""
        ok = isinstance(value, list) and len(value) <= 200 and all(
            isinstance(g, dict) and GUEST.fullmatch(str(g.get("key"))) for g in value)
        if not ok:
            raise ApiError(400, "Ungültige Angabe der Instanzen")
        return {g["key"]: str(g.get("name") or "")[:100] for g in value}

    def _remember(self, fid, areas, key, guests):
        """Notes saved but inactive changes and the instances of a rule (None: they stay as they are)."""
        def change(_all, stored):
            if not stored:
                return
            stored["pending"] = sorted({*self._noted(stored), *areas})
            links = stored.setdefault("links", {})
            if guests and key:
                links[key] = guests
            elif guests is not None:
                links.pop(key, None)
        self._update(fid, change)

    @staticmethod
    def _noted(entry):
        noted = entry.get("pending") or ()
        return ["firewall"] if noted is True else noted  # a flag in data of C-Infrastruktur 2.4

    def pending(self, fid):
        """Areas with saved changes that are not active yet."""
        noted = self._noted(self.entry(fid))
        return [area for area in self.areas if area in noted]

    def service(self, fid, body, actor):
        action = body.get("action")
        if action not in ("start", "stop", "restart"):
            raise ApiError(400, "Unbekannte Aktion")
        with self._write_lock(fid):
            entry = self.entry(fid)
            row = self._find(self.rows(entry, "services"), body)
            self.control(entry, row, action)
        log.info("%s %s: %s service %s by %s", self.id, entry["host"], action, latin1(row["name"]), actor)
        return {"changed": True}

    def apply(self, fid, groups, actor):
        """Activates saved changes and checks that the firewall still answers afterwards."""
        if not isinstance(groups, list) or not groups or any(g not in self.areas for g in groups):
            raise ApiError(400, "Unbekannter Bereich")
        with self._write_lock(fid):
            entry = self.entry(fid)
            for area in filter(groups.__contains__, self.areas):
                try:
                    self.activate(entry, area)
                except pve.PveError as exc:
                    if exc.status not in (502, 504):
                        raise
                    log.warning("%s %s: connection lost while applying %s (%s)", self.id, entry["host"], area, exc.message)
                    self._wait_for(entry)
                self._update(fid, lambda _all, stored, area=area: stored and stored.update(
                    pending=[a for a in self._noted(stored) if a != area]))
            self._wait_for(entry)
        log.info("%s %s: applied %s by %s", self.id, entry["host"], ", ".join(groups), actor)
        return {"applied": True}

    def _wait_for(self, entry, attempts=4, pause=2.0):
        for attempt in range(attempts):
            try:
                self.version(entry, timeout=8)
                return
            except pve.PveError as exc:
                if exc.status not in (502, 504):
                    raise
                if attempt + 1 == attempts:
                    raise pve.PveError(504, "Die %s antwortet nach dem Anwenden nicht mehr. Bitte prüfen, ob die neuen Regeln oder Adressen "
                                            "den Zugriff der Appliance blockieren (%s)" % (self.title, exc.message)) from exc
                time.sleep(pause)

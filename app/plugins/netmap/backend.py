"""Networks and addresses of the Proxmox VE hosts, their instances and the devices of other plugins, and notes on them.

Rows of a scan: networks {cidr, name, where, gateway, vlan, segment, scope, pool}, hosts {ip, bits, name, kind, detail,
mac, running, href, …}; kind: vm, ct, node, firewall, lease, reservation, vmware, docker. Other plugins return such rows
from known() (registry.py). A `segment` is a bridge without a way to other hosts, a `scope` the inside of a Docker host:
the same network can exist in several of them. `place` and `tag` say where cards are attached, `known` is the id of the
named network (networks.py). The browser joins the rows to networks with their addresses (www/model.js).

Notes are stored in secrets.json, section "netmap": address -> {name, note}.
"""

import concurrent.futures
import ipaddress
import logging
import re
import threading
import time
import urllib.parse
from collections import Counter

from common import ApiError, q
from inventory import is_guest
from networks import Index, cards, interface
from pve import PveError

log = logging.getLogger("pve-cloud")

KEEP = 45           # seconds a scan is reused
MAX_NOTES = 5000
LOCAL_ZONES = ("simple", "vxlan", "evpn")


def network(text):
    try:
        return str(ipaddress.ip_network(str(text), strict=False))
    except ValueError:
        return None


def v4(cidr):
    """IPv4 network that has room for devices, else None."""
    net = ipaddress.ip_network(cidr) if cidr and ":" not in cidr else None
    return net if net and net.prefixlen < 31 else None


def live(answer):
    """(MAC, card, [addresses]) from the guest agent or a container."""
    for card in (answer.get("result") if isinstance(answer, dict) else answer) or ():
        found = ["%s/%s" % (a.get("ip-address"), a.get("prefix", "")) if a.get("prefix") is not None else a.get("ip-address") for a in card.get("ip-addresses") or ()]
        found = found or [card.get("inet"), card.get("inet6")]
        yield str(card.get("hardware-address") or card.get("hwaddr") or "").lower(), card.get("name"), [a for a in map(interface, filter(None, found)) if a]


class Scan:
    """Networks and addresses of all connections and devices, read with the rights of `user` or (None) of the appliance."""

    def __init__(self, req, user, pool):
        self.req, self.user, self.pool = req, user, pool
        self.labels = req.settings.load().get("network_labels") or {}
        self.named = req.networks.all()
        self.index = Index(self.named)
        self.networks, self.hosts, self.inner, self.silent, self.errors = [], [], [], [], []
        self.bridges = {}   # (connection, node or None, bridge or VNet, tag or None) -> {name, vlan, segment, place, tag, known}
        self.leases = {}    # (connection, MAC) -> address from the IPAM of Proxmox VE

    def ask(self, cid, path, node=None, quiet=True):
        try:
            if self.user is None:
                return self.req.inv.connection(cid).call("GET", path, timeout=20, node=node)
            return self.req.user_call(cid, self.user, "GET", path, timeout=20, node=node)
        except (PveError, ApiError) as exc:
            if not quiet and exc.status != 403:
                self.errors.append("%s: %s" % (node or self.req.inv.connection(cid).name, exc.message))
            return None

    def each(self, jobs):
        """Runs (function, argument, …) at the same time; an unexpected answer does not spoil the others."""
        def one(job):
            read, *args = job
            try:
                read(*args)
            except Exception:  # noqa: BLE001
                name = " · ".join(str(a["name"] if isinstance(a, dict) else a) for a in args[:3 if isinstance(args[0], str) else 1] if not isinstance(a, dict) or "host" in a)
                log.exception("netmap: %s", name)
                self.errors.append("%s: unerwartete Antwort" % name)
        list(self.pool.map(one, jobs))

    def run(self):
        wanted = [(cid, path) for cid in sorted(self.req.inv.connections())
                  for path in ("/cluster/resources", "/cluster/sdn/zones", "/cluster/sdn/vnets", "/cluster/sdn/ipams/pve/status")]
        found = dict(zip(wanted, self.pool.map(lambda w: self.ask(*w, quiet=w[1] != "/cluster/resources") or [], wanted)))
        nodes, vnets, guests = [], [], []
        for cid, path in wanted[::4]:
            items = found[cid, path]
            nodes += [(self.node, cid, r["node"]) for r in items if r.get("type") == "node" and r.get("status") == "online"]
            guests += [(self.guest, cid, r["node"], r["vmid"], r) for r in items if is_guest(r) and not r.get("template")]
            zones = {z["zone"]: z for z in found[cid, "/cluster/sdn/zones"]}
            vnets += [(self.vnet, cid, v["vnet"], v, zones.get(v.get("zone"), {})) for v in found[cid, "/cluster/sdn/vnets"]]
            self.leases.update({(cid, str(e["mac"]).lower()): e["ip"] for e in found[cid, "/cluster/sdn/ipams/pve/status"] if e.get("mac") and e.get("ip")})
        self.each(nodes + vnets)
        plugins = [active["plugin"] for active in list(self.req.plugins.active.values())]
        self.each(guests + [(self.device, dict(entry, id=key), plugin) for plugin in plugins if hasattr(plugin, "known") for key, entry in plugin.entries().items()])
        segments = {info["place"]: info["segment"] for info in self.bridges.values()}
        for key, net in self.named.items():
            for segment in ({segments.get(place, "") for place in net["places"]} or {""}) if net["cidr"] else ():
                self.networks.append({"cidr": net["cidr"], "name": net["name"], "vlan": net["vlan"], "gateway": net["gateway"], "segment": segment, "known": key,
                                      "range": [net["first"], net["last"]] if net["first"] else None})
        return self

    def rows(self):
        return {k: getattr(self, k) for k in ("networks", "hosts", "inner", "silent", "errors")}

    def bridge(self, cid, node, name):
        return self.bridges.get((cid, node, name, None)) or self.bridges.get((cid, None, name, None)) or {"place": "%s/%s" % (cid, name), "segment": ""}

    def device(self, entry, plugin):
        """A firewall, VMware or Docker host."""
        try:
            networks, hosts = plugin.known(entry)
        except (PveError, ApiError) as exc:
            self.errors.append("%s: %s" % (entry["name"], exc.message))
            return
        self.networks += networks
        self.hosts += hosts

    def node(self, cid, node):
        rows = self.ask(cid, "/nodes/%s/network" % q(node), node, quiet=False) or []
        alone, bridge_of = {}, {}   # bridge -> without a way to other hosts; interface -> bridge it belongs to
        for r in rows:
            if r.get("type") in ("bridge", "OVSBridge"):
                ports = re.split(r"[\s,]+", str(r.get("bridge_ports") or r.get("ovs_ports") or "").strip())
                alone[r["iface"]] = r["type"] == "bridge" and not any(ports)
                bridge_of.update(dict.fromkeys(filter(None, ports), r["iface"]))
        for r in rows:
            name, ports = r["iface"], str(r.get("bridge_ports") or r.get("vlan-raw-device") or "").split()
            tag = str(r.get("vlan-id") or r.get("ovs_tag") or next((m.group(1) for m in (re.search(r"\.(\d+)$", p) for p in [name] + ports) if m), ""))
            vlan = int(tag) if tag.isdigit() else None
            bridge = name if name in alone else None
            if r.get("type") == "vlan" and name not in bridge_of:  # vmbr0.21: what cards with the tag 21 on vmbr0 are attached to
                raw = r.get("vlan-raw-device") or name.rpartition(".")[0]
                bridge = raw if raw in alone else bridge_of.get(raw)
            tag = None if bridge == name else vlan
            known = self.index.find(cid, node, bridge, tag) if bridge else {}
            info = {"name": known.get("name") or (self.labels.get(node) or {}).get(name) or str(r.get("comments") or "").strip().split("\n")[0][:60], "vlan": vlan,
                    "segment": "%s/%s/%s" % (cid, node, bridge) if alone.get(bridge) else "", "known": known.get("id"),
                    "place": self.req.networks.place(cid, node, bridge, alone[bridge]) if bridge else None, "tag": tag}
            if bridge:
                self.bridges[cid, node, bridge, tag] = info
            for key, gateway in (("cidr", "gateway"), ("cidr6", "gateway6")):
                address = interface(r.get(key))
                if address:
                    self.networks.append(dict(info, cidr=network(r[key]), where="%s · %s" % (node, name), gateway=r.get(gateway)))
                    self.hosts.append({"ip": address[0], "bits": address[1], "name": node, "kind": "node", "id": "%s:%s" % (cid, node), "detail": name, "node": node, "vlan": info["vlan"], "segment": info["segment"]})

    def vnet(self, cid, name, vnet, zone):
        local, known = zone.get("type") in LOCAL_ZONES, self.index.find(cid, None, name)
        info = {"name": known.get("name") or vnet.get("alias") or name, "vlan": None if local or not vnet.get("tag") else int(vnet["tag"]), "segment": "%s/%s" % (cid, name) if local else "",
                "known": known.get("id"), "place": "%s/%s/%s" % (cid, vnet.get("zone"), name), "tag": None}
        self.bridges[cid, None, name, None] = info
        for subnet in self.ask(cid, "/cluster/sdn/vnets/%s/subnets" % q(name)) or []:
            ranges = [r if isinstance(r, dict) else dict(part.partition("=")[::2] for part in str(r).split(",")) for r in subnet.get("dhcp-range") or ()]
            self.networks.append(dict(info, cidr=network(subnet.get("cidr")), where="SDN · %s" % vnet.get("zone"), gateway=subnet.get("gateway"),
                                      pool=[[r.get("start-address"), r.get("end-address")] for r in ranges]))

    def guest(self, cid, node, vmid, g):
        base, container = "/nodes/%s/%s/%s" % (q(node), g["type"], vmid), g["type"] == "lxc"
        me = {"name": g.get("name") or "%s %s" % ("CT" if container else "VM", vmid), "kind": "ct" if container else "vm", "id": "%s:%s" % (cid, vmid),
              "guest": {"connection": cid, "node": node, "type": g["type"], "vmid": vmid}, "running": g.get("status") == "running"}
        config = self.ask(cid, base + "/config", node)
        nics = cards(config or {})
        for card in nics:
            name, tag = card["bridge"], card["tag"]
            bridge, known = self.bridge(cid, node, name), self.index.find(cid, node, name, tag)
            iface = self.bridges.get((cid, node, name, tag), {}) if tag else bridge
            card["row"] = dict(me, card=card["index"], mac=card["mac"], net=known.get("name") or iface.get("name") or ("" if tag else name), detail=name, vlan=tag or bridge.get("vlan"),
                               segment=bridge["segment"], gateway=card["gateway"], place=bridge["place"], tag=tag, known=known.get("id"))
        answer, agent = None, str((config or {}).get("agent") or "").split(",")[0] in ("1", "enabled=1")
        if me["running"] and nics and (agent or container):
            answer = self.ask(cid, base + ("/interfaces" if container else "/agent/network-get-interfaces"), node)
        rows, inner = [], []
        for mac, name, addresses in live(answer):
            card = next((c for c in nics if c["mac"] and c["mac"] == mac), None)
            for ip, bits in addresses:
                (rows if card else inner).append(dict(card["row"] if card else me, ip=ip, bits=bits, **({} if card else {"detail": name})))
        for card in nics if not rows else ():
            for ip, bits in card["set"] or [(ip, None) for ip in [self.leases.get((cid, card["mac"]))] if ip]:
                rows.append(dict(card["row"], ip=ip, bits=bits))
        self.hosts += {r["ip"]: r for r in rows}.values()
        self.inner += inner
        if not rows:
            reason = "config" if config is None else "cards" if not nics else "off" if not me["running"] else "agent" if not container and not answer else "address"
            self.silent.append(dict(me, reason=reason, cards=[c["row"] for c in nics]))

    # ---- the next free address
    def subnet(self, cid, node, name, tag):
        """The IPv4 network cards on this bridge are in: as an administrator entered it, else as hosts, SDN or the
        instances there tell, else the one with the same VLAN elsewhere (for example on a firewall)."""
        bridge = self.bridge(cid, node, name)
        entered = v4(self.index.find(cid, node, name, tag).get("cidr"))
        here = [r for r in self.networks + self.hosts if r.get("place") == bridge["place"] and r.get("tag") == tag]
        told = next((v4(r["cidr"]) for r in here if v4(r.get("cidr"))), None)
        masks = Counter(filter(None, (v4(network("%s/%s" % (r["ip"], r["bits"]))) for r in here if r.get("bits"))))
        vlan = tag or bridge.get("vlan")
        same = {v4(r["cidr"]) for r in self.networks if vlan and r.get("vlan") == vlan and not r.get("scope") and not r.get("segment")} - {None}
        return entered or told or (masks.most_common(1)[0][0] if masks else None) or (same.pop() if len(same) == 1 else None)

    def free(self, cid, node, name, tag, used, ip=None, own=None):
        """The next address of a network nobody uses and no DHCP server assigns; `ip`: who uses this one. `used`: more
        addresses with their names, `own`: (id of the instance, number) of a card that does not count."""
        known, segment, net = self.index.find(cid, node, name, tag), self.bridge(cid, node, name)["segment"], self.subnet(cid, node, name, tag)
        if not net:
            return {"cidr": None}

        def inside(address):
            try:
                return ipaddress.ip_address(str(address)) in net
            except ValueError:
                return False

        near = [r for r in self.networks + self.hosts if not r.get("scope") and r.get("segment") in (None, "", segment)]
        rows = [r for r in near if r.get("cidr") == str(net)]
        gateways = [known.get("gateway")] + [r.get("gateway") for r in sorted(rows, key=lambda r: r.get("tag") != tag or not r.get("place"))]
        gateways += [gateway for gateway, _n in Counter(r.get("gateway") for r in near if r.get("ip") and inside(r.get("gateway"))).most_common()]
        gateway = next(filter(inside, gateways), None)
        used = {address: name for address, name in used.items() if inside(address)}
        used.update({r["ip"]: r.get("name") or r["ip"] for r in near if inside(r.get("ip")) and (r.get("id"), str(r.get("card"))) != own})
        if gateway:
            used.setdefault(gateway, "Gateway")
        pools = [p for r in rows for p in r.get("pool") or () if all(map(inside, p))]
        taken = {int(ipaddress.ip_address(a)) for a in used}
        ranges = [[int(ipaddress.ip_address(a)) for a in p] for p in pools]
        entered = known.get("first") and inside(known["first"])
        free, last = (int(ipaddress.ip_address(a)) for a in ((known["first"], known["last"]) if entered else (net[1], net[-2])))
        while free <= last:
            step = max([b + 1 for a, b in ranges if a <= free <= b] + [free + 1] * (free in taken), default=None)
            if step is None:
                break
            free = step
        out = {"cidr": str(net), "gateway": gateway, "free": str(ipaddress.ip_address(free)) if free <= last else None, "pools": pools, "errors": self.errors}
        if ip:
            out.update(outside=not inside(ip), taken=used.get(ip), dhcp=any(a <= int(ipaddress.ip_address(ip)) <= b for a, b in ranges))
        return out


class Plugin:
    routes = [
        ("GET", "/cloud/netmap", "read"),
        ("GET", "/cloud/netmap/free", "free"),
        ("PUT", "/cloud/netmap/notes", "note"),
    ]

    def __init__(self, app):
        self.vault = app.inv.secrets
        self.pool = concurrent.futures.ThreadPoolExecutor(max_workers=12, thread_name_prefix="netmap")
        self.lock = threading.Lock()
        self.scans = {}   # user (None: the appliance) -> (time, future, names of the networks)
        self._move_networks(app.networks)

    def _move_networks(self, networks):
        """Until version 1.0 the names of networks were notes of this plugin."""
        with self.vault.lock:
            data = self.vault.load()
            notes = data.get("netmap") or {}
            for key in [k for k in notes if "/" in k]:
                note, net = notes.pop(key), ipaddress.ip_network(key)
                if net.num_addresses == 1:
                    notes.setdefault(str(net[0]), note)
                else:
                    try:
                        networks.save(None, {"name": note.get("name") or key, "note": note.get("note"), "cidr": key})
                    except ApiError as exc:
                        log.warning("netmap: %s: %s", key, exc.message)
                self.vault.save(data)

    def scan(self, req, user, fresh=False):
        """The last scan or a new one; everybody who asks meanwhile waits for the same."""
        settings = req.settings.load()
        names = repr((settings.get("networks"), settings.get("network_labels")))
        t = time.monotonic()
        with self.lock:
            self.scans = {u: s for u, s in self.scans.items() if not s[1].done() or t - s[0] < KEEP and s[2] == names}
            known = self.scans.get(user)
            mine = not known or known[1].done() and fresh and t - known[0] > 2
            future = concurrent.futures.Future() if mine else known[1]
            if mine:
                self.scans[user] = (t, future, names)
        if mine:
            try:
                future.set_result(Scan(req, user, self.pool).run())
            except BaseException as exc:  # noqa: BLE001 - others wait for the same scan
                future.set_exception(exc)
            with self.lock:
                self.scans.pop(user, None)
                if not future.exception():
                    self.scans[user] = (time.monotonic(), future, names)
        return future.result(180)

    def notes(self):
        return self.vault.load().get("netmap", {})

    def read(self, req, user, _m, _body, query):
        req.need(user, "Sys.Audit", "Sys.Modify")
        return dict(self.scan(req, user, "fresh=1" in query).rows(), notes=self.notes(), named=[dict(net, id=key) for key, net in req.networks.all().items()])

    def free(self, req, user, _m, _body, query):
        """Subnet, gateway and next free address for a card on a bridge; for everybody who may attach instances there."""
        ask = {k: v[0] for k, v in urllib.parse.parse_qs(query).items()}
        node, name, tag = ask.get("node", ""), ask.get("bridge", ""), ask.get("tag", "")
        cid, tag = req.inv.node_owner(node), int(tag) if tag.isascii() and tag.isdigit() else None
        if not cid or not name:
            raise ApiError(404, "Unbekannter Host oder unbekanntes Netz")
        try:
            ip = str(ipaddress.ip_address(ask["ip"])) if ask.get("ip") else None
        except ValueError:
            raise ApiError(400, "Ungültige IP-Adresse") from None
        scan = self.scan(req, None)
        full = req.priv(user, "Sys.Audit") or req.priv(user, "Sys.Modify")
        if not full and not req.attachable(user)(scan.bridge(cid, node, name)["place"], tag):
            raise ApiError(403, "Keine Berechtigung für dieses Netz")
        vmid, card = ask.get("vmid"), ask.get("card")
        used = {address: note["name"] or "Eigener Eintrag" for address, note in self.notes().items()}
        out = scan.free(cid, node, name, tag, dict(used, **req.networks.reserved(cid, vmid, card)), ip, ("%s:%s" % (cid, vmid), card))
        if not full:  # what else is in the network is none of their business
            out.update(errors=[], taken="ein anderes Gerät" if out.get("taken") else None)
        return out

    def note(self, req, user, _m, body, _q):
        """Name and remark for an address; both empty: removes the entry."""
        req.need(user, "Sys.Modify")
        try:
            key = str(ipaddress.ip_address(str(body.get("key") or "").strip()))
        except ValueError:
            raise ApiError(400, "Das ist keine IP-Adresse", {"key": "z. B. 10.0.0.5"}) from None
        entry = {"name": re.sub(r"\s+", " ", str(body.get("name") or "")).strip(), "note": str(body.get("note") or "").strip()}
        if len(entry["name"]) > 80 or len(entry["note"]) > 1000:
            raise ApiError(400, "Der Name darf höchstens 80 und die Notiz höchstens 1000 Zeichen haben")
        with self.vault.lock:
            data = self.vault.load()
            notes = data.setdefault("netmap", {})
            if any(entry.values()):
                if key not in notes and len(notes) >= MAX_NOTES:
                    raise ApiError(409, "Es sind höchstens %d Einträge möglich" % MAX_NOTES)
                notes[key] = entry
            else:
                notes.pop(key, None)
            self.vault.save(data)
        return {"key": key, **entry}

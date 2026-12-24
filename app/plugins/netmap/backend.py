"""Networks and addresses of the Proxmox VE hosts and their instances, read with the rights of the user, and notes on them.

Rows of the answer: networks {cidr, name, where, gateway, vlan, segment, pool}, hosts {ip, bits, name, kind, …}. A
`segment` is a bridge without a way to other hosts: the same network can exist in several of them. The browser joins the
rows with those of other plugins (www/model.js). Notes are stored in secrets.json, section "netmap": address or network
-> {name, note}.
"""

import concurrent.futures
import ipaddress
import logging
import re
import threading
import time

from common import ApiError, q
from inventory import is_guest
from pve import PveError

log = logging.getLogger("pve-cloud")

KEEP = 45           # seconds a scan is reused
MAX_NOTES = 5000
MAC = re.compile(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}")
LOCAL_ZONES = ("simple", "vxlan", "evpn")


def props(text):
    """'virtio=BC:…,bridge=vmbr0' -> {'virtio': 'BC:…', 'bridge': 'vmbr0'}"""
    return dict(part.partition("=")[::2] for part in str(text or "").split(","))


def interface(text):
    """(address, bits) of '10.0.0.5/24', None if it is not one that others can reach."""
    try:
        iface = ipaddress.ip_interface(str(text))
    except ValueError:
        return None
    ip = iface.ip
    return None if ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast else (str(ip), iface.network.prefixlen)


def network(text):
    try:
        return str(ipaddress.ip_network(str(text), strict=False))
    except ValueError:
        return None


def nics(config):
    """Network cards in the configuration of an instance with the addresses that are set there."""
    out = []
    for key in sorted(k for k in config if re.fullmatch(r"net\d+", k)):
        card = props(config[key])
        given = dict(card, **props(config.get("ipconfig" + key[3:])))
        out.append({"mac": next((v.lower() for v in card.values() if MAC.fullmatch(v.lower())), None), "bridge": card.get("bridge") or "",
                    "tag": int(card["tag"]) if card.get("tag", "").isdigit() else None, "gateway": given.get("gw"),
                    "set": [a for a in (interface(given.get(k)) for k in ("ip", "ip6")) if a]})
    return out


def live(answer):
    """(MAC, card, [addresses]) from the guest agent or a container."""
    for card in (answer.get("result") if isinstance(answer, dict) else answer) or ():
        found = ["%s/%s" % (a.get("ip-address"), a.get("prefix", "")) if a.get("prefix") is not None else a.get("ip-address") for a in card.get("ip-addresses") or ()]
        found = found or [card.get("inet"), card.get("inet6")]
        yield str(card.get("hardware-address") or card.get("hwaddr") or "").lower(), card.get("name"), [a for a in map(interface, filter(None, found)) if a]


class Scan:
    """Networks and addresses of all connections."""

    def __init__(self, req, user, pool):
        self.req, self.user, self.pool = req, user, pool
        self.labels = req.settings.load().get("network_labels") or {}
        self.networks, self.hosts, self.inner, self.silent, self.errors = [], [], [], [], []
        self.bridges = {}   # (connection, node or None, bridge) -> {name, vlan, segment}
        self.leases = {}    # (connection, MAC) -> address from the IPAM of Proxmox VE

    def ask(self, cid, path, node=None, quiet=True):
        try:
            return self.req.user_call(cid, self.user, "GET", path, timeout=20, node=node)
        except (PveError, ApiError) as exc:
            if not quiet and exc.status != 403:
                self.errors.append("%s: %s" % (node or self.req.inv.connection(cid).name, exc.message))
            return None

    def each(self, read, items):
        """read(*item) for all items at the same time; one with an unexpected answer does not spoil the others."""
        def one(item):
            try:
                read(*item)
            except Exception:  # noqa: BLE001
                log.exception("netmap: %s", item)
                self.errors.append("%s: unerwartete Antwort" % " · ".join(str(part) for part in item[:3] if isinstance(part, (str, int))))
        list(self.pool.map(one, items))

    def run(self):
        wanted = [(cid, path) for cid in sorted(self.req.inv.connections())
                  for path in ("/cluster/resources", "/cluster/sdn/zones", "/cluster/sdn/vnets", "/cluster/sdn/ipams/pve/status")]
        found = dict(zip(wanted, self.pool.map(lambda w: self.ask(*w, quiet=w[1] != "/cluster/resources") or [], wanted)))
        nodes, vnets, guests = [], [], []
        for cid, path in wanted[::4]:
            items = found[cid, path]
            nodes += [(cid, r["node"]) for r in items if r.get("type") == "node" and r.get("status") == "online"]
            guests += [(cid, r["node"], r["vmid"], r) for r in items if is_guest(r) and not r.get("template")]
            zones = {z["zone"]: z for z in found[cid, "/cluster/sdn/zones"]}
            vnets += [(cid, v["vnet"], v, zones.get(v.get("zone"), {})) for v in found[cid, "/cluster/sdn/vnets"]]
            self.leases.update({(cid, str(e["mac"]).lower()): e["ip"] for e in found[cid, "/cluster/sdn/ipams/pve/status"] if e.get("mac") and e.get("ip")})
        self.each(self.node, nodes)
        self.each(self.vnet, vnets)
        self.each(self.guest, guests)
        return {k: getattr(self, k) for k in ("networks", "hosts", "inner", "silent", "errors")}

    def node(self, cid, node):
        rows = self.ask(cid, "/nodes/%s/network" % q(node), node, quiet=False) or []
        for r in rows:
            name, ports = r["iface"], str(r.get("bridge_ports") or r.get("vlan-raw-device") or "").split()
            tag = str(r.get("vlan-id") or r.get("ovs_tag") or next((m.group(1) for m in (re.search(r"\.(\d+)$", p) for p in [name] + ports) if m), ""))
            alone = r.get("type") == "bridge" and not ports
            info = {"name": (self.labels.get(node) or {}).get(name) or str(r.get("comments") or "").strip().split("\n")[0][:60], "vlan": int(tag) if tag.isdigit() else None,
                    "segment": "%s/%s/%s" % (cid, node, name) if alone else ""}
            self.bridges[cid, node, name] = info
            for key, gateway in (("cidr", "gateway"), ("cidr6", "gateway6")):
                address = interface(r.get(key))
                if address:
                    self.networks.append(dict(info, cidr=network(r[key]), where="%s · %s" % (node, name), gateway=r.get(gateway)))
                    self.hosts.append({"ip": address[0], "bits": address[1], "name": node, "kind": "node", "id": "%s:%s" % (cid, node), "detail": name, "node": node, "vlan": info["vlan"], "segment": info["segment"]})

    def vnet(self, cid, name, vnet, zone):
        local = zone.get("type") in LOCAL_ZONES
        info = {"name": vnet.get("alias") or name, "vlan": None if local or not vnet.get("tag") else int(vnet["tag"]), "segment": "%s/%s" % (cid, name) if local else ""}
        self.bridges[cid, None, name] = info
        for subnet in self.ask(cid, "/cluster/sdn/vnets/%s/subnets" % q(name)) or []:
            ranges = [r if isinstance(r, dict) else props(r) for r in subnet.get("dhcp-range") or ()]
            self.networks.append(dict(info, cidr=network(subnet.get("cidr")), where="SDN · %s" % vnet.get("zone"), gateway=subnet.get("gateway"),
                                      pool=[[r.get("start-address"), r.get("end-address")] for r in ranges]))

    def guest(self, cid, node, vmid, g):
        base, container = "/nodes/%s/%s/%s" % (q(node), g["type"], vmid), g["type"] == "lxc"
        me = {"name": g.get("name") or "%s %s" % ("CT" if container else "VM", vmid), "kind": "ct" if container else "vm", "id": "%s:%s" % (cid, vmid),
              "guest": {"connection": cid, "node": node, "type": g["type"], "vmid": vmid}, "running": g.get("status") == "running"}
        config = self.ask(cid, base + "/config", node)
        cards = nics(config or {})
        for card in cards:
            bridge = self.bridges.get((cid, node, card["bridge"])) or self.bridges.get((cid, None, card["bridge"])) or {}
            card["row"] = dict(me, mac=card["mac"], net="" if card["tag"] else bridge.get("name") or card["bridge"], detail=card["bridge"],
                               vlan=card["tag"] or bridge.get("vlan"), segment=bridge.get("segment") or "", gateway=card["gateway"])
        answer, agent = None, str((config or {}).get("agent") or "").split(",")[0] in ("1", "enabled=1")
        if me["running"] and cards and (agent or container):
            answer = self.ask(cid, base + ("/interfaces" if container else "/agent/network-get-interfaces"), node)
        rows, inner = [], []
        for mac, name, addresses in live(answer):
            card = next((c for c in cards if c["mac"] and c["mac"] == mac), None)
            for ip, bits in addresses:
                (rows if card else inner).append(dict(card["row"] if card else me, ip=ip, bits=bits, **({} if card else {"detail": name})))
        for card in cards if not rows else ():
            for ip, bits in card["set"] or [(ip, None) for ip in [self.leases.get((cid, card["mac"]))] if ip]:
                rows.append(dict(card["row"], ip=ip, bits=bits))
        self.hosts += {r["ip"]: r for r in rows}.values()
        self.inner += inner
        if not rows:
            reason = "config" if config is None else "cards" if not cards else "off" if not me["running"] else "agent" if not container and not answer else "address"
            self.silent.append(dict(me, reason=reason, cards=[c["row"] for c in cards]))


class Plugin:
    routes = [
        ("GET", "/cloud/netmap", "scan"),
        ("PUT", "/cloud/netmap/notes", "note"),
    ]

    def __init__(self, app):
        self.vault = app.inv.secrets
        self.pool = concurrent.futures.ThreadPoolExecutor(max_workers=12, thread_name_prefix="netmap")
        self.lock = threading.Lock()
        self.scans = {}   # user -> (time, future)

    def scan(self, req, user, _m, _body, query):
        req.need(user, "Sys.Audit", "Sys.Modify")
        t = time.monotonic()
        with self.lock:
            self.scans = {u: s for u, s in self.scans.items() if not s[1].done() or t - s[0] < KEEP}
            known = self.scans.get(user)
            mine = not known or known[1].done() and "fresh=1" in query and t - known[0] > 2
            future = concurrent.futures.Future() if mine else known[1]
            if mine:
                self.scans[user] = (t, future)
        if mine:
            try:
                future.set_result(Scan(req, user, self.pool).run())
            except BaseException as exc:  # noqa: BLE001 - others wait for the same scan
                future.set_exception(exc)
            with self.lock:
                self.scans.pop(user, None)
                if not future.exception():
                    self.scans[user] = (time.monotonic(), future)
        return dict(future.result(180), notes=self.vault.load().get("netmap", {}))

    def note(self, req, user, _m, body, _q):
        """Name and remark for an address or a network; both empty: removes the entry."""
        req.need(user, "Sys.Modify")
        key = str(body.get("key") or "").strip()
        try:
            key = str(ipaddress.ip_network(key, strict=False) if "/" in key else ipaddress.ip_address(key))
        except ValueError:
            raise ApiError(400, "Das ist weder eine IP-Adresse noch ein Netz", {"key": "z. B. 10.0.0.5 oder 10.0.0.0/24"}) from None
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

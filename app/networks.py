"""Named networks: what instances are attached to, under the name an administrator gave it.

settings.json, section "networks": id -> {name, vlan, places, cidr, gateway, first, last, note}

places        where the network is available: "<cid>/<bridge>" on all hosts of a connection, "<cid>/<bridge>@<node>" on
              one of them (a bridge without ports is a network of its own on every host), "<cid>/<zone>/<vnet>" (SDN)
vlan          tag of the network cards on these bridges, None: untagged
first, last   addresses that may be proposed for new instances, None: the whole network
"""

import ipaddress
import re
import secrets
import threading
import time

import tenancy
from common import ApiError

MAX_NETWORKS = 2000
RECENT = 900        # seconds an address counts as used after it was given to an instance
MAC = re.compile(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}")
PLACE = re.compile(r"(%s)/([A-Za-z0-9][A-Za-z0-9_.\-]{0,14})(?:@([A-Za-z0-9][A-Za-z0-9.\-]{0,62})|/([A-Za-z0-9]{1,15}))?" % tenancy.CID)


def split(place):
    """(connection, host or None, bridge or VNet, zone or None)"""
    cid, name, node, vnet = PLACE.fullmatch(place).groups()
    return cid, node, vnet or name, name if vnet else None


def released(place, vlan):
    """The place as it is written in the networks of a tenant."""
    cid, _node, name, zone = split(place)
    return "%s/%s/%s" % (cid, zone, name) if zone else "%s/%s%s" % (cid, name, "/%d" % vlan if vlan else "")


def acl_path(place, vlan):
    cid, _node, name, zone = split(place)
    return "/c/%s/sdn/zones/%s/%s%s" % (cid, zone or "localnetwork", name, "/%d" % vlan if vlan and not zone else "")


def interface(text):
    """(address, bits) of '10.0.0.5/24', None if it is not one that others can reach."""
    try:
        iface = ipaddress.ip_interface(str(text))
    except ValueError:
        return None
    ip = iface.ip
    return None if ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast else (str(ip), iface.network.prefixlen)


def cards(config):
    """Network cards in the configuration of an instance with the addresses that are set there."""
    out = []
    for key in sorted(k for k in config if re.fullmatch(r"net\d+", k)):
        card = tenancy.prop_split(config[key], "model")
        given = dict(card, **tenancy.prop_split(config.get("ipconfig" + key[3:]), ""))
        out.append({"index": int(key[3:]), "mac": next((v.lower() for v in card.values() if MAC.fullmatch(v.lower())), None), "bridge": card.get("bridge") or "",
                    "tag": int(card["tag"]) if card.get("tag", "").isdigit() else None, "gateway": given.get("gw"),
                    "set": [a for a in (interface(given.get(k)) for k in ("ip", "ip6")) if a]})
    return out


def checked(body):
    """The values of a request in their stored form."""
    def text(key, limit, label):
        value = str(body.get(key) or "").strip()
        if len(value) > limit:
            raise ApiError(400, "%s: höchstens %d Zeichen" % (label, limit), {key: "höchstens %d Zeichen" % limit})
        return value

    net = {"name": re.sub(r"\s+", " ", text("name", 80, "Name")), "note": text("note", 1000, "Notiz")}
    if not net["name"]:
        raise ApiError(400, "Bitte einen Namen angeben", {"name": "Pflichtfeld"})
    vlan = str(body.get("vlan") or "")
    if vlan and not (vlan.isascii() and vlan.isdigit() and 1 <= int(vlan) <= 4094):
        raise ApiError(400, "Das VLAN muss zwischen 1 und 4094 liegen", {"vlan": "1–4094"})
    net["vlan"] = int(vlan) if vlan else None
    places = body.get("places") or []
    if not isinstance(places, list) or len(places) > 500 or not all(isinstance(p, str) and PLACE.fullmatch(p) for p in places):
        raise ApiError(400, "Ungültige Angabe, wo das Netz verfügbar ist", {"places": "ungültig"})
    net["places"] = sorted(set(places))
    if net["vlan"] and any(split(p)[3] for p in places):
        raise ApiError(400, "Das VLAN eines VNets wird in der SDN-Konfiguration festgelegt", {"vlan": "Bei VNets leer lassen"})

    net.update(cidr=None, gateway=None, first=None, last=None)
    cidr = text("cidr", 50, "Subnetz")
    try:
        subnet = ipaddress.ip_network(cidr, strict=False) if "/" in cidr else None
        if cidr and (subnet is None or subnet.prefixlen >= subnet.max_prefixlen):
            raise ValueError
    except ValueError:
        raise ApiError(400, "Ungültiges Subnetz", {"cidr": "z. B. 10.0.21.0/24"}) from None
    net["cidr"] = str(subnet) if subnet else None
    for key, label in (("gateway", "Gateway"), ("first", "Erste Adresse"), ("last", "Letzte Adresse")):
        value = text(key, 50, label)
        try:
            address = ipaddress.ip_address(value) if value else None
        except ValueError:
            address = False
        if address is False or address and (subnet is None or address not in subnet):
            raise ApiError(400, "%s gehört nicht zum Subnetz" % label, {key: "keine Adresse aus dem Subnetz"})
        net[key] = str(address) if address else None
    if bool(net["first"]) != bool(net["last"]) or net["first"] and ipaddress.ip_address(net["first"]) > ipaddress.ip_address(net["last"]):
        raise ApiError(400, "Der Bereich braucht eine erste und eine letzte Adresse", {"last": "Muss nach der ersten Adresse liegen"})
    return net


class Index:
    """Finds the named network of a bridge or VNet."""

    def __init__(self, nets):
        self.at = {}
        for key, net in nets.items():
            for place in net["places"]:
                cid, node, name, _zone = split(place)
                self.at[cid, node, name, net["vlan"]] = dict(net, id=key)

    def find(self, cid, node, name, vlan=None):
        return self.at.get((cid, node, name, vlan)) or self.at.get((cid, None, name, vlan)) or {}


class Networks:
    def __init__(self, settings, inventory):
        self.settings = settings
        self.inv = inventory
        self.lock = threading.Lock()
        self.recent = {}   # (connection, VMID, parameter) -> (time, addresses, name)

    def all(self):
        return self.settings.load().get("networks") or {}

    def place(self, cid, node, name, alone):
        """`alone`: a bridge without a way to other hosts; it differs between the hosts of a cluster."""
        return "%s/%s%s" % (cid, name, "@" + node if alone and len((self.inv.specs().get(cid) or {}).get("nodes") or []) > 1 else "")

    def given(self, cid, vmid, params):
        """Remembers the addresses in a request that creates or changes an instance: hosts tell them only once it exists."""
        t, name = time.monotonic(), params.get("hostname") or params.get("name") or "Instanz %s" % vmid
        with self.lock:
            self.recent = {k: v for k, v in self.recent.items() if t - v[0] < RECENT}
            for key in [k for k in params if re.fullmatch(r"(net|ipconfig)\d+", k)]:
                card = tenancy.prop_split(str(params[key]), "model")
                self.recent[cid, str(vmid), key] = (t, [a[0] for a in map(interface, (card.get("ip"), card.get("ip6"))) if a], name)

    def reserved(self, cid, vmid, card):
        """address -> name of the instance that was given it a moment ago, without the card (number) of the instance `vmid`."""
        own = [(cid, str(vmid), "%s%s" % (kind, card)) for kind in ("net", "ipconfig")]
        with self.lock:
            return {ip: name for key, (_t, ips, name) in self.recent.items() if key not in own for ip in ips}

    def save(self, key, body):
        """Adds a network (key None) or changes one; returns it."""
        net = checked(body)
        with self.settings.file.lock:
            data = self.settings.load()
            nets, labels = data.setdefault("networks", {}), data.get("network_labels") or {}
            if key and key not in nets:
                raise ApiError(404, "Dieses Netz gibt es nicht mehr")
            if not key and len(nets) >= MAX_NETWORKS:
                raise ApiError(409, "Es sind höchstens %d Netze möglich" % MAX_NETWORKS)
            for other, known in nets.items():
                double = set(net["places"]) & set(known["places"]) if other != key and known["vlan"] == net["vlan"] else ()
                if double:
                    cid, node, name, _zone = split(min(double))
                    where = "%s auf %s%s" % (name, node or self.inv.specs().get(cid, {}).get("name") or cid, " mit VLAN %d" % net["vlan"] if net["vlan"] else "")
                    raise ApiError(409, "%s gehört schon zum Netz „%s“" % (where, known["name"]), {"places": "gehört schon zu „%s“" % known["name"]})
            for place in net["places"]:  # the name of the network replaces those of the interfaces
                cid, node, name, _zone = split(place)
                for host in [node] if node else (self.inv.specs().get(cid) or {}).get("nodes") or []:
                    labels.get(host, {}).pop("%s.%d" % (name, net["vlan"]) if net["vlan"] else name, None)
            key = key or secrets.token_hex(4)
            nets[key] = net
            self.settings.file.save(data)
        return dict(net, id=key)

    def remove(self, key):
        with self.settings.file.lock:
            data = self.settings.load()
            if not data.get("networks", {}).pop(key, None):
                raise ApiError(404, "Dieses Netz gibt es nicht mehr")
            self.settings.file.save(data)

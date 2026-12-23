"""A tiny in-memory OPNsense with the API of version 26.7 (or 26.1) for the tests.

It copies the traits of the real one that matter for a client: rows are flat and writes nested, `set` creates unknown
objects, refused changes are answered with HTTP 200, texts are encoded for HTML, values are strings, rules are ordered
by priority group and sequence, generated rules are listed among the others, and changes only take effect when they are
applied.
"""

import base64
import copy
import html
import ipaddress
import json
import re
import time
import uuid

import fakepve
from fakepve import Refuse

PORTS = ("TCP", "UDP", "TCP/UDP")
BOOL = ("0", "1")
UUID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")


class F:
    """Field: default, required, choices or pattern, unique"""

    def __init__(self, default="", required=False, choices=None, pattern=None, unique=False, multiple=False):
        self.default, self.required, self.choices, self.pattern = default, required, choices, pattern
        self.unique, self.multiple = unique, multiple

    def check(self, value):
        if value == "":
            return "A value is required." if self.required else None
        for part in value.split(",") if self.multiple else [value]:
            if self.choices and part not in self.choices:
                return "Option [%s] not in list." % part
        if self.pattern and not re.fullmatch(self.pattern, value):
            return "Invalid value \"%s\"." % value
        return None


def boolean(default=""):
    return F(default, required=default != "", choices=BOOL)


def option(*choices, default="", multiple=False):
    return F(default, required=default != "", choices=choices, multiple=multiple)


RULE = {
    "enabled": boolean("1"), "statetype": option("keep", "sloppy", "modulate", "synproxy", "none", default="keep"), "sequence": F("1", True, pattern=r"\d+"),
    "action": option("pass", "block", "reject", default="pass"), "quick": boolean("1"), "interfacenot": boolean("0"), "interface": F(),
    "direction": option("in", "out", "any", default="in"), "ipprotocol": option("inet", "inet6", "inet46", default="inet"),
    "protocol": option("any", "ICMP", "IPV6-ICMP", "ESP", "AH", "GRE", "IGMP", "PIM", "OSPF", *PORTS, default="any"),
    "icmptype": option("echoreq", "echorep", "unreach", "redir", "routeradv", "routersol", "timex", "paramprob", multiple=True),
    "icmp6type": option(*map(str, (1, 2, 3, 4, *range(128, 141), 200, 201)), multiple=True),
    "source_net": F("any", True), "source_not": boolean("0"), "source_port": F(), "destination_net": F("any", True), "destination_not": boolean("0"),
    "destination_port": F(), "gateway": option("WAN_GW", "LTE_GW6"), "log": boolean("0"), "sched": option("Arbeitszeit"), "tag": F(), "description": F(),
}
FORWARD = {
    "sequence": F("1", True, pattern=r"\d+"), "disabled": boolean(), "nordr": boolean(), "interface": F(), "ipprotocol": option("inet", "inet6", "inet46"),
    "protocol": option("icmp", "esp", "ah", "gre", "igmp", "pim", "ospf", *(p.lower() for p in PORTS)),
    "source.network": F(), "source.port": F(), "source.not": boolean(), "destination.network": F(), "destination.port": F(), "destination.not": boolean(),
    "target": F(), "local-port": F(), "log": boolean(), "descr": F(), "natreflection": option("purenat", "disable"), "pass": option("pass", "rule"),
}
IP4 = r"\d+\.\d+\.\d+\.\d+"
MAC = r"(?i)[0-9a-f]{2}(:[0-9a-f]{2}){5}"
# path -> (attribute, name of the item in actions, key in writes, fields, sort key)
MODELS = {
    "/firewall/filter": (("rules", "Rule", "rule", RULE, None),),
    "/firewall/d_nat": (("forwards", "Rule", "rule", FORWARD, None),),
    "/firewall/alias": (("aliases", "Item", "alias", {
        "enabled": boolean("1"), "name": F(required=True, pattern=r"[A-Za-z_]\w{0,31}", unique=True), "content": F(), "description": F(),
        "type": option("host", "network", "port", "url", "urltable", "geoip", "networkgroup", "mac", default="alert")}, "name"),),
    "/interfaces/vlan_settings": (("vlans", "Item", "vlan", {
        "if": F(required=True), "tag": F(required=True, pattern=r"[1-9]\d{0,2}|[1-3]\d{3}|40[0-8]\d|409[0-4]"), "pcp": option(*"01234567", default="0"),
        "descr": F(), "vlanif": F()}, "vlanif"),),
    "/interfaces/assignment": (("interfaces", "Item", "interface", {
        "if": F(required=True, unique=True), "descr": F(pattern=r"[A-Za-z_0-9]{0,255}", unique=True), "lock": boolean("1"), "enable": boolean("1"), "blockpriv": boolean(),
        "blockbogons": boolean(), "mtu": F(pattern=r"\d{3,5}"), "type4": option("staticv4", "dhcp", "pppoe"), "ipaddr": F(pattern=IP4 + r"/\d+"), "gateway": F(),
        "identifier": F(), "pending_action": F()}, None),),
    "/unbound/settings": (("hosts", "HostOverride", "host", {
        "enabled": boolean("1"), "hostname": F(pattern=r"[\w*.-]+"), "domain": F(required=True, pattern=r"[A-Za-z0-9.-]+"), "rr": option("A", "AAAA", "MX", "TXT", default="A"),
        "server": F(pattern=r"[0-9A-Fa-f.:]+"), "description": F()}, None),),
    "/kea/dhcpv4": (("subnets", "Subnet", "subnet4", {
        "subnet": F(required=True, pattern=IP4 + r"/\d+", unique=True), "pools": F(), "valid_lifetime": F(pattern=r"\d+"), "option_data_autocollect": boolean("0"),
        "option_data.routers": F(pattern=IP4), "option_data.domain_name_servers": F(), "option_data.domain_name": F(), "option_data.ntp_servers": F(), "interface": F(),
        "description": F()}, "subnet"),
        ("reservations", "Reservation", "reservation", {
            "subnet": F(required=True), "ip_address": F(pattern=IP4, unique=True), "hw_address": F(pattern=MAC), "hostname": F(pattern=r"[\w.-]+"), "description": F()}, "hw_address")),
    "/dnsmasq/settings": (("ranges", "Range", "range", {
        "interface": F(), "start_addr": F(required=True), "end_addr": F(), "lease_time": F(pattern=r"\d+"), "domain": F(), "description": F()}, None),
        ("devices", "Host", "host", {"host": F(pattern=r"[\w-]+"), "domain": F(), "ip": F(), "hwaddr": F(), "descr": F(), "client_id": F()}, None)),
}
AUTOMATIC = [
    {"interface": "WAN,LAN,KUNDEN", "action": "block", "description": "Default deny / state violation rule", "ipprotocol": "inet46", "prio": 100000},
    {"interface": "LAN", "action": "pass", "description": "anti-lockout rule", "ipprotocol": "inet46", "protocol": "tcp", "destination_net": "(self)",
     "destination_port": "443", "prio": 200000},
    {"interface": "KUNDEN", "action": "pass", "description": "Alte Regel", "ipprotocol": "inet", "source_net": "opt1", "destination_net": "lanip", "destination_not": "1",
     "prio": 400000, "manual": True},
]


def flat(data, prefix=""):
    out = {}
    for key, value in data.items():
        if isinstance(value, dict):
            out.update(flat(value, prefix + key + "."))
        elif isinstance(value, list) or value is None:
            raise Refuse(500, "Unexpected error, check log for details")  # "expected a single value"
        else:
            out[prefix + key] = value if isinstance(value, str) else str(int(value) if isinstance(value, bool) else value)
    return out


class Failed(Exception):
    """Refused by the validation of the model."""


class FakeOpnsense(fakepve.FakePve):
    KEY, SECRET = "k" * 40, "s" * 40

    def __init__(self, version="26.7.11", dhcp="kea"):
        self.version, self.dhcp = version, dhcp
        self.denied, self.applied, self.actions, self.dirty = set(), [], [], set()
        self.listening = ["lan"]
        self.general = []  # what was sent to …/set
        self.rules, self.forwards, self.aliases, self.vlans, self.hosts = {}, {}, {}, {}, {}
        self.subnets, self.reservations, self.ranges, self.devices, self.interfaces = {}, {}, {}, {}, {}
        for iid, port, descr, ip in (("wan", "vtnet0", "WAN", "198.51.100.2"), ("lan", "vtnet1", "", "10.0.0.1"), ("opt1", "vlan01", "KUNDEN", "10.21.0.1")):
            self.interfaces[iid] = self.fresh("/interfaces/assignment", 0, {
                "if": port, "descr": descr, "type4": "staticv4", "ipaddr": ip + "/24", "identifier": iid, "lock": "0" if iid == "opt1" else "1",
                "blockpriv": "1" if iid == "wan" else "0"})
        self.put("/interfaces/vlan_settings", 0, {"if": "vtnet1", "tag": "21", "descr": "Kunden", "vlanif": "vlan01"})
        self.put("/firewall/alias", 0, {"name": "webserver", "type": "host", "content": "10.0.0.50\n10.0.0.51", "description": "Shop & Blog"})
        self.put("/firewall/alias", 0, {"name": "webports", "type": "port", "content": "80\n443"})
        self.put("/unbound/settings", 0, {"hostname": "nas", "domain": "intern.test", "server": "10.0.0.9"})
        lan = self.put("/kea/dhcpv4", 0, {"subnet": "10.0.0.0/24", "pools": "10.0.0.100-10.0.0.199\n10.0.0.210-10.0.0.220", "option_data_autocollect": "1"})
        self.put("/kea/dhcpv4", 1, {"subnet": lan, "ip_address": "10.0.0.30", "hw_address": "BC:24:11:00:00:30", "hostname": "drucker"})
        self.put("/dnsmasq/settings", 0, {"interface": "lan", "start_addr": "10.0.0.100", "end_addr": "10.0.0.199"})
        self.put("/dnsmasq/settings", 0, {"interface": "lan", "start_addr": "::100", "end_addr": "::199"})
        self.put("/dnsmasq/settings", 1, {"host": "drucker", "ip": "10.0.0.30", "hwaddr": "BC:24:11:00:00:30"})
        self.put("/dnsmasq/settings", 1, {"host": "nur-dns", "ip": "10.0.0.31"})
        for data in ({"interface": "wan", "protocol": "TCP", "destination_net": "webserver", "destination_port": "webports", "description": "Web"},
                     {"interface": "lan", "protocol": "TCP", "source_net": "lan", "destination_net": "lanip", "destination_port": "443", "description": "Verwaltung <intern>"},
                     {"interface": "lan", "source_net": "lan", "description": "LAN darf alles"},
                     {"interface": "lan", "action": "block", "protocol": "UDP", "destination_port": "53", "description": "DNS sperren", "enabled": "0"},
                     {"interface": "wan,lan", "action": "block", "source_net": "10.66.0.0/16", "description": "Quarantäne"},
                     {"interface": "", "ipprotocol": "inet6", "protocol": "IPV6-ICMP", "icmp6type": "128,135", "description": "Ping"}):
            self.put("/firewall/filter", 0, dict(data, sequence=str(100 * (len(self.rules) + 1))))
        self.live = copy.deepcopy(self.rules)
        self.services = [{"id": "unbound", "name": "unbound", "description": "Unbound DNS", "locked": 0, "running": 1},
                         {"id": "openvpn/1", "name": "openvpn", "description": "OpenVPN server: Büro", "locked": 0, "running": 1},
                         {"id": "openvpn/2", "name": "openvpn", "description": "OpenVPN server: Notfall", "locked": 0, "running": 0},
                         {"id": "configd", "name": "configd", "description": "System Configuration Daemon", "locked": 1, "running": 1}]
        super().__init__("opnsense", ["fw"])

    # ---------------------------------------------------------------- objects
    @staticmethod
    def fresh(path, idx, data):
        return dict({k: f.default for k, f in MODELS[path][idx][3].items()}, **data)

    def put(self, path, idx, data):
        ident = str(uuid.uuid4())
        getattr(self, MODELS[path][idx][0])[ident] = self.fresh(path, idx, data)
        return ident

    def group(self, rule):
        """prio_group: floating rules, then those of one interface."""
        return 200000 if rule["interface"].count(",") or not rule["interface"] or rule["interfacenot"] == "1" else 400000

    def ordered(self, attr):
        items = getattr(self, attr).items()
        if attr in ("rules", "forwards"):
            return sorted(items, key=lambda i: (self.group(i[1]) if attr == "rules" else 0, int(i[1]["sequence"])))
        return list(items)

    def check_address(self, value, family, field, errors, interfaces=True):
        for part in value.split(","):
            if part == "" or part in ("any", "(self)") or part in {a["name"] for a in self.aliases.values() if a["type"] != "port"}:
                continue
            if interfaces and (part in self.interfaces or part.endswith("ip") and part[:-2] in self.interfaces):
                continue
            try:
                net = ipaddress.ip_network(part, strict=False)
            except ValueError:
                errors[field] = "%s is not a valid source IP address or alias." % part
                continue
            if family in ("inet", "inet6") and net.version != (4 if family == "inet" else 6):
                errors[field] = "Address type should match selected TCP/IP protocol version."

    def check_port(self, value, field, errors, ranges=True):
        if value in {a["name"] for a in self.aliases.values() if a["type"] == "port"} or value == "":
            return
        if not re.fullmatch(r"\d{1,5}(-\d{1,5})?" if ranges else r"\d{1,5}", value) or any(not 0 < int(p) < 65536 for p in value.split("-")):
            errors[field] = "Please specify a valid portnumber, name, alias or range."

    def validate(self, attr, fields, obj, ident):
        errors = {name: text for name, field in fields.items() for text in [field.check(obj[name])] if text}
        rows = getattr(self, attr)
        for name, field in fields.items():
            if field.unique and obj[name] and any(o[name] == obj[name] for i, o in rows.items() if i != ident):
                errors[name] = "An entry with this value already exists."
        if attr == "rules":
            for side in ("source", "destination"):
                self.check_address(obj[side + "_net"], obj["ipprotocol"], side + "_net", errors)
                self.check_port(obj[side + "_port"], side + "_port", errors)
                if obj[side + "_port"] and obj["protocol"] not in PORTS:
                    errors[side + "_port"] = side.title() + " ports are only valid for tcp or udp type rules."
                if "," in obj[side + "_net"] and obj[side + "_not"] == "1":
                    errors[side + "_not"] = "Inverting is only allowed for single targets to avoid mis-interpretations"
            for name, protocol in (("icmptype", "ICMP"), ("icmp6type", "IPV6-ICMP")):
                if obj[name] and obj["protocol"] != protocol:
                    errors[name] = "Option only applies to %s packets" % protocol
        if attr == "forwards":
            for name in ("source.network", "destination.network", "target"):
                self.check_address(obj[name], obj["ipprotocol"], name, errors)
            for name in ("source.port", "destination.port", "local-port"):
                self.check_port(obj[name], name, errors, name != "local-port")
                if obj[name] and obj["protocol"].upper() not in PORTS:
                    errors[name] = "Ports are only valid for TCP or UDP type rules."
            for name in ("target", "local-port") if obj["nordr"] == "1" else ():
                if obj[name]:
                    errors[name] = "Target must be empty when No RDR is set."
        if attr in ("rules", "forwards") and any(i not in self.interfaces for i in obj["interface"].split(",") if i):
            errors["interface"] = "Option [%s] not in list." % obj["interface"]
        if attr == "interfaces":
            if obj["if"] not in self.devices_of():
                errors["if"] = "Option not in list."
            if obj["type4"] == "staticv4" and not obj["ipaddr"]:
                errors["ipaddr"] = "An address is required when configuring static mode"
        if attr == "hosts" and obj["rr"] in ("A", "AAAA") and not obj["server"]:
            errors["server"] = "The field IP address is required."
        if attr == "reservations":
            net = self.subnets.get(obj["subnet"])
            if not net:
                errors["subnet"] = "Related subnet not found."
            elif not obj["ip_address"] or ipaddress.ip_address(obj["ip_address"]) not in ipaddress.ip_network(net["subnet"]):
                errors["ip_address"] = "Address not in specified subnet"
        if attr == "ranges" and obj["domain"] and not obj["end_addr"]:
            errors["end_addr"] = "Can only configure a domain of type 'Range' when a full range (including end) is specified."
        if attr == "devices" and obj["hwaddr"] and not (obj["host"] or obj["ip"]):
            errors["host"] = "At least a hostname or IP address must be provided for DHCP reservations."
        if errors:
            raise Failed(errors)

    def write(self, model, data, ident=None):
        attr, _item, key, fields, _sort = model
        rows = getattr(self, attr)
        old = rows.get(ident)
        given = flat(data)
        obj = dict(old or {k: f.default for k, f in fields.items()}, **{k: v for k, v in given.items() if k in fields})
        new = old is None
        if new and attr in ("rules", "forwards"):
            obj["sequence"] = str(max([0, *(int(r["sequence"]) for r in rows.values())]) + 100)
        if attr == "vlans" and (new or not obj["vlanif"]):
            obj["vlanif"] = "vlan0%d" % (max([0, *(int(v["vlanif"][5:]) for v in rows.values())]) + 1)
        if attr == "interfaces" and new:
            ident = next("opt%d" % i for i in range(1, 99) if "opt%d" % i not in rows)
            obj["identifier"] = ident
        ident = ident or str(uuid.uuid4())
        try:
            self.validate(attr, fields, obj, ident)
        except Failed as exc:
            return {"result": "failed", "validations": {key + "." + k: v for k, v in exc.args[0].items()}}
        if attr == "aliases" and old and old["name"] != obj["name"]:  # OPNsense renames it everywhere
            for rule in self.rules.values():
                for side in ("source_net", "destination_net", "source_port", "destination_port"):
                    rule[side] = obj["name"] if rule[side] == old["name"] else rule[side]
        if attr == "interfaces":
            self.dirty.add("interfaces")
        rows[ident] = obj
        return {"result": "saved", "uuid": ident} if new else {"result": "saved"}

    def delete(self, attr, ident):
        rows = getattr(self, attr)
        if ident not in rows:
            return {"result": "not found"}
        users = []
        if attr == "aliases":
            name = rows[ident]["name"]
            users = [r["description"] for r in self.rules.values() if name in (r["source_net"], r["destination_net"], r["source_port"], r["destination_port"])]
        if attr == "vlans":
            users = [i["descr"] for i in self.interfaces.values() if i["if"] == rows[ident]["vlanif"]]
        if attr == "subnets":
            users = [r["hostname"] for r in self.reservations.values() if r["subnet"] == ident]
        if attr == "interfaces" and rows[ident]["lock"] == "1":
            raise Refuse(500, "Interface locked, unset lock first before removal")
        if users:
            raise Refuse(500, "Cannot delete. Currently in use by \n" + html.escape(users[0], quote=False))
        del rows[ident]
        if attr == "interfaces":
            self.dirty.add("interfaces")
        return {"result": "deleted"}

    def move(self, attr, ident, target):
        rows = getattr(self, attr)
        if ident == target or ident not in rows or target not in rows:
            raise Refuse(500, "Target rule not found.")
        if attr == "rules" and self.group(rows[ident]) != self.group(rows[target]):
            raise Refuse(500, "Cannot move rules between priority groups.")
        order = [i for i, _r in self.ordered(attr) if i != ident]
        order.insert(order.index(target), ident)
        for n, i in enumerate(order):
            rows[i]["sequence"] = str(50 * n + 1)
        return {"status": "ok"}

    # ---------------------------------------------------------------- requests
    def answer(self, method, path, data, _user):
        if path in self.denied:
            raise Refuse(403, "Forbidden")
        base, _, action = path.rpartition("/")
        parts = path.strip("/").split("/")
        base, action, args = "/" + "/".join(parts[:2]), parts[2] if len(parts) > 2 else "", parts[3:]
        if base == "/interfaces/assignment" and not self.version.startswith("26.7"):
            raise Refuse(404, "Endpoint not found")
        for model in MODELS.get(base, ()):
            attr, item = model[:2]
            if action == "search" + item:
                return self.search(attr)
            if method == "POST" and action == "add" + item:
                return self.write(model, data[model[2]])
            if method == "POST" and action == "set" + item:
                known = args[0] in getattr(self, attr)
                return self.write(model, data[model[2]], args[0]) if known or UUID.fullmatch(args[0]) else {"result": "failed"}
            if method == "POST" and action == "del" + item:
                return self.delete(attr, args[0])
            if method == "POST" and action == "moveRuleBefore":
                return self.move(attr, *args)
        name = "%s_%s_%s" % (method, "_".join(parts[:2]), action)
        if parts[:2] == ["core", "service"] and action != "search" and method == "POST":
            return self.service(action, "/".join(args))
        if action == "reconfigure" or path == "/firewall/filter/apply":
            return self.apply(path) if method == "POST" else {"status": "failed"}
        return getattr(self, name)(data)

    def search(self, attr):
        rows = [dict(row, uuid=ident) for ident, row in self.ordered(attr)]
        sort = next(m[4] for models in MODELS.values() for m in models if m[0] == attr)
        if sort:
            rows.sort(key=lambda r: r[sort])
        if attr == "rules":
            rows = [dict(r, prio_group=str(self.group(r)), sort_order="%d.0%06d" % (self.group(r), int(r["sequence"]))) for r in rows]
            for n, rule in enumerate(AUTOMATIC):
                rule = {"uuid": "%032x" % n, "enabled": "1", "legacy": True, "is_automatic": not rule.get("manual"), "protocol": "", "source_net": "", "destination_net": "",
                        "source_port": "", "destination_port": "", "direction": "in", "sort_order": "%06d.1%06d" % (rule["prio"], n), **rule}
                rows.append(rule)
            rows.sort(key=lambda r: r["sort_order"])
        if attr == "forwards":
            rows.insert(0, dict({k: "" for k in FORWARD}, uuid="automatic_lockout_1", interface="lan", ipprotocol="inet", protocol="tcp", disabled="0", nordr="1", is_automatic=True,
                                descr="Anti-Lockout", **{"destination.network": "lanip", "destination.port": "443"}))
        if attr == "vlans":
            used = {i["if"]: i["descr"] or k.upper() for k, i in self.interfaces.items()}
            rows = [dict(r, vlanif="%s [%s]" % (r["vlanif"], used[r["vlanif"]]) if r["vlanif"] in used else r["vlanif"]) for r in rows]
        return {"total": len(rows), "rowCount": len(rows), "current": 1, "rows": rows}

    def apply(self, path):
        self.applied.append(path)
        if path == "/firewall/filter/apply":
            self.live = copy.deepcopy(self.rules)
            return {"status": "OK\n\n"}
        if path == "/interfaces/assignment/reconfigure":
            self.dirty.discard("interfaces")
            for rows in (self.rules, self.forwards):
                for ident in [i for i, r in rows.items() if r["interface"] and all(n not in self.interfaces for n in r["interface"].split(","))]:
                    del rows[ident]
        return {"status": "ok"}

    def service(self, action, ident):
        service = next(s for s in self.services if s["id"] == ident)
        service["running"] = int(action != "stop")
        self.actions.append((service["description"], action))
        return {"result": "ok"}

    def GET_core_service_search(self, _d):
        return {"rows": self.services}

    def GET_interfaces_assignment_pending(self, _d):
        return {"status": "pending" if self.dirty else "ok"}

    def GET_firewall_filter_getInterfaceList(self, _d):
        items = [{"value": i, "label": r["descr"] or i.upper(), "type": "interface"} for i, r in self.interfaces.items()]
        return {"floating": {"label": "Floating", "items": [{"value": "__floating", "label": "Floating", "type": "floating"}]}, "groups": {"label": "Groups", "items": []},
                "interfaces": {"label": "Interfaces", "items": items}, "any": {"label": "Any", "items": [{"value": "__any", "label": "All rules", "type": "any"}]}}

    def GET_firewall_filter_getRule(self, _d):
        def options(*names):
            return {n: {"value": n or "None", "selected": int(n == "")} for n in ("", *names)}
        return {"rule": {"gateway": options("WAN_GW", "LTE_GW6"), "sched": options("Arbeitszeit"), "action": options("pass")}}

    # ---------------------------------------------------------------- DHCP
    def selection(self):
        return {i: {"value": r["descr"] or i.upper(), "selected": int(i in self.listening)} for i, r in self.interfaces.items()}

    def GET_kea_dhcpv4_get(self, _d):
        return {"dhcpv4": {"general": {"enabled": str(int(self.dhcp == "kea")), "interfaces": self.selection()}}}

    def GET_dnsmasq_settings_get(self, _d):
        return {"dnsmasq": {"enable": str(int(self.dhcp == "dnsmasq")), "interface": self.selection()}}

    def POST_kea_dhcpv4_set(self, data):
        general = data["dhcpv4"]["general"]
        self.general.append(general)
        self.listening = general.get("interfaces", ",".join(self.listening)).split(",")
        for subnet in self.subnets.values():
            for iface in self.interfaces.values() if subnet["option_data_autocollect"] == "1" else ():
                address = iface["ipaddr"].split("/")[0]
                if address and ipaddress.ip_address(address) in ipaddress.ip_network(subnet["subnet"]):
                    subnet.update({"option_data." + k: address for k in ("routers", "domain_name_servers", "ntp_servers")})
        return {"result": "saved"}

    def POST_dnsmasq_settings_set(self, data):
        self.general.append(data["dnsmasq"])
        self.listening = data["dnsmasq"]["interface"].split(",")
        return {"result": "saved"}

    def GET_kea_leases4_search(self, _d):
        return {"rows": [{"address": "10.0.0.101", "hwaddr": "bc:24:11:00:00:03", "hostname": "g101", "if_name": "lan", "expire": 1800000000, "state": "0", "is_reserved": ""}]}

    def GET_dnsmasq_leases_search(self, _d):
        return {"rows": [{"address": "10.0.0.101", "hwaddr": "bc:24:11:00:00:03", "hostname": "g101", "if": "vtnet1", "if_name": "lan", "expire": 1800000000, "lease_type": "dynamic"},
                         {"address": "fe80::1", "hwaddr": "", "hostname": "", "expire": 1800000000}]}

    # ---------------------------------------------------------------- state
    def GET_diagnostics_system_system_information(self, _d):
        return {"name": "fw.intern.test", "versions": ["OPNsense %s-amd64" % self.version, "FreeBSD 14.3-RELEASE-p5", "OpenSSL 3.0.18"], "updates": "Click to check for updates."}

    def GET_diagnostics_system_system_time(self, _d):
        return {"uptime": "12 days, 03:11:05", "datetime": "", "boottime": "", "config": "", "loadavg": "0.21, 0.18, 0.10"}

    def GET_diagnostics_system_system_resources(self, _d):
        return {"memory": {"total": "4000000000", "total_frmt": "3814", "used": 1000000000, "used_frmt": "953"}}

    def GET_diagnostics_system_system_disk(self, _d):
        return {"devices": [{"device": "/dev/gpt/rootfs", "type": "ufs", "blocks": "48G", "used": "6G", "available": "38G", "used_pct": 12, "mountpoint": "/"}]}

    def GET_diagnostics_system_system_swap(self, _d):
        return {"swap": [{"device": "/dev/gpt/swapfs", "total": "8388608", "used": "0"}]}

    def GET_diagnostics_firewall_pf_states(self, _d):
        return {"current": "1234", "limit": "200000"}

    def GET_routes_gateway_status(self, _d):
        return {"status": "ok", "items": [
            {"name": "WAN_GW", "address": "198.51.100.1", "monitor": "1.1.1.1", "status": "none", "loss": "0.0 %", "delay": "4.2 ms", "stddev": "0.4 ms", "status_translated": "Online"},
            {"name": "LTE_GW6", "address": "2001:db8::1", "monitor": "~", "status": "down", "loss": "100.0 %", "delay": "~", "stddev": "~", "status_translated": "Offline"}]}

    def devices_of(self):
        return ["vtnet0", "vtnet1", "vtnet2", *(v["vlanif"] for v in self.vlans.values())]

    def GET_interfaces_overview_interfacesInfo(self, _d):
        rows = []
        for n, device in enumerate(["lo0", "enc0", *self.devices_of()]):
            iid, iface = next(((i, r) for i, r in self.interfaces.items() if r["if"] == device), ("", None))
            row = {"device": device, "macaddr": "00:50:56:00:00:0%d" % n, "status": "up", "media": "Ethernet autoselect", "identifier": iid,
                   "description": iface["descr"] or iid.upper() if iface else "Unassigned Interface"}
            if iface:
                row.update(enabled=iface["enable"] == "1", addr4=iface["ipaddr"], link_type={"staticv4": "static", "": "none"}.get(iface["type4"], iface["type4"]),
                           statistics={"bytes received": str(10 ** 9 * n), "bytes transmitted": "300000000"})
            rows.append(row)
        return {"rows": rows}


class Handler(fakepve.Handler):
    """Authentication, errors and encoding of the API."""

    def handle_any(self):
        path = self.path.partition("?")[0]
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if not path.startswith("/api/"):
            return self.send(200, b"<!doctype html>", "text/html")
        path = path[len("/api"):]
        token = base64.b64encode(("%s:%s" % (self.host.KEY, self.host.SECRET)).encode()).decode()
        if self.headers.get("Authorization") != "Basic " + token:
            self.host.calls.append(("DENIED", path, {}, None))
            return self.reply(401, {"status": 401, "message": "Authentication Failed"})
        data = {}
        if raw:
            if self.headers.get("Content-Type") != "application/json":
                return self.reply(400, {"status": 400, "message": "Invalid JSON syntax"})
            data = json.loads(raw)
        self.host.calls.append((self.command, path, copy.deepcopy(data), "api"))
        time.sleep(self.host.delay)
        try:
            return self.reply(200, self.host.answer(self.command, path, data, None))
        except Refuse as exc:
            return self.reply(exc.status, {"status": 403, "message": str(exc)} if exc.status == 403 else {"errorMessage": str(exc), "errorTitle": "An API exception occurred"})
        except AttributeError as exc:
            if "object has no attribute" not in str(exc):
                raise
            return self.reply(404, {"errorMessage": "Endpoint not found"})

    def reply(self, status, data):
        return self.send(status, html.escape(json.dumps(data), quote=False).encode())

    do_GET = do_POST = do_PUT = do_DELETE = handle_any


FakeOpnsense.handler = Handler
FakeOpnsense.delay = 0

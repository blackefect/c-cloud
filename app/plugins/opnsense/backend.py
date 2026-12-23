"""OPNsense: driver for the built-in API (26.1 and later).

Objects have a stable uuid. Searches return flat rows ("source.network"), writes expect nested objects. Traps:
`set…` creates an object if the uuid is unknown, a refused change is answered with HTTP 200 and
{"result": "failed", "validations": {…}}, and "&", "<" and ">" are encoded like in HTML in all answers.
"""

import base64
import html
import re

import pve
from common import ApiError
from firewalls import Firewalls, Kind

ALL = {"rowCount": -1}
API = {  # names of the actions: search<X>, add<X>, set<X>/uuid, del<X>/uuid; key: name of the object in writes
    "rules": ("/api/firewall/filter/", "Rule", "rule"),
    "forwards": ("/api/firewall/d_nat/", "Rule", "rule"),
    "aliases": ("/api/firewall/alias/", "Item", "alias"),
    "interfaces": ("/api/interfaces/assignment/", "Item", "interface"),
    "vlans": ("/api/interfaces/vlan_settings/", "Item", "vlan"),
    "hosts": ("/api/unbound/settings/", "HostOverride", "host"),
    "subnets": ("/api/kea/dhcpv4/", "Subnet", "subnet4"),
    "reservations": ("/api/kea/dhcpv4/", "Reservation", "reservation"),
    "ranges": ("/api/dnsmasq/settings/", "Range", "range"),
    "devices": ("/api/dnsmasq/settings/", "Host", "host"),
}
OVERVIEW = {"time": "/api/diagnostics/system/system_time", "resources": "/api/diagnostics/system/system_resources",
            "disk": "/api/diagnostics/system/system_disk", "swap": "/api/diagnostics/system/system_swap",
            "states": "/api/diagnostics/firewall/pf_states", "gateways": "/api/routes/gateway/status",
            "interfaces": "/api/interfaces/overview/interfacesInfo/1"}
ICMP6 = {"unreach": "1", "toobig": "2", "timex": "3", "paramprob": "4", "echoreq": "128", "echorep": "129", "listqry": "130",
         "listenrep": "131", "listendone": "132", "routersol": "133", "routeradv": "134", "neighbrsol": "135",
         "neighbradv": "136", "redir": "137"}
ICMP6_NAMES = {number: name for name, number in ICMP6.items()}
# fields of OPNsense -> fields of the user interface, for the messages of a refused change
FIELDS = {"action": "type", "description": "descr", "source_net": "source", "source_not": "source", "destination_net": "destination",
          "destination_not": "destination", "source.network": "source", "destination.network": "destination", "source.port": "source_port",
          "destination.port": "destination_port", "local-port": "local_port", "content": "entries", "type4": "typev4", "ipaddr": "cidr",
          "pools": "range_from", "start_addr": "range_from", "end_addr": "range_to", "subnet": "range_from", "lease_time": "defaultleasetime",
          "ip_address": "ipaddr", "hw_address": "mac", "hwaddr": "mac", "icmp6type": "icmptype", "server": "ip"}
VIRTUAL = re.compile(r"(lo|enc|pflog|pfsync)\d+")


def decoded(value):
    if isinstance(value, dict):
        return {k: decoded(v) for k, v in value.items()}
    if isinstance(value, list):
        return [decoded(v) for v in value]
    return value.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&") if isinstance(value, str) else value


def flag(value):
    return "1" if value else "0"


def is_set(value):
    return str(value) == "1" or value is True


def words(value):
    return [w.strip() for w in str(value or "").split(",") if w.strip()]


def number(value):
    try:
        return float(re.sub(r"[^0-9.]", "", str(value)))
    except ValueError:
        return None


def seconds(text):
    """Seconds of "3 days, 04:05:06" or "04:05:06"; None if the text is something else."""
    m = re.fullmatch(r"(?:(\d+)\D+)?(\d+):(\d\d):(\d\d)", str(text or "").strip())
    return sum(int(v or 0) * n for v, n in zip(m.groups(), (86400, 3600, 60, 1))) if m else None


def port_in(value):
    return re.sub(r"^(\d+)-(\d+)$", r"\1:\2", str(value or "")) or None


def port_out(value):
    return re.sub(r"^(\d+):(\d+)$", r"\1-\2", str(value or ""))


def address_in(value, negated, interfaces):
    parts = [p[:-2] + ":ip" if p.endswith("ip") and p[:-2] in interfaces else p for p in words(value)] or ["any"]
    return ("!" if is_set(negated) else "") + ",".join(parts)


def address_out(value):
    """(addresses, "1" if they are inverted)"""
    text = str(value or "any")
    return ",".join(re.sub(r":ip$", "ip", p) for p in words(text.lstrip("!"))) or "any", flag(text.startswith("!"))


class Plugin(Firewalls):
    id = "opnsense"
    title = "OPNsense"
    credentials = {"key": "den API-Key", "secret": "das API-Secret"}
    areas = ("interfaces", "firewall", "dhcp", "dns")
    kinds = {
        "rules": Kind("firewall", "type interface ipprotocol protocol icmptype source source_port destination destination_port descr "
                      "disabled log gateway sched quick direction"),
        "forwards": Kind("firewall", "interface ipprotocol protocol source source_port destination destination_port target local_port "
                         "disabled nordr descr natreflection associated_rule_id"),
        "aliases": Kind("firewall", "name type descr address"),
        "interfaces": Kind("interfaces", "if descr enable typev4 ipaddr subnet gateway mtu blockpriv blockbogons lock"),
        "vlans": Kind("interfaces", "if tag descr"),
        "dhcp": Kind("dhcp", "interface enable range_from range_to domain gateway dnsserver ntpserver defaultleasetime"),
        "mappings": Kind("dhcp", "mac ipaddr hostname descr"),
        "hosts": Kind("dns", "host domain ip descr"),
        # only read
        **{name: Kind(identity="name") for name in ("services", "leases", "groups", "ports", "gateways", "schedules")},
    }

    # ------------------------------------------------------------ API
    def headers(self, entry):
        return {"Authorization": "Basic " + base64.b64encode(("%s:%s" % (entry["key"], entry["secret"])).encode()).decode()}

    def result(self, status, reason, answer, path):
        answer = decoded(answer)
        if status == 403:
            raise pve.PveError(403, "Dem Benutzer des API-Schlüssels fehlt eine Berechtigung (%s)" % path.split("?")[0])
        if status == 404:
            raise pve.PveError(424, "Die OPNsense-API kennt %s nicht – benötigt wird OPNsense 26.1 oder neuer" % path.split("?")[0])
        if status in (502, 503, 504):
            raise pve.PveError(504 if status == 503 else status, "OPNsense antwortet nicht (%s)" % reason)
        if status != 200 and not answer:
            raise pve.PveError(424, "Keine gültige Antwort der OPNsense-API auf %s (HTTP %d)" % (path.split("?")[0], status))
        if status >= 400 or "errorMessage" in answer:
            text = html.unescape(str(answer.get("errorMessage") or answer.get("message") or reason)).strip()
            raise pve.PveError(409, "OPNsense lehnt die Anfrage ab: " + text)
        if answer.get("result") == "failed" or answer.get("validations"):
            errors, texts = {}, []
            for field, message in (answer.get("validations") or {}).items():
                message = html.unescape(" ".join(message) if isinstance(message, list) else str(message))
                name = field.partition(".")[2]
                errors.setdefault(FIELDS.get(name, name), message)
                texts.append(message)
            raise pve.PveError(400, "OPNsense lehnt die Angaben ab: " + (" ".join(dict.fromkeys(texts)) or "keine Begründung"), errors)
        return answer

    def version(self, entry, timeout=20):
        info = self.call(entry, "GET", "/api/diagnostics/system/system_information", timeout=timeout)
        m = re.match(r"OPNsense\S* (\d[^-\s]*)", str((info.get("versions") or [""])[0]))
        if not m:
            raise pve.PveError(424, "Unter dieser Adresse antwortet keine OPNsense")
        return m.group(1)

    def search(self, entry, name):
        base, item, _key = API[name]
        rows = self.call(entry, "GET", "%ssearch%s" % (base, item), ALL).get("rows")
        if not isinstance(rows, list):
            raise pve.PveError(424, "Unerwartete Antwort der OPNsense-API auf %ssearch%s" % (base, item))
        return rows

    def send(self, entry, name, action, values=None, uuid=None):
        base, item, key = API[name]
        path = base + action + item + ("/" + uuid if uuid else "")
        res = self.call(entry, "POST", path, {key: values} if values is not None else {}, timeout=60)
        if res.get("result") not in ("saved", "deleted"):
            raise pve.PveError(409, "OPNsense hat die Änderung nicht übernommen (%s)" % (res.get("result") or "keine Rückmeldung"))
        return res.get("uuid")

    def _reconfigure(self, entry, path):
        res = self.call(entry, "POST", path, timeout=90)
        if str(res.get("status")).strip().lower() != "ok":
            raise pve.PveError(409, "OPNsense konnte die Änderungen nicht anwenden: %s" % (res.get("status_msg") or res.get("status") or "keine Rückmeldung"))

    def activate(self, entry, area):
        if area == "interfaces":
            self._reconfigure(entry, "/api/interfaces/vlan_settings/reconfigure")
            if self.features(entry)["interfaces"] and self.call(entry, "GET", "/api/interfaces/assignment/pending").get("status") == "pending":
                self._reconfigure(entry, "/api/interfaces/assignment/reconfigure")
        elif area == "firewall":
            self._reconfigure(entry, "/api/firewall/alias/reconfigure")
            self._reconfigure(entry, "/api/firewall/filter/apply")
        elif area == "dhcp":
            service = self.features(entry)["dhcp"]
            if service == "kea":  # only this fills in the values that OPNsense determines itself (gateway, DNS server)
                self.call(entry, "POST", "/api/kea/dhcpv4/set", {"dhcpv4": {"general": {"enabled": "1"}}})
            if service:
                self._reconfigure(entry, "/api/%s/service/reconfigure" % service)
        else:
            self._reconfigure(entry, "/api/unbound/service/reconfigure")

    def control(self, entry, row, action):
        self.call(entry, "POST", "/api/core/service/%s/%s" % (action, row["id"]), timeout=60)

    def features(self, entry):
        """dhcp: the active server ("kea", "dnsmasq" or ""); interfaces: whether they can be edited (26.7 and later)."""
        if "features" not in entry:  # the entry lives as long as the request
            entry["features"] = self._features(entry)
        return entry["features"]

    def _features(self, entry):
        found = self.parallel(entry, {"kea": "/api/kea/dhcpv4/get", "dnsmasq": "/api/dnsmasq/settings/get"})

        def config(name, key):
            return {} if isinstance(found[name], pve.PveError) else found[name].get(key) or {}

        kea, dnsmasq = config("kea", "dhcpv4").get("general") or {}, config("dnsmasq", "dnsmasq")
        dhcp = "kea" if is_set(kea.get("enabled")) else "dnsmasq" if is_set(dnsmasq.get("enable")) else ""
        listening = [k for k, v in ((kea.get("interfaces") if dhcp == "kea" else dnsmasq.get("interface")) or {}).items() if k and is_set(v.get("selected"))]
        parts = tuple(int(n) for n in re.findall(r"\d+", str(entry.get("version")))[:2])
        return {"dhcp": dhcp, "listening": listening, "interfaces": parts >= (26, 7)}

    # ------------------------------------------------------------ overview
    def state(self, entry):
        res = self.parallel(entry, OVERVIEW)
        out = {}

        def part(name, *names):
            """The answers if all of them can be read; else the error is noted for `name`."""
            answers = [res[n] for n in names or (name,)]
            failed = next((a for a in answers if isinstance(a, pve.PveError)), None)
            if failed:
                out[name] = failed
            return None if failed else answers

        system = part("system", "time", "resources")
        if system:
            memory = system[1].get("memory") or {}
            total, used = number(memory.get("total")), number(memory.get("used"))
            disks = res["disk"].get("devices") or [] if isinstance(res["disk"], dict) else []
            root = next((d for d in disks if d.get("mountpoint") == "/"), {})
            swaps = res["swap"].get("swap") or [] if isinstance(res["swap"], dict) else []
            size = sum(number(s.get("total")) or 0 for s in swaps)
            out["system"] = {
                "uptime": seconds(system[0].get("uptime")) or system[0].get("uptime"), "load": [number(n) for n in words(system[0].get("loadavg"))],
                "memory": 100 * used / total if total and used is not None else None, "disk": number(root.get("used_pct")) if root else None,
                "swap": 100 * sum(number(s.get("used")) or 0 for s in swaps) / size if size else None}
        states = part("states")
        if states:
            out["states"] = {"current": number(states[0].get("current")), "maximum": number(states[0].get("limit"))}
        gateways = part("gateways")
        if gateways:
            out["gateways"] = [self._gateway(g) for g in gateways[0].get("items") or []]
        interfaces = part("interfaces")
        if interfaces:
            out["interfaces"] = [{
                "name": i.get("description"), "if": i.get("device"), "enable": bool(i.get("enabled")), "up": i.get("status") == "up", "address": i.get("addr4"),
                "media": i.get("media"), "rx": number((i.get("statistics") or {}).get("bytes received")), "tx": number((i.get("statistics") or {}).get("bytes transmitted")),
            } for i in interfaces[0].get("rows") or [] if i.get("identifier")]
        return out

    @staticmethod
    def _gateway(g):
        status = str(g.get("status") or "")
        state, text = {"none": ("ok", "Online"), "down": ("err", "Offline"), "force_down": ("err", "Offline (erzwungen)")}.get(
            status, ("warn", {"loss": "Paketverlust", "delay": "Hohe Antwortzeit", "delay+loss": "Paketverlust und hohe Antwortzeit"}.get(status, "Unbekannt")))
        return {"name": g.get("name"), "address": g.get("address"), "monitor": "" if g.get("monitor") == "~" else g.get("monitor"), "delay": number(g.get("delay")),
                "loss": number(g.get("loss")), "state": state, "text": text}

    # ------------------------------------------------------------ reading objects
    def read(self, entry, name):
        return getattr(self, "_read_" + name)(entry)

    def _names(self, entry):
        """Interfaces and groups that rules can refer to: {identifier: name}."""
        found = self.call(entry, "GET", "/api/firewall/filter/getInterfaceList")
        return [{i["value"]: i["label"] for i in (found.get(part) or {}).get("items") or []} for part in ("interfaces", "groups")]

    def _read_rules(self, entry):
        interfaces, groups = self._names(entry)
        by_name = {label: ident for ident, label in {**groups, **interfaces}.items()}
        rows = []
        for i, r in enumerate(self.search(entry, "rules")):
            other = bool(r.get("legacy"))  # generated by OPNsense or from its former rule page: names instead of identifiers, no uuid
            refs = [by_name.get(n, n) if other else n for n in words(r.get("interface"))]
            protocol = str(r.get("protocol") or "any").lower()
            types = words(r.get("icmptype")) or [ICMP6_NAMES.get(t, t) for t in words(r.get("icmp6type"))]
            row = {
                "id": "a%d" % i if other else r["uuid"], "key": None if other else r["uuid"], "type": r.get("action"), "interface": refs or ["any"],
                "ipprotocol": r.get("ipprotocol") or "inet46", "protocol": {"any": None, "ipv6-icmp": "icmp"}.get(protocol, protocol),
                "icmptype": types or None,
                "source": address_in(r.get("source_net"), r.get("source_not"), interfaces), "source_port": port_in(r.get("source_port")),
                "destination": address_in(r.get("destination_net"), r.get("destination_not"), interfaces),
                "destination_port": port_in(r.get("destination_port")), "descr": r.get("description") or "", "disabled": not is_set(r.get("enabled")),
                "log": is_set(r.get("log")), "gateway": r.get("gateway") or None, "sched": r.get("sched") or None, "quick": is_set(r.get("quick")),
                "direction": r.get("direction") or "in", "floating": len(refs) != 1 or is_set(r.get("interfacenot")), "interfacenot": is_set(r.get("interfacenot"))}
            if other:
                row["locked"] = "automatisch" if r.get("is_automatic") else "bisherige Regelseite der OPNsense"
                row.update(fixed=True, automatic=bool(r.get("is_automatic")))
            rows.append(row)
        return rows

    def _read_forwards(self, entry):
        interfaces = self._names(entry)[0]
        rows = []
        for r in self.search(entry, "forwards"):
            row = {
                "id": r["uuid"], "interface": words(r.get("interface")) or ["any"], "ipprotocol": r.get("ipprotocol") or "inet46",
                "protocol": r.get("protocol") or "any", "target": address_in(r.get("target"), 0, interfaces) if r.get("target") else "",
                "local_port": port_in(r.get("local-port")), "disabled": is_set(r.get("disabled")), "nordr": is_set(r.get("nordr")),
                "descr": r.get("descr") or "", "natreflection": r.get("natreflection") or None,
                "associated_rule_id": {"rule": "new"}.get(r.get("pass"), r.get("pass") or "")}
            for side in ("source", "destination"):
                row[side] = address_in(r.get(side + ".network"), r.get(side + ".not"), interfaces)
                row[side + "_port"] = port_in(r.get(side + ".port"))
            if r.get("is_automatic") or not re.fullmatch(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}", r["uuid"]):
                row.update(locked="automatisch", fixed=True, automatic=True)
            rows.append(row)
        return rows

    def _read_aliases(self, entry):
        return [{"id": r["uuid"], "name": r.get("name"), "type": r.get("type"), "descr": r.get("description") or "", "disabled": not is_set(r.get("enabled")),
                 "address": [line.strip() for line in str(r.get("content") or "").split("\n") if line.strip()]} for r in self.search(entry, "aliases")]

    def _overview(self, entry):
        return self.call(entry, "GET", "/api/interfaces/overview/interfacesInfo", ALL).get("rows") or []

    def _read_interfaces(self, entry):
        seen = {i["identifier"]: i for i in self._overview(entry) if i.get("identifier") and not VIRTUAL.fullmatch(str(i.get("device")))}
        if not self.features(entry)["interfaces"]:
            return [self._interface(ident, {
                "if": i.get("device"), "descr": i.get("description"), "enable": flag(i.get("enabled")), "ipaddr": i.get("addr4"),
                "type4": {"static": "staticv4", "none": ""}.get(i.get("link_type"), i.get("link_type"))}, i, "bearbeiten ab OPNsense 26.7") for ident, i in seen.items()]
        rows = [r for r in self.search(entry, "interfaces") if not VIRTUAL.fullmatch(str(r.get("if")))]
        return [self._interface(r["uuid"], r, seen.get(r["uuid"], {})) for r in rows]

    @staticmethod
    def _interface(ident, r, seen, locked=None):
        kind = r.get("type4") or "none"
        address, _, bits = str((r.get("ipaddr") if kind == "staticv4" else "") or seen.get("addr4") or "").partition("/")
        row = {"id": ident, "ref": ident, "descr": r.get("descr") or ident.upper(), "if": r.get("if"), "enable": is_set(r.get("enable")),
               "typev4": {"staticv4": "static"}.get(kind, kind), "ipaddr": address or None, "subnet": int(bits) if bits else None,
               "gateway": r.get("gateway") or None, "mtu": int(r["mtu"]) if str(r.get("mtu") or "").isdigit() else None,
               "blockpriv": is_set(r.get("blockpriv")), "blockbogons": is_set(r.get("blockbogons")), "lock": is_set(r.get("lock"))}
        if kind not in ("staticv4", "dhcp", "none"):
            row["dialin"] = kind.upper()
        if locked:
            row["locked"] = locked
        return row

    def _read_vlans(self, entry):
        rows = []
        for r in self.search(entry, "vlans"):  # "vlan01 [DMZ]": the interface that uses it
            name, _, used = str(r.get("vlanif") or "").partition(" [")
            rows.append({"id": r["uuid"], "if": r.get("if"), "tag": int(r.get("tag") or 0), "descr": r.get("descr") or "", "name": name, "used": used.rstrip("]") or None})
        return rows

    def _read_ports(self, entry):
        ports = [{"if": i.get("device"), "mac": i.get("macaddr"), "in_use_by": i.get("identifier") or None}
                 for i in self._overview(entry) if not VIRTUAL.fullmatch(str(i.get("device")))]
        return ports

    def _read_groups(self, entry):
        return [{"ifname": ident, "descr": label} for ident, label in self._names(entry)[1].items()]

    def _options(self, entry, field):
        rule = self.call(entry, "GET", "/api/firewall/filter/getRule").get("rule") or {}
        return [k for k in (rule.get(field) or {}) if k] if isinstance(rule.get(field), dict) else []

    def _read_gateways(self, entry):
        rows = [{"name": name} for name in self._options(entry, "gateway")]
        known = {g.get("name"): str(g.get("address") or "") for g in self.call(entry, "GET", "/api/routes/gateway/status").get("items") or []}
        for row in rows:
            row["ipprotocol"] = "inet6" if ":" in known.get(row["name"], "") or row["name"].endswith("6") else "inet"
        return rows

    def _read_schedules(self, entry):
        return [{"name": name} for name in self._options(entry, "sched")]

    def _read_services(self, entry):
        rows = self.call(entry, "GET", "/api/core/service/search", ALL).get("rows") or []
        return [{"id": r["id"], "name": r["id"], "description": r.get("description"), "enabled": True, "status": is_set(r.get("running")),
                 "locked": "dauerhaft aktiv" if is_set(r.get("locked")) else None} for r in rows]

    # -- DHCP and DNS
    def _read_dhcp(self, entry):
        dhcp, interfaces = self.features(entry), self._read_interfaces(entry)
        rows = []
        for r in self.search(entry, "subnets") if dhcp["dhcp"] == "kea" else ():
            first = re.match(r"\s*([0-9.]+)\s*-\s*([0-9.]+)", str(r.get("pools") or ""))
            option = {k: r.get("option_data." + k) or "" for k in ("routers", "domain_name_servers", "domain_name", "ntp_servers")}
            iface = next((i["id"] for i in interfaces if i["typev4"] == "static" and self._same_net(i, r.get("subnet"))), None)
            rows.append({
                "id": r["uuid"], "iface": iface, "interface": iface, "net": r.get("subnet"), "enable": iface in dhcp["listening"],
                "range_from": first and first.group(1), "range_to": first and first.group(2), "pools": r.get("pools") or "",
                "gateway": option["routers"] or None, "domain": option["domain_name"], "dnsserver": words(option["domain_name_servers"]),
                "ntpserver": words(option["ntp_servers"]), "defaultleasetime": int(r["valid_lifetime"]) if str(r.get("valid_lifetime") or "").isdigit() else None})
        for r in self.search(entry, "ranges") if dhcp["dhcp"] == "dnsmasq" else ():
            if ":" in str(r.get("start_addr")):
                continue  # IPv6
            ident = r.get("interface") or None
            rows.append({
                "id": r["uuid"], "iface": ident, "interface": ident, "enable": not dhcp["listening"] or not ident or ident in dhcp["listening"],
                "range_from": r.get("start_addr"), "range_to": r.get("end_addr") or None, "domain": r.get("domain") or "",
                "defaultleasetime": int(r["lease_time"]) if str(r.get("lease_time") or "").isdigit() else None})
        return rows

    @staticmethod
    def _same_net(iface, net):
        address, _, bits = str(net or "").partition("/")
        if not iface.get("ipaddr") or str(iface.get("subnet")) != bits:
            return False

        def value(ip):
            return sum(int(n) << s for n, s in zip(ip.split("."), (24, 16, 8, 0)))
        shift = 32 - int(bits)
        return value(iface["ipaddr"]) >> shift == value(address) >> shift

    def _read_mappings(self, entry):
        dhcp = self.features(entry)["dhcp"]
        if dhcp == "kea":
            return [{"id": r["uuid"], "parent_id": r.get("subnet"), "mac": str(r.get("hw_address") or "").lower(), "ipaddr": r.get("ip_address") or None,
                     "hostname": r.get("hostname") or "", "descr": r.get("description") or ""} for r in self.search(entry, "reservations")]
        return [{"id": r["uuid"], "mac": str(r["hwaddr"]).lower(), "ipaddr": r.get("ip") or None, "hostname": r.get("host") or "", "descr": r.get("descr") or ""}
                for r in (self.search(entry, "devices") if dhcp else ()) if r.get("hwaddr")]

    def _read_leases(self, entry):
        dhcp = self.features(entry)["dhcp"]
        rows = self.call(entry, "GET", "/api/kea/leases4/search" if dhcp == "kea" else "/api/dnsmasq/leases/search", ALL).get("rows") or [] if dhcp else []
        return [{"id": "%s/%s" % (r.get("address"), r.get("hwaddr")), "ip": r.get("address"), "mac": r.get("hwaddr"), "hostname": r.get("hostname") or "",
                 "iface": r.get("if_name") or r.get("if"), "ends": int(r["expire"]) if str(r.get("expire") or "").isdigit() else None, "online": None,
                 "state": "static" if r.get("lease_type") == "static" or r.get("is_reserved") else "active" if str(r.get("state") or "0") == "0" else "expired"}
                for r in rows if ":" not in str(r.get("address"))]

    def _read_hosts(self, entry):
        return [{"id": r["uuid"], "host": r.get("hostname") or "", "domain": r.get("domain") or "", "ip": [r["server"]], "descr": r.get("description") or "",
                 "disabled": not is_set(r.get("enabled"))} for r in self.search(entry, "hosts") if r.get("rr") in ("A", "AAAA") and r.get("server")]

    # ------------------------------------------------------------ writing objects
    def create(self, entry, name, values, body):
        if name == "dhcp":
            return self._create_dhcp(entry, values)
        if name == "mappings":
            target, payload = self._mapping(entry, dict(values, parent_id=str(body.get("parent_id") or "")))
            self.send(entry, target, "add", payload)
            return None
        if name == "interfaces":
            self._editable(entry)
        payload = self.payload(name, values, {})
        if name == "vlans":
            payload.setdefault("pcp", "0")
        uuid = self.send(entry, name, "add", payload)
        if body.get("top") and name in ("rules", "forwards") and uuid:
            refs = [i for i in values.get("interface") or () if i != "any"]
            peers = self.peers(self.read(entry, name), dict(values, interface=refs, floating=len(refs) != 1) if name == "rules" else values)
            if peers and peers[0]["id"] != uuid:
                self._before(entry, name, uuid, peers[0]["id"])
        return uuid if name == "rules" else None

    def update(self, entry, name, row, changes):
        if name == "dhcp":
            return self._update_dhcp(entry, row, changes)
        if name == "mappings":
            target, payload = self._mapping(entry, changes)
            return self.send(entry, target, "set", payload, row["id"])
        if name == "interfaces":
            self._editable(entry)
            if row.get("dialin"):
                raise ApiError(409, "Einwahlverbindungen (PPPoE, PPTP, L2TP) lassen sich nur direkt in OPNsense bearbeiten")
        payload = self.payload(name, changes, row)
        if name == "vlans":  # OPNsense derives the name of the device from both
            payload.update({"if": payload.get("if", row["if"]), "tag": payload.get("tag", str(row["tag"]))})
        return self.send(entry, name, "set", payload, row["id"])

    def delete(self, entry, name, row):
        target = name
        if name in ("dhcp", "mappings"):
            kea = self.features(entry)["dhcp"] == "kea"
            target = {"dhcp": ("ranges", "subnets"), "mappings": ("devices", "reservations")}[name][kea]
        if name == "interfaces":
            self._editable(entry)
        self.send(entry, target, "del", uuid=row["id"])

    def move(self, entry, name, row, peers, pos):
        old = peers.index(row)
        if pos < old:
            return self._before(entry, name, row["id"], peers[pos]["id"])
        # there is no "behind": the place in front of the next one, or the last one moves in front of the row
        if pos + 1 < len(peers):
            return self._before(entry, name, row["id"], peers[pos + 1]["id"])
        if old + 1 < pos:
            self._before(entry, name, row["id"], peers[pos]["id"])
        return self._before(entry, name, peers[pos]["id"], row["id"])

    def _before(self, entry, name, uuid, other):
        res = self.call(entry, "POST", "%smoveRuleBefore/%s/%s" % (API[name][0], uuid, other))
        if res.get("status") != "ok":
            raise pve.PveError(409, "OPNsense hat die Regel nicht verschoben (%s)" % (res.get("message") or res.get("status")))

    def _editable(self, entry):
        if not self.features(entry)["interfaces"]:
            raise ApiError(409, "Schnittstellen lassen sich über die API erst ab OPNsense 26.7 bearbeiten")

    def payload(self, name, values, row):
        """The given fields in the form of OPNsense."""
        return getattr(self, "_write_" + name)(values, dict(row, **values))

    @staticmethod
    def _take(values, texts="", flags=""):
        """Fields that are passed on under another name ("ours=theirs") as text or as "1"/"0"."""
        out = {}
        for spec, convert in ((texts, lambda v: str(v if v is not None else "")), (flags, flag)):
            for ours, _, theirs in (field.partition("=") for field in spec.split()):
                if ours in values:
                    out[theirs or ours] = convert(values[ours])
        return out

    @staticmethod
    def _refs(value):
        """Interfaces of a rule; OPNsense knows "all" as an empty list."""
        return ",".join(r for r in ([value] if isinstance(value, str) else value or []) if r != "any")

    def _write_rules(self, values, rule):
        out = self._take(values, "type=action ipprotocol descr=description gateway sched direction", "log quick")
        if "disabled" in values:
            out["enabled"] = flag(not values["disabled"])
        if "interface" in values:
            out["interface"] = self._refs(values["interface"])
        for side in ("source", "destination"):
            if side in values:
                out[side + "_net"], out[side + "_not"] = address_out(values[side])
            if side + "_port" in values:
                out[side + "_port"] = port_out(values[side + "_port"])
        if {"protocol", "icmptype", "ipprotocol"} & set(values):
            protocol, ipv6 = rule.get("protocol"), rule.get("ipprotocol") == "inet6"
            types = [t for t in rule.get("icmptype") or [] if t != "any"] if protocol == "icmp" else []
            if ipv6 and any(t not in ICMP6 and not str(t).isdigit() for t in types):
                raise ApiError(400, "Diesen ICMP-Typ gibt es bei IPv6 nicht", {"icmptype": "Gibt es bei IPv6 nicht"})
            out.update(protocol="any" if not protocol else "IPV6-ICMP" if protocol == "icmp" and ipv6 else protocol.upper(),
                       icmptype="" if ipv6 else ",".join(types), icmp6type=",".join(ICMP6.get(t, t) for t in types) if ipv6 else "")
            if not re.search("tcp|udp", protocol or ""):
                out.update(source_port="", destination_port="")
        return out

    def _write_forwards(self, values, rule):
        out = self._take(values, "ipprotocol descr natreflection", "disabled nordr")
        if "interface" in values:
            out["interface"] = self._refs(values["interface"])
        if "target" in values:
            out["target"] = address_out(values["target"])[0] if values["target"] else ""
        if "local_port" in values:
            out["local-port"] = port_out(values["local_port"])
        if "associated_rule_id" in values:
            out["pass"] = {"new": "rule"}.get(values["associated_rule_id"], values["associated_rule_id"] or "")
        for side in ("source", "destination"):
            part = {}
            if side in values:
                part["network"], part["not"] = address_out(values[side])
            if side + "_port" in values:
                part["port"] = port_out(values[side + "_port"])
            if part:
                out[side] = part
        if "protocol" in values:
            protocol = values["protocol"] or "any"
            out["protocol"] = "" if protocol == "any" else protocol
            if not re.search("tcp|udp", protocol):
                out["local-port"] = ""
                for side in ("source", "destination"):
                    out.setdefault(side, {})["port"] = ""
        return out

    def _write_aliases(self, values, _row):
        out = self._take(values, "name type descr=description")
        if "address" in values:
            out["content"] = "\n".join(str(a) for a in values["address"] or [])
        return out

    def _write_vlans(self, values, _row):
        return self._take(values, "if tag descr")

    def _write_hosts(self, values, _row):
        out = self._take(values, "host=hostname domain descr=description")
        if "ip" in values:
            if len(values["ip"] or []) != 1:
                raise ApiError(400, "OPNsense speichert je Eintrag genau eine Adresse", {"ip": "Genau eine Adresse eingeben"})
            out.update(server=str(values["ip"][0]), rr="AAAA" if ":" in str(values["ip"][0]) else "A")
        return out

    def _write_interfaces(self, values, row):
        out = self._take(values, "if descr mtu", "enable blockpriv blockbogons lock")
        if {"typev4", "ipaddr", "subnet", "gateway"} & set(values):
            static = row.get("typev4") == "static"
            out.update(type4={"static": "staticv4", "none": ""}.get(row.get("typev4"), row.get("typev4") or ""),
                       ipaddr="%s/%s" % (row.get("ipaddr"), row.get("subnet")) if static else "", gateway=(row.get("gateway") or "") if static else "")
        return out

    # -- DHCP: Kea (subnets) or Dnsmasq (ranges)
    def _listen(self, entry, dhcp, iface):
        """Lets the DHCP server answer on an interface."""
        if iface in dhcp["listening"] or (dhcp["dhcp"] == "dnsmasq" and not dhcp["listening"]):  # Dnsmasq: none selected = all
            return
        names = ",".join(dhcp["listening"] + [iface])
        path, data = {"kea": ("/api/kea/dhcpv4/set", {"dhcpv4": {"general": {"interfaces": names}}}),
                      "dnsmasq": ("/api/dnsmasq/settings/set", {"dnsmasq": {"interface": names}})}[dhcp["dhcp"]]
        self.call(entry, "POST", path, data)

    def _create_dhcp(self, entry, values):
        dhcp = self.features(entry)
        iface = next((i for i in self._read_interfaces(entry) if i["id"] == values.get("interface")), None)
        if not dhcp["dhcp"]:
            raise ApiError(409, "Auf dieser OPNsense ist weder Kea noch Dnsmasq aktiv. Bitte zuerst dort einen DHCP-Server einschalten.")
        if not iface or iface["typev4"] != "static" or not iface["ipaddr"]:
            raise ApiError(400, "Der DHCP-Server braucht eine Schnittstelle mit statischer IPv4-Adresse")
        self._listen(entry, dhcp, iface["id"])
        if dhcp["dhcp"] == "kea":
            shift = 32 - iface["subnet"]
            net = sum(int(n) << s for n, s in zip(iface["ipaddr"].split("."), (24, 16, 8, 0))) >> shift << shift
            payload = dict(self._subnet(values, {}, iface["ipaddr"]), subnet="%s/%d" % (".".join(str(net >> s & 255) for s in (24, 16, 8, 0)), iface["subnet"]))
            self.send(entry, "subnets", "add", payload)
        else:
            self.send(entry, "ranges", "add", dict(self._range(values), interface=iface["id"]))

    def _update_dhcp(self, entry, row, changes):
        dhcp = self.features(entry)
        if changes.get("enable") is False:
            raise ApiError(409, "Zum Abschalten den DHCP-Bereich löschen")
        if row.get("iface"):
            self._listen(entry, dhcp, row["iface"])
        if dhcp["dhcp"] == "kea":
            own = next((i["ipaddr"] for i in self._read_interfaces(entry) if i["id"] == row["iface"]), None)
            target, payload = "subnets", self._subnet(changes, row, own)
        else:
            target, payload = "ranges", self._range(changes)
        if payload:
            self.send(entry, target, "set", payload, row["id"])

    def _subnet(self, values, row, own):
        """`own`: address of the firewall in this network."""
        out, merged = self._take(values, "defaultleasetime=valid_lifetime"), dict(row, **values)
        if {"range_from", "range_to"} & set(values):
            pools = [p.strip() for p in str(row.get("pools") or "").split("\n") if p.strip()]
            pools[:1] = ["%s-%s" % (merged.get("range_from"), merged.get("range_to"))]  # others are kept
            out["pools"] = "\n".join(pools)
        if {"gateway", "domain", "dnsserver", "ntpserver"} & set(values):
            gateway, domain, dns, ntp = (merged.get(k) or "" for k in ("gateway", "domain", "dnsserver", "ntpserver"))
            if gateway or domain or dns or ntp:
                out.update(option_data_autocollect="0", option_data={
                    "routers": "" if gateway == "none" else gateway or own or "", "domain_name": domain,
                    "domain_name_servers": ",".join(dns) or own or "", "ntp_servers": ",".join(ntp)})
            else:  # OPNsense hands out itself as gateway, DNS and time server
                out["option_data_autocollect"] = "1"
        return out

    def _range(self, values):
        return self._take(values, "range_from=start_addr range_to=end_addr domain defaultleasetime=lease_time")

    def _mapping(self, entry, values):
        if self.features(entry)["dhcp"] == "kea":
            return "reservations", self._take(values, "parent_id=subnet mac=hw_address ipaddr=ip_address hostname descr=description")
        return "devices", self._take(values, "mac=hwaddr ipaddr=ip hostname=host descr")

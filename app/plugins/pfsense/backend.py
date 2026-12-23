"""pfSense: driver for the REST API package (pfSense-pkg-RESTAPI, /api/v2).

pfSense identifies objects by their position in the configuration, so an id may belong to another object as soon as
someone adds, moves or deletes one. Rules have a stable identifier in addition, their tracker.
"""

import re

import pve
from common import ApiError
from firewalls import Firewalls, Kind

APPLY = {"interfaces": "/interface/apply", "firewall": "/firewall/apply",
         "dhcp": "/services/dhcp_server/apply", "dns": "/services/dns_resolver/apply"}
ALIAS_USERS = (("Regel", "/firewall/rules"), ("Portweiterleitung", "/firewall/nat/port_forwards"), ("Alias", "/firewall/aliases"),
               ("Ausgehendes NAT", "/firewall/nat/outbound/mappings"), ("1:1-NAT", "/firewall/nat/one_to_one/mappings"),
               ("Statische Route", "/routing/static_routes"))
OVERVIEW = {"system": "/status/system", "gateways": "/status/gateways", "interfaces": "/status/interfaces", "states": "/firewall/states/size"}


def uptime(text):
    """Seconds of "12 Days 03 Hours 11 Minutes 05 Seconds"; other languages of the pfSense are passed on as text."""
    parts = [re.search(r"(\d+) " + unit, str(text or "")) for unit in ("Day", "Hour", "Minute", "Second")]
    return sum(int(m.group(1)) * n for m, n in zip(parts, (86400, 3600, 60, 1)) if m) if any(parts) else text


class Plugin(Firewalls):
    id = "pfsense"
    title = "pfSense"
    credentials = {"key": "den API-Schlüssel"}
    areas = tuple(APPLY)
    kinds = {  # many: lists all objects, one: creates, changes and deletes one
        "rules": Kind("firewall", "type interface ipprotocol protocol icmptype source source_port destination destination_port descr "
                      "disabled log dscp tag statetype tcp_flags_any tcp_flags_out_of tcp_flags_set gateway sched dnpipe "
                      "pdnpipe defaultqueue ackqueue floating quick direction", "tracker associated_rule_id",
                      many="/firewall/rules", one="/firewall/rule"),
        "forwards": Kind("firewall", "interface ipprotocol protocol source source_port destination destination_port target local_port "
                         "disabled nordr nosync descr natreflection associated_rule_id", "created_time",
                         many="/firewall/nat/port_forwards", one="/firewall/nat/port_forward"),
        "aliases": Kind("firewall", "name type descr address detail", many="/firewall/aliases", one="/firewall/alias"),
        "interfaces": Kind("interfaces", "if descr enable typev4 ipaddr subnet gateway mtu blockpriv blockbogons",
                           many="/interfaces", one="/interface"),
        "vlans": Kind(None, "if tag pcp descr", many="/interface/vlans", one="/interface/vlan"),
        "dhcp": Kind("dhcp", "interface enable range_from range_to domain gateway dnsserver ntpserver defaultleasetime "
                     "maxleasetime denyunknown", many="/services/dhcp_servers", one="/services/dhcp_server"),
        "mappings": Kind("dhcp", "mac ipaddr cid hostname domain descr gateway dnsserver arp_table_static_entry",
                         many="/services/dhcp_servers", one="/services/dhcp_server/static_mapping"),
        "hosts": Kind("dns", "host domain ip descr", many="/services/dns_resolver/host_overrides", one="/services/dns_resolver/host_override"),
        # only read
        "services": Kind(identity="name description", many="/status/services"),
        "leases": Kind(many="/status/dhcp_server/leases"),
        "groups": Kind(many="/interface/groups"),
        "ports": Kind(many="/interface/available_interfaces"),
        "gateways": Kind(many="/routing/gateways"),
        "schedules": Kind(many="/firewall/schedules"),
    }

    # ------------------------------------------------------------ API
    def headers(self, entry):
        return {"X-API-Key": entry["key"]}

    def call(self, entry, method, path, data=None, timeout=20):
        """Returns `data` of the answer. Writes send JSON, because pfSense checks the types of the values."""
        return super().call(entry, method, "/api/v2" + path, data, timeout)

    def result(self, status, reason, answer, path):
        if "response_id" not in answer:  # login page, nginx error …
            if status in (502, 504):
                raise pve.PveError(status, "pfSense antwortet nicht (%s)" % reason)
            raise pve.PveError(424, "Keine gültige Antwort der pfSense-REST-API auf %s (HTTP %d) – ist das Paket "
                                    "„pfSense-pkg-RESTAPI“ (Version 2) installiert und aktuell?" % (path.split("?")[0], status))
        if status >= 400:
            message = "Dem API-Schlüssel fehlt eine Berechtigung" if status == 403 else "pfSense lehnt die Anfrage ab"
            raise pve.PveError(status, "%s: %s" % (message, answer.get("message") or reason))
        return answer.get("data")

    def version(self, entry, timeout=20):
        version = (self.call(entry, "GET", "/system/version", timeout=timeout) or {}).get("version")
        return re.sub(r"-RELEASE$", "", str(version)) if version else None

    def state(self, entry):
        res = self.parallel(entry, OVERVIEW)

        def convert(part, function):
            if not isinstance(res[part], pve.PveError):
                res[part] = function(res[part] or {})

        convert("system", lambda s: {
            "platform": s.get("platform"), "uptime": uptime(s.get("uptime")), "temperature": s.get("temp_c"),
            "cpu": s.get("cpu_usage"), "cores": s.get("cpu_count"), "load": s.get("cpu_load_avg") or [],
            "memory": s.get("mem_usage"), "disk": s.get("disk_usage"), "swap": s.get("swap_usage")})
        convert("states", lambda s: {"current": s.get("currentstates"), "maximum": s.get("maximumstates")})
        convert("gateways", lambda rows: [self._gateway(g) for g in rows])
        convert("interfaces", lambda rows: [{
            "name": i.get("descr") or i.get("name"), "if": i.get("hwif"), "enable": bool(i.get("enable")), "up": i.get("status") in ("up", "associated"),
            "address": "/".join(str(i[k]) for k in ("ipaddr", "subnet") if i.get(k)), "media": i.get("media"),
            "rx": i.get("inbytes"), "tx": i.get("outbytes")} for i in rows])
        return res

    @staticmethod
    def _gateway(g):
        status, limited = str(g.get("status") or ""), g.get("substatus") not in (None, "", "none")
        if status == "online":
            state, text = ("warn", "Online, eingeschränkt") if limited else ("ok", "Online")
        else:
            down = "down" in status or "offline" in status
            state, text = ("err", "Offline") if down else ("warn", status or "Unbekannt")
        return {"name": g.get("name"), "address": g.get("srcip"), "monitor": g.get("monitorip"), "delay": g.get("delay"),
                "loss": g.get("loss"), "state": state, "text": text}

    def pending(self, fid):
        """pfSense reports the firewall incompletely (rules never, aliases and NAT even after they were
        applied), so the appliance remembers its own changes there."""
        states = self.parallel(self.entry(fid), {area: path for area, path in APPLY.items() if area != "firewall"})
        noted = super().pending(fid)
        return [area for area in APPLY if (area in noted if area == "firewall" else
                                           isinstance(states[area], dict) and states[area].get("applied") is False)]

    def activate(self, entry, area):
        self.call(entry, "POST", APPLY[area], {"async": False}, timeout=90)

    def control(self, entry, row, action):
        self.call(entry, "POST", "/status/service", {"id": row["id"], "name": row["name"], "action": action}, timeout=60)

    # ------------------------------------------------------------ objects
    def _interface_name(self, entry):
        """pfSense names interfaces in rules by description, internal id or device – a setting of the package."""
        try:
            return (self.call(entry, "GET", "/system/restapi/settings") or {}).get("represent_interfaces_as") or "descr"
        except pve.PveError:  # not readable for this key: the default of the package
            return "descr"

    def read(self, entry, name):
        kind = self.kinds[name]
        rows = self.call(entry, "GET", kind.api["many"]) or []
        if name == "mappings":
            rows = [dict(row, parent_id=server["id"]) for server in rows for row in server.get("staticmap") or []]
        if name == "leases":
            return [self._lease(row) for row in rows]
        if not kind.fields and name != "services":
            return rows
        keys = ("id", "parent_id") + kind.fields + kind.identity + (("enabled", "status") if name == "services" else ())
        rows = [{k: row[k] for k in keys if k in row} for row in rows]
        for row in rows:
            if name == "rules":
                row["key"] = str(row.get("tracker") or "") or None
                if row.get("associated_rule_id"):  # pfSense overwrites these rules with the data of their port forward
                    row["locked"] = "aus Portweiterleitung"
            elif name == "vlans":
                row["name"] = "%s.%s" % (row["if"], row["tag"])
            elif name == "dhcp":
                row["iface"] = row["id"]
        if name == "interfaces":
            field = self._interface_name(entry)
            for row in rows:
                row["ref"] = row.get(field) or str(row["id"]).upper() if field != "id" else row["id"]
                if row.get("typev4") == "none" and row.get("ipaddr") not in (None, "", "none"):
                    row["dialin"] = str(row["ipaddr"]).upper()  # the REST API does not know this type and would delete the dial-in data
        return rows

    @staticmethod
    def _lease(row):
        """pfSense translates the states of leases into its own language."""
        active, online = str(row.get("active_status") or "").lower(), str(row.get("online_status") or "").lower()
        state = "static" if active.startswith("stati") else "active" if re.fullmatch(r"a[ck]tive?", active) else "expired"
        return dict({k: row.get(k) for k in ("ip", "mac", "hostname", "descr", "ends")}, id="%s/%s" % (row.get("ip"), row.get("mac")),
                    iface=row.get("if"), state=state, online="online" in online)

    def _users(self, entry, name, row):
        """What still needs the object: the REST API deletes aliases and VLANs even while they are in use."""
        if name == "vlans":
            return ["Schnittstelle „%s“" % r["descr"] for r in self.call(entry, "GET", "/interfaces") or [] if r["if"] == row["name"]]
        users = []
        for label, path in ALIAS_USERS if name == "aliases" else ():
            for other in self.call(entry, "GET", path) or []:
                values = [other.get(k) for k in ("source", "destination", "source_port", "destination_port", "target", "local_port", "network")]
                values += other.get("address") or [] if label == "Alias" else []
                if row["name"] in [v.lstrip("!") for v in values if isinstance(v, str)]:
                    users.append("%s „%s“" % (label, other.get("name") or other.get("descr") or "Nr. %s" % other.get("id")))
        return users

    def _check_users(self, entry, name, row):
        users = self._users(entry, name, row)
        if users:
            raise ApiError(409, "Wird noch verwendet: " + ", ".join(users[:5]) + (" und weitere" if users[5:] else ""))

    def _send(self, entry, method, name, data):
        if name == "interfaces" and data.get("typev4") == "dhcp":
            data = dict(data, ipaddr="dhcp")
        return self.call(entry, method, self.kinds[name].api["one"], data, timeout=60)

    def create(self, entry, name, values, body):
        if name == "mappings":
            values["parent_id"] = str(body.get("parent_id") or "")
        if body.get("top") and name in ("rules", "forwards"):
            peers = self.peers(self.read(entry, name), dict(values, floating=bool(values.get("floating"))) if name == "rules" else values)
            if peers:
                values["placement"] = peers[0]["id"]
        created = self._send(entry, "POST", name, values)
        return str(created.get("tracker") or "") or None if name == "rules" and isinstance(created, dict) else None

    def update(self, entry, name, row, changes):
        if name == "interfaces" and (row.get("dialin") or re.match(r"(ppp|pppoe|pptp|l2tp)\d", str(row.get("if")))):
            raise ApiError(409, "Einwahlverbindungen (PPPoE, PPTP, L2TP) lassen sich nur direkt in pfSense bearbeiten")
        if {"tag", "type"} & set(changes) and name in ("vlans", "aliases"):
            self._check_users(entry, name, row)
        self._send(entry, "PATCH", name, dict(self._ref(row), **changes))

    def delete(self, entry, name, row):
        self._check_users(entry, name, row)
        self._send(entry, "DELETE", name, self._ref(row))

    def move(self, entry, name, row, peers, pos):
        # removed at its old place first, so it takes over the place of its neighbour in both directions
        self._send(entry, "PATCH", name, dict(self._ref(row), placement=peers[pos]["id"]))

    @staticmethod
    def _ref(row):
        return {k: row[k] for k in ("id", "parent_id") if k in row}

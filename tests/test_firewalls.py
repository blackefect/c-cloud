"""The firewall plugins against simulated firewalls (called by integration.py)."""

import json

import fakeopnsense
import fakepfsense
import pve
import server


def known(base):
    """What a firewall reports to the plugin "netmap"."""
    kind, key = base.split("/")[2:]
    plugin = server.Handler.plugins.active[kind]["plugin"]
    return plugin.known(dict(plugin.entry(key)))


def pfsense(check, admin, tenant):
    """The pfSense plugin against a simulated firewall. Returns the path of the registered one."""
    pf = fakepfsense.FakePfsense()
    form = {"name": "Rand", "host": "127.0.0.1", "port": pf.port, "fingerprint": pf.fingerprint, "key": pf.KEY}
    status, msg = admin("POST", "/cloud/pfsense", dict(form, key="f" * 32))
    check("pfsense wrong key", status == 409 and "API-Schlüssel" in msg and admin("GET", "/cloud/pfsense") == (200, []))
    check("pfsense pinned certificate", admin("POST", "/cloud/pfsense", dict(form, fingerprint="00" * 32))[0] == 495)
    check("pfsense invalid input", [admin("POST", "/cloud/pfsense", dict(form, **bad))[0] for bad in
                                    ({"host": "a/b"}, {"port": "x"}, {"port": 70000}, {"key": "kurz"}, {"key": "a\r\nX: 1" + "b" * 20})] == [400] * 5)
    status, row = admin("POST", "/cloud/pfsense", form)
    check("pfsense added", status == 200 and row["version"] == "2.8.1" and admin("POST", "/cloud/pfsense", form)[0] == 409)
    check("pfsense key stays on the server", pf.KEY not in json.dumps(admin("GET", "/cloud/pfsense")[1]) and "key" not in row)
    base = "/cloud/pfsense/" + row["id"]
    check("pfsense only for administrators", {tenant(*c)[0] for c in (
        ("GET", "/cloud/pfsense"), ("GET", base + "/rules"), ("POST", base + "/rules", {}), ("POST", base + "/apply", {"groups": ["firewall"]}),
        ("PUT", base, {}), ("DELETE", base))} == {403})
    check("pfsense unknown", {admin("GET", p)[0] for p in ("/cloud/pfsense/abc/rules", base + "/diagnostics", base + "/x")} == {404}
          and admin("POST", base + "/leases", {"values": {}})[0] == 404)

    def rows(name, key="descr"):
        return {r[key]: r for r in admin("GET", "%s/%s" % (base, name))[1]}

    def ref(row, **more):
        return dict({k: row[k] for k in ("id", "parent_id", "rev") if k in row}, **more)

    def order():
        return [r["descr"] for r in pf.rules]

    over = admin("GET", base + "/overview")[1]
    check("pfsense overview", admin("GET", base + "/pending")[1] == [] and over["errors"] == {} and over["states"] == {"current": 1234, "maximum": 200000}
          and [g["state"] for g in over["gateways"]] == ["ok", "err"] and over["system"]["uptime"] == 1048265)
    pf.denied = {"/status/gateways", "/services/dhcp_server/apply"}
    over = admin("GET", base + "/overview")[1]
    check("pfsense partial rights", "Berechtigung" in over["errors"]["gateways"] and "gateways" not in over and over["system"])
    pf.denied = set()

    # rules: create, order, change, conflicts, apply
    values = {"type": "pass", "interface": ["LAN"], "ipprotocol": "inet", "protocol": "udp", "source": "LAN", "source_port": None, "destination": "any",
              "destination_port": "123", "descr": "Zeit", "disabled": False, "log": True}
    check("pfsense rule", admin("POST", base + "/rules", {"values": dict(values, apply=True, id=0, tracker=5), "top": True})[1]["changed"])
    call = pf.calls[-1]
    check("pfsense sends only known fields", call[:2] == ("POST", "/firewall/rule") and not {"apply", "id", "tracker"} & set(call[2]) and call[2]["log"] is True)
    check("pfsense new rule on top", order() == ["Web", "Zeit", "Verwaltung", "LAN darf alles", "DNS sperren", "Quarantäne"])
    for move, expected in (("down", "Web,Verwaltung,Zeit,LAN darf alles,DNS sperren"), ("bottom", "Web,Verwaltung,LAN darf alles,DNS sperren,Zeit"),
                           ("up", "Web,Verwaltung,LAN darf alles,Zeit,DNS sperren"), ("top", "Web,Zeit,Verwaltung,LAN darf alles,DNS sperren")):
        status, _ = admin("PUT", base + "/rules", ref(rows("rules")["Zeit"], move=move))
        check("pfsense move " + move, status == 200 and order()[:5] == expected.split(","))
    check("pfsense move past the end", admin("PUT", base + "/rules", ref(rows("rules")["Zeit"], move="up"))[0] == 400
          and admin("PUT", base + "/rules", ref(rows("rules")["Web"], move="down"))[0] == 400)
    old = rows("rules")
    check("pfsense nothing to change", admin("PUT", base + "/rules", ref(old["Zeit"], values=values)) == (200, {"changed": False}))
    check("pfsense only changes are sent", admin("PUT", base + "/rules", ref(old["Zeit"], values=dict(values, disabled=True)))[0] == 200
          and pf.calls[-1][2] == {"id": old["Zeit"]["id"], "disabled": True})
    status, msg = admin("DELETE", base + "/rules", ref(old["Zeit"]))
    check("pfsense detects foreign changes", status == 409 and "neu laden" in msg and len(pf.rules) == 6)
    pf.rules.insert(0, dict(pf.rules[0], descr="Von anderer Hand", tracker=1))
    check("pfsense finds moved objects", admin("DELETE", base + "/rules", ref(old["DNS sperren"]))[0] == 200 and "DNS sperren" not in order())
    check("pfsense type errors are explained", "destination_port" in admin("POST", base + "/rules", {"values": dict(values, destination_port="abc")})[1])
    check("pfsense pending", admin("GET", base + "/pending")[1] == ["firewall"] and pf.live != pf.rules)
    state = admin("GET", base + "/check")
    check("pfsense check", state[1]["pending"] == ["firewall"] and state[1]["version"] == admin("GET", "/cloud/pfsense")[1][0]["version"])
    check("pfsense applied", admin("POST", base + "/apply", {"groups": ["firewall"]})[0] == 200 and pf.live == pf.rules
          and pf.calls[-2][2] == {"async": False} and admin("GET", base + "/pending")[1] == [])
    check("pfsense apply checks the area", [admin("POST", base + "/apply", {"groups": g})[0] for g in ([], ["x"], "firewall", [{}], None)] == [400] * 5)

    # rules linked to instances
    guest = {"key": "alpha/qemu/100", "name": "web"}
    links = lambda: {r["descr"]: [g["key"] for g in r["guests"]] for r in admin("GET", base + "/rules")[1] if r["guests"]}  # noqa: E731
    status, res = admin("POST", base + "/rules", {"values": dict(values, descr="Verknüpft"), "guests": [guest]})
    check("pfsense new rule is linked", status == 200 and res["key"] == str(pf.rules[-1]["tracker"]) and links() == {"Verknüpft": ["alpha/qemu/100"]})
    count = len(pf.calls)
    check("pfsense existing rule is linked", admin("PUT", base + "/rules", ref(rows("rules")["Web"], guests=[guest, {"key": "beta/lxc/200", "name": "db"}]))[0] == 200
          and links()["Web"] == ["alpha/qemu/100", "beta/lxc/200"] and all(c[0] == "GET" for c in pf.calls[count:]) and admin("GET", base + "/pending")[1] == ["firewall"])
    check("pfsense links survive changes", admin("PUT", base + "/rules", ref(rows("rules")["Verknüpft"], values={"descr": "Neu"}, move="up"))[0] == 200
          and admin("PUT", base + "/rules", ref(rows("rules")["Verknüpft"], values={"descr": "Neu"}))[0] == 200 and "Neu" in links())
    check("pfsense link checks the instance", [admin("PUT", base + "/rules", ref(rows("rules")["Web"], guests=g))[0] for g in ("x", [{"key": "../../x"}], [1])] == [400] * 3)
    check("pfsense link removed", admin("PUT", base + "/rules", ref(rows("rules")["Web"], guests=[]))[0] == 200 and list(links()) == ["Neu"])
    check("pfsense link goes with the rule", admin("DELETE", base + "/rules", ref(rows("rules")["Neu"]))[0] == 200 and links() == {}
          and json.loads(open(server.Handler.inv.secrets.path).read())["pfsense"][row["id"]]["links"] == {})
    admin("POST", base + "/apply", {"groups": ["firewall"]})

    # NAT and aliases
    nat = {"interface": "WAN", "ipprotocol": "inet", "protocol": "tcp", "source": "any", "destination": "WAN:ip", "destination_port": "8443",
           "target": "10.0.0.50", "local_port": "443", "descr": "Shop", "associated_rule_id": "new"}
    check("pfsense forward", admin("POST", base + "/forwards", {"values": nat})[0] == 200 and pf.rules[-1]["destination"] == "10.0.0.50")
    check("pfsense forward order", admin("POST", base + "/forwards", {"values": dict(nat, interface="LAN", descr="Oben", associated_rule_id=""), "top": True})[0] == 200
          and admin("PUT", base + "/forwards", ref(rows("forwards")["Shop"], move="up"))[0] == 200 and [f["descr"] for f in pf.forwards] == ["Shop", "Oben"])
    check("pfsense forward changed", admin("PUT", base + "/forwards", ref(rows("forwards")["Shop"], values={"target": "10.0.0.51"}))[0] == 200
          and pf.rules[-1]["destination"] == "10.0.0.51")
    auto = next(r for r in admin("GET", base + "/rules")[1] if r.get("locked"))
    check("pfsense rule of a forward is locked", admin("DELETE", base + "/rules", ref(auto))[0] == 409 and admin("PUT", base + "/rules", ref(auto, values={"log": True}))[0] == 409
          and admin("PUT", base + "/rules", ref(auto, guests=[guest]))[0] == 200)
    row = rows("forwards")["Shop"]
    check("pfsense forward removed with its rule", admin("DELETE", base + "/forwards", ref(row))[0] == 200 and pf.rules[-1]["associated_rule_id"] is None)
    alias = rows("aliases", "name")["webserver"]
    check("pfsense alias changed", admin("PUT", base + "/aliases", ref(alias, values={"address": ["10.0.0.50"], "detail": ["eins"]}))[0] == 200
          and pf.aliases[0]["address"] == ["10.0.0.50"])
    status, msg = admin("DELETE", base + "/aliases", ref(rows("aliases", "name")["webserver"]))
    check("pfsense alias in use", status == 409 and "Regel „Web“" in msg and len(pf.aliases) == 2)
    check("pfsense alias", admin("POST", base + "/aliases", {"values": {"name": "alle", "type": "host", "address": ["webserver"]}})[0] == 200)
    pf.outbound = [{"id": 0, "source": "!alle", "descr": "Server"}]
    check("pfsense alias in use elsewhere", "Ausgehendes NAT „Server“" in admin("DELETE", base + "/aliases", ref(rows("aliases", "name")["alle"]))[1]
          and admin("PUT", base + "/aliases", ref(rows("aliases", "name")["webserver"], values={"type": "port"}))[0] == 409)
    pf.outbound = []
    check("pfsense alias removed", admin("DELETE", base + "/aliases", ref(rows("aliases", "name")["alle"]))[0] == 200 and len(pf.aliases) == 2)

    # interfaces, DHCP, DNS
    check("pfsense vlan and interface", admin("POST", base + "/vlans", {"values": {"if": "em1", "tag": 30, "descr": "Gäste"}})[0] == 200
          and admin("POST", base + "/interfaces", {"values": {"if": "em1.30", "descr": "GAESTE", "enable": True, "typev4": "static", "ipaddr": "10.30.0.1", "subnet": 24}})[0] == 200)
    wan = dict(pf.interfaces["wan"])
    for dial in ({"typev4": "none", "ipaddr": "pppoe"}, {"if": "pppoe0", "typev4": "none", "ipaddr": None}):
        pf.interfaces["wan"].update(dial)
        check("pfsense keeps dial-in data", admin("PUT", base + "/interfaces", ref(rows("interfaces", "id")["wan"], values={"mtu": 1492}))[0] == 409)
    pf.interfaces["wan"] = wan
    check("pfsense interface changed", admin("PUT", base + "/interfaces", ref(rows("interfaces", "id")["wan"], values={"typev4": "dhcp"}))[0] == 200
          and pf.interfaces["wan"]["ipaddr"] == "dhcp" and pf.interfaces["wan"]["subnet"] is None)
    vlan = rows("vlans")["Gäste"]
    check("pfsense vlan in use", admin("DELETE", base + "/vlans", ref(vlan)) == (409, "Wird noch verwendet: Schnittstelle „GAESTE“")
          and admin("PUT", base + "/vlans", ref(vlan, values={"tag": 31}))[0] == 409 and admin("PUT", base + "/vlans", ref(vlan, values={"descr": "Gäste"}))[0] == 200)
    check("pfsense interface names", {r["id"]: r["ref"] for r in admin("GET", base + "/interfaces")[1]} == {"wan": "WAN", "lan": "LAN", "opt1": "KUNDEN", "opt2": "GAESTE"})
    pf.represent = "id"
    check("pfsense interface ids", {r["ref"] for r in admin("GET", base + "/interfaces")[1]} == {"wan", "lan", "opt1", "opt2"})
    pf.represent = "descr"
    dhcp = {"interface": "GAESTE", "enable": True, "range_from": "10.30.0.100", "range_to": "10.30.0.200"}
    check("pfsense dhcp server", admin("POST", base + "/dhcp", {"values": dhcp})[0] == 200 and "staticmap" not in rows("dhcp", "id")["opt2"])
    for parent, last in (("lan", 21), ("lan", 20), ("opt2", 20)):
        values = {"mac": "bc:24:11:00:00:%02x" % (last + (parent == "opt2")), "ipaddr": "10.0.0.%d" % last, "hostname": "vm%d" % last}
        status, _ = admin("POST", base + "/mappings", {"parent_id": parent, "values": values})
        check("pfsense reservation %s %d" % (parent, last), status == 200)
    maps = [m for m in admin("GET", base + "/mappings")[1] if m["hostname"] == "vm20"]
    check("pfsense reservations keep their server", sorted(m["parent_id"] for m in maps) == ["lan", "opt2"]
          and admin("DELETE", base + "/mappings", ref(next(m for m in maps if m["parent_id"] == "opt2")))[0] == 200
          and [len(pf.dhcp[i]["staticmap"]) for i in ("lan", "opt2")] == [2, 0])
    check("pfsense reservation of unknown server", admin("POST", base + "/mappings", {"parent_id": "opt9", "values": {"mac": "x"}})[0] == 404)
    check("pfsense dns", admin("POST", base + "/hosts", {"values": {"host": "shop", "domain": "intern.test", "ip": ["10.0.0.50"]}})[0] == 200)
    check("pfsense pending areas", admin("GET", base + "/pending")[1] == ["interfaces", "firewall", "dhcp", "dns"])
    pf.applied.clear()
    check("pfsense apply everything in order", admin("POST", base + "/apply", {"groups": ["dns", "dhcp", "firewall", "interfaces"]})[0] == 200
          and pf.applied == ["/interface/apply", "/firewall/apply", "/services/dhcp_server/apply", "/services/dns_resolver/apply"]
          and admin("GET", base + "/pending")[1] == [])
    check("pfsense interface removed", admin("DELETE", base + "/interfaces", ref(rows("interfaces")["GAESTE"]))[0] == 200
          and admin("DELETE", base + "/interfaces", ref(rows("interfaces")["WAN"]))[0] == 400
          and admin("GET", base + "/pending")[1] == ["firewall"])

    # services: two of them share the name
    office = rows("services", "description")["OpenVPN server: Notfall"]
    check("pfsense service", admin("POST", base + "/services", ref(office, action="start"))[0] == 200 and pf.actions == [("OpenVPN server: Notfall", "start")])
    check("pfsense service action", admin("POST", base + "/services", ref(office, action="kill"))[0] == 400)

    # a rejected key is not tried again and again (pfSense would block the address)
    pf.KEY = "e" * 32
    denied = [admin("GET", base + "/rules")[0] for _ in range(3)]
    check("pfsense rejected key", denied == [409] * 3 and sum(c[0] == "DENIED" for c in pf.calls) == 2 and admin("GET", "/cloud/account")[0] == 200)
    check("pfsense new key", admin("PUT", base, {"key": pf.KEY, "name": "Neu"})[1]["name"] == "Neu" and admin("GET", base + "/rules")[0] == 200)
    check("pfsense keeps the key", admin("PUT", base, {"name": "Rand 2"})[0] == 200 and admin("GET", base + "/pending")[1] == ["firewall"])

    # what the plugin "netmap" learns from here
    networks, hosts = known(base)
    check("pfsense networks", [(n["name"], n["cidr"], n["gateway"], n["vlan"], n["pool"]) for n in networks]
          == [("LAN", "10.0.0.0/24", "10.0.0.1", None, [["10.0.0.100", "10.0.0.199"]]), ("KUNDEN", "10.21.0.0/24", "10.21.0.1", 21, [])] and networks[0]["where"] == "pfSense · Rand 2")
    check("pfsense addresses", [(r["ip"], r["kind"], r["name"]) for r in hosts] == [("10.0.0.1", "firewall", "Rand 2"), ("10.21.0.1", "firewall", "Rand 2"), ("10.0.0.20", "reservation", "vm20"),
                                                                                   ("10.0.0.21", "reservation", "vm21"), ("10.0.0.101", "lease", "g101")]
          and hosts[0]["href"] == "#%s/interfaces" % base[6:] and hosts[4]["href"] == "#%s/dhcp" % base[6:] and hosts[4]["mac"] == "bc:24:11:00:00:03")

    # the firewall locks the appliance out
    entries = server.Handler.plugins.active["pfsense"]["plugin"]
    pf.stop()
    try:
        entries._wait_for(entries.entry(base.rsplit("/", 1)[1]), attempts=2, pause=0.01)
        status = None
    except pve.PveError as exc:
        status = exc.status
    check("pfsense unreachable", status == 504 and admin("GET", base + "/rules")[0] == 502)
    return base


def opnsense(check, admin, tenant):
    """The OPNsense plugin against a simulated firewall."""
    fw = fakeopnsense.FakeOpnsense()
    form = {"name": "Kern", "host": "127.0.0.1", "port": fw.port, "fingerprint": fw.fingerprint, "key": fw.KEY, "secret": fw.SECRET}
    status, msg = admin("POST", "/cloud/opnsense", dict(form, secret="f" * 32))
    check("opnsense wrong secret", status == 409 and "API-Schlüssel" in msg)
    check("opnsense missing secret", admin("POST", "/cloud/opnsense", dict(form, secret=""))[0] == 400)
    status, row = admin("POST", "/cloud/opnsense", form)
    check("opnsense added", status == 200 and row["version"] == "26.7.11")
    listed = json.dumps(admin("GET", "/cloud/opnsense")[1])
    check("opnsense secrets stay on the server", fw.KEY not in listed and fw.SECRET not in listed)
    base = "/cloud/opnsense/" + row["id"]
    check("opnsense only for administrators", {tenant(*c)[0] for c in (
        ("GET", "/cloud/opnsense"), ("GET", base + "/rules"), ("POST", base + "/rules", {}), ("PUT", base, {}))} == {403})

    def rows(name, key="descr"):
        return {r[key]: r for r in admin("GET", "%s/%s" % (base, name))[1]}

    def ref(row, **more):
        return dict({k: row[k] for k in ("id", "parent_id", "rev") if k in row}, **more)

    def order(kind="rules"):
        return [r.get("description") or r.get("descr") for _i, r in fw.ordered(kind)]

    networks, hosts = known(base)
    check("opnsense networks", [(n["name"], n["cidr"], n["gateway"], n["vlan"], n["pool"]) for n in networks]
          == [("WAN", "198.51.100.0/24", None, None, []), ("LAN", "10.0.0.0/24", "10.0.0.1", None, [["10.0.0.100", "10.0.0.199"]]), ("KUNDEN", "10.21.0.0/24", "10.21.0.1", 21, [])])
    check("opnsense addresses", [(r["ip"], r["kind"], r["name"]) for r in hosts][2:] == [("10.21.0.1", "firewall", "Kern"), ("10.0.0.30", "reservation", "drucker"), ("10.0.0.101", "lease", "g101")])
    over = admin("GET", base + "/overview")[1]
    check("opnsense overview", over["errors"] == {} and over["states"] == {"current": 1234, "maximum": 200000} and [g["state"] for g in over["gateways"]] == ["ok", "err"]
          and over["system"] == {"uptime": 1048265, "load": [0.21, 0.18, 0.1], "memory": 25, "disk": 12, "swap": 0}
          and [i["name"] for i in over["interfaces"]] == ["WAN", "LAN", "KUNDEN"])
    fw.denied = {"/routes/gateway/status"}
    over = admin("GET", base + "/overview")[1]
    check("opnsense partial rights", "Berechtigung" in over["errors"]["gateways"] and "gateways" not in over)
    fw.denied = set()
    check("opnsense features", admin("GET", base + "/features")[1] == {"dhcp": "kea", "listening": ["lan"], "interfaces": True})

    # rules
    rules = rows("rules")
    check("opnsense all rules in their order", list(rules) == ["Default deny / state violation rule", "Quarantäne", "Ping", "anti-lockout rule", "Web",
          "Verwaltung <intern>", "LAN darf alles", "DNS sperren", "Alte Regel"])
    web, ping, old = rules["Web"], rules["Ping"], rules["Alte Regel"]
    check("opnsense rule in the common form", (web["interface"], web["protocol"], web["destination"], web["destination_port"], web["source"], web["floating"]) ==
          (["wan"], "tcp", "webserver", "webports", "any", False) and rules["Verwaltung <intern>"]["destination"] == "lan:ip" and rules["DNS sperren"]["disabled"] is True)
    check("opnsense ipv6 icmp", (ping["interface"], ping["protocol"], ping["icmptype"], ping["ipprotocol"], ping["floating"]) == (["any"], "icmp", ["echoreq", "neighbrsol"], "inet6", True))
    check("opnsense generated rules", rules["anti-lockout rule"]["interface"] == ["lan"] and rules["anti-lockout rule"]["automatic"] and old["interface"] == ["opt1"]
          and old["source"] == "opt1" and old["destination"] == "!lan:ip" and old["locked"] and not old["automatic"])
    check("opnsense generated rules are locked", [admin("DELETE", base + "/rules", ref(old))[0], admin("PUT", base + "/rules", ref(old, values={"log": True}))[0],
          admin("PUT", base + "/rules", ref(old, move="up"))[0], admin("PUT", base + "/rules", ref(old, guests=[{"key": "a/qemu/100", "name": ""}]))[0]] == [409] * 4)
    values = {"type": "pass", "interface": ["lan"], "ipprotocol": "inet", "protocol": "udp", "source": "lan", "source_port": None, "destination": "!10.0.0.53",
              "destination_port": "8000:8100", "descr": "Zeit & <Raum>", "disabled": False, "log": True, "icmptype": None}
    status, res = admin("POST", base + "/rules", {"values": values, "top": True, "guests": [{"key": "alpha/qemu/100", "name": "web"}]})
    check("opnsense new rule on top", status == 200 and order() == ["Quarantäne", "Ping", "Web", "Zeit & <Raum>", "Verwaltung <intern>", "LAN darf alles", "DNS sperren"])
    sent = next(c[2] for c in reversed(fw.calls) if c[1].endswith("addRule"))["rule"]
    check("opnsense rule as sent", {k: sent[k] for k in ("action", "interface", "protocol", "source_net", "destination_net", "destination_not", "destination_port", "enabled", "log")} == {
        "action": "pass", "interface": "lan", "protocol": "UDP", "source_net": "lan", "destination_net": "10.0.0.53", "destination_not": "1", "destination_port": "8000-8100",
        "enabled": "1", "log": "1"})
    new = rows("rules")["Zeit & <Raum>"]
    check("opnsense rule comes back unchanged", {k: new[k] for k in values} == values and new["guests"] == [{"key": "alpha/qemu/100", "name": "web"}] and new["key"] == res["key"] == new["id"])
    check("opnsense nothing to change", admin("PUT", base + "/rules", ref(new, values=values)) == (200, {"changed": False}))
    for move, expected in (("down", "Verwaltung <intern>,Zeit & <Raum>,LAN darf alles,DNS sperren"), ("bottom", "Verwaltung <intern>,LAN darf alles,DNS sperren,Zeit & <Raum>"),
                           ("up", "Verwaltung <intern>,LAN darf alles,Zeit & <Raum>,DNS sperren"), ("down", "Verwaltung <intern>,LAN darf alles,DNS sperren,Zeit & <Raum>"),
                           ("top", "Zeit & <Raum>,Verwaltung <intern>,LAN darf alles,DNS sperren"), ("bottom", "Verwaltung <intern>,LAN darf alles,DNS sperren,Zeit & <Raum>")):
        status, _ = admin("PUT", base + "/rules", ref(rows("rules")["Zeit & <Raum>"], move=move))
        check("opnsense move " + move, status == 200 and order() == ["Quarantäne", "Ping", "Web", *expected.split(",")])
    check("opnsense move past the end", admin("PUT", base + "/rules", ref(rows("rules")["Web"], move="down"))[0] == 400)
    new = rows("rules")["Zeit & <Raum>"]
    check("opnsense only changes are sent", admin("PUT", base + "/rules", ref(new, values=dict(values, disabled=True)))[0] == 200 and fw.calls[-1][2] == {"rule": {"enabled": "0"}})
    status, msg = admin("DELETE", base + "/rules", ref(new))
    check("opnsense detects foreign changes", status == 409 and "neu laden" in msg)
    check("opnsense protocol without ports", admin("PUT", base + "/rules", ref(rows("rules")["Zeit & <Raum>"], values={"protocol": "icmp", "icmptype": ["echoreq"], "destination_port": None}))[0] == 200
          and fw.rules[new["id"]]["protocol"] == "ICMP" and fw.rules[new["id"]]["icmptype"] == "echoreq" and fw.rules[new["id"]]["destination_port"] == "")
    check("opnsense icmp for ipv6", admin("PUT", base + "/rules", ref(rows("rules")["Zeit & <Raum>"], values={"ipprotocol": "inet6", "destination": "any"}))[0] == 200
          and fw.rules[new["id"]]["protocol"] == "IPV6-ICMP" and fw.rules[new["id"]]["icmp6type"] == "128" and fw.rules[new["id"]]["icmptype"] == "")
    status, msg = admin("POST", base + "/rules", {"values": dict(values, destination="fe80::1", destination_port="99999")})
    check("opnsense refusals are explained", status == 400 and "protocol version" in msg and "portnumber" in msg)
    fw.rules.pop(new["id"])
    check("opnsense never creates by changing", admin("PUT", base + "/rules", ref(new, values={"log": False}))[0] == 409 and new["id"] not in fw.rules)
    check("opnsense floating rule", admin("POST", base + "/rules", {"values": dict(values, interface=["wan", "lan"], descr="Überall"), "top": True})[0] == 200
          and order()[:3] == ["Überall", "Quarantäne", "Ping"] and rows("rules")["Überall"]["floating"])
    check("opnsense pending", admin("GET", base + "/pending")[1] == ["firewall"] and fw.live != fw.rules)
    check("opnsense applied", admin("POST", base + "/apply", {"groups": ["firewall"]})[0] == 200 and fw.live == fw.rules
          and fw.applied == ["/firewall/alias/reconfigure", "/firewall/filter/apply"] and admin("GET", base + "/pending")[1] == [])

    # NAT and aliases
    nat = {"interface": ["wan"], "ipprotocol": "inet", "protocol": "tcp", "source": "any", "source_port": None, "destination": "wan:ip", "destination_port": "8443",
           "target": "10.0.0.50", "local_port": "443", "descr": "Shop", "associated_rule_id": "new", "disabled": False, "natreflection": None}
    check("opnsense forward", admin("POST", base + "/forwards", {"values": nat})[0] == 200)
    sent = fw.calls[-1][2]["rule"]
    check("opnsense forward as sent", sent["source"] == {"network": "any", "not": "0", "port": ""} and sent["destination"] == {"network": "wanip", "not": "0", "port": "8443"}
          and (sent["pass"], sent["protocol"], sent["local-port"]) == ("rule", "tcp", "443"))
    shop = rows("forwards")["Shop"]
    check("opnsense forward comes back unchanged", {k: shop[k] for k in nat} == nat and shop["nordr"] is False)
    check("opnsense forward on top", admin("POST", base + "/forwards", {"values": dict(nat, descr="Oben", destination_port="25"), "top": True})[0] == 200 and order("forwards") == ["Oben", "Shop"])
    check("opnsense forward moved", admin("PUT", base + "/forwards", ref(rows("forwards")["Oben"], move="down"))[0] == 200 and order("forwards") == ["Shop", "Oben"])
    check("opnsense forward changed", admin("PUT", base + "/forwards", ref(shop, values={"disabled": True, "target": "webserver"}))[0] == 200
          and fw.calls[-1][2] == {"rule": {"disabled": "1", "target": "webserver"}})
    lock = rows("forwards")["Anti-Lockout"]
    check("opnsense generated forward", lock["automatic"] and admin("DELETE", base + "/forwards", ref(lock))[0] == 409)
    check("opnsense forward removed", admin("DELETE", base + "/forwards", ref(rows("forwards")["Shop"]))[0] == 200 and order("forwards") == ["Oben"])
    alias = rows("aliases", "name")["webserver"]
    check("opnsense alias", alias["address"] == ["10.0.0.50", "10.0.0.51"] and alias["descr"] == "Shop & Blog"
          and admin("PUT", base + "/aliases", ref(alias, values={"address": ["10.0.0.50"]}))[0] == 200 and fw.aliases[alias["id"]]["content"] == "10.0.0.50")
    status, msg = admin("DELETE", base + "/aliases", ref(rows("aliases", "name")["webserver"]))
    check("opnsense alias in use", status == 409 and "in use by" in msg and "Web" in msg)
    check("opnsense alias removed", admin("POST", base + "/aliases", {"values": {"name": "alle", "type": "host", "address": ["webserver"]}})[0] == 200
          and admin("DELETE", base + "/aliases", ref(rows("aliases", "name")["alle"]))[0] == 200 and len(fw.aliases) == 2)

    # interfaces, DHCP, DNS
    check("opnsense vlan", admin("POST", base + "/vlans", {"values": {"if": "vtnet1", "tag": 30, "descr": "Gäste"}})[0] == 200 and rows("vlans")["Gäste"]["name"] == "vlan02"
          and rows("vlans")["Kunden"]["name"] == "vlan01")
    iface = {"if": "vlan02", "descr": "GAESTE", "enable": True, "typev4": "static", "ipaddr": "10.30.0.1", "subnet": 24, "gateway": None, "lock": False}
    check("opnsense interface", admin("POST", base + "/interfaces", {"values": iface})[0] == 200 and fw.interfaces["opt2"]["ipaddr"] == "10.30.0.1/24")
    gaeste = rows("interfaces")["GAESTE"]
    check("opnsense interface comes back unchanged", {k: gaeste[k] for k in iface} == iface and gaeste["ref"] == "opt2" and rows("interfaces", "id")["lan"]["descr"] == "LAN")
    check("opnsense ports", {p["if"]: p["in_use_by"] for p in admin("GET", base + "/ports")[1]} == {"vtnet0": "wan", "vtnet1": "lan", "vtnet2": None, "vlan01": "opt1", "vlan02": "opt2"})
    check("opnsense vlan tag", admin("PUT", base + "/vlans", ref(rows("vlans")["Gäste"], values={"descr": "Besucher"}))[0] == 200
          and fw.calls[-1][2] == {"vlan": {"descr": "Besucher", "if": "vtnet1", "tag": "30"}})
    check("opnsense vlan in use", admin("DELETE", base + "/vlans", ref(rows("vlans")["Besucher"]))[0] == 409)
    fw.interfaces["wan"]["type4"] = "pppoe"
    check("opnsense keeps dial-in data", admin("PUT", base + "/interfaces", ref(rows("interfaces")["WAN"], values={"mtu": 1492}))[0] == 409)
    fw.interfaces["wan"]["type4"] = "staticv4"
    dhcp = {"interface": "opt2", "range_from": "10.30.0.100", "range_to": "10.30.0.200", "domain": "", "gateway": "", "dnsserver": [], "ntpserver": [], "defaultleasetime": 3600}
    check("opnsense dhcp", admin("POST", base + "/dhcp", {"values": dhcp})[0] == 200 and fw.listening == ["lan", "opt2"])
    nets = rows("dhcp", "net")
    check("opnsense dhcp networks", nets["10.30.0.0/24"]["iface"] == "opt2" and nets["10.30.0.0/24"]["defaultleasetime"] == 3600 and nets["10.0.0.0/24"]["range_to"] == "10.0.0.199")
    lan = nets["10.0.0.0/24"]
    check("opnsense dhcp keeps other ranges", admin("PUT", base + "/dhcp", ref(lan, values={"range_to": "10.0.0.150", "dnsserver": ["10.0.0.9"]}))[0] == 200
          and fw.subnets[lan["id"]]["pools"] == "10.0.0.100-10.0.0.150\n10.0.0.210-10.0.0.220" and fw.subnets[lan["id"]]["option_data_autocollect"] == "0"
          and (fw.subnets[lan["id"]]["option_data.routers"], fw.subnets[lan["id"]]["option_data.domain_name_servers"]) == ("10.0.0.1", "10.0.0.9"))
    check("opnsense reservation", admin("POST", base + "/mappings", {"parent_id": lan["id"], "values": {"mac": "bc:24:11:00:00:01", "ipaddr": "10.0.0.20", "hostname": "vm20", "descr": ""}})[0] == 200
          and {m["ipaddr"]: m["parent_id"] for m in admin("GET", base + "/mappings")[1]} == {"10.0.0.20": lan["id"], "10.0.0.30": lan["id"]})
    fw.listening.remove("opt2")
    net = rows("dhcp", "net")["10.30.0.0/24"]
    check("opnsense dhcp listens again", net["enable"] is False and admin("PUT", base + "/dhcp", ref(net, values={"enable": True}))[0] == 200 and "opt2" in fw.listening)
    net = rows("dhcp", "net")["10.30.0.0/24"]
    check("opnsense dhcp is switched off by deleting", net["enable"] is True
          and "DHCP-Bereich löschen" in admin("PUT", base + "/dhcp", ref(net, values={"enable": False}))[1] and "opt2" in fw.listening)
    check("opnsense dhcp in use", admin("DELETE", base + "/dhcp", ref(rows("dhcp", "net")["10.0.0.0/24"]))[0] == 409)
    check("opnsense reservation removed", admin("DELETE", base + "/mappings", ref(rows("mappings", "hostname")["vm20"]))[0] == 200 and len(fw.reservations) == 1)
    lease = admin("GET", base + "/leases")[1][0]
    check("opnsense leases", (lease["ip"], lease["mac"], lease["iface"], lease["state"]) == ("10.0.0.101", "bc:24:11:00:00:03", "lan", "active"))
    check("opnsense dns", admin("POST", base + "/hosts", {"values": {"host": "shop", "domain": "intern.test", "ip": ["2001:db8::5"], "descr": ""}})[0] == 200
          and fw.calls[-1][2]["host"]["rr"] == "AAAA" and rows("hosts", "host")["shop"]["ip"] == ["2001:db8::5"]
          and admin("POST", base + "/hosts", {"values": {"host": "x", "domain": "y", "ip": ["10.0.0.1", "10.0.0.2"]}})[0] == 400)
    fw.applied.clear()
    check("opnsense apply everything in order", admin("GET", base + "/pending")[1] == ["interfaces", "firewall", "dhcp", "dns"]
          and admin("POST", base + "/apply", {"groups": ["dns", "dhcp", "firewall", "interfaces"]})[0] == 200
          and fw.applied == ["/interfaces/vlan_settings/reconfigure", "/interfaces/assignment/reconfigure", "/firewall/alias/reconfigure", "/firewall/filter/apply",
                             "/kea/service/reconfigure", "/unbound/service/reconfigure"]
          and next(s for s in fw.subnets.values() if s["subnet"] == "10.30.0.0/24")["option_data.routers"] == "10.30.0.1")
    check("opnsense interface removed", admin("DELETE", base + "/interfaces", ref(rows("interfaces")["WAN"]))[0] == 409
          and admin("DELETE", base + "/interfaces", ref(rows("interfaces")["GAESTE"]))[0] == 200 and admin("GET", base + "/pending")[1] == ["interfaces", "firewall"])

    # Dnsmasq instead of Kea
    fw.dhcp = "dnsmasq"
    ranges = admin("GET", base + "/dhcp")[1]
    check("opnsense dnsmasq", len(ranges) == 1 and (ranges[0]["iface"], ranges[0]["range_from"], ranges[0]["enable"]) == ("lan", "10.0.0.100", True)
          and [m["hostname"] for m in admin("GET", base + "/mappings")[1]] == ["drucker"] and len(admin("GET", base + "/leases")[1]) == 1)
    check("opnsense dnsmasq reservation", admin("POST", base + "/mappings", {"values": {"mac": "bc:24:11:00:00:01", "ipaddr": "10.0.0.20", "hostname": "vm20", "descr": "x"}})[0] == 200
          and fw.calls[-1][2] == {"host": {"hwaddr": "bc:24:11:00:00:01", "ip": "10.0.0.20", "host": "vm20", "descr": "x"}})
    check("opnsense dnsmasq range", admin("POST", base + "/dhcp", {"values": {"interface": "opt1", "range_from": "10.21.0.100", "range_to": "10.21.0.200", "defaultleasetime": None}})[0] == 200
          and "opt1" in fw.listening and admin("DELETE", base + "/dhcp", ref(rows("dhcp", "iface")["opt1"]))[0] == 200)
    fw.dhcp = ""
    check("opnsense without dhcp", [admin("GET", base + p)[1] for p in ("/dhcp", "/mappings", "/leases")] == [[], [], []]
          and admin("POST", base + "/dhcp", {"values": {"interface": "opt1"}})[0] == 409)

    # services, older version, other choices
    check("opnsense service", admin("POST", base + "/services", ref(rows("services", "description")["OpenVPN server: Notfall"], action="start"))[0] == 200
          and fw.actions == [("OpenVPN server: Notfall", "start")])
    check("opnsense choices", [g["ipprotocol"] for g in admin("GET", base + "/gateways")[1]] == ["inet", "inet6"] and admin("GET", base + "/schedules")[1][0]["name"] == "Arbeitszeit"
          and admin("GET", base + "/groups") == (200, []))
    fw.version = "26.1.11"
    check("opnsense 26.1", admin("GET", base + "/overview")[1]["version"] == "26.1.11" and admin("GET", base + "/features")[1]["interfaces"] is False)
    ifaces = rows("interfaces", "id")
    check("opnsense 26.1 interfaces are readable", ifaces["lan"]["ipaddr"] == "10.0.0.1" and ifaces["lan"]["subnet"] == 24 and ifaces["lan"]["typev4"] == "static" and ifaces["lan"]["locked"]
          and admin("POST", base + "/interfaces", {"values": iface})[0] == 409 and admin("POST", base + "/apply", {"groups": ["interfaces"]})[0] == 200)
    fw.SECRET = "x" * 40
    denied = [admin("GET", base + "/rules")[0] for _ in range(3)]
    check("opnsense rejected key", denied == [409] * 3 and sum(c[0] == "DENIED" for c in fw.calls) == 2)
    fw.SECRET = form["secret"]
    check("opnsense new secret", admin("PUT", base, {"secret": fw.SECRET})[0] == 200 and admin("GET", base + "/rules")[0] == 200)
    check("opnsense removed", admin("DELETE", base)[0] == 200 and admin("GET", "/cloud/opnsense")[1] == [])
    fw.stop()

"""Plugin "netmap": what the appliance reads from its hosts (called by integration.py)."""

import threading
import types
import urllib.parse

import server


def card(name, mac, *ips):
    return {"name": name, "hardware-address": mac, "ip-addresses": [{"ip-address": ip.split("/")[0], "prefix": int(ip.split("/")[1])} for ip in ips]}


def networks(check, admin, tenant, host):
    """The named networks of the appliance (app/networks.py)."""
    path, node = "/cloud/networks", host.nodes[0]
    form = {"name": " Büro  LAN ", "vlan": 21, "places": ["alpha/vmbr0", "alpha/vmbr0"], "cidr": "10.21.0.1/24", "gateway": "10.21.0.1", "first": "10.21.0.50", "last": "10.21.0.99", "note": "3. Stock"}
    check("networks empty", admin("GET", path) == (200, []) and admin("GET", path + "/used")[0] == 200)
    admin("PUT", "/cloud/network-labels", {"labels": {node: {"vmbr0.21": "alt", "vmbr0": "LAN"}}})
    status, net = admin("POST", path, form)
    check("network added", status == 200 and admin("GET", path)[1] == [net] == [{"id": net["id"], "name": "Büro LAN", "vlan": 21, "places": ["alpha/vmbr0"], "cidr": "10.21.0.0/24", "gateway": "10.21.0.1",
                                                                                "first": "10.21.0.50", "last": "10.21.0.99", "note": "3. Stock"}])
    check("network name replaces the one of the interface", admin("GET", "/cloud/network-labels")[1] == {node: {"vmbr0": "LAN"}})
    bad = ({"name": " "}, {"name": "x" * 81}, {"vlan": 4095}, {"vlan": "0x1"}, {"vlan": True}, {"places": "alpha/vmbr0"}, {"places": ["vmbr0"]}, {"places": ["alpha/../x"]}, {"places": [1]}, {"places": ["alpha/z/net1"]},
           {"cidr": "10.21.0.0"}, {"cidr": "10.21.0.0/33"}, {"cidr": "10.21.0.5/32"}, {"cidr": ""}, {"gateway": "10.22.0.1"}, {"gateway": "x"}, {"first": ""}, {"first": "10.21.0.100"}, {"last": "10.22.0.1"}, {"note": "x" * 1001})
    codes = [admin("PUT", path + "/" + net["id"], dict(form, **b))[0] for b in bad]
    check("network invalid", set(codes) == {400})
    status, msg = admin("POST", path, {"name": "Doppelt", "vlan": "21", "places": ["alpha/vmbr0"]})
    check("network twice", status == 409 and "Büro LAN" in msg and "VLAN 21" in msg)
    other = admin("POST", path, {"name": "Gäste", "places": ["alpha/vmbr0", "alpha/vmbr1@" + node, "alpha/z/net1"], "cidr": "2001:db8:5::/64"})[1]
    check("network changed", admin("PUT", path + "/" + other["id"], dict(other, name="Besucher", cidr=None))[1] == dict(other, name="Besucher", cidr=None) and admin("PUT", path + "/abc", form)[0] == 404)
    check("networks of others are hidden", tenant("GET", path) == (200, []) and {tenant("GET", path + "/used")[0], tenant("POST", path, form)[0], tenant("DELETE", path + "/" + net["id"])[0]} == {403})
    spec = next(t for t in admin("GET", "/cloud/tenants")[1]["tenants"] if t["id"] == "kunde")
    admin("PUT", "/cloud/tenants/kunde", dict(spec, bridges=["alpha/vmbr0/21"], vnets=["alpha/z/net1"]))
    check("networks of a tenant", tenant("GET", path)[1] == [{"id": other["id"], "name": "Besucher", "vlan": None, "cidr": None, "gateway": None, "places": ["alpha/z/net1"]},
                                                            {"id": net["id"], "name": "Büro LAN", "vlan": 21, "cidr": "10.21.0.0/24", "gateway": "10.21.0.1", "places": ["alpha/vmbr0"]}])
    host.add_guest(711, node, net0="virtio=BC:24:11:07:01:01,bridge=vmbr0,tag=30", net1="virtio=BC:24:11:07:01:02,bridge=vmbr0,tag=30")
    host.add_guest(712, node, "lxc", net0="name=eth0,bridge=vmbr0,tag=30")
    server.Handler.inv.refresh("alpha")
    check("networks in use", {"connection": "alpha", "node": node, "bridge": "vmbr0", "vlan": 30, "count": 2} in admin("GET", path + "/used")[1])
    for vmid in (711, 712):
        del host.guests[vmid]
    check("network removed", {admin("DELETE", path + "/" + n["id"])[0] for n in (net, other)} == {200} and admin("DELETE", path + "/" + net["id"])[0] == 404 and admin("GET", path)[1] == [])
    return spec


def run(check, admin, tenant, host):
    """`host`: simulated host with the nodes n1 and n2, already connected."""
    spec = networks(check, admin, tenant, host)
    node, other = host.nodes[:2]
    path = "/cloud/netmap"
    vault = server.Handler.inv.secrets
    with vault.lock:  # notes of version 1.0
        data = vault.load()
        data["netmap"] = {"10.66.0.0/24": {"name": "WLAN", "note": "Gäste"}, "10.66.0.7/32": {"name": "Uhr", "note": ""}, "10.66.0.8": {"name": "", "note": "?"}}
        vault.save(data)
    check("netmap is a plugin", admin("GET", path)[0] == 404 and admin("POST", "/cloud/plugins/netmap")[0] == 200)
    check("netmap is loaded for everyone", [p["id"] for p in tenant("GET", "/cloud/plugins")[1]] == ["netmap"])
    old = admin("GET", "/cloud/networks")[1]
    check("netmap keeps the names of networks", [(n["name"], n["cidr"], n["note"], n["places"]) for n in old] == [("WLAN", "10.66.0.0/24", "Gäste", [])] and set(vault.load()["netmap"]) == {"10.66.0.7", "10.66.0.8"})
    admin("DELETE", "/cloud/networks/" + old[0]["id"])
    for key in vault.load()["netmap"]:
        admin("PUT", path + "/notes", {"key": key})
    check("netmap only for administrators", {tenant("GET", path)[0], tenant("PUT", path + "/notes", {"key": "10.0.0.1", "name": "x"})[0]} == {403})
    lan = {"iface": "vmbr0", "type": "bridge", "bridge_ports": "eno1", "comments": "LAN\n", "gateway": "10.7.0.1"}
    host.answers.update({
        "/nodes/%s/network" % node: [dict(lan, cidr="10.7.0.2/24", cidr6="2001:db8::2/64"), {"iface": "vmbr1", "type": "bridge", "bridge_ports": "", "cidr": "10.8.0.1/24"},
                                     {"iface": "vmbr9", "type": "bridge", "bridge_ports": "eno2.90"}, {"iface": "eno1", "type": "eth"}],
        "/nodes/%s/network" % other: [dict(lan, cidr="10.7.0.3/24")],
        "/cluster/sdn/zones": [{"zone": "z", "type": "simple"}, {"zone": "v", "type": "vlan"}],
        "/cluster/sdn/vnets": [{"vnet": "net1", "zone": "z", "alias": "Privat"}, {"vnet": "net2", "zone": "v", "tag": 77}],
        "/cluster/sdn/vnets/net1/subnets": [{"cidr": "10.9.0.0/24", "gateway": "10.9.0.1", "dhcp-range": ["start-address=10.9.0.50,end-address=10.9.0.99"]}],
        "/cluster/sdn/ipams/pve/status": [{"mac": "BC:24:11:07:00:06", "ip": "10.9.0.51", "vnet": "net1"}],
    })
    mac = "BC:24:11:07:00:0%d"
    host.add_guest(701, node, agent="1,fstrim_cloned_disks=1", net0="virtio=%s,bridge=vmbr0,firewall=1" % mac % 1, net1="e1000=%s,bridge=vmbr1,tag=5" % mac % 9)
    host.add_guest(702, node, "lxc", net0="name=eth0,bridge=vmbr9,hwaddr=%s,ip=dhcp,type=veth" % mac % 2)
    host.add_guest(703, node, status="stopped", net0="virtio=%s,bridge=vmbr0" % mac % 3, ipconfig0="ip=10.7.0.33/24,gw=10.7.0.1,ip6=auto")
    host.add_guest(704, node, net0="virtio=%s,bridge=net2" % mac % 4)
    host.add_guest(705, node, status="stopped", template=1, net0="virtio=%s,bridge=vmbr0" % mac % 5, ipconfig0="ip=10.7.0.35/24")
    host.add_guest(706, node, net0="virtio=%s,bridge=net1" % mac % 6)
    host.add_guest(707, node)
    base = "/nodes/%s/" % node
    host.answers.update({
        base + "qemu/701/agent/network-get-interfaces": {"result": [card("lo", "00:00:00:00:00:00", "127.0.0.1/8", "::1/128"), card("eth0", mac.lower() % 1, "10.7.0.50/24", "fe80::1/64", "2001:db8::50/64"),
                                                                    card("eth1", mac.lower() % 9, "10.8.0.50/24"), card("docker0", "02:42:00:00:00:01", "172.17.0.1/16"), {"name": "tun0"}]},
        base + "lxc/702/interfaces": [{"name": "eth0", "hwaddr": mac.lower() % 2, "inet": "10.90.0.4/24", "inet6": "fe80::2/64"}],
    })
    device = types.SimpleNamespace(entries=lambda: {"x": {"name": "Rand", "host": "x"}}, known=lambda entry: (
        [{"cidr": "10.21.0.0/24", "name": "KUNDEN", "where": entry["name"], "vlan": 21, "gateway": "10.21.0.1", "pool": [["10.21.0.1", "10.21.0.3"]]},
         {"cidr": "10.7.0.0/24", "name": "Docker", "where": "Docker", "scope": "docker:x", "gateway": "10.7.0.99"}],
        [{"ip": "10.21.0.4", "name": "gast", "kind": "lease"}, {"ip": "10.7.0.4", "name": "innen", "kind": "docker", "scope": "docker:x"}]))
    server.Handler.plugins.active["device"] = {"plugin": device}
    host.calls.clear()
    results = []
    threads = [threading.Thread(target=lambda: results.append(admin.copy()("GET", path))) for _ in range(3)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    data = results[0][1]
    mine = {(r["name"], r["ip"]): r for r in data["hosts"]}
    seen = {k: v for k, v in mine.items() if k[0] in ("g701", "g702", "g703", "g704", "g706")}
    check("netmap addresses of instances", set(seen) == {("g701", "10.7.0.50"), ("g701", "2001:db8::50"), ("g701", "10.8.0.50"), ("g702", "10.90.0.4"), ("g703", "10.7.0.33"), ("g706", "10.9.0.51")})
    check("netmap details", seen["g701", "10.8.0.50"]["vlan"] == 5 and seen["g701", "10.8.0.50"]["segment"].endswith("/%s/vmbr1" % node) and seen["g701", "10.7.0.50"]["net"] == "LAN" and not seen["g701", "10.7.0.50"]["segment"]
          and seen["g702", "10.90.0.4"]["vlan"] == 90 and seen["g703", "10.7.0.33"]["gateway"] == "10.7.0.1" and not seen["g703", "10.7.0.33"]["running"] and seen["g706", "10.9.0.51"]["segment"].endswith("/net1"))
    check("netmap hosts", mine[node, "10.7.0.2"]["kind"] == "node" and mine[node, "2001:db8::2"]["bits"] == 64 and (other, "10.7.0.3") in mine)
    check("netmap inside of instances", [(r["name"], r["ip"], r["detail"]) for r in data["inner"]] == [("g701", "172.17.0.1", "docker0")])
    check("netmap instances without address", {r["name"]: r["reason"] for r in data["silent"] if r["name"] in ("g704", "g705", "g707")} == {"g704": "agent", "g707": "cards"}
          and next(r for r in data["silent"] if r["name"] == "g704")["cards"][0]["vlan"] == 77)
    nets = {n["where"]: n for n in data["networks"] if n["cidr"] != "2001:db8::/64"}
    check("netmap networks", (nets[node + " · vmbr0"]["cidr"], nets[node + " · vmbr0"]["name"], nets[node + " · vmbr0"]["gateway"]) == ("10.7.0.0/24", "LAN", "10.7.0.1") and nets[node + " · vmbr1"]["segment"]
          and nets["SDN · z"]["pool"] == [["10.9.0.50", "10.9.0.99"]] and nets["SDN · z"]["name"] == "Privat")
    check("netmap other devices", nets["Rand"]["vlan"] == 21 and mine["gast", "10.21.0.4"]["kind"] == "lease" and [e.split(":")[0] for e in data["errors"]] == ["Rand 2"])  # the pfSense is switched off
    check("netmap reads once for everybody waiting", len({repr(r) for r in results}) == 1 and sum(c[1] == "/nodes/%s/network" % node for c in host.calls) == 1)

    # ---- one odd answer does not spoil the rest; a repeated question is answered from memory
    host.answers["/nodes/%s/network" % other] = [{"type": "bridge"}]
    check("netmap memory", len(admin("GET", path)[1]["errors"]) == 1)
    plugin = server.Handler.plugins.active["netmap"]["plugin"]
    plugin.scans.clear()
    data = admin("GET", path)[1]
    check("netmap odd answer", [e for e in data["errors"] if other in e] and len(data["errors"]) == 2 and any(r["name"] == "g701" for r in data["hosts"]))

    # ---- names of networks count at once
    host.answers["/nodes/%s/network" % other] = [dict(lan, cidr="10.7.0.3/24")]
    server.Handler.settings.update(network_labels={})
    office = admin("POST", "/cloud/networks", {"name": "Produktion", "places": ["alpha/vmbr0"]})[1]
    data = admin("GET", path)[1]
    mine = {(r["name"], r["ip"]): r for r in data["hosts"]}
    check("netmap named network", {n["name"] for n in data["networks"] if n["cidr"] == "10.7.0.0/24" and not n.get("scope")} == {"Produktion"} and mine["g701", "10.7.0.50"]["net"] == "Produktion" and mine["g701", "10.7.0.50"]["known"] == office["id"]
          and mine["g701", "10.7.0.50"]["place"] == "alpha/vmbr0" and mine["g701", "10.8.0.50"]["place"] == "alpha/vmbr1@" + node and data["named"][0]["name"] == "Produktion")

    # ---- next free address
    def free(bridge, who=admin, **ask):
        return who("GET", path + "/free?" + urllib.parse.urlencode(dict({"node": node, "bridge": bridge}, **ask)))[1]
    lan_free = free("vmbr0")
    check("free address", (lan_free["cidr"], lan_free["gateway"], lan_free["free"], len(lan_free["errors"])) == ("10.7.0.0/24", "10.7.0.1", "10.7.0.4", 1) and free("vmbr0", node=other)["free"] == "10.7.0.4")
    admin("PUT", path + "/notes", {"key": "10.7.0.4", "name": "Drucker"})
    check("free address is not a noted one", free("vmbr0")["free"] == "10.7.0.5" and free("vmbr0", ip="10.7.0.4")["taken"] == "Drucker")
    check("address in use", free("vmbr0", ip="10.7.0.33")["taken"] == "g703" and free("vmbr0", ip="10.7.0.33", vmid=703, card=0)["taken"] is None and free("vmbr0", ip="10.7.0.33", vmid=703, card=1)["taken"] == "g703" and free("vmbr0", ip="10.7.0.77")["taken"] is None
          and free("vmbr0", ip="10.7.0.1")["taken"] == "Gateway" and free("vmbr0", ip="10.8.0.4")["outside"])
    check("free address in a VNet", (free("net1")["free"], free("net1", ip="10.9.0.60")["dhcp"], free("net1", ip="10.9.0.60")["outside"]) == ("10.9.0.2", True, False))
    check("free address of a bridge that leads nowhere", free("vmbr1")["free"] == "10.8.0.2" and free("vmbr1", node=other)["cidr"] is None)
    check("free address from the masks of instances", free("vmbr1", tag=5)["cidr"] == "10.8.0.0/24" and free("vmbr9")["cidr"] == "10.90.0.0/24")
    check("free address in the network of a firewall", (lambda f: (f["cidr"], f["gateway"], f["free"]))(free("vmbr0", tag=21)) == ("10.21.0.0/24", "10.21.0.1", "10.21.0.5"))
    check("free address unknown", free("vmbr0", tag=99) == {"cidr": None} and admin("GET", path + "/free?node=nix&bridge=vmbr0")[0] == 404 and admin("GET", path + "/free?node=%s&bridge=vmbr0&ip=x" % node)[0] == 400)
    vlan = admin("POST", "/cloud/networks", {"name": "Kunden", "vlan": 99, "places": ["alpha/vmbr0"], "cidr": "10.99.0.0/29", "gateway": "10.99.0.1", "first": "10.99.0.3", "last": "10.99.0.4"})[1]
    check("free address in the entered range", free("vmbr0", tag=99)["free"] == "10.99.0.3")
    host.add_guest(708, node, status="stopped", net0="virtio=%s,bridge=vmbr0,tag=99" % mac % 8)
    server.Handler.inv.refresh("alpha")
    status = admin.raw("PUT", "/api2/json/nodes/%s/qemu/708/config" % node, "ipconfig0=ip%3D10.99.0.3/29", ctype="application/x-www-form-urlencoded")[0].status
    check("free address at once after it was given to an instance", status == 200 and free("vmbr0", tag=99)["free"] == "10.99.0.4" and free("vmbr0", tag=99, vmid=708, card=0)["free"] == "10.99.0.3" and free("vmbr0", tag=99, vmid=708)["free"] == "10.99.0.4"
          and free("vmbr0", tag=99, ip="10.99.0.3")["taken"] == "Instanz 708")
    server.Handler.networks.recent.clear()
    host.guests[708]["config"]["ipconfig0"] = "ip=10.99.0.3/29"
    plugin.scans.clear()
    check("free address used by a stopped instance", free("vmbr0", tag=99)["free"] == "10.99.0.4")
    admin("PUT", path + "/notes", {"key": "10.99.0.4", "name": "x"})
    check("no free address", free("vmbr0", tag=99)["free"] is None and free("vmbr0", tag=99)["cidr"] == "10.99.0.0/29")
    check("free address only for those who may use the network", tenant("GET", path + "/free?node=%s&bridge=vmbr0" % node)[0] == 403 and tenant("GET", path + "/free?node=%s&bridge=net2" % node)[0] == 403)
    admin("PUT", "/cloud/tenants/kunde", dict(spec, bridges=["alpha/vmbr0/99"], vnets=["alpha/z/net1"]))
    check("free address for a tenant", free("net1", tenant)["free"] == "10.9.0.2" and free("net1", tenant, ip="10.9.0.51")["taken"] == "ein anderes Gerät" and free("vmbr0", tenant, tag=99, ip="10.99.0.4")["taken"] == "ein anderes Gerät"
          and tenant("GET", path + "/free?node=%s&bridge=vmbr0" % node)[0] == 403)
    admin("PUT", "/cloud/tenants/kunde", spec)
    for net in (office, vlan):
        admin("DELETE", "/cloud/networks/" + net["id"])
    for key in ("10.7.0.4", "10.99.0.4"):
        admin("PUT", path + "/notes", {"key": key})

    # ---- notes
    status, note = admin("PUT", path + "/notes", {"key": " 10.7.0.9 ", "name": " Büro  Drucker ", "note": "Zeile 1\nZeile 2"})
    check("netmap note", status == 200 and note == {"key": "10.7.0.9", "name": "Büro Drucker", "note": "Zeile 1\nZeile 2"} and admin("PUT", path + "/notes", {"key": "2001:DB8:0::5", "name": "Drucker"})[1]["key"] == "2001:db8::5"
          and set(admin("GET", path)[1]["notes"]) == {"10.7.0.9", "2001:db8::5"})
    check("netmap note invalid", {admin("PUT", path + "/notes", dict({"key": "10.0.0.5", "name": "x"}, **bad))[0] for bad in ({"key": "10.0.0.300"}, {"key": "10.7.0.0/24"}, {"key": ""}, {"key": "a.b"}, {"name": "x" * 81}, {"note": "x" * 1001})} == {400})
    check("netmap note removed", admin("PUT", path + "/notes", {"key": "10.7.0.9"})[0] == 200 and set(admin("GET", path)[1]["notes"]) == {"2001:db8::5"})
    del server.Handler.plugins.active["device"]
    check("netmap removed", admin("DELETE", "/cloud/plugins/netmap?data=1")[0] == 200)
    host.answers.clear()
    for vmid in range(701, 709):
        del host.guests[vmid]

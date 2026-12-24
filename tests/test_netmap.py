"""Plugin "netmap": what the appliance reads from its hosts (called by integration.py)."""

import threading

import server


def card(name, mac, *ips):
    return {"name": name, "hardware-address": mac, "ip-addresses": [{"ip-address": ip.split("/")[0], "prefix": int(ip.split("/")[1])} for ip in ips]}


def run(check, admin, tenant, host):
    """`host`: simulated host with the nodes n1 and n2, already connected."""
    node, other = host.nodes[:2]
    path = "/cloud/netmap"
    check("netmap is a plugin", admin("GET", path)[0] == 404 and admin("POST", "/cloud/plugins/netmap")[0] == 200)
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
          and nets["SDN · z"]["pool"] == [["10.9.0.50", "10.9.0.99"]] and nets["SDN · z"]["name"] == "Privat" and data["errors"] == [])
    check("netmap reads once for everybody waiting", len({repr(r) for r in results}) == 1 and sum(c[1] == "/nodes/%s/network" % node for c in host.calls) == 1)

    # ---- one odd answer does not spoil the rest; a repeated question is answered from memory
    host.answers["/nodes/%s/network" % other] = [{"type": "bridge"}]
    check("netmap memory", admin("GET", path)[1]["errors"] == [])
    plugin = server.Handler.plugins.active["netmap"]["plugin"]
    plugin.scans.clear()
    data = admin("GET", path)[1]
    check("netmap odd answer", len(data["errors"]) == 1 and other in data["errors"][0] and any(r["name"] == "g701" for r in data["hosts"]))

    # ---- notes
    status, note = admin("PUT", path + "/notes", {"key": " 10.7.0.9/24 ", "name": " Büro  LAN ", "note": "Zeile 1\nZeile 2"})
    check("netmap note", status == 200 and note == {"key": "10.7.0.0/24", "name": "Büro LAN", "note": "Zeile 1\nZeile 2"} and admin("PUT", path + "/notes", {"key": "2001:DB8:0::5", "name": "Drucker"})[1]["key"] == "2001:db8::5"
          and set(admin("GET", path)[1]["notes"]) == {"10.7.0.0/24", "2001:db8::5"})
    check("netmap note invalid", {admin("PUT", path + "/notes", dict({"key": "10.0.0.5", "name": "x"}, **bad))[0] for bad in ({"key": "10.0.0.300"}, {"key": ""}, {"key": "a.b"}, {"name": "x" * 81}, {"note": "x" * 1001})} == {400})
    check("netmap note removed", admin("PUT", path + "/notes", {"key": "10.7.0.0/24"})[0] == 200 and set(admin("GET", path)[1]["notes"]) == {"2001:db8::5"})
    check("netmap removed", admin("DELETE", "/cloud/plugins/netmap?data=1")[0] == 200)
    host.answers.clear()
    for vmid in range(701, 708):
        del host.guests[vmid]

"""Plugin "vmware" against a simulated vCenter (called by integration.py)."""

import json

import fakevmware

import server


def run(check, admin, tenant):
    vc = fakevmware.FakeVmware()
    check("vmware is a plugin", admin("GET", "/cloud/vmware")[0] == 404 and admin("POST", "/cloud/plugins/vmware")[0] == 200)
    form = {"name": "vCenter", "host": "127.0.0.1", "port": vc.port, "fingerprint": vc.fingerprint, "user": vc.USER, "password": vc.PASSWORD}
    status, msg = admin("POST", "/cloud/vmware", dict(form, password="falsch"))
    check("vmware wrong password", status == 409 and "abgelehnt" in msg and admin("GET", "/cloud/vmware") == (200, []))
    check("vmware pinned certificate", admin("POST", "/cloud/vmware", dict(form, fingerprint="00" * 32))[0] == 495)
    check("vmware invalid input", {admin("POST", "/cloud/vmware", dict(form, **bad))[0] for bad in ({"host": "a/b"}, {"port": 0.5}, {"user": ""}, {"password": ""}, {"host": "-x"})} == {400})
    status, row = admin("POST", "/cloud/vmware", form)
    check("vmware added", status == 200 and row["vcenter"] and row["version"] == "VMware vCenter Server 8.0.3" and "password" not in row and admin("POST", "/cloud/vmware", form)[0] == 409)
    base = "/cloud/vmware/" + row["id"]
    check("vmware only for administrators", {tenant(*c)[0] for c in (("GET", "/cloud/vmware"), ("GET", base + "/inventory"), ("GET", base + "/vm/vm-1"), ("POST", base + "/vm/vm-1/stop", {}),
                                                                     ("POST", base + "/host/host-1/enter", {}), ("DELETE", base))} == {403})
    check("vmware password stays on the server", "P&<ss>" not in json.dumps(admin("GET", "/cloud/vmware")))

    # inventory: several pages, names, numbers
    inv = admin("GET", base + "/inventory")[1]
    host, web = inv["hosts"][0], next(v for v in inv["vms"] if v["id"] == "vm-1")
    check("vmware hosts", (host["cluster"], host["datacenter"], host["cpuUsage"], host["memoryUsage"], host["cpu"]) == ("Produktion", "Berlin", 0.25, 16 << 30, "Xeon Gold")
          and host["nics"] == [{"name": "vmk0", "mac": "00:50:56:aa:00:01", "ip": "10.9.0.11", "netmask": "255.255.255.128", "network": "Management", "vlan": 9}])
    check("vmware vms", [v["name"] for v in inv["vms"]] == ["alt/neu", "Vorlage", "web & <mail>"] and web["cpuUsage"] == 0.1 and web["hostName"] == host["name"]
          and web["nics"] == [{"mac": "00:50:56:bb:00:01", "network": "LAN", "ips": [{"ip": "10.0.0.80", "prefix": 24}]}] and web["provisioned"] == 1500)
    check("vmware networks", [(n["name"], n["vlan"], n["vms"]) for n in inv["networks"]] == [("dvLAN", 42, []), ("LAN", None, ["vm-1", "vm-2"])] and inv["datastores"][0]["free"] == 1 << 39)
    vm = admin("GET", base + "/vm/vm-1")[1]["details"]
    check("vmware vm", vm["disks"][0]["size"] == 1 << 30 and vm["disks"][0]["thin"] and vm["nics"][0]["network"] == "dvLAN" and vm["nics"][0]["model"] == "Vmxnet3" and vm["firmware"] == "efi"
          and vm["started"] == 1798102800 and admin("GET", base + "/vm/vm-9")[0] == 404)

    # the session is used again, an expired one is renewed
    logins = vc.logins
    vc.session = "abgelaufen"
    check("vmware renews the session", admin("GET", base + "/inventory?fresh=1")[0] == 200 and vc.logins == logins + 1)

    # changes
    def do(path, **body):
        return admin("POST", base + path, body)
    check("vmware power", do("/vm/vm-1/stop")[1]["state"] == "success" and vc.vms["vm-1"]["state"] == "poweredOff" and "Betriebszustand" in do("/vm/vm-1/stop")[1]["error"]
          and do("/vm/vm-1/start")[1]["state"] == "success" and do("/vm/vm-1/shutdown") == (200, {"id": None, "state": "success"}))
    check("vmware without tools", "VMware Tools" in do("/vm/vm-2/shutdown")[1] and do("/vm/vm-1/explode")[0] == 404 and do("/vm/..%2f/stop")[0] == 404)
    version = admin("GET", base + "/vm/vm-2")[1]["details"]["changeVersion"]
    check("vmware change", do("/vm/vm-2/config", changeVersion=version, name="neu & <gut>", notes="Zeile\n2", cpus=4, cores=2, memory=4096)[1]["state"] == "success"
          and (vc.vms["vm-2"]["name"], vc.vms["vm-2"]["cpus"], vc.vms["vm-2"]["memory"], vc.vms["vm-2"]["notes"]) == ("neu & <gut>", 4, 4096, "Zeile\n2"))
    check("vmware change of somebody else", do("/vm/vm-2/config", changeVersion=version, cpus=1)[0] == 409 and vc.vms["vm-2"]["cpus"] == 4 and do("/vm/vm-2/config", cpus=0)[0] == 400)
    do("/vm/vm-1/snapshot", name="eins", memory=True, quiesce=True)
    check("vmware snapshot options", vc.calls[-1][2]["memory"] == "true" and vc.calls[-1][2]["quiesce"] == "false")
    do("/vm/vm-1/snapshot", name="zwei")
    tree = admin("GET", base + "/vm/vm-1")[1]["details"]["snapshots"]
    one, two = tree[0], tree[0]["children"][0]
    check("vmware snapshots", (one["name"], two["name"], one["current"], two["current"], one["created"]) == ("eins", "zwei", False, True, 1798102800)
          and next(v for v in admin("GET", base + "/inventory")[1]["vms"] if v["id"] == "vm-1")["snapshots"] == 2 and do("/vm/vm-1/snapshot", name=" ")[0] == 400)
    check("vmware revert", do("/vm/vm-1/snapshot-revert", snapshot=two["id"])[0] == 200 and vc.calls[-1][:2] == ("RevertToSnapshot_Task", two["id"])
          and do("/vm/vm-2/snapshot-remove", snapshot=two["id"])[0] == 404)
    check("vmware snapshots removed", do("/vm/vm-1/snapshot-remove", snapshot=one["id"], children=True)[0] == 200 and vc.vms["vm-1"]["snapshots"] == [])
    check("vmware maintenance", do("/host/host-1/enter")[0] == 200 and admin("GET", base + "/inventory")[1]["hosts"][0]["maintenance"] and do("/host/host-1/exit")[0] == 200 and not vc.maintenance)
    vc.readonly = True
    check("vmware free licence", "kostenlose" in do("/vm/vm-1/start")[1])
    vc.readonly = False

    # connection: change, rejected credentials are not tried again
    check("vmware renamed", admin("PUT", base, {"name": "Neu"})[1]["name"] == "Neu" and admin("GET", base + "/inventory")[0] == 200)
    vc.PASSWORD, vc.session = "neu", None
    first, logins = admin("GET", base + "/inventory?fresh=1"), vc.logins
    again = [admin("GET", base + "/inventory?fresh=1")[0] for _ in range(3)]
    check("vmware does not repeat a rejected login", first[0] == 409 and again == [409] * 3 and vc.logins == logins)
    check("vmware new password", admin("PUT", base, {"password": "neu"})[0] == 200 and admin("GET", base + "/inventory")[0] == 200)
    # what the plugin "netmap" learns from here
    plugin = server.Handler.plugins.active["vmware"]["plugin"]
    networks, hosts = plugin.known(plugin.entry(row["id"]))
    check("vmware addresses", networks == [{"cidr": "10.9.0.0/25", "name": "Management", "where": "esx1.example.test (vmk0)", "vlan": 9}] and [(r["ip"], r["kind"], r["name"], r["href"]) for r in hosts]
          == [("10.9.0.11", "node", "esx1.example.test", "#/vmware/%s/hosts" % row["id"]), ("10.0.0.80", "vmware", "web & <mail>", "#/vmware/%s/vm/vm-1" % row["id"])])
    check("vmware removed", admin("DELETE", base)[0] == 200 and admin("GET", base + "/inventory")[0] == 404 and admin("DELETE", "/cloud/plugins/vmware")[0] == 200)
    vc.stop()

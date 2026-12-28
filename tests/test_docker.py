"""Plugin "docker" against a simulated Docker Engine (called by integration.py)."""

import base64
import json
import os
import socket
import threading
import time
import types

import fakedocker

import appliance
import server


def frame(data, opcode):
    mask = b"\x11\x22\x33\x44"
    return bytes([0x80 | opcode, 0x80 | len(data)]) + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data))


def run(check, admin, tenant):
    dock = fakedocker.FakeDocker()
    check("docker is a plugin", admin("GET", "/cloud/docker")[0] == 404 and admin("POST", "/cloud/plugins/docker")[0] == 200)

    # ---- connections
    tcp = {"kind": "tcp", "name": "Eins", "host": "127.0.0.1", "port": dock.port}
    check("docker invalid input", {admin("POST", "/cloud/docker", dict(tcp, **bad))[0] for bad in ({"kind": "x"}, {"host": "-oProxyCommand=x"}, {"port": 0.5}, {"kind": "ssh", "user": "-l"}, {"kind": "ssh"},
                                                                                                    {"kind": "tls", "fingerprint": "00" * 32})} == {400})
    check("docker nobody there", admin("POST", "/cloud/docker", dict(tcp, port=1))[0] == 502 and admin("GET", "/cloud/docker") == (200, []))
    status, row = admin("POST", "/cloud/docker", tcp)
    check("docker added", status == 200 and row["version"] == "99.1" and admin("POST", "/cloud/docker", tcp)[0] == 409)
    base = "/cloud/docker/" + row["id"]
    check("docker only for administrators", {tenant(*c)[0] for c in (("GET", "/cloud/docker"), ("GET", base + "/api/containers/json"), ("POST", base + "/api/containers/x/stop", {}), ("GET", base + "/logs/x"),
                                                                     ("GET", base + "/stacks"), ("GET", base + "/registries"), ("GET", base + "/jobs/00"), ("POST", "/cloud/docker/probe", {}), ("DELETE", base))} == {403})
    folder = fakedocker.fake_ssh()
    before, os.environ["PATH"] = os.environ["PATH"], folder + os.pathsep + os.environ["PATH"]
    ssh = dict(tcp, kind="ssh", name="Zwei", host="localhost")
    key = admin("POST", "/cloud/docker/probe", ssh)[1]
    check("docker ssh key", key["hostkey"].startswith("ssh-ed25519 QU") and key["fingerprint"].startswith("SHA256:") and key["authorized"] == 'restrict,command="docker system dial-stdio" ssh-ed25519 QUFBQQ== c-cloud'
          and admin("POST", "/cloud/docker/probe", dict(ssh, port=1))[0] == 502 and admin("POST", "/cloud/docker/probe", dict(ssh, host="-F/x"))[0] == 400)
    status, msg = admin("POST", "/cloud/docker", dict(ssh, hostkey=key["hostkey"]))
    check("docker ssh refused", status == 502 and "Schlüssel der Appliance" in msg)
    open(os.path.join(folder, "allowed"), "w", encoding="ascii").close()
    status, other = admin("POST", "/cloud/docker", dict(ssh, hostkey=key["hostkey"]))
    with open(os.path.join(folder, "calls"), encoding="utf-8") as fh:
        last = fh.read().splitlines()[-1]
    check("docker over ssh", status == 200 and other["user"] == "root" and "StrictHostKeyChecking=yes" in last and last.endswith("-- localhost docker system dial-stdio")
          and len(admin("GET", "/cloud/docker/%s/api/containers/json" % other["id"])[1]) == 0)
    check("docker changed host key", "Host-Schlüssel hat sich geändert" in admin("PUT", "/cloud/docker/" + other["id"], {"hostkey": "ssh-ed25519 " + "QQ" * 30})[1])
    os.environ["PATH"] = before
    check("docker ssh removed", admin("DELETE", "/cloud/docker/" + other["id"])[0] == 200)
    secure = fakedocker.FakeDocker(tls=True)
    cert, private = os.path.join(folder, "c.pem"), os.path.join(folder, "k.pem")
    appliance.self_signed(cert, private, ["127.0.0.1"], "client")
    form = dict(tcp, kind="tls", name="Drei", port=secure.port, fingerprint=secure.fingerprint)
    with open(cert, encoding="ascii") as c, open(private, encoding="ascii") as k:
        form.update(cert=c.read(), key=k.read())
    check("docker client certificate", admin("POST", "/cloud/docker", dict(form, key="quatsch"))[0] == 400 and admin("POST", "/cloud/docker", dict(form, fingerprint="00" * 32))[0] == 495)
    status, other = admin("POST", "/cloud/docker", form)
    check("docker over tls", status == 200 and "key" not in other and "PRIVATE" not in json.dumps(admin("GET", "/cloud/docker")) and admin("DELETE", "/cloud/docker/" + other["id"])[0] == 200)
    secure.stop()

    # ---- requests that are passed on
    def job(answer):
        status, state = answer
        end = time.monotonic() + 10
        while status == 200 and state["state"] == "running" and time.monotonic() < end:
            time.sleep(0.02)
            status, state = admin("GET", base + "/jobs/" + state["id"])
        return state

    check("docker allowed requests", [admin(*c)[0] for c in (("GET", base + "/api/containers/../info"), ("GET", base + "/api/containers/%2e%2e/json"), ("GET", base + "/api/secrets"), ("POST", base + "/api/containers/x/exec", {}),
                                                             ("POST", base + "/api/containers/create", {}), ("DELETE", base + "/api/images/json/x/..", {}), ("POST", base + "/api/images/prune", {}))] == [404] * 6 + [200])
    check("docker negotiated version", dock.calls[-1][1] == "/images/prune")

    module = server.Handler.plugins.active["docker"]["plugin"].console.__globals__
    module["SETTLE"] = 0.1

    # ---- images and registries
    check("docker registries", admin("PUT", base + "/registries", {"registries": [{"server": "https://Privat.example.com/", "user": "u", "password": "geheim"}]}) == (200, [{"server": "privat.example.com", "user": "u"}])
          and admin("PUT", base + "/registries", {"registries": [{"server": "privat.example.com", "user": "neu"}]})[0] == 200 and admin("PUT", base + "/registries", {"registries": [{"server": "x y", "user": "u", "password": "p"}]})[0] == 400)
    done = job(admin("POST", base + "/pull", {"image": "privat.example.com/web:1"}))
    login = json.loads(base64.urlsafe_b64decode(dock.auth))
    check("docker pull with login", done["state"] == "success" and (login["username"], login["password"]) == ("neu", "geheim") and "privat.example.com/web:1" in dock.images)
    plugin, finish = server.Handler.plugins.active["docker"]["plugin"], threading.Event()
    running = plugin.start("Langer Vorgang", lambda _job: finish.wait(10))
    refused = [admin("POST", "/cloud/plugins/docker"), admin("POST", "/cloud/updates/plugins")]
    finish.set()
    check("docker work is not interrupted by an update", refused[0][0] == 409 and "Langer Vorgang" in refused[0][1] and refused[1] == (200, {"failed": {}})
          and job((200, running))["state"] == "success" and plugin.busy() is None)
    done = job(admin("POST", base + "/pull", {"image": "gibts/nicht"}))
    check("docker pull refused", done["state"] == "error" and "denied" in done["error"] and dock.calls[-1][2]["fromImage"] == "gibts/nicht:latest" and dock.auth is None and job(admin("POST", base + "/pull", {"image": "a b"}))["state"] == "error")

    # ---- containers
    spec = {"name": "web", "Image": "nginx:alpine", "Env": ["PASSWORT=x"], "Volumes": {"/anon": {}}, "Labels": {"rolle": "web"},
            "HostConfig": {"NetworkMode": "front", "Binds": ["daten:/d"]}, "NetworkingConfig": {"EndpointsConfig": {"front": {"Aliases": ["www"]}, "bridge": {}}}}
    done = job(admin("POST", base + "/containers", {"container": spec}))
    web = dock.find("web")
    check("docker create", done["result"]["id"] == web["Id"] and web["State"]["Running"] and set(web["NetworkSettings"]["Networks"]) == {"front", "bridge"} and admin("POST", base + "/containers", {"container": {"Image": "-x"}})[0] == 400)
    plan = admin("GET", base + "/blueprint/web")[1]
    check("docker blueprint", plan["Env"] == ["PASSWORT=x"] and "Cmd" not in plan and plan["Labels"] == {"rolle": "web"} and "Hostname" not in plan and plan["HostConfig"]["Binds"] == ["daten:/d", "f" * 64 + ":/anon"]
          and plan["NetworkingConfig"]["EndpointsConfig"] == {"front": {"Aliases": ["www"]}, "bridge": {}})
    dock.registry["nginx:alpine"] = 9
    done = job(admin("POST", base + "/recreate/web", {"pull": True}))
    new = dock.find("web")
    check("docker recreate with a newer image", done["result"]["id"] == new["Id"] != web["Id"] and new["Image"].endswith("9") and new["State"]["Running"] and len(dock.containers) == 1 and "l1" not in done["log"])
    check("docker recreate without a newer image", job(admin("POST", base + "/recreate/web", {"pull": True}))["result"] == {"id": new["Id"], "unchanged": True})
    dock.broken = "B=1"
    new["State"]["Running"] = True
    done = job(admin("POST", base + "/recreate/web", {"container": dict(plan, Env=["B=1"])}))
    check("docker recreate brings the old one back", done["state"] == "error" and "allocated" in done["error"] and list(dock.containers) == [new["Id"]] and new["Name"] == "/web")

    # ---- updates with one click
    def questions():
        return sum(c[1].startswith("/distribution/") for c in dock.calls)

    dock.images["eigen:1"] = dock.image(50)
    for name, image, more in (("vpn", "redis:7", {}), ("lokal", "eigen:1", {}), ("fest", "nginx:alpine@sha256:" + "a" * 64, {}), ("fremd", "gibts/nicht:1", {})):
        dock.images.setdefault(image, dock.image(3 if "redis" in image else 60))
        done = job(admin("POST", base + "/containers", {"container": {"name": name, "Image": image, "Labels": {"com.docker.compose.image": "alt"}, "HostConfig": more}}))
    dock.registry["gibts/nicht:1"] = 60
    vpn = dock.find("vpn")
    job(admin("POST", base + "/containers", {"container": {"name": "gast", "Image": "eigen:1", "HostConfig": {"NetworkMode": "container:" + vpn["Id"]}}}))
    guest = dock.find("gast")
    check("docker nothing to update", admin("GET", base + "/updates")[1] == {"outdated": [], "failed": [], "names": {}})
    dock.registry.update({"redis:7": 13})
    del dock.registry["gibts/nicht:1"]
    before = questions()
    check("docker registries are asked now and then", admin("GET", base + "/updates")[1]["outdated"] == [] and questions() == before)
    dock.registry["gibts/nicht:1"] = 60
    found = admin("GET", base + "/updates?fresh=1")[1]
    check("docker update found", found == {"outdated": [vpn["Id"]], "failed": [], "names": {}} and questions() > before)
    done = job(admin("POST", base + "/update", {"containers": ["vpn"]}))
    newer = dock.find("vpn")
    check("docker update", done["result"] == {"updated": ["vpn"], "unchanged": [], "skipped": []} and newer["Id"] != vpn["Id"] and newer["Image"].endswith("d") and newer["State"]["Running"]
          and newer["Config"]["Labels"]["com.docker.compose.image"] == newer["Image"] and admin("GET", base + "/updates")[1]["outdated"] == [])
    follower = dock.find("gast")
    check("docker update keeps shared networks", follower["Id"] != guest["Id"] and follower["HostConfig"]["NetworkMode"] == "container:" + newer["Id"] and follower["State"]["Running"])
    check("docker update without a newer image", job(admin("POST", base + "/update", {"containers": ["vpn"]}))["result"] == {"updated": [], "unchanged": ["vpn"], "skipped": []} and dock.find("vpn")["Id"] == newer["Id"])

    # a new version that ends right after its start must not replace the old one
    dock.registry["redis:7"], dock.crash = 14, "sha256:%064x" % 14
    done = job(admin("POST", base + "/update", {"containers": ["vpn"]}))
    check("docker update brings the old one back", done["state"] == "error" and "Code 3" in done["error"] and "läuft wieder" in done["error"] and "zu alt" in done["log"] and dock.find("vpn")["Id"] == newer["Id"] and len(dock.containers) == 6 and dock.find("gast")["State"]["Running"])
    # the name of the image already belongs to the newer version
    found = admin("GET", base + "/updates")[1]
    check("docker update already loaded", found["outdated"] == [newer["Id"]] and found["names"] == {newer["Id"]: "redis:7"})
    dock.crash = None
    dock.images["eigen:1"] = dock.image(51)
    check("docker newer image built on the host", {dock.find(n)["Id"] for n in ("vpn", "lokal", "gast")} == set(admin("GET", base + "/updates")[1]["outdated"]))
    done = job(admin("POST", base + "/update", {"containers": ["lokal", "weg", "vpn", "gast"]}))
    check("docker update of several", done["state"] == "error" and "3 von 4" in done["error"] and "weg:" in done["error"] and all(dock.find(n)["Image"].endswith(end) for n, end in (("vpn", "e"), ("lokal", "33"), ("gast", "33")))
          and admin("GET", base + "/updates")[1]["outdated"] == [] and dock.find("gast")["HostConfig"]["NetworkMode"] == "container:" + dock.find("vpn")["Id"])
    done = job(admin("POST", base + "/update", {"containers": ["lokal"]}))
    check("docker update of an image without registry", done["state"] == "error" and "Registry" in done["error"] and "festgelegt" in job(admin("POST", base + "/update", {"containers": ["fest"]}))["error"])
    check("docker update invalid", admin("POST", base + "/update", {"containers": []})[0] == 400 and admin("POST", base + "/update", {"containers": ["../x"]})[0] == 400
          and tenant("POST", base + "/update", {"containers": ["vpn"]})[0] == 403 and tenant("GET", base + "/updates")[0] == 403)
    # containers that share a network: refused as long as one of them would be left behind
    dock.registry["redis:7"] = 15
    dock.find("vpn")["State"].update(Running=False, Status="exited")
    done = job(admin("POST", base + "/update", {"containers": ["vpn"]}))
    check("docker update of a stopped container with a running guest", done["state"] == "error" and "gast läuft noch" in done["error"] and dock.find("vpn")["Image"].endswith("e") and dock.find("gast")["State"]["Running"])
    dock.find("vpn")["State"].update(Running=True, Status="running")
    dock.find("gast")["Config"]["Env"].append("B=1")
    done = job(admin("POST", base + "/update", {"containers": ["vpn"]}))
    check("docker update with a guest that does not start", done["state"] == "error" and "vpn wurde ersetzt" in done["error"] and "gast: Docker: port" in done["error"] and dock.find("vpn")["Image"].endswith("f")
          and dock.find("gast")["HostConfig"]["NetworkMode"] == "container:" + dock.find("vpn")["Id"] and len(dock.containers) == 6)
    for name in ("vpn", "lokal", "gast", "fest", "fremd"):
        del dock.containers[dock.find(name)["Id"]]

    # a stack is updated as a whole: all images first, then in the order of the dependencies
    dock.registry.update({"db:1": 71, "app:1": 72})
    dock.images.update({"db:1": dock.image(71), "app:1": dock.image(72)})
    for service, image, env, needs in (("web", "app:1", [], "app:service_started:false"), ("app", "app:1", [], "init:service_completed_successfully:false,db:service_healthy:false"),
                                       ("init", "app:1", ["ONCE=1"], "db:service_healthy:false"), ("db", "db:1", ["HEALTH=1"], ""), ("bau", "eigen:1", [], "")):
        job(admin("POST", base + "/containers", {"container": {"name": "s-" + service, "Image": image, "Env": env, "Labels": {
            fakedocker.PROJECT: "s", "com.docker.compose.service": service, "com.docker.compose.depends_on": needs}, "HostConfig": {}}}))

    def update():
        return job(admin("POST", base + "/update", {"containers": [c["id"] for c in next(s for s in admin("GET", base + "/stacks")[1] if s["name"] == "s")["containers"]]}))

    def state(*names):
        return [int(dock.find("s-" + n)["Image"][-4:], 16) for n in names or ("db", "init", "app", "web")]
    check("docker stack is up to date", update()["result"] == {"updated": [], "unchanged": ["s-db", "s-init", "s-app", "s-web"], "skipped": ["s-bau"]})
    dock.registry["app:1"], dock.gone = 82, "db:1"
    done = update()
    check("docker stack stays as it is if an image is missing", done["state"] == "error" and done["error"].startswith("s-db: ") and done["error"].endswith("am Stack s wurde nichts geändert") and state() == [71, 72, 72, 72])
    dock.registry["db:1"], dock.gone, start = 81, None, len(dock.calls)
    done = update()
    steps = [c[2]["fromImage"] if c[1] == "/images/create" else c[2]["name"] for c in dock.calls[start:] if c[0] == "POST" and c[1] in ("/images/create", "/containers/create")]
    check("docker stack updated", done["result"] == {"updated": ["s-db", "s-init", "s-app", "s-web"], "unchanged": [], "skipped": ["s-bau"]} and state() == [81, 82, 82, 82]
          and steps == ["db:1", "app:1", "s-db", "s-init", "s-app", "s-web"] and done["log"].index("s-app: warten auf s-init") > done["log"].index("s-init: warten auf s-db") > 0 and dock.find("s-init")["State"]["Status"] == "exited" and dock.find("s-app")["State"]["Running"])
    # what others depend on fails: they stay as they are
    dock.registry["app:1"], dock.once = 83, 4
    done = update()
    check("docker stack whose preparation fails", done["state"] == "error" and "s-app: s-init ist fehlgeschlagen (Code 4)" in done["error"] and "3 von 4" in done["error"] and state() == [81, 83, 82, 83] and dock.find("s-app")["State"]["Running"])
    dock.registry.update({"db:1": 91, "app:1": 84})
    dock.once, dock.health = 0, "unhealthy"
    done = update()
    check("docker stack with an unhealthy container", "s-app: s-db ist nicht gesund" in done["error"] and state("db", "app") == [91, 82] and dock.find("s-app")["State"]["Running"])
    for name in ("web", "app", "init", "db", "bau"):
        del dock.containers[dock.find("s-" + name)["Id"]]

    new["log"] = [(1, "2026-01-01T00:00:01Z eins"), (2, "2026-01-01T00:00:02Z zwei ä")]
    check("docker logs", admin("GET", base + "/logs/web?tail=5&since=17.000000001")[1]["text"].splitlines()[1].endswith("zwei ä") and new["asked"]["since"] == "17.000000001" and new["asked"]["tail"] == "5")
    check("docker stats", admin("GET", base + "/stats?ids=web,weg")[1]["containers"] == {"web": {"cpu": 7, "system": 100, "cpus": 2, "memory": 40, "limit": 90, "rx": 1, "tx": 2, "read": 3, "write": 0, "pids": 4}})

    # ---- console
    sock = admin.conn.sock.context.wrap_socket(socket.create_connection(("127.0.0.1", admin.port), 10))
    head = "GET %s/console/web HTTP/1.1\r\nHost: 127.0.0.1:%d\r\nOrigin: %s\r\nCookie: %s\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    sock.sendall((head % (base, admin.port, "https://127.0.0.1:%d" % admin.port, admin.cookie)).encode())
    got, seen = b"", []

    def until(text):
        nonlocal got
        while text not in got:
            data = sock.recv(4096)
            assert data, got
            got += data
        seen.append(text)
        got = got.partition(text)[2]
    until(b"Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n")
    until(b"\x82\x02$ ")
    sock.sendall(frame(b'{"resize":[120,40]}', 1) + frame(b"hallo", 2))
    until(b"\x82\x05HALLO")
    sock.sendall(frame(b"exit", 2))
    until(b"\x88\x02\x03\xe8")
    sock.close()
    check("docker console", len(seen) == 4 and dock.size == ("120", "40") and dock.exec["Tty"])
    sock = admin.conn.sock.context.wrap_socket(socket.create_connection(("127.0.0.1", admin.port), 10))
    sock.sendall((head % (base, admin.port, "https://boese.example.com", admin.cookie)).encode())
    check("docker console of another site", b" 400 " in sock.recv(4096))
    sock.close()

    # ---- stacks
    text = "services: {web: {image: nginx}}\n"
    path = "/opt/stacks/shop/"
    files = [{"path": path + "compose.yaml", "text": text, "rev": ""}, {"path": path + ".env", "text": "A=1\n", "rev": ""}]
    check("docker stack input", [admin("POST", base + "/stacks/shop/deploy", b)[0] for b in ({"new": True, "files": []}, {"new": True, "dir": "/", "files": files}, {"new": True, "dir": "/a/../b", "files": files},
                                                                                             {"new": True, "files": [{"path": "/etc/passwd", "text": "x"}]})] == [400] * 4 and admin("POST", base + "/stacks/shop/stop")[0] == 404)
    done = job(admin("POST", base + "/stacks/shop/deploy", {"new": True, "files": files, "pull": True}))
    helper = next(c for c in reversed(dock.calls) if c[:2] == ("POST", "/containers/create") and c[2] == {})[3]
    check("docker stack deployed", done["state"] == "success" and "shop-web-1 Creating" in done["log"] and dock.files[path + ".env"] == ("A=1\n", 0o600) and dock.files[path + "compose.yaml"] == (text, 0o644)
          and helper["Cmd"][-5:] == ["up", "-d", "--remove-orphans", "--pull", "always"] and "geheim" not in json.dumps(helper) and [c["Name"] for c in dock.containers.values()] == ["/web", "/shop-web-1"])
    stack = admin("GET", base + "/stacks/shop")[1]
    check("docker stack read", [f["text"] for f in stack["contents"]] == [text, "A=1\n"] and stack["error"] is None and [c["service"] for c in stack["containers"]] == ["web"] and admin("GET", base + "/stacks/weg")[0] == 404)
    change = [dict(f, text=f["text"] + "# kaputt\n") if f["path"].endswith("yaml") else f for f in stack["contents"]]
    done = job(admin("POST", base + "/stacks/shop/deploy", {"files": change}))
    check("docker stack with a mistake", done["state"] == "error" and "line 2" in done["error"] and dock.files[path + "compose.yaml"][0].endswith("kaputt\n") and len(dock.containers) == 2)
    done = job(admin("POST", base + "/stacks/shop/deploy", {"files": stack["contents"]}))
    check("docker stack changed on the host", done["state"] == "error" and "inzwischen" in done["error"] and dock.files[path + "compose.yaml"][0].endswith("kaputt\n"))
    dock.files[path + "compose.yaml"] = (text, 0o644)
    check("docker stack stop", job(admin("POST", base + "/stacks/shop/stop"))["state"] == "success" and not dock.find("shop-web-1")["State"]["Running"])
    done = job(admin("POST", base + "/stacks/shop/remove", {"folder": True}))
    check("docker stack removed", done["state"] == "success" and not dock.files.keys() - {"/root/.docker/config.json"} and [s["name"] for s in admin("GET", base + "/stacks")[1]] == [] and len(dock.containers) == 1)
    dock.create("fremd", {"Image": "nginx:alpine", "HostConfig": {}, "Labels": {fakedocker.PROJECT: "fremd", fakedocker.PROJECT + ".working_dir": "/data/7", fakedocker.PROJECT + ".config_files": "/data/7/a.yml"}})
    stack = admin("GET", base + "/stacks/fremd")[1]
    check("docker foreign stack", stack["contents"] == [] and "Portainer" in stack["error"] and not stack["own"] and len(dock.containers) == 2)
    done = job(admin("POST", base + "/stacks/fremd/remove", {}))
    check("docker foreign stack removed", done["state"] == "success" and "einzeln entfernt" in done["log"] and [c["Name"] for c in dock.containers.values()] == ["/web"]
          and not any("/data/7" in bind for c in dock.calls if c[1] == "/containers/create" for bind in c[3]["HostConfig"].get("Binds") or ()))

    # ---- the container of the appliance itself
    module["OWN"] = new["Id"]
    check("docker spares itself", {admin(*c)[0] for c in (("DELETE", base + "/api/containers/web"), ("POST", base + "/api/containers/%s/stop" % new["Id"][:12], {}), ("POST", base + "/recreate/web", {}))} == {409}
          and "deploy.sh" in job(admin("POST", base + "/update", {"containers": ["web"]}))["error"]
          and admin("GET", base + "/api/containers/json")[0] == 200)

    # ---- what the plugin "netmap" learns from here
    plugin = server.Handler.plugins.active["docker"]["plugin"]
    answers = {"/networks": [{"Name": "bridge", "Id": "n0", "Driver": "bridge", "IPAM": {"Config": [{"Subnet": "172.17.0.0/16", "Gateway": "172.17.0.1"}]}},
                             {"Name": "lan", "Id": "n1", "Driver": "macvlan", "IPAM": {"Config": [{"Subnet": "10.0.0.0/24", "Gateway": "10.0.0.1/24"}]}}, {"Name": "host", "Id": "n2", "IPAM": {"Config": None}}],
               "/containers/json?all=1": [
                   {"Id": "a", "Names": ["/web"], "State": "running", "Labels": None, "NetworkSettings": {"Networks": {"bridge": {"IPAddress": "172.17.0.2", "MacAddress": "02:42:ac:11:00:02"}}}},
                   {"Id": "b", "Names": ["/dns"], "State": "exited", "NetworkSettings": {"Networks": {"lan": {"IPAddress": "", "NetworkID": "", "IPAMConfig": {"IPv4Address": "10.0.0.53"}}}}},
                   {"Id": "c", "Names": ["/x"], "State": "running", "Labels": {"c-cloud.helper": "1"}, "NetworkSettings": {"Networks": {"bridge": {"IPAddress": "172.17.0.9"}}}}]}
    plugin._host = lambda _entry: types.SimpleNamespace(call=lambda _method, path: answers[path])
    networks, hosts = plugin.known(plugin.entry(row["id"]))
    del plugin._host
    own = "docker:" + row["id"]
    check("docker addresses", [(n["name"], n["cidr"], n["gateway"], n["scope"]) for n in networks] == [("bridge", "172.17.0.0/16", "172.17.0.1", own), ("lan", "10.0.0.0/24", "10.0.0.1", None)]
          and [(r["name"], r["ip"], r.get("scope"), r.get("running")) for r in hosts] == [("Eins", "127.0.0.1", None, None), ("web", "172.17.0.2", own, True), ("dns", "10.0.0.53", None, False)]
          and hosts[1]["href"] == "#/docker/%s/container/web" % row["id"])
    check("docker removed", admin("DELETE", base)[0] == 200 and admin("GET", base + "/stacks")[0] == 404 and admin("DELETE", "/cloud/plugins/docker")[0] == 200)
    dock.stop()

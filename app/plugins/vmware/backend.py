"""VMware: inventory and control of ESXi hosts and vCenter servers over the vSphere Web Services API (SOAP).

Addresses and credentials are kept in secrets.json (section "vmware"). The session of a host is reused until it
expires; rejected credentials are not tried again, because vSphere locks accounts after a few failed logins.
"""

import calendar
import contextlib
import http.client
import ipaddress
import re
import threading
import time
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape

import pve
from common import ApiError, q
from pve import PveError
from registry import Registry

XSI = "http://www.w3.org/2001/XMLSchema-instance"
ENVELOPE = ('<?xml version="1.0" encoding="UTF-8"?><e:Envelope xmlns:e="http://schemas.xmlsoap.org/soap/envelope/" xmlns:xsi="%s" '
            'xmlns:xsd="http://www.w3.org/2001/XMLSchema"><e:Body>%s</e:Body></e:Envelope>')
UPLINKS = "SYSTEM/DVS.UPLINKPG"  # tag of the port group that leads out of a distributed switch
MAX_ANSWER = 128 << 20
PAGE = 500  # objects per answer
FRESH = 4  # seconds an inventory is reused, e.g. by several open pages
KiB, MiB = 1024, 1024 ** 2

INVENTORY = {
    "Datacenter": "name parent",
    "Folder": "name parent",
    "ComputeResource": "name parent",
    "HostSystem": "name parent summary.hardware summary.quickStats summary.overallStatus summary.config.product runtime.connectionState "
                  "runtime.inMaintenanceMode config.network.vnic config.network.portgroup",
    "VirtualMachine": "name parent summary.config summary.quickStats summary.storage summary.overallStatus runtime.host runtime.powerState runtime.question "
                      "guest.ipAddress guest.hostName guest.net guest.toolsRunningStatus snapshot.rootSnapshotList",
    "Datastore": "name parent summary",
    "Network": "name parent vm",
    "DistributedVirtualPortgroup": "name parent vm tag config.defaultPortConfig.vlan",
}
DETAILS = "config snapshot runtime summary.config.vmPathName guest.guestFullName guest.toolsRunningStatus guest.toolsVersionStatus2"

FAULTS = {
    "InvalidLogin": (401, "VMware hat Benutzername oder Passwort abgelehnt"),
    "NoPermission": (403, "Dem VMware-Benutzer fehlt dafür das Recht"),
    "RestrictedVersion": (409, "Die Lizenz dieses ESXi-Hosts erlaubt über die Schnittstelle nur lesenden Zugriff (kostenlose ESXi-Version)"),
    "ManagedObjectNotFound": (404, "Dieses Objekt gibt es auf dem VMware-Host nicht mehr"),
    "InvalidPowerState": (409, "Das ist im aktuellen Betriebszustand der VM nicht möglich"),
    "ToolsUnavailable": (409, "Dafür müssen die VMware Tools im Gast laufen"),
    "TaskInProgress": (409, "Für dieses Objekt läuft bereits eine andere Aufgabe"),
}
POWER = {"start": "PowerOnVM_Task", "stop": "PowerOffVM_Task", "suspend": "SuspendVM_Task", "reset": "ResetVM_Task",
         "shutdown": "ShutdownGuest", "reboot": "RebootGuest"}


class Fault(PveError):
    def __init__(self, kind, message):
        super().__init__(*FAULTS.get(kind, (409, "VMware: %s" % (message or kind))))
        self.kind = kind


# ------------------------------------------------------------ XML
def parse(raw):
    if b"<!DOCTYPE" in raw[:4096]:
        raise ET.ParseError("document type")
    root = ET.fromstring(raw)
    for el in root.iter():
        el.tag = el.tag.rpartition("}")[2]
    return root


def tag(name, value, kind=None):
    if isinstance(value, bool):
        value = "true" if value else "false"
    return "<%s%s>%s</%s>" % (name, ' type="%s"' % kind if kind else "", escape(str(value)), name)


def kind_of(el):
    """Type of a value, e.g. "VirtualDisk"."""
    return (el.get("{%s}type" % XSI) or "").rpartition(":")[2]


def text(el, path, default=""):
    value = el.findtext(path) if el is not None else None
    return default if value is None else value.strip()


def number(el, path, factor=1):
    """Number at a path, None if it is missing."""
    try:
        return int(float(text(el, path))) * factor
    except ValueError:
        return None


def yes(el, path):
    return text(el, path) == "true"


def kids(el, path):
    return el.findall(path) if el is not None else []


def seconds(value):
    """Epoch of an xsd:dateTime."""
    m = re.match(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?(?:Z|([+-])(\d\d):(\d\d))?$", value or "")
    if not m:
        return None
    shift = (int(m[3]) * 3600 + int(m[4]) * 60) * (-1 if m[2] == "+" else 1) if m[2] else 0
    return calendar.timegm(time.strptime(m[1], "%Y-%m-%dT%H:%M:%S")) + shift


class Item(dict):
    """An object of the inventory: {path: element of the value}."""

    def __init__(self, el):
        ref = el.find("obj")
        super().__init__((p.findtext("name"), p.find("val")) for p in el.findall("propSet"))
        self.id, self.type = ref.text, ref.get("type")

    def text(self, path):
        el = self.get(path)
        return (el.text or "").strip() if el is not None else ""


# ------------------------------------------------------------ client
class Client:
    """Session with one ESXi host or vCenter server."""

    def __init__(self, entry):
        self.host, self.port, self.fingerprint = entry["host"], entry["port"], entry["fingerprint"]
        self.user, self.password = entry["user"], entry["password"]
        self.lock, self.reading = threading.Lock(), threading.Lock()
        self.cookie = self.content = self.version = self.denied = None
        self.cached, self.stamp = None, 0

    def _exchange(self, method, path, body=None, headers=None, timeout=30):
        conn = pve.PinnedHTTPSConnection(self.host, self.port, self.fingerprint, timeout)
        sent = False
        try:
            conn.connect()
            sent = True
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            raw = resp.read(MAX_ANSWER + 1)
            if len(raw) > MAX_ANSWER:
                raise PveError(502, "Die Antwort von %s ist zu groß" % self.host)
            return resp, raw
        except (OSError, http.client.HTTPException) as exc:
            raise PveError(504 if sent else 502, "%s:%s %s (%s)" % (self.host, self.port, "antwortet nicht" if sent else "nicht erreichbar", exc)) from exc
        finally:
            conn.close()

    def _call(self, method, this, params="", timeout=30):
        body = ENVELOPE % (XSI, '<%s xmlns="urn:vim25">%s%s</%s>' % (method, tag("_this", this[1], this[0]), params, method))
        headers = {"Content-Type": "text/xml; charset=utf-8", "SOAPAction": '"urn:vim25/%s"' % self.version}
        if self.cookie:
            headers["Cookie"] = self.cookie
        resp, raw = self._exchange("POST", "/sdk", body.encode(), headers, timeout)
        try:
            root = parse(raw)
            answer = root.find("Body")[0]
        except (ET.ParseError, TypeError, IndexError) as exc:
            raise PveError(502, "%s hat keine gültige Antwort der VMware-Schnittstelle geliefert (HTTP %d)" % (self.host, resp.status)) from exc
        for header in resp.headers.get_all("Set-Cookie") or ():
            if header.startswith("vmware_soap_session="):
                self.cookie = header.split(";")[0]
        if answer.tag == "Fault":
            detail = next(iter(answer.find("detail") or ()), None)
            kind = (kind_of(detail) or re.sub("Fault$", "", detail.tag)) if detail is not None else ""
            raise Fault(kind, text(answer, "faultstring"))
        return answer.findall("returnval")

    def login(self):
        """Opens a session unless there is one."""
        with self.lock:
            if self.cookie and self.content is not None:
                return
            if self.denied:
                raise PveError(401, self.denied + " – bitte unter „Verbindung bearbeiten“ gültige Zugangsdaten hinterlegen")
            if self.version is None:
                resp, raw = self._exchange("GET", "/sdk/vimServiceVersions.xml", timeout=12)
                try:
                    self.version = re.sub(r"[^\w.]", "", parse(raw).findtext("namespace/version") or "") if resp.status == 200 else ""
                except ET.ParseError:
                    self.version = ""
                if not self.version:
                    self.version = None
                    raise PveError(502, "Unter %s:%s antwortet kein ESXi-Host oder vCenter Server" % (self.host, self.port))
            self.cookie = None
            content = self._call("RetrieveServiceContent", ("ServiceInstance", "ServiceInstance"))[0]
            try:
                self._call("Login", self.ref(content, "sessionManager"), tag("userName", self.user) + tag("password", self.password))
            except Fault as exc:
                self.cookie = None
                if exc.kind == "InvalidLogin":
                    self.denied = exc.message
                raise
            self.content = content

    @staticmethod
    def ref(el, path):
        el = el.find(path)
        return el.get("type"), el.text

    def call(self, method, this, params="", timeout=30):
        """`this`: (type, id) or the name of a manager."""
        for attempt in (0, 1):
            self.login()
            used = self.cookie
            try:
                return self._call(method, self.ref(self.content, this) if isinstance(this, str) else this, params, timeout)
            except Fault as exc:
                if exc.kind != "NotAuthenticated" or attempt:
                    raise
                with self.lock:
                    if self.cookie == used:
                        self.cookie = None

    def logout(self):
        if self.cookie:
            try:
                self._call("Logout", self.ref(self.content, "sessionManager"), timeout=4)
            except PveError:
                pass

    # -------------------------------------------------------- reading
    def read(self, objects, props):
        """Items for the given properties {type: "path path …"}; `objects`: XML of an ObjectSpec."""
        sets = "".join("<propSet>%s<all>false</all>%s</propSet>" % (tag("type", t), "".join(tag("pathSet", p) for p in paths.split())) for t, paths in props.items())
        answer = self.call("RetrievePropertiesEx", "propertyCollector",
                           "<specSet>%s<objectSet>%s</objectSet></specSet><options><maxObjects>%d</maxObjects></options>" % (sets, objects, PAGE), 60)
        items = []
        while answer:
            items += [Item(el) for el in answer[0].findall("objects")]
            token = answer[0].findtext("token")
            answer = token and self.call("ContinueRetrievePropertiesEx", "propertyCollector", tag("token", token), 60)
        return items

    def one(self, kind, moid, paths):
        items = self.read(tag("obj", moid, kind), {kind: paths})
        if not items:
            raise ApiError(404, FAULTS["ManagedObjectNotFound"][1])
        return items[0]

    def objects(self):
        """The whole inventory."""
        self.login()
        view = self.call("CreateContainerView", "viewManager", tag("container", self.ref(self.content, "rootFolder")[1], "Folder")
                         + "".join(tag("type", t) for t in INVENTORY if t != "DistributedVirtualPortgroup") + tag("recursive", True))[0]
        try:
            return self.read(tag("obj", view.text, "ContainerView") + '<skip>true</skip><selectSet xsi:type="TraversalSpec"><name>view</name>'
                             "<type>ContainerView</type><path>view</path><skip>false</skip></selectSet>", INVENTORY)
        finally:
            try:
                self.call("DestroyView", ("ContainerView", view.text), timeout=5)
            except PveError:
                pass

    def inventory(self, fresh=False):
        with self.reading:
            if fresh or not self.cached or time.monotonic() - self.stamp > FRESH:
                self.cached = inventory(self.objects())
                self.stamp = time.monotonic()
            return self.cached

    def about(self):
        self.login()
        about = self.content.find("about")
        return {"version": text(about, "fullName"), "vcenter": text(about, "apiType") == "VirtualCenter", "uuid": text(about, "instanceUuid")}

    def task(self, moid, wait=0):
        """State of a task; waits up to `wait` seconds for its end."""
        end = time.monotonic() + wait
        while True:
            info = self.one("Task", moid, "info")["info"]
            state = text(info, "state")
            if state in ("success", "error") or time.monotonic() > end:
                break
            time.sleep(0.3)
        res = {"id": moid, "state": state, "progress": number(info, "progress")}
        if state == "error":
            fault = info.find("error/fault")
            res["error"] = Fault(kind_of(fault) if fault is not None else "", text(info, "error/localizedMessage")).message
        return res


# ------------------------------------------------------------ inventory in our own form
def host_networks(item):
    """Addresses of the VMkernel interfaces."""
    vlans = {text(g, "spec/name"): number(g, "spec/vlanId") for g in kids(item.get("config.network.portgroup"), "HostPortGroup")}
    out = []
    for nic in kids(item.get("config.network.vnic"), "HostVirtualNic"):
        group = text(nic, "portgroup")
        out.append({"name": text(nic, "device"), "mac": text(nic, "spec/mac").lower(), "ip": text(nic, "spec/ip/ipAddress"), "netmask": text(nic, "spec/ip/subnetMask"),
                    "network": group, "vlan": vlans.get(group) or None})
    return out, vlans


def snapshots(nodes, current=None):
    return [{"id": text(n, "snapshot"), "name": text(n, "name"), "description": text(n, "description"), "created": seconds(text(n, "createTime")),
             "running": text(n, "state") == "poweredOn", "current": text(n, "snapshot") == current,
             "children": snapshots(n.findall("childSnapshotList"), current)} for n in nodes]


def count(tree):
    return sum(1 + count(node["children"]) for node in tree)


def inventory(items):
    by_id = {item.id: item for item in items}

    def above(item, *types):
        """Name of the closest parent of these types."""
        seen = 0
        while item is not None and seen < 50:
            item, seen = by_id.get(item.text("parent")), seen + 1
            if item is not None and item.type in types:
                return item.text("name")
        return None

    out = {"hosts": [], "vms": [], "datastores": [], "networks": []}
    mhz, vlans = {}, {}
    for item in items:
        name = item.text("name").replace("%2f", "/").replace("%5c", "\\").replace("%25", "%")
        row = {"id": item.id, "name": name, "datacenter": above(item, "Datacenter")}
        if item.type == "HostSystem":
            hw, stats = item.get("summary.hardware"), item.get("summary.quickStats")
            cores, speed, memory = number(hw, "numCpuCores"), number(hw, "cpuMhz"), number(hw, "memorySize")
            nics, groups = host_networks(item)
            vlans.update(groups)
            mhz[item.id] = speed
            used = number(stats, "overallCpuUsage")
            out["hosts"].append(dict(
                row, cluster=above(item, "ClusterComputeResource"), state=item.text("runtime.connectionState"), health=item.text("summary.overallStatus"),
                maintenance=item.text("runtime.inMaintenanceMode") == "true", vendor=text(hw, "vendor"), model=text(hw, "model"), cpu=re.sub(r"\s+", " ", text(hw, "cpuModel")),
                cores=cores, threads=number(hw, "numCpuThreads"), mhz=speed, memory=memory, cpuUsage=used / (cores * speed) if used is not None and cores and speed else None,
                memoryUsage=number(stats, "overallMemoryUsage", MiB), uptime=number(stats, "uptime"), version=text(item.get("summary.config.product"), "fullName"), nics=nics))
        elif item.type == "VirtualMachine":
            conf, stats, space = item.get("summary.config"), item.get("summary.quickStats"), item.get("summary.storage")
            out["vms"].append(dict(
                row, host=item.text("runtime.host"), state=item.text("runtime.powerState"), health=item.text("summary.overallStatus"), template=yes(conf, "template"),
                question=item.get("runtime.question") is not None, cpus=number(conf, "numCpu"), memory=number(conf, "memorySizeMB", MiB), os=text(conf, "guestFullName"),
                cpuMhz=number(stats, "overallCpuUsage"), memoryUsage=number(stats, "guestMemoryUsage", MiB), uptime=number(stats, "uptimeSeconds"),
                used=number(space, "committed"), provisioned=(number(space, "committed") or 0) + (number(space, "uncommitted") or 0),
                ip=item.text("guest.ipAddress"), hostname=item.text("guest.hostName"), tools=item.text("guest.toolsRunningStatus") == "guestToolsRunning",
                snapshots=count(snapshots(kids(item.get("snapshot.rootSnapshotList"), "VirtualMachineSnapshotTree"))),
                nics=[{"mac": text(n, "macAddress").lower(), "network": text(n, "network"),
                       "ips": [{"ip": text(a, "ipAddress"), "prefix": number(a, "prefixLength")} for a in kids(n, "ipConfig/ipAddress")]
                       or [{"ip": a.text, "prefix": None} for a in kids(n, "ipAddress") if a.text]} for n in kids(item.get("guest.net"), "GuestNicInfo")]))
        elif item.type == "Datastore":
            summary = item.get("summary")
            out["datastores"].append(dict(row, type=text(summary, "type"), capacity=number(summary, "capacity"), free=number(summary, "freeSpace"),
                                          accessible=yes(summary, "accessible"), maintenance=text(summary, "maintenanceMode", "normal") != "normal"))
        elif item.type in ("Network", "DistributedVirtualPortgroup", "OpaqueNetwork") and not any(text(t, "key") == UPLINKS for t in kids(item.get("tag"), "Tag")):
            vlan = item.get("config.defaultPortConfig.vlan")
            tag_ = number(vlan, "vlanId")
            if tag_ is None and vlan is not None:  # trunk: ranges instead of a number
                tag_ = ", ".join("–".join(sorted({text(r, "start"), text(r, "end")}, key=int)) for r in kids(vlan, "vlanId") if text(r, "start").isdigit() and text(r, "end").isdigit()) or None
            out["networks"].append(dict(row, distributed=item.type == "DistributedVirtualPortgroup", vlan=tag_ or None,
                                        refs=[ref.text for ref in kids(item.get("vm"), "ManagedObjectReference")]))
    hosts = {h["id"]: h["name"] for h in out["hosts"]}
    for vm in out["vms"]:
        used, speed = vm.pop("cpuMhz"), mhz.get(vm["host"])
        vm["cpuUsage"] = min(1, used / (vm["cpus"] * speed)) if used is not None and speed and vm["cpus"] else None
        vm["hostName"] = hosts.get(vm["host"])
    for net in out["networks"]:
        refs = net.pop("refs")
        net["vms"] = [vm["id"] for vm in out["vms"] if vm["id"] in refs or any(n["network"] == net["name"] for n in vm["nics"])]
        if not net["distributed"]:
            net["vlan"] = vlans.get(net["name"]) or None
    for rows in out.values():
        rows.sort(key=lambda r: r["name"].casefold())
    return out


def details(vm):
    """What the page of a VM shows beside its row of the inventory."""
    conf, hardware, runtime = vm.get("config"), vm.get("config").find("hardware") if vm.get("config") is not None else None, vm.get("runtime")
    tree = vm.get("snapshot")
    disks, nics, media = [], [], []
    for dev in kids(hardware, "device"):
        kind, label = kind_of(dev), text(dev, "deviceInfo/label")
        if kind == "VirtualDisk":
            disks.append({"name": label, "size": number(dev, "capacityInBytes") or number(dev, "capacityInKB", KiB), "file": text(dev, "backing/fileName"),
                          "thin": yes(dev, "backing/thinProvisioned"), "mode": text(dev, "backing/diskMode")})
        elif dev.find("macAddress") is not None:
            nics.append({"name": label, "mac": text(dev, "macAddress").lower(), "model": re.sub("^Virtual", "", kind), "network": text(dev, "deviceInfo/summary"),
                         "portgroup": text(dev, "backing/port/portgroupKey") or None, "connected": yes(dev, "connectable/connected")})
        elif kind == "VirtualCdrom" and text(dev, "backing/fileName"):
            media.append({"name": label, "file": text(dev, "backing/fileName"), "connected": yes(dev, "connectable/connected")})
    question = runtime.find("question") if runtime is not None else None
    return {
        "uuid": text(conf, "uuid"), "instanceUuid": text(conf, "instanceUuid"), "hardware": text(conf, "version"), "firmware": text(conf, "firmware"), "notes": text(conf, "annotation"),
        "coresPerSocket": number(hardware, "numCoresPerSocket"), "file": vm.text("summary.config.vmPathName"), "guest": vm.text("guest.guestFullName") or text(conf, "guestFullName"),
        "hotAdd": {"cpu": yes(conf, "cpuHotAddEnabled"), "memory": yes(conf, "memoryHotAddEnabled")}, "changeVersion": text(conf, "changeVersion"),
        "tools": {"status": vm.text("guest.toolsRunningStatus"), "version": vm.text("guest.toolsVersionStatus2")}, "started": seconds(text(runtime, "bootTime")),
        "question": text(question, "text") if question is not None else None, "disks": disks, "nics": nics, "media": media,
        "snapshots": snapshots(kids(tree, "rootSnapshotList"), text(tree, "currentSnapshot")),
    }


# ------------------------------------------------------------ plugin
REF = "([A-Za-z0-9_.-]{1,200})"
ONE = "/cloud/vmware/([0-9a-f]+)"


class Plugin(Registry):
    id, title = "vmware", "Der VMware-Host"
    shown = ("name", "host", "port", "fingerprint", "version", "user", "vcenter", "uuid")
    routes = [
        ("GET", "/cloud/vmware()", "handle"), ("POST", "/cloud/vmware()", "handle"),
        ("PUT", ONE, "handle"), ("DELETE", ONE, "handle"),
        ("GET", ONE + "/inventory", "read"), ("GET", ONE + "/vm/" + REF, "read_vm"), ("GET", ONE + "/task/" + REF, "read_task"),
        ("POST", ONE + "/vm/" + REF + "/([a-z-]+)", "write_vm"), ("POST", ONE + "/host/" + REF + "/(enter|exit)", "maintenance"),
    ]

    def __init__(self, app):
        super().__init__(app)
        self.clients = {}

    def client(self, m, req, user, write=False):
        """Client for a request, after checking the privileges of the user."""
        req.need(user, *(("Sys.Modify",) if write else ("Sys.Audit", "Sys.Modify")))
        return self._client(self.entry(m.group(1)))

    def _client(self, entry):
        with self._lock:
            client = self.clients.get(entry["id"])
            if client is None:
                client = self.clients[entry["id"]] = Client(entry)
            return client

    def forget(self, key):
        with self._lock:
            client = self.clients.pop(key, None)
        if client:
            client.logout()

    # ---- registered hosts
    def save(self, key, body, actor):
        old = self.entry(key) if key else {}
        entry = self.address(body, old)
        entry["user"] = str(body.get("user") or old.get("user") or "").strip()
        entry["password"] = str(body.get("password") or "") or old.get("password", "")
        if not 1 <= len(entry["user"]) <= 256 or not 1 <= len(entry["password"]) <= 512:
            raise ApiError(400, "Bitte Benutzername und Passwort eingeben")
        client = Client(entry)
        entry.update(client.about())
        try:
            saved = self.store(key, entry, actor)
        except ApiError:
            client.logout()
            raise
        self.forget(saved["id"])
        with self._lock:
            self.clients[saved["id"]] = client
        return saved

    # ---- reading
    def known(self, entry):
        """Addresses for the plugin "netmap"."""
        data = self._client(entry).inventory()
        vlans, link, networks, hosts = {n["name"]: n["vlan"] for n in data["networks"]}, "#/vmware/%s/" % entry["id"], [], []
        for host in data["hosts"]:
            for nic in host["nics"]:
                with contextlib.suppress(ValueError):
                    net = ipaddress.ip_network("%s/%s" % (nic["ip"], nic["netmask"]), strict=False)
                    networks.append({"cidr": str(net), "name": nic["network"], "where": "%s (%s)" % (host["name"], nic["name"]), "vlan": nic["vlan"]})
                    hosts.append({"ip": nic["ip"], "name": host["name"], "kind": "node", "detail": "ESXi · " + nic["name"], "mac": nic["mac"], "href": link + "hosts"})
        for vm in data["vms"]:
            for nic in vm["nics"]:
                vlan = vlans.get(nic["network"])
                detail = " · ".join(filter(None, ("VMware", nic["network"], vlan and "VLAN %s" % vlan)))
                hosts += [{"ip": a["ip"], "name": vm["name"], "kind": "vmware", "detail": detail, "mac": nic["mac"], "href": link + "vm/" + q(vm["id"])} for a in nic["ips"]]
        return networks, hosts

    def read(self, req, user, m, _body, query):
        client = self.client(m, req, user)
        data = client.inventory("fresh=1" in query)
        about = client.about()
        if about["version"] != self.entry(m.group(1)).get("version"):
            self._update(m.group(1), lambda _all, entry: entry and entry.update(about))
        return dict(data, **about)

    def read_vm(self, req, user, m, _body, query):
        client = self.client(m, req, user)
        data = client.inventory("fresh=1" in query)
        row = next((vm for vm in data["vms"] if vm["id"] == m.group(2)), None)
        if row is None:
            raise ApiError(404, "Diese VM gibt es auf dem VMware-Host nicht mehr")
        more = details(client.one("VirtualMachine", m.group(2), DETAILS))
        names = {net["id"]: net["name"] for net in data["networks"]}
        for nic in more["nics"]:
            nic["network"] = names.get(nic.pop("portgroup"), nic["network"])
        return dict(row, details=more)

    def read_task(self, req, user, m, _body, _q):
        return self.client(m, req, user).task(m.group(2), 2)

    # ---- changes
    @staticmethod
    def _started(client, answer):
        """Answer of a change: the state of its task."""
        client.stamp = 0
        if not answer or answer[0].get("type") != "Task":
            return {"id": None, "state": "success"}
        state = client.task(answer[0].text, 3)
        client.stamp = 0
        return state

    def write_vm(self, req, user, m, body, _q):
        client, vm, action = self.client(m, req, user, write=True), ("VirtualMachine", m.group(2)), m.group(3)
        name, notes = str(body.get("name") or "").strip()[:80], str(body.get("notes") or body.get("description") or "")[:4000]
        if action in POWER:
            answer = client.call(POWER[action], vm)
        elif action == "config":
            spec = ""
            if body.get("changeVersion"):
                spec += tag("changeVersion", body["changeVersion"])  # refused if somebody else has changed the VM
            spec += tag("name", name) if name else ""
            spec += tag("annotation", notes) if "notes" in body else ""
            for field, element, low, high in (("cpus", "numCPUs", 1, 768), ("cores", "numCoresPerSocket", 1, 768), ("memory", "memoryMB", 4, 24 << 20)):
                if body.get(field) is not None:
                    value = int(body[field])
                    if not low <= value <= high:
                        raise ApiError(400, "Ungültige Angabe", {field: "%d bis %d" % (low, high)})
                    spec += tag(element, value)
            answer = client.call("ReconfigVM_Task", vm, "<spec>%s</spec>" % spec)
        elif action == "snapshot":
            if not name:
                raise ApiError(400, "Bitte einen Namen angeben", {"name": "Pflichtfeld"})
            memory = bool(body.get("memory"))
            answer = client.call("CreateSnapshot_Task", vm, tag("name", name) + tag("description", notes) + tag("memory", memory) + tag("quiesce", bool(body.get("quiesce")) and not memory))
        elif action in ("snapshot-revert", "snapshot-remove"):
            snapshot = str(body.get("snapshot") or "")
            known = details(client.one("VirtualMachine", vm[1], "snapshot"))["snapshots"]
            stack = list(known)
            while stack and stack[-1]["id"] != snapshot:
                stack += stack.pop()["children"]
            if not stack:
                raise ApiError(404, "Diesen Snapshot gibt es nicht mehr")
            this = ("VirtualMachineSnapshot", snapshot)
            answer = client.call("RevertToSnapshot_Task", this) if action.endswith("revert") else client.call("RemoveSnapshot_Task", this, tag("removeChildren", bool(body.get("children"))))
        else:
            raise ApiError(404, "Unbekannte Aktion")
        self.log(m, "VM %s: %s" % (vm[1], action), user)
        return self._started(client, answer)

    def maintenance(self, req, user, m, _body, _q):
        client = self.client(m, req, user, write=True)
        answer = client.call("EnterMaintenanceMode_Task" if m.group(3) == "enter" else "ExitMaintenanceMode_Task", ("HostSystem", m.group(2)), tag("timeout", 0))
        self.log(m, "host %s: %s maintenance mode" % (m.group(2), m.group(3)), user)
        return self._started(client, answer)

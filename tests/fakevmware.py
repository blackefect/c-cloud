"""A tiny in-memory vCenter (vSphere Web Services API) for the tests: sessions, properties in pages, tasks, snapshots."""

import re
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape

import fakepve

SPEC_ORDER = ["changeVersion", "name", "annotation", "numCPUs", "numCoresPerSocket", "memoryMB"]


class Fault(Exception):
    """Fault of the API: name of its type."""


def x(name, value="", kind=None, **attrs):
    attrs = "".join(' %s="%s"' % kv for kv in attrs.items()) + (' xsi:type="%s"' % kind if kind else "")
    return "<%s%s>%s</%s>" % (name, attrs, value, name)


def ref(name, moid, kind):
    return x(name, moid, "ManagedObjectReference", type=kind)


class FakeVmware(fakepve.FakePve):
    USER, PASSWORD = "root", 'P&<ss>"w'
    page = 2  # objects per answer

    def __init__(self):
        self.calls, self.logins, self.session, self.number, self.pages, self.tasks = [], 0, None, 0, {}, {}
        self.readonly, self.slow = False, 0
        self.vms = {"vm-1": self.vm("web & <mail>", "poweredOn", "10.0.0.80"), "vm-2": self.vm("alt%2fneu", "poweredOff"), "vm-3": self.vm("Vorlage", "poweredOff", template=True)}
        self.maintenance = False
        self._serve_as("vmware")

    def _serve_as(self, name):
        self.name, self.handler = name, Handler
        self._serve()

    @staticmethod
    def vm(name, state, ip="", template=False):
        return {"name": name, "state": state, "ip": ip, "template": template, "cpus": 2, "memory": 2048, "notes": "", "snapshots": [], "version": 1}

    # ---- properties
    def tree(self, nodes):
        return "".join(x("childSnapshotList" if s["parent"] else "rootSnapshotList", ref("snapshot", s["id"], "VirtualMachineSnapshot") + x("name", escape(s["name"])) + x("description", "")
                         + x("createTime", "2026-12-24T10:00:00.5+01:00") + x("state", "poweredOn") + self.tree([c for c in self.all if c["parent"] == s["id"]])) for s in nodes)

    def snapshot(self, vm):
        self.all = vm["snapshots"]
        roots = self.tree([s for s in self.all if not s["parent"]])
        return ref("currentSnapshot", self.all[-1]["id"], "VirtualMachineSnapshot") + roots if self.all else ""

    def objects(self):
        out = [("Folder", "group-d1", {"name": "Datacenters"}), ("Datacenter", "dc-1", {"name": "Berlin", "parent": ref("val", "group-d1", "Folder")}),
               ("ClusterComputeResource", "c-1", {"name": "Produktion", "parent": ref("val", "dc-1", "Datacenter")})]
        out.append(("HostSystem", "host-1", {
            "name": "esx1.example.test", "parent": ref("val", "c-1", "ClusterComputeResource"), "runtime.connectionState": "connected", "runtime.inMaintenanceMode": str(self.maintenance).lower(),
            "summary.overallStatus": "yellow", "summary.hardware": x("vendor", "Dell") + x("model", "R750") + x("memorySize", 64 << 30) + x("cpuModel", "Xeon   Gold") + x("cpuMhz", 2000)
            + x("numCpuCores", 10) + x("numCpuThreads", 20), "summary.quickStats": x("overallCpuUsage", 5000) + x("overallMemoryUsage", 16384) + x("uptime", 3600),
            "summary.config.product": x("fullName", "VMware ESXi 8.0.3"),
            "config.network.vnic": x("HostVirtualNic", x("device", "vmk0") + x("portgroup", "Management") + x("spec", x("ip", x("ipAddress", "10.9.0.11") + x("subnetMask", "255.255.255.128")) + x("mac", "00:50:56:AA:00:01"))),
            "config.network.portgroup": "".join(x("HostPortGroup", x("spec", x("name", n) + x("vlanId", v))) for n, v in (("Management", 9), ("LAN", 0)))}))
        for moid, vm in self.vms.items():
            net = x("GuestNicInfo", x("network", "LAN") + x("ipAddress", vm["ip"]) + x("macAddress", "00:50:56:BB:00:01")
                    + x("ipConfig", x("ipAddress", x("ipAddress", vm["ip"]) + x("prefixLength", 24)))) if vm["ip"] else ""
            out.append(("VirtualMachine", moid, {
                "name": escape(vm["name"]), "parent": ref("val", "dc-1", "Datacenter"), "runtime.host": ref("val", "host-1", "HostSystem"), "runtime.powerState": vm["state"], "summary.overallStatus": "green",
                "summary.config": x("template", str(vm["template"]).lower()) + x("numCpu", vm["cpus"]) + x("memorySizeMB", vm["memory"]) + x("guestFullName", "Debian GNU/Linux 12 (64-bit)"),
                "summary.quickStats": x("overallCpuUsage", 400) + x("guestMemoryUsage", 512) + x("uptimeSeconds", 60), "summary.storage": x("committed", 1000) + x("uncommitted", 500),
                "guest.ipAddress": vm["ip"], "guest.hostName": "web", "guest.net": net, "guest.toolsRunningStatus": "guestToolsRunning" if vm["ip"] else "guestToolsNotRunning",
                "snapshot.rootSnapshotList": self.snapshot(vm).partition("</currentSnapshot>")[2].replace("rootSnapshotList", "VirtualMachineSnapshotTree"),
                "snapshot": self.snapshot(vm), "runtime": x("bootTime", "2026-12-24T09:00:00Z"), "summary.config.vmPathName": "[ds] x.vmx",
                "config": x("changeVersion", vm["version"]) + x("uuid", "4210-x") + x("version", "vmx-20") + x("annotation", escape(vm["notes"])) + x("firmware", "efi") + x("hardware", x("numCoresPerSocket", 1)
                          + x("device", x("deviceInfo", x("label", "Hard disk 1")) + x("backing", x("fileName", "[ds] x.vmdk") + x("thinProvisioned", "true")) + x("capacityInKB", 1048576), "VirtualDisk")
                          + x("device", x("deviceInfo", x("label", "Network adapter 1") + x("summary", "LAN")) + x("connectable", x("connected", "true")) + x("macAddress", "00:50:56:BB:00:01")
                              + x("backing", x("port", x("portgroupKey", "net-2"))), "VirtualVmxnet3"))}))
        out.append(("Datastore", "ds-1", {"name": "ds", "summary": x("type", "VMFS") + x("capacity", 1 << 40) + x("freeSpace", 1 << 39) + x("accessible", "true")}))
        out.append(("Network", "net-1", {"name": "LAN", "vm": ref("ManagedObjectReference", "vm-2", "VirtualMachine")}))
        out.append(("DistributedVirtualPortgroup", "net-2", {"name": "dvLAN", "config.defaultPortConfig.vlan": x("vlanId", 42)}))
        out.append(("DistributedVirtualPortgroup", "net-3", {"name": "dvUplink", "tag": x("Tag", x("key", "SYSTEM/DVS.UPLINKPG"))}))
        out += [("Task", t, {"info": info}) for t, info in self.tasks.items()]
        return out

    def rows(self, wanted, moid):
        """RetrievedObjects for {type: [paths]}."""
        found = []
        for kind, one, props in self.objects():
            paths = wanted.get(kind) or (wanted.get("ComputeResource") if kind == "ClusterComputeResource" else None)
            if paths and moid in (one, None):
                found.append(x("objects", x("obj", one, type=kind) + "".join(x("propSet", x("name", p) + (props[p] if str(props[p]).startswith("<val ") else x("val", props[p]))) for p in paths if p in props)))
        if moid and not found:
            raise Fault("ManagedObjectNotFound")
        return found

    def answer_page(self, found):
        self.number += 1
        rest = found[self.page:]
        if rest:
            self.pages[str(self.number)] = rest
        return x("returnval", (x("token", self.number) if rest else "") + "".join(found[:self.page]))

    # ---- methods
    def task(self, error=None):  # noqa: D102 - other signature than the base class on purpose
        self.number += 1
        moid = "task-%d" % self.number
        done = x("state", "error") + x("error", x("fault", "", error) + x("localizedMessage", "Fehler")) if error else x("state", "success")
        self.tasks[moid] = x("state", "running") + x("progress", 40) if self.slow else done
        return x("returnval", moid, type="Task")

    def call(self, method, moid, args):
        text = {el.tag: el.text or "" for el in args}
        if method == "RetrieveServiceContent":
            return x("returnval", x("rootFolder", "group-d1", type="Folder") + x("propertyCollector", "pc", type="PropertyCollector") + x("viewManager", "vm", type="ViewManager")
                     + x("about", x("fullName", "VMware vCenter Server 8.0.3") + x("apiType", "VirtualCenter") + x("instanceUuid", "abc-1")) + x("sessionManager", "sm", type="SessionManager"))
        if method == "Login":
            self.logins += 1
            if (text["userName"], text["password"]) != (self.USER, self.PASSWORD):
                raise Fault("InvalidLogin")
            self.session = "s%d" % self.logins
            return ""
        if method == "CreateContainerView":
            return x("returnval", "view-1", type="ContainerView")
        if method == "RetrievePropertiesEx":
            specs = args.findall("specSet/propSet")
            target = args.find("specSet/objectSet/obj")
            return self.answer_page(self.rows({s.findtext("type"): [p.text for p in s.findall("pathSet")] for s in specs}, None if target.get("type") == "ContainerView" else target.text))
        if method == "ContinueRetrievePropertiesEx":
            return self.answer_page(self.pages.pop(text["token"]))
        if method in ("DestroyView", "Logout"):
            return ""
        self.calls.append((method, moid, text))
        if self.readonly:
            raise Fault("RestrictedVersion")
        return self.change(method, moid, args, text)

    def change(self, method, moid, args, text):
        vm = self.vms.get(moid)
        if method in ("EnterMaintenanceMode_Task", "ExitMaintenanceMode_Task"):
            self.maintenance = method.startswith("Enter")
        elif method in ("PowerOnVM_Task", "PowerOffVM_Task"):
            wanted = "poweredOn" if "On" in method else "poweredOff"
            if vm["state"] == wanted:
                return self.task("InvalidPowerState")
            vm["state"] = wanted
        elif method == "ShutdownGuest":
            if not vm["ip"]:
                raise Fault("ToolsUnavailable")
            vm["state"] = "poweredOff"
            return ""
        elif method == "ReconfigVM_Task":
            spec = {el.tag: el.text or "" for el in args.find("spec")}
            assert list(spec) == [k for k in SPEC_ORDER if k in spec], "order of the elements"
            if spec.get("changeVersion", str(vm["version"])) != str(vm["version"]):
                raise Fault("ConcurrentAccess")
            vm.update(name=spec.get("name", vm["name"]), notes=spec.get("annotation", vm["notes"]), cpus=int(spec.get("numCPUs", vm["cpus"])), memory=int(spec.get("memoryMB", vm["memory"])), version=vm["version"] + 1)
        elif method == "CreateSnapshot_Task":
            self.number += 1
            vm["snapshots"].append({"id": "snap-%d" % self.number, "name": text["name"], "parent": vm["snapshots"][-1]["id"] if vm["snapshots"] else None})
        elif method == "RemoveSnapshot_Task":
            for owner in self.vms.values():
                owner["snapshots"] = [s for s in owner["snapshots"] if s["id"] != moid and (text["removeChildren"] == "false" or s["parent"] != moid)]
        elif method != "RevertToSnapshot_Task":
            raise Fault("NotSupported")
        return self.task()


class Handler(fakepve.Handler):
    def handle_any(self):
        raw = self.rfile.read(int(self.headers.get("Content-Length") or 0)).decode()
        if self.path == "/sdk/vimServiceVersions.xml":
            return self.send(200, b"<namespaces><namespace><name>urn:vim25</name><version>8.0.3.0</version></namespace></namespaces>", "text/xml")
        root = ET.fromstring(raw)
        for el in root.iter():
            el.tag = re.sub("^{.*}", "", el.tag)
        call = root.find("Body")[0]
        moid = call.find("_this").text
        if "8.0.3.0" not in self.headers["SOAPAction"]:
            return self.fault("Unsupported")
        open_ = call.tag in ("RetrieveServiceContent", "Login")
        if not open_ and self.headers.get("Cookie") != 'vmware_soap_session="%s"' % self.host.session:
            return self.fault("NotAuthenticated")
        call.remove(call.find("_this"))
        try:
            body = self.host.call(call.tag, moid, call)
        except Fault as exc:
            return self.fault(str(exc))
        return self.answer(200, x(call.tag + "Response", body, xmlns="urn:vim25"), 'vmware_soap_session="%s"; Path=/; HttpOnly' % self.host.session if call.tag == "Login" else None)

    def fault(self, kind):
        self.answer(500, "<soapenv:Fault><faultcode>ServerFaultCode</faultcode><faultstring>%s!</faultstring><detail>%s</detail></soapenv:Fault>" % (kind, x(kind + "Fault", "", kind, xmlns="urn:vim25")))

    def answer(self, status, body, cookie=None):
        data = ('<?xml version="1.0" encoding="UTF-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" '
                'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><soapenv:Body>%s</soapenv:Body></soapenv:Envelope>' % body).encode()
        self.send_response(status)
        self.send_header("Content-Length", str(len(data)))
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        self.wfile.write(data)

    do_GET = do_POST = handle_any

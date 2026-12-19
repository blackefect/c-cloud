"""Tenants ("Mandanten") across all connections of the appliance.

A tenant consists of
  SSO groups  <id>-admins, <id>-members, <id>-viewers      (appliance directory)
  SSO ACLs    /pool/<id>                      CloudTenant / CloudTenantViewer
              /c/<cid>/sdn/zones/localnetwork/<bridge>[/<vlan>]   PVESDNUser (admins, members)
  pool <id>   on every connection in scope, with the shared storages and SDN VNets
The synchronisation mirrors groups and ACLs to the hosts, so Proxmox VE enforces the isolation.
Limits (instances, vCPU, memory, disk) and the VMID range are enforced by the API gateway.
"""

import json
import logging
import os
import re
import threading
import time
import urllib.parse

from common import ApiError, JsonFile, now
from pve import PveError

log = logging.getLogger("pve-cloud")
q = lambda s: urllib.parse.quote(str(s), safe="")  # noqa: E731

GiB = 1024 ** 3
MiB = 1024 ** 2
UNITS = {"": 1, "K": 1024, "M": MiB, "G": GiB, "T": 1024 ** 4}
DIMS = ("cpu", "memory", "disk")
ZERO = {"cpu": 0, "memory": 0, "disk": 0}

ROLE_ORDER = ("admin", "member", "viewer")
GROUP_SUFFIX = {"admin": "-admins", "member": "-members", "viewer": "-viewers"}
ROLE_LABEL = {"admin": "Administratoren", "member": "Benutzer", "viewer": "Lesezugriff"}
IMAGE_ROLE = "CloudImageUser"
POOL_ROLE = {"admin": "CloudTenant", "member": "CloudTenant", "viewer": "CloudTenantViewer"}
BRIDGE_ROLE = "PVESDNUser"
MANAGED_ROLES = {"CloudTenant", "CloudTenantViewer", "CloudImageUser", BRIDGE_ROLE}

ID_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$")
CID = r"[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?"
STORAGE_RE = re.compile(r"^(" + CID + r")/([a-z][a-z0-9\-_.]*[a-z0-9])$")
BRIDGE_RE = re.compile(r"^(" + CID + r")/([A-Za-z0-9][A-Za-z0-9_.\-]{0,14})(?:/([1-9][0-9]{0,3}))?$")
VNET_RE = re.compile(r"^(" + CID + r")/([a-z][a-z0-9]{0,7})/([a-z][a-z0-9]{0,7})$")

API_RE = re.compile(r"^/api2/[a-z]+(/.*)$")
CREATE_RE = re.compile(r"^/nodes/([^/]+)/(qemu|lxc)/?$")
GUEST_OP_RE = re.compile(r"^/nodes/([^/]+)/(qemu|lxc)/(\d+)/(clone|config|resize)/?$")
QEMU_DISK_RE = re.compile(r"^(?:(?:ide|sata|scsi|virtio)\d+|efidisk0|tpmstate0)$")
LXC_DISK_RE = re.compile(r"^(?:rootfs|mp\d+)$")
RESIZE_RE = re.compile(r"^(\+?)(\d+(?:\.\d+)?)([KMGT]?)$", re.I)


class QuotaError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# --------------------------------------------------------------------------
# Parsing helpers
# --------------------------------------------------------------------------
def _int(value, default):
    try:
        return int(float(str(value).strip()))
    except (TypeError, ValueError):
        return default


def truthy(value):
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def parse_size(text):
    m = re.match(r"^(\d+(?:\.\d+)?)([KMGT]?)$", str(text or "").strip(), re.I)
    if not m:
        return None
    return float(m.group(1)) * UNITS[m.group(2).upper()]


def prop_split(value, default_key):
    out = {}
    for part in str(value or "").split(","):
        part = part.strip()
        if not part:
            continue
        key, sep, val = part.partition("=")
        if sep and re.match(r"^[a-z][a-z0-9_\-]*$", key):
            out[key] = val
        elif default_key not in out:
            out[default_key] = part
    return out


def disk_bytes(value, default_key):
    p = prop_split(value, default_key)
    vol = p.get(default_key, "")
    if p.get("media") == "cdrom" or vol in ("", "none", "cdrom") or "cloudinit" in vol:
        return 0
    if "size" in p:
        return parse_size(p["size"]) or 0
    m = re.match(r"^[^:/\s]+:(\d+(?:\.\d+)?)$", vol)  # new allocation 'STORAGE:SIZE_IN_GiB'
    return float(m.group(1)) * GiB if m else 0


def relevant_key(key, gtype):
    if gtype == "qemu":
        return key in ("cores", "sockets", "memory") or QEMU_DISK_RE.match(key) is not None
    return key in ("cores", "memory") or LXC_DISK_RE.match(key) is not None


def guest_resources(gtype, conf, host_cpus):
    if gtype == "qemu":
        cpu = max(1, _int(conf.get("cores"), 1)) * max(1, _int(conf.get("sockets"), 1))
        mem = _int(prop_split(conf.get("memory"), "current").get("current"), 512) if conf.get("memory") else 512
        disk = sum(disk_bytes(v, "file") for k, v in conf.items() if QEMU_DISK_RE.match(k))
    else:
        cpu = max(1, _int(conf.get("cores"), host_cpus)) if conf.get("cores") else host_cpus
        mem = _int(conf.get("memory"), 512)
        disk = sum(disk_bytes(v, "volume") for k, v in conf.items() if LXC_DISK_RE.match(k))
    return {"cpu": cpu, "memory": mem * MiB, "disk": disk}


def parse_guest_conf(text):
    """(main, pending) of a guest config text; snapshot sections are ignored."""
    main, pending = {}, {}
    cur = main
    for raw in (text or "").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("["):
            cur = pending if line == "[PENDING]" else None
            continue
        if cur is None:
            continue
        key, sep, val = line.partition(":")
        if sep:
            cur[key.strip()] = val.strip()
    return main, pending


def parse_pending(entries):
    """(main, pending) from GET /nodes/<n>/<type>/<id>/pending."""
    main, pending = {}, {}
    for e in entries or []:
        key = e.get("key")
        if not key:
            continue
        if "value" in e:
            main[key] = str(e["value"])
        if "pending" in e:
            pending[key] = str(e["pending"])
    return main, pending


def parse_params(query, body, ctype):
    params = {}

    def put(key, val):
        if key in params:
            raise QuotaError(400, "Parameter „%s“ ist mehrfach angegeben" % key)
        params[key] = val

    for key, val in urllib.parse.parse_qsl(query or "", keep_blank_values=True):
        put(key, val)
    if body:
        ctype = (ctype or "").lower()
        if "multipart" in ctype:
            raise QuotaError(415, "Nicht unterstütztes Anfrageformat")
        text = body.decode("utf-8", "replace")
        if "json" in ctype:
            try:
                data = json.loads(text or "{}")
            except ValueError:
                raise QuotaError(400, "Ungültiger JSON-Inhalt") from None
            if not isinstance(data, dict):
                raise QuotaError(400, "Ungültiger JSON-Inhalt")
            for key, val in data.items():
                put(key, "1" if val is True else "0" if val is False else str(val))
        else:
            for key, val in urllib.parse.parse_qsl(text, keep_blank_values=True):
                put(key, val)
    return params


def add_param(body, ctype, key, value):
    if "json" in (ctype or "").lower():
        data = json.loads((body or b"{}").decode("utf-8") or "{}")
        data[key] = value
        return json.dumps(data).encode("utf-8")
    text = (body or b"").decode("utf-8")
    return (text + ("&" if text else "") + urllib.parse.urlencode({key: value})).encode("utf-8")


def apply_config(conf, params, gtype):
    keys = [k for k in params if relevant_key(k, gtype)]
    deletes = [k for k in re.split(r"[,;\s]+", params.get("delete", "")) if k]
    if not keys and not any(relevant_key(k, gtype) for k in deletes):
        return None
    for key in keys:
        conf[key] = params[key]
    for key in deletes:
        conf.pop(key, None)
    return conf


def apply_resize(conf, params, gtype):
    disk = params.get("disk", "")
    m = RESIZE_RE.match(params.get("size", ""))  # no strip: Proxmox VE rejects padded values
    if disk not in conf or not m:
        return None
    amount = float(m.group(2)) * UNITS[m.group(3).upper()]
    defkey = "file" if gtype == "qemu" else "volume"
    cur = disk_bytes(conf[disk], defkey)
    new = cur + amount if m.group(1) else amount
    conf[disk] = "%s,size=%d" % (prop_split(conf[disk], defkey).get(defkey, ""), int(new))
    return conf


def group_id(tid, role):
    return tid + GROUP_SUFFIX[role]


def fmt_gib(nbytes):
    val = nbytes / GiB
    return ("%d" % val if abs(val - round(val)) < 0.01 else ("%.1f" % val).replace(".", ",")) + " GiB"


def expected_acls(spec):
    """SSO ACL entries of a tenant: {(path, ugid, role): propagate}."""
    tid = spec["id"]
    want = {}
    for role in ROLE_ORDER:
        want[("/pool/" + tid, "group:" + group_id(tid, role), POOL_ROLE[role])] = True
    for entry in spec.get("bridges", []):
        m = BRIDGE_RE.match(entry)
        cid, bridge, vlan = m.group(1), m.group(2), m.group(3)
        path = "/c/%s/sdn/zones/localnetwork/%s%s" % (cid, bridge, "/" + vlan if vlan else "")
        for role in ("admin", "member"):
            # no propagation: VLAN tags on the bridge need their own entry
            want[(path, "group:" + group_id(tid, role), BRIDGE_ROLE)] = False
    for entry in spec.get("images", []):
        m = STORAGE_RE.match(entry)
        path = "/c/%s/storage/%s" % (m.group(1), m.group(2))
        if entry in spec.get("storages", []):
            continue  # CloudTenant on the pool already includes Datastore.Audit there
        for role in ("admin", "member"):
            # read-only: templates, ISO images and cloud images for new instances
            want[(path, "group:" + group_id(tid, role), IMAGE_ROLE)] = True
    return want


def spec_connections(spec, all_cids):
    scope = spec.get("connections") or []
    return [c for c in all_cids if not scope or c in scope]


DISK_CONTENT = {"images", "rootdir"}          # new disks of VMs / containers
IMAGE_CONTENT = {"iso", "vztmpl", "import"}   # read-only templates and images


def storage_warnings(spec, storages, names, all_cids):
    """Configuration problems of a tenant's storages (German messages).

    storages: storage entries of /cluster/resources with "connection"; names: cid -> name.
    Disks of new instances need a storage with content images/rootdir among spec["storages"]:
    the "images" storages are read-only (Datastore.Audit), Proxmox VE refuses disks there.
    """
    content = {}
    for st in storages:
        key = "%s/%s" % (st.get("connection"), st.get("storage"))
        content.setdefault(key, set()).update(c for c in str(st.get("content") or "").split(",") if c)
    has_disks = lambda entries: any(content.get(e, set()) & DISK_CONTENT for e in entries)  # noqa: E731
    out = []
    known = [c for c in spec_connections(spec, all_cids) if any(k.startswith(c + "/") for k in content)]
    if spec.get("connections"):
        for cid in known:
            if not has_disks(e for e in spec.get("storages", []) if e.startswith(cid + "/")):
                out.append("Kein Speicher für Disks auf „%s“ – Benutzer des Mandanten können dort keine Instanzen "
                           "erstellen" % names.get(cid, cid))
    elif known and not has_disks(spec.get("storages", [])):
        out.append("Kein Speicher für Disks – Benutzer des Mandanten können keine Instanzen erstellen")
    for entry in spec.get("images", []):
        cont = content.get(entry)
        if cont and cont & DISK_CONTENT and not cont & IMAGE_CONTENT and entry not in spec.get("storages", []):
            out.append("„%s“ enthält keine Vorlagen oder ISO-Images, nur Disks – für Instanzen unter „Speicher für "
                       "Disks und Backups“ eintragen" % entry.split("/", 1)[1])
    return out


# --------------------------------------------------------------------------
# Tenant metadata
# --------------------------------------------------------------------------
class TenantStore:
    def __init__(self, state_dir):
        self.file = JsonFile(os.path.join(state_dir, "tenants.json"), {"version": 2, "tenants": {}})
        self.lock = self.file.lock

    def all(self):
        return self.file.load()["tenants"]

    def get(self, tid):
        return self.all().get(tid)

    def put(self, spec):
        with self.file.lock:
            data = self.file.load()
            data["tenants"][spec["id"]] = spec
            self.file.save(data)

    def delete(self, tid):
        with self.file.lock:
            data = self.file.load()
            data["tenants"].pop(tid, None)
            self.file.save(data)


def _limit(value, label):
    if value in (None, "", 0, "0"):
        return 0
    try:
        num = int(value)
    except (TypeError, ValueError):
        raise ValueError("%s: ganze Zahl erwartet" % label) from None
    if num < 0 or num > 10_000_000:
        raise ValueError("%s: ungültiger Wert" % label)
    return num


def normalize_spec(data, tid=None, others=None, existing=None, known_cids=()):
    """Validates tenant data from the client. Raises ValueError with a German message."""
    if not isinstance(data, dict):
        raise ValueError("Ungültige Daten")
    tid = tid or str(data.get("id", "")).strip()
    if not ID_RE.match(tid):
        raise ValueError("Ungültige Mandanten-ID: 1–32 Zeichen, Kleinbuchstaben, Ziffern und Bindestrich")
    name = re.sub(r"\s+", " ", str(data.get("name", ""))).strip()
    if not 1 <= len(name) <= 64 or re.search(r"[\x00-\x1f:]", name):
        raise ValueError("Name: 1–64 Zeichen, ohne Doppelpunkt")
    description = re.sub(r"[\x00-\x09\x0b-\x1f]", "", str(data.get("description") or "")).strip()[:500]
    contact = re.sub(r"[\x00-\x1f]", "", str(data.get("contact") or "")).strip()[:200]
    lim_in = data.get("limits") if isinstance(data.get("limits"), dict) else {}
    limits = {
        "instances": _limit(lim_in.get("instances"), "Instanzen"),
        "cpu": _limit(lim_in.get("cpu"), "vCPU"),
        "memory": _limit(lim_in.get("memory"), "Arbeitsspeicher"),
        "disk": _limit(lim_in.get("disk"), "Disk"),
    }
    vmid_range = None
    raw_range = data.get("vmid_range")
    if raw_range:
        try:
            low, high = int(raw_range[0]), int(raw_range[1])
        except (TypeError, ValueError, IndexError, KeyError):
            raise ValueError("VM-ID-Bereich: zwei Zahlen erwartet") from None
        if not 100 <= low <= high <= 999_999_999:
            raise ValueError("VM-ID-Bereich: 100 ≤ von ≤ bis ≤ 999999999")
        for other in (others or {}).values():
            orng = other.get("vmid_range")
            if other.get("id") != tid and orng and low <= orng[1] and orng[0] <= high:
                raise ValueError("VM-ID-Bereich überschneidet sich mit Mandant „%s“ (%d–%d)" % (other.get("name"), orng[0], orng[1]))
        vmid_range = [low, high]

    def str_list(key, regex, label):
        vals = data.get(key) or []
        if not isinstance(vals, list):
            raise ValueError("%s: Liste erwartet" % label)
        out = set()
        for val in vals:
            val = str(val).strip()
            m = regex.match(val)
            if not m:
                raise ValueError("%s: ungültiger Eintrag „%s“" % (label, val[:40]))
            if known_cids and m.group(1) not in known_cids:
                raise ValueError("%s: unbekannte Verbindung „%s“" % (label, m.group(1)))
            out.add(val)
        return sorted(out)

    conns = data.get("connections") or []
    if not isinstance(conns, list) or any(c not in known_cids for c in conns):
        raise ValueError("Verbindungen: unbekannter Eintrag")
    return {
        "id": tid,
        "name": name,
        "description": description,
        "contact": contact,
        "limits": limits,
        "vmid_range": vmid_range,
        "connections": sorted(set(conns)),
        "storages": str_list("storages", STORAGE_RE, "Speicher"),
        "images": str_list("images", STORAGE_RE, "Vorlagen-/ISO-Speicher"),
        "bridges": str_list("bridges", BRIDGE_RE, "Bridges"),
        "vnets": str_list("vnets", VNET_RE, "VNets"),
        "created": (existing or {}).get("created") or now(),
    }


# --------------------------------------------------------------------------
# Provisioning (SSO objects + pools on the connections, as the service account)
# --------------------------------------------------------------------------
class Provisioner:
    def __init__(self, sso, inventory):
        self.sso = sso
        self.inv = inventory
        self.log = []

    def apply(self, spec):
        tid = spec["id"]
        conns = self.inv.connections()
        errors = []
        # pools first: the ACL sync needs them
        for cid in spec_connections(spec, sorted(conns)):
            try:
                self._pool(conns[cid], cid, spec)
            except PveError as exc:
                errors.append("%s: %s" % (conns[cid].name, exc.message))
        # SSO groups and permissions
        with self.sso.file.lock:
            data = self.sso.data()
            for role in ROLE_ORDER:
                gid = group_id(tid, role)
                comment = "Mandant %s – %s" % (spec["name"], ROLE_LABEL[role])
                if gid not in data["groups"]:
                    data["groups"][gid] = {"comment": comment, "tenant": tid, "created": now()}
                    self.log.append("Gruppe %s angelegt" % gid)
                else:
                    data["groups"][gid].update({"comment": comment, "tenant": tid})
            tgroups = {"group:" + group_id(tid, r) for r in ROLE_ORDER}
            want = expected_acls(spec)
            before = len(data["acl"])
            data["acl"] = [e for e in data["acl"] if not (e["ugid"] in tgroups and e["role"] in MANAGED_ROLES
                                                         and (e["path"], e["ugid"], e["role"]) not in want)]
            removed = before - len(data["acl"])
            have = {(e["path"], e["ugid"], e["role"]): e for e in data["acl"]}
            added = 0
            for (path, ugid, role), prop in sorted(want.items()):
                cur = have.get((path, ugid, role))
                if cur is None:
                    data["acl"].append({"path": path, "ugid": ugid, "role": role, "propagate": prop})
                    added += 1
                elif cur.get("propagate", True) != prop:
                    cur["propagate"] = prop
            data["acl"].sort(key=lambda e: (e["path"], e["ugid"], e["role"]))
            if added:
                self.log.append("%d Berechtigung(en) gesetzt" % added)
            if removed:
                self.log.append("%d Berechtigung(en) entfernt" % removed)
            self.sso.commit(data, "tenant")
        if errors:
            raise PveError(502, "; ".join(errors))

    def _pool(self, conn, cid, spec):
        tid = spec["id"]
        call = conn.call
        pools = {p.get("poolid"): p for p in call("GET", "/pools") or []}
        comment = "Mandant: %s" % spec["name"]
        if tid not in pools:
            call("POST", "/pools", {"poolid": tid, "comment": comment})
            self.log.append("%s: Pool %s angelegt" % (conn.name, tid))
        elif (pools[tid].get("comment") or "") != comment:
            call("PUT", "/pools", {"poolid": tid, "comment": comment})
        info = (call("GET", "/pools", {"poolid": tid}) or [{}])[0]
        members = info.get("members") or []
        have_st = {m.get("storage") for m in members if m.get("type") == "storage"}
        have_net = {m.get("network") for m in members if m.get("type") == "network"}
        want_st = {STORAGE_RE.match(s).group(2) for s in spec["storages"] if s.startswith(cid + "/")}
        want_net = {"vnet/%s/%s" % VNET_RE.match(v).group(2, 3) for v in spec["vnets"] if v.startswith(cid + "/")}
        for have, want, key, label in ((have_st, want_st, "storage", "Speicher"),
                                       (have_net, want_net, "network", "Netzwerke")):
            if want - have:
                call("PUT", "/pools", {"poolid": tid, key: ",".join(sorted(want - have))})
                self.log.append("%s: %s zugeordnet: %s" % (conn.name, label, ", ".join(sorted(want - have))))
            if have - want:
                call("PUT", "/pools", {"poolid": tid, key: ",".join(sorted(have - want)), "delete": 1})
                self.log.append("%s: %s entfernt: %s" % (conn.name, label, ", ".join(sorted(have - want))))

    def remove(self, spec, delete_users=False):
        tid = spec["id"]
        guests = [g for g in self.inv.guests() if g.get("pool") == tid or str(g.get("pool", "")).startswith(tid + "/")]
        if guests:
            raise ApiError(409, "Der Mandant hat noch %d Instanz(en). Löschen oder verschieben Sie diese zuerst." % len(guests))
        conns = self.inv.connections()
        for cid, conn in sorted(conns.items()):
            try:
                pools = {p.get("poolid") for p in conn.call("GET", "/pools") or []}
                sub = sorted(p for p in pools if p and p.startswith(tid + "/"))
                if sub:
                    raise ApiError(409, "%s: Der Mandant hat noch Unterprojekte: %s" % (conn.name, ", ".join(sub)))
                if tid in pools:
                    info = (conn.call("GET", "/pools", {"poolid": tid}) or [{}])[0]
                    members = info.get("members") or []
                    if any(m.get("type") in ("qemu", "lxc") for m in members):
                        raise ApiError(409, "%s: Der Pool %s enthält noch Instanzen" % (conn.name, tid))
                    st = sorted({m.get("storage") for m in members if m.get("type") == "storage"})
                    net = sorted({m.get("network") for m in members if m.get("type") == "network"})
                    if st:
                        conn.call("PUT", "/pools", {"poolid": tid, "storage": ",".join(st), "delete": 1})
                    if net:
                        conn.call("PUT", "/pools", {"poolid": tid, "network": ",".join(net), "delete": 1})
                    conn.call("DELETE", "/pools", {"poolid": tid})
                    self.log.append("%s: Pool %s gelöscht" % (conn.name, tid))
            except PveError as exc:
                raise ApiError(502, "%s: %s" % (conn.name, exc.message)) from exc
        tgroups = {group_id(tid, r) for r in ROLE_ORDER}
        with self.sso.file.lock:
            data = self.sso.data()
            if delete_users:
                for name, u in list(data["users"].items()):
                    ug = set(u.get("groups", []))
                    if ug & tgroups and ug <= tgroups:
                        del data["users"][name]
                        data["acl"] = [e for e in data["acl"] if e["ugid"] != "user:" + name]
                        self.log.append("Benutzer %s gelöscht" % name)
            for gid in sorted(tgroups):
                if gid in data["groups"]:
                    self.sso.delete_group(gid, data=data, commit=False)
                    self.log.append("Gruppe %s gelöscht" % gid)
            self.sso.commit(data, "tenant")


# --------------------------------------------------------------------------
# Snapshot (inventory cache + guest configs via the service account)
# --------------------------------------------------------------------------
class Snapshot:
    def __init__(self, tenants, inventory, sso_data, configs):
        self.tenants = tenants
        self.inv = inventory
        self.sso = sso_data
        self.configs = configs  # ConfigCache
        self.guests = {}
        for g in inventory.guests():
            try:
                self.guests[int(g["vmid"])] = g
            except (KeyError, ValueError):
                continue
        self.vmlist = set(self.guests)

    def tenant_of_pool(self, pool):
        if not pool:
            return None
        for tid in self.tenants:
            if pool == tid or pool.startswith(tid + "/"):
                return tid
        return None

    def tenant_of_vmid(self, vmid):
        g = self.guests.get(vmid)
        return self.tenant_of_pool(g.get("pool")) if g else None

    def tenant_vmids(self, tid):
        return {v for v, g in self.guests.items() if self.tenant_of_pool(g.get("pool")) == tid}

    def memberships(self, user):
        groups = set((self.sso["users"].get(user) or {}).get("groups", []))
        out = []
        for tid in sorted(self.tenants):
            for role in ROLE_ORDER:
                if group_id(tid, role) in groups:
                    out.append((tid, role))
                    break
        return out

    def members(self, tid):
        out = []
        for role in ROLE_ORDER:
            gid = group_id(tid, role)
            for name in sorted(n for n, u in self.sso["users"].items() if gid in u.get("groups", [])):
                out.append({"userid": name, "role": role})
        return out

    def host_cpus(self, vmid):
        g = self.guests.get(vmid) or {}
        return int(self.inv.node_info(g.get("node")).get("cpus") or 1)

    def guest(self, vmid, fresh=False):
        """(type, main config, pending config) or None."""
        g = self.guests.get(vmid)
        if not g:
            return None
        return self.configs.get(g["connection"], g["node"], g["type"], vmid, fresh=fresh)


class ConfigCache:
    TTL = 15

    def __init__(self, inventory):
        self.inv = inventory
        self.lock = threading.Lock()
        self.cache = {}

    def get(self, cid, node, gtype, vmid, fresh=False):
        key = (cid, vmid)
        t = time.monotonic()
        with self.lock:
            hit = self.cache.get(key)
            if hit and not fresh and t - hit[0] < self.TTL and hit[1][0] == gtype:
                return hit[1]
        try:
            conn = self.inv.connection(cid)
            entries = conn.call("GET", "/nodes/%s/%s/%d/pending" % (q(node), gtype, vmid), node=node, timeout=20)
        except (PveError, ApiError):
            return None
        main, pending = parse_pending(entries)
        val = (gtype, main, pending)
        with self.lock:
            if len(self.cache) > 5000:
                self.cache.clear()
            self.cache[key] = (t, val)
        return val


def max_resources(gtype, main, pending, host_cpus):
    res = guest_resources(gtype, main, host_cpus)
    if pending:
        merged = dict(main)
        merged.update(pending)
        res2 = guest_resources(gtype, merged, host_cpus)
        res = {d: max(res[d], res2[d]) for d in DIMS}
    return res


# --------------------------------------------------------------------------
# Quota enforcement
# --------------------------------------------------------------------------
class Gate:
    def __init__(self, guard, tid, vmid, res, lock, body, dims=DIMS):
        self.guard = guard
        self.tid = tid
        self.vmid = vmid
        self.res = res
        self.dims = dims
        self.lock = lock
        self.body = body
        self.done = False

    def finish(self, ok):
        if self.done:
            return
        self.done = True
        try:
            if ok:
                self.guard.reserve(self.tid, self.vmid, self.res, self.dims)
        finally:
            self.lock.release()


class Guard:
    def __init__(self, store, inventory, sso):
        self.store = store
        self.inv = inventory
        self.sso = sso
        self.configs = ConfigCache(inventory)
        self.mutex = threading.Lock()
        self.locks = {}
        self.reservations = {}

    def snapshot(self, tenants=None):
        return Snapshot(self.store.all() if tenants is None else tenants, self.inv, self.sso.data(), self.configs)

    def reserve(self, tid, vmid, res, dims=DIMS):
        with self.mutex:
            self.reservations.setdefault(tid, {})[vmid] = {"res": dict(res), "dims": tuple(dims), "t": time.monotonic()}

    def _lock(self, tid):
        with self.mutex:
            return self.locks.setdefault(tid, threading.Lock())

    def usage(self, snap, tid, fresh=False):
        per, locked = {}, set()
        for vmid in snap.tenant_vmids(tid):
            guest = snap.guest(vmid, fresh=fresh)
            if guest is None:
                g = snap.guests.get(vmid) or {}
                # fall back to the cache values of /cluster/resources
                per[vmid] = {"cpu": int(g.get("maxcpu") or 0), "memory": int(g.get("maxmem") or 0),
                             "disk": int(g.get("maxdisk") or 0)}
                continue
            gtype, main, pending = guest
            per[vmid] = max_resources(gtype, main, pending, snap.host_cpus(vmid))
            if "lock" in main:
                locked.add(vmid)
        t = time.monotonic()
        with self.mutex:
            resv = self.reservations.get(tid, {})
            for vmid, entry in list(resv.items()):
                age = t - entry["t"]
                cur = per.get(vmid)
                if age > 7200 or (vmid not in snap.vmlist and age > 120):
                    del resv[vmid]
                    continue
                if cur is not None and vmid not in locked and all(cur[d] >= entry["res"][d] for d in entry["dims"]):
                    del resv[vmid]
                    continue
                base = cur or ZERO
                per[vmid] = {d: max(base[d], entry["res"][d]) for d in DIMS}
        total = {d: sum(p[d] for p in per.values()) for d in DIMS}
        total["instances"] = len(per)
        return total, per

    # -- request checks -----------------------------------------------------
    def check(self, user, cid, method, apipath, query, body, ctype, user_call):
        """None if the request is not subject to tenant limits, else a Gate. Raises QuotaError.

        user_call(method, path, params) calls the target connection with the user's token.
        """
        tenants = self.store.all()
        if not tenants:
            return None
        snap = self.snapshot(tenants)
        member_of = sorted({tid for tid, _role in snap.memberships(user)})
        if not member_of:
            return None
        params = parse_params(query, body, ctype)
        m = CREATE_RE.match(apipath)
        if m:
            if method != "POST":
                return None
            return self._create(snap, member_of, cid, m.group(1), m.group(2), params, body, ctype, user_call)
        m = GUEST_OP_RE.match(apipath)
        if not m:
            return None
        gtype, vmid, op = m.group(2), int(m.group(3)), m.group(4)
        if op == "clone" and method == "POST":
            return self._clone(snap, member_of, vmid, params, body, ctype)
        if op == "config" and method in ("POST", "PUT"):
            return self._change(snap, vmid, lambda conf: apply_config(conf, params, gtype))
        if op == "resize" and method == "PUT":
            return self._change(snap, vmid, lambda conf: apply_resize(conf, params, gtype))
        return None

    def _target(self, snap, member_of, params, body, ctype):
        pool = params.get("pool", "")
        if pool:
            return snap.tenant_of_pool(pool), None
        if len(member_of) > 1:
            raise QuotaError(400, "Bitte den Mandanten angeben (Parameter „pool“)")
        tid = member_of[0]
        return tid, add_param(body, ctype, "pool", tid)

    @staticmethod
    def _check_range(spec, vmid):
        rng = spec.get("vmid_range")
        if rng and not rng[0] <= vmid <= rng[1]:
            raise QuotaError(403, "Die ID %d liegt nicht im Bereich des Mandanten „%s“ (%d–%d)" % (vmid, spec["name"], rng[0], rng[1]))

    @staticmethod
    def _check_scope(spec, cid):
        scope = spec.get("connections") or []
        if scope and cid not in scope:
            raise QuotaError(403, "Der Mandant „%s“ darf auf dieser Verbindung keine Instanzen anlegen" % spec["name"])

    def _create(self, snap, member_of, cid, node, gtype, params, body, ctype, user_call):
        vmid = _int(params.get("vmid"), None)
        if vmid is None:
            return None
        archive = params.get("archive") if gtype == "qemu" else (params.get("ostemplate") if truthy(params.get("restore")) else None)
        exists = vmid in snap.vmlist
        if exists and not (archive and truthy(params.get("force"))):
            return None
        tid, new_body = self._target(snap, member_of, params, body, ctype)
        if tid is None:
            return None
        spec = snap.tenants[tid]
        self._check_scope(spec, cid)
        if not exists:
            self._check_range(spec, vmid)
        if archive:
            try:
                text = user_call("GET", "/nodes/%s/vzdump/extractconfig" % q(node), {"volume": archive})
            except PveError as exc:
                raise QuotaError(403, "Die Konfiguration des Backups konnte nicht gelesen werden: %s" % exc.message) from exc
            conf = parse_guest_conf(text if isinstance(text, str) else "")[0]
            if gtype == "lxc":
                conf.update({k: v for k, v in params.items() if relevant_key(k, gtype)})
        else:
            conf = {k: v for k, v in params.items() if relevant_key(k, gtype)}
        host_cpus = int(self.inv.node_info(node).get("cpus") or 1)
        res = guest_resources(gtype, conf, host_cpus)
        return self._gate(tid, vmid, res, not exists, new_body)

    def _clone(self, snap, member_of, vmid, params, body, ctype):
        src = snap.guest(vmid, fresh=True)
        newid = _int(params.get("newid"), None)
        if src is None or newid is None or newid in snap.vmlist:
            return None
        tid, new_body = self._target(snap, member_of, params, body, ctype)
        if tid is None:
            return None
        self._check_range(snap.tenants[tid], newid)
        gtype, main, _pending = src
        res = guest_resources(gtype, main, snap.host_cpus(vmid))
        return self._gate(tid, newid, res, True, new_body)

    def _change(self, snap, vmid, apply):
        tid = snap.tenant_of_vmid(vmid)
        guest = snap.guest(vmid, fresh=True)
        if tid is None or guest is None:
            return None
        gtype, main, pending = guest
        merged = dict(main)
        merged.update(pending)
        new_conf = apply(merged)
        if new_conf is None:
            return None
        cpus = snap.host_cpus(vmid)
        old = max_resources(gtype, main, pending, cpus)
        new = guest_resources(gtype, new_conf, cpus)
        if all(new[d] <= old[d] for d in DIMS):
            return None
        growth = {d: max(0, new[d] - old[d]) for d in DIMS}
        return self._gate(tid, vmid, None, False, None, growth=growth)

    def _gate(self, tid, vmid, res, new_instance, body, growth=None):
        lock = self._lock(tid)
        if not lock.acquire(timeout=30):
            raise QuotaError(503, "Der Mandant ist gerade beschäftigt – bitte erneut versuchen")
        try:
            snap = self.snapshot()
            spec = snap.tenants.get(tid)
            if spec is None:
                lock.release()
                return None
            res = self._enforce(snap, spec, vmid, res, new_instance, growth)
        except BaseException:
            lock.release()
            raise
        dims = DIMS if growth is None else tuple(d for d in DIMS if growth[d] > 0)
        return Gate(self, tid, vmid, res, lock, body, dims)

    def _enforce(self, snap, spec, vmid, res, new_instance, growth=None):
        lim = spec.get("limits") or {}
        total, per = self.usage(snap, spec["id"], fresh=True)
        old = per.get(vmid, ZERO)
        if growth is not None:
            res = {d: old[d] + growth[d] for d in DIMS}
        new = {d: total[d] - old[d] + res[d] for d in DIMS}
        count = total["instances"] + (1 if new_instance and vmid not in per else 0)
        problems = []
        if lim.get("instances") and count > lim["instances"] and count > total["instances"]:
            problems.append("Instanzen %d von max. %d" % (count, lim["instances"]))
        if lim.get("cpu") and new["cpu"] > lim["cpu"] and new["cpu"] > total["cpu"]:
            problems.append("vCPU %d von max. %d" % (new["cpu"], lim["cpu"]))
        if lim.get("memory") and new["memory"] > lim["memory"] * GiB and new["memory"] > total["memory"]:
            problems.append("Arbeitsspeicher %s von max. %d GiB" % (fmt_gib(new["memory"]), lim["memory"]))
        if lim.get("disk") and new["disk"] > lim["disk"] * GiB + MiB and new["disk"] > total["disk"]:
            problems.append("Disk %s von max. %d GiB" % (fmt_gib(new["disk"]), lim["disk"]))
        if problems:
            raise QuotaError(403, "Limit des Mandanten „%s“ überschritten: %s" % (spec["name"], ", ".join(problems)))
        return res

    # -- read model ------------------------------------------------------------
    def context(self, user, operator):
        tenants = self.store.all()
        snap = self.snapshot(tenants)
        membership = [{"tenant": tid, "role": role} for tid, role in snap.memberships(user)]
        role_of = {m["tenant"]: m["role"] for m in membership}
        visible = sorted(tenants) if operator else [m["tenant"] for m in membership]
        conns = self.inv.connections()
        cids = sorted(conns)
        names = {cid: conn.name for cid, conn in conns.items()}
        storages = self.inv.resources("storage") if operator else []
        out = []
        for tid in visible:
            spec = tenants[tid]
            total, _per = self.usage(snap, tid)
            entry = dict(spec)
            entry["usage"] = {"instances": total["instances"], "cpu": total["cpu"],
                              "memory": int(total["memory"]), "disk": int(total["disk"])}
            issues = []
            if operator:
                for role in ROLE_ORDER:
                    if group_id(tid, role) not in snap.sso["groups"]:
                        issues.append("Gruppe „%s“ fehlt" % group_id(tid, role))
                acl = {(e["path"], e["ugid"], e["role"]) for e in snap.sso["acl"]}
                missing = [k for k in expected_acls(spec) if k not in acl]
                if missing:
                    issues.append("%d Berechtigung(en) fehlen" % len(missing))
                for cid in spec_connections(spec, cids):
                    state = self.inv.sync_state.get(cid)
                    if state and not state.get("ok"):
                        issues.append("Synchronisation mit „%s“ fehlerhaft" % self.inv.connection(cid).name)
            entry["issues"] = issues
            entry["warnings"] = storage_warnings(spec, storages, names, cids) if operator else []
            if operator or role_of.get(tid) == "admin":
                entry["members"] = snap.members(tid)
            out.append(entry)
        return {"user": user, "operator": operator, "membership": membership, "tenants": out}

"""The appliance's own guest: detection, high availability, backup job ("VAMI")."""

import json
import logging
import os
import re
import socket
import time
import urllib.parse

from common import ApiError
from pve import PveError

log = logging.getLogger("pve-cloud")
q = lambda s: urllib.parse.quote(str(s), safe="")  # noqa: E731
MARKER = "PVE Cloud Appliance"
SHARED_TYPES = {"rbd", "cephfs", "nfs", "cifs", "glusterfs", "iscsi", "iscsidirect", "pbs", "zfs"}


def own_macs():
    out = set()
    try:
        for dev in os.listdir("/sys/class/net"):
            if dev == "lo":
                continue
            try:
                with open("/sys/class/net/%s/address" % dev) as fh:
                    mac = fh.read().strip().upper()
                if mac and mac != "00:00:00:00:00:00":
                    out.add(mac)
            except OSError:
                continue
    except OSError:
        pass
    return out


def uptime():
    try:
        with open("/proc/uptime") as fh:
            return int(float(fh.read().split()[0]))
    except (OSError, ValueError, IndexError):
        return None


def config_macs(conf):
    macs = set()
    for key, val in (conf or {}).items():
        if re.match(r"^net\d+$", key):
            for m in re.finditer(r"(?:hwaddr=|=)([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5})", str(val)):
                macs.add(m.group(1).upper())
    return macs


def disk_storages(gtype, conf):
    keys = r"^(?:rootfs|mp\d+)$" if gtype == "lxc" else r"^(?:(?:ide|sata|scsi|virtio)\d+|efidisk0|tpmstate0)$"
    out = set()
    for key, val in (conf or {}).items():
        if re.match(keys, key):
            vol = str(val).split(",")[0]
            if "media=cdrom" in str(val) or ":" not in vol:
                continue
            out.add(vol.split(":")[0])
    return out


class Appliance:
    def __init__(self, path, inventory, version):
        self.path = path
        self.inv = inventory
        self.version = version
        self._found = None
        self._found_at = 0.0

    def config(self):
        try:
            with open(self.path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            return data if isinstance(data, dict) else {}
        except (OSError, ValueError):
            return {}

    def locate(self):
        """The appliance's own guest in the inventory (by VMID from appliance.json, checked by MAC)."""
        if self._found and time.monotonic() - self._found_at < 60:
            return self._found
        cfg = self.config()
        macs = own_macs()
        guests = self.inv.guests()
        candidates = [g for g in guests if str(g.get("vmid")) == str(cfg.get("vmid"))] if cfg.get("vmid") else guests[:300]
        found = None
        for g in candidates:
            try:
                conf = self.inv.connection(g["connection"]).call(
                    "GET", "/nodes/%s/%s/%s/config" % (q(g["node"]), g["type"], g["vmid"]), node=g["node"], timeout=15)
            except (PveError, ApiError):
                continue
            if not macs or config_macs(conf) & macs:
                found = dict(g, config=conf, verified=bool(macs & config_macs(conf)))
                break
        self._found, self._found_at = found, time.monotonic()
        return found

    def info(self):
        cfg = self.config()
        me = self.locate()
        out = {
            "version": self.version, "hostname": socket.gethostname(), "uptime": uptime(),
            "deployed": cfg.get("deployed"), "deployed_on": cfg.get("node"), "macs": sorted(own_macs()),
            "guest": None, "ha": None, "backup": None,
        }
        if not me:
            return out
        cid, node, gtype, vmid = me["connection"], me["node"], me["type"], int(me["vmid"])
        conn = self.inv.connection(cid)
        out["guest"] = {
            "vmid": vmid, "type": gtype, "node": node, "connection": cid, "connection_name": conn.name,
            "status": me.get("status"), "name": me.get("name"), "maxmem": me.get("maxmem"), "mem": me.get("mem"),
            "maxcpu": me.get("maxcpu"), "cpu": me.get("cpu"), "maxdisk": me.get("maxdisk"), "disk": me.get("disk"),
            "verified": me.get("verified"),
        }
        out["ha"] = self.ha_state(conn, me)
        out["backup"] = self.backup_state(conn, vmid)
        return out

    # ------------------------------------------------------------------ HA
    def ha_state(self, conn, me):
        sid = "%s:%s" % ("ct" if me["type"] == "lxc" else "vm", me["vmid"])
        entry = self.inv.entry(me["connection"])
        status = entry.get("status") or []
        nodes = [s for s in status if s.get("type") == "node"]
        cluster = next((s for s in status if s.get("type") == "cluster"), None)
        state = {"sid": sid, "cluster": (cluster or {}).get("name"), "nodes": len(nodes),
                 "quorate": bool((cluster or {}).get("quorate")), "enabled": False, "possible": False,
                 "reasons": [], "storages": [], "replication": []}
        if not cluster or len(nodes) < 2:
            state["reasons"].append("Die Appliance läuft auf einem Einzelhost. Hochverfügbarkeit braucht einen "
                                    "Proxmox-VE-Cluster mit mindestens zwei Knoten (besser drei).")
            return state
        try:
            res = conn.call("GET", "/cluster/ha/resources") or []
            cur = next((r for r in res if r.get("sid") == sid), None)
            state["enabled"] = cur is not None
            state["resource"] = cur
        except PveError as exc:
            state["reasons"].append("HA-Status nicht lesbar: %s" % exc.message)
        storages = disk_storages(me["type"], me.get("config"))
        try:
            cfgs = {s["storage"]: s for s in conn.call("GET", "/storage") or []}
        except PveError:
            cfgs = {}
        local_zfs = []
        for sid_ in sorted(storages):
            s = cfgs.get(sid_, {})
            shared = bool(s.get("shared")) or s.get("type") in SHARED_TYPES - {"zfs"}
            state["storages"].append({"storage": sid_, "type": s.get("type"), "shared": shared})
            if not shared:
                if s.get("type") == "zfspool":
                    local_zfs.append(sid_)
                else:
                    state["reasons"].append("Speicher „%s“ (%s) ist lokal und nicht replizierbar. Verschieben Sie die "
                                            "Disks der Appliance auf gemeinsamen Speicher oder ZFS." % (sid_, s.get("type") or "?"))
        if local_zfs:
            try:
                jobs = [j for j in conn.call("GET", "/cluster/replication") or [] if str(j.get("guest")) == str(me["vmid"])]
            except PveError:
                jobs = []
            state["replication"] = [{"id": j.get("id"), "target": j.get("target"), "schedule": j.get("schedule")} for j in jobs]
            state["needs_replication"] = True
        if not state["quorate"]:
            state["reasons"].append("Der Cluster hat kein Quorum.")
        state["possible"] = not state["reasons"]
        return state

    def enable_ha(self):
        me = self.locate()
        if not me:
            raise ApiError(404, "Der eigene Gast der Appliance wurde im Inventar nicht gefunden")
        conn = self.inv.connection(me["connection"])
        state = self.ha_state(conn, me)
        if not state["possible"]:
            raise ApiError(409, " ".join(state["reasons"]))
        done = []
        if state.get("needs_replication"):
            have = {j["target"] for j in state["replication"]}
            for n in (s for s in self.inv.entry(me["connection"]).get("status") or [] if s.get("type") == "node"):
                if n["name"] == me["node"] or n["name"] in have:
                    continue
                jid = "%s-%d" % (me["vmid"], len(have) + len(done))
                conn.call("POST", "/cluster/replication", {"id": jid, "target": n["name"], "type": "local",
                                                           "schedule": "*/5", "comment": MARKER})
                done.append("Replikation nach %s eingerichtet" % n["name"])
        if not state["enabled"]:
            conn.call("POST", "/cluster/ha/resources", {"sid": state["sid"], "state": "started", "max_restart": 2,
                                                        "max_relocate": 2, "comment": MARKER})
            done.append("HA-Ressource %s angelegt" % state["sid"])
        self._found = None
        return done

    def disable_ha(self):
        me = self.locate()
        if not me:
            raise ApiError(404, "Der eigene Gast der Appliance wurde im Inventar nicht gefunden")
        conn = self.inv.connection(me["connection"])
        sid = "%s:%s" % ("ct" if me["type"] == "lxc" else "vm", me["vmid"])
        conn.call("DELETE", "/cluster/ha/resources/" + q(sid))
        return ["HA-Ressource %s entfernt" % sid]

    # -------------------------------------------------------------- backup
    @staticmethod
    def backup_state(conn, vmid):
        try:
            jobs = conn.call("GET", "/cluster/backup") or []
        except PveError as exc:
            return {"error": exc.message, "jobs": []}
        mine = []
        for j in jobs:
            ids = {x.strip() for x in str(j.get("vmid") or "").split(",") if x.strip()}
            if str(vmid) in ids or j.get("all"):
                mine.append({"id": j.get("id"), "schedule": j.get("schedule"), "storage": j.get("storage"),
                             "enabled": j.get("enabled", 1), "all": bool(j.get("all")), "comment": j.get("comment")})
        return {"jobs": mine}

    def create_backup_job(self, storage, schedule="02:30", keep=7):
        me = self.locate()
        if not me:
            raise ApiError(404, "Der eigene Gast der Appliance wurde im Inventar nicht gefunden")
        if not re.fullmatch(r"[a-z][a-z0-9\-_.]*[a-z0-9]", storage or ""):
            raise ApiError(400, "Ungültiger Speicher")
        conn = self.inv.connection(me["connection"])
        conn.call("POST", "/cluster/backup", {
            "vmid": me["vmid"], "storage": storage, "schedule": schedule, "mode": "snapshot", "compress": "zstd",
            "enabled": 1, "comment": MARKER, "prune-backups": "keep-last=%d" % int(keep), "notes-template": MARKER,
        })
        return ["Täglicher Backup-Job (%s, %s) angelegt" % (storage, schedule)]

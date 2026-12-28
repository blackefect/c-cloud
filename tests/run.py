"""Tests of the appliance backend: python3 -I tests/run.py"""

import os
import shutil
import sys
import tempfile
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
tempfile.tempdir = tempfile.mkdtemp(prefix="pve-cloud-tests-")  # removed at the end
sys.path[:0] = [os.path.join(HERE, "..", "app"), HERE]

import sso as S  # noqa: E402
import tenancy as T  # noqa: E402
import appliance as A  # noqa: E402
import integration  # noqa: E402
import test_plugins  # noqa: E402
import test_updates  # noqa: E402
from common import ApiError  # noqa: E402

FAILED = []


def check(name, cond):
    if not cond:
        FAILED.append(name)
        print("FAIL", name)


def raises(name, fn, exc=ApiError):
    try:
        fn()
    except exc:
        return
    FAILED.append(name)
    print("FAIL (no exception)", name)


tmp = tempfile.mkdtemp()
changes = []
sso = S.Sso(os.path.join(tmp, "sso.json"), b"k" * 32, on_change=changes.append)

# ---- passwords
h = S.hash_password("geheim-123")
check("password ok", S.verify_password("geheim-123", h))
check("password wrong", not S.verify_password("geheim-124", h))
check("password garbage", not S.verify_password("x", "nonsense"))

# ---- setup / users
check("needs setup", sso.needs_setup())
raises("short password", lambda: sso.setup("admin", "kurz"))
sso.setup("admin", "Admin-Pass-1")
check("setup done", not sso.needs_setup())
raises("setup twice", lambda: sso.setup("x", "Admin-Pass-1"))
check("admin privileges", sso.has("admin", "Permissions.Modify") and sso.has("admin", "Sys.Modify"))
check("auth ok", sso.authenticate("admin", "Admin-Pass-1") == "admin")
check("auth with @", sso.authenticate("Admin@pvecloud", "Admin-Pass-1") == "admin")
check("auth wrong", sso.authenticate("admin", "x") is None)
check("auth unknown", sso.authenticate("nobody2", "x") is None)
raises("reserved user", lambda: sso.create_user("appliance", {}))
raises("bad user", lambda: sso.create_user("Bad Name", {}))
sso.create_group("ops", "Betrieb")
sso.create_user("bob", {"groups": ["ops"], "firstname": "Bob"}, password="Bob-Pass-12")
raises("duplicate user", lambda: sso.create_user("bob", {}))
raises("unknown group", lambda: sso.create_user("carl", {"groups": ["nope"]}))
check("bob no privs", not sso.has("bob", "VM.Audit", "/"))

# ---- ACL evaluation
sso.set_acl("/c/px1", ["group:ops"], "PVEVMUser")
check("propagated to vm", sso.has("bob", "VM.PowerMgmt", "/c/px1/vms/100"))
check("not on other connection", not sso.has("bob", "VM.PowerMgmt", "/c/other/vms/100"))
sso.set_acl("/c/px1/vms/100", ["user:bob"], "NoAccess")
check("NoAccess deeper", not sso.has("bob", "VM.PowerMgmt", "/c/px1/vms/100"))
check("sibling still", sso.has("bob", "VM.PowerMgmt", "/c/px1/vms/101"))
sso.set_acl("/c/px1/vms/101", ["group:ops"], "PVEAuditor", propagate=False)
check("deeper replaces", not sso.has("bob", "VM.PowerMgmt", "/c/px1/vms/101") and sso.has("bob", "VM.Audit", "/c/px1/vms/101"))
raises("invalid path", lambda: sso.set_acl("/etc/passwd", ["user:bob"], "PVEVMUser"), (ApiError, ValueError))
raises("unknown role", lambda: sso.set_acl("/", ["user:bob"], "Nope"))

# ---- path mapping
check("map root", S.map_path("/") == (None, "/"))
check("map global pool", S.map_path("/pool/kunde") == (None, "/pool/kunde"))
check("map conn", S.map_path("/c/px1") == ("px1", "/"))
check("map vm", S.map_path("/c/px1/vms/100") == ("px1", "/vms/100"))
check("map vlan", S.map_path("/c/px1/sdn/zones/localnetwork/vmbr0/100") == ("px1", "/sdn/zones/localnetwork/vmbr0/100"))
for bad in ("/c/px1/vms/abc", "/c/PX1", "/c/px1/../x", "/pool/", "/access/groups/x"):
    raises("bad path " + bad, lambda bad=bad: S.map_path(bad), ValueError)

# ---- desired state for a connection
d = sso.desired_for_connection("px1")
check("desired users", set(d["users"]) == {"admin@pvecloud", "bob@pvecloud"})
check("desired groups", d["groups"].keys() == {"sso-administratoren", "sso-ops"})
check("desired bob groups", d["users"]["bob@pvecloud"]["groups"] == ["sso-ops"])
check("desired acl conn", ("/", "group", "sso-ops", "PVEVMUser", 1) in d["acls"])
check("desired acl root", ("/", "group", "sso-administratoren", "Administrator", 1) in d["acls"])
check("desired service", ("/", "user", "appliance@pvecloud", "Administrator", 1) in d["acls"])
check("desired vm noprop", ("/vms/101", "group", "sso-ops", "PVEAuditor", 0) in d["acls"])
d2 = sso.desired_for_connection("other")
check("other connection lacks px1 acl", not any(a[2] == "sso-ops" for a in d2["acls"]))
check("system roles", "CloudTenant" in d["roles"])

# ---- tickets / csrf
ticket, csrf = sso.issue_ticket("bob")
check("ticket ok", sso.verify_ticket(ticket) == "bob")
check("ticket tampered", sso.verify_ticket(ticket[:-2] + "xx") is None)
check("ticket forged user", sso.verify_ticket(ticket.replace(":bob:", ":admin:")) is None)
check("csrf ok", sso.verify_csrf("bob", csrf))
check("csrf other user", not sso.verify_csrf("admin", csrf))
check("csrf garbage", not sso.verify_csrf("bob", "zzz"))
sso.set_password("bob", "Bob-Pass-34")
check("ticket invalid after password change", sso.verify_ticket(ticket) is None)
ticket, _ = sso.issue_ticket("bob")
sso.update_user("bob", {"enable": 0})
check("ticket invalid when disabled", sso.verify_ticket(ticket) is None)
check("no login when disabled", sso.authenticate("bob", "Bob-Pass-34") is None)
check("disabled user mirrored disabled", sso.desired_for_connection("px1")["users"]["bob@pvecloud"]["enable"] == 0)
sso.update_user("bob", {"enable": 1})
sso.update_user("bob", {"expire": int(time.time()) - 10})
check("expired login", sso.authenticate("bob", "Bob-Pass-34") is None)
sso.update_user("bob", {"expire": 0})

# ---- TOTP
check("rfc6238 vector", S.totp_code("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", 59 // 30) == "287082")
setup = sso.totp_begin("bob")
raises("totp wrong code", lambda: sso.totp_enable("bob", "000000") if S.totp_match(setup["secret"], "000000") is None else (_ for _ in ()).throw(ApiError(400, "x")))
codes = sso.totp_enable("bob", S.totp_code(setup["secret"], int(time.time() // 30)))
check("recovery codes", len(codes) == 8)
check("tfa enabled", sso.tfa_enabled("bob"))
now_code = S.totp_code(setup["secret"], int(time.time() // 30))
check("second factor", sso.check_second_factor("bob", now_code))
check("replay blocked", not sso.check_second_factor("bob", now_code))
check("recovery code works", sso.check_second_factor("bob", codes[0]))
check("recovery code once", not sso.check_second_factor("bob", codes[0]))
check("recovery left", sso.recovery_left("bob") == 7)
tt = sso.tfa_ticket("bob")
check("tfa ticket", sso.verify_tfa_ticket(tt) == "bob")
check("tfa ticket is no session", sso.verify_ticket(tt) is None)

# ---- roles
sso.save_role("Operator", ["VM.PowerMgmt", "VM.Audit"], create=True)
raises("builtin role immutable", lambda: sso.save_role("PVEAdmin", ["VM.Audit"]))
raises("unknown priv", lambda: sso.save_role("X1", ["Foo.Bar"], create=True))
sso.set_acl("/pool/kunde", ["user:bob"], "Operator")
raises("role in use", lambda: sso.delete_role("Operator"))
check("custom role desired", sso.desired_for_connection("px1")["roles"].get("Operator") == ["VM.Audit", "VM.PowerMgmt"])
check("global pool acl on every connection", ("/pool/kunde", "user", "bob@pvecloud", "Operator", 1) in sso.desired_for_connection("x")["acls"])

# ---- delete user removes acl entries
sso.delete_user("bob")
check("acl of deleted user removed", not any(e["ugid"] == "user:bob" for e in sso.list_acl()))
check("changes notified", len(changes) > 5)

# ---- tenancy helpers
check("disk new alloc", T.disk_bytes("local-lvm:8", "file") == 8 * T.GiB)
check("disk size", T.disk_bytes("local-lvm:vm-1-disk-0,size=10G", "file") == 10 * T.GiB)
check("cdrom", T.disk_bytes("local:iso/x.iso,media=cdrom", "file") == 0)
check("qemu res", T.guest_resources("qemu", {"cores": "2", "sockets": "2", "memory": "2048", "scsi0": "s:vm-1,size=4G"}, 8)
      == {"cpu": 4, "memory": 2048 * T.MiB, "disk": 4 * T.GiB})
check("lxc default cores", T.guest_resources("lxc", {"memory": "512", "rootfs": "s:2"}, 4)["cpu"] == 4)
main, pending = T.parse_pending([{"key": "cores", "value": 1, "pending": 2}, {"key": "memory", "value": 512},
                                 {"key": "lock", "value": "create"}])
check("pending parse", main == {"cores": "1", "memory": "512", "lock": "create"} and pending == {"cores": "2"})
check("max resources pending", T.max_resources("lxc", main, pending, 4)["cpu"] == 2)
check("resize relative", T.disk_bytes(T.apply_resize({"rootfs": "s:vm-1,size=2G"}, {"disk": "rootfs", "size": "+1G"}, "lxc")["rootfs"], "volume") == 3 * T.GiB)
check("resize padded rejected", T.apply_resize({"rootfs": "s:x,size=2G"}, {"disk": "rootfs", "size": " +1G"}, "lxc") is None)
raises("duplicate params", lambda: T.parse_params("a=1", b"a=2", "application/x-www-form-urlencoded"), T.QuotaError)
spec = T.normalize_spec({"id": "kunde", "name": "Kunde", "storages": ["px1/local-lvm"], "bridges": ["px1/vmbr0", "px1/vmbr0/100"],
                         "vnets": ["px1/zone1/net1"], "limits": {"cpu": 4}}, known_cids={"px1"})
check("spec ok", spec["storages"] == ["px1/local-lvm"] and spec["limits"]["cpu"] == 4)
raises("spec unknown connection", lambda: T.normalize_spec({"id": "k", "name": "K", "storages": ["zz/local"]}, known_cids={"px1"}), ValueError)
old_spec = dict(spec, storages=["zz/local"], connections=["zz"])
kept_spec = T.normalize_spec(old_spec, "kunde", existing=old_spec, known_cids={"px1"})
check("spec keeps entries of a removed connection", kept_spec["storages"] == ["zz/local"] and kept_spec["connections"] == ["zz"])
raises("spec bad bridge", lambda: T.normalize_spec({"id": "k", "name": "K", "bridges": ["vmbr0"]}, known_cids={"px1"}), ValueError)
acl = T.expected_acls(spec)
check("tenant pool acl", acl[("/pool/kunde", "group:kunde-admins", "CloudTenant")] is True)
check("tenant vlan acl", acl[("/c/px1/sdn/zones/localnetwork/vmbr0/100", "group:kunde-members", "PVESDNUser")] is False)
check("tenant viewer acl", acl[("/pool/kunde", "group:kunde-viewers", "CloudTenantViewer")] is True)
for (path, _u, _r) in acl:
    S.map_path(path)  # all tenant paths must be valid SSO paths
# Linux VLAN vmbr0.21 = VLAN tag 21 on vmbr0: its own leaf ACL, no access to the bridge itself
vspec = T.normalize_spec({"id": "vl", "name": "VL", "bridges": ["px1/vmbr0/21"]}, known_cids={"px1"})
vacl = T.expected_acls(vspec)
check("linux vlan acl", vacl[("/c/px1/sdn/zones/localnetwork/vmbr0/21", "group:vl-admins", "PVESDNUser")] is False)
check("linux vlan no bridge acl", not any(p == "/c/px1/sdn/zones/localnetwork/vmbr0" for (p, _u, _r) in vacl))

# ---- tenant storage warnings (disks need a storage with images/rootdir among "storages")
STORES = [
    {"connection": "px1", "storage": "local", "content": "iso,backup,import,vztmpl"},
    {"connection": "px1", "storage": "zfs-pool", "content": "rootdir,images"},
    {"connection": "px2", "storage": "local-lvm", "content": "images,rootdir"},
]
NAMES = {"px1": "pve-dev", "px2": "pve"}
bad = {"id": "t", "storages": ["px1/local"], "images": ["px1/zfs-pool"], "connections": ["px1"]}
w = T.storage_warnings(bad, STORES, NAMES, ["px1", "px2"])
check("warn no disk storage", any("Kein Speicher für Disks auf „pve-dev“" in x for x in w))
check("warn disks-only image storage", any("„zfs-pool“" in x for x in w))
good = {"id": "t", "storages": ["px1/local", "px1/zfs-pool"], "images": ["px1/local"], "connections": ["px1"]}
check("no warnings", T.storage_warnings(good, STORES, NAMES, ["px1", "px2"]) == [])
anyconn = {"id": "t", "storages": ["px2/local-lvm"], "images": [], "connections": []}
check("all connections: one disk storage is enough", T.storage_warnings(anyconn, STORES, NAMES, ["px1", "px2"]) == [])
check("all connections: none", T.storage_warnings({"id": "t", "storages": [], "connections": []}, STORES, NAMES, ["px1", "px2"])
      == ["Kein Speicher für Disks – Benutzer des Mandanten können keine Instanzen erstellen"])
check("no inventory data, no warning", T.storage_warnings(bad, [], NAMES, ["px1"]) == [])

# ---- appliance: settings, certificate, configuration backup
A.KDF_ITER = 1000  # fast tests
with tempfile.TemporaryDirectory() as td:
    st = A.Settings(td)
    check("setup not completed", not st.setup_completed())
    st.complete_setup("admin")
    check("setup completed", st.setup_completed())
    check("names parsed", A.parse_names("Cloud.Example.org, 10.0.0.5 ;[fd00::1]") == ["cloud.example.org", "10.0.0.5", "fd00::1"])
    raises("bad name", lambda: A.parse_names("bad_name!"))
    c, k = os.path.join(td, "tls", "cert.pem"), os.path.join(td, "tls", "key.pem")
    A.self_signed(c, k, ["10.0.0.5", "cloud.example.org"], "Test")
    check("cert written", os.path.getsize(c) > 100 and oct(os.stat(k).st_mode & 0o777) == "0o600")
    A.custom_certificate(c, k, open(c).read(), open(k).read())
    other = os.path.join(td, "o")
    A.self_signed(other + "c", other + "k", [], "Test")
    raises("cert/key mismatch", lambda: A.custom_certificate(c, k, open(c).read(), open(other + "k").read()))
    raises("no pem", lambda: A.custom_certificate(c, k, "x", "y"))
    for name, body in (("sso.json", '{"users": {}}'), ("secrets.json", "{}"), ("instance.key", "abcdef")):
        with open(os.path.join(td, name), "w") as fh:
            fh.write(body)
    blob = A.export_backup(td, "geheimes-kennwort", "t")
    raises("short passphrase", lambda: A.export_backup(td, "kurz", "t"))
    raises("wrong passphrase", lambda: A.read_backup(blob, "falsches-kennwort"))
    raises("tampered", lambda: A.read_backup(blob[:-40] + bytes([blob[-40] ^ 1]) + blob[-39:], "geheimes-kennwort"))
    raises("not a backup", lambda: A.read_backup(b"hello" * 30, "x"))
    info, files = A.read_backup(blob, "geheimes-kennwort")
    check("backup files", set(files) >= {"sso.json", "secrets.json", "instance.key", "settings.json"} and info["version"] == "t")
    with tempfile.TemporaryDirectory() as td2:
        with open(os.path.join(td2, "tenants.json"), "w") as fh:
            fh.write("{}")
        A.restore_backup(td2, files)
        check("restore", open(os.path.join(td2, "instance.key")).read() == "abcdef"
              and not os.path.exists(os.path.join(td2, "tenants.json")))

# ---- plugin store
test_plugins.store(check)

# ---- updates; the processes of the container run next to the other tests
test_updates.choice(check)
container = threading.Thread(target=test_updates.container, args=(check,))
container.start()

# ---- the whole appliance against simulated hosts
integration.run(check)
container.join()

shutil.rmtree(tempfile.tempdir, ignore_errors=True)
print("%d test(s) failed" % len(FAILED) if FAILED else "all appliance tests passed")
sys.exit(1 if FAILED else 0)

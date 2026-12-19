"""Single sign-on of the appliance: users, groups, roles, permissions, sessions, TOTP."""

import base64
import hashlib
import hmac
import re
import secrets
import struct
import threading
import time
import urllib.parse

from common import ApiError, JsonFile, now
from pveroles import BUILTIN_ROLES

REALM = "pvecloud"          # realm of the mirrored users on every host
SERVICE_USER = "appliance"  # appliance@pvecloud: service account (like vpxuser)
SERVICE_TOKEN = "svc"
USER_TOKEN = "sso"
GROUP_PREFIX = "sso-"
TICKET_LIFETIME = 7200
TFA_LIFETIME = 300
CSRF_LIFETIME = 12 * 3600
RESERVED_USERS = {SERVICE_USER, "root", "nobody"}

# Roles maintained by the appliance on every host (tenants).
SYSTEM_ROLES = {
    "CloudTenant": sorted([
        "VM.Allocate", "VM.Audit", "VM.Backup", "VM.Clone", "VM.Config.CDROM", "VM.Config.CPU",
        "VM.Config.Cloudinit", "VM.Config.Disk", "VM.Config.HWType", "VM.Config.Memory",
        "VM.Config.Network", "VM.Config.Options", "VM.Console", "VM.GuestAgent.Audit",
        "VM.GuestAgent.FileRead", "VM.GuestAgent.FileSystemMgmt", "VM.GuestAgent.FileWrite",
        "VM.GuestAgent.Unrestricted", "VM.PowerMgmt", "VM.Snapshot", "VM.Snapshot.Rollback",
        "Datastore.AllocateSpace", "Datastore.Audit", "SDN.Audit", "SDN.Use", "Pool.Audit",
    ]),
    "CloudTenantViewer": sorted(["VM.Audit", "VM.GuestAgent.Audit", "Datastore.Audit", "SDN.Audit", "Pool.Audit"]),
    # read access to a storage: use its templates / ISO / cloud images, no disk allocation
    "CloudImageUser": ["Datastore.Audit"],
}
ALL_PRIVS = sorted(set(BUILTIN_ROLES["Administrator"]))

USER_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,62}$")
GROUP_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,58}$")
ROLE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9._-]{0,58}$")
NAME_SEG = r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}"
PATH_RE = re.compile(
    r"^/(?:"
    r"|pool/(?P<gpool>" + NAME_SEG + r")"
    r"|c/(?P<cid>[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)(?P<rest>"
    r"|/nodes/" + NAME_SEG +
    r"|/vms/[1-9][0-9]{0,8}"
    r"|/storage/" + NAME_SEG +
    r"|/pool/" + NAME_SEG +
    r"|/sdn/zones/" + NAME_SEG + r"(?:/" + NAME_SEG + r"(?:/[1-9][0-9]{0,3})?)?"
    r")"
    r")$"
)


def pve_user(name):
    return "%s@%s" % (name, REALM)


def pve_group(group):
    return GROUP_PREFIX + group


def map_path(path):
    """SSO inventory path -> (connection id or None for all, PVE path)."""
    m = PATH_RE.match(path or "")
    if not m:
        raise ValueError("Ungültiger Objektpfad „%s“" % path)
    if path == "/":
        return None, "/"
    if m.group("gpool"):
        return None, "/pool/" + m.group("gpool")
    return m.group("cid"), (m.group("rest") or "/")


def ancestors(path):
    """'/c/x/vms/1' -> ['/', '/c', '/c/x', '/c/x/vms', '/c/x/vms/1'] (PVE-style levels)."""
    if path == "/":
        return ["/"]
    parts = path.strip("/").split("/")
    return ["/"] + ["/" + "/".join(parts[:i]) for i in range(1, len(parts) + 1)]


# --------------------------------------------------------------------------
# Passwords, TOTP
# --------------------------------------------------------------------------
SCRYPT_N, SCRYPT_R, SCRYPT_P = 1 << 14, 8, 1


def hash_password(password):
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=SCRYPT_N, r=SCRYPT_R, p=SCRYPT_P, dklen=32)
    return "scrypt$%d$%d$%d$%s$%s" % (SCRYPT_N, SCRYPT_R, SCRYPT_P,
                                      base64.b64encode(salt).decode(), base64.b64encode(dk).decode())


def verify_password(password, encoded):
    try:
        algo, n, r, p, salt, dk = encoded.split("$")
        if algo != "scrypt":
            return False
        calc = hashlib.scrypt(password.encode("utf-8"), salt=base64.b64decode(salt), n=int(n), r=int(r),
                              p=int(p), dklen=len(base64.b64decode(dk)))
        return hmac.compare_digest(calc, base64.b64decode(dk))
    except (ValueError, TypeError):
        return False


_DUMMY_HASH = hash_password(secrets.token_hex(8))


def check_password_policy(password):
    if not isinstance(password, str) or len(password) < 8:
        raise ApiError(400, "Das Passwort muss mindestens 8 Zeichen lang sein")
    if len(password) > 256:
        raise ApiError(400, "Das Passwort ist zu lang")


def totp_new_secret():
    return base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")


def totp_code(secret, step):
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", step), hashlib.sha1).digest()
    off = digest[-1] & 0x0F
    val = (struct.unpack(">I", digest[off:off + 4])[0] & 0x7FFFFFFF) % 1000000
    return "%06d" % val


def totp_match(secret, code, at=None, window=1):
    """Returns the matching time step or None."""
    code = re.sub(r"\s+", "", str(code or ""))
    if not re.fullmatch(r"\d{6}", code):
        return None
    step = int((at or time.time()) // 30)
    for delta in range(-window, window + 1):
        if hmac.compare_digest(totp_code(secret, step + delta), code):
            return step + delta
    return None


def otpauth_uri(secret, account, issuer):
    label = urllib.parse.quote("%s:%s" % (issuer, account))
    return "otpauth://totp/%s?secret=%s&issuer=%s&algorithm=SHA1&digits=6&period=30" % (
        label, secret, urllib.parse.quote(issuer))


def _recovery_hash(code):
    return hashlib.sha256(re.sub(r"[\s-]+", "", code.lower()).encode()).hexdigest()


# --------------------------------------------------------------------------
# Store
# --------------------------------------------------------------------------
class Sso:
    def __init__(self, path, key, on_change=None, issuer="PVE Cloud"):
        self.file = JsonFile(path, {"version": 1, "users": {}, "groups": {}, "roles": {}, "acl": []})
        self.key = key
        self.on_change = on_change or (lambda reason: None)
        self.issuer = issuer
        self._totp_used = {}
        self._lock = threading.Lock()

    # ---------------------------------------------------------------- helpers
    def data(self):
        return self.file.load()

    def _commit(self, data, reason):
        self.file.save(data)
        self.on_change(reason)

    def needs_setup(self):
        return not self.data()["users"]

    def all_roles(self, data=None):
        data = data or self.data()
        roles = {k: {"privs": list(v), "kind": "builtin"} for k, v in BUILTIN_ROLES.items()}
        roles.update({k: {"privs": list(v), "kind": "system"} for k, v in SYSTEM_ROLES.items()})
        for k, v in data["roles"].items():
            roles[k] = {"privs": list(v.get("privs", [])), "kind": "custom", "comment": v.get("comment", "")}
        return roles

    def user(self, name, data=None):
        return (data or self.data())["users"].get(name)

    def active(self, user):
        return bool(user) and user.get("enabled", True) and not (user.get("expire") and user["expire"] < now())

    # ------------------------------------------------------------ privileges
    def privileges(self, name, path, data=None):
        """PVE-like evaluation: deeper levels replace inherited ones, user entries beat groups."""
        data = data or self.data()
        u = data["users"].get(name)
        if not self.active(u):
            return set()
        groups = set(u.get("groups", []))
        roles = self.all_roles(data)
        privs = set()
        levels = ancestors(path)
        for level in levels:
            entries = [e for e in data["acl"] if e["path"] == level and (e.get("propagate", True) or level == path)]
            mine = [e for e in entries if e["ugid"] == "user:" + name]
            if not mine:
                mine = [e for e in entries if e["ugid"].startswith("group:") and e["ugid"][6:] in groups]
            if mine:
                privs = set()
                for e in mine:
                    if e["role"] == "NoAccess":
                        privs = set()
                        break
                    privs.update(roles.get(e["role"], {}).get("privs", []))
        return privs

    def has(self, name, priv, path="/"):
        return priv in self.privileges(name, path)

    # ------------------------------------------------------------- sessions
    def _sign(self, text):
        return base64.urlsafe_b64encode(hmac.new(self.key, text.encode(), hashlib.sha256).digest()).decode().rstrip("=")

    def issue_ticket(self, name):
        u = self.user(name)
        issued = "%X" % now()
        body = "PVC:%s:%s:%d" % (name, issued, int(u.get("pwgen", 1)))
        return "%s:%s" % (body, self._sign(body)), self.csrf_token(name)

    def verify_ticket(self, ticket):
        if not ticket or not ticket.startswith("PVC:"):
            return None
        parts = ticket.split(":")
        if len(parts) != 5:
            return None
        body = ":".join(parts[:4])
        if not hmac.compare_digest(self._sign(body), parts[4]):
            return None
        name, issued, pwgen = parts[1], parts[2], parts[3]
        try:
            age = now() - int(issued, 16)
        except ValueError:
            return None
        if age < -300 or age > TICKET_LIFETIME:
            return None
        u = self.user(name)
        if not self.active(u) or str(u.get("pwgen", 1)) != pwgen:
            return None
        return name

    def csrf_token(self, name):
        stamp = "%X" % now()
        return "%s:%s" % (stamp, self._sign("csrf:%s:%s" % (name, stamp)))

    def verify_csrf(self, name, token):
        try:
            stamp, sig = str(token or "").split(":", 1)
            age = now() - int(stamp, 16)
        except ValueError:
            return False
        if age < -300 or age > CSRF_LIFETIME:
            return False
        return hmac.compare_digest(self._sign("csrf:%s:%s" % (name, stamp)), sig)

    def tfa_ticket(self, name):
        body = "PVCTFA:%s:%X" % (name, now())
        return "%s:%s" % (body, self._sign(body))

    def verify_tfa_ticket(self, ticket):
        parts = str(ticket or "").split(":")
        if len(parts) != 4 or parts[0] != "PVCTFA":
            return None
        body = ":".join(parts[:3])
        if not hmac.compare_digest(self._sign(body), parts[3]):
            return None
        try:
            if now() - int(parts[2], 16) > TFA_LIFETIME:
                return None
        except ValueError:
            return None
        return parts[1]

    # ---------------------------------------------------------------- login
    def authenticate(self, name, password):
        name = str(name or "").strip().lower()
        if "@" in name:
            name = name.split("@", 1)[0]
        u = self.user(name)
        if not u or not u.get("pw"):
            verify_password(password, _DUMMY_HASH)
            return None
        if not verify_password(password, u["pw"]) or not self.active(u):
            return None
        return name

    def tfa_enabled(self, name):
        u = self.user(name)
        return bool(u and (u.get("totp") or {}).get("enabled"))

    def check_second_factor(self, name, code):
        with self.file.lock:
            data = self.data()
            u = data["users"].get(name)
            totp = (u or {}).get("totp") or {}
            if not totp.get("enabled"):
                return False
            step = totp_match(totp["secret"], code)
            if step is not None:
                with self._lock:
                    if self._totp_used.get(name, -1) >= step:
                        return False  # replay
                    self._totp_used[name] = step
                return True
            h = _recovery_hash(str(code or ""))
            if h in totp.get("recovery", []):
                totp["recovery"].remove(h)
                self.file.save(data)
                return True
        return False

    def record_login(self, name):
        with self.file.lock:
            data = self.data()
            if name in data["users"]:
                data["users"][name]["last_login"] = now()
                self.file.save(data)

    # ---------------------------------------------------------------- setup
    def setup(self, name, password):
        with self.file.lock:
            data = self.data()
            if data["users"]:
                raise ApiError(409, "Die Appliance ist bereits eingerichtet")
            check_password_policy(password)
            if not USER_RE.match(name) or name in RESERVED_USERS:
                raise ApiError(400, "Ungültiger Benutzername")
            data["groups"]["administratoren"] = {"comment": "Administratoren der Appliance", "created": now()}
            data["users"][name] = {
                "firstname": "", "lastname": "", "email": "", "comment": "Erster Administrator",
                "enabled": True, "expire": 0, "groups": ["administratoren"], "pw": hash_password(password),
                "pwgen": 1, "created": now(),
            }
            data["acl"].append({"path": "/", "ugid": "group:administratoren", "role": "Administrator", "propagate": True})
            self._commit(data, "setup")

    # ------------------------------------------------------------ users CRUD
    @staticmethod
    def public_user(name, u):
        return {
            "userid": name, "firstname": u.get("firstname", ""), "lastname": u.get("lastname", ""),
            "email": u.get("email", ""), "comment": u.get("comment", ""), "enable": 1 if u.get("enabled", True) else 0,
            "expire": int(u.get("expire") or 0), "groups": list(u.get("groups", [])),
            "tfa": bool((u.get("totp") or {}).get("enabled")), "created": u.get("created"),
            "last_login": u.get("last_login"),
        }

    def list_users(self):
        data = self.data()
        return [self.public_user(k, v) for k, v in sorted(data["users"].items())]

    def _check_groups(self, data, groups):
        groups = [g for g in groups if g]
        for g in groups:
            if g not in data["groups"]:
                raise ApiError(400, "Gruppe „%s“ existiert nicht" % g)
        return sorted(set(groups))

    def create_user(self, name, fields, password=None):
        name = str(name or "").strip().lower()
        if not USER_RE.match(name) or name in RESERVED_USERS:
            raise ApiError(400, "Ungültiger Benutzername (Kleinbuchstaben, Ziffern, . _ -; nicht „%s“)" % SERVICE_USER)
        with self.file.lock:
            data = self.data()
            if name in data["users"]:
                raise ApiError(409, "Benutzer „%s“ existiert bereits" % name)
            if password is not None:
                check_password_policy(password)
            u = {"enabled": True, "expire": 0, "groups": [], "pwgen": 1, "created": now()}
            self._apply_user_fields(data, u, fields)
            if password:
                u["pw"] = hash_password(password)
            data["users"][name] = u
            self._commit(data, "user")
        return self.public_user(name, u)

    def _apply_user_fields(self, data, u, fields):
        for key in ("firstname", "lastname", "email", "comment"):
            if key in fields and fields[key] is not None:
                val = str(fields[key]).strip()
                if len(val) > 200 or re.search(r"[\x00-\x1f]", val):
                    raise ApiError(400, "Ungültiger Wert für %s" % key)
                u[key] = val
        if "enable" in fields and fields["enable"] is not None:
            u["enabled"] = str(fields["enable"]) not in ("0", "false", "False", "")
        if "expire" in fields and fields["expire"] is not None:
            try:
                u["expire"] = max(0, int(fields["expire"] or 0))
            except (TypeError, ValueError) as exc:
                raise ApiError(400, "Ungültiges Ablaufdatum") from exc
        if "groups" in fields and fields["groups"] is not None:
            groups = fields["groups"]
            if isinstance(groups, str):
                groups = [g.strip() for g in groups.split(",")]
            u["groups"] = self._check_groups(data, groups)

    def update_user(self, name, fields):
        with self.file.lock:
            data = self.data()
            u = data["users"].get(name)
            if not u:
                raise ApiError(404, "Benutzer „%s“ nicht gefunden" % name)
            was_enabled = u.get("enabled", True)
            self._apply_user_fields(data, u, fields)
            if was_enabled and not u.get("enabled", True):
                u["pwgen"] = int(u.get("pwgen", 1)) + 1  # ends running sessions
            self._commit(data, "user")
        return self.public_user(name, u)

    def set_password(self, name, password):
        check_password_policy(password)
        with self.file.lock:
            data = self.data()
            u = data["users"].get(name)
            if not u:
                raise ApiError(404, "Benutzer „%s“ nicht gefunden" % name)
            u["pw"] = hash_password(password)
            u["pwgen"] = int(u.get("pwgen", 1)) + 1
            self.file.save(data)

    def delete_user(self, name):
        with self.file.lock:
            data = self.data()
            if name not in data["users"]:
                raise ApiError(404, "Benutzer „%s“ nicht gefunden" % name)
            del data["users"][name]
            data["acl"] = [e for e in data["acl"] if e["ugid"] != "user:" + name]
            self._commit(data, "user")

    # ----------------------------------------------------------------- TOTP
    def totp_begin(self, name):
        secret = totp_new_secret()
        with self.file.lock:
            data = self.data()
            u = data["users"][name]
            totp = u.get("totp") or {}
            if totp.get("enabled"):
                raise ApiError(409, "TOTP ist bereits aktiv")
            u["totp"] = {"secret": secret, "enabled": False, "recovery": [], "created": now()}
            self.file.save(data)
        return {"secret": secret, "uri": otpauth_uri(secret, name, self.issuer)}

    def totp_enable(self, name, code):
        with self.file.lock:
            data = self.data()
            u = data["users"][name]
            totp = u.get("totp") or {}
            if not totp.get("secret"):
                raise ApiError(400, "Bitte die Einrichtung neu starten")
            if totp_match(totp["secret"], code) is None:
                raise ApiError(400, "Der Code ist falsch – bitte Uhrzeit des Geräts prüfen")
            codes = ["%s-%s" % (secrets.token_hex(3), secrets.token_hex(3)) for _ in range(8)]
            totp.update({"enabled": True, "recovery": [_recovery_hash(c) for c in codes], "created": now()})
            u["totp"] = totp
            self.file.save(data)
        return codes

    def totp_disable(self, name):
        with self.file.lock:
            data = self.data()
            u = data["users"].get(name)
            if not u:
                raise ApiError(404, "Benutzer „%s“ nicht gefunden" % name)
            u.pop("totp", None)
            self.file.save(data)

    def recovery_left(self, name):
        u = self.user(name) or {}
        return len((u.get("totp") or {}).get("recovery", []))

    # --------------------------------------------------------------- groups
    def list_groups(self):
        data = self.data()
        out = []
        for g, v in sorted(data["groups"].items()):
            members = sorted(n for n, u in data["users"].items() if g in u.get("groups", []))
            out.append({"groupid": g, "comment": v.get("comment", ""), "members": members, "tenant": v.get("tenant")})
        return out

    def create_group(self, group, comment="", tenant=None, data=None, commit=True):
        if not GROUP_RE.match(group or ""):
            raise ApiError(400, "Ungültiger Gruppenname")
        with self.file.lock:
            data = data or self.data()
            if group in data["groups"]:
                raise ApiError(409, "Gruppe „%s“ existiert bereits" % group)
            data["groups"][group] = {"comment": str(comment or "")[:200], "created": now()}
            if tenant:
                data["groups"][group]["tenant"] = tenant
            if commit:
                self._commit(data, "group")
        return data

    def update_group(self, group, comment=None, members=None):
        with self.file.lock:
            data = self.data()
            if group not in data["groups"]:
                raise ApiError(404, "Gruppe „%s“ nicht gefunden" % group)
            if comment is not None:
                data["groups"][group]["comment"] = str(comment)[:200]
            if members is not None:
                members = set(members)
                for m in members:
                    if m not in data["users"]:
                        raise ApiError(400, "Benutzer „%s“ existiert nicht" % m)
                for n, u in data["users"].items():
                    gs = set(u.get("groups", []))
                    if n in members:
                        gs.add(group)
                    else:
                        gs.discard(group)
                    u["groups"] = sorted(gs)
            self._commit(data, "group")

    def delete_group(self, group, data=None, commit=True):
        with self.file.lock:
            data = data or self.data()
            if group not in data["groups"]:
                raise ApiError(404, "Gruppe „%s“ nicht gefunden" % group)
            del data["groups"][group]
            for u in data["users"].values():
                if group in u.get("groups", []):
                    u["groups"] = [g for g in u["groups"] if g != group]
            data["acl"] = [e for e in data["acl"] if e["ugid"] != "group:" + group]
            if commit:
                self._commit(data, "group")
        return data

    # ---------------------------------------------------------------- roles
    def list_roles(self):
        out = []
        for name, r in sorted(self.all_roles().items()):
            out.append({"roleid": name, "privs": ",".join(sorted(r["privs"])), "special": 1 if r["kind"] != "custom" else 0,
                        "kind": r["kind"], "comment": r.get("comment", "")})
        return out

    def save_role(self, name, privs, comment="", create=False):
        if not ROLE_RE.match(name or ""):
            raise ApiError(400, "Ungültiger Rollenname")
        if name in BUILTIN_ROLES or name in SYSTEM_ROLES:
            raise ApiError(400, "Eingebaute Rollen können nicht geändert werden")
        if isinstance(privs, str):
            privs = [p.strip() for p in privs.split(",")]
        privs = sorted(set(p for p in privs if p))
        bad = [p for p in privs if p not in ALL_PRIVS]
        if bad:
            raise ApiError(400, "Unbekannte Privilegien: %s" % ", ".join(bad))
        with self.file.lock:
            data = self.data()
            if create and name in data["roles"]:
                raise ApiError(409, "Rolle „%s“ existiert bereits" % name)
            if not create and name not in data["roles"]:
                raise ApiError(404, "Rolle „%s“ nicht gefunden" % name)
            data["roles"][name] = {"privs": privs, "comment": str(comment or "")[:200]}
            self._commit(data, "role")

    def delete_role(self, name):
        with self.file.lock:
            data = self.data()
            if name not in data["roles"]:
                raise ApiError(404, "Rolle „%s“ nicht gefunden" % name)
            if any(e["role"] == name for e in data["acl"]):
                raise ApiError(409, "Die Rolle wird noch in Berechtigungen verwendet")
            del data["roles"][name]
            self._commit(data, "role")

    # ------------------------------------------------------------------ ACL
    def list_acl(self):
        return [dict(e) for e in self.data()["acl"]]

    def set_acl(self, path, ugids, role, propagate=True, delete=False, data=None, commit=True):
        map_path(path)
        with self.file.lock:
            data = data or self.data()
            roles = self.all_roles(data)
            if role not in roles:
                raise ApiError(400, "Rolle „%s“ existiert nicht" % role)
            for ugid in ugids:
                kind, _, ident = ugid.partition(":")
                if kind == "user" and ident not in data["users"]:
                    raise ApiError(400, "Benutzer „%s“ existiert nicht" % ident)
                if kind == "group" and ident not in data["groups"]:
                    raise ApiError(400, "Gruppe „%s“ existiert nicht" % ident)
                if kind not in ("user", "group"):
                    raise ApiError(400, "Ungültiger Empfänger „%s“" % ugid)
                data["acl"] = [e for e in data["acl"] if not (e["path"] == path and e["ugid"] == ugid and e["role"] == role)]
                if not delete:
                    data["acl"].append({"path": path, "ugid": ugid, "role": role, "propagate": bool(propagate)})
            data["acl"].sort(key=lambda e: (e["path"], e["ugid"], e["role"]))
            if commit:
                self._commit(data, "acl")
        return data

    def commit(self, data, reason):
        with self.file.lock:
            self._commit(data, reason)

    # -------------------------------------------------- desired host state
    def desired_for_connection(self, cid, data=None):
        """Users, groups, roles and ACLs that must exist on connection `cid`."""
        data = data or self.data()
        users = {}
        for name, u in data["users"].items():
            users[pve_user(name)] = {
                "enable": 1 if self.active(u) else 0,
                "groups": sorted(pve_group(g) for g in u.get("groups", []) if g in data["groups"]),
                "firstname": u.get("firstname", ""), "lastname": u.get("lastname", ""), "email": u.get("email", ""),
            }
        groups = {pve_group(g): v.get("comment", "") for g, v in data["groups"].items()}
        roles = {k: list(v) for k, v in SYSTEM_ROLES.items()}
        roles.update({k: list(v.get("privs", [])) for k, v in data["roles"].items()})
        acls = set()
        for e in data["acl"]:
            try:
                target, pve_path = map_path(e["path"])
            except ValueError:
                continue
            if target not in (None, cid):
                continue
            kind, _, ident = e["ugid"].partition(":")
            ugid = pve_user(ident) if kind == "user" else pve_group(ident)
            acls.add((pve_path, kind, ugid, e["role"], 1 if e.get("propagate", True) else 0))
        acls.add(("/", "user", pve_user(SERVICE_USER), "Administrator", 1))
        return {"users": users, "groups": groups, "roles": roles, "acls": acls}

"""Inventory of the appliance: connections (clusters / standalone hosts), resource cache,
synchronisation of the SSO directory to every host, adding/removing hosts, placement."""

import concurrent.futures
import contextlib
import logging
import os
import re
import threading
import time

import pve
from common import ApiError, JsonFile, now, q, read_secret_file, slugify
from pve import PveError
from sso import GROUP_PREFIX, REALM, SERVICE_TOKEN, SERVICE_USER, USER_TOKEN, pve_user

log = logging.getLogger("pve-cloud")

REALM_PARAMS = {
    "type": "ldap", "server1": "sso.invalid", "base_dn": "dc=pvecloud,dc=invalid", "user_attr": "uid",
    "comment": "PVE Cloud SSO (Anmeldung nur über die Appliance)",
}
ADMIN_PRIVS = ("Permissions.Modify", "Sys.Modify", "User.Modify", "Realm.Allocate", "Sys.Audit")
OWNER_RE = re.compile(r"\[appliance:([0-9a-f]{8,64})\]")
SERVICE_TOKENID = "%s!%s" % (pve_user(SERVICE_USER), SERVICE_TOKEN)


def is_managed_principal(kind, ugid):
    return ugid.endswith("@" + REALM) if kind == "user" else kind == "group" and ugid.startswith(GROUP_PREFIX)


def is_guest(resource):
    return resource.get("type") in ("qemu", "lxc")


class Inventory:
    REFRESH = 10
    SLOW_EVERY = 6        # cluster status / node details every SLOW_EVERY refreshes
    SYNC_INTERVAL = 300

    def __init__(self, state_dir, sso):
        self.file = JsonFile(os.path.join(state_dir, "connections.json"), {"version": 1, "connections": {}})
        self.secrets = JsonFile(os.path.join(state_dir, "secrets.json"), {"connections": {}})
        self.sso = sso
        self.lock = threading.RLock()
        self.cache = {}
        self.sync_state = {}
        self._conns = {}
        self._conn_stamp = None
        self._cid_locks = {}
        self._sync_wanted = threading.Event()
        self._stop = threading.Event()
        self._pool = concurrent.futures.ThreadPoolExecutor(max_workers=8, thread_name_prefix="inv")
        self._tick = 0
        self.on_synced = None      # callback after a sync that changed something on a host
        self.instance_id = read_secret_file(os.path.join(state_dir, "instance.key"), 6).hex()
        self.owner_comment = "Dienstkonto der PVE Cloud Appliance [appliance:%s]" % self.instance_id

    @contextlib.contextmanager
    def _secrets_of(self, cid):
        """The stored secrets of a connection for modification; saved at the end."""
        with self.secrets.lock:
            sec = self.secrets.load()
            yield sec["connections"].setdefault(cid, {})
            self.secrets.save(sec)

    # ------------------------------------------------------------ connections
    def specs(self):
        return self.file.load()["connections"]

    def connections(self):
        specs = self.specs()
        sec = self.secrets.load()["connections"]
        stamp = repr((specs, {k: (v.get("service") or {}).get("secret") for k, v in sec.items()}))
        with self.lock:
            if stamp != self._conn_stamp:
                old = self._conns
                conns = {}
                for cid, s in specs.items():
                    svc = (sec.get(cid) or {}).get("service") or {}
                    tok = (svc["tokenid"], svc["secret"]) if svc.get("secret") else None
                    c = pve.Connection(cid, s.get("name") or cid, s.get("endpoints") or [], tok)
                    prev = old.get(cid)
                    if prev is not None:  # keep failover state
                        c._failed = prev._failed  # pylint: disable=protected-access
                    conns[cid] = c
                self._conns = conns
                self._conn_stamp = stamp
            return dict(self._conns)

    def connection(self, cid):
        conn = self.connections().get(cid)
        if conn is None:
            raise ApiError(404, "Verbindung „%s“ nicht gefunden" % cid)
        return conn

    def _cid_lock(self, cid):
        with self.lock:
            return self._cid_locks.setdefault(cid, threading.RLock())

    # ------------------------------------------------------------------ cache
    def start(self):
        threading.Thread(target=self._refresh_loop, name="inventory", daemon=True).start()
        threading.Thread(target=self._sync_loop, name="sync", daemon=True).start()

    def stop(self):
        self._stop.set()
        self._sync_wanted.set()

    def _refresh_loop(self):
        while not self._stop.is_set():
            started = time.monotonic()
            try:
                self.refresh_all(slow=(self._tick % self.SLOW_EVERY == 0))
            except Exception:  # noqa: BLE001
                log.exception("inventory refresh failed")
            self._tick += 1
            self._stop.wait(max(1.0, self.REFRESH - (time.monotonic() - started)))

    def refresh_all(self, slow=True):
        conns = self.connections()
        futures = {self._pool.submit(self.refresh, cid, slow): cid for cid in conns}
        for fut in concurrent.futures.as_completed(futures):
            fut.result()
        with self.lock:
            for cid in list(self.cache):
                if cid not in conns:
                    del self.cache[cid]

    def refresh(self, cid, slow=True):
        conn = self.connections().get(cid)
        if conn is None:
            return
        entry = dict(self.cache.get(cid) or {})
        try:
            resources = conn.call("GET", "/cluster/resources", timeout=20) or []
            entry.update({"resources": resources, "ok": True, "error": None, "checked": now()})
            if slow or "status" not in entry:
                status = conn.call("GET", "/cluster/status", timeout=20) or []
                entry["status"] = status
                entry["version"] = (conn.call("GET", "/version", timeout=20) or {}).get("version")
                nodes = {}
                for n in (r for r in resources if r.get("type") == "node"):
                    info = {"hvm": None, "cpus": n.get("maxcpu")}
                    if n.get("status") == "online":
                        try:
                            st = conn.call("GET", "/nodes/%s/status" % q(n["node"]), timeout=20, node=n["node"]) or {}
                            cpu = st.get("cpuinfo") or {}
                            info = {"hvm": str(cpu.get("hvm")).strip().lower() in ("1", "true"), "cpus": cpu.get("cpus") or n.get("maxcpu"),
                                    "model": cpu.get("model"), "pveversion": st.get("pveversion")}
                        except PveError:
                            info = (entry.get("nodeinfo") or {}).get(n["node"], info)
                    nodes[n["node"]] = info
                entry["nodeinfo"] = nodes
                self._learn_nodes(cid, conn, status)
        except PveError as exc:
            entry.update({"ok": False, "error": exc.message, "checked": now()})
            entry.setdefault("resources", [])
        with self.lock:
            self.cache[cid] = entry

    def _learn_nodes(self, cid, conn, status):
        """Adds endpoints for new cluster members (fingerprint via the trusted channel)."""
        nodes = {s["name"]: s.get("ip") for s in status if s.get("type") == "node"}
        cluster = next((s.get("name") for s in status if s.get("type") == "cluster"), None)
        with self.file.lock:
            data = self.file.load()
            spec = data["connections"].get(cid)
            if spec is None:
                return
            changed = False
            known = {e.get("node") for e in spec["endpoints"]}
            for node, ip in sorted(nodes.items()):
                if node in known or not ip:
                    continue
                try:
                    fp = self._node_fingerprint(conn.call, node)
                except PveError as exc:
                    log.warning("no fingerprint for node %s of %s: %s", node, cid, exc.message)
                    continue
                spec["endpoints"].append({"host": ip, "port": pve.DEFAULT_PORT, "node": node, "fingerprint": fp})
                changed = True
                log.info("connection %s: endpoint %s (%s) added", cid, ip, node)
            if sorted(nodes) != sorted(spec.get("nodes", [])):
                spec["nodes"] = sorted(nodes)
                changed = True
            if cluster and spec.get("cluster") != cluster:
                spec["cluster"], spec["kind"] = cluster, "cluster"
                changed = True
            if changed:
                self.file.save(data)

    @staticmethod
    def _node_fingerprint(call, node):
        certs = call("GET", "/nodes/%s/certificates/info" % q(node)) or []
        by_name = {c.get("filename"): c.get("fingerprint") for c in certs}
        fp = by_name.get("pveproxy-ssl.pem") or by_name.get("pve-ssl.pem")
        if not fp:
            raise PveError(500, "kein Zertifikat gefunden")
        return pve.normalize_fingerprint(fp)

    def entry(self, cid):
        with self.lock:
            return self.cache.get(cid) or {}

    def resources(self, rtype=None):
        with self.lock:
            items = list(self.cache.items())
        return [dict(r, connection=cid) for cid, entry in items for r in entry.get("resources") or []
                if not rtype or r.get("type") == rtype]

    def guests(self):
        return [r for r in self.resources() if is_guest(r)]

    def node_owner(self, node):
        for cid, spec in self.specs().items():
            if node in (spec.get("nodes") or []):
                return cid
        return next((r["connection"] for r in self.resources("node") if r.get("node") == node), None)

    def vmid_owners(self, vmid):
        return {g["connection"] for g in self.guests() if int(g.get("vmid", -1)) == vmid}

    def node_info(self, node):
        cid = self.node_owner(node)
        return (self.entry(cid).get("nodeinfo") or {}).get(node, {}) if cid else {}

    # ----------------------------------------------------------------- tokens
    def _known_tokens(self, cid):
        return (self.secrets.load()["connections"].get(cid) or {}).get("users") or {}

    def user_token(self, cid, name, force=False):
        """(token id, secret) of a user on a connection; created on first use or with `force`."""
        uid = pve_user(name)
        tokenid = "%s!%s" % (uid, USER_TOKEN)
        secret = None if force else self._known_tokens(cid).get(uid)
        if secret:
            return tokenid, secret
        with self._cid_lock(cid):
            secret = None if force else self._known_tokens(cid).get(uid)  # created meanwhile?
            if secret:
                return tokenid, secret
            conn = self.connection(cid)
            desired = self.sso.desired_for_connection(cid)["users"].get(uid)
            if desired is None:
                raise ApiError(401, "Benutzer unbekannt")
            try:
                conn.call("GET", "/access/users/%s" % q(uid))
            except PveError as exc:
                if exc.status not in (400, 404, 500):
                    raise
                try:
                    conn.call("POST", "/access/users", self._user_params(uid, desired))
                except PveError:  # groups not mirrored yet: the next sync adds them
                    conn.call("POST", "/access/users", self._user_params(uid, desired, with_groups=False))
                    self.request_sync("user %s created on demand" % uid)
            return tokenid, self._new_token(conn, cid, uid)

    @staticmethod
    def _create_token(call, uid, name, comment):
        """Replaces the token `name` of a user and returns its secret."""
        path = "/access/users/%s/token/%s" % (q(uid), name)
        with contextlib.suppress(PveError):
            call("DELETE", path)
        return call("POST", path, {"privsep": 0, "comment": comment})["value"]

    def _new_token(self, conn, cid, uid):
        secret = self._create_token(conn.call, uid, USER_TOKEN, "PVE Cloud Appliance (SSO)")
        with self._secrets_of(cid) as sec:
            sec.setdefault("users", {})[uid] = secret
        return secret

    @staticmethod
    def _user_params(uid, spec, with_groups=True):
        p = {"userid": uid, "enable": spec["enable"], "comment": "PVE Cloud SSO",
             "firstname": spec.get("firstname") or None, "lastname": spec.get("lastname") or None,
             "email": spec.get("email") or None}
        if with_groups:
            p["groups"] = ",".join(spec["groups"])
        return p

    # ------------------------------------------------------------------- sync
    def request_sync(self, reason="change"):
        log.debug("sync requested: %s", reason)
        self._sync_wanted.set()

    def _sync_loop(self):
        last_full = 0.0
        while not self._stop.is_set():
            woke = self._sync_wanted.wait(timeout=30)
            if self._stop.is_set():
                return
            if not woke and time.monotonic() - last_full < self.SYNC_INTERVAL:
                continue
            time.sleep(0.3)  # debounce bursts of changes
            self._sync_wanted.clear()
            last_full = time.monotonic()
            try:
                self.sync_all()
            except Exception:  # noqa: BLE001
                log.exception("sync failed")

    def sync_all(self):
        conns = self.connections()
        futures = [self._pool.submit(self.sync_connection, cid) for cid in conns]
        for fut in futures:
            fut.result()

    def sync_connection(self, cid):
        conn = self.connections().get(cid)
        if conn is None:
            return None
        actions, errors = [], []
        with self._cid_lock(cid):
            try:
                self._sync(conn, cid, actions, errors)
            except PveError as exc:
                errors.append(exc.message)
        state = {"at": now(), "ok": not errors, "actions": actions[-50:], "errors": errors[-20:]}
        with self.lock:
            self.sync_state[cid] = state
        if errors:
            log.warning("sync %s: %d error(s): %s", cid, len(errors), "; ".join(errors[:3]))
        elif actions:
            log.info("sync %s: %s", cid, "; ".join(actions[:10]))
        if actions and self.on_synced:
            self.on_synced(cid)
        return state

    def _sync(self, conn, cid, actions, errors):
        call = conn.call
        desired = self.sso.desired_for_connection(cid)

        def attempt(label, fn):
            try:
                fn()
                actions.append(label)
            except PveError as exc:
                errors.append("%s: %s" % (label, exc.message))

        # realm
        if not any(d.get("realm") == REALM for d in call("GET", "/access/domains") or []):
            attempt("Realm %s angelegt" % REALM, lambda: call("POST", "/access/domains", dict(REALM_PARAMS, realm=REALM)))
        # roles
        roles = {r["roleid"]: set(filter(None, str(r.get("privs") or "").split(","))) for r in call("GET", "/access/roles") or []}
        known = roles.get("Administrator") or set()
        managed = set((self.secrets.load()["connections"].get(cid) or {}).get("roles") or [])
        for rid, privs in sorted(desired["roles"].items()):
            want = sorted(p for p in privs if not known or p in known)
            if rid not in roles:
                attempt("Rolle %s angelegt" % rid, lambda rid=rid, want=want: call("POST", "/access/roles", {"roleid": rid, "privs": ",".join(want)}))
            elif roles[rid] != set(want):
                attempt("Rolle %s aktualisiert" % rid, lambda rid=rid, want=want: call("PUT", "/access/roles/" + q(rid), {"privs": ",".join(want), "append": 0}))
        for rid in sorted(managed - set(desired["roles"])):
            if rid in roles:
                attempt("Rolle %s entfernt" % rid, lambda rid=rid: call("DELETE", "/access/roles/" + q(rid)))
        if managed != set(desired["roles"]):
            with self._secrets_of(cid) as sec:
                sec["roles"] = sorted(desired["roles"])
        # groups
        groups = {g["groupid"]: g for g in call("GET", "/access/groups") or []}
        for gid, comment in sorted(desired["groups"].items()):
            comment = comment or "PVE Cloud SSO"
            if gid not in groups:
                attempt("Gruppe %s angelegt" % gid, lambda gid=gid, c=comment: call("POST", "/access/groups", {"groupid": gid, "comment": c}))
            elif (groups[gid].get("comment") or "") != comment:
                attempt("Gruppe %s aktualisiert" % gid, lambda gid=gid, c=comment: call("PUT", "/access/groups/" + q(gid), {"comment": c}))
        # users (realm pvecloud only)
        existing = {u["userid"]: u for u in call("GET", "/access/users", {"full": 1}) or []
                    if str(u.get("userid", "")).endswith("@" + REALM)}
        svc = pve_user(SERVICE_USER)
        if svc in existing and existing[svc].get("comment") != self.owner_comment:
            attempt("Kennung der Appliance am Dienstkonto aktualisiert",
                    lambda: call("PUT", "/access/users/" + q(svc), {"comment": self.owner_comment}))
        for uid, spec in sorted(desired["users"].items()):
            cur = existing.get(uid)
            if cur is None:
                attempt("Benutzer %s angelegt" % uid, lambda uid=uid, spec=spec: call("POST", "/access/users", self._user_params(uid, spec)))
                continue
            cur_groups = cur.get("groups") or []
            if isinstance(cur_groups, str):
                cur_groups = [g for g in cur_groups.split(",") if g]
            # names/e-mail are informational on the host: only non-empty values are mirrored
            diff = (int(cur.get("enable", 1)) != spec["enable"] or sorted(cur_groups) != spec["groups"]
                    or any(spec[k] and (cur.get(k) or "") != spec[k] for k in ("firstname", "lastname", "email")))
            if diff:
                p = self._user_params(uid, spec)
                p.pop("userid")
                attempt("Benutzer %s aktualisiert" % uid, lambda uid=uid, p=p: call("PUT", "/access/users/" + q(uid), p))
        for uid in sorted(set(existing) - set(desired["users"]) - {svc}):
            attempt("Benutzer %s entfernt" % uid, lambda uid=uid: call("DELETE", "/access/users/" + q(uid)))
        for gid in sorted(groups):
            if gid.startswith(GROUP_PREFIX) and gid not in desired["groups"]:
                attempt("Gruppe %s entfernt" % gid, lambda gid=gid: call("DELETE", "/access/groups/" + q(gid)))
        # ACLs of managed principals
        have = {}
        for a in call("GET", "/access/acl") or []:
            if is_managed_principal(a.get("type"), str(a.get("ugid", ""))):
                have[(a["path"], a["type"], a["ugid"], a["roleid"])] = int(a.get("propagate", 1))
        want = {(p, k, u, r): prop for p, k, u, r, prop in desired["acls"]}
        for key, prop in sorted(want.items()):
            if have.get(key) == prop:
                continue
            path, kind, ugid, role = key
            params = {"path": path, "roles": role, "propagate": prop, ("users" if kind == "user" else "groups"): ugid}
            attempt("Berechtigung %s %s %s" % (path, ugid, role), lambda params=params: call("PUT", "/access/acl", params))
        for key in sorted(set(have) - set(want)):
            path, kind, ugid, role = key
            params = {"path": path, "roles": role, "delete": 1, ("users" if kind == "user" else "groups"): ugid}
            attempt("Berechtigung %s %s %s entfernt" % (path, ugid, role), lambda params=params: call("PUT", "/access/acl", params))
        # tokens: every active user needs one whose secret the appliance knows
        known_secrets = self._known_tokens(cid)
        current = {u["userid"]: u for u in call("GET", "/access/users", {"full": 1}) or []
                   if str(u.get("userid", "")).endswith("@" + REALM)}
        for uid, spec in sorted(desired["users"].items()):
            if not spec["enable"] or uid not in current:
                continue
            tokens = {t.get("tokenid") for t in current[uid].get("tokens") or []}
            if USER_TOKEN not in tokens or uid not in known_secrets:
                attempt("Token für %s erstellt" % uid, lambda uid=uid: self._new_token(conn, cid, uid))
        stale = set(known_secrets) - set(desired["users"])
        if stale:
            with self._secrets_of(cid) as sec:
                for uid in stale:
                    sec.get("users", {}).pop(uid, None)

    # -------------------------------------------------------- add / remove
    @staticmethod
    def probe(host, port):
        host = str(host or "").strip()
        if not re.fullmatch(r"[A-Za-z0-9.\-]{1,253}|[0-9A-Fa-f:]{2,39}", host):
            raise ApiError(400, "Ungültige Adresse")
        try:
            return pve.probe_certificate(host, port or pve.DEFAULT_PORT)
        except OSError as exc:
            raise ApiError(502, "%s:%s nicht erreichbar (%s)" % (host, port, exc)) from exc

    def add(self, host, port, fingerprint, auth, actor, name=None):
        host = str(host or "").strip()
        port = int(port or pve.DEFAULT_PORT)
        fingerprint = pve.normalize_fingerprint(fingerprint)
        log_lines = []
        call = self._bootstrap_call(host, port, fingerprint, auth)
        perms = (call("GET", "/access/permissions", {"path": "/"}) or {}).get("/") or {}
        missing = [p for p in ADMIN_PRIVS if not perms.get(p)]
        if missing:
            raise ApiError(403, "Das Konto braucht Administrator-Rechte auf „/“ (fehlt: %s)" % ", ".join(missing))
        status = call("GET", "/cluster/status") or []
        cluster = next((s for s in status if s.get("type") == "cluster"), None)
        nodes = [s for s in status if s.get("type") == "node"]
        local = next((n for n in nodes if n.get("local")), nodes[0] if nodes else None)
        if not local:
            raise ApiError(502, "Clusterstatus enthält keine Knoten")
        taken = {}
        for cid, spec in self.specs().items():
            for n in spec.get("nodes") or []:
                taken[n] = spec.get("name") or cid
        clash = sorted(n["name"] for n in nodes if n["name"] in taken)
        if clash:
            raise ApiError(409, "Knoten %s gehört bereits zur Verbindung „%s“. Knotennamen müssen im Inventar eindeutig sein."
                           % (", ".join(clash), taken[clash[0]]))
        endpoints = [{"host": host, "port": port, "node": local["name"], "fingerprint": fingerprint}]
        for n in nodes:
            if n is local or not n.get("ip"):
                continue
            try:
                endpoints.append({"host": n["ip"], "port": pve.DEFAULT_PORT, "node": n["name"],
                                  "fingerprint": self._node_fingerprint(call, n["name"])})
            except PveError as exc:
                log_lines.append("Endpunkt %s übersprungen: %s" % (n["name"], exc.message))
        # service account; its comment records which appliance manages the host (like a vCenter)
        svc = pve_user(SERVICE_USER)
        users = {u["userid"]: u for u in call("GET", "/access/users") or []}
        owner = OWNER_RE.search(str((users.get(svc) or {}).get("comment") or ""))
        if owner and owner.group(1) != self.instance_id:
            if not (auth or {}).get("takeover"):
                raise ApiError(409, "Dieser Host wird bereits von einer anderen PVE Cloud Appliance verwaltet "
                                    "(ID %s). Mit „Verwaltung übernehmen“ verliert die andere Appliance den Zugriff."
                               % owner.group(1), {"takeover": owner.group(1)})
            log_lines.append("Verwaltung von Appliance %s übernommen" % owner.group(1))
        if not any(d.get("realm") == REALM for d in call("GET", "/access/domains") or []):
            call("POST", "/access/domains", dict(REALM_PARAMS, realm=REALM))
            log_lines.append("Realm %s angelegt" % REALM)
        if svc not in users:
            call("POST", "/access/users", {"userid": svc, "comment": self.owner_comment})
            log_lines.append("Dienstkonto %s angelegt" % svc)
        else:
            call("PUT", "/access/users/%s" % q(svc), {"comment": self.owner_comment})
        call("PUT", "/access/acl", {"path": "/", "users": svc, "roles": "Administrator", "propagate": 1})
        secret = self._create_token(call, svc, SERVICE_TOKEN, "PVE Cloud Appliance")
        log_lines.append("Token %s erstellt" % SERVICE_TOKENID)
        version = (call("GET", "/version") or {}).get("version")
        label = (str(name or "").strip() or (cluster or {}).get("name") or local["name"])[:64]
        with self.file.lock:
            data = self.file.load()
            base = slugify(label)
            cid, i = base, 2
            while cid in data["connections"]:
                cid, i = "%s-%d" % (base, i), i + 1
            data["connections"][cid] = {
                "id": cid, "name": label, "kind": "cluster" if cluster else "host",
                "cluster": (cluster or {}).get("name"), "endpoints": endpoints,
                "nodes": sorted(n["name"] for n in nodes), "added": now(), "added_by": actor, "version": version,
            }
            with self._secrets_of(cid) as sec:
                sec.clear()
                sec["service"] = {"tokenid": SERVICE_TOKENID, "secret": secret}
            self.file.save(data)
        log.info("connection %s (%s) added by %s", cid, host, actor)
        self.refresh(cid)
        state = self.sync_connection(cid) or {}
        return {"id": cid, "log": log_lines + state.get("actions", []), "errors": state.get("errors", [])}

    @staticmethod
    def _bootstrap_call(host, port, fingerprint, auth):
        kind = (auth or {}).get("type")
        if kind == "token":
            tokenid = str(auth.get("tokenid") or "").strip()
            secret = str(auth.get("secret") or "").strip()
            if not re.fullmatch(r"[^\s!@]+@[^\s!@]+![A-Za-z][A-Za-z0-9._-]*", tokenid) or not secret:
                raise ApiError(400, "Token-ID im Format benutzer@realm!name und Geheimnis angeben")
            header = pve.token_header(tokenid, secret)
            return lambda m, p, params=None: pve.request(host, port, fingerprint, m, p, params, auth=header)
        if kind != "password":
            raise ApiError(400, "Anmeldeart fehlt")
        username = str(auth.get("username") or "root@pam").strip()
        password = str(auth.get("password") or "")
        try:
            res = pve.request(host, port, fingerprint, "POST", "/access/ticket", {"username": username, "password": password})
            if res.get("NeedTFA") or str(res.get("ticket", "")).startswith("PVE:!tfa!"):
                otp = re.sub(r"\s+", "", str(auth.get("otp") or ""))
                if not otp:
                    raise ApiError(400, "Für %s ist eine Zwei-Faktor-Anmeldung aktiv: bitte den TOTP-Code angeben" % username)
                res = pve.request(host, port, fingerprint, "POST", "/access/ticket",
                                  {"username": username, "tfa-challenge": res["ticket"], "password": "totp:" + otp})
        except PveError as exc:
            if exc.status == 401:  # not passed on: 401 means the end of the appliance session to the browser
                raise ApiError(400, "Anmeldung an %s fehlgeschlagen: Benutzername oder Passwort falsch" % host) from exc
            raise ApiError(exc.status, exc.message) from exc
        ticket, csrf = res["ticket"], res["CSRFPreventionToken"]
        return lambda m, p, params=None: pve.request(host, port, fingerprint, m, p, params, cookie=ticket, csrf=csrf)

    def rename(self, cid, name):
        name = str(name or "").strip()
        if not 1 <= len(name) <= 64:
            raise ApiError(400, "Name: 1–64 Zeichen")
        with self.file.lock:
            data = self.file.load()
            if cid not in data["connections"]:
                raise ApiError(404, "Verbindung nicht gefunden")
            data["connections"][cid]["name"] = name
            self.file.save(data)

    def remove(self, cid, cleanup=True):
        conn = self.connection(cid)
        out = []
        with self._cid_lock(cid):  # no sync or new user token meanwhile
            if cleanup:
                try:
                    self._cleanup(conn.call, cid, out)
                except PveError as exc:
                    out.append("Bereinigung unvollständig: %s" % exc.message)
            for file in (self.file, self.secrets):
                with file.lock:
                    data = file.load()
                    data["connections"].pop(cid, None)
                    file.save(data)
        with self.lock:
            self.cache.pop(cid, None)
            self.sync_state.pop(cid, None)
        log.info("connection %s removed (%s)", cid, "; ".join(out) or "-")
        return out

    def _cleanup(self, call, cid, out):
        """Removes everything the appliance created on a host, the service account last."""
        def delete(kind, ident, label):
            call("DELETE", "/access/%s/%s" % (kind, q(ident)))
            out.append("%s %s entfernt" % (label, ident))

        svc = pve_user(SERVICE_USER)
        for u in call("GET", "/access/users") or []:
            if is_managed_principal("user", u["userid"]) and u["userid"] != svc:
                delete("users", u["userid"], "Benutzer")
        for g in call("GET", "/access/groups") or []:
            if is_managed_principal("group", g["groupid"]):
                delete("groups", g["groupid"], "Gruppe")
        roles = set((self.secrets.load()["connections"].get(cid) or {}).get("roles") or [])
        existing = {r["roleid"] for r in call("GET", "/access/roles") or []}
        used = {a.get("roleid") for a in call("GET", "/access/acl") or []
                if not is_managed_principal(a.get("type"), str(a.get("ugid", "")))}
        for rid in sorted(roles & existing - used):
            delete("roles", rid, "Rolle")
        delete("domains", REALM, "Realm")
        delete("users", svc, "Dienstkonto")

    # ------------------------------------------------------------- placement
    def placement(self, gtype="qemu", cores=1, memory=1024, disk=0, storage=None, allowed_nodes=None):
        """Ranks online nodes for a new guest (memory/CPU headroom, KVM, storage)."""
        need = int(memory) * 1024 * 1024
        storages = {}
        for s in self.resources("storage"):
            if s.get("status") == "available":
                storages.setdefault(s.get("node"), {})[s.get("storage")] = s
        out = []
        for n in self.resources("node"):
            node = n.get("node")
            if n.get("status") != "online" or (allowed_nodes is not None and node not in allowed_nodes):
                continue
            info = self.node_info(node)
            maxmem, mem = n.get("maxmem") or 0, n.get("mem") or 0
            free = maxmem - mem
            cpu = float(n.get("cpu") or 0)
            reasons = []
            ok = True
            if storage and storage not in storages.get(node, {}):
                ok = False
                reasons.append("Speicher „%s“ nicht verfügbar" % storage)
            elif storage:
                st = storages[node][storage]
                avail = (st.get("maxdisk") or 0) - (st.get("disk") or 0)
                if disk and avail < int(disk) * 1024 ** 3:
                    ok = False
                    reasons.append("zu wenig Platz auf „%s“" % storage)
            if free < need:
                ok = False
                reasons.append("zu wenig freier Arbeitsspeicher")
            if int(cores) > int(n.get("maxcpu") or 0):
                reasons.append("mehr vCPU als physische Kerne")
            kvm = info.get("hvm")
            if gtype == "qemu" and kvm is False:
                reasons.append("keine Hardware-Virtualisierung (VM wird emuliert)")
            after = (free - need) / maxmem if maxmem else 0
            score = round(after * 60 + (1 - min(cpu, 1)) * 30 + (10 if (gtype != "qemu" or kvm) else 0), 1) if ok else -1
            out.append({
                "node": node, "connection": n["connection"], "score": score, "fits": ok, "reasons": reasons,
                "mem_free": free, "maxmem": maxmem, "cpu": cpu, "maxcpu": n.get("maxcpu"), "kvm": kvm,
            })
        out.sort(key=lambda x: (-x["score"], x["node"]))
        return out

    # ---------------------------------------------------------------- status
    def status(self):
        out = []
        conns = self.connections()
        for cid, spec in sorted(self.specs().items(), key=lambda x: x[1].get("name", x[0]).lower()):
            entry = self.entry(cid)
            res = entry.get("resources") or []
            conn = conns.get(cid)
            out.append({
                "id": cid, "name": spec.get("name"), "kind": spec.get("kind"), "cluster": spec.get("cluster"),
                "nodes": [{"node": r.get("node"), "status": r.get("status"), "connection": cid,
                           "kvm": (entry.get("nodeinfo") or {}).get(r.get("node"), {}).get("hvm")}
                          for r in res if r.get("type") == "node"],
                "endpoints": [dict(e, active=(conn is not None and conn.last_endpoint is not None
                                              and conn.last_endpoint.host == e["host"])) for e in spec.get("endpoints", [])],
                "guests": sum(map(is_guest, res)),
                "version": entry.get("version") or spec.get("version"),
                "ok": entry.get("ok"), "error": entry.get("error"), "checked": entry.get("checked"),
                "sync": self.sync_state.get(cid), "added": spec.get("added"), "added_by": spec.get("added_by"),
            })
        return out

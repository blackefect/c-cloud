"""Designs of the console: own ones and the one that is shown to everybody.

A design consists of the values the browser has calculated for the variables of app.css (`light`, `dark`) and of the
choices they come from (`spec`, for the editor). Stored in secrets.json, section "designs"; "default" is a copy of the
design for everybody, which is part of the public configuration and therefore also dresses the login page.
"""

import re
import secrets

from common import ApiError

NAME = re.compile(r"--[a-z0-9-]{1,40}")
VALUE = re.compile(r"[A-Za-z0-9 #.,%()\"'-]{1,300}")
ID = re.compile(r"[a-z0-9-]{1,40}")
MAX_DESIGNS = 60


def variables(value):
    ok = isinstance(value, dict) and len(value) <= 100 and all(
        NAME.fullmatch(k) and isinstance(v, str) and VALUE.fullmatch(v) and "url(" not in v.lower() for k, v in value.items())
    if not ok:
        raise ApiError(400, "Ungültige Angaben zum Design")
    return value


def cleaned(body):
    """A design with checked content; it ends up in a style sheet of every visitor."""
    name = re.sub(r"\s+", " ", str(body.get("name") or "")).strip()
    if not 1 <= len(name) <= 40:
        raise ApiError(400, "Der Name muss 1 bis 40 Zeichen haben", {"name": "1 bis 40 Zeichen"})
    spec = body.get("spec") or {}
    if not isinstance(spec, dict) or len(spec) > 20 or not all(
            re.fullmatch(r"[a-z]{1,20}", str(k)) and isinstance(v, (str, int)) and len(str(v)) <= 20 for k, v in spec.items()):
        raise ApiError(400, "Ungültige Angaben zum Design")
    return {"name": name, "spec": spec, "light": variables(body.get("light")), "dark": variables(body.get("dark"))}


class Plugin:
    routes = [
        ("GET", "/cloud/designs", "list"),
        ("POST", "/cloud/designs", "add"),
        ("PUT", "/cloud/designs/default", "set_default"),
        ("PUT", "/cloud/designs/([0-9a-f]+)", "change"),
        ("DELETE", "/cloud/designs/([0-9a-f]+)", "delete"),
    ]

    def __init__(self, app):
        self.vault = app.inv.secrets

    def stored(self):
        return self.vault.load().get("designs", {})

    def public(self):
        """config.json: design for everybody, None if there is no choice."""
        design = self.stored().get("default")
        return {"design": design and {k: design[k] for k in ("id", "name", "light", "dark")}}

    def _update(self, change):
        with self.vault.lock:
            data = self.vault.load()
            result = change(data.setdefault("designs", {}))
            self.vault.save(data)
        return result

    def list(self, req, user, _m, _body, _q):
        req.need(user, "Sys.Audit", "Sys.Modify")
        designs = self.stored()
        return {"default": (designs.pop("default", None) or {}).get("id"),
                "designs": sorted((dict(d, id=key) for key, d in designs.items()), key=lambda d: d["name"].casefold())}

    def _save(self, key, body):
        design = cleaned(body)

        def change(designs):
            if key and key not in designs:
                raise ApiError(404, "Dieses Design gibt es nicht mehr")
            if not key and len(designs) >= MAX_DESIGNS:
                raise ApiError(409, "Es sind höchstens %d eigene Designs möglich" % MAX_DESIGNS)
            did = key or secrets.token_hex(6)
            if any(d["name"].casefold() == design["name"].casefold() for i, d in designs.items() if i not in (did, "default")):
                raise ApiError(409, "Ein Design mit diesem Namen gibt es schon", {"name": "bereits vergeben"})
            designs[did] = design
            if designs.get("default", {}).get("id") == did:
                designs["default"] = dict(design, id=did)
            return dict(design, id=did)
        return self._update(change)

    def add(self, req, user, _m, body, _q):
        req.need(user, "Sys.Modify")
        return self._save(None, body)

    def change(self, req, user, m, body, _q):
        req.need(user, "Sys.Modify")
        return self._save(m.group(1), body)

    def delete(self, req, user, m, _body, _q):
        req.need(user, "Sys.Modify")

        def change(designs):
            if designs.pop(m.group(1), None) is None:
                raise ApiError(404, "Dieses Design gibt es nicht mehr")
            if designs.get("default", {}).get("id") == m.group(1):
                del designs["default"]
        self._update(change)
        return {"removed": True}

    def set_default(self, req, user, _m, body, _q):
        """Design for everybody: a complete one (also a supplied one, which only the browser knows) or None."""
        req.need(user, "Sys.Modify")
        design = body.get("design")
        if design is not None:
            if not isinstance(design, dict) or not ID.fullmatch(str(design.get("id"))):
                raise ApiError(400, "Ungültige Angaben zum Design")
            design = dict(cleaned(design), id=design["id"])

        def change(designs):
            if design:
                designs["default"] = design
            else:
                designs.pop("default", None)
        self._update(change)
        return {"default": design and design["id"]}

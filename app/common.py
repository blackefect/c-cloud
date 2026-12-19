"""Small helpers shared by the appliance modules (stdlib only)."""

import copy
import json
import os
import re
import secrets
import threading
import time


class ApiError(Exception):
    """Error that is reported to the browser as {message} with an HTTP status."""

    def __init__(self, status, message, errors=None):
        super().__init__(message)
        self.status = int(status)
        self.message = str(message)
        self.errors = errors


def latin1(text, limit=512):
    text = re.sub(r"[\r\n\x00-\x1f]+", " ", str(text or "")).strip()[:limit]
    return text.encode("latin-1", "replace").decode("latin-1")


def now():
    return int(time.time())


def random_token(nbytes=24):
    return secrets.token_urlsafe(nbytes)


class JsonFile:
    """A JSON document on disk: atomic writes (0600), mtime cache, deep copies.

    load() returns a private copy; modify it and pass it to save(). Use
    `with store.lock:` around load/modify/save sequences.
    """

    def __init__(self, path, default):
        self.path = path
        self.default = default
        self.lock = threading.RLock()
        self._cache = None
        self._stamp = None

    def _read(self):
        try:
            st = os.stat(self.path)
        except FileNotFoundError:
            return copy.deepcopy(self.default)
        stamp = (st.st_mtime_ns, st.st_size)
        if self._cache is not None and stamp == self._stamp:
            return self._cache
        with open(self.path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if not isinstance(data, dict):
            data = copy.deepcopy(self.default)
        for key, val in self.default.items():
            data.setdefault(key, copy.deepcopy(val))
        self._cache, self._stamp = data, stamp
        return data

    def load(self):
        with self.lock:
            return copy.deepcopy(self._read())

    def save(self, data):
        with self.lock:
            os.makedirs(os.path.dirname(self.path), exist_ok=True)
            tmp = "%s.%d.tmp" % (self.path, os.getpid())
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(data, fh, indent=1, sort_keys=True, ensure_ascii=False)
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, self.path)
            self._cache, self._stamp = None, None


def read_secret_file(path, nbytes=32):
    """Reads (or creates) a random binary key file with mode 0600."""
    try:
        with open(path, "rb") as fh:
            data = fh.read()
        if len(data) >= 16:
            return data
    except FileNotFoundError:
        pass
    os.makedirs(os.path.dirname(path), exist_ok=True)
    data = secrets.token_bytes(nbytes)
    fd = os.open(path + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "wb") as fh:
        fh.write(data)
    os.replace(path + ".tmp", path)
    return data


ID_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$")


def slugify(text, limit=32):
    s = str(text or "").lower()
    for a, b in (("ä", "ae"), ("ö", "oe"), ("ü", "ue"), ("ß", "ss")):
        s = s.replace(a, b)
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")[:limit].rstrip("-")
    return s or "x"

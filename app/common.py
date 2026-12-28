"""Small helpers shared by the appliance modules (stdlib only)."""

import contextlib
import copy
import json
import os
import re
import secrets
import tempfile
import threading
import time
import urllib.parse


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


def q(text):
    """One URL path segment."""
    return urllib.parse.quote(str(text), safe="")


def truthy(value):
    """Booleans from forms and JSON: 1, "1", True, "true", "yes", "on"."""
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def version_key(text):
    """Sort key of a version number."""
    return tuple(int(n) for n in str(text).split("."))


def write_file(path, data, mode=0o600):
    """Replaces a file atomically (a crash leaves the old or the new content, never a mix)."""
    folder = os.path.dirname(path)
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".tmp-")
    try:
        os.fchmod(fd, mode)
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.unlink(tmp)
        raise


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
            write_file(self.path, json.dumps(data, indent=1, sort_keys=True, ensure_ascii=False).encode("utf-8"))
            self._cache = self._stamp = None


def read_secret_file(path, nbytes=32):
    """Reads (or creates) a random binary key file with mode 0600."""
    try:
        with open(path, "rb") as fh:
            data = fh.read()
        if len(data) >= nbytes:
            return data
    except FileNotFoundError:
        pass
    data = secrets.token_bytes(nbytes)
    write_file(path, data)
    return data


def slugify(text, limit=32):
    s = str(text or "").lower()
    for a, b in (("ä", "ae"), ("ö", "oe"), ("ü", "ue"), ("ß", "ss")):
        s = s.replace(a, b)
    s = re.sub(r"[^a-z0-9]+", "-", s).strip("-")[:limit].rstrip("-")
    return s or "x"

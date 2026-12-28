"""Entry point of the container: starts the version of the appliance that was installed last.

The image contains one version (/app). Updates from the user interface (updates.py) are stored below
/data/software/<version>/, state.json next to them says which one runs. This file always comes from the
image, whatever version it starts, so it does as little as possible:

* A version that does not come up twice in a row is given up for the one before. Docker restarts the
  container after a crash; a version that hangs is ended by the alarm, which survives exec().
* After deploy.sh (it changes PVE_CLOUD_DEPLOYED) or with a newer image the version of the image runs.
"""

import logging
import os
import re
import signal
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)  # python3 -I does not add the script directory

from common import JsonFile, version_key  # noqa: E402  pylint: disable=wrong-import-position

ATTEMPTS = 2
START_LIMIT = 120  # seconds
STATE = {"active": None, "previous": None, "starts": 0, "deployed": "", "offer": None, "failed": None, "updated": None}

log = logging.getLogger("pve-cloud")


def software(state_dir):
    """(folder of the installed versions, their state)"""
    folder = os.path.join(state_dir, "software")
    return folder, JsonFile(os.path.join(folder, "state.json"), STATE)


def constant(folder, name):
    """Value of a constant in the server.py of a version, None if there is no usable one."""
    try:
        with open(os.path.join(folder, "server.py"), "r", encoding="utf-8") as fh:
            m = re.search(r'^%s = "?(\d{1,4}(?:\.\d{1,4}){0,3})"?(?:  #.*)?$' % name, fh.read(), re.M)
        return m and m.group(1)
    except (OSError, ValueError):
        return None


def deployed():
    return os.environ.get("PVE_CLOUD_DEPLOYED", "")


def choose(state_dir, image=HERE):
    """Folder of the version to start."""
    folder, file = software(state_dir)
    try:
        state = file.load()
        before = dict(state)
    except ValueError as exc:
        log.error("%s: %s", file.path, exc)
        state, before = dict(STATE), None
    if state["deployed"] != deployed():
        state.update(active=None, deployed=deployed())
    if state["active"] and state["starts"] >= ATTEMPTS:
        log.error("version %s does not start, going back to %s", state["active"], state["previous"] or "the version of the image")
        state.update(active=state["previous"], previous=None, starts=0, failed={"version": state["active"], "at": int(time.time())})
    path = os.path.join(folder, str(state["active"]))
    if state["active"] and constant(path, "VERSION") == state["active"] and version_key(state["active"]) > version_key(constant(image, "VERSION")):
        state["starts"] += 1
    else:
        path = image
        state.update(active=None, previous=None, starts=0)
    if state != before:
        file.save(state)
    return path


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s: %(message)s", stream=sys.stderr)
    try:
        path = choose(os.environ.get("PVE_CLOUD_STATE_DIR") or "/data")
    except Exception:  # noqa: BLE001 - the image can start, whatever is wrong with the data
        log.exception("cannot find out the installed version, starting the one of the image")
        path = HERE
    if path != HERE:
        signal.alarm(START_LIMIT)  # switched off by the server as soon as it is ready
    os.environ["PVE_CLOUD_LAUNCHER"] = os.path.abspath(__file__)
    os.execv(sys.executable, [sys.executable, "-I", os.path.join(path, "server.py")] + sys.argv[1:])


if __name__ == "__main__":
    main()

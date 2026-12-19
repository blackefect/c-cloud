"""Docker HEALTHCHECK: the appliance answers on its HTTPS port."""
import json
import os
import ssl
import sys
import urllib.request

port = int(os.environ.get("PVE_CLOUD_PORT") or 443)
ctx = ssl._create_unverified_context()  # self-signed certificate; local check only
try:
    with urllib.request.urlopen("https://127.0.0.1:%d/cloud/config.json" % port, context=ctx, timeout=4) as r:
        sys.exit(0 if r.status == 200 and "version" in json.load(r).get("data", {}) else 1)
except Exception:  # noqa: BLE001
    sys.exit(1)

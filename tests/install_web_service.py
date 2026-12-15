"""Install the authenticated DSP408 service on the C50 over SSH."""

import argparse
from base64 import b64encode
from functools import partial
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from http.cookies import SimpleCookie
import json
from pathlib import Path
import re
import ssl
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
from urllib.parse import urlencode

from run_c50 import remote, ssh
from run_web_live import install as install_ram_console, live_instance_marker
from run_web_preview import API_PATH, PROJECT, cleanup
from run_web_service import CONTROL_COMMAND, EMPTY_STATUS_SAMPLE, FIRST_ADMIN, SERVICE_BASE, packed_spec, service_archive


LISTEN = "192.168.0.2"
HTTP_PORT = 8080
HTTPS_PORT = 8443
INIT = "/etc/init.d/dsp408"
SNAPSHOT = "/initial-status.json"
INSTALL_FILES = rf"""
set -eu
umask 077
for file in {SERVICE_BASE} {INIT} {CONTROL_COMMAND}; do
    if [ -e "$file" ] || [ -L "$file" ]; then
        printf 'The installation path %s is already in use.\n' "$file" >&2
        exit 1
    fi
done
stage="$(mktemp -d {SERVICE_BASE}.new.XXXXXXXX)"
published=0
linked=0
discard() {{
    rm -rf -- "$stage"
    if [ "$linked" = 1 ]; then
        rm -f -- {CONTROL_COMMAND}
    fi
    if [ "$published" = 1 ]; then
        rm -f -- {INIT}
        rm -rf -- {SERVICE_BASE}
    fi
}}
trap discard EXIT
trap 'exit 1' HUP INT TERM
(
    cd "$stage"
    tar -xf -
    chmod 755 www www/cgi-bin www/cgi-bin/dsp init.dsp408 dsp408-page
    find www -maxdepth 1 -type f -exec chmod 644 {{}} +
    find www -maxdepth 1 -type f -exec touch -m {{}} +
    chmod 600 httpd.auth server.key
    sh -n init.dsp408
    sh -n dsp408-page
    sh -n www/cgi-bin/dsp
    ./dsp408-info --capabilities >/dev/null
    if [ -f usb-required ] && ! ./dsp408-info --help | grep -q -- '--cgi --usb-device'; then
        printf '%s\n' 'The configured USB devices require a USB-enabled DSP408 binary.' >&2
        exit 1
    fi
    sh -n dspctl
    ./dspctl --help >/dev/null
)
mv "$stage" {SERVICE_BASE}
published=1
cp -p {SERVICE_BASE}/init.dsp408 {INIT}
ln -sT {SERVICE_BASE}/dspctl {CONTROL_COMMAND}
linked=1
trap - EXIT HUP INT TERM
"""


def fetch(path, *, context=None, authorization=None, method="GET", limit=128 * 1024, require_no_store=False,
          listen=LISTEN, http_port=HTTP_PORT, https_port=HTTPS_PORT):
    port = https_port if context is not None else http_port
    headers = {"Host": f"{listen}:{port}"}
    if authorization is not None:
        headers["Authorization"] = authorization
    if path.startswith(API_PATH):
        headers["X-HTTP-Method-Override"] = method
    connection = (HTTPSConnection(listen, port, timeout=5, context=context)
                  if context is not None else HTTPConnection(listen, port, timeout=5))
    try:
        connection.request(method, path, headers=headers)
        response = connection.getresponse()
        if require_no_store:
            policy = response.getheader("Cache-Control", "").lower().split(",")
            if "no-store" not in (directive.strip() for directive in policy):
                raise ValueError(f"Missing Cache-Control: no-store for {path}")
        return response.status, response.read(limit)
    finally:
        connection.close()


def running_ram_console():
    try:
        status, page = fetch("/")
    except ConnectionRefusedError:
        return None
    match = re.search(rb'data-live-instance="(dsp408-live\.[A-Za-z0-9]{8})"', page)
    if status != 200 or not match or b'data-live-console="true"' not in page:
        raise ValueError("Port 8080 is occupied by a service other than the RAM live console.")
    directory = "/tmp/" + match.group(1).decode()
    live_instance_marker(directory)
    status, sample = fetch(SNAPSHOT)
    if status != 200:
        raise ValueError("The existing RAM console has no status snapshot.")
    return directory, sample


def verify_service(sample, context, authorization, *, expected_spec=None, devices=None, accounts=False,
                   listen=LISTEN, http_port=HTTP_PORT, https_port=HTTPS_PORT):
    get = partial(fetch, listen=listen, http_port=http_port, https_port=https_port)
    authenticated = partial(get, context=context, authorization=authorization)
    console = authenticated if accounts else get
    marker = f'data-live-edit-port="{https_port}"'.encode()
    for attempt in range(18):
        try:
            status, html = console("/")
            if status != 200 or marker not in html:
                raise ValueError("The service did not return the installed DSP408 console.")
            login_status, _ = get("/", context=context)
        except ConnectionRefusedError:
            time.sleep(0.4)
        else:
            if login_status != 401:
                raise ValueError("The HTTPS console did not require a login.")
            break
    else:
        raise ValueError("The persistent DSP408 web service did not start.")
    if accounts:
        standalone = partial(fetch, listen=listen, https_port=443, context=context)
        if (standalone("/")[0] != 200 or standalone(f"{API_PATH}/account/session")[0] != 401 or
                standalone(f"{API_PATH}/devices")[0] != 401 or standalone(SNAPSHOT)[0] != 401):
            raise ValueError("The standalone account console failed its authentication check.")
    else:
        if get(SNAPSHOT) != (200, sample) or get(API_PATH, method="POST")[0] != 405:
            raise ValueError("The HTTP console failed its read-only check.")
        status, body = get(API_PATH)
        if status != 200 or json.loads(body).get("write_enabled") is not False:
            raise ValueError("The HTTP API did not report read-only access.")
    if authenticated(SNAPSHOT) != (200, sample):
        raise ValueError("The HTTPS console did not accept the provisioned login.")
    status, body = authenticated(API_PATH)
    if status != 200 or json.loads(body).get("write_enabled") is not True:
        raise ValueError("The authenticated API did not report write access.")
    if authenticated(f"{API_PATH}/capabilities")[0] != 200:
        raise ValueError("The authenticated API did not return capabilities.")
    if devices is not None:
        status, body = console(f"{API_PATH}/devices")
        expected = ["default", *(item["id"] for item in devices)]
        if status != 200 or [item["id"] for item in json.loads(body)["devices"]] != expected:
            raise ValueError("The configured device registry was not served.")
    if expected_spec is None:
        expected_spec = packed_spec((PROJECT / "web" / "openapi.json").read_bytes())
    if console("/openapi.json", limit=len(expected_spec) + 1) != (200, expected_spec):
        raise ValueError("The console did not return the matching OpenAPI document.")


def service_access(credentials):
    access_file = credentials / "DSP408-access.txt"
    prefix = "Password: "
    if not access_file.exists():
        # Accept the credential file written by older German-language installers.
        access_file = credentials / "DSP408-Zugang.txt"
        prefix = "Passwort: "
    password = next((line.removeprefix(prefix) for line in access_file.read_text().splitlines()
                     if line.startswith(prefix)), "")
    if not password:
        raise ValueError("No password was found to check the new login.")
    return ssl.create_default_context(cafile=credentials / "ca.pem"), "Basic " + b64encode(f"dsp:{password}".encode()).decode()


def verify_control_state(response):
    state = json.loads(response)
    if not isinstance(state, dict) or state.get("state") not in ("ready", "syncing", "offline"):
        raise ValueError("The SSH DSP control command did not report a valid connection state.")


def verify_first_admin(context):
    connection = HTTPSConnection(LISTEN, 443, context=context, timeout=8)
    headers = {"Host": LISTEN, "Origin": f"https://{LISTEN}", "X-HTTP-Method-Override": "POST",
               "Content-Type": "application/x-www-form-urlencoded"}
    try:
        body = urlencode({"username": FIRST_ADMIN, "password": FIRST_ADMIN})
        connection.request("POST", f"{API_PATH}/account/login", body, headers)
        response = connection.getresponse()
        cookie = SimpleCookie(response.getheader("Set-Cookie", "")).get("dsp408_session")
        payload = response.read(128 * 1024)
        if response.status != 200 or not cookie or json.loads(payload).get("role") != "admin":
            raise ValueError("The initial administrator login failed.")
        connection.request("POST", f"{API_PATH}/account/logout", "",
                           headers | {"Cookie": f"{cookie.key}={cookie.value}"})
        response = connection.getresponse()
        response.read()
        if response.status != 200:
            raise ValueError("The initial administrator session could not be signed out.")
    finally:
        connection.close()


def install(router, binary, sample, credentials, *, devices=(), accounts=False):
    context, authorization = service_access(credentials)
    archive = service_archive(binary, sample, credentials / "server.crt", credentials / "server.key",
                              (credentials / "password.hash").read_text().strip(), devices=devices, accounts=accounts)
    old = running_ram_console()
    moved_console = False
    try:
        with TemporaryDirectory(prefix="dsp408-install-ssh-") as temporary:
            control = Path(temporary) / "control"
            subprocess.run(ssh(control) + ["-M", "-N", "-f", "-o", "ControlPersist=no", "--", router],
                           stdin=subprocess.DEVNULL, check=True, timeout=15, start_new_session=True)
            installed = False
            try:
                remote(control, router, INSTALL_FILES, input=archive, timeout=20)
                installed = True
                if old:
                    # The preview cleanup closes this control master.
                    if not cleanup(control, router, old[0]):
                        raise RuntimeError("Could not stop the RAM live console.")
                    moved_console = True
                    subprocess.run(ssh(control) + ["-M", "-N", "-f", "-o", "ControlPersist=no", "--", router],
                                   stdin=subprocess.DEVNULL, check=True, timeout=15, start_new_session=True)
                remote(control, router, f"{INIT} start", timeout=12)
                verify_service(EMPTY_STATUS_SAMPLE if sample is None else sample, context, authorization,
                               devices=devices, accounts=accounts)
                if accounts:
                    verify_first_admin(context)
                state = remote(control, router, f"{CONTROL_COMMAND} connection", stdout=subprocess.PIPE, timeout=8)
                verify_control_state(state.stdout)
                remote(control, router, f"{INIT} enable && {INIT} enabled", timeout=10)
            except BaseException:
                if installed:
                    restore = (f"{INIT} stop || true; {INIT} disable || true; "
                               f"rm -f -- {INIT} {CONTROL_COMMAND}; rm -rf -- {SERVICE_BASE}")
                    if control.exists():
                        remote(control, router, restore, timeout=12)
                    else:
                        subprocess.run(["ssh", "-T", "-o", "BatchMode=yes", "--", router, restore],
                                       check=True, timeout=12)
                raise
            finally:
                if control.exists():
                    subprocess.run(ssh(control) + ["-O", "exit", "--", router], check=True, timeout=8)
    except BaseException:
        if old and moved_console:
            install_ram_console(router, binary, old[1], console=True)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--router", default="archer-c50")
    parser.add_argument("--binary", type=Path, default=PROJECT / "build/openwrt/dsp408-info")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--sample", type=Path, help="saved FIR408 V0113P status for the settings cache")
    mode.add_argument("--link-editor", action="store_true", help="install checked LAN link editing without a settings cache")
    parser.add_argument("--credentials", type=Path, required=True)
    parser.add_argument("--devices", type=Path, help="JSON file with additional configured DSPs")
    parser.add_argument("--accounts", action="store_true", help="install standalone HTTPS with the initial admin account")
    args = parser.parse_args()
    try:
        sample = args.sample.read_bytes() if args.sample else None
        devices = json.loads(args.devices.read_text(encoding="utf-8")) if args.devices else ()
        install(args.router, args.binary.read_bytes(), sample, args.credentials,
                devices=devices, accounts=args.accounts)
    except (OSError, ValueError, RuntimeError, HTTPException, subprocess.SubprocessError) as exc:
        print(f"Installation failed: {exc}", file=sys.stderr)
        return 1
    print("The DSP408 service is running and enabled at boot.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

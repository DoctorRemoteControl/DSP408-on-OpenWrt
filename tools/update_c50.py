"""Build and apply a committed DSP408 release to an existing OpenWrt service."""

import argparse
from functools import partial
from hashlib import sha256
from http.client import HTTPException
from io import BytesIO
from ipaddress import IPv4Address
import json
import os
from pathlib import Path
import re
import select
import shlex
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
from typing import NamedTuple


PROJECT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PROJECT / "tests"))
from install_web_service import (HTTP_PORT, HTTPS_PORT, INIT, LISTEN, SNAPSHOT, fetch,
                                 service_access, verify_control_state, verify_service)
from run_web_service import (CONTROL_COMMAND, SERVICE_BASE, STAGE_BASE, cgi_wrapper, console_files,
                             meter_paths, procd_script, unicast_address)


UPLOAD_PATH = re.compile(r"/tmp/dsp408-update\.[A-Za-z0-9]{8}")
PUBLIC_FILE = re.compile(r"www/[a-zA-Z0-9][a-zA-Z0-9._-]*")
ROOT_FILES = {"dsp408-info", "dsp408-wlan.sh", "dsp408-page", "dspctl"}
CGI_PATH = "www/cgi-bin/dsp"
CONFIG_FILES = {"init.dsp408", CGI_PATH, "usb-required"}
CGI_SIZE_LIMIT = 128 * 1024
INIT_SIZE_LIMIT = 128 * 1024
LISTENER_COMMAND = (b'    procd_open_instance "$instance"\n'
                    b'    procd_set_param command /usr/sbin/uhttpd -f -D -S -x /cgi-bin')
PAGE_OPTION = b' -i ".html=$base/dsp408-page"'
# The generated route shares the same body in both versions.
CGI_LEGACY_ROUTE = b'''    /v1/devices/*)
        route=${PATH_INFO#/v1/devices/}
        target=${route%%/*}
        [ "$scope" = '*' ] || [ "$scope" = "$target" ] || reject '403 Forbidden'
        case "$route" in
            */wlan-*) reject '404 Not Found' ;;
            */*) PATH_INFO="/v1/${route#*/}" ;;
            *)
                [ "$method" = GET ] || reject '405 Method Not Allowed' GET
                [ -z "${QUERY_STRING-}" ] || reject '400 Bad Request'
                PATH_INFO=/v1
                ;;
        esac
        export PATH_INFO
        export DSP408_DEVICE_SCOPE=1
        export DSP408_ACCOUNT_DEVICE="$target"
        case "$target" in
'''
CGI_SURFACE_ROUTE = CGI_LEGACY_ROUTE.replace(
    b''' || [ "$scope" = "$target" ]''', b''' || [ "$scope" = '@surface' ] || [ "$scope" = "$target" ]''', 1)

CGI_MANAGER_ROUTE = CGI_SURFACE_ROUTE.replace(
    b""" || [ "$scope" = '@surface' ]""", b""" || [ "$scope" = '@surface' ] || [ "$scope" = '@manager' ]""", 1)
CGI_REGISTRY = b"""        case "$scope" in
            '*') respond """
CGI_MANAGER_REGISTRY = CGI_REGISTRY.replace(b"'*')", b"'*'|'@manager')")


class Release(NamedTuple):
    revision: str
    files: dict[str, tuple[bytes, int]]


def build_release(project, ref, toolchain, https_port, *, usb=False):
    git = ["git", "-C", str(project)]
    revision = subprocess.check_output(
        [*git, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}"],
        text=True).strip()
    compiler = toolchain.resolve() / "bin/mipsel-openwrt-linux-musl-gcc"
    if not os.access(compiler, os.X_OK):
        raise ValueError(f"OpenWrt compiler not found: {compiler}")
    source = subprocess.check_output([*git, "archive", "--format=tar", revision])
    with TemporaryDirectory(prefix="dsp408-release-") as temporary:
        checkout = Path(temporary)
        with tarfile.open(fileobj=BytesIO(source)) as archive:
            archive.extractall(checkout, filter="data")
        subprocess.run(["make", "test"], cwd=checkout, check=True)
        subprocess.run(["make", "BUILD_DIR=build/openwrt", f"USB={int(usb)}", f"CC={compiler}",
                        "CFLAGS=-Os -flto -std=c11 -Wall -Wextra -Wpedantic", "LDFLAGS=-s"],
                       cwd=checkout, env=dict(os.environ, STAGING_DIR=str(toolchain.resolve())), check=True)
        location = "build/openwrt/usb" if usb else "build/openwrt"
        files = console_files(checkout / location / "dsp408-info", https_port, checkout)
    return release_with_manifest(revision, files)


def release_with_manifest(revision, files):
    files = {name: entry for name, entry in files.items() if name != "www/release.json"}
    digests = {name: sha256(body).hexdigest() for name, (body, _) in files.items()}
    manifest = {"git_commit": revision, "sha256": digests}
    files["www/release.json"] = ((json.dumps(manifest, sort_keys=True) + "\n").encode(), 0o644)
    return Release(revision, files)


def device_configuration(base, listen, http_port, https_port, instances, devices, *, page_handler=True):
    command = instances.get("meterd", {}).get("command", [])
    lock, socket = meter_paths(base)
    if (not isinstance(command, list) or command[:2] != [f"{base}/dsp408-info", "--meterd"] or
            command[4:6] != [lock, socket] or
            command[6:] not in ([], ["--meters-only"])):
        raise ValueError("Could not identify the installed primary DSP configuration")
    address, port = command[2:4]
    port = int(port)
    if not 1 <= port <= 65535:
        raise ValueError("Invalid port in the installed primary DSP configuration")
    address = unicast_address(address)
    wrapper = cgi_wrapper(base, address, port, listen, http_port, https_port, devices=devices)
    init = procd_script(base, listen, http_port, https_port, address, port,
                        meters_only=bool(command[6:]), devices=devices, page_handler=page_handler)
    usb = any(device["transport"] == "usb" for device in devices)
    return {"init.dsp408": (init.encode(), 0o755), CGI_PATH: (wrapper.encode(), 0o755),
            "usb-required": (b"1\n" if usb else b"0\n", 0o600)}


def surface_cgi_update(setup, base, *, managers):
    directory = f"{base}/www/cgi-bin"
    path = f"{base}/{CGI_PATH}"
    read_wrapper = " && ".join(shlex.join(command) for command in (
        ["test", "-d", directory], ["test", "!", "-L", directory],
        ["test", "-f", path], ["test", "!", "-L", path],
        ["head", "-c", str(CGI_SIZE_LIMIT + 1), "--", path],
    ))
    regenerate = "Use --devices with the complete existing device list to regenerate it."
    try:
        installed = subprocess.check_output([*setup, read_wrapper], timeout=8)
    except subprocess.CalledProcessError as exc:
        raise ValueError(f"Could not read the installed CGI wrapper. {regenerate}") from exc
    legacy_count = installed.count(CGI_LEGACY_ROUTE)
    surface_count = installed.count(CGI_SURFACE_ROUTE)
    manager_count = installed.count(CGI_MANAGER_ROUTE)
    if (len(installed) > CGI_SIZE_LIMIT or not installed.startswith(b"#!/bin/sh\nreject() {\n") or
            b"    export DSP408_ALLOWED_DEVICES=" not in installed or b" --account-scope " not in installed or
            b'''\n[ "$scope" = '*' ] || reject '403 Forbidden'\nexec ''' not in installed or
            legacy_count + surface_count + manager_count != 1 or
            installed.count(CGI_REGISTRY) != 1 - manager_count or
            installed.count(CGI_MANAGER_REGISTRY) != manager_count):
        raise ValueError(f"The installed CGI wrapper is not a recognized account wrapper. {regenerate}")
    target = CGI_MANAGER_ROUTE if managers else CGI_SURFACE_ROUTE
    registry = CGI_MANAGER_REGISTRY if managers else CGI_REGISTRY
    source = CGI_MANAGER_ROUTE if manager_count else CGI_SURFACE_ROUTE if surface_count else CGI_LEGACY_ROUTE
    updated = installed.replace(source, target, 1).replace(
        CGI_MANAGER_REGISTRY if manager_count else CGI_REGISTRY, registry, 1)
    return None if installed == updated else (updated, sha256(installed).hexdigest())


def page_listener_update(setup, init, page_handler):
    read_init = " && ".join(shlex.join(command) for command in (
        ["test", "-f", init], ["test", "!", "-L", init],
        ["head", "-c", str(INIT_SIZE_LIMIT + 1), "--", init],
    ))
    try:
        installed = subprocess.check_output([*setup, read_init], timeout=8)
    except subprocess.CalledProcessError as exc:
        raise ValueError("Could not read the installed listener init script") from exc
    if len(installed) > INIT_SIZE_LIMIT:
        raise ValueError("The installed listener init script exceeds the size limit")
    if not page_handler and PAGE_OPTION not in installed:
        return None
    continuation = b" \\\n"
    legacy = LISTENER_COMMAND + continuation
    current = LISTENER_COMMAND + PAGE_OPTION + continuation
    if (not installed.startswith(b"#!/bin/sh /etc/rc.common\n") or b"\nstart_listener() {\n" not in installed or
            installed.count(legacy) + installed.count(current) != 1):
        raise ValueError("The installed listener is not recognized. Use --devices with the complete existing "
                         "additional device list to regenerate it.")
    before, after = (legacy, current) if page_handler else (current, legacy)
    if after in installed:
        return None
    return installed.replace(before, after, 1), sha256(installed).hexdigest()


def package_release(files):
    for name in files:
        if name not in ROOT_FILES | CONFIG_FILES and (not PUBLIC_FILE.fullmatch(name) or name == "www" + SNAPSHOT):
            raise ValueError(f"Unexpected update file: {name}")
    if "dsp408-info" not in files:
        raise ValueError("Update contains no DSP408 binary")
    sums = "".join(f"{sha256(data).hexdigest()}  {name}\n" for name, (data, _) in files.items())
    listing = "".join(f"{name}\n" for name in files)

    output = BytesIO()
    with tarfile.open(fileobj=output, mode="w", format=tarfile.USTAR_FORMAT) as archive:
        contents = files | {"SHA256SUMS": (sums.encode(), 0o600), "UPDATE_FILES": (listing.encode(), 0o600)}
        for name, (data, mode) in contents.items():
            if not data:
                raise ValueError(f"Empty update file: {name}")
            item = tarfile.TarInfo(name)
            item.size = len(data)
            item.mode = mode
            archive.addfile(item, BytesIO(data))
    return output.getvalue()


def receive(pipe, timeout):
    if not select.select([pipe], [], [], timeout)[0]:
        raise TimeoutError("No response from the update transaction")
    return pipe.readline().decode("utf-8").strip()


def run_update(command, verify):
    """Keep the remote transaction open until the independent HTTP checks pass."""
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0) as process:
        first = ""
        try:
            first = receive(process.stdout, 45)
            if first != "READY":
                raise RuntimeError(first or "Update stopped before the new service was ready")
            verify()
            process.stdin.write(b"COMMIT\n")
        except BaseException:
            process.stdin.close()
            try:
                result = receive(process.stdout, 25) if first == "READY" else first
                process.wait(timeout=5)
            except (TimeoutError, subprocess.TimeoutExpired) as exc:
                process.kill()
                process.wait()
                raise RuntimeError("Router rollback could not be confirmed") from exc
            if result.startswith("ROLLBACK_FAILED"):
                raise RuntimeError(result)
            if first == "READY" and result != "ROLLED_BACK":
                raise RuntimeError("Router rollback could not be confirmed")
            if result == "ROLLED_BACK":
                print("The previous service version was restored.", file=sys.stderr)
            raise
        else:
            process.stdin.close()
            try:
                result = receive(process.stdout, 25)
                status = process.wait(timeout=5)
            except (TimeoutError, subprocess.TimeoutExpired) as exc:
                process.kill()
                process.wait()
                raise RuntimeError("Router commit could not be confirmed") from exc
            if result == "ROLLED_BACK":
                raise RuntimeError("Update did not finish in time. The previous service was restored.")
            if status != 0 or result != "COMMITTED":
                raise RuntimeError(result or "Router commit could not be confirmed")


def verify_web_files(files, get):
    page_handler = "dsp408-page" in files
    for name, (data, _) in files.items():
        if PUBLIC_FILE.fullmatch(name):
            path = "/" + name.removeprefix("www/")
            if get(path, limit=len(data) + 1, require_no_store=page_handler and name.endswith(".html")) != (200, data):
                raise ValueError(f"Unexpected content served for {name}")


def apply_release(args, release, *, devices=None):
    if devices is not None and "www/devices.html" not in release.files:
        raise ValueError("The selected release does not provide the device registry console")
    context, authorization = service_access(args.credentials)
    network = dict(listen=args.listen, http_port=args.http_port, https_port=args.https_port)
    get = partial(fetch, **network)
    setup = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o",
             "ServerAliveInterval=5", "-o", "ServerAliveCountMax=2", "--", args.router]
    base = args.stage_dir or SERVICE_BASE
    init = f"{base}/init.dsp408" if args.stage_dir else INIT
    lock, socket = meter_paths(base)
    marker_check = " && ".join(shlex.join(["test", "-f", f"{base}/{marker}"])
                               for marker in ("standalone-web", "accounts-enabled"))
    marker_status = subprocess.run([*setup, marker_check], timeout=8).returncode
    if marker_status not in (0, 1):
        raise ValueError("Could not check the installed account mode")
    accounts = marker_status == 0
    if accounts and "www/login.html" not in release.files:
        raise ValueError("The selected release does not provide the enabled account console")
    authenticated = partial(get, context=context, authorization=authorization)
    snapshot = authenticated(SNAPSHOT)
    if snapshot[0] != 200 or (not accounts and get(SNAPSHOT) != snapshot):
        raise ValueError("The existing DSP408 service did not accept HTTPS authentication")
    console = authenticated if accounts else get

    def service_instances():
        name = Path(init).name
        state = json.loads(subprocess.check_output(
            [*setup, shlex.join(["ubus", "call", "service", "list", json.dumps({"name": name})])],
            timeout=8))
        return state.get(name, {}).get("instances", {})

    if not args.stage_dir:
        subprocess.run([*setup, shlex.join([INIT, "enabled"])], check=True, timeout=10)
    page_handler = "dsp408-page" in release.files
    expected_cgi = expected_init = ""
    config = {}
    if devices is not None:
        config = device_configuration(base, args.listen, args.http_port, args.https_port, service_instances(),
                                      devices, page_handler=page_handler)
        if config["usb-required"][0] == b"1\n" and not args.usb:
            raise ValueError("The configured USB devices require --usb")
    else:
        migration = page_listener_update(setup, init, page_handler)
        if migration is not None:
            launcher, expected_init = migration
            config["init.dsp408"] = (launcher, 0o755)
        if accounts and "www/surface-operator.js" in release.files:
            migration = surface_cgi_update(setup, base, managers="www/account-functions.js" in release.files)
            if migration is not None:
                wrapper, expected_cgi = migration
                config[CGI_PATH] = (wrapper, 0o755)
    if config:
        release = release_with_manifest(release.revision, release.files | config)
    package = package_release(release.files)
    upload = subprocess.check_output(
        [*setup, "umask 077; mktemp -d /tmp/dsp408-update.XXXXXXXX"], text=True, timeout=12).strip()
    if not UPLOAD_PATH.fullmatch(upload):
        raise ValueError("The router returned an invalid upload path")
    archive = f"{upload}/release.tar"
    script = f"{upload}/update.sh"
    try:
        for path, data in ((archive, package), (script, (PROJECT / "tools/update_c50.sh").read_bytes())):
            subprocess.run([*setup, f"umask 077; cat > {shlex.quote(path)}"], input=data, check=True, timeout=20)
        cli_path = f"{base}/dspctl" if args.stage_dir else CONTROL_COMMAND
        transaction = ["sh", script, base, init, lock, archive,
                       "" if args.stage_dir else cli_path, expected_cgi, expected_init]
        command = [*setup, shlex.join(transaction)]

        def verify():
            verify_service(snapshot[1], context, authorization, expected_spec=release.files["www/openapi.json"][0],
                           devices=devices, accounts=accounts, **network)
            verify_web_files(release.files, console)
            instances = service_instances()
            added = [device["id"] for device in devices or ()]
            meters = [f"meterd-{device_id}" for device_id in added]
            listeners = ("standalone", "https") if accounts else ("http", "https")
            if not all(instances.get(name, {}).get("running") for name in (*listeners, "meterd", *meters)):
                raise ValueError("The web and configured meter services did not all start")
            if accounts and instances.get("http", {}).get("running"):
                raise ValueError("The unauthenticated HTTP console is still running")
            sockets = [socket, *(meter_paths(base, device_id)[1] for device_id in added)]
            readiness = " && ".join(shlex.join(["test", "-S", path]) for path in sockets)
            subprocess.run([*setup, f"for attempt in 1 2 3 4 5; do {readiness} && exit 0; sleep 1; done; exit 1"],
                           check=True, timeout=8)
            if "dspctl" in release.files:
                response = subprocess.check_output(
                    [*setup, shlex.join(["env", f"DSP408_LOCK_FILE={lock}", f"DSP408_METER_SOCKET={socket}",
                                         cli_path, "connection"])], timeout=8)
                verify_control_state(response)

        run_update(command, verify)
    finally:
        try:
            subprocess.run(
                [*setup, shlex.join(["rm", "-f", "--", archive, script]) + " && " + shlex.join(["rmdir", "--", upload])],
                check=True, timeout=10)
        except (OSError, subprocess.SubprocessError):
            print(f"Temporary update files are still present at {upload}.", file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--toolchain", type=Path, required=True)
    parser.add_argument("--ref", default="HEAD", help="committed Git revision")
    parser.add_argument("--build-only", action="store_true", help="build a local archive without connecting to the C50")
    parser.add_argument("--usb", action="store_true", help="build the USB-enabled DSP408 binary")
    parser.add_argument("--devices", type=Path, help="replace additional devices using a JSON file")
    parser.add_argument("--router", default="archer-c50", help="OpenSSH alias")
    parser.add_argument("--credentials", type=Path, default=Path.home() / ".local/share/dsp408/web-access")
    parser.add_argument("--listen", type=IPv4Address, default=IPv4Address(LISTEN))
    parser.add_argument("--http-port", type=int, default=HTTP_PORT)
    parser.add_argument("--https-port", type=int, default=HTTPS_PORT)
    parser.add_argument("--stage-dir", help="existing isolated test service directory on the C50")
    args = parser.parse_args()
    args.listen = str(args.listen)
    if not all(1 <= port <= 65535 for port in (args.http_port, args.https_port)) or args.http_port == args.https_port:
        parser.error("HTTP and HTTPS require distinct ports between 1 and 65535")
    if args.stage_dir and (not STAGE_BASE.fullmatch(args.stage_dir) or
                           {args.http_port, args.https_port} & {HTTP_PORT, HTTPS_PORT}):
        parser.error("a staging service requires its own directory and ports")
    if args.devices and args.build_only:
        parser.error("--devices uses the primary target of an installed service")
    try:
        devices = json.loads(args.devices.read_text(encoding="utf-8")) if args.devices else None
        if args.devices and not isinstance(devices, list):
            raise ValueError("Expected a JSON array of additional DSPs")
        release = build_release(PROJECT, args.ref, args.toolchain, args.https_port, usb=args.usb)
        if args.build_only:
            suffix = "-usb" if args.usb else ""
            target = PROJECT / "build/releases" / f"{release.revision}-{args.https_port}{suffix}.tar"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(package_release(release.files))
            print(target)
        else:
            apply_release(args, release, devices=devices)
            print(f"DSP408 service updated and verified ({release.revision[:12]}).")
    except (OSError, ValueError, RuntimeError, HTTPException, subprocess.SubprocessError) as exc:
        print(f"DSP408 update failed: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

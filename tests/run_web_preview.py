"""Serve the DSP408 web preview from C50 RAM using a local simulated DSP."""

import argparse
from http.client import HTTPConnection, HTTPException
from io import BytesIO
from ipaddress import IPv4Address
import json
from pathlib import Path
import re
import shlex
import signal
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
from threading import Thread
import time

from run_c50 import INTERRUPTS, bind_address, defer_interrupts, interrupt, remote, ssh


PROJECT = Path(__file__).resolve().parents[1]
REMOTE_DIR = re.compile(r"/tmp/dsp408-web\.[A-Za-z0-9]{8}")
DNS_LABEL = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
PREVIEW_MARKER = b'data-preview="true"'
UHTTPD = "/usr/sbin/uhttpd"
API_PATH = "/cgi-bin/dsp/v1"


def web_assets(project=PROJECT):
    web = project / "web"
    manifest = web / "console-ui.json"
    if manifest.is_file():
        names = json.loads(manifest.read_bytes())["sha256"].keys()
        if any(not re.fullmatch(r"[a-z0-9][a-z0-9.-]*", name) for name in names):
            raise ValueError("Expected flat filenames in the shared console manifest.")
        # Each full-console entry supplies its own index.html with host-specific flags.
        return ("openapi.json", manifest.name, *sorted(names - {"index.html"}))

    # Older releases predate the shared console export.
    modules = sorted(path.name for path in web.glob("*.js") if path.name != "live.js")
    styles = sorted(path.name for path in web.glob("*.css"))
    images = sorted(path.name for path in web.glob("*.svg"))
    extras = ("assistant-tools.json",) if (web / "assistant-tools.json").is_file() else ()
    return (*styles, *images, "openapi.json", *extras, *modules)


WEB_ASSETS = web_assets()


def instance_marker(directory):
    return f'data-preview-instance="{Path(directory).name}"'.encode()


def archive(binary, directory, address, mock_port, hosts):
    document = (PROJECT / "web/index.html").read_bytes()
    opening = b"<body " + PREVIEW_MARKER + b" " + instance_marker(directory)
    document, count = re.subn(rb"<body(?=[\s>])", opening, document, count=1)
    if count != 1:
        raise ValueError("The preview page has no body element.")

    allowed = "|".join(map(shlex.quote, hosts))
    executable = shlex.quote(f"{directory}/dsp408-info")
    target = shlex.join([address, str(mock_port)])
    lock = shlex.quote(f"{directory}/dsp408.lock")
    wrapper = f'''#!/bin/sh
case "${{HTTP_HOST-}}" in
    {allowed}) ;;
    *) printf 'Status: 403 Forbidden\\r\\nContent-Type: application/json\\r\\nCache-Control: no-store\\r\\n\\r\\n{{"ok":false,"error":"Host is not allowed."}}\\n'
       exit 0 ;;
esac
exec {executable} --cgi {target} "http://$HTTP_HOST" {lock}
'''

    return web_archive(binary, wrapper, document, (
        (name, (PROJECT / "web" / name).read_bytes()) for name in WEB_ASSETS
    ))


def web_archive(binary, wrapper, document, assets):
    payload = BytesIO()
    modified_at = int(time.time())
    with tarfile.open(fileobj=payload, mode="w", format=tarfile.USTAR_FORMAT) as bundle:
        for name, data, mode in (
            ("dsp408-info", binary, 0o700),
            ("www/cgi-bin/dsp", wrapper.encode(), 0o700),
            ("www/index.html", document, 0o600),
            *((f"www/{name}", data, 0o600) for name, data in assets),
        ):
            member = tarfile.TarInfo(name)
            member.size = len(data)
            member.mode = mode
            member.mtime = modified_at
            bundle.addfile(member, BytesIO(data))
    return payload.getvalue()


def start_preview(control, router, directory, listen, port, payload, *, assets=WEB_ASSETS):
    launch = shlex.join([UHTTPD, "-f", "-c", "/dev/null", "-D", "-S", "-x", "/cgi-bin",
                         "-t", "15", "-T", "15", "-n", "2", "-N", "20",
                         "-h", f"{directory}/www", "-p", f"{listen}:{port}"])
    # uhttpd checks the public read bit on static files and the execute bit on CGI.
    static_files = shlex.join(f"www/{name}" for name in ("index.html", *assets))
    remote(control, router,
           f"cd {directory} && umask 077 && mkdir -p www/cgi-bin && tar -xf - && "
           f"chmod 644 {static_files} && chmod 755 www/cgi-bin/dsp",
           input=payload, timeout=20)
    remote(control, router, f"{directory}/dsp408-info --help >/dev/null 2>&1", timeout=10)
    remote(control, router, f"""cd {directory} || exit 1
test -x {UHTTPD} || {{ echo 'uhttpd is unavailable.' >&2; exit 1; }}
trap '' HUP
{launch} </dev/null >uhttpd.log 2>&1 &
printf '%s\\n' "$!" >uhttpd.pid
""", timeout=10)


def ready(listen, port, hosts, directory):
    def get(path, host):
        connection = HTTPConnection(listen, port, timeout=2)
        try:
            connection.request("GET", path, headers={"Host": host})
            response = connection.getresponse()
            if response.status != 200:
                raise ValueError(f"GET http://{host}{path} returned HTTP {response.status}.")
            return response.read(65536)
        finally:
            connection.close()

    deadline = time.monotonic() + 8
    while True:
        try:
            page = get("/", hosts[0])
            break
        except (OSError, HTTPException) as exc:
            if time.monotonic() >= deadline:
                raise ValueError(f"HTTP preview is unreachable at http://{hosts[0]}/ ({exc}).") from exc
            time.sleep(0.2)

    if PREVIEW_MARKER not in page or instance_marker(directory) not in page:
        raise ValueError(f"http://{hosts[0]}/ did not return this preview. The port may be in use.")
    for name in WEB_ASSETS:
        if not get(f"/{name}", hosts[0]):
            raise ValueError(f"The preview asset {name} is empty.")
    for host in hosts:
        status = json.loads(get(f"{API_PATH}/status", host))
        if not isinstance(status, dict) or not status.get("channels"):
            raise ValueError(f"No simulated DSP channels returned for http://{host}/.")


def cleanup(control, router, directory):
    clean = True
    try:
        if directory is not None:
            remote(control, router, rf"""set -e
dir={directory}
if [ -f "$dir/uhttpd.pid" ]; then
    read -r pid < "$dir/uhttpd.pid"
    case "$pid" in ''|0|1|*[!0-9]*) exit 1 ;; esac
    owns_server() {{
        [ "$(readlink "/proc/$pid/exe" 2>/dev/null)" = {UHTTPD} ] &&
            {{ tr '\000' '\n' < "/proc/$pid/cmdline" | grep -Fxq -- "$dir/www"; }} 2>/dev/null
    }}
    if owns_server; then
        kill -TERM "$pid" || ! owns_server
        for attempt in 1 2 3; do
            owns_server || break
            sleep 1
        done
        if owns_server; then
            kill -KILL "$pid" || ! owns_server
            sleep 1
        fi
        if owns_server; then exit 1; fi
    fi
fi
rm -rf -- "$dir"
""", timeout=10)
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"Could not remove router preview {directory}: {exc}", file=sys.stderr)
        clean = False
    finally:
        if control.exists():
            try:
                subprocess.run(ssh(control) + ["-O", "exit", "--", router], check=True,
                               stdin=subprocess.DEVNULL, start_new_session=True, timeout=5)
            except (OSError, subprocess.SubprocessError) as exc:
                print(f"Could not stop the SSH control master: {exc}", file=sys.stderr)
                clean = False
    return clean


def preview(router, binary, listen, port, names):
    from web_mock import make_server

    hosts = tuple(dict.fromkeys((listen, *names)))
    if port != 80:
        hosts = tuple(f"{host}:{port}" for host in hosts)
    image = binary.read_bytes()
    status = 0
    with TemporaryDirectory(prefix="dsp408-web-ssh-") as temporary:
        control = Path(temporary) / "control"
        directory = None
        try:
            with defer_interrupts():
                subprocess.run(ssh(control) + ["-M", "-N", "-f", "-o", "ControlPersist=no",
                                                "-o", "ServerAliveInterval=5",
                                                "-o", "ServerAliveCountMax=2", "--", router],
                               stdin=subprocess.DEVNULL, check=True, start_new_session=True,
                               timeout=15)
            address = bind_address(control, router)
            with make_server(address, port=0) as mock:
                thread = Thread(target=mock.serve_forever, daemon=True)
                try:
                    with defer_interrupts():
                        thread.start()
                    with defer_interrupts():
                        candidate = remote(control, router, "mktemp -d /tmp/dsp408-web.XXXXXXXX",
                                           stdout=subprocess.PIPE, text=True,
                                           timeout=10).stdout.rstrip("\n")
                        if not REMOTE_DIR.fullmatch(candidate):
                            raise ValueError(f"Unexpected router preview path {candidate!r}.")
                        directory = candidate
                        payload = archive(image, directory, address, mock.server_address[1], hosts)
                        start_preview(control, router, directory, listen, port, payload)

                    try:
                        ready(listen, port, hosts, directory)
                    except (OSError, ValueError, HTTPException):
                        try:
                            remote(control, router, f"cat {directory}/uhttpd.log >&2", timeout=5)
                        except (OSError, subprocess.SubprocessError) as exc:
                            print(f"Could not read the uhttpd log: {exc}", file=sys.stderr)
                        raise

                    for host in hosts:
                        print(f"http://{host}/", flush=True)
                    print("DSP simulation is running. Press Ctrl+C to stop the preview.", flush=True)
                    while True:
                        signal.pause()
                finally:
                    with defer_interrupts():
                        if thread.ident is not None:
                            mock.shutdown()
                            thread.join()
        except SystemExit as exc:
            status = exc.code
        finally:
            with defer_interrupts():
                cleaned = cleanup(control, router, directory)
    return status if cleaned else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--router", default="archer-c50", help="OpenSSH host or alias")
    parser.add_argument("--binary", default=PROJECT / "build/openwrt/dsp408-info", type=Path,
                        help="prebuilt OpenWrt binary")
    parser.add_argument("--listen", default=IPv4Address("192.168.0.2"), type=IPv4Address,
                        help="router LAN IPv4 address")
    parser.add_argument("--port", default=8080, type=int, help="preview HTTP port")
    parser.add_argument("--name", default="archer-c50.lan", type=str.lower,
                        help="router hostname accepted by the preview")
    parser.add_argument("--alias", default=["dsp408.lan"], action="append", type=str.lower,
                        help="additional hostname accepted by the preview (default: dsp408.lan)")
    options = parser.parse_args()
    if (options.listen.is_unspecified or options.listen.is_multicast
            or options.listen == IPv4Address("255.255.255.255")):
        parser.error("--listen must be a unicast router IPv4 address")
    if not 1 <= options.port <= 65535:
        parser.error("--port must be between 1 and 65535")
    names = (options.name, *options.alias)
    for name in names:
        if len(name) > 253 or not all(DNS_LABEL.fullmatch(label) for label in name.split(".")):
            parser.error("--name and --alias must be DNS hostnames")

    for signum in INTERRUPTS:
        signal.signal(signum, interrupt)
    try:
        return preview(options.router, options.binary, str(options.listen), options.port, names)
    except (OSError, ValueError, HTTPException, subprocess.SubprocessError) as exc:
        print(f"Preview failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

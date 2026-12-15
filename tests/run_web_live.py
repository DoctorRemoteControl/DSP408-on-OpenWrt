"""Package a manual DSP408 web interface in OpenWrt RAM."""

import argparse
from datetime import datetime
from http.client import HTTPConnection, HTTPException
from ipaddress import IPv4Address, IPv6Address
import json
from math import isfinite
from pathlib import Path
import re
import shlex
import subprocess
import sys
from tempfile import TemporaryDirectory
import time

from run_c50 import remote, ssh
from run_web_preview import API_PATH, DNS_LABEL, PROJECT, WEB_ASSETS, cleanup, start_preview, web_archive


LIVE_DIR = re.compile(r"/tmp/dsp408-(?:live|web)\.[A-Za-z0-9]{8}")
METER_SAMPLE = "initial-meters.json"
STATUS_SAMPLE = "initial-status.json"
LIVE_ASSETS = ("live.js", "mini-settings.js", "mini-presets.js", "preset-directory.js", "workspace-fullscreen.js",
               "language.js", "i18n.js", "messages-console.js", "messages-settings.js", "messages-wlan.js", "messages-faders.js", "messages-surfaces.js",
               "level-leds.js", "meter-indicators.js", "test-tone.js", "settings-fields.js", "fader-precision.js", "db-steps.js", "theme.css", "style.css",
               "control-icons.css", "control-icons.svg", METER_SAMPLE)
CONSOLE_ASSETS = (*WEB_ASSETS, STATUS_SAMPLE)
CONSOLE_MARKER = b'data-live-console="true"'
STATUS_CHANNELS = ("InA", "InB", "InC", "InD", "Out1", "Out2", "Out3", "Out4",
                   "Out5", "Out6", "Out7", "Out8")
STATUS_TIMESTAMP = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
                              r"(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})")
LIVE_LOCK = "/tmp/dsp408-live-meters.lock"
HTTP_HOST = re.compile(r"(\[[0-9a-fA-F:.]+\]|[a-zA-Z0-9.-]+)(?::([0-9]{1,5}))?")


def live_instance_marker(directory: str) -> bytes:
    if not LIVE_DIR.fullmatch(directory):
        raise ValueError(f"Unexpected router live page path {directory!r}.")
    return f'data-live-instance="{Path(directory).name}"'.encode()


def valid_host(value: str) -> bool:
    match = HTTP_HOST.fullmatch(value)
    if not match:
        return False
    host, port = match.groups()
    if port is not None and not 1 <= int(port) <= 65535:
        return False
    if host.startswith("["):
        try:
            IPv6Address(host[1:-1])
        except ValueError:
            return False
        return True
    return len(host) <= 253 and all(DNS_LABEL.fullmatch(label) for label in host.lower().split("."))


def live_archive(binary: bytes, directory: str, address: str, port: int,
                 hosts: tuple[str, ...], sample: bytes, *, console: bool = False,
                 usb_device: str | None = None, usb_preset_writes: bool = False) -> bytes:
    marker = live_instance_marker(directory)
    target = IPv4Address(address)
    if target.is_unspecified or target.is_multicast or target == IPv4Address("255.255.255.255"):
        raise ValueError("DSP address must be a unicast IPv4 address.")
    if type(port) is not int or not 1 <= port <= 65535:
        raise ValueError("DSP port must be between 1 and 65535.")
    if not hosts or not all(valid_host(host) for host in hosts):
        raise ValueError("At least one valid HTTP Host must be allowlisted.")
    if usb_device is not None and (console or not re.fullmatch(r"/dev/hidraw[0-9]+", usb_device)):
        raise ValueError("Choose a local /dev/hidrawN device for the Live Meters page.")
    if usb_preset_writes and usb_device is None:
        raise ValueError("USB preset writes require a local USB DSP.")
    check_sample(sample, console=console)

    page = "index.html" if console else "live.html"
    label = "Live console" if console else "Live meter"
    if console:
        marker = CONSOLE_MARKER + b" " + marker
    if usb_device is not None:
        marker += b' data-usb-presets="true"'
    document = (PROJECT / "web" / page).read_bytes()
    document, count = re.subn(rb"<body(?=[\s>])", b"<body " + marker, document, count=1)
    if count != 1:
        raise ValueError(f"The live page {page} has no body element.")

    allowed = "|".join(map(shlex.quote, hosts))
    transport = ["--usb-device", usb_device] if usb_device is not None else [str(target), str(port)]
    command = shlex.join([f"{directory}/dsp408-info", "--cgi", *transport])
    origin = '"http://$HTTP_HOST"' if usb_preset_writes else "''"
    method_check = '''[ "${REQUEST_METHOD-}" = GET ] || reject '405 Method Not Allowed'
'''
    operation_check = "" if console else '''case "${PATH_INFO-}:${QUERY_STRING-}" in
    :op=meters|/v1:op=meters|/v1/meters:) ;;
    /v1/crossovers-json:|/v1/links-json:|/v1/gates-json:|/v1/output-compressors-json:|/v1/limiters-json:|/v1/test-tone:) ;;
    *) reject '404 Not Found' ;;
esac
'''
    if usb_device:
        mini_reads = """    /v1/capabilities:|/v1/channel-status:|/v1/matrix-json:|/v1/mini-links-json:|/v1/active-preset-slot:|/v1/presets-json:) ;;
    /v1/peq-json:channel=Out[1-4]) ;;
"""
        operation_check = operation_check.replace("    *)", mini_reads + "    *)")
    if usb_preset_writes:
        method_check = '''case "${REQUEST_METHOD-}" in
    GET) ;;
    POST)
        case "${PATH_INFO-}:${QUERY_STRING-}" in
            /v1/preset-recall:|/v1/preset-store:) ;;
            *) reject '403 Forbidden' ;;
        esac ;;
    *) reject '405 Method Not Allowed' ;;
esac
'''
        operation_check = 'if [ "$REQUEST_METHOD" = GET ]; then\n' + operation_check + 'fi\n'
    allow = "GET, POST" if usb_preset_writes else "GET"
    error = "Only read requests are allowed." if console else "Only manual meter and settings readings are allowed."
    if usb_preset_writes:
        error = "Only manual meter readings and supported settings requests are allowed."
    wrapper = rf'''#!/bin/sh
reject() {{
    printf '{label} request rejected: %s\n' "$1" >&2
    printf 'Status: %s\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n' "$1"
    if [ "$1" = '405 Method Not Allowed' ]; then
        printf 'Allow: {allow}\r\n'
    fi
    printf '\r\n{{"ok":false,"error":"{error}"}}\n'
    exit 0
}}
case "${{HTTP_HOST-}}" in
    {allowed}) ;;
    *) reject '403 Forbidden' ;;
esac
{method_check}# uhttpd forwards this header to CGI and cross-origin browser requests need a preflight.
[ "${{HTTP_X_HTTP_METHOD_OVERRIDE-}}" = "$REQUEST_METHOD" ] || reject '403 Forbidden'
{operation_check}exec {command} {origin} {shlex.quote(LIVE_LOCK)}
'''
    sample_name = STATUS_SAMPLE if console else METER_SAMPLE
    assets = ((name, sample if name == sample_name else (PROJECT / "web" / name).read_bytes())
              for name in (CONSOLE_ASSETS if console else LIVE_ASSETS))
    return web_archive(binary, wrapper, document, assets)


def check_sample(data: bytes, *, console: bool = False) -> None:
    if not console:
        sample = json.loads(data)
        if not isinstance(sample, dict) or not isinstance(sample.get("channels"), list) or not sample["channels"]:
            raise ValueError("The initial meter sample has no channels.")
        return

    sample = json.loads(data, parse_int=float)
    if not isinstance(sample, dict) or sample.get("firmware") != "FIR408 V0113P":
        raise ValueError("The initial status must contain firmware FIR408 V0113P.")
    if not isinstance(sample.get("preset_name"), str):
        raise ValueError("The initial status has no preset name.")

    recorded_at = sample.get("recorded_at")
    if not isinstance(recorded_at, str) or not STATUS_TIMESTAMP.fullmatch(recorded_at):
        raise ValueError("The initial status must contain an ISO-8601 recorded_at with a time zone.")
    datetime.fromisoformat(recorded_at.replace("Z", "+00:00"))

    channels = sample.get("channels")
    if not isinstance(channels, list) or len(channels) != len(STATUS_CHANNELS):
        raise ValueError("The initial status must contain all twelve channels.")
    for channel, channel_id in zip(channels, STATUS_CHANNELS):
        if not isinstance(channel, dict) or channel.get("id") != channel_id:
            raise ValueError(f"The initial status expected channel {channel_id} in order.")
        if (not isinstance(channel.get("name"), str)
                or channel.get("phase") not in ("normal", "inverted")
                or any(type(channel.get(field)) is not float or not isfinite(channel[field])
                       for field in ("gain_db", "delay_ms", "level_db"))):
            raise ValueError(f"The initial status has invalid channel fields for {channel_id}.")
        limiter_type = bool if channel_id.startswith("Out") else type(None)
        if ("muted" not in channel or type(channel["muted"]) not in (bool, type(None))
                or "limiter_active" not in channel or type(channel["limiter_active"]) is not limiter_type):
            raise ValueError(f"The initial status has invalid mute or limiter state for {channel_id}.")


def ready_live(listen: str, port: int, hosts: tuple[str, ...], directory: str,
               *, console: bool = False) -> None:
    """Verify static content without asking the DSP to perform a measurement."""
    marker = live_instance_marker(directory)
    label = "Live console" if console else "Live meter page"
    sample_name = STATUS_SAMPLE if console else METER_SAMPLE
    host = hosts[0]

    def get(path):
        connection = HTTPConnection(listen, port, timeout=2)
        try:
            connection.request("GET", path, headers={"Host": host, "X-HTTP-Method-Override": "GET"})
            response = connection.getresponse()
            if response.status != 200:
                raise ValueError(f"GET http://{host}{path} returned HTTP {response.status}.")
            return response.read(65536)
        finally:
            connection.close()

    deadline = time.monotonic() + 8
    while True:
        try:
            page = get("/")
            break
        except (OSError, HTTPException) as exc:
            if time.monotonic() >= deadline:
                raise ValueError(f"{label} is unreachable at http://{host}/ ({exc}).") from exc
            time.sleep(0.2)

    if marker not in page or (console and CONSOLE_MARKER not in page):
        raise ValueError(f"http://{host}/ did not return the expected live page. The port may be in use.")
    for name in (CONSOLE_ASSETS if console else LIVE_ASSETS):
        data = get(f"/{name}")
        if not data:
            raise ValueError(f"The live asset {name} is empty.")
        if name == sample_name:
            check_sample(data, console=console)
    if console:
        api = json.loads(get(API_PATH))
        if api.get("version") != 1 or api.get("write_enabled") is not False:
            raise ValueError("The live console did not return a read-only v1 API.")


def install(router, binary, sample, *, listen="192.168.0.2", http_port=8080,
            address="192.168.0.166", dsp_port=9761, console=False, usb_device=None, usb_preset_writes=False):
    names = (listen, "archer-c50.lan", "dsp408.lan")
    hosts = names if http_port == 80 else tuple(f"{name}:{http_port}" for name in names)
    with TemporaryDirectory(prefix="dsp408-live-ssh-") as temporary:
        control = Path(temporary) / "control"
        directory = None
        try:
            subprocess.run(ssh(control) + ["-M", "-N", "-f", "-o", "ControlPersist=no", "--", router],
                           stdin=subprocess.DEVNULL, check=True, timeout=15, start_new_session=True)
            candidate = remote(control, router, "mktemp -d /tmp/dsp408-live.XXXXXXXX",
                               stdout=subprocess.PIPE, text=True, timeout=8).stdout.strip()
            live_instance_marker(candidate)
            directory = candidate
            payload = live_archive(binary, directory, address, dsp_port, hosts, sample, console=console,
                                   usb_device=usb_device, usb_preset_writes=usb_preset_writes)
            assets = CONSOLE_ASSETS if console else LIVE_ASSETS
            start_preview(control, router, directory, listen, http_port, payload, assets=assets)
            ready_live(listen, http_port, hosts, directory, console=console)
        except BaseException:
            cleanup(control, router, directory)
            raise
        subprocess.run(ssh(control) + ["-O", "exit", "--", router], check=True,
                       stdin=subprocess.DEVNULL, timeout=8, start_new_session=True)
    return directory


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--router", default="archer-c50", help="OpenSSH host or alias")
    parser.add_argument("--binary", type=Path, help="router binary (defaults to the matching LAN or USB build)")
    parser.add_argument("--usb-device", help="read from a local HID device on a USB-capable OpenWrt host")
    parser.add_argument("--usb-preset-writes", action="store_true", help="allow preset recall and save from the USB page's origin")
    parser.add_argument("--console", action="store_true", help="serve the full read-only DSP console")
    parser.add_argument("--sample", type=Path, required=True,
                        help="saved --meters-json, or --status for --console, with recorded_at")
    args = parser.parse_args()
    if args.usb_preset_writes and not args.usb_device:
        parser.error("--usb-preset-writes requires --usb-device")
    label = "Live console" if args.console else "Live meter page"
    try:
        binary = args.binary or PROJECT / "build/openwrt" / ("usb" if args.usb_device else "") / "dsp408-info"
        directory = install(args.router, binary.read_bytes(), args.sample.read_bytes(),
                            console=args.console, usb_device=args.usb_device, usb_preset_writes=args.usb_preset_writes)
        print(f"{label} installed in {directory}. Open http://dsp408.lan/.")
        return 0
    except (OSError, ValueError, HTTPException, subprocess.SubprocessError) as exc:
        print(f"{label} setup failed: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())

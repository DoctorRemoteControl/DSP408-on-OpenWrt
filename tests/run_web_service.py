"""Package the persistent HTTP reader and authenticated HTTPS DSP408 console."""

from io import BytesIO
from ipaddress import IPv4Address
from pathlib import Path
import re
import shlex
import tarfile

from run_web_live import CONSOLE_MARKER, LIVE_LOCK, STATUS_SAMPLE, check_sample
from run_web_preview import PROJECT, UHTTPD, web_assets


SERVICE_BASE = "/etc/dsp408"
CONTROL_COMMAND = "/usr/bin/dspctl"
METER_RUNTIME = "/tmp/dsp408-meter"
EMPTY_STATUS_SAMPLE = b'{"status":null}\n'
STAGE_BASE = re.compile(r"/tmp/dsp408-stage\.[A-Za-z0-9]{8}")
CRYPT_HASH = re.compile(r"\$[0-9][0-9A-Za-z]?\$(?:[0-9A-Za-z./=+-]+\$)*[0-9A-Za-z./+-]+")


def page_with_attributes(path: Path, attributes: bytes) -> bytes:
    page, count = re.subn(rb"<body(?=[\s>])", b"<body " + attributes, path.read_bytes(), count=1)
    if count != 1:
        raise ValueError(f"The page {path.name} has no body element.")
    return page


def console_files(binary: bytes | Path, https_port: int, project: Path = PROJECT):
    """Return the versioned program and web assets, without installation data."""
    web = project / "web"
    edit_port = f'data-live-edit-port="{https_port}"'.encode()
    marker = CONSOLE_MARKER + b' data-live-metering="true" ' + edit_port
    document = page_with_attributes(web / "index.html", marker)
    contents = (
        ("dsp408-info", binary, 0o700),
        ("dsp408-wlan.sh", project / "dsp408-wlan.sh", 0o700),
        ("www/index.html", document, 0o644),
        *((f"www/{name}", project / "web" / name, 0o644) for name in web_assets(project)),
    )
    files = {name: (source.read_bytes() if isinstance(source, Path) else source, mode)
             for name, source, mode in contents}
    # Earlier releases had the Wi-Fi form inside Diagnostics.
    wlan = web / "wlan"
    if wlan.is_dir():
        files["www/wlan.html"] = (page_with_attributes(wlan / "index.html", edit_port), 0o644)
        for name in ("wlan.css", "wlan.js"):
            files[f"www/{name}"] = ((wlan / name).read_bytes(), 0o644)
    launcher = project / "dspctl"
    if launcher.is_file():
        files["dspctl"] = (launcher.read_bytes(), 0o700)
    return files


def service_archive(binary: bytes | Path, sample: bytes | Path | None, cert_der: bytes | Path,
                    key_der: bytes | Path, password_hash: str, *, address: str = "192.168.0.166",
                    dsp_port: int = 9761, listen: str = "192.168.0.2", http_port: int = 8080,
                    https_port: int = 8443, base: str = SERVICE_BASE) -> bytes:
    """Return an uncompressed tar archive relative to the service directory."""
    if base != SERVICE_BASE and not STAGE_BASE.fullmatch(base):
        raise ValueError("Expected the installed service directory or an OpenWrt staging directory.")
    for label, ip in (("DSP", address), ("Listen", listen)):
        parsed = IPv4Address(ip)
        if parsed.is_unspecified or parsed.is_multicast or int(parsed) == 0xffffffff:
            raise ValueError(f"{label} address must be a unicast IPv4 address.")
    address, listen = str(IPv4Address(address)), str(IPv4Address(listen))
    for label, port in (("DSP", dsp_port), ("HTTP", http_port), ("HTTPS", https_port)):
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError(f"{label} port must be between 1 and 65535.")
    if http_port == https_port:
        raise ValueError("HTTP and HTTPS need separate listen ports.")
    if len(password_hash) > 250 or not CRYPT_HASH.fullmatch(password_hash):
        raise ValueError("A modular crypt password hash is required.")

    sample_data = sample.read_bytes() if isinstance(sample, Path) else sample
    if sample_data is not None:
        check_sample(sample_data, console=True)
    wrapper = cgi_wrapper(base, address, dsp_port, listen, http_port, https_port)
    init = procd_script(base, listen, http_port, https_port, address, dsp_port, meters_only=sample_data is None)
    assets = console_files(binary, https_port)
    payload = BytesIO()
    with tarfile.open(fileobj=payload, mode="w", format=tarfile.USTAR_FORMAT) as bundle:
        for name in ("www", "www/cgi-bin"):
            entry = tarfile.TarInfo(name)
            entry.type = tarfile.DIRTYPE
            entry.mode = 0o755
            bundle.addfile(entry)
        for name, source, mode in (
            ("httpd.auth", f"/:dsp:{password_hash}\n".encode(), 0o600),
            ("server.crt", cert_der, 0o644),
            ("server.key", key_der, 0o600),
            ("init.dsp408", init.encode(), 0o755),
            ("www/cgi-bin/dsp", wrapper.encode(), 0o755),
            (f"www/{STATUS_SAMPLE}", EMPTY_STATUS_SAMPLE if sample_data is None else sample_data, 0o644),
            *((name, data, mode) for name, (data, mode) in assets.items()),
        ):
            data = source.read_bytes() if isinstance(source, Path) else source
            if not data:
                raise ValueError(f"The service file {name} is empty.")
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            entry.mode = mode
            bundle.addfile(entry, BytesIO(data))
    return payload.getvalue()


def meter_paths(base: str) -> tuple[str, str]:
    if base == SERVICE_BASE:
        return LIVE_LOCK, f"{METER_RUNTIME}/meter.sock"
    return f"{base}/dsp.lock", f"{base}/meter.sock"


def cgi_wrapper(base: str, address: str, dsp_port: int, listen: str, http_port: int,
                https_port: int) -> str:
    names = (listen, "archer-c50.lan", "dsp408.lan")

    def hosts(port: int, default: int) -> str:
        explicit = tuple(f"{name}:{port}" for name in names)
        return "|".join(map(shlex.quote, names + explicit if port == default else explicit))

    command = shlex.join([f"{base}/dsp408-info", "--cgi", address, str(dsp_port)])
    paths = shlex.join(meter_paths(base))
    return rf'''#!/bin/sh
reject() {{
    printf 'Status: %s\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n' "$1"
    if [ "$#" -eq 2 ]; then
        printf 'Allow: %s\r\n' "$2"
    fi
    printf '\r\n{{"ok":false,"error":"Request rejected."}}\n'
    exit 0
}}

method=${{REQUEST_METHOD-}}
case "${{HTTPS-}}" in
    on)
        origin="https://$HTTP_HOST"
        [ "${{REMOTE_USER-}}" = dsp ] || reject '403 Forbidden'
        case "${{HTTP_HOST-}}" in
            {hosts(https_port, 443)}) ;;
            *) reject '403 Forbidden' ;;
        esac
        case "$method" in
            GET|POST) ;;
            *) reject '405 Method Not Allowed' 'GET, POST' ;;
        esac
        ;;
    ''|off)
        origin=
        case "${{HTTP_HOST-}}" in
            {hosts(http_port, 80)}) ;;
            *) reject '403 Forbidden' ;;
        esac
        [ "$method" = GET ] || reject '405 Method Not Allowed' GET
        ;;
    *) reject '403 Forbidden' ;;
esac

# Browsers require a preflight before sending this header to another origin.
[ "${{HTTP_X_HTTP_METHOD_OVERRIDE-}}" = "$method" ] || reject '403 Forbidden'
unset HTTP_AUTHORIZATION HTTP_AUTH_USER HTTP_AUTH_PASS
exec {command} "$origin" {paths}
'''


def procd_script(base: str, listen: str, http_port: int, https_port: int, address: str, dsp_port: int,
                 *, meters_only: bool = False) -> str:
    lock, socket = meter_paths(base)
    runtime = shlex.quote(str(Path(socket).parent))
    meter_args = [f"{base}/dsp408-info", "--meterd", address, str(dsp_port), lock, socket]
    if meters_only:
        meter_args.append("--meters-only")
    meter = shlex.join(meter_args)
    return f'''#!/bin/sh /etc/rc.common
START=95
USE_PROCD=1

base={shlex.quote(base)}

start_listener() {{
    local instance="$1"
    local script_timeout="$2"
    shift 2
    procd_open_instance "$instance"
    procd_set_param command {UHTTPD} -f -D -S -x /cgi-bin \\
        -t "$script_timeout" -T 15 -n 2 -N 20 -h "$base/www" "$@"
    procd_set_param respawn
    procd_set_param stderr 1
    procd_close_instance
}}

start_service() {{
    # uhttpd can serve without authentication if its config file is missing.
    [ -s "$base/httpd.auth" ] && [ -s "$base/server.crt" ] && [ -s "$base/server.key" ] || return 1
    [ ! -L {runtime} ] || return 1
    (umask 077 && mkdir -p {runtime}) || return 1
    chmod 700 {runtime} || return 1
    procd_open_instance meterd
    procd_set_param command {meter}
    procd_set_param respawn
    procd_set_param stderr 1
    procd_close_instance

    start_listener http 15 -c /dev/null -p {listen}:{http_port}
    start_listener https 30 -c "$base/httpd.auth" -r DSP408 \\
        -C "$base/server.crt" -K "$base/server.key" -s {listen}:{https_port}
}}
'''

"""Package the persistent HTTP reader and authenticated HTTPS DSP408 console."""

from io import BytesIO
from dataclasses import dataclass
from hashlib import sha256
from ipaddress import IPv4Address
import json
from pathlib import Path
import re
import secrets
import shlex
import subprocess
import tarfile

from run_web_live import CONSOLE_MARKER, LIVE_LOCK, STATUS_SAMPLE, check_sample
from run_web_preview import PROJECT, UHTTPD, web_assets


SERVICE_BASE = "/etc/dsp408"
CONTROL_COMMAND = "/usr/bin/dspctl"
FIRST_ADMIN = "admin"
METER_RUNTIME = "/tmp/dsp408-meter"
EMPTY_STATUS_SAMPLE = b'{"status":null}\n'
STAGE_BASE = re.compile(r"/tmp/dsp408-stage\.[A-Za-z0-9]{8}")
CRYPT_HASH = re.compile(r"\$[0-9][0-9A-Za-z]?\$(?:[0-9A-Za-z./=+-]+\$)*[0-9A-Za-z./+-]+")
DEVICE_ID = r"[a-z0-9][a-z0-9-]{0,23}"


@dataclass(frozen=True)
class ConfiguredDevice:
    id: str
    label: str
    transport: str
    arguments: tuple[str, ...]
    broker: bool = False

    def paths(self, base: str) -> tuple[str, str]:
        return meter_paths(base, self.id)


def unicast_address(address):
    parsed = IPv4Address(address)
    if parsed.is_unspecified or parsed.is_multicast or int(parsed) == 0xffffffff:
        raise ValueError("Expected a unicast IPv4 address.")
    return str(parsed)


def configured_devices(address: str, port: int, devices) -> list[ConfiguredDevice]:
    default = ConfiguredDevice("default", "DSP408", "tcp", (address, str(port)))
    targets = [default]
    ids = {default.id}
    endpoints = {default.arguments}
    if not isinstance(devices, (tuple, list)):
        raise ValueError("Expected a list of additional DSPs.")
    for record in devices:
        if not isinstance(record, dict):
            raise ValueError("Expected an object for each DSP.")
        device_id, label, transport = (record.get(field) for field in ("id", "label", "transport"))
        if not isinstance(device_id, str) or not re.fullmatch(DEVICE_ID, device_id) or device_id in ids:
            raise ValueError("Each DSP needs a unique id of up to 24 lowercase letters, digits or hyphens.")
        if not isinstance(label, str) or not label.strip() or len(label) > 80 or not label.isprintable():
            raise ValueError(f"DSP {device_id} needs a printable label of up to 80 characters.")
        extra = record.keys() - {"id", "label", "transport"}
        broker = record.get("broker", False)
        if transport == "tcp" and not extra - {"address", "port", "broker"}:
            address_value, port_value = record.get("address"), record.get("port", 9761)
            if (not isinstance(address_value, str) or type(port_value) is not int or
                    not 1 <= port_value <= 65535 or type(broker) is not bool):
                raise ValueError(f"Check the Ethernet address, port and broker setting for DSP {device_id}.")
            arguments = (unicast_address(address_value), str(port_value))
        elif transport == "usb" and extra == {"device"}:
            path = record["device"]
            if not isinstance(path, str) or not re.fullmatch(r"/dev/dsp408/" + DEVICE_ID, path):
                raise ValueError(f"DSP {device_id} needs a stable USB alias under /dev/dsp408/.")
            arguments = ("--usb-device", path)
        else:
            raise ValueError(f"Invalid transport or fields for DSP {device_id}.")
        # The primary TCP target and any added target must never share a physical session.
        if arguments in endpoints:
            raise ValueError(f"DSP {device_id} duplicates another configured target.")
        ids.add(device_id)
        endpoints.add(arguments)
        targets.append(ConfiguredDevice(device_id, label, transport, arguments, broker))
    return targets


def page_with_attributes(path: Path, attributes: bytes) -> bytes:
    page, count = re.subn(rb"<body(?=[\s>])", b"<body " + attributes, path.read_bytes(), count=1)
    if count != 1:
        raise ValueError(f"The page {path.name} has no body element.")
    return page


def page_imports(files, page, imports):
    """Keep the complete map for lazy consoles. Static pages need only their own modules."""
    used = {}
    pending = [page]
    while pending:
        source = pending.pop()
        if re.search(rb"\bimport\s*\(", source):
            return imports
        # All host pages and ES modules are installed at the web root.
        for name in re.findall(rb"""["']\.\.?/([\w.-]+\.js)["']""", source):
            key = "./" + name.decode("ascii")
            if key in imports and key not in used:
                used[key] = imports[key]
                pending.append(files["www/" + key[2:]][0])
    return used or imports


def version_web_pages(files):
    urls = {
        "./" + name.removeprefix("www/"): "./" + name.removeprefix("www/") + "?v=" + sha256(data).hexdigest()[:12]
        for name, (data, _) in files.items() if name.startswith("www/") and name.endswith((".js", ".css"))
    }
    imports = {source: url for source, url in urls.items() if source.endswith(".js")}

    def version_reference(match):
        source = match[2].decode("ascii")
        # Host pages are installed in one directory, including the standalone WLAN page.
        flat_name = "./" + source.rsplit("/", 1)[-1]
        return match[1] + urls.get(flat_name, source).encode() + b'"'

    for name, (page, mode) in files.items():
        if not name.startswith("www/") or not name.endswith(".html"):
            continue
        mapping = {"imports": page_imports(files, page, imports)}
        import_map = (b'<script type="importmap">' +
                      json.dumps(mapping, sort_keys=True, separators=(",", ":")).encode() + b"</script>")
        page = re.sub(rb'\b((?:src|href)=")(\.\.?/[a-zA-Z0-9._-]+\.(?:js|css))"', version_reference, page)
        page = re.sub(rb'(?m)^([ \t]*)<script\b(?=[^>]*\btype="module")',
                      lambda match: match[1] + import_map + b"\n" + match[0], page, count=1)
        files[name] = (page, mode)

    # Hash the finished pages so their version includes their JS and CSS references.
    # Account links must also bypass HTML cached before the router sent no-store.
    account_pages = ("www/login.html", "www/devices.html", "www/accounts.html", "www/operator.html")
    if "www/account-session.js" in files and all(name in files for name in account_pages):
        digest = sha256(b"\0".join(files[name][0] for name in account_pages)).hexdigest()[:12]
        meta = f'  <meta name="dsp408-ui-version" content="{digest}">\n'.encode()
        for name in account_pages:
            page, mode = files[name]
            files[name] = (page.replace(b"</head>", meta + b"</head>", 1), mode)


def packed_spec(source: bytes) -> bytes:
    """Keep the readable API source in Git and ship the same JSON without indentation."""
    return (json.dumps(json.loads(source), ensure_ascii=False, separators=(",", ":")) + "\n").encode()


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
    spec, mode = files["www/openapi.json"]
    files["www/openapi.json"] = (packed_spec(spec), mode)
    page_handler = project / "dsp408-page"
    if page_handler.is_file():
        files["dsp408-page"] = (page_handler.read_bytes(), 0o755)
    adapter = web / "console-adapter.js"
    if adapter.is_file():
        files["www/console-adapter.js"] = (adapter.read_bytes(), 0o644)
        files["www/devices.html"] = (page_with_attributes(web / "index.html", b'data-console-host="true"'), 0o644)
    session = web / "account-session.js"
    if session.is_file():
        files["www/account-session.js"] = (session.read_bytes(), 0o644)
    account_assets = web / "accounts"
    if account_assets.is_dir():
        for name in ("login.html", "operator.html", "accounts.html", "accounts.js", "accounts-surfaces.js",
                     "surface-operator.js", "accounts.css"):
            files[f"www/{name}"] = ((account_assets / name).read_bytes(), 0o644)
        for name in ("login.js", "account-functions.js", "operator-functions.js"):
            module = account_assets / name
            if module.is_file():
                files[f"www/{name}"] = (module.read_bytes(), 0o644)
        if "www/devices.html" in files:
            panel, mode = files["www/devices.html"]
            panel = panel.replace(b"</head>", b'  <link rel="stylesheet" href="./accounts.css">\n</head>', 1)
            files["www/devices.html"] = (panel, mode)
    # Earlier releases had the Wi-Fi form inside Diagnostics.
    wlan = web / "wlan"
    if wlan.is_dir():
        files["www/wlan.html"] = (page_with_attributes(wlan / "index.html", edit_port), 0o644)
        for name in ("wlan.css", "wlan.js"):
            files[f"www/{name}"] = ((wlan / name).read_bytes(), 0o644)
    launcher = project / "dspctl"
    if launcher.is_file():
        files["dspctl"] = (launcher.read_bytes(), 0o700)
    version_web_pages(files)
    return files


def service_archive(binary: bytes | Path, sample: bytes | Path | None, cert_der: bytes | Path,
                    key_der: bytes | Path, password_hash: str, *, address: str = "192.168.0.166",
                    dsp_port: int = 9761, listen: str = "192.168.0.2", http_port: int = 8080,
                    https_port: int = 8443, base: str = SERVICE_BASE, devices=(), accounts=False) -> bytes:
    """Return an uncompressed tar archive relative to the service directory."""
    if base != SERVICE_BASE and not STAGE_BASE.fullmatch(base):
        raise ValueError("Expected the installed service directory or an OpenWrt staging directory.")
    address, listen = unicast_address(address), unicast_address(listen)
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
    wrapper = cgi_wrapper(base, address, dsp_port, listen, http_port, https_port, devices=devices)
    init = procd_script(base, listen, http_port, https_port, address, dsp_port,
                        meters_only=sample_data is None, devices=devices)
    assets = console_files(binary, https_port)
    requirements = (("usb-required", b"1\n", 0o600),) if any(device["transport"] == "usb" for device in devices) else ()
    if accounts:
        if not password_hash.startswith("$6$"):
            raise ValueError("Account mode requires a SHA-512 crypt maintenance password hash.")
        if {http_port, https_port} & {80, 443} or "www/login.html" not in assets:
            raise ValueError("Account mode needs the login page and separate standalone listen ports.")
        admin_hash = subprocess.check_output(
            ["openssl", "passwd", "-6", "-stdin"], input=f"{FIRST_ADMIN}\n", text=True).strip()
        admin = f"user\t{FIRST_ADMIN}\tadmin\t\t1\t{secrets.token_hex(32)}\t{admin_hash}\n"
        requirements += (
            ("standalone-web", b"1\n", 0o600),
            ("accounts-enabled", b"1\n", 0o600),
            ("accounts.tsv", admin.encode("ascii"), 0o600),
        )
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
            *requirements,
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


def meter_paths(base: str, device_id: str = "default") -> tuple[str, str]:
    if device_id != "default":
        runtime = Path(meter_paths(base)[1]).parent
        return str(runtime / f"device-{device_id}.lock"), str(runtime / f"device-{device_id}.sock")
    if base == SERVICE_BASE:
        return LIVE_LOCK, f"{METER_RUNTIME}/meter.sock"
    return f"{base}/dsp.lock", f"{base}/meter.sock"


def cgi_wrapper(base: str, address: str, dsp_port: int, listen: str, http_port: int,
                https_port: int, *, devices=()) -> str:
    names = (listen, "archer-c50.lan", "dsp408.lan")
    standalone_host = "|".join(map(shlex.quote, ("dsp.lan", "dsp.lan:443", f"dsp.lan:{https_port}",
                                               listen, f"{listen}:443")))
    standalone_marker = shlex.quote(f"{base}/standalone-web")
    accounts_marker = shlex.quote(f"{base}/accounts-enabled")

    def hosts(port: int, default: int) -> str:
        explicit = tuple(f"{name}:{port}" for name in names)
        return "|".join(map(shlex.quote, names + explicit if port == default else explicit))

    targets = configured_devices(address, dsp_port, devices)
    items = [
        {"id": target.id, "label": target.label, "transport": target.transport} for target in targets
    ]

    def listing(devices):
        return shlex.quote(json.dumps({"devices": devices}, separators=(",", ":")))

    scoped_listings = "\n".join(f'            {item["id"]}) respond {listing([item])} ;;' for item in items)
    binary = shlex.quote(f"{base}/dsp408-info")
    account_base = shlex.quote(base)
    runtime = shlex.quote(str(Path(meter_paths(base)[1]).parent))
    device_ids = shlex.quote(",".join(target.id for target in targets))
    routes = "\n".join(
        f'        {target.id}) exec {binary} --cgi {shlex.join(target.arguments)} "$origin" '
        f'{shlex.join(target.paths(base))} ;;'
        for target in targets
    )
    default = targets[0]
    return rf'''#!/bin/sh
reject() {{
    printf 'Status: %s\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n' "$1"
    if [ "$#" -eq 2 ]; then
        printf 'Allow: %s\r\n' "$2"
    fi
    printf '\r\n{{"ok":false,"error":"Request rejected."}}\n'
    exit 0
}}

respond() {{
    printf 'Status: 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\n\r\n%s\n' "$1"
    exit 0
}}

method=${{REQUEST_METHOD-}}
accounts=0
if [ -f {standalone_marker} ] && [ -f {accounts_marker} ]; then accounts=1; fi
case "${{HTTPS-}}" in
    on)
        origin="https://$HTTP_HOST"
        [ "$accounts" = 1 ] || [ "${{REMOTE_USER-}}" = dsp ] || reject '403 Forbidden'
        case "${{HTTP_HOST-}}" in
            {hosts(https_port, 443)}) ;;
            {standalone_host}) [ -f {standalone_marker} ] || reject '403 Forbidden' ;;
            *) reject '403 Forbidden' ;;
        esac
        case "$method" in
            GET|POST) ;;
            *) reject '405 Method Not Allowed' 'GET, POST' ;;
        esac
        ;;
    ''|off)
        [ "$accounts" = 0 ] || reject '403 Forbidden'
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
unset HTTP_AUTHORIZATION HTTP_AUTH_USER HTTP_AUTH_PASS DSP408_DEVICE_SCOPE
unset DSP408_ACCOUNT_BASE DSP408_ACCOUNT_RUNTIME DSP408_ACCOUNT_DEVICE DSP408_ALLOWED_DEVICES
scope='*'
if [ "$accounts" = 1 ]; then
    export DSP408_ALLOWED_DEVICES={device_ids}
    case "${{PATH_INFO-}}" in
        /v1/account/*) exec {binary} --account-cgi {account_base} {runtime} "$origin" ;;
    esac
    # Keep the maintenance login on the legacy HTTPS listener.
    if [ "${{SERVER_PORT-}}" != {https_port} ] || [ "${{REMOTE_USER-}}" != dsp ]; then
        scope=$({binary} --account-scope {account_base} {runtime}) || reject '401 Unauthorized'
        export DSP408_ACCOUNT_BASE={account_base} DSP408_ACCOUNT_RUNTIME={runtime}
    fi
fi
case "${{PATH_INFO-}}" in
    /v1/devices)
        [ "$method" = GET ] || reject '405 Method Not Allowed' GET
        [ -z "${{QUERY_STRING-}}" ] || reject '400 Bad Request'
        case "$scope" in
            '*'|'@manager') respond {listing(items)} ;;
{scoped_listings}
            *) reject '403 Forbidden' ;;
        esac
        ;;
    /v1/devices/*)
        route=${{PATH_INFO#/v1/devices/}}
        target=${{route%%/*}}
        [ "$scope" = '*' ] || [ "$scope" = '@surface' ] || [ "$scope" = '@manager' ] || [ "$scope" = "$target" ] || reject '403 Forbidden'
        case "$route" in
            */wlan-*) reject '404 Not Found' ;;
            */*) PATH_INFO="/v1/${{route#*/}}" ;;
            *)
                [ "$method" = GET ] || reject '405 Method Not Allowed' GET
                [ -z "${{QUERY_STRING-}}" ] || reject '400 Bad Request'
                PATH_INFO=/v1
                ;;
        esac
        export PATH_INFO
        export DSP408_DEVICE_SCOPE=1
        export DSP408_ACCOUNT_DEVICE="$target"
        case "$target" in
{routes}
            *) reject '404 Not Found' ;;
        esac
        ;;
esac
[ "$scope" = '*' ] || reject '403 Forbidden'
exec {binary} --cgi {shlex.join(default.arguments)} "$origin" {shlex.join(default.paths(base))}
'''


def procd_script(base: str, listen: str, http_port: int, https_port: int, address: str, dsp_port: int,
                 *, meters_only: bool = False, devices=(), page_handler: bool = True) -> str:
    runtime = shlex.quote(str(Path(meter_paths(base)[1]).parent))
    targets = configured_devices(address, dsp_port, devices)
    instances = []
    for target in targets:
        name = "meterd" if target.id == "default" else f"meterd-{target.id}"
        options = [*target.arguments, *target.paths(base)]
        if target.transport == "tcp" and (meters_only if target.id == "default" else not target.broker):
            options.append("--meters-only")
        command = shlex.join([f"{base}/dsp408-info", "--meterd", *options])
        instances.append(f"    start_meter {name} {command}")
    meter_instances = "\n".join(instances)
    requests = 2 if len(targets) == 1 else min(len(targets) + 2, 20)
    html_interpreter = ' -i ".html=$base/dsp408-page"' if page_handler else ""
    return f'''#!/bin/sh /etc/rc.common
START=95
USE_PROCD=1

base={shlex.quote(base)}

start_listener() {{
    local instance="$1"
    local script_timeout="$2"
    shift 2
    procd_open_instance "$instance"
    procd_set_param command {UHTTPD} -f -D -S -x /cgi-bin{html_interpreter} \\
        -t "$script_timeout" -T 15 -n {requests} -N 20 -h "$base/www" "$@"
    procd_set_param respawn
    procd_set_param stderr 1
    procd_close_instance
}}

start_meter() {{
    local instance="$1"
    shift
    procd_open_instance "$instance"
    procd_set_param command "$@"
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
{meter_instances}

    local account_web=0 index=devices.html
    if [ -f "$base/standalone-web" ] && [ -f "$base/accounts-enabled" ]; then
        account_web=1
        index=login.html
    else
        start_listener http 15 -c /dev/null -p {listen}:{http_port}
    fi
    start_listener https 30 -c "$base/httpd.auth" -r DSP408 \\
        -C "$base/server.crt" -K "$base/server.key" -s {listen}:{https_port}
    if [ -f "$base/standalone-web" ]; then
        standalone_auth={runtime}/standalone-httpd.auth
        (umask 077
         awk -F: -v accounts="$account_web" '$1 == "/" && $2 == "dsp" && NF == 3 && $3 ~ /^[$][^[:space:]]+$/ {{
             credential = substr($0, 2)
             if (!accounts) {{
                 print "/devices.html" credential
                 print "/index.html" credential
                 print "/live.html" credential
                 print "/wlan.html" credential
             }}
             print "/initial-status.json" credential
             if (!accounts) print "/cgi-bin" credential
             found++
         }} END {{ if (found != 1) exit 1 }}' "$base/httpd.auth" > "$standalone_auth"
        ) || return 1
        start_listener standalone 30 -q -I "$index" -c "$standalone_auth" -r DSP408 \\
            -C "$base/server.crt" -K "$base/server.key" -p {listen}:80 -s {listen}:443
    fi
}}
'''

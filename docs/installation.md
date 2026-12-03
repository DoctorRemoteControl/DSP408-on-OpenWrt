# Install the DSP408 service on OpenWrt

Use this guide after the Archer C50 v6 boots OpenWrt from its own flash.
For a stock router, see the [advanced OpenWrt setup](archer-c50-openwrt.md).

## Prepare the router and build host

| Item | Value |
| --- | --- |
| Router LAN address | `192.168.0.2/24` |
| SSH destination | `archer-c50`, an alias for `root@192.168.0.2` |
| DSP address | `192.168.0.166:9761`, connected to a LAN port |
| HTTPS console and edit API | `https://192.168.0.2:8443/` |
| Optional local DNS name | `dsp408.lan` |
| HTTP console and read API | `http://192.168.0.2:8080/` |

The first-install script uses the reference IP addresses and ports. Set
the OpenWrt LAN and DSP to match, and connect the DSP to a LAN port.
Enable a LAN access point in OpenWrt if you want to connect a phone over
Wi-Fi. The reference installation uses the SSID `DSP408`. The service
installer uses the router's existing network settings.

Use a Linux x86-64 build host with Make, OpenSSH, OpenSSL, `curl`, `zstd`,
Python 3.12 or newer, and the [OpenWrt cross-compiler](reference.md#build-for-the-archer-c50-v6).
The router needs TLS-enabled `uhttpd`, the `flock` command for updates,
and free flash for the service and its update backup. Updates also use
`/tmp` for staging.

Add the following entry to `~/.ssh/config` on the development machine.
Use an SSH key and verify the router host key when first connecting.

```sshconfig
Host archer-c50
    HostName 192.168.0.2
    User root
```

```sh
ssh -o BatchMode=yes archer-c50 true
ssh archer-c50 df -k /overlay /tmp
```

If `/etc/dsp408` already exists on the router, follow the
[update procedure](#build-an-update-or-update-the-installed-service).

## Build and identify the DSP

From the repository root, [build the MIPS binary](reference.md#build-for-the-archer-c50-v6)
at `build/openwrt/dsp408-info`. Copy the binary to the router's temporary
filesystem and read the device identity.

```sh
ssh -T archer-c50 'set -eu; umask 077
  file=$(mktemp /tmp/dsp408-info.XXXXXX)
  trap "rm -f \"$file\"" EXIT
  cat > "$file"
  chmod 700 "$file"
  mv -f "$file" /tmp/dsp408-info' < build/openwrt/dsp408-info
ssh -T archer-c50 /tmp/dsp408-info 192.168.0.166
ssh -T archer-c50 /tmp/dsp408-info --status 192.168.0.166
```

The first command against the DSP prints its firmware string. This
installation expects `FIR408 V0113P`. A successful status read returns
JSON for all twelve channels. If it times out, check the DSP address,
port and Ethernet link before installing the service. For other firmware,
see the [support table](../README.md#firmware-support-over-ethernet).

## Create local HTTPS credentials

Run the following commands in Bash with OpenSSL installed. Use a new
private directory for each setup. Keep an existing credential directory
when updating the service.

```bash
(
  set -euo pipefail
  umask 077
  credentials="$HOME/.local/share/dsp408/web-access"
  mkdir -p "$(dirname "$credentials")"
  mkdir "$credentials"
  cd "$credentials"

  openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 3650 \
    -subj '/CN=DSP408 local CA' -keyout ca-key.pem -out ca.pem \
    -addext 'basicConstraints=critical,CA:TRUE' \
    -addext 'keyUsage=critical,keyCertSign,cRLSign'
  openssl x509 -in ca.pem -outform DER -out DSP408-CA.cer
  openssl req -new -newkey rsa:2048 -nodes -sha256 \
    -subj '/CN=dsp408.lan' -keyout server-key.pem -out server.csr
  cat > server.ext <<'CERT'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:192.168.0.2,DNS:dsp.lan,DNS:dsp408.lan,DNS:archer-c50.lan
CERT
  openssl x509 -req -in server.csr -CA ca.pem -CAkey ca-key.pem \
    -CAcreateserial -sha256 -days 365 -extfile server.ext -out server.pem
  openssl verify -CAfile ca.pem -purpose sslserver -verify_ip 192.168.0.2 server.pem
  openssl x509 -in server.pem -outform DER -out server.crt
  openssl rsa -in server-key.pem -traditional -outform DER -out server.key

  dsp_password=$(openssl rand -hex 16)
  printf 'Username: dsp\nPassword: %s\n' "$dsp_password" > DSP408-access.txt
  printf '%s\n' "$dsp_password" | openssl passwd -6 -stdin > password.hash
)
```

Read the password from `DSP408-access.txt` and use `dsp` as the console
username. Install the public CA certificate on each phone or computer
that will open the HTTPS console. Use `ca.pem` for PEM or `DSP408-CA.cer`
for DER. Keep the credential directory, including its private keys, outside Git.
[OpenSSL certificate request options](https://docs.openssl.org/master/man1/openssl-req/) ·
[OpenSSL password hash options](https://docs.openssl.org/master/man1/openssl-passwd/)

## Install and verify

For a fresh C50 standalone installation, free LAN ports 80 and 443 as
described in the [standalone setup](#use-the-c50-as-a-standalone-dsp-access-point).
Save an initial status snapshot from the connected FIR408. The console
can show this snapshot while the service completes its first live sync.

```sh
credentials="$HOME/.local/share/dsp408/web-access"
python3 - "$credentials/initial-status.json" <<'PY'
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
import sys

output = subprocess.check_output([
    "ssh", "-T", "archer-c50",
    "/tmp/dsp408-info", "--status", "192.168.0.166",
], text=True)
status = json.loads(output)
status["recorded_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
Path(sys.argv[1]).write_text(json.dumps(status) + "\n")
PY

python3 tests/install_web_service.py \
  --router archer-c50 --binary build/openwrt/dsp408-info \
  --sample "$credentials/initial-status.json" --credentials "$credentials" --accounts
```

The installer puts the application in `/etc/dsp408`, makes `dspctl`
available on the SSH command path, and enables `/etc/init.d/dsp408`.
Open [the login page](https://dsp.lan/) and sign in with username `admin`
and password `admin`. Change this initial password under
**Users → admin → New password** and save the account. The device-specific
`dsp` password from the credential directory is used for maintenance on
port 8443.

On an OpenWrt host where another service needs ports 80 or 443, omit
`--accounts` to use the HTTPS console on port 8443 and read-only HTTP on
port 8080.

### Install the LAN channel link editor

Use the same MIPS binary and HTTPS credential directory for the LAN
link editor. Pass `--link-editor` as the install mode in place of
`--sample`. This starts the meter service and enables checked LAN link
editing in **Channels → Channel links** and through `dspctl`.

```sh
credentials="$HOME/.local/share/dsp408/web-access"
python3 tests/install_web_service.py \
  --router archer-c50 --binary build/openwrt/dsp408-info \
  --link-editor --credentials "$credentials"
```

See the [supported firmware and link edit workflow](channel-links.md#lan).

## Open the console on a phone or computer

1. Join the C50's LAN Wi-Fi or plug into a LAN port. If the phone reports
   that the Wi-Fi has no Internet access, choose to stay connected.
2. Open [the HTTPS console](https://192.168.0.2:8443/) and sign in as `dsp`
   using the password from the credential directory. Wait for the DSP
   to synchronize before changing settings.
3. Open **Soundcheck meters** for live levels, CLIP and LIMIT. For
   monitoring without a login, open [the HTTP console](http://192.168.0.2:8080/).

You can also check the synchronized status from the build host.

```sh
ssh archer-c50 dspctl connection
dsp_api=http://192.168.0.2:8080/cgi-bin/dsp/v1
curl -fsS -H 'X-HTTP-Method-Override: GET' "$dsp_api/capabilities"
curl -fsS -H 'X-HTTP-Method-Override: GET' "$dsp_api/cached-status"
```

Use the router IP first when checking phone access. If the IP works and
`dsp408.lan` fails, check the phone's DNS settings and the local record
below. If HTTPS reports an untrusted issuer, install the public CA
certificate from the credential step on that client.

When `dspctl connection` reports `syncing`, the service is still reading
the DSP's configuration. If it stays `offline`, check the DSP's address,
power and Ethernet link. Internet access on the phone is a separate
check. The [Wi-Fi uplink guide](reference.md#wi-fi-uplink) covers Internet
access through the C50.

See the [SSH command reference](reference.md#control-the-configured-fir408-over-ssh),
[API reference](reference.md#http-api-v1), and [OpenAPI](../web/openapi.json)
for command examples and operation schemas.

### Use the local DNS name

If the C50 provides DNS to its LAN through `dnsmasq`, add a local record
for `dsp408.lan`. Run these commands in the OpenWrt SSH shell.

```sh
uci set dhcp.dsp408=domain
uci set dhcp.dsp408.name='dsp408.lan'
uci set dhcp.dsp408.ip='192.168.0.2'
uci commit dhcp
/etc/init.d/dnsmasq reload
nslookup dsp408.lan 127.0.0.1
```

Clients using the C50 for DNS can then open
[https://dsp408.lan:8443/](https://dsp408.lan:8443/). The generated server
certificate covers both the name and the IP address. Use the IP address
if a client uses a different DNS server.

### Use the C50 as a standalone DSP access point

Keep the DSP on a LAN port and bridge the DSP408 Wi-Fi network to the
C50's LAN. Enable DHCP and DNS on that LAN so phones can use the console
without an upstream network. Register `dsp.lan` in dnsmasq with the C50's
LAN address. The HTTPS certificate must cover `dsp.lan` and the LAN IP.
Install the public CA certificate on each client that needs HTTPS access.

On an installation using ports 8080 and 8443, create the
`/etc/dsp408/standalone-web` file to also serve the device console at
`https://dsp.lan/`. The standalone listener uses ports 80 and 443 on the
LAN address and redirects HTTP to HTTPS. Free those ports before enabling
the listener. When LuCI occupies them, stop and disable its stock
`uhttpd` service. Keep the `uhttpd` executable, which the DSP408 service
uses to serve its own console. Use SSH for router maintenance.

The standalone listener checks the login for HTML pages, the stored
status and CGI requests. JavaScript, styles and icons load without
revalidating the password on each request. An ECDSA P-256 server key
also reduces the TLS handshake time on the C50. The same CA can sign
an updated server certificate.

### Give staff their own accounts

Install the account-capable binary, web files, init script and CGI wrapper
before enabling account mode. On an existing C50, use `tools/update_c50.py`
with `--devices` and the current device list so it regenerates the init script
and CGI wrapper. Use a JSON file containing `[]` for a service with just the
primary DSP. Include `--usb` when the service has USB targets.

With standalone HTTPS working, enable account mode from an SSH shell on the C50.

```sh
touch /etc/dsp408/accounts-enabled
/etc/init.d/dsp408 restart
```

When enabling accounts on an existing installation, sign in at
`https://dsp.lan/` as `admin` with the existing DSP408 web password.
An existing account named `admin` keeps its own password. In that case,
the built-in administrator signs in as `dsp`. The maintenance listener
at port 8443 continues to use the device-specific `dsp` credentials.

Administrators and technicians land in the DSP console when signing in at the
router's home page. Administrators can open **Users** in the navigation or
bookmark `/accounts.html`. The old `/login.html?view=menu` link also opens
**Users**. If the session has expired, administrators return to **Users**
after signing in. Select **New account** or
click a person's row to edit their access in place. For a volume account,
select **Volume only**, then choose an area or create one with the desired
outputs and gain limits. For example, assign Out8 with a maximum of −6 dB for
a staff member who controls the hall level. Read-only and volume users go
straight to their assigned channels. Use **New password** on an existing user
to change their password. Changing a password or disabling an account
invalidates its active sessions.

| Role | Access |
| --- | --- |
| Administrator | All registered DSPs, accounts and areas. |
| Technician | The assigned DSP and its supported operations. Assign an area with all channels. |
| Volume | Status and level meters for the selected outputs. Change their gain within the area's limits. |
| Read only | Status and level meters for the selected channels. |
| Control surfaces | Only the published surfaces and elements granted to the account. |

The volume controls step by up to 1 dB and require a synchronized FIR408
V0113P on Ethernet. The service checks that the output is independent
before each change. The other roles use the read and write capabilities
already available to their DSP and transport.

### Publish a control surface for staff

Sign in to the C50 as an administrator. Create a staff account under **Users** with **Control surfaces** permissions. Create an area for the DSP and its permitted channels under **Areas** if needed.

Open a surface in the **Control surfaces** editor and select **Share** beside **Save surface**. Choose the area and check the accounts that should receive the current elements. Expand an account's element choices to give it a subset. Confirm the share to save the publication and the selected accounts' changes together. JSON import and export remain available for exchanging layouts.

In **Users**, open a surface account to review or change the same grants. Check a surface to grant its current elements, expand it to pick individual elements, or clear the entire selection to revoke access. Layout revisions keep existing element grants by ID. Added elements require explicit assignment, even if an account previously had every element.

After sign-in the first assigned surface opens directly. A selector at the top appears when the account can use multiple surfaces. Use **Surface tools** to read DSP values and enable live control. Switching surfaces requires a fresh read and live enable before changing values. The named sign-out button is in the page header.

The account can read the DSP channels in the published surface's area. The element grants control what the surface displays and what it can change. On each write, the router checks the publication revision, area, element grant, operation, channel and absolute value limits. Area gain limits also apply. Mapped writes use the FIR408 V0113P LAN broker. A policy row grants one channel setting, PEQ band field, matrix crosspoint, or dynamics parameter. Matrix writes require both the source input and destination output in the area. The broker checks the independent channel, preserves sibling fields and verifies the DSP readback. A stale publication, revoked grant or changed device record stops a write. Administrators can also import or delete publications under **Users → Published control surfaces**.

The C50 stores password hashes and area assignments locally in
`/etc/dsp408/accounts.tsv` and expires sign-ins after 12 hours. Account mode
closes the old unauthenticated console on port 8080. SSH and the administrator
console at `https://dsp.lan:8443/` remain available for maintenance.
To switch back to the previous access mode, remove `accounts-enabled`
and restart `dsp408`. The stored account and area records are kept.

## Monitor and control several DSPs

Pass `--devices /path/to/dsp408-devices.json` to the service installer to
configure additional targets alongside the primary C50 Ethernet device.
For an existing service, pass the same option to `tools/update_c50.py`.
The array replaces the additional devices and keeps the primary DSP
address, port and metering mode. An empty array also enables the device
registry on older installations that have only the primary DSP.
Keep actual addresses and local device aliases in your installation files.
This example adds an Ethernet DSP and a USB Mini.

```json
[
  {"id": "foh", "label": "FOH", "transport": "tcp", "address": "192.0.2.20", "port": 9761},
  {"id": "stage", "label": "Stage Mini", "transport": "usb", "device": "/dev/dsp408/stage"}
]
```

Use a unique ID for each physical DSP. The existing Ethernet target uses
`default`. Additional Ethernet targets use direct settings requests and
their own meter service. For a FIR408 V0113P that should maintain a
settings cache and reuse its Ethernet session, set `"broker": true` on
that target. Each broker writes its own cache.

USB targets require a USB host port, hidraw support, and a binary built
with `USB=1`. Use the binary from the build directory's `usb/`
subdirectory. Have the host's hotplug rules maintain each alias under
`/dev/dsp408/` as an absolute symlink to the device's current
`/dev/hidrawN` node. Bind the rule to the intended physical USB port or
device identity, so plugging and unplugging devices preserves their
configured IDs. The authenticated USB HTTP API supports the firmware's
checked preset operations.

Open `/devices.html` on the router to see the registered devices and their
live levels together. Select a device to open its channel settings and
supported controls. Use the HTTPS listener and sign in for edits. The
original console is still available at `/`.

The API lists the configured devices at `GET /cgi-bin/dsp/v1/devices`.
`GET /cgi-bin/dsp/v1/devices/{id}` describes the selected transport's
operations. Request an operation at `/cgi-bin/dsp/v1/devices/{id}/{operation}`
with the usual parameters and headers. For example, each
`GET /cgi-bin/dsp/v1/devices/{id}/live-meters` reads levels from the
corresponding device and keeps its meter session independent of the others.

When updating an installation configured with USB targets, include
`--usb` in the updater command to retain USB support.

## Build an update or update the installed service

Run these from a Git checkout with the host test dependencies installed.
Set `dsp_toolchain` to the extracted toolchain directory used for the
MIPS build. Use `--ref` to select the commit to build.
[Host test dependencies](../README.md#build-and-test-on-linux)

```sh
python3 tools/update_c50.py --toolchain "$dsp_toolchain" --build-only
```

This writes a local package under `build/releases/`. To apply a release
to the existing service, run the updater without `--build-only`.

```sh
python3 tools/update_c50.py --toolchain "$dsp_toolchain"
```

To update the package and configure additional devices together, add
`--devices /path/to/dsp408-devices.json`. Omit this option to keep the current
device configuration. Add `--usb` when the service uses USB targets.

For an account-enabled installation, the updater adds control-surface routing to a recognized, generated CGI wrapper while preserving its existing devices. If the installed wrapper is customized, use `--devices` with the complete existing list of additional devices to regenerate it.

The router sends `Cache-Control: no-store` on HTML pages, including the default
login page and bookmarks with query parameters. Links between **Users**, the
control panel and sign-in carry the installed UI version, including when a
language is selected. This lets a browser request the current page even if it
cached the same route before the update. JavaScript and stylesheet URLs
include content hashes, so browsers can reuse assets that match the installed
release.

The updater applies the release over SSH. It waits up to 12 seconds for
the settings lock before stopping the service, then up to 12 seconds for
the DSP session lock. It restores the prior files if the service checks
fail or the SSH connection drops before the router receives confirmation.
The updater extracts the package in RAM and stages only changed files in
flash. If both versions cannot fit in flash, it keeps the backups in RAM and
replaces one file at a time. Keep the router powered during the update.
The update retains credentials and the initial status. With `--devices`,
it also checks the registry and each configured meter service before
committing. If rollback fails,
the router keeps `rollback.log` and the remaining backups in the
`/etc/dsp408/.update.*` directory named in the error.
After updating, `http://192.168.0.2:8080/release.json` identifies the
installed commit. In account mode, use `https://dsp.lan/release.json`.
See the [update reference](reference.md#update-an-installed-c50-service).

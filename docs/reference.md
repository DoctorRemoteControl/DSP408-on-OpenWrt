# DSP408 reference

[Project overview](../README.md) · [Installation](installation.md)

The persistent C50 service keeps the FIR408 V0113P settings in a shared
RAM snapshot. Use the console, `dspctl`, or the HTTP API to read the
snapshot and make verified changes. Use `dsp408-info` directly to query
other supported firmware or capture diagnostic data.
[Firmware support](../README.md#firmware-support-over-ethernet)

The examples use `archer-c50` as the SSH alias, `192.168.0.2` as the
router LAN address, and `192.168.0.166:9761` as the DSP address. The
optional local console name is `dsp408.lan`. [Installation](installation.md)

- [Web console](#use-the-web-console)
- [SSH commands](#control-the-configured-fir408-over-ssh)
- [HTTP API](#http-api-v1)
- [Wi-Fi uplink](#wi-fi-uplink)
- [Direct CLI commands](#run-on-the-archer-c50)
- [Checked channel link edits](channel-links.md)
- [Stored test tone](#stored-test-tone)
- [Build and test](#build-and-test)
- [Protocol and hardware verification](protocol.md)

## Use the web console

The DSP console, standalone meters and Archer C50 Wi-Fi tool support English
and German. On first use they select a supported browser language, with
English as the fallback. Select **English** or **Deutsch** in the header to
save your preference in this browser. A language change reloads the page.
If a setting or Wi-Fi selection has an unapplied edit, you can cancel the
switch to keep working. Channel names, preset names and SSIDs are displayed
as received from the device.

The web console has five views. The top row of LEDs shows the four inputs
(A–D) and eight outputs (1–8), including in the crossover, EQ, routing and soundcheck
workspaces. A green dot means a level at or below 0 dB. An orange diamond
means above 0 dB. A red square means the firmware profile detected a clip.
The FIR408 V0113P profile detects clipping on all twelve channels.
Samples with an unknown clip state show level colors without the red square.
For the FIR408, the displayed number follows the original editor's
firmware amplitude scale.
An unlit ring means there is no current reading.
After a channel reports a clip, **Last clip** shows its channel and local time
below the LEDs across workspaces. A count such as `InA +1` indicates simultaneous
clips. The marker stays until a newer clip, a firmware change, or a page reload.

- **Overview** shows level, gain and mute for four inputs and eight outputs.
  On a phone, choose **All**, **Inputs** or **Outputs**. Tap a channel name
  to open its settings, or tap its gain to see the gain control, phase and delay.
  Choose **Soundcheck meters** to monitor all twelve channels together.
  In landscape, all twelve levels and their clip indicators fit on one screen.
  During automatic metering, a sampled clip or limiter event stays visible
  for up to two seconds after its last active sample. A failed level read
  marks the last reading as stale. The standalone manual meter view shows
  its indicators for two seconds after a read.
- **Routing** displays one row per output and one column per input. Select
  a cell to inspect its gain and the inputs feeding that output. Use the
  corresponding **Apply** button to send an edit. **Full screen** opens
  the matrix beside the crosspoint controls in landscape. Closing this
  workspace keeps your selection and draft. Leaving the Routing tab asks for
  confirmation if you have unapplied changes.
- **Channels** shows gain, mute, name, delay, polarity and channel links.
  Under **FIR**, choose **Draw filter** to design a filter. In HTTPS edit mode, **Import file** accepts text files with 512
  coefficients for `InA`, `InB` and `Out8`.
- **EQ** opens the selected channel’s parametric EQ and its response curve.
  Choose **Full screen** to expand it. On a landscape phone, swipe up
  from the plot background to the selected band's controls. Swipe down from
  the top of the controls to return, or tap **Curve** and **Band** in the header.
  Turning the phone or changing pages keeps the selection and drafts. Larger landscape screens show
  the plot and controls side by side.
  The green curve includes all enabled bands. The dashed curve previews the
  selected filter even while it is bypassed.
  Drag a numbered point to change frequency and, for peak or shelf filters, gain.
  Release the point to send the change to the DSP and read back the stored values.
  Use the fields for precise settings, Q, filter type, and bypass. The browser
  previews the response from 20 Hz to 20 kHz as you edit. **Magnitude** shows
  the estimated level in dB and **Phase** shows the estimated phase shift in
  degrees. **Band values** lists every band's settings, including drafts.
  Select a band number in the table to edit that band. Use **Apply** to send
  values entered in the selected band's fields and read back the stored values.
  [Audio EQ Cookbook](https://www.w3.org/TR/audio-eq-cookbook/)
- **Crossovers** compares the confirmed IIR high-pass and low-pass settings of
  all eight outputs on one logarithmic scale from 20 Hz to 20 kHz. Each row
  shows cutoff frequencies and modes. A bypassed filter has an open end.
  Select a row to edit either filter. An asterisk marks an output with a
  draft. Its chart updates after readback. Switch rows or open **Full screen**
  to keep working on the same drafts. In landscape, the editor sits beside
  the chart. On FIR408 V0113P, select **IIR** or **FIR** under **Signal path**.
  In IIR mode, choose **FIR generator** to prepare the stored filter while the IIR
  pair stays active. FIR mode opens the generator directly.
  On DSP408 V0104, select an input for its read-only high-pass and low-pass settings.
  In this console, DSP408 V0104 provides read-only output filters.
  FIR408 V0113P supports individual high-pass and low-pass writes in edit
  mode. Use the [direct LAN commands](#run-on-the-archer-c50) for verified
  independent-channel writes on DSP408 V0104.
- **Dynamics** shows the selected channel’s processing. FIR408 V0113P has a
  **Gate** and **Compressor** on each input and a **Limiter** on each output.
- **Presets** shows the active preset and loads the 19 FIR408 user slots.
  The preset name in the header opens the same controls. In edit mode you can
  recall `F00` or `U01` through `U19` and save the active settings to a user slot.
- **Device settings** (gear) exports the 32
  configuration blocks for DSP Raider, individual FIR windows for `InA`,
  and all 512 FIR coefficients for `InA`, `InB` and `Out8`. Choose
  **Prepare FIR backup**, then **Download FIR file** to get a text file
  accepted by **FIR → Import file**. **Device settings → Tools** also opens the offline FIR Painter.

The console enables write controls for the channels verified on the
current firmware. The C program validates every input and confirms a
write after the DSP acknowledges it and reports matching settings.

### Mobile web preview on the C50

After the [MIPS build](#build-and-test), `make web-preview` starts a
separate `uhttpd` instance in router RAM on port 8080. A simulator on the
Ubuntu development machine handles all writes. Keep the terminal open
while using the preview. Press Ctrl+C to stop it and remove the temporary
router directory.

The console marks the preview as a test instance. The preview and the
live console share port 8080 and run there one at a time.

## Live console on the C50

At startup and after reconnecting, the C50 reads all 32 active
configuration blocks. It keeps the verified snapshot in RAM across page
loads and shares it with every browser. Overview shows the last sync
time. Channel, Crossovers and Routing load their settings from the same snapshot.
The bundled installation snapshot is a fallback until the first
synchronization. For changes made outside the console, API clients can
request a full synchronization with `refresh-status`. For a connected
DSP, `cached-status` shows `syncing` once the service accepts the request
and until the new snapshot is ready. The browser keeps the last verified
settings available for viewing during that time.

Presets uses the directory captured during startup and the active name
from the configuration snapshot. Opening the list after a complete
startup only reads the C50 cache. Verified saves update the saved slot
and the active name. If a save finds a different name on the DSP, the
response reports the conflict and updates the cached name for that slot.
After `refresh-status` or an incomplete startup directory, the first
directory request reads it on the shared session and caches the result.

Levels update automatically in all visible console views when the DSP is
synchronized. They pause while the page is hidden or the console is busy
with device settings. The C50 stops requesting meter frames when no
client requests levels. An idle FIR408 session sends a session notice
after ten seconds to keep the connection active.
After a meter timeout the C50 leaves the request pending on the session.
It discards the expired reply before sending another meter request. After
three consecutive sample timeouts, it reconnects and reads a fresh
configuration before resuming live levels. A successful sample clears
the timeout count.
The `status` and `live-meters` API operations share the same level sample
for up to 250 ms and count unanswered requests together.

**Sign in to edit** opens HTTPS on port 8443 using the same hostname or
IP address. The username is `dsp`. Use the local CA and the password
created during [installation](installation.md#create-local-https-credentials).
The controls become available as soon as the C50 has synchronized.
While the C50 reconnects or refreshes, the last known values stay visible
in read-only mode.

Gain, mute, delay, polarity, and name controls use the confirmed value
returned by the write request. A successful change updates its channel
from that value. The confirmation comes from the DSP ACK and the
targeted readback performed by the C50. The C50 copies the confirmed
blocks into the shared snapshot. A verified preset recall supplies all
32 blocks for the new snapshot.

The broker holds manual priority during a loan and publishes the verified
readback before releasing the lock. If the request disconnects or its
25-second loan expires, the broker closes the TCP session and releases the
lock so synchronization can resume. The borrower holds a duplicate of the
same lock, which protects its open TCP connection if the broker crashes.
External operations retain manual priority for the duration of their lock.

The `/etc/init.d/dsp408` init script starts the metering service at boot
along with two web server instances that share the console under
`/etc/dsp408`. HTTP on port 8080 is read-only. HTTPS on port 8443 requires
a login and allows the writes supported by the firmware and channel.
Both instances share the same DSP connection and snapshot on the C50.

To install the service for the first time, run
`python3 tests/install_web_service.py --sample FILE --credentials DIRECTORY`.
The status file contains the `--status` result plus an ISO 8601
`recorded_at` timestamp. The credentials directory contains `ca.pem`,
`server.crt`, `server.key`, `password.hash`, and `DSP408-access.txt`.
The server certificate and key use DER format. The installer uses the
password from the `Password: ` line of `DSP408-access.txt` to verify the
login. `password.hash` contains the corresponding modular crypt hash.
[Full installation walkthrough](installation.md)

### Control the configured FIR408 over SSH

On a C50 with the persistent service, run `ssh archer-c50 dspctl --help`
for the command list. All commands target the FIR408 configured for that
service. SSH access uses the router's existing login. The same service
owns the DSP session and publishes confirmed settings to the web console.

```sh
ssh archer-c50 dspctl status
ssh archer-c50 dspctl meters
ssh archer-c50 dspctl presets
ssh archer-c50 dspctl get peq-json Out3
ssh archer-c50 dspctl gain Out8 -6
ssh archer-c50 dspctl mute InA on
ssh archer-c50 dspctl route Out3 InA+InD
ssh archer-c50 'dspctl preset-recall U02 "Band setup"'
ssh -T archer-c50 'dspctl fir-upload InA "Room EQ" -' < coefficients.txt
```

`status` returns the synchronized channel settings without sending
another read to the DSP. `connection` reports `syncing`, `offline`, or
`ready` along with the latest snapshot. `meters` requests a level sample
from the same service. Use `get` with a read operation and its arguments,
in the order `channel`, then `value`. See the [read operations](#read-operations)
for names and argument types.

Successful commands write JSON to standard output. Failed commands write
the error to standard error and exit with a nonzero status. Gain, mute,
delay, polarity, name, and crossover commands return the settings read
back from the DSP. Crossover confirmation includes both filters of the
selected output. Other writes return `{"ok":true}` after confirmation. Specify the
current slot name when saving via `preset-store` to guard against
overwriting a different preset. The optional name on `preset-recall`
checks that the selected user slot still has that name. FIR upload accepts
a file on the router or `-` for a 512-coefficient text file piped over SSH.

### Update an installed C50 service

`tools/update_c50.py` builds and tests a Git commit in a temporary
directory. The program, SSH launcher, web console, and OpenAPI document come from the
same commit. Use `--ref` to select a commit. The default is `HEAD`.
Use `--toolchain` to select the extracted OpenWrt toolchain directory
from the [MIPS build](#build-and-test).

```sh
python3 tools/update_c50.py --toolchain "$dsp_toolchain" --build-only
python3 tools/update_c50.py --toolchain "$dsp_toolchain"
```

`--build-only` writes the verified package to `build/releases/`. The
second command updates the running service over `ssh archer-c50`. The
HTTPS check uses the CA and login from `~/.local/share/dsp408/web-access`.
Use `--credentials` to select a different directory.

The router verifies the package files against their SHA-256 checksums,
backs up the previous version, and briefly restarts the DSP408 service.
The update retains local certificates, login, service settings, and the
saved status snapshot. After the restart, the command checks that HTTP
rejects writes, HTTPS requires and accepts the login, and the correct
OpenAPI and package files are served. If the development machine fails
to report a successful check within 60 seconds, the router restores the
previous files and restarts the service. `/release.json` lists the Git
commit and checksums of the installed package files.

### Standalone metering

`python3 tests/run_web_live.py --console --sample FILE` installs the
read-only console in router RAM. Omit `--console` to use a `--meters-json`
reading for the meters-only view.

`--meters-json <IPv4> [Port]` takes a single level reading on DSP204,
DSP206 and DSP408 with V0104 or V0104P, and on FIR408 V0113P or V0115P. The JSON
includes `firmware` and the fields `id`,
`level_db`, `limiter_active`, and `clip` for each channel. An unavailable
level is `null`. The limiter field reports the corresponding output bit
and is `null` on inputs. The persistent service also checks the
synchronized FIR408 limiter settings. Both FIR408 profiles report CLIP
on all four inputs and eight outputs in JSON. V0113P uses measured
off and on bounds. V0115P uses the firmware threshold, with one
ambiguous packed value per channel type. Ambiguous readings and invalid
amplitudes produce `null`.

FIR408 samples additionally include `editor_level_db`, calculated as
`20 × log10` of the unpacked amplitude. The editor uses −140 dB for zero
and the silence sentinel. A negative or nonfinite amplitude gives `null`.
The overview and meter view use this field. V0113P continues to provide
the historical relative scale in `level_db`. V0115P reports the editor
scale in both fields. `dspctl meters` returns the same fields from the
live meter service.

V0104 and V0104P samples use the editor scale in both fields and report CLIP for
each physical channel. The output records include `output_dynamics`
for the panel LIMIT indication. [V0104 meter fields](classic-v0104-meters.md)

The `--meterd` command with `--meters-only` serves the same data through
`live-meters` for these firmware versions. A directly addressed CGI can
share that service and read compact channel status, routing, crossovers, link groups, parametric EQ and
dynamics in a separate DSP session.
Use the same lock and socket paths for both processes.

```sh
dsp408-info --meterd 192.0.2.20 9761 /tmp/dsp.lock /tmp/dsp-meter.sock --meters-only
dsp408-info --cgi 192.0.2.20 9761 '' /tmp/dsp.lock /tmp/dsp-meter.sock
```

The second command is the read-only web server CGI invocation. The
standalone **Live Meters** preview uses its directly addressed read-only CGI
and works independently of the persistent FIR408 V0113P configuration broker.
After identifying the firmware from a meter reading, this view offers
**Read crossovers** for DSP204, DSP206 and DSP408 with V0104 or V0104P.
DSP204, DSP206 and DSP408 V0104 and V0104P, plus FIR408 V0113P and V0115P,
offer **Read channel links**.
DSP408 V0104P offers **Read dynamics**.

## HTTP API v1

The mobile console and external clients use the same operation paths
under `/cgi-bin/dsp/v1/`. Download the complete OpenAPI specification at
`http://192.168.0.2:8080/openapi.json` on the C50 or in the console under
**Device settings**. It documents read and write operations, input fields,
value ranges, and responses. `uhttpd` serves the API through `dsp408-info`.
Calls using `op` still work at `/cgi-bin/dsp` and `/cgi-bin/dsp/v1`.
[OpenAPI specification](../web/openapi.json)

<a name="compact-test-tone"></a>

### Stored test tone

DSP204 and DSP206 V0104 and V0104P expose the test-tone source and stored sine
frequency on direct LAN. DSP408 V0104 and V0104P support test-tone reads
on direct LAN or USB. Mini and Mini Pro V010 support the CLI and API reads
over USB. In the LAN console, open **Device settings → Test tone** and
choose **Read test tone**. The standalone **Live Meters** page also offers
this read for both DSP408 profiles.

On DSP204, DSP206, and DSP408 V0104 with a write-enabled direct LAN
connection, use **Apply source** to select analog input, pink noise, white
noise or sine. **Start sine** uses the selected frequency. Choose **Analog
input** and **Apply source** to return to the analog signal. DSP408 V0104P
and USB test-tone access are read-only.

| HTTP operation | Request | Successful response |
| --- | --- | --- |
| GET `test-tone` | No fields | Firmware, source, raw source, raw sine selector and frequency in Hz |
| POST `test-tone-source` | `value=analog\|pink\|white\|sine` | `ok: true` and the confirmed settings in `readback` |
| POST `test-tone-sine` | `value=0..30` | `ok: true` and the confirmed settings in `readback` |

For a standalone CLI session, use the DSP's IPv4 address and optional TCP
port. These examples use a documentation address.

```sh
dsp408-info --test-tone-json 192.0.2.20
dsp408-info --set-test-tone-source-json pink 192.0.2.20
dsp408-info --set-test-tone-sine-json 17 192.0.2.20
dsp408-info --set-test-tone-source-json analog 192.0.2.20
dsp408-info --test-tone-json --usb-device /dev/hidraw6
```

Drop `-json` for text output. Selector 17 selects 1 kHz. The 31 available
selectors run from 20 Hz through 20 kHz. Reads return the full stored
16-bit words and use `null` for an unknown source or frequency. A
source-only write preserves the current valid sine selector. If that
selector is invalid, choosing analog sets it to zero. Choosing a sine
frequency sets both the source and the exact selector. If a write fails
verification, read the test-tone settings again before editing.

The HTTP routes share the direct settings lock and pause a configured
meters-only service during the transaction. Use the direct CLI while the
meter service is stopped or while holding the same locks. The operation
changes the DSP's runtime source.

### USB HTTP mode

On a Linux or OpenWrt host with hidraw, use the `make USB=1` binary in
the CGI wrapper. The device path is a local `/dev/hidrawN` node. The
origin argument can be an empty string for GET-only access. A configured
origin allows preset recall and store with a matching `Origin` header.

```text
dsp408-info --cgi --usb-device <device> <origin> <lock-file> [meter-socket]
dsp408-info --meterd --usb-device <device> <lock-file> <meter-socket>
```

The API index reports whether writes are enabled and lists the available
USB routes. Use `status`,
`channel-status`, `channels`, `matrix`, `matrix-json`, `dump` and `meters`
to read settings or levels on supported firmware. `names` supports Mini
and Mini Pro, whose matrix
reports input assignments with `null` crosspoint gains in JSON.
On Mini and Mini Pro V010, `channel-status` reads the eight channel
settings without querying levels. `status` also returns one meter sample
and shared input SIGNAL and CLIP. The channel rows have null input delay
and unavailable individual CLIP and limiter flags.
`mini-links` and `mini-links-json` read the raw link masks on Mini and Mini Pro V010.
The JSON response also resolves valid masks into channel groups.
`clip` reports the clip state for the connected firmware.
`capabilities` identifies the connected USB firmware and lists its preset slots.
It reports `preset_write` when the firmware supports recall and store and the CGI
has a configured origin. The write channel and FIR import lists are empty.

Use `presets`, `presets-json`, `active-preset-slot`, `preset-name` and
`preset-name-json` over USB on the [supported firmware profiles](usb.md#recall-and-store-presets-from-the-shell).
The directory includes names and availability for all user slots. Use `POST preset-recall`
with `value=F00` or a user slot and optional `arg1` for the expected user slot name.
Use `POST preset-store` with `value` for the user slot, `arg1` for the new name,
`arg2` for its previous name and optional `occupied=0` or `occupied=1` to check
the slot's availability before writing. Both operations return `{"ok":true}`
after verification.
FIR-specific detail, Wi-Fi uplink, `cached-status` and `refresh-status`
routes are outside the USB API. The stock Archer console deployment
uses the Ethernet broker and its settings snapshot.

The optional meter daemon adds only `live-meters`. Its Unix socket and
the CGI must use the same device, lock file and service account. A direct
CGI read pauses the daemon and acquires the shared lock while its child
process reads the DSP. A later live meter request can reopen the device
and retain that session for subsequent samples. The CGI is the regular
entry point for preset operations while live metering is running. The shell
recall and save reserve the local HID device for the full transaction. Close
continuous meter views and other controllers, then let their device
sessions finish before running it.

### Wi-Fi uplink

The C50 installation includes a separate Wi-Fi settings page. Choose
**Device settings → Router Wi-Fi settings** or open
`https://192.168.0.2:8443/wlan.html` on the reference setup. Sign in with
the same `dsp` credentials as the HTTPS console. The page can join an
open or WPA2-Personal network even when the DSP is offline. The C50
uses DHCP and continues connecting if the phone briefly loses Wi-Fi
during the restart. If joining fails, the script tries to restore the
previous OpenWrt settings. A connected status confirms Wi-Fi association
and DHCP. Check Internet access separately.

Devices on the LAN ports and the router's LAN Wi-Fi can reach the
Internet over IPv4 through a working uplink. The firewall forwards outbound
traffic from the DSP LAN to the uplink zone and applies masquerading
there.

When the LAN access point and the uplink use the same radio, they
share a channel. The DSP LAN `192.168.0.0/24` and the uplink network must
use separate address ranges.

The authenticated HTTPS API offers `wlan-status`, `wlan-scan`, and
`wlan-connect`. Send the password in the POST body. The C program passes
it to `dsp408-wlan.sh` on stdin, and the script stores it in the OpenWrt
wireless configuration.

The console controls one configured DSP. For remote access, configure a
VPN such as WireGuard on OpenWrt and verify peer reachability separately.

### Account control surfaces

The operator page uses the HTTPS account session and a device-specific path.
OpenWrt uhttpd forwards only selected headers to CGI, so the operator puts the
surface ID and revision in the path. Writes also identify the widget.

```text
GET  /cgi-bin/dsp/v1/devices/{device}/surfaces/{id}/{revision}/{operation}
POST /cgi-bin/dsp/v1/devices/{device}/surfaces/{id}/{revision}/{widget}/{operation}
```

The session cookie remains required. These identifiers select the grant to
check. The server verifies the assigned device, channels, widget, operation
and limits before a write. Direct function grants use `@function-{index}`
and the account's recipient revision. Surface controls use the published
surface revision. Both require the current DSP settings version and fader
guard for changes. The CGI also accepts the prior header-based selectors
on servers that forward them. A request combining both forms is rejected.

### Read operations

The read-only API is available at `http://192.168.0.2:8080`. Set the
`X-HTTP-Method-Override: GET` header on GET requests. The root API path
without a query returns the API version, a link to the OpenAPI
specification, and the operations available through that endpoint.
Operation paths include the operation name in the URL. The `query` and
`form` lists describe fields for the existing `op` calls. The operation
list and `capabilities` are available without a DSP connection.
In the persistent installation, channel status, matrix, EQ, dynamics,
crossover, and FIR metadata reads use the verified RAM snapshot. The
preset directory uses its cache when complete, including the active slot and
occupancy flags from startup. FIR coefficients, meters, and diagnostic dumps
are read from the DSP.

```sh
dsp_api=http://192.168.0.2:8080/cgi-bin/dsp/v1
curl -fsS -H 'X-HTTP-Method-Override: GET' "$dsp_api"
curl -fsS -H 'X-HTTP-Method-Override: GET' "$dsp_api/status"
curl -fsS -H 'X-HTTP-Method-Override: GET' "$dsp_api/live-meters"
```

| Operation | Query fields | Response |
| --- | --- | --- |
| `capabilities` | | Firmware, writable channels, and preset and FIR import capabilities |
| `status` | | Active preset name, settings and levels for all physical channels. The persistent FIR408 service shares level samples with `live-meters`. |
| `channel-status` | | Active preset name and settings for all physical channels. The persistent FIR408 service uses its snapshot and returns 503 until synchronized. |
| `cached-status` | | Readiness, timestamp and latest verified channel settings. Available with the persistent service. |
| `refresh-status` | | Queue a full refresh of the active configuration. Poll `cached-status` for completion. |
| `meters`, `live-meters` | | Signal levels, clip status, and limiter status. `live-meters` uses the metering service in the persistent installation. |
| `dump` | | Device configuration for DSP Raider |
| `fir-windows` | `channel=InA`, `InB` or `Out8` | First 512 reported FIR coefficients |
| `fir-backup` | `channel=InA`, `InB` or `Out8` | Stored filename and first 512 reported FIR coefficients in one session |
| `fir-file-name` | `channel` | Stored FIR filename |
| `fir-window` | `channel=InA`, `value=0` through `39` | One FIR coefficient window |
| `channels`, `names`, `matrix`, `clip`, `gates`, `input-compressors`, `output-compressors`, `limiters`, `crossovers`, `fir`, `presets` | | JSON with the device output in `text` |
| `peq`, `fir-mode` | `channel` | JSON with the selected channel's output in `text` |
| `preset-name` | `value=active` or a user slot supported by the firmware | JSON with the preset name in `text` |
| `peq-json` | `channel` | `bands` with frequency in Hz, Q, gain in dB, type and individual bypass, plus `global_bypass` on compact DSP LAN and Mini USB |
| `matrix-json` | | `outputs` with the physical crosspoints, each with `enabled` and its saved `gain_db` |
| `mini-links-json` | | USB Mini and Mini Pro input and output banks, each with `raw_masks` and `groups` |
| `gates-json` | | `inputs` with threshold in dB and attack, release, and hold times in milliseconds |
| `input-compressors-json` | | `inputs` with threshold and knee in dB, attack and release in milliseconds, frequency in Hz, and ratio and type indices |
| `output-compressors-json` | | `outputs` with threshold and knee in dB, attack and release in milliseconds, and ratio index on DSP204/DSP206 direct LAN and DSP408 V0104P LAN or USB |
| `limiters-json` | | `outputs` with threshold and knee in dB, attack and release in milliseconds, and ratio index |
| `crossovers-json` | | `outputs` with `hp` and `lp` frequency and mode per output, plus `inputs` on DSP204, DSP206 and DSP408 V0104 and V0104P |
| `links-json` | | `inputs` and `outputs` with each channel's link state, group owner and members on DSP204, DSP206 and DSP408 V0104 and V0104P, and FIR408 V0113P and V0115P |
| `fir-mode-json` | `channel=Out1` through `Out8` | Channel and active FIR/IIR mode |
| `active-preset-slot` | | `F00` or the active user slot |
| `presets-json` | | `active_name` and `slots` with user preset names. Slot counts are 19 for FIR408 V0113P, 20 for DSP408 V0104 and 30 for USB Mini and Mini Pro V010. V0104, both Mini profiles, and broker-backed FIR408 directories also report availability. The broker returns the confirmed FIR408 slot in `active_slot`. |
| `preset-name-json` | `value=active` or a user slot supported by the firmware | `slot` and `name` |

`fir-backup` returns HTTP 409 when the DSP reports an empty first
coefficient window for the requested channel. A transport error or an
incomplete backup returns HTTP 502.

The channel, crossover, routing, and preset views use the structured responses.
Each structured dynamics response includes `firmware` and lists entries
in channel order. Each entry includes `channel`. Saved gate release and
hold times can be below the write minimum of 10 ms.
Compressor and limiter reads return the saved 16-bit ratio and knee values.
Classic limiter reads report the fixed ratio index 15. The FIR408 console
shows a read-only record if either value is outside its editing range.

Cached channel, routing, EQ, crossover, dynamics, and FIR mode responses include a
`settings_version` string. The console sends that value with the edit.
API clients can include the same optional field. If the snapshot changed
in the meantime, the router returns HTTP 409 before writing to the DSP.
The EQ editor reloads the current bands and discards drafts for affected
bands. Channel, crossover, dynamics and routing forms keep manually
edited fields and write feedback when the console refreshes their
confirmed values. If a DSP value changed in an edited field, the form
shows the current value for review before the next Apply. After a
confirmed write, the console uses the updated C50 snapshot for subsequent
changes.

Over SSH, `--peq-json`, `--matrix-json`, `--crossovers-json`,
`--fir-mode-json`, `--active-preset-slot`, `--presets-json`, and
`--preset-name-json` return the same fields.

```sh
curl -fsS -H 'X-HTTP-Method-Override: GET' "$dsp_api/peq-json?channel=Out8"
curl -fsS -H 'X-HTTP-Method-Override: GET' "$dsp_api/matrix-json"
curl -fsS -H 'X-HTTP-Method-Override: GET' "$dsp_api/presets-json"
curl -fsS -H 'X-HTTP-Method-Override: GET' "$dsp_api/preset-name-json?value=U19"
```

### Write operations

For gain, mute, delay, phase, and name writes, add `readback=1` to the
URL-encoded form to receive the channel ID and the verified value in
the response's `readback` object.

The persistent service accepts writes at `https://192.168.0.2:8443`.
Requests use HTTP Basic authentication as `dsp`, the
`X-HTTP-Method-Override: POST` header, and the exact
`Origin: https://192.168.0.2:8443` header. The following command changes
the gain of `Out8`. Curl prompts for the password. Use the CA file provided
when installing the service.

```sh
curl -fsS --cacert ca.pem --user dsp \
  -H 'Origin: https://192.168.0.2:8443' \
  -H 'X-HTTP-Method-Override: POST' \
  --data 'channel=Out8&value=-14.1&readback=1' \
  'https://192.168.0.2:8443/cgi-bin/dsp/v1/gain'
```

The 14 channel write operations use `application/x-www-form-urlencoded`
in the POST body. Form bodies and text-based FIR uploads accept an optional
`charset=UTF-8` or `charset="UTF-8"` parameter on `Content-Type`.
Use a decimal point for fractional values. Decimal fields also accept
`e` or `E` exponents. Encode a plus sign in an exponent as `%2B`.
After `channel`, supply the arguments from the
corresponding `--set-*` command as `value`, `arg1`, `arg2`, and so on,
in the same order. URL-encode special characters. For example, send
`InA%2BInD` for the route `InA+InD`. The fields of
`capabilities.write_channels` match the `--set-*` command names and list
the supported channels on the persistent FIR408 service.

On DSP204 and DSP206 V0104 and V0104P, a write-enabled, directly
addressed LAN CGI supports `gain`, `mute`, `delay`, `crossover`, `peq`,
`gate`, `output-compressor` and `limiter` for independent physical channels.
The same service supports `route` and
`matrix-gain` on physical crosspoints, including linked outputs. It can
share a `--meters-only` service. Direct status responses omit
`settings_version`. For confirmed gain, mute or delay values, send
`readback=1`. Operations that require an independent channel return HTTP
409 for linked channels or invalid link banks.

DSP408 V0104 also supports `crossover` writes on all twelve independent
channels through a write-enabled, directly addressed LAN CGI. The driver
compares the entire link bank and both filters after the ACK. Linked targets
or invalid link banks return HTTP 409.

For `crossover`, send the selected pass (`hp` or `lp`) in `value`,
frequency in Hz in `arg1`, and mode in `arg2`. Set `readback=1` to receive
both filters verified during the same write. Use `settings_version` from
`crossovers-json` when editing values from a cached snapshot. If the
frequency or mode on that filter changes while a draft is open, the
console shows the current values and asks for review before applying it.

`preset-recall` expects `F00` or `U01` through `U19` in `value`. For a
user slot, send the name shown during confirmation in optional `arg1`.
Send `arg1=` for an unnamed slot. For `preset-store`, supply the user slot
in `value`, the new name in `arg1`, and the previously read name in
`arg2`. Send `arg2=` if the previous name was empty. Both requests accept the
`settings_version` from `cached-status` when the action was confirmed.
For versioned requests, the broker checks the reviewed active slot, its original name bytes, and the
target slot against fresh replies before writing. A changed selection, name,
or occupancy returns HTTP 409. A failed check after the rename prevents the
flash command. After recall, the broker publishes the 32 validated blocks
once a final name and slot check confirms the same preset is still active.
If the readback is invalid, the API reports
HTTP 502 and the broker starts a new synchronization. A store reports
success after confirming the target slot is occupied and the slot and
active names match the requested name.

For FIR uploads, set the target channel (`channel=InA`, `InB` or `Out8`) and
new filter name (`value`) as query parameters on
`/cgi-bin/dsp/v1/fir-upload`. Include the optional `settings_version` from
`cached-status` when selecting a file to guard the upload against newer
settings. After a conflict, the console requires selecting the file again.
Send the coefficient file as `text/plain` in the POST body, up to 32 KiB.
The file format is the same as for `--import-fir`.

A successful write returns HTTP 200 and `{"ok":true}`. CGI failures
return `{"ok":false,"error":"…"}`. HTTP 400 means invalid input, 403 means
the request was rejected, 404 means the path or operation is unknown,
405 means the method is disallowed, and 409 means the requested operation
conflicts with the current state. HTTP 502 means a device query or readback
check failed. HTTP 503 means the service is busy or unavailable. After a
write failure, read the affected settings again.

## Run on the Archer C50

Use [dspctl](#control-the-configured-fir408-over-ssh) for the installed
FIR408 service. The direct CLI below is for standalone access to a DSP.

`dsp408-info --capabilities` writes a JSON object to stdout and takes no
device address or port. `firmware` identifies the supported firmware as
`FIR408 V0113P`. `write_channels` maps each of the 14 `--set-*` options to
an ordered list of permitted target channels. For example, `--set-mute`
lists all twelve channels. The list comes from the same channel check used
when validating write arguments. This command requires no DSP connection.

```sh
ssh -T archer-c50 /tmp/dsp408-info --capabilities
```

Connect the DSP to a C50 LAN port. The tested FIR408 V0113P is at
`192.168.0.166` and the default TCP port is `9761`.

```sh
ssh archer-c50 /tmp/dsp408-info 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --meters 192.168.0.166
ssh -T archer-c50 /tmp/dsp408-info --clip 192.168.0.166
ssh -T archer-c50 /tmp/dsp408-info --status 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --channels 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --names 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --presets 192.168.0.166
ssh -T archer-c50 /tmp/dsp408-info --preset-name active 192.168.0.166
ssh -T archer-c50 /tmp/dsp408-info --preset-name U19 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --matrix 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --gates 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --input-compressors 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --limiters 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --peq Out3 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --crossovers 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --fir 192.168.0.166
ssh -T archer-c50 /tmp/dsp408-info --fir-window InA 39 192.168.0.166
ssh -T archer-c50 /tmp/dsp408-info --fir-windows InA 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --fir-mode Out1 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --fir-mode Out8 192.168.0.166
```

`--meters` prints a snapshot. For DSP204, DSP206 and DSP408 V0104 and V0104P,
it uses the v1.05 editor's
binary32 amplitude and `20 × log10(amplitude)` conversion. Zero displays
as −140 dB. Negative or nonfinite amplitudes display as `unavailable`.
The dB values use the editor's display scale.

`--channels` reports gain, delay in
milliseconds, and polarity (`normal` for 0° or `inverted` for 180°) for
all four inputs (`InA` through `InD`) and eight outputs (`Out1` through
`Out8`) on DSP408 V0104 and FIR408 V0113P. It reports mute as `on` or
`off` for all twelve channels. On DSP204 and DSP206 V0104 and V0104P,
LAN reads report `InA`, `InB` and the four or six physical outputs,
respectively. The FIR408 bench capture changed one mute bit at a time
and verified restoration in two full configuration dumps per
channel.[^channel-bench]

`--clip <IPv4> [Port]` reports the current CLIP states of `InA` and
`InB` on FIR408 V0113P and V0115P. On the three V0104 and V0104P models it reports
every physical channel. Each call sends one meter query and prints
`unknown` for an invalid or ambiguous sample. This FIR408 example shows
`InA` above the threshold.

```text
DSP: FIR408 V0113P
InA CLIP on
InB CLIP off
```

`--status <IPv4> [Port]` reads channel settings and meters in one TCP
session. `--channel-status <IPv4> [Port]` reads only the settings.
The HTTP `status` and `channel-status` operations return the same JSON.
`firmware` contains the device ID and `preset_name` contains the active
preset name. `channels` lists the physical inputs followed by the physical
outputs. This covers DSP408 V0104, FIR408 V0113P and DSP204/DSP206 V0104
and V0104P. Compact channel status uses a direct LAN session.

| Channel field | Value |
| --- | --- |
| `id` | Channel ID (`InA` through `InD` or `Out1` through `Out8`) |
| `name` | Saved channel name |
| `gain_db` | Gain in dB as a number |
| `delay_ms` | Delay in milliseconds, rounded up to six decimal places so submitting it again preserves the DSP step |
| `phase` | `normal` for 0° or `inverted` for 180° |
| `muted` | `true` or `false` for every channel |
| `level_db` | Current level on the `--meters` scale, or `null` when unavailable |
| `editor_level_db` | FIR408 level on the editor's firmware amplitude scale, or `null` when unavailable |
| `limiter_active` | `true` or `false` for outputs, `null` for inputs |
| `clip` | `true`, `false` or `null`, with the same meaning as in `--meters-json` |

If a required response is missing or invalid, stdout stays empty and
the command exits with code 1.

`--names <IPv4> [Port]` shows the names of the four inputs (`InA` through
`InD`) and eight outputs (`Out1` through `Out8`) on FIR408 V0113P.

`--presets <IPv4> [Port]` reads the active configuration name and the
user preset names. DSP408 V0104 has 20 slots and reports which slots
are occupied. Text marks empty slots with `(empty)`.
`--presets-json` puts the V0104 occupancy in each slot's `available`
field. FIR408 V0113P supplies 19 names. Multiple slots can share a name.

`--preset-name <active|U01..U20> <IPv4> [Port]` reads one name. Use
`active` for the active configuration or a user slot through `U20` on
DSP408 V0104 and `U19` on FIR408 V0113P. The selector is ASCII
case-insensitive. On success, stdout contains the name and a newline.
A connection or protocol error leaves stdout empty and exits with code 1.

`--active-preset-slot` reads the selected slot as JSON on both devices.
It reports `F00` for the factory preset and `U01` through the
firmware's last user slot.

`--recall-preset <F00|U01..U19> <IPv4> [Port]` loads the factory preset or
an occupied user slot and replaces the active configuration. It checks user-slot
occupancy before recall. After the ACK, it reads the active slot and all 32
configuration blocks. It validates the channel settings, then checks the active
name and slot again. Use `--recall-preset-if-name <U01..U19> <Expected-Name> <IPv4> [Port]`
to compare the slot name before sending the recall command. If the name
has changed, the command exits with code 3.

`--store-preset <U01..U19> <Name> <Previous-Name> <IPv4> [Port]` saves the
active configuration to a user slot. The new name must be 1 to 14
printable ASCII characters. Pass the exact current name read from the
target slot, or `''` if the name was empty. If the name has changed
before the first write, the command exits with code 3. When the rename ACK
includes a slot, the program verifies that it is the active slot before sending
the flash command. After the DSP acknowledges `0x21`, the command sends the editor's `0x12` session notice
and waits for its acknowledgment. It checks the target slot's occupied flag in
the 19-slot `0x22` reply, the target name, the active slot, and the active
name. To check all saved parameters, recall the preset and compare the
configuration dumps.

`--matrix <IPv4> [Port]` shows the route mask and stored gains for each
physical output, including gains for inactive routes. DSP408 V0104 and
FIR408 V0113P report four inputs and eight outputs. DSP204 and DSP206
V0104 and V0104P report `InA`, `InB` and four or six outputs through a
direct LAN session. `--matrix-json` and the HTTP `matrix-json` operation
return the same settings as structured data. An unsupported route word yields
`enabled: null` for that output. An out-of-range gain yields `gain_db: null`
for its crosspoint. Other confirmed values remain available.

`--gates <IP> [Port]` reads threshold (dB), attack, release, and hold
(ms) for `InA` through `InD`. `--input-compressors <IP> [Port]` reads
threshold (dB), ratio index, attack and release (ms), knee (dB),
frequency (Hz), and type for the same inputs. Both commands apply to
FIR408 V0113P.

`--limiters <IPv4> [Port]` shows threshold (dB), ratio index, attack and
release (ms), and knee (dB) for `Out1` through `Out8` on FIR408 V0113P.
`--meters` reports current limiter activity.

On DSP204 and DSP206 V0104 and V0104P, direct LAN gate reads cover `InA`
and `InB`. `--output-compressors <IPv4> [Port]` and `--limiters` read the
four or six physical outputs. The limiter ratio is fixed at index `15`.
DSP408 V0104P supports read-only gate settings on `InA` through `InD`, and
read-only compressor and limiter settings on `Out1` through `Out8`. These
commands also accept `--usb-device /dev/hidrawN` on a USB-enabled build.

The `-json` forms of these commands accept the same address and port
arguments and return the structured settings used by the HTTP API.

`--peq <Channel> <IPv4> [Port]` shows frequency in Hz, Q, gain in dB,
filter type, and bypass status for all PEQ bands on the selected
channel. Each input has eight bands and each output has nine. FIR408
V0113P exposes all twelve channels. DSP204 and DSP206 V0104 and V0104P
expose `InA`, `InB` and the four or six physical outputs over direct LAN.
Their `--peq-json` and `peq-json` responses also report the channel-wide
`global_bypass` flag, separately from each band’s `bypass` flag.

`--crossovers <IPv4> [Port]` shows the high-pass and low-pass frequency
and mode for each channel with IIR crossover settings. DSP204 and DSP206
V0104 and V0104P report two inputs and, respectively, four or six outputs.
DSP408 V0104 and V0104P report four inputs and eight outputs. FIR408 V0113P reports
eight outputs. `--crossovers-json` and the direct HTTP endpoints provide
the same readback, including with the optional local USB transport.
The [standalone Live Meters preview](#standalone-metering) offers a
separate **Read crossovers** button for DSP204, DSP206 and DSP408 V0104 and V0104P.

`--links-json <IPv4> [Port]`, `--links-json --usb-device /dev/hidrawN`, and
`GET /cgi-bin/dsp/v1/links-json` read the current link groups over direct LAN or
USB on DSP204, DSP206 and DSP408 V0104 and V0104P, and FIR408 V0113P and V0115P.
The persistent router API can also use its synchronized FIR408 V0113P configuration.
DSP204 and DSP206 have two input rows and four or six output rows respectively.
DSP408 and FIR408 have four input rows and eight output rows. The FIR408
profiles use their own link offsets in the 1556-byte configuration.
Each linked channel reports its group owner and all members, including the
channel itself. A confirmed independent channel has state `independent`.
An invalid bank has state `unknown` for every channel in that bank. Both states
have a null owner and an empty member list. A missing or malformed block fails
the read.

`--fir <IPv4> [Port]` reads the saved FIR settings for `Out1` through
`Out8` on FIR408 V0113P. For `bypass`, it shows only the filter type.
For `lowpass`, `highpass`, and `bandpass`, it also shows the window, the
high-pass and low-pass frequencies in Hz, and the tap count. Windows
with unknown names appear as hexadecimal values. For `external`, it
shows the saved tap count and filename.

`--fir-window InA <0..39> <IPv4> [Port]` reads a single reported
coefficient window for `InA` on FIR408 V0113P. The channel selector is
ASCII case-insensitive. This is a diagnostic read. The command writes
a JSON object to stdout with `channel` (`"InA"`), `window` (window
number), `first_tap` (zero-based index `13 × window`), and
`coefficients` (array of numbers in tap order). In the observed 512-tap
layout, windows 0 through 38 each contain 13 values, and window 39
contains five values starting at tap 507. On a missing or invalid
response, stdout stays empty and the command exits with code 1. Invalid
arguments cause exit code 2.

`--fir-windows <InA|InB|Out8> <IPv4> [Port]` reads the first 512 coefficients
from FIR408 V0113P in a single TCP session. `InA` uses windows 0 through
39. `InB` uses windows 157 through 196, starting at zero-based index 7
and ending at index 11. `Out8` starts in window 1181 at index 7 and ends in window
1220 at index 11. After the handshake, all windows share the same
five-second deadline as `--dump`. Once all 40 responses pass validation,
the command writes a JSON object to stdout with `channel` and
`coefficients` (exactly 512 IEEE 754 values reported by the device, in
tap order). For longer filters, the export contains the beginning of the
filter. On missing or invalid responses, stdout stays empty and the
command exits with code 1. Invalid arguments cause exit code 2.

Captures from test imports show matching values as well as differing or
missing readback values. For both diagnostic commands, it remains open
whether the reported values represent the active filter or the imported
coefficients, and whether they are sufficient for a backup and restore.
The captures cover readback after importing a 512-tap test ramp[^fir-ramp-readback],
readback with missing responses[^fir-missing-readback], mixed data and `FF` padding[^fir-padding-readback],
complete readback after a centered impulse[^fir-center-impulse], and complete readback
after a small test ramp[^fir-small-ramp].

`--import-fir <InA|InB|Out8> <Name> <File|-> <IPv4> [Port]` imports a text
file with exactly 512 finite Float32 decimal numbers. Whitespace, commas,
and semicolons are valid separators. The name must be 1 to 8 printable
ASCII characters, and the file may be up to 32 KiB. Use `-` to read
from stdin. The command overwrites the FIR filter on the target channel.
It reports success after the DSP acknowledges the writes and readback
confirms all 512 values and the new name. For `Out8`, it also verifies
the external filter type and the tap count stored on the DSP. For `InA`
and `InB`, the C50 verifies the name and stored coefficients. The Java
controller also checks the input tap count and the stored bypass
word.[^fir408-catalog-audit] A transfer
or read failure produces exit code 1. The DSP may already have applied
parts of the import. Invalid input produces exit code 2 before any
connection attempt.

The persistent web service keeps the DSP session open. Use the HTTPS
API or web console for a FIR import while the service is running. For
a standalone SSH import, stop the service for the duration of the
command, then start it to synchronize the new configuration.

```sh
ssh -T archer-c50 flock -xn /tmp/dsp408-live-meters.lock.manual \
  flock -xn /tmp/dsp408-live-meters.lock /etc/dsp408/dsp408-info \
  --import-fir InA FIR512 - 192.168.0.166 < filter512.txt
```

In the browser, sign in over HTTPS and wait for the C50 to synchronize.
Choose `InA` or `InB` under **Inputs**, or `Out8` under **Outputs**, then open
**Channel settings → FIR → Import file**. Save the current coefficients with **Device settings →
Prepare FIR backup → Download FIR file** before replacing a filter. For
restoration, upload that text file and enter the stored name shown with
the backup. The file contains only the coefficients. The output's
signal path and filter type are separate settings.

**Channel settings** shows the stored FIR filename from the C50 snapshot.
The name is independent of the signal path.[^channel-bench] `--fir-file-name <Channel> <IPv4> [Port]`
provides the same read over SSH. On `Out8`, the filter takes effect in FIR mode.
Set it in the **Signal path** panel. The FIR408 returned all 512
expected values bit for bit in live tests on `InA` and `Out8`. An archived
upload and readback matched all 512 coefficients on `InB`.[^inb-fir-transfer]
In a test with a 0.5 impulse,
the 1 kHz level at `Out8` dropped by 6.06 dB. After restoring bypass and
IIR mode, the test coefficients could still be read from device memory.

`--fir-mode <Out1..Out8> <IPv4> [Port]` reads the active FIR/IIR mode of the
selected output on FIR408 V0113P and prints `iir` or `fir`.

```sh
ssh archer-c50 /tmp/dsp408-info --set-gain Out8 -14.1 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-mute InD on 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-delay InA 12.5 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-phase Out8 inverted 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-name Out3 SUB_L 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-route Out3 InA+InD 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-route Out3 off 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-matrix-gain Out3 InD -6.0 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-gate InA -48.5 5 120 80 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-input-compressor InD -18.5 7 10 150 3 1000 0 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-limiter Out6 -6.5 15 10 100 0 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-peq Out3 2 1000 1.4 -3.0 peak off 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-crossover Out2 hp 80 lr24 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-crossover Out2 lp 20160 bypass 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-fir-generator Out2 bandpass hamming 80 1000 512 192.168.0.166
ssh archer-c50 /tmp/dsp408-info --set-fir-mode Out1 fir 192.168.0.166
```

`--set-gain` accepts absolute values from −60 to +12 dB with a decimal
point. The program rounds in steps of 0.5 dB up to −20 dB and 0.1 dB
above that. Exact midpoints select the higher gain. For example, −20.9 dB
selects −21.0 dB for a channel, and −19.85 dB selects −19.8 dB.
`--set-mute` accepts `on` and `off` on all twelve channels.

`--set-delay <Channel> <ms> <IP> [Port]` accepts 0 to 680 ms in decimal
or exponential notation. It truncates `ms × 96` to an integer as in the
FIR408 v1.12 editor. For example, `11.903` and `1.1903e1` both select raw
`1142`. The command-line display rounds upward to three decimal places so
copying the displayed delay into another command preserves the same DSP step.
`--set-phase <Channel> <normal|inverted> <IP> [Port]` sets the polarity
to `normal` (0°) or `inverted` (180°). Both commands apply to all twelve
channels on FIR408 V0113P.

DSP204 and DSP206 V0104 and V0104P accept `--set-gain`, `--set-mute` and
`--set-delay` on independent physical channels over direct LAN. The CLI
checks the target link bank and previous value before sending the write.
After the ACK it verifies the target value and the bank’s link words.
Mute confirmation also checks all other bits in the stored mute word.
A delay request of `1.01` ms selects 96 ticks and confirms as `1.000` ms.
The `--set-gain-json`, `--set-mute-json` and `--set-delay-json` commands
return the confirmed channel value as JSON.

`--set-name <Channel> <Name> <IPv4> [Port]` accepts up to eight printable
ASCII characters. An empty argument clears the channel name.

`--set-route <OutN> <InA+InD|off> <IP> [Port]` replaces the entire routing
mask for the selected output. List every input that should feed this
output and join the inputs with `+`. Use `off` to disable all routes to
the output.
With a C50 settings version, the service compares the full FIR408 output row
against the reviewed snapshot before writing. An external change returns HTTP 409
and updates the cached row for the next review.

`--set-matrix-gain <OutN> <InA..D> <dB> <IP> [Port]` sets the crosspoint
gain for one output and input pair. Values range from −60 to 0 dB with a
decimal point and follow the same 0.5 dB steps up to −20 dB and 0.1 dB
steps above that. The editor truncates typed values toward zero to a supported
step. For example, `-6.29` dB selects `-6.2` dB and `-20.9` dB selects
`-20.5` dB. Crosspoint gain is independent of the routing mask.

On FIR408 V0113P the CLI and HTTP service check the output's complete
route word and four gain words before a routing edit. After the DSP ACK,
they read the row again and verify that only the requested value changed.
The HTTP service returns 409 before writing when the starting row contains an unsupported value.

DSP204 and DSP206 V0104 and V0104P accept `--set-route` and
`--set-matrix-gain` over direct LAN. Specify the physical output and
use `InA`, `InB`, `InA+InB` or `off` for routing. For a crosspoint gain,
specify one of the two physical inputs.
The DSP applies each change to the addressed row, including on linked
outputs. The CLI and the write-enabled HTTP operations confirm the full
row and unchanged output link words after the ACK. A stored mask with bits
outside `InA` and `InB`, or a stored gain outside the editor range, returns
HTTP 409 before a write.

`--set-gate <InA..InD> <Threshold_dB> <Attack_ms> <Release_ms> <Hold_ms> <IP> [Port]`
sets all four gate fields. The threshold ranges from −90 to 0 dB, uses a
decimal point, and truncates toward zero to a 0.5 dB step. For example,
−60.3 dB selects −60.0 dB. Times are integers.
Attack ranges from 1 to 999 ms, release from 10 to 3000 ms, and hold from
10 to 999 ms.

`--set-input-compressor <InA|InB|InC|InD> <Threshold_dB> <Ratio-index> <Attack_ms> <Release_ms> <Knee_dB> <Frequency_Hz> <Type-index> <IP> [Port]`
sets all seven compressor fields. The threshold ranges from −90 to +20 dB
and truncates toward zero to a 0.5 dB step. The ratio index (0 to 15), attack (1 to
999 ms), release (10 to 3000 ms), knee (0 to 12 dB), and type index (0 to
9) are integers. Frequency input ranges from 19.686266 to 20160 Hz and
uses the same FIR408 scale as PEQ. Use a decimal point for threshold
and frequency. The type indices 0 to 9 correspond in order to `Bypass`,
`LC6`, `LC12`, `HC6`, `HC12`, `1.0`, `2.0`, `3.0`, `5.0`, and `10.0`.

Gate writes are verified for all four inputs. On `InB` and `InC`, the
bench test changed the attack by 1 ms and verified the complete original
configuration after each restoration.[^channel-bench] Input compressor writes also
support all four inputs.[^compressor-range-readback]

`--set-limiter <OutN> <Threshold_dB> <Ratio-index> <Attack_ms> <Release_ms> <Knee_dB> <IPv4> [Port]`
replaces all five limiter settings for the selected output. The threshold
ranges from −90 to +20 dB, uses a decimal point, and truncates toward zero to a
0.5 dB step. The other fields require integers. The ratio index ranges
from 0 to 15, attack from 1 to 999 ms, release from 10 to 3000 ms, and
knee from 0 to 12 dB.

On DSP204 and DSP206 V0104 and V0104P, `--set-gate` accepts `InA` or `InB`.
`--set-output-compressor` accepts the same operands as `--set-limiter` with
the ratio selectable from `0` through `15`. The compact `--set-limiter`
requires ratio index `15`, which the firmware fixes internally. The
selected channel must be independent. The CLI and directly addressed
HTTP API confirm the complete edited record and the link bank after the
ACK. For output edits they also confirm the other dynamics record on the
selected output. A linked target, an invalid link bank or unsupported
values in the stored target record return HTTP 409 before the write.

The ratio indices for input compressors and output limiters follow
`enums.compressor_ratios` in the FIR408 field library.[^fir408-field-library]

| Index | Ratio | Index | Ratio | Index | Ratio | Index | Ratio |
| ---: | --- | ---: | --- | ---: | --- | ---: | --- |
| 0 | `1:1.0` | 4 | `1:1.7` | 8 | `1:3.5` | 12 | `1:8.0` |
| 1 | `1:1.1` | 5 | `1:2.0` | 9 | `1:4.0` | 13 | `1:10` |
| 2 | `1:1.3` | 6 | `1:2.5` | 10 | `1:5.0` | 14 | `1:20` |
| 3 | `1:1.5` | 7 | `1:3.0` | 11 | `1:6.0` | 15 | `Limit` |

`--set-peq <Channel> <Band> <Frequency_Hz> <Q> <Gain_dB> <Type> <on|off> <IPv4> [Port]`
sets all five settings for one band. Use band numbers 1 to 8 for inputs
and 1 to 9 for outputs. Frequency input ranges from 19.686266 to 20160 Hz,
Q from 0.4 to 128, and gain from −12 to +12 dB. Raw frequency `170`
is 1000 Hz, and a Q input of `1.30` selects raw `21`. The command line
and API return the editor's nominal Q for each of its 101 selector positions.
Writes are verified against the exact selector read back from the DSP. Gain truncates toward zero
to a 0.1 dB step, so −3.19 dB selects −3.1 dB.[^fir408-catalog-audit]
The filter types are `peak`,
`low-shelf`, `high-shelf`, `lp6`, `lp12`, `hp6`, `hp12`, `allpass1`, and
`allpass2`. `on` sets the bypass bit to 1 and bypasses the band. `off`
clears the bit and activates the band. On the FIR408, a write requires an independent channel. After the ACK, the
command checks the channel's EQ blocks, the band bypass mask and the channel
link bank. If the selected band has changed since a versioned browser read,
the API returns HTTP 409 with the current band available for review.

DSP204 and DSP206 V0104 and V0104P accept `--set-peq` and the write-enabled
`POST /v1/peq` on independent physical channels over direct LAN. The write
uses one-based band numbers in the CLI and API. The compact editor conversion
truncates signed gain tenths toward zero, so `3.19` dB selects `3.1` dB.
Before transmission the client reads the whole selected channel and its link bank. Confirmation
after the ACK verifies the changed band, all its companion records, the
individual and global masks, and the bank link words. The `bypass` argument
edits the selected band. The channel-wide bypass is available as a read.

`--set-crossover <Channel> <hp|lp> <Frequency_Hz> <Mode> <IPv4> [Port]`
sets the frequency and mode of one filter. FIR408 V0113P supports
`Out1` through `Out8`. DSP204 and DSP206 V0104 and V0104P support `InA`,
`InB` and the physical outputs over a directly addressed LAN session.
DSP408 V0104 supports `InA` through `InD` and `Out1` through `Out8`
over direct LAN. On these three models, the writer verifies that the
target is independent, checks the ACK and compares both filters and the
complete channel link bank after writing.
`--set-crossover-json` returns both confirmed filters.
Frequency input ranges from 19.686266 to 20160 Hz and uses a decimal point.
The program uses the same frequency selectors as PEQ and displays the
frequency read back in Hz. `bypass` bypasses
the filter and still writes the supplied frequency. The following modes
activate the filter.

| Filter family | Mode names with slope in dB/octave |
| --- | --- |
| Butterworth | `bw6`, `bw12`, `bw18`, `bw24`, `bw30`, `bw36`, `bw42`, `bw48` |
| Bessel | `bs6`, `bs12`, `bs18`, `bs24`, `bs30`, `bs36`, `bs42`, `bs48` |
| Linkwitz-Riley | `lr12`, `lr24`, `lr36`, `lr48` |

`--set-fir-generator <Out1|Out2|Out8> <bypass|lowpass|highpass|bandpass> <window> <HP_Hz> <LP_Hz> <Taps> <IPv4> [Port]`
saves the generator settings for the selected output on FIR408 V0113P
independent of the active FIR/IIR signal path. Even in `bypass`, it
writes the window, both frequencies, and the tap count. For `Out3`
through `Out7`, use `--fir` to read the settings. Enabling writes on
these outputs requires direct verification.

In **Crossovers**, select an output and choose **FIR generator**. The generator
can be configured while IIR remains active. The versioned
`GET /v1/fir-json` response reports all eight outputs, including tap count and
filename for external filters. Applying a generator change checks the settings
version and reads back the stored record. On the crossover page, the snapshot
includes output group ownership. A linked or unknown output remains readable.
Before a browser crossover write, the controller checks the live link bank and
compares it again after the acknowledgement.

The C50 command accepts `rect`, `0x01`, `0x02`, `hamming`, `blackman`,
`sine`, `sinc`, `nuttall`, `kaiser`, `blackman-nuttall`, and
`blackman-harris`. The original v1.12 editor labels `0x01` Bartlett and
`0x02` Hanning.[^fir408-catalog-audit]
Both frequency inputs range from 19.686266 to 20160 Hz and use a decimal point.
The program uses the same frequency selectors as PEQ.
As with the Java builder, both frequencies can be the same or be given in
either order. The tap count is an integer from 256 to 1024 in steps of 32.

`--set-fir-mode <Out1..Out8> <iir|fir> <IPv4> [Port]` selects the active
signal path for the specified output on FIR408 V0113P. The read and write
commands support all eight outputs.[^channel-bench]

Each `--set-*` call sends one write frame. A failed acknowledgement
produces no automatic retry. Exit code 0 and the success message require
a valid DSP ACK and a matching readback value. Exit code 1 indicates a
connection, protocol, or verification failure. The change may already
have taken effect when verification fails. Exit code 2 indicates invalid
input.

`/tmp/dsp408-info` is the test copy in router RAM. Copy it again after a
reboot. An optional port number follows the IPv4 address.

## Capture and compare a configuration offline

`--dump <IPv4> [Port]` and the HTTP `dump` operation export the handshake
and configuration frames as DSP Raider JSON. DSP204 V0104 and V0104P return
15 blocks with 24 data bytes in the final block. DSP206 V0104 and V0104P
return 19 blocks with 28 final data bytes. The compact V0104P dump uses LAN.
DSP408 V0104 returns 29 blocks with 48 final data bytes.
FIR408 V0113P returns 32 blocks with six final data bytes. On a connection or protocol
error, the CLI leaves stdout empty and reports the error on stderr.

`--fir-window` and `--fir-windows` read the coefficient windows
for `InA` separately. The behavior of `0x56` for imported output filters
is only partially characterized. See the FIR408 reference capture[^fir408-reference]
and the Java controller's FIR408 field library.[^fir408-field-library]

Run the capture from the repository root on the development machine.
The redirection writes the file locally and `set -C` protects an existing
capture from being overwritten. A failed read can leave an empty file.

```sh
mkdir -p build/captures
(set -C; ssh -T archer-c50 /tmp/dsp408-info --dump 192.168.0.166 \
  > build/captures/fir408-v0113p.json)
```

Use DSP Raider if you have a copy and a capture to compare against.
See the DSP Raider offline workflow.[^raider-workflow]

## Build and test

`make` builds the Ethernet program `dsp408-info`. The test suite uses
bundled simulators for TCP and USB. It checks the DSP protocol, SSH
commands, CGI responses, and update transactions. It also validates
responses against `web/openapi.json` and checks the mobile console's
input fields against the documented limits.

- `dsp408-info.c` parses command-line arguments and dispatches commands.
- `dsp408-protocol.c` manages the socket, frames, and DSP session.
- `dsp408-state.c` handles channel state, signal levels, and
  status.
- `dsp408-presets.c` recalls and stores presets and verifies responses.
- `dsp408-filters.c` handles PEQ, crossovers, and FIR filters.
- `dsp408-fir-import.c` validates the text file, uploads external FIR
  coefficients, and compares the readback data.
- `dsp408-dynamics.c` handles gates, limiters, and input and output compressors.
- `dsp408-test-tone.c` reads stored test-tone settings and verifies supported direct LAN writes.
- `dsp408-web.c` dispatches HTTP and `dspctl` requests through the shared
  DSP service.
- `dsp408-meterd.c` starts the local daemon and implements meter reads.
- `dsp408-broker.c` manages the persistent DSP session, synchronization,
  and the handoff to HTTP and SSH commands.
- `dsp408-startup.c` implements the FIR408 startup sequence and reads the
  active configuration.
- `dsp408-local.c` handles Unix sockets, timeouts and locks for the daemon.
- `dsp408-cache.c` reads and publishes the atomic RAM snapshot.

`dsp408.h` defines the internal interface between modules.

The mobile console loads `web/app.js` as a JavaScript module. It handles
API access, device status, and Overview. `web/settings.js` connects
navigation to the channel, routing, EQ, crossover, dynamics, preset and
device settings modules. The console loads a view when you open it.
Shared fields and write forms live in `settings-fields.js` and
`settings-forms.js`. The standalone Wi-Fi page lives in `web/wlan/`.
The updater packages the program and web assets from the selected Git commit.

```sh
make
python3 -m venv build/test-venv
. build/test-venv/bin/activate
python -m pip install -r tests/requirements.txt
make test
```

The mobile console tests use Node.js 22 on the development machine.
Run `python3 tests/test_wlan_helper.py -v` for the optional Wi-Fi helper
tests. The scan and configuration cases need host builds of OpenWrt's
`uci` and `jshn`. Set `DSP408_WLAN_TEST_JSHN` if `jshn.sh` is outside
`/usr/share/libubox/`. These cases use simulated Wi-Fi and DHCP responses.

### Build for the Archer C50 v6

On a Linux x86-64 development machine, download and verify the
OpenWrt 25.12.6 toolchain for `ramips/mt76x8`. Run the commands from
the repository root. Extraction requires `zstd`.
[OpenWrt 25.12.6 toolchain downloads](https://downloads.openwrt.org/releases/25.12.6/targets/ramips/mt76x8/)

```sh
archive=openwrt-toolchain-25.12.6-ramips-mt76x8_gcc-14.3.0_musl.Linux-x86_64.tar.zst
downloads=https://downloads.openwrt.org/releases/25.12.6/targets/ramips/mt76x8
mkdir -p build/toolchain
(
  cd build/toolchain &&
  curl -fL -o "$archive" "$downloads/$archive" &&
  printf '%s  %s\n' 628559363d3e41da6cc298ed0a27b81fbc3843a2758228c7697861defd324da3 "$archive" |
    sha256sum -c - &&
  tar --zstd -xf "$archive"
)
```

After the archive verifies and extracts successfully, build the executable
in the same shell. `-flto` enables cross-module optimization to reduce the
program size. The program uses the runtime libraries already installed
with OpenWrt.

```sh
dsp_toolchain="$PWD/build/toolchain/${archive%.tar.zst}/toolchain-mipsel_24kc_gcc-14.3.0_musl"
STAGING_DIR="$dsp_toolchain" make -B BUILD_DIR=build/openwrt \
  CC="$dsp_toolchain/bin/mipsel-openwrt-linux-musl-gcc" \
  CFLAGS='-Os -flto -std=c11 -Wall -Wextra -Wpedantic' LDFLAGS=-s
```

`make test-c50` runs the resulting binary on the router against the
same TCP tests as `make test`. The TCP simulator runs on Ubuntu. The
router must be able to reach it at the IPv4 address that the test reads
from `SSH_CONNECTION`. SSH login must work without prompting, for
example with an SSH key.

The Make variables `C50_HOST` and `C50_BINARY` override the defaults
`archer-c50` and `build/openwrt/dsp408-info`. You can explicitly set the
local IPv4 address of the Ubuntu machine. Replace the example address
with the actual address.

```sh
make test-c50
DSP408_TEST_BIND=192.0.2.10 make test-c50
```

The test copies the binary to its own temporary file in router RAM,
verifies its SHA-256 checksum, and removes it after the run. All DSP
queries go to the simulator. The test run stops at the first failure.

For the manual commands shown above, copy the binary separately to
`/tmp/dsp408-info`.

```sh
ssh -T archer-c50 'set -eu; umask 077
  file=$(mktemp /tmp/dsp408-info.XXXXXX)
  trap "rm -f \"$file\"" EXIT
  cat > "$file"
  chmod 700 "$file"
  mv -f "$file" /tmp/dsp408-info' < build/openwrt/dsp408-info
```

## Protocol and verification

See the [protocol and hardware verification notes](protocol.md) for
session behavior, wire formats, and the evidence behind firmware support.

[^channel-bench]: FIR408 V0113P bench captures of ACK, channel markers, and restored configurations from November 26, 2026.
[^fir-ramp-readback]: Readback capture after importing a 512-tap test ramp.
[^fir-missing-readback]: FIR readback capture with missing responses.
[^fir-padding-readback]: FIR capture with mixed data and `FF` padding.
[^fir-center-impulse]: Complete FIR readback after a centered impulse.
[^fir-small-ramp]: Complete FIR readback after a small test ramp.
[^fir408-catalog-audit]: DSP Raider's FIR408 V0113P catalog audit
    (`FIR408-LIBRARY-AUDIT.md`) and field library (`DspLib-408-fir.json`).
[^inb-fir-transfer]: DSP Raider archives `fir-inb-external-fir-impulse-load-clean`,
    `fir-cmd56-selector0-fine-sweep`, and `fir-read-config-direct/block-1D.raw.txt`.
    The 512 upload and readback values matched bit for bit across separate
    sessions, with firmware `FIR408 V0113P` and filename `fir_512_`.
[^compressor-range-readback]: Readback capture of minimum and maximum input compressor values.
[^fir408-field-library]: FIR408 field library in the Java controller.
[^fir408-reference]: FIR408 V0113P configuration reference capture.
[^raider-workflow]: DSP Raider offline workflow.

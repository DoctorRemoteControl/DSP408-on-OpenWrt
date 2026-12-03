# DSP408 on OpenWrt

Control a t.racks FIR408 V0113P from a phone, over SSH, or through an HTTP
API. The Archer C50 v6 deployment keeps one Ethernet session to the DSP and
shares its synchronized settings with the web console, `dspctl` and the API.
The 4x4 Mini and 4x4 Mini Pro with V010 firmware use USB HID on a Linux or
OpenWrt host with a USB host port and hidraw support.

The DSP screens come from the standalone `dsp408-console-ui` repository. To update
the offline copy, run `python3 tools/export_console.py /path/to/DSP408-on-OpenWrt/web --ref COMMIT`
from that repository. The pinned revision and asset hashes are in `web/console-ui.json`.
The C50 serves these assets locally and provides its own DSP HTTP API and Wi-Fi settings tool.

## Optional chat and MCP

Open **Assistant** on the connected console, enter your OpenAI API key, and select **Start chat**. Ask about the device or review a proposed crossover change before applying it. To share the console with an external MCP client or use a key saved on the companion computer, open **Assistant settings → External MCP connection**. [Companion and MCP setup](https://github.com/DoctorRemoteControl/dsp408-console-ui/blob/main/docs/assistant.md)

## Get started

| Your setup | Start here |
| --- | --- |
| Archer C50 v6 and an Ethernet FIR408 | [Install the persistent service](docs/installation.md) for the phone console, SSH and HTTP API. |
| Several Ethernet or USB DSPs | [Configure additional devices](docs/installation.md#monitor-and-control-several-dsps) for the shared level overview and individual controls. |
| A supported LAN DSP for channel link edits | [Install the LAN link editor](docs/installation.md#install-the-lan-channel-link-editor) or use the direct CLI. [Firmware and workflow](docs/channel-links.md#lan) |
| A 4x4 Mini or Mini Pro attached over USB | [Build and run the USB CLI](#mini-and-mini-pro-over-usb) on the USB host. |
| A Linux PC without a DSP attached | Run `make mini-preview` to try both Mini models and their preset workflows in a local browser simulator. [Simulator guide](docs/mini-usb-meters.md#try-presets-in-the-local-simulator) |

### FIR408 on the Archer C50

1. If the C50 still runs TP-Link firmware, follow the [OpenWrt setup for the Archer C50 (EU) v6](docs/archer-c50-openwrt.md).
2. Connect the FIR408 to a LAN port. Build the MIPS binary and install the service and its HTTPS credentials. [Installation guide](docs/installation.md)
3. Connect your phone or computer to the C50's LAN. On a fresh account installation, sign in with `admin` / `admin`, open **Users** in the control panel and select **admin** to set your own password. [DSP408 console](https://dsp.lan/) · [Direct IP address](https://192.168.0.2/)
4. Open **Soundcheck meters** for all twelve channels.

On a phone, open **Menu** to reach the sidebar. Open **Inputs**, choose a channel and select **Compressor**, or open
**Outputs**, choose a channel and select **Limiter**. **PEQ** opens the selected
channel’s parametric EQ. **Overview** shows the cross-channel comparisons and routing matrix. Changes use the authenticated HTTPS console.

The reference setup uses an Archer C50 (EU) v6 with OpenWrt 25.12.6
(`ramips/mt76x8`). The first-install script expects the router at
`192.168.0.2` and one DSP at `192.168.0.166:9761`. The phone and router
communicate over the local network, including when an Internet uplink is
unavailable.
[Phone access and certificates](docs/installation.md#open-the-console-on-a-phone-or-computer)

### Mini and Mini Pro over USB

On the USB host, find the device node with the
[HID discovery utility](docs/usb.md#identify-the-usb-device). From the
repository root, build the direct CLI and read the eight channel levels.
Replace `/dev/hidraw6` with your device node.

```sh
make USB=1
./build/usb/dsp408-info --meters-json --usb-device /dev/hidraw6
```

The CLI and USB CGI support [reading, recalling and saving presets](docs/usb.md#recall-and-store-presets-from-the-shell)
on the firmware profiles below. The CLI supports checked Mini link edits.
The local browser preview stores preset changes in memory.
[USB commands](docs/usb.md) · [Checked USB link edits](docs/channel-links.md#mini-and-mini-pro-over-usb)

<a name="firmware-support-over-ethernet"></a>

## Firmware support

| Device and firmware | Ethernet | USB HID |
| --- | --- | --- |
| FIR408 V0113P | Persistent configuration sync, live levels, link group reads and verified writes on the supported channels. External FIR files can be backed up and imported on `InA`, `InB` and `Out8`. | Configuration and meter reads, including link groups. 19 user presets. |
| FIR408 V0115P | Editor-scale levels and CLIP, link group reads and checked group edits. | Meter and link group reads. 19 user presets. |
| DSP408 V0104 | Channel settings, routing, crossovers, link groups, preset reads, configuration dumps and meters. Checked link, crossover and test-tone edits. | Channel settings, routing, crossovers, link groups, configuration dumps, meters and stored test-tone reads. 20 user presets. |
| DSP204 and DSP206 V0104 | Identification, meters, raw dumps, channel status, routing, crossovers, link groups, parametric EQ and dynamics. Checked link, routing and crosspoint gain edits. Gain, mute, delay, crossover, EQ and dynamics edits require independent channels. | Identification, meters, raw dumps, crossover and link group reads. 20 user presets. |
| DSP204 and DSP206 V0104P | Same LAN operations as DSP204 and DSP206 V0104. | Identification, meters, crossover and link group reads. 20 user presets. |
| DSP408 V0104P | Identification, native editor levels, CLIP, panel LIMIT, crossovers, link groups, input gates, output compressors, output limiters and stored test tone. Checked link edits. | Reads of the listed settings. 20 user presets. |
| `4x4MINI V010` and `4x4MINIPRO V010` | USB HID connection required | Meters, configuration dumps, channel names and settings, routing, crossovers, EQ, dynamics, stored test tone, link group reads and [checked link edits](docs/channel-links.md#mini-and-mini-pro-over-usb). 30 user presets. |

The persistent settings cache targets the configured FIR408 V0113P.
The link editor installation, direct CLI and standalone **Live Meters**
cover additional firmware. Check the operation reference or
`capabilities` API for the controls available in each mode.

- [Standalone meters and directly addressed CGI](docs/reference.md#standalone-metering)
- [Direct LAN commands for crossover, routing, dynamics and test tone](docs/reference.md#run-on-the-archer-c50)
- [Checked channel link editing by firmware and transport](docs/channel-links.md)
- [Meter indicators for DSP204, DSP206 and DSP408](docs/classic-v0104-meters.md)
- [Mini and Mini Pro settings, digital level scale and shared input indicators](docs/mini-usb-meters.md)
- [Bench checks, firmware emulation and simulator coverage](docs/protocol.md)

## Control a FIR408 over SSH

```sh
ssh archer-c50 dspctl connection
ssh archer-c50 dspctl status
ssh archer-c50 dspctl meters
```

These commands read the connection state, synchronized settings and current
levels. To set output 8 to −6 dB, use `ssh archer-c50 dspctl gain Out8 -6`.
`dspctl` reports the confirmed value after readback.
[SSH command reference](docs/reference.md#control-the-configured-fir408-over-ssh)

## HTTP API

The `capabilities` endpoint works even when the configured DSP is offline.
The [OpenAPI specification](web/openapi.json) describes the supported reads
and writes and their firmware requirements.

```sh
curl -fsS -H 'X-HTTP-Method-Override: GET' \
  'http://192.168.0.2:8080/cgi-bin/dsp/v1/capabilities'
```

## Build and test on Linux

Use a C11 compiler, Make, Git, BusyBox, Python 3.12 or newer with `venv`,
and Node.js 22. Run the following from the repository root.

```sh
make
python3 -m venv build/test-venv
. build/test-venv/bin/activate
python -m pip install -r tests/requirements.txt
make test
```

For browser UI changes, run `make test-browser` with `playwright-core`
available to Node and `CHROMIUM_PATH` set to the Chromium executable. The
account test primes the browser cache with an older control panel, verifies
that the browser reuses it, then checks the updated **Users → Control panel**
links on desktop and phone layouts. The tests run against local fixtures.

The tests use bundled Ethernet and USB simulators. GitHub Actions runs
the same suite without a router or DSP. Mini USB readback was also checked
with replies from both firmware profiles in emulation.
[Verify workflow](.github/workflows/verify.yml) · [Mini verification evidence](docs/protocol.md#mini-and-mini-pro-usb-verification)

- [Cross-compile for the Archer C50 v6](docs/reference.md#build-for-the-archer-c50-v6)
- [Build and apply a C50 update](docs/installation.md#build-an-update-or-update-the-installed-service)
- [Give staff their own accounts](docs/installation.md#give-staff-their-own-accounts)
- [Protocol and hardware verification](docs/protocol.md)

## Contributing

Use English for documentation, source comments, command-line output and
change descriptions. The browser supports English and German. Include
both translations for changes to browser labels or messages.

Run `make test` before submitting a change. For device issues, include the
DSP firmware string, router model, OpenWrt version and steps to reproduce
the issue. Keep credentials, router backups and unredacted captures
outside the repository.

## License

The DSP408 on OpenWrt source is available under the [MIT License](LICENSE).

The EQ plot implements formulas from Robert Bristow-Johnson's
[Audio EQ Cookbook](https://www.w3.org/TR/audio-eq-cookbook/), published by
W3C in 2021 under its [permissive document license](https://www.w3.org/Consortium/Legal/2015/doc-license).
OpenWrt and device manufacturer downloads are provided by their respective
publishers under their own terms. This is an independent project.

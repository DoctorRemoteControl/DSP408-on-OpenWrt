# DSP408 on OpenWrt

Control a t.racks FIR408 V0113P from a phone, over SSH, or through an HTTP API.
A small C service on the TP-Link Archer C50 v6 shares its synchronized
settings over one Ethernet connection. The direct CLI, CGI and optional USB
build cover the additional profiles in the firmware table.

| Interface | What you can do |
| --- | --- |
| Web console | View levels, CLIP and LIMIT. Edit channel settings, routing, EQ, crossovers, dynamics and presets on supported firmware. |
| SSH | Use `dspctl` for synchronized FIR408 settings or checked channel link edits on a supported LAN DSP. |
| HTTP API | Integrate the console's read and write operations using the [OpenAPI specification](web/openapi.json). |

## Get started

1. If the C50 still runs TP-Link firmware, follow the [OpenWrt setup for the Archer C50 (EU) v6](docs/archer-c50-openwrt.md).
2. Connect the FIR408 to a LAN port. Build the MIPS binary and install the service and its HTTPS credentials. [Installation guide](docs/installation.md)
3. Connect your phone to the C50's LAN Wi-Fi. Open [the HTTPS console](https://192.168.0.2:8443/) and sign in as `dsp` with the password generated during setup. If you configured the local DNS name, use [dsp408.lan](https://dsp408.lan:8443/).
4. Open **Soundcheck meters** for all twelve channels. For monitoring without signing in, use [the read-only HTTP console](http://192.168.0.2:8080/).

The reference setup uses an Archer C50 (EU) v6 with OpenWrt 25.12.6
(`ramips/mt76x8`). The first-install script expects the router at
`192.168.0.2` and one DSP at `192.168.0.166:9761`. The certificate setup
and these addresses are covered in the [installation guide](docs/installation.md).

<a name="firmware-support-over-ethernet"></a>

## Firmware support

| Device and firmware | Ethernet | USB HID |
| --- | --- | --- |
| FIR408 V0113P | Persistent configuration sync, live levels, link group reads and verified writes on the supported channels. External FIR files can be backed up and imported on `InA`, `InB` and `Out8`. | Read-only configuration and meter access, including link groups. |
| FIR408 V0115P | Editor-scale levels and CLIP, link group reads and checked group edits. Verified with firmware emulation and simulated replies. | Read-only meters and link groups. |
| DSP408 V0104 | Channel settings, routing, crossovers, link group reads, presets, configuration dumps and meters. Checked channel link, crossover and test-tone writes. | Read-only channel settings, routing, crossovers, link groups, configuration dumps, meters and stored test tone. |
| DSP204 and DSP206 V0104 | Identification, meters, raw dumps, channel status, routing, crossovers, link group reads, parametric EQ and dynamics. Checked link, routing and crosspoint gain writes. Gain, mute, delay, crossover, EQ band and dynamics writes require independent channels. | Identification, meters, raw dumps, crossovers and link groups. |
| DSP204 and DSP206 V0104P | Identification, meters, raw dumps, channel status, routing, crossovers, link group reads, parametric EQ and dynamics. Checked link, routing and crosspoint gain writes. Gain, mute, delay, crossover, EQ band and dynamics writes require independent channels. | Identification, meters, crossovers and link groups. |
| DSP408 V0104P | Identification, native editor levels, CLIP, panel LIMIT, crossovers, link group reads, input gates, output compressors, output limiters and stored test tone. Checked channel link edits. | Read-only access to the same settings. |
| `4x4MINI V010` and `4x4MINIPRO V010` | — | Identification, meters, raw dumps, channel names and link groups, four-by-four routing, gain, polarity, mute, output delay, output crossovers, seven EQ bands per output, input gates, output compressors, stored test tone, preset reads, [direct CLI preset recall](docs/usb.md#recall-a-mini-preset-from-the-shell) and [checked channel link edits](docs/usb.md#edit-mini-link-groups-over-usb). |

The persistent C50 settings cache uses FIR408 V0113P. For the other LAN
profiles in the table, use the [checked link editor](docs/reference.md#create-or-dissolve-a-channel-link-group).
Use the [operation reference](docs/reference.md) and the `capabilities`
API operation for channel and firmware requirements. For meter data on
the three classic models, see [V0104 and V0104P metering](docs/classic-v0104-meters.md).
The [crossover reference](docs/reference.md#run-on-the-archer-c50)
covers the direct commands for DSP204, DSP206 and DSP408.

The standalone **Live Meters** page reads the high-pass and low-pass of
every physical channel on DSP204, DSP206 and DSP408 with V0104 or V0104P.
It reads link groups on those firmware versions and on FIR408 V0113P and V0115P.
On DSP408 V0104P it also reads input gates, output compressors and output
limiters. It reads the stored test tone on DSP408 V0104 and V0104P.
Read both crossover passes with `--crossovers-json` or the directly
addressed CGI. On DSP204 and DSP206 V0104/V0104P and DSP408 V0104, use
`--set-crossover` or the write-enabled direct LAN CGI to edit an independent
channel. The driver compares both passes and the complete link bank after
the DSP ACK. These LAN edits were tested against the original firmware in
emulation. [Direct meter and CGI setup](docs/reference.md#standalone-metering)

The direct LAN commands and API also read gain, mute, delay and polarity
for the physical DSP204 and DSP206 channels. Checked gain, mute and delay
writes require an independent physical channel. The same direct LAN paths
read and verify individual parametric EQ band edits and report the separate
channel-wide bypass. Routing reads show the physical matrix. Route and
crosspoint gain changes verify the selected output row and output link words.
The CLI and directly addressed CGI read and verify input gates, output
compressors and output limiters on the physical channels. On DSP204 and DSP206
V0104 and V0104P, the CLI, direct HTTP API and console Diagnostics also expose
the global test-tone source and sine frequency.
[Command reference](docs/reference.md#run-on-the-archer-c50)

The optional [USB HID build](docs/usb.md) exposes Mini and Mini Pro
meter readings through the CLI, USB HTTP API and Live Meters view. The CLI
and USB HTTP API also read channel names, routing assignments, crossovers,
EQ, gates, compressors and test-tone settings.
The [Mini USB reference](docs/mini-usb-meters.md) describes the configuration
fields, editor level scale and device indicators. In the Linux test environment,
run `make mini-preview` to try loading and saving Mini presets in Live Meters.
The launcher prints the local URL and offers both simulated models.

## Control a FIR408 over SSH

```sh
ssh archer-c50 dspctl connection
ssh archer-c50 dspctl status
ssh archer-c50 dspctl meters
ssh archer-c50 dspctl gain Out8 -6
```

The first three commands read state or levels. The last command sets
output 8 gain to −6 dB. `dspctl` reports the confirmed value after readback.
[SSH command reference](docs/reference.md#control-the-configured-fir408-over-ssh)

The `capabilities` endpoint works even when the configured DSP is offline.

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

The tests use bundled Ethernet and USB simulators. GitHub Actions runs
the same suite without a router or DSP. [Verify workflow](.github/workflows/verify.yml)

- [Cross-compile for the Archer C50 v6](docs/reference.md#build-for-the-archer-c50-v6)
- [Build and apply a C50 update](docs/installation.md#build-an-update-or-update-the-installed-service)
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

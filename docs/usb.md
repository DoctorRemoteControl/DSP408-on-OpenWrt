# Use a DSP over USB on Linux

[Project overview](../README.md) · [USB API reference](reference.md#usb-http-mode)

Run these commands from the root of the repository on a Linux host with a
USB port and hidraw support. The Archer C50 v6 deployment uses Ethernet.
Build the local USB binary with `make USB=1`. To try Mini and Mini Pro
without a DSP attached, use the [local simulator](mini-usb-meters.md#try-presets-in-the-local-simulator).

## Identify the USB device

To identify a directly attached DSP with USB ID `0168:0821`, build and run
the native USB utility on the Linux host.

```sh
make usb-info
./build/dsp408-usb-info
```

The utility lists the Linux HID device node, the current user's read and
write access, and the HID report descriptor. It reads kernel metadata
without opening the device node or sending DSP commands. It shows the name
reported by Linux.

If the utility reports no matching interface, use `lsusb -d 0168:0821`
from the `usbutils` package to check whether Linux enumerated the DSP.
If Linux sees the interface, check the hidraw driver and the access flags
printed by the utility. A matching vendor and product ID identifies the
USB interface. The next step reads the actual firmware identity.

## Read a DSP over USB

On a Linux or OpenWrt system with a USB host port and Linux hidraw support,
build the USB variant of `dsp408-info`. Use the device node reported by the
discovery utility and an account with read and write access to that node.
Replace `/dev/hidraw6` in the examples with your device node. The read
commands send HID requests and receive DSP replies.

```sh
make USB=1
./build/usb/dsp408-info --usb-device /dev/hidraw6
./build/usb/dsp408-info --meters-json --usb-device /dev/hidraw6
```

Use `--dump --usb-device /dev/hidraw6` for the raw configuration blocks
on a firmware with dump support. Save the output to a file for analysis.
The CLI verifies the selected USB interface's ID and 64-byte report
descriptor. Identification prints the DSP's firmware string. FIR408 V0113P
and DSP408 V0104 support USB reads for configuration dumps, channel settings,
routing, crossovers and meters. DSP408 V0104 also supports stored test-tone
reads. A configuration dump reads 32 blocks on
FIR408 V0113P and 29 on DSP408 V0104.

DSP204 and DSP206 with V0104 support USB identification, configuration
dumps, [meter reads](classic-v0104-meters.md) and crossover reads for
their physical channels. DSP204 and DSP206 V0104P support identification,
meters and crossover reads. DSP408 V0104P supports identification, meters,
crossovers, input gates, output compressors, output limiters and stored
test-tone reads. Use
`--crossovers` or `--crossovers-json` to read both filter passes. For dynamics
on DSP408 V0104P, use `--gates`, `--output-compressors`, `--limiters`, or their
`-json` forms. Use `--test-tone` or `--test-tone-json` to read the source
and stored sine selector on DSP408 V0104 or V0104P.
Use `--links-json` to read channel link groups on DSP204, DSP206 and DSP408
V0104 and V0104P, and FIR408 V0113P and V0115P.

The exact Mini firmware identities `4x4MINI V010` and
`4x4MINIPRO V010` support identification, metering and configuration reads.
Use `--dump` for all ten configuration blocks and `--channels` for gain,
polarity, mute and output delay. Use `--names` for the stored channel names
and `--matrix` or `--matrix-json` for input assignments to each output.
Mini matrix crosspoint gains are unavailable and appear as `null` in JSON.
Use `--channel-status` for the active preset and eight channel settings
as JSON. Use `--status` to include one meter sample and the shared input
indicators.
Use `--mini-links` or `--mini-links-json` for the input and output link groups.
For creating or dissolving a group from the local CLI, follow the
[checked USB link workflow](channel-links.md#mini-and-mini-pro-over-usb).
Use `--crossovers` or `--crossovers-json` for the high-pass and low-pass
settings of Out1 through Out4. JSON preserves both raw fields per filter.
Use `--peq` or `--peq-json` followed by an output ID for its seven EQ bands
and separate band and output bypass settings.
Use `--gates` or `--gates-json` for the four input gates and
`--output-compressors` or `--output-compressors-json` for the four output
compressors. The compressor's `Limit` ratio handles limiting.
Use `--test-tone` or `--test-tone-json` to read the global source and
stored sine selector.
Use `--presets-json` for the 30 user preset names and availability flags,
`--active-preset-slot` for the current slot, and `--preset-name-json`
with `active` or `U01` through `U30` for an individual name.
Use `--meters` or `--meters-json` to read all eight channel levels and
`--clip` for the shared input CLIP state.
See the [Mini USB reference](mini-usb-meters.md) for the readback fields.

<a name="recall-a-mini-preset-from-the-shell"></a>

## Recall and store presets from the shell

```sh
./build/usb/dsp408-info --recall-preset F00 --usb-device /dev/hidraw6
./build/usb/dsp408-info --recall-preset-if-name U30 'Setup name' --usb-device /dev/hidraw6
./build/usb/dsp408-info --store-preset-if-state U30 'New setup' 'Setup name' 1 --usb-device /dev/hidraw6
```

The preset read and write commands use the attached DSP's firmware identity:

| USB firmware | User slots | Configuration blocks read after recall |
| --- | --- | --- |
| FIR408 V0113P and V0115P | U01–U19 | 32 |
| DSP204 V0104 and V0104P | U01–U20 | 15 |
| DSP206 V0104 and V0104P | U01–U20 | 19 |
| DSP408 V0104 and V0104P | U01–U20 | 29 |
| `4x4MINI V010` and `4x4MINIPRO V010` | U01–U30 | 10 |

Use `--presets-json` to read the directory with availability, and
`--active-preset-slot` and `--preset-name-json` to inspect the current slot or name.
Use `--recall-preset` with `F00` or an occupied user slot.
Use `--recall-preset-if-name` to require the expected user preset name.
Exit status 3 means the slot was empty or its name changed before recall.
A successful recall includes a DSP ACK, readback of every configuration
block, verification of the active name and slot, and session confirmation.
On Mini and Mini Pro, recall resets the test-tone source to analog.

Use `--store-preset <slot> <new-name> <previous-name>` to save the working
configuration in a user slot. The new name accepts up to 14 printable ASCII
characters and must contain at least one non-space character. Pass the name
currently shown in the directory as the previous name, including for empty
slots. `--store-preset-if-state` also checks the expected occupancy, with
`0` for empty and `1` for occupied. A successful save verifies the directory
entry, occupancy, active name and slot. An error after naming can leave the
device changed, so read the current state before repeating the command.

The binary reserves the USB device during a recall or save. Close editors and
continuous meter views, then wait for their sessions to finish before
running the command. The device lock is advisory and coordinates instances
of this program.

## Serve the USB API

Use the USB binary as a CGI with the local HID path and a lock file. The
following runs a CGI request directly from a shell. Use a private runtime
directory writable by the account running the CGI.

```sh
runtime=$(mktemp -d)
REQUEST_METHOD=GET PATH_INFO=/v1/status QUERY_STRING= \
  ./build/usb/dsp408-info --cgi --usb-device /dev/hidraw6 '' "$runtime/dsp.lock"
```

An empty origin enables only reads. To enable USB preset changes, pass the
console's origin as the CGI argument. POST requests must have a matching
`Origin` header. The `/v1` index lists the allowed operations and
`/v1/capabilities` reports `preset_write` for the identified firmware.
On a USB-capable OpenWrt host, the Live Meters installer accepts `--usb-device`
for preset reads. Add `--usb-preset-writes` to enable recall and save from the
page's origin. The Archer C50 v6 uses the LAN connection.

For persistent live meters, run the
optional meter process and pass its socket as the last CGI argument.
Both commands use the same HID device and lock file.

```sh
./build/usb/dsp408-info --meterd --usb-device /dev/hidraw6 \
  "$runtime/dsp.lock" "$runtime/meter.sock"
```

In another shell, set `runtime` to the same directory and request
`/v1/live-meters` through the CGI.

```sh
REQUEST_METHOD=GET PATH_INFO=/v1/live-meters QUERY_STRING= \
  ./build/usb/dsp408-info --cgi --usb-device /dev/hidraw6 '' \
  "$runtime/dsp.lock" "$runtime/meter.sock"
```

For Mini and Mini Pro, use `GET /v1/dump` for all configuration frames,
`GET /v1/channels` for the decoded channel settings, `GET /v1/names` for
the names, and `GET /v1/matrix` or `GET /v1/matrix-json` for routing.
`GET /v1/channel-status` reads the active preset and eight channel
settings as JSON. `GET /v1/status` also samples all eight levels.
`GET /v1/mini-links` and `GET /v1/mini-links-json` read the channel link groups.
`GET /v1/crossovers` and `GET /v1/crossovers-json` read output crossovers.
`GET /v1/peq-json?channel=Out1` reads EQ for the selected physical output.
`GET /v1/gates-json` and `GET /v1/output-compressors-json` read the Mini
dynamics settings. Their text forms use `/v1/gates` and `/v1/output-compressors`.
`GET /v1/test-tone` reads the global source and stored sine frequency.
`GET /v1/presets-json` reads the user directory and active configuration name.
`GET /v1/active-preset-slot` reads the current slot. `GET /v1/preset-name-json?value=U30`
reads the last user slot's name.
`GET /v1/meters` reads a level snapshot, `GET /v1/clip` reads the shared
input CLIP state, and `GET /v1/live-meters` reads live samples through the
meter daemon. The Live Meters view shows the physical channels and the
shared input indicators.

See the [USB HTTP reference](reference.md#usb-http-mode) for the
supported routes and the lock handoff.

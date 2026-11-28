# USB metering for 4x4 Mini and 4x4 Mini Pro

The USB build supports the exact firmware identities `4x4MINI V010` and
`4x4MINIPRO V010` on USB HID devices with ID `0168:0821`. Both models have
four input and four output channels. This support covers USB metering.
Configuration dumps, editing and LAN metering are unavailable for these
profiles.

Use `dsp408-info --meters --usb-device /dev/hidrawN` for text output,
`--clip` for the shared input CLIP state, and `--meters-json` for JSON.
The USB CGI and meter-only daemon expose the same readings for the Live
Meters view.

The `0x40` reply contains eight unsigned Q27 amplitude slots. Three
bytes `a b c` form the little-endian word `00 c a b`. The exact slot
`FF FF FF` represents zero. Both JSON level fields follow the editor
formula `20 × log10((raw + 0.000001) / 2^27)`, without a dB clamp.
The result describes the editor scale.

The root fields `input_signal` and `input_clip` report the shared
input indicators. The reply supplies them directly from the firmware.
Each is `false` for byte 0, `true` for byte 1 and `null` for any other
value. Channel `clip` and `limiter_active` fields are `null`.

Each output's `output_dynamics.compressor_active` is the corresponding
raw bit from byte 28. The editor lights LIMIT when the compressor bit
is set and the stored ratio byte is nonzero. Both `compressor_indicator`
and `overview_indicator` report that state. The meter reader fetches
a configuration block only when its output event bit is set. Missing
configuration leaves that indicator `null` and preserves the level
sample. `limiter_indicator` is `null` on these models.

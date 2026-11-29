# Metering for DSP204, DSP206 and DSP408 V0104 and V0104P

The CLI, HTTP meter routes and Live Meters view support the physical channels
of each model with the exact V0104 or V0104P firmware identity. The meter
response preserves the reported release. V0104P support covers meter
operations and the configuration block reads used to evaluate LIMIT.

| Model | Inputs | Outputs | Meter slots |
| --- | --- | --- | --- |
| DSP204 | InA–InB | Out1–Out4 | 0–1, 4–7 |
| DSP206 | InA–InB | Out1–Out6 | 0–1, 4–9 |
| DSP408 | InA–InD | Out1–Out8 | 0–11 |

Use `dsp408-info --meters <IPv4> [Port]` for native levels and the output
LIMIT states, `--clip <IPv4> [Port]` for CLIP on every physical channel, or
`--meters-json <IPv4> [Port]` for all fields. The HTTP meter response uses
the same JSON shape. DSP408 V0104 also includes these fields in `--status`.
DSP408 V0104P also supports dedicated read-only
[crossover and dynamics commands](reference.md#run-on-the-archer-c50).

The editor scale is `20 × log10(amplitude)`, with −140 dB for zero.
Both `level_db` and `editor_level_db` use that scale. Negative amplitudes
and nonfinite values return null. The scale describes the firmware
amplitude. Physical connector calibration requires a separate measurement.

The full Float32 CLIP thresholds are `0x3F353BF0` for inputs and
`0x3FB4CE08` for outputs. The meter reply drops the lowest byte.
Consequently, the input slot `35 3F 3B` and output slot `B4 3F CE` can each
represent CLIP on or off. Those slots and invalid amplitudes return null.
Valid slots below the threshold are off and valid slots above it are on.

The legacy `limiter_active` field reports the raw output limiter bit.
The `output_dynamics` object describes the output panel indicator.

| Field | Meaning |
| --- | --- |
| `compressor_active` | Raw compressor bit from payload byte 40 |
| `compressor_indicator` | Compressor bit is set and the stored ratio word differs from zero |
| `limiter_indicator` | Limiter bit from byte 41 is set and the stored threshold word differs from 220 |
| `overview_indicator` | LIMIT is on if either indicator is on, off if both are off, and unknown otherwise |

The browser LIMIT badge uses `overview_indicator`. The meter reader fetches
only the configuration blocks needed for active dynamics bits. If a needed
block is unavailable, the corresponding indicator is unknown. The level
and CLIP sample remain usable.

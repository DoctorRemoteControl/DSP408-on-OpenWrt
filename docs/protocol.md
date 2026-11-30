# DSP protocol and hardware verification

[Project overview](../README.md) · [Operation reference](reference.md)

These notes describe the Ethernet sessions, configuration fields, and
hardware checks behind the supported firmware profiles. For commands
and API endpoints, see the operation reference.

## Sessions and metering

- For the persistent FIR408 session, the C50 waits up to 500 ms after TCP
  connect for the unsolicited `0xBE` ready marker before sending `0x10`.
  It accepts other framed announcements such as the device address
  (`0xB8`) during that wait. A warm reconnect can omit either frame. The
  C50 retains any partial frame as it proceeds to the handshake.
  This follows OpenDSP 408 and its recorded cold and warm
  connections.[^fir408-open-dsp-startup]
- Each new persistent session follows the recorded FIR408 editor startup
  order. After `0x10`, `0x13` and `0x2C` it reads `0x22`, the active
  slot with `0x14`, 19 preset names with `0x29`, and 12 FIR display
  windows with `0x56`. It then reads all 32 configuration blocks and drains
  buffered replies before sending one `0x12` session notice. It waits for
  that notice's ACK on the same session. A manual refresh starts with the
  configuration blocks.[^fir408-editor-startup]
- Static analysis of the FIR408 editor v1.12 confirms that its Ethernet
  worker can retransmit the pending frame on the same socket. The editor
  sets a four-second wait and up to three retries before the first
  `0x10`. After the `0x10` reply it reduces the retry limit to one.
  It sets a one-second wait before sending `0x2C` over Ethernet.
  The separate two-second timer can send `0x12` when the worker is
  idle and its queue is empty.[^fir408-editor-timing]
- The C50 sends the same session notice after ten seconds without
  metering on an idle FIR408 session. It pauses notices during
  synchronization and while a client holds the DSP connection. An
  unanswered notice triggers reconnect and synchronization before
  the next write, since the notice and writes share an ACK format.
  Meter requests still stop when nobody is watching.
- Two read-only Ethernet passes from Ubuntu replayed the captured
  startup requests with the C50 worker paused. The 500 ms pass received
  18 of 32 configuration blocks. The extended pass used four seconds
  for `0x10` and one second per configuration request and received 15 of
  32 blocks. Its handshake succeeded on the third transmission of
  `0x10`. All matched replies in both passes arrived within 500 ms of
  the latest transmission.[^fir408-session-recovery]
- During synchronization the C50 retries an unanswered read once on the
  same TCP session. After three consecutive unanswered optional metadata
  or FIR display reads, startup proceeds directly to the configuration
  blocks. The preset directory is fetched on demand if it is incomplete.
  Each configuration pass runs in order from block `0x00` to `0x1F`.
  If a block remains missing, the C50 repeats the entire pass on the same
  session. It reconnects after
  three consecutive unanswered blocks in a pass or after three incomplete
  passes. Only a complete pass can replace the cached settings.
  Startup needs a confirmed firmware identity. System info (`0x2C`) is
  required for a raw DSP Raider export. While synchronization is incomplete,
  the browser displays the last complete snapshot and editing is paused.
- Repeated connection failures increase the retry delay from 250 ms
  to at most 30 seconds. An orderly service stop sends the editor's
  `0x11` end notice on a synchronized session and allows up to 300 ms
  for the peer to close the socket.[^fir408-session-recovery]
- Device queries use `0x10`, `0x13`, and `0x2C`. Metering also uses
  `0x40`. The program checks frame boundaries, length, and the XOR
  checksum. It skips valid frames for other commands until the matching
  response arrives or the five-second deadline expires.
- During the FIR408 V0113P session failure on 2026-11-27, eight
  sessions from the C50 and PC stopped at `0x10`, `0x13` or `0x2C`.
  The PC's TCP stack reported zero unacknowledged request segments
  at each timeout. Eight sessions passed immediately after a FIR408
  power cycle. In a second run from the C50, all twelve sessions using
  the vendor's `0x11` end notice and all twelve using TCP close alone
  passed. The end notice did not improve the success rate in that run.
  The C50 then completed 40 live-meter reads, four status reads and
  four FIR backups without an error.[^fir408-session-recovery]
- On 2026-11-28, a trace on the C50 showed 18 Ethernet requests that the
  FIR408 acknowledged at the TCP layer without returning the expected DSP
  frame within 500 ms. Matching replies arrived within 100 ms before and
  after recovery. After a FIR408 power cycle, the same C50 daemon completed
  the next startup with all 32 configuration blocks and returned three
  live meter samples for all twelve channels.[^fir408-session-recovery-repeat]
- After the handshake, `--clip` sends one `0x40` meter query. It prints
  `InA` and `InB` on FIR408 and every physical channel on the three
  V0104 and V0104P models. Structured meter readings report all physical
  channels. Input slots start at payload offsets 4, 7, 10 and 13.
- In FIR408 `0x40` replies, payload byte 41 contains the eight
  output-limiter activity bits. Bit 0 corresponds to `Out1` and bit 7
  to `Out8`. The persistent C50 service follows the editor and clears
  the indicator when the synchronized limiter ratio is zero or the
  threshold is +20 dB. The FIR408 can retain raw activity bits after
  the physical LIMIT LEDs go dark. Standalone meter reads expose the
  raw bits. The editor uses the low four bits of byte 40 for ratio-dependent
  input dynamics indicators.[^fir408-catalog-audit]
- For FIR408 V0113P clip, the three slot bytes `a b c` yield the
  packed binary32 word `0xBBAACC00`. The off and on bounds come from
  observations of each channel's physical CLIP LED. They are inclusive.
  A slot between the two bounds gives `null` because the wire reading
  cannot establish the LED state there. A second byte of `0xFF` marks
  silence and gives −140 dB on the editor scale, −60 dB in the legacy
  `level_db` field, and clip off. Other negative or nonfinite encodings
  give `null` for level and clip. A valid level and any output LIMIT bit
  remain available for a slot between the clip bounds.
  [^fir408-input-clip-bench][^fir408-output-clip-bench]

  | Channel | Last observed off | First observed on |
  | --- | --- | --- |
  | `InA` | `0x3F34F100` | `0x3F35A000` |
  | `InB` | `0x3F34F100` | `0x3F364300` |
  | `InC`, `InD` | `0x3F343100` | `0x3F35A000` |
  | `Out1`–`Out6` | `0x3FAFE800` | `0x3FBB9400` |
  | `Out7` | `0x3FB04E00` | `0x3FBC6700` |
  | `Out8` | `0x3FB05400` | `0x3FBC9200` |

- The V0115P firmware compares full Float32 samples against
  `0x3F353BF0` on inputs and `0x3FB4CE08` on outputs. The network slot
  omits the bottom byte. The values `0x3F353B00` and `0x3FB4CE00`
  therefore give unknown CLIP. Smaller packed values give off and
  larger packed values give on. The V0115P profile serves meter reads.
  Configuration and write commands on the persistent FIR408 broker
  require the V0113P profile. [^fir408-v0115p-meter-audit]
- A controlled V0113P capture compared the standard twelve-channel
  response to 60 individually addressed legacy meter reads on the
  same C50 connection. Near input CLIP the legacy code changed from
  16 to 17 as the native amplitude passed −3 dB. The editor level
  uses the standard reply, which supplies every channel in one sample.
  [^fir408-editor-level-bench]

## Configuration and writes

- After the handshake, `--status` reads 18 configuration blocks on
  DSP408 V0104 or 15 on FIR408 V0113P in ascending order with `0x27`.
  It then sends one `0x40` meter query for levels, clip and limiter activity.
  V0104 and V0104P metering can read additional blocks needed to evaluate
  an active output indicator. [Classic meter fields](classic-v0104-meters.md)
  `--channel-status` reads the same configuration blocks and returns
  the settings. The v1.05 editor reads V0104 polarity as inverted for
  any nonzero word. It locates the input and output mute words at
  data offsets 8 and 10 of block `0x1C`.
- `--dump` requests every configuration block in ascending order with
  `0x27`. Responses must match the requested block number and expected
  length. DSP408 V0104 ends at `0x1C` with 48 data bytes. FIR408 V0113P
  ends at `0x1F` with six data bytes.[^fir408-reference] The program
  writes the JSON after validating every response.
- DSP408 V0104P crossover and dynamics reads use addressed `0x27` requests
  with correlated `0x24` replies. Firmware emulation verified the 1448-byte
  configuration layout against the V0104 image. The format has 29 blocks,
  with 50 data bytes per block and 48 in block `0x1C`. For these reads,
  only the blocks holding the requested records are queried. Offsets from
  the start of configuration data are `142 + 140 × input` and
  `594 + 104 × output` for the HP/LP pair, `24 + 140 × input` for the gate,
  and `654 + 104 × output` for the compressor followed immediately by the
  limiter. Input and output indices start at zero. The classic limiter record
  contains attack, release, knee and threshold as four little-endian words.
- `--channels` reads 14 configuration blocks on DSP408 V0104 or 13 on
  FIR408 V0113P. Block `0x03` contains the `InA` delay for both profiles.
  The V0104 `Out7` delay starts at the beginning of block `0x1A`.
- For FIR408 V0113P writes, delay (`0x38`) uses
  a little-endian 16-bit value. Polarity (`0x36`) sends one state byte
  (`0x00` or `0x01`) and reads the state back as a little-endian 16-bit
  value. As with gain (`0x34`) and mute (`0x35`), the program checks the
  DSP ACK `01 00 01 01`, reads the affected block once, and compares the
  raw value or mute bit with the value sent. In block `0x1C`, data offset
  `32` holds the input mask and `34` holds the output mask. Bit 0 is
  `InA` or `Out1`, with one verified bit per channel.[^channel-bench] The field mappings and
  verification follow the Java controller's FIR408 field library[^fir408-field-library],
  DSP Raider parameter profiles[^raider-parameter-profiles], the DSP Raider FIR408 polarity
  verification[^fir408-polarity-verification], and the Java DSP server's write procedure.[^java-write-procedure]
- `--names` reads twelve configuration blocks with `0x27`. In the
  contiguous configuration dump, the eight-byte name fields start at
  `16 + 138 × i` for inputs (`i = 0 … 3`) and `568 + 108 × i` for
  outputs (`i = 0 … 7`). These offsets come from the FIR408 V0113P
  capture and differ from the older `observed_ascii_locations` entries.
  `--set-name` sends command `0x3D` with a body length of `0x0A`, a
  channel byte, and an eight-byte ASCII field. Shorter names are padded
  with zero bytes. After the exact DSP ACK `01 00 01 01`, the program
  reads back the block and compares all eight bytes. See the configuration
  dump[^fir408-reference], channel name capture[^channel-name-capture], and `DspChannelProtocol`.[^java-channel-protocol]
- `--presets` reads the active configuration's 14-byte name field in
  block `0x00` at data offset `2`. The name directory uses command
  `0x29` at indices `0x00` through `0x13` on DSP408 V0104 and through
  `0x12` on FIR408 V0113P. Each response echoes the index and includes
  14 name bytes. DSP408 V0104 also sends 20 availability bytes in its
  `0x22` reply. The v1.05 editor treats `0xFF` as stored. FIR408 recall
  (`0x20`) and store (`0x21`)
  use the slot number directly. The name command `0x26` writes 14
  space-padded bytes before storing. FIR408 V0113P can respond with
  `0x01`, the active slot, and the 14 name bytes. `0x14` returns the
  active slot number. In the hardware test, storing changed the slot
  number from `0x13` (`U19`) to `0x12` (`U18`) while the name stayed
  `user19`. After recall, the program reads back the same 32 blocks as
  the PC editor. See the archived name query[^archived-name-query] and the `F00`[^factory-recall] and
  `U19`[^user-recall] recall commands.
- After the handshake, `--preset-name` sends exactly one read query. For
  `active`, it uses `0x27` to read the existing name field in block
  `0x00`. For a user slot it sends `0x29` with the slot number
  minus one. See the active name in the reference dump[^active-name-reference]
  and the live capture of the name directory.[^preset-directory-capture]
- `--matrix` reads ten configuration blocks on DSP408 V0104 and nine on
  FIR408 V0113P. V0104 uses bits 0–3 of the stored little-endian route
  word. FIR408 V0113P stores a little-endian route word in the range
  0–15. The four gain words follow in input order. On V0104 the Out3
  and Out4 gain fields continue in the next block.
- For FIR408 writes, route (`0x3A`) and matrix gain (`0x41`) require the
  exact DSP ACK `01 00 01 01`. The program reads the addressed output row
  before writing, replaces the requested word in its expected row, and
  compares all ten bytes with a fresh readback. The gain of the `InD` to
  `Out3` crosspoint is at data offset `0` in block `0x10`. The offsets come from the FIR408 field
  library[^fir408-field-library] and the Java test for the captured FIR408 matrix dump.[^java-matrix-test]
- Gate records in the contiguous configuration dump start at data
  offsets `24 + 138 × i` (`i = 0 … 3`). `--set-gate` sends command
  `0x3E` with a body length of `0x0A`, a channel byte, and attack,
  release, hold, and threshold as raw little-endian 16-bit values.
  After the exact DSP ACK `01 00 01 01`, the program reads back all
  four fields on the selected input and compares the raw values.
  See the FIR408 field library[^fir408-field-library] and the GUI writes[^input-gate-gui-writes] and recorded
  readback checks[^input-gate-readback] for `InA` and `InD`.
- Input compressor records start at data offsets `128 + 138 × i`
  (`i = 0 … 3`). The record for `InD` spans blocks `0x0A` and `0x0B`.
  Before writing, `--set-input-compressor` reads the selected input's
  internal type context byte. The complete GUI body for command `0x30`
  has length `0x10`. It contains the command, channel byte, ratio,
  attack, release, knee, threshold, and frequency. The six parameter
  values are raw little-endian 16-bit values followed by the saved
  context byte and the type byte. After the exact DSP ACK `01 00 01 01`,
  the program reads back and compares every field on the selected input,
  including the context byte. See the FIR408 field library[^fir408-field-library], the GUI
  writes for `InA`[^ina-compressor-gui-write] and `InD`[^ind-compressor-gui-write], and readback of the minimum and
  maximum values.[^compressor-range-readback]
- `--limiters` reads nine distinct configuration blocks once each with
  `0x27`. `--set-limiter` sends the full FIR408 record with command
  `0x3F` and a body length of `0x0C`. After the exact DSP ACK
  `01 00 01 01`, the program reads back all five fields and compares
  their raw values. For `Out6`, the ratio index is in block `0x17` and
  the other four fields are in block `0x18`. The DSP Raider measurement
  analysis[^limiter-measurements] and script[^limiter-measurement-script] document the field mappings and write
  frames.
- `--peq` reads the required 50-byte configuration blocks for the
  channel with `0x27`. `--set-peq` sends a complete band record with
  command `0x33` and a body length of `0x0A`. After the exact DSP ACK
  `01 00 01 01`, the program compares the raw values for gain, frequency,
  Q, and filter type, as well as the target bit in the separate bypass
  mask. If a band record spans a block boundary, the program reads
  both blocks. Quantization and the write format follow
  `DspCodecRegistry`[^java-codec-registry] and `DspEqualizerProtocol`.[^java-equalizer-protocol]
- The FIR408 field library records checks of PEQ read data for `InB`,
  `InC`, and `Out2` through `Out7` against the original software and
  configuration dump. The older DSP Raider overview lists `Out2`
  through `Out7` as inferred from channel spacing. The field library
  also records later bypass write and readback checks for all 104 bands.
  The Java tests use captured read data to verify known values from
  the original software and bypass write frames. See the FIR408 field
  library[^fir408-field-library], DSP Raider output PEQ overview[^output-peq-overview], test script for all
  104 bands[^all-band-bypass-script], and Java tests for input decoding[^java-input-peq-test], output
  decoding[^java-output-peq-test], frequency and Q reference values[^java-peq-reference-test], and the bypass
  write format.[^java-peq-bypass-test]
- On DSP408 V0104 and V0104P, `--test-tone` and the direct CGI read block `0x1C`
  with addressed command `0x27` over LAN or USB. The reply has opcode `0x24`,
  echoes block `0x1C` and carries 48 data bytes. The source and sine selector
  are little-endian words at data offsets 36 and 38 (payload offsets 41 and 43).
  Sources 0–3 are Analog Input, Pink Noise, White Noise, and Sine.
  The 31 sine selectors run from 20 Hz through 20 kHz.[^dsp408-test-tone]
- DSP408 V0104 uses `00 01 03 39 <source> <sine_selector>` for checked writes
  over direct LAN. The original firmware replay confirmed all 124 pairs
  using the native `01 00 01 01` ACK and the subsequent block reply. The CLI
  and CGI send each write once, verify the exact ACK, and check both words
  on fresh readback. DSP408 V0104P test-tone access is read-only.
- DSP204 and DSP206 V0104 and V0104P return the source and sine selector
  as two little-endian words in their respective final blocks. The
  data offsets are 12 and 14 in DSP204 block `0x0E` and 16 and 18 in
  DSP206 block `0x12`. The raw frames exported by `--dump` and the
  HTTP dump route retain both words for Raider. On direct LAN, the
  test-tone commands and API read the addressed final block and use
  the same two-byte `0x39` command as the classic editor. A write
  requires an exact ACK and a new final-block reply matching both words.
  Source-only writes retain a valid selector read on the same connection.
  Analog can replace an invalid selector with zero. Explicit sine writes
  supply the exact selector. The firmware handler changes runtime state.
- The FIR408 V0113P also accepts command `0x39`. Its configuration block
  `0x1C` uses data offsets 36 and 38 for the `InA` and `InB` PEQ
  bypass masks. The FIR408 GUI capture of a switch to sine has identical
  before and after block data. A readback for the active test-tone
  source and frequency is still unverified.[^fir408-test-tone]
- On DSP408 V0104, `--set-crossover` sends the five-byte body
  `31/32 <channel> <frequency_lo> <frequency_hi> <mode>`. The selector
  spans `00`–`0B`. The firmware propagates the selected pass to the
  addressed channel's link group. The driver reads the bank's 16-bit
  group words at `154 + 140 × input` or `678 + 104 × output`, requires an
  independent target, and compares the complete bank and both filter
  passes after the exact ACK. Out2 requires complete blocks `0D` and
  `0E`. V0104P crossover access is read-only.
- On FIR408 V0113P, `--crossovers` reads ten distinct configuration blocks with `0x27`.
  For `Out2`, both frequencies are in block `0x0D`. The active mode bytes
  and Q bytes are in block `0x0E`. The FIR408 field library records
  checks of output fields against the original software and block data.
  The Java test for verified support limits IIR crossover access to
  outputs. See the FIR408 field library[^fir408-field-library], DSP Raider overview for
  `Out1` through `Out8`[^output-iir-overview], `Out8` readback map[^out8-iir-readback], and Java test for
  verified support.[^verified-support-test]
- On FIR408 V0113P, `--set-crossover` uses the captured six-byte body. Command
  `0x32` for HP or `0x31` for LP is followed by the channel byte (`0x04`
  through `0x0B`), frequency as a little-endian 16-bit value, mode byte,
  and the previously read Q byte for that filter. Mode `0x00`
  means bypass, and `0x01` through `0x14` follow the order of
  `crossover_slopes` in the field library. The v1.12 editor uses the
  trailing byte as a Q lookup index. OpenWrt rejects a write if the
  stored Q index for the selected filter falls outside the editor's
  hidden control range of 0 through 36. The editor constructors are at
  `0x47C8E8` (HP) and `0x47CB8C` (LP). On `Out8`, the five-byte form
  received an ACK and changed Q from `0x0A` to `0x10` while the active
  mode stayed at bypass. After the exact DSP ACK `01 00 01 01`, the C
  program checks frequency, active mode, and Q for both filters on the
  same output.[^fir408-catalog-audit] See the DSP Raider capture of the
  FIR408 write format[^out8-iir-gui-write] and the Java builder.[^java-equalizer-protocol]
- `--fir` uses `0x27` to read eight configuration bytes per output,
  starting at `596 + 108 × i` (`i = 0 … 7`). The `Out1` record spans
  blocks `0x0B` and `0x0C`, and the `Out7` record spans `0x18` and
  `0x19`. For generated filters, the tap count is `256 + 32 × Index`.
  For external filters, the same little-endian 16-bit field holds the
  stored tap count directly. If an output reports type `external`, the
  program reads the filename table. Each output has eight bytes starting
  at `1492 + 8 × i`. The `Out8` name spans the last two data bytes of
  block `0x1E` and the six data bytes of the short block `0x1F`. See the
  FIR408 field library[^raider-field-library] and external FIR import captures for
  `Out1`[^out1-external-fir] and `Out8`.[^out8-external-fir]
- After the handshake, `--fir-window` sends exactly one `0x56` query with
  selector `0x00` and the window number as a little-endian 16-bit value.
  The expected response body has length `0x38`. After `0x56` and the
  selector, it contains the same window number in big-endian order and
  52 data bytes. Valid coefficients are finite little-endian IEEE 754
  32-bit floating-point numbers. The five values in window 39 must be
  followed by 32 `FF` padding bytes. Responses with only `FF` data
  bytes indicate unavailable coefficients. See the raw captures for
  window 0[^fir-window-zero], window 39[^fir-window-39], and index 256 for byte order.[^fir-window-byte-order]
- The C50 replay for external FIR import to `InA` and `InB` starts with `0x4F`. It uses `0x4E` to
  send the short block `0x2A` with eight values first, then 42 blocks
  with twelve values each in descending order. Coefficients are sent
  as big-endian Float32 values. `0x5B` then sets the space-padded filter
  filename. The program checks the ACK from every transfer, compares
  the 512 `0x56` values bit for bit, and reads back the filter name from
  block `0x1D`. See the capture of the `InA` transfer.[^ina-fir-transfer]
  The `InB` filename starts at data offset 18 in that block. Its coefficient
  read starts at global position 2048 in the shared selector-0 array.[^inb-fir-transfer]
- In the C50 `Out8` replay, the FIR408 accepted the 43 `0x4E` blocks in ascending
  order for channel `0x0B`, followed by the filename via `0x5B`.
  `0x56` reads the saved little-endian Float32 values with selector
  `0x00` starting at global position 15360. The data for other channels
  in the first and last windows comes from the shared memory layout.
  The hardware test also confirmed the import while IIR mode was
  active. See the earlier `Out8` capture.[^out8-external-fir]
- The original v1.12 transfer and the Java Controller send the filename
  first with `0x5B`, then the `0x4E` coefficient chunks in ascending
  order. An input transfer ends with `0x4F` and bypass set to zero. The
  C50 replay above has its own evidence for ACK and stored-data
  readback.[^fir408-catalog-audit]
- `--set-fir-generator` sends a write frame with command `0x4B` and a
  body length of `0x0A`. The command is followed by the channel byte
  (`0x04`, `0x05`, or `0x0B`) and the eight settings bytes in order of
  type, window, HP, LP, and tap index. HP, LP, and tap index use
  little-endian 16-bit values. After the exact ACK `01 00 01 01`, the
  program reads the eight bytes for the selected output with `0x27` and
  reports success if all eight match the settings it sent. For `Out1`,
  it reads both blocks `0x0B` and `0x0C`. The `Out1` and `Out8` GUI
  captures show the write format. An archived direct write test for
  `Out2` records the ACK and readback. Write support for `Out1`, `Out2`,
  and `Out8` follows the Java controller's verified support. The read
  mappings for `Out3` through `Out7` follow the 108-byte stride for output
  records documented in the Java field library. See the Java builder[^java-fir-builder],
  field library[^fir408-field-library], and verified support test[^verified-support-test], the DSP Raider GUI
  captures for `Out1`[^out1-fir-generator-gui] and `Out8`[^out8-fir-generator-gui], and the direct `Out2` write
  test.[^out2-fir-generator-write]
- `--set-fir-mode` sends `00 01 03 4C <Channel> <Mode>`. The channel
  byte ranges from `0x04` for `Out1` to `0x0B` for `Out8`. `0x00` selects `iir`,
  and `0x01` selects `fir`. After the exact ACK `01 00 01 01`, the
  program uses `0x27` to read back the mode byte and compares it with
  the value sent. `--fir-mode` reads the same byte. For `Out1`, it is in
  block `0x0B` at data offset `36` (absolute `586`). For `Out8`, it is
  in block `0x1A` at data offset `42` (absolute `1342`). Data offsets
  start at the first configuration byte after the block number. The
  ACK check follows the Java controller. Archived GUI captures show
  the `0x4C` frames sent. See the Java write format[^java-fir-mode-write] and ACK code[^java-acknowledgement]
  and GUI write captures for `Out1`[^out1-fir-mode-gui] and `Out8`.[^out8-fir-mode-gui]
- The mode byte is at absolute offset `586 + 108 × i` (`i = 0 … 7`).
  Baseline and FIR captures show the byte changes for
  `Out1`[^out1-fir-mode-dump] and `Out8`.[^out8-fir-mode-dump]
  The `Out2` through `Out7` bench tests each changed exactly one byte
  in the 1556-byte configuration and verified restoration.[^channel-bench]
- The historical FIR408 V0113P `level_db` scale comes from the Java meter
  decoder.[^java-meter-level-decoder] Expected response sizes and mappings
  come from `DspLib-408`[^dsp408-field-library] and `DspLib-408-fir`.[^fir408-field-library]
- The simulator builds synthetic FIR408 configuration frames and exercises variants
  with damaged, fragmented, or extra frames. The `Out8` gain write
  frame and ACK come from archived DSP Raider hardware verification.[^raider-live-validation]
  Recovery tests drop the connection after gain and mute writes, between
  the two limiter readback blocks, and during the configuration readback
  after preset recall. After a failed response, the broker reconnects,
  reads the device state, and leaves the original write unrepeated.
  A FIR408 V0113P bench run exercised 14 HTTPS write operations, including
  gain and mute on `InD` and separate high-pass and low-pass writes.
  After restoration, the device returned all 32 original configuration
  blocks byte for byte.[^web-live-validation]

## Mini and Mini Pro USB verification

The original firmware handlers for `4x4MINI V010` build `20230511A`
and `4x4MINIPRO V010` build `20230106A` were exercised in emulation.
The matching replies were replayed through the Linux hidraw fixture and
the CLI and CGI readers. Each model provides ten configuration blocks.
Blocks 0–8 carry 50 data bytes and block 9 carries 30. The meter reply has
eight Q27 slots, a compressor status byte, and shared input SIGNAL and CLIP.
[Mini readback layout and meter scale](mini-usb-meters.md)

On both firmware builds, recalling an empty user slot reports the
requested slot and loads the factory settings. The CLI checks occupancy
before sending a user recall. After a bare ACK it verifies the full
configuration readback, the current slot and the active name. The local
browser simulator exercises preset recall and store with in-memory
records. [USB preset recall](usb.md#recall-a-mini-preset-from-the-shell) ·
[Local simulator](mini-usb-meters.md#try-presets-in-the-local-simulator)

## Evidence sources

The footnotes identify the vendor editor analyses, DSP Raider captures,
and bench reports behind these observations. This repository includes
a synthetic configuration fixture and simulator tests used to verify the
decoder and session behavior. [FIR408 V0113P test fixture](../tests/fir408_fixture.py)

[^fir408-open-dsp-startup]: Compare `DspSocketSession.awaitSessionReadyMarker`
    in the Java controller and the recorded cold and warm startup traces.
[^fir408-editor-startup]: See `startup_sequence_observed` and
    `safe_controller_algorithm` in DSP Raider’s `DspLib-408-fir.json`.
[^fir408-editor-timing]: Addresses in the original v1.12 editor EXE
    (SHA-256 `50598b8cf1c0cecefa59af65f88c0b4eef627e3a5e9187bbb5814d3baa3124fb`).
    Ethernet setup at `0x406194`, init reply handling at `0x40685B`,
    system-info setup at `0x406EE5`, timeout loop at `0x49CFA4`,
    and idle timer at `0x49D470`.
[^fir408-session-recovery]: FIR408 session and API traces from November 27, 2026. The C50 session
    comparison alternated shutdown methods in groups of four with a
    fixed 850 ms start interval.
[^fir408-session-recovery-repeat]: C50 TCP trace and recovery summary in the
    November 28, 2026, session recovery report.
[^fir408-catalog-audit]: DSP Raider's FIR408 V0113P catalog audit
    (`FIR408-LIBRARY-AUDIT.md`) and field library (`DspLib-408-fir.json`).
[^fir408-input-clip-bench]: FIR408 V0113P input CLIP camera and wire captures.
[^fir408-output-clip-bench]: FIR408 V0113P output CLIP camera and wire captures.
[^fir408-v0115p-meter-audit]: FIR408 V0115P firmware meter emulation.
[^fir408-editor-level-bench]: FIR408 V0113P standard and legacy LAN meters.
[^fir408-reference]: FIR408 V0113P configuration reference capture.
[^channel-bench]: FIR408 V0113P bench captures of ACK, channel markers, and restored configurations from November 26, 2026.
[^fir408-field-library]: FIR408 field library in the Java controller.
[^raider-parameter-profiles]: DSP Raider parameter profiles.
[^fir408-polarity-verification]: DSP Raider FIR408 polarity verification.
[^java-write-procedure]: Java DSP server write procedure.
[^channel-name-capture]: Channel name write capture.
[^java-channel-protocol]: Java channel protocol.
[^archived-name-query]: Archived preset name query from the controller startup trace.
[^factory-recall]: Factory preset `F00` recall capture.
[^user-recall]: User preset `U19` recall capture.
[^active-name-reference]: Active preset name in the archived FIR408 V0113P reference dump.
[^preset-directory-capture]: Preset directory captured during a live FIR408 startup.
[^java-matrix-test]: Java test for the captured FIR408 matrix dump.
[^input-gate-gui-writes]: GUI write captures for gates on `InA` and `InD`.
[^input-gate-readback]: Recorded gate readback checks for `InA` and `InD`.
[^ina-compressor-gui-write]: GUI write capture for the `InA` compressor.
[^ind-compressor-gui-write]: GUI write capture for the `InD` compressor.
[^compressor-range-readback]: Readback capture of minimum and maximum input compressor values.
[^limiter-measurements]: DSP Raider limiter measurement analysis.
[^limiter-measurement-script]: DSP Raider limiter measurement script.
[^java-codec-registry]: Java codec registry.
[^java-equalizer-protocol]: Java equalizer protocol and crossover builder.
[^output-peq-overview]: DSP Raider output PEQ overview.
[^all-band-bypass-script]: DSP Raider bypass test script for all 104 PEQ bands.
[^java-input-peq-test]: Java input PEQ decoding test.
[^java-output-peq-test]: Java output PEQ decoding test.
[^java-peq-reference-test]: Java test for frequency and Q reference values.
[^java-peq-bypass-test]: Java test for the PEQ bypass write format.
[^dsp408-test-tone]: DSP Raider `DspLib-408.json`, `out/read-decode/testtone-source/`,
    and `out/read-decode/testtone-sine-frequency/`.
[^fir408-test-tone]: DSP Raider `out/gui-read-decode/testtone-source-gui-readback-fir408/`.
    DSP Raider `out/read-decode/ina-peq-allbands-pattern/bypass-pattern/block-28-diff-report.txt`
    records the isolated `InA` mask change. The completed test in
    `out/write/bypass-all-input-output-peqs-verify/` includes the `InB` mask.
[^output-iir-overview]: DSP Raider IIR crossover overview for `Out1` through `Out8`.
[^out8-iir-readback]: DSP Raider IIR crossover readback map for `Out8`.
[^verified-support-test]: Java test for verified hardware support.
[^out8-iir-gui-write]: DSP Raider capture of the FIR408 IIR crossover write format.
[^raider-field-library]: FIR408 field library in DSP Raider.
[^out1-external-fir]: External FIR import capture for `Out1`.
[^out8-external-fir]: External FIR import capture for `Out8`.
[^fir-window-zero]: Raw capture of FIR window 0.
[^fir-window-39]: Raw capture of FIR window 39.
[^fir-window-byte-order]: Raw capture at index 256 showing FIR window byte order.
[^ina-fir-transfer]: Capture of the external FIR transfer to `InA`.
[^inb-fir-transfer]: DSP Raider archives `fir-inb-external-fir-impulse-load-clean`,
    `fir-cmd56-selector0-fine-sweep`, and `fir-read-config-direct/block-1D.raw.txt`.
    The 512 upload and readback values matched bit for bit across separate
    sessions, with firmware `FIR408 V0113P` and filename `fir_512_`.
[^java-fir-builder]: Java FIR generator write builder.
[^out1-fir-generator-gui]: DSP Raider FIR generator GUI capture for `Out1`.
[^out8-fir-generator-gui]: DSP Raider FIR generator GUI capture for `Out8`.
[^out2-fir-generator-write]: Direct DSP Raider FIR generator write test for `Out2`.
[^java-fir-mode-write]: Java FIR/IIR mode write format.
[^java-acknowledgement]: Java DSP acknowledgement code.
[^out1-fir-mode-gui]: FIR/IIR mode GUI write capture for `Out1`.
[^out8-fir-mode-gui]: FIR/IIR mode GUI write capture for `Out8`.
[^out1-fir-mode-dump]: Configuration dump with `Out1` set to FIR.
[^out8-fir-mode-dump]: Configuration dump with `Out8` set to FIR.
[^java-meter-level-decoder]: Java meter level decoder.
[^dsp408-field-library]: DSP408 field library in the Java controller.
[^raider-live-validation]: Archived DSP Raider hardware verification.
[^web-live-validation]: C50 HTTPS console hardware verification log.

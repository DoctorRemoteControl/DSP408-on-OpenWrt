# Channel link groups

## LAN

Checked edits are available on LAN for DSP204, DSP206 and DSP408 V0104 and
V0104P, and FIR408 V0115P. DSP204 and DSP206 have two inputs and four or
six outputs. Create groups from independent channels in one bank.
The lowest-numbered channel leads. The device copies its processing settings
to every follower and, on FIR408, copies its stored FIR coefficients.
Dissolving a group keeps the settings currently stored in each member.
A proposed FIR408 configuration may consume up to 4096 active taps across
both banks.

On a C50 with the [LAN link editor installed](installation.md#install-the-lan-channel-link-editor),
sign in to the HTTPS console and open **Diagnostics → Channel links**.
Read the current groups, select the operation and channels, then review and
confirm the plan. The browser keeps the saved plan if readback is interrupted.

Replace the example target `192.0.2.10` with your DSP address for the
direct commands. The `dspctl` commands use the target configured on the C50.

```sh
dsp408-info --link-edit-capabilities 192.0.2.10
dsp408-info --link-edit-preview create InA+InD 192.0.2.10
dsp408-info --link-edit-apply "<plan from preview>" --confirm 192.0.2.10

dspctl link-edit-capabilities
dspctl link-edit-preview dissolve InD
dspctl link-edit-apply "<plan from preview>" --confirm
```

The authenticated API uses `GET /v1/link-edit-capabilities` to read both
banks and the active preset. `POST /v1/link-edit-preview` accepts the form
fields `value=create|dissolve` and `channel=InA+InD` (one channel for
dissolution). `POST /v1/link-edit-apply` accepts the returned plan in
`value` and requires `arg1=1` for confirmation.

The saved plan binds the operation to the DSP address, firmware, active
preset slot and read configuration. Each acknowledged write is checked
against both raw link banks before the next row. If the connection drops,
submit the same saved plan to resume from a matching mask pattern. An
unexpected preset, settings change or link pattern stops the edit. A
complete mask pattern still requires the DSP's final confirmation and
readback. Recovery covers interrupted host connections between completed
DSP commands. Physical power loss during a DSP copy remains unverified.

## Mini and Mini Pro over USB

The direct CLI supports checked group changes for `4x4MINI V010` and
`4x4MINIPRO V010`. The selected channels must be independent and in the
same bank when creating a new group. The lowest-numbered channel leads.
The Mini copies processing settings to its followers. Channel names and
routing stay local. Dissolving a group keeps each member's stored settings.

```sh
./build/usb/dsp408-info --link-edit-capabilities --usb-device /dev/hidraw6
./build/usb/dsp408-info --link-edit-preview create Out1+Out4 --usb-device /dev/hidraw6
./build/usb/dsp408-info --link-edit-apply "<plan from preview>" --confirm --usb-device /dev/hidraw6
```

To dissolve, preview `dissolve Out4` using one member of the group. Save the
plan if the connection drops and apply it again after reconnecting. The
device node, Linux USB physical interface path, serial if available,
firmware, active preset and read configuration bind the plan. Use the
same Mini, USB port and device node to resume. On an interface without a
serial, a replacement device with identical settings on the same port
cannot be distinguished. The Mini's USB CGI and Live Meters provide reads.

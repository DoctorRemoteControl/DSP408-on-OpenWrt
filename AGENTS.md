# DSP408 on OpenWrt

The flat console assets listed in `web/console-ui.json` are an offline export
from `DoctorRemoteControl/dsp408-console-ui`. Edit shared UI in that repository's
`web/`, then export a pinned commit. This checkout owns the router API,
`web/openapi.json`, and the standalone Wi-Fi tool in `web/wlan/`.

In the DrRemote workspace, follow the shared instructions for cross-project
DSP408 fixes in `OSGi-plugins/DSP408-Public/AGENTS.md`. Compare the affected OpenWrt
CLI, HTTP, and cache paths with the matching firmware's catalog and Java
implementations when those projects are available.

Provide English and German for browser UI text, including accessible labels and
messages. Keep device-supplied names and API values intact. Use English for
source comments, documentation and command-line output.
Run `make test` from the repository root. The simulators and fixtures ship
in this repository.

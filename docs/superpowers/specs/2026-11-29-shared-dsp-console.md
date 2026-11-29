# One DSP console for C50, Python, Electron and Java

## Outcome

A user launches any of the four applications and gets the same DSP screens. A change to the PEQ curve, a translation, a meter indicator or a control is implemented in one source tree. The display adapts to screen size and touch input. The two fullscreen PEQ pages remain a landscape-phone interaction. English and German are included in every distribution.

## Source and distribution

Use this repository's `web/` console as the source of the shared HTML, CSS, JavaScript, icons and messages. It already contains the requested phone PEQ, crossover comparison, routing and soundcheck views. The standalone C50 Wi-Fi tool stays part of this project. It appears only for a configured router that provides it.

Each independent application bundles a pinned, reproducible snapshot of the console with its wheel, Electron package or Java HTTP bundle. A manifest identifies the source revision and verifies the exact files. Updating an application imports that snapshot through one repeatable command. A developer edits the shared screens at the source. An installed application starts offline without a sibling checkout, a download, a running C50 or a shared network filesystem.

## Starting each application

| Application | Entry point | Device connection |
| --- | --- | --- |
| C50 | Existing router URL and read/edit ports | Existing OpenWrt service |
| Python | Existing module and installed launcher open the standard browser | Python owns the direct Ethernet or Linux USB session. A loopback HTTP service serves the UI and its device adapter. |
| Electron | Existing desktop window loads the packaged UI | Its existing sandboxed preload and main process retain direct Ethernet and HID access, including Windows. |
| Java | The managed and monitoring browser entry points serve the shared UI | The Java service retains its device registry, session management and HTTP API. |

Users can still choose a device, connect, disconnect and select a transport wherever the host supports those actions. The Python launcher shows the local URL if automatic browser opening fails. A second browser tab shares the same Python device session. Explicit Disconnect releases the transport immediately. Closing the last tab releases it after a short reconnection grace period so a reload can keep the session. A background tab counts as open. The launcher's quit action releases the transport and stops its local service. Java continues to support persistent headless sessions.

## Device and host boundary

Shared screens consume normalized device identity, physical channels, names, meters, current settings, available operations and operation results. All presentation, including feature visibility, error states, the clip marker and change confirmations, belongs to these screens. Host adapters translate these calls and events into the existing local service, IPC or HTTP operations. Preserve unavailable values as unavailable and retain device-supplied names. Distinguish live data, cached readings and simulation.

The connection, firmware and operation determine which controls can be edited. Each backend retains its existing enforcement and acknowledgment semantics for the exact target channel, settings revision, readback and pending link plan. The UI distinguishes an accepted write from a verified readback. Keep the Java monitoring mode read-only, preserve its managed access rules, and bind Python's desktop service to loopback with same-origin access for changes. Keep the C50 public read-only surface and authenticated editing routes intact. A disconnection invalidates pending edits for the previous device. A saved link recovery plan stays scoped to that device and requires a deliberate resume action.

## Functional coverage

Record the four existing implementations' capabilities per device and transport before switching their defaults. Cover device management, meters, routing, crossovers, PEQ, channel names and scalar settings, dynamics, FIR operations, test tone, preset directory and recall/store, link plans and recovery, diagnostics and exports. Use the shared controls for supported operations. The Mini preset simulator stays separate from live Mini controls and preserves its per-model state. The Java host can present registry and management functions, and the C50 can present router settings. Protocol tools that have no DSP control UI continue to serve their existing purpose.

## Migration and acceptance

1. Extract the host dependency from the existing console. Make channel topology and per-operation capabilities explicit, including compact models and Mini. Give the new browser launcher a connection screen.
2. Integrate the same packaged files into Python, Electron and Java, preserving their public entry points. Add adapter coverage for the operations exposed by each application's current UI.
3. Verify parity against each application's existing tests before switching its normal entry point. Exercise each independently packaged application from outside the workspace. Confirm equivalent data produces the same screens, labels and interactions.
4. Run a shared browser scenario in both languages for device selection, twelve-channel and compact meters, Out8 selection, PEQ curves and drafts, crossover, routing and reconnection. Verify capability-specific features, read-only views, simulator preset readback and interrupted group recovery through the relevant host. Use emulators for writes. Test portrait, phone landscape with keyboard and desktop. Keep deployment and publication separate from this migration.

## Decisions and alternatives

The user chose the standard browser for Python, direct device access without a router, and a shared UI across all four hosts. Embedding a browser in the Python window would add a desktop webview dependency. Aligning the four existing implementations visually would still require four implementations of changes. Requiring every client to connect to a C50 would prevent standalone USB use. Keeping the canonical source in the OpenWrt project and bundling verified snapshots is the proposed implementation choice.

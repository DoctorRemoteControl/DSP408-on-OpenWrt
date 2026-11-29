# Shared DSP console implementation plan

**Goal** — The C50, standalone Python, Electron and managed Java applications launch the same packaged DSP console.

**Architecture** — Keep the C50 UI in `web/`. Each other host places its own ES module named `console-adapter.js` beside a verified copy of the shared assets. A host enables the adapter by serving the shared index with `data-console-host="true"` on its body or launching its local index with `?host=desktop`. Ordinary router pages keep their existing HTTP entry points.

## Adapter contract

Export `createHost()`, returning an object with these asynchronous methods.

- `describe()` returns `{connected, label, inputs, outputs, transports, reads, targets?, target?, readOnly?}`. Inputs and outputs are ordered arrays of physical IDs such as InA and Out8. Reads are the supported C50 operation names for the selected device. Transports are chosen from `tcp`, `usb`, `registered` and `simulation`. Targets use `{id,label}`.
- `listTargets(transport)` returns available USB, registered or simulated targets. `connect({transport,address,port,id})` and `disconnect()` change the native connection. On success the shared UI reloads the selected device's topology. A host can supply `manage()` for host-specific setup, such as the Java device registry.
- `request(operation,{method,query,body,signal})` returns a decoded operation result. Query and URL-encoded body fields are plain string dictionaries using the existing C50 parameter names. Preserve duplicate information in compound parameters as specified by that operation. Errors can include `httpStatus`. Return confirmed values and preserve stale revision errors. Report only readings and write targets actually supported by the endpoint. The C50 OpenAPI and existing screen call sites define each operation's data shape.
- All connected hosts provide `status`, `meters` and `capabilities` with the actual firmware, physical channel records and `write_channels` respectively. Unknown fields stay unknown. Hosts validate connection identity and write permissions themselves. Additional read and edit operations cover the host's existing features.

## Tasks

1. **Shared UI and packaging**. Add the common bootstrap and connection panel, route hosted requests through the adapter, and use its actual channel topology and capabilities. Preserve existing C50 startup and deploy scripts. Add a reproducible exporter with revision and hashes. Verify a hosted compact device, a twelve-channel device, unsupported operations, DE/EN and the C50 package.
2. **Python**. Add the loopback server, browser launcher and transport adapter around the existing Python DSP session. Preserve Linux USB and Ethernet, emulator support and the last-tab release decision. Bundle the actual shared files in the wheel. Test from outside the source tree, including two tabs, reload, disconnect and a simulated DSP.
3. **Electron**. Load the same local console from the normal window. Map its requests to the existing preload interface. Keep native USB selection, LAN, file actions, checked edits and the Mini simulator. Verify the packaged window and stateful read/write cases.
4. **Java**. Serve the shared UI at the current application URL. Adapt the Java APIs and retain the registry, monitor and managed behavior, device selection and recovery. Verify browser behavior against both management profiles and build the reactor.
5. **Integration**. Import the same final revision into all three distributions and verify the manifests against the canonical assets. Exercise the actual entry points, PEQ curve and phone/desktop layout. Check feature coverage against the original programs before retiring any fallback. Commit locally as DoctorRemoteControl.

**Review focus** — Offline independent packages, multi-device and multiple-tab state, uncertain writes, mute/gain readback, unsupported channels, link plan resumption, Windows and Linux USB, and avoiding a dependence on an installed router or a different checkout.

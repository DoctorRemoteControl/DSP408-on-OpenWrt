# C50 per-user DSP permissions

Users can receive any combination of direct DSP functions and published surface elements. Managing staff accounts is an independent permission. Existing accounts keep their current access until an administrator explicitly changes it.

- Exercise creation, editing, concurrent changes and revocation in the native account tests. Store direct grants and the management flag with the user, and check device, parameter, selector, channel, value and revision before forwarding each write to the existing guarded broker.
- Replace the role picker for new users with function entries and surface selections. Preserve existing legacy access while editing account details. Publish browser-local layouts on the selected DSP with a matching channel scope at save time.
- Render assigned functions with actual DSP readback alongside the surface picker. Restrict management navigation and record mutations to the appropriate accounts.
- Run the C50 native and browser suites against the packaged console. Verify an update from the previous CGI wrapper retains its device registry and that the public HTTPS entry point serves the new assets.

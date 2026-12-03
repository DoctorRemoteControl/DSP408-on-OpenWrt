# Surface sharing implementation plan

**Goal** — Publish and assign a surface directly from the editor with the same element permissions as the account editor.

**Architecture** — The shared editor offers an optional host action. The C50 adapter mounts the account sharing form. The router persists a publication and its changed account grants together under its existing store lock.

[Design](../specs/2026-12-03-surface-sharing.md)

- [ ] Exercise the editor action with and without a publishing host, including offline editing.
- [ ] Extend the surface store with an atomic publication and conditional grant updates. Test rollback, previously assigned widgets and stale edits.
- [ ] Reuse the whole-surface and element selection in both C50 entry points. Test multiple accounts and explicit grants after revision.
- [ ] Connect the adapter, verify the normal account navigation, export the shared revision and run the project suites.

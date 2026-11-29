import assert from "node:assert/strict";
import test from "node:test";
import { showWorkspaceDialog } from "../web/workspace-fullscreen.js";

function workspace() {
  const document = new EventTarget();
  document.fullscreenEnabled = true;
  document.documentElement = {};
  document.fullscreenElement = null;
  document.exitFullscreen = async () => {
    document.fullscreenElement = null;
    document.dispatchEvent(new Event("fullscreenchange"));
  };
  const dialog = Object.assign(new EventTarget(), {
    ownerDocument: document, open: false,
    showModal() { this.open = true; },
    close() { this.open = false; this.dispatchEvent(new Event("close")); },
  });
  return { document, dialog };
}

test("a late fullscreen grant is released after the workspace closes", async () => {
  const { document, dialog } = workspace();
  let grant;
  document.documentElement.requestFullscreen = () => new Promise((resolve) => {
    grant = () => { document.fullscreenElement = document.documentElement; resolve(); };
  });
  showWorkspaceDialog(dialog, { fullscreen: true });
  assert.equal(dialog.open, true);
  dialog.close();
  grant();
  await new Promise(setImmediate);
  assert.equal(document.fullscreenElement, null);
});

test("closing a workspace keeps a pre-existing fullscreen session", () => {
  const { document, dialog } = workspace();
  document.documentElement.requestFullscreen = () => assert.fail("already fullscreen");
  document.fullscreenElement = document.documentElement;
  showWorkspaceDialog(dialog, { fullscreen: true });
  dialog.close();
  assert.equal(document.fullscreenElement, document.documentElement);
});

test("a blocked fullscreen request leaves the workspace available", async () => {
  const { document, dialog } = workspace();
  document.documentElement.requestFullscreen = async () => { throw new Error("Blocked"); };
  showWorkspaceDialog(dialog, { fullscreen: true });
  await new Promise(setImmediate);
  assert.equal(dialog.open, true);
  assert.equal(document.fullscreenElement, null);
  dialog.close();
});

test("a rejected request gives the workspace no ownership over later fullscreen sessions", async () => {
  const { document, dialog } = workspace();
  document.documentElement.requestFullscreen = async () => { throw new Error("Blocked"); };
  showWorkspaceDialog(dialog, { fullscreen: true });
  await new Promise(setImmediate);
  document.fullscreenElement = document.documentElement;
  document.dispatchEvent(new Event("fullscreenchange"));
  dialog.close();
  assert.equal(document.fullscreenElement, document.documentElement);
});

test("a queued close event from before reopening keeps the current controls active", async () => {
  const { document, dialog } = workspace();
  const toggle = Object.assign(new EventTarget(), { dataset: {} });
  document.documentElement.requestFullscreen = async () => {
    document.fullscreenElement = document.documentElement;
    document.dispatchEvent(new Event("fullscreenchange"));
  };
  showWorkspaceDialog(dialog, { toggle });
  dialog.open = false;
  showWorkspaceDialog(dialog, { toggle });
  dialog.dispatchEvent(new Event("close"));
  toggle.dispatchEvent(new Event("click"));
  await new Promise(setImmediate);
  assert.equal(document.fullscreenElement, document.documentElement);
  dialog.close();
  assert.equal(document.fullscreenElement, null);
});

test("the full screen symbol and accessible caption follow the browser state", () => {
  const { document, dialog } = workspace();
  document.documentElement.requestFullscreen = async () => {};
  const toggle = Object.assign(new EventTarget(), { dataset: {} });
  showWorkspaceDialog(dialog, { toggle });
  assert.equal(toggle.dataset.icon, "expand");
  assert.equal(toggle.title, "Full screen");
  document.fullscreenElement = document.documentElement;
  document.dispatchEvent(new Event("fullscreenchange"));
  assert.equal(toggle.dataset.icon, "collapse");
  assert.equal(toggle.title, "Exit full screen");
  assert.equal(toggle.textContent, toggle.title);
  dialog.close();
});

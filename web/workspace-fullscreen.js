import { t } from "./i18n.js";

let fullscreenOwner;
const managedDialogs = new WeakSet();

export function showWorkspaceDialog(dialog, { fullscreen = false, toggle } = {}) {
  dialog.showModal();
  const doc = dialog.ownerDocument;
  const root = doc.documentElement;
  const leds = doc.getElementById?.("level-leds");
  const title = dialog.querySelector?.(":scope > header > h2");
  if (leds && title) title.after(leds);
  if (managedDialogs.has(dialog)) return;
  managedDialogs.add(dialog);

  const lifetime = new AbortController();
  const { signal } = lifetime;
  let pending = false;
  let unavailable = false;

  function sync() {
    if (!pending && !doc.fullscreenElement && fullscreenOwner === signal) fullscreenOwner = undefined;
    if (!toggle) return;
    toggle.disabled = pending || unavailable;
    toggle.dataset.icon = doc.fullscreenElement ? "collapse" : "expand";
    toggle.textContent = unavailable ? t("Full screen unavailable") :
      doc.fullscreenElement ? t("Exit full screen") : t("Full screen");
    toggle.title = toggle.textContent;
  }

  function release() {
    if (fullscreenOwner !== signal) return;
    if (doc.fullscreenElement === root) {
      fullscreenOwner = undefined;
      void doc.exitFullscreen().catch(() => {});
    } else if (!pending) {
      fullscreenOwner = undefined;
    }
  }

  async function switchMode() {
    if (pending) return;
    pending = true;
    sync();
    try {
      if (doc.fullscreenElement) {
        await doc.exitFullscreen();
      } else {
        // A dialog cannot itself be the fullscreen element.
        fullscreenOwner = signal;
        await root.requestFullscreen({ navigationUI: "hide" });
      }
    } catch {
      unavailable = true;
    } finally {
      pending = false;
      sync();
      if (signal.aborted || !dialog.open) release();
    }
  }

  dialog.addEventListener("close", () => {
    // The browser queues close events; the same workspace may already be open again.
    if (dialog.open) return;
    if (leds && title && leds.parentElement === title.parentElement) {
      const activeTitle = doc.querySelector(".workspace-dialog[open] > header > h2");
      if (activeTitle) activeTitle.after(leds);
      else doc.querySelector("#workspace-levels, .manual-level-bar, .view-nav:not(#workspace-nav)")?.append(leds);
    }
    managedDialogs.delete(dialog);
    lifetime.abort();
    release();
  }, { signal });
  if (!doc.fullscreenEnabled || !root?.requestFullscreen) {
    if (toggle) toggle.hidden = true;
    return;
  }
  doc.addEventListener("fullscreenchange", sync, { signal });
  toggle?.addEventListener("click", switchMode, { signal });
  sync();
  if (fullscreen && !doc.fullscreenElement) void switchMode();
}

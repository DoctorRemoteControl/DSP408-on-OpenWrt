import { button } from "./settings-fields.js";

export const surfaceLibraryKey = "dsp408.ui.surfaceLibrary.v1";

export function readSurfaceLibrary() {
  return JSON.parse(localStorage.getItem(surfaceLibraryKey) ?? "{}");
}

export function mountSurfaceShortcuts(roots, open) {
  function render() {
    let entries = [];
    try {
      const { surfaces = [], unpinned = [] } = readSurfaceLibrary();
      entries = surfaces.filter(surface => surface?.id && surface.name && !unpinned.includes(surface.id));
    } catch { /* The library reports unreadable storage when opened. */ }
    for (const root of roots) {
      root.hidden = !entries.length;
      root.replaceChildren(...entries.map(({ id, name }) => {
        const shortcut = button(name, "button", "surfaces");
        shortcut.setAttribute("aria-haspopup", "dialog");
        shortcut.addEventListener("click", () => open(id, shortcut));
        return shortcut;
      }));
    }
  }
  window.addEventListener("surface-library-change", render);
  window.addEventListener("storage", event => {
    if (event.key === surfaceLibraryKey || event.key === null) render();
  });
  render();
}

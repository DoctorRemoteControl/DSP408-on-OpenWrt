import { t } from "./i18n.js";
import { appendButton, button, element, feedback, makeField, option, status } from "./settings-fields.js";
import { createSurfaceEditor } from "./surface-editor.js";
import { compileSurface } from "./surface-layout.js";
import { mountSurfacePlayer } from "./surface-panel.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";

const libraryKey = "dsp408.ui.surfaceLibrary.v1";
const jsonText = surface => JSON.stringify(surface, null, 2) + "\n";

function nextId(prefix, current) {
  const ids = new Set(current.map(({ id }) => id));
  let id;
  do {
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    const suffix = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
    id = `${prefix}-${suffix}`;
  } while (ids.has(id));
  return id;
}

function blankSurface(id, name) {
  return { version: 1, id, name, columns: 2, profile: { version: 1, name, nodes: [], bindings: [] }, widgets: [], scenes: [] };
}

function exampleSurface(id, channel) {
  const surface = blankSurface(id, t("Soundcheck surface"));
  surface.profile.nodes = [{ id: "trim", type: "fader", min: -12, max: 0, step: 0.5, initial: 0 }];
  surface.profile.bindings = [{ source: "trim", deviceId: "@selected", channel, parameter: "gain" }];
  surface.widgets = [
    { id: "trim", type: "fader", label: t("Master trim"), span: 2, control: "trim" },
    { id: "cue", type: "button", label: t("Soundcheck"), scene: "soundcheck" },
    { id: "level", type: "meter", label: t("Output level"), channel },
    { id: "clip", type: "indicator", label: t("Output clip"), source: "clip", channel },
    { id: "gain", type: "value", label: t("Current gain"), channel, parameter: "gain" },
  ];
  surface.scenes = [{ id: "soundcheck", name: t("Soundcheck"), values: { trim: -6 } }];
  return surface;
}

function download(surface) {
  const url = URL.createObjectURL(new Blob([jsonText(surface)], { type: "application/json" }));
  const link = element("a");
  link.href = url;
  link.download = `${surface.id}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function gainLimiterSurface(id, channels) {
  const surface = blankSurface(id, t("Gain and limiter"));
  const gain = channels.find(({ id, parameters }) => id.startsWith("Out") && parameters.includes("gain"))?.id;
  const outputs = channels.filter(({ id, parameters }) => id.startsWith("Out") && parameters.includes("limiter-threshold"))
    .map(({ id }) => id);
  if (!channels.length) outputs.push(...Array.from({ length: 8 }, (_, index) => `Out${index + 1}`));
  const linked = outputs.includes(gain) ? gain : outputs[0];
  const gainChannel = gain ?? "Out1";
  const fader = (id, label) => ({ id, label: t(label), type: "fader", min: -12, max: 0, step: 0.5, initial: 0 });
  const bind = (source, channel, parameter) => ({ source, channel, parameter, deviceId: "@selected" });
  surface.profile.nodes = [fader("linked-trim", "Gain and limiter")];
  surface.profile.bindings = [bind("linked-trim", gainChannel, "gain")];
  surface.widgets = [
    { id: "linked-trim", type: "fader", label: t(linked ? "Gain and limiter" : "Master trim"), control: "linked-trim" },
    { id: "level", type: "meter", label: t("Output level"), channel: gainChannel },
    { id: "gain", type: "value", label: t("Current gain"), channel: gainChannel, parameter: "gain" },
  ];
  if (linked) {
    surface.profile.nodes.push(fader("limiter-trim", "All limiters"),
      { id: "sum", type: "add", inputs: ["linked-trim", "limiter-trim"] });
    surface.profile.bindings.push(...outputs.map(channel =>
      bind(channel === linked ? "sum" : "limiter-trim", channel, "limiter-threshold")));
    surface.widgets.splice(1, 0,
      { id: "limiter-trim", type: "fader", label: t("All limiters"), control: "limiter-trim" });
    surface.widgets.push({ id: "limiter", type: "value", label: t("Limiter threshold"),
      channel: linked, parameter: "limiter-threshold" });
  }
  return surface;
}

function sampleReading(widget) {
  const value = widget.type === "indicator" ? widget.source === "online" :
    widget.type === "meter" ? -18 : widget.parameter === "limiter-threshold" ? -10 : -6;
  return { available: true, value };
}

export function mountSurfaceLibrary(root, { runtime, display, subscribe, publish, readProfile }) {
  const library = element("section", "surface-library");
  const heading = element("header", "surface-library-header");
  const actions = element("div", "settings-actions");
  heading.append(element("h2", "", t("Control surfaces")), actions);
  appendButton(actions, t("New surface"), () => addPreset(id => blankSurface(id, t("Untitled surface")), true));
  appendButton(actions, t("Load example"), () => addPreset(id => exampleSurface(id,
    runtime.describe().channels?.find(({ id, parameters }) => id.startsWith("Out") && parameters.includes("gain"))?.id ?? "Out1")));
  appendButton(actions, t("Gain and limiter template"), () => addPreset(id =>
    gainLimiterSurface(id, runtime.describe().channels ?? [])));
  const file = element("input");
  file.type = "file";
  file.accept = ".json,application/json";
  file.hidden = true;
  actions.append(file);
  appendButton(actions, t("Import surface JSON"), () => file.click(), "import");
  library.append(heading);
  const result = status(library);
  const empty = element("p", "surface-library-empty", t("No saved surfaces"));
  const cards = element("ul", "surface-library-grid");
  library.append(empty, cards);

  const workspace = element("dialog", "workspace-dialog surface-workspace");
  workspace.dataset.surfaceWorkspace = "";
  const playerRoot = element("div", "surface-workspace-content");
  workspace.append(playerRoot);
  const fullscreen = button(t("Full screen"), "button", "expand");
  const switchTools = element("div", "surface-switch-tools");
  const switcher = makeField({ label: t("Surface"), choices: [] });
  switcher.field.dataset.surfaceLibrarySelect = "";
  switchTools.append(switcher.label);

  const editorWindow = element("dialog", "workspace-dialog surface-editor-window");
  editorWindow.dataset.surfaceEditorWindow = "";
  editorWindow.setAttribute("aria-label", t("UI editor"));
  const editorHeader = element("header");
  const editorTitle = element("h2");
  const closeEdit = appendButton(editorHeader, t("Close UI editor"), () => closeEditor(), "close");
  editorHeader.prepend(editorTitle);
  const editorShell = element("div", "surface-editor-shell");
  editorWindow.append(editorHeader, editorShell);
  const editorResult = status(editorShell);
  const editorMount = element("div");
  editorShell.append(editorMount);
  const fileMenu = element("details", "surface-editor-option surface-editor-files");
  fileMenu.append(element("summary", "", t("Surface JSON")));
  const fileContent = element("div", "surface-editor-content");
  const textarea = element("textarea", "surface-json");
  textarea.setAttribute("aria-label", t("Surface JSON"));
  textarea.rows = 10;
  textarea.spellcheck = false;
  const jsonActions = element("div", "settings-actions");
  appendButton(jsonActions, t("Load JSON"), () => {
    if (!editor?.hasDraft() || window.confirm(t("Discard the unapplied fader profile JSON edits?"))) loadText(textarea.value);
  });
  appendButton(jsonActions, t("Download JSON"), () => download(current.surface));
  const publishButton = publish ? appendButton(jsonActions, t("Publish surface"), publishSurface) : undefined;
  if (publishButton) publishButton.dataset.surfacePublish = "";
  appendButton(jsonActions, t("Delete surface"), deletePreset);
  fileContent.append(textarea, jsonActions);
  fileMenu.append(fileContent);
  editorShell.append(fileMenu);
  library.append(workspace, editorWindow);

  let current;
  let player;
  let editor;
  let closed = false;
  let reference = "";
  let publishing = false;
  let profiles = new Map();
  const pending = new Map();
  const hasDraft = () => textarea.hasAttribute("data-surface-draft");
  const markDraft = () => textarea.toggleAttribute("data-surface-draft", textarea.value !== reference);
  const report = (state, message) => feedback(editorWindow.open ? editorResult : result, state, message);

  function storedProfiles() {
    const stored = JSON.parse(localStorage.getItem(libraryKey) ?? "{}");
    const saved = new Map();
    for (const surface of stored.surfaces ?? []) {
      const checked = compileSurface(surface);
      saved.set(checked.surface.id, checked);
    }
    return { selected: stored.selected, saved };
  }

  function remember({ removeId } = {}) {
    const stored = storedProfiles().saved;
    for (const [id, entry] of pending) stored.set(id, entry);
    if (removeId) stored.delete(removeId);
    const selected = stored.get(current?.surface.id) ?? stored.values().next().value;
    localStorage.setItem(libraryKey, JSON.stringify({ selected: selected?.surface.id,
      surfaces: Array.from(stored.values(), entry => entry.surface) }));
    current = selected;
    profiles = stored;
    pending.clear();
  }

  function render({ resetBindings = false } = {}) {
    empty.hidden = profiles.size > 0;
    cards.hidden = !profiles.size;
    cards.replaceChildren(...Array.from(profiles.values(), entry => {
      const card = element("li", "surface-library-card");
      card.dataset.surfaceId = entry.surface.id;
      const cardActions = element("div", "settings-actions");
      card.append(element("h3", "", entry.surface.name), cardActions);
      const open = appendButton(cardActions, t("Open control window"), () => openWorkspace(entry));
      open.dataset.openSurface = "";
      const edit = appendButton(cardActions, t("Edit"), () => openEditor(entry));
      edit.dataset.editSurface = "";
      return card;
    }));
    switcher.field.replaceChildren(...Array.from(profiles.values(), ({ surface }) => option(surface.id, surface.name)));
    switcher.field.value = current?.surface.id ?? "";
    switchTools.hidden = profiles.size < 2;
    if (!editor) return;
    editorTitle.textContent = t("Edit {0}", current.surface.name);
    reference = jsonText(current.surface);
    if (!hasDraft()) {
      textarea.value = reference;
      textarea.removeAttribute("aria-invalid");
    }
    markDraft();
    editor.update({ resetBindings });
  }

  function select(entry) {
    current = entry;
    switcher.field.value = entry.surface.id;
  }

  function restoreFocus(id, action) {
    (cards.querySelector(`[data-surface-id="${id}"] [data-${action}-surface]`) ?? actions.querySelector("button")).focus();
  }

  function openWorkspace(entry) {
    if (!entry || editorWindow.open) return;
    const wasOpen = workspace.open;
    const focusedSwitcher = document.activeElement === switcher.field;
    player?.destroy();
    select(entry);
    workspace.setAttribute("aria-label", entry.surface.name);
    player = mountSurfacePlayer(playerRoot, { compiled: entry, runtime, display, subscribe, tools: switchTools,
      fullscreenToggle: fullscreen, onClose: closeWorkspace });
    if (!wasOpen) showWorkspaceDialog(workspace, { toggle: fullscreen });
    else if (focusedSwitcher) playerRoot.querySelector("[data-surface-tools-toggle]").focus({ preventScroll: true });
    workspace.scrollTop = 0;
  }

  function closeWorkspace() {
    const id = current?.surface.id;
    player?.destroy();
    player = undefined;
    if (!workspace.open) return;
    workspace.close();
    restoreFocus(id, "open");
  }

  function openEditor(entry) {
    if (!entry || workspace.open) return;
    select(entry);
    feedback(editorResult, "", "");
    textarea.removeAttribute("data-surface-draft");
    fileMenu.open = false;
    editor = createSurfaceEditor(editorMount, { compiled: () => current, accept, readProfile,
      mountPreview: (root, options) => mountSurfacePlayer(root, { ...options, display: sampleReading }) });
    render();
    editorWindow.showModal();
  }

  function closeEditor({ confirmDraft = true } = {}) {
    if (confirmDraft && (hasDraft() || editor?.hasDraft()) &&
        !window.confirm(t("Discard the unapplied surface JSON edits?"))) return;
    const id = current?.surface.id;
    editor?.destroy();
    editor = undefined;
    textarea.value = reference;
    textarea.removeAttribute("aria-invalid");
    markDraft();
    if (!editorWindow.open) return;
    editorWindow.close();
    restoreFocus(id, "edit");
  }

  function accept(surface, sourceError, replaceJson = false) {
    try {
      if (sourceError) throw sourceError;
      const compiled = compileSurface(surface);
      profiles.set(compiled.surface.id, compiled);
      pending.set(compiled.surface.id, compiled);
      current = compiled;
      if (replaceJson) textarea.removeAttribute("data-surface-draft");
      try {
        remember();
        report("success", t("Surface saved in this browser"));
      } catch {
        report("error", t("Could not save this surface in the browser. Download the JSON to keep it."));
      }
      render({ resetBindings: replaceJson });
      return true;
    } catch (error) {
      report("error", error.message);
      return false;
    }
  }

  function addPreset(create, edit = false) {
    const id = nextId("surface", Array.from(profiles.values(), ({ surface }) => surface));
    if (accept(create(id), undefined, true) && edit) openEditor(current);
  }

  function deletePreset() {
    if (!current || publishing || !window.confirm(t("Delete {0} from this browser?", current.surface.name))) return;
    try {
      remember({ removeId: current.surface.id });
    } catch {
      report("error", t("Could not delete the surface from this browser."));
      return;
    }
    closeEditor({ confirmDraft: false });
    render();
    restoreFocus(current?.surface.id, "edit");
    report("success", t("Surface deleted from this browser"));
  }

  function loadText(text) {
    let input;
    try {
      input = JSON.parse(text);
    } catch {
      report("error", t("Invalid JSON"));
      textarea.setAttribute("aria-invalid", "true");
      return;
    }
    if (!accept(input, undefined, true)) textarea.setAttribute("aria-invalid", "true");
  }

  switcher.field.addEventListener("change", () => openWorkspace(profiles.get(switcher.field.value)));
  for (const [dialog, close] of [[workspace, closeWorkspace], [editorWindow, closeEditor]]) {
    dialog.addEventListener("cancel", event => {
      event.preventDefault();
      close();
    });
    dialog.addEventListener("close", () => {
      if (!dialog.open) close({ confirmDraft: false });
    });
  }
  textarea.addEventListener("input", () => {
    markDraft();
    textarea.removeAttribute("aria-invalid");
  });
  file.addEventListener("change", async () => {
    const [selected] = file.files;
    file.value = "";
    if (!selected) return;
    try {
      const text = await selected.text();
      if (!closed && !editorWindow.open && !workspace.open) loadText(text);
    } catch (error) {
      if (!closed) report("error", error.message);
    }
  });

  async function publishSurface() {
    if (!current || publishing) return;
    publishing = true;
    publishButton.disabled = true;
    try {
      await publish(current);
    } catch (error) {
      if (!closed) report("error", error.message);
    } finally {
      publishing = false;
      publishButton.disabled = false;
    }
  }

  try {
    const { selected, saved } = storedProfiles();
    profiles = saved;
    current = profiles.get(selected) ?? profiles.values().next().value;
  } catch {
    report("error", t("Could not load the saved surfaces."));
  }
  root.replaceChildren(library);
  render();
  return {
    sync() { player?.sync(); },
    destroy() {
      closed = true;
      player?.destroy();
      player = undefined;
      editor?.destroy();
      editor = undefined;
      if (workspace.open) workspace.close();
      if (editorWindow.open) editorWindow.close();
      library.remove();
    },
  };
}

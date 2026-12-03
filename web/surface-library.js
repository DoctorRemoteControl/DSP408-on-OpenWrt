import { t } from "./i18n.js";
import { PARAMETERS } from "./mapping-parameters.js";
import { appendButton, button, element, feedback, makeField, option, status } from "./settings-fields.js";
import { createSurfaceEditor } from "./surface-editor.js";
import { compileSurface } from "./surface-layout.js";
import { mountSurfacePlayer } from "./surface-panel.js";
import { readSurfaceLibrary, surfaceLibraryKey } from "./surface-shortcuts.js";
import { showWorkspaceDialog } from "./workspace-fullscreen.js";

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
  if (widget.type === "indicator") return { available: true, value: widget.source === "online" };
  if (widget.type === "meter") return { available: true, value: -18 };
  const definition = PARAMETERS[widget.parameter];
  const sample = definition.unit === "Hz" ? 1000 : definition.unit === "dB" ? -6 : definition.min;
  return { available: true, value: Math.max(definition.min, Math.min(definition.max, sample)) };
}

export function mountSurfaceLibrary(root, { runtime, display, subscribe, publish, getSurfacePublisher, readProfile }) {
  const library = element("section", "surface-library");
  const heading = element("header", "surface-library-header");
  const actions = element("div", "settings-actions");
  heading.append(element("h2", "", t("Control surfaces")), actions);
  appendButton(actions, t("New surface"), () => openEditor(compileSurface(
    blankSurface(newSurfaceId(profiles), t("Untitled surface"))), { isNew: true }));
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
  const editorActions = element("div", "settings-actions surface-editor-toolbar");
  const save = appendButton(editorActions, t("Save surface"), saveDraft, "save");
  save.dataset.surfaceSave = "";
  const share = appendButton(editorActions, t("Share"), publishSurface, "account");
  share.dataset.surfacePublish = "";
  share.hidden = true;
  const closeEditorButton = appendButton(editorActions, t("Close UI editor"), () => closeEditor(), "close");
  closeEditorButton.classList.add("icon-only");
  closeEditorButton.title = closeEditorButton.textContent;
  closeEditorButton.setAttribute("aria-label", closeEditorButton.title);
  editorHeader.append(editorTitle, editorActions);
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
    if (!editor?.hasDraft() || window.confirm(t("Discard the unapplied fader profile JSON edits?"))) loadDraftJson();
  });
  appendButton(jsonActions, t("Download JSON"), () => download(draft.surface));
  fileContent.append(textarea, jsonActions);
  fileMenu.append(fileContent);
  editorShell.append(fileMenu);
  library.append(workspace, editorWindow);

  let current;
  let unpinned = [];
  let returnFromShortcut;
  let draft;
  let draftOrigin;
  let draftReference = "";
  let player;
  let editor;
  let closed = false;
  let reference = "";
  let publisher;
  let profiles = new Map();
  const hasDraft = () => textarea.hasAttribute("data-surface-draft");
  const markDraft = () => textarea.toggleAttribute("data-surface-draft", textarea.value !== reference);
  const editorDirty = () => Boolean(draft && reference !== draftReference);
  const hasUnappliedJson = () => hasDraft() || editor?.hasDraft();
  const report = (state, message) => feedback(editorWindow.open ? editorResult : result, state, message);

  function storedProfiles() {
    const stored = readSurfaceLibrary();
    const saved = new Map();
    for (const surface of stored.surfaces ?? []) {
      const checked = compileSurface(surface);
      saved.set(checked.surface.id, checked);
    }
    return { selected: stored.selected, saved, unpinned: stored.unpinned ?? [] };
  }

  function remember(stored, selectedId = current?.surface.id, excluded = readSurfaceLibrary().unpinned ?? []) {
    const selected = stored.get(selectedId) ?? stored.values().next().value;
    const hiddenIds = excluded.filter(id => stored.has(id));
    localStorage.setItem(surfaceLibraryKey, JSON.stringify({ selected: selected?.surface.id, unpinned: hiddenIds,
      surfaces: Array.from(stored.values(), entry => entry.surface) }));
    current = selected;
    unpinned = hiddenIds;
    profiles = stored;
    window.dispatchEvent(new Event("surface-library-change"));
    renderLibrary();
  }

  function newSurfaceId(stored) {
    return nextId("surface", Array.from(stored.values(), entry => entry.surface));
  }

  function renderLibrary() {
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
      const menu = element("details", "surface-library-menu");
      const summary = element("summary", "surface-library-menu-toggle", "⋯");
      const manageLabel = t("Manage {0}", entry.surface.name);
      summary.title = manageLabel;
      summary.setAttribute("role", "button");
      summary.setAttribute("aria-label", manageLabel);
      const menuActions = element("div", "surface-library-menu-actions");
      const pinned = !unpinned.includes(entry.surface.id);
      appendButton(menuActions, pinned ? t("Unpin surface") : t("Pin surface"), () => {
        try {
          const { saved, unpinned: excluded } = storedProfiles();
          const ids = new Set(excluded);
          if (pinned) ids.add(entry.surface.id);
          else ids.delete(entry.surface.id);
          remember(saved, current?.surface.id, [...ids]);
          cards.querySelector(`[data-surface-id="${entry.surface.id}"] summary`)?.focus();
        } catch { report("error", t("Could not save the surface in this browser.")); }
      });
      appendButton(menuActions, t("Duplicate surface"), () => duplicatePreset(entry), "duplicate");
      appendButton(menuActions, t("Export JSON"), () => download(entry.surface), "export");
      appendButton(menuActions, t("Delete surface"), () => deletePreset(entry), "trash");
      menu.append(summary, menuActions);
      cardActions.append(menu);
      return card;
    }));
    switcher.field.replaceChildren(...Array.from(profiles.values(), ({ surface }) => option(surface.id, surface.name)));
    switcher.field.value = current?.surface.id ?? "";
    switchTools.hidden = profiles.size < 2;
  }

  function renderEditor({ resetBindings = false } = {}) {
    editorTitle.textContent = t("Edit {0}", draft.surface.name);
    reference = jsonText(draft.surface);
    if (!hasDraft()) {
      textarea.value = reference;
      textarea.removeAttribute("aria-invalid");
    }
    markDraft();
    editor.update({ resetBindings });
    editorWindow.toggleAttribute("data-surface-draft", editorDirty());
  }

  function select(entry) {
    current = entry;
    switcher.field.value = entry.surface.id;
  }

  function restoreFocus(id, action) {
    (cards.querySelector(`[data-surface-id="${id}"] [data-${action}-surface]`) ?? actions.querySelector("button")).focus();
  }

  function openWorkspace(entry, fullscreenOnOpen = false) {
    if (!entry || editorWindow.open) return;
    const wasOpen = workspace.open;
    const focusedSwitcher = document.activeElement === switcher.field;
    player?.destroy();
    select(entry);
    workspace.setAttribute("aria-label", entry.surface.name);
    player = mountSurfacePlayer(playerRoot, { compiled: entry, runtime, display, subscribe, tools: switchTools,
      fullscreenToggle: fullscreen, onClose: closeWorkspace });
    if (!wasOpen) showWorkspaceDialog(workspace, { toggle: fullscreen, fullscreen: fullscreenOnOpen });
    else if (focusedSwitcher) playerRoot.querySelector("[data-surface-tools-toggle]").focus({ preventScroll: true });
    workspace.scrollTop = 0;
  }

  function closeWorkspace() {
    const id = current?.surface.id;
    player?.destroy();
    player = undefined;
    if (!workspace.open) return;
    workspace.close();
    if (returnFromShortcut) {
      const restore = returnFromShortcut;
      returnFromShortcut = undefined;
      restore();
    } else restoreFocus(id, "open");
  }

  function openEditor(entry, { isNew = false } = {}) {
    if (!entry || workspace.open || editorWindow.open) return;
    draft = entry;
    draftOrigin = isNew ? undefined : entry;
    draftReference = jsonText(entry.surface);
    feedback(editorResult, "", "");
    textarea.removeAttribute("data-surface-draft");
    fileMenu.open = false;
    editor = createSurfaceEditor(editorMount, { compiled: () => draft, accept, readProfile,
      getEnvironment: () => runtime.describe(),
      mountPreview: (root, options) => mountSurfacePlayer(root, { ...options, display: sampleReading }) });
    renderEditor();
    editorWindow.showModal();
    save.disabled = share.disabled = false;
    publisher = publish;
    share.hidden = !publisher;
    if (getSurfacePublisher) void loadPublisher(editor);
  }

  async function loadPublisher(openedEditor) {
    try {
      const action = await getSurfacePublisher();
      if (editor !== openedEditor) return;
      publisher = action;
      share.hidden = typeof publisher !== "function";
    } catch (error) {
      if (editor === openedEditor) report("error", error.message);
    }
  }

  function closeEditor({ confirmDraft = true } = {}) {
    if (confirmDraft && (editorDirty() || hasUnappliedJson() || editor?.hasPendingFields()) &&
        !window.confirm(t("Discard unsaved surface changes?"))) return;
    const id = draft?.surface.id;
    editor?.destroy();
    editor = undefined;
    draft = undefined;
    draftOrigin = undefined;
    draftReference = reference = "";
    textarea.value = reference;
    textarea.removeAttribute("aria-invalid");
    markDraft();
    editorWindow.removeAttribute("data-surface-draft");
    if (!editorWindow.open) return;
    editorWindow.close();
    restoreFocus(id, "edit");
  }

  function accept(surface, sourceError, replaceJson = false) {
    try {
      if (sourceError) throw sourceError;
      const compiled = compileSurface(surface);
      // Editing imported JSON updates this draft only, even when the file has a different ID.
      compiled.surface.id = draft.surface.id;
      draft = compiled;
      if (replaceJson) textarea.removeAttribute("data-surface-draft");
      report("", "");
      renderEditor({ resetBindings: replaceJson });
      return true;
    } catch (error) {
      report("error", error.message);
      return false;
    }
  }

  function saveDraft() {
    if (!draft || save.disabled) return;
    if (hasUnappliedJson()) {
      report("error", t("Apply the JSON changes before saving."));
      return;
    }
    if (!editor.validate()) {
      report("error", t("Check the highlighted fields before saving."));
      return;
    }
    try {
      const stored = storedProfiles().saved;
      const id = draft.surface.id;
      const latest = stored.get(id);
      if (latest ? !draftOrigin || jsonText(latest.surface) !== jsonText(draftOrigin.surface) : draftOrigin) {
        report("error", t("This surface changed in another tab. Export your draft before closing the editor."));
        return;
      }
      stored.set(id, draft);
      remember(stored, id);
      draftOrigin = draft;
      draftReference = reference;
      editorWindow.removeAttribute("data-surface-draft");
      report("success", t("Surface saved in this browser"));
      return draftOrigin;
    } catch {
      report("error", t("Could not save this surface in the browser. Download the JSON to keep it."));
    }
  }

  function addPreset(create) {
    try {
      const stored = storedProfiles().saved;
      const id = newSurfaceId(stored);
      stored.set(id, compileSurface(create(id)));
      remember(stored, id);
      restoreFocus(id, "open");
      report("success", t("Surface saved in this browser"));
    } catch {
      report("error", t("Could not save the surface in this browser."));
    }
  }

  function duplicatePreset({ surface }) {
    const name = Array.from(t("Copy of {0}", surface.name)).slice(0, 128).join("");
    addPreset(id => ({ ...surface, id, name }));
  }

  function deletePreset({ surface }) {
    if (!window.confirm(t("Delete {0} from this browser?", surface.name))) return;
    try {
      const stored = storedProfiles().saved;
      const latest = stored.get(surface.id);
      if (latest && jsonText(latest.surface) !== jsonText(surface)) {
        report("error", t("This surface changed in another tab. Reopen the library and try again."));
        return;
      }
      stored.delete(surface.id);
      remember(stored);
      restoreFocus(current?.surface.id, "open");
      report("success", t("Surface deleted from this browser"));
    } catch {
      report("error", t("Could not delete the surface from this browser."));
    }
  }

  function loadDraftJson() {
    let input;
    try {
      input = JSON.parse(textarea.value);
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
      if (!closed && !editorWindow.open && !workspace.open) importSurface(text);
    } catch (error) {
      if (!closed) report("error", error.message);
    }
  });

  function importSurface(text) {
    let input;
    try { input = JSON.parse(text); }
    catch { report("error", t("Invalid JSON")); return; }
    const entry = compileSurface(input);
    const id = entry.surface.id;
    let stored = storedProfiles().saved;
    const existing = stored.get(id);
    if (existing && jsonText(existing.surface) !== jsonText(entry.surface)) {
      if (!window.confirm(t("Replace {0} with imported JSON?", existing.surface.name))) return;
      stored = storedProfiles().saved;
      const latest = stored.get(id);
      if (!latest || jsonText(latest.surface) !== jsonText(existing.surface)) {
        report("error", t("This surface changed in another tab. Reopen the library and try again."));
        return;
      }
    }
    stored.set(id, entry);
    remember(stored, id);
    restoreFocus(id, "open");
    report("success", t("Surface saved in this browser"));
  }

  async function publishSurface() {
    if (!editor || !publisher || share.disabled) return;
    const pending = editor.unappliedAction();
    if (pending) {
      report("error", t("Apply the pending edits with “{0}” before sharing.", pending.textContent));
      pending.focus();
      return;
    }
    const saved = saveDraft();
    if (!saved) return;
    const openedEditor = editor;
    save.disabled = share.disabled = true;
    try {
      const shared = await publisher(saved);
      if (editor === openedEditor && shared !== false) report("success", t("Surface shared"));
    } catch (error) {
      if (editor === openedEditor && error.name !== "AbortError") report("error", error.message);
    } finally {
      if (editor === openedEditor) save.disabled = share.disabled = false;
    }
  }

  function loadLibrary() {
    try {
      const stored = storedProfiles();
      profiles = stored.saved;
      unpinned = stored.unpinned;
      if (!workspace.open) current = profiles.get(current?.surface.id ?? stored.selected) ?? profiles.values().next().value;
      renderLibrary();
    } catch {
      report("error", t("Could not load the saved surfaces."));
    }
  }
  function onStorage(event) {
    if (event.key === surfaceLibraryKey || event.key === null) loadLibrary();
  }
  window.addEventListener("storage", onStorage);
  root.replaceChildren(library);
  loadLibrary();
  return {
    openShortcut(id, onClose) {
      const entry = profiles.get(id);
      if (!entry || editorWindow.open) return false;
      returnFromShortcut = onClose;
      openWorkspace(entry, true);
      return true;
    },
    sync() { player?.sync(); },
    destroy() {
      closed = true;
      window.removeEventListener("storage", onStorage);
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

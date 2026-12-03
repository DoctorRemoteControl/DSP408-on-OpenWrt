import { t } from "./i18n.js";
import { appendButton, button, element, makeField, numberField, option, trackUnappliedFields } from "./settings-fields.js";
import { createMappingEditor } from "./settings-faders.js";
import { compileSurface, surfaceIconLabels } from "./surface-layout.js";
import { createTargetFields, defaultSurfaceFaderRange, disconnectSurfaceTarget, mountSurfaceTargets, targetChannels } from "./surface-targets.js";

const widgetLabels = { fader: "Fader", button: "Button", meter: "Meter", indicator: "Indicator", value: "Value" };
const addLabels = { fader: "Add fader", button: "Add button", meter: "Add meter", indicator: "Add indicator", value: "Add value" };
const paletteIcons = { fader: "channel", button: "button", meter: "meters", indicator: "indicator", value: "value" };
const channels = ["InA", "InB", "InC", "InD", "Out1", "Out2", "Out3", "Out4", "Out5", "Out6", "Out7", "Out8"];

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

function textField(label) {
  return makeField({ label: t(label), type: "text", maxLength: 128 });
}

function choiceField(label, choices) {
  return makeField({ label: t(label), choices });
}

function setChoices(field, choices) {
  field.replaceChildren(...choices.map(([value, name]) => option(value, name)));
}

function details(parent, caption) {
  const section = element("details", "surface-editor-option");
  const content = element("div", "surface-editor-content");
  section.append(element("summary", "", t(caption)), content);
  parent.append(section);
  return content;
}

function makeForm(parent, caption) {
  const form = element("form", "surface-editor-fields");
  form.setAttribute("aria-label", t(caption));
  parent.append(form);
  return form;
}

function submitForm(form, save, submit) {
  form.addEventListener("submit", event => {
    event.preventDefault();
    save();
  });
  form.append(submit);
}

function previewStructure({ surface }) {
  const { nodes, bindings } = surface.profile;
  return JSON.stringify([nodes.map(({ label, ...node }) => node), bindings, surface.scenes,
    surface.widgets.map(({ label, span, icon, ...widget }) => widget)]);
}

export function createSurfaceEditor(parent, { compiled, accept, readProfile, mountPreview, getEnvironment = () => ({ channels: [] }) }) {
  const section = element("section", "surface-editor");
  const layout = element("div", "surface-editor-layout");
  const previewArea = element("section", "surface-editor-preview");
  const previewRoot = element("div");
  previewRoot.dataset.surfacePreview = "";
  const palette = element("div", "settings-actions surface-editor-palette");
  for (const [type, label] of Object.entries(addLabels)) {
    appendButton(palette, `+ ${t(widgetLabels[type])}`, () => addWidget(type), paletteIcons[type]).setAttribute("aria-label", t(label));
  }
  previewArea.append(palette, element("h3", "", t("Preview")), previewRoot);
  const inspector = element("section", "surface-editor-inspector");
  const widgetSection = element("section", "surface-editor-section");
  widgetSection.append(element("h3", "", t("Element settings")));
  const options = element("div", "surface-editor-options");
  inspector.append(widgetSection, options);
  layout.append(previewArea, inspector);
  section.append(layout);
  parent.append(section);

  const layoutOptions = details(options, "Surface layout");
  const layoutForm = makeForm(layoutOptions, "Surface layout");
  const name = textField("Surface name");
  const columns = makeField(numberField(t("Columns"), 1, 6, 1));
  name.field.addEventListener("input", () => name.field.setCustomValidity(""));
  layoutForm.append(name.label, columns.label);
  layoutForm.addEventListener("submit", event => {
    event.preventDefault();
    saveLayout();
  });
  layoutForm.addEventListener("change", saveLayout);
  function saveLayout() {
    if (!layoutForm.checkValidity() || !name.field.value.trim()) return false;
    const { surface } = compiled();
    const width = columns.field.valueAsNumber;
    const widgets = surface.widgets.map(widget => ({ ...widget, span: Math.min(widget.span, width) }));
    if (surface.name !== name.field.value.trim() || surface.columns !== width) {
      return accept({ ...surface, name: name.field.value.trim(), columns: width, widgets });
    }
    return true;
  }
  const advanced = details(options, "Advanced");
  const profileActions = element("div", "settings-actions");
  advanced.append(profileActions);
  const mapping = createMappingEditor(advanced, {
    getProfile: () => compiled().surface.profile,
    getEnvironment,
    accept(profile) { return accept({ ...compiled().surface, profile }); },
  });
  const advancedDetails = advanced.parentElement;
  advancedDetails.addEventListener("toggle", () => {
    if (advancedDetails.open && section.isConnected && advanced.hidden) {
      mapping.render();
      advanced.hidden = false;
    }
  });
  const bindings = details(advanced, "Fader profile JSON");
  const profileJson = element("textarea", "surface-json");
  profileJson.rows = 8;
  profileJson.setAttribute("aria-label", t("Fader profile JSON"));
  profileJson.spellcheck = false;
  const bindingActions = element("div", "settings-actions");
  bindings.append(profileJson, bindingActions);
  let profileReference = "";
  let surfaceId;
  const hasDraft = () => profileJson.value !== profileReference;
  const currentProfileText = () => JSON.stringify(compiled().surface.profile, null, 2) + "\n";
  const resetProfile = () => {
    profileReference = currentProfileText();
    profileJson.value = profileReference;
    profileJson.removeAttribute("aria-invalid");
  };
  profileJson.addEventListener("input", () => profileJson.removeAttribute("aria-invalid"));
  appendButton(bindingActions, t("Save bindings"), () => {
    let profile;
    try {
      profile = JSON.parse(profileJson.value);
    } catch {
      accept(undefined, new Error(t("Invalid JSON")));
      profileJson.setAttribute("aria-invalid", "true");
      return;
    }
    if (profileReference !== currentProfileText() &&
        !window.confirm(t("The bindings changed while you were editing JSON. Replace them with your JSON draft?"))) return;
    if (accept({ ...compiled().surface, profile })) resetProfile();
    else profileJson.setAttribute("aria-invalid", "true");
  });
  if (readProfile) {
    appendButton(profileActions, t("Use Fader profile"), () => {
      if (hasDraft() && !window.confirm(t("Discard the unapplied fader profile JSON edits?"))) return;
      try {
        const profile = readProfile();
        if (!profile) throw new Error(t("No saved Fader profile is available."));
        if (accept({ ...compiled().surface, profile })) resetProfile();
      } catch (error) {
        accept(undefined, error);
      }
    });
  }

  let preview;
  let previewKey;
  let widgetId;
  const selectedWidget = () => compiled()?.widgets.find(widget => widget.id === widgetId);
  function drawPreview(current) {
    const key = previewStructure(current);
    if (preview?.updatePresentation && key === previewKey) {
      preview.updatePresentation(current);
      preview.selectWidget(widgetId);
      return;
    }
    preview?.destroy();
    previewKey = key;
    preview = mountPreview(previewRoot, {
      compiled: current,
      selectedWidget: widgetId,
      onSelectWidget(id) {
        const selected = compiled().widgets.find(widget => widget.id === id);
        if (!selected) return;
        selectWidget(selected);
        widgetName.field.focus();
      },
    });
  }
  function selectWidget(widget) {
    showWidget(widget);
    targets.update();
    if (preview?.selectWidget) preview.selectWidget(widgetId);
    else drawPreview(compiled());
  }

  const widgetForm = makeForm(widgetSection, "Element settings");
  const widgetKind = choiceField("Element type", Object.entries(widgetLabels).map(([id, label]) => [id, t(label)]));
  const widgetName = textField("Element label");
  widgetName.field.addEventListener("input", () => widgetName.field.setCustomValidity(""));
  const span = makeField(numberField(t("Column span"), 1, 6, 1));
  const icon = choiceField("Tile icon", [["none", t("No icon")],
    ...Object.entries(surfaceIconLabels).map(([id, label]) => [id, t(label)])]);
  const control = choiceField("Virtual control", []);
  const buttonAction = choiceField("Button action", [["toggle", t("Toggle")], ["scene", t("Recall scene")]]);
  const sceneChoice = choiceField("Scene", []);
  const source = choiceField("Indicator source", [["online", t("Online")], ["clip", t("Clip")]]);
  const channel = choiceField("Channel", channels);
  widgetForm.append(...[widgetName, span, widgetKind, icon, buttonAction, sceneChoice, source, channel]
    .map(({ label }) => label));
  const valueFields = element("fieldset", "surface-editor-fields");
  const valueTarget = createTargetFields(valueFields, { display: true });
  widgetForm.append(valueFields);
  function displayChannels() {
    const environment = getEnvironment();
    const available = targetChannels({ ...environment, channels: environment.displayChannels ?? environment.channels },
      compiled().requiredDevice);
    return { available, inputIds: environment.inputIds };
  }
  function updateValueFields(preferred, retain) {
    const { available, inputIds } = displayChannels();
    valueTarget.update(available, preferred, { inputIds, retain });
  }
  const controlOptions = details(advanced, "Virtual control");
  controlOptions.append(control.label);
  const targets = mountSurfaceTargets(widgetSection, { compiled, getWidget: selectedWidget, accept, getEnvironment });

  const rangeSection = details(widgetSection, "Fader range");
  const rangeForm = makeForm(rangeSection, "Fader range");
  const rangeFields = Object.fromEntries([["min", "Control minimum"], ["max", "Control maximum"],
    ["step", "Control step"], ["initial", "Initial value"]].map(([key, title]) =>
    [key, makeField(numberField(t(title)))]));
  rangeForm.append(...Object.values(rangeFields).map(field => field.label));
  const applyRange = button(t("Apply range"), "submit");
  const rangeEdits = trackUnappliedFields(applyRange);
  let rangeControl;
  let previousRange;
  function showRange(widget) {
    const node = compiled().mapping.controls.find(item => item.id === widget?.control);
    rangeSection.parentElement.hidden = node?.type !== "fader";
    if (rangeSection.parentElement.hidden) { rangeControl = undefined; return; }
    const next = Object.keys(rangeFields).map(key => node[key]);
    if (rangeControl === node.id && JSON.stringify(next) === previousRange) return;
    rangeControl = node.id;
    previousRange = JSON.stringify(next);
    for (const [key, field] of Object.entries(rangeFields)) field.field.value = node[key];
    rangeEdits.reset();
  }
  function saveRange() {
    if (!rangeForm.reportValidity()) return false;
    const { surface } = compiled();
    const values = Object.fromEntries(Object.entries(rangeFields).map(([key, field]) => [key, field.field.valueAsNumber]));
    const nodes = surface.profile.nodes.map(node => node.id === rangeControl ? { ...node, ...values } : node);
    if (!accept({ ...surface, profile: { ...surface.profile, nodes } })) return false;
    rangeEdits.reset();
    return true;
  }
  submitForm(rangeForm, saveRange, applyRange);

  function updateWidgetFields(existing) {
    const type = widgetKind.field.value;
    const action = buttonAction.field.value;
    const wantsScene = type === "button" && action === "scene";
    const needsControl = type === "fader" || type === "button" && !wantsScene;
    const needsChannel = type === "meter" || type === "indicator" && source.field.value === "clip";
    const chosenControl = existing?.control ?? control.field.value;
    const chosenScene = existing?.scene ?? sceneChoice.field.value;
    const availableControls = compiled().mapping.controls.filter(item => item.type === (type === "fader" ? "fader" : "switch"));
    setChoices(control.field, availableControls.map(item => [item.id, item.label ?? item.id]));
    control.field.required = availableControls.length > 0;
    setChoices(sceneChoice.field, compiled().scenes.map(scene => [scene.id, scene.name]));
    if (availableControls.some(({ id }) => id === chosenControl)) control.field.value = chosenControl;
    if (compiled().scenes.some(({ id }) => id === chosenScene)) sceneChoice.field.value = chosenScene;
    valueFields.hidden = type !== "value";
    valueFields.disabled = valueFields.hidden;
    if (type === "value" && (existing || !valueTarget.read().parameter)) {
      updateValueFields(existing?.parameter ? existing : { channel: existing?.channel ?? "Out1", parameter: "gain" },
        existing?.type === "value" ? existing : undefined);
    }
    controlOptions.parentElement.hidden = !needsControl;
    for (const [field, needed] of [[control, needsControl], [buttonAction, type === "button"], [sceneChoice, wantsScene],
      [source, type === "indicator"], [channel, needsChannel]]) {
      field.label.hidden = !needed;
      field.field.disabled = !needed;
    }
    widgetHint.textContent = wantsScene && !compiled().scenes.length ? t("Add a scene before creating a recall button.") : "";
  }

  function controlFor(profile, widget) {
    const type = widget.type === "fader" ? "fader" : "switch";
    const id = nextId("control", profile.nodes);
    const node = type === "fader" ? { id, type, label: widget.label, ...defaultSurfaceFaderRange } :
      { id, type, label: widget.label, initial: false };
    widget.control = id;
    return { ...profile, nodes: [...profile.nodes, node] };
  }

  function addWidget(type) {
    const { surface } = compiled();
    const id = nextId("element", surface.widgets);
    const widget = { id, type, label: t(widgetLabels[type]), span: 1 };
    let { profile } = surface;
    if (type === "fader" || type === "button") profile = controlFor(profile, widget);
    if (type === "meter" || type === "value") widget.channel = "Out1";
    if (type === "value") {
      updateValueFields({ channel: "Out1", parameter: "gain" });
      if (!valueTarget.read().parameter) return accept(undefined, new Error(t("No readable DSP parameters.")));
      Object.assign(widget, valueTarget.read());
    }
    if (type === "indicator") widget.source = "online";
    const previous = widgetId;
    widgetId = id;
    if (accept({ ...surface, profile, widgets: [...surface.widgets, widget] })) {
      widgetName.field.focus();
      widgetName.field.select();
    } else widgetId = previous;
  }

  function saveWidget() {
    const { surface } = compiled();
    const existing = selectedWidget();
    if (!existing) return true;
    if (!widgetForm.checkValidity()) return false;
    const type = widgetKind.field.value;
    const widget = { id: existing.id, type, label: widgetName.field.value.trim(),
      span: span.field.valueAsNumber };
    if (icon.field.value !== "none") widget.icon = icon.field.value;
    if (!widget.label || (!sceneChoice.field.disabled && !sceneChoice.field.value)) return false;
    let { profile } = surface;
    if (!control.field.disabled) {
      if (type === existing.type && existing.control && control.field.value) widget.control = control.field.value;
      else profile = controlFor(profile, widget);
    }
    if (!sceneChoice.field.disabled) widget.scene = sceneChoice.field.value;
    if (!source.field.disabled) widget.source = source.field.value;
    if (!channel.field.disabled) widget.channel = channel.field.value;
    if (type === "value") {
      const reading = valueTarget.read();
      if (reading.parameter) Object.assign(widget, reading);
      else if (existing.type === "value") {
        for (const field of ["channel", "parameter", "band", "input"]) {
          if (Object.hasOwn(existing, field)) widget[field] = existing[field];
        }
      } else return false;
    }
    if (existing.limits && (type === "fader" || type === "button")) widget.limits = existing.limits;
    if (JSON.stringify(existing) === JSON.stringify(widget)) return true;
    if (widget.control && widget.control === existing.control && widget.label !== existing.label &&
        !surface.widgets.some(item => item.id !== widget.id && item.control === widget.control)) {
      profile = { ...profile, nodes: profile.nodes.map(node => node.id === widget.control && node.label === existing.label ?
        { ...node, label: widget.label } : node) };
    }
    const widgets = surface.widgets.map(item => item.id === widgetId ? widget : item);
    return accept({ ...surface, profile, widgets });
  }

  widgetForm.addEventListener("submit", event => {
    event.preventDefault();
    saveWidget();
  });
  const widgetHint = element("p", "surface-device surface-editor-hint");
  widgetForm.append(widgetHint);
  widgetForm.addEventListener("change", () => {
    updateWidgetFields();
    saveWidget();
  });
  control.field.addEventListener("change", saveWidget);
  const widgetActions = element("div", "settings-actions surface-editor-selection-actions");
  const earlier = appendButton(widgetActions, "↑", () => moveWidget(-1));
  const later = appendButton(widgetActions, "↓", () => moveWidget(1));
  const removeWidget = appendButton(widgetActions, t("Remove"), () => {
    const current = compiled();
    const widget = selectedWidget();
    const widgets = current.widgets.filter(item => item !== widget);
    let updated = current;
    if (/^control-[0-9a-f]{16}$/.test(widget.control ?? "") &&
        !widgets.some(item => item.control === widget.control) &&
        !current.scenes.some(scene => Object.hasOwn(scene.values, widget.control))) {
      for (const binding of current.surface.profile.bindings) {
        const detached = disconnectSurfaceTarget(updated, widget.control, binding);
        if (detached) updated = compileSurface(detached);
      }
    }
    if (accept({ ...updated.surface, widgets })) palette.querySelector("button").focus();
  }, "trash");
  widgetSection.append(widgetActions);

  function moveWidget(direction) {
    const { surface } = compiled();
    const widgets = [...surface.widgets];
    const from = widgets.findIndex(item => item.id === widgetId);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= widgets.length) return;
    [widgets[from], widgets[to]] = [widgets[to], widgets[from]];
    if (!accept({ ...surface, widgets })) return;
    if (direction < 0 && earlier.disabled) later.focus();
    if (direction > 0 && later.disabled) earlier.focus();
  }

  function showWidget(existing) {
    widgetId = existing?.id;
    widgetSection.hidden = !existing;
    showRange(existing);
    if (!existing) return;
    widgetKind.field.value = existing?.type ?? "fader";
    widgetName.field.value = existing?.label ?? "";
    widgetName.field.setCustomValidity("");
    span.field.max = compiled().surface.columns;
    span.field.value = existing?.span ?? 1;
    icon.field.value = existing.icon ?? "none";
    buttonAction.field.value = existing?.scene ? "scene" : "toggle";
    source.field.value = existing?.source ?? "online";
    channel.field.value = existing?.channel ?? "Out1";
    if (existing) {
      const { widgets } = compiled();
      const index = widgets.findIndex(widget => widget.id === existing.id);
      earlier.disabled = index === 0;
      later.disabled = index === widgets.length - 1;
      earlier.title = t("Move {0} earlier", existing.label);
      later.title = t("Move {0} later", existing.label);
      earlier.setAttribute("aria-label", earlier.title);
      later.setAttribute("aria-label", later.title);
      removeWidget.setAttribute("aria-label", t("Remove {0}", existing.label));
    }
    updateWidgetFields(existing);
  }

  const sceneSection = details(options, "Scenes");
  const sceneList = element("ul", "surface-editor-list");
  sceneSection.append(sceneList);
  const sceneForm = makeForm(sceneSection, "Scene settings");
  const sceneName = textField("Scene name");
  const sceneFields = element("div", "surface-scene-fields");
  sceneForm.append(sceneName.label, sceneFields);
  const sceneSave = button(t("Add scene"), "submit");
  const sceneEdits = trackUnappliedFields(sceneSave);
  let sceneId;
  let sceneValues = [];
  submitForm(sceneForm, () => {
    const { surface } = compiled();
    const values = Object.fromEntries(sceneValues.filter(({ include }) => include.checked)
      .map(({ id, field }) => [id, field.type === "checkbox" ? field.checked : field.valueAsNumber]));
    const scene = { id: sceneId ?? nextId("scene", surface.scenes), name: sceneName.field.value, values };
    const scenes = sceneId ? surface.scenes.map(item => item.id === sceneId ? scene : item) : [...surface.scenes, scene];
    if (accept({ ...surface, scenes })) sceneName.field.focus();
  }, sceneSave);
  const sceneCancel = appendButton(sceneForm, t("Cancel edit"), () => showScene());

  function showScene(existing) {
    sceneId = existing?.id;
    sceneName.field.value = existing?.name ?? "";
    sceneSave.textContent = t(existing ? "Save scene" : "Add scene");
    sceneCancel.hidden = !existing;
    sceneValues = [];
    sceneFields.replaceChildren();
    for (const node of compiled().mapping.controls) {
      const title = node.label ?? node.id;
      const included = makeField({ label: t("Include {0}", title), type: "checkbox", required: false });
      const position = makeField(node.type === "switch" ? {
        label: t("{0} on", title), type: "checkbox", required: false,
      } : numberField(t("{0} position", title), node.min, node.max));
      included.field.checked = !existing || Object.hasOwn(existing.values, node.id);
      const value = existing?.values[node.id] ?? node.initial;
      if (node.type === "switch") position.field.checked = value;
      else position.field.value = value;
      position.field.disabled = !included.field.checked;
      included.field.addEventListener("change", () => { position.field.disabled = !included.field.checked; });
      const group = element("div", "surface-scene-field");
      group.append(included.label, position.label);
      sceneFields.append(group);
      sceneValues.push({ id: node.id, include: included.field, field: position.field });
    }
    sceneEdits.reset();
    sceneSave.disabled = !sceneValues.length;
    if (!sceneValues.length) sceneFields.append(element("p", "surface-device", t("Add virtual controls to build a scene.")));
  }

  function drawScenes() {
    const { surface } = compiled();
    sceneList.replaceChildren(...surface.scenes.map(scene => {
      const row = element("li");
      const actions = element("div", "settings-actions");
      const edit = appendButton(actions, t("Edit"), () => { showScene(scene); sceneName.field.focus(); });
      edit.setAttribute("aria-label", t("Edit {0}", scene.name));
      const remove = appendButton(actions, t("Remove"), () => {
        if (surface.widgets.some(widget => widget.scene === scene.id)) {
          accept(undefined, new Error(t("Remove the scene’s buttons before deleting it.")));
          return;
        }
        accept({ ...surface, scenes: surface.scenes.filter(candidate => candidate.id !== scene.id) });
      });
      remove.setAttribute("aria-label", t("Remove {0}", scene.name));
      row.append(element("span", "", scene.name), actions);
      return row;
    }));
  }

  return {
    update({ resetBindings = false } = {}) {
      const current = compiled();
      section.hidden = !current;
      if (!current) {
        surfaceId = undefined;
        preview?.destroy();
        preview = undefined;
        return;
      }
      if (surfaceId !== current.surface.id) {
        surfaceId = current.surface.id;
        widgetId = undefined;
        layoutOptions.parentElement.open = !current.surface.widgets.length;
        resetProfile();
      } else if (resetBindings || !hasDraft()) resetProfile();
      name.field.value = current.surface.name;
      name.field.setCustomValidity("");
      columns.field.value = current.surface.columns;
      showWidget(current.widgets.find(widget => widget.id === widgetId));
      targets.update();
      if (advancedDetails.open) mapping.render();
      advanced.hidden = !advancedDetails.open;
      showScene();
      drawScenes();
      drawPreview(current);
    },
    validate() {
      name.field.setCustomValidity(name.field.value.trim() ? "" : t("Enter a name."));
      if (!layoutForm.checkValidity()) {
        layoutOptions.parentElement.open = true;
        return layoutForm.reportValidity();
      }
      if (widgetSection.hidden) return saveLayout();
      widgetName.field.setCustomValidity(widgetName.field.value.trim() ? "" : t("Enter a name."));
      return widgetForm.reportValidity() && saveWidget() && (!rangeControl || !rangeEdits.pendingAction() || saveRange()) && saveLayout();
    },
    unappliedAction() {
      return targets.pendingAction() ?? (rangeControl && rangeEdits.pendingAction()) ?? mapping.pendingAction() ?? sceneEdits.pendingAction();
    },
    hasPendingFields() {
      const { surface } = compiled();
      const widget = selectedWidget();
      return Boolean(rangeControl && rangeEdits.pendingAction()) || name.field.value.trim() !== surface.name || columns.field.valueAsNumber !== surface.columns ||
        Boolean(widget && (widgetName.field.value.trim() !== widget.label || span.field.valueAsNumber !== widget.span));
    },
    hasDraft,
    destroy() {
      preview?.destroy();
      section.remove();
    },
  };
}

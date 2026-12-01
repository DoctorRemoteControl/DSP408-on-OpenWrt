import { t } from "./i18n.js";
import { appendButton, button, element, makeField, numberField, option } from "./settings-fields.js";

const parameterLabels = { gain: "Gain", "limiter-threshold": "Limiter threshold" };
const widgetLabels = { fader: "Fader", button: "Button", meter: "Meter", indicator: "Indicator", value: "Value" };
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

export function createSurfaceEditor(parent, { compiled, accept, readProfile, mountPreview }) {
  const section = element("section", "surface-editor");
  const layout = element("div", "surface-editor-layout");
  const previewArea = element("section", "surface-editor-preview");
  const previewRoot = element("div");
  previewRoot.dataset.surfacePreview = "";
  previewArea.append(element("h3", "", t("Preview")), previewRoot);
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
  layoutForm.append(name.label, columns.label);
  submitForm(layoutForm, () => {
    const { surface } = compiled();
    const width = columns.field.valueAsNumber;
    const widgets = surface.widgets.map(widget => ({ ...widget, span: Math.min(widget.span, width) }));
    accept({ ...surface, name: name.field.value, columns: width, widgets });
  }, button(t("Save layout"), "submit"));
  const bindings = details(options, "Bindings");
  const profileJson = element("textarea", "surface-json");
  profileJson.rows = 8;
  profileJson.setAttribute("aria-label", t("Fader profile JSON"));
  profileJson.spellcheck = false;
  const bindingActions = element("div", "settings-actions");
  bindings.append(profileJson, bindingActions);
  let profileReference = "";
  let surfaceId;
  const hasDraft = () => profileJson.value !== profileReference;
  const resetProfile = () => {
    profileReference = JSON.stringify(compiled().surface.profile, null, 2) + "\n";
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
    if (accept({ ...compiled().surface, profile })) resetProfile();
    else profileJson.setAttribute("aria-invalid", "true");
  });
  if (readProfile) {
    appendButton(bindingActions, t("Use Fader profile"), () => {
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
  let widgetId;
  function drawPreview(current) {
    preview?.destroy();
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
    if (preview?.selectWidget) preview.selectWidget(widgetId);
    else drawPreview(compiled());
  }

  const widgetForm = makeForm(widgetSection, "Element settings");
  const widgetKind = choiceField("Element type", Object.entries(widgetLabels).map(([id, label]) => [id, t(label)]));
  const widgetName = textField("Element label");
  const span = makeField(numberField(t("Column span"), 1, 6, 1));
  const control = choiceField("Virtual control", []);
  const buttonAction = choiceField("Button action", [["toggle", t("Toggle")], ["scene", t("Recall scene")]]);
  const sceneChoice = choiceField("Scene", []);
  const source = choiceField("Indicator source", [["online", t("Online")], ["clip", t("Clip")]]);
  const channel = choiceField("Channel", channels);
  const parameter = choiceField("Parameter", Object.entries(parameterLabels).map(([id, label]) => [id, t(label)]));
  widgetForm.append(...[widgetKind, widgetName, span, buttonAction, control, sceneChoice, source, channel, parameter]
    .map(({ label }) => label));
  const widgetSave = button(t("Add element"), "submit");

  function updateWidgetFields(existing) {
    const type = widgetKind.field.value;
    const action = buttonAction.field.value;
    const wantsScene = type === "button" && action === "scene";
    const needsControl = type === "fader" || type === "button" && !wantsScene;
    const needsChannel = type === "meter" || type === "value" || type === "indicator" && source.field.value === "clip";
    const chosenControl = existing?.control ?? control.field.value;
    const chosenScene = existing?.scene ?? sceneChoice.field.value;
    const availableControls = compiled().mapping.controls.filter(item => item.type === (type === "fader" ? "fader" : "switch"));
    setChoices(control.field, availableControls.map(item => [item.id, item.label ?? item.id]));
    setChoices(sceneChoice.field, compiled().scenes.map(scene => [scene.id, scene.name]));
    if (availableControls.some(({ id }) => id === chosenControl)) control.field.value = chosenControl;
    if (compiled().scenes.some(({ id }) => id === chosenScene)) sceneChoice.field.value = chosenScene;
    for (const choice of channel.field.options) {
      choice.disabled = type === "value" && parameter.field.value === "limiter-threshold" && choice.value.startsWith("In");
    }
    if (channel.field.selectedOptions[0]?.disabled) channel.field.value = "Out1";
    for (const [field, needed] of [[control, needsControl], [buttonAction, type === "button"], [sceneChoice, wantsScene],
      [source, type === "indicator"], [channel, needsChannel], [parameter, type === "value"]]) {
      field.label.hidden = !needed;
      field.field.disabled = !needed;
    }
    widgetSave.disabled = needsControl && !availableControls.length || wantsScene && !compiled().scenes.length;
    widgetHint.textContent = needsControl && !availableControls.length ?
      t("Add a matching virtual control in Faders or in the profile JSON.") : wantsScene && !compiled().scenes.length ?
        t("Add a scene before creating a recall button.") : "";
  }

  submitForm(widgetForm, () => {
    const { surface } = compiled();
    const existing = surface.widgets.find(({ id }) => id === widgetId);
    const type = widgetKind.field.value;
    const widget = { id: widgetId ?? nextId("element", surface.widgets), type, label: widgetName.field.value,
      span: span.field.valueAsNumber };
    if (!control.field.disabled) widget.control = control.field.value;
    if (!sceneChoice.field.disabled) widget.scene = sceneChoice.field.value;
    if (!source.field.disabled) widget.source = source.field.value;
    if (!channel.field.disabled) widget.channel = channel.field.value;
    if (!parameter.field.disabled) widget.parameter = parameter.field.value;
    if (existing?.limits && (type === "fader" || type === "button")) widget.limits = existing.limits;
    const widgets = existing ? surface.widgets.map(item => item.id === widgetId ? widget : item) : [...surface.widgets, widget];
    if (accept({ ...surface, widgets })) widgetName.field.focus();
  }, widgetSave);
  const widgetCancel = appendButton(widgetForm, t("Cancel edit"), () => {
    selectWidget();
    widgetName.field.focus();
  });
  const widgetHint = element("p", "surface-device surface-editor-hint");
  widgetForm.append(widgetHint);
  for (const field of [widgetKind, buttonAction, source, parameter]) {
    field.field.addEventListener("change", () => updateWidgetFields());
  }
  const widgetActions = element("div", "settings-actions surface-editor-selection-actions");
  const earlier = appendButton(widgetActions, "↑", () => moveWidget(-1));
  const later = appendButton(widgetActions, "↓", () => moveWidget(1));
  const removeWidget = appendButton(widgetActions, t("Remove"), () => {
    const { surface } = compiled();
    if (accept({ ...surface, widgets: surface.widgets.filter(item => item.id !== widgetId) })) {
      widgetName.field.focus();
    }
  });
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
    widgetKind.field.value = existing?.type ?? "fader";
    widgetName.field.value = existing?.label ?? "";
    span.field.max = compiled().surface.columns;
    span.field.value = existing?.span ?? 1;
    buttonAction.field.value = existing?.scene ? "scene" : "toggle";
    source.field.value = existing?.source ?? "online";
    channel.field.value = existing?.channel ?? "Out1";
    parameter.field.value = existing?.parameter ?? "gain";
    widgetSave.textContent = t(existing ? "Save element" : "Add element");
    widgetCancel.hidden = !existing;
    widgetActions.hidden = !existing;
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
        resetProfile();
      } else if (resetBindings || !hasDraft()) resetProfile();
      name.field.value = current.surface.name;
      columns.field.value = current.surface.columns;
      showWidget(current.widgets.find(widget => widget.id === widgetId));
      showScene();
      drawScenes();
      drawPreview(current);
    },
    hasDraft,
    destroy() {
      preview?.destroy();
      section.remove();
    },
  };
}

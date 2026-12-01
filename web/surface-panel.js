import { locale, t } from "./i18n.js";
import { rangeControl } from "./settings-faders.js";
import { appendButton, button, displayDecimal, element, feedback, makeField, numberField, option, status } from "./settings-fields.js";
import { compileSurface } from "./surface-layout.js";

const parameterLabels = { gain: "Gain", "limiter-threshold": "Limiter threshold" };
const resultLabels = { unchanged: "Unchanged", confirmed: "Confirmed", failed: "Failed",
  "not-sent": "Not sent", unverified: "Unverified" };
const widgetLabels = { fader: "Fader", button: "Button", meter: "Meter", indicator: "Indicator", value: "Value" };
const positionFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 8 });
const targetKey = (channel, parameter) => `${channel}/${parameter === "limiter-threshold" ? "limiter" : parameter}`;
const db = number => Number.isFinite(number) ? `${displayDecimal(number)} dB` : "—";

function paintReading(view, widget, reading) {
  const { value, available } = reading ?? {};
  if (widget.type === "indicator") {
    const known = typeof value === "boolean" && available;
    const text = known ? t(widget.source === "online" ? (value ? "Online" : "Offline") :
      (value ? "Clip" : "No clip")) : t("Unavailable");
    const state = !known ? "unknown" : widget.source === "online" ? (value ? "online" : "offline") :
      (value ? "clip" : "clear");
    if (view.output.dataset.state !== state) view.output.dataset.state = state;
    if (view.output.textContent !== text) view.output.textContent = text;
    return;
  }
  const known = available && Number.isFinite(value);
  const text = known ? db(value) : "—";
  if (view.output.textContent !== text) view.output.textContent = text;
  if (view.meter) {
    view.meter.hidden = !known;
    if (known) {
      view.meter.value = Math.max(view.meter.min, Math.min(view.meter.max, value));
      view.meter.setAttribute("aria-valuetext", text);
    }
  }
}

export function mountSurfacePlayer(root, { compiled, runtime, allowedWidgets, display, subscribe }) {
  const { surface, mapping, widgets, scenes, policy, requiredDevice } = compiled;
  const shown = widgets.filter(widget => !allowedWidgets || allowedWidgets.has(widget.id));
  const rules = new Map(shown.map(widget => [widget.id, policy.filter(rule => rule.widget === widget.id)]));
  const allTargets = new Set(Array.from(rules.values()).flat().map(({ channel, operation }) => targetKey(channel, operation)));
  const bindings = mapping.profile.bindings.filter(({ channel, parameter }) => allTargets.has(targetKey(channel, parameter)));
  const neutral = mapping.evaluate();
  const controls = new Map(mapping.controls.map(control => [control.id, control]));
  const sceneMap = new Map(scenes.map(scene => [scene.id, scene]));
  const initial = Object.fromEntries(mapping.controls.map(({ id, initial }) => [id, initial]));
  let positions = { ...initial };
  let phase = "idle";
  let busy = false;
  let generation = 0;
  let destroyed = false;
  let device = runtime.describe();

  const panel = element("section", "surface-panel");
  const header = element("header", "surface-header");
  const headline = element("div", "surface-title");
  const name = element("h2", "", surface.name);
  const deviceLabel = element("p", "surface-device");
  headline.append(name, deviceLabel);
  const actions = element("div", "settings-actions surface-actions");
  const read = appendButton(actions, t("Read DSP values"), capture);
  const enable = appendButton(actions, t("Enable live"), start);
  const disable = appendButton(actions, t("Disable live"), () => {
    reset();
    feedback(result, "", "");
    results.replaceChildren();
  });
  read.dataset.surfaceCapture = "";
  enable.dataset.surfaceEnable = "";
  disable.dataset.surfaceDisable = "";
  header.append(headline, actions);
  panel.append(header);
  const result = status(panel);
  result.dataset.surfaceStatus = "";
  const grid = element("div", "surface-grid");
  grid.style.setProperty("--surface-columns", surface.columns);
  const results = element("ul", "surface-results");
  results.setAttribute("aria-label", t("DSP write results"));
  panel.append(grid, results);

  const renderControls = [];
  const renderReadings = [];
  for (const widget of shown) {
    const card = element("div", "surface-widget");
    card.dataset.surfaceWidget = widget.id;
    card.dataset.type = widget.type;
    card.style.setProperty("--surface-span", widget.span);
    grid.append(card);
    if (widget.type === "button") {
      const scene = sceneMap.get(widget.scene);
      const control = appendButton(card, widget.label, () => change(widget, scene?.values ??
        { [widget.control]: !positions[widget.control] }));
      if (scene) control.dataset.surfaceScene = scene.id;
      renderControls.push(() => {
        control.disabled = busy;
        if (!scene) control.setAttribute("aria-pressed", String(positions[widget.control]));
      });
      continue;
    }

    const label = element("span", "surface-widget-label", widget.label);
    const output = element("span", "surface-widget-value");
    card.append(label, output);
    if (widget.type === "fader") {
      const definition = controls.get(widget.control);
      const showPosition = value => {
        output.textContent = positionFormat.format(value);
        slider.setAttribute("aria-valuetext", output.textContent);
      };
      const slider = rangeControl(definition, showPosition, () =>
        change(widget, { [widget.control]: slider.valueAsNumber }), {
        positions: scenes.flatMap(({ values }) => Object.hasOwn(values, widget.control) ? [values[widget.control]] : []),
      });
      slider.setAttribute("aria-label", widget.label);
      output.setAttribute("aria-hidden", "true");
      card.append(slider);
      renderControls.push(() => {
        slider.disabled = busy;
        slider.value = positions[widget.control];
        showPosition(positions[widget.control]);
      });
      continue;
    }

    let meter;
    if (widget.type === "meter") {
      meter = element("meter");
      Object.assign(meter, { min: -60, max: 6, low: -12, high: 0, optimum: -18 });
      meter.setAttribute("aria-label", widget.label);
      card.append(meter);
    }
    renderReadings.push(() => paintReading({ output, meter }, widget, display?.(widget)));
  }
  if (!shown.length) panel.append(element("p", "surface-device", t("This surface has no elements.")));
  grid.hidden = !shown.length;
  actions.hidden = !bindings.length;
  root.replaceChildren(panel);

  function renderState() {
    const ready = Boolean(device.deviceId) && (!requiredDevice || requiredDevice === device.deviceId);
    panel.dataset.surfacePhase = phase;
    deviceLabel.textContent = requiredDevice && requiredDevice !== device.deviceId ?
      t("Select DSP {0} for this surface.", requiredDevice) : device.label ?? t("No DSP selected");
    read.hidden = phase === "live";
    read.disabled = busy || !ready;
    enable.hidden = phase !== "captured";
    enable.disabled = busy || !ready;
    disable.hidden = phase !== "live";
    for (const draw of renderControls) draw();
  }

  function reset() {
    generation++;
    if (phase !== "idle" || busy) runtime.disarm();
    phase = "idle";
    busy = false;
    positions = { ...initial };
    renderState();
  }

  async function capture() {
    sync();
    if (destroyed || phase === "live" || busy || read.disabled || !bindings.length) return;
    phase = "idle";
    busy = true;
    const token = ++generation;
    const keepFocus = document.activeElement === read;
    const isCurrent = () => !destroyed && generation === token;
    results.replaceChildren();
    feedback(result, "pending", t("Reading DSP values…"));
    renderState();
    try {
      await runtime.capture(bindings, { isCurrent });
      if (!isCurrent()) return;
      runtime.preview(neutral.filter(({ channel, parameter }) => allTargets.has(targetKey(channel, parameter)))
        .map(binding => ({ ...binding, offset: 0 })));
      phase = "captured";
      feedback(result, "", t("DSP values captured. Enable live control to apply changes."));
    } catch (error) {
      if (!isCurrent()) return;
      runtime.disarm();
      feedback(result, "error", error.message);
    } finally {
      if (isCurrent()) {
        busy = false;
        renderState();
        if (keepFocus && document.activeElement === document.body) (phase === "captured" ? enable : read).focus();
      }
    }
  }

  function start() {
    sync();
    if (destroyed || busy || phase !== "captured" || enable.disabled) return;
    positions = { ...initial };
    phase = "live";
    feedback(result, "", t("Live control enabled"));
    const keepFocus = document.activeElement === enable;
    renderState();
    if (keepFocus) disable.focus();
  }

  function showResults(entries) {
    results.replaceChildren(...entries.map(entry => {
      const row = element("li");
      row.dataset.state = entry.state;
      const verified = entry.state === "confirmed" || entry.state === "unchanged";
      row.append(element("span", "", `${entry.channel} · ${t(parameterLabels[entry.parameter])}`),
        element("span", "", verified ? db(entry.current) : t("Requested {0}", db(entry.requested))),
        element("span", "", t(resultLabels[entry.state])));
      return row;
    }));
  }

  async function change(widget, values) {
    sync();
    if (destroyed || busy) return;
    const next = { ...positions, ...values };
    const targetLimits = rules.get(widget.id);
    if (phase !== "live" || !targetLimits.length) {
      positions = next;
      renderState();
      return;
    }
    if (Object.entries(values).every(([id, value]) => positions[id] === value)) {
      renderState();
      return;
    }
    const token = generation;
    const focused = document.activeElement;
    const targets = new Set(targetLimits.map(({ channel, operation }) => targetKey(channel, operation)));
    try {
      const outputs = mapping.evaluate(next).map((output, index) => ({ ...output, offset: output.offset - neutral[index].offset }))
        .filter(({ channel, parameter }) => targets.has(targetKey(channel, parameter)));
      busy = true;
      renderState();
      feedback(result, "pending", t("Writing surface changes…"));
      results.replaceChildren();
      const response = await runtime.apply(outputs, { widgetId: widget.id, targetLimits });
      if (destroyed || token !== generation) return;
      if (response.suspended) {
        reset();
        feedback(result, "error", t("Live control suspended. {0}", response.error || t("Read the DSP values again to resume.")));
      } else {
        if (!response.error) positions = next;
        busy = false;
        renderState();
        feedback(result, response.error ? "error" : "success", response.error || t("Surface changes verified"));
      }
      showResults(response.entries);
    } catch (error) {
      if (destroyed || token !== generation) return;
      reset();
      feedback(result, "error", t("Live control suspended. {0}", error.message));
    } finally {
      if (!destroyed && grid.contains(focused) && document.activeElement === document.body) {
        focused.focus({ preventScroll: true });
      }
      if (!destroyed) sync();
    }
  }

  function sync() {
    if (destroyed) return;
    const next = runtime.describe();
    const changed = device.deviceId !== next.deviceId || device.identity !== next.identity;
    const labelChanged = device.label !== next.label;
    device = next;
    if (changed) {
      const active = phase !== "idle" || busy;
      reset();
      results.replaceChildren();
      feedback(result, active ? "error" : "", active ? t("DSP changed. Read its values again to enable live control.") : "");
    } else if (labelChanged) renderState();
    for (const draw of renderReadings) draw();
  }

  renderState();
  sync();
  const unsubscribe = subscribe?.(sync);
  const unsubscribeRuntime = runtime.subscribe && runtime.subscribe !== subscribe ? runtime.subscribe(sync) : undefined;
  return {
    sync,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      unsubscribe?.();
      unsubscribeRuntime?.();
      reset();
      panel.remove();
    },
  };
}

const libraryKey = "dsp408.ui.surfaceLibrary.v1";
const channels = ["InA", "InB", "InC", "InD", "Out1", "Out2", "Out3", "Out4", "Out5", "Out6", "Out7", "Out8"];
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

function textField(label, maxLength = 128) {
  return makeField({ label: t(label), type: "text", maxLength });
}

function choiceField(label, choices) {
  return makeField({ label: t(label), choices });
}

function setChoices(field, choices) {
  field.replaceChildren(...choices.map(([value, name]) => option(value, name)));
}

function details(parent, caption) {
  const section = element("details", "surface-editor");
  const content = element("div", "surface-editor-content");
  section.append(element("summary", "", t(caption)), content);
  parent.append(section);
  return { section, content };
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

function createSurfaceEditor(parent, { compiled, accept, readProfile }) {
  const { section, content } = details(parent, "Edit surface");
  const layoutForm = makeForm(content, "Surface layout");
  const name = textField("Surface name");
  const columns = makeField(numberField(t("Columns"), 1, 6, 1));
  layoutForm.append(name.label, columns.label);
  submitForm(layoutForm, () => {
    const { surface } = compiled();
    const width = columns.field.valueAsNumber;
    const widgets = surface.widgets.map(widget => ({ ...widget, span: Math.min(widget.span, width) }));
    accept({ ...surface, name: name.field.value, columns: width, widgets });
  }, button(t("Save layout"), "submit"));
  if (readProfile) {
    const actions = element("div", "settings-actions");
    content.append(actions);
    appendButton(actions, t("Use Fader profile"), () => {
      try {
        const profile = readProfile();
        if (!profile) throw new Error(t("No saved Fader profile is available."));
        accept({ ...compiled().surface, profile });
      } catch (error) {
        accept(undefined, error);
      }
    });
  }
  const widgetSection = element("section", "surface-editor-section");
  widgetSection.append(element("h3", "", t("Elements")));
  content.append(widgetSection);
  const widgetList = element("ul", "surface-editor-list");
  widgetSection.append(widgetList);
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
  let widgetId;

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
  const widgetCancel = appendButton(widgetForm, t("Cancel edit"), () => showWidget());
  const widgetHint = element("p", "surface-device surface-editor-hint");
  widgetForm.append(widgetHint);
  for (const field of [widgetKind, buttonAction, source, parameter]) {
    field.field.addEventListener("change", () => updateWidgetFields());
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
    updateWidgetFields(existing);
  }

  const sceneSection = element("section", "surface-editor-section");
  sceneSection.append(element("h3", "", t("Scenes")));
  content.append(sceneSection);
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

  function drawList(list, collection, selectItem) {
    const { surface } = compiled();
    const items = surface[collection];
    const isWidgets = collection === "widgets";
    list.replaceChildren(...items.map((item, index) => {
      const row = element("li");
      const label = isWidgets ? item.label : item.name;
      const itemName = element("span", "", label);
      if (isWidgets) itemName.append(element("small", "", `${t(widgetLabels[item.type])} · ${t("Width {0}", item.span)}`));
      const actions = element("div", "settings-actions");
      const edit = appendButton(actions, t("Edit"), () => selectItem(item));
      edit.setAttribute("aria-label", t("Edit {0}", label));
      if (isWidgets) {
        for (const [direction, caption, arrow] of [[-1, "Move {0} earlier", "↑"], [1, "Move {0} later", "↓"]]) {
          const to = index + direction;
          const move = appendButton(actions, arrow, () => {
            const updated = [...items];
            [updated[index], updated[to]] = [updated[to], updated[index]];
            if (accept({ ...surface, [collection]: updated })) list.children[to].querySelector("button").focus();
          });
          move.setAttribute("aria-label", t(caption, label));
          move.disabled = to < 0 || to >= items.length;
        }
      }
      const remove = appendButton(actions, t("Remove"), () => {
        if (!isWidgets && surface.widgets.some(widget => widget.scene === item.id)) {
          accept(undefined, new Error(t("Remove the scene’s buttons before deleting it.")));
          return;
        }
        accept({ ...surface, [collection]: items.filter(candidate => candidate.id !== item.id) });
      });
      remove.setAttribute("aria-label", t("Remove {0}", label));
      row.append(itemName, actions);
      return row;
    }));
  }

  return {
    update() {
      const current = compiled();
      section.hidden = !current;
      if (!current) return;
      name.field.value = current.surface.name;
      columns.field.value = current.surface.columns;
      showWidget();
      showScene();
      drawList(widgetList, "widgets", item => { showWidget(item); widgetName.field.focus(); });
      drawList(sceneList, "scenes", item => { showScene(item); sceneName.field.focus(); });
    },
  };
}

function download(surface) {
  const url = URL.createObjectURL(new Blob([jsonText(surface)], { type: "application/json" }));
  const link = element("a");
  link.href = url;
  link.download = `${surface.id}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function mountSurfaceLibrary(root, { runtime, display, subscribe, publish, readProfile }) {
  const library = element("section", "surface-library");
  const actions = element("div", "settings-actions surface-library-actions");
  const picker = choiceField("Surface", []);
  picker.field.dataset.surfaceLibrarySelect = "";
  actions.append(picker.label);
  appendButton(actions, t("New surface"), () => addPreset(id => blankSurface(id, t("Untitled surface"))));
  appendButton(actions, t("Load example"), () => addPreset(id => exampleSurface(id,
    runtime.describe().channels?.find(({ id, parameters }) => id.startsWith("Out") && parameters.includes("gain"))?.id ?? "Out1")));
  const remove = appendButton(actions, t("Delete surface"), deletePreset);
  const file = makeField({ label: t("Import surface JSON"), type: "file", required: false });
  file.field.accept = ".json,application/json";
  actions.append(file.label);
  const publishButton = publish ? appendButton(actions, t("Publish surface"), publishSurface) : undefined;
  if (publishButton) publishButton.dataset.surfacePublish = "";
  library.append(actions);
  const result = status(library);
  const playerRoot = element("div");
  library.append(playerRoot);
  const editor = createSurfaceEditor(library, { compiled: () => current, accept, readProfile });
  const { section: jsonSection, content: jsonContent } = details(library, "Surface JSON");
  const textarea = element("textarea", "surface-json");
  textarea.setAttribute("aria-label", t("Surface JSON"));
  textarea.rows = 10;
  const jsonActions = element("div", "settings-actions");
  appendButton(jsonActions, t("Load JSON"), () => loadText(textarea.value));
  appendButton(jsonActions, t("Download JSON"), () => download(current.surface));
  jsonContent.append(textarea, jsonActions);
  let current;
  let player;
  let closed = false;
  let reference = "";
  let publishing = false;
  let profiles = new Map();
  const pending = new Map();
  const hasDraft = () => textarea.hasAttribute("data-surface-draft");
  const markDraft = () => textarea.toggleAttribute("data-surface-draft", textarea.value !== reference);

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

  function render() {
    const choices = Array.from(profiles.values(), ({ surface }) => [surface.id, surface.name]);
    setChoices(picker.field, choices.length ? choices : [["", t("No saved surfaces")]]);
    picker.field.value = current?.surface.id ?? "";
    picker.field.disabled = !choices.length;
    if (publishButton) publishButton.disabled = !current || publishing;
    remove.disabled = !current || publishing;
    editor.update();
    jsonSection.hidden = !current;
    reference = current ? jsonText(current.surface) : "";
    if (!hasDraft()) {
      textarea.value = reference;
      textarea.removeAttribute("aria-invalid");
    }
    markDraft();
    player?.destroy();
    player = current ? mountSurfacePlayer(playerRoot, { compiled: current, runtime, display, subscribe }) : undefined;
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
        feedback(result, "success", t("Surface saved in this browser"));
      } catch {
        feedback(result, "error", t("Could not save this surface in the browser. Download the JSON to keep it."));
      }
      render();
      return true;
    } catch (error) {
      feedback(result, "error", error.message);
      return false;
    }
  }

  function discardDraft() {
    return !hasDraft() || window.confirm(t("Discard the unapplied surface JSON edits?"));
  }

  function addPreset(create) {
    if (discardDraft()) accept(create(nextId("surface", Array.from(profiles.values(), ({ surface }) => surface))), undefined, true);
  }

  function deletePreset() {
    if (!current || publishing || !window.confirm(t("Delete {0} from this browser?", current.surface.name))) return;
    try {
      remember({ removeId: current.surface.id });
    } catch {
      feedback(result, "error", t("Could not delete the surface from this browser."));
      return;
    }
    textarea.removeAttribute("data-surface-draft");
    render();
    feedback(result, "success", t("Surface deleted from this browser"));
  }

  function loadText(text) {
    let input;
    try {
      input = JSON.parse(text);
    } catch {
      feedback(result, "error", t("Invalid JSON"));
      textarea.setAttribute("aria-invalid", "true");
      return;
    }
    if (!accept(input, undefined, true)) textarea.setAttribute("aria-invalid", "true");
  }

  picker.field.addEventListener("change", () => {
    const next = profiles.get(picker.field.value);
    if (!next || !discardDraft()) {
      picker.field.value = current?.surface.id ?? "";
      return;
    }
    current = next;
    textarea.removeAttribute("data-surface-draft");
    feedback(result, "", "");
    try { remember(); } catch { /* the in-memory selection still works */ }
    render();
  });
  textarea.addEventListener("input", () => {
    markDraft();
    textarea.removeAttribute("aria-invalid");
  });
  file.field.addEventListener("change", async () => {
    const [selected] = file.field.files;
    file.field.value = "";
    if (!selected || !discardDraft()) return;
    try {
      const text = await selected.text();
      if (!closed) loadText(text);
    } catch (error) {
      if (!closed) feedback(result, "error", error.message);
    }
  });

  async function publishSurface() {
    if (!current || publishing) return;
    publishing = true;
    publishButton.disabled = true;
    remove.disabled = true;
    try {
      await publish(current);
    } catch (error) {
      if (!closed) feedback(result, "error", error.message);
    } finally {
      publishing = false;
      publishButton.disabled = !current;
      remove.disabled = !current;
    }
  }

  try {
    const { selected, saved } = storedProfiles();
    profiles = saved;
    current = profiles.get(selected) ?? profiles.values().next().value;
  } catch {
    feedback(result, "error", t("Could not load the saved surfaces."));
  }
  root.replaceChildren(library);
  render();
  return {
    sync() { player?.sync(); },
    destroy() {
      closed = true;
      player?.destroy();
      library.remove();
    },
  };
}

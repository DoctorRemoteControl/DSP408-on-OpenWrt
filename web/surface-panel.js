import { mappingOutputs, policyOperation } from "./mapping-parameters.js";
import { controlValueFormatter, formatTargetValue, targetLabel } from "./surface-targets.js";
import { locale, t } from "./i18n.js";
import { rangeControl } from "./settings-faders.js";
import { appendButton, displayDecimal, element, feedback, status } from "./settings-fields.js";

const resultLabels = { unchanged: "Unchanged", confirmed: "Confirmed", failed: "Failed",
  "not-sent": "Not sent", unverified: "Unverified" };
const positionFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 8 });
const policyKey = ({ channel, operation }) => `${channel}/${operation}`;
const bindingKey = binding => policyKey({ channel: binding.channel, operation: policyOperation(binding) });
const db = number => Number.isFinite(number) ? `${displayDecimal(number)} dB` : "—";

function renderTileLabel(element, widget) {
  if (element.textContent !== widget.label) element.textContent = widget.label;
  if (widget.icon) element.dataset.icon = widget.icon;
  else delete element.dataset.icon;
}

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
  const known = available && (Number.isFinite(value) || typeof value === "boolean");
  const text = known ? (widget.type === "meter" ? db(value) : formatTargetValue(widget.parameter, value)) : "—";
  if (view.output.textContent !== text) view.output.textContent = text;
  if (view.meter) {
    view.meter.hidden = !known;
    if (known) {
      view.meter.value = Math.max(view.meter.min, Math.min(view.meter.max, value));
      view.meter.setAttribute("aria-valuetext", text);
    }
  }
}

export function mountSurfacePlayer(root, { compiled, runtime, allowedWidgets, display, subscribe,
  tools, externalStatus, fullscreenToggle, onClose, onSelectWidget, selectedWidget }) {
  const { surface, mapping, widgets, scenes, policy, requiredDevice } = compiled;
  const preview = !runtime;
  if (preview) runtime = { describe: () => ({}), disarm() {} };
  const shown = widgets.filter(widget => !allowedWidgets || allowedWidgets.has(widget.id));
  const rules = new Map(shown.map(widget => [widget.id, policy.filter(rule => rule.widget === widget.id)]));
  const allTargets = new Set(Array.from(rules.values()).flat().map(policyKey));
  const bindings = mapping.profile.bindings.filter(binding => allTargets.has(bindingKey(binding)));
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
  const toolbar = element("div", "surface-toolbar");
  const menu = element("details", "surface-tools");
  const menuToggle = element("summary", "surface-tools-toggle");
  menuToggle.dataset.surfaceToolsToggle = "";
  menuToggle.title = t("Surface tools");
  menuToggle.setAttribute("aria-label", menuToggle.title);
  const gear = element("span");
  gear.dataset.icon = "settings";
  gear.setAttribute("aria-hidden", "true");
  menuToggle.append(gear);
  const menuBody = element("div", "surface-tools-body");
  menu.append(menuToggle, menuBody);
  const headline = element("div", "surface-title");
  const name = element("h2", "", surface.name);
  const deviceLabel = element("p", "surface-device");
  headline.append(name, deviceLabel);
  const actions = element("div", "settings-actions surface-actions");
  const read = appendButton(actions, t("Read DSP values"), capture);
  const enable = appendButton(actions, t("Enable live"), start);
  toolbar.append(menu);
  const disable = appendButton(toolbar, t("Disable live"), () => {
    const restoreFocus = document.activeElement === disable;
    reset();
    feedback(result, "", "");
    results.replaceChildren();
    if (restoreFocus) menuToggle.focus();
  });
  disable.classList.add("surface-live-stop");
  read.dataset.surfaceCapture = "";
  enable.dataset.surfaceEnable = "";
  disable.dataset.surfaceDisable = "";
  menuBody.append(headline, actions);
  if (tools) menuBody.append(tools);
  if (fullscreenToggle) {
    fullscreenToggle.dataset.surfaceFullscreen = "";
    menuBody.append(fullscreenToggle);
  }
  if (onClose) {
    const close = appendButton(toolbar, t("Close control window"), onClose, "close");
    close.classList.add("icon-only");
    close.title = close.textContent;
    close.setAttribute("aria-label", close.title);
    close.dataset.surfaceCloseWorkspace = "";
  }
  panel.setAttribute("aria-label", surface.name);
  if (preview) panel.dataset.surfaceMode = "preview";
  else panel.append(toolbar);
  const result = status(panel, "control-feedback surface-operation-status");
  result.dataset.surfaceStatus = "";
  if (externalStatus) {
    if (externalStatus.matches('[role="status"]')) externalStatus.classList.add("surface-operation-status");
    panel.append(externalStatus);
  }
  const grid = element("div", "surface-grid");
  grid.style.setProperty("--surface-columns", surface.columns);
  const results = element("ul", "surface-results");
  results.setAttribute("aria-label", t("DSP write results"));
  menuBody.append(results);
  panel.append(grid);

  const renderControls = [];
  const renderReadings = [];
  const selections = new Map();
  const previewCards = new Map();
  for (const widget of shown) {
    const card = element("div", "surface-widget");
    card.dataset.surfaceWidget = widget.id;
    card.dataset.type = widget.type;
    card.style.setProperty("--surface-span", widget.span);
    grid.append(card);
    if (preview) previewCards.set(widget.id, card);
    if (onSelectWidget) {
      const edit = appendButton(card, t("Edit {0}", widget.label), () => onSelectWidget(widget.id), "settings");
      edit.classList.add("surface-widget-edit", "icon-only");
      edit.title = edit.textContent;
      edit.setAttribute("aria-label", edit.title);
      selections.set(widget.id, { card, edit });
      card.addEventListener("click", event => {
        if (!event.target.closest("button, input")) onSelectWidget(widget.id);
      });
    }
    if (widget.type === "button") {
      const scene = sceneMap.get(widget.scene);
      const control = appendButton(card, widget.label, () => change(widget, scene?.values ??
        { [widget.control]: !positions[widget.control] }), widget.icon);
      if (scene) control.dataset.surfaceScene = scene.id;
      renderControls.push(() => {
        control.disabled = busy;
        if (!scene) control.setAttribute("aria-pressed", String(positions[widget.control]));
      });
      continue;
    }

    const label = element("span", "surface-widget-label");
    renderTileLabel(label, widget);
    const output = element("span", "surface-widget-value");
    card.append(label, output);
    if (widget.type === "fader") {
      const definition = controls.get(widget.control);
      const format = controlValueFormatter(widget.control, bindings, positionFormat);
      const showPosition = value => {
        output.textContent = format(value);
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
  selectWidget(selectedWidget);

  function selectWidget(id) {
    for (const [widgetId, { card, edit }] of selections) {
      card.toggleAttribute("data-selected", widgetId === id);
      edit.setAttribute("aria-pressed", String(widgetId === id));
    }
  }

  function updatePresentation(next) {
    panel.setAttribute("aria-label", next.surface.name);
    grid.style.setProperty("--surface-columns", next.surface.columns);
    for (const widget of next.widgets) {
      const card = previewCards.get(widget.id);
      card.style.setProperty("--surface-span", widget.span);
      const edit = selections.get(widget.id)?.edit;
      if (edit) {
        edit.title = t("Edit {0}", widget.label);
        edit.setAttribute("aria-label", edit.title);
      }
      const title = card.querySelector(widget.type === "button" ? "button:not(.surface-widget-edit)" : ".surface-widget-label");
      renderTileLabel(title, widget);
      card.querySelector("input[type=range],meter")?.setAttribute("aria-label", widget.label);
    }
  }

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
      runtime.preview(mappingOutputs(neutral, neutral).filter(binding => allTargets.has(bindingKey(binding))));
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
    const keepFocus = menu.contains(document.activeElement);
    renderState();
    menu.open = false;
    if (keepFocus) disable.focus();
  }

  function showResults(entries) {
    results.replaceChildren(...entries.map(entry => {
      const row = element("li");
      row.dataset.state = entry.state;
      const verified = entry.state === "confirmed" || entry.state === "unchanged";
      const value = formatTargetValue(entry.parameter, verified ? entry.current : entry.requested);
      row.append(element("span", "", `${entry.channel} · ${targetLabel(entry)}`),
        element("span", "", verified ? value : t("Requested {0}", value)),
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
    const targets = new Set(targetLimits.map(policyKey));
    try {
      const outputs = mappingOutputs(mapping.evaluate(next), neutral).filter(binding => targets.has(bindingKey(binding)));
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
    selectWidget,
    updatePresentation: preview ? updatePresentation : undefined,
    fullscreenToggle,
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

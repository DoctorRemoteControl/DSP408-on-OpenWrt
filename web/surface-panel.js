import { bindingMode, mappingOutputs, policyOperation } from "./mapping-parameters.js";
import { controlValueFormatter, formatTargetValue, targetLabel } from "./surface-targets.js";
import { locale, t } from "./i18n.js";
import { faderPrecision } from "./fader-precision.js";
import { capturedPositions } from "./fader-mapping.js";
import { rangeControl } from "./settings-faders.js";
import { appendButton, displayDecimal, element, feedback, status } from "./settings-fields.js";

const resultLabels = { unchanged: "Unchanged", confirmed: "Confirmed", failed: "Failed",
  "not-sent": "Not sent", unverified: "Unverified" };
// Only confirmed virtual positions live beyond a player. DSP write sessions never do.
const lastConfirmed = new Map();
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
  let neutral = mapping.evaluate();
  let mixed = new Set();
  const controls = new Map(mapping.controls.map(control => [control.id, control]));
  const sceneMap = new Map(scenes.map(scene => [scene.id, scene]));
  const initial = Object.fromEntries(mapping.controls.map(({ id, initial }) => [id, initial]));
  let positions = { ...initial };
  const signature = JSON.stringify([mapping.profile, Array.from(rules)]);
  let capturedTargets;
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
  const availability = element("span", "surface-device");
  const retry = appendButton(toolbar, t("Read DSP values"), readSession, "refresh");
  toolbar.append(availability, menu);
  menuBody.append(headline);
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
  const precisionControls = new Map();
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
    const hasTargets = rules.get(widget.id).length > 0;
    const locked = () => !preview && (phase !== "live" || !hasTargets || busy);
    if (!preview && !hasTargets && (widget.type === "button" || widget.type === "fader")) {
      card.append(element("small", "surface-device", t("No DSP targets yet.")));
    }
    if (widget.type === "button") {
      const scene = sceneMap.get(widget.scene);
      const control = appendButton(card, widget.label, () => change(widget, scene?.values ??
        { [widget.control]: !positions[widget.control] }), widget.icon);
      if (scene) control.dataset.surfaceScene = scene.id;
      renderControls.push(() => {
        control.disabled = locked();
        if (!scene) control.setAttribute("aria-pressed", mixed.has(widget.control) ? "mixed" : String(positions[widget.control]));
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
        positions: [...(definition.min <= 0 && definition.max >= 0 ? [0] : []),
          ...scenes.flatMap(({ values }) => Object.hasOwn(values, widget.control) ? [values[widget.control]] : [])],
      });
      slider.setAttribute("aria-label", widget.label);
      output.setAttribute("aria-hidden", "true");
      const needsTarget = () => mixed.has(widget.control);
      const precision = faderPrecision(slider, { label: widget.label, step: definition.step, zeroLabel: format(0),
        mixed: needsTarget });
      const hint = element("small", "surface-binding-mode", t("Enter a shared target to align the DSP values."));
      hint.hidden = true;
      precisionControls.set(widget.id, precision);
      slider.addEventListener("input", precision.sync);
      card.append(slider, hint, precision.group);
      const modes = new Set(bindings.filter(binding => rules.get(widget.id).some(rule =>
        policyKey(rule) === bindingKey(binding))).map(bindingMode));
      if (modes.size) {
        const mode = modes.size > 1 ? t("Mixed bindings") :
          modes.has("relative") ? t("Relative adjustment") : t("Absolute target");
        card.append(element("small", "surface-binding-mode", mode));
        slider.setAttribute("aria-description", mode);
      }
      renderControls.push(() => {
        slider.disabled = locked();
        slider.hidden = needsTarget();
        hint.hidden = !needsTarget();
        slider.value = positions[widget.control];
        if (needsTarget()) output.textContent = t("Mixed");
        else showPosition(positions[widget.control]);
        precision.sync();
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
      precisionControls.get(widget.id)?.rename(widget.label);
      card.querySelector("input[type=range],meter")?.setAttribute("aria-label", widget.label);
    }
  }

  function renderState() {
    const ready = Boolean(device.deviceId && device.identity != null) && (!requiredDevice || requiredDevice === device.deviceId);
    panel.dataset.surfacePhase = phase;
    deviceLabel.textContent = requiredDevice && requiredDevice !== device.deviceId ?
      t("Select DSP {0} for this surface.", requiredDevice) : device.label ?? t("No DSP selected");
    availability.hidden = ready || !bindings.length;
    availability.textContent = requiredDevice && requiredDevice !== device.deviceId ? deviceLabel.textContent : t("No DSP connected");
    retry.hidden = phase !== "error" || !ready;
    for (const draw of renderControls) draw();
  }

  function memoryKey() {
    return JSON.stringify([device.deviceId, surface.id]);
  }

  function previousPosition() {
    const saved = lastConfirmed.get(memoryKey());
    return saved && saved.identity === device.identity && saved.signature === signature ? saved : undefined;
  }

  function outputsFor(values) {
    return mappingOutputs(mapping.evaluate(values), neutral).filter(binding => allTargets.has(bindingKey(binding)))
      .map(binding => {
        if (bindingMode(binding) !== "relative") return binding;
        const { origin, baseline } = capturedTargets.get(bindingKey(binding));
        return { ...binding, offset: binding.offset + (origin - baseline) };
      });
  }

  function reset(nextPhase = "idle") {
    generation++;
    if (phase !== "idle" || busy) runtime.disarm();
    phase = nextPhase;
    busy = false;
    capturedTargets = undefined;
    positions = { ...initial };
    mixed.clear();
    renderState();
  }

  async function readSession() {
    if (preview || destroyed || phase === "live" || busy || !bindings.length ||
        !device.deviceId || device.identity == null || (requiredDevice && device.deviceId !== requiredDevice)) return;
    const saved = previousPosition();
    phase = "reading";
    busy = true;
    const token = ++generation;
    const isCurrent = () => !destroyed && generation === token;
    results.replaceChildren();
    feedback(result, "pending", t("Reading DSP values…"));
    renderState();
    try {
      const rows = await runtime.capture(bindings, { isCurrent });
      if (!isCurrent()) return;
      const matches = saved && rows.length === saved.targets.size &&
        rows.every(row => saved.targets.get(bindingKey(row))?.current === row.current);
      capturedTargets = new Map(rows.map(row => {
        const key = bindingKey(row);
        const origin = matches ? saved.targets.get(key).origin : row.baseline;
        return [key, { origin, baseline: row.baseline, current: row.current }];
      }));
      const start = matches ? saved : capturedPositions(mapping, rows);
      positions = { ...start.positions };
      mixed = new Set(start.mixed);
      neutral = matches ? saved.neutral : mapping.evaluate(positions);
      if (saved && !matches) lastConfirmed.delete(memoryKey());
      runtime.preview(outputsFor(positions));
      phase = "live";
      if (saved && !matches) feedback(result, "notice", t("DSP values changed. Fader positions were reset."));
      else feedback(result, "", "");
    } catch (error) {
      if (!isCurrent()) return;
      phase = "error";
      runtime.disarm();
      feedback(result, "error", error.message);
    } finally {
      if (isCurrent()) {
        busy = false;
        renderState();
      }
    }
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
    if (preview || phase !== "live" || !targetLimits.length) {
      if (preview) positions = next;
      renderState();
      return;
    }
    const token = generation;
    const focused = document.activeElement;
    const targets = new Set(targetLimits.map(policyKey));
    try {
      const outputs = outputsFor(next).filter(binding => targets.has(bindingKey(binding)));
      busy = true;
      renderState();
      feedback(result, "pending", t("Writing surface changes…"));
      results.replaceChildren();
      const response = await runtime.apply(outputs, { widgetId: widget.id, targetLimits });
      if (destroyed || token !== generation) return;
      if (response.suspended) {
        reset("error");
        if (response.entries.some(row => row.state === "confirmed" || row.state === "unverified")) menu.open = true;
        feedback(result, "error", t("Live control suspended. {0}", response.error || t("Read the DSP values again to resume.")));
      } else {
        if (!response.error) {
          positions = next;
          for (const id of Object.keys(values)) mixed.delete(id);
          for (const entry of response.entries) capturedTargets.get(bindingKey(entry)).current = entry.current;
          lastConfirmed.set(memoryKey(), { identity: device.identity, signature, positions: { ...next }, mixed: [...mixed], neutral,
            targets: new Map(Array.from(capturedTargets, ([key, value]) => [key, { ...value }])) });
        }
        busy = false;
        renderState();
        feedback(result, response.error ? "error" : "success", response.error || t("Surface changes verified"));
      }
      showResults(response.entries);
    } catch (error) {
      if (destroyed || token !== generation) return;
      reset("error");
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
      reset();
      results.replaceChildren();
      feedback(result, "", "");
      void readSession();
    } else if (labelChanged) renderState();
    for (const draw of renderReadings) draw();
  }

  renderState();
  sync();
  void readSession();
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

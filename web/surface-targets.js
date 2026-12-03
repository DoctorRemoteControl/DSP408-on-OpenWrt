import { t } from "./i18n.js";
import { bindingMode, PARAMETERS, targetKey } from "./mapping-parameters.js";
import { appendButton, button, displayDecimal, element, makeField, option, trackUnappliedFields } from "./settings-fields.js";

export const defaultSurfaceFaderRange = Object.freeze({ min: -12, max: 0, step: 0.5, initial: 0 });
const inputs = ["InA", "InB", "InC", "InD"];
export const offlineChannels = [...inputs, ...Array.from({ length: 8 }, (_, i) => `Out${i + 1}`)].map(id => ({
  id, label: id, parameters: Object.keys(PARAMETERS).filter(key =>
    !PARAMETERS[key].bank || PARAMETERS[key].bank === (inputs.includes(id) ? "input" : "output")),
}));

export function targetChannels(environment, deviceId) {
  return environment.deviceId && (!deviceId || deviceId === "@selected" || deviceId === environment.deviceId)
    ? environment.channels ?? [] : offlineChannels;
}

export function targetLabel(binding) {
  const definition = PARAMETERS[binding.parameter];
  const label = definition.group === "Channel" ? t(definition.label) : `${t(definition.group)} · ${t(definition.label)}`;
  if (definition.selector === "band") return `${label} · ${t("Band {0}", binding.band)}`;
  if (definition.selector === "input") return `${label} · ${binding.input}`;
  return label;
}

function fill(field, pairs, preferred) {
  const options = Array.from(new Map(pairs), ([id, label]) => option(id, label));
  field.replaceChildren(...options);
  if (options.some(item => item.value === String(preferred))) field.value = preferred;
}

function visible(field, show) {
  field.label.hidden = !show;
  field.field.disabled = !show;
}

// The same channel, function, leaf and selector fields edit direct controls, graph bindings and value tiles.
export function createTargetFields(parent, { display = false, change = () => {} } = {}) {
  const select = label => makeField({ label: t(label), choices: [] });
  const channel = select(display ? "Channel" : "Target channel");
  const group = select(display ? "Function" : "Target function");
  const parameter = select(display ? "Parameter" : "Target parameter");
  const band = select("PEQ band");
  const input = select("Matrix input");
  const mode = select("Binding mode");
  const fields = [channel, group, parameter, band, input, mode];
  parent.append(...fields.map(item => item.label));
  const range = element("small", "surface-device");
  if (!display) parent.append(range);

  let candidates = [];
  let availableChannels = [];
  function read() {
    const target = { channel: channel.field.value, parameter: parameter.field.value };
    if (!band.field.disabled) target.band = Number(band.field.value);
    if (!input.field.disabled) target.input = input.field.value;
    if (!display) target.mode = mode.field.value;
    return target;
  }
  function draw(preferred, preferredGroup = PARAMETERS[preferred.parameter]?.group) {
    fill(channel.field, availableChannels.filter(row => candidates.some(item => item.channel === row.id))
      .map(row => [row.id, row.label]), preferred.channel);
    const here = candidates.filter(item => item.channel === channel.field.value);
    const groups = here.map(({ parameter }) => PARAMETERS[parameter].group);
    fill(group.field, groups.map(name => [name, t(name)]), preferredGroup);
    const leaves = here.filter(item => PARAMETERS[item.parameter].group === group.field.value);
    fill(parameter.field, leaves.map(({ parameter }) => [parameter, t(PARAMETERS[parameter].label)]), preferred.parameter);
    const selected = parameter.field.value;
    const def = PARAMETERS[selected];
    const variants = leaves.filter(item => item.parameter === selected);
    for (const [key, selector] of [["band", band], ["input", input]]) {
      visible(selector, def?.selector === key);
      fill(selector.field, variants.filter(item => item[key] !== undefined).map(item => [item[key], item[key]]), preferred[key]);
    }
    const absoluteOnly = def?.kind !== "number";
    visible(mode, !display);
    fill(mode.field, (absoluteOnly ? ["absolute"] : ["relative", "absolute"]).map(id =>
      [id, t(id === "relative" ? "Relative" : "Absolute")]),
      (selected === preferred.parameter && preferred.mode) || bindingMode({ parameter: selected }));
    mode.field.disabled = display || absoluteOnly;
    range.textContent = def?.kind === "number" ? t("DSP range · {0} to {1}", formatTargetValue(selected, def.min),
      formatTargetValue(selected, def.max)) : "";
  }
  for (const item of fields) {
    item.field.addEventListener("change", () => {
      const current = read();
      if (item === group || item === parameter) current.mode = undefined;
      draw(current, group.field.value);
      change();
    });
  }
  function update(channels, preferred = {}, { allow = () => true, inputIds = inputs, retain } = {}) {
    availableChannels = channels;
    candidates = channels.flatMap(row => row.parameters.flatMap(parameter => {
      const def = PARAMETERS[parameter];
      if (!def) return [];
      const target = { channel: row.id, parameter };
      if (def.selector === "input") return inputIds.map(input => ({ ...target, input }));
      if (def.selector !== "band") return [target];
      const count = row.bandCount ?? (inputs.includes(row.id) ? 8 : 9);
      return Array.from({ length: count }, (_, i) => ({ ...target, band: i + 1 }));
    })).filter(allow);
    if (retain && allow(retain) && !candidates.some(item => sameTarget(item, retain))) {
      candidates.push(retain);
      if (!availableChannels.some(row => row.id === retain.channel)) {
        availableChannels = [...availableChannels, { id: retain.channel, label: retain.channel }];
      }
    }
    draw(preferred);
  }
  return { read, update, focus: () => channel.field.focus() };
}

export function formatTargetValue(parameter, value, formatter) {
  if (value == null || (typeof value !== "boolean" && !Number.isFinite(value))) return "—";
  const def = PARAMETERS[parameter];
  if (parameter === "phase") return t(value ? "Inverted polarity" : "Normal polarity");
  if (def.kind === "boolean") return t(value ? "On" : "Off");
  if (def.kind === "choice") return def.choices?.[value] !== undefined ? t(def.choices[value]) : "—";
  const number = formatter ? formatter.format(value) : displayDecimal(value);
  return def.unit ? `${number} ${def.unit}` : number;
}

export function controlValueFormatter(control, bindings, formatter) {
  const direct = bindings.filter(binding => binding.source === control);
  const first = direct[0]?.parameter;
  const compatible = first && direct.every(({ parameter }) => parameter === first ||
    PARAMETERS[first].kind === "number" && PARAMETERS[parameter].kind === "number" &&
      PARAMETERS[first].unit === PARAMETERS[parameter].unit);
  return compatible ? value => formatTargetValue(first, value, formatter) : value => formatter.format(value);
}

const sameTarget = (first, second) => targetKey(first) === targetKey(second);

function rewriteTarget(surface, existing, inputs) {
  const { profile } = surface;
  const { nodes, bindings } = profile;
  let [source] = inputs;
  let newNodes = nodes;
  if (inputs.length > 1) {
    const matching = nodes.find(node => node.type === "add" && node.inputs.length === inputs.length &&
      node.inputs.every((id, index) => id === inputs[index]));
    if (matching) {
      source = matching.id;
    } else {
      const ids = new Set(nodes.map(({ id }) => id));
      let number = 1;
      while (ids.has(`surface-sum-${number}`)) number++;
      source = `surface-sum-${number}`;
      newNodes = [...nodes, { id: source, type: "add", inputs }];
    }
  }
  const newBindings = source === undefined ? bindings.filter(binding => binding !== existing) :
    bindings.map(binding => binding === existing ? { ...binding, source } : binding);
  return { ...surface, profile: { ...profile, nodes: newNodes, bindings: newBindings } };
}

export function connectSurfaceTarget({ surface, mapping, requiredDevice }, control, target, { combine = false } = {}) {
  const { profile } = surface;
  const existing = profile.bindings.find(binding => sameTarget(binding, target));
  if (!existing) {
    const binding = { source: control, deviceId: requiredDevice ?? "@selected",
      ...target };
    return { surface: { ...surface, profile: { ...profile, bindings: [...profile.bindings, binding] } } };
  }

  const controls = mapping.controlsFor(existing.source);
  if (controls.includes(control)) return {};
  const canCombine = PARAMETERS[target.parameter].kind === "number" &&
    bindingMode(existing) === "relative" && bindingMode(target) === "relative";
  if (!canCombine) return { occupied: true };
  if (!combine) return { conflict: controls.length ? controls : [existing.source] };

  const node = profile.nodes.find(node => node.id === existing.source);
  const inputs = node.type === "add" ? node.inputs : [node.id];
  return { surface: rewriteTarget(surface, existing, [...inputs, control]) };
}

function removableInputs({ surface, mapping }, control, source) {
  if (source === control) return [];
  const node = surface.profile.nodes.find(node => node.id === source);
  if (node.type !== "add" || !node.inputs.includes(control)) return undefined;
  const otherInputs = node.inputs.filter(id => id !== control);
  if (otherInputs.some(id => mapping.controlsFor(id).includes(control))) return undefined;
  return otherInputs;
}

export function disconnectSurfaceTarget(compiled, control, target) {
  const existing = compiled.surface.profile.bindings.find(binding => sameTarget(binding, target));
  const inputs = existing && removableInputs(compiled, control, existing.source);
  if (!inputs) return undefined;

  const updated = rewriteTarget(compiled.surface, existing, inputs);
  const { requiredDevice } = compiled;
  const { bindings } = updated.profile;
  if (requiredDevice && !bindings.some(({ deviceId }) => deviceId === requiredDevice)) {
    updated.profile.bindings = bindings.map(binding => ({ ...binding, deviceId: requiredDevice }));
  }
  return updated;
}

function controlName({ surface }, id) {
  return surface.widgets.find(widget => widget.control === id)?.label ??
    surface.profile.nodes.find(node => node.id === id)?.label ?? id;
}

export function mountSurfaceTargets(parent, { compiled, getWidget, accept, getEnvironment }) {
  const panel = element("section", "surface-targets");
  const list = element("ul", "surface-editor-list surface-targets-list");
  const empty = element("p", "surface-device", t("No DSP targets yet."));
  const form = element("form", "surface-editor-fields surface-target-form");
  const fields = createTargetFields(form, { change: closeConflict });
  const submit = button(t("Add DSP target"), "submit", "link");
  const targetEdits = trackUnappliedFields(submit);
  const conflict = element("div", "surface-target-conflict");
  const message = element("p");
  message.setAttribute("role", "status");
  const actions = element("div", "settings-actions");
  const addOffsets = appendButton(actions, t("Add offsets"), () => addTarget(true));
  appendButton(actions, t("Cancel"), () => {
    closeConflict();
    submit.focus();
  });
  conflict.append(message, actions);
  form.append(submit);
  panel.append(element("h3", "", t("DSP targets")), empty, list, form, conflict);
  parent.append(panel);

  let selectedWidget;

  function closeConflict() {
    conflict.hidden = true;
    message.textContent = "";
  }

  function showConflict(current, widget, controls) {
    const names = controls.map(id => controlName(current, id)).join(" + ");
    addOffsets.hidden = false;
    conflict.hidden = false;
    message.textContent = t("{0} already controls this target. Add its offset to {1}?", names, widget.label);
  }

  function addTarget(combine = false) {
    const current = compiled();
    const widget = getWidget();
    const target = fields.read();
    if (!widget?.control || !target.channel || !target.parameter) return;
    const result = connectSurfaceTarget(current, widget.control, target, { combine });
    if (result.conflict) {
      showConflict(current, widget, result.conflict);
      addOffsets.focus();
    } else if (result.occupied) {
      conflict.hidden = false;
      addOffsets.hidden = true;
      message.textContent = t("This target already has a binding.");
    } else if (result.surface) {
      // A fresh fader can cover its first absolute target immediately. Keep ranges used by other controls or scenes.
      const definition = PARAMETERS[target.parameter];
      const profile = result.surface.profile;
      const node = profile.nodes.find(item => item.id === widget.control);
      if (target.mode === "absolute" && node?.type === "fader" && /^control-[0-9a-f]{16}$/.test(node.id) &&
          !current.surface.profile.bindings.some(binding => current.mapping.controlsFor(binding.source).includes(node.id)) &&
          !current.scenes.some(scene => Object.hasOwn(scene.values, node.id)) &&
          !current.widgets.some(other => other !== widget && other.control === node.id) &&
          Object.entries(defaultSurfaceFaderRange).every(([key, value]) => node[key] === value)) {
        const step = definition.step;
        const min = Math.ceil(definition.min / step - 1e-10) * step;
        profile.nodes = profile.nodes.map(item => item !== node ? item : { ...node, min, max: definition.max, step,
          initial: Math.max(min, Math.min(definition.max, 0)) });
      }
      if (accept(result.surface)) fields.focus();
    }
  }

  function drawBinding(current, widget, binding) {
    const line = element("li");
    const label = `${binding.channel} · ${targetLabel(binding)}`;
    const caption = element("div", "surface-target-label");
    caption.append(element("span", "", label));
    caption.append(element("small", "", t(bindingMode(binding) === "absolute" ? "Absolute" : "Relative")));
    const contributors = current.mapping.controlsFor(binding.source);
    if (contributors.length > 1) {
      caption.append(element("small", "", contributors.map(id => controlName(current, id)).join(" + ")));
    }
    line.append(caption);
    if (removableInputs(current, widget.control, binding.source)) {
      const remove = appendButton(line, t("Remove"), () => {
        const newSurface = disconnectSurfaceTarget(compiled(), widget.control, binding);
        if (newSurface && accept(newSurface)) fields.focus();
      });
      remove.setAttribute("aria-label", t("Remove {0}", label));
    } else {
      caption.append(element("small", "", t("Edit this assignment under Advanced.")));
    }
    return line;
  }

  form.addEventListener("submit", event => {
    event.preventDefault();
    addTarget();
  });

  return {
    pendingAction() {
      if (!panel.hidden) return conflict.hidden ? targetEdits.pendingAction() : addOffsets.hidden ? submit : addOffsets;
    },
    update() {
      const widget = getWidget();
      const sameControl = widget && selectedWidget?.id === widget.id && selectedWidget.control === widget.control;
      selectedWidget = widget;
      panel.hidden = !widget?.control;
      if (panel.hidden) {
        closeConflict();
        return;
      }

      const current = compiled();
      const environment = getEnvironment();
      const candidates = targetChannels(environment, current.requiredDevice);
      const bindings = current.surface.profile.bindings.filter(({ source }) =>
        current.mapping.controlsFor(source).includes(widget.control));
      const preferred = sameControl ? fields.read() : { channel: "Out1" };
      const pending = sameControl && targetEdits.pendingAction();
      const awaitingCombination = sameControl && !conflict.hidden && !addOffsets.hidden;
      fields.update(candidates, preferred, { inputIds: candidates === offlineChannels ? undefined : environment.inputIds, allow: target =>
        (PARAMETERS[target.parameter].kind === "boolean") === (widget.type === "button") &&
        !bindings.some(binding => sameTarget(binding, target)) });
      const selected = fields.read();
      const retained = JSON.stringify(preferred) === JSON.stringify(selected);
      closeConflict();
      if (!pending || !retained) targetEdits.reset();
      if (awaitingCombination && retained) {
        const { conflict: controls } = connectSurfaceTarget(current, widget.control, selected);
        if (controls) showConflict(current, widget, controls);
      }
      empty.hidden = bindings.length !== 0;
      list.replaceChildren(...bindings.map(binding => drawBinding(current, widget, binding)));
      form.hidden = !selected.parameter;
    },
  };
}

import { t } from "./i18n.js";
import { appendButton, button, element, makeField, option, trackUnappliedFields } from "./settings-fields.js";

const parameters = { gain: "Gain", "limiter-threshold": "Limiter threshold" };
const offlineChannels = [
  ...["InA", "InB", "InC", "InD"].map(id => ({ id, label: id, parameters: ["gain"] })),
  ...Array.from({ length: 8 }, (_, index) => {
    const id = `Out${index + 1}`;
    return { id, label: id, parameters: Object.keys(parameters) };
  }),
];

const sameTarget = (first, second) => first.channel === second.channel && first.parameter === second.parameter;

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
      channel: target.channel, parameter: target.parameter };
    return { surface: { ...surface, profile: { ...profile, bindings: [...profile.bindings, binding] } } };
  }

  const controls = mapping.controlsFor(existing.source);
  if (controls.includes(control)) return {};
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
  const channel = makeField({ label: t("Target channel"), choices: [] });
  const parameter = makeField({ label: t("Target parameter"), choices: [] });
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
  form.append(channel.label, parameter.label, submit);
  panel.append(element("h3", "", t("DSP targets")), empty, list, form, conflict);
  parent.append(panel);

  let channels = [];
  let selectedWidget;

  function closeConflict() {
    conflict.hidden = true;
    message.textContent = "";
  }

  function resetParameters(preferred = parameter.field.value) {
    const available = channels.find(({ id }) => id === channel.field.value)?.parameters ?? [];
    parameter.field.replaceChildren(...available.map(id => option(id, t(parameters[id]))));
    if (available.includes(preferred)) parameter.field.value = preferred;
    submit.disabled = !available.length;
    closeConflict();
  }

  function showConflict(current, widget, controls) {
    const names = controls.map(id => controlName(current, id)).join(" + ");
    conflict.hidden = false;
    message.textContent = t("{0} already controls this target. Add its offset to {1}?", names, widget.label);
  }

  function addTarget(combine = false) {
    const current = compiled();
    const widget = getWidget();
    if (widget?.type !== "fader" || !channel.field.value || !parameter.field.value) return;
    const target = { channel: channel.field.value, parameter: parameter.field.value };
    const result = connectSurfaceTarget(current, widget.control, target, { combine });
    if (result.conflict) {
      showConflict(current, widget, result.conflict);
      addOffsets.focus();
    } else if (result.surface && accept(result.surface)) {
      channel.field.focus();
    }
  }

  function drawBinding(current, widget, binding) {
    const line = element("li");
    const label = `${binding.channel} · ${t(parameters[binding.parameter])}`;
    const caption = element("div", "surface-target-label", label);
    const contributors = current.mapping.controlsFor(binding.source);
    if (contributors.length > 1) {
      caption.append(element("small", "", contributors.map(id => controlName(current, id)).join(" + ")));
    }
    line.append(caption);
    if (removableInputs(current, widget.control, binding.source)) {
      const remove = appendButton(line, t("Remove"), () => {
        const newSurface = disconnectSurfaceTarget(compiled(), widget.control, binding);
        if (newSurface && accept(newSurface)) channel.field.focus();
      });
      remove.setAttribute("aria-label", t("Remove {0}", label));
    } else {
      caption.append(element("small", "", t("Edit this assignment under Advanced.")));
    }
    return line;
  }

  channel.field.addEventListener("change", () => resetParameters());
  parameter.field.addEventListener("change", closeConflict);
  form.addEventListener("submit", event => {
    event.preventDefault();
    addTarget();
  });

  return {
    pendingAction() {
      if (!panel.hidden) return conflict.hidden ? targetEdits.pendingAction() : addOffsets;
    },
    update() {
      const widget = getWidget();
      const sameControl = widget && selectedWidget?.id === widget.id && selectedWidget.control === widget.control;
      selectedWidget = widget;
      panel.hidden = widget?.type !== "fader";
      if (panel.hidden) {
        closeConflict();
        return;
      }

      const current = compiled();
      const environment = getEnvironment();
      const matchingDevice = !current.requiredDevice || current.requiredDevice === environment.deviceId;
      const candidates = matchingDevice && environment.channels?.length ? environment.channels : offlineChannels;
      const bindings = current.surface.profile.bindings.filter(({ source }) =>
        current.mapping.controlsFor(source).includes(widget.control));
      channels = candidates.map(({ id, label, parameters: supported }) => ({ id, label,
        parameters: supported.filter(parameter => Object.hasOwn(parameters, parameter) &&
          !bindings.some(binding => sameTarget(binding, { channel: id, parameter }))) }))
        .filter(({ parameters }) => parameters.length);

      const preferred = sameControl ? channel.field.value : "Out1";
      const previousParameter = sameControl ? parameter.field.value : "";
      const pending = sameControl && targetEdits.pendingAction();
      const awaitingCombination = sameControl && !conflict.hidden;
      channel.field.replaceChildren(...channels.map(({ id, label }) => option(id, label)));
      if (channels.some(({ id }) => id === preferred)) channel.field.value = preferred;
      resetParameters(previousParameter);
      const retained = preferred === channel.field.value && previousParameter === parameter.field.value;
      if (!pending || !retained) targetEdits.reset();
      if (awaitingCombination && retained) {
        const target = { channel: preferred, parameter: previousParameter };
        const { conflict: controls } = connectSurfaceTarget(current, widget.control, target);
        if (controls) showConflict(current, widget, controls);
      }
      empty.hidden = bindings.length !== 0;
      list.replaceChildren(...bindings.map(binding => drawBinding(current, widget, binding)));
      form.hidden = channels.length === 0;
    },
  };
}

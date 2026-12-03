import { functionTarget } from "./account-functions.js";
import { t } from "./i18n.js";
import { PARAMETERS, targetFields } from "./mapping-parameters.js";
import { button, channelLabel, element, feedback, gainAtPosition, gainPosition, status } from "./settings-fields.js";
import { formatTargetValue, targetLabel } from "./surface-targets.js";

export function readAssignedFunction(grant, index, revision) {
  const target = functionTarget(grant?.operation);
  if (!target || typeof revision !== "string" || !/^[0-9a-f]{64}$/.test(revision) ||
      typeof grant.device !== "string" || !/^[a-z0-9][a-z0-9-]{0,23}$/.test(grant.device) ||
      !Array.isArray(grant.channels) || !grant.channels.length) return;
  const spec = PARAMETERS[target.parameter];
  const { min, max } = grant;
  const channels = new Set(grant.channels);
  if (channels.size !== grant.channels.length || !Number.isFinite(min) || !Number.isFinite(max) ||
      min < spec.min || max > spec.max || min > max) return;

  const bindings = [];
  try {
    for (const channel of channels) {
      const fields = targetFields({ ...target, channel }, "function", Error);
      const id = channel.toLowerCase();
      bindings.push({ ...fields, id, type: "value", mode: "absolute", source: id, deviceId: grant.device });
    }
  } catch { return; }
  const policy = bindings.map(({ id, channel }) => ({ widget: id, channel, operation: grant.operation, min, max }));
  const name = targetLabel(target) + " · " + grant.device;
  return {
    id: "@function-" + index, name, choiceDetail: grant.channels.join(", "),
    device: grant.device, revision, widgets: bindings, bindings, policy,
    allowedWidgets: new Set(bindings.map(item => item.id)), allowsChannel: channel => channels.has(channel),
    mountFunction, min, max,
  };
}

function mountField(card, { min, max }, binding, edit, commit) {
  const { parameter } = binding;
  const spec = PARAMETERS[parameter];
  const title = targetLabel(binding);
  if (spec.kind === "boolean") {
    const toggle = button(title);
    let next;
    toggle.addEventListener("click", () => commit(next));
    card.append(toggle);
    return (current, disabled) => {
      next = current === 1 ? 0 : 1;
      toggle.setAttribute("aria-pressed", Number.isFinite(current) ? String(current === 1) : "mixed");
      toggle.disabled = disabled || next < min || next > max;
    };
  }

  const label = element("label");
  const field = element(spec.kind === "number" ? "input" : "select");
  field.required = true;
  label.append(element("span", "", title), field);
  card.append(label);

  if (spec.kind === "choice") {
    for (let value = Math.ceil(min); value <= max; value++) {
      field.add(new Option(formatTargetValue(parameter, value), String(value)));
    }
  } else {
    field.type = "number";
    field.min = min;
    field.max = max;
    field.step = spec.step === 1 && Number.isInteger(spec.min) && Number.isInteger(min) ? "1" : "any";
    field.inputMode = field.step === "1" ? "numeric" : "decimal";
    label.append(element("small", "", formatTargetValue(parameter, min) + " … " + formatTargetValue(parameter, max)));
  }
  let slider;
  if (parameter === "gain") {
    slider = element("input");
    slider.type = "range";
    const low = gainPosition(min), high = gainPosition(max);
    slider.min = gainAtPosition(low) < min ? low + 1 : low;
    slider.max = gainAtPosition(high) > max ? high - 1 : high;
    slider.step = "1";
    slider.setAttribute("aria-label", title);
    slider.addEventListener("input", () => {
      edit();
      field.value = gainAtPosition(slider.valueAsNumber);
      slider.setAttribute("aria-valuetext", formatTargetValue(parameter, field.valueAsNumber));
    });
    slider.addEventListener("change", () => commit(gainAtPosition(slider.valueAsNumber)));
    card.append(slider);
  }
  function submit() {
    if (field.reportValidity() && field.value !== "") commit(Number(field.value));
  }
  field.addEventListener("input", edit);
  field.addEventListener("change", submit);
  card.addEventListener("submit", event => {
    event.preventDefault();
    submit();
  });
  return (current, disabled, dirty) => {
    field.disabled = disabled;
    if (slider) slider.disabled = disabled || Number(slider.min) >= Number(slider.max);
    if (dirty) return;
    const value = Number.isFinite(current) ? String(current) : "";
    if (field.value !== value) field.value = value;
    if (slider && Number.isFinite(current)) {
      slider.value = gainPosition(current);
      slider.setAttribute("aria-valuetext", formatTargetValue(parameter, gainAtPosition(slider.valueAsNumber)));
    }
  };
}

function mountFunction(root, record, state, currentRuntime) {
  const deck = element("div", "operator-channels");
  const controls = [];
  let busy = false;
  let closed = false;

  function sync() {
    if (closed) return;
    for (const view of controls) {
      const current = state.valueFor(view.binding);
      view.heading.textContent = channelLabel(state.channels, view.binding.channel);
      view.output.textContent = formatTargetValue(view.binding.parameter, current);
      view.render(current, busy || !currentRuntime() || !Number.isFinite(current), view.dirty);
      if (!view.dirty) view.baseline = current;
    }
  }

  async function apply(view, offset) {
    const { binding, baseline } = view;
    const runtime = currentRuntime();
    if (closed || busy || !runtime || !Number.isFinite(baseline) || !Number.isFinite(offset)) return;
    const focused = document.activeElement;
    busy = true;
    feedback(view.notice, "pending", "");
    sync();
    try {
      const [capture] = await runtime.capture([binding]);
      if (capture.current !== baseline) throw Error(t("DSP settings changed. Review the current values before applying again."));
      const result = await runtime.apply([{ ...binding, offset }], { widgetId: binding.id, targetLimits: record.policy });
      if (result.error) throw Error(result.error);
    } catch (error) {
      if (!closed) feedback(view.notice, "error", error.message);
    } finally {
      runtime.disarm();
      view.dirty = false;
      busy = false;
      sync();
      if (!closed && deck.contains(focused) && document.activeElement === document.body) focused.focus({ preventScroll: true });
    }
  }

  for (const binding of record.bindings) {
    const card = element("form", "account-card operator-channel");
    const heading = element("h3", "", binding.channel);
    heading.id = "function-channel-" + binding.id;
    card.setAttribute("role", "group");
    card.setAttribute("aria-labelledby", heading.id);
    const output = element("output", "channel-gain", "—");
    const row = element("div", "operator-channel-head");
    row.append(heading, output);
    card.append(row);
    const view = { binding, heading, output, dirty: false };
    view.render = mountField(card, record, binding, () => { view.dirty = true; }, offset => { void apply(view, offset); });
    view.notice = status(card);
    controls.push(view);
    deck.append(card);
  }
  root.replaceChildren(deck);
  sync();
  return { sync, destroy() { closed = true; deck.remove(); } };
}

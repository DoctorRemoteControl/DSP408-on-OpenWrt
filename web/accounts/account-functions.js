import { t } from "./i18n.js";
import { PARAMETERS, policyOperation } from "./mapping-parameters.js";
import { displayDecimal } from "./settings-fields.js";
import { targetLabel } from "./surface-targets.js";

const inputs = ["InA", "InB", "InC", "InD"];
const outputs = Array.from({ length: 8 }, (_, i) => "Out" + (i + 1));
const bands = Array.from({ length: 9 }, (_, i) => i + 1);
const targets = new Map();
for (const [parameter, { selector }] of Object.entries(PARAMETERS)) {
  const values = selector === "input" ? inputs : selector === "band" ? bands : [null];
  for (const value of values) {
    const target = selector ? { parameter, [selector]: value } : { parameter };
    targets.set(policyOperation(target), Object.freeze(target));
  }
}

export function functionTarget(operation) {
  return targets.get(operation);
}

export function encodeFunctions(entries) {
  return entries.map(({ device, operation, channels, min, max }) =>
    [device, operation, channels.join(","), min, max].join("|")).join("\n");
}

function element(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function field(title, control) {
  const label = element("label");
  label.append(element("span", title), control);
  return label;
}

function allowedChannels(parameter, selector) {
  const { bank } = PARAMETERS[parameter];
  if (bank === "output" || (PARAMETERS[parameter].selector === "band" && Number(selector) === 9)) return outputs;
  // The FIR408 V0113P exposes compressors on inputs and limiters on outputs.
  if (bank === "input" || parameter.startsWith("compressor-")) return inputs;
  return [...inputs, ...outputs];
}

function selectOptions(select, pairs, selected) {
  select.replaceChildren(...pairs.map(([value, name]) => new Option(name, value)));
  if (selected !== undefined) select.value = String(selected);
}

function createBounds(key, value, parameter) {
  const spec = PARAMETERS[parameter];
  const control = element(spec.kind === "number" ? "input" : "select");
  control.dataset[key] = "";
  if (spec.kind === "number") {
    control.type = "number";
    control.inputMode = "decimal";
    control.required = true;
    control.step = "any";
    control.min = spec.min;
    control.max = spec.max;
    control.value = value;
  } else {
    const choices = spec.choices ?? (parameter === "phase" ? ["Normal polarity", "Inverted polarity"] : ["Off", "On"]);
    const options = choices.map((name, i) => [i, t(name)]);
    // The policy API also accepts a numeric bound between two discrete choices.
    if (!Number.isInteger(value)) options.push([value, String(value)]);
    selectOptions(control, options, value);
  }
  return control;
}

function createRow(entry, devices, tr, removeRow) {
  const row = element("details");
  row.className = "account-function";
  row.open = !entry;
  const summary = element("summary");
  const title = element("strong");
  const scope = element("span");
  summary.append(title, " ", scope);
  const fields = element("div");
  fields.className = "account-function-editor";
  row.append(summary, fields);
  row.addEventListener("invalid", () => { row.open = true; }, true);
  const remove = element("button", tr("Remove function"));
  remove.type = "button";
  remove.className = "button-secondary";
  remove.addEventListener("click", removeRow);
  const target = entry && functionTarget(entry.operation);
  // Retain assignments from a newer router when an older editor opens this account.
  if (entry && !target) {
    title.textContent = entry.operation;
    scope.textContent = [entry.device, entry.channels.join(", "), displayDecimal(entry.min) + " … " + displayDecimal(entry.max)].join(" · ");
    fields.append(remove);
    return { row, read: () => entry };
  }

  const device = element("select");
  device.dataset.functionDevice = "";
  device.required = true;
  const available = devices.filter(item => item.transport === "tcp");
  const displayDevice = item => devices.some(other => other.id !== item.id && other.label === item.label) ?
    item.label + " (" + item.id + ")" : item.label;
  const deviceOptions = available.map(item => [item.id, displayDevice(item)]);
  if (entry && !available.some(item => item.id === entry.device)) {
    const original = devices.find(item => item.id === entry.device);
    deviceOptions.push([entry.device, tr("{0} (unavailable)", original?.label ?? entry.device)]);
  }
  const showDevice = devices.length > 1 || (entry && !available.some(item => item.id === entry.device));
  if (deviceOptions.length !== 1) deviceOptions.unshift(["", tr("Choose a device")]);
  selectOptions(device, deviceOptions, entry?.device);
  const parameter = element("select");
  parameter.dataset.functionParameter = "";
  const groups = new Map();
  for (const [id, spec] of Object.entries(PARAMETERS)) {
    if (!groups.has(spec.group)) {
      const group = element("optgroup");
      group.label = t(spec.group);
      parameter.append(group);
      groups.set(spec.group, group);
    }
    groups.get(spec.group).append(new Option(t(spec.label), id));
  }
  parameter.value = target?.parameter ?? "gain";
  const selection = element("select");
  selection.dataset.functionSelector = "";
  const selectorField = field("", selection);
  const top = element("div");
  top.className = "account-function-fields";
  top.append(field(tr("Device"), device), field(t("Function"), parameter), selectorField);

  const channelSet = element("fieldset");
  const choices = element("div");
  choices.className = "function-channels";
  channelSet.append(element("legend", t("Channels")), choices);
  function checked() {
    return [...choices.querySelectorAll("input:checked")].map(input => input.value);
  }
  function showChannels(previous) {
    choices.replaceChildren(...allowedChannels(parameter.value, selection.value).map(id => {
      const box = element("input");
      box.type = "checkbox";
      box.value = id;
      box.checked = previous.includes(id);
      const label = element("label");
      label.className = "account-check";
      label.append(box, id);
      return label;
    }));
  }
  const limits = element("div");
  limits.className = "account-range-fields";
  let min, max;
  function showParameter(previous, initial) {
    const spec = PARAMETERS[parameter.value];
    selectorField.hidden = !spec.selector;
    if (spec.selector) {
      const values = spec.selector === "band" ? bands : inputs;
      selectorField.firstChild.textContent = t(spec.selector === "band" ? "PEQ band" : "Matrix input");
      selectOptions(selection, values.map(value => [value, value]), initial && target ? target[spec.selector] : values[0]);
    }
    showChannels(previous);
    min = createBounds("functionMin", initial ? entry?.min ?? spec.min : spec.min, parameter.value);
    max = createBounds("functionMax", initial ? entry?.max ?? spec.max : spec.max, parameter.value);
    const unit = spec.unit ? " (" + spec.unit + ")" : "";
    limits.replaceChildren(field(tr("Minimum") + unit, min), field(tr("Maximum") + unit, max));
  }
  function currentBinding() {
    const { selector } = PARAMETERS[parameter.value];
    const binding = { parameter: parameter.value };
    if (selector) binding[selector] = selection.value;
    return binding;
  }
  function updateSummary() {
    title.textContent = targetLabel(currentBinding());
    const boundLabel = control => control.selectedOptions?.[0]?.textContent ?? (displayDecimal(control.value) || "—");
    const lower = boundLabel(min), upper = boundLabel(max);
    const unit = PARAMETERS[parameter.value].unit;
    const range = (lower === upper ? lower : lower + " … " + upper) + (unit ? " " + unit : "");
    const dsp = showDevice ? device.selectedOptions[0]?.textContent : "";
    scope.textContent = [dsp, checked().join(", ") || tr("Choose channels"), range].filter(Boolean).join(" · ");
  }
  parameter.addEventListener("change", () => showParameter(checked(), false));
  selection.addEventListener("change", () => showChannels(checked()));
  // Selects dispatch input before their change handlers have rebuilt the dependent fields.
  row.addEventListener("change", updateSummary);
  limits.addEventListener("input", updateSummary);
  showParameter(entry?.channels ?? [], true);
  fields.append(top, channelSet, limits, remove);
  updateSummary();
  return {
    row, first: deviceOptions.length === 1 ? parameter : device,
    read(seen) {
      const channels = checked();
      const operation = policyOperation(currentBinding());
      const invalid = (control, message) => {
        control.setCustomValidity(tr(message));
        control.reportValidity();
        control.setCustomValidity("");
        return null;
      };
      if (!channels.length) return invalid(choices.querySelector("input"), "Choose at least one channel.");
      if (Number(min.value) > Number(max.value)) return invalid(min, "Minimum cannot exceed maximum.");
      for (const channel of channels) {
        const key = [device.value, operation, channel].join("|");
        if (seen.has(key)) return invalid(choices.querySelector('input[value="' + channel + '"]'), "This channel already has this function.");
        seen.add(key);
      }
      return { device: device.value, operation, channels, min: Number(min.value), max: Number(max.value) };
    },
  };
}

export function mountFunctions(root, add, tr) {
  let devices = [], rows = [];
  function append(entry) {
    const item = createRow(entry, devices, tr, () => {
      rows = rows.filter(row => row !== item);
      item.row.remove();
      add.focus();
    });
    root.append(item.row);
    rows.push(item);
    return item;
  }
  add.addEventListener("click", () => append().first.focus());
  return {
    setDevices(catalog) {
      devices = catalog;
      add.disabled = !devices.some(item => item.transport === "tcp");
    },
    edit(functions) {
      root.replaceChildren();
      rows = [];
      for (const entry of functions) append(entry);
    },
    read() {
      const entries = [], seen = new Set();
      for (const item of rows) {
        const entry = item.read(seen);
        if (!entry) return null;
        entries.push(entry);
      }
      return entries;
    },
  };
}

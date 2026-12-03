import { createFaderProfileStore } from "./assistant-faders.js";
import { compileMapping, MappingError } from "./fader-mapping.js";
import { locale, t } from "./i18n.js";
import { appendButton, button, element, feedback, makeField, numberField, option, status, trackUnappliedFields } from "./settings-fields.js";

const selected = "@selected";
const gain = "gain";
const threshold = "limiter-threshold";
const nodeTypes = {
  fader: "Fader", switch: "Switch", constant: "Constant", add: "Add", scale: "Scale",
  clamp: "Clamp", if: "If / then / else", compare: "Compare", and: "And", or: "Or", not: "Not",
};
const comparisonLabels = { lt: "<", lte: "≤", eq: "=", gte: "≥", gt: ">" };
const parameters = { [gain]: "Gain", [threshold]: "Limiter threshold" };
const resultLabels = {
  confirmed: "Confirmed", unchanged: "Unchanged", failed: "Failed", unverified: "Unverified", "not-sent": "Not sent",
};
const validationLabels = {
  "unknown-field": "{0} · Unknown field.",
  "invalid-type": "{0} · Invalid value type.",
  "invalid-value": "{0} · Invalid value.",
  "invalid-range": "{0} · Check the allowed range.",
  limit: "{0} · Too many items.",
  "duplicate-id": "{0} · Use a unique node ID.",
  "missing-reference": "{0} · A referenced node is missing.",
  cycle: "{0} · The node dependencies contain a cycle.",
  "type-mismatch": "{0} · The connected node has an incompatible type.",
  "duplicate-target": "{0} · This target already has a binding.",
  "unknown-control": "{0} · Unknown control.",
  "non-finite-result": "{0} · The calculation exceeded the numeric range.",
  "unsupported-version": "{0} · Profile version 1 is required.",
};
const offlineChannels = [
  ...["InA", "InB", "InC", "InD"].map(id => ({ id, label: id, parameters: [gain] })),
  ...Array.from({ length: 8 }, (_, index) => {
    const id = `Out${index + 1}`;
    return { id, label: id, parameters: [gain, threshold] };
  }),
];
const numberFormat = new Intl.NumberFormat(locale, { maximumSignificantDigits: 8 });
const deltaFormat = new Intl.NumberFormat(locale, { maximumSignificantDigits: 8, signDisplay: "exceptZero" });
const formatDb = (value, formatter = numberFormat) => value == null ? "—" : formatter.format(value) + " dB";
const title = node => node.label || node.id;
const pretty = profile => JSON.stringify(profile, null, 2) + "\n";

function blankProfile() {
  return { version: 1, name: t("Untitled profile"), nodes: [], bindings: [] };
}

function exampleProfile(channels) {
  const channel = [...channels, ...offlineChannels].find(item => item.parameters.includes(gain) &&
    item.parameters.includes(threshold)).id;
  return {
    version: 1, name: t("Gain and limiter example"),
    nodes: [{ id: "trim", type: "fader", label: t("Gain and limiter trim"), min: -12, max: 0, step: 0.1, initial: 0 }],
    bindings: [gain, threshold].map(parameter => ({ source: "trim", deviceId: selected, channel, parameter })),
  };
}

function errorText(error) {
  const key = error instanceof MappingError && validationLabels[error.code];
  return key ? t(key, error.path) : error.message;
}

function selectField(label, choices, value) {
  const field = makeField({ label: t(label), choices });
  field.field.value = value ?? field.field.options[1]?.value ?? "";
  return field;
}

function setChoices(field, choices, preferred) {
  field.replaceChildren(...choices.map(([value, name]) => option(value, name)));
  field.value = choices.some(([value]) => value === preferred) ? preferred : choices[0]?.[0] ?? "";
}

function textField(label, value, required = true, maxLength = 128) {
  const field = makeField({ label: t(label), type: "text", required, maxLength });
  field.field.value = value;
  return field;
}

function boolField(label, value) {
  const field = makeField({ label: t(label), type: "checkbox", required: false });
  field.field.checked = value;
  return field;
}

function inputFields(parent, type, node, choices) {
  const reads = new Map();
  function add(name, field, read = () => field.field.value) {
    parent.append(field.label);
    reads.set(name, read);
  }
  function number(name, label, fallback) {
    const field = makeField(numberField(t(label), undefined, undefined));
    field.field.value = node[name] ?? fallback;
    add(name, field, () => field.field.valueAsNumber);
  }
  function reference(name, label) {
    add(name, selectField(label, choices, node[name]));
  }
  function boolean(name, label) {
    const field = boolField(label, node[name] ?? false);
    add(name, field, () => field.field.checked);
  }
  if (type === "fader") {
    number("min", "Control minimum", -6);
    number("max", "Control maximum", 6);
    number("step", "Control step", 0.1);
    number("initial", "Initial value", 0);
  } else if (type === "switch") {
    boolean("initial", "Initially on");
  } else if (type === "constant") {
    const kind = selectField("Value type", [["number", t("Number")], ["boolean", t("Boolean")]],
      typeof node.value === "boolean" ? "boolean" : "number");
    const numeric = makeField(numberField(t("Value"), undefined, undefined));
    numeric.field.value = typeof node.value === "number" ? node.value : 0;
    const logical = boolField("Value", node.value === true);
    function syncValue() {
      numeric.label.hidden = kind.field.value !== "number";
      numeric.field.disabled = numeric.label.hidden;
      logical.label.hidden = !numeric.label.hidden;
    }
    kind.field.addEventListener("change", syncValue);
    syncValue();
    parent.append(kind.label, numeric.label, logical.label);
    reads.set("value", () => kind.field.value === "number" ? numeric.field.valueAsNumber : logical.field.checked);
  } else if (["add", "and", "or"].includes(type)) {
    const group = element("div", "fader-node-inputs");
    const inputs = [];
    function drawInputs() {
      group.replaceChildren();
      inputs.forEach((value, index) => {
        const row = element("div", "fader-node-input");
        const field = selectField(t("Input node {0}", index + 1), choices, value || undefined);
        inputs[index] = field.field.value;
        field.field.addEventListener("change", () => { inputs[index] = field.field.value; });
        row.append(field.label);
        const remove = appendButton(row, t("Remove"), () => {
          inputs.splice(index, 1);
          drawInputs();
          (group.querySelectorAll("select")[index] ?? group.querySelector("select")).focus();
        });
        remove.setAttribute("aria-label", t("Remove input {0}", index + 1));
        remove.disabled = inputs.length === 1;
        group.append(row);
      });
      appendButton(group, t("Add input"), () => {
        inputs.push("");
        drawInputs();
        group.querySelectorAll("select")[inputs.length - 1].focus();
      });
    }
    inputs.push(...(node.inputs ?? [""]));
    drawInputs();
    parent.append(group);
    reads.set("inputs", () => [...inputs]);
  } else if (type === "if") {
    reference("condition", "Condition");
    reference("then", "Then");
    reference("else", "Else");
  } else if (type === "compare") {
    reference("left", "Left operand");
    add("op", selectField("Comparison", Object.entries(comparisonLabels), node.op));
    reference("right", "Right operand");
  } else {
    reference("input", "Input node");
    if (type === "scale") number("factor", "Factor", 1);
    if (type === "clamp") {
      number("min", "Control minimum", -6);
      number("max", "Control maximum", 6);
    }
  }
  return () => Object.fromEntries([...reads].map(([key, read]) => [key, read()]));
}

function referenceList(node) {
  const refs = {
    add: ["inputs"], and: ["inputs"], or: ["inputs"], scale: ["input"], clamp: ["input"], not: ["input"],
    if: ["condition", "then", "else"], compare: ["left", "right"],
  };
  return (refs[node.type] ?? []).flatMap(field => node[field]);
}

function describeNode(node, nodes) {
  const refs = referenceList(node);
  const names = refs.slice(0, 3).map(id => title(nodes.get(id)));
  if (refs.length > names.length) names.push(t("{0} more inputs", refs.length - names.length));
  const type = t(nodeTypes[node.type]);
  return names.length ? type + " · " + names.join(" · ") : type;
}

function groupHeading(parent, label) {
  const section = element("section", "fader-editor-section");
  section.append(element("h3", "", t(label)));
  parent.append(section);
  return section;
}

function details(parent, label) {
  const panel = element("details", "fader-panel");
  panel.append(element("summary", "", t(label)));
  const content = element("div", "fader-panel-content");
  panel.append(content);
  parent.append(panel);
  return { panel, content };
}

function actions(...controls) {
  const row = element("div", "settings-actions");
  row.append(...controls);
  return row;
}

function editListRow(list, label, detail, edit, remove) {
  const item = element("li");
  const text = element("div", "fader-list-label");
  text.append(element("strong", "", label), element("small", "", detail));
  const controls = actions();
  appendButton(controls, t("Edit"), edit).setAttribute("aria-label", t("Edit {0}", label));
  appendButton(controls, t("Remove"), remove).setAttribute("aria-label", t("Remove {0}", label));
  item.append(text, controls);
  list.append(item);
}

function createProfileEditor(parent, { getProfile, getEnvironment, accept, replace }) {
  const { content } = details(parent, "Edit profile");
  const tools = groupHeading(content, "Profile");
  const profileName = textField("Profile name", "");
  const nameForm = element("form", "fader-profile-form");
  nameForm.append(profileName.label, button(t("Save name"), "submit"));
  nameForm.addEventListener("submit", event => {
    event.preventDefault();
    accept({ ...getProfile(), name: profileName.field.value.trim() });
  });
  const profileActions = actions();
  appendButton(profileActions, t("Load example"), () => replace(exampleProfile(getEnvironment().channels)));
  appendButton(profileActions, t("New profile"), () => replace(blankProfile()));
  tools.append(nameForm, profileActions);
  const result = status(tools);
  const mapping = createMappingEditor(content, { getProfile, getEnvironment, accept });
  return {
    result,
    render() {
      profileName.field.value = getProfile().name;
      mapping.render();
    },
    updateBindingEnvironment: mapping.updateBindingEnvironment,
  };
}

export function createMappingEditor(parent, { getProfile, getEnvironment, accept }) {
  const nodes = groupHeading(parent, "Mapping nodes");
  const nodeList = element("ul", "fader-edit-list");
  const nodeForm = element("form", "fader-form");
  const type = selectField("Node type", Object.entries(nodeTypes).map(([id, label]) => [id, t(label)]));
  const label = textField("Node label", "", false);
  const nodeFields = element("div", "fader-fields");
  const nodeInputs = element("div", "fader-fields");
  nodeFields.append(type.label, label.label, nodeInputs);
  const saveNode = button(t("Add node"), "submit");
  const nodeEdits = trackUnappliedFields(saveNode);
  const nodeActions = actions(saveNode);
  const cancelNode = appendButton(nodeActions, t("Cancel"), () => {
    configureNode();
    label.field.focus();
  });
  nodeForm.append(nodeFields, nodeActions);
  const nodeResult = status(nodeForm);
  nodes.append(nodeList, nodeForm);
  let nodeId;
  let readNodeFields;

  function nodeChoices(omit) {
    return getProfile().nodes.filter(node => node.id !== omit)
      .map(node => [node.id, `${title(node)} · ${t(nodeTypes[node.type])}`]);
  }

  function configureNode(node) {
    nodeId = node?.id;
    type.field.value = node?.type ?? "fader";
    label.field.value = node?.label ?? "";
    saveNode.textContent = t(nodeId ? "Save node" : "Add node");
    cancelNode.hidden = !nodeId;
    showNodeFields(node);
    nodeEdits.reset();
    feedback(nodeResult, "", "");
  }

  function showNodeFields(node = {}) {
    nodeInputs.replaceChildren();
    readNodeFields = inputFields(nodeInputs, type.field.value, node, nodeChoices(nodeId));
  }

  type.field.addEventListener("change", () => showNodeFields());
  nodeForm.addEventListener("submit", event => {
    event.preventDefault();
    const profile = getProfile();
    const id = nodeId ?? Array.from({ length: profile.nodes.length + 1 }, (_, index) => `node${index + 1}`)
      .find(candidate => !profile.nodes.some(node => node.id === candidate));
    const node = { id, type: type.field.value, ...readNodeFields() };
    if (label.field.value.trim()) node.label = label.field.value.trim();
    const next = nodeId ? profile.nodes.map(item => item.id === nodeId ? node : item) : [...profile.nodes, node];
    if (accept({ ...profile, nodes: next }, nodeResult)) label.field.focus();
  });

  const bindings = groupHeading(parent, "DSP bindings");
  const bindingList = element("ul", "fader-edit-list");
  const bindingForm = element("form", "fader-form");
  const source = selectField("Binding source", []);
  const device = selectField("DSP target", []);
  const channel = selectField("Target channel", []);
  const parameter = selectField("Target parameter", []);
  const bindingFields = element("div", "fader-fields");
  bindingFields.append(source.label, device.label, channel.label, parameter.label);
  const saveBinding = button(t("Add binding"), "submit");
  const bindingEdits = trackUnappliedFields(saveBinding);
  const bindingActions = actions(saveBinding);
  const cancelBinding = appendButton(bindingActions, t("Cancel"), () => {
    configureBinding();
    source.field.focus();
  });
  bindingForm.append(bindingFields, bindingActions);
  const bindingResult = status(bindingForm);
  bindings.append(bindingList, bindingForm);
  let bindingIndex;
  let targetChannels = [];

  function configureBinding(index) {
    bindingIndex = index;
    const binding = getProfile().bindings[index];
    setChoices(source.field, nodeChoices(), binding?.source);
    updateBindingEnvironment(binding);
    saveBinding.textContent = t(binding ? "Save binding" : "Add binding");
    saveBinding.disabled = !source.field.value;
    cancelBinding.hidden = !binding;
    bindingEdits.reset();
    feedback(bindingResult, "", "");
  }

  function deviceName(id) {
    const environment = getEnvironment();
    if (id === selected) return environment.deviceId ? environment.label : t("Selected DSP");
    return id === environment.deviceId ? environment.label : id;
  }

  function updateBindingEnvironment(preferred = { deviceId: device.field.value, channel: channel.field.value,
    parameter: parameter.field.value }) {
    const environment = getEnvironment();
    const choices = [[selected, t("Use currently selected DSP")]];
    const namedDevices = new Set([environment.deviceId, ...getProfile().bindings.map(item => item.deviceId)]);
    for (const id of namedDevices) {
      if (id && id !== selected) choices.push([id, deviceName(id)]);
    }
    setChoices(device.field, choices, preferred.deviceId);
    updateTargetChannels(preferred.channel, preferred.parameter);
    renderBindings();
  }

  function updateTargetChannels(preferredChannel, preferredParameter) {
    const environment = getEnvironment();
    const available = device.field.value === selected || device.field.value === environment.deviceId
      ? environment.channels : [];
    targetChannels = available.length ? [...available] : [...offlineChannels];
    const existing = getProfile().bindings[bindingIndex];
    if (existing?.deviceId === device.field.value) {
      const position = targetChannels.findIndex(item => item.id === existing.channel);
      if (position === -1) targetChannels.push({ id: existing.channel, label: existing.channel, parameters: [existing.parameter] });
      else if (!targetChannels[position].parameters.includes(existing.parameter)) {
        const channel = targetChannels[position];
        targetChannels[position] = { ...channel, parameters: [...channel.parameters, existing.parameter] };
      }
    }
    setChoices(channel.field, targetChannels.map(({ id, label }) => [id, label]), preferredChannel);
    updateTargetParameters(preferredParameter);
  }

  function updateTargetParameters(preferred) {
    const choices = targetChannels.find(item => item.id === channel.field.value)?.parameters ?? [];
    setChoices(parameter.field, choices.map(key => [key, t(parameters[key])]), preferred);
  }

  device.field.addEventListener("change", () => updateTargetChannels(channel.field.value, parameter.field.value));
  channel.field.addEventListener("change", () => updateTargetParameters(parameter.field.value));
  bindingForm.addEventListener("submit", event => {
    event.preventDefault();
    const profile = getProfile();
    const binding = { source: source.field.value, deviceId: device.field.value,
      channel: channel.field.value, parameter: parameter.field.value };
    const next = bindingIndex === undefined ? [...profile.bindings, binding] :
      profile.bindings.map((item, index) => index === bindingIndex ? binding : item);
    if (accept({ ...profile, bindings: next }, bindingResult)) source.field.focus();
  });

  function renderBindings() {
    const profile = getProfile();
    bindingList.replaceChildren();
    profile.bindings.forEach((binding, index) => {
      const from = title(profile.nodes.find(node => node.id === binding.source));
      const to = `${binding.channel} · ${t(parameters[binding.parameter])}`;
      editListRow(bindingList, to, `${from} → ${deviceName(binding.deviceId)}`, () => {
        configureBinding(index);
        source.field.focus();
      }, () => {
        if (accept({ ...profile, bindings: profile.bindings.filter(item => item !== binding) }, bindingResult)) {
          source.field.focus();
        }
      });
    });
  }

  function render() {
    const profile = getProfile();
    nodeList.replaceChildren();
    const nodeById = new Map(profile.nodes.map(node => [node.id, node]));
    for (const node of profile.nodes) {
      editListRow(nodeList, title(node), describeNode(node, nodeById), () => {
        configureNode(node);
        label.field.focus();
      }, () => {
        if (accept({ ...profile, nodes: profile.nodes.filter(item => item !== node) }, nodeResult)) label.field.focus();
      });
    }
    configureNode();
    configureBinding();
  }

  return { render, updateBindingEnvironment, pendingAction: () => nodeEdits.pendingAction() ?? bindingEdits.pendingAction() };
}

function createJsonEditor(parent, { getProfile, getRevision, accept }) {
  const { panel, content } = details(parent, "Profile JSON");
  panel.dataset.faderJson = "";
  const textarea = element("textarea", "fader-json");
  textarea.spellcheck = false;
  textarea.rows = 13;
  textarea.setAttribute("aria-label", t("Profile JSON"));
  textarea.dataset.faderJsonInput = "";
  const controls = actions();
  const load = appendButton(controls, t("Load JSON"), () => {
    let profile;
    try {
      profile = JSON.parse(textarea.value);
    } catch {
      invalid(t("Invalid JSON. Check the syntax and try again."));
      return;
    }
    if (draftRevision !== getRevision() && !window.confirm(t("The working profile changed. Replace it with this JSON draft?"))) return;
    if (!accept(profile, result, true)) textarea.setAttribute("aria-invalid", "true");
  });
  load.dataset.faderLoadJson = "";

  const file = element("input");
  file.type = "file";
  file.accept = ".json,application/json";
  file.hidden = true;
  appendButton(controls, t("Open JSON file"), () => file.click());
  let fileRevision = 0;
  file.addEventListener("change", async () => {
    const [selectedFile] = file.files;
    file.value = "";
    if (!selectedFile) return;
    const revision = ++fileRevision;
    const current = () => revision === fileRevision && textarea.isConnected;
    try {
      const text = await selectedFile.text();
      if (!current()) return;
      textarea.value = text;
      textarea.focus();
      changed();
    } catch {
      if (current()) invalid(t("Could not read the JSON file."));
    }
  });
  appendButton(controls, t("Download JSON"), () => {
    const profile = getProfile();
    const url = URL.createObjectURL(new Blob([pretty(profile)], { type: "application/json" }));
    const link = element("a");
    link.href = url;
    link.download = (profile.name.replace(/[\\/:*?"<>|]+/g, "-") || "faders") + ".json";
    content.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  const revert = appendButton(controls, t("Revert JSON edits"), () => {
    render(true);
    textarea.focus();
  });
  content.append(textarea, controls, file);
  const result = status(content);
  let reference;
  let draftRevision;

  function invalid(message) {
    textarea.setAttribute("aria-invalid", "true");
    feedback(result, "error", message);
  }

  function changed() {
    fileRevision++;
    const dirty = textarea.value !== reference;
    if (dirty && !textarea.hasAttribute("data-fader-draft")) draftRevision = getRevision();
    if (!dirty) draftRevision = undefined;
    textarea.toggleAttribute("data-fader-draft", dirty);
    load.disabled = revert.disabled = !dirty;
    textarea.removeAttribute("aria-invalid");
    feedback(result, "", "");
  }

  function render(force = false) {
    const dirty = textarea.hasAttribute("data-fader-draft");
    reference = pretty(getProfile());
    if (force || !dirty) {
      textarea.value = reference;
      changed();
    }
  }

  textarea.addEventListener("input", changed);
  return { render, dirty: () => textarea.hasAttribute("data-fader-draft") };
}

function createPreview(parent) {
  const scroller = element("div", "fader-preview-scroll");
  scroller.tabIndex = 0;
  scroller.setAttribute("role", "region");
  scroller.setAttribute("aria-label", t("Target preview"));
  const table = element("table", "fader-preview");
  table.dataset.faderPreview = "";
  table.setAttribute("aria-label", t("Target preview"));
  const tableHead = table.createTHead();
  const header = tableHead.insertRow();
  for (const label of ["DSP target", "Offset", "Baseline", "Requested", "Current", "Result"]) {
    const cell = element("th", "", t(label));
    cell.scope = "col";
    header.append(cell);
  }
  const body = table.createTBody();
  const empty = element("p", "fader-empty", t("No bindings yet."));
  scroller.append(table);
  parent.append(scroller, empty);
  return (entries, environment) => {
    scroller.hidden = entries.length === 0;
    empty.hidden = !scroller.hidden;
    body.replaceChildren();
    for (const entry of entries) {
      const row = body.insertRow();
      const target = element("th");
      target.scope = "row";
      const currentDevice = entry.deviceId === selected || entry.deviceId === environment.deviceId;
      const channel = currentDevice ? environment.channels.find(({ id }) => id === entry.channel) : undefined;
      const deviceName = currentDevice ? environment.label : entry.deviceId;
      target.append(element("span", "", channel?.label ?? entry.channel),
        element("small", "", `${t(parameters[entry.parameter])} · ${deviceName}`));
      row.append(target);
      for (const value of [formatDb(entry.offset, deltaFormat), formatDb(entry.baseline), formatDb(entry.requested),
        formatDb(entry.current), entry.state ? t(resultLabels[entry.state]) : "—"]) row.insertCell().textContent = value;
      if (entry.state) row.dataset.state = entry.state;
    }
  };
}

export function rangeControl(node, onInput, onChange, { positions = [] } = {}) {
  const input = element("input");
  Object.assign(input, { type: "range", min: node.min, max: node.max });
  const stepsFromMin = value => (value - node.min) / node.step;
  const onGrid = value => Math.abs(stepsFromMin(value) - Math.round(stepsFromMin(value))) < 1e-8;
  const canSnap = Number.isSafeInteger(Math.floor(stepsFromMin(node.max)));
  const useNativeStep = canSnap && onGrid(node.initial) && onGrid(node.max) && positions.every(onGrid);
  input.step = useNativeStep ? node.step : "any";
  input.addEventListener("input", () => {
    let value = input.valueAsNumber;
    if (canSnap && !useNativeStep && value > node.min && value < node.max && value !== node.initial) {
      value = Math.max(node.min, Math.min(node.max, node.min + Math.round(stepsFromMin(value)) * node.step));
      input.value = value;
    }
    onInput(value);
  });
  if (canSnap && !useNativeStep) {
    input.addEventListener("keydown", event => {
      const direction = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[event.key];
      if (!direction) return;
      event.preventDefault();
      const current = input.valueAsNumber;
      const step = stepsFromMin(current);
      const index = direction > 0 ? Math.floor(step + 1e-8) + 1 : Math.ceil(step - 1e-8) - 1;
      const value = Math.max(node.min, Math.min(node.max, node.min + index * node.step));
      input.value = value;
      if (value !== current) {
        onInput(value);
        onChange();
      }
    });
  }
  input.addEventListener("change", onChange);
  return input;
}

function createControl(node, values, onInput, onChange) {
  const label = element("label", "fader-control");
  const caption = element("span", "fader-control-name", title(node));
  const output = element("span", "fader-control-value");
  output.setAttribute("aria-hidden", "true");
  const input = node.type === "fader" ? rangeControl(node, applyValue, onChange) : element("input");
  if (node.type === "switch") {
    input.type = "checkbox";
    input.setAttribute("role", "switch");
    input.addEventListener("change", () => {
      applyValue(input.checked);
      onChange();
    });
  }
  input.dataset.faderControl = node.id;
  input.setAttribute("aria-label", title(node));
  label.append(caption, output, input);

  function displayValue() {
    const value = values[node.id];
    if (node.type === "fader") {
      output.textContent = numberFormat.format(value);
      input.setAttribute("aria-valuetext", output.textContent);
    } else output.textContent = t(value ? "On" : "Off");
  }

  function applyValue(value) {
    values[node.id] = value;
    displayValue();
    onInput();
  }

  function reset() {
    values[node.id] = node.initial;
    if (node.type === "fader") input.value = node.initial;
    else input.checked = node.initial;
    displayValue();
  }
  reset();
  return { element: label, input, reset };
}

export function mountFaders(root, runtime, profiles = createFaderProfileStore()) {
  const workspace = element("section", "fader-workspace");
  const header = element("header", "fader-header");
  const titleGroup = element("div");
  const profileName = element("p", "fader-profile-name");
  titleGroup.append(element("h2", "", t("Faders")), profileName);
  const liveActions = actions();
  const captureButton = appendButton(liveActions, t("Read DSP values"), capture);
  captureButton.dataset.faderCapture = "";
  const enableButton = appendButton(liveActions, t("Enable live"), enable);
  enableButton.dataset.faderEnable = "";
  const disableButton = appendButton(liveActions, t("Disable live"), () => {
    disarm();
    report("success", t("Live control disabled"));
  });
  disableButton.dataset.faderDisable = "";
  header.append(titleGroup, liveActions);
  workspace.append(header);
  const liveResult = status(workspace);
  const liveControls = element("div", "fader-controls");
  liveControls.setAttribute("aria-label", t("Virtual controls"));
  liveControls.setAttribute("role", "group");
  workspace.append(liveControls);
  const preview = element("section", "fader-targets");
  preview.append(element("h3", "", t("Target preview")),
    element("p", "fader-hint", t("Preview changes are relative to the profile’s initial values.")));
  workspace.append(preview);
  const drawPreview = createPreview(preview);
  const previewResult = status(preview);
  const editor = createProfileEditor(workspace, {
    getProfile: () => compiled.profile, getEnvironment: () => environment, accept,
    replace(profile) {
      if (!jsonEditor.dirty() || window.confirm(t("Discard JSON edits and replace the profile?"))) {
        accept(profile, editor.result, true);
      }
    },
  });
  const jsonEditor = createJsonEditor(workspace, { getProfile: () => compiled.profile, getRevision: () => profileRevision, accept });
  let environment = runtime.describe();
  let compiled = compileMapping(blankProfile());
  let initialOffsets = [];
  let controls = [];
  let values = Object.create(null);
  let phase = "idle";
  let busy = false;
  let validPreview = false;
  let generation = 0;
  let captured = [];
  let closed = false;
  let needsCapture = false;
  let profileRevision;
  let savingProfile = false;

  try {
    const saved = profiles.read();
    profileRevision = saved.revision;
    if (saved.profile) {
      const candidate = compileMapping(saved.profile);
      initialOffsets = candidate.evaluate();
      compiled = candidate;
    }
  } catch {
    feedback(editor.result, "error", t("Could not load the saved fader profile."));
  }

  function syncControls() {
    workspace.dataset.faderMode = phase;
    captureButton.hidden = phase === "live";
    captureButton.disabled = busy || !environment.deviceId || !compiled.profile.bindings.length;
    enableButton.hidden = phase !== "preview";
    enableButton.disabled = busy || !validPreview;
    disableButton.hidden = phase !== "live";
    disableButton.disabled = busy;
    for (const { input } of controls) input.disabled = busy;
    for (const panel of workspace.querySelectorAll(".fader-panel")) panel.inert = busy;
  }

  function report(state, message) {
    feedback(liveResult, state, message);
    syncControls();
  }

  function initialStatus() {
    const message = !environment.deviceId ? "No DSP selected" : "Reading the current DSP values prepares a live preview.";
    report("", t(message));
  }

  function disarm() {
    generation++;
    runtime.disarm();
    phase = "idle";
    busy = false;
    captured = [];
    syncControls();
    updatePreview();
  }

  function accept(profile, result = editor.result, replaceJson = false) {
    if (busy || closed) return false;
    let candidate, nextInitial, saveFailed;
    try {
      candidate = compileMapping(profile);
      nextInitial = candidate.evaluate();
    } catch (error) {
      feedback(result, "error", errorText(error));
      return false;
    }
    savingProfile = true;
    try {
      profileRevision = profiles.save(candidate.profile, profileRevision).revision;
    } catch (error) {
      if (error.code === "fader_profile_changed") {
        feedback(result, "error", error.message);
        return false;
      }
      saveFailed = true;
    } finally {
      savingProfile = false;
    }
    disarm();
    compiled = candidate;
    initialOffsets = nextInitial;
    needsCapture = false;
    renderProfile(replaceJson);
    initialStatus();
    if (saveFailed) {
      feedback(result, "error", t("Could not save this profile in the browser. Download the JSON to keep it."));
    } else {
      feedback(result, "success", t("Profile saved in this browser."));
    }
    return true;
  }

  function renderProfile(replaceJson = false) {
    profileName.textContent = compiled.profile.name;
    values = Object.create(null);
    controls = compiled.controls.map(node => createControl(node, values, move, commit));
    liveControls.replaceChildren(...controls.map(control => control.element));
    if (!controls.length) {
      liveControls.append(element("p", "fader-empty", t("No virtual controls. Add a fader or switch in the profile editor.")));
    }
    editor.render();
    jsonEditor.render(replaceJson);
    syncControls();
    updatePreview();
  }

  function move() {
    if (busy || closed) return;
    updatePreview();
    if (phase === "live" && liveResult.dataset.state === "success") report("", t("Live control active"));
  }

  function updatePreview() {
    let outputs = initialOffsets.map(entry => ({ ...entry, offset: undefined }));
    let rows;
    validPreview = false;
    try {
      outputs = compiled.evaluate(values).map((entry, index) => {
        const offset = entry.offset - initialOffsets[index].offset;
        if (!Number.isFinite(offset)) {
          throw new MappingError(`bindings[${index}]`, "non-finite-result", "Offset exceeds the numeric range.");
        }
        return { ...entry, offset };
      });
      rows = phase === "idle" ? outputs : runtime.preview(outputs);
      validPreview = true;
      feedback(previewResult, "", "");
    } catch (error) {
      if (error.code === "fader-stale") {
        disarm();
        report("error", t("Live control suspended. {0}", error.message));
        return;
      }
      rows = outputs.map((entry, index) => ({
        ...captured[index], ...entry, state: error.target?.channel === entry.channel &&
          error.target?.parameter === entry.parameter ? "not-sent" : undefined,
      }));
      feedback(previewResult, "error", errorText(error));
    }
    drawPreview(rows, environment);
    enableButton.disabled = busy || !validPreview;
    return validPreview ? outputs : undefined;
  }

  function enable() {
    if (closed || busy || phase !== "preview" || !validPreview) return;
    const hadFocus = document.activeElement === enableButton;
    for (const control of controls) control.reset();
    if (!updatePreview()) return;
    phase = "live";
    report("success", t("Live control active"));
    if (hadFocus) disableButton.focus({ preventScroll: true });
  }

  async function capture() {
    if (closed || busy || phase === "live" || !environment.deviceId || !compiled.profile.bindings.length) return;
    const hadFocus = document.activeElement === captureButton;
    const token = ++generation;
    phase = "idle";
    busy = true;
    captured = [];
    report("pending", t("Reading DSP values…"));
    try {
      const entries = await runtime.capture(compiled.profile.bindings);
      if (closed || token !== generation) return;
      captured = entries;
      for (const control of controls) control.reset();
      busy = false;
      phase = "preview";
      needsCapture = false;
      if (updatePreview()) {
        report("success", t("Preview active. Enable live control to send changes when you release a fader or toggle a switch."));
      } else if (phase === "preview") report("", "");
    } catch (error) {
      if (closed || token !== generation) return;
      disarm();
      report("error", errorText(error));
    } finally {
      if (hadFocus && !closed && document.activeElement === document.body) {
        const next = phase === "preview" && validPreview ? enableButton : captureButton;
        next.focus({ preventScroll: true });
      }
    }
  }

  async function commit() {
    if (closed || busy || phase !== "live") return;
    const outputs = updatePreview();
    if (!outputs) return;
    const token = generation;
    const focused = document.activeElement;
    busy = true;
    report("pending", t("Writing fader changes…"));
    try {
      const result = await runtime.apply(outputs);
      if (closed || token !== generation) return;
      busy = false;
      if (result.suspended) {
        runtime.disarm();
        phase = "idle";
        captured = [];
        needsCapture = true;
        report("error", t("Live control suspended. {0}", result.error || t("Read the DSP values again to resume.")));
      } else {
        captured = result.entries;
        report("success", t("Fader changes verified"));
      }
      drawPreview(result.entries, environment);
    } catch (error) {
      if (closed || token !== generation) return;
      disarm();
      needsCapture = true;
      report("error", t("Live control suspended. {0}", errorText(error)));
    } finally {
      if (!closed && liveControls.contains(focused) && document.activeElement === document.body) {
        focused.focus({ preventScroll: true });
      }
    }
  }

  function sync() {
    if (closed) return;
    const next = runtime.describe();
    const changed = environment.deviceId !== next.deviceId || environment.identity !== next.identity;
    if (JSON.stringify(environment) === JSON.stringify(next)) return;
    environment = next;
    editor.updateBindingEnvironment();
    if (changed) {
      const wasEngaged = phase !== "idle" || busy;
      disarm();
      needsCapture ||= wasEngaged;
      if (needsCapture) report("error", t("DSP changed. Read its values again to enable live control."));
      else initialStatus();
    } else updatePreview();
  }

  root.replaceChildren(workspace);
  renderProfile(true);
  initialStatus();
  const unsubscribe = runtime.subscribe?.(sync);
  const unsubscribeProfiles = profiles.subscribe(() => {
    if (closed || savingProfile) return;
    try {
      const saved = profiles.read();
      if (saved.revision === profileRevision) return;
      const candidate = compileMapping(saved.profile ?? blankProfile());
      const offsets = candidate.evaluate();
      disarm();
      profileRevision = saved.revision;
      compiled = candidate;
      initialOffsets = offsets;
      renderProfile();
      initialStatus();
    } catch {
      disarm();
      feedback(editor.result, "error", t("Could not load the saved fader profile."));
    }
  });
  const dispose = () => {
    closed = true;
    generation++;
    unsubscribe?.();
    unsubscribeProfiles();
    runtime.disarm();
    workspace.remove();
  };
  dispose.sync = sync;
  return dispose;
}

import { faderPrecision } from "./fader-precision.js";
import { dbInRange } from "./db-steps.js";
import { locale, t } from "./i18n.js";
let fieldId = 0;
const gainPrecision = new WeakMap();
const dbPreviews = new WeakMap();
const decimalSeparator = new Intl.NumberFormat(locale).formatToParts(1.1).find(({ type }) => type === "decimal").value;

// Keep the DSP precision, including significant trailing zeros, in display-only values.
export function displayDecimal(value) {
  return String(value).replace(".", decimalSeparator);
}

export const numberField = (label, min, max, step = "any") => ({ label, type: "number", min, max, step });
export const selectField = (label, choices) => ({ label, choices });
export const directChoiceField = (label, choices) => ({ label, choices, directChoice: true });
export const gainRange = numberField(t("Gain (dB)"), -60, 12, 0.1);
export const firTapCount = 512;

// The original editors give each stored gain word one fader position.
export function gainAtPosition(position) {
  return position <= 80 ? position / 2 - 60 : (position - 280) / 10;
}

export function gainPosition(db) {
  const scale = db <= -20 ? 2 : 10;
  const lower = Math.floor(db * scale);
  const step = db >= (lower + 0.5) / scale ? lower + 1 : lower;
  return step + (scale === 2 ? 120 : 280);
}

export function configureGainSlider(slider) {
  Object.assign(slider, { type: "range", min: 0, max: 400, step: 1 });
  slider.dataset.gainSlider = "";
}

export function addGainPrecision(parent, slider, label) {
  const precision = faderPrecision(slider, { label, step: 1, zeroLabel: "0 dB",
    valueAt: gainAtPosition, positionFor: gainPosition });
  parent.append(precision.group);
  gainPrecision.set(slider, precision);
  return precision;
}

export function showGainSliderValue(slider) {
  const value = displayDecimal(gainAtPosition(Number(slider.value)).toFixed(1)) + " dB";
  slider.setAttribute("aria-valuetext", value);
  gainPrecision.get(slider)?.sync();
  if (slider.parentElement?.classList.contains("strip-fader-field")) {
    slider.parentElement.style.setProperty("--fader-position", 100 * slider.value / slider.max + "%");
  }
  const output = slider.nextElementSibling;
  if (output?.tagName === "OUTPUT") output.textContent = value;
}

export function element(tag, className, content) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content !== undefined) node.textContent = content;
  return node;
}

export function status(parent, className = "control-feedback") {
  const node = element("p", className);
  node.setAttribute("role", "status");
  parent.append(node);
  return node;
}

export function feedback(node, state, message) {
  if (node.dataset.state !== state) node.dataset.state = state;
  if (node.textContent !== message) node.textContent = message;
}

export function button(label, type = "button", icon) {
  const node = element("button", "", label);
  node.type = type;
  if (icon) node.dataset.icon = icon;
  return node;
}

// These forms apply their fields only when the user submits the corresponding action.
export function trackUnappliedFields(submit) {
  let baseline;
  const values = () => JSON.stringify(Array.from(submit.form.querySelectorAll("input, select, textarea"),
    field => field.type === "checkbox" ? field.checked : field.value));
  return {
    reset() { baseline = values(); },
    pendingAction() { return baseline !== undefined && baseline !== values() ? submit : undefined; },
  };
}

export function submitOnChange(form, fields, options) {
  fields.addEventListener("change", () => {
    if (!fields.disabled && form.checkValidity()) form.requestSubmit();
  }, options);
  fields.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing || event.target.tagName !== "INPUT" || fields.disabled) return;
    event.preventDefault();
    form.requestSubmit();
  }, options);
}

export function option(value, label = value) {
  return new Option(label, value);
}

function choiceParts(choice) {
  return Array.isArray(choice) ? choice : [choice, t(choice)];
}

export function controlCard(parent, title) {
  const panel = element("section", "control-card");
  panel.append(element("h3", "", title));
  parent.append(panel);
  return panel;
}

export function sameNumericInput(field, first, second) {
  if (first === second) return true;
  if (first === "" || second === "" || Number(first) !== Number(second)) return false;
  const preview = dbPreviews.get(field);
  return !preview || preview.spec.storedDb(first) === preview.spec.storedDb(second) &&
    dbInRange(first, preview.spec.min, preview.spec.max) === dbInRange(second, preview.spec.min, preview.spec.max);
}

export function updateDbPreview(field) {
  const preview = dbPreviews.get(field);
  if (!preview) return;
  const { value } = field;
  const inRange = dbInRange(value, preview.spec.min, preview.spec.max);
  const stored = inRange ? preview.spec.storedDb(value) : NaN;
  preview.syncDb?.(stored);
  let error = "";
  if (value && !inRange) error = t("Enter a value from {0} to {1} dB.", preview.spec.min, preview.spec.max);
  else if (inRange && !Number.isFinite(stored)) error = t("Enter a whole number of dB.");
  field.setCustomValidity(error);
  const visible = Number.isFinite(stored) && !dbInRange(value, stored, stored);
  preview.output.hidden = !visible;
  preview.output.textContent = visible ? t("DSP step · {0} dB", displayDecimal((stored || 0).toFixed(1))) : "";
}

export function makeField(spec, syncDb) {
  const label = element(spec.directChoice ? "div" : "label", "field");
  const caption = element("span", "", spec.label);
  caption.id = `setting-label-${++fieldId}`;
  label.append(caption);
  if (spec.directChoice) {
    const choices = element("div", "setting-choices");
    choices.setAttribute("role", "group");
    choices.setAttribute("aria-labelledby", caption.id);
    const buttons = spec.choices.map((choice) => {
      const [value, text] = choiceParts(choice);
      const control = button(text, "submit");
      control.value = value;
      return control;
    });
    choices.append(...buttons);
    const field = element("input");
    field.type = "hidden";
    label.append(field, choices);
    const showSelected = (value) => {
      for (const control of buttons) control.setAttribute("aria-pressed", String(control.value === value));
    };
    return { label, field, showSelected };
  }
  const field = element(spec.choices ? "select" : "input");
  field.setAttribute("aria-labelledby", caption.id);
  field.required = spec.required !== false;
  if (spec === gainRange) {
    caption.dataset.icon = "gain";
    configureGainSlider(field);
    const output = element("output", "gain-draft");
    output.setAttribute("aria-hidden", "true");
    label.append(field, output);
    field.addEventListener("input", () => showGainSliderValue(field));
    showGainSliderValue(field);
    return { label, field };
  }
  if (spec.choices) {
    const placeholder = option("", t("Select an option"));
    placeholder.disabled = true;
    field.append(placeholder, ...spec.choices.map((choice) => option(...choiceParts(choice))));
  } else {
    field.type = spec.type;
    for (const attribute of ["min", "max", "step", "pattern", "maxLength"]) {
      if (spec[attribute] !== undefined) field[attribute] = spec[attribute];
    }
    if (spec.type === "number") field.inputMode = spec.step === 1 || spec.step === 32 ? "numeric" : "decimal";
  }
  label.append(field);
  if (spec.storedDb) {
    const output = element("output");
    output.hidden = true;
    output.id = `db-step-${fieldId}`;
    field.setAttribute("aria-describedby", output.id);
    dbPreviews.set(field, { spec, output, syncDb });
    field.addEventListener("input", () => updateDbPreview(field));
    label.append(output);
  }
  return { label, field };
}

export function readOnlyValues(panel, specs, values, fieldOrder) {
  const details = element("dl", "control-values");
  const groups = [];
  const updateFields = specs.map((spec) => {
    const group = element("div");
    const output = element("dd");
    group.append(element("dt", "", spec.label), output);
    groups.push(group);
    const choices = spec.choices?.map(choiceParts);
    return (value) => {
      const label = choices?.find(([key]) => key === value)?.[1];
      const text = String(label ?? (value === "" || value == null ? "—" : value));
      const displayed = spec.type === "number" ? displayDecimal(text) : text;
      if (output.textContent !== displayed) output.textContent = displayed;
    };
  });
  details.append(...(fieldOrder ? fieldOrder.map(index => groups[index]) : groups));
  const update = (actual) => updateFields.forEach((render, index) => render(actual[index]));
  update(values);
  panel.append(details);
  return update;
}

export function appendButton(parent, label, onClick, icon) {
  const control = button(label, "button", icon);
  control.addEventListener("click", onClick);
  parent.append(control);
  return control;
}

export function errorCard(panel, error) {
  feedback(status(panel), "error", t("Read failed · {0}", error.message));
}

export function channelLabel(channels, id) {
  const reported = channels.get(id)?.name;
  const name = typeof reported === "string" ? reported.trim() : "";
  return name && name !== id ? `${id} · ${name}` : id;
}

export function reloadButton(parent, onReload) {
  const actions = element("div", "settings-actions");
  const refresh = appendButton(actions, t("Refresh values"), onReload);
  refresh.className = "icon-only";
  refresh.dataset.icon = "refresh";
  refresh.title = refresh.textContent;
  parent.append(actions);
}

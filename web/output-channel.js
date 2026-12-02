import { t } from "./i18n.js";
import { button, displayDecimal, element, gainAtPosition, gainPosition, makeField } from "./settings-fields.js";

function outputGain(spec, version) {
  const { label, field } = makeField(spec);
  const control = element("div", "field output-gain-field");
  control.append(...label.children);
  const lane = element("div", "output-fader-lane");
  const rail = element("div", "output-fader-rail");
  const knob = element("span", "output-fader-knob");
  rail.append(knob);
  lane.append(rail);
  const scale = element("div", "output-fader-scale");
  for (const db of [-60, -20, -12, 0, 12]) {
    const tick = element("span", "", db > 0 ? "+" + db : String(db));
    tick.style.left = gainPosition(db) / 4 + "%";
    scale.append(tick);
  }
  const preview = element("span", "output-drag-value");
  preview.hidden = true;
  for (const node of [lane, scale, preview]) node.setAttribute("aria-hidden", "true");
  control.append(lane, scale, preview);
  let drag;
  function cancel() {
    drag = undefined;
    preview.hidden = true;
    control.style.removeProperty("--drag-position");
  }
  lane.addEventListener("pointerdown", event => {
    if (!event.isPrimary || event.button !== 0 || drag || field.matches(":disabled")) return;
    const rect = rail.getBoundingClientRect();
    const x = rect.left + rect.width * Number(field.value) / Number(field.max);
    const offset = event.clientX - x;
    const onKnob = Math.abs(offset) <= knob.offsetWidth / 2;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, rect, onKnob, offset: onKnob ? offset : 0,
      initial: field.value, version: version(), moving: false };
    lane.setPointerCapture(event.pointerId);
    if (event.pointerType === "mouse") field.focus({ preventScroll: true });
  });
  const position = x => Math.max(0, Math.min(Number(field.max),
    Math.round((x - drag.rect.left - drag.offset) / drag.rect.width * Number(field.max))));
  lane.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    const dx = Math.abs(event.clientX - drag.x), dy = Math.abs(event.clientY - drag.y);
    if (!drag.moving && Math.max(dx, dy) < 6) return;
    if (!drag.moving && dy >= dx) return cancel();
    drag.moving = true;
    const next = position(event.clientX);
    control.style.setProperty("--drag-position", next / 4 + "%");
    preview.textContent = displayDecimal(gainAtPosition(next).toFixed(1)) + " dB";
    preview.hidden = false;
  });
  lane.addEventListener("pointerup", event => {
    if (drag?.id !== event.pointerId) return;
    const next = drag.onKnob && !drag.moving ? Number(drag.initial) : position(event.clientX);
    const valid = !field.matches(":disabled") && field.value === drag.initial && version() === drag.version;
    cancel();
    if (!valid || next === Number(field.value)) return;
    field.value = next;
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    lane.addEventListener(type, event => { if (drag?.id === event.pointerId) cancel(); });
  }
  return { label: control, field };
}

function outputMute() {
  const label = element("div", "setting-choices output-mute");
  const field = element("input");
  field.type = "hidden";
  const toggle = button("", "submit");
  toggle.setAttribute("aria-label", t("Mute"));
  label.append(field, toggle);
  return { label, field, showSelected(value) {
    const muted = value === "on";
    toggle.value = muted ? "off" : "on";
    toggle.setAttribute("aria-pressed", String(muted));
    toggle.dataset.icon = muted ? "mute" : "speaker";
    toggle.textContent = muted ? t("Muted") : t("Sound on");
  } };
}

function outputName(spec, setName) {
  const { label: editor, field } = makeField(spec);
  const label = element("div", "output-name-control");
  const edit = button("✎");
  edit.title = t("Rename channel");
  edit.setAttribute("aria-label", edit.title);
  editor.hidden = true;
  label.append(edit, editor);
  let confirmed;
  edit.addEventListener("click", () => {
    edit.hidden = true;
    editor.hidden = false;
    field.focus();
    field.select();
  });
  function close() {
    editor.hidden = true;
    edit.hidden = false;
  }
  field.addEventListener("blur", () => {
    if (field.validity.valid) close();
  });
  field.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      field.value = confirmed;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      close();
      edit.focus();
    } else if (event.key === "Enter" && field.reportValidity()) {
      // Blur commits a changed text field through the standard form once.
      event.preventDefault();
      event.stopPropagation();
      field.blur();
      if (!edit.matches(":disabled")) edit.focus();
    }
  });
  return { label, field, showSelected(value) { confirmed = value; setName(value); } };
}

export function createOutputStrip(root, channel, version) {
  root.classList.add("output-strip");
  const header = element("header", "output-header");
  const identity = element("div", "output-identity");
  const port = element("span", "output-port", channel);
  port.dataset.icon = "output";
  const title = element("h3", "output-name", channel);
  const nameRow = element("div", "output-name-row");
  nameRow.append(title);
  identity.append(port, nameRow);
  header.append(identity);
  const parameters = element("div", "output-parameters");
  root.append(header, parameters);

  function setName(name) {
    const named = typeof name === "string" && name.trim() && name !== channel;
    const text = named ? name : channel;
    if (title.textContent !== text) title.textContent = text;
    port.hidden = !named;
  }
  return {
    setName,
    place(panel, op) {
      if (op === "mute") header.append(panel);
      else if (op === "name") nameRow.append(panel);
      else if (op === "gain") root.insertBefore(panel, parameters);
      else parameters.append(panel);
    },
    control(op, spec) {
      if (op === "mute") return outputMute();
      if (op === "gain") return outputGain(spec, version);
      if (op === "name") return outputName(spec, setName);
      return makeField(spec);
    },
  };
}

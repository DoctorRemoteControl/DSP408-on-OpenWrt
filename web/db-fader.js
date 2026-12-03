import { t } from "./i18n.js";
import { addGainPrecision, displayDecimal, element, gainAtPosition, gainPosition, makeField } from "./settings-fields.js";

function addFaderTrack(control, field, ticks, positionForDb, dbForPosition, version) {
  const min = Number(field.min), max = Number(field.max), step = Number(field.step);
  const fraction = value => (value - min) / (max - min);
  const lane = element("div", "strip-fader-lane");
  const rail = element("div", "strip-fader-rail");
  const knob = element("span", "strip-fader-knob");
  rail.append(knob);
  lane.append(rail);
  const scale = element("div", "strip-fader-scale");
  for (const db of ticks) {
    const tick = element("span", "", db > 0 ? "+" + db : String(db));
    tick.style.left = 100 * fraction(positionForDb(db)) + "%";
    scale.append(tick);
  }
  const preview = element("span", "strip-drag-value");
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
    const x = rect.left + rect.width * fraction(Number(field.value));
    const offset = event.clientX - x;
    const onKnob = Math.abs(offset) <= knob.offsetWidth / 2;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, rect, onKnob, offset: onKnob ? offset : 0,
      initial: field.value, version: version(), moving: false };
    lane.setPointerCapture(event.pointerId);
    if (event.pointerType === "mouse") field.focus({ preventScroll: true });
  });
  const position = x => {
    const ratio = Math.max(0, Math.min(1, (x - drag.rect.left - drag.offset) / drag.rect.width));
    return min + Math.round(ratio * (max - min) / step) * step;
  };
  lane.addEventListener("pointermove", event => {
    if (drag?.id !== event.pointerId) return;
    const dx = Math.abs(event.clientX - drag.x), dy = Math.abs(event.clientY - drag.y);
    if (!drag.moving && Math.max(dx, dy) < 6) return;
    if (!drag.moving && dy >= dx) return cancel();
    drag.moving = true;
    const next = position(event.clientX);
    control.style.setProperty("--drag-position", 100 * fraction(next) + "%");
    preview.textContent = displayDecimal(dbForPosition(next).toFixed(1)) + " dB";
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
}

// Gain uses the hardware's non-linear steps. Threshold uses its own linear dB scale.
export function gainFader(spec, version) {
  const { label, field } = makeField(spec);
  const control = element("div", "field strip-fader-field");
  control.append(...label.children);
  addFaderTrack(control, field, [-60, -20, -12, 0, 12], gainPosition, gainAtPosition, version);
  addGainPrecision(control, field, spec.label);
  return { label: control, field };
}

export function thresholdFader(spec, version) {
  const control = element("div", "field strip-fader-field threshold-fader");
  const slider = element("input");
  Object.assign(slider, { type: "range", min: spec.min, max: spec.max, step: 0.5 });
  slider.setAttribute("aria-label", t("Threshold fader"));
  const { label, field } = makeField(spec, stored => {
    if (!Number.isFinite(stored)) return;
    slider.value = String(stored);
    slider.setAttribute("aria-valuetext", displayDecimal(stored.toFixed(1)) + " dB");
    control.style.setProperty("--fader-position", 100 * (stored - spec.min) / (spec.max - spec.min) + "%");
  });
  const caption = label.firstElementChild;
  label.htmlFor = field.id = caption.id + "-value";
  label.className = "threshold-value";
  control.append(caption, label, slider);
  slider.addEventListener("input", event => {
    event.stopPropagation();
    field.value = slider.value;
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const ticks = [-90, -60, -30, 0];
  if (spec.max > 0) ticks.push(spec.max);
  addFaderTrack(control, slider, ticks, db => db, position => position, version);
  return { label: control, field };
}

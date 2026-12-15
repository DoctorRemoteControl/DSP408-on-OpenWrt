import { t } from "./i18n.js";

// The slider owns the current position. Buttons and typed values use the same commit path.
export function faderPrecision(slider, { label, step, zeroLabel, valueAt = value => value,
  positionFor = value => value, mixed = () => false }) {
  const group = document.createElement("div");
  group.className = "fader-precision";
  const min = Number(slider.min), max = Number(slider.max);
  const number = document.createElement("input");
  Object.assign(number, { type: "number", required: true, inputMode: "decimal", step: "any", min: valueAt(min), max: valueAt(max) });
  let editingFrom;

  function setPosition(position) {
    if (slider.matches(":disabled")) return;
    editingFrom = undefined;
    slider.value = Math.max(min, Math.min(max, position));
    slider.dispatchEvent(new Event("input", { bubbles: true }));
    slider.dispatchEvent(new Event("change", { bubbles: true }));
    sync();
  }
  function nudge(direction) {
    const start = editingFrom === slider.value && number.validity.valid
      ? positionFor(number.valueAsNumber) : slider.valueAsNumber;
    const index = (start - min) / step;
    const next = direction > 0 ? Math.floor(index + 1e-8) + 1 : Math.ceil(index - 1e-8) - 1;
    setPosition(Number((min + next * step).toPrecision(15)));
  }
  function button(text, action) {
    const node = document.createElement("button");
    node.type = "button";
    node.textContent = text;
    node.addEventListener("click", action);
    return node;
  }
  const down = button("−", () => nudge(-1));
  const up = button("+", () => nudge(1));
  const zero = button(zeroLabel, () => setPosition(positionFor(0)));
  zero.hidden = Number(number.min) > 0 || Number(number.max) < 0;
  group.append(down, number, up, zero);

  function rename(name) {
    number.setAttribute("aria-label", t("Value for {0}", name));
    down.setAttribute("aria-label", t("Decrease {0}", name));
    up.setAttribute("aria-label", t("Increase {0}", name));
  }
  function sync() {
    number.disabled = zero.disabled = slider.disabled;
    down.disabled = slider.disabled || mixed() || slider.valueAsNumber <= min;
    up.disabled = slider.disabled || mixed() || slider.valueAsNumber >= max;
    if (editingFrom === undefined) number.value = mixed() ? "" : String(valueAt(slider.valueAsNumber));
  }
  function finish(report) {
    if (editingFrom === undefined) return;
    if (number.validity.valid && editingFrom === slider.value && !slider.matches(":disabled")) {
      setPosition(positionFor(number.valueAsNumber));
    } else if (report && !number.validity.valid) {
      number.reportValidity();
    } else {
      editingFrom = undefined;
      sync();
    }
  }
  number.addEventListener("input", event => {
    event.stopPropagation();
    editingFrom ??= slider.value;
  });
  number.addEventListener("change", event => event.stopPropagation());
  // A pointer click on a precision button replaces the draft in one gesture.
  // Keep focus until the click so blur cannot send an intermediate DSP value.
  group.addEventListener("pointerdown", event => {
    if (event.button === 0 && event.target.tagName === "BUTTON" && document.activeElement === number) {
      event.preventDefault();
    }
  });
  number.addEventListener("blur", event => {
    if (event.relatedTarget === slider) editingFrom = undefined;
    finish(false);
    sync();
  });
  number.addEventListener("keydown", event => {
    if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Enter") return finish(true);
    editingFrom = undefined;
    sync();
  });
  rename(label);
  sync();
  return { group, sync, rename };
}

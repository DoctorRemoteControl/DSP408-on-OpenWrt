import { t } from "./i18n.js";
import { element } from "./settings-fields.js";

let directoryId = 0;

export function presetAction(button, icon) {
  button.classList.add("preset-action");
  button.dataset.icon = icon;
  button.title = button.textContent;
  return button;
}

export function createPresetDirectory(select) {
  const root = element("section", "preset-directory");
  root.setAttribute("aria-label", t("Preset directory"));
  root.hidden = true;
  const scroll = element("div", "preset-list-scroll");
  const table = element("table", "preset-table");
  const header = table.createTHead().insertRow();
  for (const title of [t("Preset"), t("Stored name"), t("Status")]) {
    const column = element("th", "", title);
    column.scope = "col";
    header.append(column);
  }
  const body = table.createTBody();
  scroll.append(table);
  root.append(scroll);
  const group = "preset-choice-" + ++directoryId;
  let entries = [];

  function sync() {
    for (const { radio, row } of entries) {
      radio.checked = radio.value === select.value;
      radio.disabled = select.disabled;
      row.dataset.selected = String(radio.checked);
    }
  }

  function update(rows, activeSlot) {
    const focused = root.contains(document.activeElement) ? document.activeElement.value : undefined;
    root.querySelector(".preset-factory")?.remove();
    body.replaceChildren();
    entries = [];
    for (const { slot, name, available } of rows) {
      const factory = slot === "F00";
      const row = factory ? element("label", "preset-slot preset-factory") : element("tr", "preset-slot");
      const radio = element("input", "preset-radio");
      radio.type = "radio";
      radio.name = group;
      radio.value = slot;
      const active = slot === activeSlot;
      const availability = factory || available === true ? "available" : available === false ? "empty" : "unknown";
      const storedName = factory ? t("Factory preset") : name || (availability === "empty" ? "—" : name === "" ? t("(unnamed)") : t("Unknown"));
      const info = availability === "empty" ? t("Empty") : availability === "unknown" ? t("Availability unknown") : t("Available");
      const id = element(factory ? "span" : "th", "preset-slot-id");
      if (!factory) id.scope = "row";
      id.append(radio, element("span", "", slot));
      const caption = element(factory ? "span" : "td", "preset-slot-name", storedName);
      const state = element(factory ? "span" : "td", "preset-slot-state");
      if (active) state.append(element("span", "preset-active", t("Active")));
      if (!factory) state.append(element("span", "preset-availability", info));
      row.dataset.slot = slot;
      row.dataset.availability = availability;
      row.dataset.active = String(active);
      radio.setAttribute("aria-label", [slot, storedName, active && t("Active"), !factory && info].filter(Boolean).join(" · "));
      radio.addEventListener("change", () => {
        if (select.disabled || !radio.checked) return;
        select.value = slot;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      row.append(id, caption, state);
      if (factory) root.insertBefore(row, scroll);
      else {
        row.addEventListener("click", event => {
          if (event.target !== radio && !radio.disabled) radio.click();
        });
        body.append(row);
      }
      entries.push({ radio, row });
    }
    root.hidden = !entries.length;
    sync();
    if (focused) entries.find(entry => entry.radio.value === focused)?.radio.focus({ preventScroll: true });
  }

  select.addEventListener("change", sync);
  return { element: root, update, sync };
}

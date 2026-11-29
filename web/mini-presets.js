import { t } from "./i18n.js";
import { button, element, feedback, makeField, status } from "./settings-fields.js";

// Printable Windows-1252 bytes accepted by the original editor's name field.
const namePattern = "[\\x20-\\x7E\\u00A0-\\u00FF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]{0,14}";
const slots = Array.from({ length: 30 }, (_, i) => "U" + String(i + 1).padStart(2, "0"));
const slotName = (name) => name ? t("“{0}”", name) : t("(unnamed)");

export async function miniPresets(read, change, table) {
  async function snapshot() {
    const active = await read("active-preset-slot");
    const data = await read("presets-json");
    if ((active.slot !== "F00" && !slots.includes(active.slot)) || typeof data.active_name !== "string" ||
        !Array.isArray(data.slots) || data.slots.length !== slots.length) {
      throw new Error(t("Incomplete Mini settings response"));
    }
    const rows = slots.map((slot) => data.slots.find((row) => row?.slot === slot));
    if (!rows.every((row) => row && typeof row.name === "string" && typeof row.available === "boolean")) {
      throw new Error(t("Incomplete Mini settings response"));
    }
    if (change && (!Number.isSafeInteger(data.simulation_revision) ||
        active.simulation_revision !== data.simulation_revision)) {
      throw new Error(t("Preset settings changed. Read settings again."));
    }
    return { ...data, slots: rows, activeSlot: active.slot };
  }

  const block = element("div");
  const summary = element("p");
  const directory = element("div");
  const render = (state) => {
    summary.textContent = t("Active slot {0} · Configuration name {1}", state.activeSlot, state.active_name || t("(unnamed)"));
    directory.replaceChildren(table([t("Preset"), t("Stored name"), t("Available")], state.slots.map((row) =>
      [row.slot, row.name, row.available ? t("On") : t("Off")])));
  };
  let state = await snapshot();
  render(state);
  block.append(summary);
  if (change) {
    const form = element("form", "control-form");
    const fields = element("div", "settings-fields");
    const { label: slotLabel, field: select } = makeField({ label: t("Select preset"), choices: [] });
    const { label: nameLabel, field: name } = makeField({
      label: t("New preset name"), type: "text", pattern: namePattern, maxLength: 14, required: false,
    });
    select.id = "mini-preset-slot";
    name.id = "mini-preset-name";
    name.title = t("Use up to 14 Windows-1252 characters.");
    const actions = element("div", "settings-actions");
    const load = button(t("Load preset")), save = button(t("Save preset"), "submit");
    actions.append(load, save);
    fields.append(slotLabel, nameLabel);
    form.append(fields, actions);
    block.append(form);
    const result = status(block);
    let busy = false;
    let needsRead = false;

    function selectedRow() {
      return state.slots.find((row) => row.slot === select.value);
    }
    function updateActions() {
      const row = selectedRow();
      load.disabled = busy || needsRead || (select.value !== "F00" && !row?.available);
      select.disabled = busy;
      name.disabled = busy || !row;
      save.disabled = busy || needsRead || !row || !name.validity.valid;
    }
    function populate() {
      select.replaceChildren(new Option(t("F00 · Factory preset"), "F00"));
      for (const row of state.slots) {
        select.append(new Option(row.slot + " · " + (row.available ? slotName(row.name) : t("Empty")), row.slot));
      }
      select.value = state.activeSlot;
      name.value = state.active_name;
      updateActions();
    }
    async function apply(operation) {
      const store = operation === "store";
      if ((store ? save : load).disabled) return;
      const slot = select.value, row = selectedRow(), newName = name.value;
      const label = row ? slot + " " + slotName(row.name) : t("F00 · Factory preset");
      if (store && row.available &&
          !window.confirm(t("Overwrite {0} {1}? This will save the active simulated settings as {2}.",
            slot, slotName(row.name), slotName(newName)))) return;
      if (!store && !window.confirm(t("Load {0} into the simulator?", label))) return;
      busy = true;
      updateActions();
      feedback(result, "loading", store ? t("Saving preset…") : t("Loading preset…"));
      try {
        const body = { slot, revision: state.simulation_revision };
        if (store) body.name = newName;
        const next = await change(operation, body, async () => {
          const next = await snapshot();
          const config = await read("channel-status");
          if (config.preset_name !== next.active_name) throw new Error(t("Preset readback does not match the request."));
          return next;
        });
        const target = next.slots.find((item) => item.slot === slot);
        // OpenWrt renders non-ASCII name bytes as question marks on readback.
        const expectedName = store ? newName.replace(/[^\x20-\x7E]/g, "?").replace(/ +$/, "") :
          row ? row.name : "Default Preset";
        if (next.activeSlot !== slot || next.simulation_revision !== state.simulation_revision + 1 ||
            next.active_name !== expectedName || (target && (!target.available || target.name !== expectedName))) {
          throw new Error(t("Preset readback does not match the request."));
        }
        state = next;
        render(state);
        populate();
        feedback(result, "success", store ? t("Saved in simulator · {0}", slot) : t("Loaded in simulator · {0}", slot));
      } catch (error) {
        needsRead = true;
        feedback(result, "error", error.message);
      } finally {
        busy = false;
        updateActions();
      }
    }
    select.addEventListener("change", updateActions);
    name.addEventListener("input", updateActions);
    load.addEventListener("click", () => void apply("recall"));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void apply("store");
    });
    populate();
  }
  block.append(directory);
  return block;
}

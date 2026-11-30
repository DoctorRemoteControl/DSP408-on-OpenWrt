import { t } from "./i18n.js";
import { createPresetDirectory, presetAction } from "./preset-directory.js";
import { button, element, feedback, makeField, status } from "./settings-fields.js";

// Printable Windows-1252 bytes accepted by the original editor's name field.
const namePattern = "[\\x20-\\x7E\\u00A0-\\u00FF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]{0,14}";
const slotName = (name) => name ? t("“{0}”", name) : t("(unnamed)");

export function currentMiniPresetDraft(root) {
  return {
    slot: root.querySelector("#mini-preset-slot")?.value,
    name: root.querySelector("#mini-preset-name[data-preset-draft]")?.value,
  };
}

export function restoreMiniPresetDraft(root, draft) {
  const select = root.querySelector("#mini-preset-slot");
  if (draft.slot && [...select.options].some(option => option.value === draft.slot)) {
    select.value = draft.slot;
    select.dispatchEvent(new Event("change"));
  }
  const name = root.querySelector("#mini-preset-name");
  if (name && draft.name !== undefined) {
    name.value = draft.name;
    name.dispatchEvent(new Event("input"));
  }
}

export async function miniPresets(read, change, live = false, slotCount = 30) {
  const slots = Array.from({ length: slotCount }, (_, i) => "U" + String(i + 1).padStart(2, "0"));
  async function snapshot() {
    const data = await read("presets-json");
    const active = Object.hasOwn(data, "active_slot") ? { slot:data.active_slot, simulation_revision:data.simulation_revision } :
      await read("active-preset-slot");
    if ((active.slot !== null && active.slot !== "F00" && !slots.includes(active.slot)) || typeof data.active_name !== "string" ||
        !Array.isArray(data.slots) || data.slots.length !== slots.length) {
      throw new Error(t("Incomplete Mini settings response"));
    }
    const rows = slots.map((slot) => data.slots.find((row) => row?.slot === slot));
    if (!rows.every((row) => row && typeof row.name === "string" && typeof row.available === "boolean")) {
      throw new Error(t("Incomplete Mini settings response"));
    }
    if (change && !live && (!Number.isSafeInteger(data.simulation_revision) ||
        active.simulation_revision !== data.simulation_revision)) {
      throw new Error(t("Preset settings changed. Read settings again."));
    }
    return { ...data, slots: rows, activeSlot: active.slot };
  }

  const block = element("div", "preset-workspace");
  const controls = element("div", "preset-controls");
  const summary = element("p", "preset-summary");
  const { label: slotLabel, field: select } = makeField({ label: t("Select preset"), choices: [] });
  select.id = "mini-preset-slot";
  const directory = createPresetDirectory(select);
  let state = await snapshot();
  function render() {
    summary.textContent = t("Active slot {0} · Configuration name {1}", state.activeSlot ?? t("Unknown"), state.active_name || t("(unnamed)"));
    select.replaceChildren(new Option(t("F00 · Factory preset"), "F00"));
    for (const row of state.slots) {
      select.append(new Option(row.slot + " · " + (row.available ? slotName(row.name) : t("Empty")), row.slot));
    }
    select.value = state.activeSlot ?? "";
    directory.update([{slot:"F00", available:true}, ...state.slots], state.activeSlot);
  }
  render();
  controls.append(summary);
  if (change) {
    const form = element("form", "control-form");
    const fields = element("div", "settings-fields");
    const { label: nameLabel, field: name } = makeField({
      label: t("New preset name"), type: "text",
      pattern: live ? "[\\x20-\\x7E]{1,14}" : namePattern, maxLength: 14, required: live,
    });
    name.id = "mini-preset-name";
    name.title = t(live ? "1 to 14 printable ASCII characters" : "Use up to 14 Windows-1252 characters.");
    const actions = element("div", "settings-actions");
    const load = presetAction(button(t("Load preset")), "recall");
    const save = presetAction(button(t("Save preset"), "submit"), "save");
    actions.append(load, save);
    fields.append(slotLabel, nameLabel);
    form.append(fields, actions);
    controls.append(form);
    const result = status(controls);
    let busy = false;
    let needsRead = false;

    function selectedRow() {
      return state.slots.find((row) => row.slot === select.value);
    }
    function updateActions() {
      const row = selectedRow();
      load.disabled = busy || needsRead || (select.value !== "F00" && !row?.available);
      select.disabled = busy;
      directory.sync();
      name.disabled = busy || !row;
      save.disabled = busy || needsRead || !row || !name.validity.valid || (live && !name.value.trimEnd());
    }
    function populate() {
      name.defaultValue = state.active_name;
      name.value = state.active_name;
      delete name.dataset.presetDraft;
      updateActions();
    }
    async function apply(operation) {
      const store = operation === "store";
      if (!form.isConnected || (store ? save : load).matches(":disabled")) return;
      const slot = select.value, row = selectedRow(), newName = live ? name.value.trimEnd() : name.value;
      if (busy || needsRead || (store ? !row || !name.validity.valid : slot !== "F00" && !row?.available)) return;
      const label = row ? slot + " " + slotName(row.name) : t("F00 · Factory preset");
      if (live) {
        if (store && !newName) return;
        if (!window.confirm(store ? t("Save current settings to {0} as {1}?", label, newName) :
          t("Load {0}? This will replace the active DSP settings.", label))) return;
      } else {
        if (store && row.available && !window.confirm(t("Overwrite {0} {1}? This will save the active simulated settings as {2}.",
          slot, slotName(row.name), slotName(newName)))) return;
        if (!store && !window.confirm(t("Load {0} into the simulator?", label))) return;
      }
      busy = true;
      updateActions();
      feedback(result, "loading", store ? t("Saving preset…") : t("Loading preset…"));
      try {
        let body;
        if (live) {
          body = store ? {value:slot, arg1:newName, arg2:row.name, occupied:row.available ? "1" : "0"} :
            {value:slot, ...(row ? {arg1:row.name} : {})};
        } else {
          body = { slot, revision: state.simulation_revision };
          if (store) body.name = newName;
        }
        const next = await change(operation, body, async () => {
          const next = await snapshot();
          if (!live) {
            const config = await read("channel-status");
            if (config.preset_name !== next.active_name) throw new Error(t("Preset readback does not match the request."));
          }
          return next;
        });
        const target = next.slots.find((item) => item.slot === slot);
        const expectedName = store ? newName.replace(/ +$/, "") :
          row ? row.name : "Default Preset";
        if (next.activeSlot !== slot || (!live && next.simulation_revision !== state.simulation_revision + 1) ||
            ((!live || store) && next.active_name !== expectedName) ||
            (target && (!target.available || target.name !== expectedName))) {
          throw new Error(t("Preset readback does not match the request."));
        }
        state = next;
        render();
        populate();
        feedback(result, "success", live ? t("Change confirmed") :
          store ? t("Saved in simulator · {0}", slot) : t("Loaded in simulator · {0}", slot));
      } catch (error) {
        needsRead = true;
        feedback(result, "error", error.message);
      } finally {
        busy = false;
        updateActions();
      }
    }
    select.addEventListener("change", updateActions);
    name.addEventListener("input", () => {
      if (name.value === state.active_name) delete name.dataset.presetDraft;
      else name.dataset.presetDraft = "";
      updateActions();
    });
    load.addEventListener("click", () => void apply("recall"));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void apply("store");
    });
    populate();
  } else {
    controls.append(slotLabel);
  }
  block.append(controls, directory.element);
  return block;
}

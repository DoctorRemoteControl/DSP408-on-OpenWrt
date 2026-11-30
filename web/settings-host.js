import { t } from "./i18n.js";
import { appendButton, button, controlCard, element, feedback, makeField, option, status } from "./settings-fields.js";
import { miniSettings } from "./mini-settings.js";
import { currentMiniPresetDraft, restoreMiniPresetDraft } from "./mini-presets.js";
import { presetName } from "./settings-presets.js";
import { createPresetDirectory, presetAction } from "./preset-directory.js";

function post(device, operation, fields) {
  return device.request(device.operationUrl(operation), { method: "POST", body: new URLSearchParams(fields) });
}

function miniRead(settings, operation) {
  const [op, query] = operation.split("?");
  return settings.readStructured(op, query ? Object.fromEntries(new URLSearchParams(query)) : undefined);
}

export function mountMiniReports(grid, run, device, settings) {
  const panel = controlCard(grid, t("Mini settings"));
  const topics = [
    ["channels", t("Channels"), ["channel-status"]], ["routing", t("Routing"), ["matrix-json"]],
    ["crossovers", t("Crossovers"), ["crossovers-json"]], ["peq", "PEQ", ["peq-json"]],
    ["dynamics", t("Dynamics"), ["gates-json", "output-compressors-json"]],
    ["links", t("Channel links"), ["mini-links-json"]],
  ].filter(([, , ops]) => ops.every(op => device.canRead(op)));
  const topic = makeField({label: t("Mini settings"), choices: topics.map(([key, label]) => [key, label])});
  const output = makeField({label: t("Output"), choices: device.outputIds});
  const content = element("div"), result = status(panel);
  topic.field.value = topics[0]?.[0] ?? "";
  output.field.value = device.outputIds[0];
  panel.append(topic.label, output.label, content);
  function read() {
    const selection = topic.field.value, id = output.field.value;
    output.label.hidden = selection !== "peq";
    run(result, t("Reading from the DSP…"), async () => {
      const view = await miniSettings(selection, id, device.firmware, op => miniRead(settings, op));
      if (topic.field.value === selection && output.field.value === id) content.replaceChildren(view);
    });
  }
  output.label.hidden = true;
  appendButton(panel, t("Read settings"), read, "refresh");
  topic.field.addEventListener("change", () => { content.replaceChildren(); output.label.hidden = topic.field.value !== "peq"; read(); });
  output.field.addEventListener("change", read);
}

export function mountHostLinks(grid, run, settings, channel) {
  const panel = controlCard(grid, t("Channel links"));
  const content = element("div"), result = status(panel);
  const read = appendButton(panel, t("Read channel links"), () => run(result, t("Reading channel links…"), async () => {
    content.replaceChildren();
    const data = await settings.readStructured("links-json");
    const list = element("dl", "control-values");
    const row = [...data.inputs, ...data.outputs].find(item => item.channel === channel);
    const add = (label, value) => {
      const pair = element("div");
      pair.append(element("dt", "", label), element("dd", "", value));
      list.append(pair);
    };
    if (row?.state === "linked") {
      add(t("Group owner"), row.owner || t("Unknown"));
      add(t("Group members"), row.members?.join(", ") || t("Unknown"));
    } else add(channel, t(row?.state === "independent" ? "Independent" : "Unknown"));
    content.replaceChildren(list);
  }), "link");
  panel.append(content);
  return busy => { read.disabled = busy; };
}

export function mountHostPresets(panel, run, device, settings) {
  const directory = device.canRead("presets-json"), active = device.canRead("active-preset-slot");
  const recall = device.canWriteOp("preset-recall"), store = device.canWriteOp("preset-store");
  panel.hidden = !(directory || active || recall || store);
  if (panel.hidden) return () => {};
  const result = status(panel);
  const mini = device.canRead("mini-links-json") && active && directory;
  let initialRead = true;
  const readAction = (loadDirectory) => {
    const refresh = presetAction(appendButton(panel, t("Read preset list"), () =>
      run(result, t("Loading presets…"), loadDirectory)), "refresh");
    return busy => {
      refresh.disabled = busy;
      if (!busy && initialRead) {
        initialRead = false;
        refresh.click();
      }
    };
  };

  if (mini && !recall && !store) {
    const content = element("fieldset", "preset-content");
    const change = device.canWriteOp("simulation-recall") && device.canWriteOp("simulation-store")
      ? (op, fields, readback) => device.queueTask(async () => {
        await post(device, "simulation-" + op, fields);
        const updated = await readback();
        settings.discardPresetDrafts();
        return updated;
      }) : undefined;
    const sync = readAction(async () => {
      if (!device.firmware) await settings.readDeviceStatus();
      const draft = currentMiniPresetDraft(content);
      const next = await miniSettings("presets", undefined, device.firmware, op => miniRead(settings, op), change);
      restoreMiniPresetDraft(next, draft);
      content.replaceChildren(next);
    });
    panel.append(content);
    return busy => { content.disabled = busy; sync(busy); };
  }

  const summary = element("p", "preset-summary");
  const slot = makeField({label: t("Select preset"), choices: []});
  const name = makeField(presetName);
  name.field.dataset.presetDraft = "";
  const slots = createPresetDirectory(slot.field);
  const actions = element("div", "settings-actions");
  const load = presetAction(button(t("Load preset")), "recall");
  const save = presetAction(button(t("Save preset")), "save");
  actions.append(load, save);
  let rows = [], activeSlot, activeName, version, ready = false;

  const normalizedName = name => name.replace(/ +$/, "");
  function sync(busy = device.busy) {
    const selected = rows.find(row => row.slot === slot.field.value);
    const canApply = ready && Boolean(version) && !busy && selected;
    load.disabled = !canApply || selected.available === false;
    save.disabled = !canApply || selected.slot === "F00" || !normalizedName(name.field.value) || !name.field.validity.valid;
    slot.field.disabled = busy || !ready || !rows.length;
    name.field.disabled = busy || !ready || !selected || selected.slot === "F00";
    slots.sync();
    syncRefresh(busy);
  }
  async function readDirectory() {
    ready = false;
    if (!device.firmware || !device.capabilities) await settings.readDeviceStatus();
    const data = directory ? await settings.readStructured("presets-json") : undefined;
    const current = data && Object.hasOwn(data, "active_slot") ? { slot: data.active_slot } :
      active ? await settings.readStructured("active-preset-slot") : undefined;
    if (directory && !Array.isArray(data?.slots)) throw new Error(t("Invalid preset list from the DSP"));
    const advertised = device.capabilities?.preset_slots ?? [];
    const known = data?.slots ?? advertised.map(id => ({slot:id}));
    const seen = new Set();
    for (const row of known) {
      if (!row || typeof row.slot !== "string" || !/^(F00|U(?!00)[0-9]{2})$/.test(row.slot) ||
          seen.has(row.slot) || (row.name != null && typeof row.name !== "string") ||
          (row.available != null && typeof row.available !== "boolean")) {
        throw new Error(t("Invalid preset list from the DSP"));
      }
      seen.add(row.slot);
    }
    if (data?.settings_version && current?.settings_version && data.settings_version !== current.settings_version) {
      throw new Error(t("Preset settings changed. Read settings again."));
    }
    rows = known.filter(row => row.slot !== "F00");
    if (directory || advertised.includes("F00") || current?.slot === "F00") rows.unshift({slot:"F00", available:true});
    activeSlot = current?.slot;
    if (current && activeSlot !== null && (typeof activeSlot !== "string" ||
        !/^(F00|U(?!00)[0-9]{2})$/.test(activeSlot) || (directory && !rows.some(row => row.slot === activeSlot)))) {
      throw new Error(t("Invalid active preset slot"));
    }
    version = directory ? data.settings_version : device.cachedSettingsVersion;
    const previous = slot.field.value;
    slot.field.replaceChildren(...rows.map(row => option(row.slot, row.slot === "F00" ? t("F00 · Factory preset") :
      [row.slot, row.available === false ? t("Empty") : row.name].filter(Boolean).join(" · "))));
    // A name can occur in several slots, and the device can report a slot without a name.
    slot.field.value = rows.some(row => row.slot === previous) ? previous : activeSlot ?? "";
    activeName = typeof data?.active_name === "string" ? data.active_name : undefined;
    const displayName = activeName === undefined ? device.presetName : activeName || t("(unnamed)");
    summary.textContent = t("Active preset · {0}", [activeSlot, displayName]
      .filter(value => value && value !== "—").join(" · ") || t("Unknown"));
    slots.update(rows, activeSlot);
    ready = true;
  }
  const syncRefresh = readAction(readDirectory);
  const workspace = element("div", "preset-workspace");
  const controls = element("div", "preset-controls");
  controls.append(summary, slot.label, name.label, actions);
  workspace.append(controls, slots.element);
  panel.append(workspace);
  load.hidden = !recall;
  save.hidden = name.label.hidden = !store;
  function apply(saving) {
    if ((saving ? save : load).disabled) return;
    const target = rows.find(row => row.slot === slot.field.value);
    const label = [target.slot, normalizedName(target.name ?? "")].filter(Boolean).join(" · ");
    const requestedName = normalizedName(name.field.value);
    if (!window.confirm(saving ? t("Save current settings to {0} as {1}?", label, requestedName) :
      t("Load {0}? This will replace the active DSP settings.", label))) return;
    const fields = {value:target.slot};
    if (saving) fields.arg1 = requestedName;
    if (target.name !== undefined) fields[saving ? "arg2" : "arg1"] = target.name;
    if (version) fields.settings_version = version;
    ready = false;
    run(result, saving ? t("Saving preset…") : t("Loading preset…"), async () => {
      const reply = await post(device, saving ? "preset-store" : "preset-recall", fields);
      if (reply?.ok !== true) throw new Error(t("The response did not confirm the preset command"));
      settings.discardPresetDrafts();
      await device.getCapabilities();
      await device.refreshStatus();
      await readDirectory();
      const stored = rows.find(row => row.slot === target.slot);
      const checksActive = !saving || mini || device.firmware === "FIR408 V0113P";
      const expectedName = saving ? requestedName : mini ? undefined : target.name;
      const wrongDirectory = saving && directory && (!stored || stored.available === false ||
        typeof stored.name !== "string" || normalizedName(stored.name) !== requestedName);
      const wrongActive = checksActive && activeSlot != null && (activeSlot !== target.slot ||
        (activeName !== undefined && typeof expectedName === "string" &&
         normalizedName(activeName) !== normalizedName(expectedName)));
      if (reply.outcome === "verified" && (wrongDirectory || wrongActive)) {
        ready = false;
        throw new Error(t("Preset readback does not match the request."));
      }
      const confirmed = reply.outcome === "verified" && (!checksActive || activeSlot === target.slot);
      if (saving && confirmed) name.field.value = "";
      feedback(result, confirmed ? "success" : "", confirmed ? t("Change confirmed") : t("DSP acknowledged the preset command"));
    });
  }
  slot.field.addEventListener("change", () => sync());
  name.field.addEventListener("input", () => sync());
  load.addEventListener("click", () => apply(false));
  save.addEventListener("click", () => apply(true));
  return sync;
}

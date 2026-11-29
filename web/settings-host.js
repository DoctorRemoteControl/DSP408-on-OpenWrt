import { t } from "./i18n.js";
import { appendButton, button, controlCard, element, feedback, makeField, option, status } from "./settings-fields.js";
import { miniSettings } from "./mini-settings.js";
import { presetName } from "./settings-presets.js";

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
  appendButton(panel, t("Read settings"), read);
  topic.field.addEventListener("change", () => { content.replaceChildren(); output.label.hidden = topic.field.value !== "peq"; read(); });
  output.field.addEventListener("change", read);
}

export function mountHostLinks(grid, run, settings) {
  const panel = controlCard(grid, t("Channel links"));
  const content = element("div"), result = status(panel);
  const read = appendButton(panel, t("Read channel links"), () => run(result, t("Reading channel links…"), async () => {
    const data = await settings.readStructured("links-json");
    const list = element("dl", "control-values");
    for (const row of [...data.inputs, ...data.outputs]) {
      const value = row.state === "linked" && Array.isArray(row.members) ? row.members.join(", ") :
        row.state === "independent" ? t("Independent") : t("Unknown");
      list.append(element("dt", "", row.channel), element("dd", "", value));
    }
    content.replaceChildren(list);
  }));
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
  if (mini) {
    const content = element("div");
    panel.append(content);
    const change = device.canWriteOp("simulation-recall") && device.canWriteOp("simulation-store")
      ? (op, fields, readback) => device.queueTask(async () => {
        await post(device, "simulation-" + op, fields);
        const updated = await readback();
        settings.discardPresetDrafts();
        return updated;
      }) : undefined;
    const read = appendButton(panel, t("Read preset list"), () => run(result, t("Loading presets…"), async () => {
      content.replaceChildren(await miniSettings("presets", undefined, device.firmware, op => miniRead(settings, op), change));
    }));
    return busy => { read.disabled = busy; };
  }

  const summary = element("p");
  const slot = makeField({label: t("Select preset"), choices: []});
  const name = makeField(presetName);
  name.field.dataset.presetDraft = "";
  const actions = element("div", "settings-actions");
  const load = button(t("Load preset")), save = button(t("Save preset"));
  actions.append(load, save);
  panel.append(summary, slot.label, name.label, actions);
  load.hidden = !recall;
  save.hidden = name.label.hidden = !store;
  let rows = [], version, ready = false;

  function sync(busy = device.busy) {
    const selected = rows.find(row => row.slot === slot.field.value);
    load.disabled = busy || !ready || !selected || selected.available === false;
    save.disabled = busy || !ready || !selected || selected.slot === "F00" || !name.field.validity.valid;
    slot.field.disabled = name.field.disabled = busy || !ready;
  }
  async function readDirectory() {
    ready = false;
    const data = directory ? await settings.readStructured("presets-json") : undefined;
    const current = active ? await settings.readStructured("active-preset-slot") : undefined;
    if (directory && !Array.isArray(data?.slots)) throw new Error(t("Invalid preset list from the DSP"));
    const advertised = device.capabilities?.preset_slots ?? [];
    const known = data?.slots ?? advertised.map(id => ({slot:id}));
    rows = known.filter(row => /^U\d\d$/.test(row.slot));
    if (directory || advertised.includes("F00")) rows.unshift({slot:"F00", available:true});
    version = data?.settings_version ?? device.cachedSettingsVersion;
    const previous = slot.field.value;
    slot.field.replaceChildren(...rows.map(row => option(row.slot, row.slot === "F00" ? t("F00 · Factory preset") :
      [row.slot, row.available === false ? t("Empty") : row.name].filter(Boolean).join(" · "))));
    if (rows.some(row => row.slot === previous)) slot.field.value = previous;
    else if (rows.some(row => row.slot === current?.slot)) slot.field.value = current.slot;
    summary.textContent = [current?.slot, data?.active_name || device.presetName].filter(Boolean).join(" · ");
    ready = true;
  }
  appendButton(panel, t("Read preset list"), () => run(result, t("Loading presets…"), readDirectory));
  function apply(saving) {
    if ((saving ? save : load).disabled) return;
    const target = rows.find(row => row.slot === slot.field.value);
    const label = [target.slot, target.name].filter(Boolean).join(" · ");
    if (!window.confirm(saving ? t("Save current settings to {0} as {1}?", label, name.field.value) :
      t("Load {0}? This will replace the active DSP settings.", label))) return;
    const fields = {value:target.slot};
    if (saving) fields.arg1 = name.field.value;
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
      if (saving) name.field.value = "";
      feedback(result, reply.outcome === "verified" ? "success" : "",
        reply.outcome === "verified" ? t("Change confirmed") : t("DSP acknowledged the preset command"));
    });
  }
  slot.field.addEventListener("change", () => sync());
  name.field.addEventListener("input", () => sync());
  load.addEventListener("click", () => apply(false));
  save.addEventListener("click", () => apply(true));
  sync();
  return sync;
}

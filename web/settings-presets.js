import { t } from "./i18n.js";
import { appendButton, button, element, feedback, makeField, selectField,
  status } from "./settings-fields.js";

export const userPresets = Array.from({ length: 19 }, (_, index) => `U${String(index + 1).padStart(2, "0")}`);
export const presetName = {
  label: t("New preset name"), type: "text", maxLength: 14, pattern: "[\\x20-\\x7E]+",
};
const directoryRetryMs = 4000;
const v0104Firmware = "DSP408 V0104";
const v0104UserPresets = [...userPresets, "U20"];

function readablePresets(firmware) {
  return firmware === v0104Firmware ? v0104UserPresets : userPresets;
}

function presetDirectory(data) {
  const slots = readablePresets(data.firmware);
  if (typeof data.active_name !== "string" || !Array.isArray(data.slots) ||
      data.slots.length !== slots.length) {
    throw new Error(t("Invalid preset list from the DSP"));
  }
  return new Map(slots.map((slot, index) => {
    const entry = data.slots[index];
    if (entry?.slot !== slot || typeof entry.name !== "string" ||
        (data.firmware === v0104Firmware && typeof entry.available !== "boolean")) {
      throw new Error(t("Preset slot {0} is missing", slot));
    }
    return [slot, entry.name];
  }));
}

async function postPreset({ request, operationUrl }, op, slot, names, settingsVersion) {
  const body = new URLSearchParams({ value: slot, ...names });
  if (settingsVersion) body.set("settings_version", settingsVersion);
  const data = await request(operationUrl(op), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  }, undefined, 32000);
  if (data?.ok !== true) throw new Error(t("The response did not confirm the preset command"));
}

export function mountPresetControls(panel, token, run, device, settings) {
  const { cachedSettings, handleWriteError, liveConsole, liveWrites, invalidateStatus, writableStatus } = device;
  const { discardPresetDrafts, readDeviceStatus, readStructured, refreshPresetView, sameView } = settings;

  const choices = [["F00", t("F00 · Factory preset")], ...userPresets];
  if (!cachedSettings) {
    choices.unshift(["active", t("Active")]);
    choices.push("U20");
  }
  const { label: presetLabel, field: presetField } = makeField(selectField(t("Select preset"), choices));
  presetField.value = cachedSettings ? "" : "active";
  const factory = Array.from(presetField.options).find((item) => item.value === "F00");
  const lastSlot = Array.from(presetField.options).find((item) => item.value === "U20");
  const reads = element("div", "settings-actions");
  const writes = element("div", "preset-write");
  const recallActions = element("div", "settings-actions");
  const storeForm = element("form", "control-form");
  const { label: nameLabel, field: nameField } = makeField(presetName);
  nameField.title = t("1 to 14 printable ASCII characters");
  const storeActions = element("div", "settings-actions");
  const store = button(t("Save preset"), "submit");
  storeActions.append(store);
  storeForm.append(nameLabel, storeActions);
  writes.append(recallActions, storeForm);
  nameField.dataset.presetDraft = "";
  const activePreset = element("p", "control-feedback");
  const directoryResult = cachedSettings ? status(panel) : undefined;
  if (cachedSettings) panel.append(activePreset);
  panel.append(presetLabel);
  if (!cachedSettings) panel.append(reads);
  panel.append(writes);
  const result = status(panel);
  const output = element("pre", "diagnostic-output");
  output.hidden = true;
  output.tabIndex = 0;
  panel.append(output);
  let directory;
  let directoryVersion;
  let directoryActiveName;
  let presetFirmware;
  let directoryReadAfter = 0;
  let waitingForPresetSettings = false;

  const firmware = () => device.firmware ?? presetFirmware;
  const supportsPresets = () => (!liveConsole || liveWrites) && firmware() !== v0104Firmware &&
    device.capabilities?.preset_write === true;
  const directoryCurrent = () => directory !== undefined &&
    (!cachedSettings || directoryVersion === device.cachedSettingsVersion);
  const canWrite = () => supportsPresets() && writableStatus() && directoryCurrent();
  const slotName = (name) => name === "" ? t("(unnamed)") : t("“{0}”", name);
  function showText(text) {
    if (!sameView(token)) return;
    output.textContent = text || "—";
    output.hidden = false;
  }

  async function readDirectory() {
    const version = device.cachedSettingsVersion;
    directory = undefined;
    output.hidden = true;
    const data = await readStructured("presets-json");
    directory = presetDirectory(data);
    directoryVersion = version;
    presetFirmware = data.firmware;
    if (cachedSettings) {
      directoryActiveName = data.active_name;
    } else {
      showText([`DSP: ${data.firmware}`, t("Active preset: {0}", data.active_name),
        ...data.slots.map(({ slot, name, available }) =>
          `${slot} ${name}${available === false ? t(" (empty)") : ""}`)].join("\n"));
    }
  }

  function canReadDirectory() {
    return sameView(token) && panel.open && !document.hidden && device.cachedReady;
  }

  async function loadCachedDirectory() {
    if (!canReadDirectory()) return;
    feedback(directoryResult, "pending", t("Loading presets…"));
    try {
      await readDirectory();
      feedback(directoryResult, "", "");
    } catch (error) {
      const retry = !error.httpStatus || error.httpStatus >= 500;
      directoryReadAfter = retry ? performance.now() + directoryRetryMs : Infinity;
      feedback(directoryResult, "error", t("Could not load presets · {0}", error.message));
    }
  }

  async function finishCachedWrite(isRecall, slot, names, error) {
    if (error?.httpStatus === 409) {
      directory = undefined;
      directoryReadAfter = 0;
      feedback(result, "error", t("Preset command rejected · {0}", error.message));
      await readDeviceStatus().catch(() => {});
      await loadCachedDirectory();
      return;
    }
    if (error) {
      if (!error.httpStatus || error.httpStatus === 502 || error.httpStatus === 504) {
        if (isRecall) {
          discardPresetDrafts();
          refreshPresetView();
        } else {
          directory = undefined;
          directoryReadAfter = 0;
        }
      }
      feedback(result, "error", t("Preset command could not be confirmed · {0}", error.message));
      return;
    }

    if (isRecall) {
      discardPresetDrafts();
    } else {
      directory.set(slot, names.arg1);
      nameField.value = "";
    }
    let cachePending = false;
    try {
      await readDeviceStatus({ requireNewCache: true });
    } catch {
      cachePending = true;
    }
    if (isRecall) {
      waitingForPresetSettings = cachePending;
      feedback(result, "success", cachePending
        ? t("Load confirmed · Waiting for updated channel settings")
        : t("Load confirmed · Active preset {0}", device.presetName));
      refreshPresetView();
    } else {
      feedback(result, "success", t("Save confirmed · {0} {1}", slot, slotName(names.arg1)));
    }
  }

  async function writePreset(op, slot, names, settingsVersion) {
    if (!canWrite()) throw new Error(t("Read channel status and the preset list first"));
    waitingForPresetSettings = false;
    const isRecall = op === "preset-recall";
    let writeError;
    try {
      await postPreset(device, op, slot, names, settingsVersion);
    } catch (error) {
      writeError = error;
      if (error.httpStatus !== 409) handleWriteError(error);
    }
    if (cachedSettings) {
      await finishCachedWrite(isRecall, slot, names, writeError);
      return;
    }
    const writeMessage = writeError && (writeError.httpStatus === 409
      ? t("Preset command rejected · {0}", writeError.message)
      : t("Preset command could not be confirmed · {0}", writeError.message));
    const recallMayHaveChangedSettings = isRecall && writeError?.httpStatus !== 409;
    if (recallMayHaveChangedSettings) discardPresetDrafts();

    try {
      if (writeError?.httpStatus !== 409) await readDeviceStatus();
      await readDirectory();
      if (writeError) {
        feedback(result, "error", writeMessage);
      } else if (isRecall) {
        feedback(result, "success", t("Load confirmed · Active preset {0}", device.presetName));
      } else if (directory.get(slot) === names.arg1) {
        nameField.value = "";
        feedback(result, "success", t("Save confirmed · {0} {1}", slot, slotName(names.arg1)));
      } else {
        feedback(result, "error", t("DSP acknowledged the save · {0} reports {1}", slot, slotName(directory.get(slot))));
      }
    } catch (error) {
      directory = undefined;
      output.hidden = true;
      if (liveWrites) invalidateStatus();
      const message = writeMessage || t("DSP acknowledged the preset command");
      feedback(result, "error", t("{0} · Readback failed · {1}", message, error.message));
    } finally {
      if (recallMayHaveChangedSettings) refreshPresetView();
    }
  }

  let readName;
  if (!cachedSettings) {
    appendButton(reads, t("Read preset list"), () => run(result, t("Reading from the DSP…"), readDirectory));
    appendButton(reads, t("Read active slot"), () => run(result, t("Reading from the DSP…"), async () => {
      output.hidden = true;
      const data = await readStructured("active-preset-slot");
      if (data.slot !== "F00" && !readablePresets(data.firmware).includes(data.slot)) {
        throw new Error(t("Invalid active preset slot"));
      }
      presetFirmware = data.firmware;
      showText(data.slot === "F00" ? t("Active slot: F00 · Factory preset") : t("Active slot: {0}", data.slot));
    }));
    readName = appendButton(reads, t("Read preset name"), () => run(result, t("Reading from the DSP…"), async () => {
      const slot = presetField.value;
      output.hidden = true;
      const data = await readStructured("preset-name-json", { value: slot });
      if (data.slot !== slot || typeof data.name !== "string") {
        throw new Error(t("Invalid response for preset {0}", slot));
      }
      const { name } = data;
      if (directory?.has(slot)) directory.set(slot, name);
      showText(name);
    }));
  }
  const recall = appendButton(recallActions, t("Load preset"), () => {
    if (device.busy || !canWrite()) return;
    const slot = presetField.value;
    if (slot !== "F00" && !directory.has(slot)) return;
    const names = slot === "F00" ? undefined : { arg1: directory.get(slot) };
    const target = names ? `${slot} ${slotName(names.arg1)}` : t("F00 · Factory preset");
    const settingsVersion = device.cachedSettingsVersion;
    if (!window.confirm(t("Load {0}? This will replace the active DSP settings.", target))) return;
    run(result, t("Loading preset…"), () => writePreset("preset-recall", slot, names, settingsVersion));
  });
  storeForm.addEventListener("submit", (event) => {
    event.preventDefault();
    if (device.busy || !canWrite()) return;
    const slot = presetField.value;
    if (!directory.has(slot)) return;
    const name = nameField.value.trimEnd();
    nameField.setCustomValidity(name ? "" : t("Enter a preset name."));
    if (!nameField.reportValidity()) return;
    const current = directory.get(slot);
    const settingsVersion = device.cachedSettingsVersion;
    if (!window.confirm(t("Overwrite {0} {1}? This will save the active DSP settings as {2}.", slot, slotName(current), slotName(name)))) return;
    const names = { arg1: name, arg2: current };
    run(result, t("Saving preset…"), () => writePreset("preset-store", slot, names, settingsVersion));
  });

  function render(busy) {
    if (waitingForPresetSettings && device.cachedReady) {
      waitingForPresetSettings = false;
      feedback(result, "success", t("Load confirmed · Active preset {0}", device.presetName));
    }
    const readable = readablePresets(firmware());
    if (lastSlot) {
      lastSlot.hidden = !readable.includes(lastSlot.value);
      lastSlot.disabled = lastSlot.hidden;
      if (lastSlot.hidden && presetField.value === lastSlot.value) presetField.value = "active";
    }
    const slot = presetField.value;
    const isUser = userPresets.includes(slot);
    const offered = supportsPresets();
    const disabled = busy || !canWrite();
    factory.hidden = !offered;
    factory.disabled = !offered;
    presetField.disabled = busy || (cachedSettings && !directory);
    if (readName) readName.disabled = busy || slot === "F00";
    writes.hidden = !offered;
    recall.disabled = disabled || (!isUser && slot !== "F00");
    storeForm.hidden = !isUser;
    nameField.disabled = disabled;
    store.disabled = disabled;
    for (const item of presetField.options) {
      if (!readable.includes(item.value)) continue;
      const name = directory?.get(item.value);
      const label = name === undefined ? item.value : `${item.value} · ${slotName(name)}`;
      if (item.textContent !== label) item.textContent = label;
    }
    if (cachedSettings) {
      const name = device.presetName === "—" ? directoryActiveName || "—" : device.presetName;
      const text = t("Active preset · {0}", name);
      if (activePreset.textContent !== text) activePreset.textContent = text;
      presetLabel.hidden = !offered;
      output.hidden = offered || !directory;
      if (!output.hidden) {
        const rows = Array.from(directory, ([id, name]) => `${id} · ${slotName(name)}`).join("\n");
        if (output.textContent !== rows) output.textContent = rows;
      }
      if (!busy && !directoryCurrent() && canReadDirectory() && performance.now() >= directoryReadAfter) {
        run(directoryResult, t("Loading presets…"), loadCachedDirectory);
      } else if (panel.open && !device.cachedReady && !directory && !directoryResult.textContent) {
        feedback(directoryResult, "pending", t("Waiting for channel settings…"));
      }
    }
  }

  presetField.addEventListener("change", () => {
    nameField.value = "";
    nameField.setCustomValidity("");
    render(device.busy);
  });
  nameField.addEventListener("input", () => nameField.setCustomValidity(""));
  if (cachedSettings) {
    panel.addEventListener("toggle", () => {
      if (sameView(token)) render(device.busy);
    });
  }
  return render;
}

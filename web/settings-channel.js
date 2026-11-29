import { t } from "./i18n.js";
import { button, channelLabel, controlCard, displayDecimal, element, errorCard, feedback, firTapCount, gainRange, makeField,
  numberField, readOnlyValues, reloadButton, selectField, status } from "./settings-fields.js";
import { openEqEditor } from "./settings-eq-editor.js";

import { populateCrossovers } from "./settings-crossover.js";
export { crossoverFields, crossoverPasses } from "./settings-crossover.js";

const frequencyField = () => numberField(t("Frequency (Hz)"), 19.686266, 20160);
const settingsVersionPattern = /^[1-9][0-9]{0,18}$/;
const ratioLabels = ["1:1.0", "1:1.1", "1:1.3", "1:1.5", "1:1.7", "1:2.0", "1:2.5", "1:3.0",
  "1:3.5", "1:4.0", "1:5.0", "1:6.0", "1:8.0", "1:10", "1:20", t("Limit")];
const compressorTypeLabels = ["Bypass", "LC6", "LC12", "HC6", "HC12", "1.0", "2.0", "3.0", "5.0", "10.0"];
const indexedChoices = (labels) => labels.map((label, index) => [String(index), displayDecimal(label)]);
const dynamicsFields = [
  numberField(t("Threshold (dB)"), -90, 20),
  selectField(t("Ratio"), indexedChoices(ratioLabels)),
  numberField(t("Attack (ms)"), 1, 999, 1),
  numberField(t("Release (ms)"), 10, 3000, 1),
  numberField(t("Knee (dB)"), 0, 12, 1),
];
export const filterFields = [
  frequencyField(),
  numberField("Q", 0.4, 128),
  numberField(t("Gain (dB)"), -12, 12),
  selectField(t("Filter type"), ["peak", "low-shelf", "high-shelf", "lp6", "lp12", "hp6", "hp12", "allpass1", "allpass2"]),
  selectField("Bypass", [["off", t("Off")], ["on", t("On")]]),
];
export const firImportSize = 32768;
const firNamePattern = /^[\x20-\x7E]{1,8}$/;
export const firImportName = {
  label: t("Name on DSP (1–8 ASCII characters)"), type: "text", maxLength: 8, pattern: firNamePattern.source,
};
const firDecimalPattern = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/;
const firFloat32Overflow = 2 ** 128 - 2 ** 103;
const dynamicsKeys = ["threshold_db", "ratio", "attack_ms", "release_ms", "knee_db"];
export const gate = {
  title: "Gate",
  api: "gates-json",
  op: "gate",
  keys: ["threshold_db", "attack_ms", "release_ms", "hold_ms"],
  fields: [numberField(t("Threshold (dB)"), -90, 0), dynamicsFields[2], dynamicsFields[3], numberField(t("Hold (ms)"), 10, 999, 1)],
};
export const compressor = {
  title: t("Input compressor"),
  api: "input-compressors-json",
  op: "input-compressor",
  keys: [...dynamicsKeys, "frequency_hz", "type"],
  fields: [...dynamicsFields, frequencyField(), selectField(t("Type"), indexedChoices(compressorTypeLabels))],
};
export const limiter = {
  title: "Limiter",
  api: "limiters-json",
  op: "limiter",
  keys: dynamicsKeys,
  fields: dynamicsFields,
};
export function dynamicsSettingsEditable(config, values) {
  const ratio = config.keys.indexOf("ratio");
  if (ratio === -1) return true;
  const knee = config.keys.indexOf("knee_db");
  return config.fields[ratio].choices.some(([choice]) => choice === values[ratio]) &&
    Number(values[knee]) >= config.fields[knee].min && Number(values[knee]) <= config.fields[knee].max;
}

export const firMode = {
  title: t("Signal path"),
  op: "fir-mode",
  fields: [selectField(t("FIR/IIR mode"), [["iir", "IIR"], ["fir", "FIR"]])],
};
const muteField = selectField(t("Mute"), [["off", t("Unmuted")], ["on", t("Muted")]]);
const muteValue = (muted) => typeof muted === "boolean" ? (muted ? "on" : "off") : undefined;

export const basicFields = [
  { op: "mute", key: "muted", field: muteField },
  { op: "gain", key: "gain_db", field: gainRange },
  { op: "delay", key: "delay_ms", field: numberField(t("Delay (ms)"), 0, 680) },
  { op: "phase", key: "phase", field: selectField(t("Polarity"), [["normal", "0°"], ["inverted", "180°"]]) },
  { op: "name", key: "name", field: { label: t("Channel name"), type: "text", maxLength: 8, pattern: "[\\x20-\\x7E]*", required: false } },
];

export function peqBands(isInput) {
  return Array.from({ length: isInput ? 8 : 9 }, (_, index) => String(index + 1));
}

export function createChannelView(device, settings, forms, channelSelect, channelControls) {
  const { inputIds, outputIds, liveConsole, liveWrites, previewMode, writableStatus, cachedSettings,
    request, operationUrl, handleWriteError, queueTask } = device;
  const { beginView, sameView, onStatusUpdate, settingSupported, updateChannelLabels, readDeviceStatus,
    readStructured, firImportSupported } = settings;
  const { enableForms, manualRead, registerForm, replaceWithDrafts, valueFields } = forms;

  async function showLiveChannelStatus(basic, fir, channel, token) {
    await device.ready;
    while (liveWrites && sameView(token) && device.pendingWork.length) {
      await Promise.allSettled(device.pendingWork);
    }
    if (!sameView(token)) return;
    updateChannelLabels(device.channels);
    const current = device.channels.get(channel);
    const canImport = current && liveWrites && firImportSupported(channel);
    if (!current) {
      feedback(status(controlCard(basic, t("Channel status"))), "error", t("Read the current channel status in Overview first"));
    } else if (liveWrites && writableStatus()) {
      basicSettings(basic, channel, token, current);
    } else {
      const panel = controlCard(basic, t("Channel status"));
      readOnlyValues(panel, basicFields.map(({ field }) => field),
        basicFields.map(({ op, key }) => op === "mute" ? muteValue(current[key]) ?? t("Unknown") : current[key] ?? ""));
    }
    if (canImport) {
      firImportControls(fir, channel, token);
    } else {
      firFileNameControl(controlCard(fir, t("FIR filename")), channel, token);
    }
  }

  function basicSettings(parent, channel, token, current) {
    const updates = [];
    const strip = controlCard(parent, t("Channel settings"));
    const fields = element("div", "channel-basic-fields");
    strip.append(fields);
    for (const { op, key, field } of basicFields) {
      const panel = element("div", "channel-basic-field");
      fields.append(panel);
      const reportedValue = (item) => {
        const value = op === "mute" ? muteValue(item?.[key]) : item?.[key];
        const valid = field.type === "number" ? Number.isFinite(value) : typeof value === "string";
        if (!valid) throw new Error(t("Invalid channel value"));
        return value;
      };
      const readBack = async (confirmed) => {
        if (confirmed) {
          if (op === "name") updateChannelLabels(device.channels);
          return [reportedValue(confirmed)];
        }
        return [reportedValue((await readDeviceStatus()).get(channel))];
      };
      let previous;
      let updateField;
      const update = (item, freshRead) => {
        if (!freshRead && item === previous) return;
        if (op === "mute") panel.classList.toggle("channel-muted", item?.[key] === true);
        const known = op === "mute" ? typeof item?.[key] === "boolean" : item?.[key] != null;
        if (previous === undefined || (op === "mute" && known !== (typeof previous[key] === "boolean"))) {
          panel.replaceChildren();
          try {
            if (known) {
              updateField = valueFields(panel, { op, channel, token, specs: [field],
                values: [reportedValue(item)], readBack, fromCache: cachedSettings,
                getSettingsVersion: (cachedSettings || device.host) ? () => device.cachedSettingsVersion : undefined });
            } else {
              updateField = undefined;
              readOnlyValues(panel, [field], [t("Unknown")]);
              panel.append(element("p", "control-feedback", t("Read only")));
            }
          } catch (error) {
            errorCard(panel, error);
          }
        } else if (updateField) {
          updateField([reportedValue(item)]);
        }
        previous = item;
      };
      update(current);
      updates.push(update);
    }
    return (item, freshRead = false) => {
      for (const update of updates) update(item, freshRead);
    };
  }

  function showCachedChannelStatus(basic, fir, channel, token) {
    let previousMode;
    let previousStatus;
    let previousImport;
    let updateBasic;
    let updateImport;
    const render = () => {
      const current = device.channels.get(channel);
      const canEditFirmware = liveWrites && device.firmware === device.capabilities?.firmware;
      const mode = !current ? "waiting" : canEditFirmware ? "forms" : "values";
      if (mode !== previousMode || (mode === "values" && current !== previousStatus)) {
        basic.replaceChildren();
        updateBasic = undefined;
        if (mode === "forms") {
          updateBasic = basicSettings(basic, channel, token, current);
        } else {
          const panel = controlCard(basic, t("Channel status"));
          if (current) {
            readOnlyValues(panel, basicFields.map(({ field }) => field),
              basicFields.map(({ op, key }) => op === "mute" ? muteValue(current[key]) ?? t("Unknown") : current[key]));
          } else {
            feedback(status(panel), "pending", t("Waiting for channel settings …"));
          }
        }
      }
      updateBasic?.(current);
      previousMode = mode;
      previousStatus = current;

      const canImport = Boolean(current && canEditFirmware && firImportSupported(channel, false));
      if (canImport !== previousImport) {
        fir.replaceChildren();
        updateImport = undefined;
        if (canImport) updateImport = firImportControls(fir, channel, token);
        else firFileNameControl(controlCard(fir, t("FIR filename")), channel, token);
        previousImport = canImport;
      }
      updateImport?.();
    };
    onStatusUpdate(render);
    render();
  }

  function peqControl(navigation, channel, token) {
    const count = device.host?.bandCounts?.[channel] ??
      (device.host && /^4x4MINI/i.test(device.firmware) ? 7 : peqBands(inputIds.includes(channel)).length);
    const readBands = async () => {
      const data = await readStructured("peq-json", { channel });
      if (data.channel !== channel || !Array.isArray(data.bands) || data.bands.length !== count) {
        throw new Error(t("Incomplete EQ response for {0}", channel));
      }
      if (cachedSettings && (typeof data.settings_version !== "string" ||
          !settingsVersionPattern.test(data.settings_version))) {
        throw new Error(t("The current EQ settings version is unavailable"));
      }
      const bands = data.bands.map((band, index) => {
        if (device.host && (band == null || (band.band === index + 1 &&
            (band.frequency_hz == null || band.q == null || band.gain_db == null || band.type === "unknown" || band.bypass == null)))) return null;
        if (band?.band !== index + 1 || !Number.isFinite(band.frequency_hz) || !Number.isFinite(band.q) ||
            !Number.isFinite(band.gain_db) || !filterFields[3].choices.includes(band.type) ||
            typeof band.bypass !== "boolean") {
          throw new Error(t("Invalid EQ band {0} for {1}", index + 1, channel));
        }
        return band;
      });
      return { bands, settingsVersion: data.settings_version };
    };
    const open = button(t("Open EQ editor"));
    open.dataset.icon = "eq";
    open.addEventListener("click", () => {
      openEqEditor(device, {
        channel, count, specs: filterFields, readBands, onStatusUpdate,
        isCurrent: () => sameView(token),
        canEdit: () => writableStatus() && settingSupported("peq", channel),
      });
    });
    navigation.append(open);
  }

  async function populateDynamics(panel, config, channel, token) {
    let settingsVersion;
    const readBack = async () => {
      settingsVersion = undefined;
      if (liveConsole && !device.firmware) throw new Error(t("Read the current channel status in Overview first"));
      const data = await readStructured(config.api);
      const isInput = inputIds.includes(channel);
      const rows = isInput ? data.inputs : data.outputs;
      const row = Array.isArray(rows) && rows.find(item => item?.channel === channel);
      if (row?.channel !== channel) throw new Error(t("Missing {0} settings for {1}", config.title.toLowerCase(), channel));
      const values = config.keys.map((key, index) => {
        const value = row[key];
        const { choices, step } = config.fields[index];
        if (!Number.isFinite(value) || ((key === "ratio" || step === 1) && !Number.isInteger(value)) ||
            (choices && key !== "ratio" && !choices.some(([choice]) => choice === String(value)))) {
          throw new Error(t("Invalid {0} settings for {1}", config.title.toLowerCase(), channel));
        }
        if (key === "threshold_db") return value.toFixed(1);
        if (key === "frequency_hz") return value.toFixed(2);
        return String(value);
      });
      if (dynamicsSettingsEditable(config, values)) {
        if (cachedSettings && (typeof data.settings_version !== "string" ||
            !settingsVersionPattern.test(data.settings_version))) {
          throw new Error(t("The DSP settings snapshot is unavailable"));
        }
        settingsVersion = data.settings_version;
      }
      return values;
    };
    const values = await readBack();
    if (!sameView(token)) return;
    if (!dynamicsSettingsEditable(config, values)) {
      readOnlyValues(panel, config.fields, values);
      panel.append(element("p", "control-feedback", t("The DSP reports Ratio or Knee outside the supported editing range.")));
      return;
    }
    const transport = device.host?.transport ?? device.host?.target?.transport;
    const readOnlyMessage = liveConsole && !device.liveWrites ? t("Sign in over HTTPS to make changes") :
      transport === "usb" && !settings.settingSupported(config.op, channel) ?
        t("Read-only over this USB connection") : undefined;
    valueFields(panel, { op: config.op, channel, token, specs: config.fields, values, readBack,
      readOnlyMessage, fromCache: cachedSettings,
      getSettingsVersion: (cachedSettings || device.host) ? () => settingsVersion : undefined });
  }

  async function populateFirMode(panel, channel, token) {
    let settingsVersion;
    const readBack = async () => {
      settingsVersion = undefined;
      const data = await readStructured("fir-mode-json", { channel });
      if (data.channel !== channel || !firMode.fields[0].choices.some(([mode]) => mode === data.mode)) {
        throw new Error(t("Invalid FIR/IIR mode for {0}", channel));
      }
      if (cachedSettings && (typeof data.settings_version !== "string" ||
          !settingsVersionPattern.test(data.settings_version))) {
        throw new Error(t("The DSP settings snapshot is unavailable"));
      }
      settingsVersion = data.settings_version;
      return [data.mode];
    };
    const values = await readBack();
    if (sameView(token)) valueFields(panel, {
      op: firMode.op, channel, token, specs: firMode.fields, values, readBack, fromCache: cachedSettings,
      getSettingsVersion: (cachedSettings || device.host) ? () => settingsVersion : undefined,
    });
  }

  async function populateFirGenerator(panel, channel, token) {
    const specs = [
      selectField(t("Filter type"), [["bypass", "Bypass"], ["lowpass", t("Low-pass")],
        ["highpass", t("High-pass")], ["bandpass", t("Band-pass")]]),
      selectField(t("Window function"), [["rect", t("Rectangular")], ["0x01", "Bartlett"], ["0x02", "Hanning"],
        ["hamming", "Hamming"], ["blackman", "Blackman"], ["sine", t("Sine")], ["sinc", "Sinc"],
        ["nuttall", "Nuttall"], ["kaiser", "Kaiser"], ["blackman-nuttall", "Blackman-Nuttall"],
        ["blackman-harris", "Blackman-Harris"]]),
      numberField(t("High-pass (Hz)"), 19.686266, 20160),
      numberField(t("Low-pass (Hz)"), 19.686266, 20160),
      numberField("Taps", 256, 1024, 32),
    ];
    const info = element("p", "control-feedback");
    let version;
    const read = async () => {
      version = undefined;
      const data = await readStructured("fir-json");
      const row = data.outputs?.find((item) => item.channel === channel);
      if (!row || (row.type !== "external" && !specs[0].choices.some(([type]) => type === row.type)))
        throw new Error(t("Missing {0} settings for {1}", t("FIR generator"), channel));
      if (cachedSettings && (typeof data.settings_version !== "string" || !settingsVersionPattern.test(data.settings_version)))
        throw new Error(t("The DSP settings snapshot is unavailable"));
      version = data.settings_version;
      const external = row.type === "external";
      info.hidden = !external;
      info.textContent = external ? t("External FIR · {0} taps · {1}", row.taps, row.filename || "—") : "";
      if (external && settingSupported("fir-generator", channel))
        info.textContent += " " + t("Choose a filter type to replace the external FIR.");
      return [external ? "" : row.type, row.window ?? (row.window_raw === undefined ? "" : "0x" + row.window_raw.toString(16)),
        row.hp_hz ?? "", row.lp_hz ?? "", external ? "" : row.taps ?? ""];
    };
    const values = await read();
    if (!sameView(token)) return;
    panel.append(info);
    valueFields(panel, { op: "fir-generator", channel, token, specs, values, readBack: read,
      fromCache: cachedSettings, getSettingsVersion: (cachedSettings || device.host) ? () => version : undefined,
      requireDraft: true, action: t("Apply FIR generator") });
  }

  function firFileNameControl(panel, channel, token) {
    manualRead(panel, t("Read stored filename"), token, async (content) => {
      const data = await readStructured("fir-file-name", { channel });
      if (data.channel !== channel || typeof data.name !== "string") {
        throw new Error(t("Invalid FIR filename response for {0}", channel));
      }
      content.append(element("p", "control-feedback", data.name
        ? t("Stored FIR name · “{0}”", data.name) : t("No FIR filename stored")));
    }, cachedSettings);
  }

  function firImportControls(grid, channel, token) {
    const panel = controlCard(grid, t("Import FIR file"));
    if (outputIds.includes(channel)) {
      panel.append(element("p", "control-feedback", t("The filter takes effect in FIR mode.")));
    }
    firFileNameControl(panel, channel, token);
    const form = element("form", "control-form");
    const fields = element("fieldset", "settings-fields");
    const { label: fileLabel, field: fileField } = makeField({ label: t("FIR file"), type: "file" });
    const { label: nameLabel, field: nameField } = makeField(firImportName);
    nameField.title = t("1 to 8 printable ASCII characters");
    const actions = element("div", "settings-actions");
    const apply = button(t("Import FIR file"), "submit");
    actions.append(apply);
    fields.append(fileLabel, nameLabel);
    form.append(fields, actions);
    const result = status(form);
    panel.append(form);

    let selection;
    let suggestedName = "";
    let initialName = "";
    let uploading = false;
    const discardSelection = () => {
      selection = undefined;
      fileField.value = "";
    };
    const validName = (name) => firNamePattern.test(name) && Boolean(name.trim());
    const canWrite = () => sameView(token) && firImportSupported(channel);
    const render = () => {
      if (cachedSettings && selection && selection.settingsVersion !== device.cachedSettingsVersion) {
        discardSelection();
        feedback(result, "error", t("DSP settings changed · Review the current settings and select the FIR file again"));
      }
      fields.disabled = uploading || !canWrite();
      apply.disabled = fields.disabled || !selection || !validName(nameField.value);
    };
    registerForm(form, {
      hasDraft: () => Boolean(fileField.files.length) || nameField.value !== initialName,
      enable: render,
    });
    const instructions = t("Choose a text file containing {0} FIR coefficients.", firTapCount);
    feedback(result, "", instructions);
    render();

    fileField.addEventListener("change", async () => {
      const file = fileField.files[0];
      const settingsVersion = cachedSettings ? device.cachedSettingsVersion : undefined;
      selection = undefined;
      const stem = file?.name.replace(/\.[^.]+$/, "") ?? "";
      if (!nameField.value.trim() || nameField.value === suggestedName) {
        suggestedName = validName(stem) ? stem : "";
        nameField.value = suggestedName;
        initialName = suggestedName;
      }
      render();
      if (!file) {
        feedback(result, "", instructions);
        return;
      }

      feedback(result, "pending", t("Checking “{0}”…", file.name));
      let errorMessage;
      let bytes;
      try {
        if (file.size > firImportSize) throw new Error(t("File exceeds 32 KiB"));
        bytes = await file.arrayBuffer();
        const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        const values = text.split(/[ \t\r\n\v\f,;]+/).filter(Boolean);
        if (values.length !== firTapCount) {
          throw new Error(t("Expected {0} FIR coefficients. Found {1}.", firTapCount, values.length));
        }
        // Values at the rounding boundary are checked by the CGI's decimal-to-float conversion.
        if (values.some((value) => value.length > 63 || !firDecimalPattern.test(value) ||
          Math.abs(Number(value)) > firFloat32Overflow)) {
          throw new Error(t("Use finite 32-bit floating-point numbers with at most 63 characters each"));
        }
      } catch (error) {
        errorMessage = error instanceof TypeError ? t("The file must contain UTF-8 text") : error.message;
      }

      if (!sameView(token) || fileField.files[0] !== file) return;
      if (errorMessage) {
        feedback(result, "error", t("“{0}” · {1}", file.name, errorMessage));
      } else {
        selection = { file, bytes, settingsVersion };
        feedback(result, "", t("“{0}” · {1} FIR coefficients", file.name, firTapCount));
      }
      render();
    });
    nameField.addEventListener("input", render);

    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const name = nameField.value;
      if (!canWrite() || device.busy || !selection || selection.file !== fileField.files[0] || !validName(name)) return;
      const { file, bytes, settingsVersion } = selection;
      const target = `${previewMode ? t("DSP408 test mode") : "DSP408"} · ${channelLabel(device.channels, channel)}`;
      if (!window.confirm(t("Import FIR file with {0} coefficients?\nTarget · {1}\nFile · “{2}”\nName on DSP · “{3}”", firTapCount, target, file.name, name))) return;

      uploading = true;
      render();
      feedback(result, "pending", t("Uploading and reading back FIR coefficients…"));
      try {
        await queueTask(async () => {
          if (!sameView(token) || selection?.file !== file) return;
          if (!canWrite()) {
            feedback(result, "error", cachedSettings ? t("Channel settings are not ready") :
              t("Read the current channel status in Overview first"));
            return;
          }
          try {
            const params = { channel, value: name };
            if (settingsVersion) params.settings_version = settingsVersion;
            const data = await request(operationUrl("fir-upload", params), {
              method: "POST",
              headers: { "Content-Type": "text/plain" },
              body: bytes,
            }, undefined, 32000);
            if (data?.ok !== true) throw new Error(t("Router did not confirm the readback"));
            discardSelection();
            initialName = name;
            feedback(result, "success", t("{0} · {1} FIR coefficients read back and verified", channel, firTapCount));
          } catch (error) {
            handleWriteError(error);
            const conflict = error.httpStatus === 409;
            if (conflict) discardSelection();
            const message = conflict
              ? t("{0} · Select the FIR file again", error.message)
              : t("FIR import could not be confirmed · {0}", error.message);
            try {
              await readDeviceStatus();
              feedback(result, "error", message);
            } catch (readError) {
              feedback(result, "error", t("{0} · Could not read channel status · {1}", message, readError.message));
            }
          }
        });
      } finally {
        uploading = false;
        render();
      }
    });
    return render;
  }

  return function showChannel() {
    const channel = channelSelect.value;
    const token = beginView();
    channelControls.replaceChildren();
    const navigation = element("nav", "channel-tools");
    navigation.setAttribute("aria-label", t("Channel processing"));
    if (device.canRead("peq-json", channel)) peqControl(navigation, channel, token);
    const basic = element("div");
    const workspace = element("div", "channel-workspace");
    workspace.append(basic);
    channelControls.append(navigation);

    function jumpToPanel(panel, title) {
      panel.tabIndex = -1;
      const jump = button(title);
      jump.setAttribute("aria-controls", panel.id);
      jump.addEventListener("click", () => {
        panel.focus({ preventScroll: true });
        panel.scrollIntoView({ block: "start" });
      });
      navigation.append(jump);
      return jump;
    }

    function processingGroup(id, title) {
      const panel = element("div", "channel-process-group");
      panel.id = `channel-${id}`;
      panel.setAttribute("role", "group");
      panel.setAttribute("aria-label", title);
      const jump = jumpToPanel(panel, title);
      workspace.append(panel);
      return { panel, jump };
    }

    const reads = [];
    function settingCard(group, title, label, populate) {
      const panel = controlCard(group, title);
      if (liveConsole) {
        manualRead(panel, label, token, populate, cachedSettings);
      } else {
        const content = element("div");
        const savedForms = new Map();
        panel.append(content);
        reads.push(async () => {
          const next = document.createDocumentFragment();
          try {
            await populate(next);
          } catch (error) {
            errorCard(next, error);
          }
          if (sameView(token)) replaceWithDrafts(content, next, savedForms);
        });
      }
      return panel;
    }

    const dynamics = element("div", "channel-process-group");
    dynamics.id = "channel-dynamics";
    dynamics.setAttribute("role", "group");
    dynamics.setAttribute("aria-label", t("Dynamics"));
    const isInput = inputIds.includes(channel);
    const fixedLimiter = device.host && !/^FIR408/i.test(device.firmware)
      ? { ...limiter, keys: dynamicsKeys.filter(key => key !== "ratio"), fields: dynamicsFields.filter((_, index) => index !== 1) }
      : limiter;
    const outputCompressor = { id: "output-compressor", title: t("Output compressor"), api: "output-compressors-json",
      op: "output-compressor", keys: dynamicsKeys, fields: dynamicsFields };
    const configs = isInput
      ? [[gate, "Gate", "Read gate"], [compressor, "Compressor", "Read compressor"]]
      : [[fixedLimiter, "Limiter", "Read limiter"]];
    if (!isInput && device.host) {
      if (!device.canRead(outputCompressor.api) && device.canRead("compressors-json")) {
        outputCompressor.api = "compressors-json";
        outputCompressor.op = "compressor";
      }
      configs.push([outputCompressor, "Compressor", "Read compressor"]);
    }
    for (const [config, shortcut, label] of configs) {
      if (!device.canRead(config.api, channel)) continue;
      const panel = settingCard(dynamics, config.title, t(label),
        (panel) => populateDynamics(panel, config, channel, token));
      panel.id = `channel-${config.id ?? config.op}`;
      jumpToPanel(panel, t(shortcut));
    }
    if (dynamics.childElementCount) workspace.append(dynamics);
    const { panel: crossovers, jump: crossoverJump } = processingGroup("crossover", t("IIR Crossover"));
    function syncCrossoverScope() {
      crossovers.hidden = device.host ? !device.canRead("crossovers-json", channel) : isInput && device.firmware !== "DSP408 V0104";
      crossoverJump.hidden = crossovers.hidden;
    }
    syncCrossoverScope();
    if (isInput) onStatusUpdate(syncCrossoverScope);
    settingCard(crossovers, t("IIR Crossover"), t("Read crossover"), (panel, invalidateRead) => {
      if (!crossovers.hidden) return populateCrossovers(panel, device, settings, forms, token, { channel, invalidateRead });
    });
    if (!isInput) {
      const compare = button(t("Compare outputs"));
      compare.addEventListener("click", () => settings.openCrossovers(channel));
      crossovers.querySelector(".control-card").append(compare);
    }
    const { panel: firGroup, jump: firJump } = processingGroup("fir", "FIR");
    if (!isInput) {
      if (device.host ? device.canRead("fir-json", channel) : cachedSettings || device.firmware === "FIR408 V0113P" || previewMode)
        settingCard(firGroup, t("FIR generator"), t("Read FIR generator"), (panel) => populateFirGenerator(panel, channel, token));
      if (device.canRead("fir-mode-json", channel)) settingCard(firGroup, firMode.title, t("Read FIR/IIR mode"), (panel) => populateFirMode(panel, channel, token));
    }
    const fir = element("div", "channel-fir-file");
    firGroup.append(fir);

    if (liveConsole) {
      channelControls.append(workspace);
      if (cachedSettings) showCachedChannelStatus(basic, fir, channel, token);
      else void showLiveChannelStatus(basic, fir, channel, token);
      return;
    }

    reloadButton(channelControls, refresh);
    const result = status(channelControls);
    channelControls.append(workspace);
    let updateBasic;
    let refreshing = false;
    function refresh() {
      if (refreshing || !sameView(token)) return;
      refreshing = true;
      feedback(result, "pending", t("Reading {0}…", channel));
      void queueTask(async () => {
        try {
          if (!sameView(token)) return;
          const channels = await readDeviceStatus();
          if (!sameView(token)) return;
          if (updateBasic) updateBasic(channels.get(channel), true);
          else updateBasic = basicSettings(basic, channel, token, channels.get(channel));
          syncCrossoverScope();
          for (const read of reads) {
            if (!sameView(token)) return;
            await read();
          }
          if (!sameView(token)) return;
          enableForms(workspace);
          if (firImportSupported(channel) && !fir.firstChild) firImportControls(fir, channel, token);
          firGroup.hidden = !fir.firstChild && firGroup.childElementCount === 1;
          firJump.hidden = firGroup.hidden;
          feedback(result, "", "");
        } catch (error) {
          if (sameView(token)) feedback(result, "error", t("Read failed · {0}", error.message));
        } finally {
          refreshing = false;
        }
      });
    }
    refresh();
  };
}

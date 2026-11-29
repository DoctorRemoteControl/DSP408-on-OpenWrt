import { t } from "./i18n.js";
import { button, controlCard, displayDecimal, element, numberField, readOnlyValues, selectField } from "./settings-fields.js";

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

async function populateDynamics(panel, config, channel, token, device, settings, forms) {
  const { inputIds, liveConsole, cachedSettings } = device;
  const { readStructured, sameView } = settings;
  const { valueFields } = forms;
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


export function createDynamicsView(device, settings, forms, channelSelect, controls) {
  let lastProcessor;
  return function showDynamics() {
    const channel = channelSelect.value;
    const token = settings.beginView();
    controls.replaceChildren();
    const isInput = device.inputIds.includes(channel);
    const outputCompressor = { id: "output-compressor", title: t("Output compressor"), api: "output-compressors-json",
      op: "output-compressor", keys: dynamicsKeys, fields: dynamicsFields };
    if (device.host && !device.canRead(outputCompressor.api) && device.canRead("compressors-json")) {
      outputCompressor.api = "compressors-json";
      outputCompressor.op = "compressor";
    }
    const configs = [
      ["gate", "Gate", "Read gate", isInput ? gate : undefined],
      ["compressor", "Compressor", "Read compressor", isInput ? compressor : device.host ? outputCompressor : undefined],
      ["limiter", "Limiter", "Read limiter", isInput ? undefined : limiter],
    ];
    const navigation = element("div", "processor-tabs");
    navigation.setAttribute("role", "group");
    navigation.setAttribute("aria-label", t("Dynamics processors"));
    const grid = element("div", "channel-process-group");
    controls.append(navigation, grid);

    const processors = new Map();
    for (const [id, title, readLabel, config] of configs) {
      const tab = button(t(title));
      tab.disabled = !config || !device.canRead(config.api, channel);
      tab.setAttribute("aria-pressed", "false");
      navigation.append(tab);
      if (tab.disabled) continue;
      const panel = controlCard(grid, t(config.title));
      panel.id = `channel-${config.id ?? config.op}`;
      panel.hidden = true;
      tab.setAttribute("aria-controls", panel.id);
      const processor = { tab, panel };
      processors.set(id, processor);
      processor.load = () => {
        const read = forms.manualRead(panel, t(readLabel), token, async (content) => {
          if (!device.liveConsole && !device.capabilities) await settings.readDeviceStatus();
          const fixedLimiter = config === limiter && device.host && !/^FIR408/i.test(device.firmware);
          const activeConfig = fixedLimiter
            ? { ...config, keys: dynamicsKeys.filter(key => key !== "ratio"), fields: dynamicsFields.filter((_, index) => index !== 1) }
            : config;
          await populateDynamics(content, activeConfig, channel, token, device, settings, forms);
        }, device.cachedSettings);
        if (!device.liveConsole) read();
        processor.load = undefined;
      };
      tab.addEventListener("click", () => {
        lastProcessor = id;
        show(id);
      });
    }
    function show(id) {
      for (const [key, processor] of processors) {
        const current = key === id;
        processor.panel.hidden = !current;
        processor.tab.setAttribute("aria-pressed", String(current));
        if (current) processor.load?.();
      }
    }
    if (processors.size) show(processors.has(lastProcessor) ? lastProcessor : processors.keys().next().value);
    else grid.append(element("p", "control-feedback", t("Dynamics is unavailable for {0}", channel)));
  };
}

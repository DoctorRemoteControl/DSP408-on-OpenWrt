import { thresholdFader } from "./db-fader.js";
import { displayedMeterLevel } from "./level-leds.js";
import { storedDbStep } from "./db-steps.js";
import { t } from "./i18n.js";
import { channelLabel, controlCard, displayDecimal, element, makeField, numberField, readOnlyValues, selectField } from "./settings-fields.js";

const frequencyField = () => numberField(t("Frequency (Hz)"), 19.686266, 20160);
const settingsVersionPattern = /^[1-9][0-9]{0,18}$/;
const ratioLabels = ["1:1.0", "1:1.1", "1:1.3", "1:1.5", "1:1.7", "1:2.0", "1:2.5", "1:3.0",
  "1:3.5", "1:4.0", "1:5.0", "1:6.0", "1:8.0", "1:10", "1:20", t("Limit")];
const compressorTypeLabels = ["Bypass", "LC6", "LC12", "HC6", "HC12", "1.0", "2.0", "3.0", "5.0", "10.0"];
const indexedChoices = (labels) => labels.map((label, index) => [String(index), displayDecimal(label)]);
const thresholdField = (max) => ({
  ...numberField(t("Threshold (dB)"), -90, max), storedDb: db => storedDbStep(db, "threshold"),
});
const dynamicsFields = [
  thresholdField(20),
  selectField(t("Ratio"), indexedChoices(ratioLabels)),
  numberField(t("Attack (ms)"), 1, 999, 1),
  numberField(t("Release (ms)"), 10, 3000, 1),
  { ...numberField(t("Knee (dB)"), 0, 12, 1), storedDb: db => storedDbStep(db, "knee") },
];
const dynamicsKeys = ["threshold_db", "ratio", "attack_ms", "release_ms", "knee_db"];
export const gate = {
  title: "Gate",
  api: "gates-json",
  op: "gate",
  keys: ["threshold_db", "attack_ms", "release_ms", "hold_ms"],
  fields: [thresholdField(0), dynamicsFields[2], dynamicsFields[3], numberField(t("Hold (ms)"), 10, 999, 1)],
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
const outputCompressor = { title: t("Output compressor"), api: "output-compressors-json",
  op: "output-compressor", keys: dynamicsKeys, fields: dynamicsFields };
const legacyOutputCompressor = { ...outputCompressor, id: "output-compressor", api: "compressors-json", op: "compressor" };
const fixedLimiter = { ...limiter, keys: ["threshold_db", "attack_ms", "release_ms", "knee_db"],
  fields: [dynamicsFields[0], dynamicsFields[2], dynamicsFields[3], dynamicsFields[4]] };

export const processorLabels = {
  gate: ["Gate", "Read gate"], compressor: ["Compressor", "Read compressor"], limiter: ["Limiter", "Read limiter"],
};

export function channelProcessor(device, channel, kind) {
  const input = device.inputIds.includes(channel);
  if (!input && !device.outputIds.includes(channel)) return;
  let config;
  if (kind === "gate" && input) config = gate;
  if (kind === "limiter" && !input) config = limiter;
  if (kind === "compressor") {
    if (input) config = compressor;
    else if (device.host) {
      config = device.canRead(outputCompressor.api, channel) ? outputCompressor : legacyOutputCompressor;
    }
  }
  // The full C50 console has the FIR408 bank layout. Other router profiles use
  // the compact meter page or the separate channel-link editor.
  if (!device.host && (device.linkEditorOnly || (device.firmware && device.firmware !== "FIR408 V0113P"))) return;
  return config && device.canRead(config.api, channel) ? config : undefined;
}

export function processorLayout(config, device, firmware = device.firmware) {
  return config === limiter && device.host && !/^FIR408/i.test(firmware) ? fixedLimiter : config;
}

export function dynamicsValue(config, row, index) {
  const key = config.keys[index];
  const value = row?.[key];
  const { choices, step } = config.fields[index];
  if (!Number.isFinite(value) || ((choices || step === 1) && !Number.isInteger(value)) ||
      (choices && key !== "ratio" && !choices.some(([choice]) => choice === String(value)))) return;
  if (key === "threshold_db") return value.toFixed(1);
  if (key === "frequency_hz") return value.toFixed(2);
  return String(value);
}

export function dynamicsSettingsEditable(config, values) {
  const ratio = config.keys.indexOf("ratio");
  const knee = config.keys.indexOf("knee_db");
  return (ratio === -1 || config.fields[ratio].choices.some(([choice]) => choice === values[ratio])) &&
    (knee === -1 || (Number(values[knee]) >= config.fields[knee].min && Number(values[knee]) <= config.fields[knee].max));
}

export async function readDynamicsBank(device, settings, config, bank) {
  if (device.liveConsole && !device.firmware) throw new Error(t("Read the channel status under Overview → Gain first"));
  if (!device.host && (device.linkEditorOnly || device.firmware !== "FIR408 V0113P")) {
    throw new Error(t("Unavailable for this device connection"));
  }
  const data = await settings.readStructured(config.api);
  if (!Array.isArray(data[bank])) throw new Error(t("Incomplete response from the DSP"));
  if (device.cachedSettings && (typeof data.settings_version !== "string" || !settingsVersionPattern.test(data.settings_version))) {
    throw new Error(t("The DSP settings snapshot is unavailable"));
  }
  return { rows: data[bank], settingsVersion: data.settings_version, layout: processorLayout(config, device, data.firmware) };
}

async function populateDynamics(panel, config, channel, token, device, settings, forms) {
  const { liveConsole, cachedSettings } = device;
  const { sameView } = settings;
  const { valueFields } = forms;
  const bank = device.inputIds.includes(channel) ? "inputs" : "outputs";
  let settingsVersion, layout, recordWritable;
  const readBack = async () => {
    settingsVersion = undefined;
    const data = await readDynamicsBank(device, settings, config, bank);
    layout = data.layout;
    const matches = data.rows.filter(item => item?.channel === channel);
    if (matches.length !== 1) throw new Error(t("Missing {0} settings for {1}", config.title.toLowerCase(), channel));
    const row = matches[0];
    const values = layout.fields.map((_, index) => dynamicsValue(layout, row, index));
    if (values.includes(undefined)) throw new Error(t("Invalid {0} settings for {1}", config.title.toLowerCase(), channel));
    recordWritable = row.writable !== false;
    if (recordWritable && dynamicsSettingsEditable(layout, values)) settingsVersion = data.settingsVersion;
    return values;
  };
  const values = await readBack();
  if (!sameView(token)) return;
  const strip = config === gate || config === limiter;
  // Arrange the controls independently of the DSP's positional command arguments.
  const order = strip ? ["threshold_db", "attack_ms", "hold_ms", "release_ms", "knee_db", "ratio"]
    .map(key => layout.keys.indexOf(key)).filter(index => index >= 0) : undefined;
  if (!dynamicsSettingsEditable(layout, values)) {
    readOnlyValues(panel, layout.fields, values, order);
    panel.append(element("p", "control-feedback", t("The DSP reports Ratio or Knee outside the supported editing range.")));
    return;
  }
  const transport = device.host?.transport ?? device.host?.target?.transport;
  const readOnlyMessage = liveConsole && !device.liveWrites ? t("Sign in over HTTPS to make changes") :
    transport === "usb" && !settings.settingSupported(config.op, channel) ?
      t("Read-only over this USB connection") : undefined;
  if (!recordWritable) {
    readOnlyValues(panel, layout.fields, values, order);
    panel.append(element("p", "control-feedback", readOnlyMessage ?? t("Read only")));
    return;
  }
  valueFields(panel, { op: config.op, channel, token, specs: layout.fields, values, readBack,
    readOnlyMessage, fromCache: cachedSettings, applyOnChange: config.op !== "limiter",
    fieldOrder: order, createControl: spec => strip && spec === layout.fields[0]
      ? thresholdFader(spec, () => settingsVersion) : makeField(spec),
    getSettingsVersion: (cachedSettings || device.host) ? () => settingsVersion : undefined });
}

function processorHeader(panel, config, channel, device) {
  panel.classList.add("processor-strip");
  const heading = panel.firstElementChild;
  const header = element("header", "strip-header");
  const identity = element("div", "strip-identity");
  const port = element("span", "strip-port");
  port.dataset.icon = config === gate ? "input" : "output";
  heading.classList.add("strip-name");
  identity.append(port, heading);
  const reading = element("span", "processor-reading");
  const tools = element("div", "processor-tools");
  tools.append(reading);
  header.append(identity, tools);
  panel.prepend(header);
  const update = () => {
    const channelName = channelLabel(device.channels, channel);
    if (port.textContent !== channelName) port.textContent = channelName;
    const sample = device.surfaceOnline ? device.surfaceMeters.get(channel) : undefined;
    const level = config === gate ? displayedMeterLevel(sample) : undefined;
    const limiting = sample?.output_dynamics ? sample.output_dynamics.limiter_indicator : sample?.limiter_active;
    const label = config === gate && Number.isFinite(level) ? t("Input level · {0} dB", displayDecimal(level.toFixed(1))) :
      config === limiter && limiting === true ? t("Limiter active") : "";
    reading.hidden = !label;
    reading.dataset.active = String(config === limiter && limiting === true);
    if (reading.textContent !== label) reading.textContent = label;
  };
  update();
  return { tools, dispose: device.subscribeSurfaceDisplay(update) };
}

export function createDynamicsView(device, settings, forms, channelSelect, controls) {
  return function showDynamics(preferredProcessor) {
    const channel = channelSelect.value;
    const token = settings.beginView();
    controls.replaceChildren();
    const kind = preferredProcessor ?? Object.keys(processorLabels).find(id => channelProcessor(device, channel, id));
    const config = channelProcessor(device, channel, kind);
    if (!config) {
      controls.append(element("p", "control-feedback", t("Dynamics is unavailable for {0}", channel)));
      return;
    }
    const panel = controlCard(controls, config.title);
    panel.id = `channel-${config.id ?? config.op}`;
    const header = kind === "compressor" ? undefined : processorHeader(panel, config, channel, device);
    const read = forms.manualRead(panel, t(processorLabels[kind][1]), token, async (content) => {
      if (!device.liveConsole && !device.capabilities) await settings.readDeviceStatus();
      if (settings.sameView(token)) await populateDynamics(content, config, channel, token, device, settings, forms);
    }, device.cachedSettings, device.liveConsole ? undefined : header?.tools);
    if (!device.liveConsole) read();
    return header?.dispose;
  };
}

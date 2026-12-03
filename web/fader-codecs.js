import { storedDbStep } from "./db-steps.js";
import { frequencyHz, frequencySelector } from "./filter-frequency.js";
import { t } from "./i18n.js";
import { PARAMETERS } from "./mapping-parameters.js";
import { channelProcessor, compressor, gate, processorLayout } from "./settings-dynamics.js";

const scalarFields = ["name", ...Object.values(PARAMETERS).filter(spec => spec.read === "status").map(spec => spec.field)];
const bandFields = ["frequency_hz", "q", "gain_db", "type", "bypass"];
const dynamicsFields = [...new Set([...gate.keys, ...compressor.keys])];
const parameterIds = Object.keys(PARAMETERS);
const inRange = (n, field) => Number.isFinite(n) && n >= field.min && n <= field.max;

export const mappingInputs = device => device.matrixInputIds ?? device.inputIds;

export function mappingBandCount(device, channel) {
  return device.host?.bandCounts?.[channel] ?? (/^4x4MINI/i.test(device.firmware) ? 7 :
    device.inputIds.includes(channel) ? 8 : 9);
}

export function mappingRead(device, { parameter, channel }) {
  const spec = PARAMETERS[parameter];
  if (!spec || (spec.bank && !device[spec.bank + "Ids"].includes(channel))) return;
  if (spec.read === "status") return { operation: "status", write: spec.operation, key: "status" };
  if (spec.selector === "band") return { operation: spec.read, params: { channel }, key: spec.read + "/" + channel, write: spec.operation };
  if (spec.selector === "input") return { operation: spec.read, key: spec.read, write: spec.operation };
  const config = channelProcessor(device, channel, parameter.split("-")[0]);
  const layout = config && processorLayout(config, device);
  if (layout?.keys.includes(spec.field)) return { operation: layout.api, write: layout.op, key: layout.api, layout };
}

export function uniqueRow(rows, key, id) {
  const matches = Array.isArray(rows) ? rows.filter(row => row?.[key] === id) : [];
  if (matches.length !== 1) throw invalid(id);
  return matches[0];
}

function invalid(id) {
  return new Error(t("Invalid settings for {0}", id));
}

function numericValue(parameter, raw) {
  const spec = PARAMETERS[parameter];
  if (parameter === "phase") return ["normal", "inverted"].indexOf(raw);
  if (parameter === "peq-type") return spec.choices.indexOf(raw);
  if (spec.kind === "boolean") return typeof raw === "boolean" ? Number(raw) : undefined;
  return raw;
}

// Frequencies, delay samples and Q values have discrete hardware selectors. Compare
// readbacks at their reported precision, and show the actual DSP step in previews.
function storedFrequency(hz) {
  return Number(frequencyHz(frequencySelector(hz)).toFixed(6));
}

function storedQ(q) {
  const position = Math.log(128 / q) / Math.log(1.0596);
  const raw = 100 - Math.trunc(position + Number(position.toFixed(10).slice(-10)[0] >= "5"));
  const scale = raw <= 20 ? 100 : raw <= 61 ? 10 : 1;
  return Math.round(scale * 2 ** ((raw - 16) / 12)) / scale;
}

const delayRate = device => /^4x4MINI/i.test(device.firmware) ? 48 : 96;
function storedDelay(ms, device) {
  const rate = delayRate(device);
  let sample = Math.trunc(ms * rate);
  if (ms < sample / rate) sample--;
  // The CLI prints upward to six decimal places so that re-encoding preserves the sample.
  return Math.ceil(sample * 1e6 / rate) / 1e6;
}

export function requestedValue(parameter, raw, device) {
  const spec = PARAMETERS[parameter];
  if (!inRange(raw, spec)) return NaN;
  if (spec.kind !== "number") return Number.isInteger(raw) ? raw : NaN;
  if (parameter === "gain") return storedDbStep(raw, "gain");
  if (parameter === "peq-gain") return storedDbStep(raw, "peq");
  if (parameter === "matrix-gain") return storedDbStep(raw, "matrix");
  if (spec.field === "threshold_db") return storedDbStep(raw, "threshold");
  if (spec.field === "frequency_hz") return storedFrequency(raw);
  if (parameter === "peq-q") return storedQ(raw);
  if (parameter === "delay") return storedDelay(raw, device);
  return Math.round(raw);
}

function decodeValue(parameter, raw, device) {
  const value = numericValue(parameter, raw);
  const field = PARAMETERS[parameter];
  if (!inRange(value, field)) return;
  if (parameter === "delay") {
    const rate = delayRate(device);
    const sample = Math.round(value * rate);
    if (Math.abs(value - sample / rate) <= 0.000001) return Math.ceil(sample * 1e6 / rate) / 1e6;
    return;
  }
  const stored = requestedValue(parameter, value, device);
  if (field.field === "frequency_hz") return Math.abs(value - stored) <= 0.005001 ? stored : undefined;
  return stored === value ? value : undefined;
}

function recordFor(device, binding, payload) {
  const {channel, parameter, band, input} = binding;
  const spec = PARAMETERS[parameter];
  if (spec.read === "status") return uniqueRow(payload.channels, "id", channel);
  if (spec.selector === "band") {
    if (payload.channel !== channel) throw invalid(channel);
    return uniqueRow(payload.bands, "band", band);
  }
  const bank = device.inputIds.includes(channel) ? "inputs" : "outputs";
  const row = uniqueRow(payload[bank], "channel", channel);
  return spec.selector === "input" ? uniqueRow(row.inputs, "channel", input) : row;
}

export function readMappingValue(device, binding, payload) {
  try {
    const row = recordFor(device, binding, payload);
    if (row.evidence?.[binding.parameter] === "acknowledged") return;
    return decodeValue(binding.parameter, row[PARAMETERS[binding.parameter].field], device);
  } catch {
    return undefined;
  }
}

function ensureLeaf(device, id, row, channel) {
  if (decodeValue(id, row[PARAMETERS[id].field], device) === undefined) throw invalid(channel);
}

export function captureMappingValue(device, binding, payload, read, checkGains) {
  const {channel, parameter} = binding;
  const spec = PARAMETERS[parameter];
  const row = recordFor(device, binding, payload);
  const value = readMappingValue(device, binding, payload);
  if (row.writable === false || value === undefined) throw invalid(channel);
  if (spec.selector === "band") {
    if (payload.bands.length !== mappingBandCount(device, channel)) throw invalid(channel);
    for (const id of parameterIds.filter(id => PARAMETERS[id].selector === "band")) ensureLeaf(device, id, row, channel);
  } else if (spec.selector === "input") {
    const output = uniqueRow(payload.outputs, "channel", channel);
    const inputs = mappingInputs(device);
    if (output.writable === false || output.inputs.length !== inputs.length) throw invalid(channel);
    for (const input of inputs) {
      const point = uniqueRow(output.inputs, "channel", input);
      ensureLeaf(device, "matrix-route", point, channel);
      if (checkGains) ensureLeaf(device, "matrix-gain", point, channel);
    }
  } else if (read.layout) {
    const prefix = parameter.split("-")[0] + "-";
    for (const key of read.layout.keys) {
      const id = parameterIds.find(id => id.startsWith(prefix) && PARAMETERS[id].field === key);
      ensureLeaf(device, id, row, channel);
    }
  }
  return value;
}

function nativeValue(parameter, value) {
  if (parameter === "phase") return value ? "inverted" : "normal";
  if (parameter === "peq-type") return PARAMETERS[parameter].choices[value];
  if (PARAMETERS[parameter].kind === "boolean") return value ? "on" : "off";
  return value;
}

// Build a device command from the most recent checked payload. Unchanged
// fields retain their reported precision, including a sibling filter frequency.
export function mappingArguments(device, binding, payload, read) {
  const {channel, parameter, requested} = binding;
  const spec = PARAMETERS[parameter];
  const wire = nativeValue(parameter, requested);
  if (spec.read === "status") return [wire];
  const row = recordFor(device, binding, payload);
  if (spec.selector === "band") {
    return [binding.band, ...bandFields.map(key => key === spec.field ? wire :
      key === "bypass" ? (row.bypass ? "on" : "off") : row[key])];
  }
  if (spec.selector === "input") {
    if (parameter === "matrix-gain") return [binding.input, wire];
    const points = uniqueRow(payload.outputs, "channel", channel).inputs;
    const mask = mappingInputs(device).filter(id => id === binding.input ? requested === 1 :
      uniqueRow(points, "channel", id).enabled);
    return [mask.join("+") || "off"];
  }
  return read.layout.keys.map(key => key === spec.field ? wire : row[key]);
}

// Omit meters and derived labels. Independent banks may each advance their
// own revision. All settings in a bank we read must survive a leaf write.
export function mappingBankFields(read, payload) {
  const fields = {};
  function add(path, row, keys) {
    for (const key of keys) fields[path + "/" + key] = row?.[key];
  }
  if (read === "status") {
    for (const row of payload.channels) add(row.id, row, scalarFields);
  } else if (read === "peq-json") {
    fields.global_bypass = payload.global_bypass;
    for (const [index, row] of payload.bands.entries()) add(payload.channel + "/" + (index + 1), row, ["band", ...bandFields, "writable"]);
  } else {
    for (const row of [...(payload.inputs ?? []), ...(payload.outputs ?? [])]) {
      if (read === "matrix-json") {
        add(row.channel, row, ["writable"]);
        for (const point of row.inputs) add(row.channel + "/" + point.channel, point, ["gain_db", "enabled"]);
      } else add(row.channel, row, [...dynamicsFields, "writable"]);
    }
  }
  return fields;
}

export function mappingFieldPath(binding) {
  const spec = PARAMETERS[binding.parameter];
  return [binding.channel, ...(spec.selector ? [binding[spec.selector]] : []), spec.field].join("/");
}

// Canonical leaf IDs are shared by profiles, display tiles and server-side grants.
const parameters = {};
function add(id, group, label, operation, read, field, min, max, step, unit, options = {}) {
  parameters[id] = Object.freeze({ group, label, operation, read, field, kind: "number", min, max, step, unit, ...options });
}
const binary = { kind: "boolean" };
const choice = choices => ({ kind: "choice", choices: Object.freeze(choices) });
const frequency = [19.686266, 20160, 1, "Hz"];
add("gain", "Channel", "Gain", "gain", "status", "gain_db", -60, 12, 0.1, "dB");
add("mute", "Channel", "Mute", "mute", "status", "muted", 0, 1, 1, "", binary);
add("delay", "Channel", "Delay", "delay", "status", "delay_ms", 0, 680, 0.01, "ms");
add("phase", "Channel", "Polarity", "phase", "status", "phase", 0, 1, 1, "", binary);
function peq(id, label, field, min, max, step, unit, options) {
  add("peq-" + id, "PEQ", label, "peq", "peq-json", field, min, max, step, unit, { selector: "band", ...options });
}
peq("gain", "Gain", "gain_db", -12, 12, 0.1, "dB");
peq("frequency", "Frequency", "frequency_hz", ...frequency);
peq("q", "Q", "q", 0.4, 128, 0.01, "");
peq("type", "Filter type", "type", 0, 8, 1, "", choice(["peak", "low-shelf", "high-shelf", "lp6", "lp12", "hp6", "hp12", "allpass1", "allpass2"]));
peq("bypass", "Bypass", "bypass", 0, 1, 1, "", binary);
const matrix = { bank: "output", selector: "input" };
add("matrix-route", "Matrix", "Route", "route", "matrix-json", "enabled", 0, 1, 1, "", { ...matrix, ...binary });
add("matrix-gain", "Matrix", "Crosspoint gain", "matrix-gain", "matrix-json", "gain_db", -60, 0, 0.1, "dB", matrix);
const ratios = choice(["1:1.0", "1:1.1", "1:1.3", "1:1.5", "1:1.7", "1:2.0", "1:2.5", "1:3.0", "1:3.5",
  "1:4.0", "1:5.0", "1:6.0", "1:8.0", "1:10", "1:20", "Limit"]);
for (const [prefix, group, operation, read, bank] of [
  ["gate", "Gate", "gate", "gates-json", "input"],
  ["compressor", "Compressor", "input-compressor", "input-compressors-json"],
  ["limiter", "Limiter", "limiter", "limiters-json", "output"],
]) {
  const leaf = (id, label, field, min, max, step, unit, options) =>
    add(prefix + "-" + id, group, label, operation, read, field, min, max, step, unit, { bank, ...options });
  leaf("threshold", "Threshold", "threshold_db", -90, prefix === "gate" ? 0 : 20, 0.1, "dB");
  leaf("attack", "Attack", "attack_ms", 1, 999, 1, "ms");
  leaf("release", "Release", "release_ms", 10, 3000, 1, "ms");
  if (prefix === "gate") leaf("hold", "Hold", "hold_ms", 10, 999, 1, "ms");
  else {
    leaf("ratio", "Ratio", "ratio", 0, 15, 1, "", ratios);
    leaf("knee", "Knee", "knee_db", 0, 12, 1, "dB");
  }
  if (prefix === "compressor") {
    leaf("frequency", "Frequency", "frequency_hz", ...frequency, { bank: "input" });
    leaf("type", "Type", "type", 0, 9, 1, "", { bank: "input",
      ...choice(["Bypass", "LC6", "LC12", "HC6", "HC12", "1.0", "2.0", "3.0", "5.0", "10.0"]) });
  }
}
export const PARAMETERS = Object.freeze(parameters);
export function bindingMode(binding) {
  return binding.mode ?? (["gain", "limiter-threshold"].includes(binding.parameter) ? "relative" : "absolute");
}
function leafId(binding) {
  const selector = PARAMETERS[binding.parameter].selector;
  return selector ? binding.parameter + "-" + binding[selector] : binding.parameter;
}
export function targetKey(binding) {
  return binding.channel + "/" + leafId(binding);
}
export function policyOperation(binding) {
  return binding.parameter === "limiter-threshold" ? "limiter" : leafId(binding);
}
export function mappingOutputs(evaluated, initial) {
  return evaluated.map((binding, index) => ({ ...binding, offset: bindingMode(binding) === "relative" ?
    binding.offset - initial[index].offset : binding.offset }));
}
export function targetFields(item, path, ErrorType) {
  const error = (key, message) => { throw new ErrorType(path + "." + key, "invalid-value", message); };
  const { parameter, channel } = item;
  if (typeof parameter !== "string" || !Object.hasOwn(PARAMETERS, parameter)) error("parameter", "Unknown mapping parameter.");
  const { bank, selector } = PARAMETERS[parameter];
  if (typeof channel !== "string" || !/^(?:In[A-D]|Out[1-8])$/.test(channel) ||
      (bank === "input" && !channel.startsWith("In")) || (bank === "output" && !channel.startsWith("Out"))) {
    error("channel", "Invalid channel for this parameter.");
  }
  for (const key of ["band", "input"]) {
    if (selector !== key && Object.hasOwn(item, key)) error(key, "Unexpected selector for this parameter.");
  }
  if (selector === "band" && (!Number.isInteger(item.band) || item.band < 1 ||
      item.band > (channel.startsWith("In") ? 8 : 9))) error("band", "Invalid PEQ band for this channel.");
  if (selector === "input" && (typeof item.input !== "string" || !/^In[A-D]$/.test(item.input))) {
    error("input", "Expected a matrix input from InA to InD.");
  }
  return selector ? { channel, parameter, [selector]: item[selector] } : { channel, parameter };
}

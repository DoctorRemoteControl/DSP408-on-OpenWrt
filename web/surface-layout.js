import { compileMapping, MappingError } from "./fader-mapping.js";

const MAX_ITEMS = 64;
const SELECTED = "@selected";
const ID = /^[a-z0-9][a-z0-9-]{0,23}$/;
const CHANNEL = /^(?:In[A-D]|Out[1-8])$/;
const NON_PRINTING = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;
const RANGES = {
  gain: { min: -60, max: 12 },
  "limiter-threshold": { min: -90, max: 20 },
};
const PARAMETERS = Object.keys(RANGES);
export const surfaceIconLabels = Object.freeze({
  channel: "Fader", button: "Button", meters: "Meter", indicator: "Indicator", value: "Value",
  gain: "Gain", limiter: "Limiter", speaker: "Speaker", mute: "Mute", recall: "Recall scene",
  power: "Power", routing: "Routing", link: "DSP target",
});
const SURFACE_ICONS = Object.keys(surfaceIconLabels);
const WIDGET_FIELDS = {
  fader: ["control", "limits"],
  button: ["control", "scene", "limits"],
  meter: ["channel"],
  indicator: ["source", "channel"],
  value: ["channel", "parameter"],
};

export class SurfaceError extends MappingError {
  constructor(path, code, message) {
    super(path, code, message);
    this.name = "SurfaceError";
  }
}

function readObject(value, path, fields) {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new SurfaceError(path || "surface", "invalid-type", "Expected an object.");
  }
  if (!fields) return;
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) {
      throw new SurfaceError(path ? `${path}.${key}` : key, "unknown-field", "Unknown field.");
    }
  }
}

function readItems(value, path, readItem) {
  if (!Array.isArray(value)) throw new SurfaceError(path, "invalid-type", "Expected an array.");
  if (value.length > MAX_ITEMS) throw new SurfaceError(path, "limit", `At most ${MAX_ITEMS} items are allowed.`);
  const ids = new Set();
  return Array.from(value, (item, index) => {
    const itemPath = `${path}[${index}]`;
    const result = readItem(item, itemPath);
    if (ids.has(result.id)) throw new SurfaceError(`${itemPath}.id`, "duplicate-id", `Duplicate ID ${result.id}.`);
    ids.add(result.id);
    return result;
  });
}

function readId(value, path) {
  if (typeof value !== "string" || NON_PRINTING.test(value) || !ID.test(value)) {
    throw new SurfaceError(path, "invalid-value", "Expected up to 24 lowercase letters, digits or hyphens, beginning with a letter or digit.");
  }
  return value;
}

function readLabel(value, path) {
  if (typeof value !== "string" || !value.trim() || Array.from(value).length > 128 || NON_PRINTING.test(value)) {
    throw new SurfaceError(path, "invalid-value", "Expected printable text of up to 128 characters.");
  }
  return value;
}

function readWidth(value, path, max) {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new SurfaceError(path, "invalid-range", `Expected an integer between 1 and ${max}.`);
  }
  return value;
}

function readChoice(value, path, choices) {
  if (!choices.includes(value)) throw new SurfaceError(path, "invalid-value", `Expected one of ${choices.join(", ")}.`);
  return value;
}

function readChannel(value, path, parameter) {
  if (typeof value !== "string" || NON_PRINTING.test(value) || !CHANNEL.test(value) ||
      (parameter === "limiter-threshold" && !value.startsWith("Out"))) {
    throw new SurfaceError(path, "invalid-value", "Invalid channel for this display.");
  }
  return value;
}

function readLimits(value, path) {
  readObject(value, path, PARAMETERS);
  return Object.fromEntries(Object.entries(value).map(([parameter, range]) => {
    const rangePath = `${path}.${parameter}`;
    const allowed = RANGES[parameter];
    readObject(range, rangePath, ["min", "max"]);
    for (const key of ["min", "max"]) {
      if (!Number.isFinite(range[key]) || range[key] < allowed.min || range[key] > allowed.max) {
        throw new SurfaceError(`${rangePath}.${key}`, "invalid-range", `Expected a number between ${allowed.min} and ${allowed.max}.`);
      }
    }
    if (range.max < range.min) throw new SurfaceError(`${rangePath}.max`, "invalid-range", "Maximum must be at least minimum.");
    return [parameter, { min: range.min, max: range.max }];
  }));
}

function readControl(controls, value, path, type) {
  const control = controls.get(value);
  if (!control) throw new SurfaceError(path, "missing-reference", "Unknown virtual control.");
  if (control.type !== type) throw new SurfaceError(path, "type-mismatch", `Expected a ${type} control.`);
  return control.id;
}

function readWidget(item, path, columns, controls, scenes) {
  readObject(item, path);
  const type = readChoice(item.type, `${path}.type`, Object.keys(WIDGET_FIELDS));
  readObject(item, path, ["id", "type", "label", "span", "icon", ...WIDGET_FIELDS[type]]);
  const widget = {
    id: readId(item.id, `${path}.id`), type, label: readLabel(item.label, `${path}.label`),
    span: Object.hasOwn(item, "span") ? readWidth(item.span, `${path}.span`, columns) : 1,
  };
  if (Object.hasOwn(item, "icon")) widget.icon = readChoice(item.icon, `${path}.icon`, SURFACE_ICONS);
  if (type === "fader" || type === "button") {
    const hasControl = Object.hasOwn(item, "control");
    if (type === "button" && hasControl === Object.hasOwn(item, "scene")) {
      throw new SurfaceError(path, "invalid-value", "A button must reference one control or scene.");
    }
    if (type === "fader" || hasControl) {
      widget.control = readControl(controls, item.control, `${path}.control`, type === "fader" ? "fader" : "switch");
    } else {
      const scene = readId(item.scene, `${path}.scene`);
      if (!scenes.has(scene)) throw new SurfaceError(`${path}.scene`, "missing-reference", "Unknown scene.");
      widget.scene = scene;
    }
    if (Object.hasOwn(item, "limits")) widget.limits = readLimits(item.limits, `${path}.limits`);
  } else {
    if (type === "indicator") {
      widget.source = readChoice(item.source, `${path}.source`, ["online", "clip"]);
      if (widget.source === "online") {
        if (Object.hasOwn(item, "channel")) throw new SurfaceError(`${path}.channel`, "unknown-field", "Unknown field.");
        return widget;
      }
    }
    if (type === "value") widget.parameter = readChoice(item.parameter, `${path}.parameter`, PARAMETERS);
    widget.channel = readChannel(item.channel, `${path}.channel`, widget.parameter);
  }
  return widget;
}

function readProfile(input) {
  readObject(input, "profile");
  try {
    const mapping = compileMapping(input);
    mapping.evaluate();
    return mapping;
  } catch (error) {
    if (!(error instanceof MappingError)) throw error;
    throw new SurfaceError(`profile.${error.path}`, error.code, error.message.slice(error.path.length + 2));
  }
}

function readScene(item, path, mapping) {
  readObject(item, path, ["id", "name", "values"]);
  const id = readId(item.id, `${path}.id`);
  const name = readLabel(item.name, `${path}.name`);
  readObject(item.values, `${path}.values`);
  try {
    mapping.evaluate(item.values);
  } catch (error) {
    if (!(error instanceof MappingError)) throw error;
    const field = error.path.startsWith("values.") ? error.path : "values";
    throw new SurfaceError(`${path}.${field}`, error.code, error.message.slice(error.path.length + 2));
  }
  return { id, name, values: { ...item.values } };
}

function findRequiredDevice(bindings) {
  let requiredDevice = null;
  const targets = new Set();
  bindings.forEach(({ deviceId, channel, parameter }, index) => {
    const path = `profile.bindings[${index}]`;
    if (deviceId !== SELECTED) {
      if (requiredDevice !== null && requiredDevice !== deviceId) {
        throw new SurfaceError(`${path}.deviceId`, "multiple-devices", "A surface must use one DSP.");
      }
      requiredDevice = deviceId;
    }
    const key = `${channel}/${parameter}`;
    if (targets.has(key)) throw new SurfaceError(path, "duplicate-target", "Target already has a binding on the selected DSP.");
    targets.add(key);
  });
  return requiredDevice;
}

function writePolicy(mapping, widgets, scenes) {
  const bindings = mapping.profile.bindings.map(binding => ({ ...binding, controls: mapping.controlsFor(binding.source) }));
  return widgets.flatMap(widget => {
    if (!widget.scene && !widget.control) return [];
    const affected = new Set(widget.scene ? Object.keys(scenes.get(widget.scene).values) : [widget.control]);
    return bindings.filter(binding => binding.controls.some(control => affected.has(control))).map(({ channel, parameter }) => {
      const operation = parameter === "gain" ? "gain" : "limiter";
      const { min, max } = widget.limits?.[parameter] ?? RANGES[parameter];
      return { widget: widget.id, operation, channel, min, max };
    });
  });
}

export function compileSurface(input) {
  readObject(input, "", ["version", "id", "name", "columns", "profile", "widgets", "scenes"]);
  if (input.version !== 1) throw new SurfaceError("version", "unsupported-version", "Expected surface version 1.");
  const id = readId(input.id, "id");
  const name = readLabel(input.name, "name");
  const columns = Object.hasOwn(input, "columns") ? readWidth(input.columns, "columns", 6) : 2;
  const mapping = readProfile(input.profile);
  const requiredDevice = findRequiredDevice(mapping.profile.bindings);
  const controls = new Map(mapping.controls.map(control => [control.id, control]));
  const scenes = readItems(input.scenes, "scenes", (item, path) => readScene(item, path, mapping));
  const scenesById = new Map(scenes.map(scene => [scene.id, scene]));
  const widgets = readItems(input.widgets, "widgets", (item, path) => readWidget(item, path, columns, controls, scenesById));
  const channels = new Set(mapping.profile.bindings.map(binding => binding.channel));
  for (const widget of widgets) if (widget.channel) channels.add(widget.channel);
  return {
    surface: { version: 1, id, name, columns, profile: mapping.profile, widgets, scenes },
    mapping, widgets, scenes, policy: writePolicy(mapping, widgets, scenesById), requiredDevice, channels: [...channels],
  };
}

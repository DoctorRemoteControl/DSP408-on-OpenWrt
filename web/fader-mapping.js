import { bindingMode, PARAMETERS, targetFields, targetKey } from "./mapping-parameters.js";

const MAX_ITEMS = 512;
const MAX_LITERAL = 1e6;
const NODE_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const NON_PRINTING = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u;
const NODE_FIELDS = {
  fader: ["min", "max", "step", "initial"],
  switch: ["initial"],
  constant: ["value"],
  add: ["inputs"],
  scale: ["input", "factor"],
  clamp: ["input", "min", "max"],
  if: ["condition", "then", "else"],
  compare: ["op", "left", "right"],
  and: ["inputs"],
  or: ["inputs"],
  not: ["input"],
};
const COMPARISONS = {
  lt: (left, right) => left < right,
  lte: (left, right) => left <= right,
  eq: (left, right) => left === right,
  gte: (left, right) => left >= right,
  gt: (left, right) => left > right,
};

export class MappingError extends Error {
  constructor(path, code, message) {
    super(`${path}: ${message}`);
    this.name = "MappingError";
    this.path = path;
    this.code = code;
  }
}

function readObject(value, path, fields) {
  if (value === null || typeof value !== "object" || Array.isArray(value) ||
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))) {
    throw new MappingError(path, "invalid-type", "Expected an object.");
  }
  if (fields) {
    for (const key of Object.keys(value)) {
      if (!fields.includes(key)) {
        const fieldPath = path === "profile" ? key : `${path}.${key}`;
        throw new MappingError(fieldPath, "unknown-field", "Unknown field.");
      }
    }
  }
  return value;
}

function readList(value, path, readItem) {
  if (!Array.isArray(value)) throw new MappingError(path, "invalid-type", "Expected an array.");
  if (value.length > MAX_ITEMS) throw new MappingError(path, "limit", `At most ${MAX_ITEMS} items are allowed.`);
  return Array.from(value, (item, index) => readItem(item, `${path}[${index}]`));
}

function readText(value, path, maxLength) {
  if (typeof value !== "string") throw new MappingError(path, "invalid-type", "Expected a string.");
  if (!value.trim() || value.length > maxLength || NON_PRINTING.test(value)) {
    throw new MappingError(path, "invalid-value", `Expected printable text of up to ${maxLength} characters.`);
  }
  return value;
}

function readId(value, path) {
  const id = readText(value, path, 64);
  if (!NODE_ID.test(id)) throw new MappingError(path, "invalid-value", "Invalid node ID.");
  return id;
}

function readChoice(value, path, choices) {
  if (typeof value !== "string") throw new MappingError(path, "invalid-type", "Expected a string.");
  if (!choices.includes(value)) throw new MappingError(path, "invalid-value", `Expected one of ${choices.join(", ")}.`);
  return value;
}

function readNumber(value, path, min = -MAX_LITERAL, max = MAX_LITERAL) {
  if (typeof value !== "number") throw new MappingError(path, "invalid-type", "Expected a number.");
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new MappingError(path, "invalid-range", `Expected a finite number between ${min} and ${max}.`);
  }
  return value;
}

function readBoolean(value, path) {
  if (typeof value !== "boolean") throw new MappingError(path, "invalid-type", "Expected a boolean.");
  return value;
}

function readNode(item, path) {
  readObject(item, path);
  const type = readChoice(item.type, `${path}.type`, Object.keys(NODE_FIELDS));
  readObject(item, path, ["id", "type", "label", ...NODE_FIELDS[type]]);
  const node = { id: readId(item.id, `${path}.id`), type };
  if (Object.hasOwn(item, "label")) node.label = readText(item.label, `${path}.label`, 128);
  const ref = (field) => readId(item[field], `${path}.${field}`);
  switch (type) {
    case "fader": {
      const min = readNumber(item.min, `${path}.min`);
      const max = readNumber(item.max, `${path}.max`);
      if (max <= min) throw new MappingError(`${path}.max`, "invalid-range", "Maximum must exceed minimum.");
      const step = Object.hasOwn(item, "step") ? readNumber(item.step, `${path}.step`) : 0.1;
      // Subtraction can round a decimal range down, such as 0.3 - 0.2.
      const rounding = Number.EPSILON * Math.max(Math.abs(min), Math.abs(max));
      if (step <= 0 || step > max - min + rounding) {
        throw new MappingError(`${path}.step`, "invalid-range", "Step must be positive and fit within the fader range.");
      }
      const initial = readNumber(item.initial, `${path}.initial`, min, max);
      return { ...node, min, max, step, initial };
    }
    case "switch":
      return { ...node, initial: readBoolean(item.initial, `${path}.initial`) };
    case "constant":
      return { ...node, value: typeof item.value === "boolean" ? item.value : readNumber(item.value, `${path}.value`) };
    case "add":
    case "and":
    case "or": {
      const inputs = readList(item.inputs, `${path}.inputs`, readId);
      if (!inputs.length) throw new MappingError(`${path}.inputs`, "invalid-range", "At least one input is required.");
      return { ...node, inputs };
    }
    case "scale":
      return { ...node, input: ref("input"), factor: readNumber(item.factor, `${path}.factor`) };
    case "clamp": {
      const min = readNumber(item.min, `${path}.min`);
      const max = readNumber(item.max, `${path}.max`, min);
      return { ...node, input: ref("input"), min, max };
    }
    case "if":
      return { ...node, condition: ref("condition"), then: ref("then"), else: ref("else") };
    case "compare":
      return { ...node, op: readChoice(item.op, `${path}.op`, Object.keys(COMPARISONS)),
        left: ref("left"), right: ref("right") };
    case "not":
      return { ...node, input: ref("input") };
  }
}

function readBinding(item, path) {
  readObject(item, path, ["source", "deviceId", "channel", "parameter", "band", "input", "mode"]);
  const source = readId(item.source, `${path}.source`);
  const deviceId = readText(item.deviceId, `${path}.deviceId`, 256);
  const target = targetFields(item, path, MappingError);
  const binding = { source, deviceId, ...target };
  if (Object.hasOwn(item, "mode")) {
    const modes = PARAMETERS[target.parameter].kind === "number" ? ["absolute", "relative"] : ["absolute"];
    binding.mode = readChoice(item.mode, `${path}.mode`, modes);
  }
  return binding;
}

function inferType(node, path, resolve) {
  const ref = (field, expected) => resolve(node[field], `${path}.${field}`, expected);
  const refs = (expected) => {
    node.inputs.forEach((id, index) => resolve(id, `${path}.inputs[${index}]`, expected));
    return expected;
  };

  switch (node.type) {
    case "fader": return "number";
    case "switch": return "boolean";
    case "constant": return typeof node.value;
    case "add": return refs("number");
    case "and":
    case "or": return refs("boolean");
    case "scale":
    case "clamp": return ref("input", "number");
    case "not": return ref("input", "boolean");
    case "compare":
      ref("left", "number");
      ref("right", "number");
      return "boolean";
    case "if":
      ref("condition", "boolean");
      return ref("else", ref("then"));
  }
}

function checkGraph(nodes, bindings) {
  const entries = new Map();
  nodes.forEach((node, index) => {
    const path = `nodes[${index}]`;
    if (entries.has(node.id)) throw new MappingError(`${path}.id`, "duplicate-id", `Duplicate ID ${node.id}.`);
    entries.set(node.id, { node, path, references: new Set() });
  });

  const visiting = new Set();
  function resolve(id, path, expected) {
    const entry = entries.get(id);
    if (!entry) throw new MappingError(path, "missing-reference", `Unknown node ${id}.`);
    if (visiting.has(id)) throw new MappingError(path, "cycle", `Dependency cycle through ${id}.`);
    if (!entry.type) {
      visiting.add(id);
      entry.type = inferType(entry.node, entry.path, (reference, referencePath, referenceType) => {
        entry.references.add(reference);
        return resolve(reference, referencePath, referenceType);
      });
      visiting.delete(id);
    }
    if (expected && entry.type !== expected) {
      throw new MappingError(path, "type-mismatch", `Node ${id} must have type ${expected}.`);
    }
    return entry.type;
  }

  for (const [id, entry] of entries) resolve(id, entry.path);
  const targets = new Set();
  bindings.forEach((binding, index) => {
    const { source, deviceId, parameter } = binding;
    const path = `bindings[${index}]`;
    resolve(source, `${path}.source`, PARAMETERS[parameter].kind === "boolean" ? "boolean" : "number");
    const target = JSON.stringify([deviceId, targetKey(binding)]);
    if (targets.has(target)) throw new MappingError(path, "duplicate-target", "Target already has a binding.");
    targets.add(target);
  });
  return entries;
}

function evaluateNode(node, valueFor) {
  switch (node.type) {
    case "fader":
    case "switch": return node.initial;
    case "constant": return node.value;
    case "add": return node.inputs.reduce((sum, id) => sum + valueFor(id), 0);
    case "scale": return valueFor(node.input) * node.factor;
    case "clamp": return Math.max(node.min, Math.min(node.max, valueFor(node.input)));
    case "if": return valueFor(valueFor(node.condition) ? node.then : node.else);
    case "compare": return COMPARISONS[node.op](valueFor(node.left), valueFor(node.right));
    case "and": return node.inputs.every(valueFor);
    case "or": return node.inputs.some(valueFor);
    case "not": return !valueFor(node.input);
  }
}

function evaluateBindings(entries, controls, bindings, overrides) {
  const values = new Map();
  for (const [id, value] of Object.entries(readObject(overrides, "values"))) {
    const path = `values.${id}`;
    const control = controls.get(id);
    if (!control) throw new MappingError(path, "unknown-control", "Unknown control.");
    values.set(id, control.type === "fader" ? readNumber(value, path, control.min, control.max) : readBoolean(value, path));
  }

  function valueFor(id) {
    if (values.has(id)) return values.get(id);
    const { node, path } = entries.get(id);
    const value = evaluateNode(node, valueFor);
    if (typeof value === "number" && !Number.isFinite(value)) {
      throw new MappingError(path, "non-finite-result", "Calculation exceeded the finite number range.");
    }
    values.set(id, value);
    return value;
  }

  return bindings.map((binding) => ({ ...binding, offset: Number(valueFor(binding.source)) }));
}

function referencedControls(entries, controls, source) {
  if (!entries.has(source)) throw new MappingError("source", "missing-reference", `Unknown node ${source}.`);
  const found = [];
  const visited = new Set();
  function visit(id) {
    if (visited.has(id)) return;
    visited.add(id);
    if (controls.has(id)) found.push(id);
    else for (const reference of entries.get(id).references) visit(reference);
  }
  visit(source);
  return found;
}

// A virtual offset starts at its configured origin. An absolute control instead
// starts at the device value, provided every target agrees on that position.
export function capturedPositions(mapping, rows) {
  const positions = Object.fromEntries(mapping.controls.map(node => [node.id, node.initial]));
  const mixed = new Set();
  const targets = new Map(rows.map(row => [targetKey(row), row.current]));
  const direct = new Map(mapping.controls.map(node => [node.id, node]));
  const absolute = mapping.profile.bindings.filter(binding =>
    bindingMode(binding) === "absolute" && targets.has(targetKey(binding)));
  for (const binding of absolute) {
    const node = direct.get(binding.source);
    if (!node) continue;
    const current = Number(targets.get(targetKey(binding)));
    if (node.type === "switch") positions[node.id] = Boolean(current);
    else if (current >= node.min && current <= node.max) positions[node.id] = current;
  }
  // Avoid guessing an inverse for an expression or picking one channel
  // arbitrarily when the linked values differ.
  for (const binding of mapping.evaluate(positions)) {
    if (bindingMode(binding) !== "absolute" || !targets.has(targetKey(binding))) continue;
    if (binding.offset !== Number(targets.get(targetKey(binding)))) {
      for (const id of mapping.controlsFor(binding.source)) mixed.add(id);
    }
  }
  for (const id of mixed) positions[id] = direct.get(id).initial;
  return { positions, mixed };
}

export function compileMapping(input) {
  readObject(input, "profile", ["version", "name", "nodes", "bindings"]);
  if (input.version !== 1) throw new MappingError("version", "unsupported-version", "Expected profile version 1.");
  const name = readText(input.name, "name", 128);
  const nodes = readList(input.nodes, "nodes", readNode);
  const bindings = readList(input.bindings, "bindings", readBinding);
  const entries = checkGraph(nodes, bindings);
  const controls = new Map(nodes.filter(({ type }) => type === "fader" || type === "switch")
    .map((node) => [node.id, node]));

  return {
    profile: {
      version: 1,
      name,
      nodes: nodes.map((node) => node.inputs ? { ...node, inputs: [...node.inputs] } : { ...node }),
      bindings: bindings.map((binding) => ({ ...binding })),
    },
    controls: Array.from(controls.values(), (control) => ({ ...control })),
    typeOf: source => entries.get(source)?.type,
    controlsFor: (source) => referencedControls(entries, controls, source),
    evaluate: (values = {}) => evaluateBindings(entries, controls, bindings, values),
  };
}

import { bindingMode, mappingOutputs, PARAMETERS, targetKey } from "./mapping-parameters.js";
import { capturedPositions, compileMapping } from "./fader-mapping.js";
import { t } from "./i18n.js";

const storageKey = "dsp408.ui.faderProfile.v1";
const emptySnapshot = Object.freeze({ profile: null, revision: "none" });
const changedProfile = "The fader profile changed. Read the current profile and try again.";
const staleDsp = "The DSP settings changed. Enable assistant fader control again.";
const invalidProfile = "Provide a valid version 1 fader profile.";
const maxProfileLength = 65536;
const selected = "@selected";
const toolArguments = new Map([
  ["dsp_read_fader_profile", []], ["dsp_propose_fader_profile", ["profile_json"]],
  ["dsp_set_fader", ["control_id", "value", "profile_revision", "grant_id"]],
]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function newId() {
  return Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), byte =>
    byte.toString(16).padStart(2, "0")).join("");
}

function profileDigest(canonical) {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < canonical.length; index++) {
    hash = BigInt.asUintN(64, (hash ^ BigInt(canonical.charCodeAt(index))) * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

function freezeProfile(profile) {
  for (const node of profile.nodes) {
    if (node.inputs) Object.freeze(node.inputs);
    Object.freeze(node);
  }
  for (const binding of profile.bindings) Object.freeze(binding);
  Object.freeze(profile.nodes);
  Object.freeze(profile.bindings);
  return Object.freeze(profile);
}

function checkedMapping(profile) {
  const mapping = compileMapping(profile);
  mapping.evaluate();
  return mapping;
}

export function createFaderProfileStore({ storage, eventTarget = globalThis } = {}) {
  const backing = () => storage ?? globalThis.localStorage;
  const listeners = new Set();
  let cached;

  function read() {
    try {
      const raw = backing().getItem(storageKey);
      if (raw === null) {
        cached = undefined;
        return emptySnapshot;
      }
      if (cached?.raw === raw) return cached.snapshot;
      const stored = JSON.parse(raw);
      const token = stored?.revision;
      const saved = typeof token === "string" && /^[a-f0-9]{32}$/.test(token);
      const { profile } = checkedMapping(saved ? stored.profile : stored);
      const canonical = JSON.stringify(profile);
      const revision = `${saved ? token : "legacy"}-${profileDigest(canonical)}`;
      if (cached?.canonical === canonical && cached.snapshot.revision === revision) {
        cached.raw = raw;
        return cached.snapshot;
      }
      const snapshot = Object.freeze({ profile: freezeProfile(profile), revision });
      cached = { raw, canonical, snapshot };
      return snapshot;
    } catch {
      cached = undefined;
      throw failure("device_error", t("Could not load the saved fader profile."));
    }
  }

  function notify() {
    for (const listener of listeners) listener();
  }

  function handleStorage(event) {
    if (event.key !== storageKey && event.key !== null) return;
    try {
      if (event.storageArea && event.storageArea !== backing()) return;
    } catch {
      // Subscribers still need to notice that the saved profile cannot be read.
    }
    notify();
  }

  function subscribe(listener) {
    if (!listeners.size) eventTarget.addEventListener?.("storage", handleStorage);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) eventTarget.removeEventListener?.("storage", handleStorage);
    };
  }

  function save(input, expectedRevision) {
    const { profile } = checkedMapping(input);
    const canonical = JSON.stringify(profile);
    const token = newId();
    const raw = JSON.stringify({ revision: token, profile });
    const revision = `${token}-${profileDigest(canonical)}`;
    let current;
    try {
      current = read();
    } catch {
      if (expectedRevision !== undefined) throw failure("fader_profile_changed", t(changedProfile));
    }
    if (expectedRevision !== undefined && expectedRevision !== current.revision) {
      throw failure("fader_profile_changed", t(changedProfile));
    }
    if (cached?.canonical === canonical) return current;
    try {
      backing().setItem(storageKey, raw);
    } catch {
      throw failure("device_error", t("Could not save this profile in the browser. Download the JSON to keep it."));
    }
    notify();
    const saved = read();
    if (saved.revision !== revision) throw failure("fader_profile_changed", t(changedProfile));
    return saved;
  }

  return { read, save, subscribe };
}

function exactArguments(args, keys) {
  return args && [Object.prototype, null].includes(Object.getPrototypeOf(args)) &&
    Object.keys(args).length === keys.length && keys.every(key => Object.hasOwn(args, key));
}

function operationExpired(operation) {
  if (!operation) return false;
  const { signal, expiresAt } = operation;
  return signal?.aborted || (expiresAt !== undefined && (!Number.isFinite(expiresAt) || Date.now() >= expiresAt));
}

function profileAvailable(profile, { deviceId, identity, channels = [], inputIds }) {
  if (!deviceId || identity == null || !profile.bindings.length ||
      !profile.nodes.some(node => node.type === "fader" || node.type === "switch")) return false;
  const targets = new Set();
  for (const binding of profile.bindings) {
    const { deviceId: target, channel, parameter } = binding;
    const key = targetKey(binding);
    const available = channels.find(item => item.id === channel);
    if ((target !== selected && target !== deviceId) || targets.has(key) || !available?.parameters.includes(parameter) ||
        (binding.band && binding.band > available.bandCount) || (binding.input && inputIds && !inputIds.includes(binding.input))) return false;
    targets.add(key);
  }
  return true;
}

function reviewBindings(mapping) {
  const targets = new Map();
  if (!mapping) return targets;
  const defaults = mapping.evaluate();
  const examples = new Map();
  for (const control of mapping.controls) {
    if (examples.size === defaults.length) break;
    const alternatives = control.type === "switch" ? [!control.initial] : [control.min, control.max];
    for (const value of alternatives) {
      if (value === control.initial) continue;
      let changed;
      try {
        changed = mappingOutputs(mapping.evaluate({ [control.id]: value }), defaults);
      } catch {
        // A sample can make a previously unused branch non-finite.
        continue;
      }
      changed.forEach((entry, index) => {
        const { offset } = entry;
        if (mapping.controlsFor(entry.source).includes(control.id) && Number.isFinite(offset) && !examples.has(index)) {
          examples.set(index, Object.freeze({ control_id: control.id, value, offset }));
        }
      });
    }
  }
  defaults.forEach(({ offset, ...target }, index) => {
    const example = examples.get(index);
    const mode = bindingMode(target);
    const { source, deviceId, channel, parameter, band, input } = target;
    const address = { deviceId, channel, parameter, ...(band && { band }), ...(input && { input }) };
    const binding = Object.freeze({ source, mode, default_value: offset, offset: mode === "relative" ? 0 : offset, ...(example && { example }) });
    targets.set(JSON.stringify([target.deviceId, targetKey(target)]), { address, binding });
  });
  return targets;
}

export function createAssistantFaders({ profiles, runtime, translate = t }) {
  const listeners = new Set();
  let grant;
  let pendingProposal;
  let publishedStatus;

  function error(code, message) {
    return failure(code, translate(message));
  }

  function cancel(active = grant) {
    if (!active || active !== grant) return;
    grant = undefined;
    runtime.disarm();
  }

  function matches(active, snapshot, environment) {
    if (!active || active !== grant || active.revision !== snapshot?.revision ||
        active.profile !== snapshot.profile || active.deviceId !== environment.deviceId ||
        !profileAvailable(active.profile, environment)) return false;
    if (!active.ready && active.connectionIdentity !== undefined) {
      return active.connectionIdentity === environment.connectionIdentity;
    }
    return active.identity === environment.identity;
  }

  function inspect() {
    let snapshot, readError;
    try {
      snapshot = profiles.read();
    } catch (cause) {
      readError = cause;
    }
    const environment = runtime.describe();
    if (grant && !matches(grant, snapshot, environment)) cancel();
    const profile = snapshot?.profile;
    const status = Object.freeze({
      enabled: grant?.ready === true,
      canEnable: (!grant || grant.ready) && Boolean(profile && profileAvailable(profile, environment)),
      profile_name: profile?.name ?? null,
      profile_revision: snapshot?.revision ?? null,
      device_id: environment.deviceId ?? null,
    });
    return { snapshot, readError, environment, status };
  }

  function publish(status) {
    if (publishedStatus && Object.keys(status).every(key => status[key] === publishedStatus[key])) return;
    publishedStatus = status;
    for (const listener of listeners) listener();
  }

  function sync() {
    const { status } = inspect();
    publish(status);
    return status;
  }

  function subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }

  function disable() {
    cancel();
    sync();
  }

  function isScopeCurrent(active) {
    if (grant !== active || operationExpired(active.operation)) return false;
    try {
      return matches(active, profiles.read(), runtime.describe());
    } catch {
      return false;
    }
  }

  async function enable() {
    const { snapshot, environment, readError, status } = inspect();
    if (readError) throw readError;
    if (grant?.ready) return status;
    if (!snapshot.profile) throw error("unavailable", "No active fader profile is available.");
    if (!status.canEnable) throw error("unavailable", "The active fader profile cannot control the selected DSP.");
    const mapping = compileMapping(snapshot.profile);
    const active = { id: newId(), revision: snapshot.revision, profile: snapshot.profile, deviceId: environment.deviceId,
      identity: environment.identity, connectionIdentity: environment.connectionIdentity,
      mapping, defaults: mapping.evaluate(), values: Object.create(null), ready: false };
    grant = active;
    sync();
    try {
      const rows = await runtime.capture(mapping.profile.bindings, { isCurrent: () => isScopeCurrent(active) });
      const start = capturedPositions(mapping, rows);
      active.values = start.positions;
      active.mixed = start.mixed;
      active.defaults = mapping.evaluate(start.positions);
      const after = inspect();
      if (!matches(active, after.snapshot, after.environment)) {
        throw active.revision !== after.snapshot?.revision ? error("fader_profile_changed", changedProfile) :
          error("stale", staleDsp);
      }
      active.identity = after.environment.identity;
      active.ready = true;
      return sync();
    } catch (cause) {
      cancel(active);
      sync();
      throw cause;
    }
  }

  function propose(args, snapshot) {
    if (typeof args.profile_json !== "string" || args.profile_json.length > maxProfileLength) {
      throw error("invalid_arguments", invalidProfile);
    }
    let mapping;
    try {
      mapping = checkedMapping(JSON.parse(args.profile_json));
    } catch {
      throw error("invalid_arguments", invalidProfile);
    }
    const current = reviewBindings(snapshot.profile && compileMapping(snapshot.profile));
    const incoming = reviewBindings(mapping);
    const targets = Array.from(new Set([...current.keys(), ...incoming.keys()]), key => {
      const { address } = current.get(key) ?? incoming.get(key);
      return Object.freeze({ ...address,
        current: current.get(key)?.binding ?? null, proposed: incoming.get(key)?.binding ?? null });
    });
    const proposal = Object.freeze({ proposal_id: newId(), profile: freezeProfile(mapping.profile),
      profile_revision: snapshot.revision, previous_name: snapshot.profile?.name ?? null, targets: Object.freeze(targets) });
    pendingProposal = { proposal, base: snapshot };
    return proposal;
  }

  function apply(proposal) {
    if (!pendingProposal || pendingProposal.proposal.proposal_id !== proposal?.proposal_id) {
      throw error("stale", "The fader profile proposal is no longer available.");
    }
    const { proposal: reviewed, base } = pendingProposal;
    pendingProposal = undefined;
    let active;
    try {
      active = profiles.read();
    } catch {
      throw error("fader_profile_changed", changedProfile);
    }
    if (active.profile !== base.profile || active.revision !== base.revision) {
      throw error("fader_profile_changed", changedProfile);
    }
    return profiles.save(reviewed.profile, base.revision);
  }

  async function setFader({ control_id, value, profile_revision, grant_id }, snapshot, operation) {
    if (typeof profile_revision !== "string" || typeof control_id !== "string" || typeof grant_id !== "string") {
      throw error("invalid_arguments", "Invalid assistant fader tool arguments.");
    }
    if (profile_revision !== snapshot.revision) throw error("fader_profile_changed", changedProfile);
    const active = grant;
    if (!active?.ready || grant_id !== active.id) {
      throw error("fader_permission_required", "Enable assistant fader control on this console first.");
    }
    if (active.operation) throw error("device_error", "An assistant fader command is already running.");
    const values = Object.assign(Object.create(null), active.values, { [control_id]: value });
    let offsets;
    try {
      offsets = mappingOutputs(active.mapping.evaluate(values), active.defaults)
        .filter(output => active.mapping.controlsFor(output.source).includes(control_id));
      if (offsets.some(output => !Number.isFinite(output.offset))) throw new RangeError();
    } catch {
      throw error("invalid_arguments", "The fader control or value is invalid.");
    }
    if (operationExpired(operation)) throw error("stale", staleDsp);
    active.operation = operation;
    const { signal } = operation;
    const abort = () => {
      cancel(active);
      sync();
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const result = offsets.length ? await runtime.apply(offsets) : { entries: [], suspended: false };
      const after = inspect();
      const expired = operationExpired(operation);
      const suspended = result.suspended || expired || !matches(active, after.snapshot, after.environment);
      const reply = { entries: result.entries, suspended, control_id, value, profile_revision };
      if (suspended) {
        const profileChanged = profile_revision !== after.snapshot?.revision;
        cancel(active);
        reply.error_code = profileChanged ? "fader_profile_changed" : expired ? "stale" : "device_error";
        reply.error = translate(profileChanged ? changedProfile : "The DSP fader changes could not all be verified.");
        sync();
      } else {
        active.values = values;
        active.mixed.delete(control_id);
      }
      return reply;
    } catch (cause) {
      if (cause.target) throw error("invalid_arguments", "The fader value would exceed a DSP setting limit.");
      cancel(active);
      sync();
      throw error(cause.code === "fader-stale" ? "stale" : "device_error", staleDsp);
    } finally {
      signal?.removeEventListener("abort", abort);
      active.operation = undefined;
    }
  }

  async function call(name, args, { signal, expiresAt } = {}) {
    const fields = toolArguments.get(name);
    if (!fields) throw error("unavailable", "This assistant fader tool is unavailable.");
    if (!exactArguments(args, fields)) throw error("invalid_arguments", "Invalid assistant fader tool arguments.");
    const { snapshot, readError, status, environment } = inspect();
    publish(status);
    if (readError) throw readError;
    if (name === "dsp_set_fader") return setFader(args, snapshot, { signal, expiresAt });
    if (name === "dsp_propose_fader_profile") return propose(args, snapshot);
    const controls = snapshot.profile ? compileMapping(snapshot.profile).controls : [];
    const parameters = Object.fromEntries(Object.entries(PARAMETERS).map(([id, { kind, unit, min, max, choices, selector }]) =>
      [id, { kind, min, max, unit, ...(choices && { choices }), ...(selector && { selector }) }]));
    return { ...status, parameters, available_targets: environment.channels ?? [], profile: snapshot.profile, grant_id: grant?.ready ? grant.id : null, controls: controls.map(control => ({
      ...control, value: grant?.mixed?.has(control.id) ? null : grant?.values[control.id] ?? control.initial,
    })) };
  }

  profiles.subscribe(sync);
  return { status: () => inspect().status, sync, subscribe, enable, disable, call, apply };
}

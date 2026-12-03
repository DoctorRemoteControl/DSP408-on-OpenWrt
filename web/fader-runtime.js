import { captureMappingValue, mappingArguments, mappingBandCount, mappingBankFields, mappingFieldPath,
  mappingInputs, mappingRead, requestedValue, uniqueRow } from "./fader-codecs.js";
import { t } from "./i18n.js";
import { bindingMode, PARAMETERS, policyOperation, targetKey } from "./mapping-parameters.js";
import { channelLabel } from "./settings-fields.js";
import { hasScalar } from "./settings-capabilities.js";

const selected = "@selected";
const legacy = new Set(["gain", "limiter-threshold"]);
const stale = "DSP settings changed. Review the current values before applying again.";
const unconfirmed = "Could not verify the change on the DSP";
const versionPattern = /^[1-9][0-9]{0,18}$/;
const rejectedStatuses = new Set([400, 403, 404, 405, 409, 415, 503]);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function staleError() {
  return Object.assign(new Error(t(stale)), { code: "fader-stale" });
}

function requireVersion(version) {
  if (typeof version !== "string" || !versionPattern.test(version)) {
    throw new Error(t("The DSP settings snapshot version is unavailable"));
  }
  return version;
}

export function createFaderRuntime(device, { settingSupported, readStructured, isCurrent, readDeviceStatus, onSnapshot }) {
  const ids = [...device.inputIds, ...device.outputIds];
  const deviceId = () => device.host?.connected === false || device.previewMode ? null :
    device.host?.deviceId ?? device.host?.target?.id ?? device.deviceId ?? selected;
  const identity = () => "targetIdentity" in device ? device.targetIdentity :
    JSON.stringify([deviceId(), device.host?.identity, device.host?.target, device.host?.transport]);
  let captureScope;

  function disarm() {
    const previous = captureScope;
    captureScope = undefined;
    previous?.controller.abort();
  }

  function describe() {
    const id = deviceId();
    const binding = id && identity();
    function channels(writable) {
      return id ? ids.map(channel => {
        const parameters = Object.keys(PARAMETERS).filter(parameter => available(channel, parameter, writable));
        return { id: channel, label: channelLabel(device.channels, channel), parameters,
          ...(parameters.some(parameter => PARAMETERS[parameter].selector === "band") ? {bandCount: mappingBandCount(device, channel)} : {}) };
      }).filter(channel => channel.parameters.length) : [];
    }
    return { deviceId: id, identity: binding == null ? null : JSON.stringify([binding, device.firmware]),
      connectionIdentity: binding, label: device.host?.label ?? (id !== selected ? id : undefined) ?? t("Selected DSP"),
      inputIds: mappingInputs(device), channels: channels(true), displayChannels: channels(false) };
  }

  function available(channel, parameter, writable) {
    const read = mappingRead(device, {channel, parameter});
    if (!read || device.linkEditorOnly) return false;
    if (read.operation !== "status" && !device.canRead(read.operation, channel)) return false;
    if (!writable) return read.operation !== "status" || hasScalar(device, channel, read.write, PARAMETERS[parameter].field);
    if (device.host?.readOnly || !device.canRead("links-json", channel) || (device.liveConsole && !device.liveWrites)) return false;
    const verifiedChannels = device.host?.faderWriteChannels?.[read.write];
    if (verifiedChannels !== undefined && (!Array.isArray(verifiedChannels) || !verifiedChannels.includes(channel))) return false;
    if (device.host?.nativeWrites) {
      const fields = device.host.nativeWrites[read.write]?.optional_form;
      if (!fields?.includes("fader_guard") || (!legacy.has(parameter) && !fields.includes("fader_target"))) return false;
    }
    return settingSupported(read.write, channel);
  }

  function assertCurrent(scope) {
    if (!isCurrent() || scope !== captureScope || !scope.deviceId || scope.identity == null ||
        scope.deviceId !== deviceId() || scope.identity !== identity() ||
        (scope.firmware !== undefined && scope.firmware !== device.firmware) ||
        (scope.isCurrent && !scope.isCurrent())) throw staleError();
  }

  function targets(items, scope) {
    const records = new Map();
    for (const item of items) {
      const { source, deviceId: id, channel, parameter, mode, band, input } = item;
      if (id !== selected && id !== scope.deviceId) {
        throw new Error(t("Select DSP {0} before capturing its fader settings.", id));
      }
      const spec = PARAMETERS[parameter];
      if (!Object.hasOwn(PARAMETERS, parameter) || (mode !== undefined && !["absolute", "relative"].includes(mode)) ||
          (bindingMode(item) === "relative" && spec.kind !== "number") ||
          (spec.selector === "band" ? !Number.isInteger(band) || band < 1 || band > mappingBandCount(device, channel) : band !== undefined) ||
          (spec.selector === "input" ? !mappingInputs(device).includes(input) : input !== undefined)) {
        throw new Error(t("Fader control is unavailable for {0}.", channel));
      }
      const target = { source, deviceId: scope.deviceId, channel, parameter,
        ...(mode !== undefined ? {mode} : {}), ...(spec.selector ? {[spec.selector]: item[spec.selector]} : {}) };
      const key = targetKey(target);
      if (records.has(key)) throw new Error(t("Multiple fader bindings address the same parameter on {0}.", channel));
      records.set(key, target);
    }
    return records;
  }

  function checkWritable() {
    if (!device.writableStatus()) throw new Error(t("Channel settings are not ready"));
  }

  function checkTarget({ channel, parameter }) {
    if (!ids.includes(channel) || !available(channel, parameter, true)) {
      throw new Error(t("Fader control is unavailable for {0}.", channel));
    }
  }

  async function readSnapshot(scope) {
    assertCurrent(scope);
    const read = async (operation, params) => {
      const response = await readStructured(operation, params);
      assertCurrent(scope);
      return response;
    };
    let status;
    let statusVersion;
    if (device.cachedSettings) {
      const cached = await device.request(device.operationUrl("cached-status"));
      assertCurrent(scope);
      if (cached?.state !== "ready") throw new Error(t("The DSP settings snapshot is unavailable"));
      status = cached.status;
      statusVersion = requireVersion(cached.settings_version);
    } else {
      // The routed OpenWrt adapter attaches the configuration token to status.
      status = await read(!device.host?.nativeWrites && device.canRead("channel-status") ? "channel-status" : "status");
      statusVersion = requireVersion(status?.settings_version);
    }
    const firmware = status?.firmware;
    if (!firmware || firmware !== device.firmware) throw staleError();
    const routerCache = Boolean(device.cachedSettings || device.host?.nativeWrites);
    const statusRows = new Map(ids.map(id => [id, uniqueRow(status.channels, "id", id)]));
    const links = await read("links-json");
    const linkVersion = routerCache || links.settings_version !== undefined ? requireVersion(links.settings_version) : undefined;
    const sharedVersion = routerCache || status.cache_phase !== undefined || linkVersion === statusVersion;
    const linkRows = new Map(ids.map(id => {
      const row = uniqueRow(device.inputIds.includes(id) ? links.inputs : links.outputs, "channel", id);
      return [id, [row.state, row.owner, row.members]];
    }));
    if (links.firmware !== firmware || (linkVersion !== undefined && sharedVersion && linkVersion !== statusVersion)) {
      throw staleError();
    }

    const payloads = new Map([["status", status]]);
    const versions = new Map([["status", statusVersion]]);
    const banks = new Map([["status", mappingBankFields("status", status)]]);
    const current = new Map();
    for (const [key, target] of scope.targets) {
      const { channel } = target;
      const [state, owner, members] = linkRows.get(channel);
      if (state !== "independent" || owner !== null || !Array.isArray(members) || members.length ||
          Array.from(linkRows.values()).some(([, , others]) => Array.isArray(others) && others.includes(channel))) {
        throw new Error(t("Fader control requires a confirmed independent channel: {0}.", channel));
      }
      const source = mappingRead(device, target);
      if (!source) throw staleError();
      if (!payloads.has(source.key)) {
        const payload = await read(source.operation, source.params);
        const version = requireVersion(payload.settings_version);
        if (payload.firmware !== firmware || (sharedVersion && version !== statusVersion)) throw staleError();
        payloads.set(source.key, payload);
        versions.set(source.key, version);
        banks.set(source.key, mappingBankFields(source.operation, payload));
      }
      const checkGains = source.operation === "matrix-json" && settingSupported("matrix-gain", channel);
      const value = captureMappingValue(device, target, payloads.get(source.key), source, checkGains);
      current.set(key, { value, source });
    }
    onSnapshot?.(statusRows, payloads.get("limiters-json")?.outputs, payloads);
    return { versions, payloads, banks, linkVersion, current, sharedVersion, linkRows,
      preset: [status.active_slot, status.preset_name] };
  }

  function verifySnapshot(previous, actual, change) {
    if (previous.sharedVersion !== actual.sharedVersion || !equal(previous.preset, actual.preset) ||
        !equal(Array.from(previous.linkRows), Array.from(actual.linkRows)) ||
        ((!change || !actual.sharedVersion) && previous.linkVersion !== actual.linkVersion)) throw staleError();
    const changedBank = change && previous.current.get(targetKey(change)).source.key;
    const changedField = change && mappingFieldPath(change);
    for (const [bank, version] of previous.versions) {
      if ((!change || (!actual.sharedVersion && bank !== changedBank)) && version !== actual.versions.get(bank)) throw staleError();
      const before = previous.banks.get(bank), after = actual.banks.get(bank);
      const keys = Object.keys(before);
      if (!after || keys.length !== Object.keys(after).length || keys.some(key =>
        !Object.hasOwn(after, key) || (!(bank === changedBank && key === changedField) && before[key] !== after[key]))) throw staleError();
    }
  }

  function entry(target, scope) {
    const key = targetKey(target);
    return { ...target, baseline: scope.baselines.get(key), current: scope.snapshot.current.get(key).value };
  }

  async function capture(bindings, { isCurrent: isCaptureCurrent } = {}) {
    disarm();
    const scope = { controller: new AbortController(), deviceId: deviceId(), identity: identity(),
      firmware: device.firmware, isCurrent: isCaptureCurrent };
    captureScope = scope;
    try {
      assertCurrent(scope);
      scope.targets = targets(bindings, scope);
      if (!scope.targets.size) throw new Error(t("Choose at least one fader binding."));
      return await device.queueTask(async () => {
        assertCurrent(scope);
        if (!device.writableStatus() && readDeviceStatus) await readDeviceStatus();
        assertCurrent(scope);
        checkWritable();
        scope.firmware = device.firmware;
        for (const target of scope.targets.values()) checkTarget(target);
        scope.snapshot = await readSnapshot(scope);
        assertCurrent(scope);
        scope.baselines = new Map(Array.from(scope.snapshot.current, ([key, record]) => [key, record.value]));
        return Array.from(scope.targets.values(), target => entry(target, scope));
      });
    } catch (error) {
      if (captureScope === scope) disarm();
      throw error;
    }
  }

  function preview(outputs) {
    const scope = captureScope;
    if (!scope?.baselines) throw new Error(t("Capture the current DSP settings first."));
    assertCurrent(scope);
    const requestedTargets = Array.from(targets(outputs, scope).values());
    return outputs.map(({ offset }, index) => {
      const target = requestedTargets[index], key = targetKey(target);
      const captured = scope.targets.get(key);
      if (!captured || captured.source !== target.source || bindingMode(captured) !== bindingMode(target) || !Number.isFinite(offset)) {
        throw new Error(t("Capture the current DSP settings first."));
      }
      const current = entry(target, scope);
      const { min, max, unit } = PARAMETERS[target.parameter];
      const value = bindingMode(target) === "relative" ? current.baseline + offset : offset;
      const requested = requestedValue(target.parameter, value, device);
      if (!Number.isFinite(requested) || requested < min || requested > max) {
        throw Object.assign(new Error(t("The requested value for {0} is outside the range {1} to {2}{3}.",
          target.channel, min, max, unit ? " " + unit : "")), { target });
      }
      return { ...current, offset, requested };
    });
  }

  async function write(entry, snapshot, scope, widgetId) {
    const { source } = snapshot.current.get(targetKey(entry));
    const args = mappingArguments(device, entry, snapshot.payloads.get(source.key), source);
    const body = new URLSearchParams({ channel: entry.channel, settings_version: snapshot.versions.get(source.key) });
    args.forEach((value, i) => body.set(i === 0 ? "value" : "arg" + i, value));
    if (device.cachedSettings && !device.host) body.set("fader_guard", "1");
    if (((device.cachedSettings && !device.host) || device.host?.nativeWrites) && !legacy.has(entry.parameter)) {
      body.set("fader_target", policyOperation(entry));
    }
    if (source.operation === "status") body.set("readback", "1");
    const reply = await device.request(device.operationUrl(source.write), {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body, faderBinding: true,
      signal: scope.controller.signal, validateFaderBinding: () => assertCurrent(scope), widgetId,
    });
    if (reply?.ok !== true) throw new Error(t("The response did not confirm the change"));
    return reply.settings_version;
  }

  async function apply(outputs, { widgetId, targetLimits } = {}) {
    const scope = captureScope;
    const entries = preview(outputs).map(entry => ({ ...entry, state: "not-sent" }));
    return device.queueTask(async () => {
      try {
        assertCurrent(scope);
        checkWritable();
        let snapshot = await readSnapshot(scope);
        assertCurrent(scope);
        verifySnapshot(scope.snapshot, snapshot);
        for (const entry of entries) {
          entry.current = snapshot.current.get(targetKey(entry)).value;
          if (entry.requested === entry.current) entry.state = "unchanged";
        }
        const changes = entries.filter(entry => entry.state === "not-sent").sort((left, right) =>
          Number(left.requested > left.current) - Number(right.requested > right.current) ||
          targetKey(left).localeCompare(targetKey(right)));
        if (targetLimits) {
          const outside = changes.find(entry => {
            const raw = bindingMode(entry) === "absolute" ? entry.offset : entry.baseline + entry.offset;
            return !targetLimits.some(rule => rule.channel === entry.channel && rule.operation === policyOperation(entry) &&
              raw >= rule.min && raw <= rule.max && entry.requested >= rule.min && entry.requested <= rule.max);
          });
          if (outside) return { entries, error: t("This control cannot set {0} to that value.", outside.channel), suspended: false };
        }
        for (const entry of changes) {
          assertCurrent(scope);
          checkWritable();
          checkTarget(entry);
          let writeError;
          let reportedVersion;
          try {
            reportedVersion = await write(entry, snapshot, scope, widgetId);
          } catch (error) {
            if (error.code === "fader-stale") throw error;
            writeError = error;
          }
          entry.state = "unverified";
          const actual = await readSnapshot(scope);
          assertCurrent(scope);
          const key = targetKey(entry);
          const result = actual.current.get(key);
          entry.current = result.value;
          if (result.value !== entry.requested) {
            if (result.value === snapshot.current.get(key).value && rejectedStatuses.has(writeError?.httpStatus)) {
              entry.state = "failed";
            }
            throw writeError ?? new Error(t(unconfirmed));
          }
          const bank = result.source.key;
          const beforeArgs = mappingArguments(device, entry, snapshot.payloads.get(bank), result.source);
          const afterArgs = mappingArguments(device, entry, actual.payloads.get(bank), result.source);
          if (!equal(beforeArgs, afterArgs)) throw staleError();
          entry.state = "confirmed";
          const revision = actual.versions.get(result.source.key);
          if (reportedVersion !== undefined && reportedVersion !== revision) throw staleError();
          verifySnapshot(snapshot, actual, entry);
          if (writeError) throw writeError;
          snapshot = actual;
        }
        scope.snapshot = snapshot;
        return { entries, suspended: false };
      } catch (error) {
        if (captureScope === scope) disarm();
        return { entries, error: error.message, suspended: true };
      }
    });
  }

  return { describe, capture, preview, apply, disarm };
}

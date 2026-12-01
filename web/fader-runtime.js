import { dbInRange, storedDbStep } from "./db-steps.js";
import { t } from "./i18n.js";
import { channelProcessor, dynamicsSettingsEditable, dynamicsValue, processorLayout } from "./settings-dynamics.js";
import { channelLabel, gainRange } from "./settings-fields.js";

const selected = "@selected";
const gain = "gain";
const threshold = "limiter-threshold";
const stale = "DSP settings changed. Review the current values before applying again.";
const invalidSettings = "Invalid settings for {0}";
const unconfirmed = "Could not verify the change on the DSP";
const versionPattern = /^[1-9][0-9]{0,18}$/;
const rejectedStatuses = new Set([400, 403, 404, 405, 409, 415, 503]);
const targetKey = ({ channel, parameter }) => `${channel}/${parameter}`;
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function staleError() {
  return Object.assign(new Error(t(stale)), { code: "fader-stale" });
}

function uniqueRow(rows, key, id) {
  const matches = Array.isArray(rows) ? rows.filter(row => row?.[key] === id) : [];
  if (matches.length !== 1) throw new Error(t(invalidSettings, id));
  return matches[0];
}

function requireVersion(version) {
  if (typeof version !== "string" || !versionPattern.test(version)) {
    throw new Error(t("The DSP settings snapshot version is unavailable"));
  }
  return version;
}

function limiterValues(layout, row) {
  const values = layout.fields.map((field, index) => {
    const value = dynamicsValue(layout, row, index);
    return field.choices || dbInRange(value, field.min, field.max) ? value : undefined;
  });
  if (row.writable === false || values.includes(undefined) || !dynamicsSettingsEditable(layout, values)) {
    throw new Error(t(invalidSettings, row.channel));
  }
  return values;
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
    return { deviceId: id, identity: binding == null ? null : JSON.stringify([binding, device.firmware]),
      connectionIdentity: binding,
      label: device.host?.label ?? (id !== selected ? id : undefined) ?? t("Selected DSP"),
      channels: id ? ids.map(channel => ({ id: channel, label: channelLabel(device.channels, channel),
        parameters: [gain, threshold].filter(parameter => available(channel, parameter)) }))
        .filter(channel => channel.parameters.length) : [] };
  }

  function available(channel, parameter) {
    if (device.host?.readOnly || device.linkEditorOnly || !device.canRead("links-json", channel) ||
        (device.liveConsole && !device.liveWrites)) return false;
    const operation = parameter === gain ? gain : "limiter";
    const nativeWrites = device.host?.nativeWrites;
    const optionalFields = nativeWrites?.[operation]?.optional_form;
    if (nativeWrites && !(Array.isArray(optionalFields) && optionalFields.includes("fader_guard"))) return false;
    if (parameter === gain) return settingSupported(gain, channel);
    return parameter === threshold && settingSupported("limiter", channel) &&
      Boolean(channelProcessor(device, channel, "limiter"));
  }

  function assertCurrent(scope) {
    if (!isCurrent() || scope !== captureScope || !scope.deviceId || scope.identity == null ||
        scope.deviceId !== deviceId() || scope.identity !== identity() ||
        (scope.firmware !== undefined && scope.firmware !== device.firmware) ||
        (scope.isCurrent && !scope.isCurrent())) throw staleError();
  }

  function targets(items, scope) {
    const records = new Map();
    for (const { source, deviceId: id, channel, parameter } of items) {
      if (id !== selected && id !== scope.deviceId) {
        throw new Error(t("Select DSP {0} before capturing its fader settings.", id));
      }
      const target = { source, deviceId: scope.deviceId, channel, parameter };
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
    if (!ids.includes(channel) || !available(channel, parameter)) {
      throw new Error(t("Fader control is unavailable for {0}.", channel));
    }
  }

  async function readSnapshot(scope) {
    assertCurrent(scope);
    const read = async operation => {
      const response = await readStructured(operation);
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
    const scalar = new Map(Array.from(statusRows, ([id, row]) =>
      [id, [row.gain_db, row.name, row.muted, row.delay_ms, row.phase]]));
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

    const limiterTargets = Array.from(scope.targets.values()).filter(target => target.parameter === threshold);
    let limiterVersion;
    let limiterRows;
    if (limiterTargets.length) {
      limiterRows = await read("limiters-json");
      limiterVersion = requireVersion(limiterRows.settings_version);
      if (limiterRows.firmware !== firmware || (sharedVersion && limiterVersion !== statusVersion)) throw staleError();
    }

    const current = new Map();
    for (const [key, { channel, parameter }] of scope.targets) {
      const [state, owner, members] = linkRows.get(channel);
      if (state !== "independent" || owner !== null || !Array.isArray(members) || members.length ||
          Array.from(linkRows.values()).some(([, , others]) => Array.isArray(others) && others.includes(channel))) {
        throw new Error(t("Fader control requires a confirmed independent channel: {0}.", channel));
      }
      if (parameter === gain) {
        const row = statusRows.get(channel);
        if (row.evidence?.gain === "acknowledged" || !Number.isFinite(row.gain_db) ||
            !dbInRange(row.gain_db, gainRange.min, gainRange.max) || storedDbStep(row.gain_db, gain) !== row.gain_db) {
          throw new Error(t(invalidSettings, channel));
        }
        current.set(key, { value: row.gain_db, range: gainRange });
      } else {
        const config = channelProcessor(device, channel, "limiter");
        if (!config) throw new Error(t(invalidSettings, channel));
        const layout = processorLayout(config, device, firmware);
        const row = uniqueRow(limiterRows.outputs, "channel", channel);
        const [value, ...args] = limiterValues(layout, row);
        if (!Number.isFinite(row.threshold_db) || Number(value) !== row.threshold_db ||
            storedDbStep(value, "threshold") !== row.threshold_db) throw new Error(t(invalidSettings, channel));
        current.set(key, { value: row.threshold_db, range: layout.fields[0], args });
      }
    }
    const limiterBank = limiterRows?.outputs.map(row => [row.channel,
      [row.threshold_db, row.ratio, row.attack_ms, row.release_ms, row.knee_db, row.writable]])
      .sort(([left], [right]) => left.localeCompare(right));
    onSnapshot?.(statusRows, limiterRows?.outputs);
    return { statusVersion, limiterVersion, linkVersion, current, sharedVersion, scalar, linkRows, limiterBank,
      preset: [status.active_slot, status.preset_name] };
  }

  function verifySnapshot(previous, actual, change) {
    const gainChanged = change?.parameter === gain;
    const limiterChanged = change?.parameter === threshold;
    const scalar = Array.from(previous.scalar, ([id, row]) => [id, gainChanged && id === change.channel ?
      [change.requested, ...row.slice(1)] : row]);
    const limiterBank = previous.limiterBank?.map(([id, row]) => [id, limiterChanged && id === change.channel ?
      [change.requested, ...row.slice(1)] : row]);
    const sameStatus = previous.statusVersion === actual.statusVersion;
    const sameLimiter = previous.limiterVersion === actual.limiterVersion;
    const sameLinks = previous.linkVersion === actual.linkVersion;
    const versionMatches = !change ? sameStatus && sameLimiter && sameLinks : actual.sharedVersion ||
      (sameLinks && (gainChanged ? sameLimiter : sameStatus));
    if (previous.sharedVersion !== actual.sharedVersion || !versionMatches || !equal(previous.preset, actual.preset) ||
        !equal(scalar, Array.from(actual.scalar)) ||
        !equal(limiterBank, actual.limiterBank) || !equal(Array.from(previous.linkRows), Array.from(actual.linkRows))) {
      throw staleError();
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
      if (!captured || captured.source !== target.source || !Number.isFinite(offset)) {
        throw new Error(t("Capture the current DSP settings first."));
      }
      const current = entry(target, scope);
      const { min, max } = scope.snapshot.current.get(key).range;
      const value = current.baseline + offset;
      const requested = storedDbStep(value, target.parameter === gain ? gain : "threshold");
      if (!dbInRange(value, min, max) || !dbInRange(requested, min, max)) {
        throw Object.assign(new Error(t("The requested value for {0} is outside the range {1} to {2} dB.",
          target.channel, min, max)), { target });
      }
      return { ...current, offset, requested };
    });
  }

  async function write(entry, snapshot, scope, widgetId) {
    const scalar = entry.parameter === gain;
    const body = new URLSearchParams({ channel: entry.channel, value: entry.requested,
      settings_version: scalar ? snapshot.statusVersion : snapshot.limiterVersion });
    if (device.cachedSettings && !device.host) body.set("fader_guard", "1");
    if (scalar) body.set("readback", "1");
    else snapshot.current.get(targetKey(entry)).args.forEach((value, index) => body.set(`arg${index + 1}`, value));
    const reply = await device.request(device.operationUrl(scalar ? gain : "limiter"), {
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
            const operation = entry.parameter === gain ? gain : "limiter";
            const limits = targetLimits.find(rule => rule.channel === entry.channel && rule.operation === operation);
            return !limits || !dbInRange(entry.baseline + entry.offset, limits.min, limits.max) ||
              !dbInRange(entry.requested, limits.min, limits.max);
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
          if (result.value !== entry.requested || !equal(result.args, snapshot.current.get(key).args)) {
            if (result.value === snapshot.current.get(key).value && rejectedStatuses.has(writeError?.httpStatus)) {
              entry.state = "failed";
            }
            throw writeError ?? new Error(t(unconfirmed));
          }
          entry.state = "confirmed";
          const revision = entry.parameter === gain ? actual.statusVersion : actual.limiterVersion;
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

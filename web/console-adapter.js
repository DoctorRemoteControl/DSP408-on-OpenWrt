import { language, t } from "./i18n.js";
import { accountLink, bindSignOut, sessionHome } from "./account-session.js";
import { button, feedback, status } from "./settings-fields.js";

const endpoint = "./cgi-bin/dsp/v1";
const selectionKey = "dsp408-openwrt-device";
const deviceId = /^[a-z0-9][a-z0-9-]{0,23}$/;
const presets = ["presets-json", "preset-name-json", "active-preset-slot"];
const linkReads = ["links-json", "link-edit-capabilities"];
const linkWrites = ["link-edit-preview", "link-edit-apply"];
const presetWrites = ["preset-recall", "preset-store"];
const dynamics = ["gates-json", "limiters-json", "output-compressors-json"];
const accountConsole = new URLSearchParams(globalThis.location?.search).get("account") === "1";

async function api(path, { method = "GET", query, body, signal } = {}) {
  const params = new URLSearchParams(query);
  const headers = { "X-HTTP-Method-Override": method };
  if (body instanceof Blob) headers["Content-Type"] = "text/plain";
  const payload = body instanceof Blob || body === undefined ? body : new URLSearchParams(body);
  const response = await fetch(endpoint + path + (params.size ? `?${params}` : ""), {
    method, headers, signal, body: method === "POST" ? payload : undefined,
    credentials: "same-origin", cache: "no-store", redirect: "error",
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || data?.error || !data) {
    if (accountConsole && response.status === 401) location.replace(accountLink("./login.html"));
    const error = new Error(data?.error ? t(data.error) : `HTTP ${response.status}`);
    error.httpStatus = response.status;
    throw error;
  }
  return data;
}

function checkedSnapshot(data) {
  const ids = data.channels?.map(channel => channel?.id);
  if (typeof data.firmware !== "string" || !data.firmware.trim() || !ids?.length ||
      new Set(ids).size !== ids.length || ids.some(id => !/^(?:In[A-D]|Out[1-8])$/.test(id))) {
    throw new Error(t("Incomplete response from the DSP"));
  }
  return data;
}

function binding() {
  return globalThis.crypto.getRandomValues(new Uint32Array(4)).join("-");
}

function deviceLabel(target, firmware, includeVersion) {
  if (!firmware) return target.label;
  const model = firmware.split(" ")[0];
  if (target.id === "default" && target.label === "DSP408") return includeVersion ? firmware : model;
  return includeVersion && target.label !== firmware ? target.label + " · " + firmware : target.label;
}

function presetConflict() {
  const error = new Error(t("Preset settings changed. Read settings again."));
  error.httpStatus = 409;
  return error;
}

function profile(target, snapshot, index, native, selection) {
  const firmware = snapshot.firmware;
  const ids = snapshot.channels.map(channel => channel.id);
  const inputs = ids.filter(id => id.startsWith("In"));
  const outputs = ids.filter(id => id.startsWith("Out"));
  let reads = [], writes = [];
  const writeChannels = { "--set-gain": [], "--set-mute": [] };
  const readChannels = {};
  const allow = (operations, channels) => {
    for (const operation of operations) writeChannels[`--set-${operation}`] = channels;
  };
  const canWrite = index.write_enabled === true;
  const mini = /^(?:4x4MINI|4x4MINIPRO) V010$/.test(firmware);
  const compact = /^DSP20[46] V0104P?$/.test(firmware);
  if (target.transport === "usb") {
    if (native?.firmware === firmware && native.preset_slots?.length) {
      reads.push(...presets);
      if (native.preset_write) writes.push(...presetWrites);
    }
    if (mini) {
      reads.push("matrix-json", "crossovers-json", "peq-json", "gates-json", "output-compressors-json",
        "test-tone", "links-json", "mini-links-json", "dump", "channel-status");
      readChannels["peq-json"] = outputs;
    } else if (firmware === "DSP408 V0104" || firmware === "FIR408 V0113P") {
      reads.push("matrix-json", "crossovers-json", "links-json", "dump");
      if (firmware === "DSP408 V0104") reads.push("test-tone");
    } else if (firmware === "DSP408 V0104P") {
      reads.push("crossovers-json", "links-json", "test-tone", ...dynamics);
    } else if (compact) {
      reads.push("crossovers-json", "links-json");
    } else if (firmware === "FIR408 V0115P") {
      reads.push("links-json");
    }
  } else if (firmware === "FIR408 V0113P") {
    reads = Object.keys(index.read ?? {}).filter(operation => !operation.startsWith("wlan-") &&
      !["test-tone", "output-compressors", "output-compressors-json", "link-edit-capabilities"].includes(operation));
    if (reads.includes("fir-backup")) readChannels["fir-backup"] = ["InA", "InB", "Out8"].filter(id => ids.includes(id));
    if (canWrite && native?.firmware === firmware) {
      for (const [operation, channels] of Object.entries(native.write_channels ?? {})) {
        if (Object.hasOwn(index.write ?? {}, operation.slice(6))) writeChannels[operation] = channels.filter(id => ids.includes(id));
      }
      if (native.preset_write) writes.push(...presetWrites);
      if (native.fir_import_channels?.length) writes.push("fir-upload");
    }
  } else if (compact || firmware === "DSP408 V0104") {
    reads = ["matrix-json", "crossovers-json", "test-tone", "dump", ...linkReads];
    writes.push("test-tone-source", "test-tone-sine", ...linkWrites);
    allow(["crossover"], ids);
    if (compact) {
      reads.push("peq-json", ...dynamics);
      allow(["gain", "mute", "delay", "peq"], ids);
      allow(["route", "matrix-gain", "output-compressor", "limiter"], outputs);
      allow(["gate"], inputs);
    } else {
      reads.push(...presets);
    }
  } else if (firmware === "DSP408 V0104P") {
    reads = ["crossovers-json", "links-json", "test-tone", ...dynamics];
  } else if (firmware === "FIR408 V0115P") {
    reads = ["links-json"];
  }
  reads = [...new Set(reads)].filter(operation => Object.hasOwn(index.read ?? {}, operation));
  if (canWrite) {
    writes = [...new Set([...writes, ...Object.keys(writeChannels).filter(operation => writeChannels[operation].length)
      .map(operation => operation.slice(6))])].filter(operation => Object.hasOwn(index.write ?? {}, operation));
  } else {
    writes = [];
  }
  for (const operation of Object.keys(writeChannels)) {
    if (!writes.includes(operation.slice(6))) writeChannels[operation] = [];
  }
  const hasStatus = firmware === "FIR408 V0113P" || firmware === "DSP408 V0104" ||
    (target.transport === "usb" ? mini : compact) || snapshot.channels.some(channel => Object.hasOwn(channel, "gain_db"));
  const identity = { deviceId: target.id, firmware, label: target.label, transport: target.transport, selection };
  const capabilities = { firmware, write_channels: writeChannels, reads, writes, readChannels,
    preset_write: writes.some(operation => presetWrites.includes(operation)),
    fir_import_channels: writes.includes("fir-upload") ? native.fir_import_channels : [] };
  if (native?.preset_slots) capabilities.preset_slots = native.preset_slots;
  const nativeWrites = { ...index.write };
  if (target.transport !== "tcp" || firmware !== "FIR408 V0113P" || native?.firmware !== firmware) {
    for (const [operation, info] of Object.entries(nativeWrites)) {
      if (info.optional_form?.includes("fader_guard")) {
        nativeWrites[operation] = { ...info, optional_form: info.optional_form.filter(
          field => field !== "fader_guard" && field !== "fader_target") };
      }
    }
  }
  return { ...identity, label: deviceLabel(target, firmware, false), identity, connected: true, readOnly: !writes.length, inputs, outputs,
    reads, writes, hasStatus, capabilities, nativeWrites };
}

async function mountAccountNavigation(readSession) {
  const nav = document.getElementById("workspace-nav");
  const main = document.querySelector("main");
  if (!nav || !main) return;
  const actions = document.createElement("div");
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", language === "de" ? "Konto" : "Account");
  actions.hidden = true;
  // The DSP workspace is hidden while connecting and when no device is available.
  function place() {
    actions.className = main.hidden ? "shell settings-actions" : "";
    if (main.hidden) (document.getElementById("host-connection") ?? main).before(actions);
    else nav.append(actions);
  }
  place();
  new MutationObserver(place).observe(main, { attributes: true, attributeFilter: ["hidden"] });
  const signOut = button("", "button", "disconnect");
  signOut.id = "sign-out";
  actions.append(signOut);
  const notice = status(actions);
  notice.hidden = true;
  const report = message => {
    notice.hidden = false;
    feedback(notice, "error", message);
  };
  let session;
  try {
    session = await readSession();
    if (!session.username || !["admin", "tech", "volume", "read", "surface"].includes(session.role))
      throw new Error("Invalid account session");
    if (session.role !== "admin" && session.role !== "tech") {
      location.replace(accountLink(sessionHome(session.role)));
      return;
    }
    if (session.role === "admin") {
      const users = button(language === "de" ? "Benutzer" : "Users", "button", "account");
      users.id = "nav-users";
      users.addEventListener("click", () => location.assign(accountLink("./accounts.html")));
      actions.prepend(users);
    }
  } catch {
    report(language === "de" ? "Benutzerkonto konnte nicht geladen werden." : "Could not load the account.");
  }
  bindSignOut(signOut, session, () => api("/account/logout", { method: "POST", body: {} }),
    () => report(language === "de" ? "Abmeldung fehlgeschlagen." : "Could not sign out."));
  actions.hidden = false;
}

export function createHost() {
  let sessionRequest;
  function readSession() {
    sessionRequest ??= api("/account/session", { signal: AbortSignal.timeout(6000) }).catch(error => {
      sessionRequest = undefined;
      throw error;
    });
    return sessionRequest;
  }
  if (accountConsole) void mountAccountNavigation(readSession);
  let registryRequest, legacy = false, current;
  const observations = new Map();
  const probes = new Set();
  let selected = globalThis.sessionStorage?.getItem(selectionKey);
  let selection = binding();
  const path = id => legacy ? "" : `/devices/${id}`;
  async function readRegistry() {
    const result = await api("/devices").catch(error => {
      if (error.httpStatus !== 404) throw error;
      legacy = true;
      return { devices: [{ id: "default", transport: "tcp", label: "DSP408" }] };
    });
    if (!Array.isArray(result.devices) || result.devices.some(target => typeof target?.id !== "string" || !deviceId.test(target.id) ||
        typeof target.label !== "string" || !["tcp", "usb"].includes(target.transport))) {
      throw new Error(t("The device returned incomplete connection information."));
    }
    return result.devices;
  }
  const registry = () => {
    registryRequest ??= readRegistry().catch(error => {
      registryRequest = undefined;
      throw error;
    });
    return registryRequest;
  };
  async function readDeviceMeters(id, { signal } = {}) {
    if (!(await registry()).some(device => device.id === id)) throw new Error(t("No device available"));
    const timeout = AbortSignal.timeout(3500);
    const meterSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      const snapshot = checkedSnapshot(await api(`${path(id)}/live-meters`, { signal: meterSignal }));
      observations.set(id, { connected: true, firmware: snapshot.firmware, time: Date.now() });
      return snapshot;
    } catch (error) {
      if (!signal?.aborted) observations.set(id, { ...observations.get(id), connected: false, time: Date.now() });
      throw error;
    }
  }
  async function selectDevice(id) {
    if (!(await registry()).some(device => device.id === id)) throw new Error(t("No device available"));
    selected = id;
    current = undefined;
    selection = binding();
    globalThis.sessionStorage?.setItem(selectionKey, id);
  }
  async function readDirectory(connection, root, signal) {
    const cached = connection.transport === "tcp" && connection.firmware === "FIR408 V0113P";
    const readVersion = async () => {
      if (!cached) return undefined;
      const data = await api(`${root}/cached-status`, { signal }).catch(() => null);
      return data?.state === "ready" && data.status?.firmware === connection.firmware &&
        /^[1-9][0-9]{0,18}$/.test(data.settings_version) ? data.settings_version : undefined;
    };
    const previousVersion = await readVersion();
    const data = await api(`${root}/presets-json`, { signal });
    if (data.firmware !== connection.firmware || !Array.isArray(data.slots)) throw presetConflict();
    if (!Object.hasOwn(data, "active_slot") && connection.reads.includes("active-preset-slot")) {
      const active = await api(`${root}/active-preset-slot`, { signal });
      if (active.firmware !== connection.firmware) throw presetConflict();
      data.active_slot = active.slot;
    }
    const version = await readVersion();
    if (previousVersion !== version || current !== connection) throw presetConflict();
    if (!connection.writes.some(operation => presetWrites.includes(operation))) return data;
    const token = binding();
    connection.directory = { token, version, slots: new Map(data.slots.map(row => [row.slot, { ...row }])) };
    return { ...data, settings_version: token };
  }
  async function writePreset(connection, root, operation, body, signal) {
    const directory = connection.directory;
    const saving = operation === "preset-store";
    const slot = body?.value, isFactory = slot === "F00";
    const row = directory?.slots.get(slot);
    const usb = connection.transport === "usb";
    const name = saving ? body?.arg2 : body?.arg1;
    if (!directory || directory.token !== body?.settings_version ||
        (isFactory ? saving : !row || typeof row.name !== "string" || row.name !== name ||
          (!saving && row.available === false) || (usb && typeof row.available !== "boolean"))) {
      throw presetConflict();
    }
    const fields = { value: slot };
    if (saving) {
      fields.arg1 = body.arg1;
      fields.arg2 = row.name;
      if (usb) fields.occupied = row.available ? "1" : "0";
    } else if (!isFactory) {
      fields.arg1 = row.name;
    }
    if (directory.version && connection.nativeWrites[operation]?.optional_form?.includes("settings_version")) {
      fields.settings_version = directory.version;
    }
    connection.directory = undefined;
    const result = await api(`${root}/${operation}`, { method: "POST", body: fields, signal });
    return result.ok === true ? { ...result, outcome: "verified" } : result;
  }
  return {
    async getSurfacePublisher() {
      if (!accountConsole) return undefined;
      const session = await readSession();
      if (session.role !== "admin" || !session.username) return undefined;
      const { openSurfaceSharing } = await import("./accounts-surfaces.js");
      const account = (operation, body) => api(`/account/${operation}`, {
        method: body === undefined ? "GET" : "POST", body,
      });
      return compiled => openSurfaceSharing(compiled, account, current?.deviceId);
    },
    async listDevices({ signal } = {}) {
      const devices = await registry();
      return devices.map(target => {
        const prior = observations.get(target.id);
        if (devices.length > 1 && !prior?.connected && !signal?.aborted && !probes.has(target.id) &&
            (!prior || Date.now() - prior.time > 5000)) {
          probes.add(target.id);
          void readDeviceMeters(target.id, { signal }).catch(() => {}).finally(() => probes.delete(target.id));
        }
        return { ...target, connected: prior?.connected === true, firmware: prior?.firmware };
      });
    },
    selectDevice,
    readDeviceMeters,
    async listTargets(transport) {
      if (transport !== "registered") return [];
      const devices = await registry();
      const selectedId = selected || devices[0]?.id;
      const selectedTarget = devices.find(target => target.id === selectedId);
      let cached;
      if (selectedTarget?.transport === "tcp" && !observations.get(selectedId)?.connected) {
        cached = await api(`${path(selectedId)}/cached-status`, { signal: AbortSignal.timeout(2000) }).catch(() => null);
      }
      return devices.map(target => {
        const observed = observations.get(target.id);
        const snapshot = target.id === selectedId ? cached : null;
        const recorded = snapshot?.status?.firmware;
        const cachedFirmware = typeof recorded === "string" ? recorded.trim() : "";
        const firmware = observed?.connected ? observed.firmware : cachedFirmware || observed?.firmware;
        const label = deviceLabel(target, firmware, true);
        if (firmware && !observed?.connected) {
          const state = snapshot?.state === "syncing" ? t("Syncing channel settings …") : t("Disconnected");
          return { ...target, label: label + " · " + state };
        }
        return { ...target, label };
      });
    },
    async connect(target) {
      if (target?.transport !== "registered") throw new Error(t("No device available"));
      await selectDevice(target.id);
    },
    async disconnect() {
      selected = "";
      current = undefined;
      selection = binding();
      globalThis.sessionStorage?.setItem(selectionKey, "");
    },
    async describe() {
      const devices = await registry();
      const target = selected === "" ? null : devices.find(device => device.id === selected) ?? devices[0];
      const common = { transports: ["registered"], target: { transport: "registered", id: target?.id } };
      const disconnected = { ...common, connected: false, inputs: [], outputs: [], reads: [], readOnly: true };
      if (!target) return disconnected;
      selected = target.id;
      const describing = selection;
      const root = path(target.id);
      try {
        const signal = AbortSignal.timeout(8000);
        const [index, snapshot] = await Promise.all([
          api(root, { signal }),
          api(`${root}/status`, { signal }).then(checkedSnapshot).catch(() => readDeviceMeters(target.id, { signal })),
        ]);
        const needsCapabilities = target.transport === "usb" || snapshot.firmware === "FIR408 V0113P";
        const native = needsCapabilities ? await api(`${root}/capabilities`, { signal }).catch(() => null) : null;
        const connection = profile(target, snapshot, index, native, describing);
        if (selected === target.id && selection === describing) {
          current = connection;
          observations.set(target.id, { connected: true, firmware: snapshot.firmware, time: Date.now() });
        }
        return { ...common, ...connection };
      } catch {
        if (selected === target.id && selection === describing) current = undefined;
        return disconnected;
      }
    },
    async request(operation, { method = "GET", query, body, signal, deviceId, identity, faderBinding = false } = {}) {
      const connection = current;
      if (!connection || !/^[a-z0-9-]+$/.test(operation)) throw new Error(t("No device available"));
      if ((deviceId !== undefined && deviceId !== connection.deviceId) ||
          (identity && identity.selection !== connection.identity.selection)) {
        throw new Error(t("DSP selection is changing."));
      }
      const id = connection.deviceId;
      const root = path(id);
      if (method === "GET") {
        if (operation === "capabilities") return connection.capabilities;
        if (operation === "meters" || operation === "status" && !connection.hasStatus) {
          return readDeviceMeters(id, { signal });
        }
        if (operation !== "status" && !connection.reads.includes(operation)) {
          throw new Error(t("Unavailable for this device connection"));
        }
        if (operation === "presets-json") return readDirectory(connection, root, signal);
        if (operation === "status" && connection.firmware === "FIR408 V0113P" && connection.transport === "tcp") {
          const cached = await api(`${root}/cached-status`, { signal }).catch(() => null);
          if (cached?.state === "ready" && cached.status?.firmware === connection.firmware) {
            return { ...cached.status, settings_version: cached.settings_version };
          }
        }
      } else if (method !== "POST" || !connection.writes.includes(operation)) {
        throw new Error(t("Unavailable for this device connection"));
      } else if (faderBinding) {
        const supported = connection.nativeWrites[operation]?.optional_form;
        const extended = body?.fader_target !== undefined;
        if (connection.transport !== "tcp" || connection.firmware !== "FIR408 V0113P" || !body?.settings_version ||
            !connection.capabilities.write_channels[`--set-${operation}`]?.includes(body.channel) ||
            !supported?.includes("fader_guard") || (extended ? !supported.includes("fader_target") :
            operation !== "gain" && operation !== "limiter")) {
          throw new Error(t("Unavailable for this device connection"));
        }
        body = { ...body, fader_guard: "1" };
      } else if (presetWrites.includes(operation)) {
        return writePreset(connection, root, operation, body, signal);
      } else if (body && !(body instanceof Blob) && ["gain", "mute", "delay", "phase", "name", "crossover"].includes(operation)) {
        body = { ...body, readback: "1" };
      }
      return api(`${root}/${operation}`, { method, query, body, signal });
    },
  };
}
